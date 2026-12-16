import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type CoreErrorCode =
  | "INVALID_REQUEST"
  | "INVALID_PATH"
  | "PATH_TRAVERSAL"
  | "SYMLINK_DENIED"
  | "HARDLINK_DENIED"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "NOT_DIRECTORY"
  | "NOT_FILE"
  | "FILE_TOO_LARGE"
  | "BINARY_FILE"
  | "VERSION_CONFLICT"
  | "PERMISSION_DENIED"
  | "IO_ERROR";

export interface CoreConflictSnapshot {
  content: string;
  version: string;
  updatedAt: number;
  truncated: boolean;
}

export class RustCoreError extends Error {
  readonly status: number;
  readonly code: CoreErrorCode;
  readonly size?: number;
  readonly maxBytes?: number;
  readonly current?: CoreConflictSnapshot;

  constructor(
    status: number,
    payload: {
      code?: CoreErrorCode;
      message?: string;
      size?: number;
      maxBytes?: number;
      current?: CoreConflictSnapshot;
    },
  ) {
    super(payload.message || `Rust core error (${status})`);
    this.name = "RustCoreError";
    this.status = status;
    this.code = payload.code || "IO_ERROR";
    this.size = payload.size;
    this.maxBytes = payload.maxBytes;
    this.current = payload.current;
  }
}

export interface CoreDirEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  size?: number;
  mtimeMs: number;
  hasChildren?: boolean;
}

export interface CoreListDirResponse {
  path: string;
  entries: CoreDirEntry[];
  totalCount: number;
  truncated: boolean;
  nextCursor?: number;
}

export interface CoreStatBatchEntry {
  path: string;
  exists: boolean;
  type?: "file" | "directory";
  size?: number;
  mtimeMs?: number;
}

export interface CoreReadFileResponse {
  path: string;
  content: string;
  version: string;
  sha256: string;
  size: number;
  updatedAt: number;
  totalLines?: number;
  truncated?: boolean;
}

export interface CoreWriteFileResponse {
  path: string;
  version: string;
  sha256: string;
  size: number;
  updatedAt: number;
  created: boolean;
}

export interface CoreEntryMutationResponse {
  path: string;
  sourcePath?: string;
  type: "file" | "directory";
  updatedAt?: number;
}

export interface CoreQuickOpenEntry {
  path: string;
  name: string;
  type: "file" | "directory";
  score: number;
}

export interface CoreQuickOpenResponse {
  entries: CoreQuickOpenEntry[];
  truncated: boolean;
}

export type CoreWatchEventKind = "create" | "modify" | "delete" | "rename" | "dir_dirty";

export interface CoreWatchChangeEvent {
  seq: number;
  kind: CoreWatchEventKind;
  path: string;
  parentDir: string;
  mtimeMs: number;
}

export interface CoreWatchPollResponse {
  changed: boolean;
  latestSeq: number;
  overflow: boolean;
  dirtyDirs: string[];
  changedFiles: string[];
  events: CoreWatchChangeEvent[];
}

export interface CoreHealthResponse {
  status: string;
  protocolVersion: number;
  pid: number;
  uptimeMs: number;
  watchedWorkspaces: number;
  cachedQuickOpenWorkspaces: number;
}

export interface CoreSearchContentMatch {
  path: string;
  line: number;
  column: number;
  matchLength: number;
  preview: string;
}

export interface CoreSearchContentResponse {
  results: CoreSearchContentMatch[];
  truncated: boolean;
}

export interface CoreFindFilesResponse {
  files: string[];
  truncated: boolean;
}

export interface CoreIndexStatusResponse {
  schemaVersion: 1;
  partitionId: string;
  revision: number;
  status: "missing" | "ready" | "stale" | "rebuilding" | "error";
  fileCount: number;
  indexedAt?: number;
  updatedAt?: number;
  headSha?: string;
  semanticMode: "off" | "local";
  lastError?: string;
}

export interface CoreIndexMutationItem {
  path: string;
  operation: "create" | "modify" | "delete" | "rename";
  previousPath?: string;
  scope?: "file" | "prefix";
}

export interface CoreIndexQueryResponse {
  candidates: Array<{
    sourceKey: string;
    kind: "path" | "lexical" | "definition" | "reference" | "import" | "test" | "diagnostic" | "git" | "ownership";
    path?: string;
    symbol?: string;
    range?: { startLine: number; startColumn: number; endLine: number; endColumn: number };
    reasons: string[];
    estimatedTokens: number;
    freshness: { indexRevision: number; indexedAt: number; verifiedAt: number; contentHash?: string };
    trust: "workspace" | "generated";
    contentDigest?: string;
    generated: boolean;
    score: number;
    content?: string;
  }>;
  revision: number;
}

export interface CoreIndexDefinitionResponse {
  path?: string;
  selection?: { startLine: number; startColumn: number; endLine: number; endColumn: number };
}

const TOKEN_ENV_NAME = "CROWNFORGE_CORE_TOKEN";
const TOKEN_HEADER = "X-CrownForge-Core-Token";
const STARTUP_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESTARTS_PER_MINUTE = 3;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(moduleDir, "..", "..");
const repoRoot = path.resolve(backendRoot, "..");

export function resolveRustCoreBinary(): string | null {
  if (process.env.CROWNFORGE_RUST_CORE === "0") return null;
  const binName = process.platform === "win32" ? "crownforge-core.exe" : "crownforge-core";
  const candidates = [
    process.env.CROWNFORGE_CORE_BIN,
    path.join(backendRoot, "vendor", "core", binName),
    path.join(repoRoot, "core-rs", "target", "release", binName),
    path.join(repoRoot, "core-rs", "target", "debug", binName),
  ].filter((item): item is string => Boolean(item && item.trim()));

  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function logCore(tag: string, message: string): void {
  if (process.env.CROWNFORGE_STARTUP_LOG) {
    try {
      fs.appendFileSync(
        process.env.CROWNFORGE_STARTUP_LOG,
        `[${new Date().toISOString()}] [rust-core:${tag}] ${message}\n`,
        "utf8",
      );
    } catch {
      // Ignore log failures.
    }
  }
}

interface RunningDaemon {
  child: ChildProcess;
  host: string;
  port: number;
  pid: number;
  token: string;
  agent: http.Agent;
  exited: boolean;
}

export class RustCoreClient {
  private daemon: RunningDaemon | null = null;
  private starting: Promise<RunningDaemon | null> | null = null;
  private shuttingDown = false;
  private missingWarned = false;
  private restartTimestamps: number[] = [];

  isAvailable(): boolean {
    if (this.shuttingDown) return false;
    return Boolean(this.daemon && !this.daemon.exited) || resolveRustCoreBinary() !== null;
  }

  async ensureRunning(): Promise<RunningDaemon | null> {
    if (this.shuttingDown) return null;
    if (this.daemon && !this.daemon.exited) return this.daemon;
    if (this.starting) return this.starting;

    const binPath = resolveRustCoreBinary();
    if (!binPath) {
      if (!this.missingWarned && process.env.CROWNFORGE_RUST_CORE !== "0") {
        this.missingWarned = true;
        logCore("unavailable", "crownforge-core binary not found; falling back to Node FS layer");
      }
      return null;
    }

    const now = Date.now();
    this.restartTimestamps = this.restartTimestamps.filter((ts) => now - ts < 60_000);
    if (this.restartTimestamps.length >= MAX_RESTARTS_PER_MINUTE) {
      logCore("backoff", "too many crownforge-core restarts within 60s; using Node fallback");
      return null;
    }
    this.restartTimestamps.push(now);

    this.starting = this.spawnDaemon(binPath).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private spawnDaemon(binPath: string): Promise<RunningDaemon | null> {
    return new Promise((resolve) => {
      const token = crypto.randomBytes(32).toString("base64url");
      const isLegacyWindows = process.platform === "win32" && /^6\.[0-3]\./.test(os.release());
      const env = {
        ...process.env,
        ...(isLegacyWindows && process.env.CROWNFORGE_LEGACY_WINDOWS === undefined
          ? { CROWNFORGE_LEGACY_WINDOWS: "1" }
          : {}),
        [TOKEN_ENV_NAME]: token,
      };
      const child = spawn(binPath, ["--host", "127.0.0.1", "--port", "0", "--token-env", TOKEN_ENV_NAME], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      let settled = false;
      let stdoutBuf = "";
      let stderrTail = "";
      const finish = (value: RunningDaemon | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };

      const timer = setTimeout(() => {
        logCore("timeout", `crownforge-core handshake timed out after ${STARTUP_TIMEOUT_MS}ms (${stderrTail})`);
        try { child.kill(); } catch { /* ignore */ }
        finish(null);
      }, STARTUP_TIMEOUT_MS);

      child.stderr?.on("data", (chunk) => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        stderrTail = (stderrTail + text).slice(-2048);
        logCore("stderr", text.trim());
      });

      child.stdout?.on("data", (chunk) => {
        if (settled) return;
        stdoutBuf += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        const newlineIdx = stdoutBuf.indexOf("\n");
        if (newlineIdx === -1) return;
        const firstLine = stdoutBuf.slice(0, newlineIdx).trim();
        try {
          const parsed = JSON.parse(firstLine) as {
            type?: string;
            host?: string;
            port?: number;
            pid?: number;
            protocolVersion?: number;
          };
          if (parsed.type === "ready" && typeof parsed.port === "number" && parsed.port > 0) {
            const daemon: RunningDaemon = {
              child,
              host: parsed.host || "127.0.0.1",
              port: parsed.port,
              pid: parsed.pid || child.pid || 0,
              token,
              agent: new http.Agent({ keepAlive: false, maxSockets: 16 }),
              exited: false,
            };
            this.daemon = daemon;
            // Once handshake succeeds, unref the sidecar handles so idle test runners
            // can exit cleanly; closing stdin triggers graceful shutdown in crownforge-core.
            child.unref();
            (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
            (child.stdout as unknown as { unref?: () => void } | null)?.unref?.();
            (child.stderr as unknown as { unref?: () => void } | null)?.unref?.();
            logCore("ready", `pid=${daemon.pid} addr=${daemon.host}:${daemon.port}`);
            finish(daemon);
            return;
          }
        } catch {
          // Wait for valid JSON handshake or exit.
        }
      });

      child.once("error", (err) => {
        logCore("spawn-error", err.message);
        finish(null);
      });

      child.once("exit", (code, signal) => {
        logCore("exit", `code=${code ?? "null"} signal=${signal ?? "null"}`);
        if (this.daemon?.child === child) {
          this.daemon.exited = true;
          this.daemon.agent.destroy();
          this.daemon = null;
        }
        finish(null);
      });
    });
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const active = this.daemon;
    this.daemon = null;
    if (!active) return;
    active.exited = true;
    active.agent.destroy();
    try {
      // Closing stdin triggers immediate graceful shutdown inside crownforge-core.
      active.child.stdin?.end();
    } catch {
      // Ignore.
    }
    await new Promise<void>((resolve) => {
      if (active.child.exitCode !== null || active.child.killed) {
        resolve();
        return;
      }
      active.child.ref();
      const killTimer = setTimeout(() => {
        try { active.child.kill("SIGTERM"); } catch { /* ignore */ }
        resolve();
      }, 1500);
      active.child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
    });
  }

  private async request<T>(
    method: "GET" | "POST",
    endpoint: string,
    body?: unknown,
    timeoutMs = REQUEST_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<T | null> {
    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.name = "AbortError";
      throw err;
    }
    const daemon = await this.ensureRunning();
    if (!daemon) return null;

    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const err = new Error("Operation cancelled");
        err.name = "AbortError";
        req.destroy(err);
        reject(err);
      };
      if (signal) {
        if (signal.aborted) {
          const err = new Error("Operation cancelled");
          err.name = "AbortError";
          reject(err);
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };

      const req = http.request(
        {
          host: daemon.host,
          port: daemon.port,
          path: endpoint,
          method,
          agent: daemon.agent,
          timeout: timeoutMs,
          headers: {
            [TOKEN_HEADER]: daemon.token,
            ...(payload
              ? {
                  "Content-Type": "application/json",
                  "Content-Length": String(payload.byteLength),
                }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on("end", () => {
            if (settled) return;
            settled = true;
            cleanup();
            const raw = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode || 500;
            let parsed: any;
            try {
              parsed = raw ? JSON.parse(raw) : {};
            } catch {
              parsed = { message: raw || `Unexpected non-JSON response (${status})` };
            }
            if (status >= 200 && status < 300) {
              resolve(parsed as T);
            } else {
              reject(new RustCoreError(status, parsed));
            }
          });
        },
      );
      req.on("timeout", () => {
        if (settled) return;
        settled = true;
        cleanup();
        req.destroy(new Error(`Rust core request timed out: ${endpoint}`));
        reject(new Error(`Rust core request timed out: ${endpoint}`));
      });
      req.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  health(): Promise<CoreHealthResponse | null> {
    return this.request<CoreHealthResponse>("GET", "/v1/health", undefined, 3000);
  }

  listDir(input: {
    workspaceDir: string;
    path?: string;
    cursor?: number;
    limit?: number;
    includeHidden?: boolean;
  }): Promise<CoreListDirResponse | null> {
    return this.request<CoreListDirResponse>("POST", "/v1/fs/list-dir", {
      workspaceDir: input.workspaceDir,
      path: input.path || "",
      cursor: input.cursor || 0,
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      includeHidden: Boolean(input.includeHidden),
    });
  }

  statBatch(workspaceDir: string, paths: string[]): Promise<{ entries: CoreStatBatchEntry[] } | null> {
    return this.request<{ entries: CoreStatBatchEntry[] }>("POST", "/v1/fs/stat-batch", {
      workspaceDir,
      paths,
    });
  }

  readFile(input: {
    workspaceDir: string;
    path: string;
    maxBytes?: number;
    startLine?: number;
    endLine?: number;
  }): Promise<CoreReadFileResponse | null> {
    return this.request<CoreReadFileResponse>("POST", "/v1/fs/read", input);
  }

  writeFile(input: {
    workspaceDir: string;
    path: string;
    content: string;
    expectedVersion?: string;
    force?: boolean;
    createParents?: boolean;
    rejectHardlink?: boolean;
  }): Promise<CoreWriteFileResponse | null> {
    return this.request<CoreWriteFileResponse>("POST", "/v1/fs/write", input);
  }

  createEntry(workspaceDir: string, relPath: string, isDirectory: boolean): Promise<CoreEntryMutationResponse | null> {
    return this.request<CoreEntryMutationResponse>("POST", "/v1/fs/create", {
      workspaceDir,
      path: relPath,
      isDirectory,
    });
  }

  deleteEntry(workspaceDir: string, relPath: string): Promise<CoreEntryMutationResponse | null> {
    return this.request<CoreEntryMutationResponse>("POST", "/v1/fs/delete", {
      workspaceDir,
      path: relPath,
    });
  }

  renameEntry(workspaceDir: string, oldPath: string, newPath: string): Promise<CoreEntryMutationResponse | null> {
    return this.request<CoreEntryMutationResponse>("POST", "/v1/fs/rename", {
      workspaceDir,
      oldPath,
      newPath,
    });
  }

  moveEntry(
    workspaceDir: string,
    sourcePath: string,
    targetDirectory: string,
  ): Promise<CoreEntryMutationResponse | null> {
    return this.request<CoreEntryMutationResponse>("POST", "/v1/fs/move", {
      workspaceDir,
      sourcePath,
      targetDirectory,
    });
  }

  copyEntry(
    workspaceDir: string,
    sourcePath: string,
    targetDirectory: string,
  ): Promise<CoreEntryMutationResponse | null> {
    return this.request<CoreEntryMutationResponse>("POST", "/v1/fs/copy", {
      workspaceDir,
      sourcePath,
      targetDirectory,
    });
  }

  quickOpen(input: {
    workspaceDir: string;
    query: string;
    limit?: number;
    includeDirectories?: boolean;
  }): Promise<CoreQuickOpenResponse | null> {
    return this.request<CoreQuickOpenResponse>("POST", "/v1/search/files", input);
  }

  watchSubscribe(workspaceDir: string): Promise<{ workspaceDir: string; seq: number; active: boolean } | null> {
    return this.request("POST", "/v1/watch/subscribe", { workspaceDir });
  }

  watchUnsubscribe(workspaceDir: string): Promise<{ ok: boolean } | null> {
    return this.request("POST", "/v1/watch/unsubscribe", { workspaceDir });
  }

  watchPoll(workspaceDir: string, sinceSeq: number): Promise<CoreWatchPollResponse | null> {
    return this.request<CoreWatchPollResponse>("POST", "/v1/watch/poll", {
      workspaceDir,
      sinceSeq,
    });
  }

  watchWait(
    workspaceDir: string,
    sinceSeq: number,
    options?: { timeoutMs?: number; settleMs?: number; signal?: AbortSignal },
  ): Promise<CoreWatchPollResponse | null> {
    const timeoutMs = Math.max(50, Math.min(options?.timeoutMs ?? 20_000, 30_000));
    const settleMs = Math.max(0, Math.min(options?.settleMs ?? 60, 500));
    return this.request<CoreWatchPollResponse>(
      "POST",
      "/v1/watch/wait",
      {
        workspaceDir,
        sinceSeq,
        timeoutMs,
        settleMs,
      },
      timeoutMs + 5_000,
      options?.signal,
    );
  }

  watchNotify(workspaceDir: string, relPath: string, kind: CoreWatchEventKind): Promise<{ ok: boolean } | null> {
    return this.request("POST", "/v1/watch/notify", {
      workspaceDir,
      path: relPath,
      kind,
    });
  }

  searchContent(
    input: {
      workspaceDir: string;
      query: string;
      scopePath?: string;
      isRegex?: boolean;
      matchCase?: boolean;
      wholeWord?: boolean;
      include?: string;
      exclude?: string;
      useIgnoreFiles?: boolean;
      maxResults?: number;
    },
    signal?: AbortSignal,
  ): Promise<CoreSearchContentResponse | null> {
    return this.request<CoreSearchContentResponse>(
      "POST",
      "/v1/search/content",
      {
        workspaceDir: input.workspaceDir,
        query: input.query,
        ...(input.scopePath ? { scopePath: input.scopePath } : {}),
        isRegex: Boolean(input.isRegex),
        matchCase: Boolean(input.matchCase),
        wholeWord: Boolean(input.wholeWord),
        ...(input.include ? { include: input.include } : {}),
        ...(input.exclude ? { exclude: input.exclude } : {}),
        useIgnoreFiles: input.useIgnoreFiles !== false,
        ...(input.maxResults !== undefined ? { maxResults: input.maxResults } : {}),
      },
      30_000,
      signal,
    );
  }

  findFiles(
    input: {
      workspaceDir: string;
      pattern: string;
      scopePath?: string;
      maxResults?: number;
      enforceContentPolicy?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<CoreFindFilesResponse | null> {
    return this.request<CoreFindFilesResponse>(
      "POST",
      "/v1/search/glob",
      {
        workspaceDir: input.workspaceDir,
        pattern: input.pattern,
        ...(input.scopePath ? { scopePath: input.scopePath } : {}),
        ...(input.maxResults !== undefined ? { maxResults: input.maxResults } : {}),
        enforceContentPolicy: input.enforceContentPolicy !== false,
      },
      30_000,
      signal,
    );
  }

  indexStatus(workspaceDir: string): Promise<CoreIndexStatusResponse | null> {
    return this.request<CoreIndexStatusResponse>("POST", "/v1/index/status", { workspaceDir });
  }

  indexRebuild(
    workspaceDir: string,
    maxFiles?: number,
    testDelayMs?: number,
  ): Promise<CoreIndexStatusResponse | null> {
    return this.request<CoreIndexStatusResponse>(
      "POST",
      "/v1/index/rebuild",
      {
        workspaceDir,
        ...(maxFiles !== undefined ? { maxFiles } : {}),
        ...(testDelayMs !== undefined && testDelayMs > 0 ? { testDelayMs } : {}),
      },
      120_000,
    );
  }

  indexInvalidate(
    workspaceDir: string,
    mutations: CoreIndexMutationItem[],
  ): Promise<CoreIndexStatusResponse | null> {
    return this.request<CoreIndexStatusResponse>(
      "POST",
      "/v1/index/invalidate",
      { workspaceDir, mutations },
      60_000,
    );
  }

  indexQuery(
    input: {
      workspaceDir: string;
      query: string;
      currentPath?: string;
      changedPaths?: string[];
      pinnedPaths?: string[];
      excludedPaths?: string[];
      maxResults?: number;
      maxTokens?: number;
      diagnostics?: Array<{ path: string; line: number; column: number; severity: string; message: string }>;
      ownership?: Array<{ path: string; owner: string; source: string; updatedAt?: number }>;
      rebuildIfMissing?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<CoreIndexQueryResponse | null> {
    return this.request<CoreIndexQueryResponse>(
      "POST",
      "/v1/index/query",
      {
        workspaceDir: input.workspaceDir,
        query: input.query,
        ...(input.currentPath ? { currentPath: input.currentPath } : {}),
        changedPaths: input.changedPaths || [],
        pinnedPaths: input.pinnedPaths || [],
        excludedPaths: input.excludedPaths || [],
        ...(input.maxResults !== undefined ? { maxResults: input.maxResults } : {}),
        ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
        diagnostics: input.diagnostics || [],
        ownership: input.ownership || [],
        rebuildIfMissing: input.rebuildIfMissing !== false,
      },
      60_000,
      signal,
    );
  }

  indexDefinition(
    workspaceDir: string,
    symbol: string,
    currentPath?: string,
  ): Promise<CoreIndexDefinitionResponse | null> {
    return this.request<CoreIndexDefinitionResponse>("POST", "/v1/index/definition", {
      workspaceDir,
      symbol,
      ...(currentPath ? { currentPath } : {}),
    });
  }

  indexUnload(workspaceDir: string): Promise<{ ok: boolean } | null> {
    return this.request("POST", "/v1/index/unload", { workspaceDir });
  }
}

export const rustCoreClient = new RustCoreClient();
