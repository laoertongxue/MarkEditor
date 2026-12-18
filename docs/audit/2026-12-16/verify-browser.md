# 真浏览器 DOM/E2E 与 clippy 清零（2026-12-17 下午）

针对 `verify-residual.md` / `verify-p3.md` 中最后几项限制：**Rust lib clippy 27 条告警清零并阻断**、**真 Chrome headless 下的 DOM 级测试与自包含 HTML 离线验证**。
验证（含同日追加）：`npm test` 19 脚本全过；`npm run test:browser` **61 条断言全过**（27 UI/焦点/选区 + 17 虚拟滚动 + 3 减弱动效 + 14 导出）；`cargo test --lib` **250 passed**；`cargo rustc --lib -- -D warnings`、`cargo clippy --lib -- -D warnings` 与 `cargo clippy --all-targets -- -D warnings` 均通过；`tsc --noEmit`、`npm run build` 通过；`ci.yml` YAML 可解析。

## 1. P3-01 收尾：clippy 生产库告警 0

- 27 条 `cargo clippy --lib` 告警全部处理：`cargo clippy --fix --lib -p mo` 自动修 19 条（`map_or`、`Ok(?`、折叠 if、括号等），其余手改为 `sort_by_key(Reverse(..))`、`let after = ...?;`、`enumerate().skip(start)`、文档注释缩进。
- `.github/workflows/ci.yml` 测试 job 新增阻断步骤 `cargo clippy --manifest-path src-tauri/Cargo.toml --lib -- -D warnings`（与 `cargo rustc --lib -- -D warnings` 并列）。同日追加：22 条测试目标 lint 也已清零（crate 级 `cfg_attr(test, allow(non_snake_case))` 保留中文测试名可读性，其余修 `field_reassign_with_default`、冗余闭包/借用、type alias 等），静态检查 job 的 clippy 改为阻断 `cargo clippy --all-targets -- -D warnings`。
- `p3-cleanup.test.ts` 同步断言 CI 含 clippy 严格步骤。

## 2. P2-16 / P2-17 / P2-15 验证：自包含 HTML 独立打开 + 离线打印

- 把自包含导出生成器抽为纯浏览器模块 `web/src/export-html.ts`（`blobToDataUrl`/`inlineCssAssets`/`pageStyleText`/`inlineStageImages`/`stageDocumentHtml`），`main.ts` 只 import；不依赖 Tauri 或新 npm 依赖。
- 新增 `scripts/test-browser.mjs` + `web/test/browser/{ui,export}.html`：脚本用仓库已有 Vite 起 `127.0.0.1:1420`，用系统 Chrome/Chromium headless 打开测试页，页面通过 `127.0.0.1:1421` 回传结果；不新增 jsdom/Playwright。`package.json` 增 `test:browser`；CI 在 Linux runner 上跑（GitHub 自带 Chrome）。
- 导出页使用 KaTeX（真渲染 DOM）、任务列表、普通列表、高亮代码块、blob SVG 本地图与应用 CSS 构造打印台，调用 `stageDocumentHtml` 断言 14 项并全过：
  - 1.49 MiB 自包含 HTML；内联 app CSS（`#content .blk`、任务列表 `:has` 规则、alert、`.katex`）；KaTeX woff2 字体变为 `data:font/woff2;base64,...`；无根相对/外部 http CSS url。
  - blob 图片 → `data:image/svg+xml;base64,...`，无 `src="blob:`；公式为真实 KaTeX DOM（`.katex`/`.katex-html`）；高亮 `.hl-keyword` 保留；`@page{size:A4;margin:16mm}`；无 `<script>`、无 dev-server 引用、标题转义。
  - 把导出的 HTML 写到临时目录用 `file://` 独立打开：Chrome headless 截图成功（31,987 B）与 `--print-to-pdf` 成功（95,718 B）；截图见 `verify/p2-selfcontained-export.png`，PDF 见 `verify/p2-selfcontained-export.pdf`（确认标题、正文、KaTeX 公式、勾选任务、圆点普通列表、高亮代码、本地图都正常渲染）。这验证了离线打开与类 Linux headless 打印渲染路径。
- 仍未做：未在真实 Tauri 窗口里点「导出 HTML」走完原生保存对话框（代码路径是 `doExport('html') → preparePrintStage → stageDocumentHtml → export_html_file(html)`；构建器由浏览器测试覆盖，Rust 接收/回退由编译+守卫覆盖）。macOS 系统打印面板「存储为 PDF」仍为人工确认项。

## 3. P3-02 进展：真浏览器 DOM 级断言（26 条）

`ui.html`（真实 `createSettingsPage` + 应用 CSS + 1400px 视口）覆盖：
- **P3-06 旧值回显**：`colWidth 777` / `lineHeight 1.7` / `paraGap 36` 动态选项文本「当前 777px / 当前行距 1.7 / 当前段距 36」并选中，预设 680 仍在。
- **P3-05 写作视图**：设置页 `role=dialog`/`aria-modal`/`aria-labelledby`；打开 `#app.inert=true`；打字机按钮初始 `aria-pressed=false`，点击后 handler 状态与 `aria-pressed=true`/`.on` 同步；完成/取消后 inert 释放并归还触发按钮焦点。
- **P2-05 标签事务**：超长（25 字）显示「最长 24 个字」错误；重复显示「已有同名标签」；合法 `#新标签` 加 chip 但 `onSave` 尚未触发；点「完成」只提交一次暂存 tags；点「取消」丢弃暂存、不触发提交。
- **P1-12 任务列表布局**：父 `li` computed display ≠ flex；子任务 checkbox 比父缩进 >12px 且换到下一行；任务 `ul` list-style none、普通 `ul` disc；checkbox 命中盒仍 15px（已知限制）。
- **P3-08 状态栏空槽**：`#status-perf` 为空时 `.status-center` 左 border computed `0px`，填入内容后恢复非 0。
- **P3-09 dock**：1400px 视口下侧栏 280px、dock 实测 248px（`100% - 32px`）；选中 button 36px 且非同透明背景。

仍保留：未做虚拟滚动/全选/快捷键/草稿恢复/拼写滚动 DOM 测试。P3-07 命令面板新命令仍只有静态守卫/浏览器布局间接验证。

同日追加：
- **P3-11 减弱动效**：`motion.html` 用 Chrome `--force-prefers-reduced-motion` 验证 `prefers-reduced-motion: reduce` 生效时 `.md-caret` computed `animationName=none`、`.tree-chev` 过渡为 0/0.01ms；不支持模拟的 runner 会在页内标记 skip。
- **Rust 数据根注入**：`settings::data_dir()` 成为 history/drafts/trash/s3 状态根的统一入口，新增 `use_test_data_dir` 线程局部临时目录注入（notes-meta 原 override 未动）；新增 4 条真实入口临时根测试（`write_draft/read_draft/list_untitled/delete_draft`、`trash_path/list/restore`、`snapshot/list/read/delete`、`save_state/rename_path_key/load_state`），Rust 达 250 passed。
- **P3-12**：五类 alert 浅底收进 `--alert-*-bg` token 并更新 P2-23 断言；CSS `:root` 之外仅余白/黑/印刷色 `#fff/#000/#1f2328/#f6f8fa`。

## 4. 剩余清单（截至本轮）

- **P3-02 剩余**：虚拟滚动/全选/快捷键/草稿恢复/拼写滚动 DOM E2E、Rust data-root 全量注入。
- **P3-05/07/11**：未逐项真机键盘/读屏/系统动效人工走查。
- **P3-12**：五类 alert 浅底已 token 化；仅余 `#fff/#000/#1f2328/#f6f8fa` 印刷/基础色字面量与 `:root` 内的 hl 配色 token；`--all-targets` clippy 已清零并阻断。
- **P2-10**：取消是协作式（等下一块/超时），无断点续传。
- **P2-14/17**：macOS 打印面板保存 PDF 仍是人工项；未在真实 Linux Chromium 构建上跑直出 PDF（现用 Chrome headless print-to-pdf 验证同一自包含 HTML）。
- **P2-13**：Windows NSIS 真实 runner 未在本机验证。


## 5. 追加（同日第三轮）：虚拟滚动真 DOM、焦点判定、拼写分段

- **`virtual.html`（17 条）**：在真实 Chrome DOM 上直接实例化 `Virtualizer`（120 段，`KIND.H2/PARAGRAPH` 混合，`fetchBlocks` 异步返回真实 HTML）：
  - 初始只挂载视口/overscan 块（≤22，未挂尾部），`onMount` 每个节点都回调、请求按连续段合并（≤8 次）、`spacer` 撑出全文高度（>3000px 而非 520px 视口）。
  - 滚到中段：首块卸载、中间块挂载且 `viewportBlock()`/`nodeAt()` 指向正确节点；滚到底：挂上第 120 块并卸载顶部/中段，滚动位置留在底部。
  - `setBlocks` 换文档：旧节点清空、只挂新文档首屏（12 段时 0..11），印证 `gotoTab` 里 `setBlocks` 后重置 scrollTop 的应用流程。
  - 这覆盖了 P3-02 中「虚拟化 DOM 级测试」的核心路径（真实布局测量/校准/滚动加载）。
- **焦点判定（2 条，`ui.html`）**：新抽 `editor-context.ts::isTextEntryTarget`（`textEntryFocused()` 复用，编辑器代理 textarea/srcMode 作为 exempt）；浏览器断言 input/textarea/select/contenteditable 为 true、button 与代理为 false。`runCmd` 的文本控件/模态双守卫仍由 `p1-editor-guards` 静态覆盖。
- **拼写分段（Node `p1-context.test.ts`）**：新抽 `spellChunks(text,max=4000,min=1000)`，`systemSpellRanges` 复用之；断言 ≤4000、优先换行、仅段边界跳过换行、覆盖全文无漏字、无换行长行固定 4000 切。`scheduleSpellSoon` 在滚动/新块挂载后重算仍由静态守卫覆盖（滚动调度本身未做 DOM E2E）。
- 此时浏览器断言总数 **60**；Rust **250 passed**（数据根注入 4 条真实入口测试见前节）；`cargo clippy --all-targets -- -D warnings` 通过并进 CI。
- 仍未做：全选（P1-13 跨块 span）DOM E2E、`runCmd` 真实键盘事件流、草稿恢复 IPC 全链路、拼写滚动时序 DOM E2E；Tauri 原生保存对话框/macOS 系统打印面板仍为人工项。


## 6. 追加（同日第四轮）：跨块选区排序/清标记与 CI 说明

- `editor-context.ts` 抽出 `spanOrdered(sel)`（跨块正向/反向、同块反选、空）与 `clearSpanMarks(root)`；`main.ts` 的跨块选择状态改用它们，`clearSpanPaint()` 调 `clearSpanMarks`，`selectAll()` 仍在开头 `clearSpan()`（静态守卫）。
- Node（`p1-context.test.ts`）：5 组 `spanOrdered` 断言 + 伪 DOM 断言 `clearSpanMarks` 只删 `.md-sel`；浏览器（`ui.html`）：真实 DOM overlay 含两个 `.md-sel` + `.keep-me`，调用后只删除选区条、保留其它节点。
- 浏览器断言 60 → **61**；连续 3 次运行无失败（修正了虚拟滚动器挂载数量阈值对字体加载时序的偶发敏感：120 段文档初始 24 块仍属视口+overscan 虚拟化，阈值改为 ≤32 且 < 文档一半）。
- **CI 说明**：`dc78247` 的 GitHub CI 在 ubuntu-latest 的「安装 Linux 依赖（apt-get update）」步骤失败（`packages.microsoft.com/ubuntu/26.04/prod ... 403 Forbidden`），是 runner 外部仓库故障；同一 run 中 macOS/Windows 测试与静态检查成功，ubuntu 的 `npm test` 与浏览器 E2E 已跑过并全部通过，Rust 编译/测试步骤因 apt 失败被跳过。已对失败 job 发起 rerun（结果未在本记录时确定）。
- 原生 Tauri「导出 HTML」保存对话框仍未完成自动点击（本次尝试时桌面焦点不在应用，已中止并清理临时状态，不把未保存文件算作验证）；macOS 系统打印面板仍为人工项。
- 仍未做：`runCmd` 真实键盘事件流、草稿恢复 IPC 全链路、拼写滚动调度时序 DOM E2E；P3-05/07 逐项人工键盘/读屏走查。


## 7. 追加（下一日晨）：草稿命令层临时根测试、拼写防抖器

- **草稿恢复 IPC 命令层**（Rust `tests::草稿命令层_写入读取列出删除走临时数据根`）：在 `use_test_data_dir` 临时根上直接调用 lib.rs 的 `write_draft` / `read_draft` / `list_untitled_drafts` / `delete_draft` 命令函数，验证写入 → 列表（key/title）→ 读取（text/path/title/newer=true）→ 删除（read None、列表空），不会再碰真实 `~/.config/markeditor/drafts`。Rust **251 passed**。
  - 仍未覆盖：前端 `openUntitledDraft` 的 tab 复用/`draftKeyOverride`/`saveTab` 清理链路的 IPC+UI 全流程（其纯规则 `draft-key`/`shell-flow` 与静态守卫已有）。
- **拼写滚动防抖器**：`editor-context.ts` 新增 `createDebouncer(delay,run)`，`main.ts::scheduleSpellSoon` 复用之（`spellDebouncer.trigger(ms)`）；`p1-context.test.ts` 用真实定时器断言连续 trigger 只跑一次、cancel 不执行、结束后可再次触发。滚动/新挂载块调用 `scheduleSpellSoon(420)` 与重算前清旧标记仍由静态守卫覆盖。
- 本轮全量验证：`npm test` 19 脚本、浏览器 **61** 断言、`cargo test --lib` **251 passed**、`cargo clippy --all-targets -- -D warnings`、`cargo rustc --lib -- -D warnings`、`tsc --noEmit`、`npm run build` 全部通过。`9acd939` 的 CI 已 **success**。
- 仍未做：`runCmd` 真实键盘事件流 DOM E2E；主入口滚动事件 → `scheduleSpellSoon` 的 DOM 时序；Tauri 原生保存对话框/macOS 打印面板；Windows NSIS/Linux 真机构建实机。


## 8. 追加（下一日）：runCmd 保护决策矩阵、草稿恢复/另存为键规划

- **P1-16 原生菜单加速键保护矩阵**：`editor-context.ts` 新抽 `decideRunCmd(cmd, textEntry, modal)`（`'exec' | 'skip' | 'select-all' | 'undo' | 'redo'`），`main.ts::runCmd` 开头改为按返回值执行 `select()` / `execCommand()` / 跳过 / 继续分发；`p1-context.test.ts` 断言矩阵：
  - 文本控件聚焦：`select-all→select-all`（同时有模态也先走控件）、`undo/redo→undo/redo`、`close-tab/new/open/find/zen→skip`、非保护命令（`bold` 等）保留旧语义 `exec`；
  - 模态层（设置/对话框）：`close-tab/new/open/find/undo/redo/select-all/zen→skip`，`save→exec`；无保护普通场景 `exec`；`undefined→exec`。
  - `p1-editor-guards.test.ts` 更新为断言 `runCmd` 实际调用 `decideRunCmd(cmd, textEntryFocused(), modalLayerOpen())` 并消费 `select-all`/`skip`。仍差真实 `KeyboardEvent` 注入主窗口事件流（决策逻辑已行为测试，接线为静态守卫）。
- **P1-06 草稿恢复目标/另存为退休键规划**：`draft-key.ts` 新抽 `pickReusableUntitledTab(tabs)`（取第一个无路径、不脏、无块的未命名 tab；跳过有路径/脏/有内容）与 `draftKeysToRetire(oldKey, newPath)`（旧 override key 与新路径 FNV key 去重）；`main.ts::openUntitledDraft` 与 `doSaveAs` 复用；`draft-key.test.ts` 断言复用目标选择、无可用返回 undefined、另存为删旧+新键、同键去重。
- 验证：`npm test` 19 脚本、`npm run test:browser` 61 断言、`cargo test --lib` **251 passed**、`cargo clippy --all-targets -- -D warnings`、`cargo rustc --lib -- -D warnings`、`tsc --noEmit`、`npm run build` 全过。
- 仍未做：主窗口真实 `KeyboardEvent`/IPC+UI 草稿恢复全链路 E2E；Tauri 原生保存对话框/系统打印面板人工确认；Windows NSIS/Linux 真实构建实机；P3-05/07 逐项人工键盘/读屏走查。
