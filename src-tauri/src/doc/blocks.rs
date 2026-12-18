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
    /// 源文字符数（原始语义：字数统计 / 兼容旧前端）。
    pub chars: u32,
    /// 估算专用：可见文本字符数（去掉 Markdown 标记 / 链接 URL / 图片 /
    /// HTML 标签 / 引用与列表前缀 / checkbox；实体与转义按 1 字符）。
    /// Table 取各单元格可见字符最大值；Code 取内容字符数；Alert 不含 `[!TYPE]`。
    pub est_chars: u32,
    /// 顶层 List 块里的列表项数量（含任务项；非 List 为 0）。
    pub list_items: u32,
    /// 顶层 List 块里的最大嵌套深度（非 List 为 0）。
    pub list_depth: u32,
    /// Table 块列数（按分隔行数；非 Table 为 0）。
    pub table_cols: u32,
    /// Table 块里最大单元格的可见字符数（非 Table 为 0）。
    pub max_cell_chars: u32,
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

/// comrak AST 里的一处脚注定义（位置 + 规范化后的标签原文大小写）。
#[derive(Clone, Debug)]
pub(crate) struct AstFootnote {
    pub label: String,
    pub start: usize,
    pub end: usize,
}

/// 一次整篇解析的产物：顶层块 + 脚注定义位置 + 脚注引用顺序。
pub(crate) struct AstInfo {
    /// **只有 comrak 自己的顶层节点**（还没补 RefDef 块）。
    pub blocks: Vec<Block>,
    /// 切片里有没有没闭合的围栏代码块。
    pub unclosed_fence: bool,
    /// 文档里的脚注定义（按源码顺序；含容器里的定义；FM/HTML/代码里的不算）。
    pub footnotes: Vec<AstFootnote>,
    /// 脚注引用顺序：comrak 分配的全局编号 → 标签（按 ix 升序，去重）。
    pub footnote_order: Vec<String>,
}

/// 用 comrak 读一遍 AST：顶层块、脚注定义、脚注引用编号顺序。
///
/// 这是 `DocDefs`（脚注定义 / 引用顺序）与块索引的**共同真相**：
/// 行内代码 / 围栏 / 转义 / front matter 里的 `[^x]` 不会被 comrak 当成引用，
/// FM 里的 `[^f]:` 也不会变成定义（CORE-09）。
pub(crate) fn ast_info(text: &str) -> AstInfo {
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

    // 脚注定义 + 脚注引用（引用带 comrak 分配的文档级 ix）。
    let mut footnotes: Vec<AstFootnote> = Vec::new();
    let mut refs: Vec<(u32, String)> = Vec::new();
    collect_ast_footnotes(root, &idx, &mut footnotes, &mut refs);
    refs.sort_by_key(|(ix, _)| *ix);
    let mut footnote_order: Vec<String> = Vec::new();
    for (_, name) in refs {
        if !footnote_order
            .iter()
            .any(|n| n.to_lowercase() == name.to_lowercase())
        {
            footnote_order.push(name);
        }
    }

    AstInfo {
        blocks,
        unclosed_fence,
        footnotes,
        footnote_order,
    }
}

fn collect_ast_footnotes<'a>(
    node: &'a comrak::nodes::AstNode<'a>,
    idx: &TextIndex,
    footnotes: &mut Vec<AstFootnote>,
    refs: &mut Vec<(u32, String)>,
) {
    for c in node.children() {
        {
            let ast = c.data.borrow();
            match &ast.value {
                NodeValue::FootnoteDefinition(nfd) => {
                    let sp = ast.sourcepos;
                    if let Some((s, e)) = sp_bytes(
                        idx,
                        sp.start.line,
                        sp.start.column,
                        sp.end.line,
                        sp.end.column,
                    ) {
                        footnotes.push(AstFootnote {
                            label: nfd.name.clone(),
                            start: s,
                            end: e,
                        });
                    }
                }
                NodeValue::FootnoteReference(nfr) if nfr.ix > 0 => {
                    refs.push((nfr.ix, nfr.name.clone()));
                }
                _ => {}
            }
        }
        collect_ast_footnotes(c, idx, footnotes, refs);
    }
}

/// 同 `parse_slice`，但多给一个信息：**切片里有没有没闭合的围栏代码块**。
///
/// 为什么非要问 comrak：围栏**没闭合**的代码块会一直吃到切片末尾，而 comrak
/// 给它的 sourcepos 终点停在**最后一个非空内容行**上 —— 跟"围栏正好闭合在
/// 那一行"在行号上完全一样 → 光看行号分不出"这个块是不是被切片切断了"。
/// comrak 自己知道（`NodeCodeBlock.closed`），别猜。
pub fn parse_slice_with_state(text: &str) -> (Vec<Block>, bool) {
    let info = ast_info(text);
    let mut blocks = info.blocks;
    // **引用式链接定义自己补成块**：comrak 把它**消费掉**（不产生节点）→
    // 光靠 AST 它不属于任何块 → 渲染视图里看不见、也改不了。
    //
    // 但**只认顶层块之外**的定义行：缩进在列表项 / 引用块里的定义行是**容器内容**，
    // 不是块起始（CommonMark）→ 单独成块会跟容器块**重叠**
    // → `blocks_around` 挑错块 → 窗口重索引把索引写坏（CI 上真炸过）。
    //
    // 脚注定义上面已经有块了（comrak 给的，范围更准）→ 这里不再补。
    //
    // ⚠️ 二分只能在**有序**的数组上做；`blocks` 来自 comrak、已按起点排序。
    // 候选定义的整个区间 `[start, end)` 都不能跟任何块重叠（多行定义的续行
    // 可能被别的块盖住，只查起点会造出重叠块）。
    let mut defs: Vec<Block> = Vec::new();
    for d in super::defs::scan_def_lines(text) {
        if d.is_footnote || d.start >= d.end {
            continue;
        }
        if overlaps_sorted(&blocks, d.start, d.end) {
            continue;
        }
        defs.push(Block {
            kind: BlockKind::RefDef,
            start_line: idx_line_of_byte(text, d.start),
            end_line: idx_line_of_byte(text, d.end),
            start_byte: d.start,
            end_byte: d.end,
        });
    }
    blocks.extend(defs);
    // **按源码位置排序**：块序号必须跟源码一致——`u16_start` 单调递增是
    // 编辑偏移正确的前提（M2 实测踩过：偏移过期 → 编辑落到别的块里）。
    blocks.sort_by_key(|b| b.start_byte);
    merge_table_width_comments(&mut blocks, text);
    (blocks, info.unclosed_fence)
}

/// 纯表格列宽注释：`<!-- mo-cols: 180,0 -->`（只允许空白/数字/逗号）。
fn is_mo_cols_comment(src: &str) -> bool {
    let s = src.trim();
    let Some(rest) = s.strip_prefix("<!--") else {
        return false;
    };
    let Some(inner) = rest.strip_suffix("-->") else {
        return false;
    };
    let Some(vals) = inner.trim().strip_prefix("mo-cols:") else {
        return false;
    };
    vals.chars()
        .all(|c| c.is_ascii_digit() || c == ',' || c.is_whitespace())
}

/// 把**紧跟表格的纯 `mo-cols` 列宽注释**并进前一个 Table 块（UX-02）。
///
/// 前端 `tableSetColWidth` 把 `<!-- mo-cols: 180,0 -->` 追加在表格源码末尾；
/// comrak 把它解析成独立 HtmlBlock → 幽灵块 + 高度，表格块源码又不含注释 →
/// `tableColWidths` 读不到。这里把紧邻的纯列宽注释并回 Table 块：
/// 块数不增、源码含注释、渲染仍是 table + 注释；其它 HTML 注释块不受影响。
fn merge_table_width_comments(blocks: &mut Vec<Block>, text: &str) {
    let mut i = 0usize;
    while i + 1 < blocks.len() {
        let table = blocks[i];
        let next = blocks[i + 1];
        if table.kind == BlockKind::Table
            && next.kind == BlockKind::HtmlBlock
            && is_mo_cols_comment(&text[next.start_byte..next.end_byte])
        {
            let gap = &text[table.end_byte..next.start_byte];
            // 中间只允许换行 / 空白（表格行与注释之间最多隔一个空行）
            if gap.trim().is_empty() && gap.matches('\n').count() <= 2 {
                blocks[i].end_byte = next.end_byte;
                blocks[i].end_line = next.end_line;
                blocks.remove(i + 1);
                continue;
            }
        }
        i += 1;
    }
}

/// `blocks` 已按起点排序；`[start, end)` 有没有跟其中任何块重叠。
pub(crate) fn overlaps_sorted(blocks: &[Block], start: usize, end: usize) -> bool {
    let i = blocks.partition_point(|b| b.start_byte <= start);
    if i > 0 && blocks[i - 1].end_byte > start {
        return true;
    }
    blocks.get(i).is_some_and(|b| b.start_byte < end)
}

/// 字节偏移 → 1-based 行号（小块/定义用，轻量）。
/// 偏移偶尔来自规范化扫描的估算（CRLF/转义）；落到字符中间时向下取整到字符边界，
/// 不能让切片 panic（R-01 真机：`[a]:\r\n中`）。
fn idx_line_of_byte(text: &str, byte: usize) -> usize {
    let mut at = byte.min(text.len());
    while at > 0 && !text.is_char_boundary(at) {
        at -= 1;
    }
    1 + text[..at].matches('\n').count()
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
    let src = b.source(doc);
    let lines = match b.kind {
        BlockKind::CodeBlock => {
            let n = (b.end_line - b.start_line + 1) as u32;
            match fence_state(src) {
                // 闭合围栏：扣开/闭两行；未闭合围栏只有开围栏一行要扣。
                Some(true) => n.saturating_sub(2),
                Some(false) => n.saturating_sub(1),
                None => n,
            }
        }
        // 列宽注释并进 Table 后扩了 end_line，但注释不是表格行；估算器按 lines-2 算数据行，
        // 不扣掉会让每张拖过列宽的表 +1 行（EST-01：实际 141px / 估 180.7px）。
        BlockKind::Table => {
            let n = (b.end_line - b.start_line + 1) as u32;
            let comments = src
                .lines()
                .filter(|l| {
                    let t = l.trim_start();
                    t.starts_with("<!--") && t.contains("mo-cols")
                })
                .count() as u32;
            n.saturating_sub(comments)
        }
        _ => (b.end_line - b.start_line + 1) as u32,
    };
    // callout 的第一行是 `[!type]` 标记行（渲染成标题，不算正文行）→ 减掉。
    let lines = match b.kind {
        BlockKind::Alert => (b.end_line.saturating_sub(b.start_line)) as u32,
        _ => lines,
    };
    let (list_items, list_depth) = if b.kind == BlockKind::List {
        list_metrics(src)
    } else {
        (0, 0)
    };
    let (table_cols, max_cell_chars) = if b.kind == BlockKind::Table {
        table_metrics(src)
    } else {
        (0, 0)
    };
    BlockMeta {
        kind: kind_code(b.kind),
        lines,
        chars: src.chars().count() as u32,
        est_chars: estimate_visible_chars(src, b.kind),
        list_items,
        list_depth,
        table_cols,
        max_cell_chars,
        u16_start: doc.byte_to_utf16(b.start_byte) as u32,
        start_line: b.start_line as u32,
    }
}

/// 估算专用：一块源码的**可见文本字符数**（用于折行估算，不是字数统计真值）。
///
/// 口径：
/// - 段落 / 标题 / 引用 / 列表：去掉 Markdown 标记（强调、反引号、链接语法、
///   引用 `>`、列表 marker、checkbox），链接只留文字，图片 alt+URL 都不算；
///   实体 `&copy;` 与转义 `\*` 各算 1 个字符；HTML 标签去掉、标签间文字保留；
/// - Alert：去掉 `[!TYPE]` 标记行；
/// - Code / FrontMatter：按内容字符数（去掉围栏行 / 缩进；不计行尾换行）；
/// - Table：取各单元格可见字符的最大值（分隔行与 `mo-cols` 注释不算）；
/// - HTML：去注释 / 标签 / 属性，只数文本（实体算 1）。
pub(crate) fn estimate_visible_chars(src: &str, kind: BlockKind) -> u32 {
    match kind {
        BlockKind::CodeBlock => code_visible_chars(src),
        BlockKind::FrontMatter => src
            .chars()
            .filter(|c| *c != '\n' && *c != '\r')
            .count() as u32,
        BlockKind::Table => table_metrics(src).1,
        BlockKind::HtmlBlock => count_visible_plain(src),
        BlockKind::List => block_visible_chars(src, false),
        BlockKind::Quote => block_visible_chars(src, false),
        BlockKind::Alert => block_visible_chars(src, true),
        _ => estimate_inline_visible(src),
    }
}

/// HTML 文本的可见字符：去注释 / 标签，实体算 1（不解析 Markdown 标记）。
fn count_visible_plain(src: &str) -> u32 {
    let b = src.as_bytes();
    let mut i = 0usize;
    let mut n = 0usize;
    while i < b.len() {
        if b[i] == b'<' {
            if src[i..].starts_with("<!--") {
                match src[i + 4..].find("-->") {
                    Some(e) => {
                        i = i + 4 + e + 3;
                        continue;
                    }
                    None => break,
                }
            }
            if let Some(e) = src[i..].find('>') {
                let inner = &src[i + 1..i + e];
                if inner.starts_with(|c: char| {
                    c.is_ascii_alphabetic() || matches!(c, '/' | '!' | '?')
                }) {
                    i += e + 1;
                    continue;
                }
            }
            n += 1;
            i += 1;
            continue;
        }
        if b[i] == b'&' {
            if let Some(len) = entity_len(&src[i..]) {
                n += 1;
                i += len;
                continue;
            }
        }
        let ch = src[i..].chars().next().unwrap();
        if ch != '\r' {
            n += 1;
        }
        i += ch.len_utf8();
    }
    n as u32
}

/// 一段 HTML 实体（`&copy;` / `&#169;` / `&#x1F600;`）的长度；不是实体返回 None。
fn entity_len(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    if b.first() != Some(&b'&') {
        return None;
    }
    let mut i = 1usize;
    if i < b.len() && b[i] == b'#' {
        i += 1;
        if i < b.len() && matches!(b[i], b'x' | b'X') {
            i += 1;
        }
    }
    let start = i;
    while i < b.len() && i - start < 32 && b[i].is_ascii_alphanumeric() {
        i += 1;
    }
    if i == start || i >= b.len() || b[i] != b';' {
        return None;
    }
    Some(i + 1)
}

/// 行内 Markdown 的可见字符数：去标记 / URL / 图片，保留可见文字。
fn estimate_inline_visible(src: &str) -> u32 {
    let s = src;
    let b = s.as_bytes();
    let mut i = 0usize;
    let mut n = 0usize;
    while i < b.len() {
        match b[i] {
            b'\\' => {
                if i + 1 < b.len() && b[i + 1].is_ascii_punctuation() {
                    n += 1;
                    i += 2;
                } else {
                    n += 1;
                    i += 1;
                }
            }
            b'`' => {
                let run = b[i..].iter().take_while(|&&c| c == b'`').count();
                let mut j = i + run;
                let mut closed = None;
                while j < b.len() {
                    if b[j] == b'`' {
                        let r = b[j..].iter().take_while(|&&c| c == b'`').count();
                        if r == run {
                            closed = Some(j);
                            break;
                        }
                        j += r;
                    } else {
                        j += 1;
                    }
                }
                if let Some(close) = closed {
                    let mut content = &s[i + run..close];
                    if content.len() >= 2
                        && content.starts_with(' ')
                        && content.ends_with(' ')
                        && !content.trim().is_empty()
                    {
                        content = &content[1..content.len() - 1];
                    }
                    n += content.chars().filter(|c| *c != '\r').count();
                    i = close + run;
                } else {
                    n += run;
                    i += run;
                }
            }
            b'!' if i + 1 < b.len() && b[i + 1] == b'[' => {
                if let Some((_, end)) = parse_link_like(s, i + 1) {
                    // 图片：alt 与 URL 都不算可见文字（图本身不折行）
                    i = end;
                } else {
                    n += 1;
                    i += 1;
                }
            }
            b'[' => {
                if i + 1 < b.len() && b[i + 1] == b'^' {
                    // 脚注引用：可见的是上标编号 ≈ 1 个字符
                    if let Some(close) = find_unescaped(&s[i + 2..], b']') {
                        n += 1;
                        i = i + 2 + close + 1;
                        continue;
                    }
                    n += 1;
                    i += 1;
                } else if let Some((inner, end)) = parse_link_like(s, i) {
                    n += estimate_inline_visible(inner) as usize;
                    i = end;
                } else {
                    n += 1;
                    i += 1;
                }
            }
            b'<' => {
                if let Some(close) = s[i..].find('>') {
                    let inner = &s[i + 1..i + close];
                    if inner.contains("://") || (inner.contains('@') && !inner.contains(' ')) {
                        // 自动链接：URL 本身就是可见文字
                        n += inner.chars().count();
                        i += close + 1;
                        continue;
                    }
                    if inner.starts_with(|c: char| {
                        c.is_ascii_alphabetic() || matches!(c, '/' | '!' | '?')
                    }) {
                        // HTML 标签（连同属性）不算可见文字
                        i += close + 1;
                        continue;
                    }
                }
                n += 1;
                i += 1;
            }
            b'&' => {
                if let Some(len) = entity_len(&s[i..]) {
                    n += 1;
                    i += len;
                } else {
                    n += 1;
                    i += 1;
                }
            }
            // 强调 / 删除线标记：成对标记本身不可见
            b'*' => i += 1,
            b'~' if i + 1 < b.len() && b[i + 1] == b'~' => i += 2,
            // 下划线：词内下划线（snake_case）是可见字符，其余当强调标记
            b'_' => {
                let prev_alnum = i > 0 && (b[i - 1] as char).is_ascii_alphanumeric();
                let next_alnum = b
                    .get(i + 1)
                    .is_some_and(|c| (*c as char).is_ascii_alphanumeric());
                if prev_alnum && next_alnum {
                    n += 1;
                }
                i += 1;
            }
            b'\r' => i += 1,
            _ => {
                let ch = s[i..].chars().next().unwrap();
                n += 1;
                i += ch.len_utf8();
            }
        }
    }
    n as u32
}

/// 找 `c` 的位置（跳过反斜杠转义）。
fn find_unescaped(s: &str, c: u8) -> Option<usize> {
    let b = s.as_bytes();
    let mut i = 0usize;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() {
            i += 2;
            continue;
        }
        if b[i] == c {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// 从 `start` 处的 `[` 解析 `[文字](url)` / `[文字][ref]` / `[文字]`。
/// 返回 `(文字部分, 整个语法结束位置)`。
fn parse_link_like(s: &str, start: usize) -> Option<(&str, usize)> {
    let b = s.as_bytes();
    if b.get(start) != Some(&b'[') {
        return None;
    }
    let mut depth = 1usize;
    let mut j = start + 1;
    let mut close = None;
    while j < b.len() {
        match b[j] {
            b'\\' if j + 1 < b.len() && b[j + 1].is_ascii_punctuation() => j += 2,
            b'[' => {
                depth += 1;
                j += 1;
            }
            b']' => {
                depth -= 1;
                if depth == 0 {
                    close = Some(j);
                    break;
                }
                j += 1;
            }
            _ => j += 1,
        }
    }
    let close = close?;
    let inner = &s[start + 1..close];
    let after = close + 1;
    if b.get(after) == Some(&b'(') {
        let mut pdepth = 1i32;
        let mut k = after + 1;
        let mut quote: Option<u8> = None;
        while k < b.len() {
            let c = b[k];
            if let Some(q) = quote {
                if c == b'\\' {
                    k += 2;
                    continue;
                }
                if c == q {
                    quote = None;
                }
                k += 1;
                continue;
            }
            match c {
                b'\\' => k += 2,
                b'"' | b'\'' => {
                    quote = Some(c);
                    k += 1;
                }
                b'(' => {
                    pdepth += 1;
                    k += 1;
                }
                b')' => {
                    pdepth -= 1;
                    if pdepth == 0 {
                        return Some((inner, k + 1));
                    }
                    k += 1;
                }
                _ => k += 1,
            }
        }
        None
    } else if b.get(after) == Some(&b'[') {
        let label_end = find_unescaped(&s[after + 1..], b']')?;
        Some((inner, after + 1 + label_end + 1))
    } else {
        // 快捷引用 / 字面方括号：只算里面文字
        Some((inner, close + 1))
    }
}

/// `^\s*(?:[-*+]|\d+[.)])\s` 的列表项标记；返回 marker 及后面空白之后的内容。
fn strip_list_marker(s: &str) -> Option<&str> {
    let b = s.as_bytes();
    if b.is_empty() {
        return None;
    }
    if matches!(b[0], b'-' | b'+' | b'*') {
        if b.len() > 1 && matches!(b[1], b' ' | b'\t') {
            return Some(s[1..].trim_start_matches([' ', '\t']));
        }
        return None;
    }
    let mut i = 0usize;
    while i < b.len() && i < 9 && b[i].is_ascii_digit() {
        i += 1;
    }
    if i > 0
        && i + 1 < b.len()
        && matches!(b[i], b'.' | b')')
        && matches!(b[i + 1], b' ' | b'\t')
    {
        return Some(s[i + 1..].trim_start_matches([' ', '\t']));
    }
    None
}

/// 去掉行首的引用 / 列表 / checkbox 前缀与缩进。
fn strip_block_prefixes(mut s: &str) -> &str {
    loop {
        let t = s.trim_start();
        let rest = if let Some(r) = t.strip_prefix('>') {
            Some(r.strip_prefix([' ', '\t']).unwrap_or(r))
        } else if let Some(r) = strip_list_marker(t) {
            Some(r)
        } else if t.starts_with("[ ] ") || t.starts_with("[x] ") || t.starts_with("[X] ") {
            Some(&t[4..])
        } else {
            None
        };
        match rest {
            Some(r) => s = r,
            None => return t,
        }
    }
}

/// List / Quote / Alert 的可见字符数：逐行去掉容器前缀再按行内规则数。
fn block_visible_chars(src: &str, alert: bool) -> u32 {
    let mut visible = String::new();
    for line in src.lines() {
        let mut s = line.trim_start();
        while let Some(r) = s.strip_prefix('>') {
            s = r.strip_prefix([' ', '\t']).unwrap_or(r);
        }
        if alert && s.starts_with("[!") {
            if let Some(end) = s.find(']') {
                let after = s[end + 1..].trim_start();
                if !after.is_empty() {
                    if !visible.is_empty() {
                        visible.push('\n');
                    }
                    visible.push_str(after);
                }
                continue;
            }
        }
        let rest = strip_block_prefixes(s);
        if !visible.is_empty() {
            visible.push('\n');
        }
        visible.push_str(rest);
    }
    estimate_inline_visible(&visible)
}

/// 代码块内容字符数（去掉围栏行 / 缩进代码的 4 列缩进；不计行尾换行）。
fn code_visible_chars(src: &str) -> u32 {
    let fenced = fence_state(src);
    let lines: Vec<&str> = src.lines().collect();
    let start = if fenced.is_some() { 1 } else { 0 };
    let end = if fenced == Some(true) && lines.len() > 1 {
        lines.len() - 1
    } else {
        lines.len()
    };
    let mut n = 0usize;
    for line in &lines[start.min(lines.len())..end] {
        let l = if fenced.is_none() {
            strip_indent_cols(line, 4)
        } else {
            line
        };
        n += l.chars().filter(|c| *c != '\r').count();
    }
    n as u32
}

/// 去掉行首最多 `cols` 列缩进（空格 1 列、tab 到下一个 4 的倍数）。
fn strip_indent_cols(line: &str, cols: usize) -> &str {
    let mut used = 0usize;
    for (i, ch) in line.char_indices() {
        match ch {
            ' ' if used < cols => used += 1,
            '\t' if used < cols => used = (used / 4 + 1) * 4,
            _ => return &line[i..],
        }
    }
    ""
}

/// List 块的 `(item 数, 最大嵌套深度)`：按 `^\s*(?:[-*+]|\d+[.)])\s` 扫行，
/// 用列表 marker 的缩进做栈算深度（含任务项）。
fn list_metrics(src: &str) -> (u32, u32) {
    let mut items = 0u32;
    let mut max_depth = 0u32;
    let mut stack: Vec<usize> = Vec::new();
    for line in src.lines() {
        let trimmed = line.trim_start();
        if strip_list_marker(trimmed).is_none() {
            continue;
        }
        let ind = super::defs::indent_cols(line);
        while stack.last().is_some_and(|&x| x >= ind) {
            stack.pop();
        }
        stack.push(ind);
        items += 1;
        max_depth = max_depth.max(stack.len() as u32);
    }
    (items, max_depth)
}

/// 按未转义的 `|` 切表格单元格（去掉首尾 `|` 与每个 cell 两端空白）。
fn split_table_cells(line: &str) -> Vec<&str> {
    let s = line.trim();
    let s = s.strip_prefix('|').unwrap_or(s);
    let b = s.as_bytes();
    let mut end = s.len();
    if end > 0 && b[end - 1] == b'|' {
        let mut bs = 0usize;
        let mut k = end - 1;
        while k > 0 && b[k - 1] == b'\\' {
            bs += 1;
            k -= 1;
        }
        if bs.is_multiple_of(2) {
            end -= 1;
        }
    }
    let s = &s[..end];
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    while i < s.len() {
        if s.as_bytes()[i] == b'\\' && i + 1 < s.len() {
            i += 2;
            continue;
        }
        if s.as_bytes()[i] == b'|' {
            out.push(s[start..i].trim());
            start = i + 1;
        }
        i += 1;
    }
    out.push(s[start..].trim());
    out
}

/// Table 块的 `(列数, 最大单元格可见字符数)`：列数按分隔行数；
/// 单元格字符去掉行内标记（链接只算文字），跳过 `mo-cols` 注释行。
fn table_metrics(src: &str) -> (u32, u32) {
    let mut cols = 0u32;
    let mut max_cell = 0u32;
    for line in src.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with("<!--") {
            continue;
        }
        let cells = split_table_cells(line);
        if super::defs::is_table_delimiter(t) {
            if cols == 0 {
                cols = cells.len() as u32;
            }
            continue;
        }
        for c in cells {
            let n = estimate_inline_visible(c);
            if n > max_cell {
                max_cell = n;
            }
        }
    }
    (cols, max_cell)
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
    use crate::doc::defs::DocDefs;
    use crate::doc::render::render_block;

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

    /// UX-02：紧跟 Table 的纯 `mo-cols` 列宽注释并入 Table 块源码
    /// （块数不增、kind 仍 Table、source 含注释、渲染 table+注释、无幽灵 HtmlBlock）。
    #[test]
    fn mo_cols注释并入表格块() {
        let tables = [
            "| a | b |\n| --- | --- |\n| 1 | 2 |\n<!-- mo-cols: 180,0 -->",
            "| a | b |\n| --- | --- |\n| 1 | 2 |\n<!-- mo-cols: 180,0 -->\n",
            "| a | b |\n| --- | --- |\n| 1 | 2 |\n\n<!-- mo-cols: 180,0 -->\n",
            "| a | b |\r\n| --- | --- |\r\n| 1 | 2 |\r\n<!-- mo-cols: 180,0 -->\r\n",
        ];
        for src in tables {
            let doc = Document::new(src);
            let idx = BlockIndex::build(&doc);
            assert_eq!(idx.len(), 1, "{src:?} 应只有 1 个 Table 块：{:?}", idx.blocks);
            let b = idx.blocks[0];
            assert_eq!(b.kind, BlockKind::Table, "{src:?}");
            assert_eq!(b.start_byte, 0, "{src:?}");
            assert_eq!(b.end_byte, src.trim_end_matches(['\r', '\n']).len(), "{src:?}");
            let block_src = b.source(&doc);
            assert!(
                block_src.contains("<!-- mo-cols: 180,0 -->"),
                "{src:?} 块源码要含注释：{block_src:?}"
            );
            assert!(block_src.contains("| 1 | 2 |"), "{src:?}: {block_src:?}");
            assert_eq!(meta_of(&doc, &b).kind, kind::TABLE, "{src:?}");
            let html = render_block(&doc, &b, &DocDefs::scan(src));
            assert!(html.contains("<table"), "{src:?} 渲染缺 table：{html}");
            assert!(
                html.contains("<!-- mo-cols: 180,0 -->"),
                "{src:?} 渲染缺注释：{html}"
            );
            assert!(!html.contains("data-sourcepos"), "{src:?}: {html}");
            assert!(html.contains("data-src=\"0:"), "{src:?} data-src 不对：{html}");
        }
    }

    /// UX-02 边界：其它 HTML 注释块 / 无表格的 mo-cols 注释不并块。
    #[test]
    fn 其他HTML注释不并入表格块() {
        let src = "| a | b |\n| --- | --- |\n<!-- 普通注释 -->\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        assert_eq!(idx.len(), 2, "普通注释仍应是独立 HtmlBlock：{:?}", idx.blocks);
        assert_eq!(idx.blocks[1].kind, BlockKind::HtmlBlock);
        assert_eq!(
            idx.blocks[1].source(&doc),
            "<!-- 普通注释 -->",
            "普通注释不能被吞进表格"
        );

        let src = "<!-- mo-cols: 180,0 -->\n\n正文\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        assert_eq!(idx.blocks[0].kind, BlockKind::HtmlBlock, "无表格时不并块");
        assert_eq!(idx.blocks[1].kind, BlockKind::Paragraph);

        // 注释和表格之间隔了正文 → 不并
        let src = "| a | b |\n| --- | --- |\n\n段落\n\n<!-- mo-cols: 180,0 -->\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        assert_eq!(idx.len(), 3, "{:?}", idx.blocks);
        assert_eq!(idx.blocks[2].kind, BlockKind::HtmlBlock);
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

    /// 估算专用字段：est_chars 去 Markdown 标记 / 长 URL / 图片 / HTML 标签，
    /// 实体与转义按 1 字符；chars 保留原始语义。
    #[test]
    fn 估算可见字符去掉标记链接图片() {
        let src = "见 [链接](https://example.com/a/very/long/path/that/wraps/forever) 尾巴";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let m = meta_of(&doc, &idx.blocks[0]);
        assert_eq!(m.est_chars, "见 链接 尾巴".chars().count() as u32);
        assert!(
            m.chars > 50 && m.est_chars < 10,
            "长 URL 段落：chars={} est_chars={}",
            m.chars,
            m.est_chars
        );

        let src = "前文 ![示例图片](https://example.com/a/very/long/image.png) 后文";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let m = meta_of(&doc, &idx.blocks[0]);
        assert_eq!(
            m.est_chars,
            "前文  后文".chars().count() as u32,
            "图片 alt+URL 都不算"
        );

        let cases: &[(&str, &str)] = &[
            ("A &copy; B", "A © B"),
            ("a\\*b", "a*b"),
            ("&#169;", "©"),
            ("`code_x_y` 与 a_b_c", "code_x_y 与 a_b_c"),
            ("**粗体** and *em*", "粗体 and em"),
            ("<span>HTML</span> 标题", "HTML 标题"),
            ("[文字][doc]", "文字"),
        ];
        for &(src, visible) in cases {
            let doc = Document::new(src);
            let idx = BlockIndex::build(&doc);
            let m = meta_of(&doc, &idx.blocks[0]);
            assert_eq!(
                m.est_chars,
                visible.chars().count() as u32,
                "src={src:?} visible={visible:?}"
            );
        }

        // HTML 块：标签/注释不算，标签之间文字算
        let src = "<div class=\"very-long-class-name\">你好 &copy; 世界</div>\n";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let m = meta_of(&doc, &idx.blocks[0]);
        assert_eq!(m.kind, kind::HTML);
        assert_eq!(m.est_chars, "你好 © 世界".chars().count() as u32);
    }

    /// 估算：List / Quote / Alert / Code 的可见字符、列表项数与深度。
    #[test]
    fn 估算列表引用Alert与代码块() {
        let src = "- [ ] 任务一\n- [x] 任务二\n  - 嵌套";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let m = meta_of(&doc, &idx.blocks[0]);
        assert_eq!(m.kind, kind::LIST);
        assert_eq!(m.list_items, 3, "含任务项：{m:?}");
        assert_eq!(m.list_depth, 2, "{m:?}");
        assert_eq!(
            m.est_chars,
            "任务一\n任务二\n嵌套".chars().count() as u32,
            "列表前缀 / checkbox 去掉：{m:?}"
        );

        let src = "> 引用\n> 第二行";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let m = meta_of(&doc, &idx.blocks[0]);
        assert_eq!(m.est_chars, "引用\n第二行".chars().count() as u32);
        assert_eq!((m.list_items, m.list_depth), (0, 0));

        let src = "> [!NOTE]\n> 提示内容";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let m = meta_of(&doc, &idx.blocks[0]);
        assert_eq!(m.kind, kind::ALERT);
        assert_eq!(m.est_chars, "提示内容".chars().count() as u32, "不含 [!NOTE]");

        let src = "```rust\nlet x = 1;\n```";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let m = meta_of(&doc, &idx.blocks[0]);
        assert_eq!(m.kind, kind::CODE);
        assert_eq!(m.est_chars, "let x = 1;".chars().count() as u32, "围栏行不算");

        let src = "    indented\n    more";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let m = meta_of(&doc, &idx.blocks[0]);
        assert_eq!(m.kind, kind::CODE);
        assert_eq!(m.est_chars, "indentedmore".chars().count() as u32, "缩进去掉");
    }

    /// 列表/表格元数据字段 + serde 字段名（前端按 snake_case 读取）。
    #[test]
    fn 列表与表格元数据字段() {
        let src = "- 一\n  - 二\n    - 三\n- [x] 四";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let m = meta_of(&doc, &idx.blocks[0]);
        assert_eq!((m.list_items, m.list_depth), (4, 3), "{m:?}");

        let src = "| a | b |\n| --- | --- |\n| 长文本 | x |";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        let m = meta_of(&doc, &idx.blocks[0]);
        assert_eq!((m.table_cols, m.max_cell_chars), (2, 3), "{m:?}");
        assert_eq!(m.est_chars, 3, "Table 的 est_chars 取最大单元格");

        // 带 mo-cols 注释的合并表格：列数 / 单元格字符不受注释影响
        let src = "| a | b |\n| --- | --- |\n| [链接](https://example.com/very/long) | x |\n<!-- mo-cols: 180,0 -->";
        let doc = Document::new(src);
        let idx = BlockIndex::build(&doc);
        assert_eq!(idx.len(), 1);
        let m = meta_of(&doc, &idx.blocks[0]);
        assert_eq!(m.table_cols, 2);
        assert_eq!(m.max_cell_chars, 2, "链接只算可见文字：{m:?}");
        assert_eq!(m.est_chars, 2);

        // 非 List / Table 字段为 0
        let doc = Document::new("正文\n\n> 引用\n");
        let idx = BlockIndex::build(&doc);
        for b in &idx.blocks {
            let m = meta_of(&doc, b);
            assert_eq!(
                (m.list_items, m.list_depth, m.table_cols, m.max_cell_chars),
                (0, 0, 0, 0),
                "{m:?}"
            );
        }

        // serde 输出字段名（snake_case，原样进前端）
        let json = serde_json::to_string(&m).unwrap();
        for k in [
            "est_chars",
            "list_items",
            "list_depth",
            "table_cols",
            "max_cell_chars",
        ] {
            assert!(json.contains(&format!("\"{k}\":")), "serde 输出缺 {k}: {json}");
        }
    }
}
