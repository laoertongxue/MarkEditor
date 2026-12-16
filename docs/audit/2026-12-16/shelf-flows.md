# MarkEditor 书架 / 笔记库 / 设置 / 命令与文案一致性审查（shelf-flows）

- 基线：`main` @ `737c5083948b852852de2f308bebea18dc539418`（工作区干净，只读审查，未改仓库任何文件）
- 范围：`web/src/library.ts`、`web/src/main.ts`（书架/设置/欢迎页/命令/快捷键接线）、`web/src/ui.ts`（设置页/回收站/命令面板）、`web/src/backlinks.ts`、`web/src/shortcuts.ts`、`web/index.html`、`web/src/style.css`（相关段落）、`src-tauri/src/lib.rs`（MENU/命令）、`src-tauri/src/app/notes.rs`、`src-tauri/src/app/settings.rs`、`README.md`、`docs/问题清单.md`（旧清单）
- 方法：当前代码静态追踪 + 跨文件调用链对账；`npm test`（通过，3 组）、`npx tsc --noEmit`（通过）、Rust `cargo test --lib`（见文末）；另用 /tmp 独立脚本验证 `notes.rs` 的 256KB 字节切片 panic（未改仓库）。
- 未启动 Tauri / Vite / 任何 GUI（其他审查员负责真机截图）；带「待复核」的条目是静态链路明确、但未在真窗口实测。

---

## P0

无。没有发现确定性的不可逆数据丢失或启动崩溃级问题；但 P1 的 SF-01 / SF-02 / SF-03 / SF-04 都直接破坏主流程或用户设置数据，建议按 P0 优先级处理。

---

## P1

### [SF-01] 设置 → 文件「选择笔记库…」选的目录，点「完成」会被旧值覆盖；取消/完成还与 Rust 落盘不一致

- 严重度：P1 · 置信度：确认（静态链路）
- 证据：
  - `web/src/ui.ts:797-805`：`notesRootBtn.onclick` 调 `h.onPickNotesRoot()`，成功后只改组件内 `notesRoot` 并 `markDirty()`。
  - `web/src/main.ts:4778`：`onPickNotesRoot: () => invoke<string | null>('pick_notes_root')`——只 invoke，不更新 `main.ts` 的 `settings.notes_root`，也不 `refreshLibrary()`。
  - `src-tauri/src/lib.rs:354-364`：`pick_notes_root` 选完目录立刻 `save_settings` 写盘。
  - `web/src/main.ts:5271-5274`：`saveSettings(s)` 里 `s.notes_root = settings.notes_root`（仍是旧值，通常 `''`），随后 `invoke('save_settings', { settings })` 写回旧值。
  - `web/src/ui.ts:1374-1386, 1413-1417`：`collect()` 取组件内新 `notesRoot`，但主进程在 `saveSettings` 又用旧值覆盖。
- 现象与影响：
  1. 在 设置→文件 选新笔记库 → 点「完成」：磁盘与内存都被写回旧 `notes_root`，选的库白选，书架不刷新，状态栏只显示“设置已保存”。
  2. 选完 → 点「取消」/Esc：Rust 已把新 `notes_root` 写盘，主进程内存还是旧值；之后 `refreshLibrary` 用内存 `settings.notes_root` 算 root（`main.ts:4409-4423`），`list_notes` 却从磁盘读 `notes_root`（`lib.rs:314-318`）→ 书架根目录与列出的笔记来自两个不同库，`relPath` 只能回退成 basename，标签/星标也按另一库校验。
  3. 只有从欢迎页或书架空态走 `main.ts:4444-4450 pickNotesRoot()` 才会更新内存（但那条路选库时若当前稿在库外又见 SF-07）。
- 最小修复建议：设置页的 `onPickNotesRoot` 改走 `main.ts` 的 `pickNotesRoot()`（或在其 `.then(p => { if (p) { settings.notes_root = p; notesRoot = p } })` 中同步内存）；`saveSettings` 不应擅自覆盖 `s.notes_root`；选库后统一 `refreshLibrary()`/`refreshBacklinks()`。

### [SF-02] 设置右上角「完成」调的是 `abandon()`——与页脚「完成」语义相反，且 title 写着「保存并关闭 (Esc)」

- 严重度：P1 · 置信度：确认
- 证据：`web/src/ui.ts:460-465`（`closeBtn.textContent = '完成'`、`closeBtn.title = '保存并关闭 (Esc)'`、`closeBtn.onclick = () => abandon()`）；`web/src/ui.ts:1413-1423`（`finish()` 才 `h.onSave(collect())`，`abandon()` 只隐藏并回滚快照）；`web/src/ui.ts:1108-1117`（页脚另一个「完成」调 `finish()`，另有「取消」）；`web/src/ui.ts:1484-1487`（Esc/关闭 → `abandon()`）。
- 现象与影响：同一个设置页出现两个文字完全一样的「完成」：右上角那个点了等于「取消」，页脚那个才保存。用户改完自动保存间隔/拼写等，顺手点右上角「完成」，所有修改被静默丢弃且阅读排版也被回滚，界面没有任何“已放弃”的提示。title 还告诉用户 Esc=保存并关闭，而 Esc 实际放弃。属于误操作丢修改的 P1。
- 最小修复建议：右上角按钮改为「关闭」并调 `requestClose()`（或与 `finish()` 统一），删除错误 title；若要保留保存语义则调 `finish()`，并明确 取消/关闭/Esc 的差异。

### [SF-03] 冷启动「恢复上次打开的文件」未经过 `claim_recent`/grant，默认启动路径复原会失败

- 严重度：P1 · 置信度：确认（静态）；待真窗口复核
- 证据：
  - `web/src/main.ts:730-735`：启动路径 `pending[0] ?? sessionStorage.getItem('md-path') ?? (prefs.startup === 'last' ? settings.recent[0] ?? null : null)`；`prefs.startup` 默认 `'last'`（`main.ts:488`），`recordRecent` 默认 true（`489`）。
  - `web/src/main.ts:1014-1016, 1029`：`openDoc` 对 `recent[0]` 只先 `canonical_path`，再 `invoke('open_document', { tab, path: key })`。
  - `src-tauri/src/lib.rs:146-151`：`open_document` 第一步 `require_grant(&state, &path)?`；`lib.rs:113-119` 不在 `granted` 就报错；`granted` 只在 `run()` 里由命令行参数初始化（`lib.rs:1487-1493`），其余 grant 入口是 `pick_open_path`、`claim_recent`、拖入、`list_notes`/`list_folder_notes`、`create_note` 等——启动路径没有调用 `claim_recent`。
  - `web/src/main.ts:803-809`：`openDoc` 抛错后 `renderStats('没打开：...')` 然后 `newDoc()`。
- 现象与影响：用户正常从 Dock/桌面二次启动（无命令行文件参数、新 webview 的 sessionStorage 为空），`settings.recent[0]` 存在时 `open_document` 返回“这个路径不是本次对话框、系统打开或拖入的文件”，应用回到空白未命名文档 + 欢迎页；默认开启的“启动时恢复上次打开的文件”在最常见的冷启动场景下失效，只在 HMR 刷新或经 `claim_recent` 的路径（菜单/命令面板最近打开）有效。需要真机确认一次（若某处还有 grant 逻辑请交叉纠正）。
- 最小修复建议：启动时若走 `settings.recent[0]`，改为 `invoke('claim_recent', { index: 0 })` 取路径（Rust 侧顺带 grant），再 `openDoc`；或让 `openDoc` 接受 `claim_recent` 路径。

### [SF-04] 欢迎页「最近」列表用原始路径直接 `openDoc`，未经 `claim_recent`；失败后还会把该条从最近列表删除

- 严重度：P1 · 置信度：确认（静态）；待真窗口复核
- 证据：`web/src/main.ts:6311-6344`（`fillWelcomeRecent` 从 `settings.recent` 直接生成按钮，`b.onclick = () => void openRecentPath(path)`）；`web/src/main.ts:6346-6355`（`openRecentPath` 直接 `openDoc(path, true)`；catch 里 `settings.recent = settings.recent.filter(p => p !== path)` 并 `save_settings`）；对照 `web/src/main.ts:4940-4956` 的 `openRecentDocument(index)` 才先 `invoke('claim_recent', { index })`。
- 现象与影响：重启后欢迎页列出的最近文件点击必定走到 `require_grant` 失败（见 SF-03 同理），提示“打不开：这个路径不是本次对话框、系统打开或拖入的文件”，并把该文件从“最近”中删掉；用户越点，最近列表越短。同一份数据在原生菜单/命令面板能打开（走 `claim_recent`），欢迎页却不行。
- 最小修复建议：欢迎页最近项复用 `openRecentDocument(index)`（`claim_recent`），不要在 `openRecentPath` 里用裸路径；失败时也不应自动删最近项，除非确认为文件不存在。

### [SF-05] 切标签 / 打开文件 / 关闭标签后书架不跟随当前文档（`refreshLibrary` 缺席）

- 严重度：P1 · 置信度：确认
- 证据：
  - `web/src/main.ts:1119-1167 gotoTab`：只 `library.setActive(docPath)`（1144）、`updateCrumb()`（1145）、按需刷新双链（1147），没有 `refreshLibrary()`。
  - `web/src/main.ts:1014-1074 openDoc`、`4119-4145 doOpen`、`6346-6355 openRecentPath`、`4940-4956 openRecentDocument` 均不调 `refreshLibrary`。
  - `refreshLibrary` 的全部调用点：`main.ts:823`（启动一次）、`1217`（`saveTab`）、`4077`（重命名）、`4448`（`pickNotesRoot`）、`4459`（`createLibraryNote`）、`4468`（`updateNote`）。
  - `refreshLibrary` 内部按 `docPath` 决定根（`main.ts:4418-4423`），启动时只算一次。
- 现象与影响：
  - 未设笔记库：启动打开 A 目录的稿 → 书架根=A（`list_folder_notes`）；Cmd+O / 欢迎页 / 最近 打开 B 目录的稿 → 面包屑变“B / 文件”，书架仍显示 A 目录全部笔记，`setActive(B)` 高亮不到任何行；直到保存/重命名才突然跳到 B 目录。
  - 已设笔记库：打开库外文件 B 后书架仍显示整个笔记库（面包屑却显示库外路径）；一旦保存 B，`saveTab` 调 `refreshLibrary`，书架立刻换成 B 所在目录（因为库外 `folder = dirname(docPath)`，见 SF-07），前后不一致。
- 最小修复建议：在 `gotoTab`（或 `openDoc` 完成切 tab 后）统一调用 `void refreshLibrary()`；`setActive` 只做高亮，不能替代根切换。另在 `refreshLibrary` 内加请求代次，避免短时间连开两篇乱序覆盖。

### [SF-06] 「移入回收站」/ 回收站恢复后书架不刷新：刚删除的笔记仍留在书架，恢复的笔记不出现

- 严重度：P1 · 置信度：确认
- 证据：
  - `web/src/main.ts:5155-5170 trashCurrentFile`：`invoke('trash_file')` → `await closeTab(t.id)` → `renderStats('已移入回收站')`；没有 `refreshLibrary()`。
  - `web/src/main.ts:1170-1193 closeTab`：有下一 tab 时 `gotoTab(next.id)`（不刷新，见 SF-05）；没有 tab 时 `await newDoc()`（`1077-1104`，也不刷新）。
  - `web/src/main.ts:4498-4503`：书架右键「移入回收站」= `openDoc(path, true)` 再 `trashCurrentFile()`。
  - `web/src/ui.ts:2587-2595`：回收站「恢复」= `await h.restore(entry.id)` → `load()` → `await h.open(path)`（`main.ts:4873` 的 `openDoc`）→ `hide()`；不刷新书架。
- 现象与影响：用户从书架右键把笔记移入回收站并确认后，该行仍留在书架（`全部笔记` 计数也不变），再点会打开失败；从回收站恢复一个已被书架移除的文件后，书架也不会新增该行。书名/标签计数直到下一次保存或重命名才修正，用户会以为删除/恢复没生效。
- 最小修复建议：`trashCurrentFile` 成功、`trashPanel` 的 `restore` 成功（以及 `purge` 成功后若有选中）统一 `await refreshLibrary()`；或者把刷新收进 `openDoc/gotoTab` 与 `closeTab` 的共用收尾（配合 SF-05）。

### [SF-07] 没有 `notes_root` / 打开库外文档时：书架显示「当前文件所在目录」，但星标、标签、选择笔记库的后端语义全是另一套，且静默失败

- 严重度：P1 · 置信度：确认
- 证据：
  - `web/src/main.ts:4407-4436 refreshLibrary`：`folder = vault && (!p || inVault) ? vault : p ? p.slice(0, p.lastIndexOf('/')) : ''`；库外或有文档但未选库时 root = 文档所在目录，`list_folder_notes({ folder })` 列同目录 Markdown。
  - `web/src/library.ts:18-25, 47-59`：`createLibrary` 接收 `onToggleStar`/`onTags`/`onCreate`，但整个文件没有一处调用它们；右键菜单在 `main.ts:4474-4515` 直接走 `updateNote`。
  - `web/src/main.ts:4462-4472 updateNote`：`invoke('set_note_meta', ...)` 无 try/catch，`void updateNote(...)` 未处理 rejection。
  - `src-tauri/src/lib.rs:328-338 set_note_meta`：`notes_root` 为空直接 `Err("先选择笔记目录")`；`src-tauri/src/app/notes.rs:223-227`：`under_root` 不过直接 `Err("这个文件不在笔记目录里")`。
  - `web/src/main.ts:4444-4450 pickNotesRoot`：仅 `settings.notes_root = path; await refreshLibrary()`；若当前稿在所选库外，`refreshLibrary` 仍把 root 设为当前稿目录（`4420-4423`），**选完库书架仍不显示该库**。
- 现象与影响：
  1. 只打开桌面/下载目录里的单篇 `.md`（没选库）时，书架会列出同目录所有 Markdown，看起来像“笔记库”；但右键「加星标」「编辑标签…」「移入回收站」中前两项调 `set_note_meta` 必失败，界面没有任何错误提示（unhandled rejection），星标/标签也不会出现。用户会认为星标/标签坏了。
  2. 已选笔记库后打开库外文件，书架同样切成“该文件所在目录”（未告知这不是笔记库）；右键这些行的星标/标签按 notes_root 校验必失败（库外）；双链却仍扫描已保存的笔记库（`main.ts:4341-4349`），三处范围各不相同。
  3. 在库外稿打开时从书架空态/欢迎页选笔记库，选完书架仍停在库外目录（`pickNotesRoot` → `refreshLibrary` 的 `folder` 取 `docPath` 目录），用户以为“选择笔记库”无效。
- 最小修复建议：明确单一根语义：要么 `notes_root` 为空/稿在库外时书架显示真正的库或明确空态，不要静默切成任意目录；要么允许“当前目录”模式但把 `set_note_meta`/`onGetDocTags` 一并按当前目录并显示该目录名，且右键菜单在库外模式隐藏星标/标签。`updateNote` 必须 catch 并用 `reportFailure` 告知。`pickNotesRoot` 成功后应切到库视图并刷新双链。

### [SF-08] `find_backlinks` 对 >256KB 的笔记按字节 256×1024 硬切 UTF-8 字符串，中文长文必 panic

- 严重度：P1 · 置信度：确认（panic 点已用独立 Rust 片段复现；Tauri 是否捕获决定“扫描失败”还是进程受影响，待复核）
- 证据：`src-tauri/src/app/notes.rs:280-285`：
  ```
  let text = if raw.len() > 256 * 1024 { &raw[..256 * 1024] } else { &raw };
  ```
  Rust 的 `String` 切片必须落在 char 边界；262144 % 3 = 1，中文（3 字节）笔记在该偏移处通常落在汉字中间。已用 `/tmp/audit-flows/slice.rs` 复现：`end byte index 262144 is not a char boundary; it is inside '中'`。
- 现象与影响：笔记库中只要存在任何一篇 >256KB 且含中文的笔记，`find_backlinks` 遍历到它时 panic，反向链接面板 `refreshBacklinks` 的 `catch` 只能显示“扫描失败：…”，永远拿不到结果（若 release/运行时未 catch panic，影响更大）。256KB 对长文笔记很常见（README 自述支持 2.6MB 文稿）。
- 最小修复建议：用 `raw.char_indices()` 取不超过 256×1024 的最大边界，或 `floor_char_boundary`（Rust 1.91+）/`raw.get(..n).unwrap_or(&raw)` 按边界回退；并补一条中文长文单测。

---

## P2

### [SF-09] 「另存为」成功后不刷新书架 / 面包屑 / 标签面板

- 严重度：P2 · 置信度：确认
- 证据：`web/src/main.ts:3940-3968 doSaveAs`：设置 `t.path = p`、`docPath = p`、`updateTitle()`、`renderTabBar()`、`rememberRecent(p)`，但**没有** `refreshLibrary()`、`updateCrumb()`、`setActive`；对比 `saveTab` 有 `void refreshLibrary()`（`1217`）。
- 现象与影响：未命名文档另存为到笔记库/其他目录后，书架不会出现新笔记（根也不切换），顶部面包屑仍显示旧路径或“未命名”；紧接着打开 设置→通用→添加标签，`onGetDocTags` 用 `library.findByPath(docPath)`（`main.ts:4779-4784`）找不到刚保存的笔记返回 null，面板显示“请先打开并保存一篇笔记，再添加标签。”；关闭未命名标签时 `askSave → saveTab → doSaveAs` 后直接 `closeTab`，书架同样从不刷新。
- 最小修复建议：`doSaveAs` 成功末尾 `await refreshLibrary(); updateCrumb();`（与 `renameCurrentDoc` 的收尾一致），必要时 `library.setActive(p)`。

### [SF-10] 书架筛选器与折叠状态是模块级状态：切换目录/笔记库后残留，失效筛选和零匹配筛选没有任何空态

- 严重度：P2 · 置信度：确认
- 证据：`web/src/library.ts:54-55`（`filter`、`collapsed` 定义在 `createLibrary` 闭包，跨 `setRoot` 保留）；`library.ts:244-247`（`setFilter` 仅赋值+`paint`）；`library.ts:254-261`（`setRoot`/`setNotes` 不清 `filter`/`collapsed`）；`library.ts:152-195`（`all` 仅 `current.kind === 'all'` 时画树；`untagged`/`starred` 只 `paintNotes(filtered())`；`tag` 仅在 `on` 的标签行下 `paintNotes`，没有任何 empty 分支）。
- 现象与影响：
  - 在 A 库选中标签 `#工作`（或 `星标`）→ 点「更换目录」切到 B 库 / 打开库外稿导致根变化：`filter` 仍是 `{kind:'tag',tag:'工作'}`，B 库无此标签时：`全部笔记 N` 行不高亮，中间空白无任何说明，用户以为笔记丢了；只能想到去点“全部笔记”。
  - 仅有一篇星标笔记被取消星标后：`星标 0`，列表空白无“暂无星标笔记”。
  - `collapsed` 以相对路径为键：A 库折叠了 `docs`，切到 B 库后 B 的 `docs` 也默认折叠；切换根时不会重置。
- 最小修复建议：`setRoot` 变化时重置 `filter` 为 `{kind:'all'}`（或校验 tag 仍存在再保留）并清空 `collapsed`（或按 root 隔离 key）；`untagged`/`starred`/无匹配 tag 时给出空态文案；`setNotes` 后可保留合法筛选但 fallback 到 all。

### [SF-11] 「筛文件」按绝对路径匹配：根目录名/用户名里的词会命中全库；零结果无提示、结果只显示标题

- 严重度：P2 · 置信度：确认
- 证据：
  - `web/src/library.ts:272-278 match(q)`：`n.title.toLowerCase().includes(s) || n.path.toLowerCase().includes(s)`，`n.path` 来自 Rust `NoteCard.path`（canonical 绝对路径，`notes.rs:117-121, 126-150`）。
  - `web/src/main.ts:610-630`：输入框 placeholder「按文件名筛选」，结果按钮只写 `note.title || basename`，`fileHits.replaceChildren()` 后不追加任何“无匹配”文案。
- 现象与影响：笔记库在 `~/Documents/Notes` 时，输入 `doc`、`notes`、用户名、`Users` 等都会命中全部笔记（因为绝对路径含这些片段），与“按文件名筛选”不符；同时用户若按 H1 标题搜索被 `title` 命中属于隐性行为。搜到 0 条时面板空白，不告诉用户“没有匹配”；同名标题（多篇 `未命名.md` 或同名 H1）无法区分，也没有路径提示。`match` 不查 `preview`，与“按文件名筛选”一致但应只比对相对路径/文件名。
- 最小修复建议：匹配 `title` + `relPath(n.path)` 或 `basename`，不要用绝对 `n.path`；在 `paintFileFilter` 末尾为 0 结果追加空态，并在结果行副标题显示相对路径；结果超过 40 条也提示截断。

### [SF-12] 「在笔记库中查找正文」在无笔记库/错误时没有面板内反馈，旧命中不清

- 严重度：P2 · 置信度：确认
- 证据：`web/src/main.ts:6480-6517 searchVault`：无 `settings.notes_root` → 仅 `renderStats(...)`（`6487-6490`）后 return，不清 `#vault-hits`；`invoke('search_notes')` 无 try/catch（`6493`）；空查询只 `renderStats`；`#sidebar-search` 的 HTML 说明只泛泛写“也可以按正文在整个笔记库中查找”（`609-616`），无无库空态。`renderStats` 写在状态栏（`main.ts:1342-1363`），可被“显示状态栏”关掉或禅模式隐藏。
- 现象与影响：没选笔记库的用户点「在笔记库中查找正文」，面板没有任何变化（只有状态栏闪 4 秒，隐藏状态栏时完全不可见），也没有“选择笔记库”按钮——而双链面板在同样情形下有明确空态和选库按钮（`main.ts:4341-4346`）。上一次搜索的旧结果还会留在 `#vault-hits`；搜索抛错时未捕获，状态栏停在“正在笔记库中查找…”。
- 最小修复建议：在 `#sidebar-search` 提供与双链一致的 `setEmpty` 空态 + 「选择笔记库文件夹」动作；每次 `searchVault` 先清空旧命中并在 `try/catch` 中把错误写进面板。

### [SF-13] 反向链接刷新时机不完整，且异步结果没有目标/代次保护

- 严重度：P2 · 置信度：确认
- 证据：
  - `refreshBacklinks` 只在 `gotoTab`（`main.ts:1147`，且必须当前已是 backlinks tab）与 `applySidebarPanels`（`1597`，切到 backlinks/applyPrefs 时）调用。
  - `pickNotesRoot`（`4444-4450`）、`renameCurrentDoc`（`4049-4082`）、`trashCurrentFile`（`5155-5170`）、`saveSettings`（`5271-5281`）均不调 `refreshBacklinks`。
  - `main.ts:4335-4355`：`await invoke('find_backlinks', {target: path})` 前记录 path，await 后直接 `setItems(hits, label)`，没有 `if (path !== current) return` 或递增代次。
- 现象与影响：双链面板空态点「选择笔记库文件夹」选完库，面板仍停在“还没有笔记库”；重命名当前笔记后面板仍显示旧文件名的命中；快速切标签/改根时，先发起的慢扫描可能覆盖后发起的正确结果（两篇不同文档的命中串台）。
- 最小修复建议：在 `refreshBacklinks` 开头生成 `const gen = ++backlinksGen; const target = path`，await 后校验 `gen/cur path`；`pickNotesRoot`、重命名、删除、`saveSettings` 成功后若 backlinks 可见则重刷。

### [SF-14] `refreshLibrary` 读取失败时保留上一轮的 `notes`：新根下显示旧树

- 严重度：P2 · 置信度：确认
- 证据：`web/src/main.ts:4422-4440`：先 `library.setRoot(folder)`、`library.setActive(docPath)`；随后 `try { notes = await invoke(...); library.setNotes(notes) } catch (e) { renderStats(...) }`——catch 分支不清空、不设空数组。
- 现象与影响：`settings.notes_root` 指向被移动/删除/无权限的目录，或当前文档所在目录被删时：`library` 的 `root` 已经换成新路径，但 `notes` 还是上一个库/上一个目录的 `NoteCard[]`。书架继续显示旧文件，点击打开旧路径（可能成功，也可能打开旧库文件），用户无法察觉选错/目录失效；只有重启或成功刷新才消失。另外错误只在状态栏显示 4 秒（`renderStats`）。
- 最小修复建议：在 `try` 之前或 `catch` 中 `library.setNotes([])`；失败信息同时在书架区（或 `reportFailure`）显示，并提供重新选择目录入口。

### [SF-15] 「新建笔记」链路是死代码：书架的 `onCreate` 永远不触发，顶部「+」只建内存里的未命名文档

- 严重度：P2 · 置信度：确认
- 证据：
  - `web/src/library.ts:18-25` 的 `Handlers` 有 `onCreate`、`onToggleStar`、`onTags`，`main.ts:652-659` 传了 `onCreate: () => void createLibraryNote()` 等；但 `library.ts` 全文没有 `h.onCreate`、`h.onToggleStar`、`h.onTags` 的任何调用（`onOpen`/`onPickRoot`/`onTrash` 有）。
  - `web/index.html:21` 书架顶部 `+`（`#shelf-new`，title「新建文档」）→ `main.ts:1639` `() => void newDoc()`；`newDoc`（`1077-1104`）只 `invoke('new_document')` 建一个无路径内存标签，不写文件。
  - `createLibraryNote`（`main.ts:4452-4460`）只在死掉的 `onCreate` 里被引用：没有 `notes_root` 时先 `pickNotesRoot()`，再 `create_note()` 在库里建 `未命名.md` 并打开。
- 现象与影响：笔记库已经选定、书架显示整棵树时，点书架顶部 `+` 得到的是一个没有路径的「未命名」标签，`Cmd+S` 还会弹另存为对话框让用户手选目录，而不是在笔记库里新建 `未命名.md`；`create_note` 与 `createLibraryNote` 成为只有代码没有入口的功能。用户想新建一篇笔记只能先写再另存为，并手动放进库目录（还要等 SF-09 的刷新问题）。
- 最小修复建议：把 `#shelf-new` 在“有 notes_root 或在书架内新建”时接到 `createLibraryNote()`（或让 `library` 空态/头部渲染一个调用 `h.onCreate` 的按钮）；同时删除 `Handlers` 中不用的 `onToggleStar`/`onTags`，或改为右键菜单也走它们，避免双套路径。

### [SF-16] 关闭唯一标签后落在空白「未命名」标签，欢迎页被永久抑制；新建也同理

- 严重度：P2 · 置信度：确认
- 证据：
  - `web/src/main.ts:1185-1191 closeTab`：当前 tab 关闭且无剩余 tab 时 `await newDoc()`。
  - `web/src/main.ts:1077-1104 newDoc`：末尾 `if (shellReady) updateWelcome(true)`（`1101`）。
  - `web/src/main.ts:1734-1741 updateWelcome(true)`：`welcomeDismissed = true; host.hidden = true`，之后任何 `updateWelcome()` 都直接隐藏（`1743-1746`）。
  - 欢迎页只在 `show = !t || emptyUntitled`（`1748-1752`）时显示；`newDoc()` 生成的正是 emptyUntitled，但已被 `welcomeDismissed` 挡住。
- 现象与影响：用户关掉最后一个标签（或刚启动后按 Cmd+N / 点 `+`），不会看到欢迎页（新建/打开/写出第一段/选笔记库/最近），而是一个空白未命名编辑器；即便随后把这个空标签也关掉，仍不会再出现欢迎页，本会话内所有“没有文档”的状态都只是空白页。与 README「欢迎页：新建 / 打开 / 写出第一段…」的入口定位不符。
- 最小修复建议：`closeTab` 无剩余 tab 时不要用 `newDoc()` 的“用户主动新建”语义；统一走一个 `showEmptyState()`（新建空标签但不设 `welcomeDismissed`），或让 `updateWelcome` 在无路径且零内容时重新允许显示欢迎页（`newDoc` 只在用户点击新建/打开时才 `forceHide`）。

### [SF-17] 欢迎页打开「未保存草稿」会多开一个空标签，旧草稿键不删，下次仍出现在欢迎页

- 严重度：P2 · 置信度：确认
- 证据：
  - `web/src/main.ts:6346-6366 openUntitledDraft(key)`：`read_draft(key)` → `await newDoc()` → `applyDocumentText(t, draft.text)` → `t.restoredPending = true` → `updateWelcome(true)`；没有 `delete_draft({ key })`，也没有复用当前已有的空未命名 tab。
  - 启动时 `main.ts:805` 已经 `await newDoc()` 创建了首个空标签（`t1`）；点欢迎页草稿又 `newDoc()` 创建 `t2` → 标签栏出现两个「未命名」。
  - 草稿键由 `draftKey(t)` 生成（`main.ts:1812-1822`）：未保存标签按 `t.id` 生成 `untitled-t2`；`writeDrafts`（`1824-1838`）与 `delete_draft`（`saveTab:1214`）随后都用新键，原 `untitled-t1` 永不删除。
- 现象与影响：从欢迎页恢复未保存草稿后：多出一个空白标签；原草稿仍在磁盘上，下次启动欢迎页还列着同一条“未命名 · 未保存”（点开又新建标签），若用户保存/放弃恢复内容，旧草稿依旧可能被重新打开，造成重复或旧内容回魂。
- 最小修复建议：`openUntitledDraft` 复用已存在的空未命名 tab（或先关掉空的），恢复后 `delete_draft({ key })` 迁移到新标签对应的键；`saveTab`/丢弃时同样清理旧键。

### [SF-18] 设置「编辑器 → 写作视图」说明仍写「不放在状态栏」，与现状相反

- 严重度：P2 · 置信度：确认（文案一致性）
- 证据：`web/src/ui.ts:718`：`gEditor.appendChild(rowEl('写作视图', hintEl('不放在状态栏。禅会收起界面。'), modeRow))`；`web/index.html:129-133` 状态栏右侧现有 `#status-focus`/`#status-typewriter`/`#status-zen` 三个开关；`web/src/main.ts:5435` 会更新禅的 title；`README.md:74-75` 明确说“专注 / 打字机 / 禅在状态栏右侧有开关”。上一提交 `737c508` 标题即“专注 / 打字机 / 禅回到状态栏”。
- 现象与影响：用户进设置看到“不放在状态栏”，和主界面、README、上一版说明直接矛盾；加上设置里这排按钮没有选中态、且点下去只切全局模式不关闭设置页，进一步降低可信度。
- 最小修复建议：改为「也在状态栏右侧常驻；禅会收起界面」之类与本版一致的说明；若保留设置内按钮，补上当前开启态（`aria-pressed`/`.on`）并考虑点击后关闭设置让用户看到效果。

### [SF-19] 设置「添加标签」绕过了「完成才写入、Esc 放弃」事务，且读写两套来源、「写入文件开头」重复

- 严重度：P2 · 置信度：确认
- 证据：
  - `web/src/ui.ts:609-677`：提示“改标签会写进这篇的开头，文件带走时还在。可以撤销。”；点 chip 移除（`646`）或回车添加（`662`）直接 `void h.onSetDocTags(...)`，没有等 `完成`，也在 `openedSnap` 快照之外（`ui.ts:1129, 1427-1432`，`onAbandon` 只恢复 settings/prefs/reading，`main.ts:4752-4766`）。
  - `web/src/main.ts:4792-4812 onSetDocTags`：先把 `tagsToFrontMatter` 写进当前文档（`applyDocumentText` 产生可撤销编辑），再 `updateNote(note, {tags})` 写 `notes-meta.json`；`onGetDocTags`（`4779-4784`）只从 `library.findByPath(docPath)`（即 `notes-meta.json`）读。
  - `web/src/ui.ts:667-675`：另有「写入文件开头」按钮调 `onWriteFrontMatter`，它只写 front matter（`main.ts:4785-4791`），不更新 `notes-meta`；真正添加标签时 `onSetDocTags` 已经写了 front matter。
  - `src-tauri/src/app/notes.rs:139-142`：`list()` 的 `tags`/`starred` 只来自 `notes-meta.json`，不解析 front matter；`notes.rs:205-221 normalize_tags` 超 24 字或第 13 个起静默丢弃。
- 现象与影响：
  1. 在设置里加/删标签后点「取消」或 Esc：文档正文里的 front matter 编辑和 `notes-meta.json` 都已生效/已写盘，`onAbandon` 不还原，和“未保存可取消，Esc 放弃本次修改”（README:63、`ui.ts:1132, 1484`）相矛盾；用户以为取消了。
  2. 同一篇笔记的标签有两份真源：front matter 和 notes-meta。只点「写入文件开头」不改书架；换个机器/把 `.md` 交给别人后虽然 front matter 在，应用只读 notes-meta，标签和星标都不跟文件走；README:64 仍写“标签写进文首 front matter（可随文件带走）”。
  3. 输入 25 字以上标签或第 13 个标签：front matter 写进去了，`updateNote` 返回的卡被 Rust 清洗掉；随后 `refreshLibrary` 里书架没有这个标签/计数，`refreshDocTags` 仍显示旧列表，用户看不到任何解释。
- 最小修复建议：二选一并写清：把 notes-meta 当唯一真源（去掉 front matter 提示/按钮，README 改口），或把 front matter 当唯一真源（`notes.rs` 解析 YAML tags 并去掉 notes-meta 双写）；标签编辑不要直接改文档，改为 `collect()` 一并提交或明确提示“即时生效，无法取消”；超限标签在 UI 校验并提示。

### [SF-20] 重命名笔记后星标/标签丢失（notes-meta 按旧路径键存，不迁移也不清理）

- 严重度：P2 · 置信度：确认
- 证据：
  - `src-tauri/src/app/notes.rs:39-49`：`notes-meta.json` 是 `BTreeMap<canonical_path, NoteMeta>`；`set_meta`（`223-244`）按 canonical path 写入；`card`（`139-142`）按 `meta.get(&key)` 读。
  - `web/src/main.ts:4049-4082 renameCurrentDoc`：`invoke('rename_document')` 后只迁移 `readingViews`、`settings.recent`、`sessionStorage`，然后 `refreshLibrary()`；没有迁移/删除 notes-meta 的旧键。
  - `src-tauri/src/lib.rs:564-613 rename_document`：只 `std::fs::rename` + 更新会话路径 + grant 替换，不碰 notes-meta。
- 现象与影响：任何带标签/星标的笔记改名（含大小写改动）后，新路径查不到 meta，书架里的星标和标签会消失；`notes-meta.json` 里旧路径条目永久残留。用户会觉得“改个名把整理好的分类弄没了”。（如果重命名发生在笔记库外/无 notes_root，则本来就无 meta，见 SF-07。）
- 最小修复建议：在 Rust `rename_document` 成功后迁移 `notes-meta.json` 的键（旧 canonical → 新 canonical，保留 tags/starred；若目标已有条目则合并），或把笔记元数据改为由前端 `set_note_meta` 在 rename 后按新路径重写。

---

## P3

### [SF-21] 阅读排版控件无法如实回显旧版/非预设值（行距、段距、版心）

- 严重度：P3 · 置信度：确认
- 证据：`web/src/ui.ts:538-572 paintReading`：行距选项仅 `[1.4,1.6,1.8,2,2.2]`，不在其中回退显示 `1.8`；段距仅 `[8,12,18,24,32]`，不在其中回退显示 `18`；`widthSel` 仅当 `[680,744,820].includes(r.colWidth)` 才赋值，其它值保留浏览器默认第一项 `680` 而实际 `--md-col-w` 不是 680。旧版 `createReadingPopover` 的行距滑杆是 `1.4..2.2 step 0.1`（`ui.ts:1619-1631`）、段距滑杆 `8..36 step 2`（`1641-1653`），`loadReadingViews` 也接受 `fontSize 10..48 / colWidth 400..1200 / lineHeight 1.2..2.4 / paraGap 0..48`（`main.ts:538-549`）。
- 现象与影响：从 v0.3.0 升级、旧文档存在 `lineHeight: 1.7` 或 `paraGap: 20/30/36` 的用户，打开「外观 → 阅读排版」看到的是被写成 1.8/18 的假选项；一旦动过该下拉才真正改值。界面显示与正文实际排版不符，用户无法知道当前行距段距。段距 36（旧滑杆上限）在新 UI 里根本没有对应选项。
- 最小修复建议：`paintReading` 遇到非预设值时向 `select` 动态插入一个“当前 1.7 / 当前 20”选项并选中（或把控件统一回滑杆/步进与 `loadReadingViews` 的合法范围对齐）。

### [SF-22] Rust `Settings` 仍保留 `theme` / `code_theme`（以及旧 `user_css` 的遗弃）：TS 不再发送后会被写空，旧主题值在首次保存设置时被清掉

- 严重度：P3 · 置信度：确认（当前不影响显示，属于持久化契约与旧数据）
- 证据：
  - `src-tauri/src/app/settings.rs:16-23`：`Settings` 仍有 `theme: String`、`code_theme: String`（`#[serde(default)]`）；`55-70` 默认 `theme:"light"`、`code_theme:"auto"`；`228-282 sanitize` 保留 21 个命名主题 id + 15 个代码主题 id 的清洗表，并把未知主题回退 `"auto"`（注释 229 却写“回退 light”，注释 18-23 的合法值列表也过时）；`lib.rs:158-163` 把整个 `Settings` 序列化给前端。
  - `web/src/ui.ts:337-366 Settings` 类型与 `1374-1386 collect()` 已无 `theme`/`code_theme` 字段；`main.ts:5271-5274 saveSettings` 用 `collect()` 的新对象 `s` 替换内存 `settings`，`invoke('save_settings', { settings: s })`。
  - `user_css` 在当前 Rust 结构体中不存在，旧 `settings.json` 里的 `user_css` 读时被 serde 忽略、下次保存即丢（没有迁移提示，但该功能已移除，可接受）。
- 现象与影响：第一次在设置页点「完成」时，Rust `save_settings` 收到的 payload 缺 `theme`/`code_theme`，`#[serde(default)]` 把它们反序列化为 `""` 并原样写盘（`save_settings` 不 sanitize）；下次启动 `load_settings` 才把 `""` 改成 `"auto"`。旧用户的 `theme:"dark"`/`code_theme:"monokai"` 被无声清成 `auto`，`settings.json` 里同时出现空字符串非法值；`load_settings` 返回给前端的 JSON 仍带两个 TS 不认识的字段，测试（`settings.rs:335-362`）也还在断言 theme 往返。当前单套配色下用户不会看到影响，但设置文件契约、默认值注释与测试均误导后续开发。
- 最小修复建议：从 Rust `Settings` 删除 `theme`/`code_theme` 及 sanitize 的主题表（serde 默认忽略旧字段即可），同步清理过时注释/测试；或者如果暂时保留，`save_settings` 侧保留旧值并 `sanitize`，别写空串。

### [SF-23] README / `docs/问题清单.md` 与当前 main 行为冲突（标签存放、自定义 CSS、旧问题清单未标历史）

- 严重度：P2–P3 · 置信度：确认（文档）
- 证据：
  - `README.md:64`：把“标签写进文首 front matter（可随文件带走，可撤销）”列为当前特性；实际 `notes.rs:1-4, 139-142` 书架标签/星标只读 `notes-meta.json`，front matter 只由 `ui.ts:609-677` 的按钮/onSetDocTags 另外写入，且换机器后不生效（见 SF-19）。
  - `README.md:171-176`：“v0.3.0 … 自定义 CSS … 标签写进 front matter”；`README.md:168-169` 又说本次改版去掉自定义 CSS。作为历史发布说明可以保留，但 `README.md:161` 仅写 `docs/ 截图、问题清单与调整方案`，`docs/问题清单.md` 正文（v0.2.5/改版前）仍把多项已修/已改的内容当现存问题：如 #4“只打开桌面 .md 同目录稿不会自己出现”（现 `main.ts:4420-4436 list_folder_notes` 会显示同目录）、#30“用户 CSS 作用整个窗口”、#38“完成、关闭和 Esc 都会保存”（现 Esc/关闭=`abandon`，`ui.ts:1484-1487`）、#41“设置显示侧边栏说明仍是 文件/大纲/搜索/反向链接”（现 `ui.ts:685` 已改）、#44“标签记在 notes-meta.json，不在 Markdown 里”（现 `onSetDocTags` 会写 front matter）。README 没有把 `docs/问题清单.md` 标为历史归档。
  - `README.md:76`：“帮助里有快捷键表”，`main.ts:6266-6284 showShortcuts` 只列 8 条（加粗/斜体/链接/查找/命令面板/复制 Markdown/源码模式/保存），缺新建 `⌘N`、打开 `⌘O`、另存为 `⇧⌘S`、保存所有 `⌥⌘S`、关闭标签 `⌘W`、大纲 `⇧⌘O`、专注 `F8`、打字机 `F9`、禅 `⇧⌘↩`、书架 `⇧⌘M`、源码/分栏等；`README.md:74` 说 ⌘⇧M，但原生菜单「显示 / 隐藏书架」没有 accelerator（`lib.rs:1330`）。
  - `README.md:71`：“欢迎页：…最近打开与未保存草稿直接列在首屏”——在当前冷启动 grant 链路（SF-03/SF-04）下最近打不开，且关闭唯一 tab 后欢迎页不再出现（SF-16）。
- 现象与影响：新用户/维护者按 README 与旧问题清单理解产品，会得到相反的结论：例如以为标签随文件走、以为设置 Esc 会保存、以为旧主题问题仍成立；旧清单也没标明“仅 v0.2.5 历史”。
- 最小修复建议：把 `docs/问题清单.md` 顶部加“历史快照，仅对 v0.2.5 / 改版前有效”标注（README:161 也标注）或迁移到 `docs/archive/`；修正 README:64 的标签说法；把 `showShortcuts` 补齐为与 MENU/baseCommands 同源生成的快捷键表（别手写 8 条）。

### [SF-24] 命令/菜单/快捷键对账：`mode` vs `sidebar`、书架按钮标题永远「显示书架」、命令面板缺段落块命令、`?ui=themes` 与隐藏旧 toolbar 残留

- 严重度：P3 · 置信度：确认
- 证据：
  - 原生 `MENU` 的「视图」是 `("sidebar", "显示 / 隐藏书架", None)`（`lib.rs:1330`），无快捷键；命令面板 `baseCommands` 用的是另一个 id `'mode'`，带 `hint: shortcutLabel('CmdOrCtrl+Shift+M')`（`main.ts:4885`），`runCmd` 只有 `case 'sidebar'`（`main.ts:2436`）没有 `'mode'`（面板靠自身 `run`，不经过 runCmd，所以能跑但不一致）。
  - `web/index.html:55` `#icon-sidebar` 的 `title="显示书架" aria-label="显示书架"` 固定；`paintShortcutChrome`（`main.ts:5838-5848`）把它们重写成 `显示书架 (⌘⇧M)`，即便书架正打开、按钮动作是“隐藏书架”，读屏/悬停仍只说“显示书架”（虽有 `aria-pressed`）。
  - 命令面板 `baseCommands`（`main.ts:4878-4932`）只有内联格式与脚注/目录，没有段落块命令：标题 1–6、正文、引用、无序/有序/任务列表、代码块、公式块、警告框、分割线、表格（这些在原生「段落」菜单 `lib.rs:1283-1307` 与 `runCmd` `2327-2344` 都有）；面板里也缺「打印 / 导出 Word / 选择笔记库文件夹 / 快捷键 / 关于墨」等菜单项（`export`/`check-update`/`default` 有）。README:76 只说“与更多菜单、命令面板共用命令分发”，但用户会期待命令面板能搜到“标题 1”“表格”。
  - `main.ts:961-963` 仍保留验收入口 `?ui=themes`（`if (uiShot === 'themes') void openSettings('appearance')`），注释也写 `?ui=themes|…`；主题已移除，此入口名不副实（只能当“打开外观”用）。
  - `web/index.html:136-149` 保留 hidden `#toolbar` 的旧按钮（`btn-mindmap`/`btn-present`/`srcmode-btn` 等）与 `main.ts:2233-2243` 的兼容接线；`#btn-settings` 打开的是 `openSettings('appearance')`（旧阅读设置语义），与现在设置默认页 / 命令入口不一致。
- 现象与影响：不是功能坏，而是命令系统出现两套 id/命名（`mode`/`sidebar`、阅读设置/外观与阅读/字号和版心（外观））、原生菜单不显示 ⌘⇧M、按钮标题与动作相反、命令面板搜不到核心段落命令；`?ui=themes` 和隐藏 toolbar 给验收脚本/维护者留下“主题还在”的假线索。
- 最小修复建议：统一命令表：把 `baseCommands` 与 `MENU` 用同一份 id/标签/accelerator 生成（或至少把 block 命令加进面板、把 `mode` 改为 `sidebar`、给 MENU sidebar 补 `Some("CmdOrCtrl+Shift+M")`）；`#icon-sidebar` 的 aria-label/title 随 `prefs.showSidebar` 在「显示书架/隐藏书架」间切换；删除或改名 `?ui=themes`；把 `#toolbar` 旧兼容按钮集中标注/剥离。

### [SF-25] 书架 / 图标坞 / 右键菜单的键盘与无障碍缺口

- 严重度：P3 · 置信度：确认（静态；未用读屏实测）
- 证据：
  - `web/src/library.ts:48-50`：`el.tabIndex = -1`；`style.css:4972`：`#lib-tree:focus { outline: none; }`；`main.ts:2432-2435`：命令「笔记库」执行 `setSidebarTab('files'); library.el.focus()`——焦点落在无 outline 的容器上，用户看不到任何反馈，且 `library.ts` 没有任何 `keydown`（方向键/Home/End 都不支持）。
  - `library.ts:112-200, 222-241`：每次 `setFilter`/`setNotes`/`setActive`/`setRoot`/折叠切换都 `el.replaceChildren()` 全量重建 DOM；点击/Enter 打开笔记或折叠文件夹后，被激活的按钮被移除，浏览器焦点掉回 `body`，键盘用户要从头 Tab；`paintNote` 的当前项 `.on` 只有视觉 class，没有 `aria-current`；`tree-folder` 无 `aria-expanded`，`#lib-tree` 无 `role="tree"`。
  - `web/index.html:30-44`：`#shelf-dock` 是 `role="tablist"`，三个 `.dock-btn` 是 `role="tab"`，没有 `aria-controls`/对应 `tabpanel`，也没有左右方向键处理；`#shelf-settings` 放在 tablist 内却是普通按钮（无 role）；选中状态由 `applyPrefs` 设 `aria-selected` + `.on`（`main.ts:1581-1585`），视觉/aria 同步本身没问题。
  - `main.ts:4474-4515 showLibraryContextMenu`：菜单是 `role="menu"` 的按钮自绘层，不 `focus()` 首项、无方向键；全局 Escape 处理器（`main.ts:2504-2520`）不关闭 `.lib-ctx-menu`，只有点外部 mousedown 才移除（`4509-4514`）；滚动/失焦不会关闭。
- 现象与影响：键盘/读屏用户难以使用书架：命令面板里“笔记库”看似聚焦了但无可见焦点、无箭头导航；折叠/打开一个文件夹后焦点丢失；右键菜单 Esc 关不掉、Tab 会跑到背后页面；图标坞读屏是 tab 但没有关联面板和键盘切换。
- 最小修复建议：给 `#lib-tree` 加 `role="tree"`/`aria-activedescendant` 或至少让行卸载前记录并恢复焦点（`paint` 后聚焦同路径行）；`paintNote` 加 `aria-current="true"`，folder 加 `aria-expanded`；`#shelf-settings` 移出 tablist 或改 `role="tab"`；右键菜单打开时聚焦首项、支持 ↑↓/Esc/Enter，Escape 处理器里先移除 `.lib-ctx-menu`。

### [SF-26] 标签大小写 / 数量 / 长度边界：跨笔记不去重，超限静默丢弃

- 严重度：P3 · 置信度：确认（后端 `normalize_tags` 行为）；UI 表现为静态推断
- 证据：`src-tauri/src/app/notes.rs:205-221 normalize_tags`：仅在单篇笔记内部 `eq_ignore_ascii_case` 去重、trim `#`、丢弃 >24 字、最多 12 个（静默 `continue`/`break`）；`web/src/library.ts:115` 标签汇总 `new Set(notes.flatMap(n => n.tags))` 大小写敏感，`library.ts:61` `n.tags.includes(current.tag)` 大小写敏感；`web/src/ui.ts:640-663` 的 chip 与 `cur.tags.includes(tag)` 也大小写敏感，输入后直接清空 `input.value`。
- 现象与影响：笔记 A 标签 `AI`、笔记 B 标签 `ai` 时，书架「标签」区出现 `#AI`（计数 1）与 `#ai`（计数 1）两个分类；点任一只能筛到各自那篇，用户会以为另一篇漏打标签。已有 `#AI` 的笔记再输入 `ai`：`ui.ts` 不认为重复，提交后 Rust 去重丢弃，输入框清空但 chip 列表不变，没有任何提示。25 字标签、第 13 个标签同上：front matter 被写入但书架/设置都不显示（见 SF-19）。
- 最小修复建议：标签规范化（`toLocaleLowerCase` 或统一大小写比较）在 Rust `normalize_tags` 与前端展示/过滤共用一份；前端在提交前校验长度/数量/重复并显示原因，而不是清空输入后静默丢弃。

---

## 核对过没问题 / 符合预期（本专项抽查）

- `shortcuts.ts` 的 `shortcutLabel`：macOS 上 `CmdOrCtrl+Alt+/` → `⌘⌥/`、`CmdOrCtrl+Shift+Enter` → `⌘⇧↩`、`CmdOrCtrl+Shift+\`` → `⌘⇧\``，非 mac 保留 `Ctrl+…`；`paintShortcutChrome`（`main.ts:5838-5849`）会按平台改写 `[data-accel]` 的 `<kbd>` 与按钮 title，所以欢迎页 `⌘N/⌘O`、更多菜单「Ctrl+Shift+C」硬编码文本在非 mac 上会被纠正。
- 快捷键绑定与原生菜单主要条目对得上：`⌘⇧P` 命令面板、`⌘⇧O` 大纲（菜单+keydown 2598-2602）、`⌘⌥/` 分栏、`⌘/` 源码、`F8/F9/F5/F11`、保存/另存/保存所有/打开/新建/查找/关闭标签/撤销/重做/段落 `⌘0–6`/内联格式/缩放/全屏/禅 `⇧⌘↩` 都能在 `runCmd`（`main.ts:2275-2474`）找到 case；Rust 单测 `菜单_id_与前端命令一致` 覆盖 MENU→index.html/runCmd。注意未在真窗口验证 macOS Option 组合键的 `e.key`（如 `⌘⌥/`、`⌘⌥M` 在 keydown 兜底分支里 `e.key` 可能变成 `÷`/`µ`，依赖原生菜单 accelerator 先接住；待真机复核）。
- 图标坞选中状态：`applyPrefs`（`main.ts:1581-1585`）对 `#shelf-dock .dock-btn[data-tab]` 同时设 `aria-selected` 与 `.on`；`setSidebarTab`/`toggleSidebar`/`#shelf-search` 都经 `applyPrefs`，视觉与 aria 同步正确（问题只在键盘/role 关联，见 SF-25）。
- 旧偏好迁移的正确部分：`md-sidebar-tab=outline` → `showOutline=true` + 回到 `files`；`md-window-mode=minimal` 且无 `md-show-sidebar` 时默认收起侧栏；`showOutline` 默认 true（`outlineRaw !== '0'`）；`sidebarWidth` 仅在 `220..420` 接受，否则 280（`main.ts:462-492`）；`md-window-mode` 现在被 `setMode/toggleMode`（`main.ts:1613-1623`）与 `applyPrefs:1568` 继续维护兼容。观察：旧版保存过的 `224`（范围合法）会被保留，只有缺省/越界才用新的 `280` 默认（`main.ts:468, 482`）；如果希望老用户也采用新书架 280 宽度，需专门迁移，否则旧用户永远不是新默认布局（P3 建议，不作为缺陷）。
- 欢迎页「写出第一段」复用当前空未命名标签，不叠加新标签（`main.ts:1706-1725`）；「新建文档」在已空时也不新建（1695-1703）；`openRecentDocument` 经 `claim_recent` 且失败会从 recent 移除（4940-4956），行为自洽（与 SF-03/04 的裸路径形成对照）。
- `doSave`/`saveTab` 的 `refreshLibrary`（1217）在普通保存路径生效；`renameCurrentDoc` 会 `refreshLibrary`（4077）并更新 recent（4064-4069）；`doOpen`、`pick_open_path` 经 Rust `grant` 后可正常打开（4119-4124）。
- 设置 cancelled 路径对一般 `settings/prefs/reading` 的恢复：`openedSnap` 快照 + `onAbandon`（`ui.ts:1427-1432, 1419-1423`；`main.ts:4752-4766`）对普通表单字段、prefs（含 reading 当前文档）有效；问题只在右上「完成」（SF-02）、选笔记库（SF-01）、标签（SF-19）。
- 设置分区与旧别名：`categoryAlias` 把 `sync/history → files`、`images → images`（`ui.ts:1025-1030`），命令面板 `设置直达` 的 6 个 id 与 `categories`（`ui.ts:1014-1021`）一致；`#settings-doc-tags` 只在 `general` 时滚动定位（`ui.ts:1476-1478`）。
- 隐藏的旧 `#toolbar` 按钮均有 `hidden`，不进入 tab 顺序，且接线（`main.ts:2233-2243`）与旧验收脚本兼容，未发现空 id/坏引用；`#icon-reading` 已被移除，相关引用只在死掉的 `readingButton()`（`main.ts:5034` 等）里返回 null，不会运行时报错（死代码见 SF-24）。
- `library.findByPath`/`setActive` 的 canonical 路径：`docPath` 来自 `openDoc` 的 `canonical_path`（`main.ts:1015, 1051`），`NoteCard.path` 来自 Rust `canonical_key`（`notes.rs:117-121`），两者同源；在 macOS/Linux 常规大小写一致时 `note.path === active` 高亮成立。Windows 分隔符：`relPath`/`normPath` 已统一 `\`→`/` 并去尾斜杠（`library.ts:43-45, 65-70`），`refreshLibrary`/`updateCrumb` 也对 `docPath` 做 `/` 归一（`main.ts:4408, 4419, 1458-1461`）；未在 Windows 真机验证盘符大小写与 UNC 路径（`canonical_key` 会 strip `\\?\`，`files.rs:184-190`）。
- `#lib-tree` 长列表滚动由 `#sidebar-body > * { flex:1; overflow-y:auto }` 提供（`style.css:4968-4969`）；长标题在 `.tree-label` 用 `overflow:hidden; text-overflow:ellipsis; white-space:nowrap`（`style.css:4985`），并有 `b.title` 显示完整 `note.title || note.path`（`library.ts:217`），长名称截断与悬停可达性 OK。空库、未选库（`library.ts:117-130, 155-160`）都有文案；`library.ts:121` 说“里面的 Markdown 会列在这里，正文不会被改写”，与笔记只读元数据的现状一致。
- Rust 侧 `create_note` 名字去重（`未命名.md` → `未命名-1.md`，`notes.rs:381-402`）、`trash_file` 进系统回收站、`set_note_meta` 用原子写 `notes-meta.json`（`notes.rs:51-58`）本身实现正确；`notes.rs` 的 `normalize_tags` 与 `title_preview` 单测通过。

## 未能实测 / 待交叉确认

- **未启动 GUI**：以上所有界面行为来自代码追踪；真机截图/交互由其他审查员覆盖。特别需要真窗口复核：
  1. SF-03/SF-04 的启动/欢迎页最近点击失败（是否某处 Tauri/前端另有 grant；`source code` 未找到）。
  2. SF-08 的 panic 在 Tauri command 层的表现（返回 invoke 错误显示“扫描失败” vs 影响 webview/进程）——panic 本身已由独立 `rustc` 片段确证。
  3. macOS 的 `⌘⌥/`（分栏）、`⌘⌥M`（导图）、`⌘⇧↩` 在原生菜单 accelerator 与 web keydown 两路是否会双触发或漏触发（web 兜底分支用 `e.key.toLowerCase()` 比 `/`、`m`；Option 组合下 `e.key` 可能为 `÷`/`µ`）；`⌘⇧O` 等同时存在于菜单和 keydown 的键是否只触发一次。
  4. 关闭唯一 tab 后是否确实显示空白编辑器而不是欢迎页（静态链路确定，但未看实际 UI 状态）；`#shelf-new` 在无 notes_root 时显示“未命名”而非 `create_note` 已在代码确认。
  5. `cargo test` 结果见下一步追加（若日志未及时完成则以文末为准）；`npm run build` 未执行（`npx tsc --noEmit` 已通过；`vite build` 会写 gitignored 的 `web/dist/`，为遵守只读未跑）。
- **待交叉确认**：
  - 其他审查员可能发现 native menu accelerator 在 macOS 吃掉按键的细节，与本报告 SF-24/快捷键观察合并。
  - `notes.rs:281-284` 切片问题是否已有其他审查员记录（我这边独立发现并复现）。
  - 设置页顶部「完成」的 `abandon()` 是否有意在“右上角就是关闭”设计——即使如此，文字「完成」+ title「保存并关闭」+ 页脚「完成」也构成确定性的文案/交互冲突（SF-02）。

## 运行记录

- `npm test`：通过（`虚拟滚动的延迟平移：66764 次操作全部与朴素模型一致`、`inline-format ok`、`phase ok`）
- `npx tsc --noEmit`：通过（无输出）
- `cargo test --manifest-path src-tauri/Cargo.toml --lib`：通过，`test result: ok. 197 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 2.92s`（完整日志 `/tmp/audit-flows/cargo-test.log`，含 `tests::菜单_id_与前端命令一致 ... ok`；注意该单测只校验 MENU id 存在对应 `case`，不校验 baseCommands/标题/快捷键，也不覆盖 notes-meta 重命名迁移与长文反链切片）。
- 独立复现：`/tmp/audit-flows/slice.rs`（`"中".repeat(100000)` 在 262144 处 `&s[..256*1024]` → `end byte index 262144 is not a char boundary; it is inside '中'`）。
- 已尝试但未执行：`npm run build`（`npx tsc --noEmit` 已覆盖类型检查；`vite build` 会重写 gitignored 的 `web/dist/`，为保持只读未跑）；未启动任何 Tauri/Vite/桌面窗口。
- 仓库状态：审查前后 `git status --short` 均为空，`HEAD = 737c5083948b852852de2f308bebea18dc539418`。
