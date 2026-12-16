use core_protocol::{IndexedImport, IndexedReference, IndexedSymbol, RepositoryRange};
use regex::Regex;
use std::collections::{HashSet, VecDeque};
use std::path::Path;
use std::sync::OnceLock;

const MAX_REFERENCES_PER_FILE: usize = 512;

pub struct ExtractedLanguageFile {
    pub language: String,
    pub symbols: Vec<IndexedSymbol>,
    pub imports: Vec<IndexedImport>,
    pub references: Vec<IndexedReference>,
}

const KEYWORDS: &[&str] = &[
    "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "def", "else",
    "enum", "export", "extends", "false", "finally", "for", "from", "function", "if", "import",
    "in", "interface", "let", "new", "null", "of", "pass", "return", "static", "super", "this",
    "throw", "true", "try", "type", "undefined", "var", "while", "with", "yield",
];

fn is_keyword(word: &str) -> bool {
    KEYWORDS.binary_search(&word).is_ok()
}

fn make_range(line: usize, col: usize, len: usize) -> RepositoryRange {
    RepositoryRange {
        start_line: line,
        start_column: col,
        end_line: line,
        end_column: col + len,
    }
}

fn utf16_col(line: &str, byte_offset: usize) -> usize {
    line[..byte_offset].encode_utf16().count() + 1
}

fn ident_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[A-Za-z_$][A-Za-z0-9_$]*").unwrap())
}

/// Blanks comments and string literals while keeping newlines and column offsets intact.
fn blank_comments_and_strings(content: &str, python: bool) -> String {
    let chars: Vec<char> = content.chars().collect();
    let mut out = chars.clone();
    let len = chars.len();
    let mut quote: Option<char> = None;
    let mut triple = false;
    let mut block_comment = false;
    let mut escaped = false;

    let mut i = 0;
    while i < len {
        let cur = chars[i];
        let next = chars.get(i + 1).copied().unwrap_or('\0');
        let third = chars.get(i + 2).copied().unwrap_or('\0');

        if block_comment {
            if cur == '*' && next == '/' {
                out[i] = ' ';
                if i + 1 < len {
                    out[i + 1] = ' ';
                }
                i += 2;
                block_comment = false;
                continue;
            }
            if cur != '\n' && cur != '\r' {
                out[i] = ' ';
            }
            i += 1;
            continue;
        }

        if let Some(q) = quote {
            if triple && cur == q && next == q && third == q {
                out[i] = ' ';
                out[i + 1] = ' ';
                out[i + 2] = ' ';
                i += 3;
                quote = None;
                triple = false;
                escaped = false;
                continue;
            }
            if cur != '\n' && cur != '\r' {
                out[i] = ' ';
            }
            if !triple && !escaped && cur == q {
                quote = None;
            }
            escaped = !escaped && cur == '\\';
            if cur != '\\' {
                escaped = false;
            }
            i += 1;
            continue;
        }

        if !python && cur == '/' && next == '*' {
            out[i] = ' ';
            if i + 1 < len {
                out[i + 1] = ' ';
            }
            i += 2;
            block_comment = true;
            continue;
        }
        if (cur == '/' && next == '/') || (python && cur == '#') {
            while i < len && chars[i] != '\n' && chars[i] != '\r' {
                out[i] = ' ';
                i += 1;
            }
            continue;
        }
        if cur == '\'' || cur == '"' || (!python && cur == '`') {
            triple = python && next == cur && third == cur;
            quote = Some(cur);
            out[i] = ' ';
            if triple {
                out[i + 1] = ' ';
                out[i + 2] = ' ';
                i += 3;
            } else {
                i += 1;
            }
            continue;
        }
        i += 1;
    }

    out.into_iter().collect()
}

fn extract_references(
    content: &str,
    definitions: &HashSet<String>,
    skip_lines: &HashSet<usize>,
    python: bool,
) -> Vec<IndexedReference> {
    let cleaned = blank_comments_and_strings(content, python);
    let re = ident_regex();
    let mut refs = Vec::new();
    let mut seen = HashSet::new();

    for (idx, raw_line) in cleaned.split('\n').enumerate() {
        let line_no = idx + 1;
        if skip_lines.contains(&line_no) {
            continue;
        }
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let bytes = line.as_bytes();
        for m in re.find_iter(line) {
            // Skip property access identifiers right after `.` (e.g. `obj.prop`).
            if m.start() > 0 && bytes[m.start() - 1] == b'.' {
                continue;
            }
            let sym = m.as_str();
            if is_keyword(sym) || definitions.contains(sym) || seen.contains(sym) {
                continue;
            }
            seen.insert(sym.to_string());
            refs.push(IndexedReference {
                symbol: sym.to_string(),
                line: line_no,
                column: utf16_col(line, m.start()),
                confidence: "lexical".to_string(),
            });
            if refs.len() >= MAX_REFERENCES_PER_FILE {
                return refs;
            }
        }
    }
    refs
}

fn parse_named_import_clause(clause: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    let mut push_unique = |s: &str| {
        let trimmed = s.trim();
        if !trimmed.is_empty()
            && !matches!(trimmed, "type" | "as" | "default" | "from" | "*")
            && seen.insert(trimmed.to_string())
        {
            names.push(trimmed.to_string());
        }
    };

    // Extract default import before `{` or `*` or `,`
    let before_brace = clause.split('{').next().unwrap_or("").trim();
    for part in before_brace.split(',') {
        let p = part.trim().trim_start_matches("type ").trim();
        if let Some(after_as) = p.strip_prefix("* as ") {
            push_unique(after_as);
        } else if !p.is_empty() && !p.starts_with('*') {
            push_unique(p);
        }
    }

    if let Some(start) = clause.find('{') {
        if let Some(end) = clause[start + 1..].find('}') {
            let inner = &clause[start + 1..start + 1 + end];
            for item in inner.split(',') {
                let item = item.trim().trim_start_matches("type ").trim();
                if item.is_empty() {
                    continue;
                }
                if let Some((orig, alias)) = item.split_once(" as ") {
                    push_unique(alias);
                    push_unique(orig);
                } else {
                    push_unique(item);
                }
            }
        }
    }

    names
}

fn extract_js_ts(content: &str) -> (Vec<IndexedSymbol>, Vec<IndexedImport>, Vec<IndexedReference>) {
    static RE_DECL: OnceLock<Regex> = OnceLock::new();
    static RE_METHOD: OnceLock<Regex> = OnceLock::new();
    static RE_REQUIRE: OnceLock<Regex> = OnceLock::new();
    static RE_MULTI_IMPORT: OnceLock<Regex> = OnceLock::new();
    static RE_SIDE_EFFECT_IMPORT: OnceLock<Regex> = OnceLock::new();
    static RE_REEXPORT_FROM: OnceLock<Regex> = OnceLock::new();
    static RE_LOCAL_EXPORT: OnceLock<Regex> = OnceLock::new();
    static RE_EXPORT_DEFAULT_IDENT: OnceLock<Regex> = OnceLock::new();

    let re_decl = RE_DECL.get_or_init(|| {
        Regex::new(r"^\s*(export\s+)?(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)").unwrap()
    });
    let re_method = RE_METHOD.get_or_init(|| {
        Regex::new(r"^\s{2,}(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(").unwrap()
    });
    let re_require = RE_REQUIRE.get_or_init(|| {
        Regex::new(r#"(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*|\{[^}]+\})\s*=\s*require\(\s*["']([^"']+)["']\s*\)"#).unwrap()
    });
    let re_multi_import = RE_MULTI_IMPORT.get_or_init(|| {
        Regex::new(r#"(?ms)^\s*import\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']"#).unwrap()
    });
    let re_side_effect_import = RE_SIDE_EFFECT_IMPORT.get_or_init(|| {
        Regex::new(r#"(?m)^\s*import\s+["']([^"']+)["']"#).unwrap()
    });
    let re_reexport_from = RE_REEXPORT_FROM.get_or_init(|| {
        Regex::new(r#"(?ms)^\s*export\s+(?:type\s+)?(\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[\s\S]*?\})\s+from\s+["']([^"']+)["']"#).unwrap()
    });
    let re_local_export = RE_LOCAL_EXPORT.get_or_init(|| {
        Regex::new(r"(?ms)^\s*export\s+(?:type\s+)?\{([\s\S]*?)\}\s*;?\s*$").unwrap()
    });
    let re_export_default_ident = RE_EXPORT_DEFAULT_IDENT.get_or_init(|| {
        Regex::new(r"^\s*export\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*;?\s*$").unwrap()
    });

    let mut symbols: Vec<IndexedSymbol> = Vec::new();
    let mut imports: Vec<IndexedImport> = Vec::new();
    let mut local_aliases: Vec<(String, String)> = Vec::new();
    let mut skip_ref_lines: HashSet<usize> = HashSet::new();

    // Helper: byte offset -> 1-based line number.
    let line_starts: Vec<usize> = std::iter::once(0)
        .chain(content.match_indices('\n').map(|(i, _)| i + 1))
        .collect();
    let line_of_offset = |off: usize| -> usize {
        match line_starts.binary_search(&off) {
            Ok(i) => i + 1,
            Err(i) => i,
        }
    };

    // 1. Multi-line imports & re-exports.
    for cap in re_multi_import.captures_iter(content) {
        let full = cap.get(0).unwrap();
        let start_line = line_of_offset(full.start());
        let end_line = line_of_offset(full.end().saturating_sub(1));
        for l in start_line..=end_line {
            skip_ref_lines.insert(l);
        }
        let clause = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let source = cap.get(2).map(|m| m.as_str()).unwrap_or("").to_string();
        imports.push(IndexedImport {
            source,
            names: parse_named_import_clause(clause),
            line: start_line,
            resolved_path: None,
            confidence: "exact".to_string(),
        });
    }

    for cap in re_side_effect_import.captures_iter(content) {
        let full = cap.get(0).unwrap();
        let line = line_of_offset(full.start());
        skip_ref_lines.insert(line);
        let source = cap.get(1).map(|m| m.as_str()).unwrap_or("").to_string();
        imports.push(IndexedImport {
            source,
            names: Vec::new(),
            line,
            resolved_path: None,
            confidence: "exact".to_string(),
        });
    }

    for cap in re_reexport_from.captures_iter(content) {
        let full = cap.get(0).unwrap();
        let start_line = line_of_offset(full.start());
        let end_line = line_of_offset(full.end().saturating_sub(1));
        for l in start_line..=end_line {
            skip_ref_lines.insert(l);
        }
        let clause = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let source = cap.get(2).map(|m| m.as_str()).unwrap_or("").to_string();
        let names = parse_named_import_clause(clause);
        imports.push(IndexedImport {
            source,
            names,
            line: start_line,
            resolved_path: None,
            confidence: "exact".to_string(),
        });
    }

    // Local `export { local as exported }` aliases (without `from`).
    for cap in re_local_export.captures_iter(content) {
        let full = cap.get(0).unwrap();
        if full.as_str().contains(" from ") {
            continue;
        }
        let start_line = line_of_offset(full.start());
        let end_line = line_of_offset(full.end().saturating_sub(1));
        for l in start_line..=end_line {
            skip_ref_lines.insert(l);
        }
        let inner = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        for item in inner.split(',') {
            let item = item.trim().trim_start_matches("type ").trim();
            if item.is_empty() {
                continue;
            }
            if let Some((orig, alias)) = item.split_once(" as ") {
                local_aliases.push((orig.trim().to_string(), alias.trim().to_string()));
            } else {
                local_aliases.push((item.to_string(), item.to_string()));
            }
        }
    }

    // 2. Line-by-line declarations & require() imports.
    let mut in_class_brace_depth: Option<i32> = None;
    let mut brace_depth: i32 = 0;

    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);

        if let Some(cap) = re_require.captures(line) {
            let binding = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            let source = cap.get(2).map(|m| m.as_str()).unwrap_or("").to_string();
            let names = parse_named_import_clause(binding);
            imports.push(IndexedImport {
                source,
                names,
                line: line_no,
                resolved_path: None,
                confidence: "exact".to_string(),
            });
        }

        if let Some(cap) = re_decl.captures(line) {
            let exported = cap.get(1).is_some();
            let kw = cap.get(2).map(|m| m.as_str()).unwrap_or("");
            let name_match = cap.get(3).unwrap();
            let name = name_match.as_str();
            let kind = if kw.starts_with("function") {
                "function"
            } else if kw == "class" {
                in_class_brace_depth = Some(brace_depth);
                "class"
            } else if matches!(kw, "interface" | "type" | "enum") {
                "type"
            } else {
                "variable"
            };
            symbols.push(IndexedSymbol {
                name: name.to_string(),
                kind: kind.to_string(),
                range: make_range(line_no, utf16_col(line, name_match.start()), name.encode_utf16().count()),
                exported,
                confidence: "exact".to_string(),
            });
        } else if in_class_brace_depth.is_some() {
            if let Some(cap) = re_method.captures(line) {
                let name_match = cap.get(1).unwrap();
                let name = name_match.as_str();
                if !is_keyword(name) && name != "constructor" {
                    symbols.push(IndexedSymbol {
                        name: name.to_string(),
                        kind: "function".to_string(),
                        range: make_range(
                            line_no,
                            utf16_col(line, name_match.start()),
                            name.encode_utf16().count(),
                        ),
                        exported: false,
                        confidence: "exact".to_string(),
                    });
                }
            }
        } else if let Some(cap) = re_export_default_ident.captures(line) {
            let local = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            if !local.is_empty() {
                local_aliases.push((local.to_string(), local.to_string()));
            }
        }

        for ch in line.chars() {
            if ch == '{' {
                brace_depth += 1;
            } else if ch == '}' {
                brace_depth -= 1;
            }
        }
        if let Some(class_depth) = in_class_brace_depth {
            if brace_depth <= class_depth {
                in_class_brace_depth = None;
            }
        }
    }

    // Materialize local re-export aliases (`export { localName as publicName }`).
    for (local, exported_name) in local_aliases {
        if exported_name == "default" {
            continue;
        }
        if let Some(orig) = symbols.iter().find(|s| s.name == local).cloned() {
            let duplicate = symbols.iter().any(|s| {
                s.name == exported_name
                    && s.range.start_line == orig.range.start_line
                    && s.range.start_column == orig.range.start_column
            });
            if !duplicate {
                symbols.push(IndexedSymbol {
                    name: exported_name,
                    exported: true,
                    ..orig
                });
            }
        }
    }

    let defs: HashSet<String> = symbols.iter().map(|s| s.name.clone()).collect();
    let refs = extract_references(content, &defs, &skip_ref_lines, false);
    (symbols, imports, refs)
}

fn extract_python(content: &str) -> (Vec<IndexedSymbol>, Vec<IndexedImport>, Vec<IndexedReference>) {
    static RE_DEF: OnceLock<Regex> = OnceLock::new();
    static RE_ASSIGN: OnceLock<Regex> = OnceLock::new();
    static RE_FROM_IMPORT: OnceLock<Regex> = OnceLock::new();
    static RE_IMPORT: OnceLock<Regex> = OnceLock::new();

    let re_def = RE_DEF.get_or_init(|| {
        Regex::new(r"^\s*(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap()
    });
    let re_assign = RE_ASSIGN.get_or_init(|| Regex::new(r"^([A-Za-z_][A-Za-z0-9_]*)\s*=").unwrap());
    let re_from = RE_FROM_IMPORT
        .get_or_init(|| Regex::new(r"^\s*from\s+([.\w]+)\s+import\s+(.+)$").unwrap());
    let re_imp = RE_IMPORT.get_or_init(|| Regex::new(r"^\s*import\s+(.+)$").unwrap());

    let mut symbols = Vec::new();
    let mut imports = Vec::new();
    let mut skip_lines = HashSet::new();

    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);

        if let Some(cap) = re_def.captures(line) {
            let kw = cap.get(1).unwrap().as_str();
            let nm = cap.get(2).unwrap();
            let name = nm.as_str();
            symbols.push(IndexedSymbol {
                name: name.to_string(),
                kind: if kw == "def" { "function" } else { "class" }.to_string(),
                range: make_range(line_no, utf16_col(line, nm.start()), name.encode_utf16().count()),
                exported: !name.starts_with('_'),
                confidence: "exact".to_string(),
            });
        } else if let Some(cap) = re_assign.captures(line) {
            let nm = cap.get(1).unwrap();
            let name = nm.as_str();
            symbols.push(IndexedSymbol {
                name: name.to_string(),
                kind: "variable".to_string(),
                range: make_range(line_no, utf16_col(line, nm.start()), name.encode_utf16().count()),
                exported: !name.starts_with('_'),
                confidence: "exact".to_string(),
            });
        }

        if let Some(cap) = re_from.captures(line) {
            skip_lines.insert(line_no);
            let source = cap.get(1).unwrap().as_str().to_string();
            let raw_names = cap.get(2).unwrap().as_str().replace(['(', ')'], "");
            let mut names = Vec::new();
            for item in raw_names.split(',') {
                let item = item.trim();
                if item.is_empty() {
                    continue;
                }
                if let Some((orig, alias)) = item.split_once(" as ") {
                    let a = alias.trim();
                    let o = orig.trim();
                    if !a.is_empty() {
                        names.push(a.to_string());
                    }
                    if !o.is_empty() && o != a {
                        names.push(o.to_string());
                    }
                } else {
                    names.push(item.to_string());
                }
            }
            imports.push(IndexedImport {
                source,
                names,
                line: line_no,
                resolved_path: None,
                confidence: "exact".to_string(),
            });
        } else if let Some(cap) = re_imp.captures(line) {
            skip_lines.insert(line_no);
            for item in cap.get(1).unwrap().as_str().split(',') {
                let source = item
                    .trim()
                    .split(" as ")
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if !source.is_empty() {
                    imports.push(IndexedImport {
                        source,
                        names: Vec::new(),
                        line: line_no,
                        resolved_path: None,
                        confidence: "exact".to_string(),
                    });
                }
            }
        }
    }

    let defs: HashSet<String> = symbols.iter().map(|s| s.name.clone()).collect();
    let refs = extract_references(content, &defs, &skip_lines, true);
    (symbols, imports, refs)
}

fn extract_generic(content: &str) -> (Vec<IndexedSymbol>, Vec<IndexedImport>, Vec<IndexedReference>) {
    static RE_FUNC_DOT: OnceLock<Regex> = OnceLock::new();
    static RE_DECL: OnceLock<Regex> = OnceLock::new();
    static RE_GO_FUNC: OnceLock<Regex> = OnceLock::new();

    let re_dot = RE_FUNC_DOT
        .get_or_init(|| Regex::new(r"^\s*function\s+(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)").unwrap());
    let re_decl = RE_DECL.get_or_init(|| {
        Regex::new(r"^\s*(?:pub(?:lic)?\s+|private\s+|protected\s+|static\s+|async\s+)*(?:fn|function|class|struct|interface|trait|enum|type)\s+([A-Za-z_]\w*)").unwrap()
    });
    let re_go = RE_GO_FUNC
        .get_or_init(|| Regex::new(r"^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)").unwrap());

    let mut symbols = Vec::new();
    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let matched = re_dot
            .captures(line)
            .or_else(|| re_decl.captures(line))
            .or_else(|| re_go.captures(line));
        let Some(cap) = matched else {
            continue;
        };
        let nm = cap.get(1).unwrap();
        let name = nm.as_str();
        let kind = if line.contains("class ") || line.contains("struct ") {
            "class"
        } else if line.contains("interface ")
            || line.contains("trait ")
            || line.contains("enum ")
            || line.contains("type ")
        {
            "type"
        } else {
            "function"
        };
        let exported = line.contains("pub ") || line.contains("public ");
        symbols.push(IndexedSymbol {
            name: name.to_string(),
            kind: kind.to_string(),
            range: make_range(line_no, utf16_col(line, nm.start()), name.encode_utf16().count()),
            exported,
            confidence: "heuristic".to_string(),
        });
    }

    let defs: HashSet<String> = symbols.iter().map(|s| s.name.clone()).collect();
    let refs = extract_references(content, &defs, &HashSet::new(), false);
    (symbols, Vec::new(), refs)
}

pub fn index_language_file(file_path: &str, content: &str) -> ExtractedLanguageFile {
    let ext = Path::new(file_path)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default();

    match ext.as_str() {
        ".js" | ".jsx" | ".mjs" | ".cjs" | ".ts" | ".tsx" | ".mts" | ".cts" | ".vue"
        | ".svelte" => {
            let (symbols, imports, references) = extract_js_ts(content);
            ExtractedLanguageFile {
                language: "javascript-typescript".to_string(),
                symbols,
                imports,
                references,
            }
        }
        ".py" | ".pyi" | ".pyw" => {
            let (symbols, imports, references) = extract_python(content);
            ExtractedLanguageFile {
                language: "python".to_string(),
                symbols,
                imports,
                references,
            }
        }
        _ => {
            let (symbols, imports, references) = extract_generic(content);
            let lang = ext.trim_start_matches('.').to_string();
            ExtractedLanguageFile {
                language: if lang.is_empty() {
                    "plaintext".to_string()
                } else {
                    lang
                },
                symbols,
                imports,
                references,
            }
        }
    }
}

fn posix_dirname(p: &str) -> &str {
    match p.rsplit_once('/') {
        Some((dir, _)) => dir,
        None => "",
    }
}

fn posix_normalize(raw: &str) -> String {
    let mut stack: VecDeque<&str> = VecDeque::new();
    for seg in raw.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                stack.pop_back();
            }
            other => stack.push_back(other),
        }
    }
    stack.into_iter().collect::<Vec<_>>().join("/")
}

pub fn resolve_import(
    importer: &str,
    source: &str,
    known_paths: &HashSet<String>,
) -> Option<String> {
    let is_py = importer.ends_with(".py") || importer.ends_with(".pyi") || importer.ends_with(".pyw");
    let base = if source.starts_with('.') && is_py {
        let dots = source.chars().take_while(|&c| c == '.').count();
        let module_name = source[dots..].replace('.', "/");
        let mut dir = posix_dirname(importer).to_string();
        for _ in 1..dots {
            dir = posix_dirname(&dir).to_string();
        }
        let joined = if dir.is_empty() {
            module_name
        } else if module_name.is_empty() {
            dir
        } else {
            format!("{}/{}", dir, module_name)
        };
        posix_normalize(&joined)
    } else if source.starts_with('.') {
        let dir = posix_dirname(importer);
        let joined = if dir.is_empty() {
            source.to_string()
        } else {
            format!("{}/{}", dir, source)
        };
        posix_normalize(&joined)
    } else if let Some(rest) = source.strip_prefix("@/") {
        rest.to_string()
    } else if is_py {
        source.replace('.', "/")
    } else {
        return None;
    };

    let python_base = base.replace('.', "/");
    let without_js_ext = [
        ".mjs", ".cjs", ".js", ".jsx", ".MJS", ".CJS", ".JS", ".JSX",
    ]
    .iter()
    .find_map(|ext| base.strip_suffix(ext))
    .unwrap_or(&base);

    let mut candidates = Vec::with_capacity(32);
    candidates.push(base.clone());
    candidates.push(python_base.clone());
    for ext in [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".py"] {
        candidates.push(format!("{}{}", base, ext));
        candidates.push(format!("{}{}", without_js_ext, ext));
        candidates.push(format!("{}/index{}", base, ext));
        candidates.push(format!("{}{}", python_base, ext));
    }
    candidates.push(format!("{}/__init__.py", python_base));

    candidates.into_iter().find(|cand| known_paths.contains(cand))
}
