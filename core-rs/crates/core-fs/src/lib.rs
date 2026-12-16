pub mod path_guard;
pub mod quick_open;

use crate::path_guard::{
    canonicalize_workspace_root, is_ignored_system_dir, is_shallow_dir, is_symlink_or_reparse,
    metadata_mtime_ms, normalize_relative_path, resolve_no_symlink, FsError,
};
use core_protocol::{
    ConflictSnapshot, CopyEntryRequest, CoreErrorCode, CreateEntryRequest, DeleteEntryRequest,
    DirEntryItem, EntryKind, EntryMutationResponse, ListDirRequest, ListDirResponse,
    MoveEntryRequest, ReadFileRequest, ReadFileResponse, RenameEntryRequest, StatBatchEntry,
    StatBatchRequest, StatBatchResponse, WriteFileRequest, WriteFileResponse,
};
use sha1::{Digest as Sha1Digest, Sha1};
use sha2::Sha256;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub const DEFAULT_LIST_DIR_LIMIT: usize = 1_000;
pub const MAX_LIST_DIR_LIMIT: usize = 5_000;
pub const DEFAULT_MAX_READ_BYTES: u64 = 10 * 1024 * 1024;
pub const MAX_CONFLICT_PREVIEW_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_STAT_BATCH_PATHS: usize = 500;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

pub fn sha1_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha1::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn dir_has_visible_children(dir: &Path, include_hidden: bool) -> bool {
    let Ok(read_dir) = fs::read_dir(dir) else {
        return false;
    };
    for entry in read_dir.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.is_empty() || (!include_hidden && name_str.starts_with('.')) {
            continue;
        }
        if is_ignored_system_dir(name_str) {
            continue;
        }
        if let Ok(meta) = fs::symlink_metadata(entry.path()) {
            if is_symlink_or_reparse(&meta) {
                continue;
            }
            if meta.is_dir() || meta.is_file() {
                return true;
            }
        }
    }
    false
}

/// Lists immediate children of a single workspace directory (never recursive).
pub fn list_dir(req: &ListDirRequest) -> Result<ListDirResponse, FsError> {
    let root = canonicalize_workspace_root(&req.workspace_dir)?;
    let rel = normalize_relative_path(&req.path, true)?;
    let target = resolve_no_symlink(&root, &rel)?;

    let meta = fs::symlink_metadata(&target).map_err(FsError::from_io)?;
    if is_symlink_or_reparse(&meta) {
        return Err(FsError::new(
            403,
            CoreErrorCode::SymlinkDenied,
            "Symbolic links are not permitted",
        ));
    }
    if !meta.is_dir() {
        return Err(FsError::new(
            400,
            CoreErrorCode::NotDirectory,
            "Target path is not a directory",
        ));
    }

    let read_dir = fs::read_dir(&target).map_err(FsError::from_io)?;
    struct RawItem {
        name: String,
        lower_name: String,
        path: String,
        full_path: PathBuf,
        kind: EntryKind,
        size: Option<u64>,
        mtime_ms: f64,
    }

    let mut items: Vec<RawItem> = Vec::new();
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() || (!req.include_hidden && name.starts_with('.')) {
            continue;
        }
        if is_ignored_system_dir(&name) {
            continue;
        }
        let full_path = entry.path();
        let Ok(entry_meta) = fs::symlink_metadata(&full_path) else {
            continue;
        };
        if is_symlink_or_reparse(&entry_meta) {
            continue;
        }
        let kind = if entry_meta.is_dir() {
            EntryKind::Directory
        } else if entry_meta.is_file() {
            EntryKind::File
        } else {
            continue;
        };
        let item_rel = if rel.is_empty() {
            name.clone()
        } else {
            format!("{}/{}", rel, name)
        };
        let size = if kind == EntryKind::File {
            Some(entry_meta.len())
        } else {
            None
        };
        items.push(RawItem {
            lower_name: name.to_lowercase(),
            name,
            path: item_rel,
            full_path,
            kind,
            size,
            mtime_ms: metadata_mtime_ms(&entry_meta),
        });
    }

    // Directories first, then case-insensitive name ordering (matches legacy Explorer).
    items.sort_by(|a, b| {
        let dir_order = (b.kind == EntryKind::Directory).cmp(&(a.kind == EntryKind::Directory));
        dir_order
            .then_with(|| a.lower_name.cmp(&b.lower_name))
            .then_with(|| a.name.cmp(&b.name))
    });

    let total_count = items.len();
    let limit = req
        .limit
        .unwrap_or(DEFAULT_LIST_DIR_LIMIT)
        .clamp(1, MAX_LIST_DIR_LIMIT);
    let start = req.cursor.min(total_count);
    let end = (start + limit).min(total_count);
    let truncated = end < total_count;
    let next_cursor = if truncated { Some(end) } else { None };

    let entries = items[start..end]
        .iter()
        .map(|item| {
            let has_children = if item.kind == EntryKind::Directory {
                if is_shallow_dir(&item.name) {
                    // Do not touch massive dependency folders on initial listing;
                    // allow lazy expansion if the user explicitly clicks it.
                    Some(true)
                } else {
                    Some(dir_has_visible_children(&item.full_path, req.include_hidden))
                }
            } else {
                None
            };
            DirEntryItem {
                name: item.name.clone(),
                path: item.path.clone(),
                kind: item.kind,
                size: item.size,
                mtime_ms: item.mtime_ms,
                has_children,
            }
        })
        .collect();

    Ok(ListDirResponse {
        path: rel,
        entries,
        total_count,
        truncated,
        next_cursor,
    })
}

/// Checks existence and metadata for a bounded batch of workspace-relative paths.
pub fn stat_batch(req: &StatBatchRequest) -> Result<StatBatchResponse, FsError> {
    let root = canonicalize_workspace_root(&req.workspace_dir)?;
    let mut entries = Vec::with_capacity(req.paths.len().min(MAX_STAT_BATCH_PATHS));
    for raw in req.paths.iter().take(MAX_STAT_BATCH_PATHS) {
        let Ok(rel) = normalize_relative_path(raw, false) else {
            entries.push(StatBatchEntry {
                path: raw.clone(),
                exists: false,
                kind: None,
                size: None,
                mtime_ms: None,
            });
            continue;
        };
        let Ok(full) = resolve_no_symlink(&root, &rel) else {
            entries.push(StatBatchEntry {
                path: rel,
                exists: false,
                kind: None,
                size: None,
                mtime_ms: None,
            });
            continue;
        };
        match fs::symlink_metadata(&full) {
            Ok(meta) if !is_symlink_or_reparse(&meta) => {
                let kind = if meta.is_dir() {
                    Some(EntryKind::Directory)
                } else if meta.is_file() {
                    Some(EntryKind::File)
                } else {
                    None
                };
                entries.push(StatBatchEntry {
                    path: rel,
                    exists: kind.is_some(),
                    kind,
                    size: if meta.is_file() {
                        Some(meta.len())
                    } else {
                        None
                    },
                    mtime_ms: Some(metadata_mtime_ms(&meta)),
                });
            }
            _ => entries.push(StatBatchEntry {
                path: rel,
                exists: false,
                kind: None,
                size: None,
                mtime_ms: None,
            }),
        }
    }
    Ok(StatBatchResponse { entries })
}

/// Safely reads a text file with strict size ceiling, binary NUL sniffing, and SHA-1/SHA-256.
pub fn read_file(req: &ReadFileRequest) -> Result<ReadFileResponse, FsError> {
    let root = canonicalize_workspace_root(&req.workspace_dir)?;
    let rel = normalize_relative_path(&req.path, false)?;
    let full = resolve_no_symlink(&root, &rel)?;

    let meta = fs::symlink_metadata(&full).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            FsError::new(404, CoreErrorCode::NotFound, "File not found")
        } else {
            FsError::from_io(err)
        }
    })?;
    if is_symlink_or_reparse(&meta) {
        return Err(FsError::new(
            403,
            CoreErrorCode::SymlinkDenied,
            "Symbolic links cannot be opened in editor",
        ));
    }
    if !meta.is_file() {
        return Err(FsError::new(
            404,
            CoreErrorCode::NotFile,
            "File not found",
        ));
    }

    let max_bytes = req.max_bytes.unwrap_or(DEFAULT_MAX_READ_BYTES);
    let size = meta.len();
    if size > max_bytes {
        return Err(FsError::too_large(size, max_bytes));
    }

    let bytes = fs::read(&full).map_err(FsError::from_io)?;
    let probe_len = bytes.len().min(8192);
    if bytes[..probe_len].contains(&0) {
        return Err(FsError::binary_file(bytes.len() as u64));
    }

    let decoded = String::from_utf8_lossy(&bytes).into_owned();
    let version = sha1_hex(decoded.as_bytes());
    let sha256 = sha256_hex(decoded.as_bytes());
    let updated_at = metadata_mtime_ms(&meta);

    if req.start_line.is_some() || req.end_line.is_some() {
        let lines: Vec<&str> = decoded.split('\n').collect();
        let total_lines = lines.len();
        let start = req.start_line.unwrap_or(1).max(1);
        let end = req.end_line.unwrap_or(total_lines).min(total_lines);
        let slice = if start <= end && start <= total_lines {
            lines[start - 1..end].join("\n")
        } else {
            String::new()
        };
        let truncated = start > 1 || end < total_lines;
        return Ok(ReadFileResponse {
            path: rel,
            content: slice,
            version,
            sha256,
            size: bytes.len() as u64,
            updated_at,
            total_lines: Some(total_lines),
            truncated: Some(truncated),
        });
    }

    Ok(ReadFileResponse {
        path: rel,
        content: decoded,
        version,
        sha256,
        size: bytes.len() as u64,
        updated_at,
        total_lines: None,
        truncated: None,
    })
}

/// Atomically writes a UTF-8 text file with symlink guard, optional optimistic locking, and fsync.
pub fn write_file(req: &WriteFileRequest) -> Result<WriteFileResponse, FsError> {
    let root = canonicalize_workspace_root(&req.workspace_dir)?;
    let rel = normalize_relative_path(&req.path, false)?;
    let full = resolve_no_symlink(&root, &rel)?;

    let existing_meta = match fs::symlink_metadata(&full) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) {
                return Err(FsError::new(
                    403,
                    CoreErrorCode::SymlinkDenied,
                    "Symbolic links cannot be overwritten",
                ));
            }
            if !meta.is_file() {
                return Err(FsError::new(
                    400,
                    CoreErrorCode::NotFile,
                    "Target is not a regular file",
                ));
            }
            #[cfg(unix)]
            if req.reject_hardlink {
                use std::os::unix::fs::MetadataExt;
                if meta.nlink() > 1 {
                    return Err(FsError::new(
                        403,
                        CoreErrorCode::HardlinkDenied,
                        "Cannot replace hard-linked file",
                    ));
                }
            }
            Some(meta)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(FsError::from_io(err)),
    };

    if let Some(ref meta) = existing_meta {
        if !req.force {
            let current_bytes = fs::read(&full).map_err(FsError::from_io)?;
            let current_text = String::from_utf8_lossy(&current_bytes);
            let current_version = sha1_hex(current_text.as_bytes());
            let expected_matches = req
                .expected_version
                .as_deref()
                .map(|v| !v.is_empty() && v == current_version)
                .unwrap_or(false);
            if !expected_matches {
                let truncated = current_bytes.len() > MAX_CONFLICT_PREVIEW_BYTES;
                let preview = if truncated {
                    String::new()
                } else {
                    current_text.into_owned()
                };
                return Err(FsError::version_conflict(ConflictSnapshot {
                    content: preview,
                    version: current_version,
                    updated_at: metadata_mtime_ms(meta),
                    truncated,
                }));
            }
        }
    }

    let parent = full.parent().ok_or_else(|| {
        FsError::new(400, CoreErrorCode::InvalidPath, "Invalid target parent")
    })?;
    if req.create_parents {
        fs::create_dir_all(parent).map_err(FsError::from_io)?;
    }
    // Re-check parent chain after create_dir_all.
    let _ = resolve_no_symlink(&root, &rel)?;

    let pid = std::process::id();
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let file_name = full
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let temp_path = parent.join(format!(".{}.cf-tmp-{}-{}", file_name, pid, seq));

    let write_bytes = req.content.as_bytes();
    let mut temp_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .map_err(FsError::from_io)?;

    let write_res = (|| -> std::io::Result<()> {
        temp_file.write_all(write_bytes)?;
        temp_file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        drop(temp_file);
        let _ = fs::remove_file(&temp_path);
        return Err(FsError::from_io(err));
    }

    #[cfg(unix)]
    if let Some(ref meta) = existing_meta {
        use std::os::unix::fs::PermissionsExt;
        let _ = temp_file.set_permissions(fs::Permissions::from_mode(meta.permissions().mode()));
    }
    drop(temp_file);

    if let Err(err) = fs::rename(&temp_path, &full) {
        let _ = fs::remove_file(&temp_path);
        return Err(FsError::from_io(err));
    }

    let final_meta = fs::symlink_metadata(&full).map_err(FsError::from_io)?;
    Ok(WriteFileResponse {
        path: rel,
        version: sha1_hex(write_bytes),
        sha256: sha256_hex(write_bytes),
        size: write_bytes.len() as u64,
        updated_at: metadata_mtime_ms(&final_meta),
        created: existing_meta.is_none(),
    })
}

pub fn create_entry(req: &CreateEntryRequest) -> Result<EntryMutationResponse, FsError> {
    let root = canonicalize_workspace_root(&req.workspace_dir)?;
    let rel = normalize_relative_path(&req.path, false)?;
    let full = resolve_no_symlink(&root, &rel)?;

    if fs::symlink_metadata(&full).is_ok() {
        return Err(FsError::new(
            409,
            CoreErrorCode::AlreadyExists,
            "Already exists",
        ));
    }

    if req.is_directory {
        fs::create_dir_all(&full).map_err(FsError::from_io)?;
    } else {
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).map_err(FsError::from_io)?;
        }
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&full)
            .map_err(FsError::from_io)?;
    }

    let meta = fs::symlink_metadata(&full).map_err(FsError::from_io)?;
    Ok(EntryMutationResponse {
        path: rel,
        source_path: None,
        kind: if req.is_directory {
            EntryKind::Directory
        } else {
            EntryKind::File
        },
        updated_at: Some(metadata_mtime_ms(&meta)),
    })
}

pub fn delete_entry(req: &DeleteEntryRequest) -> Result<EntryMutationResponse, FsError> {
    let root = canonicalize_workspace_root(&req.workspace_dir)?;
    let rel = normalize_relative_path(&req.path, false)?;
    let full = resolve_no_symlink(&root, &rel)?;

    let meta = fs::symlink_metadata(&full).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            FsError::new(404, CoreErrorCode::NotFound, "Not found")
        } else {
            FsError::from_io(err)
        }
    })?;
    if is_symlink_or_reparse(&meta) {
        return Err(FsError::new(
            403,
            CoreErrorCode::SymlinkDenied,
            "Symbolic links are not permitted",
        ));
    }
    let kind = if meta.is_dir() {
        fs::remove_dir_all(&full).map_err(FsError::from_io)?;
        EntryKind::Directory
    } else {
        fs::remove_file(&full).map_err(FsError::from_io)?;
        EntryKind::File
    };
    Ok(EntryMutationResponse {
        path: rel,
        source_path: None,
        kind,
        updated_at: None,
    })
}

pub fn rename_entry(req: &RenameEntryRequest) -> Result<EntryMutationResponse, FsError> {
    let root = canonicalize_workspace_root(&req.workspace_dir)?;
    let old_rel = normalize_relative_path(&req.old_path, false)?;
    let new_rel = normalize_relative_path(&req.new_path, false)?;
    let old_full = resolve_no_symlink(&root, &old_rel)?;
    let new_full = resolve_no_symlink(&root, &new_rel)?;

    let meta = fs::symlink_metadata(&old_full).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            FsError::new(404, CoreErrorCode::NotFound, "Not found")
        } else {
            FsError::from_io(err)
        }
    })?;
    if is_symlink_or_reparse(&meta) {
        return Err(FsError::new(
            403,
            CoreErrorCode::SymlinkDenied,
            "Symbolic links are not permitted",
        ));
    }
    let kind = if meta.is_dir() {
        EntryKind::Directory
    } else {
        EntryKind::File
    };
    if old_rel == new_rel {
        return Ok(EntryMutationResponse {
            path: new_rel,
            source_path: Some(old_rel),
            kind,
            updated_at: Some(metadata_mtime_ms(&meta)),
        });
    }
    if kind == EntryKind::Directory && new_rel.starts_with(&format!("{}/", old_rel)) {
        return Err(FsError::new(
            400,
            CoreErrorCode::InvalidPath,
            "Cannot move a directory into itself",
        ));
    }
    if fs::symlink_metadata(&new_full).is_ok() {
        return Err(FsError::new(
            409,
            CoreErrorCode::AlreadyExists,
            "Target already exists",
        ));
    }
    if let Some(parent) = new_full.parent() {
        fs::create_dir_all(parent).map_err(FsError::from_io)?;
    }
    fs::rename(&old_full, &new_full).map_err(FsError::from_io)?;
    let updated = fs::symlink_metadata(&new_full).ok().map(|m| metadata_mtime_ms(&m));
    Ok(EntryMutationResponse {
        path: new_rel,
        source_path: Some(old_rel),
        kind,
        updated_at: updated,
    })
}

pub fn move_entry(req: &MoveEntryRequest) -> Result<EntryMutationResponse, FsError> {
    let source_rel = normalize_relative_path(&req.source_path, false)?;
    let target_dir_rel = normalize_relative_path(&req.target_directory, true)?;
    let base_name = source_rel.rsplit('/').next().unwrap_or(&source_rel);
    let dest_rel = if target_dir_rel.is_empty() {
        base_name.to_string()
    } else {
        format!("{}/{}", target_dir_rel, base_name)
    };
    rename_entry(&RenameEntryRequest {
        workspace_dir: req.workspace_dir.clone(),
        old_path: source_rel,
        new_path: dest_rel,
    })
}

fn copy_dir_no_symlinks(src: &Path, dst: &Path) -> Result<(), FsError> {
    fs::create_dir_all(dst).map_err(FsError::from_io)?;
    for entry in fs::read_dir(src).map_err(FsError::from_io)? {
        let entry = entry.map_err(FsError::from_io)?;
        let from = entry.path();
        let meta = fs::symlink_metadata(&from).map_err(FsError::from_io)?;
        if is_symlink_or_reparse(&meta) {
            continue;
        }
        let to = dst.join(entry.file_name());
        if meta.is_dir() {
            copy_dir_no_symlinks(&from, &to)?;
        } else if meta.is_file() {
            fs::copy(&from, &to).map_err(FsError::from_io)?;
        }
    }
    Ok(())
}

pub fn copy_entry(req: &CopyEntryRequest) -> Result<EntryMutationResponse, FsError> {
    let root = canonicalize_workspace_root(&req.workspace_dir)?;
    let source_rel = normalize_relative_path(&req.source_path, false)?;
    let target_dir_rel = normalize_relative_path(&req.target_directory, true)?;
    let source_full = resolve_no_symlink(&root, &source_rel)?;
    let target_dir_full = resolve_no_symlink(&root, &target_dir_rel)?;

    let src_meta = fs::symlink_metadata(&source_full).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            FsError::new(404, CoreErrorCode::NotFound, "Source not found")
        } else {
            FsError::from_io(err)
        }
    })?;
    if is_symlink_or_reparse(&src_meta) {
        return Err(FsError::new(
            403,
            CoreErrorCode::SymlinkDenied,
            "Symbolic links are not permitted",
        ));
    }
    let dir_meta = fs::symlink_metadata(&target_dir_full).map_err(FsError::from_io)?;
    if !dir_meta.is_dir() {
        return Err(FsError::new(
            400,
            CoreErrorCode::NotDirectory,
            "Target directory is not a directory",
        ));
    }

    let base_name = source_rel.rsplit('/').next().unwrap_or(&source_rel);
    let dest_rel = if target_dir_rel.is_empty() {
        base_name.to_string()
    } else {
        format!("{}/{}", target_dir_rel, base_name)
    };
    let dest_full = resolve_no_symlink(&root, &dest_rel)?;

    let kind = if src_meta.is_dir() {
        EntryKind::Directory
    } else {
        EntryKind::File
    };
    if kind == EntryKind::Directory
        && (dest_rel == source_rel || dest_rel.starts_with(&format!("{}/", source_rel)))
    {
        return Err(FsError::new(
            400,
            CoreErrorCode::InvalidPath,
            "Cannot copy a directory into itself",
        ));
    }
    if fs::symlink_metadata(&dest_full).is_ok() {
        return Err(FsError::new(
            409,
            CoreErrorCode::AlreadyExists,
            "Target already exists",
        ));
    }

    if kind == EntryKind::Directory {
        copy_dir_no_symlinks(&source_full, &dest_full)?;
    } else {
        fs::copy(&source_full, &dest_full).map_err(FsError::from_io)?;
    }
    let updated = fs::symlink_metadata(&dest_full).ok().map(|m| metadata_mtime_ms(&m));
    Ok(EntryMutationResponse {
        path: dest_rel,
        source_path: Some(source_rel),
        kind,
        updated_at: updated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quick_open::QuickOpenIndex;
    use core_protocol::QuickOpenRequest;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_workspace(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "cf-core-fs-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn list_dir_is_single_level_sorted_and_skips_symlinks() {
        let ws = temp_workspace("list");
        fs::create_dir_all(ws.join("src/nested")).unwrap();
        fs::write(ws.join("src/nested/deep.ts"), "export {};").unwrap();
        fs::create_dir_all(ws.join("node_modules/pkg")).unwrap();
        fs::write(ws.join("node_modules/pkg/index.js"), "1").unwrap();
        fs::create_dir_all(ws.join(".git")).unwrap();
        fs::write(ws.join("README.md"), "# hi").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&ws, ws.join("loop")).unwrap();

        let res = list_dir(&ListDirRequest {
            workspace_dir: ws.to_string_lossy().into_owned(),
            path: String::new(),
            cursor: 0,
            limit: None,
            include_hidden: false,
        })
        .unwrap();

        let names: Vec<&str> = res.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["node_modules", "src", "README.md"]);
        assert_eq!(res.entries[0].has_children, Some(true));
        assert_eq!(res.entries[1].has_children, Some(true));
        assert_eq!(res.entries[2].has_children, None);

        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn read_file_enforces_size_and_binary_guards() {
        let ws = temp_workspace("read");
        fs::write(ws.join("ok.txt"), "hello\nworld\n").unwrap();
        fs::write(ws.join("bin.dat"), b"abc\0def").unwrap();
        fs::write(ws.join("big.txt"), vec![b'a'; 1024]).unwrap();

        let ok = read_file(&ReadFileRequest {
            workspace_dir: ws.to_string_lossy().into_owned(),
            path: "ok.txt".into(),
            max_bytes: Some(512),
            start_line: None,
            end_line: None,
        })
        .unwrap();
        assert_eq!(ok.content, "hello\nworld\n");
        assert_eq!(ok.version.len(), 40);

        let bin_err = read_file(&ReadFileRequest {
            workspace_dir: ws.to_string_lossy().into_owned(),
            path: "bin.dat".into(),
            max_bytes: None,
            start_line: None,
            end_line: None,
        })
        .unwrap_err();
        assert_eq!(bin_err.status, 415);
        assert_eq!(bin_err.body.code, CoreErrorCode::BinaryFile);

        let big_err = read_file(&ReadFileRequest {
            workspace_dir: ws.to_string_lossy().into_owned(),
            path: "big.txt".into(),
            max_bytes: Some(512),
            start_line: None,
            end_line: None,
        })
        .unwrap_err();
        assert_eq!(big_err.status, 413);
        assert_eq!(big_err.body.code, CoreErrorCode::FileTooLarge);

        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn write_file_enforces_optimistic_lock_and_atomic_write() {
        let ws = temp_workspace("write");
        let w1 = write_file(&WriteFileRequest {
            workspace_dir: ws.to_string_lossy().into_owned(),
            path: "nested/a.txt".into(),
            content: "v1\n".into(),
            expected_version: None,
            force: false,
            create_parents: true,
            reject_hardlink: false,
        })
        .unwrap();
        assert!(w1.created);

        let conflict = write_file(&WriteFileRequest {
            workspace_dir: ws.to_string_lossy().into_owned(),
            path: "nested/a.txt".into(),
            content: "v2\n".into(),
            expected_version: Some("0000000000000000000000000000000000000000".into()),
            force: false,
            create_parents: true,
            reject_hardlink: false,
        })
        .unwrap_err();
        assert_eq!(conflict.status, 409);
        assert_eq!(conflict.body.code, CoreErrorCode::VersionConflict);

        let w2 = write_file(&WriteFileRequest {
            workspace_dir: ws.to_string_lossy().into_owned(),
            path: "nested/a.txt".into(),
            content: "v2\n".into(),
            expected_version: Some(w1.version),
            force: false,
            create_parents: true,
            reject_hardlink: false,
        })
        .unwrap();
        assert!(!w2.created);
        assert_eq!(fs::read_to_string(ws.join("nested/a.txt")).unwrap(), "v2\n");

        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn quick_open_matches_and_skips_ignored_dirs() {
        let ws = temp_workspace("quickopen");
        fs::create_dir_all(ws.join("src/components")).unwrap();
        fs::create_dir_all(ws.join("node_modules/fake")).unwrap();
        fs::write(ws.join("src/components/FileTree.tsx"), "export {};").unwrap();
        fs::write(ws.join("node_modules/fake/FileTree.tsx"), "ignored").unwrap();

        let index = QuickOpenIndex::new();
        let res = index
            .search(&QuickOpenRequest {
                workspace_dir: ws.to_string_lossy().into_owned(),
                query: "ftx".into(),
                limit: Some(10),
                include_directories: false,
            })
            .unwrap();
        assert_eq!(res.entries.len(), 1);
        assert_eq!(res.entries[0].path, "src/components/FileTree.tsx");

        let _ = fs::remove_dir_all(&ws);
    }
}
