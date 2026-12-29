import { Router, Request } from "express";
import fs from "fs";
import multer from "multer";
import path from "path";
import { execFileSync } from "child_process";
import { safePath as safePathUtil } from "../utils/safePath.js";
import { findDefinitionInWorkspace } from "../utils/definitionSearch.js";
import { searchContextSymbols } from "../chat/contextSymbols.js";
import { findTypeScriptReferences, getTypeScriptLanguageServiceMetrics } from "../utils/typescriptLanguageService.js";
import { findPythonDefinition, findPythonReferences } from "../utils/pythonLanguageService.js";
import { createDirectoryZipStream } from "../utils/zipStream.js";
import type { UserSession } from "../auth/sessionManager.js";
import {
  canWriteActiveWorkspace,
  getTeamManager,
  resolveActiveTeam,
} from "../team/sessionBridge.js";
import { pushTeamSnapshot } from "../ws/team.js";
import {
  buildFileVersion,
  assertMutationJournalReadable,
  lookupKnownFileMutation,
  MutationJournalEvidenceError,
  notifyWorkspaceMutation,
  recordKnownFileMutation,
  safeMutationRelativePath,
} from "../files/mutationRegistry.js";
import { config } from "../config.js";
import { readGitStatusAsync, toRepositoryRelativePath } from "../files/gitStatus.js";
import { CopyEntryError, copyWorkspaceEntry } from "../files/copyEntry.js";
import { buildWorkspaceFileTree, listWorkspaceDirectory } from "../files/fileTree.js";
import { MoveEntryError, moveWorkspaceEntry } from "../files/moveEntry.js";
import {
  searchWorkspace,
  WorkspaceSearchError,
} from "../files/workspaceSearch.js";
import { rustCoreClient, RustCoreError } from "../core/rustCoreClient.js";
import {
  remoteCopyEntry,
  remoteCreateEntry,
  remoteDeleteEntry,
  remoteListDir,
  remoteMoveEntry,
  remoteMutationBus,
  remoteQuickOpen,
  remoteReadFile,
  remoteReadGitDiff,
  remoteReadGitStatus,
  remoteRenameEntry,
  remoteSearchContent,
  remoteStatBatch,
  remoteWriteFile,
} from "../remote/sftpFileProvider.js";
import { sshConnectionPool } from "../remote/sshConnectionPool.js";
import { RemoteSshError, type RemoteWorkspaceTarget } from "../remote/types.js";

export const filesRouter = Router();

const MAX_DIFF_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_EDITOR_READ_BYTES = 10 * 1024 * 1024;
const CHANGE_SCAN_MAX_NODES = 4_000;
const CHANGE_SCAN_MAX_DEPTH = 6;
const CHANGE_SCAN_IGNORED_DIRS = new Set([
  "$recycle.bin",
  "system volume information",
  "config.msi",
  "recovery",
  "msocache",
  "node_modules",
  "__pycache__",
  "venv",
  ".venv",
  "target",
  "bower_components",
  "pods",
  ".gradle",
  ".next",
  ".nuxt",
  ".cache",
  ".pnpm-store",
  ".yarn",
]);
const UPLOAD_WORKSPACE_CHANGED_DETAIL =
  "Workspace changed during upload. Return to the original workspace and select the folder again.";

interface DiffSource {
  content: string;
  binary: boolean;
  tooLarge: boolean;
}

function decodeDiffSource(buffer: Buffer): DiffSource {
  if (buffer.byteLength > MAX_DIFF_SOURCE_BYTES) {
    return { content: "", binary: false, tooLarge: true };
  }
  if (buffer.includes(0)) {
    return { content: "", binary: true, tooLarge: false };
  }
  return { content: buffer.toString("utf-8"), binary: false, tooLarge: false };
}

function readWorkspaceDiffSource(fullPath: string): DiffSource {
  if (!fs.existsSync(fullPath)) {
    return { content: "", binary: false, tooLarge: false };
  }
  const stat = fs.lstatSync(fullPath);
  if (stat.isSymbolicLink()) {
    return { content: fs.readlinkSync(fullPath), binary: false, tooLarge: false };
  }
  if (!stat.isFile()) return { content: "", binary: false, tooLarge: false };
  return decodeDiffSource(fs.readFileSync(fullPath));
}

function readHeadDiffSource(workspaceDir: string, relPath: string): DiffSource {
  try {
    const repositoryPath = toRepositoryRelativePath(workspaceDir, relPath);
    const sizeText = execFileSync("git", ["cat-file", "-s", `HEAD:${repositoryPath}`], {
      cwd: workspaceDir,
      encoding: "utf-8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }).trim();
    if (Number(sizeText) > MAX_DIFF_SOURCE_BYTES) {
      return { content: "", binary: false, tooLarge: true };
    }
    const content = execFileSync("git", ["show", `HEAD:${repositoryPath}`], {
      cwd: workspaceDir,
      encoding: "buffer",
      timeout: 10_000,
      maxBuffer: MAX_DIFF_SOURCE_BYTES + 1,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return decodeDiffSource(content);
  } catch {
    return { content: "", binary: false, tooLarge: false };
  }
}

function createUploadMiddleware() {
  return multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: config.uploadMaxFileSizeMb * 1024 * 1024,
      files: 2000,
    },
  });
}

function getWorkspace(req: Request): string {
  return ((req as any).userSession as UserSession).workspaceDir;
}

function getRemoteWorkspace(req: Request): RemoteWorkspaceTarget | undefined {
  return ((req as any).userSession as UserSession)?.remoteWorkspace;
}

function sendRemoteSshError(res: any, error: unknown): void {
  if (error instanceof RemoteSshError) {
    res.status(error.status).json({
      detail: error.message,
      code: error.code,
      ...(error.size !== undefined ? { size: error.size } : {}),
      ...(error.maxBytes !== undefined ? { maxBytes: error.maxBytes } : {}),
    });
    return;
  }
  const message = error instanceof Error ? error.message : "Remote SSH file operation failed";
  res.status(500).json({ detail: message, code: "REMOTE_SSH_ERROR" });
}

function sameWorkspace(left: string, right: string): boolean {
  return path.resolve(left) === path.resolve(right);
}

function getPinnedUploadWorkspace(req: Request): string {
  const workspaceDir = (req as any).uploadWorkspaceDir;
  if (typeof workspaceDir !== "string" || !workspaceDir) {
    return getWorkspace(req);
  }
  return workspaceDir;
}

function validatePinnedUploadWorkspace(req: Request, res: any): boolean {
  const workspaceDir = getPinnedUploadWorkspace(req);
  if (!sameWorkspace(getWorkspace(req), workspaceDir)) {
    res.status(409).json({
      detail: UPLOAD_WORKSPACE_CHANGED_DETAIL,
      code: "UPLOAD_WORKSPACE_CHANGED",
    });
    return false;
  }

  const expectedWorkspaceDir = getFormFieldValues(req.body?.expectedWorkspaceDir)[0];
  if (expectedWorkspaceDir && !sameWorkspace(expectedWorkspaceDir, workspaceDir)) {
    res.status(409).json({
      detail: UPLOAD_WORKSPACE_CHANGED_DETAIL,
      code: "UPLOAD_WORKSPACE_CHANGED",
    });
    return false;
  }

  return true;
}

function requireWorkspaceWrite(req: Request, res: any): boolean {
  const session = (req as any).userSession as UserSession;
  if (canWriteActiveWorkspace(session)) {
    return true;
  }
  res.status(403).json({ detail: "Active team role is read-only" });
  return false;
}

function maybeRecordTeamActivity(
  req: Request,
  input: {
    type:
      | "file_saved"
      | "entry_created"
      | "entry_deleted"
      | "entry_renamed"
      | "entry_copied";
    payload: Record<string, unknown>;
  }
): void {
  const session = (req as any).userSession as UserSession;
  const team = resolveActiveTeam(session);
  if (!team) {
    return;
  }
  getTeamManager(session).appendActivity(team.id, {
    type: input.type,
    username: session.username,
    payload: input.payload,
  });
  pushTeamSnapshot(session, team.id);
}

interface FileNode {
  name: string;
  path: string;
  type: "file" | "directory";
  children?: FileNode[];
}

function normalizeUploadPath(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const slashNormalized = value.replace(/\\/g, "/");
  if (
    !slashNormalized ||
    slashNormalized.includes("\0") ||
    path.posix.isAbsolute(slashNormalized) ||
    /^[A-Za-z]:/.test(slashNormalized)
  ) {
    return null;
  }

  const normalized = slashNormalized
    .split("/")
    .filter((part) => part.length > 0)
    .join("/");

  if (
    !normalized ||
    normalized.split("/").some((part) => part === "." || part === "..")
  ) {
    return null;
  }

  return normalized;
}

function getFormFieldValues(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  return typeof value === "string" ? [value] : [];
}

function joinUploadTarget(targetPath: unknown, filePath: unknown): string | null {
  const fileRelPath = normalizeUploadPath(filePath);
  if (!fileRelPath) {
    return null;
  }

  if (typeof targetPath !== "string" || !targetPath.trim()) {
    return fileRelPath;
  }

  const targetRelPath = normalizeUploadPath(targetPath);
  if (!targetRelPath) {
    return null;
  }

  return `${targetRelPath}/${fileRelPath}`;
}

const ACTIVE_UPLOAD_STORE_NAMES = new Set([
  ".checkpoints",
  ".history",
  ".team",
  ".codex",
  ".omx",
  ".crewforge",
  ".git",
]);

class UploadPathError extends Error {
  readonly code = "UPLOAD_INVALID_PATH";
  readonly status = 400;
  constructor(message = "Invalid upload path") {
    super(message);
    this.name = "UploadPathError";
  }
}

function assertUploadTargetAllowed(relativePath: string): void {
  if (ACTIVE_UPLOAD_STORE_NAMES.has(relativePath.split("/")[0])) {
    throw new UploadPathError("Upload target is reserved for workspace metadata");
  }
}

function assertUploadBatchHasNoPrefixCollisions(relativePaths: string[]): void {
  const sorted = [...relativePaths].sort((a, b) => a.localeCompare(b));
  for (let index = 0; index < sorted.length - 1; index += 1) {
    if (sorted[index + 1].startsWith(`${sorted[index]}/`)) {
      throw new UploadPathError("Upload batch contains conflicting file and child paths");
    }
  }
}

function assertUploadTargetWritable(workspaceDir: string, relativePath: string, fullPath: string): void {
  let cursor = path.resolve(workspaceDir);
  const parts = relativePath.split("/");
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part);
    if (!fs.existsSync(cursor)) break;
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink()) {
      throw new UploadPathError("Upload path crosses a symbolic link");
    }
    const final = index === parts.length - 1;
    if (!final && !stat.isDirectory()) {
      throw new UploadPathError("Upload parent is not a writable directory");
    }
    if (final && !stat.isFile()) {
      throw new UploadPathError("Upload target is not a regular file");
    }
  }

  let parent = path.dirname(fullPath);
  while (!fs.existsSync(parent)) {
    const next = path.dirname(parent);
    if (next === parent) throw new UploadPathError();
    parent = next;
  }

  const parentStat = fs.lstatSync(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw new UploadPathError("Upload parent is not a writable directory");
  }
}

function buildTree(dirPath: string): FileNode[] {
  return buildWorkspaceFileTree(dirPath);
}

function getDownloadName(relPath: string, isDirectory: boolean): string {
  const baseName = path.basename(relPath) || "download";
  return isDirectory ? `${baseName}.zip` : baseName;
}

function buildAttachmentHeader(filename: string): string {
  const asciiFallback =
    filename
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\]/g, "_")
      .trim() || "download";
  const encoded = encodeURIComponent(filename)
    .replace(/['()]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/\*/g, "%2A");
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function getTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function buildConflictSourcePayload(
  req: Request,
  relPath: string,
  options?: {
    version?: string;
    updatedAt?: number;
    preferredActor?: string | null;
  }
): {
  source: "team_member" | "external" | "assistant_tool" | "unknown";
  actor?: string;
} {
  const session = (req as any).userSession as UserSession;
  const activeTeam = resolveActiveTeam(session);
  const preferredActor = options?.preferredActor?.trim();

  if (preferredActor && preferredActor !== session.username) {
    return {
      source: "team_member",
      actor: preferredActor,
    };
  }

  const knownMutation = lookupKnownFileMutation(session.workspaceDir, relPath, {
    version: options?.version,
    mtimeMs: options?.updatedAt,
  });
  if (knownMutation?.source === "assistant_tool") {
    return {
      source: "assistant_tool",
      ...(knownMutation.actor ? { actor: knownMutation.actor } : {}),
    };
  }

  if (!activeTeam) {
    return { source: "external" };
  }

  const activeClaim = activeTeam.claims.find(
    (claim) => claim.path === relPath && claim.username !== session.username
  );
  if (activeClaim) {
    return {
      source: "team_member",
      actor: activeClaim.username,
    };
  }

  const activePresence = activeTeam.presence.find(
    (entry) =>
      entry.online &&
      entry.username !== session.username &&
      entry.activeFilePath === relPath
  );
  if (activePresence) {
    return {
      source: "team_member",
      actor: activePresence.username,
    };
  }

  const activityActor = activeTeam.activity.find((entry) => {
    const payloadPath =
      entry.payload && typeof entry.payload.path === "string"
        ? entry.payload.path
        : undefined;
    return (
      entry.type === "file_saved" &&
      entry.username !== session.username &&
      payloadPath === relPath &&
      (typeof options?.updatedAt !== "number" ||
        Math.abs(entry.createdAt - options.updatedAt) < 10_000)
    );
  });
  if (activityActor) {
    return {
      source: "team_member",
      actor: activityActor.username,
    };
  }

  const hasOtherOnlineMembers = activeTeam.presence.some(
    (entry) => entry.online && entry.username !== session.username
  );
  if (hasOtherOnlineMembers) {
    return { source: "unknown" };
  }

  return { source: "external" };
}

function sendRustCoreError(res: any, error: RustCoreError): void {
  res.status(error.status).json({
    detail: error.message,
    code: error.code,
    ...(error.size !== undefined ? { size: error.size } : {}),
    ...(error.maxBytes !== undefined ? { maxBytes: error.maxBytes } : {}),
  });
}

function quickOpenNodeFallback(
  workspaceDir: string,
  query: string,
  limit: number,
  includeDirectories: boolean,
): { entries: Array<{ path: string; name: string; type: "file" | "directory"; score: number }>; truncated: boolean } {
  const tree = buildWorkspaceFileTree(workspaceDir, { maxNodes: 8_000, maxDepth: 12 });
  const normalized = query.trim().toLowerCase();
  const entries: Array<{ path: string; name: string; type: "file" | "directory"; score: number }> = [];
  const visit = (nodes: FileNode[]) => {
    for (const node of nodes) {
      if (node.type === "file" || includeDirectories) {
        const lowerName = node.name.toLowerCase();
        const lowerPath = node.path.toLowerCase();
        let score = 0;
        if (!normalized) {
          score = 1000 - (node.path.split("/").length - 1) * 10;
        } else if (lowerName === normalized) {
          score = 10_000;
        } else if (lowerName.startsWith(normalized)) {
          score = 8_000 - lowerName.length;
        } else if (lowerName.includes(normalized)) {
          score = 6_000 - lowerName.length;
        } else if (lowerPath.includes(normalized)) {
          score = 4_000 - lowerPath.length;
        } else {
          score = -1;
        }
        if (score >= 0) {
          entries.push({ path: node.path, name: node.name, type: node.type, score });
        }
      }
      if (node.children?.length) visit(node.children);
    }
  };
  visit(tree);
  entries.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  const truncated = entries.length > limit;
  return { entries: entries.slice(0, limit), truncated };
}

// GET /core-status
filesRouter.get("/core-status", async (req, res) => {
  const remote = getRemoteWorkspace(req);
  if (remote) {
    return res.json({
      mode: remote.accelerated ? "remote-rust-core" : "remote-ssh-sftp",
      connected: sshConnectionPool.isConnected(remote.connectionId),
      remote,
    });
  }
  try {
    const health = await rustCoreClient.health();
    return res.json({
      mode: health ? "rust-sidecar" : "node-fallback",
      ...(health ? { health } : {}),
    });
  } catch {
    return res.json({ mode: "node-fallback" });
  }
});

// GET /children?path=&cursor=&limit=  (VS Code style single-level lazy listing)
filesRouter.get("/children", async (req, res) => {
  const remote = getRemoteWorkspace(req);
  const workspaceDir = getWorkspace(req);
  const relPath = typeof req.query.path === "string" ? req.query.path : "";
  const cursorRaw = Number(req.query.cursor ?? 0);
  const cursor = Number.isFinite(cursorRaw) && cursorRaw > 0 ? Math.floor(cursorRaw) : 0;
  const limitRaw = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
  const limit = limitRaw !== undefined && Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : undefined;

  if (remote) {
    try {
      return res.json(await remoteListDir(remote, relPath, { cursor, limit, includeHidden: false }));
    } catch (err) {
      return sendRemoteSshError(res, err);
    }
  }

  try { fs.mkdirSync(workspaceDir, { recursive: true }); } catch { /* ignore */ }
  if (!fs.existsSync(workspaceDir)) {
    return res.json({ path: "", entries: [], totalCount: 0, truncated: false });
  }

  try {
    const rustListing = await rustCoreClient.listDir({
      workspaceDir,
      path: relPath,
      cursor,
      limit,
      includeHidden: false,
    });
    if (rustListing) {
      return res.json(rustListing);
    }
  } catch (err) {
    if (err instanceof RustCoreError) {
      return sendRustCoreError(res, err);
    }
    // Fall through to Node single-level fallback on transport failure.
  }

  try {
    if (relPath) safePathUtil(relPath, workspaceDir);
    return res.json(listWorkspaceDirectory(workspaceDir, relPath, { cursor, limit, includeHidden: false }));
  } catch (e: any) {
    const status = e.message === "Path traversal denied" ? 403 : e.code === "ENOENT" ? 404 : 500;
    return res.status(status).json({ detail: e.message });
  }
});

// GET /quick-open?q=&limit=&includeDirectories=
filesRouter.get("/quick-open", async (req, res) => {
  const remote = getRemoteWorkspace(req);
  const workspaceDir = getWorkspace(req);
  const query = typeof req.query.q === "string" ? req.query.q.slice(0, 300) : "";
  const limitRaw = Number(req.query.limit ?? 50);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
  const includeDirectories = req.query.includeDirectories === "true" || req.query.includeDirectories === "1";

  if (remote) {
    try {
      return res.json(await remoteQuickOpen(remote, query, limit));
    } catch (err) {
      return sendRemoteSshError(res, err);
    }
  }

  if (!fs.existsSync(workspaceDir)) {
    return res.json({ entries: [], truncated: false });
  }

  try {
    const rustResult = await rustCoreClient.quickOpen({
      workspaceDir,
      query,
      limit,
      includeDirectories,
    });
    if (rustResult) {
      return res.json(rustResult);
    }
  } catch (err) {
    if (err instanceof RustCoreError) {
      return sendRustCoreError(res, err);
    }
  }

  try {
    return res.json(quickOpenNodeFallback(workspaceDir, query, limit, includeDirectories));
  } catch (e: any) {
    return res.status(500).json({ detail: e.message });
  }
});

// POST /stat-batch  { paths: string[] }
filesRouter.post("/stat-batch", async (req, res) => {
  const remote = getRemoteWorkspace(req);
  const workspaceDir = getWorkspace(req);
  const rawPaths = Array.isArray(req.body?.paths)
    ? req.body.paths.filter((item: unknown): item is string => typeof item === "string").slice(0, 500)
    : [];

  if (rawPaths.length === 0) {
    return res.json({ entries: [] });
  }
  if (remote) {
    try {
      return res.json(await remoteStatBatch(remote, rawPaths));
    } catch (err) {
      return sendRemoteSshError(res, err);
    }
  }
  if (!fs.existsSync(workspaceDir)) {
    return res.json({ entries: [] });
  }

  try {
    const rustStats = await rustCoreClient.statBatch(workspaceDir, rawPaths);
    if (rustStats) {
      return res.json(rustStats);
    }
  } catch (err) {
    if (err instanceof RustCoreError) {
      return sendRustCoreError(res, err);
    }
  }

  const entries = rawPaths.map((relPath: string) => {
    try {
      const full = safePathUtil(relPath, workspaceDir);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) return { path: relPath, exists: false };
      const type = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : undefined;
      return {
        path: relPath,
        exists: Boolean(type),
        ...(type ? { type } : {}),
        ...(type === "file" ? { size: stat.size } : {}),
        mtimeMs: stat.mtimeMs,
      };
    } catch {
      return { path: relPath, exists: false };
    }
  });
  return res.json({ entries });
});

// GET /tree
filesRouter.get("/tree", (req, res) => {
  const workspaceDir = getWorkspace(req);
  try { fs.mkdirSync(workspaceDir, { recursive: true }); } catch { /* ignore */ }
  if (!fs.existsSync(workspaceDir)) {
    return res.json([]);
  }
  res.json(buildTree(workspaceDir));
});

// GET /git-status
// Uses fixed git arguments so the UI can inspect repository state without
// exposing a general-purpose command execution endpoint.
filesRouter.get("/git-status", async (req, res) => {
  const remote = getRemoteWorkspace(req);
  if (remote) {
    return res.json(await remoteReadGitStatus(remote));
  }
  const workspaceDir = getWorkspace(req);
  try {
    return res.json(await readGitStatusAsync(workspaceDir));
  } catch {
    return res.json({
      isRepo: false,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      entries: [],
      updatedAt: Date.now(),
    });
  }
});

// GET /git-diff?path=relative/file
filesRouter.get("/git-diff", async (req, res) => {
  const relPath = typeof req.query.path === "string" ? req.query.path.trim() : "";
  if (!relPath) return res.status(400).json({ detail: "path required" });

  const remote = getRemoteWorkspace(req);
  if (remote) {
    try {
      return res.json(await remoteReadGitDiff(remote, relPath));
    } catch (err) {
      return sendRemoteSshError(res, err);
    }
  }

  const workspaceDir = getWorkspace(req);
  try {
    const fullPath = safePathUtil(relPath, workspaceDir);
    const runDiff = (args: string[]): string => {
      try {
        return execFileSync("git", args, {
          cwd: workspaceDir,
          encoding: "utf-8",
          timeout: 10_000,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error: any) {
        return String(error?.stdout || "");
      }
    };

    let diff = runDiff(["diff", "HEAD", "--no-ext-diff", "--unified=40", "--", relPath]);
    if (!diff && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      diff = runDiff(["diff", "--no-index", "--unified=40", process.platform === "win32" ? "NUL" : "/dev/null", fullPath]);
      diff = diff.replaceAll(fullPath, relPath);
    }

    const original = readHeadDiffSource(workspaceDir, relPath);
    const modified = readWorkspaceDiffSource(fullPath);

    return res.json({
      path: relPath,
      diff,
      hasChanges: Boolean(diff.trim()),
      original: original.content,
      modified: modified.content,
      isBinary: original.binary || modified.binary,
      isTooLarge: original.tooLarge || modified.tooLarge,
      updatedAt: Date.now(),
    });
  } catch (error: any) {
    return res.status(error?.message === "Path traversal denied" ? 403 : 400).json({
      detail: error?.message || "Failed to load git diff",
    });
  }
});

// GET /search?query=xxx
// Uses the ripgrep binary bundled with the backend package. The process runs
// locally, honors ignore files by default, and is cancelled when the client leaves.
filesRouter.get("/search", async (req, res) => {
  const query = typeof req.query.query === "string" ? req.query.query.trim() : "";
  if (!query) return res.json({ results: [] });

  const remote = getRemoteWorkspace(req);
  if (remote) {
    const controller = new AbortController();
    const abortSearch = () => controller.abort();
    req.once("aborted", abortSearch);
    res.once("close", abortSearch);
    try {
      const response = await remoteSearchContent(remote, {
        query,
        scopePath: typeof req.query.scopePath === "string" ? req.query.scopePath.trim() : undefined,
        isRegex: req.query.isRegex === "true",
        matchCase: req.query.matchCase === "true",
        wholeWord: req.query.wholeWord === "true",
        maxResults: 500,
        signal: controller.signal,
      });
      if (!controller.signal.aborted) return res.json(response);
      return;
    } catch (err) {
      if (controller.signal.aborted) return;
      return sendRemoteSshError(res, err);
    } finally {
      req.off("aborted", abortSearch);
      res.off("close", abortSearch);
    }
  }

  const workspaceDir = getWorkspace(req);
  const requestedScope =
    typeof req.query.scopePath === "string" ? req.query.scopePath.trim() : "";
  let scopePath = "";
  try {
    const fullScope = safePathUtil(requestedScope || ".", workspaceDir);
    if (!fs.existsSync(fullScope)) {
      return res.status(404).json({ detail: "Search path not found" });
    }
    scopePath = path.relative(workspaceDir, fullScope).split(path.sep).join("/");
  } catch (error: any) {
    return res.status(error?.message === "Path traversal denied" ? 403 : 400).json({
      detail: error?.message || "Invalid search path",
    });
  }

  const controller = new AbortController();
  const abortSearch = () => controller.abort();
  req.once("aborted", abortSearch);
  res.once("close", abortSearch);

  try {
    const response = await searchWorkspace({
      workspaceDir,
      query,
      scopePath,
      isRegex: req.query.isRegex === "true",
      matchCase: req.query.matchCase === "true",
      wholeWord: req.query.wholeWord === "true",
      include: typeof req.query.include === "string" ? req.query.include : undefined,
      exclude: typeof req.query.exclude === "string" ? req.query.exclude : undefined,
      useIgnoreFiles: req.query.useIgnoreFiles !== "false",
      maxResults: 1000,
      signal: controller.signal,
    });
    if (!controller.signal.aborted) return res.json(response);
  } catch (error) {
    if (
      controller.signal.aborted ||
      (error instanceof WorkspaceSearchError && error.code === "ABORTED")
    ) {
      return;
    }
    return res.status(400).json({
      detail: error instanceof Error ? error.message : "Workspace search failed",
    });
  } finally {
    req.off("aborted", abortSearch);
    res.off("close", abortSearch);
  }
});

// GET /changes?since=timestamp&sinceSeq=seq
filesRouter.get("/changes", async (req, res) => {
  const remote = getRemoteWorkspace(req);
  const workspaceDir = getWorkspace(req);
  const since = getTimestamp(req.query.since);
  const sinceSeqRaw = req.query.sinceSeq !== undefined ? Number(req.query.sinceSeq) : undefined;
  const hasSinceSeq = sinceSeqRaw !== undefined && Number.isFinite(sinceSeqRaw) && sinceSeqRaw >= 0;

  if (since === null && !hasSinceSeq) {
    return res.status(400).json({ detail: "since or sinceSeq required" });
  }

  if (remote) {
    const latestSeq = remoteMutationBus.currentSeq(remote);
    const connected = sshConnectionPool.isConnected(remote.connectionId);
    return res.json({
      changed: hasSinceSeq ? latestSeq > Math.floor(sinceSeqRaw!) : false,
      latestMtime: since ?? Date.now(),
      latestSeq,
      overflow: false,
      dirtyDirs: [],
      changedFiles: [],
      watcherActive: connected,
      remote: true,
    });
  }

  try {
    fs.mkdirSync(workspaceDir, { recursive: true });
  } catch {
    // ignore
  }

  if (!fs.existsSync(workspaceDir)) {
    return res.json({ changed: false, latestMtime: since ?? Date.now(), latestSeq: hasSinceSeq ? sinceSeqRaw : 0 });
  }

  // Prefer Rust native OS watcher (O(1) ring buffer read, zero disk walk).
  try {
    if (hasSinceSeq) {
      const poll = await rustCoreClient.watchPoll(workspaceDir, Math.floor(sinceSeqRaw!));
      if (poll) {
        const latestEventMtime = poll.events.reduce((max, ev) => Math.max(max, ev.mtimeMs || 0), 0);
        return res.json({
          changed: poll.changed,
          latestMtime: Math.max(since ?? 0, latestEventMtime || Date.now()),
          latestSeq: poll.latestSeq,
          overflow: poll.overflow,
          dirtyDirs: poll.dirtyDirs,
          changedFiles: poll.changedFiles,
          watcherActive: true,
        });
      }
    } else if (rustCoreClient.isAvailable()) {
      // Legacy caller passed only `since`: subscribe watcher and report current cursor
      // without performing a recursive disk walk.
      const sub = await rustCoreClient.watchSubscribe(workspaceDir);
      if (sub) {
        const poll = await rustCoreClient.watchPoll(workspaceDir, 0);
        if (poll) {
          const relevant = poll.events.filter((ev) => ev.mtimeMs > (since ?? 0));
          const latestEventMtime = relevant.reduce((max, ev) => Math.max(max, ev.mtimeMs || 0), since ?? 0);
          return res.json({
            changed: relevant.length > 0,
            latestMtime: Math.max(since ?? 0, latestEventMtime),
            latestSeq: poll.latestSeq,
            overflow: poll.overflow,
            dirtyDirs: [...new Set(relevant.map((ev) => ev.parentDir))],
            changedFiles: [...new Set(relevant.map((ev) => ev.path).filter(Boolean))],
            watcherActive: sub.active,
          });
        }
      }
    }
  } catch {
    // Fall through to bounded Node fallback on sidecar transport error.
  }

  const effectiveSince = since ?? 0;
  let latestMtime = 0;
  let changed = false;
  let visitedCount = 0;
  const visitedDirs = new Set<string>();

  const canonicalKey = (dirPath: string): string | null => {
    try {
      const real = fs.realpathSync.native(dirPath);
      return process.platform === "win32" ? real.toLowerCase() : real;
    } catch {
      return null;
    }
  };

  try {
    const rootStat = fs.lstatSync(workspaceDir);
    latestMtime = Math.max(latestMtime, rootStat.mtimeMs);
    changed = rootStat.mtimeMs > effectiveSince;
  } catch {
    return res.json({ changed: false, latestMtime: effectiveSince });
  }

  const rootKey = canonicalKey(workspaceDir);
  if (rootKey) visitedDirs.add(rootKey);

  // Bounded BFS without following symlinks/junctions or descending into huge
  // dependency folders (fallback when Rust native watcher is inactive).
  const queue: Array<{ dirPath: string; depth: number }> = changed ? [] : [{ dirPath: workspaceDir, depth: 0 }];
  for (let head = 0; head < queue.length && !changed && visitedCount < CHANGE_SCAN_MAX_NODES; head += 1) {
    const { dirPath, depth } = queue[head];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (changed || visitedCount >= CHANGE_SCAN_MAX_NODES) break;
      const name = entry.name;
      if (!name || name.startsWith(".")) continue;
      const lower = name.toLowerCase();
      if (CHANGE_SCAN_IGNORED_DIRS.has(lower)) continue;
      if (entry.isSymbolicLink()) continue;

      visitedCount += 1;
      const absolutePath = path.join(dirPath, name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absolutePath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;

      latestMtime = Math.max(latestMtime, stat.mtimeMs);
      if (stat.mtimeMs > effectiveSince) {
        changed = true;
        break;
      }

      if (stat.isDirectory() && depth < CHANGE_SCAN_MAX_DEPTH) {
        const key = canonicalKey(absolutePath);
        if (key && !visitedDirs.has(key)) {
          visitedDirs.add(key);
          queue.push({ dirPath: absolutePath, depth: depth + 1 });
        }
      }
    }
  }

  return res.json({
    changed,
    latestMtime: Math.max(latestMtime, effectiveSince),
    watcherActive: false,
  });
});

// GET /read?path=xxx
filesRouter.get("/read", async (req, res) => {
  const relPath = req.query.path as string;
  if (!relPath) return res.status(400).json({ detail: "path required" });
  const remote = getRemoteWorkspace(req);
  const workspaceDir = getWorkspace(req);

  if (remote) {
    try {
      const read = await remoteReadFile(remote, relPath, MAX_EDITOR_READ_BYTES);
      const sourceInfo = lookupKnownFileMutation(workspaceDir, relPath, {
        version: read.version,
        mtimeMs: read.updatedAt,
      });
      return res.json({
        path: relPath,
        content: read.content,
        version: read.version,
        updatedAt: read.updatedAt,
        ...(sourceInfo
          ? {
              source: sourceInfo.source === "assistant_tool" ? "assistant_tool" : sourceInfo.source,
              ...(sourceInfo.actor ? { actor: sourceInfo.actor } : {}),
            }
          : {}),
      });
    } catch (err) {
      return sendRemoteSshError(res, err);
    }
  }

  try {
    const rustRead = await rustCoreClient.readFile({
      workspaceDir,
      path: relPath,
      maxBytes: MAX_EDITOR_READ_BYTES,
    });
    if (rustRead) {
      const sourceInfo = lookupKnownFileMutation(workspaceDir, relPath, {
        version: rustRead.version,
        mtimeMs: rustRead.updatedAt,
      });
      return res.json({
        path: relPath,
        content: rustRead.content,
        version: rustRead.version,
        updatedAt: rustRead.updatedAt,
        ...(sourceInfo
          ? {
              source:
                sourceInfo.source === "assistant_tool"
                  ? "assistant_tool"
                  : sourceInfo.source,
              ...(sourceInfo.actor ? { actor: sourceInfo.actor } : {}),
            }
          : {}),
      });
    }
  } catch (err) {
    if (err instanceof RustCoreError) {
      return sendRustCoreError(res, err);
    }
    // Fall through to Node fallback on transport failure.
  }

  try {
    const full = safePathUtil(relPath, workspaceDir);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(full);
    } catch {
      return res.status(404).json({ detail: "File not found" });
    }
    if (stat.isSymbolicLink()) {
      return res.status(403).json({ detail: "Symbolic links cannot be opened in editor", code: "SYMLINK_DENIED" });
    }
    if (!stat.isFile()) {
      return res.status(404).json({ detail: "File not found" });
    }
    if (stat.size > MAX_EDITOR_READ_BYTES) {
      return res.status(413).json({
        detail: `File is too large to open in editor (${(stat.size / (1024 * 1024)).toFixed(1)} MB > ${MAX_EDITOR_READ_BYTES / (1024 * 1024)} MB)`,
        code: "FILE_TOO_LARGE",
        size: stat.size,
        maxBytes: MAX_EDITOR_READ_BYTES,
      });
    }
    const bytes = fs.readFileSync(full);
    const probeLen = Math.min(bytes.byteLength, 8192);
    if (bytes.subarray(0, probeLen).includes(0)) {
      return res.status(415).json({
        detail: "Binary file cannot be opened as text",
        code: "BINARY_FILE",
        size: stat.size,
      });
    }
    const content = bytes.toString("utf-8");
    const version = buildFileVersion(content);
    const sourceInfo = lookupKnownFileMutation(workspaceDir, relPath, {
      version,
      mtimeMs: stat.mtimeMs,
    });
    res.json({
      path: relPath,
      content,
      version,
      updatedAt: stat.mtimeMs,
      ...(sourceInfo
        ? {
            source:
              sourceInfo.source === "assistant_tool"
                ? "assistant_tool"
                : sourceInfo.source,
            ...(sourceInfo.actor ? { actor: sourceInfo.actor } : {}),
          }
        : {}),
    });
  } catch (e: any) {
    res.status(e.message === "Path traversal denied" ? 403 : 500).json({ detail: e.message });
  }
});

// GET /definition?symbol=xxx&currentPath=yyy
filesRouter.get("/context-symbols", async (req, res) => {
  const workspaceDir = getWorkspace(req);
  if (req.query.expectedWorkspaceDir !== workspaceDir) return res.status(409).json({ detail: "Workspace changed; search symbols again" });
  const query = typeof req.query.query === "string" ? req.query.query : "";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  const closed = () => { if (!res.writableEnded) controller.abort(); };
  res.on("close", closed);
  try { return res.json({ workspaceDir, ...(await searchContextSymbols(workspaceDir, query, controller.signal)) }); }
  catch (error) { if (!res.writableEnded) return res.status(controller.signal.aborted ? 408 : 500).json({ detail: controller.signal.aborted ? "Symbol search timed out; use a narrower name" : error instanceof Error ? error.message : "Symbol search failed" }); }
  finally { clearTimeout(timeout); res.off("close", closed); }
});

filesRouter.get("/definition", async (req, res) => {
  const symbol = typeof req.query.symbol === "string" ? req.query.symbol.trim() : "";
  const currentPath =
    typeof req.query.currentPath === "string" ? req.query.currentPath.trim() : undefined;

  if (!symbol) return res.status(400).json({ detail: "symbol required" });

  try {
    const pythonLocation = await findPythonDefinition(getWorkspace(req), currentPath, symbol);
    if (pythonLocation) return res.json(pythonLocation);
    const location = findDefinitionInWorkspace(getWorkspace(req), symbol, currentPath);
    if (!location) {
      return res.status(404).json({ detail: "Definition not found" });
    }
    return res.json(location);
  } catch (e: any) {
    return res.status(500).json({ detail: e.message });
  }
});

// GET /references?symbol=xxx&currentPath=yyy
filesRouter.get("/references", async (req, res) => {
  const symbol = typeof req.query.symbol === "string" ? req.query.symbol.trim() : "";
  const currentPath = typeof req.query.currentPath === "string" ? req.query.currentPath.trim() : undefined;
  if (!symbol) return res.status(400).json({ detail: "symbol required" });
  try {
    const pythonReferences = await findPythonReferences(getWorkspace(req), currentPath, symbol);
    if (pythonReferences.length) return res.json({ references: pythonReferences });
    return res.json({ references: findTypeScriptReferences(getWorkspace(req), currentPath, symbol) });
  } catch (e: any) {
    return res.status(500).json({ detail: e.message });
  }
});

// GET /semantic-status
filesRouter.get("/semantic-status", (req, res) => {
  try {
    return res.json(getTypeScriptLanguageServiceMetrics(getWorkspace(req)));
  } catch (e: any) {
    return res.status(500).json({ detail: e.message });
  }
});

// GET /download?path=xxx
filesRouter.get("/download", (req, res) => {
  const relPath = req.query.path as string;
  if (!relPath) return res.status(400).json({ detail: "path required" });

  try {
    const fullPath = safePathUtil(relPath, getWorkspace(req));
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ detail: "Not found" });
    }

    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      return res.status(400).json({ detail: "Symbolic links are not supported" });
    }

    if (stat.isFile()) {
      return res.download(fullPath, getDownloadName(relPath, false), (error) => {
        if (!error || res.headersSent) return;
        res.status(500).json({ detail: error.message });
      });
    }

    if (!stat.isDirectory()) {
      return res.status(400).json({ detail: "Unsupported file type" });
    }

    const archiveName = getDownloadName(relPath, true);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", buildAttachmentHeader(archiveName));

    const archiveRoot = path.basename(relPath) || "download";
    const zipStream = createDirectoryZipStream(fullPath, archiveRoot);

    zipStream.on("error", (error) => {
      if (!res.headersSent) {
        res.status(500).json({ detail: error.message });
        return;
      }
      res.destroy(error);
    });

    return zipStream.pipe(res);
  } catch (e: any) {
    res.status(e.message === "Path traversal denied" ? 403 : 500).json({ detail: e.message });
  }
});

// POST /write  { path, content }
filesRouter.post("/write", async (req, res) => {
  if (!requireWorkspaceWrite(req, res)) return;
  const { path: relPath, content, force, expectedVersion } = req.body;
  if (!relPath) return res.status(400).json({ detail: "path required" });
  try {
    const session = (req as any).userSession as UserSession;
    const remote = session.remoteWorkspace;
    const workspaceDir = getWorkspace(req);

    if (remote) {
      try {
        const result = await remoteWriteFile(
          remote,
          relPath,
          typeof content === "string" ? content : String(content ?? ""),
          {
            expectedVersion: typeof expectedVersion === "string" ? expectedVersion : undefined,
            force: Boolean(force),
          },
        );
        recordKnownFileMutation({
          workspaceDir,
          path: relPath,
          source: "user",
          actor: session.username,
          mtimeMs: result.updatedAt,
          version: result.version,
        });
        return res.json({
          status: "ok",
          version: result.version,
          updatedAt: result.updatedAt,
        });
      } catch (err) {
        if (err instanceof RemoteSshError && err.code === "FILE_VERSION_CONFLICT" && err.current) {
          return res.status(409).json({
            detail: "File changed since last load",
            code: "FILE_VERSION_CONFLICT",
            current: {
              content: err.current.content,
              version: err.current.version,
              updatedAt: err.current.updatedAt,
              source: "external",
            },
          });
        }
        return sendRemoteSshError(res, err);
      }
    }
    const team = resolveActiveTeam(session);
    if (team) {
      const existingClaim = team.claims.find((claim) => claim.path === relPath);
      if (existingClaim && existingClaim.username !== session.username && !force) {
        return res.status(409).json({
          detail: "File is claimed by another member",
          code: "TEAM_CLAIM_CONFLICT",
          claim: existingClaim,
        });
      }
    }

    let writeResult: { version: string; updatedAt: number } | null = null;
    try {
      const rustWrite = await rustCoreClient.writeFile({
        workspaceDir,
        path: relPath,
        content: typeof content === "string" ? content : String(content ?? ""),
        expectedVersion: typeof expectedVersion === "string" ? expectedVersion : undefined,
        force: Boolean(force),
        createParents: true,
        rejectHardlink: false,
      });
      if (rustWrite) {
        writeResult = { version: rustWrite.version, updatedAt: rustWrite.updatedAt };
      }
    } catch (err) {
      if (err instanceof RustCoreError) {
        if (err.code === "VERSION_CONFLICT" && err.current) {
          const conflictSource = buildConflictSourcePayload(req, relPath, {
            version: err.current.version,
            updatedAt: err.current.updatedAt,
          });
          return res.status(409).json({
            detail: "File changed since last load",
            code: "FILE_VERSION_CONFLICT",
            current: {
              content: err.current.content,
              version: err.current.version,
              updatedAt: err.current.updatedAt,
              source: conflictSource.source,
              ...(conflictSource.actor ? { actor: conflictSource.actor } : {}),
            },
          });
        }
        return sendRustCoreError(res, err);
      }
      // Fall through to Node fallback on transport failure.
    }

    if (!writeResult) {
      const full = safePathUtil(relPath, workspaceDir);
      const existedBeforeWrite = fs.existsSync(full);
      const currentContent =
        existedBeforeWrite && fs.statSync(full).isFile()
          ? fs.readFileSync(full, "utf-8")
          : "";
      const currentVersion = buildFileVersion(currentContent);
      if (
        existedBeforeWrite &&
        !force &&
        (typeof expectedVersion !== "string" || !expectedVersion || currentVersion !== expectedVersion)
      ) {
        const conflictSource = buildConflictSourcePayload(req, relPath, {
          version: currentVersion,
          updatedAt: fs.statSync(full).mtimeMs,
        });
        return res.status(409).json({
          detail: "File changed since last load",
          code: "FILE_VERSION_CONFLICT",
          current: {
            content: currentContent,
            version: currentVersion,
            updatedAt: fs.statSync(full).mtimeMs,
            source: conflictSource.source,
            ...(conflictSource.actor ? { actor: conflictSource.actor } : {}),
          },
        });
      }
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf-8");
      const nextVersion = buildFileVersion(content);
      const stat = fs.statSync(full);
      writeResult = { version: nextVersion, updatedAt: stat.mtimeMs };
    }

    recordKnownFileMutation({
      workspaceDir,
      path: relPath,
      source: "user",
      actor: session.username,
      mtimeMs: writeResult.updatedAt,
      version: writeResult.version,
    });
    maybeRecordTeamActivity(req, {
      type: "file_saved",
      payload: {
        path: relPath,
        source: "user",
        forced: Boolean(force),
        claimOwner:
          team?.claims.find((claim) => claim.path === relPath && claim.username !== session.username)
            ?.username || null,
      },
    });
    res.json({
      status: "ok",
      version: writeResult.version,
      updatedAt: writeResult.updatedAt,
    });
  } catch (e: any) {
    res.status(500).json({ detail: e.message });
  }
});

// POST /create  { path, is_directory }
filesRouter.post("/create", async (req, res) => {
  if (!requireWorkspaceWrite(req, res)) return;
  const { path: relPath, is_directory } = req.body;
  if (!relPath) return res.status(400).json({ detail: "path required" });
  const remote = getRemoteWorkspace(req);
  const workspaceDir = getWorkspace(req);
  if (remote) {
    try {
      await remoteCreateEntry(remote, relPath, Boolean(is_directory));
      return res.json({ status: "ok" });
    } catch (err) {
      return sendRemoteSshError(res, err);
    }
  }
  try {
    let handledByRust = false;
    try {
      const created = await rustCoreClient.createEntry(workspaceDir, relPath, Boolean(is_directory));
      if (created) handledByRust = true;
    } catch (err) {
      if (err instanceof RustCoreError) return sendRustCoreError(res, err);
    }
    if (!handledByRust) {
      const full = safePathUtil(relPath, workspaceDir);
      if (fs.existsSync(full)) {
        return res.status(409).json({ detail: "Already exists" });
      }
      if (is_directory) {
        fs.mkdirSync(full, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, "", "utf-8");
      }
    }
    notifyWorkspaceMutation({ workspaceDir, path: relPath, operation: "create", ...(is_directory ? { scope: "prefix" as const } : {}) });
    maybeRecordTeamActivity(req, {
      type: "entry_created",
      payload: {
        path: relPath,
        isDirectory: Boolean(is_directory),
      },
    });
    res.json({ status: "ok" });
  } catch (e: any) {
    res.status(500).json({ detail: e.message });
  }
});

// POST /copy  { source_path, target_directory }
filesRouter.post("/copy", async (req, res) => {
  if (!requireWorkspaceWrite(req, res)) return;
  const sourcePath = typeof req.body?.source_path === "string" ? req.body.source_path : "";
  const targetDirectory =
    typeof req.body?.target_directory === "string" ? req.body.target_directory : "";
  const remote = getRemoteWorkspace(req);
  const workspaceDir = getWorkspace(req);

  if (remote) {
    try {
      const result = await remoteCopyEntry(remote, sourcePath, targetDirectory);
      return res.json({ status: "ok", ...result });
    } catch (err) {
      return sendRemoteSshError(res, err);
    }
  }

  try {
    let result: { sourcePath: string; path: string; type: "file" | "directory" } | null = null;
    try {
      const rustCopied = await rustCoreClient.copyEntry(workspaceDir, sourcePath, targetDirectory);
      if (rustCopied) {
        result = {
          sourcePath: rustCopied.sourcePath || sourcePath,
          path: rustCopied.path,
          type: rustCopied.type,
        };
      }
    } catch (err) {
      if (err instanceof RustCoreError) return sendRustCoreError(res, err);
    }
    if (!result) {
      result = copyWorkspaceEntry(workspaceDir, sourcePath, targetDirectory);
    }
    notifyWorkspaceMutation({ workspaceDir, path: result.path, operation: "create", ...(result.type === "directory" ? { scope: "prefix" as const } : {}) });
    maybeRecordTeamActivity(req, {
      type: "entry_copied",
      payload: {
        sourcePath: result.sourcePath,
        path: result.path,
        isDirectory: result.type === "directory",
      },
    });
    return res.json({ status: "ok", ...result });
  } catch (error) {
    if (error instanceof CopyEntryError) {
      return res.status(error.status).json({ detail: error.message, code: error.code });
    }
    const message = error instanceof Error ? error.message : "Copy failed";
    return res
      .status(message === "Path traversal denied" ? 403 : 500)
      .json({ detail: message });
  }
});

// POST /move  { source_path, target_directory }
filesRouter.post("/move", async (req, res) => {
  if (!requireWorkspaceWrite(req, res)) return;
  const sourcePath = typeof req.body?.source_path === "string" ? req.body.source_path : "";
  const targetDirectory =
    typeof req.body?.target_directory === "string" ? req.body.target_directory : "";
  const remote = getRemoteWorkspace(req);
  const workspaceDir = getWorkspace(req);

  if (remote) {
    try {
      const result = await remoteMoveEntry(remote, sourcePath, targetDirectory);
      return res.json({ status: "ok", ...result });
    } catch (err) {
      return sendRemoteSshError(res, err);
    }
  }

  try {
    let result: { sourcePath: string; path: string; type: "file" | "directory" } | null = null;
    try {
      const rustMoved = await rustCoreClient.moveEntry(workspaceDir, sourcePath, targetDirectory);
      if (rustMoved) {
        result = {
          sourcePath: rustMoved.sourcePath || sourcePath,
          path: rustMoved.path,
          type: rustMoved.type,
        };
      }
    } catch (err) {
      if (err instanceof RustCoreError) return sendRustCoreError(res, err);
    }
    if (!result) {
      result = moveWorkspaceEntry(workspaceDir, sourcePath, targetDirectory);
    }
    if (result.sourcePath !== result.path) notifyWorkspaceMutation({ workspaceDir, path: result.path, previousPath: result.sourcePath, operation: "rename", ...(result.type === "directory" ? { scope: "prefix" as const } : {}) });
    maybeRecordTeamActivity(req, {
      type: "entry_renamed",
      payload: {
        oldPath: result.sourcePath,
        newPath: result.path,
      },
    });
    return res.json({ status: "ok", ...result });
  } catch (error) {
    if (error instanceof MoveEntryError) {
      return res.status(error.status).json({ detail: error.message, code: error.code });
    }
    const message = error instanceof Error ? error.message : "Move failed";
    return res
      .status(message === "Path traversal denied" ? 403 : 500)
      .json({ detail: message });
  }
});

// POST /upload multipart/form-data { targetPath, overwrite, files[], paths[] }
filesRouter.post("/upload", (req, res, next) => {
  if (!requireWorkspaceWrite(req, res)) return;
  (req as any).uploadWorkspaceDir = getWorkspace(req);

  createUploadMiddleware().array("files")(req, res, (error) => {
    if (error) {
      const message =
        error instanceof multer.MulterError
          ? error.message
          : error instanceof Error
          ? error.message
          : "Upload failed";
      return res.status(400).json({ detail: message });
    }
    if (!validatePinnedUploadWorkspace(req, res)) return;
    if (!requireWorkspaceWrite(req, res)) return;
    next();
  });
}, (req, res) => {
  const { targetPath } = req.body;
  const overwrite =
    req.body.overwrite === true ||
    req.body.overwrite === "true" ||
    req.body.overwrite === "1";
  const files = Array.isArray(req.files)
    ? (req.files as Express.Multer.File[])
    : [];
  const requestedPaths = getFormFieldValues(req.body.paths);
  let writtenCount = 0;
  let currentWritePath: string | undefined;

  if (files.length === 0) {
    return res.status(400).json({ detail: "files required" });
  }

  try {
    const session = (req as any).userSession as UserSession;
    const workspaceDir = getPinnedUploadWorkspace(req);
    assertMutationJournalReadable(workspaceDir);
    const seenPaths = new Set<string>();
    const prepared = files.map((file, index) => {
      const relPath = joinUploadTarget(
        targetPath,
        requestedPaths[index] || file.originalname
      );
      if (!relPath) {
        throw new UploadPathError();
      }
      assertUploadTargetAllowed(relPath);
      if (seenPaths.has(relPath)) {
        throw new UploadPathError("Duplicate upload path");
      }
      seenPaths.add(relPath);
      const fullPath = safePathUtil(relPath, workspaceDir);
      assertUploadTargetWritable(workspaceDir, relPath, fullPath);

      return {
        relPath,
        fullPath,
        content: file.buffer,
        recordMutation: safeMutationRelativePath(relPath) !== null,
      };
    });
    assertUploadBatchHasNoPrefixCollisions(prepared.map((file) => file.relPath));

    const conflicts = prepared
      .filter((file) => fs.existsSync(file.fullPath))
      .map((file) => file.relPath);

    if (conflicts.length > 0 && !overwrite) {
      return res.status(409).json({
        detail: "Upload target already exists",
        code: "UPLOAD_CONFLICT",
        conflicts,
      });
    }

    assertMutationJournalReadable(workspaceDir);

    fs.mkdirSync(workspaceDir, { recursive: true });
    for (const file of prepared) {
      currentWritePath = file.relPath;
      fs.mkdirSync(path.dirname(file.fullPath), { recursive: true });
      fs.writeFileSync(file.fullPath, file.content, overwrite ? undefined : { flag: "wx" });
      writtenCount += 1;

      if (!file.recordMutation) {
        currentWritePath = undefined;
        continue;
      }

      const stat = fs.statSync(file.fullPath);
      recordKnownFileMutation({
        workspaceDir,
        path: file.relPath,
        source: "user",
        actor: session.username,
        mtimeMs: stat.mtimeMs,
        version: buildFileVersion(file.content.toString("base64")),
      });
      currentWritePath = undefined;
    }

    maybeRecordTeamActivity(req, {
      type: "entry_created",
      payload: {
        path: typeof targetPath === "string" && targetPath.trim() ? targetPath.trim() : "",
        uploadedCount: prepared.length,
        overwrittenCount: conflicts.length,
      },
    });

    res.json({
      status: "ok",
      uploaded: prepared.length,
      overwritten: conflicts.length,
    });
  } catch (e: any) {
    if (e instanceof MutationJournalEvidenceError) {
      return res.status(writtenCount > 0 ? 500 : 422).json({ detail: e.message, code: e.code });
    }
    if (e instanceof UploadPathError) {
      return res.status(e.status).json({ detail: e.message, code: e.code });
    }
    if ((e as NodeJS.ErrnoException)?.code === "EEXIST") {
      if (writtenCount > 0) {
        return res.status(500).json({
          detail: "Upload partially failed after writing files",
          code: "UPLOAD_PARTIAL_FAILURE",
        });
      }
      return res.status(409).json({
        detail: "Upload target already exists",
        code: "UPLOAD_CONFLICT",
        conflicts: currentWritePath ? [currentWritePath] : [],
      });
    }
    const status = e.message === "Path traversal denied" ? 403 : 500;
    res.status(status).json({ detail: e.message });
  }
});

// DELETE /delete?path=xxx
filesRouter.delete("/delete", async (req, res) => {
  if (!requireWorkspaceWrite(req, res)) return;
  const relPath = req.query.path as string;
  if (!relPath) return res.status(400).json({ detail: "path required" });
  const remote = getRemoteWorkspace(req);
  const workspaceDir = getWorkspace(req);
  if (remote) {
    try {
      await remoteDeleteEntry(remote, relPath);
      return res.json({ status: "ok" });
    } catch (err) {
      return sendRemoteSshError(res, err);
    }
  }
  try {
    let scope: "prefix" | "file" | null = null;
    try {
      const rustDeleted = await rustCoreClient.deleteEntry(workspaceDir, relPath);
      if (rustDeleted) {
        scope = rustDeleted.type === "directory" ? "prefix" : "file";
      }
    } catch (err) {
      if (err instanceof RustCoreError) return sendRustCoreError(res, err);
    }
    if (!scope) {
      const full = safePathUtil(relPath, workspaceDir);
      if (!fs.existsSync(full)) {
        return res.status(404).json({ detail: "Not found" });
      }
      scope = fs.lstatSync(full).isDirectory() ? "prefix" : "file";
      fs.rmSync(full, { recursive: true, force: true });
    }
    notifyWorkspaceMutation({ workspaceDir, path: relPath, operation: "delete", ...(scope === "prefix" ? { scope } : {}) });
    maybeRecordTeamActivity(req, {
      type: "entry_deleted",
      payload: {
        path: relPath,
      },
    });
    res.json({ status: "ok" });
  } catch (e: any) {
    res.status(500).json({ detail: e.message });
  }
});

// POST /rename  { old_path, new_path }
filesRouter.post("/rename", async (req, res) => {
  if (!requireWorkspaceWrite(req, res)) return;
  const { old_path, new_path } = req.body;
  if (!old_path || !new_path) return res.status(400).json({ detail: "paths required" });
  const remote = getRemoteWorkspace(req);
  if (remote) {
    try {
      await remoteRenameEntry(remote, old_path, new_path);
      return res.json({ status: "ok" });
    } catch (err) {
      return sendRemoteSshError(res, err);
    }
  }
  try {
    const wsDir = getWorkspace(req);
    let scope: "prefix" | "file" | null = null;
    try {
      const rustRenamed = await rustCoreClient.renameEntry(wsDir, old_path, new_path);
      if (rustRenamed) {
        scope = rustRenamed.type === "directory" ? "prefix" : "file";
      }
    } catch (err) {
      if (err instanceof RustCoreError) return sendRustCoreError(res, err);
    }
    if (!scope) {
      const oldFull = safePathUtil(old_path, wsDir);
      const newFull = safePathUtil(new_path, wsDir);
      if (!fs.existsSync(oldFull)) {
        return res.status(404).json({ detail: "Source not found" });
      }
      if (fs.existsSync(newFull)) {
        return res.status(409).json({ detail: "Target already exists" });
      }
      scope = fs.lstatSync(oldFull).isDirectory() ? "prefix" : "file";
      fs.mkdirSync(path.dirname(newFull), { recursive: true });
      fs.renameSync(oldFull, newFull);
    }
    notifyWorkspaceMutation({ workspaceDir: wsDir, path: new_path, previousPath: old_path, operation: "rename", ...(scope === "prefix" ? { scope } : {}) });
    maybeRecordTeamActivity(req, {
      type: "entry_renamed",
      payload: {
        oldPath: old_path,
        newPath: new_path,
      },
    });
    res.json({ status: "ok" });
  } catch (e: any) {
    res.status(500).json({ detail: e.message });
  }
});
