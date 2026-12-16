# 交叉复核 C：ui-visual 复核 shelf-flows / editor-core 的界面·交互·可访问性条目

- 复核人：ui-visual（task-7）｜基线 `737c508`，只读，未改仓库，未启动 GUI
- 输入：`/tmp/polish-audit/shelf-flows.md`（SF-01…26）、`/tmp/polish-audit/editor-core.md`（ED-01…24）、我的 `/tmp/polish-audit/ui-visual.md`（UI-01…21）
- 方法：逐条读原文 → 对关键断言回仓库二次 grep/read（`main.ts`/`ui.ts`/`style.css`/`library.ts`/`lib.rs`）→ 标成立/部分成立/不成立/重复 → 补 UI 视角漏项
- **编号提醒**：lead 消息里的「ED-10 横幅布局」在 editor-core 中实为 **ED-12**（ED-10 是任务勾选框键盘）；「ED-13 alert 背景」实为 **ED-16**（ED-13 是代码块内斜杠/双链菜单）。本复核按报告实际编号，并在对应处注明。

---

## 一、总表（25 条）

| 编号 | 结论 | 与 UI 报告关系 | 一句话复核意见 |
|---|---|---|---|
| SF-01 | 成立（P1） | UI 漏项 | `pick_notes_root` 即时写盘、`saveSettings` 又用旧 `settings.notes_root` 覆盖；且取消不回滚 Rust。交互链路成立 |
| SF-02 | 成立（P1） | **与 UI-02 完全重复** | 同一证据同一修复；合并保留一条，建议以 SF-02 为主（链路更全）、UI-02 引用它 |
| SF-05 | 成立（P1） | UI 漏项（状态呈现） | `refreshLibrary()` 调用点确无 `gotoTab`/`openDoc`/`doOpen`/`openRecent*`；书架高亮/根切换滞后 |
| SF-06 | 成立（P1） | UI 漏项（状态呈现） | `trashCurrentFile`/回收站恢复后不刷新书架；与 SF-05 同根，可并修 |
| SF-07 | 成立（P1） | UI 漏项 | 无库/库外稿书架伪装成“当前目录库”，星标/标签静默失败；`library.ts` 三个 handler 未用、`updateNote` 无 catch 均确认 |
| SF-15 | 成立（P2 UX） | UI 漏项 | `#shelf-new`/`tab-add`「新建文档」实际只建内存未命名稿，不落到笔记库；与 SF-07 共用 dead handler |
| SF-16 | 成立（P2） | 与 UI-13 **互补不重复** | SF-16=欢迎页何时显示（`welcomeDismissed` 永久抑制）；UI-13=显示时的层叠/裁切 |
| SF-17 | 成立（P2） | **与 ED-09 同根/部分重复** | extra tab + 旧 key 不删；ED-09 是恢复后 key 重绑导致覆盖。合并成一条草稿恢复问题 |
| SF-18 | 成立（P2 文案） | UI 漏项 | `ui.ts:718` 确实仍写「不放在状态栏。禅会收起界面。」，与状态栏三开关+README 直接矛盾 |
| SF-19 | 成立（P2） | UI 漏项（与 UI-02 同属“设置事务”主题，不重复） | 设置里加/删标签即时写 front matter + notes-meta，不受「完成/取消/Esc」约束；“即时写”已被本条覆盖 |
| SF-23 | 部分成立（文档） | 非 UI 缺陷 | 旧问题清单/README 历史说明可保留但需标历史；`?ui=themes` 等验收命名问题归 SF-24，不建议算视觉缺陷 |
| SF-24 | 部分成立（P3） | 补充 UI-15 | `?ui=themes`/隐藏 toolbar/缺段落命令成立；但 **`#icon-sidebar` 标题矛盾不成立**（书架打开时该按钮 `display:none`，见下）；`mode`/`sidebar` 仅内部 id 不一致，非用户可见 |
| SF-25 | 成立（P3） | dock 段 **重复 UI-11**；其余为 UI 漏项 | 书架树焦点丢失、`aria-expanded/current` 缺失、命令面板聚焦 `#lib-tree` 无可见焦点、右键菜单 Esc 不能关 —— 均确认且 UI 报告未覆盖 |
| ED-05 | 成立（P1 视觉/导出） | UI 漏项/补强 UI-06 | `li:has(>input){display:flex}` 使嵌套子列表变右侧 flex 项；`ul:has(input)` 误伤外层普通列表；还须把 `.li-grip` 这个额外 flex 子项算进修复 |
| ED-06 | 成立（P1 交互） | 不重复 | `selectAll()` 无 `clearSpan()`，旧跨块选区优先于整篇；属编辑逻辑，UI 侧无异议 |
| ED-08 | 成立（P1 交互/布局） | 不重复 | 公式点击不弹编辑框、`.math-edit` 插入后不 remeasure 会压下一块；与 UI-07 的 `--ink` 颜色问题是两回事 |
| ED-09 | 成立（P1 数据） | **与 SF-17 同根** | 草稿 key 不绑定/不清理；与 SF-17 合并修最省 |
| ED-10 | 成立（P2 a11y） | UI 漏项（UI-06/09 可补强） | 任务勾选框仅 mousedown 改源码，Space 只改 DOM；15×15px 且无 `:focus-visible`、只读仍可点（截图 `crop-list.png` 15px 勾选框） |
| ED-11 | 成立（P2 交互） | UI 漏项 | 文档级 ⌘A/N/W/⌘⇧P 无 foreign-field/对话框保护；设置/重命名/标签输入里按 ⌘W 会关标签，属高影响交互 |
| ED-12 | 成立，**建议升 P1** | UI 漏项（应补） | 首次启动/草稿恢复横幅被 prepend 进横向 flex `#workarea`，成为左列；我实测没图是因真实 localStorage 已有 `md-autosave-asked=1`，干净配置首启必现 |
| ED-13 | 成立（P2 交互） | UI 漏项 | 代码块/行内代码里 `/p`、`arr[[0` 触发斜杠/双链菜单，Enter 被吞改写；菜单层非视觉问题 |
| ED-14 | 成立（P2 编辑） | 不重复 | 无首尾竖线 GFM 表合并丢列/加行少列；纯数据逻辑，非 UI 范围 |
| ED-15 | 成立（P2 估算） | 不重复 | `recalibrate` 死代码/单一样例 cpl；UI 侧仅表现为滚动条与定位偏差，未实测 |
| ED-16 | 成立（P2 视觉） | **补强 UI-15/UI-16，UI 漏报** | 五类 alert 独立背景被末尾 `#content .markdown-alert{background:var(--code-bg)}` 全部覆盖；已回仓库确认行号 |
| ED-17 | 成立（P2 视觉/导出） | UI 漏项 | 导出舞台 `.blk` 无 `data-index`，首块 H1 34px≠编辑器 40px；任务列表 flex 同样进 PNG；PDF 直出样式单薄待真机 |

**统计：** 成立 20（含 4 条部分成立/编号说明另列）、部分成立 2（SF-23/24）、不成立 0 条整条、局部不成立 1 处（SF-24 的 `#icon-sidebar` 标题子断言）；重复/同根 3 组（SF-02↔UI-02、SF-17↔ED-09、SF-25 dock 段↔UI-11）。

---

## 二、重点条目逐条复核

### SF-01 选择笔记库被旧值覆盖（成立，P1，建议保留）
- 回读确认：`ui.ts:793-809` `notesRootBtn` 只改组件内 `notesRoot`；`main.ts:4778` `onPickNotesRoot` 仅 `invoke('pick_notes_root')`；`main.ts:5271-5274 saveSettings` 执行 `s.notes_root = settings.notes_root`；`main.ts:4445 pickNotesRoot` 只 `invoke` 后更新内存再 `refreshLibrary`（另一条路径）。
- **UI 视角影响**：这是设置页“完成”事务的另一种破口（与 UI-02 同一屏），而且「取消/Esc」还会留下 Rust 侧已写盘的笔记库，造成“设置里选的库和书架显示的不是同一个”。SF-01 的 P1 定级成立；修复时必须同时处理 `saveSettings` 不要覆盖 `notes_root` 以及 `ui.ts` 选库后同步父级状态，否则 UI 文案/按钮做得再对也会白选。
- 与 UI-02 不重复：一个是“选库值覆盖”，一个是“完成按钮放弃”。建议在最终汇总里作为“设置页事务一致性”一组并列呈现。

### SF-02 设置右上「完成」调用 abandon（成立，P1，与 UI-02 重复 → 合并）
- 与我的 UI-02 证据、结论、修复建议完全一致。建议最终报告只保留一条（用 SF-02 的完整证据链：`ui.ts:460-465`、`finish()/abandon()`、`ui.ts:1108-1117`），把 UI-02 作为交叉引用，不重复计数。
- UI 补充：`closeBtn.title='保存并关闭 (Esc)'` 与 Esc 实际 `requestClose→abandon` 也冲突（`ui.ts:1483-1488`、`main.ts:2516`）；即标题与 Esc 二者必改其一，不能只换文案。

### SF-05 / SF-06 书架不跟随当前文档、删除/恢复后不刷新（均成立，P1）
- 回读 `refreshLibrary()` 调用点：`main.ts:823`（启动）、`1217`（saveTab）、`4077`（rename）、`4448/4459/4468`（选库/建笔记/updateNote），确无 `gotoTab`/`openDoc`/`doOpen`/`openRecent*`/`trashCurrentFile`/回收站恢复。
- **UI 视角**：这直接破坏我 01 截图里最被认可的书架选中态——`library.setActive(docPath)` 只改高亮/`paint()`，不改根；用户从欢迎页/最近打开另一目录的稿时，书架仍显示旧目录（或整个库）而面包屑已是新路径，看起来像“书架卡死/选错笔记”。删除一行后仍留在树里、恢复后不出现，属明显可见的状态不一致。
- 与 UI 报告不重复（我的报告未覆盖数据刷新链路，只在 UI-03/06 谈样式）。建议 SF-05 与 SF-06 合并成一条“书架刷新时机”P1，或至少共用 `await refreshLibrary()` 收尾（包进 `openDoc/gotoTab/closeTab/trash/restore`）。
- 未实测：静态调用点已确认；具体表现（旧行点击报错等）按代码推导，置信度同原文“确认（静态链路）”。

### SF-07 无库/库外稿的“伪笔记库”语义（成立，P1）
- 回读确认：`library.ts` 全文仅调用 `h.onOpen/onPickRoot/onTrash`，`onCreate/onToggleStar/onTags` 零调用（`library.ts:18-25` 定义，`main.ts:652-659` 接线）；`updateNote` 无 catch；`pickNotesRoot` 后若当前稿在库外，`refreshLibrary` 仍把 root 设为当前稿目录。
- **UI 视角**：右键菜单（`showLibraryContextMenu`）仍对库外/无库行提供「加星标」「编辑标签…」；用户点后毫无反馈（unhandled rejection），星标永远不出现。这与我 UI 报告里“书架视觉在”但功能沉默不是同一层，建议保留 P1；修复时与 SF-15 一起清 dead handlers，并给 `updateNote` 加失败提示/Toast。
- 与 SF-15 关系：同根（dead handlers），但症状不同（SF-07=错误范围+静默失败；SF-15=新建入口没有落到库）。不合并也可，交叉引用。

### SF-15 「新建笔记」死路径（成立，P2 UX，UI 漏项）
- 回读：`#shelf-new`（`index.html:21`，title「新建文档」）、`tab-add`（`ui.ts:57-64`，title「新建文档」）都走 `newDoc()`（内存未命名）；`createLibraryNote()` 只在 `onCreate` 里被引用。
- **UI 视角**：在有笔记库时点书架头部「+」，用户预期是在当前库/目录新建一篇（ivyNote 的 `+` 就是新建笔记），实际得到空白「未命名」标签，保存时还弹另存为对话框要手选位置。这既是功能问题也是**可供性（affordance）与图标位置误导**：书架内的 `+` 与文档标签栏的 `+` 被赋予了完全相同的 `title`/行为，而前者在 ivyNote 心智里属于笔记库。建议提升到 P1–P2 之间偏 P1；修复可让 `#shelf-new` 走 `createLibraryNote`，文档 `tab-add` 保持内存新建，并给两者不同 title。
- 与我的 UI-11「重复搜索/设置塞 dock」无重叠。

### SF-16 关闭唯一标签后欢迎页被永久抑制（成立，P2，与 UI-13 互补）
- 回读：`closeTab` 无剩余 tab → `newDoc()`（`main.ts:1185-1191`）→ `newDoc` 在 shellReady 后 `updateWelcome(true)`（`1101`）→ `welcomeDismissed=true`；此后 `updateWelcome` 永远走 `if (welcomeDismissed) hidden`。
- **与 UI-13 的关系**：不重复。SF-16 解决“欢迎页到底出不出现”；我的 UI-13 解决“出现时它被 topbar/docbar 压住 + 480 高裁切”。如果只修 SF-16 让欢迎页更常出现，UI-13 的层叠/溢出问题会马上暴露；两条应一起修并在最终报告里相邻列出。

### SF-17 草稿多开空标签/旧键不删（成立，与 ED-09 同根 → 合并）
- SF-17 的「多开一个空标签/旧草稿仍显示」与 ED-09 的「key 由 t.id 重排导致覆盖另一份草稿」是同一缺陷的两面。建议合并为一条 P1「未命名草稿恢复的 key 与标签生命周期」：恢复时复用已有空 tab（若空）或明确建新；`Tab` 保存 `restoredFromKey`，`draftKey(t)` 优先返回它；恢复后/保存/丢弃时删除原 key；先 `delete_draft` 或立即回写同 key。不要当作两条重复计数。

### SF-18 设置「写作视图」文案仍写“不放在状态栏”（成立，P2 文案，UI 漏项）
- 回读确认：`ui.ts:718` `gEditor.appendChild(rowEl('写作视图', hintEl('不放在状态栏。禅会收起界面。'), modeRow))`；当前状态栏右侧确实有 `#status-focus/#status-typewriter/#status-zen`（`index.html:129-133`），README:74-75 也写状态栏开关。
- **UI 视角**：这是纯可见文案错误，且用户是在设置里找模式时首先看到它；建议与 UI-02 同批修复（设置页文案/按钮语义清算）。另外这几个设置内按钮只是翻转状态且设置页仍盖在上面，用户看不到变化；若保留应显示 `aria-pressed` 当前态或点击后关闭设置。
- 不与 SF-23 的 README 合并：本项是应用内可见文案，独立成立。

### SF-19 设置「添加标签」即时写、绕过完成/取消（成立，P2；与 UI-02 同主题，不重复）
- 回读：`ui.ts:609-677` 的标签 chip/回车直接调 `h.onSetDocTags`；`onSetDocTags`（`main.ts:4792-4812`）先 `applyDocumentText` 写 front matter 再 `updateNote`；`onAbandon` 不还原文档。UI 提示文案「改标签会写进这篇的开头…可以撤销」也在 `ui.ts:611`。
- **UI 视角**：`SF-19` 已覆盖「设置标签即时写」，不需要另立新条；但请在最终报告把它与 UI-02 标为同一“设置页事务承诺不一致”簇：设置页同时承诺“完成才写入，Esc 放弃”，而选库（SF-01）、标签（SF-19）、完成按钮（SF-02/UI-02）三处各自破坏承诺。统一修复收益最高。
- 标签双真源（front matter vs notes-meta）的语义问题属 shelf-flows 主项，我无异议。

### SF-23 README / 旧问题清单冲突（部分成立，文档/验收面，不建议计为 UI 缺陷）
- 从 UI 验收角度：任务已提醒 `docs/问题清单.md` 是 v0.2.5 历史清单，不能照抄；问题在文档未标历史。README 的 v0.3.0 历史发布说明（自定义 CSS/标签 front matter）可以保留，但**当前特性段（README:64）**与 `notes.rs` 现状不一致成立；`docs/screenshot.png` 是真实旧/新界面混合（我实测 01-normal 与 docs/screenshot 布局接近但内容/计数不同），文档截图也会误导验收。
- 建议：只在最终报告列为 P3 文档维护项，不当 P2 UI；重点保留 `?ui=`/命令/快捷键由 SF-24 承接，避免重复计分。

### SF-24 命令/菜单/快捷键对账（部分成立，P3）
- 成立部分（已回读）：`main.ts:961-963` 仍保留 `?ui=themes` 打开 `openSettings('appearance')`；`index.html:136-149` 保留隐藏 `#toolbar` 与旧按钮；`baseCommands`（`4878-4932`）只见内联格式/脚注/目录等，无标题/列表/表格/代码块等段落命令；`baseCommands` 的 `{id:'mode', label:'显示 / 隐藏书架'}`（`main.ts:4885`）与 `runCmd case 'sidebar'`（`2436`）及原生 MENU `("sidebar", ...)`（`lib.rs:1330`）三套命名不一致（命令面板靠自带 `run: toggleSidebar` 能工作，仅内部/维护不一致）；原生 MENU 的 sidebar 无 accelerator（`lib.rs:1330` 第三个参数 None）。
- **局部不成立**：原文「`#icon-sidebar` 的 title 永远显示书架，即便书架正打开、动作是隐藏书架」——`style.css:130` `html[data-sidebar='1'] #icon-sidebar` 被隐藏（`display:none`），它只在书架隐藏时可见；此时动作确实是“显示书架”，`paintShortcutChrome` 写 `显示书架 (⌘⇧M)` 与实际动作一致。`aria-pressed` 在可见时也同步为 false（`main.ts:1574-1578`）。所以这个子断言建议删掉/改为“`#icon-sidebar` 可见文案本身 OK；问题只是同一开关在书架内是另一个按钮「收起书架（简洁模式）」”。
- `?ui=themes` 命名：我的实测 `?ui=themes` 未能打开设置（02-themes 实际是正常编辑态），不能证明 hook 坏，但足以说明该名称已误导验收；建议改 `?ui=appearance` 并在验证文档更新。SF-24 整体建议 P3，与我的 UI-15 死代码/旧规则一并清理。

### SF-25 书架 / dock / 右键菜单键盘与无障碍（成立，P3；dock 段与 UI-11 重复）
- 回读确认（非重复部分）：
  - `library.ts:48-50` `el.tabIndex=-1` + `style.css:4973` `#lib-tree:focus{outline:none}` + `main.ts:4886` 命令面板「笔记库」执行 `library.el.focus()` → 焦点落在无 outline 容器（我的 UI-08 只覆盖 outline 面板，未覆盖书架树，属漏项）。
  - `library.ts` 每次 `paint()` 全量 `replaceChildren()`；点击/Enter 打开笔记或折叠后按钮被移除、焦点掉到 body；`paintNote` 只给 `.on` 无 `aria-current`，folder 无 `aria-expanded`；`#lib-tree` 无 `role=tree`；命令面板「笔记库」没有键盘箭头。
  - `showLibraryContextMenu`（`main.ts:4474-4517`）只注册 `mousedown` 外部关闭；全局 Escape 链（`2505-2520`）不关闭 `.lib-ctx-menu`；键盘打开菜单后 Esc 无效、无方向键/焦点首项。
- **与 UI-11 重复**：SF-25 的「dock `role=tablist` 无 `aria-controls`/tabpanel、无左右方向键、`#shelf-settings` 无 role/aria-label」与我的 UI-11 完全同项；建议合并，只在 UI-11/SF-25 保留一条。若分开，SF-25 里删去 dock 段，只保留书架树 + 右键菜单。
- 我的 UI-11 已覆盖 `#shelf-settings` 缺 aria-label/haspopup；SF-25 文字未重复这点但同属 dock。修复优先级 P3 合理，但书架是核心区，建议在下一轮早期做。

### ED-05 任务列表 `li` 横向 flex 与 `ul:has` 误伤（成立，P1）
- 回读 `style.css:5108-5110` 与 `5116-5135`：`#content ul:has(input[type='checkbox']){list-style:none;padding-left:0}` 是任意后代；`#content li:has(>input[type='checkbox']){list-style:none;display:flex;align-items:baseline;gap:8px;margin:8px 0}`。comrak 任务项 `<li><input/> 文本 <ul>子列表</ul></li>` 使子列表成为同一行 flex item；外层普通 `ul` 只要包含任务子列表就被清圆点/缩进。静态推断成立，且代码/样式证据与 ED 报告一致。
- **UI 视角补强**：我实测的平铺任务列表已能看到 `.li-grip`（`main.ts:6996-7000` 给每个 `li` prepend 的 `<button>⋮</button>`）作为 flex 子项插在 checkbox 前（`/tmp/audit-ui/crop-list.png`）；修 ED-05 时不能忽略这个额外子项，否则 li-grip 会参与新的布局（绝对定位/独立列）。另外平铺任务列表在 01-normal 中视觉正常（勾选框绿色圆角、已勾选变灰），嵌套场景未实测；建议补一条真机嵌套任务列表截图进最终证据。
- 导出：`exporter` 舞台在 `#content` 内，ED-05/ED-17 叠加成立。

### ED-06 全选残留旧跨块 spanSel（成立，P1，交互）
- 代码证据链可信（`selectAll` 5286 起未 `clearSpan()`；`onKey` 先判 `spanSel`；`gatherCopy` 先 `spanOrdered`）。我未独立复跑脚本；从 UI/交互看与用户“全选后直接输入/复制”预期直接冲突，属常见键盘操作，P1 合理。与我的 UI 报告无重叠。

### ED-08 公式点击不弹编辑框 + 插入后不 remeasure 压住下一块（成立，P1，交互/布局）
- `scheduleMathBar` 仅 `applyEdit` 调用、`activateBlock/activateAt` 不调用 → 点击公式块只有光标，无“就地编辑”；`.math-edit` 为文档流内 block（`style.css:4879-4888`）而 `.blk` 绝对定位高度由虚拟化给，不 remeasure 会与下一块重叠，成立。
- **UI 补充**：`style.css:4888 .math-edit { color: var(--ink) }` 中 `--ink` 未定义（我的 UI-07）；即使修好布局，编辑框文字颜色仍退化继承，应一并换成 `--fg`。此外 `font: 13px/1.5 ui-monospace, monospace` 硬编码未用 `--md-mono`，与界面字体体系不统一（小项）。与 UI-07 是不同文件位置/不同根因，不重复。

### ED-09 草稿恢复不绑定原 key（成立，P1 数据；与 SF-17 同根）
- 回读 SF-17 的 `closeTab → newDoc → updateWelcome(true)` 与 ED-09 的 `openUntitledDraft` key 生成逻辑，二者共同构成草稿恢复缺陷簇。合并后的证据：`main.ts:1812-1822`（`draftKey` 用 `untitled-${t.id}`）、`main.ts:6357-6366`（恢复不复用 key/不删旧）、`main.ts:1077-1104`（newDoc 每次自增 id）。建议 P1。

### ED-10 任务勾选框键盘/只读/命中区（成立，P2 a11y；UI 漏项）
- 静态确认 `#content` 只有 `mousedown` 改源码（`main.ts:2080-2085`），`enableCheckboxes` 去掉 disabled（`virtual.ts:198-202`），Space 的 `change` 不写源码；只读态 `toggleTask` 无检查。
- **UI 视角补强**：01-normal/crop-list 实测勾选框视觉尺寸 15×15px（`style.css:5110`），无 `:focus-visible` 样式（全局 `button/input:focus-visible` 会对 input 给 outline 2px accent？注意 input 在 `:focus-visible` 全局规则内，但 `appearance:none` 自定义 checkbox 仍会得到 outline；ED 报告称“全文无对应规则”不准确？——实际全局 `input:focus-visible` 在 `style.css:4034` 会画 outline，需确认是否被后续覆盖；**这条子断言标待复核**。未找到 `#content input[type=checkbox]:focus-visible` 专属规则，但全局 input 规则适用）。15px 远小于 WCAG 2.5.8 24px；若把整行/标签做成点击区会更好。`.li-grip` + checkbox 两个图标相邻也增加误触。P2 维持；建议在修复时连同 UI-09 状态栏按钮一起做一轮“≥24px 命中区 + 可见焦点”的全局审计。
- 与 SF-25 的键盘缺口、UI-06 的把手噪声相互关联，但条目独立。

### ED-11 全局快捷键未避开应用内输入框/对话框（成立，P2 交互；UI 漏项）
- 我未逐行复跑，但报告给出的 `document.addEventListener('keydown')` 分支（⌘A/⌘N/⌘W/⌘Shift+P 无 `focusInForeignField()`）与主路径一致，和 SF-18（设置内点写作视图按钮不关闭设置）、SF-01（设置里选库/取消）共同显示设置/对话框输入焦点管理薄弱。建议保留 P2，并把它纳入“设置页与对话框”统一修复（与 UI-17 的焦点圈禁一起）。
- 与 SF-24 的快捷键对账是两件事（前者行为抢占、后者快捷键缺失/命名），不重复。

### ED-12 自动保存询问条/草稿恢复条落在 #workarea 左列（成立，建议升 P1；UI 漏项，需补进 UI 报告）
- **本条即 lead 消息所说的“ED-10 横幅布局”**（报告编号为 ED-12）。
- 回读确认：`showDraftBanner`（`main.ts:1864-1873`）`host = workarea; host.prepend(bar)`；`showAutosaveAsk`（`6707-6750`）同样 `(document.getElementById('workarea')||document.body).prepend(bar)`；`#workarea` 是 `display:flex` 横向容器（`style.css:508-515`：sidebar / sidebar-split / mainpane）；`#draft-banner,#autosave-ask` 仅有 `display:flex; gap; margin:8px 16px 0; padding...`（`style.css:4824-4835`），无 `position:fixed`、无 `width:100%`、无 `flex-basis:100%`、无 `order` 折行；整个文件只这些规则（`grep draft-banner` 仅 4824/4837/4841 数处）。
- **UI 影响与升级理由**：`offerAutosaveOnce()` 在 `newDoc` 末尾触发（首次、干净配置下必现），`showDraftBanner` 在检测到较新草稿时触发（崩溃恢复主路径）。横幅被当作 `#workarea` 第一个横向 flex item：它会把书架（`flex:none` 280px）和主区一起往右挤，标题/说明/「打开/保持关闭」按钮挤在窄列里，或者因 flex-shrink 压缩换行；这不是“小位置偏差”，而是新用户首次启动/草稿恢复时主界面布局直接坏掉。我 01 截图未出现是因为真实 WebKit localStorage 里已有 `md-autosave-asked=1`（隔离 HOME 没隔离 WebKit 存储），**属我实测覆盖不到的盲区**，不是该条不成立。
- 建议：最终报告把 ED-12 提到 P1（与 SF-16/SF-17/ED-09 的首启/恢复体验并列），修复：`showDraftBanner/showAutosaveAsk` 改为 `#mainpane.prepend(bar)`（放在 topbar/docbar 上方或 docbar 下方一行），或给横幅 `position:fixed; left:50%; top:...; transform:translateX(-50%); z-index:...`；同时给 `#autosave-ask` 恢复可见背景（当前 `background: transparent` 在 flex 列里更不可辨）。
- 与我的 UI-13（welcome 层叠）不同：ED-12 是横幅 DOM 父级错；UI-13 是欢迎页层叠。二者都属“首启/空白态壳层”，建议并入同一体验簇。

### ED-13 代码块/行内代码内触发斜杠/双链补全（成立，P2 交互；非 lead 说的 alert）
- 报告证据：`detectSlash`/`detectWikilink` 纯文本正则，`refreshSlashMenu`（`main.ts:5573-5595`）/`refreshWikilinkMenu`（`5484-5505`）不判块类型；`handleEnter` 前先 `handleSlashKey/handleWikilinkKey`（`3396-3397`）。`menu-probe.mjs` 实跑；我可信。
- **UI 视角**：弹层本身（`.slash-menu` z-index 80 `style.css:4331`）在代码块里出现并与正文重叠，是 popup 定位/输入上下文的可见异常；Enter 被吞则让代码行被删/被补全。P2 合理。与 ED-07（列表 Enter 在代码块内触发）同属“缺块类型上下文判断”，建议合并修复：抽 `isPlainTextBlock()` 同时保护列表续写、斜杠、双链；ED-23 的注释矛盾无需单列。与我的 UI-12（更多菜单焦点）不同层。

### ED-14 无首尾竖线 GFM 表格合并/加行丢列（成立，P2 编辑逻辑）
- 报告附 `table-probe2.mjs` 实跑输出；纯 `markup-edit.ts` 数据逻辑，UI 侧无异议。与我的 UI 报告无重叠；若最终报告以用户可见损失排序，P2 合适。

### ED-15 recalibrate 死代码 / cpl 估算偏差（成立，P2 估算；UI 侧只能间接感知）
- 代码证据（`virtual.ts:501-533` 未调用、`calibrate` 固定样例）与算术推导合理；从 UI 视角它是滚动条 thumb/大纲/“第 N 行”准确度的底层原因，但本次没有任何真机滚动实测，不能提供额外视觉证据。保留 P2，标记“待长文真机复核”（与 E 报告一致）。

### ED-16 五类 alert 背景被新规则覆盖（成立，P2 视觉；**UI 报告漏报**）
- **本条即 lead 消息所说的“ED-13 alert 背景”**（报告编号为 ED-16）。
- 回读确认：`style.css:2862-2880` 分别设置五类 `background: #f2f5f3 / #f1f6f2 / #f5f2fa / #faf5ea / #faf0ee`；`style.css:5077` `#content .markdown-alert { border-radius: 0 10px 10px 0; background: var(--code-bg); }`，与 `#content .markdown-alert-note` 同为 `(1,1,0)` 特异性且更靠后 → 全部背景变 `--code-bg #f6f8fa`；`5078-5082` 只重设 border-left-color。成立。
- **补充 UI-15/UI-16**：我的 UI-15 只泛指“旧主题/旧规则残留”，UI-16 讲硬编码；没有点到这条**新规则把既有五色 callout 视觉全部抹平**的具体回归。应把它并入 UI 视觉问题清单（建议编号 UI-22 或并入 UI-15 的“实例”），P2；修复：删 5077 的通用 background，把五类背景迁移成新 token（如 `--alert-note-bg` 等）并删 2862-2880 的旧色/旧主题规则；同时注意 ED-05 的导出舞台也挂 `#content`，alert 也会在导出中失真。

### ED-17 导出舞台缺 data-index / 任务列表 flex 进导出（成立，P2 视觉/导出；UI 漏报）
- 静态确认：首块 40px 规则是 `#content .blk[data-index='0'] h1`（`style.css:5064`）；`makeExportStage` 生成的 `.blk` 无 `data-index`（ED 报告引 `exporter.ts:57-68`），故 PNG/PDF 预览/导出首块 H1 按 34px；ED-05 的 `#content li:has(...)` 也会作用到舞台。与我的 UI 报告不重复，属导出与编辑器一致性；建议最终报告 P2，并注明 PDF 直出样式单薄部分“待真机复核”。
- UI 附注：`PDF` 直出与打印走的路是否补 #content 规则未实测；不要在最终报告写成已确认的导出文件效果，按 ED 原文标待复核。

---

## 三、重复关系与合并建议（避免最终报告重复计数）

1. **SF-02 = UI-02**（设置右上「完成」→ abandon）：完全重复，保留一条（建议 SF-02 为主体，UI-02 作为交叉引用）。
2. **SF-17 ≈ ED-09**（未命名草稿恢复）：同一根因（恢复不复用/绑定原 key、不删旧 key）的两个症状；合并为一条 P1，修复覆盖“复用空标签 + restoredFromKey + delete_draft”。
3. **SF-25 的 dock 段 ≈ UI-11**（tablist 缺 panel/aria-controls/方向键、齿轮无 aria-label）：同项；合并时保留 UI-11 的 `<button>` 语义，加上 SF-25 的书架树/右键菜单作为另一条或续段。
4. **ED-16 ⊂ UI-15/UI-16 的视觉清单但 UI 未具体列**：不是重复，是补强；把 ED-16 作为具体视觉回归实例并入 UI 清单。
5. **ED-05 与 UI-06 相交但不重复**：ED-05 是 li flex 布局回归；UI-06 是常驻把手噪声；但 `.li-grip` 是 li 的额外 flex 子项，修复时要共同考虑。ED-10 与 UI-06/09 同属命中区/键盘可达性簇，但不重复。
6. **SF-05 与 SF-06**：同根（书架刷新缺席），可合并为一条 P1「书架与当前文档/回收站操作失步」，修复点统一列出。
7. **SF-07 与 SF-15**：同根（library handlers 死代码），但症状分别是“库外星标/标签静默失败”和“新建不进库”；可在最终报告保留两条但标注共用修复。
8. **SF-16 与 UI-13**：互补不重复（何时显示 vs 显示成什么样）。
9. **设置页簇**：SF-02/UI-02（完成丢弃）、SF-01（选库覆盖）、SF-19（标签即时写）、SF-18（过时文案）、ED-11（输入框快捷键）与我的 UI-17（缺 modal/焦点圈禁）应归到同一「设置/对话框事务与焦点」体验簇，统一修最省。

---

## 四、UI 视角漏项与补强（给 lead 的最终汇总清单）

1. **ED-12 横幅布局应升 P1 并补进 UI 清单**：首启自动保存条/草稿恢复条成为 `#workarea` 左列；我实测未覆盖（真实 WebKit localStorage 已存在 `md-autosave-asked=1`）。这是本次交叉复核最值得升级的一条。
2. **ED-16 alert 五色背景被清零**：补进 UI 视觉清单（旧规则残留的具体回归实例）；与 UI-15/16 一组修。
3. **SF-18 设置「写作视图」文案**：应用内可见，确实过时；与 UI-02 同批修。我原报告遗漏。
4. **SF-25 书架树键盘/焦点与右键菜单 Esc**：我原报告 UI-11 只覆盖 dock；书架树（`#lib-tree:focus{outline:none}` + 全量重绘丢焦点 + 无 aria-current/aria-expanded + 命令面板聚焦不可见 + 右键 Esc 关不掉）是新的、有效的可访问性漏项；建议保留 P3（核心区域可考虑 P2）。
5. **ED-10 任务勾选框键盘/只读/15px 命中区**：我的 UI-06/09 未覆盖；加上 `.li-grip` 后任务行有多个小焦点目标，建议与 UI-09 合并做命中区审计。注：ED-10 说“全文无焦点规则”不严谨（全局 `input:focus-visible` 在 4034 行存在），但勾选框 15px 与 Space 不改源码事实成立；源码里无专属 checkbox 焦点规则，实际可见性待真机确认。
6. **SF-15 书架 `+` 新建语义**：我原报告未覆盖；属高可见的 affordance 误导，建议放进最终 UI/交互摘要（可定为 P2 偏上）。
7. **SF-01 选择笔记库被旧值覆盖**：属设置页交互链路，建议并入最终 P1 清单；与 UI-02 同屏但不同根因。
8. **SF-05/06/07 书架失步与静默失败**：视觉上表现为书架高亮/计数/右键星标异常，补进 UI 摘要的“状态一致性”类；细节留在 shelf-flows。
9. **ED-11 对话框/设置输入框内快捷键被抢**：交互高影响；与 SF-18/UI-17 一起处理。
10. **ED-17 导出舞台首块 H1 34px**：UI 一致性/导出视觉漏项；P2，PDF 部分待复核。
11. **SF-16 与 UI-13 组合修复**：若按 SF-16 让欢迎页重新显示，我的 UI-13（welcome 被 topbar/docbar 压住、480 高裁切）会立刻变成可见问题；最终报告应相邻提示。
12. **我的 UI-15/UI-16 得到 ED-16 的实例支撑**：旧主题/硬编码残留不只是维护债务，已经产生了 callout 背景被统一覆盖的可见回归；建议在最终报告把这两条从“清理建议”升格为“已知视觉回归 + 清理”。

---

## 五、对 lead 消息中编号/措辞的核对

- 「SF-02 与你的 UI-02 重复」：**是**，完全重复，合并即可。
- 「ED-10 横幅布局」：应为 **ED-12**（ED-10=任务勾选框）。ED-12 结论：成立，建议 P1，UI 报告漏报，已补。
- 「ED-13 alert 背景」：应为 **ED-16**（ED-13=代码块内斜杠/双链菜单）。ED-16 结论：成立，P2 视觉回归，UI 报告漏报，已补（补强 UI-15/16）。
- 「SF-18 设置文案」：成立（`ui.ts:718` 仍写“不放在状态栏”）。
- 「settings 标签即时写」：已被 **SF-19** 覆盖，无需另立；与 UI-02/SF-02 同属设置事务承诺，建议归组。
- 「welcome z-index」：SF/ED 报告均未覆盖；我的 **UI-13** 仍独立成立（与 SF-16 互补），保留。
- 「SF-25」：成立，但 dock 段与 UI-11 重复；另需删去 SF-24 中 `#icon-sidebar` 标题矛盾的子断言（按钮在书架打开时不可见）。

---

## 六、置信度与未复核边界

- 本复核为静态交叉核对，**未启动 GUI、未复跑** SF/ED 的测试脚本（`table-probe2.mjs`、`menu-probe.mjs` 等）；对带实跑结果的 ED-13/14、ED-05 等按“报告实跑+我回读代码/样式”采信。
- 我独立回读并确认的关键行：`main.ts:4778,5271-5274`（SF-01）、`main.ts:823,1217,4077,4448,4459,4468`（SF-05 刷新点）、`library.ts:18-25` + `main.ts:652-659`（SF-07/15 handlers）、`ui.ts:718`（SF-18）、`ui.ts:609-611`（SF-19 提示）、`style.css:130`（SF-24 `#icon-sidebar` 隐藏）、`main.ts:4885-4886`/`lib.rs:1330`（SF-24 命令/菜单）、`main.ts:1864-1873,6707-6750` + `style.css:508-515,4824-4841`（ED-12）、`style.css:2862-2880,5077-5082`（ED-16）、`style.css:5108-5110`（ED-05）、`main.ts:4474-4517` + `2505-2520`（SF-25 右键菜单）。
- 仍属“待复核”的项：ED-08 的“点击公式块”与重叠实际像素（未开 app）；ED-10 的 checkbox 全局 outline 最终是否被覆盖；ED-15 的长文滚动偏差；ED-17 PDF 直出样式；ED-12 的实际首启截图（建议修前在干净 WebKit 存储下补一张，当前 `/tmp/audit-ui` 无此状态截图）；所有窄窗/欢迎页断言。以上不影响本次交叉结论，但最终修复验收时需真机确认。
