# 清单剩余限制收敛（2026-12-17 中午）

针对 `verify-p2.md` / `verify-p3.md` 里列出的「明示限制」继续收尾；不新增清单条目。
测试：web **19 个脚本**全过（新增 `residual.test.ts`）；`npx tsc --noEmit`、`npm run build` 通过；`cargo test --lib` **246 passed**（245 + 1 取消流测试）；`cargo rustc --lib -- -D warnings` 通过。真机冒烟：重启后正常启动、设置页可打开（`19-residual-editor-settings` 为通用页，未切到编辑器页）。

## 先修 CI：`11d6d0f`

`fe0f0ec` 的 P3 CI 失败原因**不是**功能测试，而是新加的 `cargo rustc --lib -- -D warnings` 在 Linux/Windows 暴露 3 个仅 macOS/测试使用的死函数：`lib.rs::percent_encode`、`spell.rs::parse_ranges` / `b64`。已分别加 `#[cfg(target_os = "macos")]` 与 `#[cfg(any(target_os = "macos", test))]`，本地 macOS `-D warnings` 通过；非 macOS 由同一 cfg 推导无死代码（等远端 CI 最终确认）。

## 本轮收敛项

### P2-10 更新下载进度 / 取消
- Rust：新增 `UPDATE_CANCEL: AtomicBool`、命令 `cancel_update_download`；`download_update(app, url)` 开始复位标志；`save_update_stream_with(reader,dest,max,on_progress)` 每写 64KB 检查取消并回调；取消/超限/读失败/写失败统一删除 `.part`，成功 fsync+rename。`download_update_blocking` 通过 `app.emit("update-download-progress",(bytes,total))` 发进度（首帧 0、≥256KB 或 ≥180ms、完成帧）。新增 `更新下载_取消回调清理半成品` 单测（246 passed）。
- 前端：`checkUpdates` 下载改走 `downloadUpdateWithProgress`：显示 `#update-toast` 进度条文案（% 与 MB）、「取消」按钮调用 `cancel_update_download`；取消不报错误 toast，而提示「已取消下载更新（未留下半成品）」；完成后仍只给「在文件夹中显示」，不自动打开。
- 仍有限制：取消是协作式，网络 `read()` 卡住时要等下一块/超时才生效；不支持断点续传。

### P2-14 macOS PDF 纸张与边距
- `exportPdfDirect` 在 macOS 改走 `printDocument()`（系统打印面板 →「存储为 PDF」），`@page{size;margin}` 与设置里的纸张/边距真正生效；不再走固定 A4/约 14mm 的 `WKWebView.createPDF`。Windows/Linux 保持直出文件。
- UI 提示、README（特性/导出说明/已知限制）同步改口径；Rust macOS 旧 `export_pdf_file` 命令保留注册但前端不再调用（回退/诊断）。
- 未实测：没有在自动化里实际点开 macOS 打印面板保存 PDF；系统打印面板是否完全按 `@page` 应用边距取决于 WebKit，需人工确认一次。

### P2-16 自包含 HTML 导出
- `doExport('html')` 改与打印/PDF 共用渲染台：`preparePrintStage()` → `stageDocumentHtml()`。本地图片先转 data URL；`stageDocumentHtml` 收集全部 app CSS，新增 `inlineCssAssets` 把 CSS 里同源 `url(...)`（KaTeX 等字体/图片）fetch 后转 data URL；KaTeX 公式为已渲染 DOM、Mermaid 为已渲染 SVG、代码高亮/表格样式内联。
- Rust `export_html_file` 增加可选 `html` 入参：前端渲染结果非空则直接原子写盘；缺失时回退原 Rust 简化导出（`export.rs` 保留并改注释说明是回退）。`exporter.ts` 注释同步。
- 仍有限制：若个别字体/资产 fetch 失败会保留原相对 URL（单点失败不拖垮整篇，但那份 HTML 对应字体不再完全自包含）；未在独立浏览器里逐项打开导出文件核对（尤其 KaTeX 字体、Mermaid SVG 在 file:// 的渲染）。

### P2-17 / P2-25
- P2-17 Linux 直出 PDF：复用 `stageDocumentHtml` 后 CSS/字体/本地图均已内联，较之前又补上字体；Linux 无 Chrome 回退与真实样张仍未实机验证。
- P2-25 拼写：`scheduleSpellSoon` 已在滚动 rAF 与每个新挂载块后触发，重算前先清旧标记；当前所有**可见/已挂载**块都会检查（不是只查首屏），未挂载块在滚入视口时再查；不再有 20k/20000 截断。没有做整篇后台一次性预查（虚拟化下无必要）。

## 仍然保留的未完成/未实测（不新增功能）

- **P3-02**：DOM/浏览器级 E2E（任务勾选、全选、滚动、真实键盘）与数据根全量注入重构仍未做；现有覆盖为纯函数/Rust 临时目录/源码守卫。
- **P3-06/05/07/11**：旧阅读值回显、写作视图按钮、命令面板新命令、减弱动效仍以单测/守卫为主，未逐项真机键盘/读屏/系统动效确认。
- **P3-12**：五类 alert 浅底与高亮配色仍保留字面量（被 P2-23/测试断言），既有 clippy 历史 lint（约 27 条）仍非阻断；`-D warnings` 只阻断 rustc 告警。
- **P2-13/17**：Windows NSIS 与 Linux PDF 未在本机实机；远端 CI 本轮未等结果。
