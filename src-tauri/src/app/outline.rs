//! 大纲（M6.2）：从标题块里抽出「级别 + 纯文本」。
//!
//! 前端用它渲染侧边栏目录；点一条要能跳到标题 → 所以每项都带标题块的序号
//! 和它的**全局 UTF-16 起点**（偏移口径见 `doc/model.rs`）。
//!
//! 纯文本直接用 comrak 的标题 AST 抽（与渲染同一真源）：`*em*` / 反引号 /
//! 引用式链接 / 脚注引用 / 行内 HTML / 实体 / 转义都能得到**可见文字**，
//! `snake_case` 下划线不会被误当强调吃掉，setext 的 `===` 也不会混进来。
//! 前端后处理的 `[[页面]]` / `[[页面|别名]]` / `==高亮==` 也按同一套规则折成
//! 可见文字（R-15）；行内代码保留原文，转义写法 `\[\[…\]\]` / `\=\=x\=\=` 按
//! 源码可见字面保留（AST Text 已丢转义信息 → 用 Text 节点的 sourcepos 取原文判断）。

use comrak::nodes::{AstNode, NodeValue};
use comrak::{parse_document, Arena};

use crate::doc::blocks::BlockKind;
use crate::doc::edit::Editor;
use crate::doc::TextIndex;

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
    // 整篇解析一次：引用式链接 / 脚注引用的编号要文档级上下文才正确。
    let arena = Arena::new();
    let source = editor.doc.text();
    let idx = TextIndex::new(source);
    let root = parse_document(&arena, source, &crate::doc::options());
    let mut headings: Vec<(usize, String)> = Vec::new();
    for c in root.children() {
        let ast = c.data.borrow();
        if let NodeValue::Heading(_) = &ast.value {
            let line = ast.sourcepos.start.line;
            let mut text = String::new();
            collect_visible_text(c, source, &idx, &mut text);
            headings.push((line, collapse_ws(&text)));
        }
    }

    let mut out = Vec::new();
    for (i, b) in editor.index.blocks.iter().enumerate() {
        let BlockKind::Heading(level) = b.kind else {
            continue;
        };
        if !(1..=6).contains(&level) {
            continue;
        }
        let text = headings
            .iter()
            .find(|(line, _)| *line == b.start_line)
            .map(|(_, t)| t.clone())
            .unwrap_or_default();
        out.push(OutlineItem {
            block: i as u32,
            level,
            text,
            u16_start: editor.doc.byte_to_utf16(b.start_byte) as u32,
        });
    }
    out
}

/// 收集一个标题节点里**可见的文字**。
///
/// - Text / Code / Math：字面文字（实体、转义已由 comrak 解码）；
/// - 强调 / 删除线 / 链接 / 图片：递归子节点（链接取链接文字、图片取 alt）；
/// - 行内 HTML 标签：丢掉（只留包在里面的文字）；
/// - 软换行 / 硬换行：一个空格；
/// - 脚注引用：可见的上标数字（文档级编号）。
///
/// Text 节点额外折掉前端后处理的 wikilink / `==高亮==`（只认未转义的）；
/// Code 节点原样保留，不折。
fn collect_visible_text<'a>(
    node: &'a AstNode<'a>,
    source: &str,
    idx: &TextIndex,
    out: &mut String,
) {
    for c in node.children() {
        let ast = c.data.borrow();
        match &ast.value {
            NodeValue::Text(t) => {
                let raw = text_node_raw(c, source, idx);
                match raw {
                    // 没有转义/实体的常见情况：AST 文字就是源码原文，直接折。
                    Some(raw) if raw == t.as_ref() => out.push_str(&strip_wiki_eq(t)),
                    // 有反斜杠转义 / 实体：先在原文上折（跳过转义），再交给 comrak 解码。
                    Some(raw) => {
                        let folded = strip_wiki_eq_raw(raw);
                        match decode_text_raw(&folded) {
                            Some(decoded) => out.push_str(&decoded),
                            None => out.push_str(&strip_wiki_eq(t)),
                        }
                    }
                    None => out.push_str(&strip_wiki_eq(t)),
                }
            }
            NodeValue::Code(code) => out.push_str(&code.literal),
            NodeValue::Math(m) => out.push_str(&m.literal),
            NodeValue::HtmlInline(_) | NodeValue::HtmlBlock(_) => {}
            NodeValue::SoftBreak | NodeValue::LineBreak => out.push(' '),
            NodeValue::FootnoteReference(nfr) => {
                if nfr.ix > 0 {
                    out.push_str(&nfr.ix.to_string());
                } else {
                    out.push_str(&nfr.name);
                }
            }
            _ => {
                drop(ast);
                collect_visible_text(c, source, idx, out);
                continue;
            }
        }
    }
}

/// Text 节点对应的源码原文片段（靠 `sourcepos`；行内 AST 的列是字节列）。
fn text_node_raw<'a>(node: &AstNode<'_>, source: &'a str, idx: &TextIndex) -> Option<&'a str> {
    let sp = node.data.borrow().sourcepos;
    if sp.start.line == 0 || sp.start.line != sp.end.line {
        return None;
    }
    let line_start = idx.line_byte(sp.start.line)?;
    let line_end = idx
        .line_byte(sp.start.line + 1)
        .unwrap_or(source.len())
        .min(source.len());
    let line = source.get(line_start..line_end)?;
    let a = sp.start.column.checked_sub(1)?;
    let b = sp.end.column;
    line.get(a..b)
}

/// 折掉 `[[页面]]` / `[[页面|别名]]` / `==高亮==` 标记（与前端 postprocess 同规则）。
fn strip_wiki_eq(s: &str) -> String {
    fold_wiki_eq(s, false)
}

/// 同上，但跳过反斜杠转义（`\[\[…\]\]` / `\=\=x\=\=` 保持原文，交给后面解码）。
fn strip_wiki_eq_raw(s: &str) -> String {
    fold_wiki_eq(s, true)
}

fn fold_wiki_eq(s: &str, raw: bool) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    while i < b.len() {
        if raw && b[i] == b'\\' && b.get(i + 1).is_some_and(u8::is_ascii_punctuation) {
            out.push_str(&s[i..i + 2]);
            i += 2;
            continue;
        }
        if b[i] == b'[' && b.get(i + 1) == Some(&b'[') {
            if let Some((end, visible)) = parse_wikilink(&s[i..]) {
                out.push_str(visible);
                i += end;
                continue;
            }
        } else if b[i] == b'=' && b.get(i + 1) == Some(&b'=') {
            if let Some((end, inner)) = parse_highlight(&s[i..]) {
                out.push_str(inner);
                i += end;
                continue;
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// `[[标题]]` / `[[标题|别名]]`：对齐前端 `enhanceWikilinks` 的正则
/// `\[\[([^\]|#\n]+?)(?:\|([^\]]+))?\]\]`；标题 trim 后为空时不折。
fn parse_wikilink(s: &str) -> Option<(usize, &str)> {
    let b = s.as_bytes();
    if b.first() != Some(&b'[') || b.get(1) != Some(&b'[') {
        return None;
    }
    let mut i = 2usize;
    while i < b.len() {
        match b[i] {
            b']' | b'|' | b'#' | b'\n' => break,
            _ => i += 1,
        }
    }
    let title = &s[2..i];
    if i >= b.len() || title.trim().is_empty() {
        return None;
    }
    match b[i] {
        b']' => {
            if b.get(i + 1) != Some(&b']') {
                return None;
            }
            Some((i + 2, title.trim()))
        }
        b'|' => {
            let mut j = i + 1;
            while j < b.len() && b[j] != b']' {
                j += 1;
            }
            if j == i + 1 || b.get(j) != Some(&b']') || b.get(j + 1) != Some(&b']') {
                return None;
            }
            Some((j + 2, s[i + 1..j].trim()))
        }
        _ => None,
    }
}

/// `==高亮==`：对齐前端 `foldEqIn` 的正则 `==([^=\n]+?)==`（内部非空、不含 `=`/换行）。
fn parse_highlight(s: &str) -> Option<(usize, &str)> {
    let b = s.as_bytes();
    if b.first() != Some(&b'=') || b.get(1) != Some(&b'=') {
        return None;
    }
    let mut i = 2usize;
    while i < b.len() {
        if b[i] == b'\n' {
            return None;
        }
        if b[i] == b'=' {
            if b.get(i + 1) == Some(&b'=') {
                if i == 2 {
                    return None;
                }
                return Some((i + 2, &s[2..i]));
            }
            return None;
        }
        i += 1;
    }
    None
}

/// 把 Text 原文片段解码成可见文字（反斜杠转义 + 实体）：垫一个 `x` 再按行内解析，
/// 避免以 `- ` / `# ` 等开头的原文被当成块级结构。
fn decode_text_raw(raw: &str) -> Option<String> {
    let wrapped = format!("x{raw}");
    let arena = Arena::new();
    let root = parse_document(&arena, &wrapped, &comrak::Options::default());
    fn walk<'a>(n: &'a AstNode<'a>, out: &mut String) {
        for c in n.children() {
            let d = c.data.borrow();
            match &d.value {
                NodeValue::Text(t) => out.push_str(t),
                NodeValue::Code(code) => out.push_str(&code.literal),
                NodeValue::SoftBreak | NodeValue::LineBreak => out.push(' '),
                _ => {
                    drop(d);
                    walk(c, out);
                    continue;
                }
            }
        }
    }
    let mut out = String::new();
    walk(root, &mut out);
    out.strip_prefix('x').map(str::to_string)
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

    /// CORE-14：下划线保留；setext 不带 `===`；尾部闭合 `#` 去掉；强调/反引号不残留。
    #[test]
    fn 大纲纯文本保留下划线并去掉setext与标记() {
        let cases: &[(&str, &str)] = &[
            ("# my_file_name\n", "my_file_name"),
            ("# a_b_c\n", "a_b_c"),
            ("# a_b_c 与 *em*\n", "a_b_c 与 em"),
            ("# a *em* b\n", "a em b"),
            ("# `code_x_y` 与 a_b_c\n", "code_x_y 与 a_b_c"),
            ("# **bold** and *em*\n", "bold and em"),
            ("# ~~strike~~ and `code`\n", "strike and code"),
            ("# 标题一 ##\n", "标题一"),
            ("Setext 标题\n===\n", "Setext 标题"),
            ("Setext 标题\n---\n", "Setext 标题"),
            // `2*3*4` 在 CommonMark 里是强调（3 斜体）→ 可见文字是 "234"
            ("# 2*3*4\n", "234"),
            ("# \\*not em\\*\n", "*not em*"),
            ("# A &copy; B\n", "A © B"),
            ("# emoji 😀 与 a_b_c\n", "emoji 😀 与 a_b_c"),
        ];
        for &(src, want) in cases {
            let e = Editor::new(src);
            let items = outline_doc(&e);
            assert_eq!(items.len(), 1, "{src:?} → {items:?}");
            assert_eq!(items[0].text, want, "{src:?}");
        }
    }

    /// CORE-14：引用式链接 / 脚注引用 / 行内 HTML 按可见文字进大纲。
    #[test]
    fn 大纲纯文本取链接脚注HTML的可见文字() {
        let cases: &[(&str, &str)] = &[
            ("# [文字][doc]\n\n[doc]: https://x\n", "文字"),
            ("# 标题[^1]\n\n[^1]: 脚注\n", "标题1"),
            ("# <span>HTML</span> 标题\n", "HTML 标题"),
            (
                "# a_b_c 与 *em* 与 `code_x_y` 与 [文字][doc] 与 <span>HTML</span>\n\n[doc]: https://x\n",
                "a_b_c 与 em 与 code_x_y 与 文字 与 HTML",
            ),
        ];
        for &(src, want) in cases {
            let e = Editor::new(src);
            let items = outline_doc(&e);
            assert_eq!(items.len(), 1, "{src:?} → {items:?}");
            assert_eq!(items[0].text, want, "{src:?}");
            assert!(
                !items[0].text.contains(['*', '`', '<', '>', '^']),
                "残留 markdown 标记：{:?}",
                items[0].text
            );
        }
    }

    /// R-15：大纲/TOC 的文字跟渲染后的可见文字一致——wikilink 取标题 / 别名，
    /// `==高亮==` 去标记；实体、强调里的同样处理。
    #[test]
    fn 大纲折掉双链与高亮标记() {
        let cases: &[(&str, &str)] = &[
            ("# [[页面]] 标题\n", "页面 标题"),
            ("# [[页面|别名]] 标题\n", "别名 标题"),
            ("# ==高亮== 标题\n", "高亮 标题"),
            (
                "# **[[页面]]** 与 ==高亮== 与 &copy;\n",
                "页面 与 高亮 与 ©",
            ),
            ("# &copy; [[页面]] 和 [[A|B]]\n", "© 页面 和 B"),
            // 前端 wikilink 正则不含 `#`：带锚点的保持字面（与渲染一致）
            ("# [[页面#小节]] 保持字面\n", "[[页面#小节]] 保持字面"),
            // 空标题 / 空别名不匹配前端正则 → 保持字面；两侧空白 trim
            ("# [[|别名]] 与 [[a|]]\n", "[[|别名]] 与 [[a|]]"),
            ("# [[ 页面 ]] 与 [[页面| 别名 ]]\n", "页面 与 别名"),
            ("# ~~==高亮==~~ 与 **[[页面|别名]]**\n", "高亮 与 别名"),
            // 实体写法不是源码里的未转义标记 → 与前端一样保留字面
            ("# &lbrack;&lbrack;页面&rbrack;&rbrack;\n", "[[页面]]"),
            ("# [[页面|别名]] 与 ==高亮== 都在\n", "别名 与 高亮 都在"),
        ];
        for &(src, want) in cases {
            let e = Editor::new(src);
            let items = outline_doc(&e);
            assert_eq!(items.len(), 1, "{src:?} → {items:?}");
            assert_eq!(items[0].text, want, "{src:?}");
        }
    }

    /// R-15：行内代码里的 `[[x]]` / `==x==` 保留原文；
    /// 转义写法的可见字面 `[[…]]` / `==…==` 不能被误剥（AST Text 已丢失转义信息）。
    #[test]
    fn 大纲保留行内代码与转义示例() {
        let cases: &[(&str, &str)] = &[
            ("# `[[x]]` 与 `==x==` 原文\n", "[[x]] 与 ==x== 原文"),
            ("# \\[\\[不是双链\\]\\] 尾\n", "[[不是双链]] 尾"),
            ("# \\=\\=x\\=\\= 尾\n", "==x== 尾"),
            ("# \\=\\=x\\=\\= 与 ==高亮==\n", "==x== 与 高亮"),
            ("# \\[\\[x\\]\\] 与 [[页面]]\n", "[[x]] 与 页面"),
            ("# `[[x]]` 和 [[页面|别名]]\n", "[[x]] 和 别名"),
            ("# `==x==` 和 ==高亮==\n", "==x== 和 高亮"),
        ];
        for &(src, want) in cases {
            let e = Editor::new(src);
            let items = outline_doc(&e);
            assert_eq!(items.len(), 1, "{src:?} → {items:?}");
            assert_eq!(items[0].text, want, "{src:?}");
        }
    }
}
