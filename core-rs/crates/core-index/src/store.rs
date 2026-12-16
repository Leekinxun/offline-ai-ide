use core_fs::path_guard::FsError;
use core_protocol::{
    CoreErrorCode, GitFileSignal, IndexedRepositoryFile, IndexedSymbol, RepositoryRange,
};
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

pub const INDEX_SCHEMA_VERSION: u32 = 1;
pub const SQLITE_FILE_NAME: &str = "index.sqlite";

#[derive(Debug, Clone)]
pub struct StoredMeta {
    pub schema_version: u32,
    pub partition_id: String,
    pub workspace_root: String,
    pub revision: u64,
    pub ignore_fingerprint: Option<String>,
    pub head_sha: Option<String>,
    pub indexed_at: u64,
    pub updated_at: u64,
    pub file_count: usize,
    pub status: String,
    pub error: Option<String>,
}

pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn partition_id_for(canonical_root: &Path) -> String {
    let s = canonical_root.to_string_lossy();
    sha256_hex(s.as_bytes())[..24].to_string()
}

pub fn shard_id_for(rel_path: &str) -> String {
    sha256_hex(rel_path.as_bytes())[..2].to_string()
}

pub fn index_root_dir(canonical_root: &Path) -> PathBuf {
    canonical_root
        .join(".history")
        .join("repository-index")
        .join("v1")
}

pub fn sqlite_db_path(canonical_root: &Path) -> PathBuf {
    index_root_dir(canonical_root).join(SQLITE_FILE_NAME)
}

pub fn map_sql_err(err: rusqlite::Error) -> FsError {
    FsError::new(500, CoreErrorCode::IoError, format!("SQLite index error: {}", err))
}

pub struct SqliteIndexDb {
    pub workspace_root: PathBuf,
    pub partition_id: String,
    pub conn: Connection,
    pub last_used: Instant,
}

impl SqliteIndexDb {
    pub fn open(canonical_root: &Path, create_if_missing: bool) -> Result<Option<Self>, FsError> {
        let root_dir = index_root_dir(canonical_root);
        let db_path = root_dir.join(SQLITE_FILE_NAME);
        if !create_if_missing && !db_path.exists() {
            return Ok(None);
        }
        fs::create_dir_all(&root_dir).map_err(FsError::from_io)?;
        let conn = Connection::open(&db_path).map_err(map_sql_err)?;
        // Windows 7 safe pragmas: WAL for concurrency, mmap_size=0 to cap RSS & avoid Win7 mmap quirks.
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA temp_store = MEMORY;
             PRAGMA mmap_size = 0;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;",
        )
        .map_err(map_sql_err)?;

        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS files (
                path TEXT PRIMARY KEY,
                path_lower TEXT NOT NULL,
                shard_id TEXT NOT NULL,
                language TEXT NOT NULL,
                size INTEGER NOT NULL,
                mtime_ms REAL NOT NULL,
                content_hash TEXT NOT NULL,
                indexed_at INTEGER NOT NULL,
                generated INTEGER NOT NULL,
                is_test INTEGER NOT NULL,
                git_json TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_files_shard ON files(shard_id);
            CREATE INDEX IF NOT EXISTS idx_files_path_lower ON files(path_lower);
            CREATE INDEX IF NOT EXISTS idx_files_is_test ON files(is_test);

            CREATE TABLE IF NOT EXISTS symbols (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
                name TEXT NOT NULL,
                name_lower TEXT NOT NULL,
                kind TEXT NOT NULL,
                start_line INTEGER NOT NULL,
                start_col INTEGER NOT NULL,
                end_line INTEGER NOT NULL,
                end_col INTEGER NOT NULL,
                exported INTEGER NOT NULL,
                confidence TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_path);
            CREATE INDEX IF NOT EXISTS idx_symbols_name_lower ON symbols(name_lower);
            CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);

            CREATE TABLE IF NOT EXISTS imports (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
                source TEXT NOT NULL,
                source_lower TEXT NOT NULL,
                names_json TEXT NOT NULL,
                line INTEGER NOT NULL,
                resolved_path TEXT,
                confidence TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_imports_file ON imports(file_path);
            CREATE INDEX IF NOT EXISTS idx_imports_resolved ON imports(resolved_path);

            CREATE TABLE IF NOT EXISTS refs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
                symbol TEXT NOT NULL,
                symbol_lower TEXT NOT NULL,
                line INTEGER NOT NULL,
                col INTEGER NOT NULL,
                confidence TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_refs_file ON refs(file_path);
            CREATE INDEX IF NOT EXISTS idx_refs_symbol_lower ON refs(symbol_lower);",
        )
        .map_err(map_sql_err)?;

        Ok(Some(Self {
            workspace_root: canonical_root.to_path_buf(),
            partition_id: partition_id_for(canonical_root),
            conn,
            last_used: Instant::now(),
        }))
    }

    pub fn read_meta(&self) -> Result<Option<StoredMeta>, FsError> {
        let mut stmt = self
            .conn
            .prepare("SELECT key, value FROM meta")
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(map_sql_err)?;
        let mut map = HashMap::new();
        for row in rows {
            let (k, v) = row.map_err(map_sql_err)?;
            map.insert(k, v);
        }
        if map.is_empty() {
            return Ok(None);
        }
        let schema_version: u32 = map
            .get("schema_version")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let partition_id = map.get("partition_id").cloned().unwrap_or_default();
        let workspace_root = map.get("workspace_root").cloned().unwrap_or_default();
        if schema_version != INDEX_SCHEMA_VERSION
            || partition_id != self.partition_id
            || workspace_root != self.workspace_root.to_string_lossy()
        {
            return Ok(None);
        }

        Ok(Some(StoredMeta {
            schema_version,
            partition_id,
            workspace_root,
            revision: map.get("revision").and_then(|s| s.parse().ok()).unwrap_or(0),
            ignore_fingerprint: map.get("ignore_fingerprint").filter(|s| !s.is_empty()).cloned(),
            head_sha: map.get("head_sha").filter(|s| !s.is_empty()).cloned(),
            indexed_at: map.get("indexed_at").and_then(|s| s.parse().ok()).unwrap_or(0),
            updated_at: map.get("updated_at").and_then(|s| s.parse().ok()).unwrap_or(0),
            file_count: map.get("file_count").and_then(|s| s.parse().ok()).unwrap_or(0),
            status: map
                .get("status")
                .cloned()
                .unwrap_or_else(|| "ready".to_string()),
            error: map.get("error").filter(|s| !s.is_empty()).cloned(),
        }))
    }

    pub fn write_meta_tx(tx: &rusqlite::Transaction<'_>, meta: &StoredMeta) -> Result<(), FsError> {
        let pairs: [(&str, String); 11] = [
            ("schema_version", meta.schema_version.to_string()),
            ("partition_id", meta.partition_id.clone()),
            ("workspace_root", meta.workspace_root.clone()),
            ("revision", meta.revision.to_string()),
            ("ignore_fingerprint", meta.ignore_fingerprint.clone().unwrap_or_default()),
            ("head_sha", meta.head_sha.clone().unwrap_or_default()),
            ("indexed_at", meta.indexed_at.to_string()),
            ("updated_at", meta.updated_at.to_string()),
            ("file_count", meta.file_count.to_string()),
            ("status", meta.status.clone()),
            ("error", meta.error.clone().unwrap_or_default()),
        ];
        let mut stmt = tx
            .prepare_cached("INSERT OR REPLACE INTO meta(key, value) VALUES (?1, ?2)")
            .map_err(map_sql_err)?;
        for (k, v) in pairs {
            stmt.execute(params![k, v]).map_err(map_sql_err)?;
        }
        Ok(())
    }

    pub fn upsert_file_tx(
        tx: &rusqlite::Transaction<'_>,
        file: &IndexedRepositoryFile,
    ) -> Result<(), FsError> {
        // Delete existing file row first (CASCADE removes old symbols/imports/refs).
        tx.execute("DELETE FROM files WHERE path = ?1", params![file.path])
            .map_err(map_sql_err)?;

        let git_json = file
            .git
            .as_ref()
            .and_then(|g| serde_json::to_string(g).ok());
        let shard = shard_id_for(&file.path);
        tx.execute(
            "INSERT INTO files(path, path_lower, shard_id, language, size, mtime_ms, content_hash, indexed_at, generated, is_test, git_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                file.path,
                file.path.to_lowercase(),
                shard,
                file.language,
                file.size as i64,
                file.mtime_ms,
                file.content_hash,
                file.indexed_at as i64,
                if file.generated { 1i64 } else { 0i64 },
                if file.test { 1i64 } else { 0i64 },
                git_json
            ],
        )
        .map_err(map_sql_err)?;

        if !file.symbols.is_empty() {
            let mut sym_stmt = tx
                .prepare_cached(
                    "INSERT INTO symbols(file_path, name, name_lower, kind, start_line, start_col, end_line, end_col, exported, confidence)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                )
                .map_err(map_sql_err)?;
            for sym in &file.symbols {
                sym_stmt
                    .execute(params![
                        file.path,
                        sym.name,
                        sym.name.to_lowercase(),
                        sym.kind,
                        sym.range.start_line as i64,
                        sym.range.start_column as i64,
                        sym.range.end_line as i64,
                        sym.range.end_column as i64,
                        if sym.exported { 1i64 } else { 0i64 },
                        sym.confidence
                    ])
                    .map_err(map_sql_err)?;
            }
        }

        if !file.imports.is_empty() {
            let mut imp_stmt = tx
                .prepare_cached(
                    "INSERT INTO imports(file_path, source, source_lower, names_json, line, resolved_path, confidence)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                )
                .map_err(map_sql_err)?;
            for imp in &file.imports {
                let names_json = serde_json::to_string(&imp.names).unwrap_or_else(|_| "[]".into());
                imp_stmt
                    .execute(params![
                        file.path,
                        imp.source,
                        imp.source.to_lowercase(),
                        names_json,
                        imp.line as i64,
                        imp.resolved_path,
                        imp.confidence
                    ])
                    .map_err(map_sql_err)?;
            }
        }

        if !file.references.is_empty() {
            let mut ref_stmt = tx
                .prepare_cached(
                    "INSERT INTO refs(file_path, symbol, symbol_lower, line, col, confidence)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .map_err(map_sql_err)?;
            for rf in &file.references {
                ref_stmt
                    .execute(params![
                        file.path,
                        rf.symbol,
                        rf.symbol.to_lowercase(),
                        rf.line as i64,
                        rf.column as i64,
                        rf.confidence
                    ])
                    .map_err(map_sql_err)?;
            }
        }

        Ok(())
    }

    pub fn replace_all_if_revision(
        &mut self,
        files: &[IndexedRepositoryFile],
        meta: &StoredMeta,
        expected_revision: u64,
    ) -> Result<bool, FsError> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let current_rev: Option<u64> = tx
            .query_row("SELECT value FROM meta WHERE key = 'revision'", [], |row| {
                row.get::<_, String>(0)
            })
            .optional()
            .map_err(map_sql_err)?
            .and_then(|s| s.parse().ok());
        if current_rev != Some(expected_revision) {
            return Ok(false);
        }
        tx.execute("DELETE FROM files", []).map_err(map_sql_err)?;
        for file in files {
            Self::upsert_file_tx(&tx, file)?;
        }
        Self::write_meta_tx(&tx, meta)?;
        tx.commit().map_err(map_sql_err)?;
        Ok(true)
    }

    pub fn mark_rebuilding(
        &mut self,
        workspace_root: &Path,
        head_sha: Option<String>,
        ignore_fp: Option<String>,
    ) -> Result<StoredMeta, FsError> {
        let partition_id = self.partition_id.clone();
        let ws_root_str = workspace_root.to_string_lossy().into_owned();
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(map_sql_err)?;
        let prev = Self::read_meta_tx(&tx, &partition_id, &ws_root_str)?;
        let now = now_millis();
        let marker = StoredMeta {
            schema_version: INDEX_SCHEMA_VERSION,
            partition_id,
            workspace_root: ws_root_str,
            revision: prev.as_ref().map(|m| m.revision).unwrap_or(0) + 1,
            ignore_fingerprint: ignore_fp.or_else(|| prev.as_ref().and_then(|m| m.ignore_fingerprint.clone())),
            head_sha,
            indexed_at: prev
                .as_ref()
                .map(|m| m.indexed_at)
                .filter(|&v| v > 0)
                .unwrap_or(now),
            updated_at: now,
            file_count: prev.as_ref().map(|m| m.file_count).unwrap_or(0),
            status: "rebuilding".to_string(),
            error: None,
        };
        Self::write_meta_tx(&tx, &marker)?;
        tx.commit().map_err(map_sql_err)?;
        Ok(marker)
    }

    fn read_meta_tx(
        tx: &rusqlite::Transaction<'_>,
        default_partition: &str,
        default_root: &str,
    ) -> Result<Option<StoredMeta>, FsError> {
        let mut stmt = tx
            .prepare("SELECT key, value FROM meta")
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(map_sql_err)?;
        let mut map = HashMap::new();
        for row in rows {
            let (k, v) = row.map_err(map_sql_err)?;
            map.insert(k, v);
        }
        if map.is_empty() {
            return Ok(None);
        }
        Ok(Some(StoredMeta {
            schema_version: map.get("schema_version").and_then(|s| s.parse().ok()).unwrap_or(INDEX_SCHEMA_VERSION),
            partition_id: map.get("partition_id").cloned().unwrap_or_else(|| default_partition.to_string()),
            workspace_root: map.get("workspace_root").cloned().unwrap_or_else(|| default_root.to_string()),
            revision: map.get("revision").and_then(|s| s.parse().ok()).unwrap_or(0),
            ignore_fingerprint: map.get("ignore_fingerprint").filter(|s| !s.is_empty()).cloned(),
            head_sha: map.get("head_sha").filter(|s| !s.is_empty()).cloned(),
            indexed_at: map.get("indexed_at").and_then(|s| s.parse().ok()).unwrap_or(0),
            updated_at: map.get("updated_at").and_then(|s| s.parse().ok()).unwrap_or(0),
            file_count: map.get("file_count").and_then(|s| s.parse().ok()).unwrap_or(0),
            status: map.get("status").cloned().unwrap_or_else(|| "ready".to_string()),
            error: map.get("error").filter(|s| !s.is_empty()).cloned(),
        }))
    }

    pub fn known_paths(&self) -> Result<HashSet<String>, FsError> {
        let mut stmt = self
            .conn
            .prepare("SELECT path FROM files")
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(map_sql_err)?;
        let mut set = HashSet::new();
        for row in rows {
            set.insert(row.map_err(map_sql_err)?);
        }
        Ok(set)
    }

    pub fn load_file_header(
        &self,
        path: &str,
    ) -> Result<Option<IndexedFileHeader>, FsError> {
        self.conn
            .query_row(
                "SELECT path, language, size, mtime_ms, content_hash, indexed_at, generated, is_test, git_json
                 FROM files WHERE path = ?1",
                params![path],
                |row| {
                    let git_raw: Option<String> = row.get(8)?;
                    Ok(IndexedFileHeader {
                        path: row.get(0)?,
                        language: row.get(1)?,
                        size: row.get::<_, i64>(2)? as u64,
                        mtime_ms: row.get(3)?,
                        content_hash: row.get(4)?,
                        indexed_at: row.get::<_, i64>(5)? as u64,
                        generated: row.get::<_, i64>(6)? != 0,
                        test: row.get::<_, i64>(7)? != 0,
                        git: git_raw.and_then(|s| serde_json::from_str(&s).ok()),
                    })
                },
            )
            .optional()
            .map_err(map_sql_err)
    }

    pub fn load_symbols_for_file(&self, path: &str) -> Result<Vec<IndexedSymbol>, FsError> {
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT name, kind, start_line, start_col, end_line, end_col, exported, confidence
                 FROM symbols WHERE file_path = ?1 ORDER BY id ASC",
            )
            .map_err(map_sql_err)?;
        let rows = stmt
            .query_map(params![path], |row| {
                Ok(IndexedSymbol {
                    name: row.get(0)?,
                    kind: row.get(1)?,
                    range: RepositoryRange {
                        start_line: row.get::<_, i64>(2)? as usize,
                        start_column: row.get::<_, i64>(3)? as usize,
                        end_line: row.get::<_, i64>(4)? as usize,
                        end_column: row.get::<_, i64>(5)? as usize,
                    },
                    exported: row.get::<_, i64>(6)? != 0,
                    confidence: row.get(7)?,
                })
            })
            .map_err(map_sql_err)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(map_sql_err)?);
        }
        Ok(out)
    }
}

#[derive(Debug, Clone)]
pub struct IndexedFileHeader {
    pub path: String,
    pub language: String,
    pub size: u64,
    pub mtime_ms: f64,
    pub content_hash: String,
    pub indexed_at: u64,
    pub generated: bool,
    pub test: bool,
    pub git: Option<GitFileSignal>,
}
