//! 笔记库：一个文件夹里的 Markdown 就是全部笔记。
//!
//! 正文仍是文件本身（Model B）。标签和星标写在旁边的 `notes-meta.json`，
//! 不改用户的源码字节；某篇没有 meta 条目时，只读回退到文首 front matter 的 tags。

use std::collections::BTreeMap;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

use super::atomic::atomic_write;
use super::files::canonical_key;
use super::settings::settings_path;

const MAX_NOTES: usize = 2000;
const PREVIEW_BYTES: usize = 16 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, Default, PartialEq)]
struct NoteMeta {
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    starred: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct NoteCard {
    pub path: String,
    pub title: String,
    pub preview: String,
    pub modified_ms: u64,
    pub tags: Vec<String>,
    pub starred: bool,
}

#[cfg(test)]
thread_local! {
    /// 测试时把 notes-meta 指到临时文件，避免列目录/清理时碰到用户真实的索引。
    static TEST_META_PATH: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

fn meta_path() -> PathBuf {
    #[cfg(test)]
    if let Some(path) = TEST_META_PATH.with(|slot| slot.borrow().clone()) {
        return path;
    }
    settings_path()
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("notes-meta.json")
}

#[cfg(test)]
fn use_test_meta(tag: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("md_notes_meta_{tag}_{}.json", std::process::id()));
    let _ = std::fs::remove_file(&path);
    TEST_META_PATH.with(|slot| *slot.borrow_mut() = Some(path.clone()));
    path
}

fn load_meta_at(path: &Path) -> BTreeMap<String, NoteMeta> {
    let raw = std::fs::read_to_string(path).unwrap_or_default();
    serde_json::from_str(&raw).unwrap_or_default()
}

fn load_meta() -> BTreeMap<String, NoteMeta> {
    load_meta_at(&meta_path())
}

fn save_meta_at(path: &Path, meta: &BTreeMap<String, NoteMeta>) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("不能写笔记索引：{e}"))?;
    }
    let json = serde_json::to_string_pretty(meta).map_err(|e| e.to_string())?;
    atomic_write(path, json.as_bytes())
}

fn save_meta(meta: &BTreeMap<String, NoteMeta>) -> Result<(), String> {
    save_meta_at(&meta_path(), meta)
}

fn under_root(root: &str, path: &str) -> bool {
    let root = root.replace('\\', "/").trim_end_matches('/').to_ascii_lowercase();
    let path = path.replace('\\', "/").to_ascii_lowercase();
    path == root || path.starts_with(&(root.clone() + "/"))
}

/// 清掉不在 `root` 下或文件已经不存在的索引条目（纯函数，方便测试）。
fn prune_meta(
    meta: BTreeMap<String, NoteMeta>,
    root: &str,
    mut exists: impl FnMut(&str) -> bool,
) -> BTreeMap<String, NoteMeta> {
    meta.into_iter()
        .filter(|(key, _)| under_root(root, key) && exists(key))
        .collect()
}

/// 把 `old` 的标签/星标迁到 `new`；`new` 已有条目时保留目标条目并合并来源。
fn rename_key_in(meta: &mut BTreeMap<String, NoteMeta>, old: &str, new: &str) -> bool {
    if old == new {
        return false;
    }
    let Some(src) = meta.remove(old) else {
        return false;
    };
    match meta.get_mut(new) {
        Some(dst) => {
            let mut tags = dst.tags.clone();
            tags.extend(src.tags);
            dst.tags = normalize_tags(&tags);
            dst.starred |= src.starred;
        }
        None => {
            meta.insert(new.to_string(), src);
        }
    }
    true
}

/// 另存为：新路径复制旧文件的标签/星标；新路径原有的旧条目被这份副本覆盖。
fn copy_key_in(meta: &mut BTreeMap<String, NoteMeta>, old: &str, new: &str) -> bool {
    if old == new {
        return false;
    }
    // 未保存过的新文档没有旧路径也没有标签；另存为到有残留条目的路径时清掉残留。
    let src = if old.is_empty() { None } else { meta.get(old).cloned() };
    if src.is_none() && !meta.contains_key(new) {
        return false;
    }
    match src {
        Some(m) => {
            meta.insert(new.to_string(), m);
        }
        None => {
            meta.remove(new);
        }
    }
    true
}

/// 重命名后同步迁移 notes-meta 的键（保留标签与星标）。
pub fn rename_path_key(old: &str, new: &str) -> Result<(), String> {
    rename_path_key_at(&meta_path(), old, new)
}

fn rename_path_key_at(path: &Path, old: &str, new: &str) -> Result<(), String> {
    if old == new {
        return Ok(());
    }
    let mut meta = load_meta_at(path);
    if rename_key_in(&mut meta, old, new) {
        save_meta_at(path, &meta)?;
    }
    Ok(())
}

/// 另存为后把旧路径的标签/星标复制到新路径（旧文件与旧条目保留原样）。
pub fn copy_path_key(old: &str, new: &str) -> Result<(), String> {
    copy_path_key_at(&meta_path(), old, new)
}

fn copy_path_key_at(path: &Path, old: &str, new: &str) -> Result<(), String> {
    if old == new {
        return Ok(());
    }
    let mut meta = load_meta_at(path);
    if copy_key_in(&mut meta, old, new) {
        save_meta_at(path, &meta)?;
    }
    Ok(())
}

/// 扫描结果：书架卡片 + 是否因 2000 篇上限截断 + 所有发现的 Markdown 数 + 跳过的目录。
#[derive(Clone, Debug, Default, Serialize)]
pub struct NoteScan {
    pub notes: Vec<NoteCard>,
    pub truncated: bool,
    pub total_markdown: usize,
    pub skipped_dirs: Vec<String>,
}

/// 扫描笔记目录。只读每个文件开头，用来取标题和摘要。
///
/// 同时清理 notes-meta 里不在当前库或文件已不存在的无主条目（删除/移出库/换库/改名后
/// 旧条目会残留，同名新文件会继承旧星标标签）。清理落盘失败不影响列表。
pub fn scan(root: &str) -> Result<NoteScan, String> {
    scan_with_limit(root, true, MAX_NOTES)
}

/// 扫描任意文件夹（打开笔记库外文档时的书架）：只读，不清理 notes-meta。
///
/// 这个目录可能只是临时查看的普通文件夹，按它清理会把真正笔记库的标签/星标删光。
pub fn scan_folder(root: &str) -> Result<NoteScan, String> {
    scan_with_limit(root, false, MAX_NOTES)
}

/// 只要卡片；`find_backlinks` 等老调用继续用它。
pub fn list(root: &str) -> Result<Vec<NoteCard>, String> {
    scan(root).map(|s| s.notes)
}

/// 只要卡片；库外文件夹不清理 notes-meta。
pub fn list_folder(root: &str) -> Result<Vec<NoteCard>, String> {
    scan_folder(root).map(|s| s.notes)
}

fn scan_with_limit(root: &str, prune: bool, limit: usize) -> Result<NoteScan, String> {
    let root_key = canonical_key(root)?;
    let root_path = PathBuf::from(&root_key);
    if !root_path.is_dir() {
        return Err("笔记目录不存在".to_string());
    }
    let raw_meta = load_meta();
    let meta = if prune {
        let raw_count = raw_meta.len();
        let pruned = prune_meta(raw_meta, &root_key, keep_meta_for);
        if pruned.len() != raw_count {
            // 清理无主条目只是顺手维护，写不进去不能拖垮书架列表。
            let _ = save_meta(&pruned);
        }
        pruned
    } else {
        raw_meta
    };
    let mut done = NoteScan::default();
    walk(&root_path, &root_key, &meta, limit, &mut done);
    done.notes.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms).then(a.title.cmp(&b.title)));
    done.skipped_dirs.sort();
    Ok(done)
}

/// 无主条目才清理；权限等“读不到但文件可能还在”的错误保守保留，别把标签星标清掉。
fn keep_meta_for(key: &str) -> bool {
    match std::fs::metadata(key) {
        Ok(m) => m.is_file(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

fn walk(
    dir: &Path,
    root_key: &str,
    meta: &BTreeMap<String, NoteMeta>,
    limit: usize,
    out: &mut NoteScan,
) {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => {
            let rel = dir.strip_prefix(Path::new(root_key)).unwrap_or(dir);
            let label = if rel.as_os_str().is_empty() {
                dir.to_string_lossy().into_owned()
            } else {
                rel.to_string_lossy().replace('\\', "/")
            };
            out.skipped_dirs.push(label);
            return;
        }
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        let path = entry.path();
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            if name.ends_with(".assets") {
                continue;
            }
            walk(&path, root_key, meta, limit, out);
            continue;
        }
        if !kind.is_file() {
            continue;
        }
        let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
        if !matches!(ext.to_ascii_lowercase().as_str(), "md" | "markdown" | "mdown") {
            continue;
        }
        let Some(path_str) = path.to_str() else { continue };
        let Ok(key) = canonical_key(path_str) else { continue };
        if !under_root(root_key, &key) {
            continue;
        }
        out.total_markdown += 1;
        if out.notes.len() >= limit {
            out.truncated = true;
            continue;
        }
        out.notes.push(card(&path, &key, meta.get(&key)));
    }
}

fn card(path: &Path, key: &str, meta: Option<&NoteMeta>) -> NoteCard {
    let modified_ms = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let head = read_head(path);
    let file_name = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "未命名".to_string());
    let (title, preview) = title_preview(&head, &file_name);
    // notes-meta 有条目（哪怕 tags 是显式的 []）就是本机真源；没有条目才只读回退到文件 front matter。
    let (tags, starred) = match meta {
        Some(m) => (normalize_tags(&m.tags), m.starred),
        None => (front_matter_tags(&head).unwrap_or_default(), false),
    };
    NoteCard {
        path: key.to_string(),
        title,
        preview,
        modified_ms,
        tags,
        starred,
    }
}

fn read_head(path: &Path) -> String {
    let Ok(mut f) = File::open(path) else {
        return String::new();
    };
    let mut buf = vec![0u8; PREVIEW_BYTES];
    let n = f.read(&mut buf).unwrap_or(0);
    String::from_utf8_lossy(&buf[..n]).into_owned()
}

fn title_preview(text: &str, file_name: &str) -> (String, String) {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut title = String::new();
    let mut preview = String::new();
    for line in text.lines().take(80) {
        let t = line.trim();
        if t.is_empty() || t.starts_with("```") || t.starts_with("---") {
            continue;
        }
        if title.is_empty() {
            if let Some(rest) = t.strip_prefix('#') {
                let rest = rest.trim_start_matches('#').trim();
                if !rest.is_empty() {
                    title = clip(rest, 80);
                    continue;
                }
            }
        }
        if preview.is_empty() && !t.starts_with('#') && !t.starts_with("![") {
            preview = clip(t, 96);
        }
        if !title.is_empty() && !preview.is_empty() {
            break;
        }
    }
    if title.is_empty() {
        title = file_name.to_string();
    }
    (title, preview)
}

fn clip(s: &str, max: usize) -> String {
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i >= max {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for tag in tags {
        let tag = tag.trim().trim_start_matches('#').trim();
        if tag.is_empty() || tag.chars().count() > 24 {
            continue;
        }
        if out.iter().any(|t: &String| t.eq_ignore_ascii_case(tag)) {
            continue;
        }
        out.push(tag.to_string());
        if out.len() >= 12 {
            break;
        }
    }
    out
}

/// 从 Markdown 文首 YAML front matter 读 `tags`（只读，不写文件）。
///
/// 仅认首行 `---` 且后面有闭合 `---`/`...` 的块；没有 `tags` 键返回 None。
/// 支持块列表与行内数组，去掉 YAML 双/单引号和常见转义；坏输入返回 None 或尽力解析。
pub fn front_matter_tags(text: &str) -> Option<Vec<String>> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l));
    if lines.next()?.trim_end() != "---" {
        return None;
    }
    let mut body = Vec::new();
    let mut closed = false;
    for line in lines {
        let t = line.trim_end();
        if t == "---" || t == "..." {
            closed = true;
            break;
        }
        body.push(line);
    }
    if !closed {
        return None;
    }
    let mut i = 0;
    while i < body.len() {
        let line = body[i];
        i += 1;
        if line.starts_with([' ', '\t']) || line.trim_start().starts_with('-') {
            continue;
        }
        let Some((key, rest)) = line.split_once(':') else { continue };
        if !key.trim_end().eq_ignore_ascii_case("tags") {
            continue;
        }
        let rest = strip_yaml_comment(rest.trim()).trim();
        if let Some(after_open) = rest.strip_prefix('[') {
            let inner = flow_array_inner(after_open)?;
            let tags: Vec<String> = split_flow_items(inner)
                .into_iter()
                .map(|item| unquote_yaml(strip_yaml_comment(item).trim()))
                .filter(|t| !t.is_empty())
                .collect();
            return Some(normalize_tags(&tags));
        }
        if rest.is_empty() {
            let mut tags = Vec::new();
            while i < body.len() {
                let item_line = body[i];
                let t = item_line.trim();
                if t.is_empty() || t.starts_with('#') {
                    i += 1;
                    continue;
                }
                if !item_line.starts_with([' ', '\t']) && !t.starts_with('-') {
                    break;
                }
                let Some(item) = t.strip_prefix('-') else { break };
                let item = unquote_yaml(strip_yaml_comment(item).trim());
                if !item.is_empty() {
                    tags.push(item);
                }
                i += 1;
            }
            return Some(normalize_tags(&tags));
        }
        let tag = unquote_yaml(strip_yaml_comment(rest).trim());
        let tags = if tag.is_empty() { Vec::new() } else { vec![tag] };
        return Some(normalize_tags(&tags));
    }
    None
}

/// 去掉 YAML 行尾注释：`#` 在行首或前面是空白、且不在引号里才算。
fn strip_yaml_comment(s: &str) -> &str {
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut prev_ws = true;
    let mut iter = s.char_indices().peekable();
    while let Some((i, ch)) = iter.next() {
        if escaped {
            escaped = false;
            prev_ws = false;
            continue;
        }
        match quote {
            Some('"') if ch == '\\' => escaped = true,
            Some('"') if ch == '"' => quote = None,
            Some('\'') if ch == '\'' => {
                if matches!(iter.peek(), Some((_, '\''))) {
                    iter.next();
                } else {
                    quote = None;
                }
            }
            Some(_) => {}
            None => match ch {
                '"' | '\'' => quote = Some(ch),
                '#' if prev_ws => return &s[..i],
                _ => {}
            },
        }
        prev_ws = ch.is_whitespace();
    }
    s
}

/// `s` 是 `[` 后面的部分；找到配对的 `]` 返回里面的内容（引号里的 `]` 不算）。
fn flow_array_inner(s: &str) -> Option<&str> {
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut iter = s.char_indices().peekable();
    while let Some((i, ch)) = iter.next() {
        if escaped {
            escaped = false;
            continue;
        }
        match quote {
            Some('"') if ch == '\\' => escaped = true,
            Some('"') if ch == '"' => quote = None,
            Some('\'') if ch == '\'' => {
                if matches!(iter.peek(), Some((_, '\''))) {
                    iter.next();
                } else {
                    quote = None;
                }
            }
            Some(_) => {}
            None => match ch {
                '"' | '\'' => quote = Some(ch),
                '[' => return None,
                ']' => return Some(&s[..i]),
                _ => {}
            },
        }
    }
    None
}

/// 按逗号切行内数组，引号与转义里的逗号不切。
fn split_flow_items(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut iter = s.char_indices().peekable();
    while let Some((i, ch)) = iter.next() {
        if escaped {
            escaped = false;
            continue;
        }
        match quote {
            Some('"') if ch == '\\' => escaped = true,
            Some('"') if ch == '"' => quote = None,
            Some('\'') if ch == '\'' => {
                if matches!(iter.peek(), Some((_, '\''))) {
                    iter.next();
                } else {
                    quote = None;
                }
            }
            Some(_) => {}
            None => match ch {
                '"' | '\'' => quote = Some(ch),
                ',' => {
                    out.push(&s[start..i]);
                    start = i + 1;
                }
                _ => {}
            },
        }
    }
    out.push(&s[start..]);
    out
}

/// 去掉 YAML 标量两端引号；双引号处理 `\"`/`\\`/`\n`/`\t`/`\r`，单引号处理 `''`。
fn unquote_yaml(s: &str) -> String {
    let s = s.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        let mut out = String::new();
        let mut chars = s[1..s.len() - 1].chars();
        while let Some(c) = chars.next() {
            if c != '\\' {
                out.push(c);
                continue;
            }
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('r') => out.push('\r'),
                Some(other) => out.push(other),
                None => out.push('\\'),
            }
        }
        return out;
    }
    if s.len() >= 2 && s.starts_with('\'') && s.ends_with('\'') {
        return s[1..s.len() - 1].replace("''", "'");
    }
    s.to_string()
}

pub fn set_meta(root: &str, path: &str, tags: Vec<String>, starred: bool) -> Result<NoteCard, String> {
    let root_key = canonical_key(root)?;
    let key = canonical_key(path)?;
    if !under_root(&root_key, &key) {
        return Err("这个文件不在笔记目录里".to_string());
    }
    let mut all = load_meta();
    let tags = normalize_tags(&tags);
    // 空标签也保留条目：meta 优先于文件 front matter，删光标签后不能回退读出旧文件标签。
    all.insert(
        key.clone(),
        NoteMeta {
            tags: tags.clone(),
            starred,
        },
    );
    save_meta(&all)?;
    Ok(card(Path::new(&key), &key, all.get(&key)))
}

#[derive(Clone, Debug, Serialize)]
pub struct BacklinkHit {
    pub path: String,
    pub title: String,
    pub excerpt: String,
    pub line: u32,
}

/// 取不超过 `max_bytes` 的最长前缀，且落点一定在 UTF-8 字符边界上。
///
/// 超长中文/emoji 笔记按字节硬切会 panic；这里回退到前一个字符边界。
fn utf8_prefix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// 扫描笔记库：谁用 Markdown 链接或 `[[wikilink]]` 链到了 `target`。
pub fn find_backlinks(root: &str, target: &str) -> Result<Vec<BacklinkHit>, String> {
    let root_key = canonical_key(root)?;
    let target_key = canonical_key(target).unwrap_or_else(|_| target.replace('\\', "/"));
    let target_name = Path::new(&target_key)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    let target_stem = Path::new(&target_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    if target_stem.is_empty() {
        return Ok(vec![]);
    }
    let notes = list(root)?;
    let mut out = Vec::new();
    for note in notes {
        if note.path.eq_ignore_ascii_case(&target_key) {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&note.path) else {
            continue;
        };
        // 大文件只扫前 256KB，够找链接；按字符边界截断，中文/emoji 长文不能切半。
        let text = utf8_prefix(&raw, 256 * 1024);
        let needles = [
            target_name.as_str(),
            target_stem.as_str(),
            note_title_needle(&note.title, &target_stem),
        ];
        let mut from_file = 0u32;
        for (i, line) in text.lines().enumerate() {
            if !line_links_to_file(line, &needles, &target_key, &root_key, &note.path) {
                continue;
            }
            out.push(BacklinkHit {
                path: note.path.clone(),
                title: note.title.clone(),
                excerpt: collapse_ws(line),
                line: (i + 1) as u32,
            });
            from_file += 1;
            if out.len() >= 200 {
                return Ok(out);
            }
            if from_file >= 3 {
                break; // 每个源文件最多三条摘录
            }
        }
    }
    Ok(out)
}

fn note_title_needle<'a>(title: &'a str, stem: &'a str) -> &'a str {
    if title.is_empty() {
        stem
    } else {
        title
    }
}

fn line_links_to_file(
    line: &str,
    needles: &[&str],
    target_key: &str,
    root_key: &str,
    from_file: &str,
) -> bool {
    let lower = line.to_ascii_lowercase();
    for needle in needles {
        if needle.is_empty() {
            continue;
        }
        let n = needle.to_ascii_lowercase();
        if lower.contains(&format!("[[{n}]]"))
            || lower.contains(&format!("[[{n}|"))
            || lower.contains(&format!("[[{n}#"))
        {
            return true;
        }
    }
    if let Some(start) = line.find("](") {
        if let Some(end) = line[start + 2..].find(')') {
            let url = &line[start + 2..start + 2 + end];
            let url_l = url.to_ascii_lowercase();
            for needle in needles {
                let n = needle.to_ascii_lowercase();
                if !n.is_empty() && url_l.contains(&n) {
                    return true;
                }
            }
            if let Ok(abs) = resolve_link(root_key, from_file, url) {
                return abs.eq_ignore_ascii_case(target_key);
            }
        }
    }
    false
}

fn resolve_link(root_key: &str, from_file: &str, url: &str) -> Result<String, String> {
    let url = url.trim();
    if url.starts_with("http:") || url.starts_with("https:") || url.starts_with('#') {
        return Err("skip".into());
    }
    let path = if Path::new(url).is_absolute() {
        PathBuf::from(url)
    } else {
        let base = Path::new(from_file)
            .parent()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(root_key));
        base.join(url)
    };
    canonical_key(path.to_str().unwrap_or(""))
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 在笔记目录里新建一篇空 Markdown，名字不和现有文件撞。
pub fn create(root: &str) -> Result<String, String> {
    let root_key = canonical_key(root)?;
    let dir = PathBuf::from(&root_key);
    if !dir.is_dir() {
        return Err("笔记目录不存在".to_string());
    }
    for n in 0..100 {
        let name = if n == 0 {
            "未命名.md".to_string()
        } else {
            format!("未命名-{n}.md")
        };
        let path = dir.join(&name);
        if path.exists() {
            continue;
        }
        atomic_write(&path, b"")?;
        return canonical_key(path.to_str().unwrap_or(""));
    }
    Err("笔记目录里未命名文件太多了".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 标题取第一行标题_摘要跳过空行() {
        let (title, preview) = title_preview("# 技术栈\n\nReact 与 Vite\n", "x");
        assert_eq!(title, "技术栈");
        assert_eq!(preview, "React 与 Vite");
        let (bom_title, bom_preview) = title_preview("\u{feff}# 周记\n\n只有正文，没有标签。\n", "plain");
        assert_eq!(bom_title, "周记");
        assert_eq!(bom_preview, "只有正文，没有标签。");
    }

    #[test]
    fn 没有标题就用文件名() {
        let (title, preview) = title_preview("只有正文\n", "周记");
        assert_eq!(title, "周记");
        assert_eq!(preview, "只有正文");
    }

    #[test]
    fn 标签去重并去掉井号() {
        let tags = normalize_tags(&[" #工作 ".into(), "工作".into(), "".into(), "AI".into()]);
        assert_eq!(tags, vec!["工作".to_string(), "AI".to_string()]);
    }

    #[test]
    fn 扫描只看见笔记目录里面的文件() {
        let meta_file = use_test_meta("scan");
        let d = std::env::temp_dir().join(format!("md_notes_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("sub")).unwrap();
        std::fs::write(d.join("a.md"), "# 甲\n\n第一篇\n").unwrap();
        std::fs::write(d.join("sub").join("b.md"), "没有标题的正文\n").unwrap();
        std::fs::write(d.join("skip.txt"), "no").unwrap();
        let cards = list(d.to_str().unwrap()).unwrap();
        assert_eq!(cards.len(), 2);
        assert!(cards.iter().any(|c| c.title == "甲"));
        assert!(cards.iter().any(|c| c.preview.contains("没有标题")));
        let outside = std::env::temp_dir().join(format!("md_notes_out_{}", std::process::id()));
        std::fs::write(&outside, "# 外面\n").unwrap();
        let err = set_meta(d.to_str().unwrap(), outside.to_str().unwrap(), vec![], true);
        assert!(err.is_err());
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_file(&meta_file);
    }

    #[test]
    fn 反向链接能扫到wikilink与markdown链接() {
        let meta_file = use_test_meta("backlinks");
        let d = std::env::temp_dir().join(format!("md_backlinks_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let target = d.join("染色加工.md");
        let hub = d.join("枢纽.md");
        let hub2 = d.join("补充.md");
        std::fs::write(&target, "# 染色加工\n\n正文\n").unwrap();
        std::fs::write(&hub, "# 枢纽\n\n见 [[染色加工]] 与 [染色加工](染色加工.md)\n").unwrap();
        std::fs::write(&hub2, "再次 [[染色加工|染整]]\n").unwrap();
        let hits = find_backlinks(d.to_str().unwrap(), target.to_str().unwrap()).unwrap();
        assert!(hits.len() >= 2, "hits={hits:?}");
        assert!(hits.iter().any(|h| h.path.contains("枢纽")));
        assert!(hits.iter().any(|h| h.excerpt.contains("染色加工") || h.excerpt.contains("染整")));
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_file(&meta_file);
    }

    #[test]
    fn 反链扫描超长中文笔记在字符边界截断() {
        let meta_file = use_test_meta("backlinks_long");
        let d = std::env::temp_dir().join(format!("md_backlinks_long_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let target = d.join("目标.md");
        std::fs::write(&target, "# 目标\n\n正文\n").unwrap();
        let mut long = String::from("# 长文\n\n第一行 [[目标]]a\n");
        long.push_str(&"中".repeat(88_000));
        long.push_str("\n\n末尾 [[目标]]\n");
        assert!(long.len() > 256 * 1024 + 100, "测试文本应超过 256KiB");
        assert!(
            !long.is_char_boundary(256 * 1024),
            "截断点必须落在中文字符中间，才能复现原 panic"
        );
        let src = d.join("长文.md");
        std::fs::write(&src, &long).unwrap();

        let hits = find_backlinks(d.to_str().unwrap(), target.to_str().unwrap()).unwrap();
        let from_long: Vec<_> = hits.iter().filter(|h| h.path.ends_with("长文.md")).collect();
        assert_eq!(from_long.len(), 1, "只应扫到截断前那一条链接且不 panic：{from_long:?}");
        assert_eq!(from_long[0].line, 3, "截断不应改变截断前的行号");
        assert!(from_long[0].excerpt.contains("[[目标]]"));
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_file(&meta_file);
    }

    #[test]
    fn utf8前缀不切坏多字节字符() {
        // 270000 字节纯中文：上限 262144 落在某个字的中间，应回退到 262143。
        let zh = "中".repeat(90_000);
        let cut = utf8_prefix(&zh, 256 * 1024);
        assert_eq!(cut.len(), 262_143);
        assert!(cut.len() <= 256 * 1024);
        assert!(cut.chars().all(|c| c == '中'));

        // 刚好落在字符边界、小串、上限为 0 都安全。
        let exact = format!("aaa{}", "中");
        assert_eq!(utf8_prefix(&exact, 3), "aaa");
        assert_eq!(utf8_prefix(&exact, 4), "aaa");
        assert_eq!(utf8_prefix(&exact, exact.len()), exact);
        assert_eq!(utf8_prefix("短文本", 100), "短文本");
        assert_eq!(utf8_prefix("abc", 0), "");
        assert_eq!(utf8_prefix("a中", 2), "a");
        assert_eq!(utf8_prefix("😀x", 3), "");
        assert_eq!(utf8_prefix("😀x", 4), "😀");
    }

    fn note_meta(tags: &[&str], starred: bool) -> NoteMeta {
        NoteMeta {
            tags: tags.iter().map(|t| t.to_string()).collect(),
            starred,
        }
    }

    #[test]
    fn prune_meta_只保留root内仍存在的条目() {
        let mut meta = BTreeMap::new();
        meta.insert("/lib/a.md".into(), note_meta(&["工作"], true));
        meta.insert("/lib/gone.md".into(), note_meta(&["旧"], true));
        meta.insert("/other/b.md".into(), note_meta(&["别库"], true));
        meta.insert("/library/c.md".into(), note_meta(&["前缀相似"], true));

        let kept = prune_meta(meta, "/lib", |key| key != "/lib/gone.md");
        assert_eq!(kept.keys().collect::<Vec<_>>(), vec!["/lib/a.md"]);
        assert_eq!(kept["/lib/a.md"], note_meta(&["工作"], true), "存活条目的标签星标不能改");

        // 文件还在但已不在当前库（换库/移出库）→ 删除；大小写不同的 root 仍算库内。
        let mut meta = BTreeMap::new();
        meta.insert("/lib/a.md".into(), note_meta(&["工作"], true));
        let kept = prune_meta(meta, "/LIB", |_| true);
        assert_eq!(kept.len(), 1);
        assert!(kept.contains_key("/lib/a.md"));
    }

    #[test]
    fn 重命名迁移_meta_合并目标并保留旧标签星标() {
        let mut meta = BTreeMap::new();
        meta.insert("/lib/old.md".into(), note_meta(&["旧稿", "共同"], true));
        meta.insert("/lib/target.md".into(), note_meta(&["目标", "共同"], false));

        assert!(rename_key_in(&mut meta, "/lib/old.md", "/lib/other.md"));
        assert!(!meta.contains_key("/lib/old.md"));
        assert_eq!(meta["/lib/other.md"], note_meta(&["旧稿", "共同"], true));

        assert!(rename_key_in(&mut meta, "/lib/other.md", "/lib/target.md"));
        assert!(!meta.contains_key("/lib/other.md"));
        assert_eq!(meta["/lib/target.md"], note_meta(&["目标", "共同", "旧稿"], true));

        assert!(!rename_key_in(&mut meta, "/lib/missing.md", "/lib/new.md"));
        assert!(!meta.contains_key("/lib/new.md"));
        assert!(!rename_key_in(&mut meta, "/lib/target.md", "/lib/target.md"));
    }

    #[test]
    fn 另存为复制_meta_覆盖新路径旧条目且旧文件不变() {
        let mut meta = BTreeMap::new();
        meta.insert("/lib/old.md".into(), note_meta(&["来源"], true));
        meta.insert("/lib/existing.md".into(), note_meta(&["旧目标"], false));

        assert!(copy_key_in(&mut meta, "/lib/old.md", "/lib/new.md"));
        assert_eq!(meta["/lib/new.md"], note_meta(&["来源"], true));
        assert_eq!(meta["/lib/old.md"], note_meta(&["来源"], true), "旧路径条目应保留");

        assert!(copy_key_in(&mut meta, "/lib/old.md", "/lib/existing.md"));
        assert_eq!(meta["/lib/existing.md"], note_meta(&["来源"], true), "新路径应被副本覆盖");

        // 来源没有标签星标时，新路径不能继承之前残留的旧条目。
        assert!(copy_key_in(&mut meta, "/lib/plain.md", "/lib/existing.md"));
        assert!(!meta.contains_key("/lib/existing.md"));
        assert!(!copy_key_in(&mut meta, "/lib/old.md", "/lib/old.md"));
    }

    #[test]
    fn notes_meta_状态文件迁移与复制() {
        let d = std::env::temp_dir().join(format!("md_notes_meta_at_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let file = use_test_meta("migrate");
        let mut meta = BTreeMap::new();
        meta.insert("/lib/old.md".into(), note_meta(&["标签"], true));
        meta.insert("/lib/keep.md".into(), note_meta(&["保留"], false));
        save_meta_at(&file, &meta).unwrap();

        rename_path_key("/lib/old.md", "/lib/new.md").unwrap();
        let after = load_meta_at(&file);
        assert!(!after.contains_key("/lib/old.md"));
        assert_eq!(after["/lib/new.md"], note_meta(&["标签"], true));
        assert_eq!(after["/lib/keep.md"], note_meta(&["保留"], false));

        copy_path_key("/lib/new.md", "/lib/copy.md").unwrap();
        let after = load_meta_at(&file);
        assert_eq!(after["/lib/copy.md"], note_meta(&["标签"], true));
        assert_eq!(after["/lib/new.md"], note_meta(&["标签"], true));

        let missing = use_test_meta("missing");
        rename_path_key_at(&missing, "/lib/a.md", "/lib/b.md").unwrap();
        assert!(!missing.exists(), "没有索引文件时不应凭空创建");
        let _ = std::fs::remove_file(&file);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn list_清理无主meta并落盘_列库外文件夹不动meta() {
        let meta_file = use_test_meta("list_prune");
        let d = std::env::temp_dir().join(format!("md_notes_list_prune_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("a.md"), "# 甲\n").unwrap();
        let root_key = canonical_key(d.to_str().unwrap()).unwrap();
        let live = format!("{root_key}/a.md");
        let gone = format!("{root_key}/gone.md");
        let mut meta = BTreeMap::new();
        meta.insert(live.clone(), note_meta(&["保留"], true));
        meta.insert(gone.clone(), note_meta(&["无主"], true));
        meta.insert("/other/b.md".into(), note_meta(&["别库"], true));
        save_meta_at(&meta_file, &meta).unwrap();

        let cards = list(d.to_str().unwrap()).unwrap();
        assert_eq!(cards.len(), 1);
        let after = load_meta_at(&meta_file);
        assert_eq!(after.len(), 1, "应清掉文件不存在和不在 root 下的条目：{after:?}");
        assert_eq!(after[&live], note_meta(&["保留"], true));
        assert!(!after.contains_key(&gone));

        // 打开库外普通文件夹时调用 list_folder：不能按该文件夹清理真正笔记库的索引。
        let other_dir = std::env::temp_dir().join(format!("md_notes_outside_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&other_dir);
        std::fs::create_dir_all(&other_dir).unwrap();
        std::fs::write(other_dir.join("x.md"), "# 外\n").unwrap();
        let cards = list_folder(other_dir.to_str().unwrap()).unwrap();
        assert_eq!(cards.len(), 1);
        assert_eq!(load_meta_at(&meta_file), after, "列库外文件夹把笔记库 meta 清了");
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_dir_all(&other_dir);
        let _ = std::fs::remove_file(&meta_file);
    }

    fn card_for<'a>(cards: &'a [NoteCard], path: &str) -> &'a NoteCard {
        cards
            .iter()
            .find(|c| c.path == path)
            .unwrap_or_else(|| panic!("找不到卡片：{path}"))
    }

    #[test]
    fn front_matter_解析块列表与行内数组() {
        let block = "---\ntitle: 周记\ntags:\n  - 工作\n  - \"a: b\"\n---\n\n# 正文\n";
        assert_eq!(
            front_matter_tags(block),
            Some(vec!["工作".to_string(), "a: b".to_string()])
        );
        let inline = "---\nTags: [工作, \"a, b\", 'c: d', \"x]y\", , \"q # r\"] # 注释\n---\n";
        assert_eq!(
            front_matter_tags(inline),
            Some(vec![
                "工作".to_string(),
                "a, b".to_string(),
                "c: d".to_string(),
                "x]y".to_string(),
                "q # r".to_string()
            ])
        );
        assert_eq!(
            front_matter_tags("---\ntags: 单标签\n...\n正文\n"),
            Some(vec!["单标签".to_string()])
        );
    }

    #[test]
    fn front_matter_引号转义注释空项与清洗() {
        let text = "---\ntags:\n  - \"a\\\"b\"\n  - \"c\\\\d\"\n  - 'it''s'\n  - \n  - # 注释\n  - \"x\" # 行尾\n---\n";
        assert_eq!(
            front_matter_tags(text),
            Some(vec![
                "a\"b".to_string(),
                "c\\d".to_string(),
                "it's".to_string(),
                "x".to_string()
            ])
        );
        assert_eq!(front_matter_tags("---\ntags: []\n---\n"), Some(vec![]));
        assert_eq!(front_matter_tags("---\ntags: [ ] # 空\n---\n"), Some(vec![]));
        assert_eq!(front_matter_tags("---\ntags:\n---\n"), Some(vec![]));

        // 清洗：去 # 前缀、ASCII 忽略大小写去重、超 24 字丢弃、最多 12 个。
        let long = "长".repeat(25);
        let many = format!(
            "---\ntags: [#工作, 工作, WORK, work, \"{long}\", {}]\n---\n",
            (1..14).map(|n| format!("t{n}")).collect::<Vec<_>>().join(", ")
        );
        assert_eq!(
            front_matter_tags(&many),
            Some(vec![
                "工作".to_string(),
                "WORK".to_string(),
                "t1".to_string(),
                "t2".to_string(),
                "t3".to_string(),
                "t4".to_string(),
                "t5".to_string(),
                "t6".to_string(),
                "t7".to_string(),
                "t8".to_string(),
                "t9".to_string(),
                "t10".to_string()
            ])
        );
    }

    #[test]
    fn front_matter_边界_crlf_无front_matter_水平线与坏输入() {
        let crlf = "\u{feff}---\r\ntags:\r\n  - 工作\r\n  - \"a: b\"\r\n---\r\n\r\n# 正文\r\n";
        assert_eq!(
            front_matter_tags(crlf),
            Some(vec!["工作".to_string(), "a: b".to_string()])
        );

        // 无 front matter / 正文里的 tags 行不算。
        assert_eq!(front_matter_tags("# 标题\n\n正文\n"), None);
        assert_eq!(front_matter_tags("# 标题\n\ntags: [a]\n"), None);
        // 首行不是 ---：前面有空行或缩进都不算。
        assert_eq!(front_matter_tags("\n---\ntags: [a]\n---\n"), None);
        assert_eq!(front_matter_tags(" ---\ntags: [a]\n---\n"), None);
        // 水平线开头（--- 没有闭合）不能误判；正文中的水平线之后也不算。
        assert_eq!(front_matter_tags("---\n\n正文\n"), None);
        assert_eq!(front_matter_tags("---\n\n正文\n\n---\n\n结尾\n"), None);
        assert_eq!(front_matter_tags("---\ntitle: 无标签\n---\n正文\n"), None);
        assert_eq!(front_matter_tags("---\n---\n正文\n"), None);
        // 缺闭合或坏数组不 panic，返回 None。
        assert_eq!(front_matter_tags("---\ntags: [a]\n正文"), None);
        assert_eq!(front_matter_tags("---\ntags:\n  - a\n"), None);
        assert_eq!(front_matter_tags("---\ntags: [a, b\n---\n正文"), None);
        assert_eq!(front_matter_tags("---\ntags: [\"未闭合]\n---\n"), None);
    }

    #[test]
    fn 标签_meta条目优先_空meta盖住文件_无条目才读front_matter() {
        let meta_file = use_test_meta("fm_card");
        let d = std::env::temp_dir().join(format!("md_notes_fm_card_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let root = d.to_str().unwrap();
        let put = |name: &str, body: &str| -> String {
            let path = d.join(name);
            std::fs::write(&path, body).unwrap();
            canonical_key(path.to_str().unwrap()).unwrap()
        };
        let meta_wins = put("meta.md", "---\ntags: [文件]\n---\n# 甲\n");
        let meta_empty = put("empty.md", "---\ntags: [文件旧]\n---\n# 乙\n");
        let file_only = put("file.md", "---\ntags:\n  - 文件\n---\n# 丙\n");
        let file_empty = put("file_empty.md", "---\ntags: []\n---\n# 丁\n");
        let no_tags_file = put("plain.md", "---\ntitle: 无标签\n---\n# 戊\n");
        let plain_meta = put("plain_meta.md", "---\ntitle: 无标签\n---\n# 己\n");
        let no_meta_plain = put("no_meta_plain.md", "只有正文\n");

        let mut meta = BTreeMap::new();
        meta.insert(meta_wins.clone(), note_meta(&["本机"], true));
        meta.insert(meta_empty.clone(), note_meta(&[], false));
        meta.insert(plain_meta.clone(), note_meta(&["旧meta"], false));
        save_meta_at(&meta_file, &meta).unwrap();

        let cards = list(root).unwrap();
        assert_eq!(
            card_for(&cards, &meta_wins).tags,
            vec!["本机".to_string()],
            "meta 条目优先于文件 front matter"
        );
        assert!(card_for(&cards, &meta_wins).starred, "星标只来自 meta");
        assert!(
            card_for(&cards, &meta_empty).tags.is_empty(),
            "meta 显式空 tags 要盖住文件标签"
        );
        assert!(!card_for(&cards, &meta_empty).starred);
        assert_eq!(
            card_for(&cards, &file_only).tags,
            vec!["文件".to_string()],
            "无 meta 条目才回退文件"
        );
        assert!(!card_for(&cards, &file_only).starred, "文件标签不带星标");
        assert!(card_for(&cards, &file_empty).tags.is_empty(), "文件 tags: [] 也是显式空");
        assert_eq!(
            card_for(&cards, &plain_meta).tags,
            vec!["旧meta".to_string()],
            "非 tags front matter 不挡 meta"
        );
        assert!(card_for(&cards, &no_tags_file).tags.is_empty(), "文件没有 tags 键时不猜");
        assert!(card_for(&cards, &no_meta_plain).tags.is_empty());

        // 删光标签后 set_meta 保留空条目，刷新列表不会再回退读到文件里旧的 front matter 标签。
        let card = set_meta(root, &file_only, vec![], false).unwrap();
        assert!(card.tags.is_empty());
        let after = load_meta_at(&meta_file);
        assert!(after.contains_key(&file_only), "空标签也要留 meta 条目");
        assert!(after[&file_only].tags.is_empty());
        let cards = list(root).unwrap();
        assert!(card_for(&cards, &file_only).tags.is_empty());
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_file(&meta_file);
    }

    #[test]
    fn scan_达上限仍继续计数并标记截断() {
        let meta_file = use_test_meta("scan_limit");
        let d = std::env::temp_dir().join(format!("md_notes_scan_limit_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("sub")).unwrap();
        std::fs::write(d.join("a.md"), "# 甲\n").unwrap();
        std::fs::write(d.join("b.md"), "# 乙\n").unwrap();
        std::fs::write(d.join("sub").join("c.md"), "# 丙\n").unwrap();
        std::fs::write(d.join("skip.txt"), "no").unwrap();
        let root = d.to_str().unwrap();

        let full = scan(root).unwrap();
        assert_eq!(full.notes.len(), 3);
        assert_eq!(full.total_markdown, 3);
        assert!(!full.truncated);
        assert!(full.skipped_dirs.is_empty());

        let cut = scan_with_limit(root, true, 2).unwrap();
        assert!(cut.truncated, "超过 limit 必须标记截断");
        assert_eq!(cut.total_markdown, 3, "截断后其余 md 仍要计数");
        assert_eq!(cut.notes.len(), 2, "卡片数不超过 limit");
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_file(&meta_file);
    }

    #[test]
    fn scan_空目录与不存在目录行为() {
        let meta_file = use_test_meta("scan_empty");
        let d = std::env::temp_dir().join(format!("md_notes_scan_empty_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let s = scan(d.to_str().unwrap()).unwrap();
        assert!(s.notes.is_empty());
        assert_eq!(s.total_markdown, 0);
        assert!(!s.truncated);
        assert!(s.skipped_dirs.is_empty());

        let missing = d.join("不存在");
        assert!(scan(missing.to_str().unwrap()).is_err());
        assert!(scan_folder(missing.to_str().unwrap()).is_err());
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_file(&meta_file);
    }

    #[cfg(unix)]
    #[test]
    fn scan_不可读子目录跳过并记录且不误删meta() {
        use std::os::unix::fs::PermissionsExt;
        let meta_file = use_test_meta("scan_perm");
        let d = std::env::temp_dir().join(format!("md_notes_scan_perm_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("locked")).unwrap();
        std::fs::write(d.join("ok.md"), "# 甲\n").unwrap();
        std::fs::write(d.join("locked").join("hidden.md"), "# 藏\n").unwrap();
        let root = d.to_str().unwrap();
        let locked_key =
            canonical_key(d.join("locked").join("hidden.md").to_str().unwrap()).unwrap();
        let mut meta = BTreeMap::new();
        meta.insert(locked_key.clone(), note_meta(&["保留"], true));
        save_meta_at(&meta_file, &meta).unwrap();

        let locked = d.join("locked");
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        let readable = std::fs::read_dir(&locked).is_ok();
        let result = scan(root);
        let _ = std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755));

        let s = result.unwrap();
        assert_eq!(s.notes.len(), 1, "另一个目录的笔记仍要列出");
        assert_eq!(s.notes[0].title, "甲");
        assert_eq!(s.total_markdown, 1);
        if readable {
            eprintln!("当前环境能读 chmod 000 目录（可能是 root），跳过 skipped_dirs/prune 断言");
        } else {
            assert_eq!(s.skipped_dirs, vec!["locked".to_string()], "skipped_dirs 记相对路径");
            assert!(
                load_meta_at(&meta_file).contains_key(&locked_key),
                "读不到的目录里的 meta 条目不能当无主清理"
            );
        }
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_file(&meta_file);
    }
}
