# 墨 / Mo「界面与视觉」打磨审查报告

- 仓库：`/Users/laoer/Documents/MarkEditor`，基线 `737c508`（工作区干净，未修改任何仓库文件）
- 审查范围：ivyNote 对齐后的新外壳（书架树、顶部标签/面包屑/动作行、右侧大纲、底部 dock、状态栏三模式开关）、单套浅色 token、硬编码色与旧主题残留、响应式/窄窗口、模式与浮层、键盘/可访问性、细节打磨
- 方法：静态读 `web/index.html`、`web/src/style.css`（5158 行）、`web/src/main.ts`、`web/src/ui.ts`、`web/src/library.ts`、`src-tauri/tauri.conf.json`；估算 WCAG 对比度；用隔离 HOME + `/tmp/audit-ui/vault` 临时笔记库启动 debug 版 `Mo` 做真实 1400×860 窗口截图（`screencapture -x -o -l`，截图前指针移开并还原）；对照 `/tmp/ivy-ref/` 与 `docs/screenshot.png`
- 参考：`/tmp/ivy-ref/left.png`、`/tmp/ivy-ref/top.png`、`/tmp/ivy-ref/right.png`、`/tmp/ivy-ref/title.png`、`/tmp/ivy-ref/web-workspace.webp`、`docs/screenshot.png`

## 实测环境与截图

- debug 二进制：`src-tauri/target/debug/Mo`；隔离 HOME `/tmp/audit-ui/home`，settings.json 的 `notes_root` 指向 `/tmp/audit-ui/vault`（12 篇中文笔记，含深目录、长标题、标签、星标、任务/表格/代码/高亮等块）
- 已看截图（均 1400×860）：
  - `/tmp/audit-ui/01-normal.png`：正常编辑态（未激活窗口；文档、书架、大纲、状态栏、dock 均完整可见）
  - `/tmp/audit-ui/02-themes.png`：同一窗口激活态（实际仍是正常编辑态，且处于未保存态；`?ui=themes` 未打开设置页）
  - `/tmp/audit-ui/03-source.png`、`/tmp/audit-ui/03b-debug.png`：尝试通过本地代理注入 `?ui=source` 的验收截图；未进入源码模式，**不作为任何模式结论的证据**
  - 局部放大：`/tmp/audit-ui/crop-title.png`、`crop-list.png`、`crop-tree.png`、`crop-topright.png`、`crop-status.png`、`crop-status-center.png`、`crop-topbar-01.png`、`crop-topbar-02.png`、`crop-dock.png`
- 说明：仅正常编辑态取得真实窗口截图；`?ui=` hook 各模式、设置、搜索、窄窗等均未成功实测，相关条目依据静态代码推导并在条目中标注「待复核」。后端中断后由 lead 清理进程并恢复 localStorage 备份。

---

## P1（明显缺陷 / 回归 / 高影响体验）

### [UI-01] 标签页是纯 div/span 点击区，无 tab 语义、无键盘可达性
- 严重度：P1 ／ 置信度：确认
- 证据：`web/src/ui.ts:17-66`（`renderTabs` 用 `div.tab`、`span.tab-x`、`div.tab-add` + `onclick`）；`web/index.html:50`（`<div id="tabs" class="tabs">` 无 role）；`web/src/style.css:191-260,5013-5019`；`/tmp/audit-ui/01-normal.png`
- 现象与影响：标签切换、关闭 ×、新增 + 全部只能在鼠标点击时触发；`.tab` 无 `tabindex`、无 `role="tab"`/`aria-selected`，`.tab-x`/`.tab-add` 也不是 `<button>`。键盘用户无法聚焦、切换、关闭或新建标签；读屏器只看到一串普通文本/×/+，没有 tab 列表结构。当前标签关闭按钮常驻但低透明（0.45），也缺少明确的 24px 命中区。
- 最小修改建议：`renderTabs` 改用 `<button class="tab" role="tab" aria-selected>`、`<button class="tab-x" aria-label="关闭 …">`、`<button class="tab-add" aria-label="新建文档">`，`#tabs` 设 `role="tablist"` + 方向键 roving tabindex；`#mainpane` 编辑器区补 `role="tabpanel"`。

### [UI-02] 设置页右上「完成」标题写着“保存并关闭”，实际调用 `abandon()` 丢弃修改
- 严重度：P1 ／ 置信度：确认（静态代码；设置页未截图）
- 证据：`web/src/ui.ts:461-465`（`closeBtn.textContent='完成'`、`title='保存并关闭 (Esc)'`、`onclick=()=>abandon()`）；`web/src/ui.ts:1111-1112`（页脚 `saveBtn.textContent='完成'`、`onclick=()=>finish()`）；`web/src/ui.ts:1132`（提示“完成才写入，Esc 放弃”）；`web/src/ui.ts:1483-1488`（`requestClose()`→`abandon()`）；`web/src/main.ts:2516`
- 现象与影响：同一屏出现两个都叫「完成」的按钮，右上角带“保存并关闭 (Esc)”提示却执行放弃并回滚；页脚「完成」才保存。用户改完字号/设置点右上「完成」会静默丢失更改（Esc 放弃是设计，但提示写反）。这是数据/预期落差，不只是文案小瑕疵。
- 最小修改建议：右上角按钮改为「取消」或移除重复按钮，只保留页脚保存/取消；`title` 改为与行为一致的“放弃本次修改”；Esc 行为保持 `requestClose()`。

### [UI-03] `--fg-faint` 等次级文字大面积低于 WCAG AA 对比度，版本徽标/笔记图标尤其难读
- 严重度：P1 ／ 置信度：确认（对比度按 token 计算 + 截图观感）
- 证据：`web/src/style.css:28`（`--fg-faint: #8b9094`）；`style.css:5020-5021`（面包屑 12.5px）、`5048-5049`（状态栏 11.5px）、`4984`（笔记图标 `#a2a7ac`）、`4963`（版本徽标 9.5px `#5c7a5f` on `#e9efe4`）、`web/index.html:123-124,130-132`；截图 `/tmp/audit-ui/crop-topbar-01.png`、`crop-tree.png`、`crop-status.png`、`crop-title.png`
- 现象与影响：`#8b9094` 对白 `#ffffff` 仅 **3.22:1**、对 `#f6f8fa` 仅 **3.03:1**；却用于 11.5px 状态栏（已保存/字数/第 N 行、专注/打字机/禅未激活文字）、12.5px 面包屑、树计数、outline 计数、设置 nav 提示（10.5px）等小字号正文，全部低于 AA 4.5:1。`#a2a7ac` 笔记图标对 `#f6f8fa` 仅 **2.28:1**（非文本也低于 3:1），截图中几乎看不清；`brand-ver` 9.5px 仅 **4.07:1** 且过小，读起来像噪点。
- 最小修改建议：把 `--fg-faint` 加深到约 `#6b7176`（对白约 4.8:1）并复核 `#f6f8fa`；笔记图标改用 `--fg-dim` 或约 `#7a8187`；`brand-ver` 提至 11px 并改用 token（如 `--accent` on `--accent-soft`，4.64:1）。

### [UI-04] 多标签/长标题不省略：标签无限撑宽、滚动条隐藏，`+` 被挤出可视区
- 严重度：P1 ／ 置信度：待复核（按 CSS flex 规则静态推导）
- 证据：`web/src/style.css:5011-5019`（`#tabs { overflow-x:auto; scrollbar-width:none }`、`.tab { flex:none; gap:6px }`；无 `max-width`）；`style.css:191-230`（`.tab{flex:none; white-space:nowrap}`、`.tab-name{overflow:hidden;text-overflow:ellipsis}` 但无宽度约束）；`web/src/ui.ts:54-64`（`+` 追加在滚动容器末尾）；`web/src/style.css:5012`（滚动条隐藏）
- 现象与影响：`.tab` 是 `flex:none`，`.tab-name` 没有 `max-width/min-width`，长标题会把整行撑到整段文字宽度；`#tabs` 只做横向滚动。打开多个标签或一篇长文件名笔记后，后续标签和 `+` 被推到滚动区外，而滚动条被隐藏、无左右箭头/渐隐提示，鼠标滚轮（纵向）也无法滚动标签栏，用户看不到/点不到新增按钮。
- 最小修改建议：给 `.tab` 设 `max-width: 180px; min-width: 0`、`.tab-name { flex:1; min-width:0 }`；把 `.tab-add` 移到滚动容器外固定显示；给 `#tabs` 增加左右溢出渐隐或滚轮横向滚动；同时保留 `aria-label` 完整标题。

### [UI-05] 760px 最小窗口下新外壳无响应式规则：三栏固定宽度把主编辑区压到 140px
- 严重度：P1 ／ 置信度：待复核（静态推导；未实测窄窗）
- 证据：`src-tauri/tauri.conf.json:17-20`（width 1400、minWidth 760、minHeight 480）；`web/src/style.css:5102-5105`（新外壳唯一的响应式规则仅 `#outline-panel { width:200px }` 与 `.brand-name` 字号）；`style.css:4953-4955`（sidebar 220–420 可拖拽）、`5031`（outline 236/200 固定 `flex:none`）；`web/src/style.css:4288-4305`（`@media (max-width:820px)` 隐藏 `#window-mode/#save-state/#icon-history/#icon-theme` 等已不存在的元素，且 `.tabs{max-width:46vw}` 被后面 `#tabs{max-width:none}` 覆盖）；`style.css:411-414,5020-5025`（docbar 固定 padding + 4×30px 动作按钮）
- 现象与影响：窗口缩到 760px 时 sidebar 默认 280 + outline 200 后主区仅约 280px，正文列 744 被压成约 240px；若用户把书架拖到上限 420，主区只剩约 140px，而 docbar 动作行（4×30+间距+左右 padding ≈ 170px）放不下，会横向溢出或压住大纲；没有断点自动收起 sidebar/大纲、收起 docbar 次要按钮或把大纲改为抽屉。旧的 820/720 等断点针对已移除元素，实际不生效。
- 最小修改建议：在 `@media (max-width: 980px)` / `(max-width: 820px)` 为新外壳加规则：主区最小宽度保护（隐藏/抽屉化 outline，sidebar 叠加或自动 data-sidebar=0），docbar 动作行隐藏低优先级按钮（源码/分栏进「更多」）；清理/替换 4288-4305 的旧断点。

---

## P2（产品打磨、可访问性、边界可见问题）

### [UI-06] 每块/每条列表常驻「⋮⋮」「⋮」拖拽把手（35% 透明），列表出现双把手，抢正文视线
- 严重度：P2 ／ 置信度：确认（截图 + 代码）
- 证据：`web/src/style.css:4856-4875`（`.blk-grip { position:absolute; left:2px; top:2px; opacity:.35 }`、`.li-grip` 无隐藏）；`web/src/main.ts:6982-7015`（为每个 `.blk` 插 `button.blk-grip`、为每个 `li` prepend `button.li-grip`）；截图 `/tmp/audit-ui/01-normal.png`、`/tmp/audit-ui/crop-title.png`、`/tmp/audit-ui/crop-list.png`
- 现象与影响：截图中每个标题/段落左侧都有一个淡灰「⋮⋮」，每个任务项/有序列表项前面还各有一个「⋮」，任务列表变成“⋮ ☑ 文本”两层把手；与 ivyNote 干净的正文完全不同，静止时也一直可见。把手本身仅 12px 左右、仅靠 `title` 命名（可访问名就是「⋮⋮」），且只实现 dragstart、没有键盘重排，却作为 `<button>` 进入 Tab 序列（每个块/每条列表各多一个焦点站），键盘用户要在正文和工具栏之间穿过多排无意义按钮。
- 最小修改建议：默认隐藏 `.blk-grip/.li-grip`（仅在块 hover 或键盘 focus-within 时显示），去掉任务列表的 `li-grip`（或只在非任务列表 hover 显示）；加 `aria-label="拖动调整此段"` / `aria-label="拖动调整此条"` 并考虑用键盘可用的菜单重排替代纯拖拽。

### [UI-07] token 重命名漏改：`--ink` 未定义导致历史/回收站/命令面板遮罩失效，`--mono` 未定义使 8 处等宽字体失效
- 严重度：P2 ／ 置信度：确认（静态；浮层未实测）
- 证据：`web/src/style.css:3207`（`#history-panel` 背景 `color-mix(in srgb, var(--ink) 28%, transparent)`）、`3485`（`#trash-panel` 同）、`4151`（`#command-palette` 用 `var(--ink) 26%`）、`4888`（`.math-edit { color: var(--ink) }`）；`:root`（`style.css:17-54`）已无 `--ink`；`style.css:3325,3392,3460,3574,3759,3864,3906,4235`（`font-family: var(--mono)`），全文件无 `--mono` 定义
- 现象与影响：这 3 个浮层的 `background` 声明因变量无 fallback 而无效，只剩 `backdrop-filter: blur(2px)`，没有半透明压暗，弹层与底层白纸叠在一起，层级/聚焦明显弱于设计预期（历史、回收站、命令面板）。`.math-edit` 颜色继承而非 `--fg`；8 处本应等宽的时间/快捷键/代码文本退回正文字体（历史时间、快捷键列表等排版不齐）。这是旧 token `--ink/--mono` 改名为 `--fg/--md-mono` 时的遗漏。
- 最小修改建议：把上述 `var(--ink)` 改为 `var(--fg)`、`var(--mono)` 改为 `var(--md-mono)`（或 `--md-mono, ui-monospace, monospace`），并补一条“禁止未定义自定义属性”的检查。

### [UI-08] 大纲条目是不可聚焦的 div；当前标题指示弱，h1 命中项与普通项完全一样
- 严重度：P2 ／ 置信度：确认（代码；交互未实测）
- 证据：`web/src/ui.ts:258-330`（`createOutlinePanel`：`row = document.createElement('div')`，仅 `row.onclick`，无 `tabindex`/`role`）；`web/src/style.css:5036-5045`（`.outline-row.cur { color:var(--fg); font-weight:600 }` 之后 `.outline-row[data-level='1'] { font-weight:600; color:var(--fg) }` 同等特异性且更靠后）；`style.css:1354-1362,5044`（`.outline-close` 仅 15px 字形、`--fg-faint` 3.22:1、padding 0 2px）；截图 `/tmp/audit-ui/01-normal.png` 右侧大纲
- 现象与影响：键盘/读屏用户无法跳转到大纲任意标题（鼠标专用 div），关闭 × 的命中区仅约 19×15px、对比度 3.22:1。所有 h1 行本来就是 600 加粗/`--fg`，`cur` 状态对 h1 不产生任何视觉差异；h2 仅靠“变黑加粗”，滚动阅读时难以一眼看出当前章节。大纲计数「6 项」用 11px `--fg-faint`，也偏弱。
- 最小修改建议：每条改成 `<button type="button" class="outline-row">`（或加 `tabindex=0 role=button` + Enter/Space），`.outline-row.cur` 增加左侧 2px 强调色条或淡色背景（不要只靠字重/颜色），h1 当前态需可区分；关闭按钮扩大到 28×28 并加深颜色。

### [UI-09] 状态栏三模式按钮实际高度约 23px、字号 11.5px，命中区低于 24px 且文字过小
- 严重度：P2 ／ 置信度：确认（按 CSS 盒模型计算 + 截图）
- 证据：`web/src/style.css:995-1029`（`button.status-chip { font-size:12px; border:1px solid; padding:2px 10px 2px 22px }`、`::before` 圆点 10px）；`style.css:5048-5049`（`#statusbar { height:26px; font-size:11.5px }`、`#statusbar .status-chip { font-size:11.5px }`）；`web/index.html:129-133`；截图 `/tmp/audit-ui/crop-status.png`
- 现象与影响：`11.5px × 1.5 = 17.25px` 行高 + 上下 2px padding + 2px 边框 ≈ **23.25px** 高，`专注/打字机/禅` 三个胶囊在 26px 状态栏里上下仅余约 1.4px，鼠标命中区高度小于 WCAG 2.2 AA 的 24px 最低目标；11.5px 中文在 1400×860 截图中已接近不可读，未激活态还是 3.03:1 的 `--fg-faint`（见 UI-03）。8px 间距下三个按钮也容易点错。
- 最小修改建议：把状态栏升至 28–30px，模式按钮最小高度 24px、字号至少 12px（理想 12.5px），未激活文字改 `--fg-dim`；三个 toggle 可合并为一组分段控件（segmented），但保持每个 ≥24px 高。

### [UI-10] 未保存态的“点击保存”是 `<span>`，只能鼠标点，键盘无法触发
- 严重度：P2 ／ 置信度：确认（代码）
- 证据：`web/index.html:122`（`<span id="status-saved">已保存</span>`）；`web/src/main.ts:2252-2254`（`ui.statusSaved?.addEventListener('click', ...)`）；`web/src/style.css:4924-4927`（`.is-dirty { cursor:pointer; text-decoration:underline }`）；`/tmp/audit-ui/02-themes.png` 左下状态“未保存 · 点击保存”
- 现象与影响：状态文案明确邀请“点击保存”，但元素是不可聚焦的 span，没有 role/tabindex/键盘事件，读屏也不播报为可操作；同时 `#status-saved` 没有 `aria-live` 状态语义，状态变化依赖视觉。用户键盘操作时只能另找 Cmd/Ctrl+S 或菜单。
- 最小修改建议：把 `#status-saved` 换成 `<button type="button" class="status-saved">`（干净态可 `disabled`/`tabindex=-1`，脏态可聚焦），或把点击处理挂到已有 `<button id="status-chars">` 同类控件上；增补 `aria-live="polite"` 到状态文本容器。

### [UI-11] Dock 的 `role="tablist"` 只做了一半：tab 与面板无关联、无方向键漫游，齿轮按钮无 aria-label/haspopup
- 严重度：P2 ／ 置信度：确认（代码）
- 证据：`web/index.html:30-44`（`#shelf-dock role="tablist"`，三个按钮 `role="tab" aria-selected`，`#shelf-settings` 无 role/aria-label；无 `aria-controls`/`id`）；`web/src/main.ts:1578-1587`（仅同步 `aria-selected` 与 `.on`）；`web/src/style.css:4999-5008`；`web/index.html:12-29`（头部 `#shelf-search` 与 dock 第二个 search tab 重复同一动作“筛文件”）
- 现象与影响：tablist 没有配套 tabpanel（`#sidebar-body` 三个内容区无 `role="tabpanel"`/`aria-labelledby`/`id`），读屏无法知道选中 tab 控制哪块内容；tab 之间不支持左右方向键，需逐个 Tab；设置齿轮只靠 `title="设置"` 命名，没有 `aria-haspopup="dialog"` 或 `aria-expanded`。头部搜索与 dock 搜索两个同样的图标同一功能并排存在，让“dock 是对工作区的导航”语义变含糊。
- 最小修改建议：给三个内容面板加 `role="tabpanel"` 和对应 id，tab 加 `aria-controls`，实现 tablist 的 ArrowLeft/Right/Home/End 与 roving tabindex；齿轮补 `aria-label="设置"`、`aria-haspopup="dialog"`；考虑移除 dock 重复的 search tab 或头部搜索按钮之一。

### [UI-12] 「更多」菜单未管理焦点/方向键，`role="menu"` 语义不完整
- 严重度：P2 ／ 置信度：确认（代码；菜单未截图）
- 证据：`web/index.html:68-79`（`aria-haspopup="menu" aria-expanded="false"`、`#more-menu role="menu"`、按钮 `role="menuitem"`）；`web/src/main.ts:2262-2278`（仅切换 hidden 与 aria-expanded，无 focus 转移）；`web/src/main.ts:2476-2481`（点击后关闭）；`web/src/main.ts:2505-2520`（Esc 只 `setMenu(false)`）
- 现象与影响：打开菜单后焦点仍停留在触发按钮上；没有 ArrowUp/Down/Home/End 在 menuitem 间移动，没有打开时把焦点送入第一项、关闭后归还触发按钮；Tab 会按 DOM 顺序进入菜单项但不符合 role=menu 的交互模型。键盘用户可“碰巧 Tab 进去”，但不知道当前项。
- 最小修改建议：`setMenu(true)` 时聚焦第一个 menuitem；加 `keydown` 处理 ArrowUp/Down/Home/End/Escape，关闭时 `moreBtn.focus()`；或直接将菜单改为普通 `<details>`/popover 列表按钮并去掉 menu role。

### [UI-13] 欢迎页写在 `#mainpane` 的 `inset:0` 上但 z-index 15 低于 topbar(20)/docbar(19)，短窗口无滚动会裁切
- 严重度：P2 ／ 置信度：待复核（静态推导；欢迎页未截图）
- 证据：`web/src/style.css:670-681`（`#welcome { position:absolute; inset:0; z-index:6; ... justify-content:center; padding:40px 24px }` 无 `overflow-y:auto`）；`style.css:85-108`（`#topbar z-index:20`、`#docbar z-index:19`）；`style.css:5053`（后来把 `#welcome` 改为 `z-index:15`，仍低于 20/19）；`style.css:5041-5042`（welcome 内部 `.welcome-brand / .welcome-actions / .welcome-notes / #welcome-recent` 累计高度远超 400px）；`web/src/main.ts:1734-1755`（welcome 仅切 hidden，不隐藏 topbar/docbar）；`src-tauri/tauri.conf.json:20`（minHeight 480）
- 现象与影响：欢迎页以绝对定位覆盖整个 mainpane，但 topbar/docbar 的层叠高于它，因此欢迎态仍会显示空标签栏 +「未命名」面包屑 + 源码/分栏/更多等动作行压在上面，而不是干净的欢迎页；同时 `#welcome` 没有滚动容器、`justify-content:center`，在 480px 最小高度（WebView 可用高度约 450）下品牌区/近期列表会被上下裁切且无法滚动。
- 最小修改建议：welcome 显示时给 `#mainpane` 加 `[data-welcome='1']` 隐藏 `#topbar/#docbar`（或提高 welcome z-index 并把 topbar/docbar 纳入 welcome 内），`#welcome { overflow-y:auto; justify-content:flex-start; padding-block:48px }` 或改为 `min-height` 流式布局。

### [UI-14] 原生标题栏保留系统标题“墨”，与下方品牌字“墨”重复；红绿灯与首行未按 ivy 无标题栏构图对齐
- 严重度：P2 ／ 置信度：确认（截图）
- 证据：`/tmp/audit-ui/02-themes.png`、`/tmp/audit-ui/crop-topbar-02.png`（激活窗口：左上红绿灯右边出现原生标题“墨”，下一行书架头又是大号衬线“墨 v0.3.0”）；`/tmp/audit-ui/crop-topbar-01.png`（未激活时原生“墨”仍在 x≈68,y≈18）；`src-tauri/tauri.conf.json:12-22`（未设 `titleBarStyle`/`hiddenTitle`）；`/tmp/ivy-ref/left.png`、`/tmp/ivy-ref/top.png`（ivyNote 品牌从窗口顶栏开始、没有原生标题文字与第二行品牌）
- 现象与影响：窗口激活时左上出现两个“墨”（系统标题 + 书架品牌），视觉重复且廉价；原生 28px 标题栏把整个 WebView 内容下移，使侧栏头部 y≈42 与 topbar 标签 y≈44 相对参考图（品牌即顶栏）多出一截系统 chrome；在 760 宽窄窗下这 28px 更显浪费。
- 最小修改建议：在 `tauri.conf.json` 设 `titleBarStyle: "Overlay"`（或 `hiddenTitle: true` 保留红绿灯）并把 `#shelf-head` / `#topbar` 顶部安全留白按红绿灯高度对齐；或明确用自定义 titlebar 把品牌放到红绿灯右侧。

### [UI-15] 旧主题/旧 GitHub 配色残留 + 整段新外壳覆盖式重写，样式债务导致后续改一处漏一处
- 严重度：P2 ／ 置信度：确认（静态）
- 证据：`web/src/style.css:2197`（`#0969da`）、`2369`（`#cf222e`）、`2882-2886`（`[data-theme='dark']` 提示块）、`2889-2894`（深色主题卡）、`5095`（`.theme-card, .theme-cards, .code-theme-card, .code-theme-cards { display:none !important }` 只是隐藏而非删除）；同文件重复定义 `#topbar`（85 / 5010）、`#docbar`（97 / 5020）、`.tab`（191 / 5013）、`#outline-panel`（1311 / 5031）、`#welcome`（670 / 5053）、`#statusbar`（880 / 5048）、`.menu`（347 / 5026）、`.outline-row.cur`（1387 / 5039）；`style.css:4288-4305` 断点仍引用已不存在的 `#window-mode/#save-state/#icon-history/#icon-theme`
- 现象与影响：单主题已上线，但暗色选择器、GitHub 旧蓝/红、主题卡 DOM 样式仍在；新旧同名规则靠文件末尾覆盖，特异性相同看谁靠后（UI-08 的 h1 覆盖即例子）。`--ink`/`--mono` 等漏改（UI-07）正是这种残留的直接产物。旧 `@media` 里隐藏已删元素、给 `.tabs` 设 `max-width:46vw` 也被 5011 行覆盖成死规则，误导后续维护与响应式判断。
- 最小修改建议：删除 `.theme-*`/`.code-theme-*`/`[data-theme='dark']` 及旧 `#0969da/#cf222e/#8250df` 分支；把新外壳的 ~260 行提升为唯一规则，旧同名定义合并；用 stylelint `declaration-block-no-duplicate-properties`/`no-duplicate-selectors` + 禁用未定义变量检查防回归。

### [UI-16] 新外壳仍散落硬编码色/阴影，未走 `:root` token（含已算出的对比度问题）
- 严重度：P2 ／ 置信度：确认
- 证据：`web/src/style.css:4963`（`.brand-ver` 硬编码 `#5c7a5f/#e9efe4`）、`4984`（`.tree-note .tree-ico { color:#a2a7ac }`）、`4999`（`#shelf-dock { background:#fff; box-shadow: rgba(20,24,28,.08) }`）、`5026`（`.menu` 阴影 rgba）、`5073`（`#content mark { background:#dff2e8 }`）、`5118-5139`（checkbox `#c5cbd0/#fff`）、`5150-5156`（`color-mix` 内联色）；而 `:root`（`style.css:17-54`）已声明 `--accent/--accent-soft/--fg-dim/--border/--paper` 等
- 现象与影响：与文件头注释“颜色全部走变量”相悖；硬编码的 `brand-ver`、`tree-note` 正是对比度不达标（UI-03）的几处，且无法随主题/系统对比度偏好统一调整；后续调色要逐行 grep 十六进制，容易再出现新 token 值不一致（如 `#dff2e8` 与 `--accent-soft #e9f4ee` 两套绿色底）。
- 最小修改建议：把 `brand-ver`、`tree-note` 图标、`mark`、checkbox 边框、dock 背景/阴影收进 `:root` 新变量（如 `--fg-icon-muted`、`--mark-bg`、`--control-border`、`--shadow-dock`）；`#0969da/#3d6df2` 等 fallback 一并清除。

### [UI-17] 全屏设置页没有 dialog/modal 语义与焦点圈禁，Tab 会跑到被遮住的主界面
- 严重度：P2 ／ 置信度：待复核（静态；未截图）
- 证据：`web/src/ui.ts:445-471`（`#settings-page` 是普通 div，无 `role="dialog"`/`aria-modal`/`aria-labelledby`；标题为 h1）；`web/src/style.css:3591-3603`（`position:fixed; inset:0; z-index:75`）；`web/src/main.ts:2516`（Esc 关闭）；`web/src/ui.ts:1474-1479`（打开时仅 focus 当前 nav 按钮）；打开时未对 `#app` 设 `inert`/`aria-hidden`
- 现象与影响：设置页视觉上盖住全屏，但 DOM 中 `#settings-page` 追加在 `body` 末尾、`#app` 仍在 Tab 序列；键盘连续 Tab 会从设置页跑到背后不可见的侧栏/标签/状态栏控件，读屏器也会把背后的内容当成可操作区域；打开设置没有模态公告（读屏不知道进入了设置页）。
- 最小修改建议：给 `#settings-page` 加 `role="dialog" aria-modal="true" aria-labelledby="settings-title"`，show 时对 `#app` 设 `inert`（关闭移除），实现 Tab 首尾循环；打开/关闭时管理焦点归还到触发按钮。

### [UI-18] 状态栏中间空容器在正常态仍画出两条竖线，看起来像坏掉的空槽
- 严重度：P3 ／ 置信度：确认（截图 + CSS）
- 证据：`web/src/style.css:951-963`（`.status-center` 始终 `border-left/right: 1px solid var(--border)` + `padding:0 12px`，绝对居中，空时仍有左右边框）；`5048-5050`（新外壳只改边框颜色为 `--border-soft`）；截图 `/tmp/audit-ui/crop-status-center.png`、`/tmp/audit-ui/01-normal.png`（x≈683 处空槽两条竖线）
- 现象与影响：正常编辑时 `.status-center` 的 `#status-perf` 为空（只有 `?diag` 才填），但两条发丝线仍把状态栏切成一个空白小格，视觉上像未加载完的控件/分隔错误；ivyNote 状态栏没有这种空槽。
- 最小修改建议：给 `.status-center` 加 `:empty` 隐藏规则（实际它内含空 span，可用 `:has(#status-perf:empty)` 或 JS 切换 class），或空时 `border-color: transparent`；仅在有诊断/选区数据时显示边框。

### [UI-19] Dock 形态与 ivyNote 参考差距明显：小号 5 图标胶囊 vs 通栏 6 图标底栏，且含重复搜索与设置齿轮
- 严重度：P3（建议）／ 置信度：确认（截图对照）
- 证据：`/tmp/audit-ui/01-normal.png`、`/tmp/audit-ui/crop-dock.png`（dock 约 172×46，位于 280px 侧栏底部居中，激活文件图标为浅灰圆底）；`/tmp/ivy-ref/left.png`（dock 几乎撑满侧栏宽度约 540/620，6 个等距图标、选中圆底更明显）；`web/src/style.css:4999-5008`；`web/index.html:30-44`（5 个：文件/搜索/双链/设置，设置前有分隔线）
- 现象与影响：作为“对齐 ivyNote”的主要识别件，当前 dock 太窄、留白不均（左 58px / 右 50px），功能上把搜索（头部已有）重复放进来、把设置齿轮塞进导航 dock，缺少参考图那种“工作区切换器”的均衡节奏；激活态灰底与 hover 的 `#eef0f2` 区别很小（截图里仅圆圈略深），选中项不够醒目。
- 最小修改建议：按 ivyNote 把 dock 拉成 `width: calc(100% - 32px)`、`justify-content: space-around` 并消除重复项（搜索收回头部，设置移出或独立到头像位替代）；激活态用更明确的 `--pill` + 稍强对比或 2px 外边，保持 34px+ 命中区。

### [UI-20] 面包屑把当前笔记标题也拼进去，与标签页内容重复；库外文件只剩“末级目录 / 文件”
- 严重度：P3（建议）／ 置信度：确认（截图 + 代码）
- 证据：`web/src/main.ts:1449-1474`（`updateCrumb`：`rel.split('/')` 包含文件名，`el.textContent = parts.join(' / ')`；库外只取 `dirName = dir.split('/').pop()`）；截图 `/tmp/audit-ui/01-normal.png`、`crop-title.png`（“工作 · 产品与设计 / ivyNote 发布计划 / 产品发布 · 工作台”，标题已在标签胶囊“产品发布 · 工作台”里完全重复）；参考 `/tmp/ivy-ref/top.png`（面包屑到“ivyNote 发布计划”为止，当前标题由标签/正文 h1 承担）
- 现象与影响：面包屑的职责是“我在哪”，现在最后一级重复当前标题且占用本来就紧张的 docbar 宽度；窄窗时先被 truncate 的就是路径信息。库外文件的更长上级路径被折叠成只剩父目录名，`title` 里才有完整路径（悬停才可读）。
- 最小修改建议：库内去掉最后一段文件名，只保留祖先路径（到所在目录），ivyNote 同款；库外显示 `~/` 缩写后的相对路径而非只取末级目录；保留 `title=docPath`。

### [UI-21] 无 `prefers-reduced-motion` 处理，光标闪烁/箭头过渡不受系统减弱动效约束
- 严重度：P3 ／ 置信度：确认（静态）
- 证据：`web/src/style.css:2407-2410`（`.md-caret` 等 `animation: md-caret-blink 1.05s steps(1,end) infinite`）；`:2411,2427` 仅 `animation:none` 给特定状态；`style.css:4981`（`.tree-chev { transition: transform .12s ease }`）；全文件无 `@media (prefers-reduced-motion: reduce)`
- 现象与影响：系统开启“减弱动态效果”后，1.05 秒无限闪烁光标和箭头旋转过渡仍运行；对前庭/注意力敏感用户不友好，也是可访问性清单的常见缺项。当前动效很少，补齐成本低。
- 最小修改建议：增加 `@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration:.01ms !important; animation-iteration-count:1 !important; transition-duration:.01ms !important; } }`，至少覆盖 `.md-caret` 与 `.tree-chev`。

---

## 核对过没问题（已确认/静态核对）

- **新单主题 core token**：`--fg #1d1f20` 对白 16.55:1、`--fg-dim #54595e` 对白 7.08:1、`--accent #2a7a55` 对白 5.23:1；激活态绿色胶囊 `--accent` on `--accent-soft #e9f4ee` = **4.64:1**（过 AA）、白字 on accent 5.23:1，且激活态同时有实心圆点（非仅靠颜色）。
- **1400×860 正常布局比例与 ivyNote 参考接近**：sidebar 280 / outline 236 / 内容列 744 / 标题 40px；标题基线 x≈350、y≈148，与 `/tmp/ivy-ref/web-workspace.webp` 按 1400 缩放后（≈343 / 152）基本吻合；参考 `/tmp/audit-ui/01-normal.png`。
- **`aria-expanded` / `aria-pressed` 同步**：`#icon-more` 在 `setMenu` 同步 `aria-expanded`（`main.ts:2264-2269`）；`applyPrefs` 同步 `#icon-sidebar/#icon-outline` 的 `aria-pressed` 与 dock `aria-selected`（`main.ts:1574-1587`）；`syncSrcButtons` 同步源码/分栏 `aria-pressed`（`main.ts:1541-1545`）。
- **`[hidden]` 强制隐藏**：`style.css:59-61 [hidden]{display:none!important}`，避免 `display:flex` 覆盖 UA 规则。
- **Esc 总控**：`main.ts:2505-2520` 依次关闭 more-menu / slash / wikilink / 模式视图 / 命令面板 / 导出 / 搜索 / 历史 / 回收站 / 阅读 / 设置 / 禅 / 大纲 / 全屏，顺序合理（设置页 Esc 语义见 UI-02）。
- **dock 与动作行图标按钮命中区**：dock 34×34、docbar 动作 30×30、tree 行 min-height 31，均 ≥24px；`focus-visible` 全局 2px accent outline 覆盖 button/input/select/textarea/[tabindex]（`style.css:4033-4039`）。
- **长树标签省略**：`.tree-label` ellipsis + `b.title` 完整标题（`style.css:4980`、`library.ts:258-264`），实测“非常深的一个文件夹用来…”与长笔记名均能截断不破坏布局（`/tmp/audit-ui/01-normal.png`）。
- **welcome 时大纲隐藏**：`body:has(#welcome:not([hidden])) #outline-panel { display:none!important }`（`style.css:1332-1334`）；分栏时 welcome 隐藏（`5092`）。
- **源码/分栏/禅的模式基础结构存在**：`data-view` 分支（`style.css:4401-4436`、`5087-5091`）与 `data-zen='1'` 隐藏 topbar/sidebar/statusbar/outline/docbar（`4441-4445`、`5143`），且新规则最后覆盖旧规则；但未实测（见下）。
- **深色/主题入口已无可见 UI**：`style.css:5095` 隐藏 theme cards；`loadPrefs` 不再读取 theme（`main.ts:443-490`），设置页外观只保留阅读排版；但残留样式仍需清（UI-15）。

## 未能实测 / 待交叉确认

1. **`?ui=` hook 各状态**：`?ui=themes` 本次运行没有打开设置页（`02-themes.png` 实际是激活窗口的正常编辑/未保存态）；代理注入 `?ui=source` 的尝试也未进入源码模式（`03-source.png` 停在了侧栏“反向链接”态，`03b-debug.png` 无注入标记），因此 **设置页/外观/各分区、搜索面板、双链面板、源码、分栏、专注、打字机、禅、历史、回收站、导出、命令面板、右键/斜杠/双链补全菜单、查找替换面板、字数统计** 均只有静态代码审查，没有截图实测；请其他审查员或后续验收用正确入口交叉确认。
2. **窄窗口/低高度**：980/760/640 断点、760×480 最小窗口、高 DPI/缩放、多标签溢出、深目录滚动、长路径/大量标签、空库/无库/错误态均未实测；UI-04、UI-05、UI-13 为 CSS 推导，需实机复核。
3. **欢迎页**：未进入 welcome 态（隔离 settings recent 为空但 CLI 直接给路径）；z-index 与 480 高裁切为静态推导（UI-13）。
4. **`--ink`/`--mono` 视觉后果**：历史/回收站/命令面板/公式编辑未打开验证，遮罩失效按 CSS 变量解析规则推导（UI-07）。
5. **专注模式持久化打开文档时的首块**：`openDoc` 末尾对非空文档会回退到最后一个块再 `activateBlock`（`main.ts:4015-4023`），若未点击正文，可能与“专注当前块/首块”的预期有偏差；未实测，留待交互/逻辑审查员确认。
6. **对比度数值**：按 `:root` 声明色与 `#fff/#f6f8fa` 静态计算（sRGB 相对亮度标准公式），未考虑 macOS 字体平滑/缩放的感知差异；`--gold #b8862b` 对白约 3.2:1，星标为纯图标状态（另有 `.tree-star` 位置提示），可作 P3 复核。
7. **截图环境注意**：debug 版与真实用户共用 `~/Library/WebKit/com.markeditor.desktop` 的 origin localStorage；本轮启动前已备份，后端中断后由 lead 清理并恢复备份。`01-normal.png` 来自干净默认偏好；`02-themes.png` 出现未保存态/脏点与 `03-*` 的 backlinks 侧栏属于会话残留状态，不作为干净基线之外的结论依据。

---

### 优先级建议（若只修一轮）

1. 先修 **UI-02**（设置误丢改动）与 **UI-01/UI-04**（标签键盘与溢出，直接影响多标签核心路径）。
2. 统一对比度与 token：**UI-03 + UI-16 + UI-07 + UI-15** 可一并做（改 `--fg-faint`、补 `--ink/--mono`、删旧主题/硬编码）。
3. 视觉回正：**UI-06** 隐藏常驻把手、**UI-14** 处理原生标题栏、**UI-19/UI-20** 按 ivyNote 调 dock 与面包屑、**UI-08** 大纲可聚焦与当前态。
4. 响应式与欢迎页：**UI-05/UI-13** 实测后补断点；**UI-09/UI-10/UI-11/UI-12/UI-17/UI-18/UI-21** 作为下一轮可访问性/细节收口。
