# 编辑 / 所见即所得 第二轮深挖审查（2026-12-18 晚）

> 基线：`main` @ `366b2c5`（第一轮四批修复 + CI success）。本轮 **6 路独立深挖**：输入/IME/光标/撤销（`audit2-input`）、表格语义与交互（`audit2-tables`）、导出/排版/估算器/全选（`audit2-export`）、Rust 内核回归（`audit2-rust`）、渲染/交互 UX（`audit2-ux`）、真实 Tauri 后台交互 E2E（`audit2-live`）。
> 方式：各路线只读审查并实测（真实 Rust `Editor`/`render_block`/`BlockIndex` 探针、真实 Chrome headless、真实 `main.ts` mock E2E、真实 debug `Mo` WKWebView + 后台 `postToPid`/注入探针）。原始报告保留在 `/tmp/audit2-{input,tables,export,rust,ux,live}/findings.md`（含逐条 file:line、最小输入、原始输出/截图）。
> **本轮不是重复旧 81/295 条**：目标是抓上一批新代码（`markup-edit` 重写、`export-html`/`render-post`/`eq-fold`、`caret`/`caret-project`/`caret-entry`、IME 修复、全选视觉、burst 撤销、`full` 标签块表、defs/outline）的二次回归与真机交互缺口；共确认 **60+ 项**，下面只列高价值确认项；已修项给出根因、改法与回归证据。

## 0. 本轮已修（concrete fixes）

### 0.1 输入 / WYSIWYG（最高优先）

| 编号 | 级别 | 问题 | 修复 | 回归/证据 |
|---|---|---|---|---|
| UX2-01 / F-01 / F2 / LIVE2-03 | **P1** | **HTML 块（合并后的 HTML 表 / 原始 `<div>`/`<table>`/`<details>`）无任何 `data-src`**：点任意单元格/文字，`pointToSource` null → `activateAt ?? 0` 把光标落 raw 0 并隐藏；一打字 `X<table>`/`X<div>`，Rust 把表拆成 `<p>X<table></p>` + 残 HTML 块 | Rust `render.rs::patch_html_block_src`：单根元素直接给根标签补 `data-src="s:e"`（只覆盖根源码范围，尾随注释不并）；多根/注释块包 `<div class="md-html-block" data-src="0:N">`；未闭合根（被切开的 `<details>` 首块）用剩余源码范围。前端 `syncProxyFont` 用空/原子块的兜底元素；`activateAt` 兜底改 `visualStartOffset`（不再 raw 0）；`caret-entry` HTML 起止取投影首个/末个可见非空白字符 | **真机实测**：打开 merged HTML 表 + raw div 文档；点 `甲` → sel 56、caret 可见、`td.md-cell=1`、focus 0；输入 `X` → `<td>X甲</td>`、`meta=5` 不变、仍是单个 HTML 表；点 `<b>bold</b>` → sel 28/caret 可见；输入 `V` → `<b>boVld</b>`、`meta=5`。真实 Rust 单测 `html块补data_src且单根不强加包裹`。 |
| F1 | **P1** | 空块/原子块（空代码、空标题/列表、纯图）无可见文本 → `caretRect` 全 null、光标消失；`/code` 模板（` ```\n\n``` `）的 caret 在块尾，打字得到 ` ```x` 破围栏 | `caret.ts` 新增 `fallbackCaretElement`/`fallbackCaretRect`（无文本节点时取含偏移的最深 `[data-src]` 元素矩形，空代码块/空 li/img 兜底）；`clampCaretOffset`（Rust caret 在 CODE/HTML/TABLE 闭围栏/标签/注释后时夹回可见内容）；`applyEdit`/`activateBlock` 接入；`domOffsetToNode` 边界改归后一个文本节点；`sourceToDom` 对落在所有区间外的尾部偏移 clamp 到最近区间末端（撤销后 `caretRaw=块源长度含尾部换行` 不再 hide） | **真机 `/code`+Enter**：模板 caret `[4,4]`（修复前 `[8,8]`）；输入 `x` → ` ```\nx\n``` `，HTML `<code>x\n</code>`，meta 1，caret block。**真机撤销后**：scroll 23422、focus 320、caret block 可见（x398.9,y789.1），不再 display:none。单测 `clamp-caret / html-table-entry`、`caret-align`。 |
| F3 / F4 | **P1** | 标题/列表/任务块前缀（`# `、`- `、`> `）在投影中当可见字符 → 实体后字符全落段尾；CRLF 的 `\r` 当可见字符 → 整块失配；list item 间换行不可见却投影出换行 | `caret-project.ts`：ATX 标题前缀/闭合 `##` 跳过；列表首项标记+任务 marker 跳过、项间/嵌套换行与缩进跳过；Setext 下划线跳过；CRLF→`\n`（含代码跨度/硬换行/列表）；硬换行投影保留 DOM 文本节点里的 `\n`；URL 内 `'` 不再当 title 引号；`_` 词内不闭合；嵌套强调（`**bold *italic***`/`*a **b***`）闭合 run 支持 | **真机点击**（`# 标题 &copy; 尾`）：点 `©` → sel 5（修复前 13 段尾），点 `尾` → 12；列表 `- 项 &copy; 尾`：`©`→4、`尾`→11。单测 `caret-align` 新增 heading/list/CRLF/URL/intraword/nested 断言。 |
| F7 | P2 | 行内元素边界（`` `代码`尾 `` offset 4、`**粗**尾`）归前一个 code/strong → 代理字体/预编辑等宽/粗体 | `domOffsetToNode` 边界改归后一个文本节点；`syncProxyFont` 用 `sourceToDom` 的 pos 父元素 + `fallbackCaretElement` | 单测静态守卫 `input-round2`；真实 `caret` 边界用例见 `caret-align`。 |
| F6 | P2 | IME 组字中 Cmd+Z/Cmd+B/列表 Tab 无守卫：组字串改到文档底层再提交 → `hello world你` / `hello****` / `- 项` 异常 | `onKey` 顶部 `proxy.ime.isComposing` 返回 false；document 全局快捷键加 composing 守卫；`selectAll` composing 时忽略 | 静态守卫 `input-round2`；真实中文 IME 本轮未重跑（见 §2 缺口）。 |
| LIVE2-01 / F8 | **P1** | 首屏焦点在 BODY 时 Cmd+A：`selectAll` 不 focus proxy → 选区带出现但输入/删除无效，Enter 却替换整篇；Cmd+A→Home/Tab 漏网：Home 把选区缩 0 后打字破坏标题；Tab 焦点跳到工具栏、wholeDoc/选区带卡住 | `selectAll` 末尾 `proxy.ta.focus({preventScroll:true})`；`onKey` 全选态补 `Home/End/PageUp/PageDown/Tab` → `exitWholeSelection(start/end/viewport)`；document `focusin` 离开编辑器时清 wholeDoc/选区带/caret 状态（不抢焦点）；源码模式 Cmd+A/原生菜单全选走 `srcMode.select()` | **真机**：BODY 启动 → `Cmd+A` → active `TEXTAREA.md-proxy`、whole+band、28913 字；输入 `Y` → doc `"Y"`（修复前无变化）；`Cmd+A→Home` 后输入 H → `# H标题\n\n正文`；`Cmd+A→Tab` 后 active proxy、whole=false、band=false；输入 T → `# TH标题`。 |
| LIVE2-02 | **P1** | 全选替换后 Cmd+Z：恢复 321 块但全篇 0.3 透明/无光标；`caret_block=320` 未挂载→`applyFocusMark` 清空 `.focus`、`drawCaret` 隐藏；键盘输入写到屏幕外 | `applyFocusMark`/onMount：activeBlock 未挂载时回退视口块；`applyEdit` 任何编辑在 caret 块未挂载时（rAF 等 spacer 新高度布局后）`scrollToBlock(idx)` → 再 `applyFocusMark`+`scheduleDrawCaret`；`sourceToDom` 尾部偏移 clamp；`drawCaret` fallback | **真机**：BODY→Cmd+A→Y→Cmd+Z：meta 321、scroll 23422、focus [320]、caret block 位于视口 y789、proxy sel 91；再输入 Q → 追加到块 320 末尾 `…QQ\n`。修复前同序列 scroll 0、focus [0]、caret none。 |
| F9 | P2 | Ctrl+0 对普通段落/重复同类型块发同文 `edit` → 多一层 no-op 撤销帧（第一次 Cmd+Z 看似无反应） | `runBlockCommand`：`rewrite` 结果与 `target.lines` 相同则不发 edit、只保持焦点 | 静态守卫 `input-round2`。 |

### 0.2 高亮折叠 / 双链 / 导出台

| 编号 | 级别 | 问题 | 修复 | 回归/证据 |
|---|---|---|---|---|
| UX2-02 / UX2-08 | P2 | `foldEqIn` 用 `src.indexOf(p.full)` 全局找 `==x==`：前面代码/URL/title/属性里同名 `==x==` → mark `data-src` 指进代码/URL/属性，点高亮点把光标送进代码再打字改坏代码/URL；转义 `\=\=x\=\=` / `&equals;` 被收成 mark（旧版 at<0 保留字面，本轮曾回归成无 data-src 的 mark） | 重写 `eq-fold.ts::scanEqSpans`：源码扫描跳过转义、代码跨度、HTML 标签/注释、图片 alt、链接目标/引用目标；block 级 `[data-src]` 范围约束；DOM 中按字面 `==inner==` 定位；找不到真实源码区间就保持字面（`scanEqSpans` 为空直接返回）；实体高亮用投影 decode inner，`data-src` 覆盖原始 `==a &amp; b==` 整段 | 真 Chrome 断言（`export-layout.html`）：代码/URL/属性三例 mark `data-src` 分别落真实高亮且 `domToSource(mark x)=14/31/24`；`\=\=x\=\=` 无 mark 保持 `==x==`；`==a &amp; b==` → mark `a & b` data-src `2:14`。 |
| UX2-03 | P2 | `foldMarks=false`（标记离开后收起）被误当 `==高亮==` 总开关：关闭后高亮显示成字面 `==高亮==`；切换设置不刷新已挂载块（关→仍高亮，开→仍字面） | onMount 无条件 `foldEqIn(el, src)`（与 `**粗体**` 一致）；`applyPrefs` 记录 `foldMarksApplied`，变化时 `clearInlineReveal()+v.refreshMounted()` | 静态守卫 `export-ux`；说明：设置语义只控制“离开后是否收起”，不控制是否渲染高亮。 |
| UX2-06 | P3 | `enhanceWikilinks` 把 `\[\[不是双链\]\]` 与 `<kbd>[[x]]</kbd>` 变成可点双链（导出同样） | `enhanceWikilinks(el, src?)`：跳过 `kbd/u/sub/sup/samp/var`；传源码时检查父 `[data-src]` 区间是否真存在未转义 `[[`，没有则保留字面；编辑器/导出均传 src | 真 Chrome：转义例无 `.md-wikilink` 且保留 `[[不是双链]]`；kbd 保留字面；真双链仍转 anchor。 |
| EXP-01 | **P1** | PNG 导出遇任意 `<a>` 失败：`color-mix()` 计算成 `color(srgb …)`，html2canvas 1.4.1 不认；本轮导出新增 wikilink `<a>` 使纯双链文档从可导变必败 | 导出台 `#content .md-export-stage a` 的 `text-decoration-color` / wikilink `border-bottom-color` 覆写纯 `var(--accent)`（不再 color-mix） | 真实 Chrome `elementToPng` 复测（audit2-export `pngtest.mjs`）：带普通链接+`[[Note]]` 导出成功（17586 B，无 page error）；纯双链成功 19994 B；opacity 全 1。 |
| EXP-02 | P2 | 专注模式下 PNG 导出整篇 0.3 透明（导出台 append 在 `#content.focus-mode` 内，被 `.blk{opacity:.3}` 命中；HTML/打印克隆无此 class） | `#content .md-export-stage .blk { opacity:1 !important }` | 真实 Chrome `pngtest.mjs`：normal/focus/whole-selected 三态 opacity 均 `["1","1"]`；`export-layout` 新增 computed opacity 断言。 |
| 导出公式/TOC/表宽 | P1/P2 | ① 导出后处理在 `renderMath` 之前跑：`$a == b, c == d$` 先被折成 mark 丢 `==`，`$[[x]]$` 变双链丢方括号；② `fillStageToc` 只看 `.blk` `textContent`：代码块/行内代码里 `[[toc]]` 也被替换成目录；③ 导出台未套 `mo-cols` 表宽（只有编辑器 `applyTableWidths` 有） | ① `render-post` 投影跳过公式/`[data-math-style]`/`.katex`/SVG/mermaid；`preparePrintStage`/`exportDocumentPngPages` 改先 renderMath/renderDiagrams/图片后再 `finalizeExportStage`；② `fillStageToc(stage, items, sources?)` 有逐块源码按 `src.trim()==='[[toc]]'` 判断（无源码才退回无子元素检查）；③ `finalizeExportStage` 调用 `applyExportTableWidths` 使用 `tableColWidths(src)` 同时支持 Markdown 注释与 HTML colgroup | 真 Chrome：raw math 未处理前后保留 `==`/`[[x]]`、renderMath 后 tex 正确；代码块 `[[toc]]` 保留、真实占位替换为 nav；导出台 `mo-cols` 单元格 180/240px。导出后处理顺序/表宽均加断言。 |
| 表格跨表头合并 | **P1** | `tableMerge` 合并范围跨 `thead`→`tbody` 时把 `rowspan` 放在 `<thead>` 的 `<th>` 上；Chrome **不跨行组**生效 → 下一行剩余格掉到第 0 列、压在合并格下面，整列错位（如 2×2 合并「姓名/数值/甲/1」后 `第一行` 落到第 0 列） | 触及表头且 rowspan 进入数据行（`top===0 && bottom>=1 && !fullWidth`）时改用**单个 `<tbody>`**：表头行仍 `<th>`，所有行同一行组；全宽合并/仅表体合并保留 thead/tbody | 真 Chrome 几何：m3 跨表头合并 row1 首格 left 与列 1 表头对齐；2×2 剩余「第一行」落在第 3 列；`table.html` 新增 3 条几何断言。 |

### 0.3 表格语义/交互（`markup-edit.ts`、`main.ts`）

| 编号 | 级别 | 问题 | 修复 | 回归/证据 |
|---|---|---|---|---|
| F-02 | P1 | GFM 分隔行 1~2 个 `-`（`\| - \| - \|`、`\| -- \| -- \|`）合法（真实 Rust 渲染为 Table），但 `isSep`/`isTable` 要求 ≥3 个 `-` → `isTable=false`：Tab 逃出、Enter 原生换行拆表、右键删行删分隔行、对齐/插列/合并 no-op | `isSep` 改为每格 trim 后匹配 `/^:?-+:?$/` 且必须有 `\|`；全部调用点（isTable/mdRows/删除/插列/对齐/改宽/合并）统一；分隔正则 `/:?-+:?/g` | `table-deep`：短分隔 `isTable=true`、加行/删除/Tab/合并正常；delimiter-only 非表。 |
| F-03 | P2 | 全 `---` 的**数据行**被 `isSep` 当分隔行：`tableRowCount` 少一行、删行删错下一行、`tableMerge` 丢整行、高亮/导航错位 | 分隔行只在表头后的**第 2 个表格行**识别：`mdRows`/`tableDeleteRow`/`tableInsertColAt`/`tableAlign`/`tableSetColWidth`/`tableMerge` 全部带 `pipeRows===1` 上下文 | `table-deep`：`\| --- \| --- \|` 数据行算第 3 行、`tableCellStart`/`tableNav` 正常、删除行正确、merge 保留该行内容。 |
| F-04 | P2 | 2 列无首尾竖线表加行生成 `  \|  `（无外竖线、全空白）→ comrak 判成表外 Paragraph，整表+段落裂两块 | `tableAddRow` 统一生成 `\|${'  \|'.repeat(cols)}`（带外竖线的空行，GFM 允许同表混用） | `table-deep`/`p2-editor`：borderless 加行 `\|  \|  \|`、`isTable` 仍真；旧测试期望同步更新。 |
| F-05 | P2 | CRLF 表删行 `split('\n')` 留行尾 `\r` → 删末行后累加空行/孤立 `\r` | `tableDeleteRow` 用 `eolOf(src)` + `split(/\r?\n/)`/join 重建 | `table-deep`：CRLF 删末行结果精确 `header\r\nsep\r\n`，无 `\r\r`。 |
| F-07 | P2 | HTML 合并表删除「拥有 rowspan 的行」：只收缩上方 span，不给下方被覆盖行补格 → `3` 从 B 列掉到 A 列（整行左移） | `removeHtmlRow` 在原有「上方 span 收缩」外，对被删行 `rowspan>1` 的单元格：在其覆盖的后续行对应视觉列插 `<td></td>`（colspan 逐列补，定位到首个 `col>=c.col` 的子格前） | `table-deep`：删 rowspan 拥有者行后剩余行 ` <td></td><td>3</td><td>4</td>`（3 列对齐）；删被覆盖行旧行为保持。 |
| F-08 | P2 | 插列后 `mo-cols`/`<colgroup>` 不平移：新空列占了原 180px、原列变自动宽；合并 HTML 表 colgroup 仍 3 个 col 却 4 视觉列 | Markdown `tableInsertColAt`：读 `tableColWidths(src)` 在 `min(target+1,len)` 插 0，重写尾部 `mo-cols` 注释；`htmlInsertCol`：在 `<colgroup>` 的 `boundary` 处插 `<col>`，同步注释数组插 0 | `table-deep`：MD 插列 `[0,0,180]` 且表体行正确；HTML 合并表 `colgroup` 4 col、`mo-cols [0,0,180,0]`。注：F-09（插列边界落 colspan 内导致表头/表体新格列不一致）仍在，见 §1。 |
| 列宽估算 | P2 | `mo-cols` 注释并进 Table 块后扩了 `end_line`，但 `meta.lines` 把注释当表行 → 前端 `bodyRows=lines-2` 多算 1 行（每张拖过列宽的表 +39.7px / EST-01） | Rust `meta_of`：Table 的 `lines` 减去纯 `mo-cols` 注释行数 | Rust lib 测试全过；`virtual` 现有 estimator 测试通过（EST-02..09 其余估算缺口见 §1）。 |

### 0.4 Rust 内核（真机/真实 Rust 探针）

| 编号 | 级别 | 问题 | 修复 | 回归/证据 |
|---|---|---|---|---|
| R-01 / R-02 | **P0/P1** | **打开文件即 panic**：`Editor::new("[a]:\r\n中")` → `blocks.rs:378` `end byte index ... not char boundary`；CRLF 多行定义（标题/目标）每行少 1 字节 → 截断标题、链接 href 截尾，或纯 CRLF 多行定义完全不识别（`[doc]:\r\n  https://...`） | `defs.rs`：`following_nonblank` 结果先 CRLF→LF 再交给 `scan_ref_def_tail`；新增 `norm_prefix_raw_len` 把归一后 `pos` 映射回原文字节算 `end`；`idx_line_of_byte` 加字符边界向下取整防御；`is_link_ref_def_single` 仍走 LF 语义 | Rust 299 tests（新增 CRLF 多行/标题/多字节 panic 用例；`cargo test --lib`）；真实 Rust 探针 CRLF 定义/引用渲染含正确 href。 |
| R-06 | P2 | 引用容器代码围栏内假定义：`>~~~\n>[a]: url\n>~~~\n\n正文 [a]` → `defs.refs` 收到 a、正文变可点链接 | `container_def_ok` 的 `covered` 不再把容器节点（BlockQuote/List/Item/FootnoteDefinition）自身算覆盖，只认其内部叶块（CodeBlock/HtmlBlock/Table/Paragraph...） | Rust 单测 `引用容器里的代码围栏不是定义`：正文保持字面 `[a]`。 |
| R-07 | P2 | `cut_appended` 无条件匹配用户 raw HTML 的 `<section class="footnotes" data-footnotes>` → 用户内容被整段截掉/渲染为空 | 仅当真的拼了 suffix/self_ref 时才 `cut_appended`；`cut_appended` 用 `rfind` 定位**最后**一个生成脚注区（用户同名 section 保留） | Rust 单测 `用户自带footnotes_section不被cut_appended吞掉`：hello 保留。 |

## 1. 已确认但本轮未修（继续留在清单，勿误报为已修）

> 以下均见各 agent `findings.md` 的最小复现；优先级为审查员标注；部分为旧功能缺口而非本轮引入。

### P2
- **UX2-04 `<details>`/`<div>` 含空行容器被拆成多块**：`<details>\n<summary>…</summary>\n\n内容\n\n</details>` → 3 块，summary 折叠无效、正文在 details 外、`</details>` 变 0 高幽灵块（估算 22.5px 留白）。根因 `blocks.rs parse_slice` 按 comrak 顶层节点切块，未做 HTML 容器合并。
- **UX2-02 已修的延伸**：`foldEqIn` 在「转义/实体 `==` 与真实高亮同节点」或实体跨多个 DOM 节点等极端混排仍可能按字面匹配错第一个；本轮已修独立三例与转义整例，混合极端未覆盖。
- **估算器**（真实 Rust meta + 真 Chrome，当前仍成立）：**EST-02** 合并 HTML 表实际 141px 估 22.5px（HTML kind 固定 22.5，−84%）；**EST-03** 表格单长行+多短行按最长格套每行（+51%）；**EST-04** `<br>` 单元格行不计行（−26%）；**EST-05** 松散/多行列表低估 30–45%（loose list 段距、折行池化）；**EST-06** front matter 默认折叠实际 27px 估 562.8px；**EST-07** 短段标定 cpl 偏小、首屏含固有高度图片污染标定（derived cpl −40%，后续段 +52%）；**EST-08** 短引用高估 +79%；**EST-09** list_metrics 数进围栏内 `- `、HTML 注释/公式围栏等偏差。
- **表格**：**F-06** 引用/列表内嵌表仍被当顶层表接线（加行丢 `>`/缩进、列宽注释逃出容器产生幽灵）；**F-09** 插列边界落 colspan 内时表头/表体新格视觉列不一致；**F-10** 合并内联保真：图片 alt `\|` 残留/`![*a*]` 标记不剥、`[[Note\|alias]]` 留下 `\|` 致双链目标变 `Note\`、单 `~del~` 不转删除线、`<a name=x>` 产生悬空 `</a>`、link title 丢；**F-11** `mo-cols` 注释不限定表尾（单元格内/空行后注释会误删/位错）；**F-12** 手写嵌套 `<table>` 被内层表操作截胡；只读模式仍接列宽手柄/菜单（Rust 拒绝但 DOM 残留）。HTML 表 `tableMerge` 丢弃被覆盖格内容为既定语义（LIVE2-03 明确不算 bug）。
- **输入/IME**：**F5 剩余** HTML5-only 实体（`&NotEqualTilde;`）/非法数字实体后投影仍失配走贪心，整块后缀可能落段尾；复杂嵌套/硬换行组合等极端仍然 fallback；**F1 部分**：空代码模板与单空块已真机/单测验证，纯图段落、空列表项（多项时 y→块映射）、空标题 IME 15px 字体仅走兜底元素实现，未逐项真机确认；**F6** 守卫只加在 `onKey`/document keydown，原生菜单/其他入口与真实中文 IME 组字下未重跑；**F10** burst 边界：单字 IME/粘贴并入前一整段 burst（`hi`+`你` 一次撤销清空）、切标签不断合并链、空 no-op edit 仍可能留帧（F9 只修 `runBlockCommand` 路径；`edit.rs` 其他空编辑路径仍在）。
- **Rust 增量 defs / 状态**：**R-05** 脚注续行吞 `[a]:` + `$$` 打断；**R-08/R-09/R-10** `refresh_defs` 漏扫：多行定义续行由非法变合法（删空格/补引号）不触发刷新；`[!NOTE]` 改坏后容器内 `[l]:` 仍保留；`>]` 插 `~~~` 后独立 Quote 定义增量漏；**R-11** 末尾追加 `]` 脚注 end 偏差（8 vs 10）；**R-12** `scrub_zwsp_placeholders` 对正文尾 ZWSP 误刮（`x\u200b` Enter+undo 后变 `x`）；**R-13** 自引用脚注 `value="1"` 重复；**R-14** 新 meta：Heading `est_chars` 计 `#`/`==` 标记（`# 标题`=4 应 2）、List 数进围栏内 `- `、漏裸 `-`、多行 mo-cols 注释被当单元格；**R-15** 大纲残留 `[[页面]]`/`[[页面|别名]]`/`==高亮==` 原文（前端 postprocess 后显示别名/高亮，TOC 同步受影响）。
- **真机疑似**：**S1** 打字机模式首次右键表格格，菜单生成后 500ms 被 `scroll→hide`；**S2** 全选态 Tab 焦点到 `<a>` 等（本轮已加 Tab 退出处理器，未重测所有焦点路径）。

### P3
- **UX2-07 嵌套行内标记展开退化成整段 raw 纯文本**：`**粗体 *斜体* 后**`、`[**粗体** 链接](url)` 等展开后 0 个 `.md-mark`、内层格式消失，整段套外层样式（`revealNodes` 的 `raw.indexOf(visible)` 只支持连续字面）；光标映射本身正常。
- **折叠高亮混排**、**相邻标记交界不展开**（`deepestSrcEl` 等长取文档序前一个，`syncInlineReveal` 不再试后一个候选）；**原生 `<b>`/`<i>`/`<s>` 无 data-src 不展开**（旧已知）；**`mo-cols` 注释区偏移**（现 HTML 表根/表范围已覆盖表体，纯注释尾部仍无映射，`visualEnd` 已避开）。
- **表格短分隔行/对齐保持**等边角；**F-09** colspan 插列。

## 2. 验证与真机记录

### 自动化（本轮最终）
- Rust：`cargo test --lib` **299 passed**；`cargo clippy --all-targets -- -D warnings`、`cargo rustc --lib -- -D warnings` 通过；`git diff src-tauri` 仅 3 个文件（无 cargo fmt 大面积 diff）。
- 前端：`npx tsc --noEmit` 通过；`npm test` **28 个脚本 0 失败**（新增 caret/table/export/round2 静态与纯函数断言）；`npm run build` 通过；`npm run test:browser` **360 条 `ok`**（真 Chrome DOM，含跨表头几何、fold 源感知、TOC 代码、导出表宽、PNG focus/color、转义双链等）。
- 真实 Chrome PNG（audit2-export 复现脚本）：普通段落 19315B；带链接+`[[Note]]` 17586B 无错误；wikilink 19994B；导出台 opacity 三态全 1。

### 真实 Tauri debug `Mo`（后台探针 + `postToPid`，前台始终用户 Chrome/飞书，未抢焦点）
环境：隔离 `HOME=/tmp/verify-deep-home`、vault `/tmp/verify-deep-vault`；重启 debug 二进制（含 Rust 修复）；测试后已 kill 自有 Mo/Vite/RPC、恢复 localStorage 备份（17 键）并重置 vault 长文。
- **光标/HTML 块**（`round2-html.md`：merged HTML 表 + raw `<div>` + heading/list/entity）：
  - 表根 `data-src="0:95"`、div `data-src="0:40"`、heading `0:13`、ul `0:12`。
  - 点 HTML 表 `甲`：sel 56、caret 可见、`td.md-cell=1`、focus 0；输入 `X` → `<td>X甲</td>`、meta 5 不变（未拆表/降级）。
  - 点 raw div `<b>bold</b>`：sel 28、caret 可见、focus 1；输入 `V` → `<b>boVld</b>`、meta 5。
  - 点 heading `©`→sel 5、`尾`→12；点 list `©`→4、`尾`→11（修复前实体后全落段尾）。
- **全选/撤销/焦点**（`deep-long2.md` 321 块，启动 active=BODY）：
  - 修复前：Cmd+A 后 active 仍 BODY、输入无效；撤销后 scroll 0、focus [0]、caret none。
  - 修复后：Cmd+A → active `TEXTAREA.md-proxy`、whole+band、proxyLen 28913；输入 `Y` → meta1 `src="Y"`；Cmd+Z → meta321、scroll 23422、focus [320]、caret display block（y789）、proxyLen91；输入 Q → 追加到 320 末尾 `…QQ\n`，第二键不再打到屏幕外。
- **全选退出**（`round2-select.md` `# 标题\n\n正文`，focus editor）：`Cmd+A→Home→H` → `# H标题\n\n正文`；`Cmd+A→Tab` → active 仍 proxy、whole/band false、focus [0]、caret block，`T` → `# TH标题`。
- **空代码块模板**：`Cmd+N → /code → Enter` → `src="```\n\n```"`, proxy sel `[4,4]`, caret block 可见；输入 `x` → `src="```\nx\n```"`、`<code>x\n</code>`、meta1（修复前 sel `[8,8]`，输入成 ` ```x` 破围栏）。
- **表格跨表头合并**：真 Chrome 几何断言（`table.html`）+ `table-deep` 已过；未在真 Tauri 重走右键合并全流程。
- **真机未测**：真实中文 IME（本轮只加 composing 守卫与静态/合成测试；沿用 `72c8e16` 真机 Sogou 证据，但新增守卫后的真实 IME 未复测）、真实右键加行/合并/列宽拖动全流程、真实 `<details>` 多块修复（未修）、真实 PDF 多页分页、真实长文标定误差全量。

## 3. 结论

- 本轮 P1 全部集中在「HTML 块无光标映射」「空/模板块光标」「全选失焦/撤销丢焦点」「PNG 链接导出失败」「跨表头合并错列」等日常高概率交互；现均已修复并有真实 Rust/Chrome/真机证据。
- 剩余主要是 **P2 估算器系统偏差、HTML 容器（details/div）切块、增量 defs 少数刷新漏、表格容器内嵌/保真边角、大纲 wikilink/highlight 文本**；它们不阻塞基本编辑，但建议下一轮优先：`details/div` 容器并块、估算器 EST-02/03/05、R-15 outline、F-06/F-10。
- 审查方法保持「真复现 → 根因 → 最小修 → 回归」；未把静态推断当已证实，未把 360/299 全绿当无坑。
