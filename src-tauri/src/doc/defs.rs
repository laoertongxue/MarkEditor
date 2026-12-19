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

use comrak::nodes::NodeValue;
use comrak::{parse_document, Arena};

use super::blocks::BlockKind;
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
    // 标签：反斜杠转义下一个标点（`[a\]]: url`），未转义的 `[` 不合法（CommonMark）。
    let b = rest.as_bytes();
    let mut i = 0usize;
    while i < b.len() {
        match b[i] {
            b'\\' => {
                i += 1;
                if i < b.len() && b[i].is_ascii_punctuation() {
                    i += 1;
                }
            }
            b']' => break,
            b'[' => return None,
            _ => i += 1,
        }
        if i > 1000 {
            return None;
        }
    }
    if i >= b.len() || b[i] != b']' {
        return None;
    }
    let label = &rest[..i];
    let after = rest[i + 1..].strip_prefix(':')?;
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
fn starts_block(content: &str, can_interrupt: bool) -> bool {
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
    // `$$` 数学块围栏：能打断段落 / 脚注续行，下一行重新开块（R-05）。
    if is_math_fence(content) {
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
    // HTML 块：必须走和扫描器同一套精确判据（CORE-06）。
    // 以前把 `<` + 字母一律当块起始 → `<del>text` / `<span>text` 被当成 HTML 块，
    // 下一行普通段落里的 `[a]: url` 就被误认成定义、渲染成链接。
    if html_block_start(content, can_interrupt).is_some() {
        return true;
    }
    // 表格行**不算**块起始：`| hello` 是段落；真表格由 scan 的 table 状态处理
    // （下一行是分隔行才算）。
    false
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
    /// `$$` 数学块（单独一行的 `$$` 开、单独一行的 `$$` 闭）→ 吃到闭合行为止。
    Math,
}

/// 单独一行的 `$$`（CommonMark 扩展的数学块围栏；`$$a$$` 是行内公式，不算）。
fn is_math_fence(content: &str) -> bool {
    let Some(rest) = content.strip_prefix("$$") else {
        return false;
    };
    !rest.starts_with('$') && rest.chars().all(|c| c == ' ' || c == '\t')
}

/// 这一行开的"原样块"是什么（不开则 `None`）。
///
/// 只管**可能吞掉后续行**的块；标题 / 分隔线 / 表格这类不吞行的块不在内
/// （它们的性质由 `LineKind` 管）。
pub(crate) fn verbatim_kind(line: &str) -> Option<Verbatim> {
    if indent_cols(line) >= 4 {
        return Some(Verbatim::IndentedCode);
    }
    let body = line.trim_start().trim_end_matches(['\r', '\n']);
    // 容器行里也能开围栏 / HTML / 数学块（`>~~~`、`- ``` `）：先剥掉容器前缀再判。
    // 不剥 → `>~~~]` 与 `>]` 都返回 None，容器里引入围栏后 `>[l]:` 变成真定义却
    // 不会触发重扫（R-10）。
    let (stripped, consumed) = strip_container_prefix(body);
    let content = if consumed > 0 {
        stripped.trim_start()
    } else {
        body
    };
    if is_math_fence(content) {
        return Some(Verbatim::Math);
    }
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
    // 脚注定义能打断表格（comrak：表格遇到 `[^label]:` 就结束，脚注定义另起块）。
    // 链接定义不能打断表格（会被当表格行吞掉）。
    if let Some((label, true, _)) = parse_def_line(c) {
        if footnote_label_ok(label) {
            return true;
        }
    }
    // ATX 标题 / 分隔线 / setext 下划线都走 starts_block；再补容器与围栏、
    // HTML。`|` 开头的行（表格行）不算。
    if c.starts_with('|') {
        return false;
    }
    starts_block(c, true)
        || starts_container(c)
        || fence_open_of(c).is_some()
        || is_math_fence(c)
        || {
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

/// 这一行是不是 GitHub 风格 callout 的标记行（comrak `alerts` 扩展的 `> [!NOTE]`）。
///
/// 只用于编辑后判断「这一行还是不是 alert」：`>[!NOTE]` 与 `>[!XOTE]` 的
/// `LineKind` 都是 Container、`verbatim_kind` 都是 None，但 Alert 是独立顶层节点，
/// 容器里的 `[l]: url` 是不是定义会跟着翻转（R-09）。
pub(crate) fn is_alert_line(line: &str) -> bool {
    let s = line.trim_end_matches(['\r', '\n']);
    let mut cols = 0usize;
    for ch in s.chars() {
        match ch {
            ' ' => cols += 1,
            '\t' => cols += 4 - (cols % 4),
            _ => break,
        }
    }
    if cols > 3 {
        return false;
    }
    let content = s.trim_start_matches([' ', '\t']);
    let Some(after_gt) = content.strip_prefix('>') else {
        return false;
    };
    // comrak 只在单个 `>`（fence_length == 1）时认 alert；`>>` 是普通引用。
    if after_gt.starts_with('>') {
        return false;
    }
    // `>` 后最多 4 列空白（comrak CODE_INDENT）；接着必须是 `[!TYPE]`。
    let mut spaces = 0usize;
    let mut rest = after_gt;
    loop {
        match rest.chars().next() {
            Some(' ') => {
                spaces += 1;
                rest = &rest[1..];
            }
            Some('\t') => {
                spaces = 4 - ((cols + 1 + spaces) % 4);
                rest = &rest[1..];
            }
            _ => break,
        }
    }
    if spaces > 4 {
        return false;
    }
    let Some(rest) = rest.strip_prefix("[!") else {
        return false;
    };
    let Some(end) = rest.find(']') else {
        return false;
    };
    let ty = &rest[..end];
    ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"]
        .iter()
        .any(|t| ty.eq_ignore_ascii_case(t))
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
    // 缩进 ≥ 4 列：缩进代码块 / 段落缩进续行 —— 不是容器起始。
    // 以前先看 starts_container，把 `    - item` 当成列表（CORE-07）。
    if indent_cols(line) >= 4 {
        return LineKind::Block;
    }
    if starts_block(content, true) {
        return LineKind::Block;
    }
    if starts_container(content) {
        return LineKind::Container;
    }
    if parse_def_line(content).is_some() {
        return LineKind::Block;
    }
    LineKind::Para
}

/// 解析 `]:` 之后的目标 + 可选标题（可跨行）。
///
/// `after` 是首行冒号后的内容；`rest` 是后续行原文（含换行，末尾保证有换行）。
/// 返回定义结束位置（相对 `after` 起点的字节偏移；指向结束行的行尾换行）。
/// 口径对齐 comrak 1.1.0 的 `parse_reference_inline`。
fn scan_ref_def_tail(after: &str, rest: &str) -> Option<usize> {
    let mut s = String::with_capacity(after.len() + 1 + rest.len());
    s.push_str(after);
    s.push('\n');
    s.push_str(rest);
    let b = s.as_bytes();
    let mut pos = 0usize;
    let skip_spaces = |pos: &mut usize| {
        while *pos < b.len() && (b[*pos] == b' ' || b[*pos] == b'\t') {
            *pos += 1;
        }
    };
    skip_spaces(&mut pos);
    // 目标可以写在下一行（`[doc]:` 换行后跟 URL；列数不限）
    if pos < b.len() && b[pos] == b'\n' {
        pos += 1;
        skip_spaces(&mut pos);
    }
    // 目标：`<…>` 或裸目标（括号配平，反斜杠转义标点）
    if pos < b.len() && b[pos] == b'<' {
        let mut i = pos + 1;
        let mut closed = false;
        while i < b.len() {
            match b[i] {
                b'>' => {
                    i += 1;
                    closed = true;
                    break;
                }
                b'\\' => i += 2,
                b'<' | b'\n' => return None,
                _ => i += 1,
            }
        }
        if !closed {
            return None;
        }
        pos = i.min(b.len());
    } else {
        let start = pos;
        let mut depth = 0i32;
        while pos < b.len() {
            match b[pos] {
                b'\\' if pos + 1 < b.len() && b[pos + 1].is_ascii_punctuation() => pos += 2,
                b'(' => {
                    depth += 1;
                    pos += 1;
                    if depth > 32 {
                        return None;
                    }
                }
                b')' => {
                    if depth == 0 {
                        break;
                    }
                    depth -= 1;
                    pos += 1;
                }
                b' ' | b'\t' | b'\n' | b'\r' => break,
                c if c.is_ascii_control() && c != 0 => break,
                _ => pos += 1,
            }
        }
        if pos == start || depth != 0 {
            return None;
        }
    }
    // 目标与标题之间必须有空白分隔（可以换一行）；标题可选
    let beforetitle = pos;
    skip_spaces(&mut pos);
    let mut had_sep = pos != beforetitle;
    if pos < b.len() && b[pos] == b'\n' {
        pos += 1;
        skip_spaces(&mut pos);
        had_sep = true;
    }
    let mut title_end = None;
    if had_sep && pos < b.len() {
        if let Some(len) = scan_link_title(&b[pos..]) {
            title_end = Some(pos + len);
        }
    }
    if let Some(end) = title_end {
        pos = end;
        skip_spaces(&mut pos);
        if pos < b.len() && b[pos] != b'\n' {
            return None;
        }
    } else {
        // 没有标题（或标题不合法）→ 从目标末尾重新看：后面只能有空白到行尾
        pos = beforetitle;
        skip_spaces(&mut pos);
        if pos < b.len() && b[pos] != b'\n' {
            return None;
        }
    }
    Some(pos)
}

/// 链接标题：`"…"` / `'…'` / `(…)`，可跨行（不能有空行），反斜杠转义标点。
fn scan_link_title(b: &[u8]) -> Option<usize> {
    let open = *b.first()?;
    let close = match open {
        b'"' => b'"',
        b'\'' => b'\'',
        b'(' => b')',
        _ => return None,
    };
    let mut i = 1usize;
    while i < b.len() {
        let c = b[i];
        if c == b'\\' && i + 1 < b.len() && b[i + 1].is_ascii_punctuation() {
            i += 2;
            continue;
        }
        if c == close {
            return Some(i + 1);
        }
        // 括号标题里不能再有未转义的 `(`（comrak 同样拒绝 `(a(b)c)`）
        if open == b'(' && c == b'(' {
            return None;
        }
        if c == b'\n' {
            // 标题不能跨空行
            let mut j = i + 1;
            while j < b.len() && (b[j] == b' ' || b[j] == b'\t' || b[j] == b'\r') {
                j += 1;
            }
            if j < b.len() && b[j] == b'\n' {
                return None;
            }
        }
        i += 1;
    }
    None
}

/// 归一化文本（CRLF→LF）的前 `norm_len` 字节对应原文多少字节。
fn norm_prefix_raw_len(raw: &str, norm_len: usize) -> usize {
    let b = raw.as_bytes();
    let mut ri = 0usize;
    let mut ni = 0usize;
    while ri < b.len() && ni < norm_len {
        if b[ri] == b'\r' && b.get(ri + 1) == Some(&b'\n') {
            ri += 2;
            ni += 1;
        } else {
            let ch = raw[ri..].chars().next().unwrap();
            ri += ch.len_utf8();
            ni += ch.len_utf8();
        }
    }
    ri
}

/// 单行链接引用定义（容器内的候选；续行暂不支持）。
fn is_link_ref_def_single(label: &str, after: &str) -> bool {
    if !label_ok(label) {
        return false;
    }
    scan_ref_def_tail(after, "\n").is_some_and(|pos| pos == after.len())
}

/// 当前行之后到空行为止的行原文（最多 64 行；保证末尾有换行）。
fn following_nonblank(lines: &[&str], li: usize) -> String {
    let mut rest = String::new();
    let mut k = 0usize;
    while li + 1 + k < lines.len() && k < 64 {
        let nxt = lines[li + 1 + k];
        if nxt.trim().is_empty() {
            break;
        }
        rest.push_str(nxt);
        k += 1;
    }
    if !rest.ends_with('\n') {
        rest.push('\n');
    }
    rest
}

/// 扫出文档里所有**定义行**。
///
/// **只认块起始处的定义行**：段落中间的 `[x]: url` 是段落的**续行**
/// （CommonMark：链接引用定义不能打断段落）——认成定义会让它既在段落里、
/// 又单独成块 → **块区间重叠** → 编辑偏移就废了。
///
/// 跟 comrak 1.1.0 对齐（CORE-05/06/07/08）：
/// 1. 链接引用定义只在**段落开头**成立；上一行是普通文字 / 容器 → 不是定义。
/// 2. 脚注定义**能打断段落** → 不看上一行；但在表格里要先把表格打断。
/// 3. 缩进按**列**算；缩进 ≥ 4 列的行本身是缩进代码块 / 段落续行，
///    不能当列表 / 引用容器（否则后面的定义被误判成容器续行而漏掉）。
/// 4. 链接定义支持多行目标 / 多行标题 / 转义标签 / 转义引号；定义范围
///    盖住它的续行（否则续行从块索引里消失）。
/// 5. front matter 里的行不算定义。
pub fn scan_def_lines(text: &str) -> Vec<DefLine<'_>> {
    let mut out = Vec::new();
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    let mut line_off: Vec<usize> = Vec::with_capacity(lines.len());
    let mut acc = 0usize;
    for l in &lines {
        line_off.push(acc);
        acc += l.len();
    }
    // front matter：文首 `---` 到闭合 `---` 之间是原样块，不算定义。
    let mut fm_end: Option<usize> = None;
    if lines
        .first()
        .is_some_and(|l| l.trim_start_matches('\u{feff}').trim_end_matches(['\r', '\n']).trim_end() == "---")
    {
        for (j, l) in lines.iter().enumerate().skip(1) {
            if l.trim_end_matches(['\r', '\n']).trim_end() == "---" {
                fm_end = Some(j);
                break;
            }
        }
    }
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
    // 也不能开围栏 / 认定义。脚注定义能打断表格（`table_breaker`）。
    let mut table = false;
    // 数学块（`$$` 单独成行）里是公式内容：不是定义，也不能开围栏 / 表格。
    let mut math = false;
    let mut li = 0usize;

    while li < lines.len() {
        let line = lines[li];
        let byte = line_off[li];
        let body = line.trim_start();
        let indent = line.len() - body.len();
        let cols = indent_cols(line);
        let content = body.trim_end_matches(['\r', '\n']);

        // front matter 里 → 不是定义，也不能开围栏 / 表格。
        if fm_end.is_some_and(|end| li <= end) {
            prev = LineKind::Block;
            li += 1;
            continue;
        }

        if content.trim().is_empty() {
            // 空行结束 type 6/7 的 HTML 块与表格。
            if matches!(html, Some(HtmlEnd::BlankLine)) {
                html = None;
            }
            table = false;
            prev = LineKind::Block;
            li += 1;
            continue;
        }

        // HTML 块里面 → 不是定义，也不能开 / 关围栏。
        if let Some(end) = &html {
            if html_ends(content, end) {
                html = None;
            }
            prev = LineKind::Block;
            li += 1;
            continue;
        }

        // 表格里面 → 表格行（不能是定义、不能开围栏）；
        // 但遇到"另一个块级结构"（标题 / 分隔线 / 围栏 / 列表 / 引用 / HTML /
        // 脚注定义）表格就结束 → 那一行要按正常逻辑处理。
        if table {
            if table_breaker(line) {
                table = false;
            } else {
                prev = LineKind::Block;
                li += 1;
                continue;
            }
        }
        // 表格开头：这一行有 `|`，下一行是分隔行。
        if content.contains('|') && cols <= 3 {
            let next_is_delim = lines
                .get(li + 1)
                .is_some_and(|n| is_table_delimiter(n.trim_end_matches(['\r', '\n'])));
            if next_is_delim {
                table = true;
                prev = LineKind::Block;
                li += 1;
                continue;
            }
        }

        // 数学块里面 → 公式内容，不是定义。
        if math {
            if is_math_fence(content) {
                math = false;
            }
            prev = LineKind::Block;
            li += 1;
            continue;
        }

        // 围栏代码块里面 → 全是代码，不是定义。
        if let Some((fc, flen)) = fence {
            if let Some((c, n)) = fence_of(content) {
                if c == fc && n >= flen && content[n..].trim().is_empty() {
                    fence = None;
                }
            }
            prev = LineKind::Block;
            li += 1;
            continue;
        }

        // 这一行是不是定义？
        if cols <= 3 {
            if let Some((label, is_footnote, after)) = parse_def_line(content) {
                let after_s = &content[content.len() - after.len()..];
                if is_footnote && !footnote_label_ok(label) {
                    // 含空白的 `[^a b]:` 不是脚注定义；comrak 会把它当普通链接
                    // 引用定义（标签含 `^`）→ 按链接定义收，定义行才不会从块里消失。
                    let link_label = &content[1..2 + label.len()];
                    if prev == LineKind::Block && is_link_ref_def_single(link_label, after) {
                        let start = byte + indent;
                        let end = start + content.len();
                        out.push(DefLine {
                            label: link_label,
                            is_footnote: false,
                            start,
                            end,
                            after: after_s,
                        });
                        prev = LineKind::Block;
                        li += 1;
                        continue;
                    }
                } else if is_footnote {
                    // 脚注定义的内容延续到空行 / 下一个脚注定义 / 块起始为止。
                    let start = byte + indent;
                    let mut end = start + content.len();
                    li += 1;
                    while li < lines.len() {
                        let next = lines[li];
                        let nb = next.trim_start();
                        let ncontent = nb.trim_end_matches(['\r', '\n']);
                        if ncontent.trim().is_empty() {
                            break;
                        }
                        if indent_cols(next) <= 3 {
                            // 下一个合法脚注定义 → 结束当前脚注（它自己成一个定义）
                            if let Some((l2, true, _)) = parse_def_line(ncontent) {
                                if !l2.is_empty() && footnote_label_ok(l2) {
                                    break;
                                }
                            }
                            // 块起始（标题 / 列表 / 引用 / 围栏 / 分隔线 / HTML / 表格）
                            if starts_block(ncontent, true) || starts_container(ncontent) {
                                break;
                            }
                        }
                        end += next.len();
                        li += 1;
                    }
                    prev = LineKind::Block;
                    out.push(DefLine {
                        label,
                        is_footnote: true,
                        start,
                        end,
                        after: after_s,
                    });
                    continue;
                } else if prev == LineKind::Block && label_ok(label) {
                    // 链接引用定义：目标 / 标题可以跨行（CORE-05）。
                    // 扫描前把续行 CRLF 归一成 LF（comrak 口径）；扫描出的 pos 是归一后偏移，
                    // 必须映射回原文字节算 end（否则 CRLF 每行少 1 字节：截断/落进多字节字符 → panic）。
                    let rest_raw = following_nonblank(&lines, li);
                    let rest = rest_raw.replace("\r\n", "\n");
                    if let Some(pos) = scan_ref_def_tail(after, &rest) {
                        let consumed = pos.saturating_sub(after.len());
                        let extra = rest[..consumed.min(rest.len())]
                            .matches('\n')
                            .count();
                        let after_start = byte + indent + (content.len() - after.len());
                        let end = after_start + norm_prefix_raw_len(&text[after_start..], pos);
                        let start = byte + indent;
                        out.push(DefLine {
                            label,
                            is_footnote: false,
                            start,
                            end,
                            after: after_s,
                        });
                        prev = LineKind::Block;
                        li += 1 + extra;
                        continue;
                    }
                }
            }
        }

        // 不是定义 → 这一行是什么（决定下一行能不能是定义）。
        let can_interrupt = prev != LineKind::Para;
        prev = if cols >= 4 {
            // 缩进 ≥ 4 列：段落还开着 → 缩进续行（prev 不变）；
            // 否则是缩进代码块 → 段落断了（Block）。
            if prev == LineKind::Para {
                prev
            } else {
                LineKind::Block
            }
        } else if starts_block(content, can_interrupt) {
            LineKind::Block
        } else if starts_container(content) {
            LineKind::Container
        } else {
            LineKind::Para
        };
        // 围栏代码块的开头（缩进 ≤ 3 列才算围栏，再多就是缩进代码块了）。
        // 不在围栏里时，才轮到 HTML 块：HTML 块里的围栏记号不算围栏。
        if cols <= 3 {
            if let Some((c, n)) = fence_open_of(content) {
                fence = Some((c, n));
            } else if is_math_fence(content) {
                math = true;
            } else if let Some(end) = html_block_start(content, can_interrupt) {
                // 起始行自己就可能满足结束条件（`<!-- x -->` / `<!DOCTYPE html>`）。
                if !html_ends(content, &end) {
                    html = Some(end);
                }
            }
        }
        li += 1;
    }
    out
}

/// 扫出一段源码里用到的定义标签。
///
/// **保守取全**：所有 `[...]` 的内容都算上（多算几个无害——多拼一个定义只是慢一点），
/// 少算一个 → 那个链接就解析不出来（引用会退化成字面文本）。
///
/// 折叠式 `[文字][]` 的标签就是"文字" → 靠"所有 `[...]` 都算"这条规则天然覆盖。
/// 配对 `]` 时跳过反斜杠转义并允许嵌套方括号（`[a\]]` / `[![alt](img)][doc]`）。
pub fn used_labels(src: &str) -> UsedDefs {
    let mut out = UsedDefs::default();
    let b = src.as_bytes();
    let mut i = 0usize;
    while i < b.len() {
        if b[i] != b'[' {
            i += 1;
            continue;
        }
        let mut depth = 1usize;
        let mut j = i + 1;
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
        let Some(close) = close else { break };
        let inner = &src[i + 1..close];
        if let Some(name) = inner.strip_prefix('^') {
            if !name.is_empty() {
                let key = name.to_lowercase();
                // 同一块里重复引用（含脚注定义自引用）只算一次：否则
                // `patch_footnote_value` 会对同一个 `<li id="fn-x">` 反复加 value（R-13）。
                if !out.footnotes.contains(&key) {
                    out.footnotes.push(key);
                }
            }
        }
        // `[^a b]` 这类含空白的标签不是脚注，但可能是标签带 `^` 的链接引用。
        if !inner.is_empty() {
            let key = inner.to_lowercase();
            if !out.refs.contains(&key) {
                out.refs.push(key);
            }
        }
        i = close + 1;
    }
    out
}

/// 去掉一行前面的容器标记（`>` / 列表项 / 有序列表）与缩进。
/// 返回 `(剩余内容, 消耗的字节数)`。
pub(crate) fn strip_container_prefix(line: &str) -> (&str, usize) {
    let b = line.as_bytes();
    let mut i = 0usize;
    loop {
        while i < b.len() && matches!(b[i], b' ' | b'\t') {
            i += 1;
        }
        if i >= b.len() {
            break;
        }
        if b[i] == b'>' {
            i += 1;
            if i < b.len() && matches!(b[i], b' ' | b'\t') {
                i += 1;
            }
            continue;
        }
        if matches!(b[i], b'-' | b'+' | b'*')
            && i + 1 < b.len()
            && matches!(b[i + 1], b' ' | b'\t')
        {
            i += 2;
            while i < b.len() && matches!(b[i], b' ' | b'\t') {
                i += 1;
            }
            continue;
        }
        let mut j = i;
        while j < b.len() && j - i < 9 && b[j].is_ascii_digit() {
            j += 1;
        }
        if j > i
            && j < b.len()
            && matches!(b[j], b'.' | b')')
            && j + 1 < b.len()
            && matches!(b[j + 1], b' ' | b'\t')
        {
            i = j + 2;
            while i < b.len() && matches!(b[i], b' ' | b'\t') {
                i += 1;
            }
            continue;
        }
        break;
    }
    (&line[i..], i)
}

/// 从容器块（List / Quote）里收集单行链接定义候选（`- [a]: url` / `> [a]: url`）。
/// 真假由调用方的 `ref_def_ok` 再用 comrak 重解析校验。
fn collect_container_ref_defs(text: &str, block: &super::blocks::Block, out: &mut Vec<(String, usize, usize)>) {
    let mut off = block.start_byte;
    for line in text[block.start_byte..block.end_byte].split_inclusive('\n') {
        let raw = line.trim_end_matches(['\r', '\n']);
        let (rest, consumed) = strip_container_prefix(raw);
        if rest.starts_with('[') {
            if let Some((label, is_footnote, after)) = parse_def_line(rest) {
                let (label, is_footnote) = if is_footnote && !footnote_label_ok(label) {
                    // `[^a b]:` → 链接定义（标签带 `^`），与 scan_def_lines 同口径
                    (&rest[1..2 + label.len()], false)
                } else {
                    (label, is_footnote)
                };
                if !is_footnote
                    && label_ok(label)
                    && is_link_ref_def_single(label, after)
                {
                    out.push((label.to_string(), off + consumed, off + raw.len()));
                }
            }
        }
        off += line.len();
    }
}

/// 容器里的定义：用 comrak 重解析**这个容器块**，看候选行是不是还被
/// 段落 / 标题盖着（盖着 = comrak 没把它当定义消费，例如 `- text` 后接 `[a]: url`）。
fn container_def_ok(text: &str, block: &super::blocks::Block, start: usize, end: usize) -> bool {
    let snippet = &text[block.start_byte..block.end_byte];
    let rel_start = start.saturating_sub(block.start_byte);
    let rel_end = end.saturating_sub(block.start_byte);
    if rel_start >= snippet.len() || rel_end > snippet.len() || rel_start >= rel_end {
        return false;
    }
    let start_line = snippet[..rel_start].matches('\n').count() + 1;
    let end_line = snippet[..rel_end].matches('\n').count() + 1;
    let arena = Arena::new();
    let root = parse_document(&arena, snippet, &super::options());
    fn covered<'a>(node: &'a comrak::nodes::AstNode<'a>, sl: usize, el: usize) -> bool {
        for c in node.children() {
            let d = c.data.borrow();
            let sp = d.sourcepos;
            // 容器（BlockQuote / List / Item / 脚注定义）自身覆盖候选行但不是“消费”，只看其内部叶块；
            // CodeBlock/HtmlBlock/Table 等覆盖候选行 → 候选在代码/HTML/表格里，不是定义
            // （R-06：`>~~~\n>[a]: url\n>~~~` 曾误收假定义）。
            let container = matches!(
                d.value,
                NodeValue::Document
                    | NodeValue::BlockQuote
                    | NodeValue::List(_)
                    | NodeValue::Item(_)
                    | NodeValue::FootnoteDefinition(_)
            );
            let hit = !container && sp.start.line <= el && sp.end.line >= sl;
            if hit || covered(c, sl, el) {
                return true;
            }
        }
        false
    }
    !covered(root, start_line, end_line)
}

/// 候选定义是不是 comrak 真正消费的定义。
///
/// - 没有被任何顶层块盖住 → 被 comrak 吃掉 = 顶层链接定义（CORE-05）。
/// - 落在列表 / 引用容器里 → 容器内定义（comrak 认）→ 校验候选行确实被消费（CORE-07）。
/// - 落在段落 / 标题 / 代码 / HTML / 表格等顶层块里 → 是普通内容，不能当定义（CORE-06）。
fn ref_def_ok(text: &str, blocks: &[super::blocks::Block], start: usize, end: usize) -> bool {
    // blocks 按起点有序且互不重叠（end 单调）：二分到第一个可能重叠的块，
    // 不再每个候选线性扫全表。密定义文档（1.7 万定义 × 1.8 万块）是重扫热点；
    // 线性 filter+Vec 分配在 Windows debug CI 曾把 2.4 MB 重扫推到 2s 阈值外。
    let first = blocks.partition_point(|b| b.end_byte <= start);
    for b in &blocks[first..] {
        if b.start_byte >= end {
            break;
        }
        if !matches!(b.kind, BlockKind::List | BlockKind::Quote) {
            return false;
        }
        if !container_def_ok(text, b, start, end) {
            return false;
        }
    }
    true
}

impl DocDefs {
    /// 扫一遍文档，收集两种定义，并算出脚注的**全局编号**。
    ///
    /// 编号规则跟 comrak 对齐：按**引用第一次出现**的顺序，只算有定义的标签
    /// （没有定义的引用会退化成字面文本，不参与编号）。
    pub fn scan(text: &str) -> DocDefs {
        let mut defs = DocDefs::default();
        let info = super::blocks::ast_info(text);
        // 脚注定义：comrak AST 的真相（FM / HTML / 代码里的 `[^f]:` 不算；
        // 容器里的脚注定义也算）。
        for f in &info.footnotes {
            // comrak 的脚注标签扫描器只排 ASCII 空格/tab/换行（全角空格 / NBSP
            // 会被它归一成空格并当脚注）；CORE-08 的既有口径是所有空白都拒绝。
            if !footnote_label_ok(&f.label) {
                continue;
            }
            let key = f.label.to_lowercase();
            if !defs.fn_index.contains_key(&key) {
                defs.fn_index.insert(key, defs.footnotes.len());
                defs.footnotes.push(FootnoteDef {
                    label: f.label.clone(),
                    ix: 0,
                    start: f.start,
                    end: f.end,
                });
            }
        }
        // 引用式链接定义：行扫描（支持多行 / 转义）+ 容器内候选，
        // 再拿 comrak 的块覆盖与容器重解析校验（CORE-05/06/07）。
        let mut cands: Vec<(String, usize, usize)> = scan_def_lines(text)
            .into_iter()
            .filter(|d| !d.is_footnote && d.start < d.end)
            .map(|d| (d.label.to_string(), d.start, d.end))
            .collect();
        for b in &info.blocks {
            if matches!(b.kind, BlockKind::List | BlockKind::Quote) {
                collect_container_ref_defs(text, b, &mut cands);
            }
        }
        cands.sort_by_key(|c| c.1);
        for (label, start, end) in cands {
            if !ref_def_ok(text, &info.blocks, start, end) {
                continue;
            }
            let key = label.to_lowercase();
            if !defs.ref_index.contains_key(&key) {
                defs.ref_index.insert(key, defs.refs.len());
                defs.refs.push(RefDef { label, start, end });
            }
        }
        // 脚注编号顺序：comrak 解析出的引用顺序（行内代码 / 围栏 / 转义 / FM 不算）。
        defs.assign_ix(&info.footnote_order);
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

    /// 落在块区间 `[start, end)` 里的脚注定义（块自己的定义）。
    /// 顶层定义块的 start == 定义起点；容器里的定义（`- [^f]: …` / `> [^f]: …`）
    /// 起点在容器块里面 → 用区间找。
    pub fn footnote_in(&self, start: usize, end: usize) -> Option<&FootnoteDef> {
        self.footnote_at(start)
            .or_else(|| self.footnotes.iter().find(|d| d.start >= start && d.start < end))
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
        self.footnote_at(block_start)
            .map(|d| format!("[^{}]", d.label))
    }

    /// 同 `self_ref`，但按块区间找（容器里的脚注定义也能拿到自己的自引用）。
    pub fn self_ref_in(&self, block_start: usize, block_end: usize) -> Option<String> {
        self.footnote_in(block_start, block_end)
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
            // 2000ms 对 Windows 慢 debug runner 太紧：同一提交 macOS debug 实测基线 577ms/当前 538ms
            //（当前反而更快），Windows CI 正常 1.0s / 1.9–2.0s 波动会偶发越线；2000 → 3000ms 仍能
            // 挡住 O(n²)/整篇逐行重解析这类真回归（会到 10s+）。
            assert!(ms < 3000.0, "重扫慢得离谱：{ms:.2} ms");
        }
    }

    /// `"<di|v>"` 不是合法标签（`|` 不能出现在标签里）→ 不是 HTML 块，只是段落文字。
    /// 于是下一行 `[g]: <>` 是**段落续行**，不是定义（comrak 同口径）；
    /// 空行隔开之后才是块起始 → 定义要认出来。
    #[test]
    fn 非法标签不算HTML块() {
        let text = "<di|v>\n[g]: <>\n后续文字\n";
        let defs = scan_def_lines(text);
        assert!(
            defs.iter().all(|d| d.label != "g"),
            "非法标签是段落 → 下一行不是定义：{:?}",
            defs
        );
        let text = "<di|v>\n\n[g]: <>\n后续文字\n";
        let defs = scan_def_lines(text);
        assert!(
            defs.iter().any(|d| d.label == "g"),
            "空行后面的定义要认出来：{:?}",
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

    /// CORE-05：合法多行 / 转义链接定义必须回收，范围盖住续行（否则续行从块索引消失）。
    #[test]
    fn 多行与转义链接定义要回收() {
        // 目标在下一行
        let text = "正文 [doc]\n\n[doc]:\n  https://example.com\n\n后文 [doc]\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.refs.len(), 1, "多行目标定义要认：{:?}", defs.refs);
        assert_eq!(defs.refs[0].label, "doc");
        assert_eq!(&text[defs.refs[0].start..defs.refs[0].end], "[doc]:\n  https://example.com");

        // 标题在下一行
        let text = "正文 [doc]\n\n[doc]: https://example.com\n  \"标题\"\n\n后文\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.refs.len(), 1);
        assert_eq!(
            &text[defs.refs[0].start..defs.refs[0].end],
            "[doc]: https://example.com\n  \"标题\"",
            "标题续行要并进定义范围"
        );

        // 标签里的转义 `]`
        let text = "正文 [a\\]]\n\n[a\\]]: https://example.com\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.refs.len(), 1, "转义标签要认：{:?}", defs.refs);
        assert_eq!(defs.refs[0].label, "a\\]");

        // 标题里的转义引号 / 括号；后面紧跟的下一个定义也不能被连带吞掉
        for src in [
            "[k]: http://example.com/k \"ti\\\"tle\"\n[i]: http://example.com/i 'title'\n",
            "[k]: http://example.com/k 'ti\\'tle'\n[i]: http://example.com/i 'title'\n",
            "[k]: http://example.com/k (ti\\)tle)\n[i]: http://example.com/i 'title'\n",
        ] {
            let defs = DocDefs::scan(src);
            assert_eq!(defs.refs.len(), 2, "转义标题与下一行定义都要认：{src:?} → {:?}", defs.refs);
            assert_eq!(defs.refs[0].label, "k");
            assert_eq!(defs.refs[1].label, "i");
        }

        // 跨行标题（可跨行但不能跨空行）
        let text = "正文 [k]\n\n[k]: http://example.com/k \"a\nb\"\n";
        let defs = DocDefs::scan(text);
        assert_eq!(defs.refs.len(), 1, "跨行标题要认：{:?}", defs.refs);
        assert!(text[defs.refs[0].start..defs.refs[0].end].contains("b\""));
        let text = "正文 [k]\n\n[k]: http://example.com/k \"a\n\nb\"\n";
        assert!(
            DocDefs::scan(text).refs.is_empty(),
            "标题不能跨空行"
        );
        // 未闭合标题 / 括号标题里套括号 → 不是定义
        for bad in [
            "[k]: http://example.com/k \"unclosed\n",
            "[k]: http://example.com/k (a(b)c)\n",
            "[k]:\n",
        ] {
            assert!(
                DocDefs::scan(bad).refs.is_empty(),
                "{bad:?} 不该是定义：{:?}",
                DocDefs::scan(bad).refs
            );
        }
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

    /// CORE-06：`starts_block` 过宽导致的假定义：`<del>text` / `<span>text` /
    /// `| hello` 都只是段落，下一行 `[a]: url` 是段落续行 → 不能当定义 / 链接。
    #[test]
    fn 内联HTML和竖线开头的段落后不产生假定义() {
        for src in [
            "<del>text\n[a]: http://example.com/a\n\n正文 [a]\n",
            "<span>text\n[a]: http://example.com/a\n\n正文 [a]\n",
            "| hello\n[a]: http://example.com/a\n\n正文 [a]\n",
        ] {
            let defs = DocDefs::scan(src);
            assert!(defs.refs.is_empty(), "{src:?} 不该有链接定义：{:?}", defs.refs);
            let doc = Document::new(src);
            let idx = super::super::blocks::BlockIndex::build(&doc);
            for w in idx.blocks.windows(2) {
                assert!(w[0].end_byte <= w[1].start_byte, "{src:?} 块重叠 {:?}", idx.blocks);
            }
            let ref_html = super::super::render::render_block(&doc, idx.blocks.last().unwrap(), &defs);
            assert!(!ref_html.contains("<a "), "{src:?} 正文 [a] 不该变链接：{ref_html}");
            let e = crate::doc::edit::Editor::new(src);
            let html = e.blocks_html(0, e.index.len()).join("\n");
            assert!(!html.contains("http://example.com/a\">a</a>"), "{src:?}: {html}");
        }
        // 真 HTML 块（`<div>`）后面的定义只在空行之后成立
        let src = "<div>text\n[a]: http://example.com/a\n\n正文 [a]\n";
        assert!(DocDefs::scan(src).refs.is_empty(), "HTML 块里的定义行不算");
        let src = "<div>text\n\n[a]: http://example.com/a\n\n正文 [a]\n";
        assert_eq!(DocDefs::scan(src).refs.len(), 1, "HTML 块结束后的定义要认");
    }

    /// CORE-07：4 空格缩进的 `- item` / `> quote` / `1. x` 是缩进代码块，
    /// 不能挡住下一行的顶层定义；`- [a]: url` / `> [a]: url` 是文档级定义，且块不重叠。
    #[test]
    fn 缩进代码和容器行里的定义() {
        for (prefix, code) in [
            ("    - item\n", "    - item"),
            ("    > quote\n", "    > quote"),
            ("    1. x\n", "    1. x"),
        ] {
            let src = format!("{prefix}[a]: http://example.com/a\n\n正文 [a]\n");
            let defs = DocDefs::scan(&src);
            assert_eq!(defs.refs.len(), 1, "{prefix:?} 后的定义要认：{:?}", defs.refs);
            assert_eq!(defs.refs[0].label, "a");
            let e = crate::doc::edit::Editor::new(&src);
            assert!(
                e.index.blocks.iter().any(|b| b.kind == super::super::blocks::BlockKind::RefDef
                    && b.source(&e.doc) == "[a]: http://example.com/a"),
                "{prefix:?} 定义行要可见：{:?}",
                e.index.blocks
            );
            assert!(
                e.index.blocks.iter().any(|b| b.source(&e.doc) == code),
                "缩进代码块不能被写成别的块：{:?}",
                e.index.blocks
            );
            let html = e.blocks_html(0, e.index.len()).join("\n");
            assert!(html.contains("href=\"http://example.com/a\""), "{prefix:?}: {html}");
            for w in e.index.blocks.windows(2) {
                assert!(w[0].end_byte <= w[1].start_byte, "{prefix:?} 块重叠：{:?}", e.index.blocks);
            }
        }

        for src in [
            "- [a]: http://example.com/a\n\n正文 [a]\n",
            "> [a]: http://example.com/a\n\n正文 [a]\n",
        ] {
            let defs = DocDefs::scan(src);
            assert_eq!(defs.refs.len(), 1, "{src:?} 容器里的定义要认：{:?}", defs.refs);
            assert_eq!(defs.refs[0].label, "a");
            assert_eq!(&src[defs.refs[0].start..defs.refs[0].end], "[a]: http://example.com/a");
            let e = crate::doc::edit::Editor::new(src);
            for w in e.index.blocks.windows(2) {
                assert!(w[0].end_byte <= w[1].start_byte, "{src:?} 块重叠：{:?}", e.index.blocks);
            }
            // 定义行本身不是顶层块（不会造重叠 RefDef），但引用要解析成链接
            assert!(
                !e.index.blocks.iter().any(|b| b.kind == super::super::blocks::BlockKind::RefDef),
                "{src:?} 容器定义不该单独成块"
            );
            let html = e.blocks_html(0, e.index.len()).join("\n");
            assert!(html.contains("href=\"http://example.com/a\""), "{src:?}: {html}");
        }

        // 假定义：列表项 / 引用段落的续行不是定义（comrak 不认）
        for src in [
            "- text\n  [a]: http://example.com/a\n\n正文 [a]\n",
            "> text\n> [a]: http://example.com/a\n\n正文 [a]\n",
            "- 项目\n[a]: http://example.com/a\n\n正文 [a]\n",
        ] {
            assert!(
                DocDefs::scan(src).refs.is_empty(),
                "{src:?} 段落续行不是定义：{:?}",
                DocDefs::scan(src).refs
            );
        }

        // 表格后的脚注定义：表格状态不能吞掉它
        let src = "正文\n| a | b |\n| --- | --- |\n[^f]: 脚注\n\n正文[^f]\n";
        let defs = DocDefs::scan(src);
        assert_eq!(defs.footnotes.len(), 1, "表格后的脚注定义要认：{:?}", defs.footnotes);
        assert_eq!(defs.footnotes[0].label, "f");
        assert_eq!(defs.footnotes[0].ix, 1);
        assert_eq!(scan_def_lines(src).iter().filter(|d| d.is_footnote).count(), 1);
    }

    /// CORE-09：脚注编号/定义以 comrak AST 为准——行内代码、围栏、转义里的
    /// `[^b]` 不算引用；front matter 里的 `[^f]:` 不算定义（不能产生悬空 #fn-f）。
    #[test]
    fn 脚注编号与定义按comrak的上下文识别() {
        // 行内代码里的 [^b] 不占编号 → a=1, b=2
        let src = "写 `[^b]` 示例\n\n正文[^a] 与[^b]\n\n[^a]: A 的内容\n\n[^b]: B 的内容\n";
        let defs = DocDefs::scan(src);
        assert_eq!(defs.footnote("a").unwrap().ix, 1);
        assert_eq!(defs.footnote("b").unwrap().ix, 2);
        let e = crate::doc::edit::Editor::new(src);
        let html = e.blocks_html(1, 1).join("");
        assert!(html.contains("href=\"#fn-a\" id=\"fnref-a\" data-footnote-ref>1</a>"), "{html}");
        assert!(html.contains("href=\"#fn-b\" id=\"fnref-b\" data-footnote-ref>2</a>"), "{html}");

        // 围栏代码里的 [^b] 同理
        let src = "```\n[^b]\n```\n\n正文[^a] 与[^b]\n\n[^a]: A 的内容\n\n[^b]: B 的内容\n";
        let defs = DocDefs::scan(src);
        assert_eq!(defs.footnote("a").unwrap().ix, 1);
        assert_eq!(defs.footnote("b").unwrap().ix, 2);

        // 转义 `\[^b\]` 不算引用
        let src = "写 \\[^b\\] 示例\n\n正文[^a] 与[^b]\n\n[^a]: A\n\n[^b]: B\n";
        let defs = DocDefs::scan(src);
        assert_eq!(defs.footnote("a").unwrap().ix, 1);
        assert_eq!(defs.footnote("b").unwrap().ix, 2);

        // front matter 里的 `[^f]:` 不算定义，正文引用保持字面，无悬空锚点
        let src = "---\ntitle: x\n[^f]: 脚注\n---\n\n正文[^f]\n";
        let defs = DocDefs::scan(src);
        assert!(defs.footnotes.is_empty(), "FM 里的定义不算：{:?}", defs.footnotes);
        let e = crate::doc::edit::Editor::new(src);
        assert_eq!(e.footnote_block("f"), None);
        let html = e.blocks_html(0, e.index.len()).join("\n");
        assert!(!html.contains("#fn-f"), "不能出现悬空脚注引用：{html}");
        assert!(html.contains("正文[^f]"), "应保持字面：{html}");
        assert!(!html.contains("data-sourcepos"), "{html}");

        // FM 里的 `[^b]` 字样不参与编号
        let src = "---\ntitle: [^b]\n---\n\n正文[^a] 与[^b]\n\n[^a]: A\n\n[^b]: B\n";
        let defs = DocDefs::scan(src);
        assert_eq!(defs.footnote("a").unwrap().ix, 1);
        assert_eq!(defs.footnote("b").unwrap().ix, 2);

        // 容器行上的脚注定义也要认，且定义块渲染出锚点（不能悬空）
        for src in [
            "- [^fn]: 列表里的脚注\n\n正文[^fn]\n",
            "> [^q]: 引用里的脚注\n\n正文[^q]\n",
        ] {
            let defs = DocDefs::scan(src);
            assert_eq!(defs.footnotes.len(), 1, "{src:?} 容器里的脚注定义要认：{:?}", defs.footnotes);
            let e = crate::doc::edit::Editor::new(src);
            let html = e.blocks_html(0, e.index.len()).join("\n");
            assert!(html.contains("id=\"fn-"), "{src:?} 定义块要有锚点：{html}");
            assert!(html.contains("footnote-ref"), "{src:?} 引用要解析：{html}");
            assert!(html.contains("value=\"1\""), "{src:?}: {html}");
            assert!(!html.contains("footnote-backref"), "{src:?}: {html}");
        }
    }

    /// CORE-09 回归：定义里引用另一个脚注时，编号顺序按 comrak 的引用顺序。
    #[test]
    fn 脚注定义内引用另一个脚注的编号() {
        let src = "正文[^a]\n\n[^a]: A 引用了[^b]\n\n[^b]: B\n";
        let defs = DocDefs::scan(src);
        assert_eq!(defs.footnote("a").unwrap().ix, 1);
        assert_eq!(defs.footnote("b").unwrap().ix, 2);
    }

    /// R-05：脚注续行遇到 `$$` 数学块围栏要停；`math` 状态开/关对称，
    /// 闭合的 `$$` 不能被当成开围栏吞掉后面的定义。
    #[test]
    fn 脚注续行遇到数学块围栏要停() {
        // 最小复现 1：脚注紧贴数学块，数学块后的 `[a]:` 必须是真定义
        for src in [
            "[^f]: 内容\n$$\nx + y\n$$\n[a]: http://example.com/a\n\n正文 [a]\n",
            "[^f]: 内容\n$$\n1. x\n$$\n[a]: http://example.com/a\n\n正文 [a]\n",
        ] {
            let defs = DocDefs::scan(src);
            assert_eq!(defs.footnotes.len(), 1, "{src:?}: {:?}", defs.footnotes);
            assert_eq!(defs.refs.len(), 1, "{src:?} 数学块后的定义要认：{:?}", defs.refs);
            assert_eq!(defs.refs[0].label, "a");
            assert_eq!(&src[defs.refs[0].start..defs.refs[0].end], "[a]: http://example.com/a");
            let d = scan_def_lines(src);
            assert!(
                d.iter().any(|x| x.is_footnote && x.label == "f" && &src[x.start..x.end] == "[^f]: 内容"),
                "{src:?} 脚注范围不该吞掉数学块：{:?}",
                d.iter().map(|x| (x.label, x.start, x.end)).collect::<Vec<_>>()
            );
        }

        // 最小复现 2（fuzz seed 1029 最小化）：`1. 2` 在数学块内不再被当成列表打断脚注；
        // 开 `$$` 正常进入 math、闭 `$$` 正常退出 math。
        for src in [
            "[^ẞ]:\n$$\n1. 2\n$$\n<!l>\n[p]:.\n\n正文 [p]\n",
            "[^ẞ]:\n$$\n2\n1. $$\nr\n<!l>\n[p]:.\n\n正文 [p]\n",
        ] {
            let defs = DocDefs::scan(src);
            let d = scan_def_lines(src);
            assert!(
                d.iter().any(|x| x.is_footnote && x.label == "ẞ" && &src[x.start..x.end] == "[^ẞ]:"),
                "{src:?} 脚注只该有首行：{:?}",
                d.iter().map(|x| (x.label, x.is_footnote, x.start, x.end)).collect::<Vec<_>>()
            );
            if src.contains("1. 2") {
                // 数学块正常闭合 → 后面的 `[p]:.` 是真定义
                assert_eq!(defs.refs.len(), 1, "{src:?}: {:?}", defs.refs);
                assert_eq!(&src[defs.refs[0].start..defs.refs[0].end], "[p]:.");
            } else {
                // 闭围栏被列表标记带偏 → 整个后半段都在 math 里，`[p]:.` 不是定义
                assert!(defs.refs.is_empty(), "{src:?}: {:?}", defs.refs);
            }
        }
    }

    /// R-10：容器行里的围栏 / HTML / `$$` 也要被 `verbatim_kind` 认出来。
    #[test]
    fn 容器行里的原样块起始要认() {
        assert_eq!(verbatim_kind(">~~~]"), Some(Verbatim::Fence('~', 3, true)));
        assert_eq!(verbatim_kind("> - ```"), Some(Verbatim::Fence('`', 3, false)));
        assert_eq!(verbatim_kind("- ```"), Some(Verbatim::Fence('`', 3, false)));
        assert_eq!(verbatim_kind("> <div>"), Some(Verbatim::Html("div".into())));
        assert_eq!(verbatim_kind("> $$"), Some(Verbatim::Math));
        assert_eq!(verbatim_kind(">]"), None);
        assert_eq!(verbatim_kind("> 普通引用"), None);
    }

    /// R-13：`used_labels` 对同一标签去重（自引用定义头 + 内容重复只算一次）。
    #[test]
    fn 用到的标签去重() {
        let used = used_labels("正文[^a] 再[^a]\n\n[^a]: 自己[^a] 与[^a]");
        assert_eq!(used.footnotes, vec!["a".to_string()]);
        assert_eq!(used.refs, vec!["^a".to_string()]);
        let used = used_labels("[x] 与 [x] 与 [^y][^y]");
        assert_eq!(used.footnotes, vec!["y".to_string()]);
        assert_eq!(used.refs, vec!["x".to_string(), "^y".to_string()]);
    }
}
