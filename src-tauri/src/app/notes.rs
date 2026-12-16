//! 笔记库：一个文件夹里的 Markdown 就是全部笔记。
//!
//! 正文仍是文件本身（Model B）。标签和星标写在旁边的 `notes-meta.json`，
//! 不改用户的源码字节。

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

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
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

fn meta_path() -> PathBuf {
    settings_path()
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("notes-meta.json")
}

fn load_meta() -> BTreeMap<String, NoteMeta> {
    let raw = std::fs::read_to_string(meta_path()).unwrap_or_default();
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_meta(meta: &BTreeMap<String, NoteMeta>) -> Result<(), String> {
    let path = meta_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("不能写笔记索引：{e}"))?;
    }
    let json = serde_json::to_string_pretty(meta).map_err(|e| e.to_string())?;
    atomic_write(&path, json.as_bytes())
}

fn under_root(root: &str, path: &str) -> bool {
    let root = root.replace('\\', "/").trim_end_matches('/').to_ascii_lowercase();
    let path = path.replace('\\', "/").to_ascii_lowercase();
    path == root || path.starts_with(&(root.clone() + "/"))
}

/// 扫描笔记目录。只读每个文件开头，用来取标题和摘要。
pub fn list(root: &str) -> Result<Vec<NoteCard>, String> {
    let root_key = canonical_key(root)?;
    let root_path = PathBuf::from(&root_key);
    if !root_path.is_dir() {
        return Err("笔记目录不存在".to_string());
    }
    let meta = load_meta();
    let mut out = Vec::new();
    walk(&root_path, &root_key, &meta, 0, &mut out)?;
    out.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms).then(a.title.cmp(&b.title)));
    Ok(out)
}

fn walk(
    dir: &Path,
    root_key: &str,
    meta: &BTreeMap<String, NoteMeta>,
    depth: usize,
    out: &mut Vec<NoteCard>,
) -> Result<(), String> {
    if depth > 8 || out.len() >= MAX_NOTES {
        return Ok(());
    }
    let entries = std::fs::read_dir(dir).map_err(|e| format!("读不了 {}：{e}", dir.display()))?;
    for entry in entries.flatten() {
        if out.len() >= MAX_NOTES {
            break;
        }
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
            walk(&path, root_key, meta, depth + 1, out)?;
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
        out.push(card(&path, &key, meta.get(&key)));
    }
    Ok(())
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
    let (tags, starred) = match meta {
        Some(m) => (normalize_tags(&m.tags), m.starred),
        None => (Vec::new(), false),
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

pub fn set_meta(root: &str, path: &str, tags: Vec<String>, starred: bool) -> Result<NoteCard, String> {
    let root_key = canonical_key(root)?;
    let key = canonical_key(path)?;
    if !under_root(&root_key, &key) {
        return Err("这个文件不在笔记目录里".to_string());
    }
    let mut all = load_meta();
    let tags = normalize_tags(&tags);
    if tags.is_empty() && !starred {
        all.remove(&key);
    } else {
        all.insert(
            key.clone(),
            NoteMeta {
                tags: tags.clone(),
                starred,
            },
        );
    }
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
    }

    #[test]
    fn 反向链接能扫到wikilink与markdown链接() {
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
    }

    #[test]
    fn 反链扫描超长中文笔记在字符边界截断() {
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
}
