//! 增量维护 vs 整篇重算：**Rust 侧**差分 fuzz。
//!
//! 架构文档 3.11 记的那轮差分 fuzz 跑在 **JS 模型**上——模型是照 Rust 规则重写的，
//! 它验证"规则本身对不对"，验证不了"Rust 实现有没有照规则写"。这一层缺口由本文件补上：
//! 直接拿 Rust 实现跟**真相**对账。
//!
//! 对账三样，真相都是"整篇重算"：
//! 1. `Editor.defs`（增量维护的定义表） vs `DocDefs::scan(全文)`；
//! 2. `Editor.index`（增量维护的块索引） vs `BlockIndex::build(全文)`；
//! 3. 行首表（增量维护） vs 整篇重扫——但增量维护出错时会被"整表重建"自愈兜底，
//!    对账看不出来 → 额外盯 `table_rebuilt` 标志：**自愈一旦触发就是增量维护出错**。
//!
//! 只比**渲染真正用到的字段**：
//! - 脚注：`label` / `ix`（编号）/ `start`（脚注块自引用、跳转锚点靠它）；
//!   `end`（含续行）只参与 `refresh_defs` 的内部判重，不进渲染 → 不比。
//! - 链接定义：`label` / `start` / `end`（`suffix` 逐字取 `text[start..end]` 拼给 comrak）。
//!
//! 出错时把**现场**打进 panic 消息：种子 / 步号 / 编辑参数 / 文档全文 /
//! 三张表与真相的逐条差异 / `caret_u16` 那个减法的两个操作数 → 一次 CI 往返就能定位。
//!
//! 规模：CI 三个平台各跑一遍（`cargo test --lib`），别调太大。

use std::fmt::Write as _;
use std::panic::{catch_unwind, AssertUnwindSafe};

use comrak::nodes::{AstNode, NodeValue};
use comrak::{parse_document, Arena};

use super::blocks::{BlockIndex, BlockKind};
use super::defs::DocDefs;
use super::edit::Editor;
use super::model::Document;

/// 种子数 × 每种子步数（CI 三平台各跑一遍）。
///
/// 本机想加压就设 `MD_FUZZ_SEEDS` / `MD_FUZZ_STEPS`（release 下才跑得动大数，
/// 例如 1024 种子 × 200 步 ≈ 20 万次编辑）；CI 不设这两个变量，跑默认值。
const SEEDS: u64 = 32;
const STEPS: usize = 80;

/// 实际用的种子数（env 覆盖只在本地加压时用）。
fn seeds() -> u64 {
    std::env::var("MD_FUZZ_SEEDS")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|&n| n > 0)
        .unwrap_or(SEEDS)
}

/// 实际用的每种子步数。
fn steps() -> usize {
    std::env::var("MD_FUZZ_STEPS")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|&n| n > 0)
        .unwrap_or(STEPS)
}

/// 文档的"行素材"——覆盖定义、引用、空行、代码块、脚注续行。
const LINES: &[&str] = &[
    "段落文本。\n",
    "\n",
    "[a]: http://example.com/a\n",
    "[b]:\n",                          // 没有 URL → 是段落，不是定义
    "   [c]: http://example.com/c\n",  // 缩进 3 空格 → 是定义
    "    [d]: http://example.com/d\n", // 缩进 4 空格 → 代码块，不是定义
    "\t[e]: http://example.com/e\n",   // 制表符缩进 → 4 列 → 代码块，不是定义
    "  \t[f]: http://example.com/f\n", // 2 空格 + 制表符 → 4 列 → 代码块
    "[g]: <>\n",                       // 空目标 → 是定义（尖括号形式允许空）
    "[^f]: 脚注内容\n",
    "脚注续行。\n",
    "# 标题\n",             // 标题能打断脚注的段落 → 脚注块不能把它吞进去
    "- 列表项\n",           // 同上（列表也是能打断段落的块）
    "```rust\n代码\n```\n", // 围栏代码块（里面的行不是定义）
    "见[^f] 与 [a]。\n",
    "见[^g]（这个引用没有定义）。\n",
    "标题下面跟定义。\n[h]: http://example.com/h\n", // 定义跟在标题后 → 是定义
    "列表下面跟定义。\n[i]: http://example.com/i\n", // 定义跟在列表项后 → 只是段落续行
    "段落下面跟定义。\n[j]: http://example.com/j\n", // 定义跟在正文后 → 只是段落续行
    "段落下面跟脚注。\n[^k]: 脚注\n",                // 脚注定义能打断段落
    // —— 容器与其它块类型：窗口重索引最容易在这些块上判错边界 ——
    "> 引用\n",
    "> [l]: http://example.com/l\n", // 引用块里的定义（comrak 认，我们扫不扫得到？）
    "- 项目\n\n  [m]: http://example.com/m\n", // 列表项里的定义
    "  [n]: http://example.com/n\n", // 缩进 2 空格 → 仍是定义
    "[o]: http://example.com/o \"标题\"\n", // 带标题的定义
    "[p]: <http://example.com/p>\n", // 尖括号目标
    "    缩进代码\n",                // 缩进代码块（4 空格）
    "~~~\n代码\n~~~\n",              // 波浪线围栏
    "<div>\n",                       // HTML 块开始
    "</div>\n",                      // HTML 块结束
    "| a | b |\n| --- | --- |\n",    // 表格
    "标题\n===\n",                   // setext 标题
    "1. 有序项\n",
    "  - 嵌套项\n",
    "***\n", // 主题分隔线
    // —— R-05：脚注紧贴 `$$` 数学块 + 列表 + 后续定义 ——
    "[^f]: 内容\n$$\nx + y\n$$\n[a]: http://example.com/a\n\n正文 [a]\n",
    "[^ẞ]:\n$$\n2\n$$\n<!l>\n[p]:.\n\n正文 [p]\n",
    // —— R-08：多行定义续行由非法变合法（目标含空格 / 标题缺引号） ——
    "[doc]:\n  https://exa mple.com\n\n正文 [doc]\n",
    "[doc]:\n  https://example.com\n  'title\n\n正文 [doc]\n",
    "[doc]:\n  https://example.com\n\n正文 [doc]\n",
    // —— R-09：callout 标记变化（Alert ↔ Quote） ——
    ">[!NOTE]\n[\n>[l]: http://example.com/l\n\n正文 [l]\n",
    // —— R-10：容器行引入围栏 `>~~~` → 后面的 `>[l]:` 成真定义 ——
    ">]\nl\n>[l]: http://example.com/l\n\n正文 [l]\n",
    ">~~~\n>[a]: http://example.com/a\n>~~~\n\n正文 [a]\n",
    // —— R-11：脚注定义末尾追加续行 ——
    "[^f]:m\n\"\n",
    // —— R-13：脚注定义自引用 ——
    "正文[^a]\n\n[^a]: 内容里引用自己[^a]\n",
];

/// 插入用的碎片——覆盖能把定义/引用**拆开**的最小改动。
const TOKENS: &[&str] = &[
    "x",
    "中",
    "😀", // 代理对：UTF-16 偏移会落在中间
    "\n",
    "\n\n",
    " ",
    "[",
    "^",
    "]",
    ":",
    "[^g]",
    "[g]:",
    "[g]: http://x",
    "见[^f]",
    "]。",
    // —— 能把相邻行**并进/拆出**一个块的最小碎片 ——
    ">",
    "- ",
    "```",
    "~~~",
    "<div>",
    "|",
    "\t",
    "    ",
    "[^f]: ",
    "[a]: ",
    "*",
    // —— R-05/R-08/R-09/R-10/R-11 的最小改动碎片 ——
    "1. ",
    "$$",
    "\n$$",
    "ps://ex",
    "'",
    "!NOTE",
    "[!NOTE]",
    "[!XOTE]",
    "https://example.com",
];

/// 种子随机数（xorshift64）——为一个 PRNG 引依赖不划算。
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    /// `[0, n)` 里的随机数。
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

type DefSig = (
    Vec<(String, u32, usize, usize)>,
    Vec<(String, usize, usize)>,
);

/// 定义表的"可比签名"。
///
/// 脚注 `end` 也进签名：渲染不用它，但 `refresh_defs` 的 overlap / 末尾追加判断
/// 靠它；R-11 就是 end 陈旧（8 vs 10）而别的字段都对。
fn sig(defs: &DocDefs) -> DefSig {
    (
        defs.footnotes
            .iter()
            .map(|d| (d.label.clone(), d.ix, d.start, d.end))
            .collect(),
        defs.refs
            .iter()
            .map(|d| (d.label.clone(), d.start, d.end))
            .collect(),
    )
}

/// 渲染真正依赖的部分：脚注的 (标签, 编号) + 链接的 (标签, 定义原文)。
///
/// 纯偏移平移不影响渲染 → 不算"变了"（`defs_changed` 本来就不该为它置位）。
fn render_sig(defs: &DocDefs, text: &str) -> Vec<String> {
    let mut v: Vec<String> = defs
        .footnotes
        .iter()
        .map(|d| format!("fn {}#{}", d.label, d.ix))
        .collect();
    v.extend(
        defs.refs
            .iter()
            .map(|d| format!("ref {}@{}", d.label, &text[d.start..d.end])),
    );
    v
}

/// 块索引的可比签名（`Block` 没实现 `PartialEq`，自己拼一个）。
fn index_sig(idx: &BlockIndex) -> Vec<(BlockKind, usize, usize, usize, usize)> {
    idx.blocks
        .iter()
        .map(|b| (b.kind, b.start_line, b.end_line, b.start_byte, b.end_byte))
        .collect()
}

/// 上一次 panic 的原始信息（消息 + 位置）。
/// 全局一份就够：hook 只在闭包跑的那一小会儿里换上，平时不碰它。
static LAST_PANIC: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

/// 跑一个可能 panic 的闭包，把 panic 的**原始信息**（消息 + 位置）留下来。
///
/// 自定义 hook 是全局的 → 只在闭包跑的那一小会儿里换上，其余时间用回默认的。
fn catch_msg<T, F: FnOnce() -> T>(f: F) -> Result<T, String> {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(|info| {
        let payload = info.payload();
        let msg = if let Some(s) = payload.downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = payload.downcast_ref::<String>() {
            s.clone()
        } else {
            "（非字符串 panic）".to_string()
        };
        let loc = info
            .location()
            .map(|l| format!(" at {}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_default();
        *LAST_PANIC.lock().unwrap_or_else(|e| e.into_inner()) = format!("{msg}{loc}");
    }));
    let r = catch_unwind(AssertUnwindSafe(f));
    std::panic::set_hook(prev);
    r.map_err(|_| LAST_PANIC.lock().unwrap_or_else(|e| e.into_inner()).clone())
}

/// 出问题时把现场拼成一段文本。
///
/// 重点是 `caret_u16` 那个减法：`byte_to_utf16(caret_byte) - byte_to_utf16(块起点)`。
/// 下溢 = 前者 < 后者 = 光标落在了**块起点之前** = 块索引跟文档对不上。
fn diagnose(
    e: &Editor,
    before: &str,
    s: u32,
    en: u32,
    tok: &str,
    seed: u64,
    step: usize,
) -> String {
    let mut o = String::new();
    let text = e.doc.text();
    let _ = writeln!(
        o,
        "seed={seed} step={step} 编辑: utf16[{s}..{en}) 插入 {tok:?}"
    );
    let _ = writeln!(o, "编辑前文档: {before:?}");
    let _ = writeln!(o, "编辑后文档: {text:?}");
    let _ = writeln!(
        o,
        "窗口现场: {}",
        super::edit::WIN_DBG.with(|d| d.borrow().clone())
    );

    // ---- caret 那个减法的两个操作数 ----
    let old = Document::new(before);
    let caret_byte = old.utf16_to_byte(s as usize) + tok.len();
    let caret_u16 = e.doc.byte_to_utf16(caret_byte);
    let bi = e
        .index
        .blocks
        .partition_point(|b| b.start_byte <= caret_byte)
        .saturating_sub(1);
    let blk = e.index.blocks.get(bi);
    let _ = writeln!(o, "caret_byte={caret_byte} 落在块 #{bi}: {blk:?}");
    if let Some(b) = blk {
        let bu = e.doc.byte_to_utf16(b.start_byte);
        let _ = writeln!(
            o,
            "caret_u16 减法: byte_to_utf16({caret_byte})={caret_u16} - byte_to_utf16({})={bu} → {}",
            b.start_byte,
            if caret_u16 < bu { "下溢！" } else { "ok" }
        );
    }

    // ---- 块索引 vs 整篇重建 ----
    let fresh = BlockIndex::build(&e.doc);
    let _ = writeln!(
        o,
        "块数: 增量 {} / 重建 {}",
        e.index.blocks.len(),
        fresh.blocks.len()
    );
    for (i, (a, b)) in index_sig(&e.index)
        .iter()
        .zip(index_sig(&fresh).iter())
        .enumerate()
    {
        if a != b {
            let _ = writeln!(o, "块 #{i} 不一致: 增量 {a:?} / 重建 {b:?}");
        }
    }

    // ---- 行首表 vs 整篇重建 ----
    let d = Document::new(text);
    let _ = writeln!(
        o,
        "行数: 增量 {} / 重建 {}（自愈触发: {}）",
        e.doc.line_count(),
        d.line_count(),
        e.doc.table_rebuilt
    );
    for i in 1..=e.doc.line_count().max(d.line_count()) {
        let a = if i <= e.doc.line_count() {
            Some((e.doc.line_start_byte(i), e.doc.line_start_utf16(i)))
        } else {
            None
        };
        let b = if i <= d.line_count() {
            Some((d.line_start_byte(i), d.line_start_utf16(i)))
        } else {
            None
        };
        if a != b {
            let _ = writeln!(o, "行 {i} 不一致: 增量 {a:?} / 重建 {b:?}");
        }
    }

    // ---- 定义表 vs 整篇重扫 ----
    let _ = writeln!(
        o,
        "定义: 增量 {:?} / 重建 {:?}",
        sig(&e.defs),
        sig(&DocDefs::scan(text))
    );
    o
}

fn gen_doc(rng: &mut Rng) -> String {
    let n = 4 + rng.below(24);
    let mut s = String::new();
    for _ in 0..n {
        s.push_str(LINES[rng.below(LINES.len())]);
    }
    s
}

/// 随机编辑：起点 / 终点（UTF-16）/ 插入内容。
fn gen_edit(rng: &mut Rng, len16: usize) -> (u32, u32, &'static str) {
    let s = rng.below(len16 + 1) as u32;
    let e = (s + rng.below(5) as u32).min(len16 as u32);
    let tok = TOKENS[rng.below(TOKENS.len())];
    (s, e, tok)
}

/// 增量维护的三张表必须始终等于整篇重算的结果。
#[test]
fn 增量维护与整篇重算始终一致() {
    let mut 变了 = 0usize;
    let mut 重扫了 = 0usize;
    for seed in 1..=seeds() {
        let mut rng = Rng::new(seed);
        let doc = gen_doc(&mut rng);
        let mut e = Editor::new(&doc);
        for step in 0..steps() {
            let old_text = e.doc.text().to_string();
            let old_truth = DocDefs::scan(&old_text);
            let len16 = old_text.chars().map(char::len_utf16).sum::<usize>();
            let (s, en, tok) = gen_edit(&mut rng, len16);

            let out = match catch_msg(|| e.edit(s, en, tok)) {
                Ok(o) => o,
                Err(msg) => panic!(
                    "编辑里 panic: {msg}\n{}",
                    diagnose(&e, &old_text, s, en, tok, seed, step)
                ),
            };

            // 0. 块索引必须是一个**划分**：按 start_byte 升序、互不重叠。
            //    `blocks_around` 靠这个前提挑块；一旦重叠 → 挑错块 →
            //    窗口重索引把索引写坏 → `caret_u16` 减法下溢 → 编辑崩。
            for w in e.index.blocks.windows(2) {
                assert!(
                    w[0].end_byte <= w[1].start_byte,
                    "seed={seed} step={step} 块区间重叠: {:?} 与 {:?}\n{}",
                    w[0],
                    w[1],
                    diagnose(&e, &old_text, s, en, tok, seed, step)
                );
            }

            // 1. 块索引 = 整篇重建
            let fresh = BlockIndex::build(&e.doc);
            assert_eq!(
                index_sig(&e.index),
                index_sig(&fresh),
                "seed={seed} step={step} 块索引跟整篇重建对不上\n{}",
                diagnose(&e, &old_text, s, en, tok, seed, step)
            );

            // 2. 定义表 = 整篇重扫
            let new_truth = DocDefs::scan(e.doc.text());
            let got = sig(&e.defs);
            let want = sig(&new_truth);
            assert_eq!(
                got,
                want,
                "seed={seed} step={step}\n编辑: {s}..{en} 插入 {tok:?}\n{}",
                diagnose(&e, &old_text, s, en, tok, seed, step)
            );
            if render_sig(&old_truth, &old_text) != render_sig(&new_truth, e.doc.text()) {
                变了 += 1;
                assert!(
                    out.defs_changed,
                    "seed={seed} step={step}: 定义渲染结果变了却没报 defs_changed\n文档:\n{}",
                    e.doc.text()
                );
            }
            if out.defs_changed {
                重扫了 += 1;
            }

            // 3. 行首表：增量维护出错时会被"整表重建"自愈兜底，对账看不出来
            //    → 直接盯自愈标志：它一触发就说明增量维护有 bug（release 里就中招了）。
            assert!(
                !e.doc.table_rebuilt,
                "seed={seed} step={step} 行首表增量维护出错，靠整表重建兜底\n{}",
                diagnose(&e, &old_text, s, en, tok, seed, step)
            );

            // 撤销 / 重做走的是同一条刷新路径，也要对得上。
            if step % 5 == 4 {
                if let Err(msg) = catch_msg(|| e.undo().expect("应能撤销")) {
                    panic!(
                        "撤销里 panic: {msg}\n{}",
                        diagnose(&e, &old_text, s, en, tok, seed, step)
                    );
                }
                let truth = DocDefs::scan(e.doc.text());
                assert_eq!(
                    sig(&e.defs),
                    sig(&truth),
                    "seed={seed} step={step} 撤销后对不上\n文档:\n{}",
                    e.doc.text()
                );
                assert_eq!(
                    index_sig(&e.index),
                    index_sig(&BlockIndex::build(&e.doc)),
                    "seed={seed} step={step} 撤销后块索引跟整篇重建对不上\n{}",
                    diagnose(&e, &old_text, s, en, tok, seed, step)
                );
                if let Err(msg) = catch_msg(|| e.redo().expect("应能重做")) {
                    panic!(
                        "重做里 panic: {msg}\n{}",
                        diagnose(&e, &old_text, s, en, tok, seed, step)
                    );
                }
                let truth = DocDefs::scan(e.doc.text());
                assert_eq!(
                    sig(&e.defs),
                    sig(&truth),
                    "seed={seed} step={step} 重做后对不上\n文档:\n{}",
                    e.doc.text()
                );
                assert_eq!(
                    index_sig(&e.index),
                    index_sig(&BlockIndex::build(&e.doc)),
                    "seed={seed} step={step} 重做后块索引跟整篇重建对不上\n{}",
                    diagnose(&e, &old_text, s, en, tok, seed, step)
                );
            }
        }
    }
    assert!(变了 > 0, "fuzz 没碰到「定义渲染结果变了」的场景");
    assert!(重扫了 > 0, "fuzz 没碰到「触发整篇重扫」的场景");
}

/// comrak 当预言机：定义行口径必须跟它**完全一致**。
///
/// fuzz 验的是"增量维护 == 整篇重建"，两边用的是**同一套扫描器**
/// → 扫描器自己认错了定义行，fuzz 验不出来。这一层由本测试兜住：
///
/// 1. **漏认**：comrak 吃掉（不产生任何顶层块）的行 = 它认定的顶层定义行
///    → 我们必须也认成定义（否则这行在视图里既看不见、也改不了）；
/// 2. **误认**：我们认成定义的行 → 单独把这一行交给 comrak
///    （"这行 + 一个引用它的段落" → 引用变成链接了吗）→ 它必须真的当定义。
#[test]
fn 定义行口径与comrak一致() {
    for (name, text) in 预言机语料() {
        let lines: Vec<&str> = text.split('\n').collect();
        let covered = comrak_盖住的行(text);
        let para_tail = comrak_段落后半截(text);

        // 我们认成定义的那些行（脚注单列：它能打断段落，规则不同）。
        let idx = super::TextIndex::new(text);
        let mut ours: Vec<Option<&str>> = vec![None; lines.len()];
        let mut ours_fn: Vec<bool> = vec![false; lines.len()];
        for d in super::defs::scan_def_lines(text) {
            let l = idx.line_of_byte(d.start);
            if l == 0 || l > ours.len() {
                continue;
            }
            if d.is_footnote {
                ours_fn[l - 1] = true;
            } else {
                ours[l - 1] = Some(d.label);
            }
        }

        let mut bad: Vec<String> = Vec::new();
        for (i, &line) in lines.iter().enumerate() {
            if line.trim().is_empty() {
                continue;
            }
            // 1. 漏认：comrak 吃掉这一行 → 它是顶层定义 → 我们必须认。
            if !covered[i] && ours[i].is_none() && !ours_fn[i] {
                bad.push(format!(
                    "第 {} 行 comrak 当成顶层定义（它被吃掉了），我们没认：{:?}",
                    i + 1,
                    line
                ));
            }
            // 2. 误认：我们认成定义 → comrak 也得认。
            if let Some(label) = ours[i] {
                // 2a. **上下文**里这一行是段落的后半截 → 链接定义不能打断段落
                //     → 它不是定义 → 我们认错了（单看这一行看不出来）。
                if let Some(para_start) = para_tail[i] {
                    bad.push(format!(
                        "第 {} 行我们认成定义，但它是段落的后半截（段落从第 {} 行开始）：{:?}",
                        i + 1,
                        para_start,
                        line
                    ));
                }
                if !comrak_认这行是定义(line, label) {
                    bad.push(format!(
                        "第 {} 行我们认成定义，comrak 不认：{:?}",
                        i + 1,
                        line
                    ));
                }
            }
        }
        assert!(
            bad.is_empty(),
            "语料「{name}」的定义行口径与 comrak 不一致：\n{}",
            bad.join("\n")
        );
    }
}

/// comrak 的**顶层块**盖住了哪些行。
///
/// 链接引用定义被 comrak **吃掉**（不产生节点）→ 它不属于任何块；
/// 脚注定义在 `leave_footnote_definitions` 下是块 → 被盖住。
/// → 没被盖住的非空行 = comrak 认定的**顶层定义行**。
fn comrak_盖住的行(text: &str) -> Vec<bool> {
    let arena = Arena::new();
    let mut opts = super::options();
    opts.parse.leave_footnote_definitions = true;
    let root = parse_document(&arena, text, &opts);
    let mut covered = vec![false; text.split('\n').count()];
    for c in root.children() {
        let sp = c.data.borrow().sourcepos;
        for l in sp.start.line..=sp.end.line {
            if l >= 1 && l <= covered.len() {
                covered[l - 1] = true;
            }
        }
    }
    covered
}

/// 每一行是不是某个 comrak **段落的后半截**（段落的起始行在它前面）。
///
/// 链接引用定义只能在**段落开头**成立 → 它落在段落中间就不是定义。
/// 单看这一行看不出来（`[a]: http://x` 单独问 comrak 当然是定义）
/// → 必须看**上下文**（CI 上真炸过：我们把段落里的定义行认成了定义）。
fn comrak_段落后半截(text: &str) -> Vec<Option<usize>> {
    let arena = Arena::new();
    let mut opts = super::options();
    opts.parse.leave_footnote_definitions = true;
    let root = parse_document(&arena, text, &opts);
    let mut out: Vec<Option<usize>> = vec![None; text.split('\n').count()];
    for c in root.children() {
        let ast = c.data.borrow();
        if !matches!(ast.value, NodeValue::Paragraph) {
            continue;
        }
        let sp = ast.sourcepos;
        for l in (sp.start.line + 1)..=sp.end.line {
            if l >= 1 && l <= out.len() {
                out[l - 1] = Some(sp.start.line);
            }
        }
    }
    out
}

/// 这一行单独拿去问 comrak："你把它当链接引用定义吗？"
///
/// 做法：这一行 + 一个引用它的段落 → 引用变成链接了吗？
///
/// **必须关掉 autolink**：开着它，探针里的裸 URL 自己就会变成链接
/// （`[a]: http://x` 没被认成定义时，"http://x" 仍会被自动链接）
/// → 探针会把"没认成定义"误报成"认成了"。
fn comrak_认这行是定义(line: &str, label: &str) -> bool {
    let probe = format!("{}\n\n[{}]\n", line.trim_end_matches(['\r', '\n']), label);
    let arena = Arena::new();
    let mut opts = super::options();
    opts.extension.autolink = false;
    let root = parse_document(&arena, &probe, &opts);
    有链接(root)
}

/// AST 里有没有链接节点。
fn 有链接<'a>(node: &'a AstNode<'a>) -> bool {
    for c in node.children() {
        let is_link = {
            let ast = c.data.borrow();
            matches!(ast.value, NodeValue::Link(_))
        };
        if is_link || 有链接(c) {
            return true;
        }
    }
    false
}

/// 预言机语料：每一条都是一份**完整文档**（对账要在整篇上做）。
///
/// 覆盖我们跟 comrak 最容易分歧的摆法：缩进（空格 / 制表符）、定义跟在
/// 什么行后面（空行 / 标题 / 围栏 / 列表 / 引用 / 段落）、容器里的定义、
/// 脚注（能打断段落）、空目标、带标题的目标。
fn 预言机语料() -> Vec<(&'static str, &'static str)> {
    vec![
        ("普通定义", "正文\n\n[a]: http://example.com/a\n\n正文二\n"),
        ("定义带标题", "[a]: http://example.com/a \"标题\"\n\n正文\n"),
        ("缩进 1 空格", " [a]: http://example.com/a\n\n正文\n"),
        ("缩进 3 空格", "   [a]: http://example.com/a\n\n正文\n"),
        (
            "缩进 4 空格是代码块",
            "    [a]: http://example.com/a\n\n正文\n",
        ),
        (
            "制表符缩进是代码块",
            "\t[a]: http://example.com/a\n\n正文\n",
        ),
        (
            "空格加制表符是代码块",
            "  \t[a]: http://example.com/a\n\n正文\n",
        ),
        ("空目标", "[a]: <>\n\n正文\n"),
        ("目标里有空白", "[a]: http://example.com/ a b\n\n正文\n"),
        ("标签为空", "[]: http://example.com/a\n\n正文\n"),
        ("标签里有空格", "[a b]: http://example.com/a\n\n正文\n"),
        ("目标带括号", "[a]: http://example.com/a(b)c\n\n正文\n"),
        ("目标带转义空格", "[a]: http://example.com/a\\ b\n\n正文\n"),
        ("定义不能打断段落", "正文\n[a]: http://example.com/a\n"),
        ("定义跟在空行后", "正文\n\n[a]: http://example.com/a\n"),
        ("定义跟在标题后", "# 标题\n\n[a]: http://example.com/a\n"),
        ("定义紧跟标题", "# 标题\n[a]: http://example.com/a\n"),
        (
            "定义紧跟围栏",
            "```\ncode\n```\n[a]: http://example.com/a\n",
        ),
        ("定义紧跟列表项", "- 项目\n[a]: http://example.com/a\n"),
        ("定义紧跟引用", "> 引用\n[a]: http://example.com/a\n"),
        ("列表项里的定义", "- 项目\n\n  [a]: http://example.com/a\n"),
        ("引用块里的定义", "> [a]: http://example.com/a\n"),
        ("代码块里的定义", "```\n[a]: http://example.com/a\n```\n"),
        ("脚注定义", "[^f]: 脚注\n\n正文见[^f]\n"),
        ("脚注能打断段落", "正文段落\n[^f]: 脚注\n\n正文见[^f]\n"),
        (
            "脚注后面跟链接定义",
            "[^f]: 脚注\n[a]: http://example.com/a\n\n正文\n",
        ),
        (
            "两个相邻脚注定义",
            "[^f]: 脚注一\n[^g]: 脚注二\n\n正文见[^f][^g]\n",
        ),
        ("脚注缩进续行", "[^f]: 脚注\n    续行\n\n正文见[^f]\n"),
        (
            "段落的缩进续行后面跟定义",
            "正文\n    续行\n[a]: http://example.com/a\n\n正文二\n",
        ),
        (
            "缩进续行后面跟脚注定义",
            "正文\n    续行\n[^f]: 脚注\n\n正文二\n",
        ),
        // HTML 块里的围栏记号是普通文字，不能把后面的定义吞掉。
        (
            "HTML块里的围栏不生效",
            "<div>\n```\n代码\n`\n\n[a]: http://example.com/a\n\n正文\n",
        ),
        (
            "HTML注释一行闭合",
            "<!-- x -->\n[a]: http://example.com/a\n\n正文\n",
        ),
    ]
}
