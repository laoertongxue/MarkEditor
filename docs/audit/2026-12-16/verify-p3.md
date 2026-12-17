# P3 收尾修复与验证记录（2026-12-17 上午）

基线：`main` @ `e967314`。范围：`docs/问题清单.md` 的 **P3 全部 12 条**（小打磨 / 文档与代码卫生 / 待验证建议）。
结果：**10 条完成 + 2 条带明示限制**（P3-02 DOM 级浏览器 E2E 未引入；P3-12 仍保留少量配色字面量）；未引入新依赖。
验证：`npm test` **18 个脚本全过**；`npx tsc --noEmit`、`npm run build` 通过；`cargo test --lib` **245 passed**；`cargo rustc --lib -- -D warnings` 零告警通过；`cargo check --lib` 0 warning。
截图：`verify/p3-normal.jpg`（清理后主界面：通栏 dock、无中心空槽竖线、面包屑只到文件夹）、`verify/p3-settings.jpg`；`docs/screenshot.png` 同步为 P3 主界面。

## 逐条

| 编号 | 做法 | 验证 |
|---|---|---|
| **P3-01** 后端残留/告警/死代码 | `Settings` 删除 `theme`/`code_theme` 字段及白名单清洗/测试（旧 settings.json 未知字段被 serde 忽略，保存后不再写回空串）；删未用 `export_html` 命令（保留模块函数）、`draft_key_for_path` SHA-256 双份草稿键；`history.rs` 的 `MAX_VERSIONS`/`snapshot_in` 改 `#[cfg(test)]`；`lib.rs` 新增 poison 安全 `lock<T>` 替换全部 AppState `.lock().unwrap()`（测试主动毒化三把锁仍可用）；前端删除未用 `ZEN_KEY`。CI 测试 job 新增 `cargo rustc --lib -- -D warnings` 阻断编译告警；既有 clippy lint 不阻断（仍约 27 条历史 lint，未清）。 | Rust 245 passed（239→+6）；settings 旧字段忽略测试、锁中毒测试、drafts 文件名安全测试；`p3-cleanup` 静态守卫；本地 `-D warnings` 通过 |
| **P3-02** 测试缺口 | 累计 P1/P2/P3 已覆盖 9 类中的：表格（`p2-editor` + Rust docx 4 测）、估算/标定（`estimate`/`p2-estimate`）、拼写/标签（`p2-markup`/`p2-tags`）、重命名/迁移（history/notes/s3 Rust 测 + `p2-flows`）、回收站同毫秒（trash Rust 测）、源码上下文/快捷键/草稿键（`editor-context`/`draft-key`/`shell-flow`/`p1-*`/`p2-*` 守卫）。**未做**：真实应用数据根全量可注入重构、DOM/浏览器级（jsdom/WebKit）虚拟滚动/任务勾选/全选/快捷键 E2E。 | 见各测试脚本；限制如实保留 |
| **P3-03** 文档过期/矛盾 | README：版本记录加「历史记录」框并声明多主题/代码主题/自定义 CSS 已移除；v0.3.0 段标（历史）+「自定义 CSS（已移除）」；标签/回收站/HTML/PDF/快捷键/更新说明与现行实现一致；`docs/调整方案.md` 顶部加「历史文档（v0.2.5），勿按此验收」；快捷键表改由 `baseCommands` 同源生成（含段落/视图/导出/打印，不再手写 8 条）。 | `p3-cleanup` 文档断言 + 人工核对 |
| **P3-04** Word 无外框表格 | `docx.rs::split_cells` 支持可选首尾 `|` 并 trim（`a | b | c` 3 列等）；新增切分/判定/有无外框导出/无外框后段落测试。 | Rust 245 含 4 个 docx 测试 |
| **P3-05** 写作视图说明与选中态 | 文案改「状态栏右侧常驻；禅会收起书架、顶栏、大纲与状态栏」；设置页三按钮加 `paintEditorModes()` 同步 `.on` + `aria-pressed`（`getEditorModes` 实时读 focus/typewriter/zen），点后即时反馈；CSS `.quick-export button.on` 强调色。 | `p3-cleanup` 守卫；未真机点按截取选中态 |
| **P3-06** 旧版阅读值回显 | `paintReading` 用 `syncReadingSelect`：行距/段距/版心/字体不在预设时动态插入「当前 1.7 / 当前段距 36 / 当前 777px / 当前字体」并选中，不再假装成 1.8/18/680；切换预设后旧动态项移除。 | `p3-cleanup` 守卫；注入了旧值启动但键盘导航未成功打开外观页截图，**仅代码/守卫验证** |
| **P3-07** 命令/菜单/入口一致 | `baseCommands`：`mode`→`sidebar`；段落命令由 `BLOCK_COMMANDS` 映射入面板；补 `print`/`export-docx`/`pick-notes-root`/`shortcuts`/`about`/`reading-settings`/`app-settings`；Rust `MENU` sidebar 加 `CmdOrCtrl+Shift+M`；`?ui=themes` 改 `?ui=appearance`；删除隐藏旧 `#toolbar` 及 `btn-*`/`srcmode-btn`/`setdefault-btn` 接线。 | `p3-cleanup` 守卫；未打开命令面板逐项实点 |
| **P3-08** 状态栏空槽竖线 | `.status-center:has(#status-perf:empty) { border:0; padding:0 }`（有内容/诊断时仍保留）。 | 真机截图 `p3-normal.jpg` 确认无两条竖线 |
| **P3-09** Dock 形态 | `#shelf-dock` 拉成 `calc(100% - 32px)` 通栏、`space-around` 等距，按钮 36px；选中态改 `--accent-soft` 底 + `inset 0 0 0 1px --accent` 内边；不新增无功能图标、不把设置齿轮移出导航（搜索头部重复入口已在 P2-41 删除）。 | 真机截图 `p3-normal.jpg` 确认 |
| **P3-10** 面包屑 | 新增 `formatCrumb(docPath, notesRoot)`：库内只显示祖先文件夹（根目录笔记显示库名），不再拼当前标题；库外显示所在目录并把 `/Users/<name>`、`/home/<name>`、`C:\Users\<name>` 缩写成 `~`，完整路径仍在 title。 | `shell-flow` 6 个断言 + 真机截图显示「工作 · 产品与设计 / 墨 发布计划」 |
| **P3-11** 减弱动效 | 末尾 `@media (prefers-reduced-motion: reduce)`：全局动画/过渡压到 0.01ms、迭代 1、滚动即跳；`.md-caret` 关闭闪烁保持静态细条、`.tree-chev` 不做过渡。 | `p3-cleanup` 守卫；未切换系统设置实测 |
| **P3-12** CSS 主题/硬编码清理 | 删除未用 theme/code-theme/code-theme-card/menu-code-themes/theme-cards-named 整段、全部 `[data-theme]` 深色规则、旧 820/560 死断点、旧 alert 三处叠加（保留 P2-23 末尾五类浅底）、旧 alert GitHub 蓝/紫/红与旧黄 mark；重复的 `#topbar`/`#docbar`/`.tab`/`.menu`/`.menu button`/`#outline-panel`/`#welcome`/`#statusbar`/`.outline-row.cur` 归并为单一定义；新增语义 token（`--fg-icon-muted`/`--mark-bg`/`--control-border`/`--cell-outline`/`--ok`/`--err`/`--danger-muted`/`--accent-alt`/`--shadow-dock`/`--shadow-menu`），旧 fallback 色清掉；修过一次删除留下的多余 `@media` 括号（已用括号深度=0 与真机截图复核）。 | `p3-cleanup` 守卫 + 真机 `p3-normal.jpg` 布局回归；代价：仍保留 hl 配色 token、五类 alert 浅底字面量（P2-23 规则被测试断言）与 `#000/#fff/#1f2328` 打印色 |

## 风险 / 未实测

- **P3-02**：没有新增 DOM/浏览器级自动化（无 jsdom/WebKit 测试依赖）；现有覆盖是纯函数、Rust 临时目录/状态测试与源码守卫。数据根的全量注入重构未做。
- **P3-01**：clippy 仍有既有历史 lint（约 27），CI 只阻断 `cargo rustc --lib -- -D warnings`，clippy 保持非阻断；`export_html` 模块函数保留（仍被 `doc_html`/测试引用）。
- **P3-04**：`\|` 转义表格单元格仍按旧切分规则（与前端 `rowCellRanges` 一致），未新增转义支持；Windows Word 打开未在本机验证。
- **P3-06/05/07/11**：只有静态守卫或源码路径验证，未完成真机键盘/读屏/系统减弱动效逐项走查；`p3-settings.jpg` 只验证设置页整体未回归。
- **P3-12**：样式清理后的主界面/设置页真机核对通过；未对所有旧面板（历史/回收站/S3/命令面板等）逐一亮相截图。
- 本轮 CI（零告警新步骤、Windows）刚推未等结果。
