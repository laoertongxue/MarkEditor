# P1 修复与「未实测/待真机复核清单」复核记录（2026-12-16 晚）

基线：`main` @ `77b01bf`（问题清单提交）+ 本轮工作区改动。
范围：严格按 `docs/问题清单.md`「最优先修复批次」修完 **P1 23 条**；P2/P3 未动（仅验证时观察到的仍保留）。
测试：`npm test` 10 个脚本全过、`npx tsc --noEmit` 通过、`npm run build` 通过、`cargo test --lib` **212 passed**（原 197 + 新增 15）。真实窗口截图在 [`verify/`](verify/)。

## 一、P1 修复对照

| 编号 | 来源 | 修复要点 | 回归测试 | 复核方式 |
|---|---|---|---|---|
| P1-01 | DP-01=SF-08 | `utf8_prefix` 取字符边界截断 256KiB；反链扫描不再 panic | notes.rs 2 个测试（超长中文反链） | Rust 单测 |
| P1-02 | DP-02 | 回收站目录原子分配唯一 ID（`create_dir` 顺延 `-2/-3…`）；meta 失败回滚/保留说明；恢复重名毫秒+避让 | trash.rs 5 个测试（同毫秒中文名、回滚、恢复重名） | Rust 单测 |
| P1-03 | DP-03 | 新增 `save-cadence.ts`：草稿 10s / 自动保存每 N 秒从首次变脏周期触发，不因按键重置；组字延后 500ms | `web/test/save-cadence.test.ts` + 真机连续输入 | 单测 + 真机 E2E（见下） |
| P1-04 | DP-04 | `safe_remote_rel` 只允许普通相对路径组件；下载/建目录 canonicalize 校验 root 内；非法 key 记错误跳过 | s3_sync.rs 1 个测试（`/abs`、`..\\`、`C:/`、`//`） | Rust 单测 |
| P1-05 | DP-05 | Word `resolve_image` canonicalize + 必须位于 doc_dir 内 + 仅 png/jpg/jpeg；拒绝对路径/`..`/符号链接逃逸 | docx.rs 1 个测试（目录内外、绝对路径、符号链接、http） | Rust 单测（脚本复现基线） |
| P1-06 | ED-09+SF-17+DP-15 | `draft-key.ts`；Tab `draftKeyOverride`；恢复复用空未命名标签并沿用原 key；另存为/丢弃/关窗清理旧 key；欢迎页显示全部草稿+丢弃按钮；Rust 去掉 `truncate(5)` | `draft-key.test.ts` + `p1-editor-guards` + drafts.rs 列表测试 | 单测 + 静态守卫；未做崩溃恢复全链路 E2E |
| P1-07 | SF-01 | `saveSettings` 用 stage 的 `notes_root`（`prepareSettingsForSave` 只继承 recent）；Rust `pick_notes_root` 不再落盘；main `pickNotesRoot` 自己保存并刷新 | `shell-flow.test.ts` + `p1-ui-guards` | 单测/静态守卫；macOS 文件夹对话框未自动化点击 |
| P1-08 | SF-02=UI-02 | 设置右上按钮改「关闭」，title「放弃本次修改并关闭 (Esc)」，`aria-label`；页脚「完成」仍保存 | `p1-ui-guards` + 真机截图 | **真机截图**（`settings-close.jpg`） |
| P1-09 | SF-03+SF-04 | `resolveStartupSource`；冷启动 recent[0] 走 `claim_recent`；sessionStorage 在 recent 中补授权；欢迎页最近项走 `openRecentDocument`；失败不再删 recent | `shell-flow.test.ts` + `p1-editor-guards` | **真机无参数冷启动**（`restart-restore.jpg`，打开上次文档）；欢迎页按钮未点按实测（同函数） |
| P1-10 | SF-05+SF-06+SF-09 | `refreshLibrary` 请求代次；`gotoTab`/另存为/删除后刷新；`saveSettings`/`pickNotesRoot` 后刷新 + 双链；错误清空旧树 | `p1-editor-guards` | 静态守卫；启动/单文档打开真机；未多目录切换 E2E |
| P1-11 | ED-01~04 | 估计器用运行时 `EstimateMetrics`（computed `--md-line-h`/`--md-gap`/固定 code 行高）；固定标题/代码/引用/表格不再随字号缩放；H4/任务/首块 H1 修正；ResizeObserver 监听 `#scroller` 宽度变化触发 `relayout`；根 `--md-gap` 统一 18 | `estimate.test.ts`（行距/段距/字号/分栏场景数值） | 单测；未在真机把行距调至 2.4 的长文实测滚动条 |
| P1-12 | ED-05 | 任务列表 CSS 重写：`li` 不再 flex；复选框绝对定位；`ul:has(> li > input)` 只清真正任务列表圆点；嵌套任务/普通列表子任务正常；挪出重复第二套样式 | `task-css.test.ts`（静态守卫） | **真机截图**（嵌套任务与普通列表子任务，`normal-after.jpg`） |
| P1-13 | ED-06 | `selectAll()` 开头 `clearSpan()`，结束时 `applyFocusMark()` | `p1-editor-guards` | 静态守卫；未真机做跨块选区后⌘A 输入验证 |
| P1-14 | ED-07 | `applyListEnter` 要求当前 `blockMeta.kind === KIND.LIST` | `p1-editor-guards` | 静态守卫；未真机代码块内 Enter 实测 |
| P1-15 | ED-08 | `activateBlock` 末尾 `scheduleMathBar()`；`showMathBar` 移除/插入 `.math-edit` 后 `remeasure`；blur 校验标签 | `p1-editor-guards` | **真机点击公式**（`formula-edit-remeasured.jpg`：编辑框弹出，滚动后下一段不重叠） |
| P1-16 | ED-11 | DOM keydown 与 `runCmd` 双守卫：`textEntryFocused` / `modalLayerOpen`；输入框内原生菜单 undo/redo/select-all 转发给控件，关闭/新建/打开/查找/禅被挡 | `p1-editor-guards` | 静态守卫；真机验证 Cmd+, 开设置、Esc 关闭、Cmd+N、Cmd+Shift+Enter/Esc 禅正常；输入框内组合键未逐键真机验证（macOS 菜单优先级仍建议真机再扫） |
| P1-17 | ED-25 | `applyFocusMark` 在 activeBlock<0 时回退视口块；onMount 同样回退；`gotoTab` 收尾调用；全选清旧 focus | `p1-editor-guards` | **真机持久化 focusMode 启动**（`focus-restore.jpg`：首块亮其余暗，专注 chip 激活） |
| P1-18 | ED-12 | `bannerHost/insertBanner` 把提示条插到 `#mainpane` 的 `#docbar` 后；不再 prepend 进横向 `#workarea` | `p1-editor-guards` | **真机首启 auto=0**（`autosave-banner-top.jpg`：横幅在正文上方通栏，不挤左列） |
| P1-19 | UI-01 | `renderTabs`：wrapper `.tab` + 真实 `<button class=tab-main role=tab aria-selected tabindex>`；←→/Home/End 切标签、Enter/Space 选择、Delete 关闭；关闭为独立 button `aria-label`；重绘后焦点回当前标签 | `p1-ui-guards` | **真机**：Cmd+N 多标签 + 点击当前标签 + ← 后焦点环/选中胶囊移到上一个标签（`tabs-keyboard-left.jpg`）；`role=tab` 真机读屏未测 |
| P1-20 | UI-03 | `--fg-faint` → `#6b7176`（约 4.8:1）；树笔记图标 `#7a8187`；`brand-ver` 11px token 对（accent on accent-soft） | `p1-ui-guards` | token 计算 + 真机截图可读性 |
| P1-21 | UI-04 | `#tabs` 独立滚动、标签 `max-width:180px` + `.tab-name min-width:0` 省略；`+` 移到 `#tabs` 外固定右侧按钮；支持竖滚轮横向滚动 | `p1-ui-guards` | **真机多标签**：`+` 始终在右上（`normal-after.jpg`、`tabs-keyboard-left.jpg`）；超长标题省略仅 CSS/检查 |
| P1-22 | UI-05 | `<=1100px` 大纲 200px；`<=900px` 隐藏停靠大纲、sidebar 最大 236px、隐藏 splitter、隐藏状态栏空槽、欢迎页可滚 | `p1-ui-guards` | **真机 780×560**（`narrow-780.jpg`：三栏不再挤成窄条，正文可读、`+`/标签/面包屑正常） |
| P1-23 | DP-14 | 分页 PNG 写前预检 `-2/-3…` 冲突，任一已存在整体报错不写；中途失败清理本次后续页并说明 | lib.rs 4 个测试（命名/冲突/成功/中途失败清理） | Rust 单测；未真机走保存对话框导出多页 |

## 二、文末「未实测/待真机复核清单」逐项复核

| 清单项 | 本轮结果 | 证据 / 说明 |
|---|---|---|
| **SF-03/SF-04** 冷启动/欢迎页最近 | ✅ 修复；启动已实测；欢迎页按钮未点按 | 无参数冷启动成功打开上次文档 → `restart-restore.jpg`；`resolveStartupSource`/`claim_recent`/`openRecentDocument` 单测+守卫；欢迎页按钮复用同一函数，未做欢迎页点击（sessionStorage 跨启动保留，未强制进入欢迎态） |
| **DP-02** 回收站同毫秒碰撞 | ✅ 修复；单测通过 | trash.rs 5 个测试；真实 HOME 未动（测试用 temp root 注入） |
| **P1-03** 连续打字不写草稿 | ✅ 修复；真机 E2E 通过 | HOME 隔离、autosave=0；连续 26 次键入（每 0.42s 一次）；第 11 次（~5.5s）时 drafts 目录空，第 22 次（~11s）时仍尚未停笔已生成 `pc8f56e2c.json/.md`（574 字节）；日志保存在 `/tmp/verify-p1` 会话输出 |
| **ED-05** 嵌套任务 flex 变形 | ✅ 修复；真机通过 | `normal-after.jpg`：父/子任务分层缩进、普通列表保留圆点、其任务子项无圆点且另起一行 |
| **ED-12** 草稿/自动保存横幅错列 | ✅ 修复；真机通过 | `autosave-banner-top.jpg`：autosave=0 首启横幅位于面包屑下方通栏，不成为左列 |
| **ED-17** 导出舞台首块 H1 / 任务 flex | ⏳ 未修（P2-18），仍保留 | 本轮 P1 范围不含导出舞台；需后续 P2 修 `data-index`/统一导出 CSS |
| **ED-08** 公式点击编辑/压块 | ✅ 修复；真机通过 | `formula-edit-remeasured.jpg`：点击公式出现编辑框；滚动后下方段落紧跟编辑框不重叠 |
| **ED-20 / saveTab dirty 竞态** | ⏳ 未修（P2-26），仍待真机压测 | P2 阶段处理；本轮未改关闭/保存竞态 |
| **UI-04** 多标签/长标题 | ✅ 主要修复；真机部分通过 | 多标签 + `+` 固定右上、键盘 ← 切换实测；长标题省略由 `max-width` CSS 保证，未用超长文件名真机量测 |
| **UI-05** 760 窄窗 | ✅ 修复；真机 780×560 通过 | `narrow-780.jpg`；760×480 最低尺寸未逐像素测（它收紧为同一断点，sidebar=min(var,236)、outline 隐藏） |
| **UI-13** 欢迎页 z-index / 短窗裁切 | ⏳ 未修（P2-43），仍保留 | 本轮未改欢迎页层级/滚动；未做欢迎页短窗截图 |
| **UI-14** 原生标题栏重「墨」/本地化 | ⏳ 未修（P2-44），仍存在 | 真机截图仍可见原生标题「墨」与书架品牌重复；titleBarStyle/本地化留 P2 |
| **UI-17** 设置页 dialog 语义/焦点圈禁 | ⏳ 未修（P2-45），仍保留 | 本轮只改右上按钮语义；role=dialog/inert 留 P2 |
| **UI-21** 减弱动效 | ⏳ 未修（P3-11），仍保留 | 本轮未加 prefers-reduced-motion |
| **DP-10 / DP-13** PDF 纸张边距 / Linux 直出 | ⏳ 未修（P2-14/17），仍待真机/样张 | 本轮未导出 PDF；建议 P2 回归时做 macOS/Windows/Linux 样张 |
| **ED-11 / P1-16** 输入框组合键被抢 | 🟡 已修 DOM+菜单守卫；部分真机 | Cmd+,、Esc、Cmd+N、Cmd+Shift+Enter 实测正常；未在设置/重命名输入框内逐键验证 ⌘A/⌘Z/⌘W（原生菜单优先权仍需真机扫一遍，已在报告标「待复核」） |
| **SF-07** 无库/库外稿星标标签失败 | ⏳ 未修（P2-29），仍保留 | 本轮 P1 范围不含；仍按报告 P2-29 处理 |
| **ED-10 / UI-06 / UI-09 / P2-46** 键盘勾选、常驻把手、状态栏按钮尺寸、书架树键盘 | ⏳ 未修（P2-19/36/39/46），仍保留 | 真机截图仍可见块/列表把手、状态栏 3 个小 chip；属 P2 阶段 |
| **P1-07** 选笔记库保存/取消 | 🟡 代码+单测已改；未自动化文件夹对话框 | saveSettings 不再覆盖 staged notes_root（单测/守卫）；Rust picker 不落盘；真机文件夹选择/取消流程未用 GUI 自动化点按；建议 P2 回归时人工点一次 |
| **P1-06** 草稿恢复全链路 | 🟡 单测/守卫通过；未崩溃恢复 E2E | `draft-key.test.ts`、`p1-editor-guards`；未实际制造崩溃草稿并重启点「恢复」验证多草稿键 |
| **P1-13/14** 全选跨块/代码块内 Enter | 🟡 静态守卫通过；未逐键真机 | 逻辑锁定在 `p1-editor-guards`；建议真机按一次跨块选区→⌘A→输入，及代码块内 `- item` Enter |

## 三、测试命令与结果（本轮末）

```
npm test        # 10 个脚本全过：virtual-fold / inline-format / phase / save-cadence / draft-key / shell-flow / estimate / task-css / p1-editor-guards / p1-ui-guards
npx tsc --noEmit
npm run build   # ✓ built
cargo test --manifest-path src-tauri/Cargo.toml --lib   # 212 passed; 0 failed
```

新增测试：
- Rust +15：notes 2、trash 5、s3_sync 1、docx 1、drafts 1、lib(png pages) 4、history 等原有无改动；具体名称见 `cargo test -- --list` / 各模块 `#[cfg(test)]`。
- Web +7 个脚本：`save-cadence.test.ts`、`draft-key.test.ts`、`shell-flow.test.ts`（行为断言，先红后绿）；`estimate.test.ts`、`task-css.test.ts`、`p1-editor-guards.test.ts`、`p1-ui-guards.test.ts`（行为/静态接线守卫）。

## 四、未解决与风险

- 本轮只修 P1；**P2 46 条 / P3 12 条仍未动**（包括上表标 ⏳ 的 UI-13/14/17/21、ED-17/20、DP-10/13、SF-07、ED-10/UI-06/UI-09/P2-46 等）。
- 未做真实 S3/系统钥匙串/安装包构建/导出 PDF 样张；`rust-safety` 报告提到真实 HOME 回收站往返、Tauri 保存对话框、Windows/macOS 原生菜单优先级仍需真机补验。
- 部分 P1 为「单测/静态守卫 + 静态代码确认」而非完整 GUI 流程：P1-06 恢复链路、P1-07 文件夹选择、P1-10 多目录切换、P1-11 改行距后长文滚动、P1-13/14 键击、P1-16 输入框内原生菜单；建议 P2 回归时逐项真机点一次。
- 工作区还包含 `docs/audit/2026-12-16/` 审查原文与 `docs/问题清单.md`（已由 `77b01bf` 提交）；本轮修复提交紧随其后。
