import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ClientChannel, SFTPWrapper } from "ssh2";
import type {
  CoreEntryMutationResponse,
  CoreListDirResponse,
  CoreQuickOpenResponse,
  CoreReadFileResponse,
  CoreSearchContentResponse,
  CoreStatBatchEntry,
  CoreWatchPollResponse,
  CoreWriteFileResponse,
} from "../core/rustCoreClient.js";
import { shellQuotePosix } from "./remotePathGuard.js";
import { sshConnectionPool } from "./sshConnectionPool.js";
import { RemoteSshError } from "./types.js";

const TOKEN_ENV_NAME = "CROWNFORGE_CORE_TOKEN";
const TOKEN_HEADER = "X-CrownForge-Core-Token";
const HANDSHAKE_TIMEOUT_MS = 12_000;
const REQUEST_TIMEOUT_MS = 20_000;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(moduleDir, "..", "..");

export type RemoteLinuxArch = "x86_64" | "aarch64";

export function resolveRemoteCoreBinaryForArch(arch: RemoteLinuxArch): string | null {
  const envOverride = arch === "x86_64"
    ? process.env.CROWNFORGE_REMOTE_CORE_BIN_X86_64
    : process.env.CROWNFORGE_REMOTE_CORE_BIN_AARCH64;
  const candidates = [
    envOverride,
    path.join(backendRoot, "vendor", "core", "remote", `crownforge-core-linux-${arch}`),
  ].filter((item): item is string => Boolean(item && item.trim()));

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

function sftpUploadFile(sftp: SFTPWrapper, localPath: string, remotePath: string, mode = 0o700): Promise<void> {
  return new Promise((resolve, reject) => {
    const read = fs.createReadStream(localPath);
    const write = sftp.createWriteStream(remotePath, { mode });
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) {
        try { read.destroy(); } catch { /* ignore */ }
        try { write.destroy(); } catch { /* ignore */ }
        reject(err);
      } else {
        resolve();
      }
    };
    read.once("error", done);
    write.once("error", done);
    write.once("close", () => done());
    read.pipe(write);
  });
}

function sftpChmod(sftp: SFTPWrapper, remotePath: string, mode: number): Promise<void> {
  return new Promise((resolve) => {
    sftp.chmod(remotePath, mode, () => resolve());
  });
}

function sftpStatExists(sftp: SFTPWrapper, remotePath: string): Promise<boolean> {
  return new Promise((resolve) => {
    sftp.lstat(remotePath, (err) => resolve(!err));
  });
}

function sftpRenameFile(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const fallbackRename = () => {
      sftp.rename(from, to, (err) => (err ? reject(err) : resolve()));
    };
    if (typeof (sftp as any).ext_openssh_rename === "function") {
      try {
        (sftp as any).ext_openssh_rename(from, to, (err: Error | null | undefined) => {
          if (!err) return resolve();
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

/**
 * HTTP client speaking the exact crownforge-core v1 protocol over an SSH
 * `direct-tcpip` (`forwardOut`) tunnel to remote `127.0.0.1:<remotePort>`.
 * Zero external ports are opened on the remote host.
 */
export class RemoteCoreClient {
  readonly connectionId: string;
  readonly remotePort: number;
  readonly remotePid: number;
  readonly arch: RemoteLinuxArch;
  private readonly token: string;
  private readonly channel: ClientChannel;
  private closed = false;

  constructor(options: {
    connectionId: string;
    remotePort: number;
    remotePid: number;
    arch: RemoteLinuxArch;
    token: string;
    channel: ClientChannel;
  }) {
    this.connectionId = options.connectionId;
    this.remotePort = options.remotePort;
    this.remotePid = options.remotePid;
    this.arch = options.arch;
    this.token = options.token;
    this.channel = options.channel;
    this.channel.once("close", () => {
      this.closed = true;
    });
    this.channel.once("error", () => {
      this.closed = true;
    });
  }

  isActive(): boolean {
    return !this.closed && sshConnectionPool.isConnected(this.connectionId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    // Closing stdin causes remote crownforge-core to gracefully self-exit (zero orphans).
    try { this.channel.end(); } catch { /* ignore */ }
    try { this.channel.close(); } catch { /* ignore */ }
  }

  async requestJson<T>(
    method: "GET" | "POST",
    urlPath: string,
    body?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    if (!this.isActive()) {
      throw new RemoteSshError(503, "REMOTE_CORE_UNAVAILABLE", "Remote crownforge-core tunnel is closed");
    }
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
    const timeoutMs = options?.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const signal = options?.signal;
    if (signal?.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    const socket = await sshConnectionPool.forwardOut(this.connectionId, this.remotePort, "127.0.0.1");

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (err) {
          try { socket.destroy(); } catch { /* ignore */ }
          reject(err);
        } else {
          resolve(value!);
        }
      };

      const req = http.request(
        {
          host: "127.0.0.1",
          port: this.remotePort,
          path: urlPath,
          method,
          createConnection: () => socket as any,
          headers: {
            Connection: "close",
            [TOKEN_HEADER]: this.token,
            ...(payload
              ? { "Content-Type": "application/json", "Content-Length": String(payload.byteLength) }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode || 500;
            let parsed: any = null;
            if (raw.trim()) {
              try { parsed = JSON.parse(raw); } catch { /* ignore */ }
            }
            if (status >= 200 && status < 300) {
              done(undefined, parsed as T);
              return;
            }
            const code = typeof parsed?.code === "string" ? parsed.code : "REMOTE_CORE_ERROR";
            const msg = typeof parsed?.message === "string" ? parsed.message : `Remote core HTTP ${status}`;
            done(
              new RemoteSshError(status, code === "VERSION_CONFLICT" ? "FILE_VERSION_CONFLICT" : code, msg, {
                current: parsed?.current,
                size: parsed?.size,
                maxBytes: parsed?.maxBytes,
              }),
            );
          });
          res.on("error", (err) => done(err));
        },
      );

      const onAbort = () => {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        try { req.destroy(); } catch { /* ignore */ }
        done(abortErr);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        try { req.destroy(); } catch { /* ignore */ }
        done(new RemoteSshError(504, "REMOTE_CORE_TIMEOUT", `Remote core request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      req.on("error", (err) => done(err));
      if (payload) req.write(payload);
      req.end();
    });
  }

  listDir(workspaceDir: string, relPath: string, options?: { cursor?: number; limit?: number; includeHidden?: boolean }) {
    return this.requestJson<CoreListDirResponse>("POST", "/v1/fs/list-dir", {
      workspaceDir,
      path: relPath,
      cursor: options?.cursor,
      limit: options?.limit,
      includeHidden: options?.includeHidden ?? false,
    });
  }

  statBatch(workspaceDir: string, paths: string[]) {
    return this.requestJson<{ entries: CoreStatBatchEntry[] }>("POST", "/v1/fs/stat-batch", { workspaceDir, paths });
  }

  readFile(workspaceDir: string, relPath: string, maxBytes?: number) {
    return this.requestJson<CoreReadFileResponse>("POST", "/v1/fs/read", {
      workspaceDir,
      path: relPath,
      maxBytes,
    });
  }

  writeFile(workspaceDir: string, relPath: string, content: string, options?: { expectedVersion?: string; force?: boolean }) {
    return this.requestJson<CoreWriteFileResponse>("POST", "/v1/fs/write", {
      workspaceDir,
      path: relPath,
      content,
      expectedVersion: options?.expectedVersion,
      force: Boolean(options?.force),
      createParents: true,
      rejectHardlink: false,
    });
  }

  createEntry(workspaceDir: string, relPath: string, isDirectory: boolean) {
    return this.requestJson<CoreEntryMutationResponse>("POST", "/v1/fs/create", {
      workspaceDir,
      path: relPath,
      isDirectory,
    });
  }

  deleteEntry(workspaceDir: string, relPath: string) {
    return this.requestJson<CoreEntryMutationResponse>("POST", "/v1/fs/delete", {
      workspaceDir,
      path: relPath,
    });
  }

  renameEntry(workspaceDir: string, oldPath: string, newPath: string) {
    return this.requestJson<CoreEntryMutationResponse>("POST", "/v1/fs/rename", {
      workspaceDir,
      oldPath,
      newPath,
    });
  }

  moveEntry(workspaceDir: string, sourcePath: string, targetDirectory: string) {
    return this.requestJson<CoreEntryMutationResponse>("POST", "/v1/fs/move", {
      workspaceDir,
      sourcePath,
      targetDirectory,
    });
  }

  copyEntry(workspaceDir: string, sourcePath: string, targetDirectory: string) {
    return this.requestJson<CoreEntryMutationResponse>("POST", "/v1/fs/copy", {
      workspaceDir,
      sourcePath,
      targetDirectory,
    });
  }

  quickOpen(workspaceDir: string, query: string, limit = 50) {
    return this.requestJson<CoreQuickOpenResponse>("POST", "/v1/search/files", {
      workspaceDir,
      query,
      limit,
    });
  }

  searchContent(
    workspaceDir: string,
    options: {
      query: string;
      scopePath?: string;
      isRegex?: boolean;
      matchCase?: boolean;
      wholeWord?: boolean;
      maxResults?: number;
      signal?: AbortSignal;
    },
  ) {
    return this.requestJson<CoreSearchContentResponse>(
      "POST",
      "/v1/search/content",
      {
        workspaceDir,
        query: options.query,
        scopePath: options.scopePath,
        isRegex: options.isRegex,
        matchCase: options.matchCase,
        wholeWord: options.wholeWord,
        maxResults: options.maxResults,
      },
      { signal: options.signal },
    );
  }

  watchSubscribe(workspaceDir: string) {
    return this.requestJson<{ seq: number; active: boolean }>("POST", "/v1/watch/subscribe", { workspaceDir });
  }

  watchPoll(workspaceDir: string, sinceSeq: number) {
    return this.requestJson<CoreWatchPollResponse>("POST", "/v1/watch/poll", { workspaceDir, sinceSeq });
  }

  watchWait(
    workspaceDir: string,
    sinceSeq: number,
    options?: { timeoutMs?: number; settleMs?: number; signal?: AbortSignal },
  ) {
    const timeoutMs = options?.timeoutMs ?? 20_000;
    return this.requestJson<CoreWatchPollResponse>(
      "POST",
      "/v1/watch/wait",
      {
        workspaceDir,
        sinceSeq,
        timeoutMs,
        settleMs: options?.settleMs ?? 60,
      },
      { timeoutMs: timeoutMs + 5_000, signal: options?.signal },
    );
  }
}

export interface AccelerateResult {
  accelerated: boolean;
  arch?: RemoteLinuxArch;
  remotePort?: number;
  reason?: string;
}

class RemoteCoreTunnelManager {
  private readonly clients = new Map<string, RemoteCoreClient>();
  private readonly pending = new Map<string, Promise<AccelerateResult>>();

  constructor() {
    sshConnectionPool.onDisconnect((connectionId) => {
      this.close(connectionId);
    });
  }

  getClient(connectionId: string): RemoteCoreClient | undefined {
    const client = this.clients.get(connectionId);
    if (!client) return undefined;
    if (!client.isActive()) {
      this.clients.delete(connectionId);
      return undefined;
    }
    return client;
  }

  close(connectionId: string): void {
    const client = this.clients.get(connectionId);
    if (!client) return;
    this.clients.delete(connectionId);
    client.close();
  }

  closeAll(): void {
    for (const id of Array.from(this.clients.keys())) {
      this.close(id);
    }
  }

  async ensureAccelerated(connectionId: string): Promise<AccelerateResult> {
    const existing = this.getClient(connectionId);
    if (existing) {
      return { accelerated: true, arch: existing.arch, remotePort: existing.remotePort };
    }
    const inflight = this.pending.get(connectionId);
    if (inflight) return inflight;

    const work = this.bootstrapRemoteCore(connectionId).finally(() => {
      this.pending.delete(connectionId);
    });
    this.pending.set(connectionId, work);
    return work;
  }

  private async bootstrapRemoteCore(connectionId: string): Promise<AccelerateResult> {
    const conn = sshConnectionPool.getConnection(connectionId);
    if (!conn) {
      return { accelerated: false, reason: "SSH_DISCONNECTED" };
    }

    // 1. Detect remote OS and architecture.
    let unameOut = "";
    try {
      const unameRes = await sshConnectionPool.execCommand(connectionId, "uname -s -m", { timeoutMs: 8_000 });
      if (unameRes.exitCode !== 0) {
        return { accelerated: false, reason: "UNSUPPORTED_REMOTE_OS" };
      }
      unameOut = unameRes.stdout.trim();
    } catch {
      return { accelerated: false, reason: "UNAME_FAILED" };
    }

    const parts = unameOut.split(/\s+/);
    const osName = (parts[0] || "").toLowerCase();
    const machine = (parts[1] || "").toLowerCase();
    if (osName !== "linux") {
      return { accelerated: false, reason: `UNSUPPORTED_OS_${osName || "unknown"}` };
    }
    const arch: RemoteLinuxArch | null =
      machine === "x86_64" || machine === "amd64"
        ? "x86_64"
        : machine === "aarch64" || machine === "arm64"
          ? "aarch64"
          : null;
    if (!arch) {
      return { accelerated: false, reason: `UNSUPPORTED_ARCH_${machine || "unknown"}` };
    }

    const localBin = resolveRemoteCoreBinaryForArch(arch);
    if (!localBin) {
      return { accelerated: false, reason: `MISSING_REMOTE_BINARY_LINUX_${arch.toUpperCase()}` };
    }

    // 2. Upload versioned binary via SFTP if not already cached on remote host.
    const sha12 = crypto.createHash("sha256").update(fs.readFileSync(localBin)).digest("hex").slice(0, 12);
    const baseHome = conn.homeDir && conn.homeDir.startsWith("/") ? conn.homeDir : "/tmp";
    const remoteDir = `${baseHome === "/" ? "" : baseHome}/.crownforge-core/v1-${sha12}`;
    const remoteBin = `${remoteDir}/crownforge-core`;

    try {
      const sftp = await sshConnectionPool.getSftp(connectionId);
      const alreadyPresent = await sftpStatExists(sftp, remoteBin);
      if (!alreadyPresent) {
        const mkRes = await sshConnectionPool.execCommand(
          connectionId,
          `mkdir -p ${shellQuotePosix(remoteDir)} && chmod 0700 ${shellQuotePosix(remoteDir)}`,
          { timeoutMs: 8_000 },
        );
        if (mkRes.exitCode !== 0) {
          return { accelerated: false, reason: "REMOTE_DIR_UNWRITABLE" };
        }
        const tmpBin = `${remoteBin}.tmp.${crypto.randomBytes(4).toString("hex")}`;
        await sftpUploadFile(sftp, localBin, tmpBin, 0o700);
        await sftpChmod(sftp, tmpBin, 0o700);
        await sftpRenameFile(sftp, tmpBin, remoteBin);
      }
    } catch {
      return { accelerated: false, reason: "REMOTE_UPLOAD_FAILED" };
    }

    // 3. Launch remote crownforge-core bound strictly to 127.0.0.1:0 with stdin EOF watch.
    const token = crypto.randomBytes(32).toString("base64url");
    const cmd = `${TOKEN_ENV_NAME}=${shellQuotePosix(token)} ${shellQuotePosix(remoteBin)} --host 127.0.0.1 --port 0 --token-env ${TOKEN_ENV_NAME}`;
    let channel: ClientChannel;
    try {
      channel = await sshConnectionPool.openRawExecChannel(connectionId, cmd);
    } catch {
      return { accelerated: false, reason: "REMOTE_SPAWN_FAILED" };
    }

    const handshake = await new Promise<{ port: number; pid: number } | null>((resolve) => {
      let stdoutBuf = "";
      let settled = false;
      const done = (val: { port: number; pid: number } | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!val) {
          try { channel.end(); } catch { /* ignore */ }
          try { channel.close(); } catch { /* ignore */ }
        }
        resolve(val);
      };
      const timer = setTimeout(() => done(null), HANDSHAKE_TIMEOUT_MS);
      timer.unref?.();

      channel.on("data", (chunk: Buffer) => {
        if (settled) return;
        stdoutBuf += chunk.toString("utf8");
        const nl = stdoutBuf.indexOf("\n");
        if (nl < 0) return;
        const line = stdoutBuf.slice(0, nl).trim();
        try {
          const parsed = JSON.parse(line) as { port?: number; pid?: number };
          if (typeof parsed.port === "number" && parsed.port > 0) {
            done({ port: parsed.port, pid: typeof parsed.pid === "number" ? parsed.pid : 0 });
            return;
          }
        } catch {
          // invalid handshake line
        }
        done(null);
      });
      channel.once("close", () => done(null));
      channel.once("error", () => done(null));
    });

    if (!handshake) {
      return { accelerated: false, reason: "REMOTE_HANDSHAKE_FAILED" };
    }

    const client = new RemoteCoreClient({
      connectionId,
      remotePort: handshake.port,
      remotePid: handshake.pid,
      arch,
      token,
      channel,
    });
    this.clients.set(connectionId, client);
    return { accelerated: true, arch, remotePort: handshake.port };
  }
}

export const remoteCoreTunnelManager = new RemoteCoreTunnelManager();
