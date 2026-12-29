import crypto from "node:crypto";
import path from "node:path";
import type { FileEntryWithStats, SFTPWrapper, Stats } from "ssh2";
import { buildFileVersion } from "../files/mutationRegistry.js";
import { parseGitStatusV2Output, type GitStatusSnapshot } from "../files/gitStatus.js";
import {
  isBinaryBuffer,
  isRemotePathWithinRoot,
  joinRemotePath,
  MAX_REMOTE_READ_BYTES,
  normalizeRemoteAbsolutePath,
  normalizeRemoteRelativePath,
  shellQuotePosix,
} from "./remotePathGuard.js";
import { sshConnectionPool } from "./sshConnectionPool.js";
import { remoteCoreTunnelManager } from "./remoteCoreTunnel.js";
import { RemoteSshError, type RemoteWorkspaceTarget } from "./types.js";

const DEFAULT_LIST_LIMIT = 500;
const MAX_LIST_LIMIT = 2000;
const MAX_COPY_DEPTH = 32;
const MAX_DELETE_DEPTH = 32;
const MAX_DIFF_BYTES = 2 * 1024 * 1024;

export interface RemoteWatchEvent {
  seq: number;
  changedFiles: string[];
  dirtyDirs: string[];
  latestMtime: number;
}

type RemoteChangeListener = (event: RemoteWatchEvent) => void;

class RemoteMutationBus {
  private readonly seqByKey = new Map<string, number>();
  private readonly listenersByKey = new Map<string, Set<RemoteChangeListener>>();

  workspaceKey(target: RemoteWorkspaceTarget): string {
    return `${target.connectionId}:${target.remotePath}`;
  }

  currentSeq(target: RemoteWorkspaceTarget): number {
    return this.seqByKey.get(this.workspaceKey(target)) || 0;
  }

  subscribe(target: RemoteWorkspaceTarget, listener: RemoteChangeListener): () => void {
    const key = this.workspaceKey(target);
    let set = this.listenersByKey.get(key);
    if (!set) {
      set = new Set();
      this.listenersByKey.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.listenersByKey.delete(key);
    };
  }

  emit(target: RemoteWorkspaceTarget, paths: string[]): void {
    const key = this.workspaceKey(target);
    const seq = (this.seqByKey.get(key) || 0) + 1;
    this.seqByKey.set(key, seq);

    const changedFiles = Array.from(new Set(paths.filter(Boolean)));
    const dirtyDirs = Array.from(
      new Set(
        changedFiles.map((rel) => {
          const parent = path.posix.dirname(rel);
          return parent === "." ? "" : parent;
        }),
      ),
    );
    const event: RemoteWatchEvent = {
      seq,
      changedFiles,
      dirtyDirs,
      latestMtime: Date.now(),
    };
    const listeners = this.listenersByKey.get(key);
    if (!listeners) return;
    for (const listener of listeners) {
      try { listener(event); } catch { /* ignore */ }
    }
  }
}

export const remoteMutationBus = new RemoteMutationBus();

// ---- Promisified SFTP helpers ----

function sftpLstat(sftp: SFTPWrapper, remotePath: string): Promise<Stats | null> {
  return new Promise((resolve, reject) => {
    sftp.lstat(remotePath, (err: (Error & { code?: number }) | null | undefined, stats: Stats) => {
      if (err) {
        if (err.code === 2 || /no such file/i.test(err.message)) {
          resolve(null);
          return;
        }
        reject(new RemoteSshError(500, "SFTP_STAT_FAILED", err.message));
        return;
      }
      resolve(stats);
    });
  });
}

function sftpRealpath(sftp: SFTPWrapper, remotePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    sftp.realpath(remotePath, (err, absPath) => {
      if (err || !absPath) resolve(null);
      else resolve(absPath);
    });
  });
}

function sftpReaddir(sftp: SFTPWrapper, remotePath: string): Promise<FileEntryWithStats[]> {
  return new Promise((resolve, reject) => {
    sftp.readdir(remotePath, (err: (Error & { code?: number }) | null | undefined, list: FileEntryWithStats[]) => {
      if (err) {
        const status = err.code === 2 ? 404 : err.code === 3 ? 403 : 500;
        const code = err.code === 2 ? "NOT_FOUND" : err.code === 3 ? "PERMISSION_DENIED" : "SFTP_READDIR_FAILED";
        reject(new RemoteSshError(status, code, err.message));
        return;
      }
      resolve(list || []);
    });
  });
}

function sftpMkdir(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(remotePath, (err: (Error & { code?: number }) | null | undefined) => {
      if (err) {
        reject(new RemoteSshError(500, "SFTP_MKDIR_FAILED", err.message));
        return;
      }
      resolve();
    });
  });
}

function sftpUnlink(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.unlink(remotePath, (err) => {
      if (err) reject(new RemoteSshError(500, "SFTP_UNLINK_FAILED", err.message));
      else resolve();
    });
  });
}

function sftpRmdir(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rmdir(remotePath, (err) => {
      if (err) reject(new RemoteSshError(500, "SFTP_RMDIR_FAILED", err.message));
      else resolve();
    });
  });
}

function sftpRename(sftp: SFTPWrapper, oldPath: string, newPath: string, allowOverwrite = false): Promise<void> {
  return new Promise((resolve, reject) => {
    const fallbackRename = () => {
      sftp.rename(oldPath, newPath, (err) => {
        if (err) reject(new RemoteSshError(500, "SFTP_RENAME_FAILED", err.message));
        else resolve();
      });
    };
    if (allowOverwrite && typeof (sftp as any).ext_openssh_rename === "function") {
      try {
        (sftp as any).ext_openssh_rename(oldPath, newPath, (err: Error | null | undefined) => {
          if (!err) {
            resolve();
            return;
          }
          fallbackRename();
        });
        return;
      } catch {
        // Server does not advertise posix-rename@openssh.com; fall back to standard SFTP rename.
      }
    }
    fallbackRename();
  });
}

function sftpReadBuffer(sftp: SFTPWrapper, remotePath: string, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const stream = sftp.createReadStream(remotePath);
    const done = (err?: Error, buf?: Buffer) => {
      if (settled) return;
      settled = true;
      if (err) {
        try { stream.destroy(); } catch { /* ignore */ }
        reject(err);
      } else {
        resolve(buf!);
      }
    };
    stream.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        done(
          new RemoteSshError(
            413,
            "FILE_TOO_LARGE",
            `File exceeds maximum readable size (${(maxBytes / (1024 * 1024)).toFixed(1)} MB)`,
            { size: total, maxBytes },
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    stream.once("error", (err: Error & { code?: number }) => {
      const status = err.code === 2 ? 404 : err.code === 3 ? 403 : 500;
      done(new RemoteSshError(status, err.code === 2 ? "NOT_FOUND" : "SFTP_READ_FAILED", err.message));
    });
    stream.once("end", () => {
      done(undefined, Buffer.concat(chunks));
    });
  });
}

function sftpWriteBuffer(sftp: SFTPWrapper, remotePath: string, content: Buffer, mode?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const stream = sftp.createWriteStream(remotePath, mode !== undefined ? { mode } : undefined);
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) reject(new RemoteSshError(500, "SFTP_WRITE_FAILED", err.message));
      else resolve();
    };
    stream.once("error", (err: Error) => done(err));
    stream.once("close", () => done());
    stream.end(content);
  });
}

async function ensureRemoteParentDirs(sftp: SFTPWrapper, root: string, dirAbs: string): Promise<void> {
  const normRoot = normalizeRemoteAbsolutePath(root);
  const normDir = normalizeRemoteAbsolutePath(dirAbs);
  if (!isRemotePathWithinRoot(normDir, normRoot)) {
    throw new RemoteSshError(403, "PATH_TRAVERSAL", "Path traversal denied");
  }
  const rel = path.posix.relative(normRoot, normDir);
  if (!rel || rel === ".") return;
  let cursor = normRoot;
  for (const segment of rel.split("/").filter(Boolean)) {
    cursor = cursor === "/" ? `/${segment}` : `${cursor}/${segment}`;
    const stat = await sftpLstat(sftp, cursor);
    if (!stat) {
      await sftpMkdir(sftp, cursor);
    } else if (stat.isSymbolicLink()) {
      throw new RemoteSshError(403, "SYMLINK_DENIED", "Symbolic links are not permitted in workspace paths");
    } else if (!stat.isDirectory()) {
      throw new RemoteSshError(400, "NOT_DIRECTORY", `Parent path is not a directory: ${segment}`);
    }
  }
}

async function assertNoSymlinkEscape(sftp: SFTPWrapper, target: RemoteWorkspaceTarget, relPath: string): Promise<string> {
  const rootReal = (await sftpRealpath(sftp, target.remotePath)) || target.remotePath;
  const normRel = normalizeRemoteRelativePath(relPath, true);
  if (!normRel) return rootReal;
  const parts = normRel.split("/");
  let cursor = target.remotePath;
  for (const part of parts) {
    cursor = cursor === "/" ? `/${part}` : `${cursor}/${part}`;
    const st = await sftpLstat(sftp, cursor);
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new RemoteSshError(403, "SYMLINK_DENIED", "Symbolic links cannot be accessed in remote workspace");
    }
  }
  const abs = joinRemotePath(target.remotePath, normRel, true);
  const real = await sftpRealpath(sftp, abs);
  if (real && !isRemotePathWithinRoot(real, rootReal)) {
    throw new RemoteSshError(403, "PATH_TRAVERSAL", "Path escapes remote workspace root");
  }
  return abs;
}

// ---- Public Remote SFTP File Operations ----

export async function browseRemoteDirectories(
  connectionId: string,
  requestedPath?: string,
): Promise<{
  path: string;
  parentPath: string | null;
  entries: Array<{ name: string; path: string }>;
}> {
  const conn = sshConnectionPool.getConnection(connectionId);
  if (!conn) {
    throw new RemoteSshError(503, "SSH_DISCONNECTED", "SSH connection is not active");
  }
  const sftp = await sshConnectionPool.getSftp(connectionId);
  const rawPath = requestedPath && requestedPath.trim() ? requestedPath.trim() : conn.homeDir || "/";
  const resolved = rawPath === "~"
    ? conn.homeDir || "/"
    : rawPath.startsWith("~/")
      ? path.posix.join(conn.homeDir || "/", rawPath.slice(2))
      : normalizeRemoteAbsolutePath(rawPath);

  const list = await sftpReaddir(sftp, resolved);
  const entries = list
    .filter((entry) => entry.attrs.isDirectory() && entry.filename !== "." && entry.filename !== "..")
    .sort((a, b) => a.filename.toLowerCase().localeCompare(b.filename.toLowerCase()))
    .map((entry) => ({
      name: entry.filename,
      path: resolved === "/" ? `/${entry.filename}` : `${resolved}/${entry.filename}`,
    }));

  const parentPath = resolved === "/" ? null : path.posix.dirname(resolved);
  return { path: resolved, parentPath, entries };
}

export async function remoteListDir(
  target: RemoteWorkspaceTarget,
  relPath: string,
  options?: { cursor?: number; limit?: number; includeHidden?: boolean },
): Promise<{
  path: string;
  entries: Array<{
    name: string;
    path: string;
    type: "file" | "directory";
    size?: number;
    mtimeMs?: number;
    hasChildren?: boolean;
  }>;
  totalCount: number;
  truncated: boolean;
  nextCursor?: number;
}> {
  const core = remoteCoreTunnelManager.getClient(target.connectionId);
  if (core) {
    try {
      return await core.listDir(target.remotePath, relPath, options);
    } catch (err) {
      if (err instanceof RemoteSshError && err.status >= 400 && err.status < 500) throw err;
    }
  }
  const sftp = await sshConnectionPool.getSftp(target.connectionId);
  const normRel = normalizeRemoteRelativePath(relPath, true);
  const absDir = await assertNoSymlinkEscape(sftp, target, normRel);
  const stat = await sftpLstat(sftp, absDir);
  if (!stat) {
    throw new RemoteSshError(404, "NOT_FOUND", "Directory not found");
  }
  if (!stat.isDirectory()) {
    throw new RemoteSshError(400, "NOT_DIRECTORY", "Path is not a directory");
  }

  const rawEntries = await sftpReaddir(sftp, absDir);
  const includeHidden = Boolean(options?.includeHidden);
  const mapped: Array<{
    name: string;
    path: string;
    type: "file" | "directory";
    size?: number;
    mtimeMs?: number;
    hasChildren?: boolean;
  }> = [];

  for (const item of rawEntries) {
    const name = item.filename;
    if (!name || name === "." || name === "..") continue;
    if (!includeHidden && name.startsWith(".")) continue;
    if (item.attrs.isSymbolicLink()) continue;

    const isDir = item.attrs.isDirectory();
    const isFile = item.attrs.isFile();
    if (!isDir && !isFile) continue;

    const childRel = normRel ? `${normRel}/${name}` : name;
    mapped.push({
      name,
      path: childRel,
      type: isDir ? "directory" : "file",
      ...(isFile ? { size: item.attrs.size } : {}),
      mtimeMs: (item.attrs.mtime || 0) * 1000,
      ...(isDir ? { hasChildren: true } : {}),
    });
  }

  mapped.sort((a, b) => {
    if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name);
  });

  const cursor = Math.max(0, Math.floor(options?.cursor ?? 0));
  const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(options?.limit ?? DEFAULT_LIST_LIMIT)));
  const totalCount = mapped.length;
  const page = mapped.slice(cursor, cursor + limit);
  const truncated = cursor + page.length < totalCount;
  return {
    path: normRel,
    entries: page,
    totalCount,
    truncated,
    ...(truncated ? { nextCursor: cursor + page.length } : {}),
  };
}

export async function remoteStatBatch(
  target: RemoteWorkspaceTarget,
  relPaths: string[],
): Promise<{
  entries: Array<{
    path: string;
    exists: boolean;
    type?: "file" | "directory";
    size?: number;
    mtimeMs?: number;
  }>;
}> {
  const core = remoteCoreTunnelManager.getClient(target.connectionId);
  if (core) {
    try {
      return await core.statBatch(target.remotePath, relPaths.slice(0, 500));
    } catch {
      // fall through to SFTP
    }
  }
  const sftp = await sshConnectionPool.getSftp(target.connectionId);
  const bounded = relPaths.slice(0, 500);
  const results = new Array(bounded.length);
  const concurrency = 8;
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < bounded.length) {
      const idx = nextIdx++;
      const rel = bounded[idx];
      try {
        const abs = joinRemotePath(target.remotePath, rel, false);
        const st = await sftpLstat(sftp, abs);
        if (!st || st.isSymbolicLink()) {
          results[idx] = { path: rel, exists: false };
          continue;
        }
        const type = st.isDirectory() ? "directory" : st.isFile() ? "file" : undefined;
        results[idx] = {
          path: rel,
          exists: Boolean(type),
          ...(type ? { type } : {}),
          ...(type === "file" ? { size: st.size } : {}),
          mtimeMs: (st.mtime || 0) * 1000,
        };
      } catch {
        results[idx] = { path: rel, exists: false };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, bounded.length) }, () => worker()));
  return { entries: results };
}

export async function remoteReadFile(
  target: RemoteWorkspaceTarget,
  relPath: string,
  maxBytes = MAX_REMOTE_READ_BYTES,
): Promise<{
  path: string;
  content: string;
  version: string;
  updatedAt: number;
  size: number;
}> {
  const core = remoteCoreTunnelManager.getClient(target.connectionId);
  if (core) {
    try {
      const read = await core.readFile(target.remotePath, relPath, maxBytes);
      return {
        path: read.path,
        content: read.content,
        version: read.version,
        updatedAt: read.updatedAt,
        size: read.size,
      };
    } catch (err) {
      if (err instanceof RemoteSshError && err.status >= 400 && err.status < 500) throw err;
    }
  }
  const sftp = await sshConnectionPool.getSftp(target.connectionId);
  const normRel = normalizeRemoteRelativePath(relPath, false);
  const absPath = await assertNoSymlinkEscape(sftp, target, normRel);
  const stat = await sftpLstat(sftp, absPath);
  if (!stat) {
    throw new RemoteSshError(404, "NOT_FOUND", "File not found");
  }
  if (stat.isSymbolicLink()) {
    throw new RemoteSshError(403, "SYMLINK_DENIED", "Symbolic links cannot be opened in editor");
  }
  if (!stat.isFile()) {
    throw new RemoteSshError(404, "NOT_FILE", "File not found");
  }
  if (stat.size > maxBytes) {
    throw new RemoteSshError(
      413,
      "FILE_TOO_LARGE",
      `File is too large to open in editor (${(stat.size / (1024 * 1024)).toFixed(1)} MB > ${(maxBytes / (1024 * 1024)).toFixed(1)} MB)`,
      { size: stat.size, maxBytes },
    );
  }

  const bytes = await sftpReadBuffer(sftp, absPath, maxBytes);
  if (isBinaryBuffer(bytes)) {
    throw new RemoteSshError(415, "BINARY_FILE", "Binary file cannot be opened as text", {
      size: bytes.byteLength,
    });
  }
  const content = bytes.toString("utf8");
  const version = buildFileVersion(content);
  const updatedAt = (stat.mtime || 0) * 1000 || Date.now();
  return {
    path: normRel,
    content,
    version,
    updatedAt,
    size: bytes.byteLength,
  };
}

export async function remoteWriteFile(
  target: RemoteWorkspaceTarget,
  relPath: string,
  content: string,
  options?: { expectedVersion?: string; force?: boolean },
): Promise<{ version: string; updatedAt: number; created: boolean }> {
  const core = remoteCoreTunnelManager.getClient(target.connectionId);
  if (core) {
    try {
      const written = await core.writeFile(target.remotePath, relPath, content, options);
      remoteMutationBus.emit(target, [normalizeRemoteRelativePath(relPath, false)]);
      return { version: written.version, updatedAt: written.updatedAt, created: written.created };
    } catch (err) {
      if (err instanceof RemoteSshError && err.status >= 400 && err.status < 500) throw err;
    }
  }
  const sftp = await sshConnectionPool.getSftp(target.connectionId);
  const normRel = normalizeRemoteRelativePath(relPath, false);
  const absPath = await assertNoSymlinkEscape(sftp, target, normRel);
  const parentDir = path.posix.dirname(absPath);
  await ensureRemoteParentDirs(sftp, target.remotePath, parentDir);

  const existingStat = await sftpLstat(sftp, absPath);
  if (existingStat?.isSymbolicLink()) {
    throw new RemoteSshError(403, "SYMLINK_DENIED", "Cannot write through a symbolic link");
  }
  if (existingStat && !existingStat.isFile()) {
    throw new RemoteSshError(400, "NOT_FILE", "Target path is not a file");
  }

  let existingMode: number | undefined;
  if (existingStat) {
    existingMode = existingStat.mode & 0o777;
    if (!options?.force) {
      const currentBytes = await sftpReadBuffer(sftp, absPath, MAX_REMOTE_READ_BYTES);
      const currentContent = currentBytes.toString("utf8");
      const currentVersion = buildFileVersion(currentContent);
      if (
        typeof options?.expectedVersion !== "string" ||
        !options.expectedVersion ||
        currentVersion !== options.expectedVersion
      ) {
        throw new RemoteSshError(409, "FILE_VERSION_CONFLICT", "File changed since last load", {
          current: {
            content: currentContent,
            version: currentVersion,
            updatedAt: (existingStat.mtime || 0) * 1000 || Date.now(),
          },
        });
      }
    }
  }

  const buf = Buffer.from(content, "utf8");
  const tmpName = `.crownforge.tmp.${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = parentDir === "/" ? `/${tmpName}` : `${parentDir}/${tmpName}`;

  let wroteAtomically = false;
  try {
    await sftpWriteBuffer(sftp, tmpPath, buf, existingMode ?? 0o644);
    await sftpRename(sftp, tmpPath, absPath, true);
    wroteAtomically = true;
  } catch {
    try { await sftpUnlink(sftp, tmpPath); } catch { /* ignore */ }
  }

  if (!wroteAtomically) {
    await sftpWriteBuffer(sftp, absPath, buf, existingMode);
  }

  const finalStat = await sftpLstat(sftp, absPath);
  const version = buildFileVersion(content);
  const updatedAt = (finalStat?.mtime || 0) * 1000 || Date.now();
  remoteMutationBus.emit(target, [normRel]);
  return { version, updatedAt, created: !existingStat };
}

export async function remoteCreateEntry(
  target: RemoteWorkspaceTarget,
  relPath: string,
  isDirectory: boolean,
): Promise<void> {
  const sftp = await sshConnectionPool.getSftp(target.connectionId);
  const normRel = normalizeRemoteRelativePath(relPath, false);
  const absPath = await assertNoSymlinkEscape(sftp, target, normRel);
  const existing = await sftpLstat(sftp, absPath);
  if (existing) {
    throw new RemoteSshError(409, "ALREADY_EXISTS", "Already exists");
  }
  const parentDir = path.posix.dirname(absPath);
  await ensureRemoteParentDirs(sftp, target.remotePath, parentDir);
  if (isDirectory) {
    await sftpMkdir(sftp, absPath);
  } else {
    await sftpWriteBuffer(sftp, absPath, Buffer.alloc(0), 0o644);
  }
  remoteMutationBus.emit(target, [normRel]);
}

async function deleteRecursive(sftp: SFTPWrapper, absPath: string, depth: number): Promise<void> {
  if (depth > MAX_DELETE_DEPTH) {
    throw new RemoteSshError(400, "MAX_DEPTH_EXCEEDED", "Directory nesting too deep to delete safely");
  }
  const st = await sftpLstat(sftp, absPath);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    await sftpUnlink(sftp, absPath);
    return;
  }
  const children = await sftpReaddir(sftp, absPath);
  for (const child of children) {
    if (child.filename === "." || child.filename === "..") continue;
    const childAbs = absPath === "/" ? `/${child.filename}` : `${absPath}/${child.filename}`;
    await deleteRecursive(sftp, childAbs, depth + 1);
  }
  await sftpRmdir(sftp, absPath);
}

export async function remoteDeleteEntry(
  target: RemoteWorkspaceTarget,
  relPath: string,
): Promise<{ type: "file" | "directory" }> {
  const sftp = await sshConnectionPool.getSftp(target.connectionId);
  const normRel = normalizeRemoteRelativePath(relPath, false);
  const absPath = await assertNoSymlinkEscape(sftp, target, normRel);
  const st = await sftpLstat(sftp, absPath);
  if (!st) {
    throw new RemoteSshError(404, "NOT_FOUND", "Not found");
  }
  const type = st.isDirectory() ? "directory" : "file";
  await deleteRecursive(sftp, absPath, 0);
  remoteMutationBus.emit(target, [normRel]);
  return { type };
}

export async function remoteRenameEntry(
  target: RemoteWorkspaceTarget,
  oldRelPath: string,
  newRelPath: string,
): Promise<{ type: "file" | "directory" }> {
  const sftp = await sshConnectionPool.getSftp(target.connectionId);
  const oldNorm = normalizeRemoteRelativePath(oldRelPath, false);
  const newNorm = normalizeRemoteRelativePath(newRelPath, false);
  const oldAbs = await assertNoSymlinkEscape(sftp, target, oldNorm);
  const newAbs = await assertNoSymlinkEscape(sftp, target, newNorm);

  const srcStat = await sftpLstat(sftp, oldAbs);
  if (!srcStat) {
    throw new RemoteSshError(404, "NOT_FOUND", "Source not found");
  }
  const dstStat = await sftpLstat(sftp, newAbs);
  if (dstStat) {
    throw new RemoteSshError(409, "ALREADY_EXISTS", "Target already exists");
  }
  await ensureRemoteParentDirs(sftp, target.remotePath, path.posix.dirname(newAbs));
  await sftpRename(sftp, oldAbs, newAbs, false);
  remoteMutationBus.emit(target, [oldNorm, newNorm]);
  return { type: srcStat.isDirectory() ? "directory" : "file" };
}

export async function remoteMoveEntry(
  target: RemoteWorkspaceTarget,
  sourceRel: string,
  targetDirRel: string,
): Promise<{ sourcePath: string; path: string; type: "file" | "directory" }> {
  const srcNorm = normalizeRemoteRelativePath(sourceRel, false);
  const dstDirNorm = normalizeRemoteRelativePath(targetDirRel, true);
  const baseName = path.posix.basename(srcNorm);
  const nextRel = dstDirNorm ? `${dstDirNorm}/${baseName}` : baseName;
  if (nextRel === srcNorm) {
    const sftp = await sshConnectionPool.getSftp(target.connectionId);
    const st = await sftpLstat(sftp, joinRemotePath(target.remotePath, srcNorm, false));
    if (!st) throw new RemoteSshError(404, "NOT_FOUND", "Source not found");
    return { sourcePath: srcNorm, path: srcNorm, type: st.isDirectory() ? "directory" : "file" };
  }
  if (nextRel.startsWith(`${srcNorm}/`)) {
    throw new RemoteSshError(400, "INVALID_MOVE", "Cannot move a directory into itself");
  }
  const { type } = await remoteRenameEntry(target, srcNorm, nextRel);
  return { sourcePath: srcNorm, path: nextRel, type };
}

async function copyRecursive(sftp: SFTPWrapper, srcAbs: string, dstAbs: string, depth: number): Promise<void> {
  if (depth > MAX_COPY_DEPTH) {
    throw new RemoteSshError(400, "MAX_DEPTH_EXCEEDED", "Directory nesting too deep to copy");
  }
  const st = await sftpLstat(sftp, srcAbs);
  if (!st || st.isSymbolicLink()) return;
  if (st.isFile()) {
    const bytes = await sftpReadBuffer(sftp, srcAbs, MAX_REMOTE_READ_BYTES);
    await sftpWriteBuffer(sftp, dstAbs, bytes, st.mode & 0o777);
    return;
  }
  if (st.isDirectory()) {
    await sftpMkdir(sftp, dstAbs);
    const children = await sftpReaddir(sftp, srcAbs);
    for (const child of children) {
      if (child.filename === "." || child.filename === "..") continue;
      await copyRecursive(
        sftp,
        srcAbs === "/" ? `/${child.filename}` : `${srcAbs}/${child.filename}`,
        dstAbs === "/" ? `/${child.filename}` : `${dstAbs}/${child.filename}`,
        depth + 1,
      );
    }
  }
}

export async function remoteCopyEntry(
  target: RemoteWorkspaceTarget,
  sourceRel: string,
  targetDirRel: string,
): Promise<{ sourcePath: string; path: string; type: "file" | "directory" }> {
  const sftp = await sshConnectionPool.getSftp(target.connectionId);
  const srcNorm = normalizeRemoteRelativePath(sourceRel, false);
  const dstDirNorm = normalizeRemoteRelativePath(targetDirRel, true);
  const srcAbs = await assertNoSymlinkEscape(sftp, target, srcNorm);
  const srcStat = await sftpLstat(sftp, srcAbs);
  if (!srcStat) {
    throw new RemoteSshError(404, "NOT_FOUND", "Source not found");
  }
  if (srcStat.isDirectory() && (dstDirNorm === srcNorm || dstDirNorm.startsWith(`${srcNorm}/`))) {
    throw new RemoteSshError(400, "INVALID_COPY", "Cannot copy a directory into itself");
  }

  const origName = path.posix.basename(srcNorm);
  const ext = srcStat.isFile() ? path.posix.extname(origName) : "";
  const stem = ext ? origName.slice(0, -ext.length) : origName;

  let candidateName = origName;
  let candidateRel = dstDirNorm ? `${dstDirNorm}/${candidateName}` : candidateName;
  for (let suffix = 1; suffix <= 100; suffix += 1) {
    const abs = joinRemotePath(target.remotePath, candidateRel, false);
    if (!(await sftpLstat(sftp, abs))) break;
    candidateName = suffix === 1 ? `${stem} copy${ext}` : `${stem} copy ${suffix}${ext}`;
    candidateRel = dstDirNorm ? `${dstDirNorm}/${candidateName}` : candidateName;
  }

  const dstAbs = joinRemotePath(target.remotePath, candidateRel, false);
  await ensureRemoteParentDirs(sftp, target.remotePath, path.posix.dirname(dstAbs));
  await copyRecursive(sftp, srcAbs, dstAbs, 0);
  remoteMutationBus.emit(target, [candidateRel]);
  return {
    sourcePath: srcNorm,
    path: candidateRel,
    type: srcStat.isDirectory() ? "directory" : "file",
  };
}

export async function remoteReadGitStatus(target: RemoteWorkspaceTarget): Promise<GitStatusSnapshot | {
  isRepo: false;
  branch: null;
  upstream: null;
  ahead: 0;
  behind: 0;
  entries: [];
  updatedAt: number;
}> {
  try {
    const res = await sshConnectionPool.execCommand(
      target.connectionId,
      "git status --porcelain=v2 --branch -z",
      { cwd: target.remotePath, timeoutMs: 8_000, maxBytes: 1024 * 1024 },
    );
    if (res.exitCode !== 0) {
      return { isRepo: false, branch: null, upstream: null, ahead: 0, behind: 0, entries: [], updatedAt: Date.now() };
    }
    return {
      isRepo: true,
      ...parseGitStatusV2Output(res.stdout),
      updatedAt: Date.now(),
    };
  } catch {
    return { isRepo: false, branch: null, upstream: null, ahead: 0, behind: 0, entries: [], updatedAt: Date.now() };
  }
}

export async function remoteReadGitDiff(
  target: RemoteWorkspaceTarget,
  relPath: string,
): Promise<{
  path: string;
  diff: string;
  hasChanges: boolean;
  original: string;
  modified: string;
  isBinary: boolean;
  isTooLarge: boolean;
  updatedAt: number;
}> {
  const normRel = normalizeRemoteRelativePath(relPath, false);
  const diffRes = await sshConnectionPool.execCommand(
    target.connectionId,
    `git diff HEAD --no-ext-diff --unified=40 -- ${shellQuotePosix(normRel)}`,
    { cwd: target.remotePath, timeoutMs: 10_000, maxBytes: MAX_DIFF_BYTES },
  );
  const headRes = await sshConnectionPool.execCommand(
    target.connectionId,
    `git show ${shellQuotePosix(`HEAD:${normRel}`)}`,
    { cwd: target.remotePath, timeoutMs: 10_000, maxBytes: MAX_DIFF_BYTES },
  );

  let modified = "";
  let isBinary = false;
  let isTooLarge = false;
  try {
    const read = await remoteReadFile(target, normRel, MAX_DIFF_BYTES);
    modified = read.content;
  } catch (err) {
    if (err instanceof RemoteSshError && err.code === "BINARY_FILE") isBinary = true;
    else if (err instanceof RemoteSshError && err.code === "FILE_TOO_LARGE") isTooLarge = true;
  }

  const original = headRes.exitCode === 0 ? headRes.stdout : "";
  if (original.includes("\0")) isBinary = true;
  const diff = diffRes.stdout || "";

  return {
    path: normRel,
    diff,
    hasChanges: Boolean(diff.trim()) || original !== modified,
    original: isBinary ? "" : original,
    modified: isBinary ? "" : modified,
    isBinary,
    isTooLarge,
    updatedAt: Date.now(),
  };
}

export async function remoteSearchContent(
  target: RemoteWorkspaceTarget,
  options: {
    query: string;
    scopePath?: string;
    isRegex?: boolean;
    matchCase?: boolean;
    wholeWord?: boolean;
    maxResults?: number;
    signal?: AbortSignal;
  },
): Promise<{
  results: Array<{
    path: string;
    line: number;
    column: number;
    endColumn: number;
    matchText: string;
    content: string;
  }>;
  truncated: boolean;
}> {
  const core = remoteCoreTunnelManager.getClient(target.connectionId);
  if (core) {
    try {
      const res = await core.searchContent(target.remotePath, options);
      return {
        results: res.results.map((m) => {
          const startIdx = Math.max(0, m.column - 1);
          return {
            path: m.path,
            line: m.line,
            column: m.column,
            endColumn: m.column + Math.max(0, m.matchLength),
            matchText: m.preview.slice(startIdx, startIdx + Math.max(0, m.matchLength)),
            content: m.preview,
          };
        }),
        truncated: res.truncated,
      };
    } catch (err: any) {
      if (options.signal?.aborted || err?.name === "AbortError") throw err;
    }
  }
  const scopeRel = options.scopePath ? normalizeRemoteRelativePath(options.scopePath, true) : "";
  const searchRoot = scopeRel ? joinRemotePath(target.remotePath, scopeRel, true) : target.remotePath;
  const maxResults = Math.max(1, Math.min(1000, options.maxResults ?? 200));

  const grepFlags = ["-rnI", "--exclude-dir=.git", "--exclude-dir=node_modules", "--exclude-dir=target", "--exclude-dir=dist", "--exclude-dir=__pycache__"];
  if (!options.matchCase) grepFlags.push("-i");
  if (options.wholeWord) grepFlags.push("-w");
  grepFlags.push(options.isRegex ? "-E" : "-F");

  const cmd = `grep ${grepFlags.join(" ")} -- ${shellQuotePosix(options.query)} . | head -n ${maxResults + 1}`;
  const res = await sshConnectionPool.execCommand(target.connectionId, cmd, {
    cwd: searchRoot,
    timeoutMs: 15_000,
    maxBytes: 2 * 1024 * 1024,
    signal: options.signal,
  });

  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  const truncated = lines.length > maxResults;
  const results: Array<{
    path: string;
    line: number;
    column: number;
    endColumn: number;
    matchText: string;
    content: string;
  }> = [];

  for (const rawLine of lines.slice(0, maxResults)) {
    const firstColon = rawLine.indexOf(":");
    if (firstColon <= 0) continue;
    const secondColon = rawLine.indexOf(":", firstColon + 1);
    if (secondColon <= firstColon + 1) continue;
    const rawFile = rawLine.slice(0, firstColon).replace(/^\.\//, "");
    const lineNum = Number(rawLine.slice(firstColon + 1, secondColon));
    if (!Number.isFinite(lineNum) || lineNum < 1) continue;
    const content = rawLine.slice(secondColon + 1);
    const fullRel = scopeRel ? `${scopeRel}/${rawFile}` : rawFile;

    let col = 1;
    let endCol = 1;
    let matchText = options.query;
    if (!options.isRegex) {
      const idx = options.matchCase
        ? content.indexOf(options.query)
        : content.toLowerCase().indexOf(options.query.toLowerCase());
      if (idx >= 0) {
        col = idx + 1;
        endCol = col + options.query.length;
        matchText = content.slice(idx, idx + options.query.length);
      }
    }
    results.push({
      path: fullRel,
      line: lineNum,
      column: col,
      endColumn: endCol,
      matchText,
      content: content.slice(0, 500),
    });
  }

  return { results, truncated };
}

export async function remoteQuickOpen(
  target: RemoteWorkspaceTarget,
  query: string,
  limit = 50,
): Promise<{
  entries: Array<{ path: string; name: string; type: "file" | "directory"; score: number }>;
  truncated: boolean;
}> {
  const core = remoteCoreTunnelManager.getClient(target.connectionId);
  if (core) {
    try {
      const res = await core.quickOpen(target.remotePath, query, limit);
      return { entries: res.entries, truncated: res.truncated };
    } catch {
      // fall through to SSH find
    }
  }
  const safeLimit = Math.max(1, Math.min(200, limit));
  const cmd =
    `find . -maxdepth 8 \\( -name .git -o -name node_modules -o -name target -o -name __pycache__ -o -name .venv -o -name dist \\) -prune -o -type f -print | head -n 4000`;
  const res = await sshConnectionPool.execCommand(target.connectionId, cmd, {
    cwd: target.remotePath,
    timeoutMs: 10_000,
    maxBytes: 1024 * 1024,
  });

  const normalizedQuery = query.trim().toLowerCase();
  const entries: Array<{ path: string; name: string; type: "file" | "directory"; score: number }> = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const rel = rawLine.trim().replace(/^\.\//, "");
    if (!rel) continue;
    const name = path.posix.basename(rel);
    const lowerName = name.toLowerCase();
    const lowerPath = rel.toLowerCase();
    let score = 0;
    if (!normalizedQuery) {
      score = 1000 - (rel.split("/").length - 1) * 10;
    } else if (lowerName === normalizedQuery) {
      score = 10_000;
    } else if (lowerName.startsWith(normalizedQuery)) {
      score = 8_000 - lowerName.length;
    } else if (lowerName.includes(normalizedQuery)) {
      score = 6_000 - lowerName.length;
    } else if (lowerPath.includes(normalizedQuery)) {
      score = 4_000 - lowerPath.length;
    } else {
      continue;
    }
    entries.push({ path: rel, name, type: "file", score });
  }

  entries.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return {
    entries: entries.slice(0, safeLimit),
    truncated: entries.length > safeLimit,
  };
}
