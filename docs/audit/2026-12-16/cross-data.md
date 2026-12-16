# 交叉复核 B：数据/导出/平台视角复核 shelf-flows + editor-core（兼 ui-visual 交点）

- 复核人：data-platform（原报告 `/tmp/polish-audit/data-platform.md`）
- 复核对象：`/tmp/polish-audit/shelf-flows.md`（SF-01..SF-26）、`/tmp/polish-audit/editor-core.md`（ED-01..ED-24）、`/tmp/polish-audit/ui-visual.md`（UI-01..UI-21，仅取交点）
- 基线：`737c508`，工作树干净（`git status --short` 空）；只读复核，未改仓库、未起 GUI、未用网络。
- 方法：对每条 P1/重点 P2 回读当前源码（`web/src/main.ts`、`ui.ts`、`library.ts`、`markup-edit.ts`、`virtual.ts`、`exporter.ts`、`style.css`、`src-tauri/src/{lib.rs,app/*.rs,doc/edit.rs}`），独立重跑作者脚本：`/tmp/audit-editor/{estimates,list-enter-probe,table-probe2,menu-probe}.mjs`（输出与作者报告一致）；另核对 `comrak-1.1.0/src/html.rs` 任务项输出、CSS 级联顺序、Rust `Editor::normalize_eol`。
- **编号提醒**：lead 消息中的「ED-10 横幅 / ED-14 导出舞台 / ED-15 图片手柄 / ED-16 CRLF 表格」对应当前 `editor-core.md` 的 **ED-12 / ED-17 / ED-18 / ED-14 附注及「核对过」CRLF 项**（当前文件比 lead 消息编号偏移 +2）。下文按当前文件编号，并在标题括号标注 lead 旧编号。

## 判定总览

| 编号 | 判定 | 严重度裁决 | 一句话理由/合并 |
|---|---|---|---|
| SF-01 | **成立** | P1 | `saveSettings` 用 `settings.notes_root` 旧值覆盖 `collect()` 新值；Rust `pick_notes_root` 已提前落盘 → 完成=写回旧库，取消=内存旧/磁盘新分裂。 |
| SF-02 | **成立** | P1 | 右上「完成」`title=保存并关闭(Esc)` 实际 `abandon()`，页脚「完成」才 `finish()`；**与 UI-02 重复，合并为一条 P1**。 |
| SF-03 | **成立** | P1（与 SF-04 合并） | 冷启动/热启 `recent[0]`/`sessionStorage md-path` 均直接 `openDoc`，未 `claim_recent`；Rust 无从 argv/对话框/拖入/最近以外的 grant 来源。 |
| SF-04 | **成立** | 同上（同一根因） | 欢迎页最近按钮走 `openRecentPath`（裸路径）；失败后 catch 还把该条从 `settings.recent` 删掉并落盘。 |
| SF-05 | **成立** | P1/P2 → 与 SF-06/SF-09 合并为 P1「书架状态刷新」 | `refreshLibrary` 仅 6 个调用点（823/1217/4077/4448/4459/4468）；`gotoTab/openDoc/doRecent/doSaveAs` 均不调。 |
| SF-06 | **成立** | 同上 | `trashCurrentFile`/回收站恢复后不刷新；且脏稿时 `saveTab` 的 `void refreshLibrary()` 不被 await，删除与刷新有竞态。 |
| SF-07 | **部分成立** | P2 | 失败链确认，但仅限「未选 notes_root」或「当前稿在笔记库外」；库内正常。另 `updateNote` 无 catch，设置页改标签会先写 front matter 再静默失败。 |
| SF-08 | **成立（重复）** | P1 | 与 **DP-01** 完全重复；双方独立复现同一 panic，合并保留一条。 |
| SF-15 | **成立** | P2 | `library.ts` 的 `onCreate/onToggleStar/onTags` 无任何调用点（`grep` 实证）；`create_note` 仅经死回调 `createLibraryNote` 可达。 |
| SF-17 | **部分成立（重复/升级）** | P1 | 与 **ED-09、DP-15** 三重重叠；ED-09 的「恢复草稿写回错误 key 覆盖另一份草稿」是最严重形态，合并为一条 P1。 |
| SF-19 | **成立（部分重复 DP-16）** | P2 | 新增点：设置页标签编辑即时写文档/notes-meta，`取消/Esc` 不回滚；>24 字/第 13 个标签被 Rust 静默丢弃而前端清空输入。与 **DP-16** 合并为「标签双真源 + 设置事务」。 |
| SF-20 | **成立（重复 DP-06 子集）** | P2 | 仅是 DP-06（重命名后 history/meta/draft/sync 均按旧路径）中的一个面；并入 DP-06，不单列。 |
| SF-22 | **成立（重复 DP-25）** | P3 | 并入 DP-25（死 theme/code_theme 字段与测试）。 |
| SF-23 | **成立（重复 DP-28）** | P2/P3 | 并入 DP-28（README/docs 过期），其补充的 `showShortcuts` 仅 8 条、`docs/问题清单.md` 未标历史有效。 |
| SF-24 | **成立（抽查确认）** | P3 | `MENU` `sidebar` 无加速键（`lib.rs:1330`）、命令面板 `mode` 与 `sidebar` 双 id、`?ui=themes` 保留（`main.ts:961`）；与 UI-15 样式债/旧 toolbar 有交集。 |
| SF-18 | **成立** | P3（建议降级） | `ui.ts:718` 写「不放在状态栏」与现状相反；纯文案，P2→P3。 |
| SF-10/11/12/13/14/16/21/25/26 | **未逐条独立复核** | — | 抽查代码与描述不冲突（如 SF-11 的 `match` 用绝对 `n.path`、SF-15 已证实）；属 UI/交互专项，建议由 shelf-flows 作者按原严重度保留，本报告不背书数值。 |
| ED-01 | **成立** | P1 | `virtual.ts:145-147` 写死 `LINE_H=28.8/GAP=18`；`applyReading` 只写 CSS 变量，`relayout()` 只读字号 `scale`；行距/段距完全不进估算。 |
| ED-02 | **成立** | P1 | `estimateHeight = round(estimateBase × scale)` 全量缩放；CSS 仅 h4–h6 用 `var(--md-font-size)`，h1=34/h2=26/h3=19、code 13.5、quote 16、table/alert 14.5 固定，24px 时估算多 30%–50%。 |
| ED-03 | **成立** | P1 | `setViewMode('split')` 只 `requestAnimationFrame(v.update())`；ResizeObserver 只 `v.update()`；`calibrate()` 只在 `window.resize`；**修订**：窗口 resize 监听（`main.ts:865-871`）120ms 后会 `v.relayout()`，但仅切视图/书架/大纲不改窗口大小时不触发，分栏后 cpl 仍是全宽值。 |
| ED-04 | **成立** | P1/P2 边界（并入 ED-01/02 估算组） | 实跑 `estimates.mjs` 复核：默认 H4 估 48px（实际 16.5×1.8+14+10=53.7）；任务项 CSS 每项 `margin:8px 0` 未估算；首块 H1 估 70 vs 40×1.28+4+24=79.2；`--md-gap` 根 20px vs `readingDefaults().paraGap=18`（运行期被内联 18px 覆盖）三处不一致。 |
| ED-05 | **成立** | P1 | CSS `style.css:5108-5109`：`ul:has(input)` 去圆点/缩进作用于任意后代 ul；`li:has(> input){display:flex;align-items:baseline;gap:8px}` 把任务项变横向 flex。comrak `render_task_item` 输出 `<li><input .../> 文本 …<ul>/<p>…</li>`，嵌套子列表/第二段被排到文字右侧。导出：PNG 与 macOS/Windows 直出 PDF 的舞台在 `#content` 内同中招；Rust `export_html`（打印/HTML 导出）用自有 CSS，不受此规则影响。 |
| ED-06 | **成立** | P1 | `onKey`（`main.ts:3381-3390`）在普通输入前命中 `spanSel`；`selectAll()`（5285-5305）未 `clearSpan()`、未清 `.md-sel`；`gatherCopy` 同样优先 span。 |
| ED-07 | **成立** | P1（或 P2 高） | `handleEnter` 先 `applyListEnter()`，无块类型判断；`enterKeepsSoftNewline` 只管段落路径。重跑 `list-enter-probe.mjs`：代码块内 `- item`/`1. foo`/`- [ ] foo` 按 Enter 均被改写。 |
| ED-08 | **成立** | P1 | `scheduleMathBar()` 全文件仅在 `applyEdit` 末尾（`main.ts:3066`）调用；`activateBlock`/点击/`renderMath` 均不调；`showMathBar` 插入/移除 `.math-edit` 后不 `v.remeasure`。点击公式只会激活光标，须先敲字才弹编辑框且压住下一块。 |
| ED-09 | **成立** | P1（合并 SF-17/DP-15） | `tabSeq` 每次加载从 0（`main.ts:368`）；启动 `newDoc` 占 `t1`，`openUntitledDraft(key)` 又 `newDoc` 得 `t2`；`draftKey(t2)='untitled-t2'`。恢复 `untitled-t1`（A）后空闲写 `untitled-t2` → 覆盖 B；恢复 `untitled-t2` 则旧 `untitled-t1` 永不删。与 DP-15 的「另存为不删草稿/只列 5 条」同一根因：恢复/保存不绑定 key。 |
| ED-12（lead 旧 ED-10） | **成立** | P2 | `#workarea{display:flex}`（`style.css:508-515`），`#draft-banner/#autosave-ask` 无 `flex-basis/order/position`（4824-4842），`showDraftBanner`(1870)/`showAutosaveAsk`(6747) 都 `workarea.prepend(bar)` → 成为最左列，和书架/正文并排。修正建议：插到 `#mainpane` 的 `#docbar` 之后或改 `position:fixed` 顶部浮层，不要放进 `#workarea`。 |
| ED-14（当前编号；无外框表格） | **成立，且范围更大** | P2 | 重跑 `table-probe2.mjs`：`tableAddRow` 无首尾 `|` 只加 1 列；`tableMerge` 丢首尾列（`a|b|c` 只剩 `b`）。**补充**：`tableCells()` 只取两条竖线之间的格，`a | b | c` 的首尾两列不是 cell → `tableCellOffset`/`tableColIndex`/`tableInsertCol` 同样错位/空操作（实测 `tableInsertCol` 3 列表插入到错误位置、2 列表不变）。与 DP-29（Rust docx 同样假设首尾 `|`，导出空行）是两处独立实现，均应修。 |
| ED-17（lead 旧 ED-14 导出舞台） | **部分成立（PDF 部分需修正）** | P2 | 成立部分：`makeExportStage` 只建 `div.blk`，无 `data-index`；PNG 舞台与 `preparePrintStage` 都 append 到 `#content`（`main.ts:4627,4723`）；`style.css:5064` 的 40px 首块 H1 依赖 `.blk[data-index='0']` → 导出舞台首块 H1 仍是 34px；`.md-export-stage` 在 `#content` 内也吃 ED-05 的 flex 规则。**修正**：`pdfHtml` 的极简 CSS 只用于 **Linux**（`lib.rs:843-885`）；macOS/Windows 的 `export_pdf_file` 丢弃 `html` 参数、走当前页 + `data-printing` CSS，因此带完整 app 样式（仅首块 H1 仍 34px）。「PDF 直出无样式」只对 Linux 成立，归入 DP-13。 |
| ED-18（lead 旧 ED-15 图片手柄） | **成立** | P2 | `selectImage`（`main.ts:6599-6638`）把 `#img-handle` 直接 append 到 `#content`；`gotoTab → v.setBlocks`（`virtual.ts:288-305`）只 release `.blk`，`#img-handle` 与 `selectedImg` 均不清；全仓库无 `remove`/清空 `selectedImg` 调用。切标签/块重挂后手柄残留；拖动 `target` 为游离旧 `<img>`，`host=oldBlk` 仍有旧 `dataset.index`，`mutateBlock(index,…)` 作用于当前文档同 index 块（URL 相同会改错块）。 |
| CRLF 表格（lead 旧 ED-16） | **不成立（关闭）** | — | 最终裁决：`Editor::new` 用 `text.contains("\r\n")` 定文档行尾；`Editor::edit` 对插入文本执行 `normalize_eol`（`edit.rs:303-313, 315-321`）：CRLF 文档里 `\r\n/\r/\n` 统一成 `\r\n`。`markup-edit.ts` 的 `tableAddRow/DeleteRow/InsertCol/SetColWidth/Merge/tableCells` 均 `split('\n')` 且保留每行尾部 `\r`，`join('\n')` 维持 CRLF；`tableMerge`/新增 HTML 的 LF 经 `edit` 归一为 CRLF。因此没有 CRLF 表格错位/串行 bug。**残留边界**：混合换行文档（部分 LF 部分 CRLF）只要含一处 CRLF 就整体按 CRLF 插入，LF 区表格新行会变 CRLF（通用设计取舍，非表格缺陷）；`tableSetColWidth` 追加的 `<!-- mo-cols -->` 同理由 Rust 归一。`tableCellOffset/tableDeleteRow` 的 `length+1` 计算正确。 |
| ED-10（任务勾选可达性） | **成立（静态）** | P2 | `#content` 仅 `mousedown` 处理 checkbox（`main.ts:2080-2085`），无 `change/keydown`；`enableCheckboxes` 去掉 `disabled` 后 Space 只改 DOM 勾选、源码不变；只读态 `toggleTask` 仍调 `edit`。未真机实测键盘路径，代码链清楚。 |
| ED-11（输入框快捷键） | **成立，且被原生菜单放大** | P1/P2（建议 P1） | `main.ts:2574-2632` 中 `k==='s'/'o'/'n'/'w'/'f'/'a'/'p'+shift` 与 `k==='k'`（非编辑区）均未判 `focusInForeignField()`；只有 copy/cut/paste/Shift+C 等判。且 `build_menu` 给 `save/open/new/close-tab/undo/redo/select-all/find` 都注册了 `CmdOrCtrl` 加速键（`lib.rs:1240-1279`），macOS NSMenu / Windows `TranslateAcceleratorW` 会先吃掉按键 → 输入框内 Cmd+A 不当全选、Cmd+W 直接关标签、Cmd+Z 走 `doUndo()`（`main.ts:3510-3518` 无焦点判断，输入框无法撤销）。需真机确认菜单优先权，但代码风险明确。 |
| ED-13（代码块内斜杠/双链） | **成立（已复跑）** | P2 | `menu-probe.mjs` 输出与报告一致：代码块内 `/p`、`arr[[0` 均弹补全；`refreshSlashMenu/refreshWikilinkMenu` 不判块类型。 |
| ED-16（alert 背景被覆盖） | **成立** | P2 | `style.css:2862-2879` 五类 alert 分别设 `background:#f2f5f3/#f1f6f2/#f5f2fa/#faf5ea/#faf0ee`；文末 `style.css:5077` `#content .markdown-alert{background:var(--code-bg)}` 特异性 (1,1,0) ≥ 前者 (1,1,0) 且更靠后 → 五类底色全被覆盖成 `#f6f8fa`；`5078-5082` 只改 `border-left-color`。 |

## 重复与合并清单（供 lead 汇总时去重）

1. **backlinks 256KiB panic**：`SF-08` = `DP-01`（shelf-flows 与 data-platform 各自独立复现）→ 保留 **DP-01**。
2. **设置右上「完成」= abandon**：`SF-02` = `UI-02` → 保留 **SF-02**（P1），UI 报告引用即可。
3. **未命名草稿键不绑定/不清理**：`ED-09`（跨草稿覆盖，P1）+ `SF-17`（多开空标签/旧键不删，P2）+ `DP-15`（另存为不删草稿/只列 5 条，P2）+ `DP-03`（草稿仅在空闲后写，P1 定时）→ 拆两条：**草稿定时触发（DP-03）** 与 **草稿键生命周期（ED-09 为主，合并 SF-17/DP-15）**。
4. **书架刷新时机**：`SF-05`（切标签/打开不刷新）+ `SF-06`（删除/恢复不刷新）+ `SF-09`（另存为不刷新）+ `DP-?` 无 → 合并为一条 P1「书架/面包屑/标签面板刷新收尾」；修复在 `gotoTab`/`openDoc`/`closeTab`/`trash`/`restore`/`doSaveAs` 统一调用并加代次防乱序（兼 SF-13）。
5. **标签/星标真源与设置事务**：`SF-19` + `DP-16`（notes-meta vs front matter、`notes::list` 不解析 front matter、README 承诺）合并；`SF-20` 并入 `DP-06`；`SF-26`（标签大小写/长度/数量）作为其子项；`SF-07` 的 `onSetDocTags` 部分并入（先写 front matter 再 `set_note_meta` 失败）。
6. **路径键不迁移**：`SF-20` ⊂ `DP-06`（history/notes-meta/draft/sync state 全挂旧路径）；`DP-07` 大小写/点号重命名是独立 `rename_document` bug，保留。
7. **死设置/死代码**：`SF-22` + `DP-25`（theme/code_theme 字段、`MAX_VERSIONS`/`snapshot_in`、`PathBuf`、`export_html` 死命令、`draft_key_for_path` 双实现）；`ED-23` 中 `ZEN_KEY`/`calibrated`/旧 CSS 注释并入视觉/清洁项。
8. **README / 旧 docs**：`SF-23` + `DP-28` 合并（另加 `showShortcuts` 8 条不全；`docs/问题清单.md` 需历史标注）。
9. **PDF 导出**：`ED-17` 的 Linux 极简 CSS 部分 = `DP-13`；`ED-17` 的首块 H1 34px/舞台在 `#content` 是新增；`DP-10`（纸张边距仅 Linux/打印生效）独立保留。`ED-05` 的导出影响并入 ED-05，不另列。
10. **样式债**：`UI-15` ≈ `ED-16` 的残留+重复规则 + `SF-24` 的隐藏 toolbar/`?ui=themes`；合并成一条 P3 清洁项，`SF-24` 的功能/命令 id 部分单列。
11. **估算组**：`ED-01/02/03/04` 建议合并为一条 P1「虚拟滚动估算未跟随阅读设置/字号/分栏，且默认常量已漂移」，修复一起做（否则修一个仍被其它误差掩盖）。

## 新增漏项 / 对原报告的修正（本次交叉新发现）

1. **SF-01 的「取消」分裂态更严重**：`pick_notes_root`（`lib.rs:354-364`）选完目录就 `save_settings` 落盘；点「取消/Esc」只回滚 `main.ts` 内存 `settings`（`ui.ts:1419-1423` → `main.ts:4752-4766` 不动 `notes_root` 磁盘值）。此后 `refreshLibrary` 用内存旧 `vault`（`main.ts:4413-4426`）：若内存 `''` 而磁盘有新库，`folder=''` → `library.setNotes([])`，书架空白；若内存是库 A 而磁盘是库 B，`folder===vault` 时却 `invoke('list_notes')` 读磁盘 B → B 的卡片挂在 A 的根/缩进下、标签校验按 B 的 notes_root。只有重启才恢复一致。修复必须把 `notes_root` 的选择与设置事务统一（`pick_notes_root` 只返回路径不落盘，`finish()` 时由 `collect()` 写；`saveSettings` 删除 `s.notes_root = settings.notes_root` 覆盖）。
2. **SF-03/SF-04 同一根因，另有第三入口**：`sessionStorage.getItem('md-path')`（`main.ts:734`）与 `settings.recent[0]` 同样未经 `claim_recent`；Rust `granted` 只来自 `paths_in_args`（`lib.rs:1487-1493`）、单实例回调、`RunEvent::Opened`、拖入事件及 `pick_open_path/claim_recent/list_notes/list_folder_notes/create_note/trash_restore/rename_document/save_document_as/debug_grant_path`。`openDoc` 内先 `canonical_path`（不需 grant），随后 `open_document`（`lib.rs:151`）必拒；无其它隐式授权。**裁决**：真会失败，建议 SF-03+SF-04 合并为 P1「启动/欢迎页最近打开未经 claim_recent」；修复：`path` 若来自 `settings.recent[0]` 走 `openRecentDocument(0)`；`openRecentPath` 改用 `claim_recent` 并只在文件不存在时才清理 recent。
3. **`trashCurrentFile` 的刷新竞态**：脏稿时先 `await saveTab(t)`（`saveTab` 内 `void refreshLibrary()` 未 await）→ 再 `trash_file` → `closeTab`；`refreshLibrary` 可能在删除前完成并保留旧列表。修复应把 `refreshLibrary()` 放到删除/关闭之后 `await`，并让 `refreshLibrary` 自己带请求代次。
4. **`doSaveAs` 成功后的 `onGetDocTags` 失效**（SF-09 的补充）：`doSaveAs` 不刷新书架也不 `library.setActive`；紧接打开设置→通用，`onGetDocTags`（`main.ts:4779-4784`）用 `library.findByPath(docPath)` 找不到新保存的文件 → 面板显示「请先打开并保存一篇笔记」；标签也在 notes-meta 里无此行。统一书架刷新可一并解决。
5. **ED-11 的菜单层证据**：原生 `MENU` 给 `new/open/save/save-as/save-all/close-tab/undo/redo/cut/copy/paste/select-all/find/...` 注册 `CmdOrCtrl`（`lib.rs:1240-1279`），Windows 上 `TranslateAcceleratorW` 先吃掉按键、macOS 菜单 key equivalent 先于 WebView；`doUndo/doRedo`（`main.ts:3510-3532`）不做 `focusInForeignField`/`editorFocused` 判断。即使修了 DOM keydown，使用原生菜单加速键时输入框内 ⌘Z/⌘A/⌘W/⌘N 仍会被抢 —— 修复需在 `runCmd`/`menu-cmd` 分发层对文本输入焦点做放行（`undo/redo/select-all` 等），或让这些菜单项在输入框聚焦时走系统预置/不拦截。`cut/paste/copy` 走 `PredefinedMenuItem`，不受影响。
6. **ED-14 的无首尾竖线表格还波及 `tableCells/tableCellOffset/tableColIndex/tableInsertCol`**：`tableCells` 只收集相邻两条 `|` 之间的内容，`a | b | c` 丢首列 `a` 与末列 `c`；`tableInsertCol` 实测把列插到 `b` 后（3 列表输出 `a | b |  | c`，等价插到第 3 列而非点击列），2 列表直接不变。修 `tableCells` 时统一支持可选首尾 `|`，可同时修 Tab 跳格、右键插列、合并、加行（与 Rust `docx.rs::split_cells` 的 DP-29 一并改）。
7. **ED-17 的 PDF 范围修正**：只有 `#[cfg(target_os = "linux")]` 的 `export_pdf_file` 把 `html`（`pdfHtml`）写盘给 Chrome；macOS（`lib.rs:778-840`）与 Windows（`lib.rs:681-773`）都 `let _ = html`，靠当前页 + `data-printing` CSS，故其 PDF 保留完整样式（alert、任务列表 flex、表格等），只是首块 H1 因舞台无 `data-index` 为 34px。Linux 的缺 CSS/缺图另列 DP-13；**ED-17 的「PDF 直出没有 40/34 标题、代码背景、表格线」只对 Linux 成立**。
8. **ED-12 修复位置建议**：不要简单改为 `#mainpane.prepend`（会跑到 `#topbar` 标签栏上方）；应插在 `#docbar` 之后或改为 `position:fixed` 顶部浮层，并检查 `[data-zen='1']`/`[data-printing='1']` 下不显示。
9. **ED-04 的 `--md-gap` 三处不一致**（`style.css:13` 20px、`main.ts:573` 18、`virtual.ts:147` 18）：运行期 `applyReading` 内联 18px 覆盖根变量，所以默认估算 18 恰好对；这是「代码与注释/样式源不一致」而非当前显示误差，修估算组时统一为一处来源。
10. **任务列表勾选与只读**（ED-10 补充）：`toggleTask` 无 `readOnly` 检查；`readOnly` 时 `edit` 被 Rust 拒绝（`lib.rs:74-80, 440`），前端 `void toggleTask` 若未 catch 会 unhandled rejection 或静默无变化；ED-10 修复时加 `readOnly` 早退 + 提示。
11. **`export_html` 与打印路径不含新任务列表 flex/首块 40px 规则**（与 ED-05/ED-17 的交界）：Rust `export.rs` 的内联 CSS 是旧的一套，加上 DP-11/12 的公式/图片/高亮缺失，打印/HTML 导出与编辑器视觉不同；这是既有设计缺口（editor-core「核对过」也提到导出 HTML 与编辑器视觉不同），不作为新缺陷，但应在 README 限制里写清或统一 CSS 来源。

## 最终 P0 / P1 建议（跨报告汇总后）

**P0：无确认项。**（无默认启动即崩、无无提示全库丢失；DP-02/ED-09/DP-03 是特定场景数据丢失，按 P1 最高优先。）

**建议的最终 P1 清单（按修复顺序）**
1. **DP-02** 回收站 ID 同毫秒碰撞覆盖（数据丢失，中文名+批量同步必现路径）——P1。
2. **DP-01 = SF-08** 反向链接 256KiB 字节切片 UTF-8 panic（中文长文必现）——P1。
3. **SF-01** 设置选笔记库被旧值覆盖 + 取消后的内存/磁盘/库分裂——P1。
4. **SF-02 = UI-02** 设置右上「完成」实际放弃修改——P1（一次改一行：改文案+调 `finish()`/`requestClose()`）。
5. **SF-03 + SF-04** 启动/欢迎页最近打开未 `claim_recent`，默认「恢复上次打开」失效且误删最近条目——P1（合并）。
6. **ED-09 + SF-17 + DP-15** 未命名草稿恢复/另存为不绑定 key：覆盖另一份草稿、旧草稿永不清理、仅列 5 条——P1（合并）；配套 **DP-03** 草稿/自动保存的定时触发（连续输入不落草稿）——P1。
7. **DP-04** S3 远端 key 绝对路径逃出同步根目录——P1（边界/任意写入）。
8. **DP-05** Word 导出嵌入任意绝对路径本地文件——P1（数据外带；修复只需复用 media 的目录约束）。
9. **SF-05 + SF-06 + SF-09** 书架/面包屑/标签面板刷新时机不统一（打开/切标签/另存为/删除/恢复）——P1（合并，统一收尾+代次）。
10. **ED-01/02/03/04** 虚拟滚动估算与阅读设置/字号/分栏/默认常量脱节——合并 P1（估算组）。
11. **ED-05** 任务列表 `display:flex` 破坏嵌套子列表/多段，外层普通列表被去圆点（编辑器+PNG/部分 PDF 导出）——P1。
12. **ED-07** 代码块/HTML/表格内 `- `、`1. ` 行按 Enter 被列表续写改写源码——P1（或 P2 高，改一行加块类型判断）。
13. **ED-08** 「公式点击就地编辑」实际不触发 + `.math-edit` 不 remeasure 压住下一块——P1。
14. **ED-06** 全选残留跨块 `spanSel`，随后输入/复制命中旧 span——P1（两行修 `clearSpan()`）。
15. **ED-11** 应用内输入框/对话框未屏蔽全局快捷键（且原生菜单加速键先吃掉）——建议 P1（若真机复现 ⌘W 关标签/⌘A 失效；否则 P1 底线）。

**合并后的重点 P2（保留但去重）**：DP-06（含 SF-20）、DP-07、DP-08、DP-09、DP-10、DP-11、DP-12、DP-13（含 ED-17 Linux 部分）、DP-14、DP-16+SF-19+SF-26、DP-17、DP-18、DP-19、DP-20、DP-21、DP-22、DP-23、DP-24、SF-07、SF-15、ED-10、ED-12、ED-13、ED-14、ED-16、ED-17（首块 H1/舞台）、ED-18。
**P3/文档**：DP-25（含 SF-22）、DP-26、DP-27、DP-28（含 SF-23）、DP-29、SF-18、SF-24、UI-15 合并项、ED-23。

## 未能实测 / 待交叉确认

- 全部界面/交互结论为静态复核 + 纯函数脚本，未启动 Tauri/Vite（按任务约束）；真机未验证：
  1. SF-03/SF-04：静态上无其它 grant 来源；仍需真窗口确认冷启动是否任何插件/旧版逻辑先 grant（本机 `git status` 干净、当前代码未见）。
  2. ED-11：macOS NSMenu / Windows `TranslateAcceleratorW` 与 WebView keydown 的实际先后、`doUndo` 在输入框内的真实表现（代码链明确，需 Win/macOS 真机按一次 ⌘Z/⌘A/⌘W）。
  3. ED-05/ED-12/ED-17：视觉后果（嵌套任务列表排版、横幅挤压宽度、PNG 首块 H1 尺寸）需真机/截图确认；CSS 规则与 DOM 结构已确认。
  4. ED-09：草稿覆盖路径依赖「重启后欢迎页点开草稿 + 10s 空闲」时序；逻辑链完整，未实际制造崩溃文件验证。
  5. ED-10：`toggleTask` 的键盘 Space / 只读路径未真机按过；仅静态确认无 `change/keydown` 监听、无 `readOnly` 判断。
  6. ED-20（关闭竞态）与我在 `data-platform.md` 未实测第 3 条的 `saveTab` `dirty=false` 竞态：均需延迟 IPC/真机压测确认，暂列「待复核」不升 P1。
  7. ED-21 性能倍数、ED-22 右击表格触发条件、UI 报告各截图/对比度数值未独立复测（非本专项）；未否定其结论。
- 本报告未复核 `data-platform.md` 中的原结论（除交叉修正 ED-17/CRLF 外均维持）；`shelf-flows`/`editor-core` 其余未在「判定总览」列出的 P2/P3（SF-10/11/12/13/14/16/21/25/26、ED-19/20/21/22/24、UI-01..UI-21）按原作者意见保留，建议 lead 只在总表去重、不重复计分。
