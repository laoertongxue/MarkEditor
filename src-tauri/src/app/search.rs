//! 全文搜索（M6.1）：大小写不敏感的子串匹配。
//!
//! 命中位置要能换算回「块序号 + 全局 UTF-16 偏移」——前端拿到就能滚到那一块，
//! 并在源码里选中命中的那几个字符（偏移口径见 `doc/model.rs`）。
//!
//! 在**整篇文档**里搜（不是逐块）：块与块之间的空白也是可搜的，
//! 这种命中归到下一个块、报成零宽（见 `hit_of`）。

use crate::doc::blocks::Block;
use crate::doc::edit::Editor;
use crate::doc::model::Document;

/// 一处搜索命中。
#[derive(serde::Serialize, Clone, Debug)]
pub struct SearchHit {
    /// 命中所在块的索引（顶层块序号，和前端 `BlockMeta` 顺序一致）
    pub block: u32,
    /// 命中的**全局** UTF-16 起点
    pub u16_start: u32,
    /// 命中的**全局** UTF-16 终点（exclusive）
    pub u16_end: u32,
    /// 命中所在行号（1-based）
    pub line: u32,
    /// 命中所在那一行的文本（去掉行尾换行；过长时截断到 200 字符并在末尾加 "…"）
    pub preview: String,
}

/// 在整篇文档里搜 `query`（大小写不敏感），返回命中列表。
///
/// - 空查询 / 全空白查询 → 空列表。
/// - `limit == 0` → 不限制条数；否则最多返回 `limit` 条。
/// - 同一个块里多处命中 → 每处一条（前端要能逐个跳）。
pub fn search_doc(editor: &Editor, query: &str, limit: usize) -> Vec<SearchHit> {
    if query.trim().is_empty() {
        return Vec::new();
    }
    let needle = query.to_lowercase();
    let text = editor.doc.text();
    let lower = text.to_lowercase();

    let mut hits = Vec::new();
    let mut back = BackMapper::new(text);
    let mut from = 0usize;
    while let Some(rel) = lower[from..].find(&needle) {
        let s_low = from + rel;
        let e_low = s_low + needle.len();
        let (s, e) = back.span(s_low, e_low);
        hits.push(hit_of(editor, s, e));
        if limit > 0 && hits.len() >= limit {
            break;
        }
        from = e_low;
    }
    hits
}

/// 把一处命中（原文里的字节区间）组装成 `SearchHit`。
fn hit_of(editor: &Editor, s: usize, e: usize) -> SearchHit {
    let doc = &editor.doc;
    let (bi, inside) = block_of_byte(&editor.index.blocks, s);
    let (u16_start, u16_end) = if inside {
        (doc.byte_to_utf16(s), doc.byte_to_utf16(e))
    } else {
        // 落在块外（块间空白 / 文档末尾）→ 归属块的起点，零宽命中。
        let at = editor
            .index
            .blocks
            .get(bi)
            .map_or_else(|| doc.byte_to_utf16(s), |b| doc.byte_to_utf16(b.start_byte));
        (at, at)
    };
    let line = doc.line_of_byte(s);
    SearchHit {
        block: bi as u32,
        u16_start: u16_start as u32,
        u16_end: u16_end as u32,
        line: line as u32,
        preview: preview_of(doc, line),
    }
}

/// 命中起点所在的块；落在块外时归属到**下一个**块（没有下一个就归最后一个）。
///
/// 返回 `(块序号, 是否真的落在块内)`。
fn block_of_byte(blocks: &[Block], byte: usize) -> (usize, bool) {
    if blocks.is_empty() {
        return (0, false);
    }
    // 块按 start_byte 排序且互不重叠 → 二分定位。
    let i = blocks.partition_point(|b| b.start_byte <= byte);
    if i > 0 && byte < blocks[i - 1].end_byte {
        return (i - 1, true);
    }
    if i < blocks.len() {
        (i, false) // 块间空白 → 下一个块
    } else {
        (blocks.len() - 1, false) // 文档末尾 → 最后一个块
    }
}

/// 命中所在那一行的文本（去掉行尾换行；过长时截断到 200 字符）。
fn preview_of(doc: &Document, line: usize) -> String {
    let text = doc.text();
    let start = doc.line_start_byte(line);
    let rest = &text[start..];
    let end = start + rest.find('\n').map(|i| i + 1).unwrap_or(rest.len());
    let line = text[start..end].trim_end_matches(['\r', '\n']);
    if line.chars().count() <= 200 {
        line.to_string()
    } else {
        let cut: String = line.chars().take(200).collect();
        format!("{cut}…")
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct SearchFlags {
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub regex: bool,
}

/// 带大小写 / 整词 / 正则。区分大小写时不把整篇转成小写副本。
/// 正则在大约 50ms 后停，避免一条坏表达式卡住导出以外的查找。
pub fn search_with(
    editor: &Editor,
    query: &str,
    limit: usize,
    flags: SearchFlags,
) -> Result<Vec<SearchHit>, String> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    if flags.regex {
        return search_regex(editor, query, limit, flags);
    }
    if flags.case_sensitive {
        return Ok(search_literal(editor, editor.doc.text(), query, limit, flags.whole_word));
    }
    let cap = if flags.whole_word { 0 } else { limit };
    let mut hits = search_doc(editor, query, cap);
    if flags.whole_word {
        let text = editor.doc.text();
        hits.retain(|h| {
            let s = editor.doc.utf16_to_byte(h.u16_start as usize);
            let e = editor.doc.utf16_to_byte(h.u16_end as usize);
            whole_word(text, s, e)
        });
        if limit > 0 && hits.len() > limit {
            hits.truncate(limit);
        }
    }
    Ok(hits)
}

fn search_literal(
    editor: &Editor,
    text: &str,
    needle: &str,
    limit: usize,
    whole: bool,
) -> Vec<SearchHit> {
    let mut hits = Vec::new();
    let mut from = 0usize;
    while let Some(rel) = text[from..].find(needle) {
        let s = from + rel;
        let e = s + needle.len();
        if !whole || whole_word(text, s, e) {
            hits.push(hit_of(editor, s, e));
            if limit > 0 && hits.len() >= limit {
                break;
            }
        }
        from = if e > s { e } else { s + 1 };
    }
    hits
}

fn search_regex(
    editor: &Editor,
    query: &str,
    limit: usize,
    flags: SearchFlags,
) -> Result<Vec<SearchHit>, String> {
    let started = std::time::Instant::now();
    let cap = std::time::Duration::from_millis(50);
    let re = regex::RegexBuilder::new(query)
        .case_insensitive(!flags.case_sensitive)
        .size_limit(1 << 20)
        .dfa_size_limit(1 << 20)
        .build()
        .map_err(|e| format!("正则无效：{e}"))?;
    let text = editor.doc.text();
    let mut hits = Vec::new();
    let mut from = 0usize;
    let mut timed_out = false;
    while from < text.len() {
        if started.elapsed() > cap {
            timed_out = true;
            break;
        }
        let mut end = (from + 32 * 1024).min(text.len());
        while end < text.len() && !text.is_char_boundary(end) {
            end += 1;
        }
        if let Some(m) = re.find(&text[from..end]) {
            let s = from + m.start();
            let e = from + m.end();
            if e > s && (!flags.whole_word || whole_word(text, s, e)) {
                hits.push(hit_of(editor, s, e));
                if limit > 0 && hits.len() >= limit {
                    break;
                }
            }
            from = if e > from { e } else { from + 1 };
        } else {
            let step = end.saturating_sub(64);
            from = if step > from { step } else { end.max(from + 1) };
            if from > text.len() {
                break;
            }
        }
    }
    if timed_out {
        return Err("表达式太慢，已停止".into());
    }
    Ok(hits)
}

fn whole_word(text: &str, s: usize, e: usize) -> bool {
    if !text.is_char_boundary(s) || !text.is_char_boundary(e) {
        return false;
    }
    let before = text[..s].chars().next_back().map(|c| !is_word(c)).unwrap_or(true);
    let after = text[e..].chars().next().map(|c| !is_word(c)).unwrap_or(true);
    before && after
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// 笔记库查找。新一次查找会让上一次在文件循环里停下来。启动时不要调用。
static VAULT_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[derive(serde::Serialize, Clone, Debug)]
pub struct VaultHit {
    pub path: String,
    pub line: u32,
    pub preview: String,
}

pub fn begin_vault_search() -> u64 {
    VAULT_GEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1
}

pub fn search_vault(root: &std::path::Path, query: &str, limit: usize, gen: u64) -> Vec<VaultHit> {
    if query.trim().is_empty() || !root.is_dir() {
        return Vec::new();
    }
    let needle = query.to_lowercase();
    let mut hits = Vec::new();
    let mut files = 0usize;
    let started = std::time::Instant::now();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if VAULT_GEN.load(std::sync::atomic::Ordering::Relaxed) != gen {
            break;
        }
        if started.elapsed() > std::time::Duration::from_secs(2) || files >= 300 {
            break;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for ent in rd.flatten() {
            let path = ent.path();
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            if path.is_dir() {
                if name.starts_with('.') || name == "node_modules" || name == "target" {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if !name.ends_with(".md") {
                continue;
            }
            files += 1;
            let Ok(meta) = std::fs::metadata(&path) else { continue };
            if meta.len() > 1_000_000 {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&path) else { continue };
            let lower = text.to_lowercase();
            if let Some(at) = lower.find(&needle) {
                let line = text[..at].bytes().filter(|b| *b == b'\n').count() as u32 + 1;
                let preview: String = text
                    .lines()
                    .nth((line - 1) as usize)
                    .unwrap_or("")
                    .chars()
                    .take(120)
                    .collect();
                hits.push(VaultHit {
                    path: path.to_string_lossy().into_owned(),
                    line,
                    preview,
                });
                if limit > 0 && hits.len() >= limit {
                    return hits;
                }
            }
        }
    }
    hits
}

/// 把小写串里的字节偏移换算回原文的字节偏移。
///
/// `to_lowercase()` 会改变字节长度（'İ' → "i̇"）→ 两边的偏移不是一一对应。
/// 命中位置是**递增**的 → 一个游标顺着原文走一遍就行，不用建整张映射表。
struct BackMapper<'a> {
    text: &'a str,
    /// 下一个待处理原文字符的起始字节。
    orig: usize,
    /// 该字符的小写展开在**小写串**里的起始字节。
    low: usize,
}

/// 一个原文字符的位置。
struct OrigChar {
    /// 原文字符的字节区间 `[start, end)`。
    start: usize,
    end: usize,
    /// 它的小写展开在**小写串**里的起始字节。
    low_start: usize,
}

impl<'a> BackMapper<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text,
            orig: 0,
            low: 0,
        }
    }

    /// 小写串里 `[s, e)` 对应的原文字节区间。
    fn span(&mut self, s: usize, e: usize) -> (usize, usize) {
        let start = self.char_at(s).start;
        let c = self.char_at(e);
        // e 正好落在某个字符的小写展开**起点** → 那个字符没被匹配到 → 终点取它的起点。
        let end = if c.low_start == e { c.start } else { c.end };
        (start, end)
    }

    /// 推进游标，返回小写展开包含 `t` 的那个原文字符。
    ///
    /// `t` 正好等于小写串长度时，这是合法的区间终点（命中停在没有尾换行的文末），
    /// 不再去读下一个字符。
    fn char_at(&mut self, t: usize) -> OrigChar {
        loop {
            let Some(ch) = self.text[self.orig..].chars().next() else {
                return OrigChar {
                    start: self.text.len(),
                    end: self.text.len(),
                    low_start: self.low,
                };
            };
            let low_end = self.low + lower_len(ch);
            if low_end > t {
                return OrigChar {
                    start: self.orig,
                    end: self.orig + ch.len_utf8(),
                    low_start: self.low,
                };
            }
            self.low = low_end;
            self.orig += ch.len_utf8();
        }
    }
}

/// 一个字符小写化后的**字节**长度（绝大多数字符就是它自己的长度）。
///
/// `str::to_lowercase` 与 `char::to_lowercase` 的唯一差别是希腊字母 Sigma 的
/// 词尾形式（σ / ς 都是 2 字节）→ 长度一致，偏移换算不受影响。
fn lower_len(ch: char) -> usize {
    let mut it = ch.to_lowercase();
    let Some(first) = it.next() else {
        return 0;
    };
    let mut n = first.len_utf8();
    for c in it {
        n += c.len_utf8();
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOC: &str = "第一段中文\n\n第二段\n";

    fn ed(src: &str) -> Editor {
        Editor::new(src)
    }

    #[test]
    fn 大小写不敏感() {
        let e = ed("Hello World\n");
        let hits = search_doc(&e, "hello", 0);
        assert_eq!(hits.len(), 1, "{:?}", hits);
        assert_eq!(hits[0].u16_start, 0);
        assert_eq!(hits[0].u16_end, 5);
        assert_eq!(hits[0].block, 0);
        assert_eq!(hits[0].line, 1);
        assert_eq!(hits[0].preview, "Hello World");
    }

    #[test]
    fn 中文命中() {
        let e = ed(DOC);
        let hits = search_doc(&e, "中文", 0);
        assert_eq!(hits.len(), 1, "{:?}", hits);
        // "中文" 在第 3 个字之后 → 字节 9..15
        assert_eq!(hits[0].u16_start, e.doc.byte_to_utf16(9) as u32);
        assert_eq!(hits[0].u16_end, e.doc.byte_to_utf16(15) as u32);
        assert_eq!(hits[0].line, 1);
        assert_eq!(hits[0].preview, "第一段中文");
    }

    #[test]
    fn 空查询返回空() {
        let e = ed(DOC);
        assert!(search_doc(&e, "", 0).is_empty());
        assert!(search_doc(&e, "   \n\t ", 0).is_empty());
    }

    #[test]
    fn 命中位置能换算回块索引与偏移() {
        let e = ed(DOC);
        let hits = search_doc(&e, "第二段", 0);
        assert_eq!(hits.len(), 1, "{:?}", hits);
        // 第二块的起点
        let at = DOC.find("第二段").unwrap();
        assert_eq!(hits[0].block, 1);
        assert_eq!(hits[0].u16_start, e.doc.byte_to_utf16(at) as u32);
        assert_eq!(hits[0].u16_end, e.doc.byte_to_utf16(at + "第二段".len()) as u32);
        assert_eq!(hits[0].line, 3);
    }

    #[test]
    fn 多个命中返回多条() {
        let e = ed("foo bar foo\n");
        let hits = search_doc(&e, "foo", 0);
        assert_eq!(hits.len(), 2, "{:?}", hits);
        assert_eq!(hits[0].u16_start, 0);
        assert_eq!(hits[1].u16_start, 8);
        // 限制条数
        assert_eq!(search_doc(&e, "foo", 1).len(), 1);
    }

    #[test]
    fn 命中起点落在块间空白时归下一个块且零宽() {
        let e = ed(DOC);
        // 查询横跨块间空行 → 起点落在空白里（不在任何块内）。
        // （全空白查询按约定返回空 → 用这种"半截空白"的查询来触发。）
        let hits = search_doc(&e, "\n\n第", 0);
        assert_eq!(hits.len(), 1, "{:?}", hits);
        assert_eq!(hits[0].block, 1);
        assert_eq!(hits[0].u16_start, hits[0].u16_end);
        // 零宽位置 = 归属块的起点
        let at = DOC.find("第二段").unwrap();
        assert_eq!(hits[0].u16_start, e.doc.byte_to_utf16(at) as u32);
    }

    #[test]
    fn 块归属规则() {
        let e = ed(DOC);
        let blocks = &e.index.blocks;
        assert_eq!(blocks.len(), 2);
        // 块内 → 就是那一块
        assert_eq!(block_of_byte(blocks, 0), (0, true));
        // 块间空白 → 下一个块
        assert_eq!(block_of_byte(blocks, 15), (1, false));
        // 文档末尾（在所有块之外）→ 最后一个块
        assert_eq!(block_of_byte(blocks, e.doc.len()), (1, false));
    }

    #[test]
    fn 没有命中返回空() {
        let e = ed(DOC);
        assert!(search_doc(&e, "找不到", 0).is_empty());
    }

    #[test]
    fn 无尾换行时命中可以停在文末() {
        let e = ed("Hello World");
        let hits = search_doc(&e, "World", 0);
        assert_eq!(hits.len(), 1, "{:?}", hits);
        assert_eq!(hits[0].u16_start, 6);
        assert_eq!(hits[0].u16_end, 11);
        assert_eq!(hits[0].preview, "Hello World");
    }

    #[test]
    fn 区分大小写不把全文转小写() {
        let e = ed("Hello hello\n");
        let flags = SearchFlags { case_sensitive: true, ..SearchFlags::default() };
        let hits = search_with(&e, "Hello", 0, flags).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].u16_start, 0);
        let lower = search_with(&e, "hello", 0, flags).unwrap();
        assert_eq!(lower.len(), 1);
        assert_eq!(lower[0].u16_start, 6);
    }

    #[test]
    fn 整词不命中词中() {
        let e = ed("hello hell\n");
        let flags = SearchFlags { whole_word: true, ..SearchFlags::default() };
        let hits = search_with(&e, "hell", 0, flags).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(&"hello hell"[hits[0].u16_start as usize..hits[0].u16_end as usize], "hell");
    }

    #[test]
    fn 坏正则返回错误() {
        let e = ed("a\n");
        let flags = SearchFlags { regex: true, ..SearchFlags::default() };
        assert!(search_with(&e, "(", 0, flags).is_err());
    }
}
