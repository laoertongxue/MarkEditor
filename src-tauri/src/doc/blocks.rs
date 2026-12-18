//! 块索引：comrak 整篇解析一次 → 顶层块的类型、行区间、字节区间。
//!
//! 这是块级虚拟化的地基。虚拟化要能"跳到任意位置"，必须先知道整篇的块划分；
//! 但渲染时只重解析视口内的块（实测：整篇 665 KB 解析 6 ms，单块 1.3 µs）。
//!
//! 字节区间用**字节**而不是行来切（`Model B`：源码原样写回，不做行尾转换），
//! 所以 CRLF 文件切出来的片段仍是原始字节，不会把 \r\n 变成 \n。
//!
//! 实测依据（`md-bench`，665 KB / 3344 块）：93.1% 的块单独解析与整篇解析
//! 结构完全一致，唯一例外是脚注（文档级结构）→ 这里直接关掉 footnotes。

use comrak::nodes::NodeValue;
use comrak::{parse_document, Arena};
use serde::Serialize;

use super::model::Document;
use super::TextIndex;

/// 块类型编码。**必须与前端 `web/src/virtual.ts` 的 `KIND` 表逐项一致。**
pub mod kind {
    pub const PARAGRAPH: u8 = 0;
    pub const H1: u8 = 1;
    pub const H2: u8 = 2;
    pub const H3: u8 = 3;
    pub const H4: u8 = 4;
    pub const CODE: u8 = 5;
    pub const HTML: u8 = 6;
    pub const LIST: u8 = 7;
    pub const QUOTE: u8 = 8;
    pub const RULE: u8 = 9;
    pub const TABLE: u8 = 10;
    pub const OTHER: u8 = 11;
    /// 引用式链接定义行（`[label]: url`）。
    pub const REFDEF: u8 = 12;
    /// 警告框 / callout（`> [!NOTE]`）。
    pub const ALERT: u8 = 13;
}

/// 顶层块类型。M1.1 的高度估算器按类型给初始高度。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockKind {
    Paragraph,
    /// H1–H6，括号里是级别。
    Heading(u8),
    CodeBlock,
    HtmlBlock,
    List,
    Quote,
    ThematicBreak,
    Table,
    FrontMatter,
    /// 引用式链接定义行：comrak 会把它消费掉 → 手动补成独立的块，
    /// 这样它在渲染视图里看得见、也改得了（见 `doc/defs.rs` 的 `scan_def_lines`）。
    RefDef,
    /// 警告框（callout）：comrak 的 `alerts` 扩展把 `> [!NOTE]` 解析成
    /// **顶层**节点（不是 BlockQuote）→ 必须单独认，否则会落到 `Other`。
    Alert,
    Other,
}

/// 一个顶层块在源文档中的位置。
#[derive(Debug, Clone, Copy)]
pub struct Block {
    pub kind: BlockKind,
    /// 1-based 行号，含。
    pub start_line: usize,
    /// 1-based 行号，含。
    pub end_line: usize,
    /// 块内容在文档中的字节区间 `[start_byte, end_byte)`，end 为 exclusive。
    pub start_byte: usize,
    pub end_byte: usize,
}

impl Block {
    /// 块在原文中的字节切片（保持原始换行符）。
    pub fn source<'a>(&self, doc: &'a Document) -> &'a str {
        &doc.text()[self.start_byte..self.end_byte]
    }
}

/// 一个块的元数据：前端估算高度所需的一切（不含 HTML）。
#[derive(Serialize, Clone, Debug)]
pub struct BlockMeta {
    /// 见 `kind` 模块。
    pub kind: u8,
    /// 源码行数。
    pub lines: u32,
    /// 源文字符数（用来估算段落的折行数）。
    pub chars: u32,
    /// 块起点的**全局** UTF-16 偏移。前端把块内偏移换算成全局偏移靠它。
    pub u16_start: u32,
    /// 块起始行号（1-based）。上下文栏显示“第 N 行”用。
    pub start_line: u32,
}

/// 整篇文档的块索引。
#[derive(Debug, Clone, Default)]
pub struct BlockIndex {
    pub blocks: Vec<Block>,
}

impl BlockIndex {
    /// 整篇解析一次，取顶层节点的 sourcepos 与类型。
    pub fn build(doc: &Document) -> Self {
        Self {
            blocks: parse_slice(doc.text()),
        }
    }

    /// 块数量。
    pub fn len(&self) -> usize {
        self.blocks.len()
    }

    pub fn is_empty(&self) -> bool {
        self.blocks.is_empty()
    }
}

/// 解析一段文本，返回**相对该切片**的顶层块。
///
/// 编辑后只重解析受影响的几个块（窗口重索引）用这个；
/// `BlockIndex::build` 是它的特例（切片 = 整篇，相对偏移 = 全局偏移）。
///
/// 坐标口径：字节相对切片起点，行号相对切片第一行（1-based）。
pub fn parse_slice(text: &str) -> Vec<Block> {
    parse_slice_with_state(text).0
}

/// 同 `parse_slice`，但多给一个信息：**切片里有没有没闭合的围栏代码块**。
///
/// 为什么非要问 comrak：围栏**没闭合**的代码块会一直吃到切片末尾，而 comrak
/// 给它的 sourcepos 终点停在**最后一个非空内容行**上 —— 跟"围栏正好闭合在
/// 那一行"在行号上完全一样 → 光看行号分不出"这个块是不是被切片切断了"。
/// comrak 自己知道（`NodeCodeBlock.closed`），别猜。
pub fn parse_slice_with_state(text: &str) -> (Vec<Block>, bool) {
    let arena = Arena::new();
    // 脚注定义：**留在原地**（comrak 默认会把它挪到文末、并丢掉没人引用的）。
    //
    // 我们要的是它的 sourcepos —— 脚注块的范围（首行 + 续行 + 缩进块）
    // **只有 comrak 知道**。自己按"到下一个空行为止"去猜 → 会把后面的
    // 标题 / 列表也吞进脚注块 → **块区间重叠** → `blocks_around` 挑错块
    // → 窗口重索引把索引写坏 → 编辑崩（CI 上真炸过）。
    //
    // 只影响**块索引**：脚注节点的 sourcepos 跟它在不在文末无关 ✓，
    // 渲染仍然用 `options()` → 两边的 sourcepos 语义一致 ✓。
    let mut opts = super::options();
    opts.parse.leave_footnote_definitions = true;
    let root = parse_document(&arena, text, &opts);
    let idx = TextIndex::new(text);
    let mut blocks: Vec<Block> = Vec::new();
    // 有没有**没闭合的围栏**代码块（它一定延伸到切片末尾之外）。
    let mut unclosed_fence = false;
    for c in root.children() {
        let ast = c.data.borrow();
        if let NodeValue::CodeBlock(ncb) = &ast.value {
            if ncb.fenced && !ncb.closed {
                unclosed_fence = true;
            }
        }
        let sp = ast.sourcepos;
        // 换不出来（理论上不会发生）就退化成"整段都是这一块"。
        let (mut s, e) = sp_bytes(
            &idx,
            sp.start.line,
            sp.start.column,
            sp.end.line,
            sp.end.column,
        )
        .unwrap_or((0, text.len()));
        let kind = kind_of(&ast.value);
        // 缩进代码块的 sourcepos 起点在**缩进之后** → 块源码丢了那几格缩进 →
        // 单独解析这一块就不是代码块了（渲染成段落），窗口重解析时也会跟整篇
        // 对不上（块结构必须是文本的函数）→ 起点拉回行首。
        if matches!(kind, BlockKind::CodeBlock) {
            s = idx.line_byte(sp.start.line).unwrap_or(s);
        }
        blocks.push(Block {
            kind,
            start_line: sp.start.line,
            end_line: sp.end.line,
            start_byte: s,
            end_byte: e,
        });
    }
    blocks.sort_by_key(|b| b.start_byte);
    // **引用式链接定义自己补成块**：comrak 把它**消费掉**（不产生节点）→
    // 光靠 AST 它不属于任何块 → 渲染视图里看不见、也改不了。
    //
    // 但**只认顶层块之外**的定义行：缩进在列表项里的定义行是**列表内容**，
    // 不是块起始（CommonMark）→ 单独成块会跟列表块**重叠**
    // → `blocks_around` 挑错块 → 窗口重索引把索引写坏（CI 上真炸过）。
    //
    // 脚注定义上面已经有块了（comrak 给的，范围更准）→ 这里不再补。
    //
    // ⚠️ 二分只能在**有序**的数组上做 → 只能拿 comrak 的块来查：
    // RefDef 追加在同一个 vec 尾部 → vec 立刻不再有序 → `partition_point`
    // 给出错的下标 → 落在段落里的定义行也会被收进来 → **块区间重叠**
    // （CI 上真炸过：重建里多出一个 (RefDef,44,44)，压在段落 (39,45) 上面）。
    let mut defs: Vec<Block> = Vec::new();
    for d in super::defs::scan_def_lines(text) {
        if d.is_footnote {
            continue;
        }
        // 二分找最后一个起点 ≤ d.start 的顶层块 → 落在它里面就跳过。
        let i = blocks.partition_point(|b| b.start_byte <= d.start);
        if i > 0 && d.start < blocks[i - 1].end_byte {
            continue;
        }
        defs.push(Block {
            kind: BlockKind::RefDef,
            start_line: idx.line_of_byte(d.start),
            end_line: idx.line_of_byte(d.end),
            start_byte: d.start,
            end_byte: d.end,
        });
    }
    blocks.extend(defs);
    // **按源码位置排序**：块序号必须跟源码一致——`u16_start` 单调递增是
    // 编辑偏移正确的前提（M2 实测踩过：偏移过期 → 编辑落到别的块里）。
    blocks.sort_by_key(|b| b.start_byte);
    (blocks, unclosed_fence)
}

/// comrak 的 sourcepos → 切片内的字节区间（start 含，end 不含）。
///
/// 口径来自实测（架构文档 4.1 节）：
/// - `start.column` 是首字节的 1-based 位置 → `byte = 行首 + (column - 1)`
/// - `end.column` 指向**末字节**的 1-based 位置 → `byte = 行首 + column`（exclusive）
fn sp_bytes(idx: &TextIndex, sl: usize, sc: usize, el: usize, ec: usize) -> Option<(usize, usize)> {
    if sl == 0 || el == 0 || sc == 0 || ec == 0 {
        return None;
    }
    let start = idx.line_byte(sl)? + (sc - 1);
    let end = idx.line_byte(el)? + ec;
    Some((start, end))
}

/// comrak 的 NodeValue → BlockKind。
fn kind_of(v: &NodeValue) -> BlockKind {
    match v {
        NodeValue::Paragraph => BlockKind::Paragraph,
        NodeValue::Heading(h) => BlockKind::Heading(h.level),
        NodeValue::CodeBlock(_) => BlockKind::CodeBlock,
        NodeValue::HtmlBlock(_) => BlockKind::HtmlBlock,
        NodeValue::List(_) => BlockKind::List,
        NodeValue::BlockQuote => BlockKind::Quote,
        NodeValue::ThematicBreak(_) => BlockKind::ThematicBreak,
        NodeValue::Table(_) => BlockKind::Table,
        NodeValue::FrontMatter(_) => BlockKind::FrontMatter,
        NodeValue::Alert(_) => BlockKind::Alert,
        _ => BlockKind::Other,
    }
}

/// BlockKind → 前端的数字编码。
pub fn kind_code(k: BlockKind) -> u8 {
    match k {
        BlockKind::Paragraph => kind::PARAGRAPH,
        BlockKind::Heading(1) => kind::H1,
        BlockKind::Heading(2) => kind::H2,
        BlockKind::Heading(3) => kind::H3,
        // H4/H5/H6 视觉上一样，按 H4 估高
        BlockKind::Heading(_) => kind::H4,
        // front matter 视觉上就是一段等宽代码，按代码块估高
        BlockKind::FrontMatter => kind::CODE,
        BlockKind::CodeBlock => kind::CODE,
        BlockKind::HtmlBlock => kind::HTML,
        BlockKind::List => kind::LIST,
        BlockKind::Quote => kind::QUOTE,
        BlockKind::ThematicBreak => kind::RULE,
        BlockKind::Table => kind::TABLE,
        BlockKind::RefDef => kind::REFDEF,
        BlockKind::Alert => kind::ALERT,
        BlockKind::Other => kind::OTHER,
    }
}

/// 块的元数据（前端算高度用）。
pub fn meta_of(doc: &Document, b: &Block) -> BlockMeta {
    // 代码块的两个围栏行（``` / ~~~）**不渲染成代码行**，
    // 算高度时必须扣掉，否则每个代码块都高估 2 行（实测约 44 px）。
    let lines = match b.kind {
        BlockKind::CodeBlock => {
            let src = b.source(doc);
            let n = (b.end_line - b.start_line + 1) as u32;
            match fence_state(src) {
                // 闭合围栏：扣开/闭两行；未闭合围栏只有开围栏一行要扣。
                Some(true) => n.saturating_sub(2),
                Some(false) => n.saturating_sub(1),
                None => n,
            }
        }
        _ => (b.end_line - b.start_line + 1) as u32,
    };
    // callout 的第一行是 `[!type]` 标记行（渲染成标题，不算正文行）→ 减掉。
    let lines = match b.kind {
        BlockKind::Alert => (b.end_line.saturating_sub(b.start_line)) as u32,
        _ => lines,
    };
    BlockMeta {
        kind: kind_code(b.kind),
        lines,
        chars: b.source(doc).chars().count() as u32,
        u16_start: doc.byte_to_utf16(b.start_byte) as u32,
        start_line: b.start_line as u32,
    }
}

/// 代码块源码是不是围栏块；是则返回 `Some(是否闭合)`。
///
/// 前导缩进 ≤ 3 列才算围栏（4 列/制表符是缩进代码块，哪怕内容以 ```` ``` ```` 开头）；
/// 末行是同字符、长度不短于开围栏且后面只有空白的围栏才算闭合。
fn fence_state(src: &str) -> Option<bool> {
    let first = src.lines().next()?;
    if super::defs::indent_cols(first) > 3 {
        return None;
    }
    let head = first.trim_start();
    let ch = head.chars().next().filter(|&c| c == '`' || c == '~')?;
    let open_len = head.chars().take_while(|&c| c == ch).count();
    if open_len < 3 {
        return None;
    }
    // 反引号围栏的 info string 不能含反引号（CommonMark）→ 不是围栏。
    if ch == '`' && head[open_len..].contains('`') {
        return None;
    }
    let last = src.trim_end_matches(['\r', '\n']).rsplit('\n').next()?;
    let tail = last.trim_start();
    let close_len = tail.chars().take_while(|&c| c == ch).count();
    let closed = close_len >= open_len
        && tail[close_len..].trim_matches([' ', '\t']).is_empty();
    Some(closed)
}

#[cfg(test)]
use comrak::nodes::AstNode;

/// 节点结构签名：**只含语义，不含位置**。
/// 用于「单块重解析 == 整篇解析」的一致性断言（md-bench 结论的自动化版）。
#[cfg(test)]
fn sig<'a>(node: &'a AstNode<'a>, out: &mut String) {
    for c in node.children() {
        let v = &c.data.borrow().value;
        out.push_str(&tag(v));
        out.push('\u{1}');
        sig(c, out);
    }
}

#[cfg(test)]
fn tag(v: &NodeValue) -> String {
    match v {
        NodeValue::Text(s) => format!("Text({})", s),
        NodeValue::Code(c) => format!("Code({})", c.literal),
        NodeValue::CodeBlock(cb) => format!("CodeBlock({})", cb.literal),
        NodeValue::HtmlBlock(hb) => format!("HtmlBlock({})", hb.literal),
        NodeValue::HtmlInline(h) => format!("HtmlInline({})", h),
        NodeValue::Heading(h) => format!("Heading({})", h.level),
        NodeValue::List(l) => format!("List({:?})", l.list_type),
        NodeValue::Item(l) => format!("Item({:?})", l.list_type),
        NodeValue::Link(l) => format!("Link({},{})", l.url, l.title),
        NodeValue::Image(l) => format!("Image({},{})", l.url, l.title),
        NodeValue::TaskItem(t) => format!("TaskItem({:?})", t.symbol),
        NodeValue::Paragraph => "Paragraph".into(),
        NodeValue::BlockQuote => "BlockQuote".into(),
        NodeValue::ThematicBreak(_) => "ThematicBreak".into(),
        NodeValue::Table(_) => "Table".into(),
        NodeValue::TableRow(_) => "TableRow".into(),
        NodeValue::TableCell => "TableCell".into(),
        NodeValue::SoftBreak => "SoftBreak".into(),
        NodeValue::LineBreak => "LineBreak".into(),
        NodeValue::Emph(_) => "Emph".into(),
        NodeValue::Strong(_) => "Strong".into(),
        NodeValue::Strikethrough(_) => "Strikethrough".into(),
        NodeValue::FootnoteDefinition(nfd) => format!("FootnoteDefinition({})", nfd.name),
        NodeValue::FootnoteReference(nfr) => format!("FootnoteReference({})", nfr.name),
        _ => "Other".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\
# 一级标题

正文段落，包含 **粗体**、*斜体*、`行内代码` 与 [链接](https://example.com)。

## 二级标题

> 引用块
> 第二行

- 列表项一
- 列表项二

1. 有序项

```rust
fn main() {
    println!(\"hi\");
}
```

| 列 A | 列 B |
| --- | --- |
| 1 | 2 |

---

![图片](img.png)

<div>原始 HTML</div>
";

    fn index_of(src: &str) -> (Document, BlockIndex) {
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        (doc, idx)
    }

    #[test]
    fn 块区间单调递增且不重叠() {
        let (_doc, idx) = index_of(SAMPLE);
        assert!(idx.len() >= 10, "块数太少：{}", idx.len());
        for w in idx.blocks.windows(2) {
            assert!(
                w[0].end_byte <= w[1].start_byte,
                "块区间重叠：{:?} 与 {:?}",
                w[0],
                w[1]
            );
            assert!(
                w[0].end_line < w[1].start_line,
                "块行区间重叠：{:?} 与 {:?}",
                w[0],
                w[1]
            );
        }
    }

    /// 块区间必须**不重叠**——`blocks_around` 靠这个前提挑块，
    /// 一旦重叠就挑错 → 窗口重索引把索引写坏 → 编辑崩（CI 上真炸过）。
    #[test]
    fn 畸形定义行不会跟段落重叠() {
        // 目标里有空白 → comrak 不认它是定义（是段落）→ 我们也不能认。
        let src = "   [c]: http://example.[g]: http://xom/c\n\n正文\n";
        let (_doc, idx) = index_of(src);
        for w in idx.blocks.windows(2) {
            assert!(
                w[0].end_byte <= w[1].start_byte,
                "块区间重叠：{:?} 与 {:?}",
                w[0],
                w[1]
            );
        }
    }

    /// 脚注定义的范围要**以 comrak 为准**：它后面的标题不能被并进脚注块。
    ///
    /// 自己按"到下一个空行为止"猜范围 → 会把标题/列表吞进脚注块
    /// → 块区间重叠 → `blocks_around` 挑错块 → 窗口重索引把索引写坏 → 编辑崩。
    #[test]
    fn 脚注定义后面的标题不并进脚注块() {
        let src = "[^f]: 脚注内容\n# 标题\n\n正文\n";
        let (_doc, idx) = index_of(src);
        for w in idx.blocks.windows(2) {
            assert!(
                w[0].end_byte <= w[1].start_byte,
                "块区间重叠：{:?} 与 {:?}",
                w[0],
                w[1]
            );
        }
        assert!(
            idx.blocks.iter().any(|b| b.kind == BlockKind::Heading(1)),
            "标题没单独成块：{:?}",
            idx.blocks
        );
    }

    /// 缩进代码块的块源码必须**含缩进**。
    ///
    /// 少了缩进 → 单独解析这一块就不是代码块了（渲染成段落），
    /// 窗口重解析时也会跟整篇对不上（块结构必须是文本的函数）。
    #[test]
    fn 缩进代码块的源码含缩进() {
        let src = "    缩进的代码\n\n正文\n";
        let (doc, idx) = index_of(src);
        let code = idx
            .blocks
            .iter()
            .find(|b| b.kind == BlockKind::CodeBlock)
            .expect("没有代码块");
        assert_eq!(code.start_byte, 0, "起点要拉回行首");
        assert_eq!(code.source(&doc), "    缩进的代码");
    }

    #[test]
    fn 块类型识别正确() {
        let (_doc, idx) = index_of(SAMPLE);
        let kinds: Vec<BlockKind> = idx.blocks.iter().map(|b| b.kind).collect();
        assert_eq!(kinds[0], BlockKind::Heading(1));
        assert_eq!(kinds[1], BlockKind::Paragraph);
        assert_eq!(kinds[2], BlockKind::Heading(2));
        assert_eq!(kinds[3], BlockKind::Quote);
        assert_eq!(kinds[4], BlockKind::List);
        assert_eq!(kinds[5], BlockKind::List); // 有序列表
        assert_eq!(kinds[6], BlockKind::CodeBlock);
        assert_eq!(kinds[7], BlockKind::Table);
        assert_eq!(kinds[8], BlockKind::ThematicBreak);
        assert_eq!(kinds[9], BlockKind::Paragraph); // 图片也是段落
        assert_eq!(kinds[10], BlockKind::HtmlBlock);
    }

    #[test]
    fn 切出的源码就是原文() {
        let (doc, idx) = index_of(SAMPLE);
        for b in &idx.blocks {
            let src = b.source(&doc);
            assert!(!src.is_empty(), "块 {:?} 切出来是空的", b);
            // 字节区间必须落在合法字符边界上
            assert!(doc.text().is_char_boundary(b.start_byte));
            assert!(doc.text().is_char_boundary(b.end_byte));
        }
        // 第一块是 "# 一级标题"
        assert_eq!(idx.blocks[0].source(&doc), "# 一级标题");
        // 代码块含围栏
        let code = idx.blocks[6].source(&doc);
        assert!(code.starts_with("```rust"), "代码块源码: {:?}", code);
        assert!(code.ends_with("```"), "代码块源码: {:?}", code);
    }

    #[test]
    fn 单块重解析与整篇解析结构一致() {
        // 这是 md-bench 结论（93.1% 一致）的自动化版：脚注关掉后应 100% 一致。
        let (doc, idx) = index_of(SAMPLE);
        let arena = Arena::new();
        let root = parse_document(&arena, doc.text(), &super::super::options());
        let full: Vec<String> = root
            .children()
            .map(|c| {
                let mut s = String::new();
                sig(c, &mut s);
                s
            })
            .collect();
        assert_eq!(idx.len(), full.len());

        for (i, b) in idx.blocks.iter().enumerate() {
            let block_src = b.source(&doc);
            let a2 = Arena::new();
            let r2 = parse_document(&a2, block_src, &super::super::options());
            let mut got = String::new();
            for c in r2.children() {
                sig(c, &mut got);
            }
            assert_eq!(
                got, full[i],
                "块 #{}（{:?}）单块解析与整篇解析结构不一致",
                i, block_src
            );
        }
    }

    #[test]
    #[allow(non_snake_case)]
    fn CRLF文件切块保留原始字节() {
        let src = SAMPLE.replace('\n', "\r\n");
        let (doc, idx) = index_of(&src);
        // 多行块里的换行符仍是 \r\n，没被改写成 \n
        let multi: Vec<&Block> = idx.blocks.iter().filter(|b| b.end_line > b.start_line).collect();
        assert!(!multi.is_empty(), "样本里应该有多行块");
        for b in &multi {
            let s = b.source(&doc);
            assert!(s.contains("\r\n"), "块 {:?} 的源码 {:?}", b, s);
            assert!(
                !s.replace("\r\n", "").contains('\n'),
                "块 {:?} 出现了裸 \\n：{:?}",
                b,
                s
            );
        }
        // 字节偏移按 CRLF 算，与原文切片严格吻合
        assert_eq!(
            &doc.text()[idx.blocks[0].start_byte..idx.blocks[0].end_byte],
            "# 一级标题"
        );
    }

    /// 跨版本 sourcepos 黄金数据：下面这张表是 **comrak 1.2.0** 的实测输出
    /// （md-bench/SRCCOL.txt）。本工程锁的是 1.1.0——如果两个版本的 sourcepos
    /// 语义有任何出入，这条断言会立刻炸掉，而不是等到虚拟化上线才发现偏移错位。
    #[test]
    fn sourcepos与comrak_1_2_0实测完全一致() {
        const GOLD: &str =
            "中文标题 **粗体** 测试\n第二行 `代码` 尾部\n\n- 列表项 **加粗**\n";
        // (节点类型, 起行列, 止行列)
        const EXPECT: &[(&str, usize, usize, usize, usize)] = &[
            ("Document", 1, 1, 4, 22),
            ("Paragraph", 1, 1, 2, 25),
            ("Text", 1, 1, 1, 13),
            ("Strong", 1, 14, 1, 23),
            ("Text", 1, 16, 1, 21),
            ("Text", 1, 24, 1, 30),
            ("SoftBreak", 1, 31, 1, 31),
            ("Text", 2, 1, 2, 10),
            ("Code", 2, 11, 2, 18),
            ("Text", 2, 19, 2, 25),
            ("List", 4, 1, 4, 22),
            ("Item", 4, 1, 4, 22),
            ("Paragraph", 4, 3, 4, 22),
            ("Text", 4, 3, 4, 12),
            ("Strong", 4, 13, 4, 22),
            ("Text", 4, 15, 4, 20),
        ];

        let arena = Arena::new();
        let root = parse_document(&arena, GOLD, &super::super::options());
        let mut got: Vec<(String, usize, usize, usize, usize)> = Vec::new();
        collect_pos(root, &mut got);

        assert_eq!(got.len(), EXPECT.len(), "节点数不一致：{:?}", got);
        for (g, e) in got.iter().zip(EXPECT.iter()) {
            assert_eq!(
                (g.0.as_str(), g.1, g.2, g.3, g.4),
                *e,
                "sourcepos 与 1.2.0 实测不一致"
            );
        }
    }

    /// 深度优先（前序）收集 (节点类型名, 起行, 起列, 止行, 止列)。
    fn collect_pos<'a>(node: &'a AstNode<'a>, out: &mut Vec<(String, usize, usize, usize, usize)>) {
        let ast = node.data.borrow();
        out.push((
            kind_name(&ast.value),
            ast.sourcepos.start.line,
            ast.sourcepos.start.column,
            ast.sourcepos.end.line,
            ast.sourcepos.end.column,
        ));
        for c in node.children() {
            collect_pos(c, out);
        }
    }

    fn kind_name(v: &NodeValue) -> String {
        match v {
            NodeValue::Document => "Document".into(),
            NodeValue::Paragraph => "Paragraph".into(),
            NodeValue::Text(_) => "Text".into(),
            NodeValue::Strong(_) => "Strong".into(),
            NodeValue::SoftBreak => "SoftBreak".into(),
            NodeValue::Code(_) => "Code".into(),
            NodeValue::List(_) => "List".into(),
            NodeValue::Item(_) => "Item".into(),
            _ => "Other".into(),
        }
    }

    /// 引用式链接定义行必须**单独成块**。
    ///
    /// comrak 会把定义行消费掉（不产生节点）→ 光靠 AST 它不属于任何块
    /// → 渲染视图里看不见、也改不了 → 手动补成独立的块。
    #[test]
    fn 引用定义行单独成块() {
        let src = "正文\n\n[doc]: https://example.com\n\n第二段\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        assert_eq!(idx.len(), 3, "块数不对：{:?}", idx);
        let def = idx
            .blocks
            .iter()
            .find(|b| b.kind == BlockKind::RefDef)
            .expect("定义行没有单独成块");
        assert_eq!(def.source(&doc), "[doc]: https://example.com");
        // 块区间不能重叠（重叠 → 编辑偏移会落到别的块里）
        for w in idx.blocks.windows(2) {
            assert!(
                w[0].end_byte <= w[1].start_byte,
                "块区间重叠：{:?} / {:?}",
                w[0],
                w[1]
            );
        }
    }

    /// 段落**中间**的 `[x]: url` 是段落的续行（CommonMark：定义不能打断段落）
    /// → 不能单独成块（否则与段落重叠 → 编辑偏移就废了）。
    #[test]
    fn 段落中间的定义行不算定义() {
        let src = "正文\n[doc]: https://example.com\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        assert_eq!(idx.len(), 1, "不该拆成两个块");
        assert_eq!(
            idx.blocks[0].source(&doc),
            "正文\n[doc]: https://example.com"
        );
    }

    #[test]
    fn 空文档没有块() {
        let (_doc, idx) = index_of("");
        assert!(idx.is_empty());
        let (_doc, idx) = index_of("\n\n   \n");
        assert!(idx.is_empty());
    }

    /// 代码块的两个围栏行不渲染成代码行 → 高度估算必须扣掉。
    #[test]
    fn 代码块的行数扣掉围栏() {
        let src = "```rust\nfn main() {}\nlet x = 1;\n```\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let code = idx
            .blocks
            .iter()
            .find(|b| b.kind == BlockKind::CodeBlock)
            .expect("应该有代码块");
        assert_eq!(meta_of(&doc, code).lines, 2, "围栏不该算成代码行");

        // 缩进代码块没有围栏 → 行数照旧
        let src2 = "正文\n\n    indented code\n    more code\n";
        let doc2 = Document::new(src2);
        let idx2 = BlockIndex::build(&doc2);
        let code2 = idx2
            .blocks
            .iter()
            .find(|b| b.kind == BlockKind::CodeBlock)
            .expect("应该有缩进代码块");
        assert_eq!(meta_of(&doc2, code2).lines, 2, "缩进代码块没有围栏");
    }

    /// comrak 行为实测（M3.2 的设计前提）：
    /// 引用式链接的定义写在**引用的后面**，同一次解析里照样解析成链接。
    /// → 渲染单块时可以把定义拼在块后面一起解析，不用挪偏移。
    #[test]
    fn 引用定义写在引用后面也能解析() {
        let src = "看这个 [文档][doc]。\n\n[doc]: https://example.com\n";
        let arena = Arena::new();
        let root = parse_document(&arena, src, &super::super::options());
        let mut got = String::new();
        for c in root.children() {
            sig(c, &mut got);
        }
        assert!(
            got.contains("Link(https://example.com,)"),
            "没有解析成链接：{}",
            got
        );
    }

    /// comrak 行为实测（M3.1 的设计前提），四条：
    /// 1. 定义写在引用后面也能解析成脚注引用；
    /// 2. 编号按**引用出现顺序**，不是定义顺序；
    /// 3. 定义会被**挪到文档末尾**（渲染时变成文末的脚注区）；
    /// 4. 没有被引用的定义会被丢弃（渲染不出来）。
    ///
    /// 注意：工程默认**关掉**脚注（见 `options()`），这里单独打开来观察行为。
    #[test]
    fn 脚注的四个实测行为() {
        let mut opts = super::super::options();
        opts.extension.footnotes = true;
        let src = "甲[^b] 乙[^a]\n\n[^a]: A 的内容\n\n[^b]: B 的内容\n";
        let arena = Arena::new();
        let root = parse_document(&arena, src, &opts);

        // 1 + 2：引用被识别，编号按引用出现顺序（先出现的引用拿 1）。
        let mut refs: Vec<(String, u32)> = Vec::new();
        collect_footnote_refs(root, &mut refs);
        assert_eq!(
            refs,
            vec![("b".to_string(), 1), ("a".to_string(), 2)],
            "脚注编号应按引用出现顺序"
        );

        // 3：定义被挪到文档末尾，顺序也按编号。
        let tails: Vec<String> = root
            .children()
            .skip(1)
            .map(|c| {
                let ast = c.data.borrow();
                let mut t = String::new();
                sig(c, &mut t);
                let _ = &ast;
                t
            })
            .collect();
        assert_eq!(tails.len(), 2, "两个定义都该被挪到末尾：{:?}", tails);
        assert!(
            tails[0].contains("B 的内容") && tails[1].contains("A 的内容"),
            "末尾顺序应跟编号一致（B 先）：{:?}",
            tails
        );

        // 4：没人引用的定义会被丢掉
        let arena2 = Arena::new();
        let root2 = parse_document(&arena2, "[^x]: 只有定义没人引用\n", &opts);
        assert!(
            root2.children().count() == 0,
            "未引用的脚注定义不该留在文档里：{}",
            root2.children().count()
        );
    }

    /// 收集脚注引用的 (标签, 编号)。
    fn collect_footnote_refs<'a>(node: &'a AstNode<'a>, out: &mut Vec<(String, u32)>) {
        let ast = node.data.borrow();
        if let NodeValue::FootnoteReference(ref nfr) = ast.value {
            out.push((nfr.name.clone(), nfr.ix));
        }
        for c in node.children() {
            collect_footnote_refs(c, out);
        }
    }

    #[test]
    fn 切片解析的偏移相对切片起点() {
        // 窗口重索引依赖这个口径：切片的第一个块必须从 0 开始。
        let src = "第一段\n\n第二段\n\n第三段\n";
        let blocks = parse_slice(src);
        assert_eq!(blocks.len(), 3);
        assert_eq!(blocks[0].start_byte, 0);
        assert_eq!(blocks[0].start_line, 1);
        assert_eq!(blocks[1].start_byte, "第一段\n\n".len());
        assert_eq!(blocks[1].start_line, 3);
        assert_eq!(blocks[2].end_byte, src.len() - 1); // 块内容不含行尾换行
        assert_eq!(blocks[2].end_line, 5);
        // 切出来的源码与原文吻合
        assert_eq!(&src[blocks[1].start_byte..blocks[1].end_byte], "第二段");
    }

    /// callout（`> [!NOTE]`）必须**单独成块**，而且是 Alert 而不是 Other。
    ///
    /// comrak 的 `alerts` 扩展把它解析成**顶层**节点（不是 BlockQuote）
    /// → `kind_of` 少一个分支就会落到 `Other` → 前端按别的块估高 → 滚动条长度错。
    #[test]
    fn callout单独成块且类型正确() {
        let src = "> [!NOTE]\n> 这是提示内容\n\n普通段落\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        assert_eq!(idx.len(), 2, "块数不对：{:?}", idx);
        let alert = idx
            .blocks
            .iter()
            .find(|b| b.kind == BlockKind::Alert)
            .expect("callout 没有单独成块");
        assert_eq!(alert.source(&doc), "> [!NOTE]\n> 这是提示内容");
        // 标记行不算正文行（高度估算用）
        assert_eq!(meta_of(&doc, alert).lines, 1);
        // 块区间不能与后面的段落重叠
        assert!(idx.blocks[0].end_byte <= idx.blocks[1].start_byte);
    }

    /// 前端的 KIND 表必须与 Rust 侧**逐项一致**。
    ///
    /// 两边不一致 = 高度估算走错分支 = 滚动条长度错（虚拟化最大的坑）。
    /// 这里直接读前端的源码比对，改了一边忘了另一边就会立刻炸。
    #[test]
    fn 前端KIND表与Rust一致() {
        let ts = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../web/src/virtual.ts"),
        )
        .expect("读不到 web/src/virtual.ts");
        for (name, code) in [
            ("PARAGRAPH", kind::PARAGRAPH),
            ("H1", kind::H1),
            ("H2", kind::H2),
            ("H3", kind::H3),
            ("H4", kind::H4),
            ("CODE", kind::CODE),
            ("HTML", kind::HTML),
            ("LIST", kind::LIST),
            ("QUOTE", kind::QUOTE),
            ("RULE", kind::RULE),
            ("TABLE", kind::TABLE),
            ("OTHER", kind::OTHER),
            ("REFDEF", kind::REFDEF),
            ("ALERT", kind::ALERT),
        ] {
            let needle = format!("{name}: {code},");
            assert!(ts.contains(&needle), "前端 KIND 表里没有 {needle}");
        }
    }

    /// 缩进 1–3 格的围栏仍是合法围栏：行数只扣开/闭两行（不是 3 行）。
    #[test]
    fn 缩进围栏的行数正确() {
        for src in [
            "  ```rust\nfn main() {}\n  ```\n",
            "   ~~~\ncode\n   ~~~\n",
            "   ```\ncode\n   ```\n",
        ] {
            let doc = Document::new(src);
            let idx = BlockIndex::build(&doc);
            let code = idx
                .blocks
                .iter()
                .find(|b| b.kind == BlockKind::CodeBlock)
                .expect("应该有代码块");
            assert_eq!(meta_of(&doc, code).lines, 1, "{src:?}");
        }

        // 未闭合围栏只有开围栏一行要扣（内容行保留）
        let doc = Document::new(" ```\nunclosed\n");
        let idx = BlockIndex::build(&doc);
        let code = idx
            .blocks
            .iter()
            .find(|b| b.kind == BlockKind::CodeBlock)
            .unwrap();
        assert_eq!(meta_of(&doc, code).lines, 1);

        // 4 列缩进（空格或 tab）是缩进代码块，哪怕内容以围栏记号开头也不能扣围栏行
        for src in ["    ```rust\n", "\t```rust\n", "    ~~~\n"] {
            let doc = Document::new(src);
            let idx = BlockIndex::build(&doc);
            let code = idx
                .blocks
                .iter()
                .find(|b| b.kind == BlockKind::CodeBlock)
                .unwrap();
            assert_eq!(meta_of(&doc, code).lines, 1, "{src:?}");
        }

        // 4 反引号 opener 里的一行 ``` 不是闭合围栏 → 内容行不能丢
        let doc = Document::new("````\n```\n");
        let idx = BlockIndex::build(&doc);
        let code = idx
            .blocks
            .iter()
            .find(|b| b.kind == BlockKind::CodeBlock)
            .unwrap();
        assert_eq!(meta_of(&doc, code).lines, 1, "内容行 ``` 不是闭合围栏");
    }
}
