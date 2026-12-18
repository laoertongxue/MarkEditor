# MarkEditor Rust 文档内核深挖审查（2026-12-18，只读）

- 基线：`main` @ `27794db`；**仓库工作树未改**（`git status --porcelain` 为空）；未 commit/push、未动 web/。
- 方法：把 `src-tauri/src/doc`（+ `app/outline.rs`）原样复制到 `/tmp/audit-core/replica`，独立 Cargo 工程（comrak =1.1.0 / syntect 5.3 / serde），用 `CARGO_TARGET_DIR=/tmp/audit-core/target` 构建；不改原树 target。
- 复现命令（全部在 `/tmp/audit-core/replica`）：
  `export PATH="$HOME/.rustup/toolchains/stable-aarch64-apple-darwin/bin:$PATH" CARGO_TARGET_DIR=/tmp/audit-core/target`
  - `cargo test --lib`：**133 passed**（基线）
  - `cargo test --test audit -- --nocapture`（CR/BOM/scrub/rebuild）
  - `cargo test --test audit2 -- --nocapture`（CR 编辑、BOM、scrub 历史）
  - `cargo test --test audit3 -- --nocapture`（CRLF data-src、outline、CR 最小集）
  - `cargo test --test audit4 -- --nocapture`（多行定义/脚注标签/公式/引用定义）
  - `cargo test --test audit5 -- --nocapture`（HTML 结束标记导致 defs 陈旧、非 ASCII 脚注、outline、CRLF）
  - `cargo test --test audit6 -- --nocapture`（缩进围栏 meta、BOM+FM、outline）
  - `cargo test --test audit7 -- --nocapture`（front matter 定义污染、行尾空格、setext 迁移）
  - `cargo test --test cr_probe -- --nocapture`（CR 打开/编辑/撤销 panic 路径）
  - `cargo test --test eol_probe -- --nocapture`（normalize_eol）、`empty_probe`（0 块 EditOut JSON）
  - `cargo test --release --test bench -- --nocapture`（重建渲染 HTML 代价）、`--test fuzz2 -- --nocapture`（差分 fuzz）、`--test coverage -- --nocapture`（覆盖 oracle）、`--test hl_fuzz`（高亮文本逐字）
  - 日志：`/tmp/audit-core/{bench,fuzz2b,fuzz2c,coverage}.log`

> 结论：旧 81 条是前端/UI/数据平台为主；Rust `doc/` 仍有 **2 个 P0**、若干 P1/P2。以下只列新发现（未在 `docs/audit/2026-12-16/` 或 `docs/问题清单.md` 出现过；个别代码注释承认的近似，如多行定义“保守不收”，实际后果比注释严重，已注明）。

---

## P0（阻断/崩溃）

### [CORE-01] 文档被删空 / 先输入空白后，所见即所得永久无法再输入（输入被静默丢弃）
- 严重度：**P0**（核心编辑死锁；新建文档/删光正文都命中）｜置信度：**实测 Rust + 前端静态链路**（未跑 GUI）
- 位置：
  - `src-tauri/src/doc/edit.rs:845-864`（`out()`：`n == 0` 时 `caret_block=0, caret_u16=0, caret_source=""`），`edit.rs:870`（`full` 判定）
  - `web/src/main.ts:3100-3116`（`commitInput`：`!whole` 时 `const meta = blockMeta(tab, block); if (!meta) return` → 静默丢弃）
  - `web/src/main.ts:3187-3226`（`applyEdit`：无条件 `wholeDoc = false`，`out.full` 只 `v.setBlocks(out.meta)`，不重进空编辑态）；`main.ts:3076` `beginEmptyEdit`
- 实测 EditOut（`tests/empty_probe.rs`）：
  - 空文档输入一个空格：`{"block_count":0,"caret_block":0,"caret_u16":0,"caret_source":"","u16_delta":1,"win_from":0,"win_old_len":0,"win_new_len":0,"full":true,"meta":[],"html":[]}`
  - 单字符文档退格删光 `"a"` → `edit(0,1,"")`：`{"block_count":0,"caret_block":0,"caret_source":"","u16_delta":-1,"win_from":0,"win_old_len":1,"win_new_len":0,"full":false,"meta":[],"html":[]}`
  - `"hello"` 全选删光/替换成空格：同上 `block_count:0, caret_source:""`
- 前端链路（静态可核）：
  1. 新建（`beginEmptyEdit`：`wholeDoc=true, activeBlock=-1`）后第一键是空格/全角空格，`onInput` 调 `commitInput(whole=true)`；Rust 返回 0 块、`full=true`、`caret_source=""`。
  2. `applyEdit` 设 `wholeDoc=false`、`v.setBlocks([])`、`activeBlock=out.caret_block(0)`、`activeRaw=""`，并 `writeBack("")`；已输入的空格从代理 textarea 消失（Rust 里仍留着）。
  3. 下一键：`whole=false, block=0`；`blockMeta(tab,0)` 查 `v.metaAt(0)` 为 `undefined` → `commitInput` 在 invoke 前 `return`。之后每键同样，仅堆在不可见 textarea；渲染层无字、光标不显示。
  - 同样：任意文档 Backspace/Delete 删掉最后一个字符（1 字符文档，或把唯一段落删空/全选删除）后，`full=false` 分支 `v.spliceBlocks(0,1,[])` + `wholeDoc=false` → 再打字全部丢弃；⌘Z 撤销把文档弄回 0 块也进入同一状态。
- 期望：空块文档继续以「全文模式」编辑（`wholeDoc=true, activeBlock=-1`，代理框持有全篇文本，下一个 diff 走 `start=0` 全文替换）；或 Rust 在 `n==0` 时返回 `full=true` + `caret_source=全文` + `caret_u16=全文长度` 并前端特殊处理。最小修：`applyEdit` 在 `out.block_count === 0` 时重设空编辑态（不要 `wholeDoc=false`/`activeBlock=0`），并让 `commitInput` 把 `whole` 判定为 `whole || v.metaCount()===0`；回归点：新文档首键空格、全选删除、删到空段、撤销到 0 块。
- 备注：Rust 对 `n==0` 的 `full` 用 `old_len==n` 判断，导致「空文档输入空白」`full=true` 而「删光」`full=false`，两条分支都坏。

### [CORE-02] 文档含孤立 `\r`（CR-only 或 LF 文件里一个裸 CR）→ 打开/渲染/编辑 Rust panic；CR-only 文件整篇重复、块重叠
- 严重度：**P0**（打开即 panic；CR-only 文件显示全篇 N 份）｜置信度：**实测**（`cr_probe`、`audit2`、`audit3`）
- 位置：`src-tauri/src/doc/model.rs:297-311` `split_lines` 只按 `\n`；`src-tauri/src/doc/mod.rs:60-75` `TextIndex::new` 只 `split_inclusive('\n')`；`edit.rs:291` `crlf = text.contains("\r\n")`；`edit.rs:303-310` `normalize_eol` 在 `!crlf` 时原样返回；`edit.rs:1085` `struct_changed` 只看 `\n`；`blocks.rs:163-170/230-237` `sp_bytes` 用 comrak 行号查 `Document` 行首表。
- 根因：comrak 把 `\r`、`\r\n`、`\n` 都当行结束；`Document`/`TextIndex` 只认 `\n` → 行号错位 → `line_byte(line)` 拿到错行行首（或 None 回退 `(0, len)` / 错算 end column 超界）→ 块区间越界/重叠。
- 最小复现（`tests/cr_probe.rs`、`audit3`）：
  - `Editor::new("a\nb\rc\n")`（6 字节）→ block `(Paragraph, 0, 7, L1..L3)`；`meta_all()` / `blocks_html()` **panic** `end byte index 7 is out of bounds for string of length 6`（`blocks.rs:77`）。
  - `"hello\rworld\n"` → block 0..17，len 12 → panic；`"a\rb\n"` → 0..5，len 4 → panic；`"a\nb\rc\n\nd\n"` → block (0,7) 与 (9,10)，len 9 → panic；`"one\ntwo\rthree\n\n# head\n\nbody\n"` → `meta_all` panic（len 28, end 32）。**`lib.rs:155-166 open_document` 调 `DocSession::open(...).meta()` → `Editor::meta_all()`（`app/files.rs:92-99`）→ 打开文件即 panic**；`get_blocks_html` 同样。
  - CR-only：`Editor::new("alpha\rbeta\r\r# heading\r\r[c]: http://x\r")`（37 字节）：`blocks = [Paragraph 0..37 L1..2, Heading 0..37 L4..4]`——**两个块完全重叠且都是整篇**；`defs=[]`（`[c]:` 定义漏）；`blocks_html(0,2)` 两段都是整篇 `<p data-sourcepos=...>…<h1>…`，**`data-sourcepos` 未重写为 `data-src`**（前端 `[data-src]` 全找不到）→ 正文整篇显示两遍、光标/点击映射失效、不能正确编辑。
  - 在 LF 文档里 `edit` 插入裸 `\r`（`Editor::new("hello\nworld\n").edit(5,5,"a\rb")`）→ `out()` 调 `meta_of` 时 panic `end byte index 20 ... length 15`；`doc.replace` 已发生但 `undo.push` 未执行（`edit.rs:320-325`）→ 编辑器状态与撤销栈不一致，随后 `undo()` 也 panic。
- 修复：行模型统一按 `\r\n|\r|\n` 切行（`Document::split_lines`/`replace` 的 `merged` 计数、`TextIndex::new`、`line_start_of`/`line_end_of`/`edited_region`/`scan_def_lines`、`comrak` 列映射都需按 CR 处理）；或至少在 `DocSession::open`/`Editor::new` 检测到 CR 时显式规范化/拒绝并记录；`normalize_eol` 应无条件把插入文本里的 `\r\n`/`\r` 归一（避免二次伤害）。回归：`"a\nb\rc\n"` 打开/meta/html/edit/undo、纯 CR 文档块不重叠、`\r` 与多字节字符相邻。
- 附带：BOM 本身没问题（`\u{feff}# 标题` / `\u{feff}---` 均正确，comrak 吃 BOM；仅「文件只有 BOM」时无块、打字插在 BOM 前：`"hello\u{feff}"`，P3）。

---

## P1

### [CORE-03] `EditOut.full` 判定漏掉「整篇重建且块数变化」→ 回车/删空行/撤销在长文里逐块渲染全部 HTML（44k 块 2.47 MB：183–193 ms + 5.3 MB IPC）
- 严重度：**P1**（长文每按一次 Enter / 合并段落 / 撤销都触发；违背代码注释设计）｜置信度：**实测（release）**
- 位置：`src-tauri/src/doc/edit.rs:870`：`let full = win_from == 0 && win_old_len == n && win_new_len == n;`（`n` 是重建后块数）；调用处 `edit.rs:496-505`（`rebuild_all` 时 `(0, old_len, new_len)`）。块数一变 `old_len != n` → `full=false` → `out()` 在 `edit.rs:871-877` 为全部新块 `render_block`。前端 `web/src/main.ts:3223-3226` 在 `full` 时只 `setBlocks(meta)`；`full=false` 则 `spliceBlocks` + `patchBlocks(0, 全部 html)`。
- 实测（`tests/bench.rs`，release，`/tmp/audit-core/bench.log`）：
  - 44,000 块 / 2,474,670 字节：普通单字符编辑 **0.37 ms, full=false, html=3**；在段落中插入 `"\n\nnew paragraph"`（块数 44000→44001）**183.4 ms, full=false, html_count=44001, html_bytes=5,311,708**；撤销 185.9 ms；删标题后空行合并（44000→43999）192.7 ms；`BlockIndex::build` 单独 36.6 ms。
  - 12,000 块 / 663 KB：Enter 48.0 ms / 1.44 MB；4,000 块 16–23 ms；而 `delete newline` 在旧情形偶尔 `full=true` 时只有 ~10–20 ms。
  - 空文档粘贴大文档：`old_len=0, new_len=N` → 同样 `full=false`，粘贴 44k 块会全量渲染。
- 影响：长文回车/删除空行/撤销/粘贴多行出现 0.2–1 s 级卡顿 + 5 MB 级 IPC/JSON 往返（前端还会整表 splice 44k meta）；「按块渲染」的性能承诺在这条路径失效。
- 最小修复：`apply()` 里记下 `rebuild_all`（或重建前的 `old_len`），`out()` 直接用 `full = rebuild_all || (win_from==0 && win_old_len==old_len_before && win_new_len==n)`；任何「窗口覆盖全部块」的替换都安全走 `full=true`+`meta`。回归：四类 Enter（段中/段尾/空段/列表）、合并段落、全选替换、空文档大粘贴、撤销/重做；断言 `html.is_empty()` 且耗时回到 build 量级。

### [CORE-04] 非 ASCII 脚注标签：percent-encoding 后 `cut_appended`/`patch_footnote_ix`/`patch_footnote_value` 的 needle 全部匹配失败 → 编号错、定义块残留自引用/回退箭头、缺 value、data-sourcepos 未重写
- 严重度：**P1**（中文标签在中文笔记 app 完全合理；输出结构明显坏）｜置信度：**实测**
- 位置：`src-tauri/src/doc/render.rs:260`（`<a href="#fn-{d.label}"`）、`:279`（`id="fn-{f.label}"`）、`:323`（`<a href="#fn-{f.label}"`）、`:352`（`id="fn-{f.label}"`）。comrak 用 `escape_href` 把非 ASCII 百分号编码：`[^笔记]` → `href="#fn-%E7%AC%94%E8%AE%B0"`、`id="fnref-%E7%AC%94%E8%AE%B0"`，needle 用原始 `笔记` → 找不到。
- 实测（`tests/audit5.rs::probe_nonascii_footnote_numbers`）：
  源 `甲[^b]\n\n乙[^笔记]\n\n[^b]: B\n\n[^笔记]: 中文\n`
  - block1（`乙[^笔记]`，文档级应为 2 号）：html 仍是 `data-footnote-ref>1</a>`（`patch_footnote_ix` 失败；b 为 1，笔记应为 2）。
  - 定义块 html：`<p data-sourcepos="4:1-4:9"><sup data-sourcepos="4:1-4:9" class="footnote-ref"><a href="#fn-%E7%AC%94%E8%AE%B0" …>1</a></sup></p>`（`cut_appended` 未删自引用，且 `data-sourcepos` 未变 `data-src`，该 `<p>` 前端无法定位光标）+ `<li id="fn-%E7%AC%94%E8%AE%B0">`（无 `value="2"`）+ 保留 `footnote-backref` 回退箭头。
  - 单块内引用顺序与文档序一致时编号碰巧对（html2 的笔记显示 2），但定义块仍坏。
- 修复：所有 needle 用 comrak 同款 `escape_href` 编码标签（或直接匹配 `data-footnote-ref>`/解析 id 后做 percent-decode 再比）；`d.label` 比较前解码；`footnote_block` 已有 decode 保持。回归：中文/带 `%`/大写标签、多块顺序、定义块 `value` 与自引用清理。
- 相关 [CORE-12] 同源：`cut_appended`/`patch_*` 的 strip 逻辑依赖硬编码 HTML 文本匹配，较脆。

### [CORE-05] 合法多行 / 转义链接定义不被 `scan_def_lines` 收录：定义行在 WYSIWYG 中完全不可见、引用退化为字面文本，且会吞掉紧随其后的合法定义
- 严重度：**P1**（CommonMark 合法写法；笔记/技术文档常见“URL 下一行 / 标题下一行”）｜置信度：**实测**
- 位置：`src-tauri/src/doc/defs.rs:573-627`（`is_link_ref_def` 只接受单行、无转义引号/括号）、`defs.rs:730-744`（只对当前行判定义，不消费续行）、`blocks.rs:200-218`（只把识别到的 def 补成 RefDef）、`render.rs:38-41`（`used_labels`→`suffix` 找不到定义）。
- 实测（`tests/audit4.rs::probe_multiline_defs`、`audit3`）：
  1. `正文 [doc]\n\n[doc]:\n  https://example.com\n\n后文 [doc]\n` → `blocks` 只覆盖 Paragraph×2；bytes 19..51（`[doc]:\n  https://example.com\n\n`）**不在任何块里（UNCOVERED）**；`defs=[]`；渲染 `正文 [doc]` 为字面文本；Whole-doc comrak 本来能解析为链接。
  2. `正文 [doc]\n\n[doc]: https://example.com\n  "标题"\n\n后文\n` → RefDef 只盖第一行；bytes 40..53（`\n  "标题"\n\n`）**不可见**；链接无 title（title 被吞掉）。
  3. `[a\]]: https://example.com`（标签内转义 `]`）→ 同 1，定义行不可见、引用字面。
  4. `[k]: http://example.com/k "ti\"tle"`（title 内转义引号）→ 判非定义 → 行不可见；且该行被当普通段落后 `prev=Para`，**紧随其后的 `[i]: url 'title'` 也认不出**（`audit4` / coverage oracle）。
  5. Coverage oracle（`tests/coverage.rs`，500 随机文档）：197 份有公开空洞；分类全部是「comrak 吞掉/解析的定义行我们没覆盖」：多行目标/标题、转义标签/引号、以及 `[^a b]`（见 CORE-08），**没有**发现 comrak 顶层节点覆盖而我们块缺失的其它类型。
- 修复：`is_link_ref_def` 按 CommonMark 支持目标/标题续行（最多一行换行 + 缩进）、标签 `\]` 转义、title 内 `\"`/`\'`/`\)` 转义，并在 `scan_def_lines` 里成组消费续行（给出覆盖完整区间的 `DefLine`）；最稳做法直接用 comrak 顶层解析后的“未覆盖非空行”反推定义，而不是手写第二套语法。回归：四例 + `coverage` oracle 加入 CI 语料。
- 说明：`defs.rs:1141` 测试 `URL不在同一行的定义不收` 写明“保守：URL 换行的定义不该收”——但结果是**整行从块索引消失**（既看不见也改不了），不是安全退化；应按 bug 处理。

### [CORE-06] `starts_block` 过宽导致“假定义”：行首内联 HTML（`<del>text`）或 `| hello` 的下一行 `[a]: url` 被当链接定义 → 普通段落里 `[a]:` 被渲染成链接、`正文 [a]` 变成链接（与真实 Markdown/导出不一致）
- 严重度：**P1**（渲染结果错、可见的 `[a]:` 变超链接；WYSIWYG 与保存后的 Markdown 不一致）｜置信度：**实测**
- 位置：`defs.rs:127-162` `starts_block` 对 `<`+字母/`!`/`?`/`/` 一律 Block（不校验是否为完整标签/块级标签），对 `|` 开头一律 Block；`defs.rs:694-744` 用它算 `prev`；`defs.rs:868-916` `DocDefs` 不按 comrak 块覆盖过滤。`blocks.rs` 因 RefDef 落在 comrak Paragraph 内会跳过补块，但 `DocDefs` 仍收了它 → `render_block` 把定义拼到块后 → comrak 回解析成真定义。
- 实测（`tests/loose_probe.rs`、`indent_probe.rs`）：
  - `"<del>text\n[a]: http://example.com/a\n\n正文 [a]\n"`：`blocks=[Paragraph 0..35, Paragraph 37..47]`；`Editor.defs.refs=[("a",10,35)]`；block0 渲染为 `<p data-src="0:35"><del>text\n<a data-src="10:13" href="http://example.com/a">a</a>: <a ...>http://…/a</a></p>`；block1 `正文 <a>a</a>`。**Whole-doc comrak**：`<del>text\n[a]: <autolink>`（`[a]` 不是链接）与 `正文 [a]` 字面。
  - `<span>text\n[a]: http://example.com/a` 同。
  - `"| hello\n[a]: http://example.com/a\n\n正文 [a]\n"` 同（`| hello` 是段落不是表格）。
- 影响：读/导出会凭空多出链接；因为块 0 的 `<a>` 在 WYSIWYG 可点，用户会以为原文就是链接；段落里 `[a]:` 变成锚点还破坏 data-src 对齐（`a` 3 units 对 10..13 源区间，重复字符对齐可能错位）。
- 修复：`starts_block` 的 HTML 判定统一走 `html_block_start(content, can_interrupt)`（与 scan 后半段同一函数），去掉裸 `|` 规则（表格头须下一行是分隔行，或按 GFM 用 `scan` 的 table 状态）；`DocDefs` 里丢弃落在非 RefDef 的 comrak block 内的定义（或让 `scan_def_lines` 返回的行被块覆盖校验）。回归：`<del>text`、`<span>text`、`<div>text`（真 HTML 块）与 `| hello` 两例。

---

## P2

### [CORE-07] 定义漏识别：4 空格缩进的代码行（trim 后像 `- `/`> `/`1. `）挡住下一行定义；`- [a]: url` / `> [a]: url` 容器行上的定义；GFM 表格后紧跟的脚注定义
- 严重度：**P2**（合法 Markdown 定义被漏 → 引用字面、定义行不可见/空块；表格+脚注较常见）｜置信度：**实测**
- 位置：`defs.rs:793-814`（`prev = starts_block → starts_container → cols>=4 → Para` 的顺序让 4 空格缩进的 `- item` 被当 Container；`cols>=4` 判断在最后）、`defs.rs:463-478` `table_breaker` 不把 `[^label]:` 当 breaker；`defs.rs:695-715` 表格状态吞掉后面行；`defs.rs:729-744` 容器行首 `- [a]:`/`> [a]:` 不解析。
- 实测（`tests/indent_probe.rs`、`loose_probe.rs`、`container_defs.rs`）：
  1. `"    - item\n[a]: http://example.com/a\n\n正文 [a]\n"`：`defs=[]`；blocks 只有 CodeBlock 0..10 与 Paragraph 38..48——**定义行 11..36 不在任何块**；`正文 [a]` 字面，Whole-doc comrak 为链接。`"    > quote\n[a]:..."`、`"    1. x\n[a]:..."` 同；`"    # heading\n[a]:..."`、`"    ---\n[a]:..."`（trim 后 starts_block）反而正常（defs 有）。→ 修复：`cols>=4` 在 starts_container/starts_block 之前判断（缩进代码行一律不参与 canvas 的容器/块起始判定；围栏/HTML 只在 `cols<=3` 时生效）。
  2. `"- [a]: http://example.com/a\n\n正文 [a]\n"`：comrak 全区解析 `正文 [a]` 为链接，列表块渲染 `<ul><li></li></ul>`；Editor `defs=[]`，引用字面、定义文本被列表吞成空项。`"> [a]: http://example.com/a\n\n正文 [a]\n"` 同（blockquote 空）。→ 需要递归/容器内定义收集（comrak 定义在容器里也文档级有效）。
  3. `"正文\n| a | b |\n| --- | --- |\n[^f]: 脚注\n\n正文[^f]\n"`：blocks 有 `Other 31..43`（脚注定义块），但 `scan_def_lines` 在 `table` 状态中跳过 `[^f]:` → `defs=[]`；`html#2` 定义块为 `""`；`正文[^f]` 字面。Whole-doc comrak 有脚注。→ `table_breaker` 增加 `[^label]:`（comrak 中脚注定义可打断表格）。
- 回归：上述 5 例 + `[^f]:` 在表格后/后空行/表格行内。

### [CORE-08] `label_ok` 不拒绝空格：`[^a b]:` 被当脚注定义，comrak 却视为链接定义 → 定义行不可见、后续定义被吞、`[^a b]` 变 `href="x"` 的坏链接
- 严重度：**P2**（用户脚注标签误带空格即可触发；`href="x"` 来自我们自己的 suffix）｜置信度：**实测**
- 位置：`defs.rs:92-95` `label_ok` 只排 `[`、`\t`、`\r`、`\n`；`defs.rs:730-744` 脚注不检 prev；`defs.rs:758-780` 脚注续行把后续行吞为续行；`defs.rs:968-978` `suffix` 给 `used.footnotes` 拼 `[^{label}]: x`。
- 实测（`tests/audit4.rs::probe_footnote_labels`）：`"甲[^a b] 乙[^b]\n\n[^a b]: 空格标签\n\n[^b]: B\n"`：
  - `blocks`：Paragraph 0..17、Other 41..48；bytes 17..41（`[^a b]: 空格标签`）**UNCOVERED**；
  - `defs.footnotes=[("a b",1,19,39),("b",2,41,48)]`；
  - block0 含 `甲<a data-src="1:7" href="x">^a b</a> 乙<sup…>…`——`href="x"` 是我们拼的占位定义 `[^a b]: x` 被 comrak 当 link ref def；
  - `[^b]` 编号变 2（应为 1）。
- 修复：`label_ok` 对脚注（及所有 footnote 标签）加 `!label.chars().any(|c| c.is_whitespace())`（并校验与 comrak 的 footnote label 规则一致）；`used_labels`/`scan` 保持同一口径。回归：空格、全角空格、tab、空标签。

### [CORE-09] 脚注编号/定义上下文盲扫：行内代码/围栏/转义/front matter 里的 `[^x]` 被当引用或定义 → 编号错、幽灵脚注、FM 内定义泄漏
- 严重度：**P2**（教程/示例含 `[^b]` 字面量时编号错；front matter 含 `[^f]:` 或 `[^x]` 时幽灵）｜置信度：**实测**
- 位置：`defs.rs:868-916` `DocDefs::scan`：`order` 用 `text.find("[^")` 逐段扫（只排除 `def_starts` 精确起点，不看 code/escape/HTML/FM）；`scan_def_lines` 不跟踪 front matter；`render.rs:315-358` 用 `defs` 重写编号；`defs.rs:974-978` 拼脚注占位。
- 实测：
  1. `"写 \`[^b]\` 示例\n\n正文[^a] 与[^b]\n\n[^a]: A 的内容\n\n[^b]: B 的内容\n"` → `defs.footnotes=[("a",2), ("b",1)]`；block1 html：`a` 显示 `2`、`b` 显示 `1`（正确：a=1,b=2），fn-a `value=2`、fn-b `value=1`。围栏代码 `\`\`\`\n[^b]\n\`\`\`` 同（`probe_footnote_code_span_order`）。
  2. Front matter 污染：`"---\ntitle: x\n[^f]: 脚注\n---\n\n正文[^f]\n"` → `defs.footnotes=[("f",1,13)]`（在 FM 内）；block1 渲染成 `<sup><a href="#fn-f" …>1</a></sup>`；但 FM 块只显示 `fm-body`（`#fn-f` 不存在）→ 悬空脚注引用；Whole-doc comrak 无定义、应字面。
  3. FM 内 `[^b]` 字样参与 order → 后续编号错（同 1 类，只需 FM 不参与）。
- 修复：脚注 order 扫描与 `used_labels` 共用跳过区间清单（code span/fence/raw HTML/转义/链接目标/FM）；`scan_def_lines` 最前面识别 front matter（从 doc 起始 `---` 到闭合），FM 行不产定义、不算引用。回归：行内代码、围栏、`\[^b\]`、FM 内 `[^f]:`/`[^b]`。
- 备注：脚注在 `> [^q]:` / `- [^fn]:` 容器行上的定义也漏（与 CORE-07 2 同源）。

### [CORE-10] HTML 1–5 类块（注释 / `<script>`/`<style>`/`<pre>`/`<textarea>` / CDATA / PI / DOCTYPE）的结束标记被编辑后，`defs` 增量不重扫（`defs_changed=false`）→ 脚注/链接定义表陈旧，继续显示幽灵脚注或缺失定义
- 严重度：**P2**（编辑注释/脚注文档后静态错渲染；重开后才恢复）｜置信度：**实测最小复现 + 大规模 fuzz**
- 位置：`edit.rs:916-986` `refresh_defs`：规则 3/4/5/6 都只检查编辑行自身是否成为 def、下一行是否 def、编辑行是否从非 verbatim 变 verbatim（`verbatim_kind` 只认行的开头围栏/`<tag`/缩进，不认 `-->`、`?>`、`]]>`、`>`、`</script>` 作为“结束标记”）；`edit.rs:1007-1064` `block_start_may_flip`；`edit.rs:1085` `struct_changed` 只在有 `\n` 时为真。
- 最小复现（`tests/stale_probe.rs`、`audit5.rs`）：
  `src="正文[^f]\n\n<!--\n注释\n-->\n[^长]用\n\n[^f]: 脚注\n"`，把 `-->` 替换为 `--x>`（u16 8..11）：
  - `out.defs_changed=false`，`index` 与整篇重建一致：`blocks=[Paragraph 0..10, HtmlBlock 12..52]`（未闭合注释吞到文末）；
  - 但 `e.defs.footnotes=[("f",40)]` 仍在（truth 为 `[]`）；`blocks_html`：block0 仍 `正文<sup…>1</a>`、HTML block 尾还拼了 `\n[^f]: x`；整篇新解析的 `Editor::new` 应输出 `正文[^f]`。`footnote_block("f")` 错指 HtmlBlock 1。
  - 同类：`<script>\nvar a = 1; </script>\n段落\n\n[^f]: 脚注\n\n正文[^f]\n` 把内容行里 `</script>`→`</scrip>`；`<style>`、`<![CDATA[\nfoo\n]]>`→`]]x`、`<?php\nfoo\n?>`→`?x`、`<!DOCTYPE html\nfoo>`→`foox`。独立 `</script>` 整行会被 `verbatim_kind` 变 `Html` 捕获（defs_changed=true），**内容行里的结束标记或 `-->` 不会被捕获**；下一行若是普通段落（不是 def）更会绕过 `block_start_may_flip` 的 `looks_like_def_line` 检查。
- 模糊验证（`tests/fuzz2.rs` + `fuzz2b/c.log`）：LF/全 CRLF/混合三模式，1200 seeds×120 steps；**仅 defs 不一致** 78 个种子（mode0 26 / mode1 29 / mode2 23），根因经样例抽查全是 HTML 1–5 结束标记被编辑（`-->`、`</pre>`、`DOCTYPE >`、`<? ?>`、`<!--` 等）；**块索引、行首表、渲染 HTML（对同一 defs）、undo/redo 全部一致**，无其它索引类反例。
- 最小修复：`refresh_defs` 里若编辑区落在旧/新 `HtmlBlock` 内（从旧 `index` / 新解析的块粗判），或新旧文本在编辑行/相邻行含 `-->`、`?>`、`]]>`、`</script`、`</style`、`</pre`、`</textarea`、`<!` 等结束/起始标记变化 → 无条件 `dirty=true`（重扫）。最稳：只要编辑区命中 HtmlBlock 且不是其首行，直接重扫。回归：把上面的 6 例加进 `edit_fuzz` 的 `LINES`/`TOKENS`（加多行注释/script/CDATA/PI/DOCTYPE 与 `-->`、`?>`、`]]>`、`</script>` token），并断言 `defs_changed` 与 `e.defs==DocDefs::scan`。

### [CORE-11] `scrub_zwsp_placeholders` 的历史改写无条件删掉**正文**里的 U+200B：保存后 ⌘Z 恢复的文本被改写/留下幽灵 ZWSP；另有 `x\u200b` 占位刮不掉
- 严重度：**P2**（保存一次后撤销历史里的正文 ZWSP 丢失/错位；违反“正文 ZWSP 保留”）｜置信度：**实测**
- 位置：`edit.rs:444-465` `rewrite_history_for_scrub`：对**所有** undo/redo 帧 `ch.inserted.replace('\u200b',"")` / `ch.removed.replace('\u200b',"")`，不区分占位块与正文；`edit.rs:395-438` 只认整块恰为 `"\u200b"|"\u200b\n"|"\u200b\r\n"`（`x\u200b` 不刮）。
- 实测（`tests/audit2.rs::probe_scrub_history_cases`）：
  1. `Editor::new("a\u{200b}b")` → `edit(0,3,"")`（删正文，`removed` 含 ZWSP）→ `edit(0,0,"hi")` → `edit(2,2,"\n\n\u{200b}")`（文末占位）→ `scrub_zwsp_placeholders()`：`doc="hi\n\n"`，`can_undo=true`；逐次 undo：`"hi"` → `""` → **`"ab"`**（期望 `"a\u{200b}b"`）——正文 ZWSP 永远丢了。
  2. 粘贴含 ZWSP 的文本（`inserted` 含 ZWSP）同理：undo 只删掉去掉 ZWSP 后的内容，原 ZWSP 留在文档/或历史错位。
  3. 反向：`"hello"` → Enter `"\n\n\u200b"` → 光标移到占位前输入 `"x"` → `"hello\n\nx\u200b"` → `scrub` 返回 `false`，ZWSP **写盘**（不可见字符永久留在文件）；这是「下一键盖掉 ZWSP」之外用 ← 键/IME 在块首插入即可触发。
- 修复：历史改写仅对“占位 span 被删”做坐标平移/裁剪，**不要**对全历史 `inserted/removed` 做全局 replace；至少只在 span 范围内的 inserted/removed 上移除 ZWSP。`scrub` 对占位块加宽松匹配（去掉 ZWSP 后为空白的块也清掉 ZWSP）或前端保证占位永远在块首单独成块。回归：正文 ZWSP 删除+占位保存后 undo；粘贴 ZWSP；Enter 后 ← 输入 + 保存。

### [CORE-12] 代码围栏二次解析（`split_fence`/`meta_of`）与 comrak 不一致：未闭合 4+ 反引号围栏的末行被从 DOM 吞掉；缩进 1–3 空格的围栏行数高估 2 行
- 严重度：**P2**（输入中的代码内容在 WYSIWYG 消失；长文高度估算偏差）｜置信度：**实测**
- 位置：`render.rs:135-167` `split_fence`：`marker=&t[..3]`（固定 3 字符），`last.trim_start().starts_with(marker)` 即当闭合围栏删掉；不检查围栏字符/实际长度/是否真的闭合。`blocks.rs:280-308` `meta_of`：`src.starts_with("```") || src.starts_with("~~~")` 才扣 2 行；未闭合围栏也硬扣 2 行。
- 实测（`tests/fence_probe.rs`、`audit6.rs`）：
  - `Editor::new("````\n```\n")`（4 反引号开、未闭合、内容行 ` ``` `）：block 0..8；`blocks_html` → `<pre data-src="0:8"><code></code></pre>`——**` ``` ` 内容消失**（comrak 原本会渲染 `<code>```\n</code>`）；`"````md\n```\n"` 同。
  - `"````\n```\n````\n"`（闭合）→ 正常 `<code>```\n</code>`。`"~~~\n````\n"` 正常（marker `~~~` 不匹配）。
  - `"  ```rust\nfn main() {}\n  ```\n"`（1–3 空格缩进围栏，合法）：`meta.lines=3`（应为 1；`blocks.rs:283-293` `starts_with` 漏前导空格）→ 估高多 2 行 ≈ +46px；`"   ~~~\ncode\n   ~~~\n"` 同。且 `<pre data-src="2:28">` 从缩进后开始，而 `BlockMeta.u16_start=0`，block 内偏移 0/1 无 `[data-src]` 元素（`sourceToDom` 返回 null，光标不可见）。
  - `" ```\nunclosed\n"` → `meta.lines=2`（围栏行应扣 1，未闭合无闭合行，应 1）。
- 修复：`split_fence` 用实际 opener 长度/字符，且仅当末行满足「同字符、长度 ≥ opener、后面只空白」时按闭合行剥离（最稳：直接以 comrak AST 的 `literal` 作为 highlight 输入，不再从源码二次拆）；`meta_of` 用 `trim_start()` 后的围栏前缀，且 `n-2` 仅在确实有闭合围栏时用（可用 `parse_slice_with_state` 的 `closed`/块尾行判断）。回归：3/4 反引号、未闭合、缩进 1–4 空格、` ``` ` 作内容、`~~~`。

### [CORE-13] 撤销粒度 = 每个 `edit` 调用（逐字符），无输入合并；长会话 1024 步截断
- 严重度：**P2**（体验：打 10 个字按 ⌘Z 要按 10 次；中文 IME 一次 commit 算 1 步、英文/数字逐键）｜置信度：**静态 + 实测**（`Editor::undo` 每次弹 1 个 `Change`；`doUndo` 一次 invoke）
- 位置：`edit.rs:270` `UNDO_LIMIT=1024`、`edit.rs:315-333` `edit()` 每次 push 一条、`edit.rs:336-349` `undo/redo` 无合并；`web/src/main.ts:3728-3746` 一次 undo 只调一次。
- 影响：英文/数字输入逐键撤销；`UNDO_LIMIT` 使 2.4MB 长文约 1024 键后旧历史被丢弃（没有分组，丢失更快）；无“输入串/时间窗”合并。非数据丢失，但和 macOS 文本编辑惯例差距明显。
- 建议：Rust 侧在 `edit()` 里合并可合并的 `Change`（同一 `start` 的纯插入、或删除后在同点插入；IME commit 已是整串自然合并），或前端把一串输入聚合成一个 edit；并加合并规则/撤销栈测试。回归：快速连续输入、删除、撤销/重做、含 ZWSP 的输入。

### [CORE-14] 大纲纯文本提取不是 Markdown 解析：`snake_case` 下划线被吞、setext 带 `===`、引用式链接/脚注/HTML 保留原文
- 严重度：**P2/P3**（侧栏大纲可读性/导航错误；中文标题 + 英文标识符很常见）｜置信度：**实测**（`tests/outline_probe.rs`、`audit3/audit5/audit6`）
- 位置：`app/outline.rs:43-47` `plain_text`、`:52-83` `strip_marks`（用 `["**","__","~~","`","*","_"]` 贪心找最近标记，按位置配对，不看强调/代码上下文）、`:86-126` `strip_links`（只认 `](`）。
- 实测：
  - `# my_file_name` → `"myfilename"`；`# a_b_c` → `"abc"`；`# a_b_c 与 *em*` → `"abc 与 em"`（合法下划线被当强调）。
  - `Setext 标题\n===` → `"Setext 标题 ==="`；`# 标题一 ##` → `"标题一 ##"`。
  - `# [文字][doc]`（引用式链接）→ `"[文字][doc]"`；`# 标题[^1]` → `"标题[^1]"`；`# <span>HTML</span> 标题` → 原文 HTML；`# a_b_c 与 *em* 与 \`code_x_y\`` 等混排时还会保留反引号/`*`（`audit5` 输出 `"abc 和 snakecase 与 *em* 与 \`codex_y\`"`）。
- 修复：用 comrak 解析标题 AST 抽纯文本（与渲染同一真源），或至少先按 code span/链接/HTML 分段，只对真正的强调区间去标记、setext 取首行、去掉尾部闭合 `#`。回归：上述标题 + `snake_case`、`2*3*4`、转义 `\*`、emoji。

### [CORE-15] 混合行尾/EOL 策略：`crlf` 是全局布尔且永不更新；在混合文档的 LF 区块插入变成 CRLF；`replaceEditorText` 的 CRLF 文本可能变成 `\r\r\n` 双换行
- 严重度：**P2/P3**（行尾漂移/diff 噪音；不是数据丢失，但与 Model B「原样写回」不符）｜置信度：**实测 Rust 行为 + 前端静态**
- 位置：`edit.rs:291` `crlf = text.contains("\r\n")`（只算一次）；`edit.rs:303-310` `normalize_eol` 对整个文档统一转 CRLF；`web/src/main.ts:6413/6392/6388/6413` `text.replace(/\n/g, eolOf(base))`（未归一原文本中的 `\r`）。
- 实测：
  - `Editor::new("a\nb\r\nc\n")`，在 UTF-16 1 插入 `"\n"` → `"a\r\n\nb\r\nc\n"`：原本 LF 的第一行被写成 CRLF；Rust 的 `crlf` 永真。
  - LF 文档 `"a\nb\n"` 插入 `"X\r\nY"` → `"aX\r\nY\nb\n"`（CRLF 保留，`crlf` 仍 false，后续插入 `\n` 又 LF）。
  - CRLF 文档插入 `"X\r\r\nY"` → 先 `.replace("\r\n","\n")` 得 `X\r\nY`，再 `\r→\n` 得 `X\n\nY`，再 `\n→\r\n` → **`"aX\r\n\r\nY\r\nb\r\n"`**（多出一空行）。前端 `replaceEditorText` 对 `text` 做 `.replace(/\n/g, eolOf(base))`：若从 Windows 剪贴板拿到 `"X\r\nY"` 且文档是 CRLF，则会构造出 `"X\r\r\nY"` → 走这条路径丢行/加空行（未在 GUI 实测，属跨层确认假设）。
  - `normalize_eol` 在 `crlf=false` 时对含 `\r` 的插入不归一 → CORE-02 的插入 panic 路径。
- 修复：按插入点所在行/块的 EOL 决定（或至少 `normalize_eol` 无条件先归一 `\r\n`/`\r` 为目标 EOL，再替换）；`crlf` 改为从文档实时推断或记录主 EOL；前端 `replaceEditorText` 先 `normalizeSource(text)` 再转 EOL。回归：混合文档、CRLF 文档粘贴 CRLF、源码模式 paste、保存字节对比。

### [CORE-16] （P3）其余小问题
- **BOM-only/空 BOM**：`Editor::new("\u{feff}")` → 0 块、且 `doc.len()==3`；在新建态输入 `"hello"` 插在 0 → `"hello\u{feff}"`，BOM 被移到正文后并随 `\n\n` 变段中；非致命但破坏 BOM 位置。BOM+标题/FM 本身正常（comrak 吃 BOM），FM 块源码含 BOM、data-src 覆盖它。
- **CRLF 数据映射**：CRLF 的 `<p>`/`<pre>` `data-src` 用原始 UTF-16 长度（如 `0:13` 含 `\r`），DOM 文本是归一化 LF（少 1 unit）；frontend `align()` 以 raw 比较会自动跳过 `\r`，HTML 解析把 `\r\n` 归一为 `\n`，因此 align 仍对（已核对），无 bug；仅 `<pre>` 高亮把原始 `\r\n` 写进 HTML 文本节点，由 HTML 解析器归一。保留作回归注意。
- **`blocks.rs` 回退 `(0, text.len())`**（`sp_bytes(...).unwrap_or`）：CR 场景会生成「每个 AST 节点都 0..len」的重叠块；即使修好 CR，建议把该 fallback 改为显式重建/丢弃，避免任何 sourcepos 异常悄悄产生重叠块（重叠会让 `blocks_around` 挑错块）。
- **`scrub` 占位匹配 `"\u200b\n"|"\u200b\r\n"`**：`only_last` 快路径 `self.index.blocks.pop()` 假定该块在文末且无后续；若未来块源含尾换行需复核（当前未发现可达的 `\u200b\n` 块源）。

---

## 疑似 / 未证实（单列）

1. **跨层 `replaceEditorText` 粘贴 CRLF 文本 → 双换行/裸 CR**（CORE-15）：已用 Rust `Editor::edit` 实测 `normalize_eol` 对 `"X\r\r\nY"` → 双换行、对 LF 文档 `"X\rY"` → panic；前端 `main.ts:6388/6392/6413` 的 `.replace(/\n/g, eolOf(...))` 只有在剪贴板纯文本含 `\r\n` 且走 `pasteFromClipboard`/HTML 粘贴回退（非 textarea 原生粘贴）时才会构造该输入。未跑 GUI 验证 Windows 实际剪贴板格式；列为待真机复核。
2. **`search_regex` 32 KiB 分块 + 64 字节重叠**（`app/search.rs:197-229`）：跨块边界且长度 >64 字节的匹配可能漏掉/重复；未构造实测。非编辑主链路，建议另查。
3. **`scrub` 清空整段撤销栈**：`rewrite_history_for_scrub` 在帧 `start` 落入 `[span.s, span.e)` 时返回 false→`undo.clear()`；按前端“占位下一键替换/在块首插入”流程推演，插入会使 ZWSP 后移（span 左移），通常不落入；仅理论可达（如无操作编辑/空白插入在占位前且仍匹配），未复现。与 CORE-11 一起修。
4. **`[^a b]` 之外的脚注 label 规则**：`label_ok` 仅拒 `[`/tab/CR/LF/长度>999；未逐一枚举 comrak 对 `\`、`^`、`%`、`#` 等字符的处理；CORE-08 的空格是最常见反例，修复时以 comrak 为 oracle 全量对齐。
5. **未闭合围栏 `meta.lines` 的估算偏差**：CORE-12 的 `n-2` 对未闭合围栏少 1 行；属估算器层，未单独量化滚动影响。
6. **`out()` 空文档 `caret_block=0`**：修 CORE-01 时建议同时考虑 `block_count==0` 的 `full` 语义（当前空→空 `full=true`，删除到空 `full=false`），否则前端仍需区分。
7. **`used_labels` / `suffix` 对转义标签、容器内引用** 的保守覆盖未发现错渲染；仅 CORE-05/07 的定义识别问题。

---

## 已检查但未发现新问题（避免误以为漏看）

- **`cargo test --lib`**：复制工程 133/133 通过（仓库文档称 246 覆盖全 lib；doc 模块自身全过）。
- **增量块索引 vs 整篇重建**：`tests/fuzz2.rs` 三模式（LF / 全 CRLF / 混合）1200 seeds ×120 steps ≈ **43 万次编辑**（每次含渲染全块 HTML + `meta_all` + 随机 undo/redo）：**块索引、行首表、块边界、`meta_all`、同 defs 下的渲染 HTML、undo/redo 全部一致**；无 `table_rebuilt` 自愈；唯一失败是 `defs` 陈旧（CORE-10，78 种子，全部 HTML 1–5 结束标记类）。原 `edit_fuzz`（32×80）未覆盖的 callout/math/table/task/nested list/HTML 注释/script/CDATA/PI/DOCTYPE/未闭合围栏等语料已加入，**未再发现索引类反例**。
- **块类型边界**：front matter 起始/闭合/编辑（`tests/fm_probe.rs` 8 种编辑：删首行、改 `---`、在 FM 内插 `---`、把 FM 当正文替换）→ 索引全部与整篇重建一致；ATX vs setext 转换（`audit7`）；`---` 主题分隔 vs FM；GFM 表格头部/分隔/无外框；callout / `$$` 公式块（kind=OTHER，comrak 输出 `data-math-style`，data-src 正常）；嵌套/任务/混合列表；hard break（两个空格 / `\`）；前后空行；文档仅空白/仅定义。
- **UTF-16/字节/多字节/emoji**：CJK/emoji 的 `edit`/`caret_u16`/`u16_delta`/`data-src`/`search` 偏移；emoji 代理对中点（`utf16_to_byte` 向下取整、`rawToNorm/normToRaw` 边界安全，无 panic；未发现会从 UI 产生孤立代理项并触发 Rust 的路径；JS 侧 lone surrogate 无法进 Rust String，serde_json 会报错，属未测假设）。`highlight_code` 对 3000 组随机 unicode/控制字符/CRLF 代码：可见文本逐字一致、无 panic（`hl_fuzz`）。
- **CRLF 数据映射**：段落/列表/代码/表格 `data-src` 与 raw 一致；`align` 跳 `\r` 后正确；CRLF 下插入换行保持 CRLF、undo 字节级还原（`audit5`）。混合 LF/CRLF 文档（无裸 CR）读写不崩、索引一致。
- **撤销/重做**：随机 undo/redo 与整篇重建一致；跨块删除/合并/拆块撤销恢复源码与块结构；`UNDO_LIMIT` 行为符合测试；ZSP scrub 后 undo 中间插入的既有测试通过（除 CORE-11 两亲例）。
- **定义/脚注正向路径**：ASCII 标签脚注文档级编号、跨块引用、脚注定义自引用清理、占位 `<li>` 清理、回退箭头删除、多个脚注、定义内引用另一脚注、引用定义重复（取首个）、引用定义出现在引用之后、正文前定义、`[a]: <>`、indented≤3 定义、`[a b]` 带空格链接标签、图片嵌套链接的 `used_labels`、`![alt [x]](img)`、`apply_image_width_token`——均正常。
- **`scan_def_lines` 名言测试之外的边界**：`<div>`/`<pre>` 结束标记整行、HTML 注释单行闭合、CDATA/PI/DOCTYPE、表格与定义、URL 带 paren/转义空格、`[a]: <url>`、`<>` 空目标、缩进 tab/空格 1–4 列——多数按语料正确；缺陷集中在 CORE-05/06/07/08。
- **`outline_doc` 结构/偏移**：`block` 序号、`u16_start`、level、排序、多级标题正确（文本提取问题见 CORE-14）。
- **`footnote_block`**：ASCII/中文标签 lookup、`decodeURIComponent` 后跳转正常；仅 stale defs 时会指错块（CORE-10）。
- **`search_doc`**：大小写、中文、跨块空白归零宽、limit、no-trailing-newline、literal Unicode 大小写展开（`İ`）等不变量通过（未做穷举）。
- **`render_refdef` / FrontMatter**：转义正确；`data-src` 1:1；FM 块源码含 BOM 时 data-src 覆盖；`render_front_matter` 不识别（本就是原样）。
- **BOM**：BOM+ATX、BOM+FrontMatter、BOM+空行后的标题块索引/渲染/编辑正确；仅 BOM-only 小问题（CORE-16）。
- **已确认旧 81 条**：未在本轮重复；本轮发现与旧清单无编号重叠（`docs/audit/2026-12-16/`、`docs/问题清单.md` 已 grep 确认无 CR/BOM/defs/full/empty-block 等条目）。

---

## 建议优先顺序（给 lead）

1. **CORE-01** 空文档/删空后无法输入（P0，核心编辑死锁；改动小，前端 + EditOut 契约）。
2. **CORE-02** 裸 CR panic / CR-only 整篇重复（P0，崩溃/数据展示；行模型修复）。
3. **CORE-03** `full` 判定 → 44k 块回车 190ms+5.3MB（P1，性能；一行判断 + 传参）。
4. **CORE-04** 非 ASCII 脚注标签渲染坏（中文用户；编码 needle）。
5. **CORE-05/06/07/08/09** 定义行扫描器与 comrak 的系统性偏差（建议一次用 comrak AST/共同工具重构 `scan_def_lines`+`DocDefs`，配 oracle fuzz；不要逐个打补丁）。
6. **CORE-10** HTML 结束标记编辑后的 defs 陈旧（重扫触发 + 把多行 HTML 语料加入 fuzz）。
7. **CORE-11** scrub 历史正文 ZWSP；**CORE-12** 围栏高亮吞行；**CORE-13** 撤销粒度；**CORE-14** 大纲纯文本；**CORE-15** 混合 EOL。
