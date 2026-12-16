use core_protocol::{ConflictSnapshot, CoreErrorBody, CoreErrorCode};
use std::fs;
use std::path::{Component, Path, PathBuf};

pub const IGNORED_SYSTEM_DIRS: &[&str] = &[
    "$recycle.bin",
    "system volume information",
    "config.msi",
    "recovery",
    "msocache",
];

pub const SHALLOW_DIRS: &[&str] = &[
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
];

pub const RESERVED_METADATA_DIRS: &[&str] = &[
    ".git",
    ".history",
    ".checkpoints",
    ".team",
    ".codex",
    ".omx",
    ".crewforge",
];

#[derive(Debug)]
pub struct FsError {
    pub status: u16,
    pub body: CoreErrorBody,
}

impl FsError {
    pub fn new(status: u16, code: CoreErrorCode, message: impl Into<String>) -> Self {
        Self {
            status,
            body: CoreErrorBody {
                code,
                message: message.into(),
                size: None,
                max_bytes: None,
                current: None,
            },
        }
    }

    pub fn too_large(size: u64, max_bytes: u64) -> Self {
        Self {
            status: 413,
            body: CoreErrorBody {
                code: CoreErrorCode::FileTooLarge,
                message: format!(
                    "File is too large to open in editor ({:.1} MB > {:.1} MB)",
                    size as f64 / (1024.0 * 1024.0),
                    max_bytes as f64 / (1024.0 * 1024.0)
                ),
                size: Some(size),
                max_bytes: Some(max_bytes),
                current: None,
            },
        }
    }

    pub fn binary_file(size: u64) -> Self {
        Self {
            status: 415,
            body: CoreErrorBody {
                code: CoreErrorCode::BinaryFile,
                message: "Binary file cannot be opened as text".to_string(),
                size: Some(size),
                max_bytes: None,
                current: None,
            },
        }
    }

    pub fn version_conflict(current: ConflictSnapshot) -> Self {
        Self {
            status: 409,
            body: CoreErrorBody {
                code: CoreErrorCode::VersionConflict,
                message: "File changed since last load".to_string(),
                size: None,
                max_bytes: None,
                current: Some(current),
            },
        }
    }

    pub fn from_io(err: std::io::Error) -> Self {
        use std::io::ErrorKind;
        match err.kind() {
            ErrorKind::NotFound => Self::new(404, CoreErrorCode::NotFound, err.to_string()),
            ErrorKind::AlreadyExists => {
                Self::new(409, CoreErrorCode::AlreadyExists, err.to_string())
            }
            ErrorKind::PermissionDenied => {
                Self::new(403, CoreErrorCode::PermissionDenied, err.to_string())
            }
            _ => Self::new(500, CoreErrorCode::IoError, err.to_string()),
        }
    }
}

pub fn is_ignored_system_dir(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    IGNORED_SYSTEM_DIRS.contains(&lower.as_str())
}

pub fn is_shallow_dir(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    SHALLOW_DIRS.contains(&lower.as_str())
}

pub fn is_reserved_metadata_dir(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    RESERVED_METADATA_DIRS.contains(&lower.as_str())
}

pub fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

pub fn canonicalize_workspace_root(workspace_dir: &str) -> Result<PathBuf, FsError> {
    if workspace_dir.trim().is_empty() || workspace_dir.contains('\0') {
        return Err(FsError::new(
            400,
            CoreErrorCode::InvalidPath,
            "Workspace directory is invalid",
        ));
    }
    let path = Path::new(workspace_dir);
    let canonical = dunce::canonicalize(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            FsError::new(404, CoreErrorCode::NotFound, "Workspace directory not found")
        } else {
            FsError::from_io(err)
        }
    })?;
    let meta = fs::metadata(&canonical).map_err(FsError::from_io)?;
    if !meta.is_dir() {
        return Err(FsError::new(
            400,
            CoreErrorCode::NotDirectory,
            "Workspace root is not a directory",
        ));
    }
    Ok(canonical)
}

/// Normalizes a workspace-relative path (empty string allowed when `allow_empty` is true).
/// Rejects absolute paths, drive prefixes, NUL bytes, `.` and `..` segments.
pub fn normalize_relative_path(raw: &str, allow_empty: bool) -> Result<String, FsError> {
    if raw.contains('\0') {
        return Err(FsError::new(
            403,
            CoreErrorCode::PathTraversal,
            "Path traversal denied",
        ));
    }
    let replaced = raw.replace('\\', "/");
    let trimmed = replaced.trim();
    if trimmed.is_empty() || trimmed == "." {
        if allow_empty {
            return Ok(String::new());
        }
        return Err(FsError::new(
            400,
            CoreErrorCode::InvalidPath,
            "Path is required",
        ));
    }
    if trimmed.starts_with('/') {
        return Err(FsError::new(
            403,
            CoreErrorCode::PathTraversal,
            "Path traversal denied",
        ));
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(FsError::new(
            403,
            CoreErrorCode::PathTraversal,
            "Path traversal denied",
        ));
    }

    let mut segments = Vec::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() {
            continue;
        }
        if segment == "." || segment == ".." {
            return Err(FsError::new(
                403,
                CoreErrorCode::PathTraversal,
                "Path traversal denied",
            ));
        }
        segments.push(segment);
    }

    if segments.is_empty() {
        if allow_empty {
            return Ok(String::new());
        }
        return Err(FsError::new(
            400,
            CoreErrorCode::InvalidPath,
            "Path is required",
        ));
    }

    let candidate = segments.join("/");
    // Extra Component sanity check for Windows prefixes / root components.
    for comp in Path::new(&candidate).components() {
        match comp {
            Component::Normal(_) => {}
            _ => {
                return Err(FsError::new(
                    403,
                    CoreErrorCode::PathTraversal,
                    "Path traversal denied",
                ))
            }
        }
    }
    Ok(candidate)
}

/// Resolves a normalized relative path under `root`, ensuring no existing component
/// along the path is a symlink or NTFS reparse point.
pub fn resolve_no_symlink(root: &Path, normalized_rel: &str) -> Result<PathBuf, FsError> {
    if normalized_rel.is_empty() {
        return Ok(root.to_path_buf());
    }
    let mut cursor = root.to_path_buf();
    let segments: Vec<&str> = normalized_rel.split('/').collect();
    for (idx, seg) in segments.iter().enumerate() {
        cursor.push(seg);
        match fs::symlink_metadata(&cursor) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) {
                    return Err(FsError::new(
                        403,
                        CoreErrorCode::SymlinkDenied,
                        "Symbolic links are not permitted",
                    ));
                }
                if idx + 1 < segments.len() && !meta.is_dir() {
                    return Err(FsError::new(
                        400,
                        CoreErrorCode::NotDirectory,
                        "Path parent is not a directory",
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                // Append remaining segments (will not exist yet).
                for rest in &segments[idx + 1..] {
                    cursor.push(rest);
                }
                break;
            }
            Err(err) => return Err(FsError::from_io(err)),
        }
    }
    Ok(cursor)
}

pub fn metadata_mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}
