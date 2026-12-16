pub mod context_policy;

use crate::context_policy::{
    evaluate_context_path, read_authorized_workspace_file, DEFAULT_CONTEXT_FILE_LIMIT,
};
use core_fs::path_guard::{
    canonicalize_workspace_root, is_symlink_or_reparse, normalize_relative_path,
    resolve_no_symlink, FsError,
};
use core_protocol::{
    CoreErrorCode, FindFilesRequest, FindFilesResponse, SearchContentMatch, SearchContentRequest,
    SearchContentResponse,
};
use globset::{GlobBuilder, GlobSetBuilder};
use ignore::overrides::OverrideBuilder;
use ignore::WalkBuilder;
use regex::RegexBuilder;
use std::fs;

const MAX_SEARCH_FILE_BYTES: u64 = 10 * 1024 * 1024;
const DEFAULT_MAX_SEARCH_RESULTS: usize = 1_000;
const HARD_MAX_SEARCH_RESULTS: usize = 5_000;
const DEFAULT_FIND_FILES_LIMIT: usize = 100;
const HARD_MAX_FIND_FILES_LIMIT: usize = 500;
const MAX_PREVIEW_CHARS: usize = 1_000;

fn split_glob_patterns(value: &str) -> Vec<String> {
    let mut patterns = Vec::new();
    let mut current = String::new();
    let mut brace_depth = 0usize;
    let mut bracket_depth = 0usize;

    for ch in value.chars() {
        match ch {
            '{' => brace_depth += 1,
            '}' if brace_depth > 0 => brace_depth -= 1,
            '[' => bracket_depth += 1,
            ']' if bracket_depth > 0 => bracket_depth -= 1,
            ',' if brace_depth == 0 && bracket_depth == 0 => {
                let trimmed = current.trim();
                if !trimmed.is_empty() {
                    patterns.push(trimmed.to_string());
                }
                current.clear();
                continue;
            }
            _ => {}
        }
        current.push(ch);
    }
    let trimmed = current.trim();
    if !trimmed.is_empty() {
        patterns.push(trimmed.to_string());
    }
    patterns
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn truncate_preview(line: &str) -> String {
    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
    trimmed.chars().take(MAX_PREVIEW_CHARS).collect()
}

pub fn search_content(req: &SearchContentRequest) -> Result<SearchContentResponse, FsError> {
    if req.query.is_empty() {
        return Err(FsError::new(
            400,
            CoreErrorCode::InvalidRequest,
            "query required",
        ));
    }
    let root = canonicalize_workspace_root(&req.workspace_dir)?;
    let scope_rel = match req.scope_path.as_deref() {
        Some(raw) if !raw.trim().is_empty() && raw.trim() != "." => {
            normalize_relative_path(raw, true)?
        }
        _ => String::new(),
    };
    let search_root = resolve_no_symlink(&root, &scope_rel)?;
    let scope_meta = fs::symlink_metadata(&search_root).map_err(FsError::from_io)?;
    if is_symlink_or_reparse(&scope_meta) {
        return Err(FsError::new(
            403,
            CoreErrorCode::SymlinkDenied,
            "Scope path crosses a symbolic link",
        ));
    }

    let raw_pattern = if req.is_regex {
        req.query.clone()
    } else {
        regex::escape(&req.query)
    };
    let effective_pattern = if req.whole_word {
        format!(r"\b(?:{})\b", raw_pattern)
    } else {
        raw_pattern
    };
    let regex = RegexBuilder::new(&effective_pattern)
        .case_insensitive(!req.match_case)
        .build()
        .map_err(|err| FsError::new(400, CoreErrorCode::InvalidRequest, err.to_string()))?;

    let max_results = req
        .max_results
        .unwrap_or(DEFAULT_MAX_SEARCH_RESULTS)
        .clamp(1, HARD_MAX_SEARCH_RESULTS);

    let mut overrides = OverrideBuilder::new(&root);
    let _ = overrides.add("!.git");
    let _ = overrides.add("!.svn");
    let _ = overrides.add("!.hg");
    if let Some(ref inc) = req.include {
        for pat in split_glob_patterns(inc) {
            overrides.add(&pat).map_err(|err| {
                FsError::new(400, CoreErrorCode::InvalidRequest, err.to_string())
            })?;
        }
    }
    if let Some(ref exc) = req.exclude {
        for pat in split_glob_patterns(exc) {
            let neg = format!("!{}", pat.trim_start_matches('!'));
            overrides.add(&neg).map_err(|err| {
                FsError::new(400, CoreErrorCode::InvalidRequest, err.to_string())
            })?;
        }
    }
    let built_overrides = overrides.build().map_err(|err| {
        FsError::new(400, CoreErrorCode::InvalidRequest, err.to_string())
    })?;

    let mut builder = WalkBuilder::new(&search_root);
    builder
        .hidden(false)
        .follow_links(false)
        .parents(req.use_ignore_files)
        .ignore(req.use_ignore_files)
        .git_ignore(req.use_ignore_files)
        .git_global(false)
        .git_exclude(req.use_ignore_files)
        .require_git(false)
        .max_filesize(Some(MAX_SEARCH_FILE_BYTES))
        .overrides(built_overrides);

    if req.use_ignore_files {
        builder.add_custom_ignore_filename(".rgignore");
    }

    let mut results: Vec<SearchContentMatch> = Vec::new();
    let mut truncated = false;

    for entry_res in builder.build() {
        if truncated {
            break;
        }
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
        let Ok(rel) = entry.path().strip_prefix(&root) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let policy = evaluate_context_path(&rel_str);
        if !policy.allowed {
            continue;
        }
        let normalized_path = match policy.normalized_path {
            Some(p) => p,
            None => continue,
        };

        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if is_symlink_or_reparse(&meta) || meta.len() > MAX_SEARCH_FILE_BYTES {
            continue;
        }
        let Ok(bytes) = fs::read(entry.path()) else {
            continue;
        };
        let probe_len = bytes.len().min(8192);
        if bytes[..probe_len].contains(&0) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);

        for (line_idx, line) in text.split('\n').enumerate() {
            let line_clean = line.strip_suffix('\r').unwrap_or(line);
            let mut preview_cache: Option<String> = None;
            for m in regex.find_iter(line_clean) {
                if results.len() >= max_results {
                    truncated = true;
                    break;
                }
                let preview = preview_cache
                    .get_or_insert_with(|| truncate_preview(line_clean))
                    .clone();
                let column = utf16_len(&line_clean[..m.start()]) + 1;
                let match_length = utf16_len(&line_clean[m.start()..m.end()]).max(1);
                results.push(SearchContentMatch {
                    path: normalized_path.clone(),
                    line: line_idx + 1,
                    column,
                    match_length,
                    preview,
                });
            }
            if truncated {
                break;
            }
        }
    }

    results.sort_by(|a, b| {
        a.path
            .cmp(&b.path)
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.column.cmp(&b.column))
    });

    Ok(SearchContentResponse { results, truncated })
}

pub fn find_files(req: &FindFilesRequest) -> Result<FindFilesResponse, FsError> {
    let pattern = req.pattern.trim();
    if pattern.is_empty() {
        return Err(FsError::new(
            400,
            CoreErrorCode::InvalidRequest,
            "pattern required",
        ));
    }
    let root = canonicalize_workspace_root(&req.workspace_dir)?;
    let scope_rel = match req.scope_path.as_deref() {
        Some(raw) if !raw.trim().is_empty() && raw.trim() != "." => {
            normalize_relative_path(raw, true)?
        }
        _ => String::new(),
    };
    let search_root = resolve_no_symlink(&root, &scope_rel)?;
    let scope_meta = fs::symlink_metadata(&search_root).map_err(FsError::from_io)?;
    if is_symlink_or_reparse(&scope_meta) || !scope_meta.is_dir() {
        return Err(FsError::new(
            400,
            CoreErrorCode::NotDirectory,
            "Scope path is not a directory",
        ));
    }

    let cleaned_pattern = pattern.replace('\\', "/").trim_start_matches("./").to_string();
    let mut gs = GlobSetBuilder::new();
    let glob = GlobBuilder::new(&cleaned_pattern)
        .literal_separator(true)
        .build()
        .map_err(|err| FsError::new(400, CoreErrorCode::InvalidRequest, err.to_string()))?;
    gs.add(glob);
    // Match basename when pattern has no `/` (standard glob convenience).
    if !cleaned_pattern.contains('/') {
        if let Ok(nested) = GlobBuilder::new(&format!("**/{}", cleaned_pattern))
            .literal_separator(true)
            .build()
        {
            gs.add(nested);
        }
    }
    let matcher = gs
        .build()
        .map_err(|err| FsError::new(400, CoreErrorCode::InvalidRequest, err.to_string()))?;

    let limit = req
        .max_results
        .unwrap_or(DEFAULT_FIND_FILES_LIMIT)
        .clamp(1, HARD_MAX_FIND_FILES_LIMIT);

    let mut builder = WalkBuilder::new(&search_root);
    builder
        .hidden(false)
        .follow_links(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .require_git(false)
        .add_custom_ignore_filename(".rgignore");

    let mut matched: Vec<String> = Vec::new();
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
        let Ok(rel) = entry.path().strip_prefix(&root) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let policy = evaluate_context_path(&rel_str);
        if !policy.allowed {
            continue;
        }
        let scoped_rel = if scope_rel.is_empty() {
            rel_str.as_str()
        } else {
            rel_str
                .strip_prefix(&format!("{}/", scope_rel))
                .unwrap_or(&rel_str)
        };
        if !matcher.is_match(scoped_rel) && !matcher.is_match(&rel_str) {
            continue;
        }
        if req.enforce_content_policy
            && read_authorized_workspace_file(&root, &rel_str, DEFAULT_CONTEXT_FILE_LIMIT).is_err()
        {
            continue;
        }
        matched.push(rel_str);
    }

    matched.sort();
    let truncated = matched.len() > limit;
    matched.truncate(limit);
    Ok(FindFilesResponse {
        files: matched,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_ws(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "cf-core-search-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn search_content_matches_unicode_columns_globs_and_ignore() {
        let ws = temp_ws("unicode");
        fs::create_dir_all(ws.join("src")).unwrap();
        fs::create_dir_all(ws.join("ignored")).unwrap();
        fs::write(
            ws.join("src/app.ts"),
            "const SearchTarget = '搜索目标';\n// SearchTarget SearchTarget\n",
        )
        .unwrap();
        fs::write(ws.join("src/unicode.ts"), "前缀搜索目标后缀\n").unwrap();
        fs::write(ws.join(".ignore"), "ignored/\n").unwrap();
        fs::write(ws.join("ignored/secret.txt"), "SearchTarget\n").unwrap();

        let res = search_content(&SearchContentRequest {
            workspace_dir: ws.to_string_lossy().into_owned(),
            query: "搜索目标".into(),
            scope_path: Some("src".into()),
            is_regex: false,
            match_case: false,
            whole_word: false,
            include: Some("*.{ts,tsx}".into()),
            exclude: None,
            use_ignore_files: true,
            max_results: Some(100),
        })
        .unwrap();

        assert_eq!(res.results.len(), 2);
        assert_eq!(res.results[0].path, "src/app.ts");
        assert_eq!(res.results[0].column, 23);
        assert_eq!(res.results[0].match_length, 4);
        assert_eq!(res.results[1].path, "src/unicode.ts");
        assert_eq!(res.results[1].column, 3);
        assert_eq!(res.results[1].match_length, 4);

        let no_ignore = search_content(&SearchContentRequest {
            workspace_dir: ws.to_string_lossy().into_owned(),
            query: "SearchTarget".into(),
            scope_path: Some("ignored".into()),
            is_regex: false,
            match_case: true,
            whole_word: false,
            include: None,
            exclude: None,
            use_ignore_files: false,
            max_results: Some(100),
        })
        .unwrap();
        assert_eq!(no_ignore.results.len(), 1);
        assert_eq!(no_ignore.results[0].path, "ignored/secret.txt");

        let _ = fs::remove_dir_all(&ws);
    }

    #[test]
    fn search_content_rejects_invalid_regex_and_honors_limit() {
        let ws = temp_ws("regex");
        fs::write(ws.join("a.ts"), "foo\nfoo\nfoo\n").unwrap();
        let err = search_content(&SearchContentRequest {
            workspace_dir: ws.to_string_lossy().into_owned(),
            query: "[".into(),
            scope_path: None,
            is_regex: true,
            match_case: false,
            whole_word: false,
            include: None,
            exclude: None,
            use_ignore_files: true,
            max_results: None,
        })
        .unwrap_err();
        assert_eq!(err.status, 400);

        let limited = search_content(&SearchContentRequest {
            workspace_dir: ws.to_string_lossy().into_owned(),
            query: "foo".into(),
            scope_path: None,
            is_regex: false,
            match_case: true,
            whole_word: false,
            include: None,
            exclude: None,
            use_ignore_files: true,
            max_results: Some(2),
        })
        .unwrap();
        assert_eq!(limited.results.len(), 2);
        assert!(limited.truncated);

        let _ = fs::remove_dir_all(&ws);
    }
}
