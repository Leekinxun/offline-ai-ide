import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { IndexedImport, IndexedReference, IndexedRepositoryFile, IndexedSymbol, RepositoryIndexMeta } from "./types.js";
import { isProcessAlive } from "../utils/processLiveness.js";

const STORE_DIR = path.join(".history", "repository-index", "v1");
const SQLITE_DB_FILE = "index.sqlite";
const LOCK_WAIT_MS = 5_000;
const LOCK_RETRY_MS = 10;

interface SqliteDbLike {
  prepare(sql: string): { all(...params: unknown[]): any[]; get(...params: unknown[]): any };
  close(): void;
}
type DatabaseSyncCtor = new (filename: string, options?: { readOnly?: boolean }) => SqliteDbLike;

let cachedSqliteCtor: DatabaseSyncCtor | null | undefined;
function getDatabaseSyncCtor(): DatabaseSyncCtor | null {
  if (cachedSqliteCtor !== undefined) return cachedSqliteCtor;
  try {
    const req = createRequire(import.meta.url);
    const mod = req("node:sqlite") as { DatabaseSync?: DatabaseSyncCtor };
    cachedSqliteCtor = typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null;
  } catch {
    cachedSqliteCtor = null;
  }
  return cachedSqliteCtor;
}

interface StoreLock { ownerToken: string; ownerPid: number; createdAt: number; }
interface IndexShard { schemaVersion: 1; files: Record<string, IndexedRepositoryFile>; }

const processAlive = isProcessAlive;

function pause(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function atomicWrite(target: string, value: unknown): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { encoding: "utf8", flag: "wx" });
    fs.renameSync(temporary, target);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function normalizeFile(value: unknown): IndexedRepositoryFile | null {
  if (!value || typeof value !== "object") return null;
  const file = value as IndexedRepositoryFile;
  if (typeof file.path !== "string" || typeof file.contentHash !== "string" || typeof file.indexedAt !== "number") return null;
  if (!Array.isArray(file.symbols) || !Array.isArray(file.imports) || !Array.isArray(file.references)) return null;
  return file;
}

export function canonicalWorkspace(workspaceDir: string): string {
  return fs.realpathSync.native(path.resolve(workspaceDir));
}

export function repositoryPartitionId(workspaceDir: string): string {
  return crypto.createHash("sha256").update(canonicalWorkspace(workspaceDir)).digest("hex").slice(0, 24);
}

export class RepositoryIndexStore {
  readonly workspaceRoot: string;
  readonly partitionId: string;
  readonly rootDir: string;
  readonly sqlitePath: string;
  private readonly lockPath: string;
  private readonly rebuildLockPath: string;

  constructor(workspaceDir: string) {
    this.workspaceRoot = canonicalWorkspace(workspaceDir);
    this.partitionId = repositoryPartitionId(this.workspaceRoot);
    this.rootDir = path.join(this.workspaceRoot, STORE_DIR);
    this.sqlitePath = path.join(this.rootDir, SQLITE_DB_FILE);
    this.lockPath = path.join(this.rootDir, ".lock");
    this.rebuildLockPath = path.join(this.rootDir, ".rebuild.lock");
  }

  private withReadonlySqlite<T>(work: (db: SqliteDbLike) => T): T | null {
    if (!fs.existsSync(this.sqlitePath)) return null;
    const DatabaseSync = getDatabaseSyncCtor();
    if (!DatabaseSync) return null;
    let db: SqliteDbLike | null = null;
    try {
      db = new DatabaseSync(this.sqlitePath, { readOnly: true });
      return work(db);
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  private hydrateSqliteFiles(db: SqliteDbLike, fileRows: any[]): IndexedRepositoryFile[] {
    if (fileRows.length === 0) return [];
    const symStmt = db.prepare(
      "SELECT name, kind, start_line, start_col, end_line, end_col, exported, confidence FROM symbols WHERE file_path = ? ORDER BY id ASC",
    );
    const impStmt = db.prepare(
      "SELECT source, names_json, line, resolved_path, confidence FROM imports WHERE file_path = ? ORDER BY id ASC",
    );
    const refStmt = db.prepare(
      "SELECT symbol, line, col, confidence FROM refs WHERE file_path = ? ORDER BY id ASC",
    );
    return fileRows.map((row) => {
      const filePath = String(row.path);
      const symbols: IndexedSymbol[] = symStmt.all(filePath).map((s) => ({
        name: String(s.name),
        kind: s.kind as IndexedSymbol["kind"],
        range: {
          startLine: Number(s.start_line),
          startColumn: Number(s.start_col),
          endLine: Number(s.end_line),
          endColumn: Number(s.end_col),
        },
        exported: Boolean(s.exported),
        confidence: s.confidence as IndexedSymbol["confidence"],
      }));
      const imports: IndexedImport[] = impStmt.all(filePath).map((imp) => ({
        source: String(imp.source),
        names: (() => { try { return JSON.parse(String(imp.names_json)) as string[]; } catch { return []; } })(),
        line: Number(imp.line),
        ...(typeof imp.resolved_path === "string" && imp.resolved_path ? { resolvedPath: imp.resolved_path } : {}),
        confidence: imp.confidence as IndexedImport["confidence"],
      }));
      const references: IndexedReference[] = refStmt.all(filePath).map((rf) => ({
        symbol: String(rf.symbol),
        line: Number(rf.line),
        column: Number(rf.col),
        confidence: rf.confidence as IndexedReference["confidence"],
      }));
      const git = typeof row.git_json === "string" && row.git_json
        ? (() => { try { return JSON.parse(row.git_json); } catch { return undefined; } })()
        : undefined;
      return {
        path: filePath,
        language: String(row.language),
        size: Number(row.size),
        mtimeMs: Number(row.mtime_ms),
        contentHash: String(row.content_hash),
        indexedAt: Number(row.indexed_at),
        generated: Boolean(row.generated),
        test: Boolean(row.is_test),
        symbols,
        imports,
        references,
        ...(git ? { git } : {}),
      };
    });
  }

  hasSqliteIndex(): boolean {
    return fs.existsSync(this.sqlitePath);
  }

  findSymbolInSqlite(symbol: string): Array<{
    filePath: string;
    contentHash: string;
    range: { startLine: number; startColumn: number; endLine: number; endColumn: number };
    confidence: string;
  }> | null {
    return this.withReadonlySqlite((db) => {
      const rows = db
        .prepare(
          "SELECT s.file_path, f.content_hash, s.start_line, s.start_col, s.end_line, s.end_col, s.confidence FROM symbols s JOIN files f ON f.path = s.file_path WHERE s.name = ?",
        )
        .all(symbol);
      return rows.map((row) => ({
        filePath: String(row.file_path),
        contentHash: String(row.content_hash),
        range: {
          startLine: Number(row.start_line),
          startColumn: Number(row.start_col),
          endLine: Number(row.end_line),
          endColumn: Number(row.end_col),
        },
        confidence: String(row.confidence),
      }));
    });
  }

  private acquireLock(lockPath = this.lockPath, waitMs = LOCK_WAIT_MS): StoreLock {
    fs.mkdirSync(this.rootDir, { recursive: true });
    const deadline = Date.now() + waitMs;
    const lock: StoreLock = { ownerToken: crypto.randomUUID(), ownerPid: process.pid, createdAt: Date.now() };
    while (Date.now() <= deadline) {
      try {
        fs.writeFileSync(lockPath, JSON.stringify(lock), { encoding: "utf8", flag: "wx" });
        return lock;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        let current: StoreLock | null = null;
        try { current = JSON.parse(fs.readFileSync(lockPath, "utf8")) as StoreLock; } catch { /* malformed locks fail closed until stale */ }
        const malformedStale = !current && (() => { try { return Date.now() - fs.statSync(lockPath).mtimeMs > 60_000; } catch { return false; } })();
        if (malformedStale || (current && !processAlive(current.ownerPid))) {
          try { fs.rmSync(lockPath, { force: true }); } catch { /* another contender recovered it */ }
          continue;
        }
        pause(LOCK_RETRY_MS);
      }
    }
    throw new Error("Repository index lock is held by a live owner");
  }

  private releaseLock(lock: StoreLock, lockPath = this.lockPath): void {
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, "utf8")) as StoreLock;
      if (current.ownerToken === lock.ownerToken && current.ownerPid === lock.ownerPid) fs.rmSync(lockPath, { force: true });
    } catch { /* lock already released or recovered */ }
  }

  withLock<T>(work: () => T): T {
    const lock = this.acquireLock();
    try { return work(); } finally { this.releaseLock(lock); }
  }

  withRebuildLock<T>(work: () => T): T {
    const lock = this.acquireLock(this.rebuildLockPath, 300_000);
    try { return work(); } finally { this.releaseLock(lock, this.rebuildLockPath); }
  }

  readMeta(): RepositoryIndexMeta | null {
    const sqliteMeta = this.withReadonlySqlite((db) => {
      const rows = db.prepare("SELECT key, value FROM meta").all();
      if (!rows.length) return null;
      const map = new Map<string, string>(rows.map((r) => [String(r.key), String(r.value)]));
      const schemaVersion = Number(map.get("schema_version") || 0);
      const partitionId = map.get("partition_id") || "";
      const workspaceRoot = map.get("workspace_root") || "";
      if (schemaVersion !== 1 || partitionId !== this.partitionId || workspaceRoot !== this.workspaceRoot) return null;
      return {
        schemaVersion: 1 as const,
        partitionId,
        workspaceRoot,
        revision: Number(map.get("revision") || 0),
        policyVersion: 1 as const,
        adapterVersions: { "javascript-typescript": 4, python: 2, generic: 2 },
        ...(map.get("ignore_fingerprint") ? { ignoreFingerprint: map.get("ignore_fingerprint") } : {}),
        ...(map.get("head_sha") ? { headSha: map.get("head_sha") } : {}),
        indexedAt: Number(map.get("indexed_at") || 0),
        updatedAt: Number(map.get("updated_at") || 0),
        fileCount: Number(map.get("file_count") || 0),
        status: (map.get("status") || "ready") as RepositoryIndexMeta["status"],
        ...(map.get("error") ? { error: map.get("error") } : {}),
      } satisfies RepositoryIndexMeta;
    });
    if (sqliteMeta) return sqliteMeta;
    try {
      const value = JSON.parse(fs.readFileSync(path.join(this.rootDir, "meta.json"), "utf8")) as RepositoryIndexMeta;
      if (value.schemaVersion !== 1 || value.partitionId !== this.partitionId || value.workspaceRoot !== this.workspaceRoot) return null;
      return value;
    } catch { return null; }
  }

  writeMeta(meta: RepositoryIndexMeta): void {
    if (meta.partitionId !== this.partitionId || meta.workspaceRoot !== this.workspaceRoot) throw new Error("Repository index partition mismatch");
    atomicWrite(path.join(this.rootDir, "meta.json"), meta);
  }

  shardId(filePath: string): string {
    return crypto.createHash("sha256").update(filePath).digest("hex").slice(0, 2);
  }

  readShard(id: string): Record<string, IndexedRepositoryFile> {
    if (!/^[a-f0-9]{2}$/.test(id)) throw new Error("Invalid repository index shard");
    const sqliteShard = this.withReadonlySqlite((db) => {
      const rows = db
        .prepare("SELECT path, language, size, mtime_ms, content_hash, indexed_at, generated, is_test, git_json FROM files WHERE shard_id = ?")
        .all(id);
      const record: Record<string, IndexedRepositoryFile> = {};
      for (const file of this.hydrateSqliteFiles(db, rows)) {
        record[file.path] = file;
      }
      return record;
    });
    if (sqliteShard !== null) return sqliteShard;
    try {
      const value = JSON.parse(fs.readFileSync(path.join(this.rootDir, "shards", `${id}.json`), "utf8")) as Partial<IndexShard>;
      if (value.schemaVersion !== 1 || !value.files || typeof value.files !== "object") return {};
      return Object.fromEntries(Object.entries(value.files).flatMap(([key, file]) => {
        const normalized = normalizeFile(file);
        return normalized && normalized.path === key ? [[key, normalized]] : [];
      }));
    } catch { return {}; }
  }

  writeShard(id: string, files: Record<string, IndexedRepositoryFile>): void {
    const target = path.join(this.rootDir, "shards", `${id}.json`);
    if (Object.keys(files).length === 0) { fs.rmSync(target, { force: true }); return; }
    atomicWrite(target, { schemaVersion: 1, files } satisfies IndexShard);
  }

  readAllFiles(): Map<string, IndexedRepositoryFile> {
    const sqliteFiles = this.withReadonlySqlite((db) => {
      const rows = db
        .prepare("SELECT path, language, size, mtime_ms, content_hash, indexed_at, generated, is_test, git_json FROM files")
        .all();
      const map = new Map<string, IndexedRepositoryFile>();
      for (const file of this.hydrateSqliteFiles(db, rows)) {
        map.set(file.path, file);
      }
      return map;
    });
    if (sqliteFiles !== null) return sqliteFiles;
    const result = new Map<string, IndexedRepositoryFile>();
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(this.rootDir, "shards")); } catch { return result; }
    for (const name of names.sort()) {
      const match = name.match(/^([a-f0-9]{2})\.json$/);
      if (!match) continue;
      for (const [filePath, file] of Object.entries(this.readShard(match[1]))) result.set(filePath, file);
    }
    return result;
  }

  private replaceAllUnlocked(files: Map<string, IndexedRepositoryFile>, meta: RepositoryIndexMeta): void {
      const staged = path.join(this.rootDir, `staged-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
      fs.mkdirSync(staged, { recursive: true });
      try {
        const shards = new Map<string, Record<string, IndexedRepositoryFile>>();
        for (const [filePath, file] of files) {
          const id = this.shardId(filePath);
          const shard = shards.get(id) || {};
          shard[filePath] = file; shards.set(id, shard);
        }
        for (const [id, shard] of shards) atomicWrite(path.join(staged, `${id}.json`), { schemaVersion: 1, files: shard } satisfies IndexShard);
        const live = path.join(this.rootDir, "shards");
        const previous = path.join(this.rootDir, `previous-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
        if (fs.existsSync(live)) fs.renameSync(live, previous);
        fs.renameSync(staged, live);
        fs.rmSync(previous, { recursive: true, force: true });
        this.writeMeta(meta);
      } catch (error) {
        fs.rmSync(staged, { recursive: true, force: true });
        throw error;
      }
  }

  replaceAll(files: Map<string, IndexedRepositoryFile>, meta: RepositoryIndexMeta): void {
    this.withLock(() => this.replaceAllUnlocked(files, meta));
  }

  /** Commit a rebuild only if no mutation/rebuild advanced the durable revision. */
  replaceAllIfRevision(files: Map<string, IndexedRepositoryFile>, meta: RepositoryIndexMeta, expectedRevision: number): boolean {
    return this.withLock(() => {
      if (this.readMeta()?.revision !== expectedRevision) return false;
      this.replaceAllUnlocked(files, meta); return true;
    });
  }

  updateFiles(changes: Map<string, IndexedRepositoryFile | null>, nextMeta: (current: RepositoryIndexMeta | null, fileCount: number) => RepositoryIndexMeta): RepositoryIndexMeta {
    return this.withLock(() => {
      const currentMeta = this.readMeta();
      let fileCount = currentMeta?.fileCount || 0;
      const shardChanges = new Map<string, Array<[string, IndexedRepositoryFile | null]>>();
      for (const entry of changes) {
        const id = this.shardId(entry[0]);
        const entries = shardChanges.get(id) || []; entries.push(entry); shardChanges.set(id, entries);
      }
      for (const [id, entries] of shardChanges) {
        const shard = this.readShard(id);
        for (const [filePath, file] of entries) {
          const existed = Boolean(shard[filePath]);
          if (file) { shard[filePath] = file; if (!existed) fileCount += 1; }
          else if (existed) { delete shard[filePath]; fileCount -= 1; }
        }
        this.writeShard(id, shard);
      }
      const meta = nextMeta(currentMeta, Math.max(0, fileCount));
      this.writeMeta(meta);
      return meta;
    });
  }
}
