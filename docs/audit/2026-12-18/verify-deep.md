# 第二批/第三批深挖修复验证（2026-12-18）

基线 `5b67b05`（光标映射专项）之后，本轮修复用户列出的四大类 + 两张真机截图新增问题。主报告见 [`editor-wysiwyg-deep.md`](editor-wysiwyg-deep.md)；原始审查见 `raw/`。

## 1. Rust 内核（295 tests）

`cargo test --manifest-path src-tauri/Cargo.toml --lib`：**295 passed**（269 → 295，新增 26 个）；`cargo rustc --lib -- -D warnings`、`cargo clippy --all-targets -- -D warnings` 通过。差分 fuzz（`/tmp/audit-core/replica`，160 seeds×80 steps×3 模式 LF/CRLF/混合）**bad=0**（CORE-10 修复前 20×40 就能复现 2 个 stale defs）。

- **CORE-10（fuzz 唯一失败类）**：`edit.rs` 对编辑区位于旧 HTML 块内/邻接、新文本含 HTML 边界记号（`-->`、`</script>`、`</style>`、`</pre>`、`?>`, `]]>`, `<!`, `<!--` 等）、`$$` 数学块、块内 `[^…]`、容器前缀编辑一律重扫 defs；之前承认的"整篇 HTML 结束标记变了但 defs 不刷新"消失。
- **CORE-05/06/07（defs 对齐 comrak）**：多行目标/标题、转义标签/引号/括号、定义续行、缩进 ≥4 代码块/容器行/表格后脚注、缩进第二条定义（未做）；`starts_block` 精确 HTML 块起始、去裸 `|` 假块起始；`DocDefs::scan` 加 comrak 顶层块覆盖校验 + 容器重解析确认；容器定义进 defs 且不拆块/不重叠。已知限制见 §5。
- **CORE-09（脚注编号）**：定义位置/引用顺序改由 comrak AST（`FootnoteReference.ix`）提供；行内代码/围栏/转义/FM 里的 `[^x]` 不计数；容器脚注定义可渲染锚点。
- **CORE-11（scrub 正文 ZWSP）**：只清"纯占位块"与文末明确占位；正文 ZWSP 保留；undo/redo 历史按占位 span 裁剪/平移；5 个测试（正文 ZWSP 撤销恢复/占位前打字/末尾不误刮/粘贴保留/redo 坐标）。
- **CORE-14（outline）**：comrak Heading AST 抽可见文字：下划线保留、Setext 不带 `===`、链接/脚注/HTML/实体/转义正确；8 个 outline 测试。
- **CORE-12 二次围栏**：复核已有 `4 反引号未闭合`/缩进围栏/`split_fence` 测试通过；本轮无额外改动。
- **UX-02 `mo-cols` 并块**：`parse_slice_with_state` 末尾把紧跟 Table、中间仅空白/≤1 空行、源码纯 `<!-- mo-cols: 数字,逗号 -->` 的 HtmlBlock 并入前一个 Table 块（扩 end_byte/end_line、删 HtmlBlock）；其它 HTML 注释/无表格/隔正文不并；增量编辑、undo/redo、改坏 `-->` 后脚注重扫、CRLF 均有测试。渲染仍 table + 注释且 data-src 正确。
- **CORE-13 撤销粒度**：`Editor::edit` 旧语义不变；新增 `edit_with_merge`；Tauri `edit` 增加 `merge: Option<bool>`（默认 false）。合并判据：单字符、无换行、纯插入/纯删除；插入需新 start = 上帧 start+len；Backspace 新 start+len = 上帧 start；Delete 新 start = 上帧 start；换行/多字/选区替换/undo/redo 打断链；只改栈顶不增栈。Rust 6 个测试。前端 `commitInput/commitSource` 用 `isBurstEdit()` 传 `merge`（26→28 脚本含 `undo-merge.test.ts`）。
- **估算字段**：`BlockMeta` 新增 `est_chars / list_items / list_depth / table_cols / max_cell_chars`（原 `chars` 语义保留），前端估算器使用（见 §3）。
- **CORE-15 未做**：混合 LF/CRLF 按区域保持策略仍保留全局归一化；已有 CRLF/混合测试通过。

## 2. 表格语义与交互

改动：`web/src/markup-edit.ts`（大幅）、`web/src/main.ts` 表格接线、`web/test/table-deep.test.ts`、`web/test/browser/table.html`。

- **转义竖线 `\|`**：`rowCellRanges` 跳过奇数反斜杠转义的 `|`（`\\|` 仍分隔）；所有 cell 解析/加行/插列/删行/对齐/合并/列宽/索引统一；`甲 \| 乙 | 丙` 保持 2 列。
- **Tab/右键加删行列光标**：新增 `tableNav`/`tableCellStart`/`tableCellStartAtIndex`/`tableRowCount`；Tab/Shift+Tab 落内容起点（跳过前导空白）；首格 Shift+Tab preventDefault 留在编辑器；末格 Tab 加行后光标落新行首格内容起点；右键加行/插列/删行/合并均带 caret 回调落合法格内；HTML 表插列按视觉 cellIndex 落点。
- **合并保留内联/表头/对齐**：`tableMerge` 轻量内联 Markdown→安全 HTML（strong/em/del/code/link/img/==mark==/wikilink 文本/`<br>`/转义/实体；只放行白名单标签/安全 URL，剥离事件属性），表头 `<th>`，分隔行对齐→cell `text-align`，保留 colspan/rowspan、`<colgroup>`+mo-cols 注释；跳过被 rowspan 全覆盖的空 `<tr>`。
- **合并后 HTML 表**：`isHtmlTable`；加行/插列/删行/Tab 导航/列宽/高亮正常；对齐与二次合并安全 no-op/菜单隐藏（tradeoff）；删被 rowspan 跨过的行会收缩上方 rowspan；整行宽合并弃无效 rowspan。
- **重绑与选区**：`wireTable` 用 WeakSet<HTMLTableElement> 按真实 table 身份（`patchBlocks` 只换 innerHTML 后仍重绑）；右键 pointerdown 不清 cellRange；contextmenu 在选区内保留、未选区重置、表外清空；切标签/激活其他块断开清 range。
- **列宽**：`tableColWidths` 保留 0 占位、支持 HTML colgroup；`tableSetColWidth` 幂等（重复注释收一条）；HTML 同步 colgroup+注释；applyTableWidths 支持 colgroup；增删行列/对齐保留注释；CRLF 保持。
- **验证**：`table-deep.test.ts` 约 100+ 断言；`table.html` 33 条真 Chrome DOM 断言。汇总 `npm test` 28 脚本、`test:browser` **338 条**全过。
- **限制**：HTML 合并表不支持对齐/二次合并（菜单隐藏、纯函数 no-op）；内联转换不处理自动链接/引用式链接/脚注；合并后 Enter 走默认软换行（HTML 内只增空白，不破坏表结构）；跨列表头格拖列宽作用于其覆盖的最后一列；未做完整 Tauri 真机表格手测。

## 3. 导出/排版/估算器/全选视觉

改动：`export-html.ts`、`exporter.ts`、`style.css`、`main.ts`、`render-post.ts`（新）、`eq-fold.ts`、`virtual.ts`、`png-pages` 相关；测试 `estimate-ux07.test.ts`、`export-ux.test.ts`、`browser/export-layout.html`、`estimate.test.ts`、`virtual.html`。

- **UX-05 排版一致**：`readingVarsStyle()` 动态导出 `documentElement.style` 的 `--md-*` 变量；`pageStyleText()` 每次现拼 `:root{}`（CSS 缓存、变量不缓存）；导出 HTML `.md-export-stage` 宽 `calc(colW+32px)`、PNG 台宽 colW+32 无水平 padding、打印 `#print-root` 宽 `min(colW+32,100%)`、`.blk` 保持 16px gutter；打印/导出块 `display:flow-root` 防 margin 折叠；修 `#content` 字体被 `var(--md-font)` 覆盖导致 `--md-body-font`（Georgia）编辑器不生效。
  - 真 Chrome `export-layout.html` 105 条断言：默认 + 24px/行高52.8/calc/Georgia/colW680 下，编辑器/PNG 台/打印 stage/导出 HTML iframe 的 `p` 宽=colW、字号/行高/字体一致、h1→h2≈49.8~50、h2→h3≈33.9~34（差≤0.2px）。打印受 A4 可打印宽限制（16mm 边距时正文 640.8px），是纸宽取舍。
- **UX-06 后处理**：新 `render-post.ts`：`enhanceWikilinks`（编辑态共用）、`fillStageToc`、`finalizeExportStage`（先 TOC→双链→foldEqIn）；`preparePrintStage`（HTML/打印/PDF）与 `exportDocumentPngPages` 都调用；`exportBlockSources()` 给 mark 保留 data-src；foldEqIn 无源码时仍输出 `<mark>`；wikilink 域名安全用 textContent。HTML 字符串、iframe、PNG stage、打印 stage 均含 mark/wikilink/toc 且无字面语法（真实 Chrome 断言）。独立导出 wikilink 是 `href="#"`（无 JS/笔记库，只保证可读样式/语义，不能真跳转）；front matter 导出仍展开（未折叠）。
- **UX-07 估算器**：
  - 新字段接入；公式：QUOTE `(L+paraBreaks)*lineH+(1+paraBreaks)*gap+26`；ALERT `bodyLines*24.65+67.2`；LIST `lines*lineH+2*items+gap+(depth>1?gap-2:0)`；TABLE `headerH + bodyRows*(cellLines*24.65+15)+22`（cellCpl 由 colW/cols/14.5 算）；PARAGRAPH/默认用 `ceil(est_chars/cpl)*lineH+gap`；HTML `visual*22.5`；CODE 保持。calibrate 探针改中文样本 + `--md-body-font`；recalibrate 样本用 `est_chars ?? chars`。
  - 实测对照（默认 cpl=45.09，24px=31）：quote 74→73.7、103→103.4、121→121.4；alert 93→91.8、118→116.5；nestedList 193→192.5；nestedTask 161→160.8；ordered 113→113.1；indentedFence 98→98.4；wrappedTable 126→125.9；longURL 48→47.7；24px 107→104.4。未解：内联固定高度 HTML 80→22.5（无高度字段）；`deriveCharsPerLine` 仍按 chars/lines（短段末行不满会略低估 cpl）；嵌套在最后一项时可能高估一个 gap。
- **UX-08 全选视觉**：`syncWholeSelection` 维护 `#content/#scroller.whole-selected` + overlay `.md-sel.whole-sel` 选区带（随滚动/重排更新），Cmd+A 隐藏旧 caret；专注模式 `.focus-mode.whole-selected .blk {opacity:1}`；点击块/输入/撤销/切标签/Esc/方向键退出（方向键左/上→文首、右/下→文末）；CSS 计算断言（专注 0.3→1、caret none、band 非透明/描边/pointer-events none）。未跑主流程 mock E2E；点击正文列外空白不退选（既有行为）。

## 4. 用户两张真机截图新增问题（中文 IME / 光标 / 拖动手柄）

### 根因（真机 + 调试日志实证）

用隔离 HOME + 真实 Tauri `Mo`（重编译）+ 真实 Sogou 拼音输入法（系统当前输入源）在标题 `## 第四节：表格` 中组字复现并记录事件：

1. **组字中每次 update 都挪动被聚焦的 1px 隐藏 textarea** 会打断 macOS WKWebView + Sogou 的 marked text：输入到第 4 键时提前 `compositionend(data='xiuf')` 并立刻新起 `compositionstart`，Sogou 把未选词的原始拼音 `xiuf` 当提交值塞进 textarea；我们的 `compositionend` 立即 `commitInput`，**原始拼音 xiuf 写入 Rust 文档/渲染**，随后 `u` 又被另起一段；最终文件出现 `## 第xiufu四节`，用户看到拼音/汉字混在一起、候选窗错位。
2. **预编辑幽灵字体取自块外壳 `.blk`（继承 body 15px）** 而非光标所在元素：标题实际 26px/650，预编辑只有 15px 宽；14% 透明高亮底让旧字 `四` 透出来，看起来像"四被绿框选中"而不是拼音；`#overlay` 层级低/样式叠加下预编辑文本被旧字笔画盖住。
3. **大纲跳转/块入口 raw 0**：`jumpTo(block, 0)`（大纲）和 `crossHorizontal` 进入块都直接把光标放到**块源码 raw 0**（`## `、`- `、`> `、围栏之前）；视觉看着在标题/列表开头，实际一打字或 IME 组字就插到结构标记前（`修复## 标题` / `- ` 前插字），破坏块结构。这也是 B-02 的同源问题。
4. **拖动手柄位置**：`.blk-grip` 在块左上 `left:2px; top:2px`，悬停时六点 `⋮⋮` 像飘在标题上方的脏点（截图 1 红框内左上）；改成左侧 gutter 的 18×22 圆角按钮，悬停出淡底。

### 修复

- **新 `web/src/ime-overlay.ts::proxyAnchorFor`**：macOS WebKit 组字期代理 textarea 固定不动；非组字/非 WebKit 仍跟到预编辑末尾（保留 Windows WebView2 候选窗锚点语义）。`drawCaret` 用它替代无条件 `rect.left + w`。
- **`syncProxyFont(blk, src, off)`**：按 `sourceToDom`/`deepestSrcEl` 找光标所在元素（h2 26px 粗体 / strong / code），把其 font/letterSpacing 同步给代理 textarea 与 `preeditEl`；解决标题里预编辑 15px 过小、候选窗/光标偏。
- **CSS**：`#overlay z-index:30`、`.md-ime-preedit z-index:32` + **不透明 `background: var(--bg)` + 淡描边**（盖住旧字，不再把旧字笔画透出来）；pending 态仍透明。
- **`web/src/caret-entry.ts`**：`visualStartOffset/visualEndOffset` 跳过标题 `## `、列表 `- ` / `1. ` / checkbox、引用 `> `、Alert 标题行、代码围栏/缩进、表格首格；`jumpTo` local=0（大纲/块跳转）改落可见内容起点；`crossHorizontal` 左右进块用可见起止（代码块从下方进停在闭合围栏前；Shift 扩选基于可见 edge）。不再把光标放在 `## ` 前。
- **拖动手柄 CSS**：gutter 放置、按钮尺寸/圆角/悬停底色，不再飘在标题文字上方。
- 点击标题中间的光标映射本身经真机/调试日志核对是正确的（`caretRaw=4` → 截图绿条在 第/四 之间）；截图 1 的"光标在标题开头"来自大纲跳转/块入口 raw 0，已由 `caret-entry` 修复（跳转后直接打字/IME 会落在 `## ` 之后，标题结构保持 `## 修复第四节` 而非 `修复## 第四节`）。

### 真机复测（隔离 HOME/测试 vault，Sogou 拼音）

- 截图日志旧行为（修复前）：`ta:compositionend data=xiuf` → 新 `compositionstart` → raw `xiufu` 写入 `## 第xiufu四节`。
- 修复后（`docs/audit/2026-12-18/evidence/ime-active.png`）：标题中在 第/四 之间输入 `xiufu`，26px 粗体拼音 `xiu'fu` 带不透明高亮/下划线显示在光标处，光标在其右，候选窗紧贴候选条；无旧字高亮混淆。
- 提交后（`evidence/ime-committed.png`）：按空格选 `1 修复`，标题变 `第修复四节：表格`，大纲同步、草稿/文件落盘 `## 第修复四节：表格`；**没有原始拼音进文档**。
- 第二次"大纲跳转 → 直接在标题开头组字"复测期间桌面被用户切到 Lark 应用，焦点丢失导致未选词拼音按系统行为提交（文件 `## xiufu 第四节`）；这是切走焦点时的原生 IME 行为，不归因本修复；该场景的"跳转光标落在可见内容起点/不插到 `## ` 前"由 `caret-entry.test.ts` 与静态守卫覆盖，未取得干净真机证据。**焦点丢失即提交原始 marked text 仍未改变**（原生行为，未做取消组字）。

### 真机补充验证（后台 postToPid，不抢前台；截图见 `evidence/`）

用隔离 HOME + 重编译 debug `Mo`，Vite 1420；把 Mo 窗口移出后立刻用 NSWorkspace 把前台还给用户应用（Chrome）；后续 Cmd+N / 文字 / 回车 / Cmd+Z 通过 `CGEvent.postToPid` 直接发给 Mo 的 PID，**不激活窗口、不移动系统光标**（全程 frontmost 仍为 Chrome）。验证：

- **Cmd+N 新建**：后台发 Cmd+N → 新标签「未命名」0 字、已有 deep-main 标签保留；空白编辑区可接收输入（证明 postToPid 路径有效）。
- **LIVE-01 段尾 Enter 后 `- `（干净复测，未复现旧 bug）**：新文档输入 `# 我的标题` → Enter → `正文段落，测试 **加粗** 与 `代码`` → Enter → `- `。截图 `live01-enter-dash.png`：标题与段落保持原样，原段落未变列表；新行出现空列表项 `•`，状态栏第 5 行、29 字（源码 `# 标题

正文…

- ` 结构正确）。之后源码/草稿 `untitled-t2.md` 显示 `正文段落，测试 **加粗** 与 `代码`` 完整保留。
- **列表 Enter + 空项退出（真机）**：接上，在新列表项输入 `第一项` → Enter → `第二项` → Enter → Enter（空项退出）→ `普通段`。截图 `live-list-enter.png`：`• 第一项`、`• 第二项`，下方独立段落 `普通段`（不再粘回上一条变 `- 第一项普通段`，单条列表也不掉进空文档死态）。草稿 `- 第一项
- 第二项

普…` 结构正确。
- **撤销 burst 合并（真机）**：在段落 `普` 后输入 `xyz`（截图 `live-undo-burst-before.png` 显示 `普xyz`，42 字），按一次 Cmd+Z → 截图/草稿变回 `普`（39 字，`live-undo-burst-after.png`），三个字符一帧撤销。注：从 ZWSP 占位段开始输入的第一个字属于"替换占位"帧，不与后续纯输入合并；这是预期（`isBurstEdit` 只合并纯单字符插入/删除）。
- **真实中文 IME**：见上（`ime-active.png` / `ime-committed.png`，Sogou `xiufu` → 候选选 `修复` → `## 第修复四节：表格` 落盘）。
- **LIVE-01 此处干净复测通过，旧 bug 不再复现**（可能由前批 full/Enter/光标修复顺带消除）。

### 真机 WebView 注入探针 E2E（RPC，不抢前台）

用临时 Vite 配置（`/tmp/verify-deep/vite-probe.config.mjs`，不进仓库）把探针注入真实 debug `Mo`（真实 WKWebView + 真实 Rust 后端；isolated HOME）；通过本地 RPC `eval` 读取/驱动 DOM 与 `window.__md*` 调试钩子，键盘仍用 `CGEvent.postToPid`（前台始终是用户应用）。验证并发现一个真 bug：

- **长文结构编辑后 DOM 数量**：`deep-long1.md` 321 块；`scrollToBlock(160)` 后挂载 **29** 块；真实点击段中（selection=6）按 Enter 拆段 → `metaCount` **321→322**、焦点块 161、源码 `第 160 \n\n段：…`、DOM 挂载 **30** 块（不是 322）；编辑耗时 invoke≈20ms / apply≈1ms。CORE-03 `full → setBlocks` 真实链路成立，虚拟滚动保持视口挂载。
- **双长文标签切换（顺带发现并修复 tab-full 真 bug）**：
  - 首轮：长文 1 中 Enter 后 `meta=322`；切到长文 2（321 块，滚动 8241，焦点 110）再切回长文 1 → **`meta` 却回到 321、源码 322 块**，焦点块仍 161 但 proxy 内容是 `段：…`；随后输入 `Z` 按旧块表 `u16_start` 落到错误位置（测试盘文件在段 161 产生错位 `Z`）。根因：`applyEdit` 当前标签 `out.full` 分支只 `v.setBlocks(out.meta)`，没把 **`t.blocks`/`t.u16`** 换成新数组，切走/切回恢复旧块表。
  - 修复（`main.ts::applyEdit` full 分支）：`t.blocks = out.meta; t.u16 = { from:0, bias:0 }`，再/与 `v.setBlocks` 同步；`wysiwyg-hotfix.test.ts` 增加针对性静态守卫。
  - 复测（重置长文后）：长文 1 Enter → 322 块；切到长文 2 正常；切回长文 1 → **meta 322、源码 28915 含拆段、焦点 110、scrollTop 8217 恢复、proxy 是长文 1 内容、caret=block**；`postToPid` 输入 `Z` → 长文 1 在正确位置 `第 110 Z段：…`；再切长文 2 → 源码完全未变、无 Z。跨标签串写/旧块表问题消失。
- **真机表格 Enter**：打开主稿，找到第 4 节表格块（index 9）；点击首数据格「甲」左侧（selection 39）→ Enter；源码行变 `| <br>甲 | 1 | 第一行 |`；块仍为 `<table>`（`isTable=true`）、`td` 文本仍 `['甲','1','第一行','乙','2','第二行']`、`meta` 仍 13、无残行/整表降级。`<br>` 插入在点击映射的字符边界（点击字符左缘=字符前）。
- **真机全选视觉**：专注模式下 Cmd+A → `#content/#scroller.whole-selected=true`；overlay 出现 `.md-sel.whole-sel`（rect x324.5 y117 w776 h739，背景 accent 24%，pointer-events none）；所有块 opacity **1**（非 0.3）、`.md-caret display:none`、状态栏「已选中全文」+「已选 842 字」；Esc 后 class/选区带移除、caret 恢复、非焦点块回 0.3。截图 `evidence/live-selectall.png`（标签栏可见 deep-main/deep-long1/deep-long2 三标签）。
- **真机块拖动 + 单次撤销**：`deep-long2.md` 顶部块 0（标题）用合成 HTML5 DragEvent `dragstart→dragover→drop` 拖到块 2 上 → 源码前缀由 `# 长文标签 2\n\n第 1 段…` 变 `第 1 段…`（标题移到第 2 段后）；`meta` 321、挂载 30；**一次 Cmd+Z** 后源码与拖动前逐字节相同（`srcUndo===srcBefore`）。验证 `moveBlock` 单次 edit/单 undo 真实生效。
- **真机仍未覆盖**：真实中文 IME 在行内粗体/代码/源码模式、真机右键加列/合并/列宽拖动、真实长文滚动大跳变下的重排观感；这些由真 Chrome DOM/纯函数/Rust 测试覆盖，不等同真机证明。

## 5. 本轮未完成 / 已知限制

- **CORE-15** 混合 LF/CRLF 按区保持未做（仍全局 `crlf`）；容器行内链接定义已解析但容器块仍渲染空 `<ul><li></li></ul>`/空 blockquote（定义文字不显示）；紧跟另一条链接定义的缩进第二条定义（`[i]: url\n\t[e]: url`）仍漏扫；comrak 允许全角空格/NBSP 脚注标签，本实现按旧 CORE-08 口径拒绝空白标签；脚注定义内占位 ZWSP 未来帧未回溯改写。
- 表格 HTML 合并表不支持对齐/二次合并；内联 Markdown 转换是轻量实现；合并后 Enter 默认软换行；跨列表头格列宽语义；未做真机表格手测。
- 导出：独立 wikilink 不能真正打开笔记（`href="#"`）；front matter 导出展开不折叠；内联固定高度 HTML 估算仍偏；`deriveCharsPerLine` 短段/末行不满会低估 cpl；打印宽度随纸张收缩（非始终 colW）。
- 全选：点击正文列外空白不退选（既有行为）；无真机 WebView 全选测试。
- **真机未重跑**：真实中文 IME 在行内粗体/代码/源码模式；真机右键加行/列宽拖动/合并操作。列表 Enter/LIVE-01/撤销 burst/标题 IME/长文 DOM 数量/双长文标签/表格 Enter/拖动重排/全选视觉已用后台 postToPid 或注入探针在真实 Tauri WebView + Rust 验证；其余由 Rust 295 tests/fuzz、28 个 Node 脚本、338 条真 Chrome 断言覆盖；这属于验证缺口，不等于已真机证明。
- 本轮新增 Rust 与前端集成在真实 Tauri 上只做了启动/大纲/点击标题/IME 真机验证；长文结构编辑 DOM 数量未在真实 WebView 量测（Rust `full` + 前端 `setBlocks` 两侧单测 + mock）。
