# 交叉复核 A（shelf-flows）：data-platform / editor-core / ui-visual 对照与裁决

- 复核人：shelf-flows（task-5）；基线 `main` @ `737c508`；只读，未改仓库、未起 GUI。
- 输入：`/tmp/polish-audit/data-platform.md`（271 行）、`editor-core.md`（238 行）、`ui-visual.md`（184 行）、本人 `shelf-flows.md`（26 条）。
- 方法（10 分钟内）：全读三份报告；对照仓库源码抽查 DP-01~DP-09/14/15/16/17/19、ED-01~ED-09 及关键 P2、UI-02/07/11/13/14/17/20 的代码位置；未重跑测试（沿用本人 `cargo test --lib` 197 passed、`npm test`、`tsc --noEmit` 通过；未重做真机）。本文件只给判定、修正与合并建议，不复述完整问题。
- 判定口径：**成立** / **部分成立** / **不成立** / **重复** / **待复核**（作者已标待复核且我未加证的，写「采信，待真机」）。

---

## 1. data-platform.md 复核

| 编号 | 判定 | 一句证据 / 修正 |
|---|---|---|
| DP-01 = **SF-08（重复）** | 成立，P1 | `notes.rs:281-284` 字节切片；我另用 `/tmp/audit-flows/slice.rs` 独立复现同一 panic；两份报告结论一致。**合并为 DP-01**，SF-08 改为引用。 |
| DP-02 | 成立，P1（概率有前提） | `trash.rs:68,72-75,90-105` 核实：`id = "{ms}-{sanitize(name)}"`，中文 stem 全部 ASCII 化为 `"file"`；`create_dir_all` 后 Unix `rename` 覆盖、Windows 回退 `copy` 覆盖，`meta.json` 后写覆盖。同毫秒批量才撞；`s3_sync.rs:636` 循环是真实入口。修复时须加同毫秒中文名批量测试。 |
| DP-03 | 成立，P1 | `main.ts:1803-1810 scheduleIdle()` 每次重置定时器；`scheduleIdle` 在 `applyEdit` 三个出口（2991/3025/3065）都调用；`runIdle`（2030-2037）才写草稿/自动保存；`autosaveSecs` 同时当草稿间隔（1805）。连续打字 >10s 不写草稿属实；README:64 的「每 10 秒写草稿」只在空闲 10s 后发生。报告说 `main.ts:2991/3025/3065` 准确。 |
| DP-04 | 成立，P1（安全边界） | `s3_sync.rs:563-577` 只过滤空串与 `contains("..")`；`s3_sync.rs:703-708` `root.join(rel)` + `atomic_write(&local, ...)`；Rust `Path::join` 遇前导 `/`（或 Windows 前导 `\`/盘符）会替换 root。无 canonicalize/contained 校验，与 `media.rs`/`notes.rs` 的边界处理形成反差。 |
| DP-05 | 成立，P1（隐私外带） | `docx.rs:517-525 resolve_image` 只拒绝空、`..`、http/https；`doc_dir.join(url)` 对绝对路径直接取绝对路径；`docx.rs:488-489` `std::fs::read`；`docx.rs:497-500` 非 jpg/png 改名为 png 嵌入。作者脚本复现可信；我核对了拒绝条件与 join/read 路径。修复应复用 `media.rs::read_image_in_doc`。 |
| DP-06 | 成立，P2（**吸收 SF-20 与 SF-09 的 rename 部分**） | `history.rs:61-63` sha256(path) 作目录键；`s3_sync.rs:382-387` 状态键 canonicalize(path)；`notes.rs:39-49,223-244` meta key = canonical path；`main.ts:1812-1822` 草稿键 FNV(path) 或 `untitled-tN`；`rename_document`（`lib.rs:564-613`）与 `save_document_as`（`lib.rs:512-560`）只改 `s.path`。我 SF-20 只是 notes-meta 子集，合并到 DP-06；SF-09（另存为后不刷新书架/面包屑）是前端刷新缺失，仍独立。 |
| DP-07 | 成立，P2（推导需一处修正） | `lib.rs:584-594` 核实。修正：不必假设 `canonicalize(A.md)` 返回旧大小写——若返回新大小写则 `new_key_preview == old_key` 静默 `Ok`；若保留旧大小写则 `new_key_preview != old_key`，接着 `dest.exists()` 在大小写不敏感卷上必为 true → 报「同名文件已存在」。两条路都失败，结论成立。`extension().is_none()` 对 `v1.2`/`2026.01.01` 判为有扩展名属实（`Path::extension` 取最后一段），不补 `.md` 后 `notes.rs:113` 不再识别。 |
| DP-08 | 成立，P2 | `files.rs:133-152` 核实：`if stamp.mtime == mtime && stamp.len == meta.len { return Ok(()) }` 在哈希比对之前；同长度同 mtime 外部改写被放行。`rsync -t`/粗粒度 FS 场景真实。 |
| DP-09 | 成立，P2（低概率） | `atomic.rs:15-17` 临时名 `{file}.{pid}.tmp`，同进程多写者共用；`sync_root` 走 `spawn_blocking`（`lib.rs:377-387`）可与保存并发。另确认无父目录 fsync。 |
| DP-14 | 成立，P2 | `lib.rs:950-978` 核实：`pages[1..]` 直接 `parent.join("{stem}-{i}.png")` + `atomic_write`，无 exists 检查、无全量清单返回；中途失败前面页已落盘。 |
| DP-15 | 成立，P2；**与 ED-09/SF-17 同簇，建议以 ED-09 为主条目** | `doSaveAs`（`3940-3968`）不删未命名草稿键；`openUntitledDraft`（`6357-6366`）不删 key；`saveTab` 的 `delete_draft` 用 `draftKey(t)`（1214）；`drafts.rs` `list_untitled` 截 5 条。DP-15 的「泄漏/欢迎页堆积/无删除入口」与 ED-09 的「恢复后新 tab 复用 t1 覆盖原 untitled-t1」并存且互补：ED-09 是 P1 数据覆盖，DP-15 是 P2 残留与 5 条上限。 |
| DP-16 | 成立，P2（**与 SF-19 同簇**） | `notes.rs:46-58,67-78,126-151` 只读 `meta.get(&key)`，不读 YAML；`main.ts:4779-4812` 的 `onSetDocTags` 先改内存文本再 `updateNote` 写 meta；`onWriteFrontMatter` 只改文本；星标只写 meta；`library.ts` 的 `onTags` 无调用。DP-16 的引用与结论准确。SF-19 补的是「设置页取消/完成事务 + 双入口 + >24 字/12 个标签静默丢弃 + YAML 不转义（DP-20）」；建议 **DP-16 为主条目**，SF-19 折叠为其「设置事务」小节。 |
| DP-17 | 成立，P2 | `set_meta` 只在当前 key `tags 空 && !starred` 时删当前 key（`notes.rs:231-241`）；`list` 不清理不在 root/不存在的键；`trash_path`/`rename_document`/换 `notes_root` 均不维护 keys。我 SF-20 的「重命名丢标签」已含在 DP-06；DP-17 保留「删除/移出/换库后同名新文件继承旧星标」这一独立后果。 |
| DP-18 | **部分成立，P2（需修正一处）** | `notes.rs:18,87-90` 的 2000/8 层截断与 `read_dir?` 冒泡属实。修正：报告说「导致整个 list_notes 报错，书架整棵树空白（前端 main.ts:4438-4440）」——**并非总是空白**。`refreshLibrary` 在 `try` 前已 `setRoot`，`catch` 不清旧 `notes`；只有首次加载（notes 为空）才空白，已有书架时是旧树残留（我的 SF-14）。两者应合并为「DP-18 后端 + SF-14 前端后果」：根读失败时旧树/空树都误导用户。 |
| DP-19 | 成立，P2 | `history.rs:107-128` 核实：`days > 0` 的 `while idx.versions.len() > 1 && last.ts < cutoff` 循环不检查 `trashed`，会物理删掉回收站旧版本；份数循环才过滤 `!trashed`。`days=0` 时 trashed 无上限也属实。README:92「不占名额，可以再放回」对按天模式不成立。 |
| DP-10~13, 20~29（非本次逐条重点） | 采信作者证据，未逐条复核 | 抽查一致、未见与 SF/ED/UI 冲突。仅记重叠：DP-10/11/12/13 与 ED-17 同属导出/打印 CSS 两条路径，应合并成一簇；DP-25 与 SF-22 重叠（theme 字段）；DP-26 与 UI-14 重叠（标题「墨」）；DP-28 与 SF-23 重叠（README/旧 docs）；DP-23（「系统回收站」措辞）与我的回收站刷新 SF-06 独立，不冲突。 |

**DP 对 SF 引用的准确性核查（任务点名项）**：DP-06、DP-14、DP-15、DP-16、DP-17、DP-19 中凡引用 `notes.rs`/`lib.rs`/`main.ts`/`history.rs`/`ui.ts` 的行号与结论，抽查全部对得上；DP-16 的 `main.ts:658` 死回调属实；DP-19 的 `history.rs` 按天循环属实；DP-15 的 `main.ts:1812-1822`、`3940-3968`、`1214` 属实；DP-14 的 `lib.rs:950-978` 属实。唯一需修正的是 DP-18 的「书架整棵树空白」与我的 SF-14 冲突（见上）。

---

## 2. editor-core.md 复核（ED-01~ED-08 逐条抽查）

| 编号 | 判定 | 抽查证据 / 修正 |
|---|---|---|
| ED-01 | 成立，P1 | `virtual.ts:145-147` `LINE_H=28.8`、`GAP=18` 写死；`estimateBase`（162-192）无 lineHeight/paraGap 参数；`relayout()`（655-681）只 `calibrate()`（263-279 只读 `--md-font-size` 设 `scale`），随后用同一 `estimateHeight` 重算。`applyReading`（`main.ts:586-595`）却写 `--md-line-h`/`--md-gap`。公式与作者估算吻合（行距 2.4、段距 32 时每段少约 63px）。 |
| ED-02 | 成立，P1 | `estimateHeight`（151-154）对所有 kind 乘 `scale`；`style.css:5063-5066` h1/h2/h3 固定 px；`--md-code-size:13.5px`/`--md-code-line-h`（style.css:9-12）；引用/表格/alert 固定字号。作者算例成立。 |
| ED-03 | 成立（静态推导；幅度待真机），P1/P2 | `virtual.ts:256-259` 仅 `window.resize` 调 `calibrate`；`main.ts:850` ResizeObserver 只 `v.update()`；`setViewMode`（3871-3911）未见 `relayout()`。分栏 CSS（`style.css:5089-5091`）把 scroller 半宽属实；缺的是宽度变化后 `charsPerLine` 重标定。建议 P1（分栏是主功能）但幅度需实机标定。 |
| ED-04 | 成立，P1/P2 | `KIND.H4` 走 `round(LINE_H)+GAP = 47`→×1.03125≈48，实际 `16.5×1.8+14+10=53.7`；`style.css:5109` 任务项 `margin:8px 0`；`style.css:5064` 首块 H1 40px 与 `virtual.ts` 首块估 70 不符；`style.css:13 --md-gap:20px` 被 `applyReading` 行内 `--md-gap:18px` 覆盖（`main.ts:572,590,1133`）。估算器与运行期默认一致（18）但与源码 20 不一致，属死变量。 |
| ED-05 | 成立，P1 | `style.css:5108-5111` 核实：`ul:has(input[type='checkbox'])` 任意后代；`li:has(> input[type='checkbox']) { display:flex; align-items:baseline; gap:8px }`。comrak 任务项把 `<ul>/<p>` 放 `<li>` 内，横向 flex 会把子列表/第二段排在文字右侧；导出台在 `#content` 内会同样命中（作者已说明）。待真机截图确认观感，但 CSS 布局后果确定。 |
| ED-06 | 成立，P1 | `selectAll()`（`main.ts:5286-5312`）核实**没有** `clearSpan()`（全文件 clearSpan 调用点 2154/2737/3084/3248/3306/3320/3330/6000 均不在 selectAll）；`onKey` 在 `main.ts:3381-3390` 先判 `spanSel && !mod` 并 `replaceSpan`（早于 Enter/斜杠等）；`gatherCopy` 先 `spanOrdered()`。全选后打字/复制命中旧跨块选区属实。 |
| ED-07 | 成立，P1 | `handleEnter`（`main.ts:3433-3444`）非 Shift 先 `applyListEnter()` 再 `applyParagraphEnter()`；`applyListEnter`（3447-3453）直接 `tryListEnter(proxy.ta.value, caret)`，无 `KIND` 检查；对照 `enterKeepsSoftNewline()`（3456-3466,3482）只在段落分支。代码块内 `- item`/`1. foo` 被续写成立（作者脚本已跑）。 |
| ED-08 | 成立，P1 | `scheduleMathBar()` 全仓库只在 `applyEdit` 末尾 `main.ts:3066` 调用（另定义在 2002），`activateBlock`/`activateAt`/`drawCaret` 均无；`showMathBar`（2007-2028）append `.math-edit` 后无 `v.remeasure`；`style.css` 的 `.math-edit` 是文档流内块。点击公式不弹编辑框、弹出后压下一块成立。修复建议补 `activateBlock` 调用并 `remeasure`。 |
| ED-09 | 成立，P1（**草稿簇主条目**） | 核实：未命名草稿键 `untitled-${t.id}` 按会话自增（`main.ts:1818-1821`）；`openUntitledDraft`（6357-6366）不传原 key、不删旧 key；恢复后新 tab 的 `t1` 会与上次会话 `untitled-t1` 撞键。多草稿场景覆盖 A 的推导成立；也与 DP-15/SF-17 同根。 |
| ED-10 | 成立（静态），P2 | `main.ts:2080-2085` 只有 `mousedown` 里 `toggleTask`；`virtual.ts:198-202` 去掉 `disabled`；无 `change`/Space 监听、只读判断不在 `toggleTask`。键盘 Space 勾选不落盘成立。 |
| ED-11 | 成立，P2；**可补强** | `main.ts:2574-2711` 只有 c/x/v/⇧C/e、/ 分支有 `focusInForeignField()`；`a`（2624）、`n`（2609）、`w`（2614）、`p+shift`（2583）、`s`（2592）、**`m+shift`（2657 toggleMode）、`o`（2598 打开文件）、`,`（2684 打开设置）** 均无 foreign-field/弹层判断。补充：在设置页/重命名框里按 `⌘⇧M` 仍会切书架（与我的 SF-24/偏好相关观察一致）。 |
| ED-12 | 成立，P2 | `showDraftBanner`（`main.ts:1864-1873`）`host = #workarea || body; host.prepend(bar)`；`#workarea` 是横向 flex（`style.css:508-515`）；`#draft-banner, #autosave-ask` 无 width/flex-basis/position fixed（`style.css:4824-4838`）。横幅成为左列成立（作者未真机；我核对了 CSS）。 |
| ED-13 | 成立，P2 | `refreshSlashMenu`（5573-5595）/`refreshWikilinkMenu`（5484-5505）无 `KIND` 判断；`detectSlash`/`detectWikilink` 纯文本；`onKey` 在 `handleEnter` 前调 `handleSlashKey`/`handleWikilinkKey`（3396-3397）。代码块/行内代码里 `/p`、`arr[[0` 触发并吞 Enter 成立（作者脚本已跑）。 |
| ED-14 | 采信作者脚本（未亲跑），P2 | `markup-edit.ts` 的 `tableAddRow`/`tableMerge` 用 `split('|')` 与 `slice(1,-1)` 的写法与作者描述一致；与 DP-29（docx 的 `split_cells` 同类缺陷）互为旁证。 |
| ED-16 | 成立，P2 | `style.css:2850-2858` 五类 alert 独立底色 vs `style.css:5077` 末尾 `#content .markdown-alert { background: var(--code-bg) }` 同特异性靠后覆盖；`[data-theme='dark']`、重复任务规则、`ZEN_KEY` 未用（`main.ts:5400`）均属实。 |
| ED-17 | **部分成立**（前端部分成立；PDF 样式结论待交叉），P2 | `style.css:5064` 首块 40px 依赖 `data-index='0'`；`exporter.ts` 的舞台块不带 `data-index` 我已核到；PNG 舞台 append 到 `#content`（`main.ts:4722-4723`），会命中任务/alert 新规则。但「PDF 直出缺全部 CSS」是否被 Rust/PrintToPdf 侧补样式未真机验证——与 DP-10/11/12/13 合并复核即可，不单独定 P1。 |
| ED-20 | 待复核（采信作者标注） | `dirty` 在 applyEdit 后才置 true、`closeTab/onCloseRequested` 只看 `t.dirty` 的逻辑我未逐行核；静态链路合理，列 P2 待真机/压测，不与其它报告冲突。 |
| ED-18/19/21/22/23/24 | 采信作者证据（未逐条复核），P2/P3 | ED-23 抽查：`ZEN_KEY` 死常量属实；`README:62` 的 `⌘⇧O` 与 `main.ts:2598-2602` 的实现一致（作者写「实际 Ctrl+Shift+O」是平台写法，非错误）；`README:77` 只说 `⌘/`，实现也支持 `⌘E`（`main.ts:2662`）属文档遗漏。ED-23 中「`main.ts:2393-2401` 与 README 一致」与我 SF-18（设置页「不放在状态栏」矛盾）不冲突：菜单/状态栏一致，矛盾仅在 `ui.ts:718`。 |

**ED-01~08 总评**：8 条全部成立，证据/行号与代码一致，没有一条需要推翻。ED-01/02/03/04 是同一主题（估算器没跟上新版阅读排版 CSS），建议合并成一个 P1 工作包分 4 个子项修；ED-05/06/07/08 各自独立、均为高价值 P1。ED-09 是 P1 草稿覆盖，比我的 SF-17 与 DP-15 更严重，应以其为主条目。

---

## 3. ui-visual.md 快速复核（与 SF 交叉）

| UI 条目 | 与 SF 关系 / 判定 |
|---|---|
| UI-02 | **与 SF-02 完全重复**（同一代码位置 `ui.ts:460-465,1108-1117,1484-1487`）→ 保留一个编号（建议 SF-02），P1。 |
| UI-07 | 成立（静态）：`--ink`/`--mono` 在 `style.css` 无定义，引用点 3207/3485/4151/4888 与 3325/3392/3460/3574/3759/3864/3906/4235 属实（我 grep 过）。补充新发现，不与 SF 冲突；与 SF-24 的旧样式残留同簇。 |
| UI-11 | 与 SF-25 的 dock 部分重复（`role=tablist` 无 tabpanel/方向键、设置按钮无 role）→ 合并进「书架/图标坞/右键菜单键盘无障碍」条目（SF-25 + UI-11 + UI-12）；UI-01（标签页 div 不可键盘操作）为相邻独立项。 |
| UI-13 | 与 SF-16 **互补不冲突**：UI-13 讲欢迎页 z-index 15 低于 topbar(20)/docbar(19)、480 高会裁切（待复核）；SF-16 讲关闭唯一 tab 后 `newDoc` 使 `welcomeDismissed=true`，欢迎页根本不出现。两条一起修：先恢复欢迎页显示条件，再处理覆盖/滚动。 |
| UI-14 | 与 DP-26（窗口标题硬编码「墨」）同根 → 合并为「标题栏/窗口名」条目（UI-14 视觉 + DP-26 本地化/配置）。 |
| UI-15/16 | 与 ED-16/ED-23（样式债务）及 DP-25/SF-22（theme 字段残留）同簇；建议一个「旧主题/旧 token 清理」条目：UI-07/15/16 + ED-16/23 + DP-25 + SF-22，避免多份重复。 |
| UI-20 | 与 SF-05/SF-09 互补：面包屑把文件名拼进路径是设计问题（UI-20，P3 建议）；SF-05/09 是根本不刷新（bug）。保留两者，不合并。 |
| UI-01/03/04/05/06/08/09/10/12/17/18/19/21 | 未发现与 SF/DP/ED 矛盾；未逐条复核；作为独立 UI/可访问性条目保留。UI-17（设置页无 dialog 语义/Tab 跑出）与 SF-25/ED-11 相关，可归入可访问性工作包。 |
| UI-visual 关于 `?ui=themes` | 其真机运行未打开设置页；我静态确认 `main.ts:961-963` 有该分支（`uiShot === 'themes'` → `openSettings('appearance')`），但未验证 Tauri 入口是否带 query，且「主题」功能已删。裁决：SF-24 中 `?ui=themes` 只是 P3 残留/死入口，不能当可用入口；与 UI-visual 的「未生效」不矛盾（可能根本不可达，更应删）。 |

---

## 4. 重复项合并建议（最终去重清单）

1. **反链 256KB panic**：DP-01 = SF-08 → 保留 **DP-01**（P1）。
2. **设置右上「完成」= 放弃**：SF-02 = UI-02 → 保留 **SF-02**（P1）。
3. **重命名/另存为后数据错位**：DP-06（history/meta/draft/sync 总条目）吸收 **SF-20** 与 SF-09 的 rename 部分；**SF-09** 只保留「另存为后书架/面包屑/tag 面板不刷新」前端行为，仍 P2。
4. **未保存草稿**：ED-09（覆盖丢草稿，P1）为主；DP-15（另存为/恢复不删 key、欢迎页堆积、只列 5 条）与 SF-17（恢复时多开空标签 + 不删旧键）并入该簇作为症状，保留 DP-15 的 5 条上限/无删除入口与 SF-17 的「多标签」细节，避免三个 P1/P2 重复计分。
5. **标签双写/front matter**：DP-16 为主（P2）；SF-19 并入其「设置事务/超限静默/两套入口」小节；DP-20（YAML 转义/CRLF/水平线开头）单列 P2；SF-23/DP-28 的 README 标签说法在文档簇统一改口。
6. **笔记库读取失败**：DP-18（后端截断/权限错误）+ SF-14（前端错误时保留旧树）合并为一条；修正「整棵树空白」为「首次加载空白 / 刷新时旧树残留」。
7. **文档/旧清单**：SF-23 = DP-28 → 保留 **DP-28**（P3/P2 文档）。
8. **主题/旧 token 残留**：DP-25 + SF-22 + ED-16/ED-23 + UI-15/16/UI-07 → 一个「旧主题字段/旧 token/旧 CSS 清理」工作包（P3，UI-07 的遮罩/等宽失效可视作该包的可见子项）。
9. **窗口标题/标题栏**：DP-26 + UI-14 → 一个条目（P3 视觉 + 本地化）。
10. **导出/打印**：DP-10/11/12/13 与 ED-17 合并为「导出路径样式/纸张不一致」一簇（DP-10/12 的承诺不一致 + ED-17 的首块 H1/舞台 CSS 细节），避免 5 条分散。
11. **可访问性**：SF-25 + UI-11 + UI-12 + UI-17（+ ED-11 的输入框快捷键保护）归到一个工作包，但保留 SF-25 的「书架容器无焦点环/重绘丢焦点」与 UI-11 的 dock tabpanel 两个具体修复点。
12. **回收站**：DP-02（ID 碰撞，数据丢失）独立 P1；DP-23（应用回收站被称系统回收站）独立 P2；我的 SF-06（删除/恢复后书架不刷新）独立 P1/P2，不要并进 DP-02/23，因为修复点不同。

---

## 5. 新增漏项与补充（三份报告交界处）

- **SF-03/SF-04（我的）**：冷启动 `settings.recent[0]` 与欢迎页最近列表未经 `claim_recent`/grant，`open_document` 必拒；欢迎页失败还会删 recent。三份其他报告均未覆盖，且与 ui-visual「欢迎页」、DP-15 草稿入口直接相关——建议列为 P1 主入口问题。
- **SF-01（我的）**：设置→文件「选择笔记库」选完被 `saveSettings` 旧值覆盖 / 取消后盘与内存不一致，随后 `list_notes` 读盘 vs root 用内存分属两库。DP/ED/UI 均未覆盖，建议 P1。
- **SF-05/SF-06/SF-07/SF-09（我的）**：`refreshLibrary` 只在启动/保存/重命名/选库/标签时调用；`gotoTab`/打开/关闭/回收站恢复/另存为均不刷新；无 notes_root/库外稿时书架显示当前目录但星标/标签/选库后端语义不匹配且静默失败。与 DP-06 的 rename 数据错位互补，是前端入口层面的 P1。
- **SF-14**：见 DP-18 合并修正（前端 catch 不清旧 notes）。
- **SF-24 可补强**：`#icon-sidebar` 的 `aria-label/title` 永远「显示书架」；`mode` vs `sidebar` 两套 id；命令面板缺段落块命令；`?ui=themes` 为死验收入口（UI-visual 真机未触发）；隐藏 `#toolbar` 旧按钮仍在。属 P3/P2 收口。
- **ED-11 扩展**：除作者列出的 `a/n/w/p/s` 外，`⌘⇧M`（toggleMode，2657）、`⌘O`（2598）、`⌘,`（2684）同样没有 foreign-field/弹层保护；在重命名/设置/查找输入框内会触发全局动作（与我的 SF-24/SF-02 相邻）。
- **DP-04 + DP-05 优先级**：这两个是安全/隐私 P1，虽不在「核心写作」日常路径，但修复量小（DP-05 复用 `media.rs::read_image_in_doc`，DP-04 逐段校验），应在同轮修掉。
- **两处作者自标不确定、建议真机优先复核**：DP-02 同毫秒批量碰撞（可写单测）与 DP-03 连续打字不写草稿（可加可控时钟单测）；ED-05 视觉后果（真机截图）；ED-08 点击公式不弹（可直接真机验证）；UI-13 welcome 层叠（真机）；SF-03/04 grant（真机冷启动）。

---

## 6. 最终建议 P0 / P1 优先级（跨报告合并后）

**P0**：无新增确认的 P0。建议把以下四项视为「准 P0 / 首轮必须修」：

1. **DP-01 = SF-08** 反链 256KB 中文切片 panic——一行修复 + 单测，阻断型。
2. **SF-01 + SF-02(=UI-02)** 设置页：选库被旧值覆盖 + 右上「完成」放弃——设置与笔记库数据直接受影响。
3. **SF-03 + SF-04** 冷启动恢复 / 欢迎页最近未 grant——默认启动与欢迎页首屏主路径失效。
4. **ED-09（+DP-15+SF-17）** 草稿覆盖/泄漏——崩溃草稿是 README 承诺的数据兜底，恢复时可能覆盖另一份。

**随后 P1（按用户面排序）**：
- **安全/隐私**：DP-05（docx 任意文件嵌入）、DP-04（S3 远端 key 越界写）。
- **数据丢失**：DP-03（连续打字不写草稿/自动保存）、DP-02（回收站同毫秒覆盖），以及 **DP-06**（rename/save-as 后历史/标签/草稿/同步状态错位，吸收 SF-20）。
- **书架/设置主流程**：SF-05/SF-06/SF-07/SF-09（刷新时机/根语义/标签星标静默失败），**DP-16**（标签真源与 front matter，吸收 SF-19），DP-07（仅大小写重命名/带点文件名）。
- **编辑核心回归**：ED-05（任务列表 flex 破坏嵌套/导出）、ED-06（全选残留 span）、ED-07（代码块列表续写）、ED-08（公式点击编辑失效/压块）、ED-01~04（估算器 vs 阅读排版，可作为一个工作包）。
- **可复现的 UX/可访问性 P1**：ED-11（输入框快捷键被全局抢，补充 ⌘⇧M/⌘O/⌘,）、UI-01（标签页不可键盘操作）、UI-03/UI-04/UI-05（对比度/溢出/760 窄窗，UI-03 已实测，其余待真机）。

**P2/P3 建议**：DP-08/09/14/18(+SF-14)/19、ED-10/12/13/14/16/17/18/19/20/21/22、SF-10~26、UI-06~21 按各自报告优先级处理；其中 DP-28（文档）/DP-25+SF-22+UI-15/16（旧主题/token）/DP-26+UI-14（标题栏）、以及 a11y 簇（SF-25+UI-11/12/17）建议按合并后的工作包一次清理，避免重复派单。

**未做/限制**：本轮只做交叉对照与定点抽查，未重跑任何测试/构建、未重起 GUI；ED-14/18/19/21/22/23/24 与 DP-10~13/20~27 中未列出的细节采信原作者证据；最终真机状态以 lead/其他审查员实测为准。
