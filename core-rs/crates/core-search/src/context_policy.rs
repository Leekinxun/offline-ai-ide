use core_fs::path_guard::{is_symlink_or_reparse, metadata_mtime_ms};
use regex::Regex;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub const DEFAULT_CONTEXT_FILE_LIMIT: u64 = 1024 * 1024;

const PROTECTED_SEGMENTS: &[&str] = &[
    ".git",
    ".history",
    ".checkpoints",
    ".team",
    ".tasks",
    ".transcripts",
    ".codex",
    ".omx",
    ".crewforge",
];

const GENERATED_SEGMENTS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    "coverage",
    "out",
    "target",
    "vendor",
    "venv",
    ".venv",
    "__pycache__",
    ".next",
    ".nuxt",
];

const PROTECTED_FILES: &[&str] = &["users.json", "app-settings.json"];

#[derive(Debug, Clone)]
pub struct ContextPathDecision {
    pub allowed: bool,
    pub normalized_path: Option<String>,
    pub generated: bool,
    pub reason: Option<&'static str>,
}

#[derive(Debug, Clone)]
pub struct AuthorizedWorkspaceFile {
    pub path: String,
    pub full_path: PathBuf,
    pub generated: bool,
    pub size: u64,
    pub mtime_ms: f64,
    pub content: String,
}

fn secret_file_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(?:^|/)(?:\.env(?:\..*)?|[^/]*(?:credentials|secrets?)[^/]*\.(?:json|ya?ml|toml|ini))$").unwrap()
    })
}

fn generated_file_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(?:^|/)(?:.*\.min\.(?:js|css)|.*\.(?:map|lock))$").unwrap())
}

fn generated_header_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?im)^(?://|#|/\*)\s*@generated\b").unwrap())
}

fn do_not_edit_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\bDO NOT EDIT\b").unwrap())
}

fn secret_content_regexes() -> &'static [Regex] {
    static RES: OnceLock<Vec<Regex>> = OnceLock::new();
    RES.get_or_init(|| {
        vec![
            Regex::new(r"\bsk-[A-Za-z0-9_-]{12,}\b").unwrap(),
            Regex::new(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b").unwrap(),
            Regex::new(r"\bAKIA[0-9A-Z]{16}\b").unwrap(),
            Regex::new(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----").unwrap(),
            Regex::new(r#"(?i)(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password)\s*["']?\s*[:=]\s*["'`]([^\s"'`]{8,})["'`]"#).unwrap(),
        ]
    })
}

fn placeholder_secret_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:example|placeholder|changeme|dummy|fake|test|your[_-]|<|\$\{|process\.env)").unwrap()
    })
}

pub fn normalize_context_path(raw: &str) -> Option<String> {
    let mut normalized = raw.trim().replace('\\', "/");
    while let Some(stripped) = normalized.strip_prefix("./") {
        normalized = stripped.to_string();
    }
    if normalized.is_empty() || normalized.starts_with('/') {
        return None;
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
        return None;
    }
    for part in normalized.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return None;
        }
    }
    Some(normalized)
}

pub fn evaluate_context_path(raw: &str) -> ContextPathDecision {
    let Some(normalized_path) = normalize_context_path(raw) else {
        return ContextPathDecision {
            allowed: false,
            normalized_path: None,
            generated: false,
            reason: Some("invalid_path"),
        };
    };
    let segments: Vec<&str> = normalized_path.split('/').collect();
    let last = segments.last().copied().unwrap_or("");
    if segments.iter().any(|seg| PROTECTED_SEGMENTS.contains(seg)) || PROTECTED_FILES.contains(&last)
    {
        return ContextPathDecision {
            allowed: false,
            normalized_path: Some(normalized_path),
            generated: false,
            reason: Some("protected"),
        };
    }
    if secret_file_regex().is_match(&normalized_path) {
        return ContextPathDecision {
            allowed: false,
            normalized_path: Some(normalized_path),
            generated: false,
            reason: Some("secret"),
        };
    }
    let generated = segments.iter().any(|seg| GENERATED_SEGMENTS.contains(seg))
        || generated_file_regex().is_match(&normalized_path);
    if generated {
        return ContextPathDecision {
            allowed: false,
            normalized_path: Some(normalized_path),
            generated: true,
            reason: Some("generated"),
        };
    }
    ContextPathDecision {
        allowed: true,
        normalized_path: Some(normalized_path),
        generated: false,
        reason: None,
    }
}

pub fn contains_context_secret(content: &str) -> bool {
    for re in secret_content_regexes() {
        for caps in re.captures_iter(content) {
            if let Some(m) = caps.get(1) {
                if placeholder_secret_regex().is_match(m.as_str()) {
                    continue;
                }
            }
            return true;
        }
    }
    false
}

pub fn is_generated_content(content: &str) -> bool {
    let end = content
        .char_indices()
        .take_while(|(idx, _)| *idx < 4096)
        .last()
        .map(|(idx, ch)| idx + ch.len_utf8())
        .unwrap_or(0);
    let head = &content[..end];
    generated_header_regex().is_match(head) || do_not_edit_regex().is_match(head)
}

pub fn read_authorized_workspace_file(
    canonical_root: &Path,
    candidate_path: &str,
    max_bytes: u64,
) -> Result<AuthorizedWorkspaceFile, &'static str> {
    let decision = evaluate_context_path(candidate_path);
    if !decision.allowed {
        return Err(decision.reason.unwrap_or("invalid_path"));
    }
    let normalized = decision.normalized_path.ok_or("invalid_path")?;

    let mut cursor = canonical_root.to_path_buf();
    for seg in normalized.split('/') {
        cursor.push(seg);
        let meta = fs::symlink_metadata(&cursor).map_err(|_| "unreadable")?;
        if is_symlink_or_reparse(&meta) {
            return Err("symlink");
        }
    }
    if !cursor.starts_with(canonical_root) {
        return Err("invalid_path");
    }
    let meta = fs::symlink_metadata(&cursor).map_err(|_| "unreadable")?;
    if !meta.is_file() {
        return Err("not_file");
    }
    let size = meta.len();
    if size > max_bytes.max(1) {
        return Err("oversized");
    }
    let bytes = fs::read(&cursor).map_err(|_| "unreadable")?;
    if bytes.contains(&0) {
        return Err("binary");
    }
    let content = String::from_utf8(bytes).map_err(|_| "binary")?;
    if is_generated_content(&content) {
        return Err("generated");
    }
    if contains_context_secret(&content) {
        return Err("secret");
    }

    Ok(AuthorizedWorkspaceFile {
        path: normalized,
        full_path: cursor,
        generated: decision.generated,
        size,
        mtime_ms: metadata_mtime_ms(&meta),
        content,
    })
}
