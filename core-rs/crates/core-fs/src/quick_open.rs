use crate::path_guard::{
    canonicalize_workspace_root, is_ignored_system_dir, is_reserved_metadata_dir, is_shallow_dir,
    FsError,
};
use core_protocol::{EntryKind, QuickOpenEntry, QuickOpenRequest, QuickOpenResponse};
use ignore::WalkBuilder;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_CACHED_WORKSPACES: usize = 2;
const CACHE_TTL: Duration = Duration::from_secs(15);
const MAX_SCAN_ENTRIES: usize = 50_000;
const DEFAULT_QUICK_OPEN_LIMIT: usize = 50;
const MAX_QUICK_OPEN_LIMIT: usize = 200;

#[derive(Clone)]
struct CachedPathItem {
    path: String,
    path_lower: String,
    name: String,
    name_lower: String,
    kind: EntryKind,
}

struct WorkspacePathCache {
    items: Vec<CachedPathItem>,
    truncated: bool,
    built_at: Instant,
    last_used_at: Instant,
}

#[derive(Default)]
pub struct QuickOpenIndex {
    cache: Mutex<HashMap<PathBuf, WorkspacePathCache>>,
}

impl QuickOpenIndex {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn invalidate(&self, workspace_dir: &str) {
        if let Ok(root) = canonicalize_workspace_root(workspace_dir) {
            if let Ok(mut guard) = self.cache.lock() {
                guard.remove(&root);
            }
        }
    }

    pub fn invalidate_canonical(&self, canonical_root: &PathBuf) {
        if let Ok(mut guard) = self.cache.lock() {
            guard.remove(canonical_root);
        }
    }

    pub fn cached_workspace_count(&self) -> usize {
        self.cache.lock().map(|g| g.len()).unwrap_or(0)
    }

    pub fn search(&self, req: &QuickOpenRequest) -> Result<QuickOpenResponse, FsError> {
        let root = canonicalize_workspace_root(&req.workspace_dir)?;
        let limit = req
            .limit
            .unwrap_or(DEFAULT_QUICK_OPEN_LIMIT)
            .clamp(1, MAX_QUICK_OPEN_LIMIT);

        let (items, truncated) = self.load_or_scan(&root)?;
        let query = req.query.trim().to_lowercase();

        let mut scored: Vec<QuickOpenEntry> = Vec::new();
        for item in &items {
            if !req.include_directories && item.kind == EntryKind::Directory {
                continue;
            }
            let score = if query.is_empty() {
                // Shallow files first when query is empty.
                let depth = item.path.bytes().filter(|&b| b == b'/').count() as i64;
                1000 - depth * 10
            } else {
                match score_match(&query, &item.name_lower, &item.path_lower) {
                    Some(s) => s,
                    None => continue,
                }
            };
            scored.push(QuickOpenEntry {
                path: item.path.clone(),
                name: item.name.clone(),
                kind: item.kind,
                score,
            });
        }

        scored.sort_by(|a, b| {
            b.score
                .cmp(&a.score)
                .then_with(|| a.path.len().cmp(&b.path.len()))
                .then_with(|| a.path.cmp(&b.path))
        });

        let more = scored.len() > limit;
        scored.truncate(limit);

        Ok(QuickOpenResponse {
            entries: scored,
            truncated: truncated || more,
        })
    }

    fn load_or_scan(&self, root: &PathBuf) -> Result<(Vec<CachedPathItem>, bool), FsError> {
        {
            if let Ok(mut guard) = self.cache.lock() {
                if let Some(entry) = guard.get_mut(root) {
                    if entry.built_at.elapsed() < CACHE_TTL {
                        entry.last_used_at = Instant::now();
                        return Ok((entry.items.clone(), entry.truncated));
                    }
                }
            }
        }

        let (items, truncated) = scan_workspace_paths(root);

        if let Ok(mut guard) = self.cache.lock() {
            let now = Instant::now();
            guard.insert(
                root.clone(),
                WorkspacePathCache {
                    items: items.clone(),
                    truncated,
                    built_at: now,
                    last_used_at: now,
                },
            );
            while guard.len() > MAX_CACHED_WORKSPACES {
                let oldest = guard
                    .iter()
                    .min_by_key(|(_, v)| v.last_used_at)
                    .map(|(k, _)| k.clone());
                if let Some(key) = oldest {
                    guard.remove(&key);
                } else {
                    break;
                }
            }
        }

        Ok((items, truncated))
    }
}

fn scan_workspace_paths(root: &PathBuf) -> (Vec<CachedPathItem>, bool) {
    let mut items = Vec::new();
    let mut truncated = false;

    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(true)
        .follow_links(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .max_depth(Some(16))
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            if entry.path_is_symlink() {
                return false;
            }
            let Some(name) = entry.file_name().to_str() else {
                return false;
            };
            if name.starts_with('.') {
                return false;
            }
            if is_ignored_system_dir(name) || is_reserved_metadata_dir(name) {
                return false;
            }
            let is_dir = entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
            if is_dir && is_shallow_dir(name) {
                return false;
            }
            true
        });

    for result in builder.build() {
        let Ok(entry) = result else {
            continue;
        };
        if entry.depth() == 0 {
            continue;
        }
        let Some(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let kind = if ft.is_dir() {
            EntryKind::Directory
        } else if ft.is_file() {
            EntryKind::File
        } else {
            continue;
        };
        let Ok(rel) = entry.path().strip_prefix(root) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if rel_str.is_empty() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let name_lower = name.to_lowercase();
        let path_lower = rel_str.to_lowercase();
        items.push(CachedPathItem {
            path: rel_str,
            path_lower,
            name,
            name_lower,
            kind,
        });
        if items.len() >= MAX_SCAN_ENTRIES {
            truncated = true;
            break;
        }
    }

    (items, truncated)
}

/// Fast path/filename scorer (exact > prefix > substring > fuzzy subsequence).
fn score_match(query: &str, name_lower: &str, path_lower: &str) -> Option<i64> {
    if name_lower == query {
        return Some(10_000);
    }
    if name_lower.starts_with(query) {
        return Some(8_000 - name_lower.len() as i64);
    }
    if let Some(pos) = name_lower.find(query) {
        return Some(6_000 - (pos as i64 * 10) - name_lower.len() as i64);
    }
    if let Some(pos) = path_lower.find(query) {
        return Some(4_000 - (pos as i64 * 2) - path_lower.len() as i64);
    }
    // Ordered subsequence fuzzy match (handles e.g. "ftx" -> "FileTree.tsx").
    let q_chars: Vec<char> = query.chars().collect();
    let mut qi = 0usize;
    let mut bonus = 0i64;
    let mut prev_matched = false;
    let mut prev_sep = true;
    for ch in path_lower.chars() {
        if qi < q_chars.len() && ch == q_chars[qi] {
            qi += 1;
            if prev_matched {
                bonus += 15;
            }
            if prev_sep {
                bonus += 25;
            }
            prev_matched = true;
        } else {
            prev_matched = false;
        }
        prev_sep = matches!(ch, '/' | '_' | '-' | '.' | ' ');
    }
    if qi == q_chars.len() {
        Some(1_000 + bonus - path_lower.len() as i64)
    } else {
        None
    }
}
