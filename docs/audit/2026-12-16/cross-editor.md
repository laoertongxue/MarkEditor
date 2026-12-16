# 交叉复核 D：editor-core 复核 ui-visual + data-platform

- 复核人：editor-core；基线 `737c508`，只读，不改仓库（除 /tmp 报告外）；未启动 GUI/网络。
- 阅读对象：`/tmp/polish-audit/ui-visual.md`、`/tmp/polish-audit/data-platform.md`（及自己的 `editor-core.md`）。
- 方法：逐条回到当前代码核对证据/推导；对能脚本验证的做独立探针（`/tmp/audit-editor/fm-probe.mjs` 等）；UI 视觉条目以 CSS 盒模型/flex/z-index 静态推导复核，不重复真机截图工作。
- 说明：编号以**最终版 editor-core.md** 为准（初稿编号如有不同，在对应条目注明）。以下“成立”=证据/结论复核通过；“部分成立”=主结论成立但证据/数字需修正；“重复”=与 editor-core 已列问题重叠，建议合并；“待复核”=本次仍无法静态定论。

## 一、ui-visual 条目复核

| 条目 | 结论 | 复核要点 / 修正 |
|---|---|---|
| UI-01 标签页无 tab 语义/键盘不可达 | **成立（确认）** | `ui.ts:17-66` 确认 `div.tab`、`span.tab-x`、`div.tab-add` 仅 onclick；无 role/tabindex/keydown；`#tabs` 无 role。独立于 editor-core；与 ED-11（⌘A/⌘W 等全局快捷键在输入框/对话框被抢）是互补的两层：标签栏本身也不能键盘操作。P1 合理。 |
| UI-02 设置页右上「完成」实为 abandon | **成立（确认）** | `ui.ts:461-465` closeBtn textContent='完成'/title='保存并关闭 (Esc)'/onclick=abandon()；`ui.ts:1110-1130` 页脚 saveBtn 才 finish()；`1476-1478` requestClose→abandon。用户改设置点右上「完成」静默丢弃。与 ED-11 叠加：设置页输入框没有 stopPropagation，⌘A/⌘W 还会穿透到文档级。（另：`--ink/--mono` 问题见 UI-07。）P1 合理。 |
| UI-03 `--fg-faint` 对比度不足 | **成立（按 token 计算）** | `--fg-faint:#8b9094`；对白/`#f6f8fa` 约 3.2/3.0:1，多处小字 10.5–12.5px；`#a2a7ac` 图标约 2.28:1。属视觉/可访问性，与 editor-core 无重复；建议并修 `--fg-faint` 前先跑全量引用。 |
| UI-04 多标签/长标题不省略、`+` 被挤出 | **成立（静态；主结论确认）** | `style.css:191-230` `.tab{flex:none;white-space:nowrap}`、`.tab-name{overflow:hidden;text-overflow:ellipsis}` 但无 max-width/min-width:0；`5011` `#tabs{max-width:none;flex:1;overflow-x:auto;scrollbar-width:none}`；`ui.ts:54-64` `+` 是滚动容器内最后一个子项。`.tab` 宽度=完整标题 → 长标题/多标签把后续标签与 `+` 推出可视区；`scrollbar-width:none` + 无左右按钮/渐隐，**很难发现可滚动**。修正两处表述：①“鼠标滚轮无法滚动”过绝对，触控板横滑/Shift+滚轮/部分环境普通滚轮可能横向滚，准确说法是“无可见滚动条与引导，普通竖滚轮不保证”；② `.tab-name` 的 ellipsis 实际不会触发（无宽度约束），不是“省略失败”而是“永远不会省略”。建议同报告：`.tab{max-width:180px;min-width:0}`、`.tab-name{flex:1;min-width:0}`、`.tab-add` 移到滚动区外；P1/P2 可接受（多标签核心路径，建议 P1）。 |
| UI-05 760px 窄窗无响应式 | **部分成立（主结论成立，数字/条件修正）** | (`tauri.conf.json` minWidth=760、minHeight=480 确认；新外壳只有 `@media(max-width:980px){#outline-panel{width:200px}}`，无反窄窗规则)。正确计算：760 宽时 sidebar 280 + outline **200**（980 断点，不是 236）+ split/border ≈4 → mainpane ≈276；`#content` 宽 = min(colW+32=776,100%) ≈ 276；`.blk` padding 16×2 → 正文约 **244px**（不是固定 744 变 240，744 只是 `--md-col-w` 上限）。sidebar 拖到 420 时 mainpane ≈136，正文约 **104px**；`#icon-sidebar` 在 `data-sidebar=1` 时隐藏，docbar 可见动作 4 个（outline/source/split/more=4×30+gap≈126）+ padding 36 + gap 12 =174 > 136 → 溢出/压住。**结论成立**：无窄窗断点、300px 左右主区不可用；修正“压到 140px”为“默认约 276px 主区/244px 正文；极值约 136/104px”。与 editor-core 关系：窄窗是窗口 resize，会走 `window.resize` 120ms 防抖 `v.relayout()`，故不叠加 ED-03 的“列宽变了不标定”；但边拖 sidebar（pointermove 只 `v.update()`）会叠加 ED-03。旧 820 断点规则未删除（UI-15）。建议 P1 或 P2 高优。 |
| UI-06 每块/每条列表常驻拖拽把手 | **成立（确认；证据修正）** | `main.ts:6982-7015` `wireBlockGrip` 给每个 `.blk` append `button.blk-grip`（`position:absolute;left:2px;top:2px;opacity:.35`，`.blk:hover` 才 1），并给每个 `li` prepend `button.li-grip`；`style.css:4856-4875` 确认。**修正**：`.li-grip` 没有 opacity 规则，是常驻**全不透明**（不是 35%）；`.blk-grip` 才是 .35。`button` 默认进 Tab 序，每个挂载块/每条 li 多一个焦点站（约 100 个挂载块即多 ~100 个 Tab 站），`title` 是唯一可访问名（“⋮⋮/⋮”）。与 editor-core 强相关：`li-grip` 被 prepend 进新任务列表后，在 `li:has(> input){display:flex}` 下成为 checkbox 前的第一个 flex item，即“⋮ ☑ 文本”，叠在 ED-05 的横向错排上；隐藏 `.li-grip` 或限定非任务 li 可同时缓解。P2 合理。 |
| UI-07 `--ink`/`--mono` 未定义 | **成立（确认）** | 全文件无 `--ink:`/`--mono:` 定义；`--ink` 用于 `style.css:3207/3485/4151` 无 fallback 的 `color-mix` 背景（3 个遮罩失效）、`4888` `.math-edit { color: var(--ink) }`；`--mono` 用于 8 处 font-family。与 editor-core 关系：`math-edit` 的 `--ink` 失效会让公式编辑文字继承颜色；修 ED-08 公式编辑时一并改 `--fg`。无重复，建议 P2。 |
| UI-08 大纲项 div 不可聚焦/当前项弱 | **成立（静态）** | `ui.ts:258-330` 大纲 row 是 div+onclick；`style.css:5039-5042` `.outline-row.cur` 先、`[data-level='1']` 后且特异度相同 → h1 行 `cur` 无视觉差异；h2–h6 的 cur 有 fontWeight/color 变化。关闭按钮小/淡。独立于 editor-core（大纲跳转另见 ED-03 分栏/ED-15 估高）；P2 合理。 |
| UI-09 状态栏三模式按钮过小 | **成立（按 CSS）** | `style.css:995-1029` base `button.status-chip{padding:2px 10px 2px 22px;border:1px}` + `#statusbar .status-chip{font-size:11.5px}`；行高按 body 1.5 计算≈17.25+4+2≈23.25px（即使按 normal 也更小），<24px；未激活 `--fg-faint` 3.03:1。与我们的 ED-12（横幅）无冲突；属于新状态栏布局，建议随 UI-03 一起修。P2 合理。 |
| UI-13 welcome z-index/短窗裁切 | **部分成立（主结论成立，细节修正）** | `#welcome` 后置规则 `z-index:15`，topbar 20/docbar 19（`style.css:85-108,5053`）；`#welcome` position:absolute inset:0 无 overflow-y；`updateWelcome`（`main.ts:1734-1754`）只切 hidden/scroller，不隐藏 topbar/docbar。**修正**：“空标签栏”不准确——`newDoc()` 已建 `未命名` 标签，welcome 显示时 topbar 是“未命名”标签+`+`，docbar 显示“未命名”+动作行，它们压/盖在 welcome 上；短窗（minHeight 480→主区约 454）内容总高（brand≈165+actions≈147+folder≈32+notes≈84+gaps≈96+padding 80 > 500）会被居中裁切且不可滚。**结论成立**（welcome 不干净、短窗裁切）；与 ED-12 同属新外壳层叠/布局问题但根因不同，建议一起修。P2 合理。 |
| UI-18 状态栏中间空槽两条竖线 | **成立（P3）** | `.status-center` 始终有左右 `border`（`style.css:951-963`，5048-5050 改色不改存在）；`#status-perf` 平时空；截图 x≈683 两竖线。与 editor-core 无关；修法 `:has(#status-perf:empty)` 或 JS class 可行。P3 合理。 |
| UI-21 无 prefers-reduced-motion | **成立（P3）** | 全文件无 `@media (prefers-reduced-motion: reduce)`；`.md-caret` 1.05s 无限闪烁（约 2407-2410）、`.tree-chev` .12s transition（4981）仍运行。与 editor-core 无关（光标/过渡属视觉）；建议加全局 reduce 规则。P3 合理。 |
| UI-15 旧主题/旧 CSS 残留 | **成立，与 ED-16 部分重复** | UI-15 的 `[data-theme='dark']`、重复 `#topbar/#docbar/.tab`、隐藏 theme-card、旧 820 媒体查询等，与 editor-core **ED-16**（alert 五类背景被末尾 generic 覆盖 + 旧字号/旧主题死规则 + 任务列表重复规则）重叠。建议合并为一个“样式层叠/残留清理”问题；但保留 ED-16 的独有证据（`#content .markdown-alert{background:var(--code-bg)}` 覆盖五类 alert 背景、H4/任务 margin 估算漏改）。P2 合理。 |
| UI-16 硬编码色/阴影 | **成立；与 ED-13/ED-16 部分相关** | `brand-ver`/`tree-note`/dock/阴影/checkbox/`mark` 硬编码确认；与 UI-03 对比度同源，建议一起处理。与 editor-core 的 ED-16（alert 背景/任务 checkbox 重复规则）相邻但不是重复问题。P2 合理。 |
| UI-17 设置页无 modal 语义/焦点圈禁 | **成立（静态；与 ED-11 强相关）** | 设置页 `#settings-page` 无 role=dialog/aria-modal/inert；`main.ts:2516` Esc→requestClose；结合 ED-11：设置页输入框的 ⌘A/⌘W 可穿到文档，且 Tab 可跑出到背后主界面；建议同一轮修：modal 语义 + `#app inert` + 文档级 handler 判断 settingsPanel.visible。P2 合理。 |

### ui-visual 中与 editor-core 的关系小结
- **无冲突**；UI-05/06 的直接/间接编辑后果补充了我们的 ED-03/ED-05：窄窗/边拖 sidebar 改列宽影响虚拟化估高（UI-05 × ED-03）；`.li-grip` 进入任务 li 的 flex 排布（UI-06 × ED-05）。
- UI-07 (`--ink`) 应在 ED-08 修 `.math-edit` 时一起；UI-15 与 ED-16 合并；UI-13 与 ED-12 一并处理欢迎/提示浮层。
- UI-10/11/12/14/19/20 未逐条重核（主要是视觉/键盘可访问性，已由 ui-visual 截图+代码确认；不影响 editor-core 结论）。

## 二、data-platform 复核（编辑/性能/数据相关）

| 条目 | 结论 | 复核意见 |
|---|---|---|
| DP-03 自动保存/草稿只在空闲 N 秒触发 | **成立（确认，重要）** | `main.ts:1803-1810` `scheduleIdle()` 每次 `clearTimeout` 重设定时（autosaveSecs>0 ? autosaveSecs : 10）；`applyEdit` 的三个出口 `2991/3025/3065` 都调 `scheduleIdle()`；`runIdle`（2030-2038）才 `writeDrafts()/runAutosave()`；`runIdle` 自身不重排下一次，只等下一笔 edit。连续打字（每次输入<间隔）永远不落草稿/不保存；自动保存设为 30/60s 时草稿间隔也被拉长（同一 `autosaveSecs`）。README:64「自动保存关闭时也每 10 秒写草稿」与实现（距最后一次按键 10 秒）不符。**独立 P1**；与 ED-20（关闭窗口竞态）是同一安全主题的两个不同缺口，建议一起修：`scheduleIdle` 改为周期 + maxWait（不因每键重置），草稿与自动保存各自上限；ED-20 则关窗前 `await editTail`。无重复。 |
| DP-05 Word 导出嵌入任意绝对路径 | **成立（确认）** | `docx.rs:481-524` 确认 `resolve_image` 只拒空/`..`/http(s)；`doc_dir.join("/Users/...")` 在 Unix 直接绝对路径，`std::fs::read(&path)` 后把内容塞进 zip media；未检查扩展名/`canonicalize`/`contained`。与 `media.rs::read_image_in_doc` 的边界策略不一致；影响第三方 .md 导出 Word 的数据外带。P1 合理；修法直接复用 media 的 canonicalize+contained+扩展名白名单，并补绝对路径/符号链接测试。editor-core 无重复。 |
| DP-06 重命名/另存为后历史/标签/草稿/同步状态挂旧路径 | **成立（确认）** | 核对 `lib.rs:564-613`：`rename_document` 只 `fs::rename`、grant 迁移、`s.path=new_key`（并处理大小写/已开标签/同路径）；未迁 history（`history.rs sha256(path)` 目录）、notes-meta（canonical path）、s3 sync state（canonical path）、draft（前端 FNV(path) / untitled key）。前端 `renameCurrentDoc`（main.ts:4049-4082）只更新 recent/reading/sessionStorage/rememberReading；`doSaveAs`（3940-3968）只 `delete readingViews[oldPath]`。旧历史/星标/标签/草稿残留成立；同时 `DP-17` 的 notes-meta 只增不减、`DP-15/ED-09` 的草稿键生命周期是其子集/相邻，建议合并成“路径变更时的应用数据迁移”专项（但保留各自复现场景）。P2 合理。 |
| DP-08 外部修改检测同 mtime+len 直接放行 | **成立（确认逻辑；触发依赖保留 mtime 的工具/粗时间戳）** | `files.rs:133-152` 核对：`if stamp.mtime == mtime && stamp.len == meta.len { return Ok(()) }`，只有 mtime 或 len 变化才 `fs::read`/`fingerprint`。同 mtime+同长度内容变化（rsync -t/备份还原/粗粒度 FS 2s 内）会静默覆盖外部修改；属于数据保护缺口。P2 合理；建议同长时始终 hash 或至少当 mtime 相等时读盘。与 DP 的“核对过没问题·外部修改默认拒绝”不矛盾（默认只覆盖 mtime/len 变化情形）。无重复。 |
| DP-11 「打印…」用 export HTML 丢图/公式/高亮 | **成立（确认）** | 核对 `printDocument`（main.ts:4656-4664）→ `invoke('doc_html')` = Rust `app::export::export_html`；`exporter.printHtml`（exporter.ts:19-47）把该 HTML 写 iframe 后 print，不注入 `<base>`/data URL；`export.rs:1-4` 自述图片相对路径、不内嵌；`export.rs` CSS 无 `.hl-*`/KaTeX；`doc_html` 公式只剩 `[data-math-style]` 的裸 TeX（`sanitize_html` 也不保留/渲染 KaTeX）。打印丢本地图/公式/高亮成立。与 ED-17（直出 PDF 的前端舞台）及 DP-12（HTML 导出文件）是三条不同导出路径，不重复；建议打印也复用 `preparePrintStage`（KaTeX/Mermaid/图片已渲染）或把 data-url/CSS 注入。P2 合理。 |
| DP-12 HTML 导出并非真自包含 | **成立（确认）** | `export.rs:73-98` 只把 `render_block` 结果 sanitize 拼到固定 CSS；`export.rs:1-4` 注释明确图片相对路径；无 `.hl-*` 规则、无 KaTeX；公式是 comrak `math_dollars` 的 `[data-math-style]` 裸文本（前端才渲染）。README「自包含 HTML」应改文案或导出时内联图片/公式/高亮。与 ED-17（PNG/PDF 舞台 CSS 不一致）相关但不同产物；可合并为“导出与编辑器视觉不一致”总项但需保留 DP-12 的 HTML 证据。P2 合理。 |
| DP-14 分页 PNG 覆盖同目录已有 `-2.png` 等 | **成立（确认）** | `lib.rs:950-978` 确认：只弹一次保存框，`pages[0]`→path，`pages[1..]`→`parent.join("{stem}-{i+1}.png")` 直接 `atomic_write`，不检查存在、不二次确认，只返回首张路径。已有 `report-2.png` 会被静默覆盖；中途失败留半套。与 ED-17（PNG 视觉不一致）不重复；P2 合理（数据覆盖，建议升到 P1？至少 P2 高优）。 |
| DP-15 未命名文档保存后草稿永不删除/欢迎页堆积 | **成立（确认），与 ED-09 部分重叠但需分开修** | 核对：`doSaveAs`（main.ts:3940-3968）成功只改 t.path，没有 `delete_draft`；`saveTab`（1197-1231）仅 `t.path` 分支在保存后 `delete_draft(draftKey(t))`；未命名 `saveTab` 走 `doSaveAs` 后直接 return，而此时 `draftKey(t)` 已是新路径 FNV 键≠旧 `untitled-tN`；`openUntitledDraft`（6357-6366）也不删旧 key。`drafts.rs` `list_untitled` 排序后 `truncate(5)`、无删除 UI。**关系**：我 ED-09 是恢复时新 tab id 与旧草稿 key 不一致导致覆盖/残留；DP-15 是另存为时旧 untitled key 不删+列表截断。两者应合并为“草稿 key 生命周期”一个专项，但保留两套复现（ED-09 覆盖/丢、DP-15 残留/隐藏）；单修任一不够。P2 合理（ED-09 我标 P1，建议合并后按 P1 处理）。 |
| DP-16 标签/星标只写 notes-meta，不读 front matter | **成立（确认，需轻微措辞修正）** | 核对 `notes.rs:67-78` `list` 只用 meta；`onSetDocTags`（main.ts:4793-4812）确实先 `applyDocumentText(t, tagsToFrontMatter(text,tags))` 改内存（保存后确实会写 front matter），再 `updateNote`→`set_note_meta` 立即落 notes-meta；`onWriteFrontMatter`（4785-4791）只改内存；星标（4494）只写 notes-meta；`notes.rs` 不解析 YAML front matter。因此“标签写进 front matter 可随文件带走”是**部分实现**（手动/保存时写入文件），但应用读标签/星标只认 notes-meta，换机/仅文件同步不识别；`onTags` 在 library 中无调用点的死回调核对成立。P2 合理；建议 `notes::list` 解析 front matter tags（与 meta 合并/优先文件）或 README 明确“仅本机”。与 DP-17、DP-20、ED-09 邻近，不重复。 |
| DP-17 notes-meta 只增不减 | **成立（确认）** | `notes.rs:223-244` `set_meta` 仅在 tags 空且非星标时 remove 当前 key；`notes::list` 不清理不存在/不在 root 的 key；未在 `trash_path`/`rename_document`/切 notes_root 时同步；同名新文件会继承旧条目。P2 合理；与 DP-06（路径迁移）相关但独立（DP-17 即使不重命名也在库内残留）。 |
| DP-20 tagsToFrontMatter 不转义 YAML/换行/水平线开头误判 | **成立（确认，已独立脚本复现）** | `/tmp/audit-editor/fm-probe.mjs`（用真实 `markup-edit.ts`）：tags `['a: b','[x]','true','2024','a #b']` 原样输出 `- a: b`、`- [x]`、`- true`、`- 2024`、`- a #b`（YAML 类型错/注释截断）；CRLF 文档输出 `"---\r\ntags:\n  - 日记\n\ntitle: t\r\n---\r\nbody\r\n"`（混 LF + 多空行）；`---\n\n正文\n\n---\n\n结尾\n`+标签后正文被吞进 front matter（输出 `---\ntags:\n  - x\n\n正文\n\n---...`）。成立；P2 合理。与 DP-16 联动（front matter 一旦被外部解析，类型错误更严重）。 |
| DP-22 多文件打开只开第一个/拖放扩展名 | **成立（确认）** | 核对 `lib.rs:1497-1515` 单实例：`pending.extend(files)` 但 `app.emit("open-request", files[0])` 只发第一个；`lib.rs:1634-1653` macOS Opened 同样 `files[0]`。前端 `listenOpenRequests`（main.ts:7511-7518）`void invoke('take_pending_paths')` 丢弃队列、只 `openPath(event.payload)`；冷启动 `main` 取 `pending[0]`（730-735）其余不打开。拖放（main.ts:7489-7500）`paths.find(p=>/\.md(own)?$/i)` 只取第一个，`.markdown/.mkd` 不匹配而 `tauri.conf.json` fileAssociations 含 `markdown/mdown/mkd`。成立；P2 合理；无 editor-core 重复。 |
| DP-10 / DP-13（顺带核对，与 ED-17 有关） | **成立（代码层面）；需修正我 ED-17 的 PDF 表述** | DP-10：Windows `lib.rs` 忽略 html、`PrintToPdf` 页宽高/边距写死；macOS `let _ = html; createPDFWithConfiguration(nil)`；只有 Linux `pdfHtml` 用设置。DP-13：Linux 用 `stage.innerHTML` + 极简 `pdfHtml` 到独立 Chrome，blob 图片/KaTeX CSS/高亮 CSS 全丢。**因此我 ED-17 中“PDF 直出没有 40px/34px 标题、代码背景…”只在 Linux 路径成立**；macOS/Windows 直出使用当前 WebView 页面（`preparePrintStage` 在 `#content` 内 + app CSS），会套用 40px/任务列表坏 flex 等 CSS；ED-17 的 PNG 部分（舞台无 data-index → 首块 34px；`#content li:has` 生效）在 Windows/macOS/Linux 均成立。请合并时把 ED-17 的 PDF 句改为“Linux 直出（pdfHtml）缺全套样式；Win/mac 走 live page 继承 app CSS；纸张/边距见 DP-10”。**不重复，但互补，应合并表述。** |
| DP-07/09/18/19/21/23/24 | 未逐条重核 | 超出本次指定/editor-core 领域（重命名扩展名、atomic_write 并发、笔记扫描截断、回收站、自动更新、文件回收站、发布流程）；data-platform 给出了代码路径，未发现与 editor-core 冲突。 |

### data-platform 中值得升级/合并的
- **DP-03**：P1，和 ED-20 一起是“自动保存/草稿安全”双缺口；README 的「每 10 秒写草稿」不成立，建议列为下一轮首位修复。
- **DP-14**：静默覆盖已有 `-2.png` 是实际数据覆盖，建议至少 P1/高优 P2（按 lead 口径决定）。
- **DP-06/15/16/17/20 + ED-09**：围绕「路径/草稿/front matter 的应用数据生命周期」，建议合并成 1 个专项（保留各自 evidence），否则会分散修漏。
- **DP-05**：独立安全 P1，优先；修法复用 `media.rs` 已有 containment。
- **DP-12/DP-11/ED-17 + DP-10/13**：合并成「导出/打印路径不一致」：HTML 文件（DP-12）→ 打印（DP-11）→ Linux 直出 PDF（DP-13/DP-10）→ PNG/PDF 舞台（ED-17）各走不同管线；逐条修成本高，建议统一到同一渲染舞台/同一 CSS。

## 三、editor-core 两项裁决

### 1) 图片手柄 / 选中态残留（初稿 ED-15 → 最终版 **ED-18**）
- **裁决：成立（逻辑确认；视觉残留程度待真机复核）**。
- 依据：`selectImage()`（`main.ts:6599-6638`）把 `#img-handle` 挂在 `#content` 而不是 `.blk` 内；`selectedImg` 是模块级变量；`virtual.ts` 的 `release()`（281-286）、`update()` 卸载（393-399）、`patchBlocks`（864-902）、`refreshMounted`、`setBlocks` 均不触碰 `#img-handle`/`selectedImg`；全仓 grep `img-handle` 只有 `mousedown` 白名单（2077）和创建/定位处（6603-6607），无移除调用；`gotoTab → setBlocks` 清除的是 `nodes` 里的 `.blk`，不是 `#content` 直接子节点。
- 触发后的实际危害：拖动残留手柄时 `target.getBoundingClientRect()` 对 detached img 为 0，`target.closest('.blk')` 仍是旧块（旧 `dataset.index`），`mutateBlock(index, ...)` 会把宽度写进**当前 tab 当前文档相同 index 的块**（若 URL 匹配）；不匹配则 `next===src` 无操作。切标签后手柄不消失；旧 `.md-selected` 随块移除。
- 建议：`setBlocks()`/`gotoTab()`/块替换与卸载时清 `selectedImg` 并 `remove()` `#img-handle`；`selectImage` 前校验 `img.isConnected`。最终报告 ED-18 保持不变（P2，置信度改为“逻辑确认，视觉残留待复核”）。
- 与我报告 line 对应：最终 `editor-core.md` 的 **ED-18**；请不要引用初稿 ED-15（初稿该编号已让位给 recalibrate 条目）。

### 2) CRLF 表格偏移（初稿 ED-11 / 消息中的 ED-16）
- **裁决：不成立，已撤销（初稿误判）**。
- 证据：`markup-edit.ts:18-33` `tableCells` 用 `src.split('\n')`；CRLF 的每行 `line` 末尾保留 `\r`，所以 `lineStart += line.length + 1` 实际是 `(含\r长度)+1` = 正确的下一行起点（CRLF 每行 +2）。`tableDeleteRow`（50-59）同样 `pos = end + 1` 正确。
- 实测 `/tmp/audit-editor/markup-probe.mjs`（LF vs CRLF 同一表）：LF 每格起点 `[5,25,29,35,39]`；CRLF `[5,27,31,38,42]`，逐项等于真实 CRLF 索引（例如 CRLF 第 3 行 `| c | d |` 起于 26，`c` 在 27、`d` 在 31），`tableCellOffset` 的 `prev/next` 与 `tableDeleteRow` 命中行均正确。
- `tableSetColWidth` 在 JS 层确实会在 CRLF 文档里生成 `| e | f |\n<!-- mo-cols -->` 这种混合换行，但 Rust `Editor::normalize_eol`（`src-tauri/src/doc/edit.rs:303-326`）对所有 `edit` 插入文本统一为文档行尾（`crlf = text.contains("\r\n")`），产品写入磁盘不会混合；因此不构成缺陷（若未来不走 `edit` 直接落盘再考虑）。
- 结论：最终报告已删除该条并在“核对过没问题”中说明；**任何引用都请不要再列 CRLF 表格错位**。`tableAddRow`/`tableMerge` 对无首尾竖线 GFM 表的 bug（最终 **ED-14**）是另一条，已脚本复现，成立。

## 四、新增漏项（editor-core 补遗）：专注模式持久化后打开文档，activeBlock=-1 使全篇保持在 opacity .3

### [ED-25] 专注模式（focusMode）从 localStorage 恢复后打开非空文档：activeBlock 未初始化，整篇被压到 30% 透明度，直到用户点击正文
- 严重度：P1（启动即全篇变暗，易被当成只读/故障；交互后才恢复）｜置信度：确认（代码路径 + CSS）
- 证据：
  - `web/src/main.ts:5355-5357` `FOCUS_KEY='md-focus-mode'`、`let focusMode = localStorage.getItem(FOCUS_KEY)==='1'`（跨会话持久化）。
  - 启动打开已有文档：`openDoc()`（1014-1074）创建的 `Tab.activeBlock = -1`、`whole = false`；`gotoTab()`（1119-1167）`restore(target)` 得到 `activeBlock=-1`、`wholeDoc=false`，`v.setBlocks(target.blocks)` 挂载正常块；**没有** `activateBlock(0…)` 或 `applyFocusMark()` 的聚焦选择。
  - `virtual.ts` onMount 回调 `main.ts:744-745`：`if (focusMode && !wholeDoc && i === activeBlock) el.classList.add('focus')`；activeBlock=-1 时一个 `.focus` 都不会加。
  - `wireInput()` 末尾 `applyFocusMark()`（`main.ts:2257`）；`applyFocusMark()`（5372-5389）：`root.classList.toggle('focus-mode', focusMode)` → 给 `#content` 加 `focus-mode`；`const want = focusMode && !wholeDoc ? activeBlock : -1` → `-1`，`next=null`，于是清掉所有 `.focus`、一个也不加。`focusPaintBlock=-1` 缓存成立后，后续滚动重挂也不加。
  - CSS `style.css:4323-4328`：`#content.focus-mode .blk { opacity: 0.3 }`、`#content.focus-mode .blk.focus { opacity: 1 }` → 所有已挂载块 30% 透明。
  - 恢复条件：只有用户 `mousedown` 正文 → `activateAt → activateBlock → applyFocusMark()`（`main.ts:2753`）才给被点块加 `.focus`。`newDoc()` 因 `beginEmptyEdit()` 设 `wholeDoc=true`，没有块可见；但启动/打开已有文件、或从新建空标签切到已打开文件（activeBlock<0 未点过）均会全篇压暗。`selectAll()`（5286-5312）设 `wholeDoc=true, activeBlock=-1` 也不调用 `applyFocusMark`，若之前有 `.focus` 块会残留亮块、其余仍暗，直到下一次 edit 才纠正（次生）。
- 影响：上次会话开着「专注」的用户重启应用（或启动自动恢复 last 文件 / 打开笔记）后，整篇正文 30% 灰、看起来像只读/被禁用；只有点一下才恢复。这是本轮把专注开关持久化后（`FOCUS_KEY`）的启动态回归，不是小问题。
- 最小修复：在 `gotoTab()`/`activateBlock()` 完成 `v.setBlocks` 后，若 `focusMode && activeBlock < 0 && v.metaCount()>0` 自动选一个块（`v.viewportBlock()` 或 0）并 `applyFocusMark()`；或在 `applyFocusMark()` 中当 `want<0` 且 `focusMode && !wholeDoc && v.metaCount()>0` 时回退 `v.viewportBlock()`；`setBlocks`/`gotoTab` 时先清 root 的 `focus-mode` 再按结果加；`selectAll` 开头也调 `applyFocusMark()` 清旧 `.focus`。
- 已同步补进 `/tmp/polish-audit/editor-core.md` 作为补遗 ED-25（与 ED-01~ED-24 同编号体系）。

## 五、本次复核结论 / 建议 lead 合并方式
1. **直接采纳**：UI-01、02、04（主结论）、06（证据修正）、07、08、09、17、18、21；DP-03、05、06、08、11、12、14、15、16、17、20、22；ED-25 新增。
2. **采纳但改表述**：UI-05（数字修正：outline 200、正文约 244px/极值 104px；sidebar 420 时 docbar 溢出）；UI-13（“空标签栏”→“未命名标签+动作行”，主结论成立）；UI-04（“滚轮无法滚”改“无可见滚动条/引导”；ellipsis 实际不触发）；UI-06（`.li-grip` 不是 35% 而是常驻全不透明；`.blk-grip` 才 .35）；ED-17 的 PDF 部分限定 Linux（见上 DP-10/13）。
3. **重复合并**：ED-16 ↔ UI-15（并保留 ED-16 的 alert 背景/H4/任务 margin 独有证据）；ED-09 ↔ DP-15（草稿 key 生命周期，合并为 P1 专项）；DP-06/16/17/20 相邻但可作一个“路径/元数据/front matter 生命周期”专项；DP-11/12/13/ED-17 合并为“导出/打印视觉与资源一致性”。
4. **撤销/不要引用**：CRLF 表格错位（初稿 ED-11/消息 ED-16）——不成立，已实跑推翻；`tableSetColWidth` 混合换行由 Rust normalize 兜底。
5. **新补**：ED-25 专注模式启动全暗；与 ED-01~ED-24 一起进入最终报告（建议 P1）。
6. 仍需真机/其他审查员：UI-04/05/13 的实际像素与窄窗；UI-17/21 的键盘/系统减弱动效；DP-10/13 的 PDF 样张；DP-05/14 的端到端导出（本次仅代码+独立脚本，未运行 Tauri）。

（报告完；所有新增脚本在 `/tmp/audit-editor/`，未写仓库。）
