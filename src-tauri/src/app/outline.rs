//! 大纲（M6.2）：从标题块里抽出「级别 + 纯文本」。
//!
//! 前端用它渲染侧边栏目录；点一条要能跳到标题 → 所以每项都带标题块的序号
//! 和它的**全局 UTF-16 起点**（偏移口径见 `doc/model.rs`）。

use crate::doc::blocks::BlockKind;
use crate::doc::edit::Editor;

/// 大纲里的一项（一个标题）。
#[derive(serde::Serialize, Clone, Debug)]
pub struct OutlineItem {
    /// 标题所在块的序号（顶层块序号，和前端 `BlockMeta` 顺序一致）。
    pub block: u32,
    /// 标题级别 1..=6。
    pub level: u8,
    /// 标题的**纯文本**（去掉 markdown 标记）。
    pub text: String,
    /// 标题的全局 UTF-16 起点（块内 0 → 全局）。
    pub u16_start: u32,
}

/// 扫出文档里所有标题，按文档顺序返回。
pub fn outline_doc(editor: &Editor) -> Vec<OutlineItem> {
    let mut out = Vec::new();
    for (i, b) in editor.index.blocks.iter().enumerate() {
        let BlockKind::Heading(level) = b.kind else {
            continue;
        };
        if !(1..=6).contains(&level) {
            continue;
        }
        out.push(OutlineItem {
            block: i as u32,
            level,
            text: plain_text(b.source(&editor.doc)),
            u16_start: editor.doc.byte_to_utf16(b.start_byte) as u32,
        });
    }
    out
}

/// 标题的纯文本：去掉 markdown 标记，多余的空白压成一个空格。
fn plain_text(src: &str) -> String {
    // 行首的 `#`（标题级别标记）
    let s = src.trim().trim_start_matches('#').trim_start();
    collapse_ws(&strip_marks(&strip_links(s)))
}

/// 去掉成对的行内标记（`**`、`__`、`~~`、`` ` ``、`*`、`_`），保留中间的内容。
///
/// 没有闭合的标记当普通字符留下（`snake_case` 不会变成 `snakecase`）。
fn strip_marks(s: &str) -> String {
    const MARKS: [&str; 6] = ["**", "__", "~~", "`", "*", "_"];
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    loop {
        // 最靠左的标记；同一个位置 `**` 优先于 `*`（`MARKS` 的顺序）。
        let mut hit: Option<(usize, &str)> = None;
        for m in MARKS {
            if let Some(p) = rest.find(m) {
                if hit.is_none_or(|(bp, _)| p < bp) {
                    hit = Some((p, m));
                }
            }
        }
        let Some((p, mark)) = hit else {
            out.push_str(rest);
            return out;
        };
        out.push_str(&rest[..p]);
        let after = &rest[p + mark.len()..];
        match after.find(mark) {
            Some(q) => {
                out.push_str(&after[..q]); // 标记之间的内容留下
                rest = &after[q + mark.len()..];
            }
            None => {
                out.push_str(mark); // 没有闭合的标记 → 当普通字符
                rest = after;
            }
        }
    }
}

/// 把 `[文字](链接)` 换成「文字」、`![alt](url)` 换成「alt」、`<https://…>` 换成 URL。
fn strip_links(s: &str) -> String {
    let c: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    while i < c.len() {
        match c[i] {
            '[' => {
                if let Some((text, next)) = link_at(&c, i) {
                    out.push_str(&text);
                    i = next;
                    continue;
                }
                out.push(c[i]);
                i += 1;
            }
            '!' if c.get(i + 1) == Some(&'[') => {
                if let Some((text, next)) = link_at(&c, i + 1) {
                    out.push_str(&text);
                    i = next;
                    continue;
                }
                out.push(c[i]);
                i += 1;
            }
            '<' => {
                if let Some((url, next)) = autolink_at(&c, i) {
                    out.push_str(&url);
                    i = next;
                    continue;
                }
                out.push(c[i]);
                i += 1;
            }
            _ => {
                out.push(c[i]);
                i += 1;
            }
        }
    }
    out
}

/// `[文字](链接)` → 文字。返回 (文字, 结束位置)。
fn link_at(c: &[char], start: usize) -> Option<(String, usize)> {
    // 找配对的 ']'
    let mut depth = 0usize;
    let mut text_end = None;
    for (i, &ch) in c.iter().enumerate().skip(start) {
        match ch {
            '[' => depth += 1,
            ']' => {
                depth -= 1;
                if depth == 0 {
                    text_end = Some(i);
                    break;
                }
            }
            _ => {}
        }
    }
    let te = text_end?;
    // 必须是 `](` 才算链接
    if c.get(te + 1) != Some(&'(') {
        return None;
    }
    // 找配对的 ')'
    let mut depth = 0usize;
    let mut j = te + 1;
    loop {
        match *c.get(j)? {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            _ => {}
        }
        j += 1;
    }
    let text: String = c[start + 1..te].iter().collect();
    Some((text, j + 1))
}

/// `<https://…>` → URL（只认像 URL 的内容，别的尖括号原样留着）。
fn autolink_at(c: &[char], start: usize) -> Option<(String, usize)> {
    let end = c[start..].iter().position(|&ch| ch == '>')? + start;
    let inner: String = c[start + 1..end].iter().collect();
    if !inner.contains("://") {
        return None;
    }
    Some((inner, end + 1))
}

/// 多余的空白压成一个空格（首尾的空白去掉）。
fn collapse_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut space = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
            space = true;
        } else {
            if space && !out.is_empty() {
                out.push(' ');
            }
            space = false;
            out.push(ch);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 标题按级别列出() {
        let e = Editor::new("# 一\n## 二\n### 三\n正文\n");
        let items = outline_doc(&e);
        assert_eq!(items.len(), 3, "{:?}", items);
        assert_eq!(
            items.iter().map(|i| i.level).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        assert_eq!(
            items.iter().map(|i| i.text.as_str()).collect::<Vec<_>>(),
            vec!["一", "二", "三"]
        );
    }

    #[test]
    fn 标题去掉markdown标记() {
        let e = Editor::new("## 带 **粗体** 和 [链接](https://x)\n");
        let items = outline_doc(&e);
        assert_eq!(items.len(), 1, "{:?}", items);
        assert_eq!(items[0].text, "带 粗体 和 链接");
    }

    #[test]
    fn 正文块不出现在大纲里() {
        let e = Editor::new("# 标题\n\n正文段落\n");
        let items = outline_doc(&e);
        assert_eq!(items.len(), 1, "{:?}", items);
        assert_eq!(items[0].block, 0);
        assert_eq!(items[0].u16_start, 0);
    }

    #[test]
    fn 标题的全局起点正确() {
        let src = "# 一\n\n正文\n\n## 二\n";
        let e = Editor::new(src);
        let items = outline_doc(&e);
        assert_eq!(items.len(), 2, "{:?}", items);
        let at = src.find("## 二").unwrap();
        assert_eq!(items[1].u16_start, e.doc.byte_to_utf16(at) as u32);
        assert_eq!(items[1].block, 2);
    }

    #[test]
    fn 图片取alt自动链接取url() {
        let e = Editor::new("# ![图](a.png) 与 <https://x.com>\n");
        let items = outline_doc(&e);
        assert_eq!(items[0].text, "图 与 https://x.com");
    }

    #[test]
    fn 空白压成一个空格() {
        let e = Editor::new("#  多  个   空格 \n");
        let items = outline_doc(&e);
        assert_eq!(items[0].text, "多 个 空格");
    }
}
