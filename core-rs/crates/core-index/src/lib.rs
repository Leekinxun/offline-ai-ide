pub mod extract;
pub mod git_policy;
pub mod store;

use crate::extract::{index_language_file, resolve_import};
use crate::git_policy::{
    current_head, ignore_fingerprint, list_indexable_paths, read_git_signals,
};
use crate::store::{
    index_root_dir, map_sql_err, now_millis, partition_id_for, sha256_hex, IndexedFileHeader,
    SqliteIndexDb, StoredMeta, INDEX_SCHEMA_VERSION,
};
use core_fs::path_guard::{canonicalize_workspace_root, FsError};
use core_protocol::{
    CandidateFreshness, GitFileSignal, IndexContextCandidate, IndexDefinitionRequest,
    IndexDefinitionResponse, IndexInvalidateRequest, IndexQueryRequest, IndexQueryResponse,
    IndexRebuildRequest, IndexStatusResponse, IndexedRepositoryFile, RepositoryRange,
    SearchContentRequest,
};
use core_search::context_policy::{
    evaluate_context_path, read_authorized_workspace_file, DEFAULT_CONTEXT_FILE_LIMIT,
};
use regex::Regex;
use rusqlite::params;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

const DEFAULT_MAX_INDEXED_FILES: usize = 250_000;
const LEGACY_WIN_MAX_INDEXED_FILES: usize = 20_000;
const MAX_CONTEXT_SNIPPET_LINES: usize = 80;
const MAX_CONTEXT_SNIPPET_CHARS: usize = 16_000;

const QUERY_STOPWORDS: &[&str] = &[
    "a", "an", "and", "as", "at", "by", "change", "definition", "for", "from", "in",
    "integration", "into", "of", "on", "or", "source", "test", "tests", "the", "through", "to",
    "unit", "update", "used", "with",
];

fn is_stopword(term: &str) -> bool {
    QUERY_STOPWORDS.binary_search(&term).is_ok()
}

fn test_path_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:^|/)(?:__tests__|tests?|spec)(?:/|$)|(?:^|/)(?:test_[^/]+|[^/]+\.(?:test|spec))\.[^/]+$",
        )
        .unwrap()
    })
}

fn query_term_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[A-Za-z_$][A-Za-z0-9_$.-]*").unwrap())
}

fn test_intent_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\b(?:test|tests|testing|spec|specs)\b").unwrap())
}

fn query_terms(query: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for m in query_term_regex().find_iter(query) {
        let lower = m.as_str().to_lowercase();
        if lower.len() > 1 && !is_stopword(&lower) && seen.insert(lower.clone()) {
            out.push(lower);
            if out.len() >= 30 {
                break;
            }
        }
    }
    out
}

fn excerpt_around(content: &str, line: usize) -> String {
    let lines: Vec<&str> = content.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let start = line.saturating_sub(6);
    let end = (start + MAX_CONTEXT_SNIPPET_LINES).min(lines.len());
    let joined = if start < lines.len() {
        lines[start..end].join("\n")
    } else {
        String::new()
    };
    joined.chars().take(MAX_CONTEXT_SNIPPET_CHARS).collect()
}

fn max_open_dbs() -> usize {
    std::env::var("CROWNFORGE_MAX_OPEN_INDEXES")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&n| n >= 1)
        .unwrap_or_else(|| {
            if std::env::var("CROWNFORGE_LEGACY_WINDOWS").as_deref() == Ok("1") {
                1
            } else {
                2
            }
        })
}

fn default_max_files() -> usize {
    if std::env::var("CROWNFORGE_LEGACY_WINDOWS").as_deref() == Ok("1") {
        LEGACY_WIN_MAX_INDEXED_FILES
    } else {
        DEFAULT_MAX_INDEXED_FILES
    }
}

fn index_one(
    canonical_root: &Path,
    file_path: &str,
    git_signals: &HashMap<String, GitFileSignal>,
) -> Option<IndexedRepositoryFile> {
    let file = read_authorized_workspace_file(canonical_root, file_path, DEFAULT_CONTEXT_FILE_LIMIT).ok()?;
    let extracted = index_language_file(&file.path, &file.content);
    Some(IndexedRepositoryFile {
        path: file.path.clone(),
        language: extracted.language,
        size: file.size,
        mtime_ms: file.mtime_ms,
        content_hash: sha256_hex(file.content.as_bytes()),
        indexed_at: now_millis(),
        generated: file.generated,
        test: test_path_regex().is_match(&file.path),
        symbols: extracted.symbols,
        imports: extracted.imports,
        references: extracted.references,
        git: git_signals.get(&file.path).cloned(),
    })
}

fn public_status(canonical_root: &Path, meta: Option<&StoredMeta>) -> IndexStatusResponse {
    let head = current_head(canonical_root);
    let partition_id = partition_id_for(canonical_root);
    let Some(m) = meta else {
        return IndexStatusResponse {
            schema_version: INDEX_SCHEMA_VERSION,
            partition_id,
            revision: 0,
            status: "missing".to_string(),
            file_count: 0,
            indexed_at: None,
            updated_at: None,
            head_sha: head,
            semantic_mode: "off".to_string(),
            last_error: None,
        };
    };
    let stale = m
        .head_sha
        .as_deref()
        .zip(head.as_deref())
        .map(|(old, cur)| old != cur)
        .unwrap_or(false);
    IndexStatusResponse {
        schema_version: INDEX_SCHEMA_VERSION,
        partition_id: m.partition_id.clone(),
        revision: m.revision,
        status: if stale {
            "stale".to_string()
        } else {
            m.status.clone()
        },
        file_count: m.file_count,
        indexed_at: if m.indexed_at > 0 { Some(m.indexed_at) } else { None },
        updated_at: if m.updated_at > 0 { Some(m.updated_at) } else { None },
        head_sha: head,
        semantic_mode: "off".to_string(),
        last_error: m.error.clone(),
    }
}

/// Manages bounded LRU SQLite WAL connections across workspaces (zero full-index RAM maps).
#[derive(Default)]
pub struct IndexManager {
    dbs: Mutex<HashMap<PathBuf, SqliteIndexDb>>,
}

impl IndexManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn open_db_count(&self) -> usize {
        self.dbs.lock().map(|g| g.len()).unwrap_or(0)
    }

    pub fn unload(&self, workspace_dir: &str) {
        if let Ok(root) = canonicalize_workspace_root(workspace_dir) {
            if let Ok(mut guard) = self.dbs.lock() {
                guard.remove(&root);
            }
        }
    }

    fn with_db<T>(
        &self,
        canonical_root: &Path,
        create_if_missing: bool,
        f: impl FnOnce(&mut SqliteIndexDb) -> Result<T, FsError>,
    ) -> Result<Option<T>, FsError> {
        let mut guard = self.dbs.lock().unwrap();
        if !guard.contains_key(canonical_root) {
            let max_dbs = max_open_dbs();
            while guard.len() >= max_dbs {
                let oldest = guard
                    .iter()
                    .min_by_key(|(_, db)| db.last_used)
                    .map(|(k, _)| k.clone());
                if let Some(key) = oldest {
                    guard.remove(&key);
                } else {
                    break;
                }
            }
            let Some(db) = SqliteIndexDb::open(canonical_root, create_if_missing)? else {
                return Ok(None);
            };
            guard.insert(canonical_root.to_path_buf(), db);
        }
        let db = guard.get_mut(canonical_root).unwrap();
        db.last_used = Instant::now();
        f(db).map(Some)
    }

    pub fn status(&self, workspace_dir: &str) -> Result<IndexStatusResponse, FsError> {
        let root = canonicalize_workspace_root(workspace_dir)?;
        let meta = self
            .with_db(&root, false, |db| db.read_meta())?
            .flatten();
        Ok(public_status(&root, meta.as_ref()))
    }

    pub fn rebuild(&self, req: &IndexRebuildRequest) -> Result<IndexStatusResponse, FsError> {
        let root = canonicalize_workspace_root(&req.workspace_dir)?;
        let max_files = req.max_files.unwrap_or_else(default_max_files).max(1);

        // Clean any legacy dead `.lock` files left by v1 JSON store so recovery tests succeed cleanly.
        let legacy_lock = index_root_dir(&root).join(".lock");
        if legacy_lock.exists() {
            let _ = fs::remove_file(&legacy_lock);
        }

        for _attempt in 0..8 {
            let start_fp = ignore_fingerprint(&root);
            let head = current_head(&root);
            let marker = self
                .with_db(&root, true, |db| {
                    db.mark_rebuilding(&root, head.clone(), Some(start_fp.clone()))
                })?
                .unwrap();

            let paths = list_indexable_paths(&root, None, max_files);
            if start_fp != ignore_fingerprint(&root) {
                continue;
            }
            let git_signals = read_git_signals(&root);
            let mut files: Vec<IndexedRepositoryFile> = Vec::with_capacity(paths.len());
            for p in &paths {
                if let Some(indexed) = index_one(&root, p, &git_signals) {
                    files.push(indexed);
                }
            }
            let known: HashSet<String> = files.iter().map(|f| f.path.clone()).collect();
            for file in &mut files {
                for imp in &mut file.imports {
                    imp.resolved_path = resolve_import(&file.path, &imp.source, &known);
                }
            }
            if let Some(delay) = req.test_delay_ms {
                if delay > 0 {
                    std::thread::sleep(std::time::Duration::from_millis(delay.min(5_000)));
                }
            }
            if start_fp != ignore_fingerprint(&root) {
                continue;
            }

            let now = now_millis();
            let completed = StoredMeta {
                schema_version: INDEX_SCHEMA_VERSION,
                partition_id: marker.partition_id.clone(),
                workspace_root: root.to_string_lossy().into_owned(),
                revision: marker.revision + 1,
                ignore_fingerprint: Some(start_fp.clone()),
                head_sha: current_head(&root),
                indexed_at: if marker.indexed_at > 0 { marker.indexed_at } else { now },
                updated_at: now,
                file_count: files.len(),
                status: "ready".to_string(),
                error: None,
            };
            let committed = self
                .with_db(&root, true, |db| {
                    db.replace_all_if_revision(&files, &completed, marker.revision)
                })?
                .unwrap_or(false);
            if !committed {
                // Concurrent invalidation bumped revision while rebuilding; retry with fresh files.
                continue;
            }
            return Ok(public_status(&root, Some(&completed)));
        }
        self.status(&req.workspace_dir)
    }

    pub fn invalidate(&self, req: &IndexInvalidateRequest) -> Result<IndexStatusResponse, FsError> {
        let root = canonicalize_workspace_root(&req.workspace_dir)?;
        let existing_meta = self.with_db(&root, false, |db| db.read_meta())?.flatten();
        if existing_meta.is_none() {
            return self.rebuild(&IndexRebuildRequest {
                workspace_dir: req.workspace_dir.clone(),
                max_files: None,
                test_delay_ms: None,
            });
        }
        let current_meta = existing_meta.unwrap();

        let touches_ignore = req.mutations.iter().any(|m| {
            let base = m.path.rsplit('/').next().unwrap_or(&m.path);
            matches!(base, ".gitignore" | ".ignore" | ".rgignore")
        });
        let policy_fp = ignore_fingerprint(&root);
        if touches_ignore || current_meta.ignore_fingerprint.as_deref() != Some(policy_fp.as_str()) {
            return self.rebuild(&IndexRebuildRequest {
                workspace_dir: req.workspace_dir.clone(),
                max_files: None,
                test_delay_ms: None,
            });
        }

        let topology_changed = req.mutations.iter().any(|m| {
            m.scope.as_deref() == Some("prefix")
                || matches!(m.operation.as_str(), "create" | "delete" | "rename")
        });

        let max_files = default_max_files();
        let res = self
            .with_db(&root, true, |db| {
                let existing_paths = db.known_paths()?;
                let mut changes: HashMap<String, Option<IndexedRepositoryFile>> = HashMap::new();
                let mut git_signals: HashMap<String, GitFileSignal> = HashMap::new();

                let under_prefix = |p: &str, prefix: &str| {
                    p == prefix || p.starts_with(&format!("{}/", prefix))
                };

                for mutation in &req.mutations {
                    let prefix_scope = mutation.scope.as_deref() == Some("prefix");
                    if mutation.operation == "rename" {
                        if let Some(ref prev_raw) = mutation.previous_path {
                            let prev_policy = evaluate_context_path(prev_raw);
                            if let Some(prev_norm) = prev_policy.normalized_path {
                                if prefix_scope {
                                    for p in &existing_paths {
                                        if under_prefix(p, &prev_norm) {
                                            changes.insert(p.clone(), None);
                                        }
                                    }
                                } else {
                                    changes.insert(prev_norm, None);
                                }
                            }
                        }
                    }

                    let policy = evaluate_context_path(&mutation.path);
                    let Some(norm) = policy.normalized_path else {
                        continue;
                    };
                    if prefix_scope {
                        if mutation.operation == "delete" || !policy.allowed {
                            for p in &existing_paths {
                                if under_prefix(p, &norm) {
                                    changes.insert(p.clone(), None);
                                }
                            }
                            continue;
                        }
                        let discovered: HashSet<String> =
                            list_indexable_paths(&root, Some(&norm), max_files)
                                .into_iter()
                                .collect();
                        for p in &existing_paths {
                            if under_prefix(p, &norm) && !discovered.contains(p) {
                                changes.insert(p.clone(), None);
                            }
                        }
                        for p in discovered {
                            let prev_git = db
                                .load_file_header(&p)?
                                .and_then(|h| h.git)
                                .unwrap_or(GitFileSignal {
                                    commit: None,
                                    committed_at: None,
                                    author: None,
                                    change_count: 0,
                                    dirty: None,
                                });
                            git_signals.insert(
                                p.clone(),
                                GitFileSignal {
                                    dirty: Some(true),
                                    ..prev_git
                                },
                            );
                            changes.insert(p.clone(), index_one(&root, &p, &git_signals));
                        }
                        continue;
                    }

                    if mutation.operation == "delete" || !policy.allowed {
                        changes.insert(norm, None);
                    } else {
                        let prev_git = db
                            .load_file_header(&norm)?
                            .and_then(|h| h.git)
                            .unwrap_or(GitFileSignal {
                                commit: None,
                                committed_at: None,
                                author: None,
                                change_count: 0,
                                dirty: None,
                            });
                        git_signals.insert(
                            norm.clone(),
                            GitFileSignal {
                                dirty: Some(true),
                                ..prev_git
                            },
                        );
                        changes.insert(norm.clone(), index_one(&root, &norm, &git_signals));
                    }
                }

                if changes.is_empty() {
                    let meta = db.read_meta()?;
                    return Ok(public_status(&root, meta.as_ref()));
                }

                // Compute updated path set for import resolution.
                let mut known_after = existing_paths;
                for (p, maybe_file) in &changes {
                    if maybe_file.is_some() {
                        known_after.insert(p.clone());
                    } else {
                        known_after.remove(p);
                    }
                }

                for maybe_file in changes.values_mut() {
                    if let Some(file) = maybe_file {
                        for imp in &mut file.imports {
                            imp.resolved_path = resolve_import(&file.path, &imp.source, &known_after);
                        }
                    }
                }

                let tx = db.conn.transaction().map_err(map_sql_err)?;
                for (p, maybe_file) in &changes {
                    match maybe_file {
                        Some(file) => SqliteIndexDb::upsert_file_tx(&tx, file)?,
                        None => {
                            tx.execute("DELETE FROM files WHERE path = ?1", params![p])
                                .map_err(map_sql_err)?;
                        }
                    }
                }

                // If topology changed, repair only imports whose resolved_path actually shifted,
                // without touching `files.indexed_at` on unrelated files.
                if topology_changed {
                    let mut to_update: Vec<(i64, Option<String>)> = Vec::new();
                    {
                        let mut stmt = tx
                            .prepare("SELECT id, file_path, source, resolved_path FROM imports")
                            .map_err(map_sql_err)?;
                        let rows = stmt
                            .query_map([], |row| {
                                Ok((
                                    row.get::<_, i64>(0)?,
                                    row.get::<_, String>(1)?,
                                    row.get::<_, String>(2)?,
                                    row.get::<_, Option<String>>(3)?,
                                ))
                            })
                            .map_err(map_sql_err)?;
                        for row in rows {
                            let (id, file_path, source, old_resolved) = row.map_err(map_sql_err)?;
                            let new_resolved = resolve_import(&file_path, &source, &known_after);
                            if new_resolved != old_resolved {
                                to_update.push((id, new_resolved));
                            }
                        }
                    }
                    if !to_update.is_empty() {
                        let mut upd = tx
                            .prepare_cached("UPDATE imports SET resolved_path = ?1 WHERE id = ?2")
                            .map_err(map_sql_err)?;
                        for (id, resolved) in to_update {
                            upd.execute(params![resolved, id]).map_err(map_sql_err)?;
                        }
                    }
                }

                let file_count: i64 = tx
                    .query_row("SELECT COUNT(*) FROM files", [], |row| row.get(0))
                    .map_err(map_sql_err)?;
                let now = now_millis();
                let next_meta = StoredMeta {
                    schema_version: INDEX_SCHEMA_VERSION,
                    partition_id: db.partition_id.clone(),
                    workspace_root: root.to_string_lossy().into_owned(),
                    revision: current_meta.revision + 1,
                    ignore_fingerprint: Some(policy_fp.clone()),
                    head_sha: current_head(&root),
                    indexed_at: if current_meta.indexed_at > 0 {
                        current_meta.indexed_at
                    } else {
                        now
                    },
                    updated_at: now,
                    file_count: file_count as usize,
                    status: "ready".to_string(),
                    error: None,
                };
                SqliteIndexDb::write_meta_tx(&tx, &next_meta)?;
                tx.commit().map_err(map_sql_err)?;
                Ok(public_status(&root, Some(&next_meta)))
            })?
            .unwrap();

        if policy_fp != ignore_fingerprint(&root) {
            return self.rebuild(&IndexRebuildRequest {
                workspace_dir: req.workspace_dir.clone(),
                max_files: None,
                test_delay_ms: None,
            });
        }
        Ok(res)
    }

    pub fn find_definition(
        &self,
        req: &IndexDefinitionRequest,
    ) -> Result<IndexDefinitionResponse, FsError> {
        let sym = req.symbol.trim();
        if sym.is_empty() {
            return Ok(IndexDefinitionResponse {
                path: None,
                selection: None,
            });
        }
        let root = canonicalize_workspace_root(&req.workspace_dir)?;
        let current_dir = req.current_path.as_deref().map(|p| {
            let norm = p.replace('\\', "/");
            norm.rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_default()
        });

        let matches: Vec<(String, String, RepositoryRange, i64)> = self
            .with_db(&root, false, |db| {
                let Some(meta) = db.read_meta()? else {
                    return Ok(Vec::new());
                };
                let st = public_status(&root, Some(&meta));
                if st.status != "ready" {
                    return Ok(Vec::new());
                }
                let mut stmt = db
                    .conn
                    .prepare(
                        "SELECT s.file_path, f.content_hash, s.start_line, s.start_col, s.end_line, s.end_col, s.confidence
                         FROM symbols s
                         JOIN files f ON f.path = s.file_path
                         WHERE s.name = ?1",
                    )
                    .map_err(map_sql_err)?;
                let rows = stmt
                    .query_map(params![sym], |row| {
                        let file_path: String = row.get(0)?;
                        let content_hash: String = row.get(1)?;
                        let range = RepositoryRange {
                            start_line: row.get::<_, i64>(2)? as usize,
                            start_column: row.get::<_, i64>(3)? as usize,
                            end_line: row.get::<_, i64>(4)? as usize,
                            end_column: row.get::<_, i64>(5)? as usize,
                        };
                        let confidence: String = row.get(6)?;
                        Ok((file_path, content_hash, range, confidence))
                    })
                    .map_err(map_sql_err)?;
                let mut out = Vec::new();
                for row in rows {
                    let (file_path, content_hash, range, confidence) = row.map_err(map_sql_err)?;
                    let mut score = if confidence == "exact" { 100 } else { 50 };
                    if let Some(ref cur_dir) = current_dir {
                        let f_dir = file_path
                            .rsplit_once('/')
                            .map(|(d, _)| d)
                            .unwrap_or("");
                        if f_dir == cur_dir {
                            score += 25;
                        }
                    }
                    out.push((file_path, content_hash, range, score));
                }
                Ok(out)
            })?
            .unwrap_or_default();

        let mut sorted = matches;
        sorted.sort_by(|a, b| b.3.cmp(&a.3).then_with(|| a.0.cmp(&b.0)));
        for (file_path, content_hash, range, _) in sorted {
            if let Ok(live) =
                read_authorized_workspace_file(&root, &file_path, DEFAULT_CONTEXT_FILE_LIMIT)
            {
                if sha256_hex(live.content.as_bytes()) == content_hash {
                    return Ok(IndexDefinitionResponse {
                        path: Some(file_path),
                        selection: Some(range),
                    });
                }
            }
        }
        Ok(IndexDefinitionResponse {
            path: None,
            selection: None,
        })
    }

    pub fn query(&self, req: &IndexQueryRequest) -> Result<IndexQueryResponse, FsError> {
        let root = canonicalize_workspace_root(&req.workspace_dir)?;
        let start_fp = ignore_fingerprint(&root);

        let cur_status = self.status(&req.workspace_dir)?;
        let needs_rebuild = cur_status.status != "ready"
            || self
                .with_db(&root, false, |db| db.read_meta())?
                .flatten()
                .and_then(|m| m.ignore_fingerprint)
                .as_deref()
                != Some(start_fp.as_str());

        if needs_rebuild {
            if !req.rebuild_if_missing {
                // Non-blocking fallback when caller prefers instant lexical search without cold rebuild.
                return Ok(IndexQueryResponse {
                    candidates: Vec::new(),
                    revision: cur_status.revision,
                });
            }
            let rebuilt = self.rebuild(&IndexRebuildRequest {
                workspace_dir: req.workspace_dir.clone(),
                max_files: None,
                test_delay_ms: None,
            })?;
            if rebuilt.status != "ready" {
                return Ok(IndexQueryResponse {
                    candidates: Vec::new(),
                    revision: rebuilt.revision,
                });
            }
        }

        let terms = query_terms(&req.query);
        let term_set: HashSet<String> = terms.iter().cloned().collect();
        let test_intent = test_intent_regex().is_match(&req.query);

        let current_path_norm = req
            .current_path
            .as_deref()
            .and_then(|p| evaluate_context_path(p).normalized_path);
        let mut changed_paths: HashSet<String> = req
            .changed_paths
            .iter()
            .filter_map(|p| evaluate_context_path(p).normalized_path)
            .collect();
        if let Some(ref cp) = current_path_norm {
            changed_paths.insert(cp.clone());
        }
        let excluded: HashSet<String> = req
            .excluded_paths
            .iter()
            .filter_map(|p| evaluate_context_path(p).normalized_path)
            .collect();
        let pinned: HashSet<String> = req
            .pinned_paths
            .iter()
            .filter_map(|p| {
                let d = evaluate_context_path(p);
                if d.allowed {
                    d.normalized_path
                } else {
                    None
                }
            })
            .collect();

        let (revision, mut candidate_map) = self
            .with_db(&root, false, |db| {
                let Some(meta) = db.read_meta()? else {
                    return Ok((0u64, HashMap::new()));
                };
                if meta.ignore_fingerprint.as_deref() != Some(start_fp.as_str()) {
                    return Ok((meta.revision, HashMap::new()));
                }

                let mut candidates: HashMap<String, IndexContextCandidate> = HashMap::new();
                let insert_candidate =
                    |map: &mut HashMap<String, IndexContextCandidate>,
                     next: IndexContextCandidate| {
                        let Some(ref p) = next.path else { return };
                        if excluded.contains(p) {
                            return;
                        }
                        let replace = map
                            .get(&next.source_key)
                            .map(|cur| next.score > cur.score)
                            .unwrap_or(true);
                        if replace {
                            map.insert(next.source_key.clone(), next);
                        }
                    };

                let make_cand = |hdr: &IndexedFileHeader,
                                 source_key: String,
                                 kind: &str,
                                 symbol: Option<String>,
                                 range: Option<RepositoryRange>,
                                 reasons: Vec<String>,
                                 score: i64|
                 -> IndexContextCandidate {
                    IndexContextCandidate {
                        source_key,
                        kind: kind.to_string(),
                        path: Some(hdr.path.clone()),
                        symbol,
                        range,
                        reasons,
                        estimated_tokens: 0,
                        freshness: CandidateFreshness {
                            index_revision: meta.revision,
                            indexed_at: hdr.indexed_at,
                            verified_at: 0,
                            content_hash: Some(hdr.content_hash.clone()),
                        },
                        trust: if hdr.generated {
                            "generated".to_string()
                        } else {
                            "workspace".to_string()
                        },
                        content_digest: None,
                        generated: hdr.generated,
                        score,
                        content: None,
                    }
                };

                // 1. Pinned, changed, path-matching, dirty git, and test-file headers via SQL.
                {
                    let mut stmt = db
                        .conn
                        .prepare(
                            "SELECT path, path_lower, language, size, mtime_ms, content_hash, indexed_at, generated, is_test, git_json
                             FROM files",
                        )
                        .map_err(map_sql_err)?;
                    let rows = stmt
                        .query_map([], |row| {
                            let git_raw: Option<String> = row.get(9)?;
                            Ok((
                                row.get::<_, String>(1)?,
                                IndexedFileHeader {
                                    path: row.get(0)?,
                                    language: row.get(2)?,
                                    size: row.get::<_, i64>(3)? as u64,
                                    mtime_ms: row.get(4)?,
                                    content_hash: row.get(5)?,
                                    indexed_at: row.get::<_, i64>(6)? as u64,
                                    generated: row.get::<_, i64>(7)? != 0,
                                    test: row.get::<_, i64>(8)? != 0,
                                    git: git_raw.and_then(|s| serde_json::from_str(&s).ok()),
                                },
                            ))
                        })
                        .map_err(map_sql_err)?;
                    for row in rows {
                        let (path_lower, hdr) = row.map_err(map_sql_err)?;
                        if excluded.contains(&hdr.path) {
                            continue;
                        }
                        let path_hits: Vec<&str> = terms
                            .iter()
                            .filter(|t| path_lower.contains(t.as_str()))
                            .map(String::as_str)
                            .collect();
                        let is_pinned = pinned.contains(&hdr.path);
                        if !path_hits.is_empty() || is_pinned {
                            let score =
                                (if is_pinned { 1000 } else { 80 }) + (path_hits.len() as i64) * 10;
                            let reason = if is_pinned {
                                "user pinned authorized path".to_string()
                            } else {
                                format!("path matches {}", path_hits.join(", "))
                            };
                            insert_candidate(&mut candidates, make_cand(
                                &hdr,
                                format!("path:{}", hdr.path),
                                "path",
                                None,
                                None,
                                vec![reason],
                                score,
                            ));
                        }
                        if changed_paths.contains(&hdr.path) {
                            insert_candidate(&mut candidates, make_cand(
                                &hdr,
                                format!("changed:{}", hdr.path),
                                "path",
                                None,
                                None,
                                vec!["current or changed path".to_string()],
                                165,
                            ));
                        }
                        if hdr.test && !path_hits.is_empty() {
                            insert_candidate(&mut candidates, make_cand(
                                &hdr,
                                format!("test:{}", hdr.path),
                                "test",
                                None,
                                None,
                                vec!["related test file".to_string()],
                                135,
                            ));
                        }
                        if hdr.git.as_ref().and_then(|g| g.dirty) == Some(true)
                            && (!path_hits.is_empty()
                                || current_path_norm.as_deref() == Some(hdr.path.as_str()))
                        {
                            insert_candidate(&mut candidates, make_cand(
                                &hdr,
                                format!("git:{}", hdr.path),
                                "git",
                                None,
                                None,
                                vec!["recent uncommitted change".to_string()],
                                100,
                            ));
                        }
                    }
                }

                // 2. Symbol definition matches via indexed SQL LIKE query.
                if !terms.is_empty() {
                    let mut sym_stmt = db
                        .conn
                        .prepare(
                            "SELECT s.file_path, s.name, s.name_lower, s.start_line, s.start_col, s.end_line, s.end_col
                             FROM symbols s
                             WHERE s.name_lower LIKE ?1",
                        )
                        .map_err(map_sql_err)?;
                    let mut matched_syms: HashMap<(String, String, usize), (RepositoryRange, String)> =
                        HashMap::new();
                    for term in &terms {
                        let pat = format!("%{}%", term);
                        let rows = sym_stmt
                            .query_map(params![pat], |row| {
                                Ok((
                                    row.get::<_, String>(0)?,
                                    row.get::<_, String>(1)?,
                                    row.get::<_, String>(2)?,
                                    RepositoryRange {
                                        start_line: row.get::<_, i64>(3)? as usize,
                                        start_column: row.get::<_, i64>(4)? as usize,
                                        end_line: row.get::<_, i64>(5)? as usize,
                                        end_column: row.get::<_, i64>(6)? as usize,
                                    },
                                ))
                            })
                            .map_err(map_sql_err)?;
                        for row in rows {
                            let (fp, name, name_lower, range) = row.map_err(map_sql_err)?;
                            if excluded.contains(&fp) {
                                continue;
                            }
                            matched_syms
                                .entry((fp, name, range.start_line))
                                .or_insert((range, name_lower));
                        }
                    }
                    for ((fp, name, start_line), (range, name_lower)) in matched_syms {
                        let Some(hdr) = db.load_file_header(&fp)? else {
                            continue;
                        };
                        let hits: Vec<&str> = terms
                            .iter()
                            .filter(|t| name_lower.contains(t.as_str()))
                            .map(String::as_str)
                            .collect();
                        if hits.is_empty() {
                            continue;
                        }
                        let exact = hits.iter().any(|t| *t == name_lower);
                        let score = (if hdr.test { 150 } else { 180 })
                            + if exact {
                                60
                            } else {
                                (hits.len() as i64) * 20
                            };
                        insert_candidate(&mut candidates, make_cand(
                            &hdr,
                            format!("definition:{}:{}:{}", fp, name, start_line),
                            "definition",
                            Some(name),
                            Some(range),
                            vec![format!("symbol definition matches {}", hits.join(", "))],
                            score,
                        ));
                    }
                }

                // 3. Exact reference matches via indexed SQL `refs(symbol_lower)`.
                if !terms.is_empty() {
                    let mut ref_stmt = db
                        .conn
                        .prepare(
                            "SELECT file_path, symbol, line, col FROM refs WHERE symbol_lower = ?1",
                        )
                        .map_err(map_sql_err)?;
                    let mut seen_ref_files = HashSet::new();
                    for term in &terms {
                        let rows = ref_stmt
                            .query_map(params![term], |row| {
                                Ok((
                                    row.get::<_, String>(0)?,
                                    row.get::<_, String>(1)?,
                                    row.get::<_, i64>(2)? as usize,
                                    row.get::<_, i64>(3)? as usize,
                                ))
                            })
                            .map_err(map_sql_err)?;
                        for row in rows {
                            let (fp, symbol, line, col) = row.map_err(map_sql_err)?;
                            if excluded.contains(&fp) || !seen_ref_files.insert(fp.clone()) {
                                continue;
                            }
                            let Some(hdr) = db.load_file_header(&fp)? else {
                                continue;
                            };
                            let range = RepositoryRange {
                                start_line: line,
                                start_column: col,
                                end_line: line,
                                end_column: col + symbol.len(),
                            };
                            insert_candidate(&mut candidates, make_cand(
                                &hdr,
                                format!("reference:{}:{}:{}", fp, symbol, line),
                                "reference",
                                Some(symbol),
                                Some(range),
                                vec!["file references a query symbol".to_string()],
                                110,
                            ));
                            if hdr.test {
                                insert_candidate(&mut candidates, make_cand(
                                    &hdr,
                                    format!("test:{}", fp),
                                    "test",
                                    None,
                                    None,
                                    vec!["related test file".to_string()],
                                    135,
                                ));
                            }
                        }
                    }
                }

                // 4. Import matches & 1-hop graph expansion via SQL `imports`.
                let current_file_ref_match = if let Some(ref cur) = current_path_norm {
                    if terms.is_empty() {
                        false
                    } else {
                        let mut stmt = db
                            .conn
                            .prepare("SELECT symbol_lower FROM refs WHERE file_path = ?1")
                            .map_err(map_sql_err)?;
                        let rows = stmt
                            .query_map(params![cur], |row| row.get::<_, String>(0))
                            .map_err(map_sql_err)?;
                        let mut found = false;
                        for row in rows {
                            if term_set.contains(&row.map_err(map_sql_err)?) {
                                found = true;
                                break;
                            }
                        }
                        found
                    }
                } else {
                    false
                };

                let mut import_rows: Vec<(String, String, String, Vec<String>, usize, Option<String>)> =
                    Vec::new();
                {
                    let mut stmt = db
                        .conn
                        .prepare(
                            "SELECT file_path, source, source_lower, names_json, line, resolved_path
                             FROM imports",
                        )
                        .map_err(map_sql_err)?;
                    let rows = stmt
                        .query_map([], |row| {
                            let names_json: String = row.get(3)?;
                            let names: Vec<String> =
                                serde_json::from_str(&names_json).unwrap_or_default();
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, String>(2)?,
                                names,
                                row.get::<_, i64>(4)? as usize,
                                row.get::<_, Option<String>>(5)?,
                            ))
                        })
                        .map_err(map_sql_err)?;
                    for row in rows {
                        import_rows.push(row.map_err(map_sql_err)?);
                    }
                }

                // Direct import matches & test files importing currentPath.
                let mut seen_import_files = HashSet::new();
                for (fp, _source, source_lower, names, line, resolved_path) in &import_rows {
                    if excluded.contains(fp) {
                        continue;
                    }
                    let matches_imp = terms.iter().any(|t| {
                        source_lower.contains(t.as_str())
                            || names.iter().any(|n| n.to_lowercase().contains(t.as_str()))
                    });
                    if matches_imp && seen_import_files.insert(fp.clone()) {
                        if let Some(hdr) = db.load_file_header(fp)? {
                            insert_candidate(&mut candidates, make_cand(
                                &hdr,
                                format!("import:{}:{}", fp, line),
                                "import",
                                None,
                                None,
                                vec!["import relationship matches query".to_string()],
                                125,
                            ));
                        }
                    }
                    if let (Some(ref cur), Some(ref target)) = (&current_path_norm, resolved_path) {
                        if target == cur {
                            if let Some(hdr) = db.load_file_header(fp)? {
                                if hdr.test {
                                    insert_candidate(&mut candidates, make_cand(
                                        &hdr,
                                        format!("test:{}", fp),
                                        "test",
                                        None,
                                        None,
                                        vec!["related test file".to_string()],
                                        135,
                                    ));
                                }
                            }
                        }
                    }
                }

                // 1-hop graph expansion from authorized seeds.
                let mut seed_paths: HashSet<String> = candidates
                    .values()
                    .filter_map(|c| c.path.clone())
                    .collect();

                for (fp, _source, _source_lower, names, line, resolved_path) in &import_rows {
                    if excluded.contains(fp) {
                        continue;
                    }
                    let Some(target_path) = resolved_path.as_deref() else {
                        continue;
                    };
                    let import_matches = terms.iter().any(|t| {
                        names.iter().any(|n| {
                            let nl = n.to_lowercase();
                            nl == *t || nl.contains(t.as_str())
                        })
                    });
                    let cur_matches =
                        current_path_norm.as_deref() == Some(fp.as_str()) && current_file_ref_match;
                    if import_matches || cur_matches {
                        if !excluded.contains(target_path) {
                            if let Some(target_hdr) = db.load_file_header(target_path)? {
                                let target_syms = db.load_symbols_for_file(target_path)?;
                                let def = target_syms
                                    .iter()
                                    .find(|s| {
                                        term_set.contains(&s.name.to_lowercase())
                                            || names.contains(&s.name)
                                    })
                                    .or_else(|| target_syms.first());
                                insert_candidate(&mut candidates, make_cand(
                                    &target_hdr,
                                    format!("graph-target:{}:{}:{}", target_path, fp, line),
                                    "import",
                                    def.map(|d| d.name.clone()),
                                    def.map(|d| d.range.clone()),
                                    vec![format!("imported by {}", fp)],
                                    250,
                                ));
                                seed_paths.insert(target_path.to_string());
                            }
                        }
                    }
                    if seed_paths.contains(target_path) || changed_paths.contains(target_path) {
                        if let Some(hdr) = db.load_file_header(fp)? {
                            let (sk, kind, reason, score) = if hdr.test {
                                (
                                    format!("test:{}:{}", fp, target_path),
                                    "test",
                                    format!("test imports changed file {}", target_path),
                                    if test_intent { 320 } else { 190 },
                                )
                            } else {
                                (
                                    format!("graph-caller:{}:{}", fp, target_path),
                                    "import",
                                    format!("imports matched file {}", target_path),
                                    170,
                                )
                            };
                            insert_candidate(&mut candidates, make_cand(&hdr, sk, kind, None, None, vec![reason], score));
                        }
                    }
                }

                // 5. Lexical fallback when structural candidates are empty.
                if candidates.is_empty() && !req.query.trim().is_empty() {
                    if let Ok(lex) = core_search::search_content(&SearchContentRequest {
                        workspace_dir: req.workspace_dir.clone(),
                        query: req.query.clone(),
                        scope_path: None,
                        is_regex: false,
                        match_case: false,
                        whole_word: false,
                        include: None,
                        exclude: None,
                        use_ignore_files: true,
                        max_results: Some(req.max_results.unwrap_or(20).min(100)),
                    }) {
                        for m in lex.results {
                            if let Some(hdr) = db.load_file_header(&m.path)? {
                                insert_candidate(&mut candidates, make_cand(
                                    &hdr,
                                    format!("lexical:{}:{}:{}", m.path, m.line, m.column),
                                    "lexical",
                                    None,
                                    Some(RepositoryRange {
                                        start_line: m.line,
                                        start_column: m.column,
                                        end_line: m.line,
                                        end_column: m.column + m.match_length,
                                    }),
                                    vec!["ripgrep lexical match".to_string()],
                                    145,
                                ));
                            }
                        }
                    }
                }

                // 6. Diagnostics & ownership signals.
                for diag in &req.diagnostics {
                    if excluded.contains(&diag.path) {
                        continue;
                    }
                    let Some(hdr) = db.load_file_header(&diag.path)? else {
                        continue;
                    };
                    let msg_l = diag.message.to_lowercase();
                    let path_l = diag.path.to_lowercase();
                    if !terms.is_empty()
                        && !terms
                            .iter()
                            .any(|t| msg_l.contains(t.as_str()) || path_l.contains(t.as_str()))
                    {
                        continue;
                    }
                    let score = if diag.severity == "error" { 170 } else { 120 };
                    insert_candidate(&mut candidates, make_cand(
                        &hdr,
                        format!("diagnostic:{}:{}:{}", diag.path, diag.line, diag.column),
                        "diagnostic",
                        None,
                        Some(RepositoryRange {
                            start_line: diag.line,
                            start_column: diag.column,
                            end_line: diag.line,
                            end_column: diag.column + 1,
                        }),
                        vec![format!("{} diagnostic matches query", diag.severity)],
                        score,
                    ));
                }

                for own in &req.ownership {
                    if excluded.contains(&own.path) {
                        continue;
                    }
                    let Some(hdr) = db.load_file_header(&own.path)? else {
                        continue;
                    };
                    let owner_l = own.owner.to_lowercase();
                    let path_l = own.path.to_lowercase();
                    let matches_own = terms
                        .iter()
                        .any(|t| owner_l.contains(t.as_str()) || path_l.contains(t.as_str()));
                    if !matches_own && current_path_norm.as_deref() != Some(own.path.as_str()) {
                        continue;
                    }
                    insert_candidate(&mut candidates, make_cand(
                        &hdr,
                        format!("ownership:{}:{}:{}", own.path, own.source, own.owner),
                        "ownership",
                        None,
                        None,
                        vec![format!("{} owner: {}", own.source, own.owner)],
                        90,
                    ));
                }

                Ok((meta.revision, candidates))
            })?
            .unwrap_or_else(|| (0, HashMap::new()));

        let mut ranked: Vec<IndexContextCandidate> = candidate_map.drain().map(|(_, v)| v).collect();
        ranked.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.source_key.cmp(&b.source_key)));

        let max_results = req.max_results.unwrap_or(20).clamp(1, 100);
        let max_tokens = req.max_tokens.unwrap_or(8_000).max(256);

        let mut result = Vec::new();
        let mut used_tokens = 0usize;
        for mut entry in ranked {
            if result.len() >= max_results {
                break;
            }
            let Some(ref file_path) = entry.path else {
                continue;
            };
            let Ok(live) =
                read_authorized_workspace_file(&root, file_path, DEFAULT_CONTEXT_FILE_LIMIT)
            else {
                continue;
            };
            let live_hash = sha256_hex(live.content.as_bytes());
            if entry.freshness.content_hash.as_deref() != Some(live_hash.as_str()) {
                continue;
            }
            let line = entry.range.as_ref().map(|r| r.start_line).unwrap_or(1);
            let snippet = excerpt_around(&live.content, line);
            let estimated_tokens = snippet.chars().count().div_ceil(4);
            if !result.is_empty() && used_tokens + estimated_tokens > max_tokens {
                continue;
            }
            entry.content_digest = Some(sha256_hex(snippet.as_bytes()));
            entry.content = Some(snippet);
            entry.estimated_tokens = estimated_tokens;
            entry.freshness.verified_at = now_millis();
            entry.freshness.content_hash = Some(live_hash);
            used_tokens += estimated_tokens;
            result.push(entry);
        }

        // Fail closed if ignore policy changed during retrieval.
        if start_fp != ignore_fingerprint(&root) {
            return Ok(IndexQueryResponse {
                candidates: Vec::new(),
                revision,
            });
        }

        Ok(IndexQueryResponse {
            candidates: result,
            revision,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core_protocol::IndexMutationItem;

    fn temp_ws(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cf-core-index-{}-{}-{}",
            tag,
            std::process::id(),
            now_millis()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sqlite_wal_rebuild_incremental_query_and_unload() {
        let ws = temp_ws("wal");
        fs::create_dir_all(ws.join("src")).unwrap();
        fs::write(
            ws.join("src/service.ts"),
            "export function calculateTotal(items: number[]) { return items.length; }\nexport { calculateTotal as publicTotal };\n",
        )
        .unwrap();
        fs::write(
            ws.join("src/consumer.ts"),
            "import { calculateTotal } from './service';\nexport const result = calculateTotal([1, 2]);\n",
        )
        .unwrap();
        fs::write(ws.join("src/secret.ts"), "export const KEY = 'sk-live_SECRET1234567890';\n").unwrap();

        let ws_str = ws.to_string_lossy().into_owned();
        let mgr = IndexManager::new();
        let st = mgr
            .rebuild(&IndexRebuildRequest {
                workspace_dir: ws_str.clone(),
                max_files: None,
                test_delay_ms: None,
            })
            .unwrap();
        assert_eq!(st.status, "ready");
        assert_eq!(st.file_count, 2); // secret.ts excluded

        let def = mgr
            .find_definition(&IndexDefinitionRequest {
                workspace_dir: ws_str.clone(),
                symbol: "publicTotal".into(),
                current_path: Some("src/consumer.ts".into()),
            })
            .unwrap();
        assert_eq!(def.path.as_deref(), Some("src/service.ts"));

        let q = mgr
            .query(&IndexQueryRequest {
                workspace_dir: ws_str.clone(),
                query: "calculateTotal".into(),
                current_path: Some("src/consumer.ts".into()),
                changed_paths: vec![],
                pinned_paths: vec![],
                excluded_paths: vec![],
                max_results: Some(10),
                max_tokens: Some(10_000),
                diagnostics: vec![],
                ownership: vec![],
                rebuild_if_missing: true,
            })
            .unwrap();
        assert!(q.candidates.iter().any(|c| c.path.as_deref() == Some("src/service.ts")));
        assert!(q.candidates.iter().all(|c| c.path.as_deref() != Some("src/secret.ts")));

        // Incremental create updates SQLite revision without losing existing files.
        fs::write(ws.join("src/added.ts"), "export const newlyAdded = 42;\n").unwrap();
        let st2 = mgr
            .invalidate(&IndexInvalidateRequest {
                workspace_dir: ws_str.clone(),
                mutations: vec![IndexMutationItem {
                    path: "src/added.ts".into(),
                    operation: "create".into(),
                    previous_path: None,
                    scope: None,
                }],
            })
            .unwrap();
        assert!(st2.revision > st.revision);
        assert_eq!(st2.file_count, 3);

        mgr.unload(&ws_str);
        assert_eq!(mgr.open_db_count(), 0);
        let _ = fs::remove_dir_all(&ws);
    }
}
