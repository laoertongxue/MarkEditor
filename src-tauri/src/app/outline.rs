//! 大纲（M6.2）：从标题块里抽出「级别 + 纯文本」。
//!
//! 前端用它渲染侧边栏目录；点一条要能跳到标题 → 所以每项都带标题块的序号
//! 和它的**全局 UTF-16 起点**（偏移口径见 `doc/model.rs`）。
//!
//! 纯文本直接用 comrak 的标题 AST 抽（与渲染同一真源）：`*em*` / 反引号 /
//! 引用式链接 / 脚注引用 / 行内 HTML / 实体 / 转义都能得到**可见文字**，
//! `snake_case` 下划线不会被误当强调吃掉，setext 的 `===` 也不会混进来。

use comrak::nodes::{AstNode, NodeValue};
use comrak::{parse_document, Arena};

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
    // 整篇解析一次：引用式链接 / 脚注引用的编号要文档级上下文才正确。
    let arena = Arena::new();
    let root = parse_document(&arena, editor.doc.text(), &crate::doc::options());
    let mut headings: Vec<(usize, String)> = Vec::new();
    for c in root.children() {
        let ast = c.data.borrow();
        if let NodeValue::Heading(_) = &ast.value {
            let line = ast.sourcepos.start.line;
            let mut text = String::new();
            collect_visible_text(c, &mut text);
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
fn collect_visible_text<'a>(node: &'a AstNode<'a>, out: &mut String) {
    for c in node.children() {
        let ast = c.data.borrow();
        match &ast.value {
            NodeValue::Text(t) => out.push_str(t),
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
                collect_visible_text(c, out);
                continue;
            }
        }
    }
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
}
