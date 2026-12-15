pub mod blocks;
pub mod defs;
pub mod edit;
pub mod highlight;
pub mod model;
pub mod render;

/// 增量定义表 vs 整篇重扫的差分 fuzz（只在测试里编译）。
#[cfg(test)]
mod edit_fuzz;

use comrak::Options;

/// comrak 的**唯一**配置来源：解析（建块索引）与渲染必须用同一份，
/// 否则块索引的 sourcepos 和最终 HTML 对不上。
///
/// 特性取舍（按本项目实测）：
/// - 表格 / 删除线 / 任务列表 / 自动链接：Typora 级必选。
/// - 数学公式：comrak 只负责**识别** `$...$`，渲染交给前端 KaTeX（M4.1）。
/// - 警告框（callout）：**打开** comrak 的 `alerts` 扩展（GitHub 风格 `> [!NOTE]`）。
///   comrak 内置这个扩展，自己写解析器是重复造轮子。
///   代价：`> [!NOTE]` 开头的引用块不再渲染成字面文本（这正是我们要的）。
/// - 脚注：**打开**（M3.1）。脚注是文档级结构，单块解析看不到定义 → 引用会退化成字面文本。
///   做法：渲染某块时把用到的定义**拼在块后面**一起解析（见 `doc/defs.rs`），
///   拼在后面 → 块的行列号不变 → 块内偏移一个都不用改。
/// - raw HTML：**渲染**（Typora 对齐，comrak 默认会替换成 `<!-- raw HTML omitted -->`）。
///   风险是恶意 .md 里的 `<script>` 会执行 → 靠 Tauri 的 CSP 禁掉 inline script 兜底
///   （见 tauri.conf.json 的 security.csp）。
pub fn options() -> Options<'static> {
    let mut o = Options::default();
    o.extension.table = true;
    o.extension.strikethrough = true;
    o.extension.tasklist = true;
    o.extension.autolink = true;
    o.extension.math_dollars = true;
    o.extension.math_dollars_block = true;
    o.extension.math_code = true;
    o.extension.alerts = true;
    o.extension.footnotes = true;
    // 文首 `---` 单独成块，阅读时可以收成一行。
    o.extension.front_matter_delimiter = Some("---".to_owned());
    o.render.r#unsafe = true;
    o
}

/// 一段文本的行首表 + 字节⇄UTF-16 换算。
///
/// 块的 DOM 上要挂的是**块内 UTF-16 偏移**（浏览器的原生单位），
/// 而 comrak 的 sourcepos 给的是**块内字节列**——两者差的就是那个
/// "4 个中文字差 8" 的坑（架构文档 16.2 节）。
///
/// 为什么不挂全局字节偏移：浏览器里 `Selection.start` / `Range` / `textarea.selectionStart`
/// 全是 UTF-16 code unit 索引。挂 UTF-16 之后，前端拿 `data-src` 就能直接
/// `source.slice(s, e)`，**零换算**；字节只在 Rust 侧内部流转（撤销栈存字节偏移）。
pub struct TextIndex {
    line_byte: Vec<usize>,
    line_u16: Vec<usize>,
}

impl TextIndex {
    pub fn new(s: &str) -> Self {
        let mut line_byte = vec![0usize];
        let mut line_u16 = vec![0usize];
        let mut b = 0usize;
        let mut u = 0usize;
        for part in s.split_inclusive('\n') {
            b += part.len();
            u += part.chars().map(char::len_utf16).sum::<usize>();
            if part.ends_with('\n') {
                line_byte.push(b);
                line_u16.push(u);
            }
        }
        Self { line_byte, line_u16 }
    }

    /// 第 `line` 行（1-based）的起始字节偏移。行号越界返回 `None`。
    pub fn line_byte(&self, line: usize) -> Option<usize> {
        self.line_byte.get(line.checked_sub(1)?).copied()
    }

    /// 包含该字节偏移的行号（1-based）。
    pub fn line_of_byte(&self, byte: usize) -> usize {
        self.line_byte.partition_point(|&x| x <= byte).max(1)
    }

    /// 行数（与 `s.split('\n').count()` 一致）。
    pub fn line_count(&self) -> usize {
        self.line_byte.len()
    }

    /// 该文本内的字节偏移 → UTF-16 偏移。
    ///
    /// 落在多字节字符内部的偏移会下调到该字符的起点（不能切开字符）。
    pub fn utf16_at(&self, s: &str, byte: usize) -> usize {
        let byte = model::floor_char_boundary(s, byte);
        let line = self.line_byte.partition_point(|&x| x <= byte).saturating_sub(1);
        let ls = self.line_byte[line];
        let lu = self.line_u16[line];
        lu + s[ls..byte].chars().map(char::len_utf16).sum::<usize>()
    }
}
