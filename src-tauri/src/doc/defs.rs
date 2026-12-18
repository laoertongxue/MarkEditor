//! 文档级定义：脚注定义 + 引用式链接定义。
//!
//! 这两种定义都是**文档级**语义：引用在文档前面，定义在文档后面。
//! 按块切分渲染时 comrak 看不到别的块里的定义，引用会退化成字面文本
//! （md-bench 实测：开 footnotes 时 231/3344 块的单块解析与整篇解析不一致）。
//!
//! 做法（架构文档 3.4 节）：渲染某块时，把用到的定义**拼在块后面**一起解析。
//! 拼在**后面** → 块的行号列号不变 → `data-src`（块内 UTF-16）**一个偏移都不用改**。
//!
//! **只拼这块真的用到的定义**：整篇文档可能几百个定义，全拼上会让每一块的
//! 解析都变慢（2.6 MB 样本实测 464 个定义 → 按键→上屏 +2.9 ms）。
//!
//! 脚注编号：comrak 的编号是"引用在**整篇**里的出现顺序"，单块解析拿不到全局顺序
//! → 自己按整篇扫一遍算出全局编号，再改写渲染出来的 HTML 里的数字。

use std::collections::{HashMap, HashSet};

use super::model::Document;

/// 一个脚注定义（`[^label]: 内容`）。
#[derive(Clone, Debug)]
pub struct FootnoteDef {
    /// 标签（原文大小写）。
    pub label: String,
    /// 文档级编号（1 起，按**引用第一次出现**的顺序）。
    pub ix: u32,
    /// 定义在源文档中的字节区间 `[start, end)`。
    pub start: usize,
    pub end: usize,
}

/// 一个引用式链接定义（`[label]: url`）。
#[derive(Clone, Debug)]
pub struct RefDef {
    /// 标签（原文大小写）。
    pub label: String,
    /// 定义的字节区间 `[start, end)`（内容逐字取自原文，Model B）。
    pub start: usize,
    pub end: usize,
}

/// 文档级定义表。
#[derive(Clone, Debug, Default)]
pub struct DocDefs {
    pub footnotes: Vec<FootnoteDef>,
    pub refs: Vec<RefDef>,
    /// 小写标签 → `footnotes` 下标（同名取第一个，跟 comrak 一致）。
    fn_index: HashMap<String, usize>,
    /// 小写标签 → `refs` 下标。
    ref_index: HashMap<String, usize>,
}

/// 一块源码里用到的文档级定义标签（都转成小写）。
#[derive(Clone, Debug, Default)]
pub struct UsedDefs {
    /// 脚注标签（`[^x]` 里的 x）。
    pub footnotes: Vec<String>,
    /// 引用式链接标签（`[x]` 里的 x）。
    pub refs: Vec<String>,
}

/// 解析一行的开头：`[^label]:` 或 `[label]:`。
///
/// 返回 `(标签, 是不是脚注, 冒号后面的内容)`——都借用输入。
pub(crate) fn parse_def_line(body: &str) -> Option<(&str, bool, &str)> {
    let rest = body.strip_prefix('[')?;
    let is_footnote = rest.starts_with('^');
    let rest = if is_footnote { &rest[1..] } else { rest };
    let end = rest.find(']')?;
    let label = &rest[..end];
    let after = rest[end + 1..].strip_prefix(':')?;
    Some((label, is_footnote, after))
}

/// 一行上的定义（`[label]: url` / `[^label]: 内容`）。
#[derive(Clone, Debug)]
pub struct DefLine<'a> {
    /// 标签（原文大小写）。
    pub label: &'a str,
    /// 是不是脚注定义（`[^label]:`）。
    pub is_footnote: bool,
    /// 字节区间 `[start, end)`（不含行尾换行；脚注定义含它的续行）。
    pub start: usize,
    pub end: usize,
    /// 冒号后面的内容（同一行）。
    pub after: &'a str,
}

/// 标签合不合法（对齐 comrak 的 `link_label` / 脚注标签规则）。
///
/// 非空、不含未转义的方括号、不含空白、长度不超过 999。
fn label_ok(label: &str) -> bool {
    let l = label.trim();
    !l.is_empty() && !l.contains('[') && !l.contains(['\t', '\r', '\n']) && l.len() <= 999
}

/// 脚注标签不能含空白（comrak 的脚注定义扫描器排除了空格/制表符等；
/// 含空白的 `[^a b]:` 会被 comrak 当普通段落，我们也不能当脚注定义）。
fn footnote_label_ok(label: &str) -> bool {
    label_ok(label) && !label.chars().any(char::is_whitespace)
}

/// CommonMark 的缩进宽度（**列**，不是字节）。
///
/// 制表符推进到下一个 4 的倍数（CommonMark 0.30）→ `\t[a]: url` 是**缩进代码块**，
/// 不是顶层定义；按字节算会把它当成"1 字节缩进"→ 认成定义 → 跟代码块**重叠**。
pub(crate) fn indent_cols(line: &str) -> usize {
    let mut cols = 0usize;
    for ch in line.chars() {
        match ch {
            ' ' => cols += 1,
            '\t' => cols += 4 - (cols % 4),
            _ => break,
        }
    }
    cols
}

/// 一行的"块起始性质"——决定**下一行**能不能是顶层定义。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum LineKind {
    /// 空行 / 标题 / 围栏 / 分隔线 / HTML / 表格 / 定义行 → 下一行**开新块**。
    Block,
    /// 普通文字 → 段落开着 → 下一行只是**段落续行**。
    Para,
    /// 引用块 / 列表项 → 容器里的段落会**懒续行**把下一行吃掉。
    Container,
}

/// 这一行是不是**块起始**（标题 / 围栏 / 分隔线 / HTML / 表格 / setext 下划线）。
///
/// 这些行会**结束**一个段落 → 下一行重新开块 → 下一行可以是定义。
fn starts_block(content: &str) -> bool {
    // ATX 标题：`#`… 后跟空白或行尾
    if let Some(rest) = content.strip_prefix('#') {
        if rest.is_empty() || rest.starts_with([' ', '\t']) {
            return true;
        }
    }
    // 围栏代码块（反引号围栏的 info string 里不能有反引号 → 那种行只是普通文字）
    if fence_open_of(content).is_some() {
        return true;
    }
    // 分隔线：3 个以上同样的 `*` `-` `_`（中间只允许空白）
    if let Some(c) = content.chars().next() {
        if matches!(c, '*' | '-' | '_')
            && content.chars().filter(|&ch| ch == c).count() >= 3
            && content.chars().all(|ch| ch == c || ch == ' ' || ch == '\t')
        {
            return true;
        }
    }
    // setext 下划线：整行只有 `=`
    if !content.is_empty() && content.chars().all(|ch| ch == '=') {
        return true;
    }
    // HTML 块
    if let Some(rest) = content.strip_prefix('<') {
        if matches!(
            rest.chars().next(),
            Some('a'..='z' | 'A'..='Z' | '!' | '?' | '/')
        ) {
            return true;
        }
    }
    // 表格行
    content.starts_with('|')
}

/// 会**吃掉后续行**的"原样块"（代码块 / HTML 块）的起始性质。
///
/// 这类块的范围不止它自己那一行（围栏到闭合围栏、HTML 到空行或结束标签、
/// 缩进代码块到空行）→ **起点性质一变，后面那些行还是不是定义就可能跟着变**。
/// 只比 `LineKind` 不够：围栏行和 HTML 行都是 `Block`，但一个只吃到闭合围栏、
/// 另一个能一路吃到文末（fuzz 抓到的 bug：围栏行开头插 `<div>` → 后面脚注定义
/// 全落进 HTML 块里，定义表却没重扫）。
#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) enum Verbatim {
    /// 围栏代码块：围栏字符 + 围栏长度 + 后面有没有非空白内容。
    ///
    /// 后面有没有内容很关键：**闭合围栏后面只允许空白** → "```" 是闭合围栏，
    /// "```😀" 不是 → 同一个块的终点从这一行变成"一直到文末"
    /// （fuzz 真炸过：往闭合围栏后插一个 emoji → 后面的定义全落进代码块，
    /// 定义表却没重扫）。
    Fence(char, usize, bool),
    /// HTML 块：开标签名（决定终点：`script` 结束标签 / 空行）。
    Html(String),
    /// 缩进代码块（缩进 ≥ 4 列）→ 吃到空行为止。
    IndentedCode,
}

/// 这一行开的"原样块"是什么（不开则 `None`）。
///
/// 只管**可能吞掉后续行**的块；标题 / 分隔线 / 表格这类不吞行的块不在内
/// （它们的性质由 `LineKind` 管）。
pub(crate) fn verbatim_kind(line: &str) -> Option<Verbatim> {
    if indent_cols(line) >= 4 {
        return Some(Verbatim::IndentedCode);
    }
    let content = line.trim_start().trim_end_matches(['\r', '\n']);
    if let Some((c, n)) = fence_open_of(content) {
        // 围栏后面还有非空白 → 只能是开围栏（带 info string），不能当闭合围栏。
        let has_info = !content[n..].trim().is_empty();
        return Some(Verbatim::Fence(c, n, has_info));
    }
    if let Some(rest) = content.strip_prefix('<') {
        let tag: String = rest
            .chars()
            .take_while(|&ch| !matches!(ch, ' ' | '\t' | '>'))
            .collect();
        if matches!(
            tag.chars().next(),
            Some('a'..='z' | 'A'..='Z' | '!' | '?' | '/')
        ) {
            return Some(Verbatim::Html(tag.to_ascii_lowercase()));
        }
    }
    None
}

/// HTML 块的结束条件（CommonMark 的 7 类 → 归成三种）。
///
/// 扫描器**必须**认得 HTML 块：`<div>` 里的 ``` 是普通文字，不是围栏。
/// 不认 → 围栏状态从 HTML 块里"漏"出去，一直吃到文末 → 后面的定义行全被
/// 当成代码 → 块索引重建少块 / 增量跟重建对不上（fuzz 真炸过：seed=51）。
#[derive(Clone, Debug)]
enum HtmlEnd {
    /// type 6/7：遇到空行结束。
    BlankLine,
    /// type 2/3/4/5：遇到固定标记结束（`-->` / `?>` / `>` / `]]>`）。
    Marker(&'static str),
    /// type 1（`script` / `pre` / `style` / `textarea`）：遇到对应闭合标签结束。
    Tag(&'static str),
}

/// CommonMark 的 HTML 块 type 6 认的块级标签（spec 里那张表）。
const HTML_BLOCK_TAGS: &[&str] = &[
    "address",
    "article",
    "aside",
    "base",
    "basefont",
    "blockquote",
    "body",
    "caption",
    "center",
    "col",
    "colgroup",
    "dd",
    "details",
    "dialog",
    "dir",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "frame",
    "frameset",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "head",
    "header",
    "hr",
    "html",
    "iframe",
    "legend",
    "li",
    "link",
    "main",
    "menu",
    "menuitem",
    "nav",
    "noframes",
    "ol",
    "optgroup",
    "option",
    "p",
    "param",
    "search",
    "section",
    "summary",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "title",
    "tr",
    "track",
    "ul",
];

/// 这一行开不开一个 HTML 块（开则返回它的结束条件）。
///
/// 判据按 CommonMark 的 7 类尽量对齐；**必须精确**：判宽了（把 `"<dix~~~"`
/// 这种普通文字当成 HTML）会让后面直到空行的定义行被整片跳过 → 块索引少块。
/// `can_interrupt` = 上一行不是段落（type 7 不能打断段落，type 1–6 可以）。
fn html_block_start(content: &str, can_interrupt: bool) -> Option<HtmlEnd> {
    content.strip_prefix('<')?;
    let lower = content.to_ascii_lowercase();
    // type 1：`<script` / `<pre` / `<style` / `<textarea`（后面是空白 / `>` / 行尾）
    for tag in ["script", "pre", "style", "textarea"] {
        let head = format!("<{tag}");
        if lower.starts_with(&head) {
            let after = &lower[head.len()..];
            if after.is_empty() || after.starts_with([' ', '\t', '>']) {
                return Some(HtmlEnd::Tag(tag));
            }
        }
    }
    // type 2/3/5：注释 / 处理指令 / CDATA
    if content.starts_with("<!--") {
        return Some(HtmlEnd::Marker("-->"));
    }
    if content.starts_with("<?") {
        return Some(HtmlEnd::Marker("?>"));
    }
    if content.starts_with("<![CDATA[") {
        return Some(HtmlEnd::Marker("]]>"));
    }
    // type 4：`<!` + 字母（DOCTYPE 之类）→ 遇到 `>`
    if let Some(tail) = content.strip_prefix("<!") {
        if tail.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) {
            return Some(HtmlEnd::Marker(">"));
        }
    }
    // type 6：`<tag` / `</tag`，tag 必须是块级标签；后面只能是空白 / `>` / 行尾
    let after_name = if let Some(r) = lower.strip_prefix("</") {
        r
    } else { lower.strip_prefix('<')? };
    for tag in HTML_BLOCK_TAGS {
        if let Some(after) = after_name.strip_prefix(tag) {
            if after.is_empty() || after.starts_with([' ', '\t', '>']) {
                return Some(HtmlEnd::BlankLine);
            }
        }
    }
    // type 7：完整标签（开或闭）且后面只有空白（不能打断段落）
    if can_interrupt && complete_tag_only(content) {
        return Some(HtmlEnd::BlankLine);
    }
    None
}

/// 整行是不是一个**完整的标签**（type 7）：`<name …>` / `</name>`，后面只有空白。
///
/// 必须真按 CommonMark 的标签语法校验：`"<di|v>"` 看着像标签，其实 `|v` 不是合法属性
/// → comrak 当普通段落；我们要是当 HTML 块，它就会一路吞到文末（fuzz 抓过：
/// 被吞掉的那一段里的定义行全成了空洞）。
fn complete_tag_only(content: &str) -> bool {
    let s = content.trim_end();
    let Some(rest) = s.strip_prefix('<') else {
        return false;
    };
    let (rest, closing) = match rest.strip_prefix('/') {
        Some(r) => (r, true),
        None => (rest, false),
    };
    // 标签名：[A-Za-z][A-Za-z0-9-]*
    let name_len = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
        .count();
    let name = &rest[..name_len];
    if name.is_empty() || !name.starts_with(|c: char| c.is_ascii_alphabetic()) {
        return false;
    }
    let after = &rest[name_len..];
    if closing {
        // 闭合标签：`</name>`（中间允许空白）
        return after.trim_start_matches([' ', '\t']) == ">";
    }
    // 开标签：解析属性，必须以 `>` 或 `/>` 结束，且后面只有空白。
    parse_tag_attributes(after)
}

/// 解析开标签的属性部分；语法不合法或没到 `>` 就返回 false。
fn parse_tag_attributes(mut s: &str) -> bool {
    loop {
        let trimmed = s.trim_start_matches([' ', '\t']);
        if trimmed.is_empty() {
            return false;
        }
        if let Some(rest) = trimmed.strip_prefix("/>") {
            return rest.trim().is_empty();
        }
        if let Some(rest) = trimmed.strip_prefix('>') {
            return rest.trim().is_empty();
        }
        // 属性之间必须有空白分隔；没有空白 → 不是合法标签（比如 `"<di|v>"`）
        if trimmed.len() == s.len() {
            return false;
        }
        // 属性名：[A-Za-z_:][A-Za-z0-9_.:-]*
        let name_len = trimmed
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
            .count();
        if name_len == 0 || trimmed.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            return false;
        }
        let rest = &trimmed[name_len..];
        let rest = rest.trim_start_matches([' ', '\t']);
        let Some(value) = rest.strip_prefix('=') else {
            s = rest;
            continue;
        };
        let value = value.trim_start_matches([' ', '\t']);
        if let Some(quote) = value.chars().next().filter(|c| *c == '"' || *c == '\'') {
            match value[1..].find(quote) {
                Some(i) => s = &value[i + 2..],
                None => return false,
            }
        } else {
            // 裸值：不能含空白 / 引号 / `=` / `<` / `>` / 反引号
            let n = value
                .chars()
                .take_while(|c| !matches!(c, ' ' | '\t' | '"' | '\'' | '=' | '<' | '>' | '`'))
                .count();
            if n == 0 {
                return false;
            }
            s = &value[n..];
        }
    }
}

/// 这一行是不是满足 HTML 块的结束条件。
fn html_ends(content: &str, end: &HtmlEnd) -> bool {
    match end {
        HtmlEnd::BlankLine => false, // 非空行不会结束（空行在调用处单独处理）
        HtmlEnd::Marker(m) => content.contains(m),
        HtmlEnd::Tag(tag) => content.to_ascii_lowercase().contains(&format!("</{tag}")),
    }
}

/// 一行是不是 GFM 表格的**分隔行**（`| --- | :--: |`）。
pub(crate) fn is_table_delimiter(content: &str) -> bool {
    let s = content.trim();
    if !s.contains('|') {
        return false;
    }
    let inner = s.strip_prefix('|').unwrap_or(s);
    let inner = inner.strip_suffix('|').unwrap_or(inner);
    if inner.trim().is_empty() {
        return false;
    }
    inner.split('|').all(|cell| {
        let c = cell.trim();
        let c = c.strip_prefix(':').unwrap_or(c);
        let c = c.strip_suffix(':').unwrap_or(c);
        !c.is_empty() && c.chars().all(|ch| ch == '-')
    })
}

/// 这一行会不会**打断表格**（GFM：表格遇到空行或"另一个块级结构的开头"就结束）。
///
/// 注意不能用 `starts_block`：那个函数把以 `|` 开头的行也算块起始（为了判断
/// "下一行能不能是定义"），而表格行本身当然不能打断表格。
fn table_breaker(line: &str) -> bool {
    // 缩进 ≥ 4 列 → 缩进代码块，也能把表格打断。
    if indent_cols(line) >= 4 {
        return true;
    }
    let c = line.trim_start().trim_end_matches(['\r', '\n']);
    // ATX 标题 / 分隔线 / setext 下划线都走 starts_block；再补容器与围栏、
    // HTML。`|` 开头的行（表格行）不算。
    if c.starts_with('|') {
        return false;
    }
    starts_block(c) || starts_container(c) || fence_open_of(c).is_some() || {
        // HTML 块开头（表格行不可能以 `<` 开头）
        c.starts_with('<') && html_block_start(c, true).is_some()
    }
}

/// 这一行是不是**容器起始**（引用块 / 列表项）。
///
/// 容器里的段落会**懒续行**吃掉下一行（comrak 的 `add_text_to_container`：
/// 当前节点是段落、而容器没匹配上时，文本仍然加进那个段落）
/// → 下一行不是顶层定义。
fn starts_container(content: &str) -> bool {
    if content.starts_with('>') {
        return true;
    }
    let b = content.as_bytes();
    if b.is_empty() {
        return false;
    }
    // 无序列表：`-` / `+` / `*` 后跟空白或行尾
    if matches!(b[0], b'-' | b'+' | b'*') {
        return b.len() == 1 || b[1] == b' ' || b[1] == b'\t';
    }
    // 有序列表：1–9 位数字 + `.` 或 `)` + 空白
    let mut i = 0usize;
    while i < b.len() && i < 9 && b[i].is_ascii_digit() {
        i += 1;
    }
    if i > 0 && i < b.len() && (b[i] == b'.' || b[i] == b')') {
        return b.len() == i + 1 || b[i + 1] == b' ' || b[i + 1] == b'\t';
    }
    false
}

/// 这一行是不是**围栏代码块**的围栏行（``` / ~~~，3 个以上）。
///
/// 返回 `(围栏字符, 围栏长度)`。
fn fence_of(content: &str) -> Option<(char, usize)> {
    let c = content.chars().next()?;
    if c != '`' && c != '~' {
        return None;
    }
    let n = content.chars().take_while(|&ch| ch == c).count();
    if n < 3 {
        return None;
    }
    Some((c, n))
}

/// 这一行能不能**开**一个围栏代码块。
///
/// CommonMark：反引号围栏的 info string 里**不能有反引号** →
/// `"```rust~~~``"` 不是围栏，只是一行普通文字。按 `fence_of` 一律当围栏会漏掉
/// 它后面的定义行（围栏状态一路吃到文末 → 定义行全被当成代码 → 块索引出现空洞，
/// fuzz 真炸过：seed=413 step=21）。
fn fence_open_of(content: &str) -> Option<(char, usize)> {
    let (c, n) = fence_of(content)?;
    if c == '`' && content[n..].contains('`') {
        return None;
    }
    Some((c, n))
}

/// 这一行是什么（**不看前一行**）。
///
/// 定义行的判定要看前一行（定义不能打断段落），这里把"像定义的行"一律当成
/// `Block`——保守：定义行附近的重扫由 `refresh_defs` 的「编辑区里有定义行」
/// 那条规则兜住（宁可多扫一遍，也不能漏）。
pub(crate) fn line_kind(line: &str) -> LineKind {
    let body = line.trim_start();
    let content = body.trim_end_matches(['\r', '\n']);
    if content.trim().is_empty() {
        return LineKind::Block;
    }
    if starts_block(content) {
        return LineKind::Block;
    }
    if starts_container(content) {
        return LineKind::Container;
    }
    if parse_def_line(content).is_some() {
        return LineKind::Block;
    }
    if indent_cols(line) >= 4 {
        // 缩进代码块 → 它是一个块，段落没开着。
        return LineKind::Block;
    }
    LineKind::Para
}

/// 这一行是不是 comrak 意义上的「链接引用定义」？
///
/// 口径对齐 comrak 1.1.0（CommonMark 0.30）：
/// `[标签]: 目标` —— 目标是一串**不含空白**的字符（或 `<…>`），
/// 目标之后只能跟空白 + 可选的标题（`"…"` / `'…'` / `(…)`），然后行结束。
///
/// **判错的后果很重**：认成定义 → 它既在段落里、又单独成块 → **块区间重叠**
/// → `blocks_around` 挑错块 → 窗口重索引把索引写坏 → 编辑直接崩
/// （CI 上真炸过：`attempt to subtract with overflow`）。
fn is_link_ref_def(label: &str, after: &str) -> bool {
    if !label_ok(label) {
        return false;
    }
    let rest = after.trim_start_matches([' ', '\t']);
    // 目标：`<…>` 或一串不含空白的字符（括号要配平，反斜杠转义下一个字符）
    // `<…>` 里的目标**允许为空**（`[a]: <>` 是合法定义，CommonMark 0.30）→
    // 要记住是不是尖括号形式。
    let (dest, tail, angled) = if let Some(r) = rest.strip_prefix('<') {
        match r.find('>') {
            Some(i) if !r[..i].contains('<') => (&r[..i], &r[i + 1..], true),
            _ => return false,
        }
    } else {
        let b = rest.as_bytes();
        let mut i = 0usize;
        let mut depth = 0i32;
        while i < b.len() {
            match b[i] {
                b' ' | b'\t' => break,
                // 反斜杠只能转义**标点**（CommonMark）→ 转义空格不合法
                // （comrak 的 `manual_scan_link_url_2` 只认 `ispunct`）。
                b'\\' if i + 1 < b.len() && b[i + 1].is_ascii_punctuation() => i += 1,
                b'(' => depth += 1,
                b')' => {
                    if depth == 0 {
                        break;
                    }
                    depth -= 1;
                }
                _ => {}
            }
            i += 1;
        }
        (&rest[..i], &rest[i..], false)
    };
    if dest.is_empty() && !angled {
        return false;
    }
    // 目标之后：空白 + 可选标题，然后行结束
    let tail = tail.trim_start_matches([' ', '\t']);
    if tail.is_empty() {
        return true;
    }
    let close = match tail.as_bytes()[0] {
        b'"' => b'"',
        b'\'' => b'\'',
        b'(' => b')',
        _ => return false,
    };
    match tail[1..].find(close as char) {
        Some(i) => tail[i + 2..].trim().is_empty(),
        None => false,
    }
}

/// 扫出文档里所有**定义行**。
///
/// **只认块起始处的定义行**：段落中间的 `[x]: url` 是段落的**续行**
/// （CommonMark：链接引用定义不能打断段落）——认成定义会让它既在段落里、
/// 又单独成块 → **块区间重叠** → 编辑偏移就废了。
///
/// 跟 comrak 1.1.0 对齐的四条（架构文档 3.11.1）：
/// 1. 链接引用定义只在**段落开头**成立 → 上一行必须是"块起始"那一类
///    （空行 / 标题 / 围栏 / 分隔线 / HTML / 表格 / 另一个定义）；
///    上一行是普通文字（段落续行），或者是引用块 / 列表项
///    （容器里的段落会**懒续行**吃掉下一行）→ 都不是定义。
/// 2. 脚注定义**能打断段落**（comrak 的脚注扩展在 `open_new_blocks` 里
///    先于段落续行判定）→ 不看上一行。
/// 3. 缩进按**列**算（制表符推进到 4 的倍数）→ `\t[a]: url` 是缩进代码块。
/// 4. `<…>` 形式的目标允许为空（`[a]: <>` 是合法定义）。
///
/// 脚注定义的内容延续到空行 / 下一个脚注定义 / 块起始为止
/// → 那些续行不是块起始，也不算定义。
pub fn scan_def_lines(text: &str) -> Vec<DefLine<'_>> {
    let mut out = Vec::new();
    // 上一行留下的"块起始性质"——决定这一行能不能是定义。
    let mut prev = LineKind::Block;
    // 围栏代码块：里面的行全是代码，不是定义
    // （文档里贴 markdown 源码的代码块里常写着 `[a]: http://…`）。
    let mut fence: Option<(char, usize)> = None;
    // HTML 块：里面的 ``` / ~~~ 是普通文字，不能开围栏（否则围栏状态漏出去，
    // 一路吃到文末 → 后面的定义行全被当成代码）。
    let mut html: Option<HtmlEnd> = None;
    // 表格：comrak 的表格会把**空行之前的所有行**都当成表格行
    // （连不含 `|` 的行、连 `[a]: url` 这种定义行都吞）→ 里面的行一律是 Block、
    // 也不能开围栏 / 认定义。不认表格 → 表格后面的缩进代码块后面的定义行会被漏认
    // （fuzz 真炸过：seed=478 step=6）。
    let mut table = false;
    let mut byte = 0usize;
    let mut lines = text.split_inclusive('\n').peekable();

    while let Some(line) = lines.next() {
        let body = line.trim_start();
        let indent = line.len() - body.len();
        let cols = indent_cols(line);
        let content = body.trim_end_matches(['\r', '\n']);

        if content.trim().is_empty() {
            // 空行结束 type 6/7 的 HTML 块与表格。
            if matches!(html, Some(HtmlEnd::BlankLine)) {
                html = None;
            }
            table = false;
            prev = LineKind::Block;
            byte += line.len();
            continue;
        }

        // HTML 块里面 → 不是定义，也不能开 / 关围栏。
        if let Some(end) = &html {
            if html_ends(content, end) {
                html = None;
            }
            prev = LineKind::Block;
            byte += line.len();
            continue;
        }

        // 表格里面 → 表格行（不能是定义、不能开围栏）；
        // 但遇到"另一个块级结构"（标题 / 分隔线 / 围栏 / 列表 / 引用 / HTML）
        // 表格就结束 → 那一行要按正常逻辑处理。
        if table {
            if table_breaker(line) {
                table = false;
            } else {
                prev = LineKind::Block;
                byte += line.len();
                continue;
            }
        }
        // 表格开头：这一行有 `|`，下一行是分隔行。
        if content.contains('|') && cols <= 3 {
            let next_is_delim = lines
                .peek()
                .is_some_and(|n| is_table_delimiter(n.trim_end_matches(['\r', '\n'])));
            if next_is_delim {
                table = true;
                prev = LineKind::Block;
                byte += line.len();
                continue;
            }
        }

        // 围栏代码块里面 → 全是代码，不是定义。
        if let Some((fc, flen)) = fence {
            if let Some((c, n)) = fence_of(content) {
                if c == fc && n >= flen && content[n..].trim().is_empty() {
                    fence = None;
                }
            }
            prev = LineKind::Block;
            byte += line.len();
            continue;
        }

        // 这一行是不是定义？
        let mut def: Option<(bool, &str, &str)> = None;
        if cols <= 3 {
            if let Some((label, is_footnote, after)) = parse_def_line(content) {
                if is_footnote && !footnote_label_ok(label) {
                    // 含空白的 `[^a b]:` 不是脚注定义；comrak 会把它当普通链接
                    // 引用定义（标签含 `^`）→ 按链接定义收，定义行才不会从块里消失。
                    let link_label = &content[1..2 + label.len()];
                    if prev == LineKind::Block && is_link_ref_def(link_label, after) {
                        def = Some((false, link_label, after));
                    }
                } else {
                    let ok = if is_footnote {
                        // 脚注定义能打断段落 → 不看上一行。
                        true
                    } else {
                        // 链接引用定义不能打断段落 → 上一行必须是"块起始"那一类。
                        prev == LineKind::Block && is_link_ref_def(label, after)
                    };
                    if ok {
                        def = Some((is_footnote, label, after));
                    }
                }
            }
        }

        if let Some((is_footnote, label, after)) = def {
            let start = byte + indent;
            let mut end = start + content.len();
            byte += line.len();
            if is_footnote {
                // 脚注内容：首行 + 懒续行 + 缩进块。
                // 结束点：空行 / 下一个脚注定义 / 块起始（标题、列表、引用、围栏）。
                //
                // **链接定义行不是结束点**：CommonMark 里链接引用定义不能打断段落
                // → 它是脚注段落的**懒续行**，属于脚注，不单独成块。
                // （写成续行会让脚注内容变成「空洞」→ 窗口左端落进空洞
                //   → 单独解析那段会多出一个段落 → 块索引跟整篇重建对不上。）
                while let Some(next) = lines.peek() {
                    let nb = next.trim_start();
                    let ncontent = nb.trim_end_matches(['\r', '\n']);
                    if ncontent.trim().is_empty() {
                        break;
                    }
                    if indent_cols(next) <= 3 {
                        // 下一个脚注定义 → 结束当前脚注（它自己成一个定义）
                        if let Some((label, true, _)) = parse_def_line(ncontent) {
                            // 标签含空白的不算脚注定义（comrak 也不会在那里断开）
                            if !label.is_empty()
                                && !label.chars().any(char::is_whitespace)
                            {
                                break;
                            }
                        }
                        // 块起始（标题 / 列表 / 引用 / 围栏 / 分隔线 / HTML / 表格）
                        // → 结束当前脚注
                        if starts_block(ncontent) || starts_container(ncontent) {
                            break;
                        }
                    }
                    end += next.len();
                    byte += next.len();
                    lines.next();
                }
            }
            prev = LineKind::Block;
            out.push(DefLine {
                label,
                is_footnote,
                start,
                end,
                after,
            });
            continue;
        }

        // 不是定义 → 这一行是什么（决定下一行能不能是定义）。
        // type 7 的 HTML 块不能打断段落 → 先记住上一行是不是段落。
        let can_interrupt = prev != LineKind::Para;
        prev = if starts_block(content) {
            LineKind::Block
        } else if starts_container(content) {
            LineKind::Container
        } else if cols >= 4 {
            // 缩进 ≥ 4 列：这行要么是**缩进代码块**（段落没开着）→ 段落断了；
            // 要么是**段落的缩进续行**（段落还开着）→ 段落没断。
            //
            // 两种情况下"下一行能不能是定义"的答案**一样**：段落还开着 → 不能；
            // 缩进代码块 → 下一行开新段落，那行自己仍要靠 `prev` 判 → 还是 Block。
            // → `prev` 不变。
            //
            // ⚠️ 之前这里无条件写成 Block → 把"段落的缩进续行"当成了缩进代码块
            // → 段落明明还开着，下一行却被认成定义（CI 上真炸过：
            // 增量 (Paragraph,39,45) / 重建多出一个 (RefDef,44,44) 压在它上面）。
            prev
        } else {
            LineKind::Para
        };
        // 围栏代码块的开头（缩进 ≤ 3 列才算围栏，再多就是缩进代码块了）。
        // 不在围栏里时，才轮到 HTML 块：HTML 块里的围栏记号不算围栏。
        if cols <= 3 {
            if let Some((c, n)) = fence_open_of(content) {
                fence = Some((c, n));
            } else if let Some(end) = html_block_start(content, can_interrupt) {
                // 起始行自己就可能满足结束条件（`<!-- x -->` / `<!DOCTYPE html>`）。
                if !html_ends(content, &end) {
                    html = Some(end);
                }
            }
        }
        byte += line.len();
    }
    out
}

/// 扫出一段源码里用到的定义标签。
///
/// **保守取全**：所有 `[...]` 的内容都算上（多算几个无害——多拼一个定义只是慢一点），
/// 少算一个 → 那个链接就解析不出来（引用会退化成字面文本）。
///
/// 折叠式 `[文字][]` 的标签就是"文字" → 靠"所有 `[...]` 都算"这条规则天然覆盖。
pub fn used_labels(src: &str) -> UsedDefs {
    let mut out = UsedDefs::default();
    let b = src.as_bytes();
    let mut i = 0usize;
    while i < b.len() {
        if b[i] != b'[' {
            i += 1;
            continue;
        }
        let Some(close) = b[i + 1..].iter().position(|&c| c == b']') else {
            break;
        };
        let inner = &src[i + 1..i + 1 + close];
        if let Some(name) = inner.strip_prefix('^') {
            if !name.is_empty() {
                out.footnotes.push(name.to_lowercase());
            }
        }
        // `[^a b]` 这类含空白的标签不是脚注，但可能是标签带 `^` 的链接引用。
        if !inner.is_empty() {
            out.refs.push(inner.to_lowercase());
        }
        i = i + 1 + close + 1;
    }
    out
}

impl DocDefs {
    /// 扫一遍文档，收集两种定义，并算出脚注的**全局编号**。
    ///
    /// 编号规则跟 comrak 对齐：按**引用第一次出现**的顺序，只算有定义的标签
    /// （没有定义的引用会退化成字面文本，不参与编号）。
    pub fn scan(text: &str) -> DocDefs {
        let mut defs = DocDefs::default();
        // 定义行用**同一个扫描器**（块索引也用它 → 两边永远一致）。
        let found = scan_def_lines(text);

        // 脚注引用顺序：整篇扫一遍，跳过定义行自己的 `[^label]:`
        // （comrak 也是这么算的：定义行不算引用）。
        let def_starts: HashSet<usize> = found
            .iter()
            .filter(|d| d.is_footnote)
            .map(|d| d.start)
            .collect();
        let mut order: Vec<String> = Vec::new();
        let mut i = 0usize;
        while let Some(p) = text[i..].find("[^") {
            let at = i + p;
            let rest = &text[at + 2..];
            let Some(end) = rest.find(']') else { break };
            if !def_starts.contains(&at) {
                order.push(rest[..end].to_string());
            }
            i = at + 2 + end + 1;
        }

        for d in &found {
            let key = d.label.to_lowercase();
            if d.is_footnote {
                if !defs.fn_index.contains_key(&key) {
                    defs.fn_index.insert(key, defs.footnotes.len());
                    defs.footnotes.push(FootnoteDef {
                        label: d.label.to_string(),
                        ix: 0,
                        start: d.start,
                        end: d.end,
                    });
                }
            } else if !defs.ref_index.contains_key(&key) {
                defs.ref_index.insert(key, defs.refs.len());
                defs.refs.push(RefDef {
                    label: d.label.to_string(),
                    start: d.start,
                    end: d.end,
                });
            }
        }

        defs.assign_ix(&order);
        defs
    }

    /// 按引用出现顺序给脚注定义编号。
    fn assign_ix(&mut self, order: &[String]) {
        let defined: HashSet<String> = self
            .footnotes
            .iter()
            .map(|f| f.label.to_lowercase())
            .collect();
        let mut ix: HashMap<String, u32> = HashMap::new();
        let mut next = 0u32;
        for label in order {
            let key = label.to_lowercase();
            if !defined.contains(&key) || ix.contains_key(&key) {
                continue;
            }
            next += 1;
            ix.insert(key, next);
        }
        for f in &mut self.footnotes {
            f.ix = ix.get(&f.label.to_lowercase()).copied().unwrap_or(0);
        }
    }

    /// 按标签（小写）找脚注定义。
    pub fn footnote(&self, label: &str) -> Option<&FootnoteDef> {
        let i = *self.fn_index.get(&label.to_lowercase())?;
        self.footnotes.get(i)
    }

    /// 起点在某个字节偏移处的脚注定义（= 某块自己的定义）。
    pub fn footnote_at(&self, start: usize) -> Option<&FootnoteDef> {
        self.footnotes.iter().find(|d| d.start == start)
    }

    /// 渲染某块时拼在**后面**的定义原文。
    ///
    /// - 引用式链接定义：逐字取自原文（Model B）。
    /// - 脚注定义：只需要**标签**（内容用不着——`<li>` 的内容由定义块自己渲染）。
    /// - 脚注定义块自己：补一个**自引用**，否则 comrak 会把"没被引用的定义"丢掉
    ///   （自引用由 `self_ref` 单独拼，因为它不属于"这块引用到的标签"）。
    pub fn suffix(&self, doc: &Document, block_start: usize, used: &UsedDefs) -> String {
        let text = doc.text();
        let mut out = String::new();
        for label in &used.refs {
            let Some(&i) = self.ref_index.get(label) else {
                continue;
            };
            let d = &self.refs[i];
            out.push_str(&text[d.start..d.end]);
            out.push('\n');
        }
        for label in &used.footnotes {
            let Some(&i) = self.fn_index.get(label) else {
                continue;
            };
            let d = &self.footnotes[i];
            // 自己那一行不用重复拼（拼了 comrak 也会去重，但没必要）。
            if d.start == block_start {
                continue;
            }
            out.push_str(&format!("[^{}]: x\n", d.label));
        }
        out
    }

    /// 脚注定义块的自引用（让 comrak 别把这个定义丢掉）。
    pub fn self_ref(&self, block_start: usize) -> Option<String> {
        self.footnotes
            .iter()
            .find(|d| d.start == block_start)
            .map(|d| format!("[^{}]", d.label))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 整篇重扫一次要多久——这个数字决定"增量定义索引"值不值得做。
    ///
    /// release 实测跑在 CI 的 build job 里（`cargo test --release`，Linux）：
    /// 数字打在 CI 日志里；这里的断言只防"慢得离谱"。
    #[test]
    fn 整篇重扫耗时() {
        // 两个形状：真实样本的密度（2.4 MB / 约 900 个定义）和密 100 倍的极端情况。
        // filler 是一行行正常长度的正文（真实样本平均 55 字节/行），不是一整条长行。
        let line = "段落内容，测试用。\n";
        for (name, gap) in [("真实密度", 5_000usize), ("密 100 倍", 50)] {
            let filler = line.repeat(gap / line.len() + 1);
            let mut text = String::new();
            let mut i = 0usize;
            while text.len() < 2_400_000 {
                text.push_str(line);
                text.push_str(&format!(
                    "[a{i}]: http://example.com/x\n\n[^b{i}]: 脚注\n\n"
                ));
                text.push_str(&filler);
                i += 1;
            }
            let t = std::time::Instant::now();
            let defs = DocDefs::scan(&text);
            let ms = t.elapsed().as_secs_f64() * 1000.0;
            eprintln!(
                "整篇重扫（{name}）：{} 字节 {ms:.2} ms（{} 个定义）",
                text.len(),
                defs.refs.len() + defs.footnotes.len()
            );
            assert!(ms < 2000.0, "重扫慢得离谱：{ms:.2} ms");
        }
    }

    /// `"<di|v>"` 不是合法标签（`|` 不能出现在标签里）→ 不能当 HTML 块吞掉后面。
    ///
    /// fuzz 真炸过（seed=608 step=52）：扫描器把它当 HTML 块，一路吞到文末，
    /// 后面那一整段的定义行全成了空洞。
    #[test]
    fn 非法标签不算HTML块() {
        let text = "<di|v>\n[g]: <>\n后续文字\n";
        let defs = scan_def_lines(text);
        assert!(
            defs.iter().any(|d| d.label == "g"),
            "非法标签后面不该整片被当成 HTML：{:?}",
            defs
        );
    }

    /// 反引号围栏的 info string 里带反引号 → **不是围栏**（CommonMark）→
    /// 它不会把后面整篇都当成代码（否则后面的定义行全被吞掉、块索引出空洞）。
    ///
    /// fuzz 真炸过（seed=413 step=21）：文档里有一行 `"```rust~~~``"`，
    /// 扫描器当成了围栏开头，一路吃到文末。
    #[test]
    fn 反引号围栏的info里有反引号不算围栏() {
        let text = "```rust~~~``\n代码\n\n[a]: http://example.com/a\n\n正文\n";
        let defs = scan_def_lines(text);
        assert!(
            defs.iter().any(|d| d.label == "a"),
            "后面的定义行要认出来：{:?}",
            defs
        );
    }

    /// HTML 块里的围栏记号是**普通文字**，不能开围栏。
    ///
    /// 不认 HTML 块时，围栏状态会从 HTML 块里漏出去、一路吃到文末
    /// → 后面的定义行全被当成代码 → 块索引少一块 / 增量跟重建对不上
    /// （fuzz 真炸过：seed=51 step=12）。
    #[test]
    fn HTML块里的围栏不吞后面的定义() {
        let text = "<div>\n```\n代码\n`\n\n[a]: http://example.com/a\n\n正文\n";
        let defs = scan_def_lines(text);
        assert!(
            defs.iter().any(|d| d.label == "a"),
            "HTML 块结束后的定义行要认出来：{:?}",
            defs
        );
    }

    /// 注释 / 处理指令在**起始行就闭合**时，不能把后面的行都当成 HTML。
    #[test]
    fn 一行就闭合的HTML不吞后面的定义() {
        for text in [
            "<!-- x -->\n[a]: http://example.com/a\n",
            "<?xml version=\"1.0\"?>\n[a]: http://example.com/a\n",
            "<!DOCTYPE html>\n[a]: http://example.com/a\n",
        ] {
            let defs = scan_def_lines(text);
            assert!(
                defs.iter().any(|d| d.label == "a"),
                "起始行就闭合的 HTML 块后面，定义要认出来：{text:?} → {:?}",
                defs
            );
        }
    }

    /// 段落的**缩进续行**后面那一行仍然在段落里 → 不是定义。
    ///
    /// 缩进 ≥ 4 列的行有两种可能：**缩进代码块**（段落断了）或**段落的缩进续行**
    /// （段落没断）→ 两种情况下"下一行能不能是定义"的答案**一样**（都不能）→
    /// 上一行的性质不能变。之前无条件写成"块"→ 段落明明还开着，
    /// 下一行却被认成定义（CI 上差分 fuzz 真炸过：重建里多出一个
    /// `(RefDef,44,44)`，压在段落 `(39,45)` 上面）。
    #[test]
    fn 段落缩进续行后面不是定义() {
        let text = "正文\n    续行\n[a]: http://example.com/a\n";
        let defs = scan_def_lines(text);
        assert!(defs.is_empty(), "段落里的定义行不该被认成定义：{:?}", defs);
    }

    #[test]
    fn 扫出两种定义() {
        let text =
            "正文见 [文档][doc] 与脚注[^n]。\n\n[doc]: https://example.com\n\n[^n]: 脚注内容\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.refs.len(), 1, "应扫出一个引用式链接定义");
        assert_eq!(defs.footnotes.len(), 1, "应扫出一个脚注定义");
        assert_eq!(defs.footnotes[0].label, "n");
        assert_eq!(defs.refs[0].label, "doc");
        // 定义的内容逐字取自原文
        let doc = Document::new(text);
        assert_eq!(
            &doc.text()[defs.refs[0].start..defs.refs[0].end],
            "[doc]: https://example.com"
        );
    }

    #[test]
    fn 脚注编号按引用第一次出现的顺序() {
        // [^b] 先出现 → b 是 1 号，哪怕 [^b] 的定义写在后面
        let text = "甲[^b] 乙[^a]\n\n[^a]: A\n\n[^b]: B\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.footnote("b").unwrap().ix, 1);
        assert_eq!(defs.footnote("a").unwrap().ix, 2);
    }

    #[test]
    fn 没有定义的引用不参与编号() {
        let text = "甲[^x] 乙[^n]\n\n[^n]: N\n";
        let defs = DocDefs::scan(text);
        // [^x] 没有定义 → comrak 当字面文本 → 不占编号
        assert_eq!(defs.footnote("n").unwrap().ix, 1);
    }

    #[test]
    fn URL不在同一行的定义不收() {
        // 保守：残缺的定义拼进块里会被 comrak 当段落渲染出来 → 宁可解析不出来
        let text = "正文 [文档][doc]\n\n[doc]:\n  https://example.com\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.refs.len(), 0, "URL 换行的定义不该收");
    }

    /// comrak 不认的定义行，我们也不能认。
    ///
    /// 认成定义 → 它既在段落里、又单独成块 → **块区间重叠**
    /// → `blocks_around` 挑错块 → 窗口重索引把索引写坏 → 编辑崩。
    #[test]
    fn 目标里有空白的行不是定义() {
        // comrak：链接目标不能含空白 → 这一行是段落，不是定义。
        let text = "   [c]: http://example.[g]: http://xom/c\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.refs.len(), 0, "目标里有空白 → 不是定义");
    }

    #[test]
    fn 目标后有别的东西不是定义() {
        let text = "[a]: http://example.com junk\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.refs.len(), 0, "目标后有杂物 → 不是定义");
    }

    #[test]
    fn 带标题的定义仍然算定义() {
        let text = "[a]: http://example.com \"标题\"\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.refs.len(), 1, "带标题的定义要认");
    }

    #[test]
    fn 缩进四格以上的行不是定义() {
        let text = "正文\n\n    [doc]: https://example.com\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.refs.len(), 0, "缩进代码块里的行不算定义");
    }

    /// 脚注定义后面的**链接定义**是脚注内容的懒续行，不单独成定义。
    ///
    /// CommonMark：链接引用定义**不能打断段落** → 它是脚注段落的续行；
    /// 只有脚注定义能打断段落。
    ///
    /// 判错的后果：脚注块只覆盖首行 → 脚注内容成了「空洞」→ 窗口左端落进空洞
    /// → 单独解析那一段会多出一个段落 → 块索引跟整篇重建对不上（CI 上真炸过）。
    #[test]
    fn 脚注后面的链接定义是脚注的续行() {
        let text = "[^f]: 脚注内容\n[a]: http://x\n续行\n\n正文\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.footnotes.len(), 1, "脚注定义要认");
        assert_eq!(defs.refs.len(), 0, "链接定义在脚注段落里 → 不是定义");
        // 脚注定义的范围要盖住它的续行（否则内容成空洞）
        let f = &defs.footnotes[0];
        assert_eq!(
            f.end - f.start,
            "[^f]: 脚注内容\n[a]: http://x\n续行".len(),
            "脚注块没盖住续行"
        );
    }

    /// **相邻的两个脚注定义**是两个独立定义（脚注定义能打断段落）。
    #[test]
    fn 相邻两个脚注定义是两个定义() {
        let text = "[^a]: 甲\n[^b]: 乙\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.footnotes.len(), 2);
        assert_eq!(defs.footnotes[0].label, "a");
        assert_eq!(defs.footnotes[1].label, "b");
    }

    /// **性能关键**：后缀里只拼这块真的用到的定义。
    #[test]
    fn 后缀只拼用到的定义() {
        let text = "见[^a]\n\n[^a]: A\n\n[^b]: B\n";
        let doc = Document::new(text);
        let defs = DocDefs::scan(text);
        // 只引用了 [^a]
        let used = used_labels("见[^a]");
        let suffix = defs.suffix(&doc, 0, &used);
        assert!(suffix.contains("[^a]"), "该拼的没拼：{}", suffix);
        assert!(!suffix.contains("[^b]"), "不该拼的拼了：{}", suffix);
        // 引用式链接同理
        let used2 = used_labels("看 [文档][doc]");
        let suffix2 = defs.suffix(&doc, 0, &used2);
        assert!(suffix2.is_empty(), "没引用就不该拼：{}", suffix2);
    }

    #[test]
    fn 用到的标签识别() {
        let used = used_labels("甲[^Note-1] 乙[文字][Doc] 丙[折叠][]");
        assert_eq!(used.footnotes, vec!["note-1".to_string()]);
        // "[文字][Doc]" → 文字与 Doc 都算；"[折叠][]" → 折叠
        assert!(used.refs.contains(&"doc".to_string()));
        assert!(used.refs.contains(&"折叠".to_string()));
    }

    /// 脚注标签含空白不是定义（comrak 的脚注扫描器不认）；
    /// 否则定义行从块里消失、后续脚注编号错、引用被拼成坏链接。
    #[test]
    fn 脚注标签含空白不算定义() {
        for line in [
            "[^a b]: 空格标签\n",
            "[^a\tb]: 制表符\n",
            "[^a\u{3000}b]: 全角空格\n",
            "[^ ]: 只有空格\n",
            "[^]: 空标签\n",
        ] {
            let defs = DocDefs::scan(line);
            assert!(
                defs.footnotes.is_empty(),
                "{line:?} 不该算脚注定义：{:?}",
                defs.footnotes
            );
            assert!(scan_def_lines(line).iter().all(|d| !d.is_footnote), "{line:?}");
        }

        // 链接引用定义标签允许空格（不能误伤）
        let text = "[a b]: http://example.com\n\n正文 [a b]\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.refs.len(), 1, "带空格的链接标签要认：{:?}", defs.refs);
        assert_eq!(defs.refs[0].label, "a b");

        // 合法脚注旁边有空格标签：只认合法的那个，编号不错
        let text = "甲[^a b] 乙[^b]\n\n[^a b]: 空格标签\n\n[^b]: B\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.footnotes.len(), 1);
        assert_eq!(defs.footnotes[0].label, "b");
        assert_eq!(defs.footnotes[0].ix, 1, "空格标签不该占编号");
    }
}
