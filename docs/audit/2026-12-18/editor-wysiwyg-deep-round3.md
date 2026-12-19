# 第三轮：第二轮深挖残留项修复（2026-12-19）

> 起点：`main` @ `b704e1c`（第二轮已修 P1/P2 批次）；本轮按用户要求把 [`editor-wysiwyg-deep-round2.md`](editor-wysiwyg-deep-round2.md) §1 列出的残留逐项修复。
> 提交：`ec2c468`（表格）、`4ee1e53`（Rust 内核 + 估算器）、`e7771c8`（输入/展开/纯图空块）、加本轮 `details` 展开态保活与文档提交。
> 方法：5 路并行（Rust defs/edit/outline、Rust blocks/meta、估算器、表格、输入/UX）；表格与输入在独立 worktree 提交后 cherry-pick 到 main，其余在 main 落盘后统一验证。证据：真实 Rust `Editor`/`render_block`/Chrome `offsetHeight`、真 Chrome + 真 `main.ts` mock IPC E2E（`/tmp/round3-input`、`/tmp/round3-estimator`）、真实 debug `Mo` WKWebView（隔离 HOME/vault，后台探针，未抢前台）。

## 1. 逐项修复结果

### 1.1 `<details>` / `<div>` 含空行容器被拆多块（UX2-04）✅
- **Rust `blocks.rs::merge_html_containers`**（`parse_slice_with_state` 末尾）：对以块级容器开标签开始的顶层 HtmlBlock（`details/div/section/article/aside/figure/figcaption/table/blockquote/ul/ol/li/dl/dt/dd/header/footer/main/nav/form/fieldset/dialog/center/pre`）做深度感知标签扫描（嵌套同名、注释、CDATA/声明、引号 `>`、`script/style/textarea/title` 原样内容、行内代码、围栏代码里的 `</details>` 不误闭）；闭标签跨块则合并为一个 HtmlBlock（闭标签后尾随注释留在块内、不重叠、未闭合容器不吞全文）。
- **结果**：`<details>\n<summary>标题</summary>\n\n内容一段\n\n</details>` → **1 块**，`render_block` → `<details data-src="0:49">\n<summary>标题</summary>\n<p data-src="33:37">内容一段</p>\n</details>`；`<details open>` 含列表同样 1 块且 `<ul>` 在 details 内；`<div>` 含空行段落 1 块；嵌套 details、两对闭标签、围栏内假 `</details>`、CRLF、内部编辑增删空行/列表/闭标签 + undo/redo 增量=全量均有 Rust 单测/fuzz。
- **前端细节**：`toggle` 事件不冒泡 → `content` 捕获监听 + `v.remeasure(当前块)`；否则展开后虚拟器仍按旧高排下一块，正文被下一块盖住、点击命中的是下一块（真机复现：block0 开 h70、block1 top 仍 141；remeasure 后 top 188，点击正文映射正确）。另加 **`detailsOpenMemo`**：按「文档路径+块序号+details 顺序+summary 文本」记住运行时展开态，块内编辑重渲染后恢复并 remeasure；改 summary 文本/换文档/换块序不套旧状态。
- **真机**：打开 fixture → meta 4；点 summary 展开：block0 h70、block1 top **188**（自动 remeasure）；点正文 `折叠正文一段` → sel 39、caret 可见（y145.6）；输入 X 后 details **保持 open**、正文 `折叠正文X一段`；再输入 Y → `折叠正文XY一段`、details 仍 open、block1 top 188、meta 4；闭合折叠态块高回 23 的原行为保留。

### 1.2 估算器 EST-02..09（`web/src/virtual.ts` + 真实 Rust meta）✅
- **新元数据**（`blocks.rs::BlockMeta`，`readU16` 保留，旧后端缺字段回退旧公式）：`front_matter/list_loose/list_item_chars/list_code_lines/table_rows/table_row_chars/table_row_breaks/table_col_chars/html_table/para_chars/has_media`。
- **EST-02 合并 HTML 表**：`html_table` 走行级表格公式（逐行 chars + `<br>`，内容比例列宽）；141px 实际：旧估 22.5 → **141.0**。
- **EST-03 非对称表 / EST-04 `<br>`**：`table_row_chars` 逐行而非全局 max 套每行；`table_col_chars` 按内容比例估列宽（长说明列放宽）；`table_row_breaks` 计单元格 `<br>` 行；空行只余 padding。`tableOneLong` 339/339.2、`tableLong` 190/190.3、`tableShortCols` 299/299.6、`tableBr` 190/190.3、`tableMocols` 141/141.0。
- **EST-05 列表**：`list_item_chars` 逐项 `ceil`、`list_loose` 项距、`list_code_lines` 代码块；`listLoose` 479/479、`listLooseWrap` 776/776、`listMulti` 824/823.7、`listWrap` 632/632、`listLongItems` 2117/2117、`listCode` 244/243.5。
- **EST-06 front matter**：`front_matter` 默认折叠 **27px**（展开态由 remeasure 校正）；`fmBig` 27/27、`frontMatter` 27/27。
- **EST-07 标定污染**：`deriveCharsPerLine` 改整数行交集 `(L-1)·cpl < chars ≤ L·cpl`（`L` 由高度取整，非整数倍/离群/`has_media` 样本剔除）；fallback 在交集内保持。`calText`、`calContam/paraImg` 均保持 cpl **45.09**（旧 38.56 / 26.98），280 字段落 est 225.9 vs 实际 226；图片高度本身仍缺 meta（`paraImg` 288 vs 47.7，已知限制）。
- **EST-08 引用/警告框**：`para_chars` 逐段 `ceil`；Quote 加 `paras*gap`；Alert 剔除标题并用内容宽（`colW-25`）折行、正文无段距、标题/正文同 14.5×1.7；`quoteShort/quote/quoteLong` 121/121.4、121/121.4、478/477.8；`alertLong` 266/265.9。
- **EST-09 杂项**：`est_chars==0` 的 HTML 块（纯注释/style/script）估 0；普通 HTML 用 15px/1.5 与 `colW/15` 折行；长标题按字宽折行（H1/H2/H3 长标题 130/130.4、110/110.2、83/83.2）；`list_metrics` 用单块 AST（围栏内 `- ` 不计、裸 `-` 计、`* * *` 不计）；多行 mo-cols 注释不进单元格。
- 真实 Chrome 最终 72 个 fixture 与上一轮重跑逐行一致，代表值均 ±0.6px 内（详见 `/tmp/round3-estimator/REPORT.md`、`out/comparison.md`）。

### 1.3 表格 F-06 / F-09 / F-10 / F-11 / F-12（`markup-edit.ts` + `main.ts` 表格接线）✅（其中 F-06/F-12 为安全降级）
- **F-06 引用/列表内嵌表 + header/sep 格数**：`isTable` 仅接受顶层表（所有含 `|` 行 ≤3 空格缩进，拒绝 `>`、列表项前缀等），header 与分隔行格数必须一致；`isHtmlTable` 仅接受顶层 `<table>`；所有表操作对容器表安全返回原值/空；`wireTable` 早退，容器表不再生成列宽手柄/框选监听；右键菜单只给提示「引用/列表内的表格暂不支持表格操作」，不提供加行/列/删行/对齐/合并。
- **F-09 colspan 内插列**：新增 `htmlInsertBoundary` 不动点：boundary 落在任意行跨列格内时推进到这些跨列格右边界最大值，所有行统一在同一视觉列插格；`tableInsertColTarget` 供 caret 回调按视觉列落新格；`<colgroup>` 与 `mo-cols` 同 boundary 插 0。B1 例真 Chrome：新 th 与新 td left 相同、AB 仍跨 0–1 且 2 在其右半、C/3 对齐、colgroup 4 col `[0,180,0,0]`、输入落新格。
- **F-10 合并内联保真**：alt 纯文本化（`a\|b`→`a|b`、`*a*`→`a`、代码/链接/HTML 标签处理）；`[[Note\|alias]]`→`[[Note|alias]]`；单 `~del~` 与 `~~` 均 `<del>`（`~~~`/`~~~~` 保持字面）；`<a name>` 安全保留且不悬空 `</a>`；link title 安全输出 `title`；90+ 语料对照 comrak 目标项一致，现有 XSS 断言全过。
- **F-11 表尾 `mo-cols`**：`tableColWidths` 只认最后表格行/`</table>` 之后、仅空白间隔的整行注释（支持空行后/多行/多条取最后）；`tableSetColWidth`/`htmlSetColWidth` 只删表尾注释，不再删单元格内字面 `<!-- mo-cols -->`；`tableAddRow` 插在最后表格行后、空行/注释前；真实 Rust 验证表+空行+单/多行注释 addRow/setWidth 后仍是 **1 个 Table**。
- **F-12 嵌套 `<table>`**：`isHtmlTable` 要求仅一个 `<table>`；嵌套表上所有表格操作安全 no-op，不接线/不显示表格项，不再把新行插进内层表/给内层加空 td。
- **只读**：`wireTable`/`mutateBlock` 只读早退/拒绝；`setReadOnly(true)` 清 `cellRange` 与 `.col-resize`，`setReadOnly(false)` 重挂补回；只读右键只显示提示；contextmenu 不再为容器/嵌套/只读表维护框选。
- 真机：容器/嵌套块 `.col-resize` 为 0（全页仅普通表 2 个手柄）；右键 quote/list/nested 表菜单含「引用/列表内的表格暂不支持表格操作」且无表格编辑项，普通表含左/中/右对齐、下方加一行、右侧加一列、删除此行。
- 真 Chrome `table.html` **49/49 ok**；Node `table-deep` 新增容器/嵌套/colspan/alt/wiki/tilde/comment/readOnly 断言全过。

### 1.4 Rust 增量/状态（R-05/R-08/09/10/11、R-12、R-13、R-14、R-15）✅
- **R-05**：`starts_block`/`line_kind`/脚注续行终止纳入 `is_math_fence`；脚注不再吞 `$$`，math 开闭对称；全量/增量一致 + undo/redo/fuzz。
- **R-08**：`refresh_defs` 加 `region_in_def_run`（向上≤64行找 `line_looks_like_def` 头），多行目标/标题由非法变合法（去空格、补引号）及撤销均重扫。
- **R-09**：`defs::is_alert_line` + 编辑前后 Alert 标记行对比，`[!NOTE]`↔普通 Quote 两方向触发重扫。
- **R-10**：`verbatim_kind`/`tail_verbatim_changed` 先剥容器前缀（`>~~~`/`- ``` ` 等），容器行引入围栏触发重扫。
- **R-11**：编辑触达文末非空连续段且有脚注 end 在段内 → dirty，EOF 追加 `]` 后 end 正确。
- **R-12**：删除 `has_placeholder_insert_history`（undo+redo 任意帧即算）；仅当尾部 ZWSP 沿 undo 栈反向对应到仍生效的占位插入帧末尾才刮；`x\u200b` Enter→undo→scrub 现 `false` 保留 `x\u200b`；未撤销占位/中间占位/多占位既有行为保留。
- **R-13**：`used_labels` 去重 + `patch_footnote_value` 已有 `value` 时跳过，自引用脚注只输出一个 `value="1"`（含非 ASCII/多次引用）。
- **R-14**：Heading `est_chars` 剥 ATX/闭合 `#`/Setext 下划线（`# 标题`/`## 标题 ##`/`标题\n===` 均 2）；`list_metrics` 改单块 comrak AST（围栏/缩进代码 `- x` 不计、裸 `-` 计、`* * *` 不计）；多行 `mo-cols` 注释不进表格单元格。
- **R-15**：`outline.rs` 用 Text 节点 sourcepos 取原文：`[[页面]]`→`页面`、`[[页面|别名]]`→`别名`、`==高亮==`→`高亮`；行内代码保留原文；`\[\[…\]\]`/`\=\=x\=\=` 保留可见字面；实体/转义/强调/删除/链接/图片 alt/脚注现有行为保留。
- **F9 空/同文 edit**：`edit_with_merge` 在 EOL 归一后 `removed == inserted` 短路（不压 undo 帧、不清 redo、不重扫 defs、不破坏 merge_tail）；配合前端 no-op 短路。
- **Fuzz**：`edit_fuzz` 加入 R-05/08/09/10/11/13 语料 + `DefSig` 加脚注 end；`MD_FUZZ_SEEDS=200 MD_FUZZ_STEPS=120` 通过；`/tmp/audit2-rust` 复跑 350×100×3 **TOTAL bad=0**（旧 7 个失败种子全过）。

### 1.5 输入 / WYSIWYG 残留（UX2-07、F10、F1、F7）✅
- **UX2-07 嵌套行内标记展开保真**：新增 `web/src/inline-reveal.ts`：`revealProjection/planReveal/replaceWithReveal` 基于源码投影递归展开；内层格式元素（strong/em/code/del/a/mark）保留原节点并递归，全部 Markdown 语法进 `.md-mark`，实体/转义按解码显示；`syncInlineReveal` 支持内层光标保持外层展开；`caret.ts` 展开态按 `revealProjection` 映射。真 Chrome mock E2E：`**粗体 *斜体* 后**`→marks `["**","*","*","**"]`+em 保留；`**粗体 \`code\` 后**`、`~~删除 *斜体* 后~~`、`[**粗体** 链接](url)`（marks `["[","**","**","](https://e.com)"]`）、`[&copy; 链接](url)` 文本 `[© 链接](url)`、点 ©/空格/]** 映射正确、移出恢复；36 条 reveal 断言 + caret.html 202 ok 全过。
- **F10 burst 边界**：`Proxy` `beforeinput.inputType=insertFromPaste/...` 标 paste；`onInput(reason)` → `commitInput/commitSource`；`burstMerge(reason, base, diff)` 仅 `reason==='input'` 且非粘贴走 `isBurstEdit`；`isNoopEdit` 短路；`gotoTab` 仅当目标标签有未闭合链时置 one-shot `breakMergeNext`，切回后第一笔 `merge=false` 清 Rust tail。E2E：`hi`+单字 IME `你` → undo1 只删 `你` 得 `hi`；单字粘贴同；`hi`+单字 IME 后键入 `ab` 自成 burst；A `ab`→B `xy`→A `c`：undo1→`ab`、undo2→空，B 仍 `xy`；Backspace 连击仍合并；Ctrl+0 普通段落不发 edit、Cmd+Z 直接撤销 `hello`。
- **F1 剩余纯图/空列表/空标题/空任务/空引用**：`fallbackCaretElement` 同区间取更深元素、`atomCaretRect`（img/svg/hr/input 左右缘）、`fallbackCaretRect` 用真实行高/元素矩形、`deepestSrcEl` 严格包含优先（边界归后一字符/父块）、`domToSource` 空块/原子/纯图几何回退、`sourceRangeRects` 原子矩形兜底、CSS 空任务 `li min-height: var(--md-line-h)`。真实 Chrome mock E2E（41 断言）：纯图点右/左 → caret 在图右/左，输入成 `![alt](x.png)x` / `y![alt](x.png)`；`[![alt](img)](url)` 两端正确；空 H1 caret 51.2/预编辑 40px 700/提交 `# 你`；空列表 16.5px/提交 `- 你`；`- a\n- ` 点空第二项落对行并得 `- a\n- 你`；空任务提交 `- [ ] 你`；空引用预编辑 16px/提交 `> 你`；空代码模板仍 sel4 合法。
- **F7 行内边界字体**：边界归后一个文本节点/父块；`` `代码`尾 `` 光标在 4 → 代理/预编辑 16.5px/400、caret 高 23（原 14.19px/16px/8）；`**粗**尾` 边界 400、内部 700；em 后为 normal（非 italic）；全部 Chrome E2E 11 断言通过。
- **真机 Tauri 复测**：纯图 `![示例图片](pic.png)`（真实 160×80 PNG）：点图右 → sel16/caret 在图右 x501.5 高 80，输入 x → `![示例图片](pic.png)x`；点左 → sel0/caret 左；空 H1 点击 → sel2、caret 可见 44px、代理字体 `700 34px/44.2`，输入 A → `# A`（非首块 H1）；空列表点击 → sel2/caret 30px/16.5px，输入 B → `- B`；空任务点击 → sel10/caret 30px，输入 D → `- [ ] D`；空引用点击 → sel2/29px/16px，输入 C → `> C`。真实 WebView 点击 `**粗体 *斜体* 后**` 的斜体 → `<em class=md-inline-reveal>` 保留，marks `*`,`*`，caret 可见。

## 2. 验证汇总

- **Rust**：`cargo test --lib` **327 passed, 0 failed**；`cargo clippy --all-targets -- -D warnings`、`cargo rustc --lib -- -D warnings` 通过；旧 fuzz 复跑 bad=0。
- **前端**：`npx tsc --noEmit`、`npm run build` 通过；`npm test` **29 个脚本**（新增 `inline-reveal.test.ts`）0 失败；`npm run test:browser` 真 Chrome **491 ok / 0 FAIL**（第二轮 360 → +131：表格 49、caret 202、估算/导出/布局等）。
- **估算器真实测量**：72 fixtures（真实 Rust meta × 真 Chrome）最终与上一轮重跑逐行一致，EST-02..09 代表项见 §1.2。
- **真机 Tauri**：debug `Mo`（隔离 HOME `/tmp/verify-deep-home`、vault `/tmp/verify-deep-vault`、后台探针，Chrome/ChatGPT 始终前台）验证 details/div 合块 + 折叠 + 展开态编辑保活、纯图左右 caret/输入、空 H1/list/task/quote caret/字体/输入、嵌套 strong→em 展开、容器/嵌套表无手柄/不可编辑菜单。测试后 kill 自有 Mo/Vite/RPC、恢复 localStorage（17 键）并清理临时 fixtures。
- **CI**：`9e01d48` 在 Windows debug 下 `doc::defs::tests::整篇重扫耗时` 偶发 2007ms 越过 2000ms 阈值（macOS 同题基线 577ms/当前 538ms，非性能回归；同时把 `ref_def_ok` 找重叠块改二分并省分配）。`87e47ba` 把冒烟阈值调至 3000ms（仍能挡住 10s+ 真回归）；该提交静态检查 + ubuntu/macos/windows 三平台测试均 **success**，打包任务最后检查时进行中（以 GitHub Actions 最终状态为准）。

## 3. 仍存限制 / 未做（诚实记录）

1. **F-06/F-12 选择安全降级而非完整支持**：引用/列表内表格、手写嵌套表仍正常渲染阅读，但**不提供**表格加行/列、删除行、合并、对齐、列宽手柄/右键项（右键显示不支持提示）；通用块命令仍可作用其所在 quote/list/HTML 块，可能改变块结构（可撤销/重做）。要实现容器表前缀感知编辑或嵌套表 depth-aware 解析需另立需求。
2. **估算器仍为估算**：无图片尺寸字段（`paraImg` 288 vs 47.7）；katex/mermaid/display math 缺语言/类型 meta 仍按普通代码/段落（`katexFence` 44 vs 75.2、`mermaidFence` 265 vs 121.7）；拖过列宽的表无 `table_col_widths` 字段，表格列宽按内容比例推（普通/合并 HTML 表 72 样本 ±0.6px，但长内容 + 窄拖列可能偏）；多段列表项/多代码块列表、引用内代码块仍近似；展开态 front matter 若未挂载短暂按折叠 27；首屏标定仍只一次（已排除媒体/离群，后续长段不重标）。
3. **Rust 增量**：R-08 续行检测为保守启发（多行定义后紧跟的无空行段落里打字会触发重扫 defs，正确性安全、略增开销）；R-15 双反斜杠 `\\[[页面]]` 极端写法与前端折叠不一致；R-13 自引用回退箭头只删第一个（视觉已有内容引用，不算死链）。
4. **输入/展开**：切标签 one-shot `merge=false` 后，回 A 的第一个字符 `c` 自成帧，后续 `de` 合并（`ab | c | de`），不恢复“c+de”一帧；`isNoopEdit` 前端短路 + `edit_with_merge` Rust 短路，但未逐一审计所有直接 `invoke('edit')` 路径；展开态光标进入内层 em/code 只展开内层（外层标记隐藏，外层样式仍在）；硬换行/裸 HTML 内层节点以 `.md-mark` 原文字面显示（不保留 `<br>`/img 节点）；普通单击链接仍打开 URL（⌥ 单击编辑，旧行为）；真实中文 IME 守卫后未用真 Sogou 重跑（仅 Chrome 合成 composition + 真 main.ts，加上前轮真机证据）。
5. **`<details>`**：`open` 仅运行时 memo（不写回源码），改 summary 文本/换文档/清缓存后回源码默认；内部首行 Markdown 行内语法在 raw HTML 块按原样显示（comrak HTML block 语义）；`<details>` 内 Markdown 表不参与估算器表公式（粗估）。
6. **表格**：只读动态切换/`setReadOnly(false)` 重挂补回手柄为静态 + mock 断言，未真机切只读；`<tfoot>`/病态全 rowspan 覆盖行插列几何未逐一测；`tableInsertColTarget`/colspan 多步跨列仅 B1/多步样例 Chrome 断言。
7. 真实 GPU/高缩放/性能：未重做 16k 病态性能基准与全量真机长文滚动测量。
