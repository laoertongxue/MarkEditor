# P2 修复记录（第一批，2026-12-17 早）

基线：`main` @ `fe52ef6`（P1 修复 + Windows CI 换行修正）+ 本轮工作区改动。
范围：按 `docs/问题清单.md` 的 P2 顺序，本轮修 **34 条**（含 1 条只改文案）；剩 **11 条 + 1 条部分**留到下一批。P3 未动。
测试：`npm test`（**15 个脚本**）全过、`npx tsc --noEmit`、`npm run build` 通过、`cargo test --lib` **228 passed**（P1 后 212 → +16）。

## 本轮已修 P2（34 条）

### 数据/文件生命周期（Rust 批）
- **P2-01**：`rename_document` 迁移历史版本目录、notes-meta 键（目标已有则合并标签/星标）、S3 同步状态键；`save_document_as` 复制 notes-meta 标签星标并清理目标旧条目；前端重命名后删旧路径草稿键（FNV）。测试：history 3 个、notes 4 个、s3_sync 1 个 + 前端守卫。**未做 GUI 重命名/另存 E2E**。
- **P2-02**：仅大小写改名支持（Unix 临时名两步、Windows 先直接 rename）；`.md` 补全按整个文件名判断（`周记.2026→周记.2026.md`）；保留冲突/已打开检查。测试 4 个。
- **P2-03**：外部修改检测：同长度一律读盘比对指纹，不再因 mtime 相同放行；测试 1 个。
- **P2-04**：原子写临时名 pid+原子计数+纳秒 + `create_new` 重试；失败只删自己的临时文件；Unix 成功后 fsync 父目录（失败忽略并注释）。测试 1 个（并发写同路径）。
- **P2-06**：`notes::list` 清理 root 外/已不存在的 notes-meta 键并落盘；`list_folder`（库外临时书架）不误清；测试 5 个。
- **P2-08**：`history::prune` 按天清理同样跳过 `trashed`，且保留最新一份未删除版本；测试 1 个。
- **P2-12**：确认框/设置说明/README 改称「墨的应用数据回收站（`~/.config/markeditor/trash`，不进系统废纸篓）」；meta 写失败回滚已由 P1-02 覆盖。

### 书架 / 搜索 / 入口 / 欢迎页（web）
- **P2-29**：选了笔记库就始终显示整棵库（库外稿也不再悄悄切目录）；`updateNote` try/catch + `reportFailure` 带「选择笔记库」行动；无库单文件模式仍显示当前目录。
- **P2-30**：换根清空 `filter/collapsed`；`setNotes` 校验失效 tag 回 all；无标签/星标/标签零匹配显示空态；测试守卫。
- **P2-31**：`筛文件` 只匹配标题+相对路径（不含用户名/根目录）；显示相对路径副标题；0 结果提示「没有匹配的文件」；取消 40 条静默截断。
- **P2-32**：库内正文查找加 `#vault-status` 面板状态、无库时内联「选择笔记库文件夹」按钮、清旧结果、try/catch 显示错误。
- **P2-33**：反链刷新加 `backlinksGen` + 当前路径校验；重命名/选库/删稿/保存设置后补刷新（已有调用点补齐）。
- **P2-34**：有 `notes_root` 时书架 `+` 走 `createLibraryNote()`（库内建 `未命名.md`）；按钮 title/aria 随库状态变「新建笔记/新建文档」；移除 library 的 `onCreate/onToggleStar/onTags` 死回调；无库仍新建未命名。
- **P2-35**：`newDoc(forceHideWelcome=true)`；关掉最后一个标签走 `newDoc(false)` 并重置 `welcomeDismissed`，欢迎页回来；主动 `⌘N`/新建仍隐藏欢迎页。
- **P2-11**：`openPath` 开新标签不再询问旧脏稿；拖放接受 `.md/.markdown/.mdown/.mkd` 并逐篇打开；`open-request` 取走整个 `pending` 队列全部打开；冷启动 `pending[1..]` 逐个开新标签。

### 正文编辑 / 导出（web）
- **P2-18**：`makeExportStage` 的 `.blk` 写 `data-index`，首块 40px H1 等规则在 PNG/macOS/Win PDF 舞台生效。
- **P2-19**：任务勾选支持键盘：`content change` 按新 `checked` 状态写回源码（`setTaskChecked`）；mousedown 仍走 toggle；只读时不改并提示；`input` 焦点样式已有。**命中区仍 15px**（未改 ivyNote 视觉尺寸）。
- **P2-20**：新增 `editor-context.ts::insideInlineCode`；斜杠/双链补全在 CODE/HTML 块及行内代码内不再触发；单测 + 守卫。
- **P2-21**：`tableCells/tableAddRow/tableMerge/tableInsertCol/tableColIndex/...` 支持 GFM 无首尾竖线的表；补 9 组行为断言（定位/加行 3 列/合并保内容/插列）。
- **P2-23**：五类 alert 各自浅底在末尾重新覆盖（不再全被 `code-bg` 盖掉）：note/tip/important/warning/caution。
- **P2-24**：`clearImageSelection()` 在 `gotoTab`、编辑后图片断开、选新图前清理 `selectedImg/#img-handle/.md-selected`，避免残留手柄改错块。
- **P2-26**：`onCloseRequested` 先等 `editTail` 再判 dirty；`saveTab` 记录 `revAtSave`，保存期间有新输入则不清 dirty/草稿、不 resync；`closeTab` 当前标签也先等编辑队列。
- **P2-27**：`fonts.ready`/400ms/`load` 多个启动重排合并为 `settleLayout` 只跑一次。
- **P2-09**：`tagsToFrontMatter` 重写：YAML 双引号转义（JSON.stringify）、沿用文档 EOL、仅在首行有 YAML `key:` 时当 front matter（`---` 水平线开头不再吞正文）、替换已有 tags 保留其它键；6 组行为测试。
- **P2-12** 见上；**P2-30~35** 见上。

### 界面 / 可访问性（web）
- **P2-36**：`.blk-grip` 默认 `opacity:0`，`.blk:hover`/`:focus-within` 才显；移除 `li-grip` 生成与样式；grip `tabIndex=-1` + `aria-label`（不再占 Tab 序列）。
- **P2-37**：清掉未定义 `--ink`/`--mono`：改 `--fg`/`--md-mono`（历史/回收站/命令面板遮罩恢复、等宽字体恢复）。
- **P2-38**：大纲行改真实 `<button>`；`cur` 加浅底+左侧 2px 强调条 + `aria-current="location"`（h1 也可辨）；关闭按钮 28×28、显色。
- **P2-39**：状态栏 26→28px；模式 chip 24px 高 / 12px 字号。
- **P2-40**：`#status-saved` 改 `<button>` + `aria-live="polite"`、样式重置。
- **P2-41**：dock tab 加 `id/aria-controls`；`#sidebar-body` 三视图 `role=tabpanel` + `aria-labelledby`；方向键/Home/End 漫游；设置齿轮 `aria-label/aria-haspopup`；移除重复头部搜索按钮；dock 加方向键。
- **P2-42**：更多菜单打开聚焦首项；↑↓/Home/End 循环；Esc 关闭并归还焦点；选中后归还触发按钮。
- **P2-43**：欢迎页 `z-index:30` 盖过 topbar/docbar；改为可纵向滚动、顶部 7vh + 底部留白，短窗不裁切。
- **P2-45**：设置页 `role=dialog/aria-modal/aria-labelledby=settings-title`；打开 `#app.inert=true`、关闭/放弃恢复；Tab 首尾焦点圈禁；记录并归还触发焦点。
- **P2-46**：书架行加 `data-focus-key`，重绘前记录焦点/滚动、重绘后恢复同 key 行；`aria-expanded`/`aria-current`；↑↓/Home/End 行导航；`library.focusActive()` 供命令面板聚焦可见行；右键菜单聚焦首项 + ↑↓/Home/End/Esc，Esc 同时纳入全局 Esc 关闭。

## 仍未修的 P2（下一批，11 条 + 1 部分）

| 编号 | 原因 |
|---|---|
| P2-05 标签/星标真源/设置事务 | 需要产品决策（front matter 为真源 vs 仅本机 notes-meta），涉及 Rust 解析 YAML + 星标落盘 + 设置事务；未动 |
| P2-07 笔记扫描截断/权限容错 | 前端失败清旧树/错误态已在 P1-10 覆盖；后端 `MAX_NOTES/depth` 截断提示与 `read_dir` 容错未做（部分） |
| P2-10 自动更新 | 需异步/流式下载+取消+semver；未动 |
| P2-13 Release NSIS | CI workflow 改动未动 |
| P2-14/15/16/17 导出/打印/PDF/HTML | 四条导出一致性（纸张边距、打印 iframe、HTML 自包含、Linux 直出 PDF）需统一导出管线，未动 |
| P2-22 recalibrate/长文 cpl | 未动（估算已改为运行时指标，但自动重标定仍关闭） |
| P2-25 拼写长文/滚动 | 未动 |
| P2-28 表格右键陈旧 caret | 未动 |
| P2-44 原生标题栏/本地化 | 需 macOS titleBarStyle/Overlay 安全区与跨平台验证，未动 |

## 验证与风险

- 单元/守卫：本轮新增 `web/test/p2-ui-guards.test.ts`、`p2-editor.test.ts`、`p2-markup.test.ts`、`p2-flows.test.ts`、`p1-context.test.ts`（共 5 个脚本，全部先红后绿）；Rust +16 tests。
- 真机冒烟：debug 二进制重建后启动正常；`p2-normal.jpg`（干净状态）与 `p2-settings.jpg`（设置页「关闭」+ 新自动保存文案）确认 P2 CSS/结构无回归；设置页打开/Esc/焦点未异常。
- 未做完整 GUI 验证：P2-01 重命名/另存迁移、P2-11 多文件/拖放、P2-19 键盘 Space 勾选、P2-26 快速输入关窗、P2-29 库外稿星标提示、P2-31/32 搜索/空态、P2-38/41/42/46 键盘/读屏；这些有单测/守卫但未逐项真机走查。
- Windows CI：`fe52ef6` 修复了源码守卫的 CRLF 问题，但本轮改动后尚未等新 CI 结果；Rust 新逻辑的 Windows 分支（大小写改名、`\\?\` 状态键）未在 Windows 真机验证。
- 风险：`rename_document`/`save_document_as` 的命令级迁移为尽力而为（迁移失败不影响改名，旧数据仍留旧键）；`#shelf-new` 在有库时改为库内新建，属行为变更；`updateNote` 现在对库外稿报错提示，不再静默失败；`openPath` 新标签不再询问旧脏稿（符合 P2-11，但与旧“先存再开”行为不同）。

---

# P2 第二批（2026-12-17 下午）

完成剩余 P2：**05 / 07 / 10 / 13 / 14(部分) / 15 / 16(部分) / 17 / 22 / 25 / 28 / 44**。
测试：web **17 个脚本**全过；`tsc --noEmit` / `npm run build` 通过；`cargo test --lib` **239 passed**（P2 第一批 228 → +11）。真机截图：`verify/p2b-normal.jpg`（macOS Overlay 无重复标题、品牌下移避让红绿灯）、`verify/p2b-settings.jpg`（设置页标题避让红绿灯、标签改为暂存）；`docs/screenshot.png` 更新为 P2b 主界面。

## 第二批逐条

- **P2-05 标签真源与设置事务**：
  - Rust：`notes.rs::front_matter_tags` 解析文首 front matter（块列表/行内数组/单标量、引号转义、注释、BOM/CRLF、tags: []）；`card()` 优先 notes-meta 条目（含空 tags），仅无 meta 条目时回退 front matter；`set_meta` 保留空条目，避免删光标签后回读旧文件标签；`starred` 仍只存本机 notes-meta。新增 5 个解析/优先级测试。
  - 前端：新增 `web/src/tags.ts`（24 字/12 个/大小写不敏感去重/`addTag` 返回明确错误），`library.ts` 合并标签分类大小写不敏感；设置页标签改为**暂存**，点「完成」才统一 `applyDocTags`（改当前文档内存文本可撤销 + 写 notes-meta），取消/关闭不改文件/标签；移除「写入文件开头」双入口与立即写入回调；超长/重复/第 13 个显示 `role=alert` 错误不静默丢弃。测试 `p2-tags.test.ts` + `p2-flows` 守卫。
- **P2-07 扫描报告**：`notes.rs` 新增 `NoteScan { notes, truncated, total_markdown, skipped_dirs }` 与 `scan/scan_folder`；`read_dir` 错误跳过目录记入 `skipped_dirs` 不再让整库失败；到 2000 条后仍继续计数其余 md；移除 8 层深度上限；`list_notes`/`list_folder_notes` 命令改返回 `NoteScan`（前端已全部改为取 `.notes`）。前端 `library.setNotice` 在书架显示「共 N 篇，只显示前 2000 篇」「已跳过 K 个无法读取的目录」；wiki 补全同样取 `.notes`。Rust 3 个 scan 测试（含 chmod 000 不可读子目录、meta 不误清）。
- **P2-10 自动更新**：Rust `download_update` 改 async + `spawn_blocking`；Client 15s 连接 / 300s 总超时；Content-Length 预检 200MB；64KB 流式写 `.part` 临时文件，边写边限大小，失败/超限/中断清理半成品且不破坏旧文件；成功后 fsync + rename；**不再自动打开安装包**，只返回路径。前端 `compareSemver` 仅 `latest > cur` 提示；下载完成用 `reportFailure` 给出「在文件夹中显示」由用户决定。测试：Rust 3 个下载/大小/文件名测试 + `compareSemver` 断言。*限制：未做下载进度与中途取消（网络请求在 spawn_blocking 内不可取消）。*
- **P2-13 Release NSIS**：`.github/workflows/release.yml` 的 Windows NSIS 步骤改为调用 `scripts/build-nsis.ps1`（去插件化后 makensis 重编译），去掉 `continue-on-error` 并断言 `.exe` 存在且 >1MB；缺失即 CI 红。*未在 Windows runner 实跑（本地无 Windows）。*
- **P2-15 打印**：`printDocument` 改走 `preparePrintStage()`（前端已渲染 KaTeX/本地图 data URL/任务列表等），`stageDocumentHtml` 收集当前全部 app CSS + `@page` 生成独立 HTML；不再用 Rust `doc_html` 裸 HTML/iframe 相对路径；延迟 2.5s cleanup 等系统打印框。*未实际弹系统打印框验证样张。*
- **P2-17 Linux 直出 PDF**：`exportPdfDirect` 复用 `stageDocumentHtml`（含 app CSS、内联本地图片 data URL、KaTeX DOM/高亮/表格样式），修复最致命的 blob 图片不可见与无 CSS 问题；`@page` 仍写纸张边距。*未在 Linux 构建实测；KaTeX 字体文件未内联进独立 HTML，符号可能回退字体。*
- **P2-14 PDF 纸张/边距**：Windows `export_pdf_file` 解析 `@page{size;margin}`（A4/Letter、mm/cm/in）并传入 `PrintSettings`（`parse_pdf_page_spec` + 单测）；macOS `createPDFWithConfiguration` 仍固定 A4/约 14mm，已把设置里说明改为「打印与 Windows/Linux 直出 PDF 沿用；macOS 直出固定 A4/约 14mm，打印按设置」，并在 README 写明。*macOS 仍非完全按设置（明示限制）。*
- **P2-16 HTML 导出**：Rust `export.rs` 补 `.hl-*` 高亮 CSS（导出/打印/直出 PDF 的代码块着色）；README/设置/导出面板/注释全部去掉「自包含」误称，改为「样式内联；本地图片需与文稿一起移动；公式为源码文本」。*仍未内嵌本地图片、未预渲染公式/KaTeX——属明示限制而非完全自包含。*
- **P2-22 cpl 自动标定**：新增纯函数 `deriveCharsPerLine`（≥6 行段落样本、与初始混排样例偏差 ≥8% 才接受、限制 0.5–2× 防跑飞）；`applyMeasured` 首屏实测后调用 `recalibrate` 一次（仅文档开头），重估未测块并锚点补偿。测试 `p2-estimate.test.ts`（纯中文/纯英文/阈值/样本不足）。
- **P2-25 拼写长文**：`spellPieces` 去掉 20000 字上限；新增 `systemSpellRanges` 按换行切 ≤4000 字小段调用系统接口并还原全文偏移（Rust 单次 20k 限制不再截断）；标记上限 400→2000；`scheduleSpellSoon` 在滚动/新块挂载后防抖重算，重算前先清旧标记避免脱离块漂移。*仍只检查当前已挂载块（滚动时逐屏补查），不是全文一次性。*
- **P2-28 表格右键**：新增 `tableInsertColAt(src,col)`/`tableDeleteRowAt(src,row)`（按点击单元格的 DOM `cellIndex`/`rowIndex`，表头行禁删），不再用 `caretRaw ? caretRaw : 0`；无有效单元格时插列用 col 0、不提供删行；单测覆盖无外框表按点击行列操作。
- **P2-44 原生标题栏/本地化**：macOS `tauri.conf.json` 设 `titleBarStyle: Overlay` + `hiddenTitle: true`，真实窗口不再出现原生「墨」与书架品牌重复（见 `p2b-normal.jpg`）；`#topbar`/`#shelf-head` 加 `data-tauri-drag-region`；`html[data-platform='macos']` 给书架头 40px 安全区、`#topbar` 50px、设置页头 42px 避让红绿灯（`p2b-settings.jpg`）；Rust setup 用 `app_display_name()` 调 `set_title`，窗口标题随语言显示「墨/Mo」。*Windows/Linux 的 Overlay 行为未实机（配置仅 macOS 生效），窗口拖动/双击未逐项手测。*

## 仍未处理

- **P3 12 条**未动（清理旧主题 CSS/死字段/3 条 warning/测试缺口/文档与旧 README 段/状态栏空槽/面包屑/dock 形态/reduced-motion 等）。
- P2 中明示限制：P2-10 下载进度/取消；P2-14 macOS 直出固定 A4；P2-16 HTML 非完全自包含；P2-25 只查已挂载块；P2-17 Linux 未实测。
- 未做完整 GUI 验证：P2-05 完成/取消标签事务、P2-07 截断/不可读目录实机、P2-10 实际联网更新下载、P2-13 Windows CI、P2-15 打印样张、P2-17 Linux 样张、P2-25 拼写滚动、P2-28 右键表格实机；均以单测/静态守卫/代码路径为主。
- 本轮 Windows CI 未等；上一批 `462dd69` 的 CI 状态请以 GitHub 为准。
