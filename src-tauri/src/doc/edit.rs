//! 编辑引擎：编辑 → 文档变更 → **窗口重索引** → 撤销栈。
//!
//! 为什么撤销栈放 Rust 侧：字节偏移是唯一真相（架构文档第 4 章）。
//! 存 UTF-16 会踩"代理对 / 多字节字符"的换算坑；存字节则**跨块撤销天然正确**
//! （块结构变了也不怕——撤销就是把字节区间换回去，再重算一次块结构）。
//! 前端只发 `undo` / `redo` 命令，不自己管历史。
//!
//! 窗口重索引：每次编辑后**只重解析受影响的几个块**（编辑点前后各 2 块），
//! 其余块整体平移字节/行偏移。整篇重解析要 25 ms（2.6 MB），扛不住每键一次。

use serde::Serialize;

use super::blocks::{meta_of, parse_slice_with_state, Block, BlockIndex, BlockKind, BlockMeta};
use super::defs::{
    is_alert_line, is_table_delimiter, line_kind, parse_def_line, verbatim_kind, DocDefs, LineKind,
    Verbatim,
};
use super::model::Document;
use super::render::render_block;

/// 一次可撤销的变更（**字节**区间）。
#[derive(Debug, Clone)]
pub struct Change {
    /// 变更起点（全局字节偏移）。
    pub start: usize,
    /// 被替换掉的旧内容。
    pub removed: String,
    /// 换上去的新内容。
    pub inserted: String,
}

/// 编辑结果：前端据此更新 DOM、光标与虚拟滚动器的块表。
#[derive(Debug, Clone, Serialize)]
pub struct EditOut {
    /// 文档现在的块数。
    pub block_count: u32,
    /// 光标所在块（**新**索引）。
    pub caret_block: u32,
    /// 光标在块内的 UTF-16 偏移。
    pub caret_u16: u32,
    /// 光标所在块起点的全局 UTF-16 偏移。
    pub caret_block_u16: u32,
    /// 光标所在块的源码（前端要拿它填代理 textarea）。
    pub caret_source: String,
    /// 本次编辑让文档的 **UTF-16 长度**变化了多少（插入 - 删除）。
    /// 窗口之后的块，其全局 UTF-16 起点都要跟着平移这么多。
    pub u16_delta: i32,
    /// 重索引窗口：旧块区间 `[win_from, win_from + win_old_len)`
    /// 被 `[win_from, win_from + win_new_len)` 取代。
    pub win_from: u32,
    pub win_old_len: u32,
    pub win_new_len: u32,
    /// **整篇重建**：块表被整体替换（`win_from = 0`、`win_old_len = 旧块数`、
    /// `win_new_len = 新块数`）→ 前端应该整表替换（`setBlocks`）并按视口重取 HTML，
    /// 不要逐块 patch。
    ///
    /// 大文档（4.4 万块）上整篇重建时**不再生成全部块的 HTML**（那要逐块建渲染树，
    /// 实测 5 秒）——只给 meta，HTML 由前端按视口重新取。
    pub full: bool,
    /// 窗口内新块的元数据（顺序对应 win_from..）。
    pub meta: Vec<BlockMeta>,
    /// 窗口内新块的 HTML（顺序对应 win_from..）。
    pub html: Vec<String>,
    /// 文档级定义（脚注 / 引用式链接定义）这次变了没有。
    ///
    /// 变了 → 引用它们的块要重渲染（链接的 URL、脚注的编号都可能变了）。
    /// 前端据此把**已挂载**的块重新取一遍（没挂载的块挂载时自然会取新的）。
    pub defs_changed: bool,
}

/// 一段文本的 UTF-16 code unit 长度（浏览器里的偏移单位）。
fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

// 调试用：最近一次窗口重索引每一轮的现场（只在测试里编译）。
#[cfg(test)]
thread_local! {
    pub(crate) static WIN_DBG: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) };
}

/// 从 `from` 起找下一个空行（`"\n\n"`），返回它**之后**的位置；没有就返回文本长度。
///
/// 空行是段落唯一的稳定终点：段落不会跨过空行 → 窗口盖到空行，
/// 重解析出来的块就一定跟整篇解析一致（否则编辑把段落撑长时，窗口右端
/// 落在旧块尾上 → 重解析出来的还是旧块）。
fn end_of_blank_line(text: &str, from: usize) -> usize {
    match text[from..].find("\n\n") {
        Some(i) => from + i + 2,
        None => text.len(),
    }
}

/// 从 `from` 起找下一个换行，返回它**之后**的位置；没有就返回文本长度。
///
/// 窗口右端必须落在**行尾**（含换行）：切在行尾换行**之前** → 同一段文字
/// 在窗口里和在整篇里解析得不一样 —— comrak 扫 `<…>` 目标时要求目标后面
/// **还有内容**（行尾换行就算，`manual_scan_link_url` 末尾的 `i >= len` 就返回
/// None）→ 空目标 `<>` 正好卡在窗口末尾时**不是**定义 → 增量把它当段落、
/// 整篇把它当定义 → 块类型对不上（CI 上真炸过：增量 `(Paragraph,46,46)` /
/// 重建 `(RefDef,46,46)`）。
fn end_of_line(text: &str, from: usize) -> usize {
    match text[from..].find('\n') {
        Some(i) => from + i + 1,
        None => text.len(),
    }
}

/// 一行是不是**定义行**（`[label]: url` / `[^label]:`，缩进 ≤ 3）。
///
/// 判定用 `parse_def_line`（跟真正扫定义的扫描器同一套规则），只比它松一点：
/// 真正的扫描器还要求"在块起始处"，这里不管——
/// 宁可多判成"是"（多扫一遍文档，慢一点），也不能漏
/// （漏掉的定义永远进不了 `defs`，引用就一直渲染成字面文本）。
fn looks_like_def_line(line: &str) -> bool {
    let head = line.trim_start();
    if line.len() - head.len() > 3 {
        return false;
    }
    let Some((_label, is_footnote, after)) = parse_def_line(head) else {
        return false;
    };
    // 引用式链接定义必须有 URL（`[x]:` 后面空着不算定义 → 是段落）。
    is_footnote || !after.trim().is_empty()
}

/// 一行是不是**像定义行**（能解析成 `[label]:` 且标签非空）。
///
/// 比 `looks_like_def_line` 松一点：脚注定义的**续行**就是按它找结束点的
/// （`[^a]: 脚注` 后面接 `[b]:` → 那个 `[b]:` 结束续行，
/// 虽然它自己未必算定义——`[b]:` 后面没 URL 时只是段落）。
fn looks_like_def_candidate(line: &str) -> bool {
    let head = line.trim_start();
    if line.len() - head.len() > 3 {
        return false;
    }
    match parse_def_line(head) {
        Some((label, _, _)) => !label.is_empty(),
        None => false,
    }
}

/// 一行（含容器前缀 `- ` / `> ` / `1. `）看起来像不像定义行。
///
/// CORE-07：容器行里的 `- [a]: url` / `> [a]: url` 也是文档级定义。
/// 编辑这种行（`- 嵌套项` → `- [g]:项`）时行首性质没变、也不是 `looks_like_def_line`，
/// 但定义表确实变了 → 必须重扫。
fn line_looks_like_def(line: &str) -> bool {
    if looks_like_def_line(line) || looks_like_def_candidate(line) {
        return true;
    }
    let raw = line.trim_end_matches(['\r', '\n']);
    let (rest, consumed) = super::defs::strip_container_prefix(raw);
    consumed > 0 && (looks_like_def_line(rest) || looks_like_def_candidate(rest))
}

/// 把字节偏移对齐到**字符边界**（向前取整）——切字符串前必须先过这一关。
///
/// 偏移可能落在多字节字符中间（编辑范围的最后一个字节），
/// 直接切会 panic（"not a char boundary"）。
fn floor_boundary(text: &str, byte: usize) -> usize {
    let mut b = byte.min(text.len());
    while b > 0 && !text.is_char_boundary(b) {
        b -= 1;
    }
    b
}

/// 某个字节所在那一行的行尾（不含换行）。
fn line_end_of(text: &str, byte: usize) -> usize {
    let byte = floor_boundary(text, byte);
    text[byte..]
        .find('\n')
        .map(|i| byte + i)
        .unwrap_or(text.len())
}

/// 某个字节所在那一行的行首。
fn line_start_of(text: &str, byte: usize) -> usize {
    let byte = floor_boundary(text, byte);
    text[..byte].rfind('\n').map(|i| i + 1).unwrap_or(0)
}

/// 某个字节所在那一行的"块起始性质"——决定**下一行**能不能是顶层定义。
///
/// 跟 `defs::scan_def_lines` 用的是同一套判定（`defs::line_kind`）：
/// 上一行是普通文字 → 段落开着 → 下一行只是段落续行；
/// 上一行是空行 / 标题 / 围栏 / 分隔线 / HTML / 表格 → 下一行开新块。
fn line_kind_at(text: &str, byte: usize) -> LineKind {
    let byte = floor_boundary(text, byte.min(text.len().saturating_sub(1)));
    let s = line_start_of(text, byte);
    let e = line_end_of(text, byte);
    line_kind(&text[s..e])
}

/// 编辑区（含下一行）里有没有**表格分隔行**——表格存不存在，决定它吞不吞后面的定义行。
///
/// 表格的分隔行 `| --- | --- |` 一变（或者被编辑成别的），整张表格就从"有"变"没有"
/// → 它后面直到空行的定义行全部现身 / 消失（fuzz 真炸过：改坏分隔行，
/// 增量定义表少了三个定义）。
fn region_near_table(text: &str, region: (usize, usize)) -> bool {
    let is_delim = |at: usize| {
        let end = line_end_of(text, at);
        is_table_delimiter(text[at..end].trim_end_matches(['\r', '\n']))
    };
    let mut at = region.0;
    while at <= region.1 && at < text.len() {
        if is_delim(at) {
            return true;
        }
        at = line_end_of(text, at) + 1;
    }
    // 编辑区之后**再多看一行**：分隔行就是表格的"开关"，它可能正好在下一行。
    at < text.len() && is_delim(at)
}

/// 编辑区"尾行"的行首（跟 `block_start_may_flip` 的判定同一行）。
///
/// 插入内容以换行结尾 → 换行之后那一行；否则 → 插入内容最后一行。
/// 纯删除 → 删除区起点所在那一行。
fn edited_tail_start(text: &str, start: usize, ins_len: usize) -> usize {
    if ins_len > 0 {
        let ins_end = start + ins_len;
        if text.as_bytes()[ins_end - 1] == b'\n' {
            ins_end
        } else {
            line_start_of(text, ins_end - 1)
        }
    } else {
        line_start_of(text, start)
    }
}

/// 编辑区覆盖的行区间（从编辑点所在行到"编辑结束"所在行），字节半开区间。
fn edited_region(text: &str, start: usize, len: usize) -> (usize, usize) {
    let s = start.min(text.len());
    let ls = line_start_of(text, s);
    let e = (s + len).min(text.len());
    let le = line_end_of(text, if e > s { e } else { s });
    (ls, le)
}

/// 编辑区是否落在某个「定义头 + 续行」的区域里（R-08）。
///
/// 多行目标 / 标题的续行由非法变合法时，之前根本没有 `DocDefs` 条目可重叠
/// （规则 1/3/4/5 都看不到）→ 往上到空行（最多 64 行，跟 `following_nonblank`
/// 对称）找像定义头的行：`[doc]:` 空 after 也算候选。
fn region_in_def_run(text: &str, region: (usize, usize)) -> bool {
    let mut cur = line_start_of(text, region.0);
    for _ in 0..64 {
        if cur == 0 {
            return false;
        }
        let prev_end = cur - 1;
        let prev_start = text[..prev_end].rfind('\n').map(|i| i + 1).unwrap_or(0);
        let prev_line = &text[prev_start..prev_end];
        if prev_line.trim().is_empty() {
            return false;
        }
        if line_looks_like_def(prev_line) {
            return true;
        }
        cur = prev_start;
    }
    false
}

/// 文末最后一个非空行所在的连续非空段起点（忽略文末单个换行）。
fn trailing_nonblank_run_start(text: &str) -> Option<usize> {
    if text.trim().is_empty() {
        return None;
    }
    let mut end = text.len();
    if text.as_bytes()[end - 1] == b'\n' {
        end -= 1;
    }
    let mut run_start = None;
    loop {
        let ls = text[..end].rfind('\n').map(|i| i + 1).unwrap_or(0);
        let line = &text[ls..end];
        if line.trim().is_empty() {
            break;
        }
        run_start = Some(ls);
        if ls == 0 {
            break;
        }
        end = ls - 1;
    }
    run_start
}

/// 编辑区间 `[from, to)` 有没有碰到脚注引用（`[^…]`）。
///
/// 脚注编号是**文档级**的（按引用第一次出现的顺序算），
/// 动一个脚注引用可能给别的脚注改编号 → 碰到了就得整篇重扫。
fn touches_footnote_ref(text: &str, region: (usize, usize), from: usize, to: usize) -> bool {
    let (rs, re) = region;
    let mut at = 0usize;
    while let Some(i) = text[rs + at..re].find("[^") {
        let p = rs + at + i;
        let Some(j) = text[p + 2..].find(']') else {
            break;
        };
        let q = p + 2 + j;
        if from < q + 1 && to > p {
            return true;
        }
        at += i + 2;
    }
    false
}

/// 编辑区（新文本）里有没有 HTML 块的边界记号。
///
/// 用字节级子串判断（只在编辑区里找，区域很短），宁可多扫一次定义：
/// 漏掉一个结束标记 → `defs` 陈旧、幽灵脚注 / 幽灵链接，是数据正确性问题。
fn region_has_html_marker(text: &str, start: usize, ins_len: usize) -> bool {
    let s = start.min(text.len());
    let e = (start + ins_len).min(text.len());
    let region = &text[s..e];
    if !region.contains(['<', '>', ']', '?']) {
        return false;
    }
    let lower = region.to_ascii_lowercase();
    [
        "<!--",
        "-->",
        "<?",
        "?>",
        "<![cdata[",
        "]]>",
        "<!",
        "</script",
        "</style",
        "</pre",
        "</textarea",
        "<script",
        "<style",
        "<pre",
        "<textarea",
    ]
    .iter()
    .any(|m| lower.contains(m))
}

/// 编辑区间有没有动到行首的容器前缀（`>` / 列表项 / 缩进）。
///
/// 容器行里删掉 `- ` / 改缩进，可能让后面的行归属整片变化（fuzz 抓过：
/// `> - 引` 改成 `>  $` 后后面 `[^长]` 重新变成脚注引用）→ 必须重扫定义。
/// 只碰内容的编辑（区间在容器前缀之后）不触发，避免列表里打字每键重扫。
fn region_touches_container_prefix(text: &str, start: usize, len: usize) -> bool {
    let s = start.min(text.len());
    let e = (start + len).min(text.len());
    if e <= s {
        return false;
    }
    let ls = line_start_of(text, s);
    let le = line_end_of(text, s);
    let line = &text[ls..le];
    let (_, consumed) = super::defs::strip_container_prefix(line);
    if consumed > 0 && s < ls + consumed && e > ls {
        return true;
    }
    if s == ls {
        let ins = &text[s..e];
        let first = ins.chars().next();
        if matches!(first, Some('>' | '-' | '+' | '*' | '0'..='9')) {
            return true;
        }
    }
    false
}

/// 一次编辑"改之前"那一片的事实——改完就找不回来了，重扫判断要跟它对账。
struct Before {
    /// 旧文本里编辑区最后一行是什么（决定下一行能不能是顶层定义）。
    tail_kind: LineKind,
    /// 旧文本里编辑区最后一行开的是哪种"原样块"（围栏 / HTML / 缩进代码）。
    /// 这类块会吃掉后续行 → 起点性质一变，后面的定义行就可能整片失效。
    tail_verbatim: Option<Verbatim>,
    /// 旧编辑区（含下一行）里有没有**表格分隔行**——表格存不存在决定它吞不吞后面的定义行。
    touches_table: bool,
    /// 旧编辑区（整行）里有没有脚注引用 `[^…]`——同一行里别的字符一变，
    /// 引用/定义行的身份也可能跟着变（fuzz 抓过：脚注编号 ix 从 0 变 1）。
    fn_ref_in_line: bool,
    /// 旧编辑区里有没有定义行。
    has_def_line: bool,
    /// 这次编辑有没有碰到脚注引用。
    touched_ref: bool,
    /// 这次编辑有没有动过换行（行数变了 → 行的归属可能换人）。
    struct_changed: bool,
    /// 旧编辑区是不是落在某个 HTML 块里（HTML 1–5 类块的结束标记一变，
    /// 块能吞多远就变 → 后面的定义整片失效 / 复活，必须重扫）。
    in_html_block: bool,
    /// 旧编辑区是不是紧挨着某个 HTML 块（type 6/7 到空行为止：把紧邻的空行
    /// 改成非空 / 非空改成空，块能吞多远就变 → 后面的定义整片失效 / 复活）。
    near_html_block: bool,
    /// 旧编辑区所在的块里有没有脚注引用 `[^…]`。
    /// 行内代码 / 链接 / 强调等行内结构一变，可能把同一块里的 `[^x]` 吞成字面
    /// （或反过来）→ 脚注编号顺序变 → 必须重扫（fuzz 抓过：插入一个反引号）。
    fn_ref_in_block: bool,
    /// 旧编辑区有没有动到行首容器前缀（`>` / 列表项 / 缩进）。
    touches_container_prefix: bool,
    /// 旧编辑区各行是不是 callout 标记行（`>[!NOTE]`）。
    /// Alert ↔ Quote 会改变容器里 `[l]:` 的定义身份（R-09）。
    alert_lines: Vec<bool>,
}

/// 撤销栈上限。再老的步骤丢掉，内存不跟着会话时长涨。
const UNDO_LIMIT: usize = 1024;

/// 连续输入合并的“队尾”类型（CORE-13）：上一帧是简单插入还是简单删除。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum MergeTail {
    Insert,
    Delete,
}

/// 一次简单插入：纯插入一个字符、不含换行。
fn simple_insert(removed: &str, inserted: &str) -> bool {
    removed.is_empty()
        && inserted.chars().count() == 1
        && !inserted.contains(['\n', '\r'])
}

/// 一次简单删除：纯删除一个字符、不含换行。
fn simple_delete(removed: &str, inserted: &str) -> bool {
    inserted.is_empty()
        && removed.chars().count() == 1
        && !removed.contains(['\n', '\r'])
}

/// 文档 + 块索引 + 撤销栈。
pub struct Editor {
    pub doc: Document,
    pub index: BlockIndex,
    /// 文档级定义（脚注 / 引用式链接定义）——渲染块时要拼在后面一起解析。
    pub defs: DocDefs,
    /// 文档的行尾风格：含 "\r\n" 就是 CRLF。
    /// 前端的 textarea 会把 `\r\n` 规范成 `\n`（HTML 规范），
    /// 所以插入的换行必须转回文档自己的风格，否则行尾会变花。
    crlf: bool,
    undo: Vec<Change>,
    redo: Vec<Change>,
    /// 合并输入时上一帧的类型；undo/redo、空行/粘贴、非 merge 编辑后清零。
    merge_tail: Option<MergeTail>,
}

impl Editor {
    pub fn new(text: &str) -> Self {
        let doc = Document::new(text);
        let index = BlockIndex::build(&doc);
        let defs = DocDefs::scan(doc.text());
        let crlf = doc.text().contains("\r\n");
        Self {
            doc,
            index,
            defs,
            crlf,
            undo: Vec::new(),
            redo: Vec::new(),
            merge_tail: None,
        }
    }

    /// 把插入文本里的换行统一成文档的行尾风格。
    fn normalize_eol(&self, text: &str) -> String {
        // 先把所有换行格式归一成 `\n`：`\r\r\n` 是前端把已有 `\r\n` 再按 `\n`
        // 展开的产物（CORE-15）→ 只算一个换行，不能变成双空行；孤立 `\r` 也算换行。
        let unified = text
            .replace("\r\r\n", "\n")
            .replace("\r\n", "\n")
            .replace('\r', "\n");
        if self.crlf {
            unified.replace('\n', "\r\n")
        } else {
            unified
        }
    }

    /// 编辑：把全局 UTF-16 区间 `[start, end)` 替换成 `text`。
    ///
    /// 每次编辑一帧（旧语义，不合并）；需要连续输入合并时用 `edit_with_merge`。
    pub fn edit(&mut self, start: u32, end: u32, text: &str) -> EditOut {
        self.edit_with_merge(start, end, text, false)
    }

    /// 编辑；`merge=true` 时把连续相邻的同向简单输入/删除合并进上一条 undo 记录。
    ///
    /// 合并判据（CORE-13，最小安全版）：
    /// - 只合并**单字符、无换行**的纯插入 / 纯删除；Enter / 换行 / 多字符粘贴
    ///   永远单独一帧，并且会打断合并链；
    /// - 插入：新插入紧接在上一条 `inserted` 末尾（`start == 上条.start + 上条.inserted.len()`）；
    /// - 删除：Backspace 连续（`新.start + 新.removed.len() == 上条.start`，删在前面）
    ///   或 Delete 连续（`新.start == 上条.start`，删在后面）；
    /// - undo / redo、非 merge 编辑之后，合并链清空（下一键重新开一组）；
    /// - 合并只改栈顶那一帧，栈长度不增长（不会提前挤掉 1024 步上限里的旧历史）。
    pub fn edit_with_merge(&mut self, start: u32, end: u32, text: &str, merge: bool) -> EditOut {
        let sb = self.doc.utf16_to_byte(start as usize);
        let eb = self.doc.utf16_to_byte(end as usize).max(sb);
        let removed = self.doc.text()[sb..eb].to_string();
        let inserted = self.normalize_eol(text);
        // 文本没变（空编辑 / 同文替换）：不压撤销帧、不动 redo、不重扫定义，
        // 只把当前光标所在块的现存状态回给前端（F9：空 edit 曾多压一层撤销帧）。
        if removed == inserted {
            return self.noop_out(sb + inserted.len());
        }

        let mut merged = false;
        if merge {
            let kind = if simple_insert(&removed, &inserted) {
                Some(MergeTail::Insert)
            } else if simple_delete(&removed, &inserted) {
                Some(MergeTail::Delete)
            } else {
                None
            };
            if let (Some(kind), Some(last)) = (kind, self.undo.last_mut()) {
                match (self.merge_tail, kind) {
                    (Some(MergeTail::Insert), MergeTail::Insert)
                        if sb == last.start + last.inserted.len() =>
                    {
                        last.inserted.push_str(&inserted);
                        merged = true;
                    }
                    (Some(MergeTail::Delete), MergeTail::Delete)
                        if last.inserted.is_empty() && last.removed.chars().count() >= 1 =>
                    {
                        if sb + removed.len() == last.start {
                            // Backspace 链：删在上一条前面 → 删的文本拼在前面
                            last.start = sb;
                            last.removed = format!("{removed}{}", last.removed);
                            merged = true;
                        } else if sb == last.start {
                            // Delete 链：删在上一条后面 → 删的文本拼在后面
                            last.removed.push_str(&removed);
                            merged = true;
                        }
                    }
                    _ => {}
                }
            }
        }

        let out = self.apply(sb, &removed, &inserted);
        if !merged {
            self.undo.push(Change {
                start: sb,
                removed,
                inserted,
            });
            // 长会话里每键一条记录。超过上限就丢掉最老的，避免撤销栈跟打字时长一起涨。
            if self.undo.len() > UNDO_LIMIT {
                let drop_n = self.undo.len() - UNDO_LIMIT;
                self.undo.drain(0..drop_n);
            }
        }
        self.redo.clear();
        self.merge_tail = if !merge {
            None
        } else if merged {
            self.merge_tail
        } else {
            // 新一帧：只有简单单字符插入/删除才开启合并链
            let last = self.undo.last();
            last.and_then(|ch| {
                if simple_insert(&ch.removed, &ch.inserted) {
                    Some(MergeTail::Insert)
                } else if simple_delete(&ch.removed, &ch.inserted) {
                    Some(MergeTail::Delete)
                } else {
                    None
                }
            })
        };
        out
    }

    /// 撤销一步。
    pub fn undo(&mut self) -> Option<EditOut> {
        let ch = self.undo.pop()?;
        self.merge_tail = None;
        let out = self.apply(ch.start, &ch.inserted, &ch.removed);
        self.redo.push(ch);
        Some(out)
    }

    /// 重做一步。
    pub fn redo(&mut self) -> Option<EditOut> {
        let ch = self.redo.pop()?;
        self.merge_tail = None;
        let out = self.apply(ch.start, &ch.removed, &ch.inserted);
        self.undo.push(ch);
        Some(out)
    }

    /// 能否撤销 / 重做（前端用来决定要不要吞掉快捷键）。
    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    /// 全部块的元数据（前端建高度估算表用）。
    pub fn meta_all(&self) -> Vec<BlockMeta> {
        self.index
            .blocks
            .iter()
            .map(|b| meta_of(&self.doc, b))
            .collect()
    }

    /// 渲染 `[from, from + count)` 区间的块。
    pub fn blocks_html(&self, from: usize, count: usize) -> Vec<String> {
        let n = self.index.len();
        let start = from.min(n);
        let end = from.saturating_add(count).min(n);
        self.index.blocks[start..end]
            .iter()
            .map(|b| render_block(&self.doc, b, &self.defs))
            .collect()
    }

    /// 某个块的源码（代理 textarea 要的就是它）。
    pub fn block_source(&self, index: usize) -> Option<&str> {
        self.index.blocks.get(index).map(|b| b.source(&self.doc))
    }

    /// 脚注定义所在的块索引（前端点脚注引用时要跳过去）。
    pub fn footnote_block(&self, label: &str) -> Option<usize> {
        let d = self.defs.footnote(label)?;
        Some(self.block_of(d.start))
    }

    /// 刮掉文末 Enter 用来占住空段的 ZWSP，避免写进磁盘。
    ///
    /// 只删「明确占位」的 ZWSP：
    /// 1. 整块只有空白 + ZWSP 的占位块；
    /// 2. 文末最后一块里结尾的 ZWSP，且历史里确实有过换行占位插入
    ///    （`…\n\u{200b}`）——用户在占位前打字（`x\u{200b}`）也能刮掉，
    ///    而文件里本来就有的正文 ZWSP（`a\u{200b}`）不会被误删。
    ///
    /// 历史改写只动“当前仍在的占位 span”对应的 inserted/removed 与坐标；
    /// 正文里的 ZWSP（例如删掉的 `a\u{200b}b`）在历史里原样保留（CORE-11）。
    pub fn scrub_zwsp_placeholders(&mut self) -> bool {
        if !self.doc.text().contains('\u{200b}') {
            return false;
        }
        let mut spans: Vec<(usize, usize)> = Vec::new();
        let last_i = self.index.blocks.len().saturating_sub(1);
        for (i, b) in self.index.blocks.iter().enumerate() {
            let src = b.source(&self.doc);
            let pure = src.contains('\u{200b}')
                && src.chars().all(|c| c == '\u{200b}' || c.is_whitespace());
            if !pure {
                continue;
            }
            for (off, ch) in src.char_indices() {
                if ch == '\u{200b}' {
                    let a = b.start_byte + off;
                    spans.push((a, a + '\u{200b}'.len_utf8()));
                }
            }
            let _ = i == last_i;
        }
        // 文末最后一块结尾的 ZWSP：只有**当前仍生效**的占位插入才当占位
        // （`hello\n\nx\u{200b}`：在占位前打字后 ZWSP 仍在块尾）。
        // 已撤销（redo 栈）或已被删掉的占位不能再据此刮正文 ZWSP（R-12）。
        if let Some(b) = self.index.blocks.last() {
            let src = b.source(&self.doc);
            let trimmed = src.trim_end_matches(|c: char| c.is_whitespace());
            let bytes = trimmed.as_bytes();
            let mut end = bytes.len();
            while end >= '\u{200b}'.len_utf8()
                && &bytes[end - '\u{200b}'.len_utf8()..end] == "\u{200b}".as_bytes()
            {
                let a = b.start_byte + end - '\u{200b}'.len_utf8();
                if self.trailing_zwsp_is_placeholder(a) {
                    spans.push((a, a + '\u{200b}'.len_utf8()));
                }
                end -= '\u{200b}'.len_utf8();
            }
        }
        if spans.is_empty() {
            return false;
        }
        spans.sort_by_key(|(a, _)| *a);
        spans.dedup();
        // 文末纯占位块：刮完直接弹掉末块即可，免整篇重索引。
        let only_pure_last = spans.iter().all(|(a, _)| {
            self.index
                .blocks
                .last()
                .is_some_and(|b| *a >= b.start_byte && *a < b.end_byte)
        }) && self.index.blocks.last().is_some_and(|b| {
            let src = b.source(&self.doc);
            src.contains('\u{200b}')
                && src.chars().all(|c| c == '\u{200b}' || c.is_whitespace())
        });
        if !self.rewrite_history_for_scrub(&spans) {
            self.undo.clear();
            self.redo.clear();
        }
        for (start, end) in spans.iter().copied().rev() {
            self.doc.replace(start..end, "");
        }
        if only_pure_last && !self.index.blocks.is_empty() {
            self.index.blocks.pop();
        } else {
            self.index = BlockIndex::build(&self.doc);
            self.defs = DocDefs::scan(self.doc.text());
        }
        true
    }

    /// 文末当前位置 `at` 的 ZWSP 是不是**当前仍生效**的占位插入（前端 Enter 格式）。
    ///
    /// 沿 undo 栈反向把 `at` 映射回每一帧之前的位置：若它落在某帧 `inserted`
    /// 末尾的 `\u{200b}`（`"\u{200b}"` / `…\n\u{200b}"`）→ 是占位。
    /// 只看 undo 栈（redo 里是已撤销的占位）；走不回任何插入源（初始文档里就有）
    /// → 是正文 ZWSP，不能刮（R-12）。
    fn trailing_zwsp_is_placeholder(&self, at: usize) -> bool {
        let mut q = at;
        for ch in self.undo.iter().rev() {
            let s = ch.start;
            let il = ch.inserted.len();
            let rl = ch.removed.len();
            if q >= s + il {
                q = q - il + rl;
            } else if q >= s {
                let off = q - s;
                let bytes = ch.inserted.as_bytes();
                if off > il || !ch.inserted.is_char_boundary(off) {
                    return false;
                }
                let tail_ok =
                    &bytes[off..] == "\u{200b}".as_bytes() && (off == 0 || bytes[off - 1] == b'\n');
                return tail_ok;
            }
        }
        false
    }

    /// 按即将删除的占位 span（当前文档坐标）改写撤销 / 重做记录。
    ///
    /// **只裁掉与这些占位对应的字节**：正文 ZWSP 在 `removed` / `inserted` 里原样保留。
    /// - undo 栈从最新往最旧回溯：占位在 inserted 里 → 从 inserted 裁掉；
    ///   在替换区间之后的占位坐标映射回旧状态；各帧 start 按区间之前的占位字节左移。
    /// - redo 栈从当前往未来正序：占位在 removed 里 → 从 removed 裁掉并消失；
    ///   之后的占位右移；start 同样左移。
    ///
    /// 失败返回 false → 调用方清空栈（无法安全改写）。
    fn rewrite_history_for_scrub(&mut self, spans: &[(usize, usize)]) -> bool {
        let mut p: Vec<(usize, usize)> = spans.to_vec();
        for ch in self.undo.iter_mut().rev() {
            let s = ch.start;
            let li = ch.inserted.len();
            let lr = ch.removed.len();
            let before: usize = p
                .iter()
                .filter(|(_, b)| *b <= s)
                .map(|(a, b)| b - a)
                .sum();
            let mut next: Vec<(usize, usize)> = Vec::new();
            let mut strip: Vec<(usize, usize)> = Vec::new();
            for &(a, b) in &p {
                if b <= s {
                    next.push((a, b));
                } else if a >= s + li {
                    let na = a - li + lr;
                    next.push((na, na + (b - a)));
                } else if a >= s && b <= s + li {
                    strip.push((a - s, b - s));
                } else {
                    return false;
                }
            }
            strip.sort_by_key(|x| x.0);
            for &(a, b) in strip.iter().rev() {
                ch.inserted.replace_range(a..b, "");
            }
            ch.start = s - before;
            p = next;
        }
        let mut p: Vec<(usize, usize)> = spans.to_vec();
        for ch in self.redo.iter_mut().rev() {
            let s = ch.start;
            let lr = ch.removed.len();
            let li = ch.inserted.len();
            let before: usize = p
                .iter()
                .filter(|(_, b)| *b <= s)
                .map(|(a, b)| b - a)
                .sum();
            let mut next: Vec<(usize, usize)> = Vec::new();
            let mut strip: Vec<(usize, usize)> = Vec::new();
            for &(a, b) in &p {
                if b <= s {
                    next.push((a, b));
                } else if a >= s + lr {
                    let na = a - lr + li;
                    next.push((na, na + (b - a)));
                } else if a >= s && b <= s + lr {
                    strip.push((a - s, b - s));
                } else {
                    return false;
                }
            }
            strip.sort_by_key(|x| x.0);
            for &(a, b) in strip.iter().rev() {
                ch.removed.replace_range(a..b, "");
            }
            ch.start = s - before;
            p = next;
        }
        true
    }

    // ---------- 内部 ----------

    /// 应用一次字节区间变更，并重算块结构。
    fn apply(&mut self, start: usize, removed: &str, inserted: &str) -> EditOut {
        let end = start + removed.len();
        // 受影响的旧块要在改之前算出来（改完偏移就变了）。
        let (bs, bend) = self.blocks_around(start, end);
        // 改之前那一片的事实——改完就找不回来了。
        let before = self.before_edit(start, end, removed, inserted);
        self.doc.replace(start..end, inserted);
        let delta = inserted.len() as isize - removed.len() as isize;
        let defs_changed = self.refresh_defs(start, end, delta, inserted.len(), &before);
        let new_end = start + inserted.len();
        // 结构可能一路蔓延的编辑 → 直接整篇重算（窗口那套"按空白行扩"的启发式
        // 只能兜住"编辑块自己被切断"，兜不住"编辑把**后面别的块**的范围改了"）：
        //
        // 1. 动了换行：行的归属换人 → 后面每一行的块起始身份都可能变，
        //    列表 / HTML / 围栏都能把范围改到很远（fuzz 抓到的：插两个换行，
        //    后面 `- 项目` 的列表从 1 行变成吃到第 22 行）。
        // 2. 编辑区那行的「原样块」性质变了（HTML ↔ 围栏 ↔ 缩进代码）：
        //    它吃掉的后续行范围整片变（fuzz 抓到的：`</div ` 被改坏 → 列表扩到很远）。
        //
        // 两者都是"结构性编辑"（回车 / 改坏围栏），不是逐字打字 →
        // 整篇重算（2.6 MB 约 25 ms 的块索引 + 一次 meta 同步）可以接受；
        // 逐字打字仍然走增量窗口（每键 0.04–0.14 ms）。
        //
        // 标题 / 列表这类「块起始性质」的变化**不**整篇重算：它只影响编辑块
        // 自己的范围，窗口扩到块完整就够了（大文档上每敲一个标题标记都整篇重算
        // 会把"滚动中输入"顶到几百毫秒）。
        let tail_verbatim_changed =
            !before.struct_changed && self.tail_verbatim_changed(start, inserted.len(), &before);
        let rebuild_all = before.struct_changed || tail_verbatim_changed;
        let (win_from, win_old_len, win_new_len) = if rebuild_all {
            let old_len = self.index.len();
            self.index = BlockIndex::build(&self.doc);
            (0, old_len, self.index.len())
        } else {
            self.reindex(bs, bend, delta, start, new_end)
        };
        // 文档的 UTF-16 长度变化：窗口之后的块，其全局偏移都要跟着平移。
        let u16_delta = utf16_len(inserted) as i32 - utf16_len(removed) as i32;
        self.out(
            win_from,
            win_old_len,
            win_new_len,
            start + inserted.len(),
            u16_delta,
            defs_changed,
        )
    }

    /// 变更区间 `[gstart, gend)` 触及的旧块范围。
    fn blocks_around(&self, gstart: usize, gend: usize) -> (usize, usize) {
        let bs = self
            .index
            .blocks
            .partition_point(|b| b.start_byte <= gstart)
            .saturating_sub(1);
        let be = self
            .index
            .blocks
            .partition_point(|b| b.start_byte < gend.max(gstart + 1))
            .saturating_sub(1);
        (bs, be.max(bs))
    }

    /// 窗口重索引：只重解析受影响的几个块，其余块整体平移。
    ///
    /// 返回 `(win_from, win_old_len, win_new_len)`。
    ///
    /// `edit_new_end` 是这次编辑在**新**文本里的终点。块内容不含行尾换行，
    /// 窗口必须盖住真实被改的字节，并且先和文档长度比过再切片。
    ///
    /// `edit_start` 是编辑起点（字节，新旧坐标相同）。
    fn reindex(
        &mut self,
        bs: usize,
        bend: usize,
        delta: isize,
        edit_start: usize,
        edit_new_end: usize,
    ) -> (usize, usize, usize) {
        let n = self.index.len();
        if n == 0 {
            self.index = BlockIndex::build(&self.doc);
            return (0, 0, self.index.len());
        }
        let win_from = bs.saturating_sub(2);
        let win_to = (bend + 2).min(n - 1);
        // 编辑落在**第一个块之前**（文档开头那段文字不属于任何块：
        // 链接定义会被 comrak 吃掉）→ 那一段怎么解析取决于它前面的内容
        // （编辑可能把定义改成普通段落）→ 窗口起点没法用一个旧块起点代表
        // → 整篇重算（这种编辑罕见）。
        //
        // 以前是直接拿旧块起点去切新文本：那个起点在编辑**之后** → 坐标已经
        // 跟着编辑平移了 → 切到了多字节字符中间 → panic（CI 上真炸过：
        // start byte index 60 is not a char boundary）。
        if edit_start < self.index.blocks[0].start_byte {
            let old_len = n;
            self.index = BlockIndex::build(&self.doc);
            return (0, old_len, self.index.len());
        }
        // 起点一定在编辑之前（`blocks_around` 保证）→ 编辑前面的字节没动 → 旧坐标仍有效。
        //
        // 窗口左端**多带三块**当上下文：单独解析这一段，结果可能和整篇不一样。
        // comrak 有个怪癖：处理完定义行会留一个**空段落** → 下一行的
        // **空列表项**就不能打断段落（CommonMark 规则）→ 同样的 `- ` 行，
        // 窗口里是 List、整篇里是 Paragraph（CI 上真炸过）。
        // 只带一块还不够：空段落 + 空列表项的组合要看**两块之前**的状态
        // （fuzz 真炸过：`" *"` 在窗口里判成 Paragraph、整篇里判成 List）。
        // 带两块还不够：编辑会让**窗口前面那个块**长进窗口里（列表的续行把
        // 中间几行定义吞掉 → 整篇里是 `List(9,18)`，窗口从第 11 行切起就看不到
        // 列表起点 → 那些行仍是顶层定义；本地 release fuzz 真炸过：seed=3370 step=16）。
        // 带上前面三块 → 那块也在窗口里 → 解析结果跟旧索引对不上就整篇重算（见下）。
        let ctx_from = win_from.saturating_sub(3);
        let win_start = line_start_of(self.doc.text(), self.index.blocks[ctx_from].start_byte);
        // 窗口左端前面还有**没被任何块盖住**的非空白文字 → 整篇重算。
        //
        // 那是被 comrak 吃掉、我们扫描器没认出来的定义行（`[b]:` 空目标后面紧跟正文
        // 时 comrak 会跨行消费）。窗口看不到它 → 复现不出 comrak"消费完定义留一个
        // 空段落"的状态 → 后面那行的块类型会判错（本地 release fuzz 真炸过：
        // seed=1033 step=3，增量 `(CodeBlock,3,3)` / 重建 `(Paragraph,3,3)`）。
        //
        // 正常定义行会被扫描器认出来、收进 `RefDef` 块（盖住了）→ 这条只在
        // "扫描器模型跟 comrak 有分歧"的写法上触发，代价是一次整篇重算。
        let gap_from = if ctx_from == 0 {
            0
        } else {
            self.index.blocks[ctx_from - 1].end_byte
        };
        if !self.doc.text()[gap_from..win_start].trim().is_empty() {
            let old_len = n;
            self.index = BlockIndex::build(&self.doc);
            return (0, old_len, self.index.len());
        }
        let win_end_old = self.index.blocks[win_to].end_byte;
        let doc_len = self.doc.len();
        let mut end = win_end_old as isize + delta;
        if edit_new_end as isize > end {
            end = edit_new_end as isize;
        }
        if win_start > doc_len || end < win_start as isize || end > doc_len as isize {
            let old_len = n;
            self.index = BlockIndex::build(&self.doc);
            return (0, old_len, self.index.len());
        }
        // 窗口的右端：编辑所在的那块**可能变长**（编辑可能把段落撑长、
        // 把列表拉长）→ 它的尾巴必须完整 → 不够就往后扩，扩到它完整为止。
        //
        // 不能一刀切到"下一个空行"：空行只对**段落**是稳定边界，列表 / 脚注的
        // 内容可以在空行之后继续（缩进续行）→ 切进去就把块切断了
        // （CI 上真炸过：增量 (List, 11, 11, …) / 重建 (List, 11, 13, …)）。
        let win_start_line = self.doc.line_of_byte(win_start);
        // 窗口右端要落在**行尾**（含换行）—— 见 `end_of_line` 的注释。
        // 判据：右端**前一个字节不是换行** → 它停在行内容末尾（或行中间）
        // → 把这一行剩下的部分（含行尾换行）包进来。
        let mut win_end = end as usize;
        if win_end > win_start
            && win_end < doc_len
            && self.doc.text().as_bytes()[win_end - 1] != b'\n'
        {
            win_end = end_of_line(self.doc.text(), win_end);
        }
        let mut cut = false;
        #[cfg(test)]
        WIN_DBG.with(|d| d.borrow_mut().clear());
        for _round in 0..32 {
            let text = &self.doc.text()[win_start..win_end];
            let (rel, unclosed_fence) = parse_slice_with_state(text);
            // 编辑所在的那块在窗口里**被切断**了吗？被切断就得往后扩。
            //
            // 判据一：**没闭合的围栏代码块**（comrak 自己知道：`closed`）。
            // 它一定延伸到窗口末尾之外 → 窗口把它切断了 → 继续扩。
            //
            // 判据二：被编辑块的**末行** == 窗口**末行** → 它跑到了窗口尽头
            // → 可能被切断（段落、列表这类"到空行为止"的块）。
            //
            // 判据一为什么不能靠行号代替：comrak 给**没闭合**的围栏代码块的
            // sourcepos 终点停在**最后一个非空内容行**上 —— 跟"围栏正好闭合在
            // 那一行"在行号上完全一样（CI 上真炸过：增量 (CodeBlock,2,15)
            // / 重建 (CodeBlock,2,27)，扩了一行空行它的末行还是 15）。
            let win_last_line = self
                .doc
                .line_of_byte(win_end.saturating_sub(1).max(win_start));
            let edited_last_line = rel
                .iter()
                .find(|b| {
                    win_start + b.start_byte <= edit_new_end
                        && edit_new_end <= win_start + b.end_byte
                })
                .map(|b| win_start_line + b.end_line - 1);
            // 找不到编辑所在的那块 → 当成被切断（保守：宁可多扩一次）
            let maybe_cut = unclosed_fence
                || match edited_last_line {
                    Some(l) => l == win_last_line,
                    None => true,
                };
            #[cfg(test)]
            WIN_DBG.with(|d| {
                d.borrow_mut().push_str(&format!(
                    "轮{_round} win=[{win_start},{win_end}) 行={win_start_line}..{win_last_line} \
                     edited_last_line={edited_last_line:?} maybe_cut={maybe_cut} \
                     围栏没闭合={unclosed_fence} rel={:?}\n",
                    rel.iter()
                        .map(|b| (b.start_line, b.end_line, b.start_byte, b.end_byte))
                        .collect::<Vec<_>>()
                ));
            });
            if !maybe_cut {
                cut = false;
                break;
            }
            let next = end_of_blank_line(self.doc.text(), win_end);
            if next <= win_end {
                cut = false; // 到文末了 → 这块已经完整
                break;
            }
            cut = true;
            win_end = next;
        }
        // 扩了 32 次还没完整（病态文档）→ 整篇重算（慢一点，但绝不能算错）。
        if cut {
            let old_len = n;
            self.index = BlockIndex::build(&self.doc);
            return (0, old_len, self.index.len());
        }
        // ---- 解析上下文（只解析、不进索引）----------------------------------
        //
        // comrak 的"块收尾"判定会看**紧跟着的那一块**：段落后面跟表格时，
        // 表格解析会把段落最后一行拆成表头（`try_inserting_table_header_paragraph`），
        // 段落开头的定义行因此**不被消费**；窗口里看不到表格 → 同一段被判成
        // "定义已消费" → 增量多出一个 RefDef、跟整篇重建对不上
        // （fuzz 真炸过：seed=290 step=4）。
        //
        // 修法：窗口末尾**多带一个旧块**一起交给 comrak 解析，但只取窗口内的块——
        // 上下文块不进索引（它本来就是干净的，由旧索引继续持有）。
        let base_end = win_end;
        let mut parse_end = win_end;
        if win_end < doc_len {
            let old_base = (win_end as isize - delta).max(0) as usize;
            let covered = self
                .index
                .blocks
                .partition_point(|b| b.end_byte <= old_base);
            if covered < n {
                let ctx_end_old = self.index.blocks[covered].end_byte as isize + delta;
                if ctx_end_old > win_end as isize && ctx_end_old <= doc_len as isize {
                    parse_end = ctx_end_old as usize;
                }
            }
        }
        // 切片右端必须落在**行尾**（含换行）：行尾的定义行问 comrak 时，
        // 目标后面没有换行会被判成"不是定义"（bug #14：`[p]: <>` 卡在文本末尾）。
        if parse_end > win_start
            && parse_end < doc_len
            && self.doc.text().as_bytes()[parse_end - 1] != b'\n'
        {
            parse_end = end_of_line(self.doc.text(), parse_end);
        }
        let (parsed, _unclosed) = parse_slice_with_state(&self.doc.text()[win_start..parse_end]);
        let mut rel: Vec<Block> = Vec::with_capacity(parsed.len());
        for b in parsed {
            let abs_start = win_start + b.start_byte;
            if abs_start >= base_end {
                break; // 这一块起只当上下文，不替换旧索引
            }
            if win_start + b.end_byte > base_end {
                // 窗口右端不是块边界（新结构比旧索引长）→ 宁可整篇重算
                let old_len = n;
                self.index = BlockIndex::build(&self.doc);
                return (0, old_len, self.index.len());
            }
            rel.push(b);
        }
        let text = &self.doc.text()[win_start..base_end];
        let win_end = base_end;

        // 窗口自洽性：第一个块之前只能剩**空白**（窗口从行首切，可能带着缩进）；
        // 最后一个块之后也只能剩空白（窗口末尾那个空行不属于任何块）。
        let leading_ok = rel
            .first()
            .is_some_and(|b| text[..b.start_byte].trim().is_empty());
        let trailing_ok = rel
            .last()
            .is_some_and(|b| b.end_byte <= text.len() && text[b.end_byte..].trim().is_empty());
        let ok = leading_ok && trailing_ok;
        // 编辑点**之前**的块没被改过 → 窗口里重新解析的结果必须跟旧索引逐块一致。
        // 不一致说明窗口左端上下文不够（同一个块在窗口里和整篇里判成了不同的东西）
        // → 整篇重算。fuzz 真炸过：缩进的列表块从"块起点"切会丢掉那几格缩进，
        // 后面一个空列表项 `"*"` 在窗口里是 List、整篇里是 Paragraph。
        let pre_ok = rel
            .iter()
            .take_while(|b| win_start + b.end_byte <= edit_start)
            .all(|b| {
                let abs_start = win_start + b.start_byte;
                let abs_end = win_start + b.end_byte;
                self.index
                    .blocks
                    .iter()
                    .find(|o| o.start_byte == abs_start)
                    .is_some_and(|o| o.kind == b.kind && o.end_byte == abs_end)
            });
        // 上下文块（窗口多带的那几块）必须解析成**原来那些块**——
        // 不一样就说明上下文还是不够（这段的解析依赖更前面的内容）
        // → 整篇重算（慢一点，但绝不能算错）。
        let ctx_n = win_from - ctx_from;
        let ctx_same = ctx_n <= rel.len()
            && (0..ctx_n).all(|i| {
                let b = &rel[i];
                let old = &self.index.blocks[ctx_from + i];
                b.kind == old.kind
                    && win_start + b.start_byte == old.start_byte
                    && win_start + b.end_byte == old.end_byte
            });
        if !ok || !ctx_same || !pre_ok {
            // 理论不可达：窗口从块边界起、到块边界止，变更又完全落在窗口内，
            // 所以窗口必然自洽。真触发时宁可整篇重算（慢一点）也不能算错。
            let old_len = n;
            self.index = BlockIndex::build(&self.doc);
            return (0, old_len, self.index.len());
        }

        let mut out: Vec<Block> = Vec::with_capacity(rel.len());
        for b in rel {
            out.push(Block {
                kind: b.kind,
                start_line: win_start_line + b.start_line - 1,
                end_line: win_start_line + b.end_line - 1,
                start_byte: win_start + b.start_byte,
                end_byte: win_start + b.end_byte,
            });
        }
        let win_new_len = out.len();
        // 被撑长的段落把后面的旧块也吞了 → 窗口盖到的旧块比原来多 →
        // 一并替换掉（否则旧块会留在新块后面 → 重复）。
        // 空行在**旧**文本里的位置：新位置减去 delta（编辑之后的文本整体平移 delta）。
        let old_blank = win_end.saturating_sub_signed(delta);
        let win_to = self
            .index
            .blocks
            .partition_point(|b| b.start_byte < old_blank)
            .saturating_sub(1)
            .max(win_to);
        // 窗口右端可能落在某个旧块的**中间**：窗口是按"下一个空行"扩的，
        // 空行后面那个旧块可能还在延续（比如一个吃到文末的未闭合围栏）。
        // 拼接按"起点 < 窗口右端"把那个旧块**整个**换掉 → 它超出窗口的尾巴
        // 没有对应的新块 → 块凭空消失（CI 上差分 fuzz 真炸过：增量 3 块 / 重建 6 块）。
        // 要替换的旧块必须整个落在窗口里，否则整篇重算。
        if self.index.blocks[win_to].end_byte > old_blank {
            let old_len = n;
            self.index = BlockIndex::build(&self.doc);
            return (0, old_len, self.index.len());
        }
        let old_win_last_line = self.index.blocks[win_to].end_line;
        let new_win_last_line = out.last().map(|b| b.end_line).unwrap_or(win_start_line);
        let delta_lines = new_win_last_line as isize - old_win_last_line as isize;

        // 窗口之后的块：字节与行号整体平移。
        for b in &mut self.index.blocks[win_to + 1..] {
            b.start_byte = (b.start_byte as isize + delta) as usize;
            b.end_byte = (b.end_byte as isize + delta) as usize;
            b.start_line = (b.start_line as isize + delta_lines) as usize;
            b.end_line = (b.end_line as isize + delta_lines) as usize;
        }
        self.index.blocks.splice(ctx_from..=win_to, out);
        (ctx_from, win_to - ctx_from + 1, win_new_len)
    }

    /// 文本没变的编辑：不改任何状态，只回当前光标所在块（或空文档）的现状。
    fn noop_out(&self, caret_byte: usize) -> EditOut {
        if self.index.blocks.is_empty() {
            return self.out(0, 0, 0, caret_byte, 0, false);
        }
        let b = self.block_of(caret_byte);
        self.out(b, 1, 1, caret_byte, 0, false)
    }

    /// 组装给前端的编辑结果。
    fn out(
        &self,
        win_from: usize,
        win_old_len: usize,
        win_new_len: usize,
        caret_byte: usize,
        u16_delta: i32,
        defs_changed: bool,
    ) -> EditOut {
        let n = self.index.len();
        let caret_block = if n == 0 {
            0
        } else {
            self.block_of(caret_byte).min(n - 1)
        };
        let (caret_u16, caret_block_u16, caret_source) = if n == 0 {
            (0, 0, String::new())
        } else {
            let b = &self.index.blocks[caret_block];
            let bu = self.doc.byte_to_utf16(b.start_byte);
            (
                // 光标可能落在**块起点之前**（比如第一行缩进里、两个块之间的空行里）→
                // 这时块内偏移是 0，不能算成负数（CI 上真炸过：
                // attempt to subtract with overflow）。
                self.doc.byte_to_utf16(caret_byte).saturating_sub(bu),
                bu,
                b.source(&self.doc).to_string(),
            )
        };
        let meta: Vec<BlockMeta> = (win_from..win_from + win_new_len)
            .map(|i| meta_of(&self.doc, &self.index.blocks[i]))
            .collect();
        // 整篇重建时**不逐块渲染 HTML**：4.4 万块逐块建渲染树实测要 5 秒。
        // 前端拿到 full=true 会整表替换并按视口重新取 HTML（`get_blocks_html`）。
        // 窗口盖住整篇旧块与整篇新块（块数可变）→ 全量重建；不能拿新块数
        // 去比旧块数，否则拆段/合段/粘贴多段（块数一变）会退回逐块渲染全部 HTML。
        // 窗口替换不变量：new_len = old_len - win_old_len + win_new_len。
        let old_blocks = n.saturating_sub(win_new_len) + win_old_len;
        let full = win_from == 0 && win_old_len == old_blocks && win_new_len == n;
        let html: Vec<String> = if full {
            Vec::new()
        } else {
            (win_from..win_from + win_new_len)
                .map(|i| render_block(&self.doc, &self.index.blocks[i], &self.defs))
                .collect()
        };
        EditOut {
            block_count: n as u32,
            caret_block: caret_block as u32,
            caret_u16: caret_u16 as u32,
            caret_block_u16: caret_block_u16 as u32,
            caret_source,
            u16_delta,
            win_from: win_from as u32,
            win_old_len: win_old_len as u32,
            win_new_len: win_new_len as u32,
            full,
            meta,
            html,
            defs_changed,
        }
    }

    /// 编辑后更新文档级定义（脚注 / 引用式链接定义）。
    ///
    /// 只有**真相可能变了**才整篇重扫（2.38 MB 上一次重扫 ≈ 百毫秒，不能乱触发）。
    /// 真相会变的机制只有六种：
    ///
    /// 1. 已知定义落在编辑区里 → 它的内容 / 标签 / URL 变了；
    /// 2. 编辑碰到了脚注引用（`[^…]`）→ 脚注编号是**文档级**的
    ///    （按引用第一次出现的顺序算），动一个引用可能给别的脚注改编号；
    /// 3. 编辑区（新旧两版）里有定义行 → 那一行的内容变了（可能新成了定义）；
    /// 4. 编辑区后面那条行的「块起始」身份翻转了——定义只在**段落开头**成立
    ///    （上一行是普通文字 → 它只是段落续行；上一行是空行 / 标题 / 围栏
    ///    / 分隔线 / HTML / 表格 → 它开新块）；
    /// 5. 编辑区那一行开的「原样块」变了（围栏 ↔ HTML ↔ 缩进代码，或围栏长度 /
    ///    HTML 标签变了）——这类块会**吃掉后面一段**，终点一变，后面的定义行
    ///    就可能整片作废（fuzz 抓到：围栏行开头插 `<div>` → 后面的脚注定义全落进
    ///    HTML 块里，定义表却没重扫）。
    /// 6. 编辑区挨着**表格分隔行**——GFM 表格会把空行之前的所有行都当成表格行
    ///    （连定义行一起吞）→ 表格"有没有"一变，后面那一整片定义行就整片失效 /
    ///    复原（fuzz 抓到：改坏分隔行，定义表少了三个定义）。
    ///
    /// 敲普通字符、在段落里打字 → 一律不重扫。
    fn refresh_defs(
        &mut self,
        start: usize,
        end: usize,
        delta: isize,
        ins_len: usize,
        before: &Before,
    ) -> bool {
        let mut dirty = false;
        for d in self.defs.footnotes.iter_mut() {
            if d.start >= end {
                d.start = (d.start as isize + delta) as usize;
                d.end = (d.end as isize + delta) as usize;
            } else if d.end > start {
                dirty = true;
            }
        }
        for d in self.defs.refs.iter_mut() {
            if d.start >= end {
                d.start = (d.start as isize + delta) as usize;
                d.end = (d.end as isize + delta) as usize;
            } else if d.end > start {
                dirty = true;
            }
        }
        let text = self.doc.text();
        let region = edited_region(text, start, ins_len);
        // 1. 已知定义落在编辑区里 → 它的内容 / 标签 / URL 变了
        //    （脚注定义的**范围**含它的内容行 → 编辑区落在内容里也算）
        if !dirty {
            let overlaps = |s: usize, e: usize| s < region.1 && e > region.0;
            dirty = self.defs.footnotes.iter().any(|d| overlaps(d.start, d.end))
                || self.defs.refs.iter().any(|d| overlaps(d.start, d.end));
        }
        // 2. 编辑碰到了脚注引用 → 脚注编号可能变
        //    （不止"碰到的那个字符"：同一行里别处也有 `[^…]` 时，行身份一变
        //     就可能影响编号顺序 → 整行里有引用就保守重扫）
        //    不要求"已有脚注定义"：`[^\]` + `:` 这类标签由 AST 才认得出，
        //    编辑前没有定义可重叠，但编辑后可能长出第一个脚注定义（R-04.5）。
        if !dirty {
            dirty = before.touched_ref
                || before.fn_ref_in_line
                || before.fn_ref_in_block
                || text[region.0..region.1].contains("[^")
                || touches_footnote_ref(text, region, start, start + ins_len);
        }
        // 3. 编辑区（新旧两版）里有定义行 → 那一行的内容变了
        if !dirty {
            dirty = before.has_def_line
                || text[region.0..region.1].lines().any(line_looks_like_def);
        }
        // 3b. 编辑区在某个定义头的续行区里（多行目标 / 标题由非法变合法）：
        //     之前没有 DocDefs 条目可重叠 → 规则 1/3/4/5 都看不到（R-08）。
        if !dirty {
            dirty = region_in_def_run(text, region);
        }
        // 3c. callout 标记行变了（Alert ↔ Quote）：容器里的 `[l]:` 定义身份翻转（R-09）。
        if !dirty {
            let alert_lines: Vec<bool> = text[region.0..region.1]
                .lines()
                .map(is_alert_line)
                .collect();
            dirty = alert_lines != before.alert_lines;
        }
        // 3d. 脚注定义末尾追加：旧 `d.end` 之后、但在文末同一续行区，
        //     AST 的 footnote end 会延长（R-11）。
        if !dirty {
            let edit_end = start + ins_len;
            let content_end = text.len() - usize::from(text.ends_with('\n'));
            if edit_end >= content_end {
                if let Some(run_start) = trailing_nonblank_run_start(text) {
                    dirty = self.defs.footnotes.iter().any(|d| d.end >= run_start);
                }
            }
        }
        // 4. 编辑区后面那条行的「块起始」身份可能翻转
        if !dirty {
            dirty = self.block_start_may_flip(text, start, ins_len, before);
        }
        // 5. 编辑区那一行开的「原样块」变了（围栏 ↔ HTML ↔ 缩进代码）
        if !dirty {
            let tail_start = edited_tail_start(text, start, ins_len);
            let tail_line = &text[tail_start..line_end_of(text, tail_start)];
            dirty = verbatim_kind(tail_line) != before.tail_verbatim;
        }
        // 6. 编辑区挨着表格分隔行 → 表格存不存在可能变了 → 它后面直到空行的定义
        //    行会整片现身 / 消失（表格把整片行都当成表格行吞掉）。
        if !dirty {
            dirty = before.touches_table || region_near_table(text, region);
        }
        // 7. 编辑区落在 HTML 块里，或者新文本里出现了 HTML 块的边界记号
        //    （`-->` / `</script>` / `?>` / `]]>` / DOCTYPE 的 `>` / 新起 `<!--` …）。
        //    HTML 1–5 类块的结束标记可能在**内容行中间**，行首性质不变
        //    （`verbatim_kind` 看不出来），但块终点会从这一行变成文末 →
        //    后面的脚注 / 链接定义整片失效。fuzz 抓到的唯一 defs 陈旧类。
        if !dirty {
            dirty = before.in_html_block
                || before.near_html_block
                || region_has_html_marker(text, start, ins_len);
        }
        // 8. 动到了行首容器前缀 / 缩进：后面的行归属可能整片变化
        //    （列表 / 引用嵌套一变，原本在容器里的 `[^x]` 可能变成引用或反之）。
        if !dirty {
            dirty = before.touches_container_prefix
                || region_touches_container_prefix(text, start, ins_len);
        }
        if dirty {
            self.defs = DocDefs::scan(self.doc.text());
            return true;
        }
        false
    }

    /// 编辑区那一行的「原样块」性质变了吗（围栏 / HTML / 缩进代码）？
    ///
    /// 变了 → 这个块吃掉后续行的范围跟着变（HTML 起点没了、围栏不闭合了…），
    /// 而它后面的结构可能被**另一个块**接管（列表能把空行后的缩进行继续吃掉），
    /// 受影响范围没有便宜的边界可算 → 调用方直接整篇重算。
    fn tail_verbatim_changed(&self, start: usize, ins_len: usize, before: &Before) -> bool {
        let text = self.doc.text();
        let tail_start = edited_tail_start(text, start, ins_len);
        let tail_line = &text[tail_start..line_end_of(text, tail_start)];
        verbatim_kind(tail_line) != before.tail_verbatim
    }

    /// 编辑区后面那条行的「块起始」身份可能翻转吗？
    ///
    /// 定义只在**段落开头**成立（CommonMark：定义不能打断段落）：
    /// 上一行是普通文字 → 下一行只是段落续行；
    /// 上一行是空行 / 标题 / 围栏 / 分隔线 / HTML / 表格 → 下一行开新块。
    /// 编辑区最后一行性质一变、或者编辑动了换行（把行合并 / 拆开），
    /// 紧跟其后那条行就可能从「段落续行」变成「定义」——或者反过来。
    fn block_start_may_flip(
        &self,
        text: &str,
        start: usize,
        ins_len: usize,
        before: &Before,
    ) -> bool {
        // 1. **动了换行** → 行的归属可能换人 → 后面所有行的「块起始身份」都可能变。
        //    最典型的：把一行 ``` 并进上一行 → 围栏失效 → 后面那行脚注定义「复活」。
        //    这个信号必须**最先**判 —— 下面的提前返回不能把它吃掉
        //    （CI 上真炸过：差分 fuzz 报「增量定义表少了一个脚注」）。
        if before.struct_changed {
            return true;
        }
        // 尾行：插入内容以换行结尾 → 换行之后那一行；否则 → 插入内容最后一行
        let tail_start = edited_tail_start(text, start, ins_len);
        let tail_kind = line_kind_at(text, tail_start);
        let tail_line = &text[tail_start..line_end_of(text, tail_start)];
        // 2. 尾行开的「原样块」变了（围栏 ↔ HTML ↔ 缩进代码 / 围栏长度 / HTML 标签）
        //    → 这个块吃到哪会变 → 它后面那些行的定义身份可能整片翻转。
        if verbatim_kind(tail_line) != before.tail_verbatim {
            return true;
        }
        // 3. 尾行的性质变了（普通文字 ↔ 标题 ↔ 列表…）→ 下一行的块起始身份可能翻转
        if tail_kind != before.tail_kind {
            return true;
        }
        // 4. 尾行没变 → 只有「紧跟其后那条非空行像定义行」时，翻转才影响定义表
        let tail_end = line_end_of(text, tail_start);
        // 紧跟其后那一行
        let right_start = if tail_end < text.len() {
            tail_end + 1
        } else {
            text.len()
        };
        let right_blank = right_start >= text.len()
            || text[right_start..line_end_of(text, right_start)]
                .trim()
                .is_empty();
        // C 的前驱不在编辑区里 → 它的块起始状态没变
        if right_blank {
            return false;
        }
        // 后面第一条非空行 C
        let mut c_start = right_start;
        while c_start < text.len() {
            let ce = line_end_of(text, c_start);
            if !text[c_start..ce].trim().is_empty() {
                break;
            }
            c_start = ce + 1;
        }
        if c_start >= text.len() {
            return false;
        }
        let c_end = line_end_of(text, c_start);
        line_looks_like_def(&text[c_start..c_end])
    }

    /// 改之前那一片的事实（改完就找不回来了）。
    fn before_edit(&self, start: usize, end: usize, removed: &str, inserted: &str) -> Before {
        let text = self.doc.text();
        let region = edited_region(text, start, removed.len());
        let has_def_line = text[region.0..region.1].lines().any(line_looks_like_def);
        let tail_pos = start.max(end.saturating_sub(1));
        let tail_start = line_start_of(text, tail_pos);
        let tail_line = &text[tail_start..line_end_of(text, tail_start)];
        Before {
            tail_kind: line_kind_at(text, tail_pos),
            tail_verbatim: verbatim_kind(tail_line),
            touches_table: region_near_table(text, region),
            fn_ref_in_line: text[region.0..region.1].contains("[^"),
            has_def_line,
            // 文档里一个脚注定义都没有 → 压根没有编号可改 → 不用找引用
            touched_ref: !self.defs.footnotes.is_empty()
                && touches_footnote_ref(text, region, start, end),
            struct_changed: removed.contains('\n') || inserted.contains('\n'),
            in_html_block: self.region_in_html_block(region),
            near_html_block: self.region_near_html_block(region),
            fn_ref_in_block: self.region_block_has_fn_ref(region),
            touches_container_prefix: region_touches_container_prefix(
                text,
                start,
                removed.len(),
            ),
            alert_lines: text[region.0..region.1]
                .lines()
                .map(is_alert_line)
                .collect(),
        }
    }

    /// 旧编辑区所在的块源码里有没有 `[^`（脚注引用可能被行内结构改动影响）。
    fn region_block_has_fn_ref(&self, region: (usize, usize)) -> bool {
        self.index.blocks.iter().any(|b| {
            b.start_byte < region.1
                && b.end_byte > region.0
                && b.source(&self.doc).contains("[^")
        })
    }

    /// 编辑区所在的行（旧文本）是不是紧挨着某个 HTML 块（前后一行内）。
    fn region_near_html_block(&self, region: (usize, usize)) -> bool {
        let text = self.doc.text();
        let sl = text[..region.0.min(text.len())].matches('\n').count() + 1;
        let el = text[..region.1.min(text.len())].matches('\n').count() + 1;
        self.index.blocks.iter().any(|b| {
            b.kind == BlockKind::HtmlBlock
                && b.start_line <= el + 1
                && b.end_line + 1 >= sl
        })
    }

    /// 编辑区所在的行（旧文本）有没有落在某个 HTML 块里。
    ///
    /// 并入 Table 块的 `<!-- mo-cols: … -->` 注释也算：改坏它的 `-->`
    /// 会让它变成一路吞到文末的未闭合注释 → 后面的定义要重扫。
    fn region_in_html_block(&self, region: (usize, usize)) -> bool {
        self.index.blocks.iter().any(|b| {
            if !(b.start_byte < region.1 && b.end_byte > region.0) {
                return false;
            }
            if b.kind == BlockKind::HtmlBlock {
                return true;
            }
            if b.kind == BlockKind::Table {
                if let Some(pos) = b.source(&self.doc).find("<!--") {
                    let cs = b.start_byte + pos;
                    return region.1 > cs;
                }
            }
            false
        })
    }

    /// 字节偏移所在的块（落在块间空白里时归前一个块）。
    fn block_of(&self, byte: usize) -> usize {
        if self.index.blocks.is_empty() {
            return 0;
        }
        self.index
            .blocks
            .partition_point(|b| b.start_byte <= byte)
            .saturating_sub(1)
    }
}

#[cfg(test)]
mod tests {
    use super::super::blocks::BlockKind;
    use super::*;

    #[test]
    fn 编辑后源码正确() {
        let mut e = Editor::new("hello world\n");
        // 在 "hello" 之后插入 " brave"
        e.edit(5, 5, " brave");
        assert_eq!(e.doc.text(), "hello brave world\n");
    }

    #[test]
    #[allow(non_snake_case)]
    fn 中文编辑按UTF16定位() {
        let mut e = Editor::new("中文测试abc\n");
        assert_eq!(utf16_len("中文测试abc"), 7);
        // UTF-16 偏移 2 = 第三个字"测"（字节 6）
        e.edit(2, 2, "X");
        assert_eq!(e.doc.text(), "中文X测试abc\n");
    }

    /// 编辑把段落**撑长**时，窗口重索引必须盖到新段落的末尾。
    ///
    /// 改坏一行脚注定义（`[^f]: …` → `[^]]: …`）→ 那一行不再是定义、变成普通文本
    /// → 并进上面的段落 → 段落比旧的长出一截。窗口右端若还落在旧块尾上，
    /// 重解析出来的块就是旧的（跟整篇重建对不上）。
    #[test]
    fn 段落被撑长后块索引跟整篇一致() {
        let mut e = Editor::new("正文段落\n[^f]: 脚注\n[^g]: 另一个\n");
        // 把 "[^f]" 里的 f 换成 ] → 那一行不再是脚注定义
        let at = utf16_len("正文段落\n[^") as u32;
        e.edit(at, at + 1, "]");
        let fresh = BlockIndex::build(&e.doc);
        let got: Vec<(usize, usize)> = e
            .index
            .blocks
            .iter()
            .map(|b| (b.start_byte, b.end_byte))
            .collect();
        let want: Vec<(usize, usize)> = fresh
            .blocks
            .iter()
            .map(|b| (b.start_byte, b.end_byte))
            .collect();
        assert_eq!(got, want, "块索引跟整篇重建对不上");
    }

    /// 窗口右端切在行尾换行**之前** → 同一段文字在窗口里和在整篇里解析得不一样。
    ///
    /// comrak 扫 `<…>` 目标时要求目标后面**还有内容**（行尾换行就算）→
    /// 空目标 `<>` 正好卡在窗口末尾时就不是定义了 → 增量把它当段落、
    /// 整篇把它当定义 → 块类型对不上（CI 上差分 fuzz 真炸过：
    /// 增量 `(Paragraph,46,46)` / 重建 `(RefDef,46,46)`）。
    #[test]
    fn 窗口右端要含行尾换行() {
        let mut e = Editor::new("A段落\n\nX段落\n\n[g]: <>\n\nB段落\n");
        // 在第一段里插一个字 → 窗口右端正好落在 "[g]: <>" 的内容末尾（换行之前）
        e.edit(0, 0, "X");
        let fresh = BlockIndex::build(&e.doc);
        let got: Vec<(BlockKind, usize, usize)> = e
            .index
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line))
            .collect();
        let want: Vec<(BlockKind, usize, usize)> = fresh
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line))
            .collect();
        assert_eq!(got, want, "块类型/行区间跟整篇重建对不上");
    }

    /// 围栏被改坏 → 代码块一路吃到文末 → 窗口右端必须跟着扩过去。
    ///
    /// 光看行号判不出来：comrak 给**没闭合**的围栏代码块，sourcepos 终点停在
    /// **最后一个非空内容行**上 —— 窗口右端落在后面的空行上时，它看起来
    /// "已经完整"了 → 窗口不再扩 → 块索引里的代码块是**截短**的
    /// （CI 上差分 fuzz 真炸过：增量 (CodeBlock,2,15) / 重建 (CodeBlock,2,27)）。
    #[test]
    fn 围栏被改坏后代码块要扩到文末() {
        let mut e = Editor::new("```rust\n代码\n```\n\nA段落\n\nB段落\n\nC段落\n");
        // 删掉闭合围栏的第三个反引号 → 围栏没闭合 → 代码块吃到文末
        let at = utf16_len("```rust\n代码\n``") as u32;
        e.edit(at, at + 1, "");
        let fresh = BlockIndex::build(&e.doc);
        let got: Vec<(usize, usize)> = e
            .index
            .blocks
            .iter()
            .map(|b| (b.start_line, b.end_line))
            .collect();
        let want: Vec<(usize, usize)> = fresh
            .blocks
            .iter()
            .map(|b| (b.start_line, b.end_line))
            .collect();
        assert_eq!(got, want, "块索引跟整篇重建对不上");
    }

    /// 窗口右端落在某个**旧块中间** → 那个旧块被整个替换掉，它超出窗口的尾巴
    /// 没有对应的新块 → 块凭空消失。
    ///
    /// 摆法：改坏第一个代码块的闭合围栏 → 它一路吃到后面那个 `~~~`（原来开新块的）
    /// → 窗口按"下一个空行"扩到那条尾巴中间就停了（围栏在窗口里是闭合的，
    /// 编辑块末行也不等于窗口末行 → 两条判据都判不出"被切断"）。
    /// 旧索引里最后一块（未闭合围栏，吃到文末）比窗口长 → 必须整篇重算
    /// （CI 上差分 fuzz 真炸过：seed=9 step=44，增量 3 块 / 重建 6 块）。
    #[test]
    fn 窗口右端落在旧块中间时不能丢块() {
        let doc = "前言\n~~~\n代码\n~~~\n\n段A\n\n段B\n\n~~~\n尾一\n尾二\n\n尾三\n";
        let mut e = Editor::new(doc);
        // 把第 4 行闭合围栏的第三个 `~` 换成 `x` → `~~x` 不再是围栏
        let at = utf16_len("前言\n~~~\n代码\n~~") as u32;
        e.edit(at, at + 1, "x");
        let fresh = BlockIndex::build(&e.doc);
        let got: Vec<(BlockKind, usize, usize)> = e
            .index
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line))
            .collect();
        let want: Vec<(BlockKind, usize, usize)> = fresh
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line))
            .collect();
        assert_eq!(got, want, "块索引跟整篇重建对不上");
    }

    /// 把一行 ``` 并进上一行 → 围栏失效 → 后面那行脚注定义**复活** → 必须重扫。
    ///
    /// 「动了换行」这个信号必须**最先**判：它一旦被后面的提前返回吃掉，
    /// 增量定义表就会少一个脚注（CI 上差分 fuzz 真炸过：
    /// seed=2 step=15，增量少一个脚注、真相有）。
    #[test]
    fn 围栏并进上一行后脚注定义要复活() {
        let mut e = Editor::new("段落\n```rust\n代码\n[^f]: 脚注\n\n见[^f]\n");
        // 删掉 "\n```"（4 个 UTF-16 单位）→ 围栏行并进上一行 → 围栏失效
        let at = utf16_len("段落") as u32;
        e.edit(at, at + 4, "");
        let truth = DocDefs::scan(e.doc.text());
        assert_eq!(
            e.defs.footnotes.len(),
            truth.footnotes.len(),
            "脚注定义没复活：增量 {:?} / 真相 {:?}\n文档：{:?}",
            e.defs.footnotes,
            truth.footnotes,
            e.doc.text()
        );
        assert_eq!(e.defs.footnotes[0].label, "f", "脚注标签不对");
    }

    /// 光标落在**块起点之前**时，块内偏移不能算成负数。
    ///
    /// comrak 给缩进段落的 sourcepos 起点在缩进之后 → 光标停在缩进里
    /// 就比块起点还早 → 减法下溢（CI 上真炸过：attempt to subtract with overflow）。
    #[test]
    fn 光标在块起点之前不崩() {
        let mut e = Editor::new("  缩进的段落\n\n正文\n");
        // 在第一行缩进中间插两个换行 → 光标落在新块起点之前
        let out = e.edit(1, 1, "\n\n");
        assert_eq!(out.caret_u16, 0, "块内偏移应为 0");
    }

    #[test]
    fn 段落内行尾回车会把段落拆成两块() {
        // 一个段落，两行（软换行）
        let mut e = Editor::new("第一段\n第二段\n");
        assert_eq!(e.index.len(), 1);
        // 在第一行末尾（UTF-16 偏移 3）插入 "\n"
        e.edit(3, 3, "\n");
        assert_eq!(e.doc.text(), "第一段\n\n第二段\n");
        assert_eq!(e.index.len(), 2, "回车后应拆成两块");
        assert_eq!(e.index.blocks[0].source(&e.doc), "第一段");
        assert_eq!(e.index.blocks[1].source(&e.doc), "第二段");
    }

    #[test]
    fn 删除块间空白会把两块合并() {
        let mut e = Editor::new("A\n\nB\n");
        assert_eq!(e.index.len(), 2);
        // 删掉 "A" 与 "B" 之间的 "\n\n"（UTF-16 1..3）
        e.edit(1, 3, "");
        assert_eq!(e.doc.text(), "AB\n");
        assert_eq!(e.index.len(), 1, "应合并成一块");
        assert_eq!(e.index.blocks[0].source(&e.doc), "AB");
    }

    #[test]
    fn 撤销重做能还原源码与块结构() {
        let mut e = Editor::new("A\n\nB\n");
        e.edit(1, 3, ""); // 合并
        assert_eq!(e.index.len(), 1);
        let out = e.undo().expect("应能撤销");
        assert_eq!(e.doc.text(), "A\n\nB\n");
        assert_eq!(e.index.len(), 2, "撤销后块结构也要还原");
        assert_eq!(out.block_count, 2);
        e.redo().expect("应能重做");
        assert_eq!(e.doc.text(), "AB\n");
        assert_eq!(e.index.len(), 1);
    }

    #[test]
    fn 跨块撤销正确() {
        // 编辑跨块边界（把第二块的开头删掉），撤销后必须完全还原。
        let mut e = Editor::new("第一块\n\n第二块内容\n");
        let before = e.doc.text().to_string();
        let before_blocks = e.index.len();
        // 全局 UTF-16： "第一块" = 3，"\n\n" = 2 → 第二块从 5 开始
        e.edit(5, 7, "新"); // 替换 "第二" 两字
        assert_eq!(e.doc.text(), "第一块\n\n新块内容\n");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), before);
        assert_eq!(e.index.len(), before_blocks);
    }

    #[test]
    fn 光标位置正确() {
        let mut e = Editor::new("abc\n");
        let out = e.edit(1, 1, "XY");
        // 光标落在插入内容之后：块内 UTF-16 偏移 = 1 + 2 = 3
        assert_eq!(out.caret_block, 0);
        assert_eq!(out.caret_u16, 3);
        assert_eq!(out.caret_source, "aXYbc");
    }

    /// 逐字输入脚注引用 `[^a]` → 必须渲染成 `<sup>`，且编号是**文档级**的。
    ///
    /// 踩过的坑：重扫条件只看"改动文本里有没有 `[`" → 逐字输入时最后那个 `]`
    /// 不会触发重扫 → 定义表过期 → 引用一直是字面文本、编号也停在局部顺序上。
    ///
    /// 判据用"文档级编号 = 2"：块内局部顺序算出来是 1，只有按整篇重扫过
    /// 才会变成 2（`[^b]` 在前面的块里先被引用）。
    #[test]
    fn 逐字输入脚注引用后能渲染成sup() {
        let mut e = Editor::new("先[^b]\n\n正文\n\n[^a]: A 的内容\n\n[^b]: B 的内容\n");
        // 在"正文"后面逐字输入 "[^a]"
        let mut pos = utf16_len("先[^b]\n\n正文") as u32;
        for ch in ["[", "^", "a", "]"] {
            e.edit(pos, pos, ch);
            pos += utf16_len(ch) as u32;
        }
        let html = e.blocks_html(1, 1).join("");
        assert!(
            html.contains("footnote-ref"),
            "引用没渲染成 <sup>：{}",
            html
        );
        // 文档级编号：[^b] 先被引用 → b 是 1 号，a 是 2 号
        assert!(
            html.contains("data-footnote-ref>2</a>"),
            "脚注编号不是文档级的 2 号：{}",
            html
        );
    }

    /// 逐字输入脚注**定义** `[^n]:` → 那个 `:` 之后定义必须被认出来。
    #[test]
    fn 逐字输入脚注定义后能被认出来() {
        let mut e = Editor::new("正文\n\n");
        let mut pos = utf16_len("正文\n\n") as u32;
        for ch in ["[", "^", "n", "]", ":"] {
            e.edit(pos, pos, ch);
            pos += utf16_len(ch) as u32;
        }
        assert_eq!(e.defs.footnotes.len(), 1, "定义没被认出来");
        assert_eq!(e.defs.footnotes[0].label, "n");
    }

    /// 空文档里粘贴一段**带定义行**的文本 → 定义必须进 `defs`。
    ///
    /// 踩过的坑：重扫条件只看「编辑起点那一行是不是定义行」+「文档里有没有已有定义」
    /// → 粘贴的定义行不在第一行、文档又是空的 → 不触发整篇重扫
    /// → 这个定义永远进不了 `defs`，引用它的链接一直渲染成字面文本。
    #[test]
    fn 粘贴带定义行的文本后定义要进defs() {
        let mut e = Editor::new("");
        let out = e.edit(0, 0, "正文\n\n[a]: http://x");
        assert!(out.defs_changed, "粘贴的定义行应该触发整篇重扫");
        assert!(
            e.defs.refs.iter().any(|d| d.label == "a"),
            "定义没进 defs：{:?}",
            e.defs.refs
        );
    }

    /// 文档里只有**链接定义**（没有脚注）→ 敲方括号不该整篇重扫。
    ///
    /// 链接定义没有"编号"这回事，动一个方括号改不了任何定义
    /// （引用它的那块在编辑窗口里，自己会重渲染）。
    /// 以前这里会整篇重扫 —— release 实测 2.4 MB 文档 3.2 ms（每敲一个 `[` 一次），
    /// 外加前端把已挂载的块全部重渲染。
    #[test]
    fn 只有链接定义时敲方括号不重扫() {
        let mut e = Editor::new("正文\n\n[a]: http://x\n");
        let out = e.edit(0, 0, "[");
        assert!(!out.defs_changed, "没有脚注就不该因为方括号整篇重扫");
    }

    /// 敲一个指向**已有**链接定义的引用 → 那块要渲染成链接。
    ///
    /// 这是上一条的配套：收窄重扫条件之后，引用照样要解析成链接。
    #[test]
    fn 引用已有的链接定义能渲染成链接() {
        let mut e = Editor::new("正文\n\n[a]: http://x\n");
        let mut pos = utf16_len("正文") as u32;
        for ch in ["[", "a", "]"] {
            e.edit(pos, pos, ch);
            pos += utf16_len(ch) as u32;
        }
        let html = e.blocks_html(0, 1).join("");
        assert!(html.contains("http://x"), "引用没渲染成链接：{}", html);
    }

    /// 段落里敲普通字符 → 不该整篇重扫。
    ///
    /// 整篇重扫在 2.38 MB 上 ≈ 百毫秒，逐键触发就是"打字卡"。
    #[test]
    fn 段落里打字不重扫() {
        let mut e = Editor::new("正文段落\n\n[a]: http://x\n");
        let out = e.edit(0, 0, "x");
        assert!(!out.defs_changed, "普通字符不该触发整篇重扫");
    }

    /// 逐字敲出一个新的链接定义 → 它要进 `defs`。
    #[test]
    fn 逐字敲出链接定义要进defs() {
        let mut e = Editor::new("");
        for ch in ["[", "a", "]", ":", " ", "h"] {
            let at = e.doc.byte_to_utf16(e.doc.len()) as u32;
            e.edit(at, at, ch);
        }
        assert_eq!(
            e.defs.refs.len(),
            1,
            "敲出来的定义要进表：{:?}",
            e.defs.refs
        );
    }

    /// 在定义行**上面**插一个空行 → 那行成了块起始 → 它成了定义 → 要重扫。
    ///
    /// 踩过的坑：只盯"编辑点所在那一行"，看不到"下一行因为前面多了空行
    /// 而变成块起始"——定义永远进不了 `defs`，引用就一直渲染成字面文本。
    #[test]
    fn 插入空行让下面那行变成定义要重扫() {
        let mut e = Editor::new("正文\n[a]: http://x\n");
        assert!(e.defs.refs.is_empty(), "段落中间的定义行不算定义");
        let at = utf16_len("正文") as u32;
        let out = e.edit(at, at, "\n");
        assert!(out.defs_changed, "空行插进去后那行成了块起始 → 要重扫");
        assert_eq!(e.defs.refs.len(), 1, "定义应该进表：{:?}", e.defs.refs);
    }

    /// 删掉定义行**上面**的空行 → 那行不再是块起始 → 定义消失 → 要重扫。
    #[test]
    fn 删掉空行让定义消失要重扫() {
        let mut e = Editor::new("正文\n\n[a]: http://x\n");
        assert_eq!(e.defs.refs.len(), 1);
        // 删掉 "正文" 后的第一个换行 → "正文\n[a]: http://x\n"
        let out = e.edit(2, 3, "");
        assert!(out.defs_changed, "空行没了 → 那行不再是块起始 → 要重扫");
        assert!(e.defs.refs.is_empty(), "定义应该消失：{:?}", e.defs.refs);
    }

    /// 在定义行上面插一个非空白字符 → 上面那行不再是空行
    /// → 定义失去块起始 → 要重扫。
    #[test]
    fn 在定义上面插字符要让定义消失() {
        let mut e = Editor::new("\n[a]: http://x\n");
        assert_eq!(e.defs.refs.len(), 1);
        let out = e.edit(0, 0, "]");
        assert!(out.defs_changed, "上一行不再空 → 定义失去块起始 → 要重扫");
        assert!(e.defs.refs.is_empty(), "定义应该消失：{:?}", e.defs.refs);
    }

    /// 围栏行开头插 `<div>` → 这一行从围栏变成 HTML 块（两者 `LineKind` 都是 Block），
    /// HTML 块一路吃到空行 → 后面的脚注定义行落进 HTML 块 → 不再算定义 → 要重扫。
    ///
    /// fuzz 抓到的（seed=15 step=68）：只比「块起始性质」不够——围栏和 HTML 都开新块，
    /// 但**吃掉的后续行范围**完全不同；终点一变，后面那片定义就整片作废。
    #[test]
    fn 围栏行变HTML块后要重扫定义() {
        let mut e = Editor::new("```\n代码\n```\n[^f]: 脚注\n\n正文[^f]\n");
        assert_eq!(e.defs.footnotes.len(), 1, "前置：脚注定义应已识别");
        let out = e.edit(0, 0, "<div>");
        assert!(out.defs_changed, "围栏行变成 HTML 块 → 要重扫定义");
        assert!(
            e.defs.footnotes.is_empty(),
            "脚注定义落进 HTML 块里，不该还在定义表：{:?}",
            e.defs.footnotes
        );
    }

    /// 围栏改成更长的围栏（``` → ````）→ 闭合位置变了 → 后面的定义行可能整片失效。
    #[test]
    fn 围栏长度变化要重扫定义() {
        let mut e = Editor::new("```\n代码\n```\n[^f]: 脚注\n\n正文[^f]\n");
        assert_eq!(e.defs.footnotes.len(), 1);
        // 在开头加一个反引号：``` → ````
        let out = e.edit(0, 0, "`");
        assert!(out.defs_changed, "围栏长度变了 → 要重扫定义");
        assert!(
            e.defs.footnotes.is_empty(),
            "闭合围栏不再闭合 → 脚注定义落进代码块，不该还在表里：{:?}",
            e.defs.footnotes
        );
    }

    /// HTML 块里的围栏记号是普通文字 → 改它不该影响 HTML 块**后面**的定义。
    ///
    /// 之前扫描器把 HTML 块里的 ``` 当成围栏：围栏一开，后面全被当成代码
    /// → 重建出来的块索引少一个 RefDef，增量却还留着 → 两边对不上
    /// （fuzz 真炸过：seed=51 step=12）。
    #[test]
    fn HTML块里的围栏变化不影响后面的定义块() {
        let doc = "<div>\n```\n代码\n```\n\n[a]: http://example.com/a\n\n正文\n";
        let mut e = Editor::new(doc);
        assert_eq!(e.defs.refs.len(), 1, "前置：HTML 块后面的定义要认出来");
        // 删掉 HTML 块里那个"闭合围栏"的两个反引号 → 它只是一段文字
        let at = utf16_len("<div>\n```\n代码\n") as u32;
        e.edit(at, at + 2, "");
        let fresh = BlockIndex::build(&e.doc);
        let got: Vec<(BlockKind, usize, usize, usize, usize)> = e
            .index
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        let want: Vec<(BlockKind, usize, usize, usize, usize)> = fresh
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        assert_eq!(got, want, "块索引跟整篇重建对不上");
        assert_eq!(e.defs.refs.len(), 1, "定义不该被 HTML 块里的围栏记号吞掉");
    }

    /// 往**闭合围栏**后面插内容 → 它不再闭合 → 代码块吃到文末 → 要重扫定义。
    ///
    /// fuzz 抓到的（seed=71 step=26）：围栏长度和字符都没变，只是后面多了个 emoji
    /// ——闭合围栏后面只允许空白，所以这个块的终点从"这一行"变成"一直到文末"，
    /// 后面的脚注定义全落进代码块。
    #[test]
    fn 闭合围栏后插内容要重扫定义() {
        let mut e = Editor::new("```\n代码\n```\n[^f]: 脚注\n\n正文[^f]\n");
        assert_eq!(e.defs.footnotes.len(), 1, "前置：脚注定义应已识别");
        let at = utf16_len("```\n代码\n```") as u32;
        let out = e.edit(at, at, "x");
        assert!(out.defs_changed, "闭合围栏不再闭合 → 要重扫定义");
        assert!(
            e.defs.footnotes.is_empty(),
            "脚注定义落进代码块，不该还在表里：{:?}",
            e.defs.footnotes
        );
    }

    /// HTML 块起点被改坏 → 它不再吞后面的行 → 后面**列表的范围**会变
    /// （列表能把空行后面的缩进行继续吃掉）→ 窗口扩不到那么远 → 必须整篇重算。
    ///
    /// 这是 fuzz 的原始现场（seed=159 step=12，整段照抄）：
    /// 把 `</div ` 改成 `</d[g]:v ` → 窗口只重解析到第 11 行，
    /// 可新结构里第 8 行的列表一直吃到第 13 行。
    #[test]
    fn HTML块起点被改坏后块索引要整篇重算() {
        let doc = "> [l]: http://examp😀le.com/l\n列表下面跟\n\n定义。\n[i]: http://example.com/i\n</div \n[p]: 中http://example.com/p>\n- 项目\n\n  [m]: http://example.com/m\n[o]: http://>ample.com/o \"标题\"\n\t[e]: http://example.com/e\n- ]。\n[^f]: 脚注内容\n<div>\n- 项目\n\n  [m]: http://example.com/m\n[^f]: 脚注内容\n| a | b |\n|\n\n >-- | --| |\n\n| a | b |\n| --- | --- |\n[b]:\n1. 有序项\n|  [c]: http://example.com/c\n| a | b<div>\n| --- | --- |\n| a | b |\n| --- | --- |    引用\n";
        let mut e = Editor::new(doc);
        e.edit(70, 71, "[g]:");
        let fresh = BlockIndex::build(&e.doc);
        let got: Vec<(BlockKind, usize, usize, usize, usize)> = e
            .index
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        let want: Vec<(BlockKind, usize, usize, usize, usize)> = fresh
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        assert_eq!(got, want, "块索引跟整篇重建对不上");
    }

    /// 段落后面跟着**表格**时，comrak 不消费段落开头的定义行（sourcepos 停在段落首行）。
    /// 窗口只切到段落末尾去解析 → 同一个段落被 comrak 判成"定义已被消费"→
    /// 增量多出 RefDef、跟整篇重建对不上。窗口末尾必须多带一个块当上下文。
    ///
    /// fuzz 原始现场（seed=347 step=2）：往第 4 行的 URL 里插一个制表符，
    /// 让它从定义行变成段落行 → 后面第 8–11 行那个"定义行打头 + 表格收尾"的段落
    /// 在窗口里/整篇里被 comrak 判成了两块不同的东西。
    #[test]
    fn 段落后面跟表格时窗口要多带上下文() {
        let doc = "[a]:]ttp://example.com/a\n***\n    [d]: http://example.com/d\n   [c]: http://example.com/c\n</div>\n</div>\n\n  [n]: http://example.com/n\n[p]: <http://[^f]: ple.com/p>\n列表下面跟定义。\n[i]: http://example.com/i\n| a | b |\n| --- | --- |\n";
        let mut e = Editor::new(doc);
        e.edit(85, 85, "\t");
        let fresh = BlockIndex::build(&e.doc);
        let got: Vec<(BlockKind, usize, usize, usize, usize)> = e
            .index
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        let want: Vec<(BlockKind, usize, usize, usize, usize)> = fresh
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        assert_eq!(got, want, "块索引跟整篇重建对不上");
    }

    /// 段落后面跟表格时，comrak 的"定义消费"判定要看**表格的分隔行** →
    /// 窗口末尾只带一个块不够，必须带两个（段落 + 表格）才能跟整篇解析一致。
    ///
    /// fuzz 原始现场（seed=282 step=3）：第 15 行 [p]: <…> 后面跟着表格，
    /// 整篇里 comrak 把它留成段落（定义没被消费），窗口里因为看不到表格，
    /// 在文末把它当成定义消费了 → 增量多出一个 RefDef。
    #[test]
    fn 段落后面跟表格时窗口要带两个块上下文() {
        let doc = "\t[e]: http://example.com/e\n脚注续行。\n  \t[f]: http://example.com/f\n| a | b |\n| --- | --- |\n标题\n===\n> [l]: http://example.com/l\n见[^g]（这个引用没有定义）。\n[^f]: 脚注内容\n段落下面跟脚注。\n[^k]: 脚注\n\n        码\n[p]: <http://example.com/p>\n| [a]:  | b |\n| --- | --- |\n列表下面跟定义。\n[i]: http://example.com/i\n    [d]: http://[g]: http://xple.com/d\n[g]: <>\n脚注续行。\n";
        let mut e = Editor::new(doc);
        e.edit(121, 125, "*");
        let fresh = BlockIndex::build(&e.doc);
        let got: Vec<(BlockKind, usize, usize, usize, usize)> = e
            .index
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        let want: Vec<(BlockKind, usize, usize, usize, usize)> = fresh
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        assert_eq!(got, want, "块索引跟整篇重建对不上");
    }
    /// CORE-07：表格后紧跟的脚注定义**不能**被表格状态吞掉（comrak 的脚注定义
    /// 能打断表格）→ 一开始就要认出来、定义块可见、引用能解析；改坏分隔行也要重扫。
    #[test]
    fn 表格后的脚注定义不会被吞() {
        let mut e = Editor::new("| a | b |\n| --- | --- |\n[^f]: 脚注\n\n正文[^f]\n");
        assert_eq!(
            e.defs.footnotes.len(),
            1,
            "表格后的脚注定义要认出来：{:?}",
            e.defs.footnotes
        );
        assert_eq!(e.defs.footnotes[0].label, "f");
        assert_eq!(e.defs.footnotes[0].start, "| a | b |\n| --- | --- |\n".len());
        // 定义块可见 + 引用解析成 sup
        let html = e.blocks_html(0, e.index.len()).join("\n");
        assert!(html.contains("脚注"), "定义行要可见：{html}");
        assert!(html.contains("footnote-ref"), "引用要解析：{html}");
        assert_eq!(e.footnote_block("f"), Some(1));
        // 改坏分隔行 → 表格消失 → defs 仍要重扫并保持一致
        let out = e.edit(12, 15, "xxx");
        assert!(out.defs_changed, "表格没了 → 要重扫定义");
        assert_eq!(e.defs.footnotes.len(), 1);
        assert_eq!(e.defs.footnotes[0].label, "f");
        matches_rebuild(&e);
    }

    /// 窗口左端只带一个定义行当上下文时，" *"（空列表项）在窗口里和整篇里
    /// 会被 comrak 判成不同的块（Paragraph vs List）→ 必须带够上下文，或者整篇重算。
    ///
    /// fuzz 原始现场（seed=1652 step=11）：在引用块行尾插 <div>。
    #[test]
    fn 空列表项在窗口里判成段落要与整篇一致() {
        let doc = "见[^g]（这个引用没有定义）。\n- 项目\n\n  [m]:]。tp:/:mple.com/m:表下面跟定义。\n[i]: http::e中xam>.com/i\n *\n> 引用[a]: n]: http://exampl[^g]com- ";
        let mut e = Editor::new(doc);
        e.edit(112, 112, "<div>");
        let fresh = BlockIndex::build(&e.doc);
        let got: Vec<(BlockKind, usize, usize, usize, usize)> = e
            .index
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        let want: Vec<(BlockKind, usize, usize, usize, usize)> = fresh
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        assert_eq!(got, want, "块索引跟整篇重建对不上");
    }
    /// 窗口从**行首**切（不是块起点）——缩进的列表块从"块起点"切会丢掉前面那几格缩进，
    /// comrak 会把后面缩进 2 格的定义行并进列表，整篇里却不会。
    ///
    /// fuzz 原始现场（seed=80 step=8）。
    #[test]
    fn 缩进列表块的窗口要从行首切() {
        let doc = "  - 嵌套项\n\n  [n]: http://example.com/n\n段落下面跟脚注。\n[^k]: 脚注\n段落下面跟脚注。 [^k]: 脚注\n***:\n1. 有序项\n标题下面跟定义。\n[h]: http://example.com/h\n[g]: <>\n[g]: <[a]: >\n   [c]: http://ex*ple.com/c\n<div>\n**[g]: http[^g]xhttp://example.com/a\n段落文本。\n[a]: http://example.c见[^f]/a\n";
        let mut e = Editor::new(doc);
        e.edit(40, 42, "]");
        let fresh = BlockIndex::build(&e.doc);
        let got: Vec<(BlockKind, usize, usize, usize, usize)> = e
            .index
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        let want: Vec<(BlockKind, usize, usize, usize, usize)> = fresh
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        assert_eq!(got, want, "块索引跟整篇重建对不上");
    }
    /// 左上一个定义行 + 空列表项：窗口上下文不够时 "*" 会被判成 List、整篇里是 Paragraph。
    ///
    /// fuzz 原始现场（seed=628 step=3）。
    #[test]
    fn 空列表项左边还有定义行时窗口要跟整篇一致() {
        let doc = "[b]:\n[b]:\n*\n\n   [d]: http://example.com/d\n- 项目\n\n  [m[^f]: : http://example.c```\n   [c]: http://example.com/c\n";
        let mut e = Editor::new(doc);
        e.edit(78, 78, "<div>");
        let fresh = BlockIndex::build(&e.doc);
        let got: Vec<(BlockKind, usize, usize, usize, usize)> = e
            .index
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        let want: Vec<(BlockKind, usize, usize, usize, usize)> = fresh
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        assert_eq!(got, want, "块索引跟整篇重建对不上");
    }

    /// 窗口左端前面有**没被任何块盖住**的文字（comrak 跨行吃掉的定义行）→ 整篇重算。
    ///
    /// `[b]:` 空目标后面紧跟正文时 comrak 会跨行消费它，我们扫描器认不出来 →
    /// 这两行不属于任何块 → 窗口从第 3 行行首切起就看不到它们 → 复现不出
    /// comrak"消费完定义留一个空段落"的状态 → 第 3 行（4 空格缩进）在窗口里是
    /// 缩进代码块、整篇里是段落（缩进代码不能打断段落）。
    /// fuzz 原始现场（seed=1033 step=3，本地 release 2048 种子级）。
    #[test]
    fn 窗口左端前面有被吃掉的定义行时要整篇重算() {
        let doc = "[b]:\n段落文本。\n    c]: http://example.com/c\n~~~\n代码\n~~~\n后文\n";
        let mut e = Editor::new(doc);
        // 在第 3 行里插一个冒号（fuzz 里就是这一下让 comrak 的跨行消费变了）
        let at = utf16_len("[b]:\n段落文本。\n    c]: http://example") as u32;
        e.edit(at, at, ":");
        let fresh = BlockIndex::build(&e.doc);
        let got: Vec<(BlockKind, usize, usize, usize, usize)> = e
            .index
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        let want: Vec<(BlockKind, usize, usize, usize, usize)> = fresh
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        assert_eq!(got, want, "块索引跟整篇重建对不上");
    }

    /// 编辑让**窗口前面那个块**长进窗口里 → 左上下文必须把它带上。
    ///
    /// 摆法：第 9 行的列表项后面隔一个空行，接着几行定义行；编辑把第 16 行的定义
    /// 改坏 → 整篇里列表的续行把中间那些定义行全吞了（`List(9,18)`），而窗口从
    /// 第 11 行切起就看不到列表起点 → 那些行在窗口里仍是顶层定义。
    /// 左上下文带三块（把那个列表也带上）→ 解析结果跟旧索引对不上 → 整篇重算。
    /// fuzz 原始现场（seed=3370 step=16，本地 release 4096 种子级）。
    #[test]
    fn 窗口前面的块长进窗口时要整篇重算() {
        let head = "    缩进代码\n1. 有序项\n标题\n=  标题\n[o]: http://example.com/|标题\"\n标题下面跟定义。\n[h]: http://example.c~~~h\n脚[a]: \n- 项目\n\n  [m]: http://exam]com/m\n[p]: <http://example.co m/p>\n  \t[f]: htt见[^f]//example.com/f\n[p]: <http://example.com/见[^f]>\n[p]: <http://exa    .com^>\n[p]: ";
        let tail = "<http://example.com/p>\n[g]: <>\n  \t[f]: http:\n\nexample.com/f\n  - 嵌套项\n  - 嵌套项\n段落文本。\n  [n]: http://example.co[g]:n<div>\n  \t[f]: http:/[g]: http://xxample.com/f\n  - 嵌套项\n  [n]: http://example.com/n\n~~~\n代码\n~~~\n";
        let mut e = Editor::new(&format!("{head}{tail}"));
        let at = utf16_len(head) as u32;
        e.edit(at, at, "[a]: ");
        let fresh = BlockIndex::build(&e.doc);
        let got: Vec<(BlockKind, usize, usize, usize, usize)> = e
            .index
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        let want: Vec<(BlockKind, usize, usize, usize, usize)> = fresh
            .blocks
            .iter()
            .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
            .collect();
        assert_eq!(got, want, "块索引跟整篇重建对不上");
    }

    /// 改脚注引用里的字符 → 脚注编号是**文档级**的 → 要重扫。
    #[test]
    fn 改脚注引用要重扫() {
        let mut e = Editor::new("[^a]: 脚注\n\n正文[^a]\n");
        let at = utf16_len("[^a]: 脚注\n\n正文[^") as u32;
        let out = e.edit(at, at + 1, "");
        assert!(out.defs_changed, "脚注引用变了 → 编号可能变 → 要重扫");
        assert_eq!(e.defs.footnotes[0].ix, 0, "引用没了 → 编号应该清掉");
    }

    /// 编辑引用定义行 → 块结构不能丢块（脚注定义块还在）。
    ///
    /// 踩过的坑：窗口重索引时，脚注定义块被 comrak 挪到窗口末尾，
    /// 块区间重排后**少了一块** → 后面的块索引全错位。
    #[test]
    fn 编辑引用定义行后块结构不丢块() {
        let src = "正文\n\n[^beta]: 第二个脚注。\n\n[docs]: https://example.com/docs\n\n结尾一段\n";
        let mut e = Editor::new(src);
        assert_eq!(e.index.len(), 4, "初始块数不对");
        let at = src.find("example.com/docs").unwrap();
        let u16 = e.doc.byte_to_utf16(at) as u32;
        e.edit(
            u16,
            u16 + "example.com/docs".len() as u32,
            "example.org/new",
        );
        assert_eq!(e.index.len(), 4, "编辑后块数不对");
        assert!(
            e.index
                .blocks
                .iter()
                .any(|b| b.source(&e.doc).starts_with("[^beta]")),
            "脚注定义块丢了：{:?}",
            e.index.blocks
        );
        assert!(
            e.index
                .blocks
                .iter()
                .any(|b| b.source(&e.doc).starts_with("[docs]")),
            "引用定义块丢了：{:?}",
            e.index.blocks
        );
    }

    /// 窗口重索引后其余块的偏移正确平移。
    #[test]
    fn 窗口重索引后其余块的偏移正确平移() {
        let mut e = Editor::new("A\n\nB\n\nC\n\nD\n");
        assert_eq!(e.index.len(), 4);
        // 在 A 末尾插 3 个字节，后面所有块的字节偏移应 +3
        e.edit(1, 1, "xxx");
        let bs: Vec<usize> = e.index.blocks.iter().map(|b| b.start_byte).collect();
        assert_eq!(bs, vec![0, 6, 9, 12]);
        // 源码仍然能对上
        for b in &e.index.blocks {
            assert_eq!(&e.doc.text()[b.start_byte..b.end_byte], b.source(&e.doc));
        }
    }

    /// 编辑落在**第一个块之前**的空隙里 → 窗口起点不能直接用旧坐标的块起点。
    ///
    /// 文档开头那段文字不属于任何块（链接定义会被 comrak 吃掉）→ 第一个块从
    /// 它**之后**才开始 → 编辑在它前面 → 那个块起点在编辑**之后** → 拿旧坐标
    /// 去切新文本就切错位置（切到多字节字符中间还会 panic）。
    ///
    /// CI 上真炸过两次：`start byte index 60 is not a char boundary`（panic）
    /// 和「块索引跟整篇重建对不上」（起点落在编辑位置上）。
    #[test]
    fn 编辑落在第一个块之前不崩() {
        // "[见:]:\ng]tp://x" 是一整条链接定义 → 第一个块是后面的「正文」
        let mut e = Editor::new("[见:]:\ng]tp://x\n\n正文\n");
        e.edit(11, 13, "["); // 改定义里的两个斜杠
        matches_rebuild(&e);
        e.edit(12, 13, "😀"); // 改定义里的多字节字符
        matches_rebuild(&e);
        e.undo().unwrap();
        matches_rebuild(&e);
        e.redo().unwrap();
        matches_rebuild(&e);
    }

    /// 窗口左端不能落在脚注定义的**内容**中间。
    ///
    /// 脚注的内容（懒续行）不属于任何块 → 窗口从那里开始单独解析 →
    /// 会多出一个段落 → 块索引跟整篇重建对不上（CI 上真炸过）。
    #[test]
    fn 脚注内容不会被拆成多一块() {
        let mut e = Editor::new("[^f]: 脚注内容\n[a]: http://x\n续行\n\n甲段\n\n乙段\n\n丙段\n");
        // 改中间那段 → 窗口左端会落到前面几块上
        let at = utf16_len("[^f]: 脚注内容\n[a]: http://x\n续行\n\n甲段\n\n") as u32;
        e.edit(at, at + 1, "X");
        matches_rebuild(&e);
    }

    /// 窗口左端那一行的解析**依赖前面的上下文** → 窗口要多带一块。
    ///
    /// comrak 处理完定义行会留一个**空段落** → 下一行的**空列表项**就不能打断
    /// 段落（CommonMark 规则）→ 同样的 `- ` 行，单独解析是 List、整篇里是
    /// Paragraph（CI 上真炸过：增量 (List, 2, 2, 20, 22) / 重建 (Paragraph, …)）。
    #[test]
    fn 定义行后面的空列表项在窗口里也一致() {
        let mut e = Editor::new("[a]: http://x\n- \n\n正文\n\n第二段\n\n第三段\n");
        // 改第二段 → 窗口左端正好落在那个 `- ` 行上
        let at = utf16_len("[a]: http://x\n- \n\n正文\n\n") as u32;
        e.edit(at, at + 1, "X");
        matches_rebuild(&e);
    }

    #[test]
    fn 连续编辑一百步不崩且可完全撤销() {
        let mut e = Editor::new("起点\n");
        for i in 0..100 {
            let pos = utf16_len("起点") as u32 + (i % 3) as u32;
            e.edit(pos, pos, "x");
        }
        assert_eq!(utf16_len(e.doc.text()), utf16_len("起点\n") + 100);
        for _ in 0..100 {
            e.undo().unwrap();
        }
        assert_eq!(e.doc.text(), "起点\n");
        assert_eq!(e.index.len(), 1);
    }

    #[test]
    #[allow(non_snake_case)]
    fn CRLF文档插入的换行保持CRLF() {
        // 前端的 textarea 会把 \r\n 规范成 \n，所以插入的换行必须由 Rust 转回 CRLF，
        // 否则文档的行尾会变花（实测 2.6 MB 样本全是 CRLF）。
        let mut e = Editor::new("A\r\nB\r\n");
        e.edit(1, 1, "\n");
        assert_eq!(e.doc.text(), "A\r\n\r\nB\r\n");
        // 撤销后完全还原（连行尾一起）
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "A\r\nB\r\n");
    }

    /// 文末插入 `\n\n` 不会产生新块（尾巴空行被丢掉）；要占住新段得有可见字符。
    #[test]
    fn 文末双换行需占位才成新段() {
        let mut bare = Editor::new("hi");
        let out = bare.edit(2, 2, "\n\n");
        assert_eq!(bare.doc.text(), "hi\n\n");
        assert_eq!(bare.index.blocks.len(), 1, "裸 \\n\\n 不产生新块");
        assert_eq!(out.caret_block, 0);

        let mut held = Editor::new("hi");
        let out = held.edit(2, 2, "\n\n\u{200b}");
        assert_eq!(held.index.blocks.len(), 2, "ZWSP 占住新段");
        assert_eq!(out.caret_block, 1);
        assert_eq!(out.caret_source, "\u{200b}");
    }

    #[test]
    fn 编辑会报告UTF16长度变化() {
        // 前端靠这个值把"窗口之外的块"的全局 UTF-16 起点平移。
        // 少了它，后续编辑会落到错误的全局位置（实测踩过：勾选框改到了别的块里）。
        let mut e = Editor::new("abc\n");
        assert_eq!(e.edit(0, 0, "中").u16_delta, 1); // 1 个 UTF-16 unit
        assert_eq!(e.edit(0, 0, "😀").u16_delta, 2); // 代理对占 2 个 unit
        assert_eq!(e.edit(0, 3, "").u16_delta, -3); // 删掉 "中😀x" 之外的部分
    }

    #[test]
    fn 保存前刮掉换行占位ZWSP() {
        let mut e = Editor::new("hi");
        e.edit(2, 2, "\n\n\u{200b}");
        assert!(e.can_undo());
        assert!(e.scrub_zwsp_placeholders());
        assert_eq!(e.doc.text(), "hi\n\n");
        assert!(!e.doc.text().contains('\u{200b}'));
        assert_eq!(e.index.blocks.len(), 1);
        // 改写栈后仍可撤销回刮前的上一步语义（去掉换行占位）。
        assert!(e.can_undo());
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "hi");
        assert!(!e.scrub_zwsp_placeholders());
    }

    #[test]
    fn 刮ZWSP只动占位块保留正文零宽() {
        let mut e = Editor::new("a\u{200b}b");
        e.edit(
            e.doc.text().encode_utf16().count() as u32,
            e.doc.text().encode_utf16().count() as u32,
            "\n\n\u{200b}",
        );
        assert!(e.doc.text().contains('\u{200b}'));
        assert!(e.scrub_zwsp_placeholders());
        assert!(
            e.doc.text().contains('\u{200b}'),
            "正文里的 ZWSP 应保留：{:?}",
            e.doc.text()
        );
        assert!(
            !e.doc.text().ends_with('\u{200b}'),
            "文末占位应去掉：{:?}",
            e.doc.text()
        );
        assert!(e.can_undo());
    }

    #[test]
    fn 刮ZWSP后仍能撤销中间插入() {
        let mut e = Editor::new("hello");
        e.edit(5, 5, "\n\n\u{200b}");
        e.edit(5, 5, "!");
        assert_eq!(e.doc.text(), "hello!\n\n\u{200b}");
        assert!(e.scrub_zwsp_placeholders());
        assert_eq!(e.doc.text(), "hello!\n\n");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "hello\n\n");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "hello");
    }

    /// CORE-11：删除含正文 ZWSP 的文本 + Enter 占位 + 保存 scrub 后，
    /// 撤销要逐级回到含正文 ZWSP 的原文（不能变成 "ab"）。
    #[test]
    fn 删正文ZWSP后刮占位仍能撤销恢复正文ZWSP() {
        let mut e = Editor::new("a\u{200b}b");
        e.edit(0, 3, "");
        e.edit(0, 0, "hi");
        e.edit(2, 2, "\n\n\u{200b}");
        assert_eq!(e.doc.text(), "hi\n\n\u{200b}");
        assert!(e.scrub_zwsp_placeholders());
        assert_eq!(e.doc.text(), "hi\n\n");
        assert!(e.can_undo());
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "hi");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "");
        e.undo().unwrap();
        assert_eq!(
            e.doc.text(),
            "a\u{200b}b",
            "正文 ZWSP 被历史改写剥掉了：{:?}",
            e.doc.text()
        );
        // 重做也能逐级回去
        e.redo().unwrap();
        assert_eq!(e.doc.text(), "");
        e.redo().unwrap();
        assert_eq!(e.doc.text(), "hi");
        e.redo().unwrap();
        assert_eq!(e.doc.text(), "hi\n\n");
    }

    /// CORE-11：Enter 占位后把光标移到占位前打字（`hello\n\nx\u200b`），
    /// scrub 也要刮掉尾巴上的 ZWSP，不能写盘。
    #[test]
    fn 占位前打字也能刮掉ZWSP() {
        let mut e = Editor::new("hello");
        e.edit(5, 5, "\n\n\u{200b}");
        e.edit(7, 7, "x");
        assert_eq!(e.doc.text(), "hello\n\nx\u{200b}");
        assert!(e.scrub_zwsp_placeholders(), "占位前的 x 不该让 ZWSP 留下来");
        assert_eq!(e.doc.text(), "hello\n\nx");
        assert!(!e.doc.text().contains('\u{200b}'));
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "hello\n\n");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "hello");
    }

    /// 文件里本来就有的正文 ZWSP（含结尾的 `a\u200b`）不能当成占位刮掉。
    #[test]
    fn 正文末尾的ZWSP不被误刮() {
        for src in ["a\u{200b}b", "a\u{200b}", "a\u{200b}\u{200b}"] {
            let mut e = Editor::new(src);
            assert!(
                !e.scrub_zwsp_placeholders(),
                "{src:?} 的正文 ZWSP 不该被刮掉：{:?}",
                e.doc.text()
            );
            assert_eq!(e.doc.text(), src);
        }
    }

    /// 粘贴含 ZWSP 的正文进历史：undo/redo 原样保留，刮文末占位不能连带删掉它。
    #[test]
    fn 粘贴含ZWSP正文保存后撤销保留ZWSP() {
        let mut e = Editor::new("hi");
        e.edit(2, 2, "\n\n\u{200b}");
        e.edit(0, 0, "a\u{200b}b");
        assert_eq!(e.doc.text(), "a\u{200b}bhi\n\n\u{200b}");
        assert!(e.scrub_zwsp_placeholders());
        assert_eq!(e.doc.text(), "a\u{200b}bhi\n\n");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "hi\n\n", "撤销粘贴");
        e.redo().unwrap();
        assert_eq!(e.doc.text(), "a\u{200b}bhi\n\n", "重做粘贴要带回正文 ZWSP");
        e.undo().unwrap();
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "hi");
    }

    /// 刮占位后 redo 栈里的坐标也要跟着左移（否则重做落到错位置）。
    #[test]
    fn 刮ZWSP后重做坐标正确() {
        let mut e = Editor::new("hello");
        e.edit(5, 5, "\n\n\u{200b}");
        e.edit(7, 7, "x");
        e.undo().unwrap(); // 撤销 x → 文末纯占位块
        assert_eq!(e.doc.text(), "hello\n\n\u{200b}");
        assert!(e.scrub_zwsp_placeholders());
        assert_eq!(e.doc.text(), "hello\n\n");
        e.redo().unwrap();
        assert_eq!(e.doc.text(), "hello\n\nx");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "hello\n\n");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "hello");
    }

    /// UX-02：表格后追加 / 修改 `mo-cols` 注释 → 仍是一个 Table 块（注释并块），
    /// 增量重索引与整篇重建一致；改坏注释结束标记后定义要重扫。
    #[test]
    fn 表格列宽注释增量编辑保持单块() {
        let mut e = Editor::new("| a | b |\n| --- | --- |\n| 1 | 2 |");
        assert_eq!(e.index.len(), 1);
        let end = e.doc.len() as u32;
        let out = e.edit(end, end, "\n<!-- mo-cols: 180,0 -->");
        assert_eq!(out.block_count, 1, "注释并入表格，不能多出 HtmlBlock");
        assert_eq!(e.index.blocks[0].kind, BlockKind::Table);
        assert!(e.doc.text().contains("<!-- mo-cols: 180,0 -->"));
        assert!(e.index.blocks[0].source(&e.doc).contains("<!-- mo-cols: 180,0 -->"));
        matches_rebuild(&e);
        let html = e.blocks_html(0, 1).join("");
        assert!(html.contains("<table"), "{html}");
        assert!(html.contains("<!-- mo-cols: 180,0 -->"), "{html}");

        // 再拖一次列宽（改注释里的数字）→ 块数仍为 1
        let at = e.doc.byte_to_utf16(e.doc.text().find("180,0").unwrap()) as u32;
        let out = e.edit(at, at + 5, "240,0");
        assert_eq!(out.block_count, 1, "改列宽后不能多块：{:?}", e.index.blocks);
        assert_eq!(e.index.blocks[0].kind, BlockKind::Table);
        assert!(e.index.blocks[0].source(&e.doc).contains("<!-- mo-cols: 240,0 -->"));
        matches_rebuild(&e);

        // 撤销列宽修改 / 撤销追加注释
        e.undo().unwrap();
        assert_eq!(e.index.len(), 1);
        assert!(e.index.blocks[0].source(&e.doc).contains("180,0"));
        matches_rebuild(&e);
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "| a | b |\n| --- | --- |\n| 1 | 2 |");
        assert_eq!(e.index.len(), 1);
        assert!(!e.index.blocks[0].source(&e.doc).contains("mo-cols"));
        matches_rebuild(&e);
        e.redo().unwrap();
        assert_eq!(e.index.len(), 1);
        assert!(e.index.blocks[0].source(&e.doc).contains("mo-cols"));
        matches_rebuild(&e);

        // 改坏注释的 `-->`：未闭合注释吞到文末 → 后面的脚注定义要消失（要重扫 defs）
        let mut e = Editor::new(
            "| a | b |\n| --- | --- |\n<!-- mo-cols: 180,0 -->\n[^f]: 脚注\n\n正文[^f]\n",
        );
        assert_eq!(e.defs.footnotes.len(), 1, "前置：脚注定义应已识别");
        assert_eq!(e.index.len(), 3, "表格块（含注释）+ 脚注定义块 + 正文");
        let at = e.doc.byte_to_utf16(e.doc.text().find("-->").unwrap()) as u32;
        let out = e.edit(at, at + 3, "--x>");
        assert!(out.defs_changed, "注释未闭合吞掉脚注定义 → 必须重扫");
        assert!(e.defs.footnotes.is_empty(), "脚注定义不该还在：{:?}", e.defs.footnotes);
        matches_rebuild(&e);
    }

    /// CORE-13：连续单字符输入在 merge=true 时合并成一帧；旧 edit 默认仍逐次。
    #[test]
    fn 连续输入合并成一次撤销() {
        let mut e = Editor::new("x");
        for (pos, ch) in (1u32..).zip(["a", "b", "c"]) {
            e.edit_with_merge(pos, pos, ch, true);
        }
        assert_eq!(e.doc.text(), "xabc");
        assert_eq!(e.undo.len(), 1, "连续 a,b,c 应合并成一帧");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "x", "一次撤销应还原到输入前");
        e.redo().unwrap();
        assert_eq!(e.doc.text(), "xabc");

        // 旧接口（默认 merge=false）仍逐字符一帧
        let mut old = Editor::new("x");
        for (i, ch) in ["a", "b", "c"].iter().enumerate() {
            let p = 1 + i as u32;
            old.edit(p, p, ch);
        }
        assert_eq!(old.undo.len(), 3, "默认 edit 不合并");
        old.undo().unwrap();
        assert_eq!(old.doc.text(), "xab");
        old.undo().unwrap();
        assert_eq!(old.doc.text(), "xa");
        old.undo().unwrap();
        assert_eq!(old.doc.text(), "x");
    }

    /// CORE-13：Backspace / Delete 连续删除也合并成一帧；多字符删除不合并。
    #[test]
    fn 连续删除合并成一次撤销() {
        // Backspace 链：每次删光标前一个字符
        let mut e = Editor::new("abcd");
        for _ in 0..3 {
            let end = e.doc.text().encode_utf16().count() as u32;
            e.edit_with_merge(end - 1, end, "", true);
        }
        assert_eq!(e.doc.text(), "a");
        assert_eq!(e.undo.len(), 1, "连续 Backspace 应合并成一帧");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "abcd");
        e.redo().unwrap();
        assert_eq!(e.doc.text(), "a");

        // Delete 链：在同一个位置往后删
        let mut e = Editor::new("abcd");
        for _ in 0..2 {
            e.edit_with_merge(1, 2, "", true);
        }
        assert_eq!(e.doc.text(), "ad");
        assert_eq!(e.undo.len(), 1, "连续 Delete 应合并成一帧");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "abcd");

        // 多字符删除（选区 / 词删除）不参与合并
        let mut e = Editor::new("abcdef");
        e.edit_with_merge(2, 4, "", true);
        e.edit_with_merge(1, 2, "", true);
        assert_eq!(e.undo.len(), 2, "多字符删除后不能把下一次 Backspace 并进来");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "abef");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "abcdef");
    }

    /// CORE-13：换行 / Enter / 多字符粘贴不合并，且会打断合并链。
    #[test]
    fn 换行与粘贴不合并() {
        let mut e = Editor::new("");
        e.edit_with_merge(0, 0, "a", true);
        e.edit_with_merge(1, 1, "\n", true);
        e.edit_with_merge(2, 2, "b", true);
        assert_eq!(e.doc.text(), "a\nb");
        assert_eq!(e.undo.len(), 3, "Enter/换行必须单独成帧并打断合并链");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "a\n");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "a");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "");

        // 多字符粘贴单独一帧，后面的输入不能并进粘贴帧
        let mut e = Editor::new("");
        e.edit_with_merge(0, 0, "hello", true);
        e.edit_with_merge(5, 5, "x", true);
        e.edit_with_merge(6, 6, "y", true);
        assert_eq!(e.doc.text(), "helloxy");
        assert_eq!(e.undo.len(), 2, "粘贴一帧 + 连续输入一帧");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "hello");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "");

        // 删除换行（Backspace 跨行）不合并
        let mut e = Editor::new("ab\ncd");
        e.edit_with_merge(2, 3, "", true);
        e.edit_with_merge(1, 2, "", true); // 继续删 b（此时文档 "abcd"）
        assert_eq!(e.undo.len(), 2, "跨行删除不能与普通删字合并");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "abcd", "第一次撤销只恢复普通删字");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "ab\ncd", "第二次撤销恢复跨行删除");
    }

    /// CORE-13：undo / redo 之后合并链清空（不会把下一键并进旧帧）。
    #[test]
    fn 撤销重做后合并链清空() {
        let mut e = Editor::new("");
        e.edit(0, 0, "Y"); // 旧接口：单独一帧
        e.edit_with_merge(1, 1, "a", true); // 新组
        e.edit_with_merge(2, 2, "b", true); // 并进 a
        assert_eq!(e.undo.len(), 2);
        e.undo().unwrap(); // 撤销 "ab"（含合并组）→ "Y"
        assert_eq!(e.doc.text(), "Y");
        e.edit_with_merge(1, 1, "c", true); // 撤销后重开一组
        assert_eq!(e.undo.len(), 2, "撤销后不能并进更早的帧");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "Y", "撤销 c 应回到 Y，不能把 Y 一起删掉");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "");

        // redo 之后同样清空
        let mut e = Editor::new("");
        e.edit_with_merge(0, 0, "a", true);
        e.edit_with_merge(1, 1, "b", true);
        e.undo().unwrap(); // ""；redo 栈有合并帧 "ab"
        assert_eq!(e.doc.text(), "");
        e.redo().unwrap();
        assert_eq!(e.doc.text(), "ab");
        e.edit_with_merge(2, 2, "c", true);
        assert_eq!(e.undo.len(), 2, "redo 后新输入应单独开帧");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "ab");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "");
    }

    /// CORE-13：合并不会让撤销栈膨胀（长输入仍是一帧，不挤掉 1024 步上限）。
    #[test]
    fn 合并不会让撤销栈膨胀() {
        let mut e = Editor::new("");
        for _ in 0..10 {
            e.edit(0, 0, "x"); // 旧语义：10 帧
        }
        assert_eq!(e.undo.len(), 10);
        for pos in 10u32..2010 {
            e.edit_with_merge(pos, pos, "a", true);
        }
        assert_eq!(e.doc.text().chars().count(), 2010);
        assert_eq!(e.undo.len(), 11, "2000 次连续输入只占 1 帧（总 11 帧），上限不膨胀");
        assert!(e.undo.len() <= UNDO_LIMIT);
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "xxxxxxxxxx", "一次撤销还原整串输入");
        for _ in 0..10 {
            e.undo().unwrap();
        }
        assert_eq!(e.doc.text(), "");
    }

    /// CORE-13：中文字符（多字节）连续输入 / Backspace 也能正确合并。
    #[test]
    fn 中文连续输入删除合并正确() {
        let mut e = Editor::new("");
        e.edit_with_merge(0, 0, "你", true);
        e.edit_with_merge(1, 1, "好", true);
        assert_eq!(e.doc.text(), "你好");
        assert_eq!(e.undo.len(), 1);
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "");
        e.redo().unwrap();
        assert_eq!(e.doc.text(), "你好");
        e.edit_with_merge(1, 2, "", true);
        e.edit_with_merge(0, 1, "", true);
        assert_eq!(e.doc.text(), "");
        assert_eq!(e.undo.len(), 2, "连续删两个中文字合并成一帧 + 之前的输入帧");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "你好", "一次撤销应还原两个中文字");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "");
    }

    #[test]
    fn 空文档能编辑() {
        let mut e = Editor::new("");
        assert_eq!(e.index.len(), 0);
        let out = e.edit(0, 0, "hello");
        assert_eq!(e.doc.text(), "hello");
        assert_eq!(out.block_count, 1);
        assert_eq!(out.caret_u16, 5);
    }

    /// 裸 `\r`（旧 Mac CR-only）：comrak 当换行、行模型只认 `\n` → 不归一就会
    /// sourcepos 行号错位、块越界/重叠甚至 panic。
    #[test]
    fn 裸CR文档打开与渲染不崩且块不重叠() {
        for src in [
            "a\nb\rc\n",
            "hello\rworld\n",
            "a\rb\n",
            "one\ntwo\rthree\n\n# head\n\nbody\n",
            "alpha\rbeta\r\r# heading\r\r[c]: http://x\r",
        ] {
            let e = Editor::new(src);
            let text = e.doc.text();
            assert!(
                !text.replace("\r\n", "").contains('\r'),
                "还留着裸 CR：{src:?} → {text:?}"
            );
            assert_eq!(
                e.doc.line_count(),
                text.split('\n').count(),
                "行数口径不对：{src:?}"
            );
            // 块区间都在文内、落在字符边界上、互不重叠
            let mut prev_end = 0usize;
            for b in &e.index.blocks {
                assert!(
                    b.start_byte >= prev_end,
                    "块重叠：{src:?} → {:?}",
                    e.index.blocks
                );
                assert!(b.start_byte <= b.end_byte && b.end_byte <= text.len());
                assert!(text.is_char_boundary(b.start_byte));
                assert!(text.is_char_boundary(b.end_byte));
                prev_end = b.end_byte;
            }
            let metas = e.meta_all();
            assert_eq!(metas.len(), e.index.len());
            let htmls = e.blocks_html(0, e.index.len());
            assert_eq!(htmls.len(), e.index.len());
            for h in &htmls {
                assert!(!h.contains("data-sourcepos"), "sourcepos 没重写：{h}");
            }
            matches_rebuild(&e);
        }

        // 单段：`a\nb\rc\n` → `a\nb\nc\n`
        let e = Editor::new("a\nb\rc\n");
        assert_eq!(e.doc.text(), "a\nb\nc\n");
        assert_eq!(e.index.len(), 1);
        assert_eq!(e.index.blocks[0].source(&e.doc), "a\nb\nc");
        assert_eq!(e.meta_all()[0].lines, 3);
        assert!(!e.blocks_html(0, 1)[0].contains("data-sourcepos"));

        let e = Editor::new("hello\rworld\n");
        assert_eq!(e.index.len(), 1);
        assert_eq!(e.index.blocks[0].source(&e.doc), "hello\nworld");

        // CR-only：段落 + 标题 + 定义行，互不覆盖，定义能认出来
        let e = Editor::new("alpha\rbeta\r\r# heading\r\r[c]: http://x\r");
        assert_eq!(e.doc.text(), "alpha\nbeta\n\n# heading\n\n[c]: http://x\n");
        let kinds: Vec<BlockKind> = e.index.blocks.iter().map(|b| b.kind).collect();
        assert_eq!(
            kinds,
            vec![
                BlockKind::Paragraph,
                BlockKind::Heading(1),
                BlockKind::RefDef
            ]
        );
        assert_eq!(e.index.blocks[0].source(&e.doc), "alpha\nbeta");
        assert_eq!(e.index.blocks[1].source(&e.doc), "# heading");
        assert_eq!(e.index.blocks[2].source(&e.doc), "[c]: http://x");
        assert!(
            e.defs.refs.iter().any(|d| d.label == "c"),
            "定义漏了：{:?}",
            e.defs
        );
        let htmls = e.blocks_html(0, e.index.len());
        assert!(htmls[0].contains("data-src=\"0:10\""), "{}", htmls[0]);
        assert!(htmls[1].contains("data-src=\"0:9\""), "{}", htmls[1]);
        assert!(htmls[2].contains("[c]: http://x"), "{}", htmls[2]);
        // 行数合理：alpha\nbeta / 空行 / # heading / 空行 / [c] / 末尾空行
        assert_eq!(e.doc.line_count(), 7);

        // 混入 CRLF 的文档：CRLF 字节保持，只归一裸 CR
        let e = Editor::new("a\r\nb\rc\r\n");
        assert_eq!(e.doc.text(), "a\r\nb\nc\r\n");
    }

    #[test]
    #[allow(non_snake_case)]
    fn 裸CR编辑归一且撤销还原() {
        let mut e = Editor::new("a\rb\rc\r");
        assert_eq!(e.doc.text(), "a\nb\nc\n");
        let out = e.edit(1, 1, "\r\r\n");
        assert_eq!(e.doc.text(), "a\n\nb\nc\n");
        assert_eq!(out.block_count, 2);
        assert!(out.full);
        matches_rebuild(&e);
        let u = e.undo().unwrap();
        assert_eq!(e.doc.text(), "a\nb\nc\n");
        assert_eq!(u.block_count, 1);
        assert!(u.full);
        matches_rebuild(&e);
    }

    #[test]
    #[allow(non_snake_case)]
    fn LF文档插入CR与CRLF归一成LF() {
        let mut e = Editor::new("hello\nworld\n");
        let out = e.edit(5, 5, "x\r\ny");
        assert_eq!(e.doc.text(), "hellox\ny\nworld\n");
        assert!(!e.doc.text().contains('\r'));
        assert_eq!(out.block_count, 1);
        matches_rebuild(&e);

        // 裸 `\r` 也归一，不能 panic
        let out = e.edit(0, 0, "a\rb");
        assert_eq!(e.doc.text(), "a\nbhellox\ny\nworld\n");
        assert!(!e.doc.text().contains('\r'));
        assert_eq!(out.block_count, 1);
        matches_rebuild(&e);

        // 前端对 CRLF 文本再展开的 `\r\r\n` 也只算一个换行
        let out = e.edit(0, 0, "x\r\r\ny");
        assert_eq!(e.doc.text(), "x\nya\nbhellox\ny\nworld\n");
        assert!(!e.doc.text().contains('\r'));
        assert_eq!(out.block_count, 1);
        matches_rebuild(&e);
    }

    #[test]
    #[allow(non_snake_case)]
    fn CRLF文档插入混合换行不产生双空行() {
        // `\r\r\n` 是前端对已有 CRLF 再展开的产物 → 单个换行，不是空行
        let mut e = Editor::new("A\r\nB\r\n");
        let out = e.edit(1, 1, "x\r\r\ny");
        assert_eq!(e.doc.text(), "Ax\r\ny\r\nB\r\n");
        assert!(!e.doc.text().contains("\r\n\r\n"), "多出空行：{:?}", e.doc.text());
        assert_eq!(e.index.len(), 1, "应仍是一段：{:?}", e.doc.text());
        assert_eq!(out.block_count, 1);
        matches_rebuild(&e);

        // 混合 LF / 裸 CR / CRLF 一律转成文档的 CRLF
        let mut e = Editor::new("A\r\nB\r\n");
        e.edit(1, 1, "p\r\nq\nr\rs\rt\r\nu");
        assert_eq!(e.doc.text(), "Ap\r\nq\r\nr\r\ns\r\nt\r\nu\r\nB\r\n");
        assert_eq!(e.index.len(), 1);
        matches_rebuild(&e);

        // 真正的空行（CRLF 两连）要保留
        let mut e = Editor::new("A\r\nB\r\n");
        e.edit(1, 1, "x\r\n\r\ny");
        assert_eq!(e.doc.text(), "Ax\r\n\r\ny\r\nB\r\n");
        assert_eq!(e.index.len(), 2, "真正的空行不能丢");
        matches_rebuild(&e);

        // 剪贴板里已是 CRLF 的真正空行被前端再展开成 `\r\r\n\r\r\n` → 仍是一个空行
        let mut e = Editor::new("A\r\nB\r\n");
        e.edit(1, 1, "x\r\r\n\r\r\ny");
        assert_eq!(e.doc.text(), "Ax\r\n\r\ny\r\nB\r\n");
        assert_eq!(e.index.len(), 2);
        matches_rebuild(&e);

        // 撤销恢复原始字节
        let mut e = Editor::new("A\r\nB\r\n");
        e.edit(1, 1, "x\r\r\ny");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "A\r\nB\r\n");
    }

    fn many_paragraphs(n: usize) -> String {
        (0..n)
            .map(|i| format!("para {i:03}\n"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// 结构编辑（块数变化）的整篇重建必须 `full=true` 且**不返回全量 HTML**。
    #[test]
    #[allow(non_snake_case)]
    fn 结构编辑整篇重建时走全量标记且不返回HTML() {
        let src = many_paragraphs(320);
        // 中段拆段：在 para 160 后面插入新段（320 → 321 块）
        let at = utf16_len(&src[..src.find("para 160").unwrap() + "para 160".len()]) as u32;
        let mut e = Editor::new(&src);
        assert_eq!(e.index.len(), 320);
        let out = e.edit(at, at, "\n\n新段");
        assert_eq!(
            e.doc.text(),
            format!("{}\n\n新段{}", &src[..at as usize], &src[at as usize..])
        );
        assert_eq!(out.block_count, 321);
        assert!(out.full, "块数变化时整篇重建必须 full=true");
        assert!(
            out.html.is_empty(),
            "full 时不该返回全量 HTML：{} 块",
            out.html.len()
        );
        assert_eq!(out.meta.len(), 321, "full 时 meta 要返回新全量");
        assert_eq!(
            (out.win_from, out.win_old_len, out.win_new_len),
            (0, 320, 321)
        );
        matches_rebuild(&e);

        // 删空行合并：删掉 para 160 与 para 161 之间的空行（320 → 319 块）
        let pre = src.split("para 160\n\n").next().unwrap();
        let at = utf16_len(&format!("{pre}para 160\n")) as u32;
        let mut e = Editor::new(&src);
        let out = e.edit(at, at + 1, "");
        assert_eq!(
            e.doc.text(),
            format!("{}{}", &src[..at as usize], &src[at as usize + 1..])
        );
        assert_eq!(out.block_count, 319);
        assert!(out.full, "合并段落必须 full=true");
        assert!(out.html.is_empty(), "full 时 html 必须为空");
        assert_eq!(out.meta.len(), 319);
        assert_eq!(
            (out.win_from, out.win_old_len, out.win_new_len),
            (0, 320, 319)
        );
        matches_rebuild(&e);
    }

    #[test]
    #[allow(non_snake_case)]
    fn 空文档与开头粘贴多段走全量标记() {
        let big = many_paragraphs(120);
        // 空文档插入多段：0 → 120 块
        let mut e = Editor::new("");
        let out = e.edit(0, 0, &big);
        assert_eq!(out.block_count, 120);
        assert!(out.full, "空文档粘贴多段必须 full=true");
        assert!(out.html.is_empty(), "full 时 html 必须为空");
        assert_eq!(out.meta.len(), 120);
        assert_eq!(
            (out.win_from, out.win_old_len, out.win_new_len),
            (0, 0, 120)
        );
        matches_rebuild(&e);

        // 非空文档开头粘贴多段：1 → 121 块
        let mut e = Editor::new("旧段\n");
        let out = e.edit(0, 0, &format!("{big}\n"));
        assert_eq!(out.block_count, 121);
        assert!(out.full, "开头粘贴多段必须 full=true");
        assert!(out.html.is_empty());
        assert_eq!(out.meta.len(), 121);
        assert_eq!(
            (out.win_from, out.win_old_len, out.win_new_len),
            (0, 1, 121)
        );
        matches_rebuild(&e);
    }

    #[test]
    #[allow(non_snake_case)]
    fn 整篇替换走全量标记() {
        let old = "旧段一\n\n旧段二\n";
        let mut e = Editor::new(old);
        let replacement = many_paragraphs(50);
        let out = e.edit(0, utf16_len(old) as u32, &replacement);
        assert_eq!(e.doc.text(), replacement);
        assert_eq!(out.block_count, 50);
        assert!(out.full, "全选替换整篇必须 full=true");
        assert!(out.html.is_empty(), "full 时 html 必须为空");
        assert_eq!(out.meta.len(), 50);
        assert_eq!(
            (out.win_from, out.win_old_len, out.win_new_len),
            (0, 2, 50)
        );
        matches_rebuild(&e);
    }

    /// 局部单字符编辑 / 撤销 / 重做仍只返回窗口 HTML（keepDom 路径不变）。
    #[test]
    #[allow(non_snake_case)]
    fn 局部编辑仍只返回窗口HTML且撤销重做一致() {
        let src = many_paragraphs(320);
        let mut e = Editor::new(&src);
        // 在 para 160 段内插一个字符（不产生换行）
        let at = utf16_len(&src[..src.find("para 160").unwrap() + "para 16".len()]) as u32;
        let out = e.edit(at, at, "x");
        assert!(!out.full, "段内单字符编辑不该 full");
        assert_eq!(out.html.len(), out.win_new_len as usize);
        assert_eq!(out.meta.len(), out.win_new_len as usize);
        assert!(out.win_from > 0 && out.win_new_len < 320, "窗口应是局部");
        assert_eq!(
            e.index.len(),
            320 - out.win_old_len as usize + out.win_new_len as usize,
            "窗口 splice 关系不对"
        );
        assert!(out.html.iter().all(|h| !h.is_empty()));
        matches_rebuild(&e);

        let u = e.undo().unwrap();
        assert_eq!(e.doc.text(), src);
        assert_eq!(u.block_count, 320);
        assert!(!u.full, "局部编辑撤销仍走窗口");
        assert_eq!(u.html.len(), u.win_new_len as usize);
        assert!(u.win_from > 0);
        matches_rebuild(&e);

        let r = e.redo().unwrap();
        assert_eq!(r.block_count, 320);
        assert!(!r.full, "局部编辑重做仍走窗口");
        assert_eq!(r.html.len(), r.win_new_len as usize);
        assert!(r.win_from > 0);
        matches_rebuild(&e);

        // 结构编辑的撤销 / 重做同样 full=true 且 HTML 为空
        let at = utf16_len(&src[..src.find("para 160").unwrap() + "para 160".len()]) as u32;
        let mut e = Editor::new(&src);
        assert!(e.edit(at, at, "\n\n新段").full);
        let u = e.undo().unwrap();
        assert_eq!(e.doc.text(), src);
        assert_eq!(u.block_count, 320);
        assert!(u.full, "整篇结构编辑撤销也要 full=true");
        assert!(u.html.is_empty());
        assert_eq!(u.meta.len(), 320);
        matches_rebuild(&e);
        let r = e.redo().unwrap();
        assert_eq!(r.block_count, 321);
        assert!(r.full);
        assert!(r.html.is_empty());
        assert_eq!(r.meta.len(), 321);
        matches_rebuild(&e);
    }

fn matches_rebuild(e: &Editor) {
        let fresh = Document::new(e.doc.text());
        assert_eq!(e.doc.line_count(), fresh.line_count(), "{:?}", e.doc.text());
        for i in 1..=e.doc.line_count() {
            assert_eq!(e.doc.line_start_byte(i), fresh.line_start_byte(i));
            assert_eq!(e.doc.line_start_utf16(i), fresh.line_start_utf16(i));
        }
        let full = BlockIndex::build(&e.doc);
        assert_eq!(e.index.len(), full.len(), "{:?}", e.doc.text());
        for (a, b) in e.index.blocks.iter().zip(&full.blocks) {
            assert_eq!(a.kind, b.kind);
            assert_eq!(a.start_line, b.start_line);
            assert_eq!(a.end_line, b.end_line);
            assert_eq!(a.start_byte, b.start_byte);
            assert_eq!(a.end_byte, b.end_byte);
        }
    }

    #[test]
    #[allow(clippy::type_complexity)]
    fn 清空连续编辑与撤销后索引跟全量重建一致() {
        let cases: &[(&str, &[(u32, u32, &str)])] = &[
            ("A\nB", &[(1, 2, "")]),
            ("A", &[(0, 1, "")]),
            ("A", &[(0, 1, ""), (0, 0, "B")]),
            ("A\n\n", &[(0, 3, "")]),
            ("A\nB", &[(1, 2, ""), (1, 1, "x")]),
        ];
        for &(src, edits) in cases {
            let mut e = Editor::new(src);
            for &(start, end, text) in edits {
                e.edit(start, end, text);
                matches_rebuild(&e);
            }
        }
        let mut e = Editor::new("A");
        e.edit(0, 1, "");
        matches_rebuild(&e);
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "A");
        matches_rebuild(&e);
    }

    /// CORE-10：HTML 1–5 类块的结束标记在**内容行中间**被改掉后，块终点会变
    /// （注释 `-->` → `--x>` 一路吞到文末）→ `defs` 必须重扫，不能留着幽灵脚注。
    #[test]
    fn HTML注释结束标记被改坏后定义要重扫() {
        let src = "正文[^f]\n\n<!--\n注释\n-->\n[^长]用\n\n[^f]: 脚注\n";
        let mut e = Editor::new(src);
        assert_eq!(e.defs.footnotes.len(), 1, "前置：脚注定义应已识别");
        let at = e.doc.byte_to_utf16(src.find("-->").unwrap()) as u32;
        let out = e.edit(at, at + 3, "--x>");
        assert!(out.defs_changed, "结束标记改坏 → 必须重扫定义");
        assert!(e.defs.footnotes.is_empty(), "注释吞到文末 → 脚注定义不该还在：{:?}", e.defs.footnotes);
        assert_eq!(e.footnote_block("f"), None, "footnote_block 不能指向 HTML 块");
        let html = e.blocks_html(0, 1).join("");
        assert!(!html.contains("footnote-ref"), "块 0 应退回字面：{html}");
        assert!(html.contains("正文[^f]"), "块 0 应退回字面：{html}");
        // 块索引与整篇重建一致
        matches_rebuild(&e);
        assert_eq!(
            e.index.blocks.iter().map(|b| b.kind).collect::<Vec<_>>(),
            vec![BlockKind::Paragraph, BlockKind::HtmlBlock]
        );
    }

    /// CORE-10：script/style/pre/textarea、CDATA、PI、DOCTYPE 的结束标记在内容行里
    /// 被改坏 → 块一路吞到文末 → 后面的脚注定义必须消失。
    #[test]
    fn HTML1至5类块结束标记被改坏后定义要重扫() {
        let cases: &[(&str, &str, &str)] = &[
            ("<script>\nvar a = 1; </script>\n段落\n\n[^f]: 脚注\n\n正文[^f]\n", "</script>", "</scrip>"),
            ("<style>\nbody { color: red; }</style>\n段落\n\n[^f]: 脚注\n\n正文[^f]\n", "</style>", "</styl>"),
            ("<pre>\ncode</pre>\n段落\n\n[^f]: 脚注\n\n正文[^f]\n", "</pre>", "</pr>"),
            ("<textarea>\n文本</textarea>\n段落\n\n[^f]: 脚注\n\n正文[^f]\n", "</textarea>", "</textare>"),
            ("<![CDATA[\nfoo\n]]>\n段落\n\n[^f]: 脚注\n\n正文[^f]\n", "]]>", "]]x"),
            ("<?php\nfoo\n?>\n段落\n\n[^f]: 脚注\n\n正文[^f]\n", "?>", "?x"),
            ("<!DOCTYPE html\nfoo>\n段落\n\n[^f]: 脚注\n\n正文[^f]\n", "foo>", "foox"),
        ];
        for &(src, from, to) in cases {
            let mut e = Editor::new(src);
            assert_eq!(e.defs.footnotes.len(), 1, "前置：{src:?}");
            let at = e.doc.byte_to_utf16(src[..src.rfind(from).unwrap()].len()) as u32;
            let out = e.edit(at, at + from.len() as u32, to);
            assert!(out.defs_changed, "{src:?} → 必须重扫定义");
            assert!(e.defs.footnotes.is_empty(), "{src:?} → 定义应落进未闭合 HTML 块：{:?}", e.defs.footnotes);
            matches_rebuild(&e);
        }
    }

    /// CORE-10 反向：单行闭合的 HTML 块被改成未闭合（`<!-- x -->` → `<!-- x`），
    /// 旧 index 里它是单行 HTML 块，行首性质没变，但终点变了 → 要重扫。
    #[test]
    fn 单行HTML块改成未闭合后定义要重扫() {
        for (src, at_s, to) in [
            ("<!-- x -->\n[^f]: 脚注\n\n正文[^f]\n", "-->", "x"),
            ("<?php echo 1; ?>\n[^f]: 脚注\n\n正文[^f]\n", "?>", "x"),
            ("<!DOCTYPE html>\n[^f]: 脚注\n\n正文[^f]\n", ">", "x"),
        ] {
            let mut e = Editor::new(src);
            assert_eq!(e.defs.footnotes.len(), 1, "前置：{src:?}");
            let at = e.doc.byte_to_utf16(src.find(at_s).unwrap()) as u32;
            let out = e.edit(at, at + at_s.len() as u32, to);
            assert!(out.defs_changed, "{src:?} → 必须重扫定义");
            assert!(e.defs.footnotes.is_empty(), "{src:?}: {:?}", e.defs.footnotes);
            matches_rebuild(&e);
        }
    }

    #[test]
    fn 撤销栈有上限() {
        let mut e = Editor::new("");
        for i in 0..(UNDO_LIMIT as u32 + 30) {
            e.edit(i, i, "x");
        }
        assert_eq!(e.undo.len(), UNDO_LIMIT);
        assert!(e.doc.text().ends_with('x'));
        assert_eq!(e.doc.text().len(), UNDO_LIMIT + 30);
    }

    /// 增量维护的 defs（含脚注 end）/ 块索引 / HTML 必须跟整篇重建一致。
    #[allow(clippy::type_complexity)]
    fn assert_defs_and_index_match_fresh(e: &Editor, tag: &str) {
        let fresh = Editor::new(e.doc.text());
        let sig = |x: &Editor| {
            (
                x.defs
                    .footnotes
                    .iter()
                    .map(|d| (d.label.clone(), d.ix, d.start, d.end))
                    .collect::<Vec<_>>(),
                x.defs
                    .refs
                    .iter()
                    .map(|d| (d.label.clone(), d.start, d.end))
                    .collect::<Vec<_>>(),
                x.index
                    .blocks
                    .iter()
                    .map(|b| {
                        (
                            format!("{:?}", b.kind),
                            b.start_line,
                            b.end_line,
                            b.start_byte,
                            b.end_byte,
                        )
                    })
                    .collect::<Vec<_>>(),
            )
        };
        assert_eq!(
            sig(e),
            sig(&fresh),
            "{tag}: 增量与重建不一致\n文本: {:?}",
            e.doc.text()
        );
        if e.index.len() == fresh.index.len() {
            assert_eq!(
                e.blocks_html(0, e.index.len()),
                fresh.blocks_html(0, fresh.index.len()),
                "{tag}: HTML 与重建不一致\n文本: {:?}",
                e.doc.text()
            );
        }
    }

    /// R-05：脚注续行遇 `$$` 停 + `math` 开关对称；最小例增量 vs 重建一致。
    #[test]
    fn 脚注续行遇数学块增量与重建一致() {
        // 全量：数学块后的 `[a]:` 是真定义，正文渲染成链接
        let src = "[^f]: 内容\n$$\nx + y\n$$\n[a]: http://example.com/a\n\n正文 [a]\n";
        let e = Editor::new(src);
        assert_eq!(e.defs.refs.len(), 1, "{:?}", e.defs.refs);
        let html = e.blocks_html(0, e.index.len()).join("\n");
        assert!(html.contains("href=\"http://example.com/a\""), "{html}");
        assert!(!html.contains("data-sourcepos"), "{html}");

        // 增量（fuzz seed 1029 最小化）：在 `$$` 块里插 `1. ` 后 `[p]:.` 的身份
        // 随 math 状态变化，defs / 索引 / HTML 都要跟整篇重建一致。
        for off in [0usize, 2usize] {
            let raw = "[^ẞ]:\n$$\n2\n$$\rr\n<!l>\n[p]:.\n\n正文 [p]\n";
            let mut e = Editor::new(raw);
            let before = e.doc.text().to_string();
            let at = e.doc.byte_to_utf16(before.find("2\n$$").unwrap() + off) as u32;
            e.edit(at, at, "1. ");
            assert_defs_and_index_match_fresh(&e, "R-05 增量");
            e.undo().unwrap();
            assert_defs_and_index_match_fresh(&e, "R-05 撤销");
            e.redo().unwrap();
            assert_defs_and_index_match_fresh(&e, "R-05 重做");
        }
    }

    /// R-08：编辑多行定义的续行（目标去空格 / 标题补引号 / 撤销恢复）→ 重扫定义。
    #[test]
    fn 多行定义续行由非法变合法要重扫定义() {
        // A：多行目标去空格后变合法
        let mut e = Editor::new("[doc]:\n  https://exa mple.com\n\n正文 [doc]\n");
        assert!(e.defs.refs.is_empty(), "前置：非法目标无定义");
        let at = {
            let t = e.doc.text().to_string();
            e.doc.byte_to_utf16(t.find("exa mple").unwrap() + 3) as u32
        };
        let out = e.edit(at, at + 1, "");
        assert!(out.defs_changed, "多行目标变合法要重扫");
        assert_eq!(e.defs.refs.len(), 1, "{:?}", e.defs.refs);
        assert_eq!(
            &e.doc.text()[e.defs.refs[0].start..e.defs.refs[0].end],
            "[doc]:\n  https://example.com"
        );
        assert_defs_and_index_match_fresh(&e, "R-08 A");
        let html = e.blocks_html(0, e.index.len()).join("\n");
        assert!(html.contains("href=\"https://example.com\""), "{html}");
        // 撤销回非法目标：引用退回字面
        let u = e.undo().unwrap();
        assert!(u.defs_changed, "撤销也要重扫");
        assert!(e.defs.refs.is_empty(), "{:?}", e.defs.refs);
        assert_defs_and_index_match_fresh(&e, "R-08 A undo");
        let html = e.blocks_html(0, e.index.len()).join("\n");
        assert!(!html.contains("href=\"https://example.com\""), "{html}");
        let r = e.redo().unwrap();
        assert!(r.defs_changed);
        assert_defs_and_index_match_fresh(&e, "R-08 A redo");

        // B：标题续行补引号后变合法（定义范围要含 title 行）
        let mut e = Editor::new("[doc]:\n  https://example.com\n  'title\n\n正文 [doc]\n");
        let at = {
            let t = e.doc.text().to_string();
            e.doc.byte_to_utf16(t.find("'title\n").unwrap() + 6) as u32
        };
        let out = e.edit(at, at, "'");
        assert!(out.defs_changed, "标题补引号变合法要重扫");
        assert_eq!(e.defs.refs.len(), 1, "{:?}", e.defs.refs);
        assert_eq!(
            &e.doc.text()[e.defs.refs[0].start..e.defs.refs[0].end],
            "[doc]:\n  https://example.com\n  'title'"
        );
        assert_defs_and_index_match_fresh(&e, "R-08 B");
        let html = e.blocks_html(0, e.index.len()).join("\n");
        assert!(html.contains("title=\"title\""), "缺 title：{html}");
        let u = e.undo().unwrap();
        assert!(u.defs_changed, "撤销标题引号也要重扫");
        assert_eq!(e.defs.refs.len(), 1);
        assert_eq!(
            &e.doc.text()[e.defs.refs[0].start..e.defs.refs[0].end],
            "[doc]:\n  https://example.com"
        );
        assert_defs_and_index_match_fresh(&e, "R-08 B undo");

        // C（fuzz seed 172 同根）：把目标里的制表符替换成合法片段再撤销。
        let mut e = Editor::new("[doc]:\n  htt\tample.com\n\n正文 [doc]\n");
        assert!(e.defs.refs.is_empty());
        let at = e.doc.byte_to_utf16(e.doc.text().find('\t').unwrap()) as u32;
        let out = e.edit(at, at + 1, "ps://ex");
        assert!(out.defs_changed, "逐字补全目标要重扫");
        assert_eq!(e.defs.refs.len(), 1, "{:?}", e.defs.refs);
        assert_defs_and_index_match_fresh(&e, "R-08 C edit");
        let u = e.undo().unwrap();
        assert!(u.defs_changed, "撤销回非法目标要重扫");
        assert!(e.defs.refs.is_empty(), "{:?}", e.defs.refs);
        assert_defs_and_index_match_fresh(&e, "R-08 C undo");
        let r = e.redo().unwrap();
        assert!(r.defs_changed);
        assert_eq!(e.defs.refs.len(), 1);
        assert_defs_and_index_match_fresh(&e, "R-08 C redo");
    }

    /// R-09：callout 标记 `>[!NOTE]` 改坏 / 改回 → 容器里的 `[l]:` 定义身份翻转，要重扫。
    #[test]
    fn callout标记变化要重扫定义() {
        let src = ">[!NOTE]\n[\n>[l]: http://example.com/l\n\n正文 [l]\n";
        // 两个方向：改首字母、改末字母
        for (from, to) in [("N", "X"), ("E", "!")] {
            let mut e = Editor::new(src);
            assert_eq!(e.defs.refs.len(), 1, "前置：alert 里 [l]: 是定义");
            let at = e
                .doc
                .byte_to_utf16(src.find("NOTE").unwrap() + "NOTE".find(from).unwrap())
                as u32;
            let out = e.edit(at, at + 1, to);
            assert!(out.defs_changed, "Alert→Quote 要重扫");
            assert!(
                e.defs.refs.is_empty(),
                "改坏 alert 后不该有定义：{:?}",
                e.defs.refs
            );
            assert_defs_and_index_match_fresh(&e, "R-09 alert→quote");
            let html = e.blocks_html(0, e.index.len()).join("\n");
            assert!(
                !html.contains("href=\"http://example.com/l\""),
                "改坏 alert 后正文仍是链接：{html}"
            );
            let u = e.undo().unwrap();
            assert!(u.defs_changed);
            assert_eq!(e.defs.refs.len(), 1);
            assert_defs_and_index_match_fresh(&e, "R-09 undo");
            let html = e.blocks_html(0, e.index.len()).join("\n");
            assert!(html.contains("href=\"http://example.com/l\""), "{html}");
            e.redo().unwrap();
            assert_defs_and_index_match_fresh(&e, "R-09 redo");
        }

        // 反向：普通 Quote → Alert（定义复活）
        let mut e = Editor::new(">[!XOTE]\n[\n>[l]: http://example.com/l\n\n正文 [l]\n");
        assert!(e.defs.refs.is_empty(), "前置：普通引用里 [l]: 不是定义");
        let at = e.doc.byte_to_utf16(e.doc.text().find("XOTE").unwrap()) as u32;
        let out = e.edit(at, at + 1, "N");
        assert!(out.defs_changed, "Quote→Alert 要重扫");
        assert_eq!(e.defs.refs.len(), 1, "{:?}", e.defs.refs);
        assert_defs_and_index_match_fresh(&e, "R-09 quote→alert");
        let html = e.blocks_html(0, e.index.len()).join("\n");
        assert!(html.contains("href=\"http://example.com/l\""), "{html}");
        e.undo().unwrap();
        assert!(e.defs.refs.is_empty());
        assert_defs_and_index_match_fresh(&e, "R-09 quote→alert undo");
    }

    /// R-10：容器行里引入围栏（`>~~~` / `- ``` `）→ 后面的 `>[l]:` 成真定义，要重扫。
    #[test]
    fn 容器行引入围栏后定义要重扫() {
        let src = ">]\nl\n>[l]: http://example.com/l\n\n正文 [l]\n";
        let mut e = Editor::new(src);
        assert!(e.defs.refs.is_empty(), "前置：{src:?} {:?}", e.defs.refs);
        e.edit(1, 1, "~~~");
        assert_eq!(
            e.defs.refs.len(),
            1,
            "{src:?} 容器围栏引入后要扫出定义：{:?}",
            e.defs.refs
        );
        assert_eq!(e.defs.refs[0].label, "l");
        assert_defs_and_index_match_fresh(&e, "R-10 容器围栏");
        let html = e.blocks_html(0, e.index.len()).join("\n");
        assert!(html.contains("href=\"http://example.com/l\""), "{html}");
        let u = e.undo().unwrap();
        assert!(u.defs_changed, "撤销容器围栏也要重扫");
        assert!(e.defs.refs.is_empty(), "{:?}", e.defs.refs);
        assert_defs_and_index_match_fresh(&e, "R-10 撤销");
        e.redo().unwrap();
        assert_eq!(e.defs.refs.len(), 1);
        assert_defs_and_index_match_fresh(&e, "R-10 重做");
    }

    /// R-11：脚注定义末尾追加后 `defs.footnotes` 的 end / ix 要跟整篇重扫一致。
    #[test]
    fn 脚注定义末尾追加后end不陈旧() {
        for (src, at_byte, tok) in [
            ("[^f]:m\n\"\n", 9usize, "]"),
            ("[^f]: a\nb\n", 10usize, "c"),
        ] {
            let mut e = Editor::new(src);
            let fresh0 = Editor::new(e.doc.text());
            let at = e.doc.byte_to_utf16(at_byte) as u32;
            let out = e.edit(at, at, tok);
            assert!(out.defs_changed, "{src:?}: 末尾追加脚注续行要重扫");
            assert_defs_and_index_match_fresh(&e, "R-11 追加");
            assert_eq!(
                e.defs.footnotes.len(),
                fresh0.defs.footnotes.len(),
                "脚注数量不该变"
            );
            let u = e.undo().unwrap();
            assert!(u.defs_changed, "{src:?}: 撤销末尾追加要重扫");
            assert_defs_and_index_match_fresh(&e, "R-11 撤销");
            e.redo().unwrap();
            assert_defs_and_index_match_fresh(&e, "R-11 重做");
        }
    }

    /// R-12：已撤销 / 已删掉的占位不能作为刮正文末尾 ZWSP 的依据；仍生效的占位要刮。
    #[test]
    fn 已撤销或删除的占位不刮正文末尾ZWSP() {
        // Enter → undo → scrub：占位只在 redo 栈里，正文 `x\u200b` 必须保留
        let mut e = Editor::new("x\u{200b}");
        e.edit(2, 2, "\n\n\u{200b}");
        assert_eq!(e.doc.text(), "x\u{200b}\n\n\u{200b}");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "x\u{200b}");
        assert!(!e.scrub_zwsp_placeholders(), "已撤销的占位不该刮正文 ZWSP");
        assert_eq!(e.doc.text(), "x\u{200b}", "正文 ZWSP 被删了");

        // 占位后 redo 回来仍生效 → 要刮（纯占位块规则）
        e.redo().unwrap();
        assert_eq!(e.doc.text(), "x\u{200b}\n\n\u{200b}");
        assert!(e.scrub_zwsp_placeholders());
        assert_eq!(e.doc.text(), "x\u{200b}\n\n");

        // Enter → 手动 Backspace 删掉占位与换行 → scrub：正文 ZWSP 保留
        let mut e = Editor::new("x\u{200b}");
        e.edit(2, 2, "\n\n\u{200b}");
        e.edit(4, 5, "");
        e.edit(3, 4, "");
        e.edit(2, 3, "");
        assert_eq!(e.doc.text(), "x\u{200b}");
        assert!(!e.scrub_zwsp_placeholders(), "已删掉的占位不该刮正文 ZWSP");
        assert_eq!(e.doc.text(), "x\u{200b}");

        // 未撤销的占位 + 占位前打字：仍要刮掉占位 ZWSP，正文 ZWSP 保留
        let mut e = Editor::new("x\u{200b}");
        e.edit(2, 2, "\n\n\u{200b}");
        assert_eq!(e.doc.text(), "x\u{200b}\n\n\u{200b}");
        e.edit(4, 4, "y"); // 占位前打字 → x\u200b\n\ny\u200b
        assert_eq!(e.doc.text(), "x\u{200b}\n\ny\u{200b}");
        assert!(e.scrub_zwsp_placeholders(), "仍生效的占位 ZWSP 要刮掉");
        assert_eq!(e.doc.text(), "x\u{200b}\n\ny");
        e.undo().unwrap();
        assert_eq!(e.doc.text(), "x\u{200b}\n\n");
    }

    /// R-12：两个纯占位块 / 中间纯占位块 / 正文 ZWSP 在非末块 + 多个占位不回归。
    #[test]
    fn 多个占位块与正文ZWSP共存仍正确刮() {
        // B：两个纯占位块
        let mut e = Editor::new("hello");
        e.edit(5, 5, "\n\n\u{200b}");
        e.edit(8, 8, "\n\n\u{200b}");
        assert_eq!(e.doc.text(), "hello\n\n\u{200b}\n\n\u{200b}");
        assert!(e.scrub_zwsp_placeholders());
        assert_eq!(e.doc.text(), "hello\n\n\n\n");
        assert_defs_and_index_match_fresh(&e, "R-12 B");
        while e.undo().is_some() {}
        assert_eq!(e.doc.text(), "hello");
        while e.redo().is_some() {}
        assert_eq!(e.doc.text(), "hello\n\n\n\n");

        // E：中间纯占位块
        let mut e = Editor::new("a\n\n\u{200b}\n\nb");
        assert!(e.scrub_zwsp_placeholders());
        assert_eq!(e.doc.text(), "a\n\n\n\nb");
        assert_defs_and_index_match_fresh(&e, "R-12 E");

        // F：正文 ZWSP 在末块 + 末块非纯占位（正文 ZWSP 不刮，纯占位块刮）
        let mut e = Editor::new("a\u{200b}");
        e.edit(2, 2, "\n\n\u{200b}\n\n\u{200b}");
        assert_eq!(e.doc.text(), "a\u{200b}\n\n\u{200b}\n\n\u{200b}");
        assert!(e.scrub_zwsp_placeholders());
        assert_eq!(e.doc.text(), "a\u{200b}\n\n\n\n");
        assert_defs_and_index_match_fresh(&e, "R-12 F");
        while e.undo().is_some() {}
        assert_eq!(e.doc.text(), "a\u{200b}");
        while e.redo().is_some() {}
        assert_eq!(e.doc.text(), "a\u{200b}\n\n\n\n");
    }

    /// F9 残留：空编辑 / 同文替换不压撤销帧、不清 redo、不重扫定义，光标按现状返回。
    #[test]
    fn 空编辑与同文编辑不压撤销帧() {
        let mut e = Editor::new("aaa\n\nbbb");
        let out = e.edit(6, 6, "");
        assert!(!e.can_undo(), "空 edit 不该压撤销帧");
        assert!(!e.can_redo());
        assert_eq!(e.doc.text(), "aaa\n\nbbb");
        assert_eq!(out.caret_block, 1);
        assert_eq!(out.caret_u16, 1);
        assert_eq!(out.caret_source, "bbb");
        assert_eq!(out.u16_delta, 0);
        assert!(!out.defs_changed);
        assert_eq!(out.html.len(), 1);
        assert!(out.html[0].contains("bbb"), "{:?}", out.html);

        // 同文替换（选区内文字 == 插入文字）
        let mut e = Editor::new("abc");
        let out = e.edit(0, 2, "ab");
        assert!(!e.can_undo(), "同文替换不该压撤销帧");
        assert_eq!(e.doc.text(), "abc");
        assert_eq!(out.caret_u16, 2);
        assert!(!out.defs_changed);

        // 空编辑不清 redo、不重扫定义
        let mut e = Editor::new("[^f]: 脚注\n\n正文[^f]\n");
        e.edit(0, 0, "x");
        e.undo().unwrap();
        assert!(e.can_redo());
        let out = e.edit(0, 0, "");
        assert!(e.can_redo(), "空 edit 不该清掉 redo");
        assert!(!e.can_undo());
        assert!(!out.defs_changed, "空 edit 不该因为落在定义里就重扫");
    }
}
