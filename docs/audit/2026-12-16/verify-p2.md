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
