# 真浏览器 DOM/E2E 与 clippy 清零（2026-12-17 下午）

针对 `verify-residual.md` / `verify-p3.md` 中最后几项限制：**Rust lib clippy 27 条告警清零并阻断**、**真 Chrome headless 下的 DOM 级测试与自包含 HTML 离线验证**。
验证：`npm test` 19 脚本全过；`npm run test:browser` **40 条断言全过**（26 UI/布局 + 14 导出）；`cargo test --lib` **246 passed**；`cargo rustc --lib -- -D warnings` 与 `cargo clippy --lib -- -D warnings` 均通过；`tsc --noEmit`、`npm run build` 通过；`ci.yml` YAML 可解析。

## 1. P3-01 收尾：clippy 生产库告警 0

- 27 条 `cargo clippy --lib` 告警全部处理：`cargo clippy --fix --lib -p mo` 自动修 19 条（`map_or`、`Ok(?`、折叠 if、括号等），其余手改为 `sort_by_key(Reverse(..))`、`let after = ...?;`、`enumerate().skip(start)`、文档注释缩进。
- `.github/workflows/ci.yml` 测试 job 新增阻断步骤 `cargo clippy --manifest-path src-tauri/Cargo.toml --lib -- -D warnings`（与 `cargo rustc --lib -- -D warnings` 并列）；保留的静态检查 job 的 `--all-targets` clippy 仍非阻断，**还余 22 条测试目标 lint**（中文测试名/测试代码简化等，不是生产库代码）。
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

仍保留：未做虚拟滚动/全选/快捷键/草稿恢复/拼写滚动 DOM 测试；未做数据根全量注入重构。P3-11 减弱动效、P3-07 命令面板新命令仍只有静态守卫/浏览器布局间接验证。

## 4. 剩余清单（截至本轮）

- **P3-02 剩余**：虚拟滚动/全选/快捷键/草稿恢复/拼写滚动 DOM E2E、Rust data-root 全量注入。
- **P3-05/07/11**：未逐项真机键盘/读屏/系统动效人工走查。
- **P3-12**：五类 alert 浅底、hl 配色字面量仍在；`--all-targets` clippy 22 条测试目标 lint 保留非阻断。
- **P2-10**：取消是协作式（等下一块/超时），无断点续传。
- **P2-14/17**：macOS 打印面板保存 PDF 仍是人工项；未在真实 Linux Chromium 构建上跑直出 PDF（现用 Chrome headless print-to-pdf 验证同一自包含 HTML）。
- **P2-13**：Windows NSIS 真实 runner 未在本机验证。
