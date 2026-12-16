use core_fs::path_guard::is_symlink_or_reparse;
use core_protocol::GitFileSignal;
use core_search::context_policy::evaluate_context_path;
use ignore::WalkBuilder;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

struct CachedHead {
    value: Option<String>,
    expires_at: Instant,
}

static HEAD_CACHE: std::sync::OnceLock<Mutex<HashMap<PathBuf, CachedHead>>> =
    std::sync::OnceLock::new();

fn head_cache() -> &'static Mutex<HashMap<PathBuf, CachedHead>> {
    HEAD_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn git_cmd(workspace_dir: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(workspace_dir)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

pub fn current_head(workspace_dir: &Path) -> Option<String> {
    let key = workspace_dir.to_path_buf();
    if let Ok(guard) = head_cache().lock() {
        if let Some(cached) = guard.get(&key) {
            if cached.expires_at > Instant::now() {
                return cached.value.clone();
            }
        }
    }
    let val = git_cmd(workspace_dir, &["rev-parse", "--verify", "HEAD"])
        .filter(|s| !s.is_empty());
    if let Ok(mut guard) = head_cache().lock() {
        guard.insert(
            key,
            CachedHead {
                value: val.clone(),
                expires_at: Instant::now() + Duration::from_secs(1),
            },
        );
    }
    val
}

fn read_git_metadata_pointer(file_path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(file_path).ok()?;
    if is_symlink_or_reparse(&meta) || !meta.is_file() || meta.len() > 16 * 1024 {
        return None;
    }
    let text = fs::read_to_string(file_path).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.contains('\n') || trimmed.contains('\r')
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn is_canonical_linked_worktree(
    workspace_root: &Path,
    common_root: &Path,
    git_dir: &Path,
) -> bool {
    let Ok(rel) = git_dir.strip_prefix(common_root) else {
        return false;
    };
    let parts: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    if parts.len() != 2 || parts[0] != "worktrees" || parts[1].is_empty() || parts[1] == "." || parts[1] == ".." {
        return false;
    }

    let worktrees_dir = common_root.join("worktrees");
    let workspace_git_file = workspace_root.join(".git");
    let check_dir = |p: &Path| {
        fs::symlink_metadata(p)
            .map(|m| !is_symlink_or_reparse(&m) && m.is_dir())
            .unwrap_or(false)
    };
    let check_file = |p: &Path| {
        fs::symlink_metadata(p)
            .map(|m| !is_symlink_or_reparse(&m) && m.is_file())
            .unwrap_or(false)
    };
    if !check_dir(&worktrees_dir) || !check_dir(git_dir) || !check_file(&workspace_git_file) {
        return false;
    }

    let Some(ws_ptr) = read_git_metadata_pointer(&workspace_git_file) else {
        return false;
    };
    let Some(ws_target) = ws_ptr.strip_prefix("gitdir:").map(str::trim) else {
        return false;
    };
    if ws_target.is_empty() {
        return false;
    }
    let resolved_target = dunce::canonicalize(workspace_root.join(ws_target)).ok();
    if resolved_target.as_deref() != Some(git_dir) {
        return false;
    }

    let back_ptr_file = git_dir.join("gitdir");
    let Some(back_ptr) = read_git_metadata_pointer(&back_ptr_file) else {
        return false;
    };
    let resolved_back = dunce::canonicalize(git_dir.join(back_ptr)).ok();
    let canonical_ws_git = dunce::canonicalize(&workspace_git_file).ok();
    if resolved_back != canonical_ws_git {
        return false;
    }

    let common_ptr_file = git_dir.join("commondir");
    let Some(common_ptr) = read_git_metadata_pointer(&common_ptr_file) else {
        return false;
    };
    dunce::canonicalize(git_dir.join(common_ptr)).ok().as_deref() == Some(common_root)
}

pub fn git_info_exclude_path(workspace_root: &Path) -> Option<PathBuf> {
    let combined = git_cmd(
        workspace_root,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
            "--git-dir",
            "--git-path",
            "info/exclude",
        ],
    )?;
    let mut lines = combined.lines().map(str::trim);
    let common_text = lines.next()?;
    let git_dir_text = lines.next()?;
    let exclude_text = lines.next()?;
    if common_text.is_empty() || git_dir_text.is_empty() || exclude_text.is_empty() {
        return None;
    }

    let resolve = |raw: &str| {
        let p = PathBuf::from(raw);
        if p.is_absolute() {
            p
        } else {
            workspace_root.join(p)
        }
    };
    let common_root = dunce::canonicalize(resolve(&common_text)).ok()?;
    let git_dir = dunce::canonicalize(resolve(&git_dir_text)).ok()?;
    let common_meta = fs::symlink_metadata(&common_root).ok()?;
    if !common_meta.is_dir() {
        return None;
    }
    if !common_root.starts_with(workspace_root)
        && !is_canonical_linked_worktree(workspace_root, &common_root, &git_dir)
    {
        return None;
    }

    let expected = common_root.join("info").join("exclude");
    let candidate = resolve(&exclude_text);
    // Normalize candidate if parent exists.
    let normalized_candidate = dunce::canonicalize(&candidate).unwrap_or(candidate);
    if normalized_candidate != expected {
        return None;
    }
    let mut cursor = common_root.clone();
    for seg in ["info", "exclude"] {
        cursor.push(seg);
        if let Ok(meta) = fs::symlink_metadata(&cursor) {
            if is_symlink_or_reparse(&meta) {
                return None;
            }
        } else {
            break;
        }
    }
    Some(expected)
}

fn hash_bounded_policy_file(hasher: &mut Sha256, path: &Path) {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_file() {
                hasher.update(b"unsafe");
                return;
            }
            if meta.len() <= 1024 * 1024 {
                if let Ok(bytes) = fs::read(path) {
                    hasher.update(&bytes);
                } else {
                    hasher.update(b"unreadable");
                }
            } else {
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs_f64() * 1000.0)
                    .unwrap_or(0.0);
                hasher.update(format!("{}:{}", meta.len(), mtime).as_bytes());
            }
        }
        Err(_) => hasher.update(b"missing"),
    }
}

pub fn ignore_fingerprint(workspace_root: &Path) -> String {
    let mut policy_files: Vec<String> = Vec::new();
    let mut builder = WalkBuilder::new(workspace_root);
    builder
        .hidden(false)
        .follow_links(false)
        .ignore(false)
        .git_ignore(false)
        .git_global(false)
        .git_exclude(false)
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
            !matches!(name, ".git" | ".history" | ".checkpoints" | "node_modules")
        });

    for entry_res in builder.build() {
        let Ok(entry) = entry_res else {
            continue;
        };
        if entry.depth() == 0 || entry.path_is_symlink() {
            continue;
        }
        let Some(name) = entry.file_name().to_str() else {
            continue;
        };
        if matches!(name, ".gitignore" | ".ignore" | ".rgignore") {
            if let Ok(rel) = entry.path().strip_prefix(workspace_root) {
                policy_files.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    policy_files.sort();

    let mut hasher = Sha256::new();
    for rel in policy_files {
        hasher.update(rel.as_bytes());
        hasher.update(b"\0");
        hash_bounded_policy_file(&mut hasher, &workspace_root.join(&rel));
        hasher.update(b"\0");
    }

    hasher.update(b"git-info-exclude\0");
    if let Some(exclude_path) = git_info_exclude_path(workspace_root) {
        hasher.update(exclude_path.to_string_lossy().as_bytes());
        hasher.update(b"\0");
        hash_bounded_policy_file(&mut hasher, &exclude_path);
    } else {
        hasher.update(b"unavailable");
    }
    hex::encode(hasher.finalize())
}

pub fn filter_git_ignored_paths(workspace_root: &Path, paths: Vec<String>) -> Vec<String> {
    if paths.is_empty() || git_info_exclude_path(workspace_root).is_none() {
        return paths;
    }
    let Ok(mut child) = Command::new("git")
        .arg("-C")
        .arg(workspace_root)
        .args(["check-ignore", "--no-index", "-z", "--stdin"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return paths;
    };

    if let Some(mut stdin) = child.stdin.take() {
        let mut payload = Vec::with_capacity(paths.len() * 32);
        for p in &paths {
            payload.extend_from_slice(p.as_bytes());
            payload.push(0);
        }
        let _ = stdin.write_all(&payload);
    }

    let Ok(output) = child.wait_with_output() else {
        return paths;
    };
    let code = output.status.code().unwrap_or(2);
    if code != 0 && code != 1 {
        return Vec::new();
    }
    if output.stdout.is_empty() {
        return paths;
    }
    let ignored: HashSet<String> = String::from_utf8_lossy(&output.stdout)
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(|s| s.replace('\\', "/"))
        .collect();
    if ignored.is_empty() {
        return paths;
    }
    paths
        .into_iter()
        .filter(|p| !ignored.contains(p))
        .collect()
}

pub fn list_indexable_paths(
    workspace_root: &Path,
    prefix: Option<&str>,
    max_files: usize,
) -> Vec<String> {
    let walk_root = match prefix {
        Some(p) if !p.is_empty() => workspace_root.join(p),
        _ => workspace_root.to_path_buf(),
    };
    if !walk_root.exists() {
        return Vec::new();
    }

    let mut builder = WalkBuilder::new(&walk_root);
    builder
        .hidden(false)
        .follow_links(false)
        .parents(true)
        .ignore(true)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .require_git(false)
        .add_custom_ignore_filename(".rgignore")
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
            !matches!(
                name,
                ".git"
                    | ".history"
                    | ".checkpoints"
                    | ".team"
                    | ".tasks"
                    | ".transcripts"
                    | ".codex"
                    | ".omx"
                    | ".crewforge"
                    | "node_modules"
                    | "dist"
                    | "build"
                    | "coverage"
                    | "out"
                    | "target"
                    | "vendor"
                    | "venv"
                    | ".venv"
                    | "__pycache__"
                    | ".next"
                    | ".nuxt"
            )
        });

    let mut paths = Vec::new();
    for entry_res in builder.build() {
        let Ok(entry) = entry_res else {
            continue;
        };
        if entry.path_is_symlink() {
            continue;
        }
        let Some(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(workspace_root) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if evaluate_context_path(&rel_str).allowed {
            paths.push(rel_str);
            if paths.len() >= max_files {
                break;
            }
        }
    }

    let mut filtered = filter_git_ignored_paths(workspace_root, paths);
    filtered.sort();
    filtered.truncate(max_files);
    filtered
}

pub fn read_git_signals(workspace_root: &Path) -> HashMap<String, GitFileSignal> {
    let mut signals: HashMap<String, GitFileSignal> = HashMap::new();

    if let Some(log) = git_cmd(
        workspace_root,
        &[
            "-c",
            "core.quotepath=false",
            "log",
            "-n",
            "50",
            "--format=@@%H%x09%ct%x09%an",
            "--name-only",
        ],
    ) {
        let mut commit: Option<String> = None;
        let mut committed_at: Option<u64> = None;
        let mut author: Option<String> = None;

        for line in log.lines() {
            if let Some(rest) = line.strip_prefix("@@") {
                let mut fields = rest.split('\t');
                commit = fields.next().map(|s| s.to_string());
                committed_at = fields
                    .next()
                    .and_then(|s| s.parse::<u64>().ok())
                    .map(|secs| secs * 1000);
                let rest_author: Vec<&str> = fields.collect();
                author = Some(rest_author.join("\t"));
                continue;
            }
            let rel = line.trim().replace('\\', "/");
            if rel.is_empty() || !evaluate_context_path(&rel).allowed {
                continue;
            }
            let entry = signals.entry(rel).or_insert(GitFileSignal {
                commit: None,
                committed_at: None,
                author: None,
                change_count: 0,
                dirty: None,
            });
            entry.change_count += 1;
            if entry.commit.is_none() {
                entry.commit = commit.clone();
                entry.committed_at = committed_at;
                entry.author = author.clone();
            }
        }
    }

    if let Some(status) = git_cmd(
        workspace_root,
        &["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall"],
    ) {
        for rec in status.split('\0') {
            if rec.len() <= 3 {
                continue;
            }
            let raw = &rec[3..];
            let target = raw.rsplit(" -> ").next().unwrap_or(raw).trim().replace('\\', "/");
            if target.is_empty() || !evaluate_context_path(&target).allowed {
                continue;
            }
            let entry = signals.entry(target).or_insert(GitFileSignal {
                commit: None,
                committed_at: None,
                author: None,
                change_count: 0,
                dirty: None,
            });
            entry.dirty = Some(true);
        }
    }

    signals
}
