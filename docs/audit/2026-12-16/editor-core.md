# MarkEditor 正文编辑与虚拟化审查（editor-core）

- 基线：`main` @ `737c508`（只读审查；未修改仓库任何文件，未 commit/push，未启动 GUI/网络）。
- 范围：`virtual.ts`、`style.css` 正文/任务列表/导出 CSS、`main.ts` 编辑/输入/查找/标签/模式/剪贴板、`paragraph.ts`、`list-enter.ts`、`markup-edit.ts`、`inline-format.ts`、`caret.ts`、`paste-html.ts`、`proxy.ts`、`ime.ts`、`exporter.ts`、`primary/comrak` 任务列表输出、Rust `doc/edit.rs` 行尾规范化；纯逻辑脚本 + 计算值对账，不依赖桌面窗口。

## 已运行测试 / 脚本（均通过）

| 命令 | 结果 |
|---|---|
| `npm test` | 通过：虚拟滚动延迟平移 66764 次操作与朴素模型一致；inline-format ok；phase ok（EXIT 0） |
| `npx tsc --noEmit` | 通过（EXIT 0） |
| `npx vite build --outDir /tmp/audit-editor/dist --emptyOutDir` | 通过，1.09s（输出在 /tmp，未写仓库） |
| `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 通过：197 passed, 0 failed |
| `/tmp/audit-editor/estimates.mjs` | 用真实 `estimateHeight` 计算各类块估算值，与 CSS 计算值对账（ED-01/02/04） |
| `/tmp/audit-editor/list-enter-probe.mjs` | 复现代码块内 `- item` / `1. foo` / `- [ ] foo` 被列表续写（ED-07） |
| `/tmp/audit-editor/table-probe2.mjs` | 复现无首尾竖线的 GFM 表格 `tableMerge` 丢列/丢字、`tableAddRow` 只加 1 列（ED-14） |
| `/tmp/audit-editor/menu-probe.mjs` | 复现代码块/行内代码内 `/p` 触发斜杠菜单、`[[` 触发双链补全（ED-13） |
| 读码 + 算术 | 公式编辑入口、全选残留 span、草稿 key、任务列表 CSS、输入框快捷键、alert 级联等 |

脚本/日志：`/tmp/audit-editor/{estimates,list-enter-probe,table-probe2,menu-probe}.mjs`、`/tmp/audit-editor/{npm-test,tsc,vite-build,cargo-test}.log`。

---

## P0

未发现达到 P0 的确认阻塞问题。崩溃草稿覆盖风险见 ED-09（可造成未保存草稿丢失，建议按 P1 优先修）。

## P1

### [ED-01] 估算器忽略「行距 / 段间距」阅读设置，改外观后长文滚动高度系统性错位
- 严重度：P1（明显 bug / 高影响）｜置信度：确认
- 证据：`web/src/virtual.ts:145-147` 把 `LINE_H=28.8`（16×1.8）、`GAP=18` 写死，`estimateBase`（162-192）全按这两个常量算。运行期 `applyReading()`（`web/src/main.ts:586-595`）却把 `--md-line-h` 设为 `var(--md-font-size) * r.lineHeight`、`--md-gap` 设为 `r.paraGap`；设置/浮层 `onChange`（`main.ts:4814-4845`）改行距(1.2–2.4)、段间距(0–48px) 只走 `applyReading → relayoutSoon → v.relayout()`，而 `relayout()`（`virtual.ts:655-681`）只重算 `scale=fs/16`，**从不读取** lineHeight/paraGap。
- 计算（`estimates.mjs` 实测）：默认估算器对「视觉 5 行」段落 = 167px（= round((5×28.8+18)×1.03125)）；默认实际 5×16.5×1.8+18=166.5px（吻合）。把行距调到 2.4、段间距调到 32px，实际 = 5×16.5×2.4+32=**230px**，估算仍是 **167px**，每段少 63px。300 段这样的文档少估 ≈**19,050px**。
- 影响：长文改行距/段间距后（README 明确支持在「外观」调这两项），滚动条总高、未挂载块排位、`scrollToBlock`（查找/大纲/脚注/反向链接跳转）全按旧高度；滚动到新区域时块挂载后实测变高→锚点补偿不断顶内容，可能跳动/滚动位置漂移；拖动阅读设置时滚动条长度与实际内容长期不一致。
- 最小修复：`calibrate()` 从 `getComputedStyle` 读 `--md-line-h`、`--md-gap`、`--md-code-line-h`、`--md-font-size` 得到实例值，`estimateBase` 用实例值（或把 lineHeight/paraGap 作为参数传入 `estimateHeight`）；`relayout()` 触发时同步更新。

### [ED-02] 估算器把「字号缩放」乘到固定 px 的标题/代码/引用/表格上；调大字号后估算爆炸
- 严重度：P1｜置信度：确认
- 证据：`virtual.ts:263-279` `this.scale = --md-font-size / 16`；`estimateHeight`（151-154）把 `estimateBase` 的**所有 kind** 整体乘 `scale`。但改版后 CSS 只有正文 p/列表/HTML 行内用 `--md-font-size`：`#content h1` 固定 34px、h2 26px、h3 19px（`style.css:5063-5066`），`#content pre` 固定 `--md-code-size:13.5px`、行高 1.72（`style.css:9-12,2084-2094`），`blockquote` 固定 16px/1.8（2112-2119），`table` 14.5px/1.7（2121-2127），alert 14.5px/1.7（2174-2194）；`--md-gap` 是 `applyReading` 写的固定 px（main.ts:590）。
- 计算（`estimates.mjs`，默认 16.5px→scale 1.03125；用户调 24px→scale 1.5）：
  - H2 实际 = 26×1.35+26+14 = **75.1px**；24px 时估算 = round(75.1×1.5)=**113px**（每个 H2 多估 37.9px）。H1 实际 68.2，估算 102（+33.8）；H3 实际 56.6，估算 85（+28.4）。（H4–H6 的 font-size 是 `var(--md-font-size)`，随字号变，不在这一条；默认下 H4 另有低估见 ED-04。）
  - 代码块实际行高 23.22px：20 行实际 = 20×23.22+15×2+22 = **516.4px**；24px 时估算 = round(516×1.5)=**774px**（多估 257.6px）；100 行多估约 1,290px。
  - 引用 3 行实际 112.4，估算 169（+56.6）；4 行表格实际 140.95，估算 213（+72）。
- 影响：正文字号 12–48px 都支持（`main.ts:538-544`）。调大字号后，长文里每个未测量标题/代码/引用/表格都严重偏大 → 滚动条远长于实际，滚到底留白/跳转偏移；调小则相反。问题随字号偏离 16.5 而放大（默认已有 +3% 固定偏差，见 ED-04）。
- 最小修复：`estimateBase` 用真实计算样式常量（h1 34/1.3+24、h2 26/1.35+40、h3 19/1.4+30、code 13.5/1.72+52、quote 16/1.8+26、table 14.5/1.7+padding、alert 14.5/1.7+padding）；只有正文字号相关项乘 `scale`，margin/padding/gap 不乘。

### [ED-03] 分栏 / 侧栏 / 大纲切换改变正文列宽后不重新标定 charsPerLine，分栏右栏仍按全宽估高
- 严重度：P1（分栏右栏明显错位）｜置信度：确认
- 证据：`virtual.ts:256-259` 只在 `window.resize` 调 `calibrate()`；`main.ts:850` 的 `ResizeObserver` 只调 `v.update()`。`setViewMode()`（`main.ts:3871-3911`）切 `split` 只加 `html[data-view='split']` + RAF 后 `v.update()`，没有 `relayout()`；退出分栏也无。新 CSS（`style.css:5089-5091`）把 `#srcmode` 与 `#scroller` 放成两半列宽：1400 窗口、书架 280 + 大纲 236 都开时，右栏正文列宽从约 776px 缩到约 442px；切书架/大纲同理改 `#mainpane` 宽（窄窗/大版心时）。
- 影响：`charsPerLine` 仍是全宽值（约 2 倍实际）。分栏后未挂载多行段落按「每行字符数≈2 倍实际」估算 → 估算行数≈实际一半，滚动条偏短；向下滚块挂载后高度约翻倍，锚点补偿持续把内容顶走；`scrollToBlock`/大纲/查找在分栏下先按错误估算位置跳。窗口不 resize 就永不自动纠正，直到切文档或拖窗口。
- 最小修复：ResizeObserver 记录上次 `clientWidth`，宽度变化（不是高度）时防抖调用 `v.relayout()`；`setViewMode('split')` 后一帧及退出分栏时各 `v.relayout()` 一次。已有 `relayout()` 已处理版心宽度变化，只差触发。

### [ED-04] 默认排版下估算常量仍多处对不上（H4 每块少 5.7px、任务项每项少约 8px、首块 H1 少 9.2px；CSS 的 gap 20 根本未生效）
- 严重度：P1（长文累计误差 / 改版回归）｜置信度：确认（数值来自 `estimateHeight` 实跑 + CSS 计算）
- 证据与计算（默认 `fontSize=16.5`、`lineHeight=1.8`、`paraGap=18`）：
  - **H4–H6**：`estimateBase` `KIND.H4` = `round(28.8)+18 = 47`，×1.03125 → **48px**；实际 CSS（`style.css:2063-2070`）= 16.5×1.8 + 14 + 10 = **53.7px** → 每块**少 5.7px**。长技术文档 100 个 H4 少 570px。
  - **任务列表**：`KIND.LIST` 估 `visual×29.7+18.56`；新 CSS `style.css:5109` 给每个 `li:has(> input)` 加 `margin: 8px 0`，每个任务项额外约 8px（相邻 8+8 折叠为 8；首项/末项与 ul 的 18px 折叠另计），估算完全没算。10 项任务列表约少 72px。
  - **首块 H1**：`style.css:5064` 首块 40px/1.28 + 4 + 24 = **79.2px**；估算 = round((34×1.3+22+2)×1.03125)=round(70.33)=**70px**，少 **9.2px**（首块挂载后会被实测纠正，但 `setBlocks` 的初始总高/首帧前定位偏）。
  - **`--md-gap: 20px` 是死样式**：`style.css:13` 改成了 20px，但每个文档打开都会 `applyReading(readingDefaults())`（`main.ts:566-595, 1133`），`readingDefaults().paraGap = 18`，行内 `--md-gap:18px` 覆盖根变量；运行期正文段间距实际是 **18px 而非 20px**。估算器硬编码 18 恰好与运行期一致、与 CSS 源码不一致；若按设计把默认改成 20，必须同步 `GAP` 与 `readingDefaults().paraGap`。
  - 默认下另有多项小偏差：H1 非首块 +1.8、H2 +1.9、H3 +1.4、20 行代码 +15.6（100 行 +72）、4 行表格 +5.05、5 行段落 +0.5。`virtual.ts:138-143` 要求「必须与 style.css 同名变量一致」，改版只改了 H1–H3/CODE 的公式，漏了 H4、GAP、任务列表项 margin。
- 影响：默认长文里 H4/任务列表是系统性单向低估；滚动条总高偏短、跳转偏移。任务列表越密集（清单/待办长文）累计越明显。
- 最小修复：`estimateBase` 的 H4 用 `--md-h4` 实际值（行高+24）；任务列表项按行数追加 `8+8`（或按行数 `lines` 乘 8）；首块 H1 按 79.2 或按 index===0 单独估；统一 `readingDefaults().paraGap`、`:root --md-gap`、`GAP` 为同一数值。

### [ED-05] 任务列表新 CSS 把 `li` 变成横向 flex：嵌套子列表/多段落被排到文字右侧；外层普通列表也被 `ul:has(input)` 去圆点
- 严重度：P1（改版回归，正文显示错误，PNG/PDF 导出同样中招）｜置信度：确认（选择器 + comrak 输出结构）
- 证据：
  - `style.css:5109` `#content li:has(> input[type='checkbox']) { display: flex; align-items: baseline; gap: 8px; margin: 8px 0; }`。comrak 1.1.0 任务项输出（registry `comrak-1.1.0/src/html.rs:1506-1537`）为 `<li ...><input type="checkbox" .../> 文本 [<ul>子列表</ul>|<p>第二段</p>]</li>`。`display:flex` 默认 row 且不换行 → 复选框、匿名文本、`<ul>`/`<p>` 全变成同一行 flex item。
  - 结果：`- [ ] 父任务` 下缩进 `  - [ ] 子任务` 时，子列表不再另起一行，而是挤在父任务文字右侧；宽松列表（loose list）里任务项的第二段同样横排。改版前 `li` 是普通 list-item，没有此问题。
  - `style.css:5108` `#content ul:has(input[type='checkbox']) { list-style:none; padding-left:0 }` 是**任意后代**匹配：普通无序列表里只要嵌了一个任务子列表，外层普通 ul 的圆点和左缩进也被清掉；普通列表项含字面 `<input type=checkbox>` 时同样去圆点。
  - 规则限定在 `#content` 下，而 PNG/PDF 导出台 `makeExportStage()` 就挂在 `#content` 内（`exporter.ts:57-68`、`main.ts:4591-4628,4722-4723`），所以导出的 PNG（及任何走 `#content` 打印样式的路径）里任务列表也会按坏掉的 flex 布局渲染。
- 影响：含嵌套任务列表（GTD/清单/大纲类长文常见）正文层级错乱；外层普通列表丢圆点；导出图片同步变形。
- 最小修复：不要让 `li` 成为横向 flex 容器。可 `li:has(> input) { list-style:none; margin: 8px 0; position: relative; padding-left: 23px }` + 复选框 `position:absolute; left:0; top:...`（或 `display:list-item` + `input { float:left }`），确保后续块级子元素留在正常流；选择器改为 `ul:has(> li > input[type='checkbox'])` 只匹配任务列表自身。

### [ED-06] 全选后残留跨块 `spanSel`：接着打字只替换旧的跨块选区，⌘C 也只复制旧选区
- 严重度：P1（编辑落到错误范围 / 违反全选替换承诺）｜置信度：确认（代码路径）
- 证据：`selectAll()`（`main.ts:5286-5312`）设置 `wholeDoc=true, activeBlock=-1`、proxy 选区为全文，但**没有 `clearSpan()`**，也不清 `spanSel`/overlay。`onKey()`（`main.ts:3381-3390`）在 `if (!mod)` 等之前先判断 `spanSel && 可打印键/Backspace/Delete/Enter` → `replaceSpan(text)`（3317-3336）：按旧 `spanSel` 的 `b0/r0..b1/r1` 替换，而不是全文。`gatherCopy()`（`main.ts:5756-5785`）同样先命中 `spanOrdered()` → `gatherSpan(ord)`（5787+），全选后 ⌘C/⌘Shift+C 复制的是旧跨块选区内容。
- 复现：鼠标跨块拖选（或 Shift+↓ 跨块）→ ⌘A → 直接输入一个字/Backspace：仅旧 span 被替换，全文其余部分保留；⌘C 得到旧 span。`selectAll` 也没清 `.md-sel` overlay，旧高亮仍覆盖在新全选状态上。可撤销，但用户会以为全选失效。
- 最小修复：`selectAll()` 开头 `clearSpan()`（并 `clearInlineReveal()`），再设置 wholeDoc/选区。

### [ED-07] 代码块/表格/HTML 块里 Enter 遇到 `- `、`1. ` 行会被「列表续写」改写源码
- 严重度：P1（代码/原样内容被悄悄改写）｜置信度：确认（已用 `tryListEnter` 实跑复现）
- 证据：`handleEnter()`（`main.ts:3433-3444`）非 Shift 先 `applyListEnter()` 再 `applyParagraphEnter()`；`applyListEnter()`（3447-3453）不检查当前块 `KIND`；对比 `applyParagraphEnter()` 有 `enterKeepsSoftNewline()`（3456-3466、3482）拦截 CODE/LIST/TABLE/HTML。`tryListEnter()`（`list-enter.ts:7,20-58`）只按行正则 `/^(\s*)([-*+]|\d+\.)(\s+)(?:(\[[ xX]\])\s+)?(.*)$/` 匹配。
- 实测（`list-enter-probe.mjs` 输出）：
  - 源 `` ```md\n- item\n``` ``，光标在 `- item` 行尾按 Enter → `tryListEnter` 返回 `` ```md\n- item\n- \n``` ``（代码块里插入 `- `）。
  - `1. foo` → `1. foo\n2. `；`- [ ] foo` → `- [ ] foo\n- [ ] `。
  - 普通列表/任务列表/有序列表本身的续写结果正确。
- 影响：编辑 Markdown 教程、YAML/脚本、任何以 `- ` 或 `1. ` 开头的代码示例时，每按一次 Enter 就在代码块里插入列表标记；输入连续时很隐蔽，撤销也打断心流。
- 最小修复：`handleEnter`/`applyListEnter` 先看 `blockMeta(curId, activeBlock)?.kind === KIND.LIST`（至少排除 CODE/TABLE/HTML），与 `enterKeepsSoftNewline()` 的排除集一致。

### [ED-08] 「公式点击就地编辑」实际只在编辑后弹出：点击公式块不触发；打开后不重量高度，与下一块重叠
- 严重度：P1（README 承诺功能失效 + 布局重叠）｜置信度：确认（代码路径）
- 证据：`scheduleMathBar()`/`showMathBar()`（`main.ts:2001-2028`）是唯一创建 `.math-edit` 的路径；`scheduleMathBar()` 全仓库只在 `applyEdit()` 末尾调用（`main.ts:3066`）。`activateBlock()`/`activateAt()`/`drawCaret()`/`renderMath()`（`render-math.ts` 无 click 监听）都没有调用它。因此点击一个 `$$…$$` / ```` ```math ```` 块只会激活光标，不会出现 `.math-edit` 源码编辑框；要先在块里敲一个字触发 `edit → applyEdit`，80ms 后编辑框才出现，且内容已含刚敲的字。
- 同时：`.math-edit` 是 `display:block; min-height:4.5em; margin-top:6px` 的**文档流内** textarea（`style.css:4879-4888`），`showMathBar` append 到 `.blk` 后没有 `v.remeasure(index)`（对比 `wireFrontMatter`/图片加载/重元素都调了 `remeasure`）。`.blk` 是绝对定位、`top` 来自虚拟偏移；块内多出 ≈70–100px 高的编辑框后，下一块的 `top` 不变 → 编辑框直接盖住下一块内容。移除 `.math-edit` 时（下一次 `showMathBar` 开头）也没有恢复高度。
- 影响：README「公式点击就地编辑」不可用；即使用菜单/斜杠把段落变公式，或编辑时弹出，编辑框也压住下方内容；`blur` 时 `mutateBlock(index, () => next)`（2023-2026）仍按旧 index，快速切块/滚动时可能改错块。
- 最小修复：`activateBlock()` 激活公式块后调用 `scheduleMathBar()`；`showMathBar` 插入/移除 `.math-edit` 后 `v.remeasure(activeBlock)`；`blur` 前校验 `activeBlock===index` 与块源码未变，或先 `await editTail`。

### [ED-09] 恢复未命名草稿不绑定原 key：多份草稿时互相覆盖/保存后草稿残留（草稿丢失风险）
- 严重度：P1（崩溃草稿数据丢失/重复）｜置信度：确认（代码路径；发生需重启后有多份未命名草稿）
- 证据：未命名草稿 key 是 `untitled-${t.id}`（`main.ts:1812-1822`），`t.id` 是本次页面会话自增的 `t1,t2…`。`openUntitledDraft(key)`（`main.ts:6357-6366`）只 `newDoc()` 拿新 tab、`applyDocumentText`、`restoredPending=true`，**既不记住原 key，也不删原草稿**；新 tab 的 id 从 `t1` 重新开始。`writeDrafts()`（1824-1839）按当前 `draftKey(t)` 写；`saveTab()`（1214）也只 `delete_draft(draftKey(t))`。
- 推演：上次会话有未命名草稿 `untitled-t1`（文档 A）和 `untitled-t2`（B）。重启后在欢迎页点 B（key=`untitled-t2`）→ 新 tab 为 `t1` → 10 秒后 `runIdle` 把 B 的内容写到 **`untitled-t1`**，覆盖 A 的草稿；另存为时删除 `untitled-t1`，而 `untitled-t2` 永远留着、下次启动又出现（重复/过期）。若先打开 A（key=t1）则暂时没事，但多草稿/多标签场景必现其中一个。
- 影响：README「崩溃草稿」「未保存草稿直接列在首屏」的核心承诺；用户恢复 B 时可能丢掉 A 的崩溃草稿。
- 最小修复：`Tab` 增加 `draftKey?`/`restoredFromDraft?: string`；`openUntitledDraft(key)` 把 key 传给新 tab（`draftKey(t)` 优先返回它），恢复后删除该 key（或保存/关闭时按它删）；至少先 `delete_draft(key)` 再建新草稿并立即写回同一 key。

## P2

### [ED-10] 任务列表勾选框只能鼠标 mousedown 改源码：键盘 Space 只改本地勾选态、不写回；只读态仍可点
- 严重度：P2（可达性 / 状态不一致）｜置信度：确认
- 证据：唯一入口是 `#content` 的 `mousedown`（`main.ts:2080-2085`）：`e.preventDefault()` 后 `toggleTask(t)` 改源码；没有 `change`/`keydown` 监听。`enableCheckboxes()`（`virtual.ts:198-202`）去掉了 comrak 的 `disabled`，所以 Tab 可聚焦 checkbox；按 Space 浏览器原生切换 `input.checked` 并触发 `change`，但源码不变，下一次 patch/重挂后勾选复原。`mousedown` 的 `preventDefault` 使鼠标点击也不会给 checkbox 焦点。只读模式（`main.ts:5683-5697`）下 `readOnly` 只在 `runInline`/`handleEnter` 等检查，`toggleTask` 不检查，checkbox 仍 `cursor:pointer` 并调 `edit`；Rust 拒绝后前端无提示。
- 另：新样式把点击目标缩到 15×15px（`style.css:5110,5115-5124`），点任务文字不能勾选；`appearance:none` 后没有 `:focus-visible` 样式（全文无对应规则），键盘焦点不可见；`li:has(> input:checked)` 只改文字颜色，无删除线（设计取舍）。
- 影响：键盘用户无法持久勾选任务；只读模式点复选框无响应/报错；触控目标过小。
- 最小修复：在 `change`（或 `keydown` Space）上按 `input.checked` 写 `[x]/[ ]`，把 `mousedown` 改成 `click` 或仅阻止失焦；`toggleTask` 开头 `if (readOnly) return`；加 `:focus-visible` outline；用 `<label>`/扩大可点区到 li。

### [ED-11] 全局 ⌘A / ⌘N / ⌘W / ⌘Shift+P 等没有避开应用内输入框与对话框
- 严重度：P2（输入框内快捷键被抢 / 误操作）｜置信度：确认（代码路径）
- 证据：`document.addEventListener('keydown', ...)`（`main.ts:2574-2711`）中 `k==='a'`（2624-2628）、`k==='n'`（2609-2613）、`k==='w'`（2614-2618）、`k==='p'&&shift`（2583-2587）、`k==='s'`（2592-2597）均无 `focusInForeignField()` / 对话框/设置可见判断；只有 ⌘C/⌘X/⌘V/⌘Shift+C/⌘/ 检查了 foreign field。`askText()`（`ui.ts:1934-1972`，重命名/图注输入框）、`askInApp()`（1973+）、设置面板输入、标签输入（`ui.ts:652-665`）都没有 `stopPropagation`（搜索框 ui.ts:184-194 有）。
- 复现：重命名/图注对话框按 ⌘A：文档级 handler `preventDefault()` → `selectAll()`，输入框里的文件名选不中；虽然焦点仍在 input（`selectAll` 不 focus proxy），但背后正文被切到 `wholeDoc` 全选状态，对话框一关再输入就可能替换全文。设置/标签输入框按 ⌘A 同样无效；按 ⌘W 直接关掉当前标签、⌘N 新建标签、⌘Shift+P 弹命令面板抢焦点，可能把正在填的对话框/设置置于后台。
- 影响：输入框基本编辑（全选）、设置/重命名时误触关闭标签或新建文档，打断输入并可能丢失未提交内容。
- 最小修复：文档级 handler 开头统一 `if (focusInForeignField() || settingsPanel.visible || document.querySelector('.modal-back')) { if (普通文本编辑键/⌘A) return; }`；至少对 `a/n/w/p` 加 `focusInForeignField()` 保护，并让所有 `input/textarea` 的 keydown 像搜索框一样 `stopPropagation`（保存/关闭等明确安全的键另行放行）。

### [ED-12] 自动保存询问条 / 草稿恢复条被 prepend 到 `#workarea`（横向 flex 容器）里，成为左列而不是顶部横幅
- 严重度：P2（首次启动/草稿恢复 UI 错位）｜置信度：确认（布局规则）
- 证据：`showDraftBanner()`（`main.ts:1864-1873`）与 `showAutosaveAsk()`（`main.ts:6707-6750`）都 `(document.getElementById('workarea') || document.body).prepend(bar)`；`#workarea` 是 `display:flex` 横向容器（`style.css:508-515`：sidebar / sidebar-split / mainpane）。`#draft-banner, #autosave-ask`（`style.css:4824-4838`）只有 `display:flex; gap; margin; padding`，无 `width:100%/flex-basis/position:fixed`。
- 影响：作为 `#workarea` 第一个 flex item，它和书架、正文并排成一列而非顶部横条；标题+说明+3 个按钮被挤在窄列，同时把书架和正文往右推。首次启动自动保存为关时会显示 `#autosave-ask`（`newDoc` 末尾 `offerAutosaveOnce()`，main.ts:1102；`showAutosaveAsk` 首次写入 localStorage），恢复草稿时有更新草稿就显示 `#draft-banner`（`maybeOfferDraft`），用户第一眼看到布局坏掉的界面。
- 最小修复：放进 `#mainpane` 内、`#docbar` 之上（`mainpane.prepend(bar)`，同时保持 `#mainpane` 的布局），或改成 `position:fixed` 顶部浮层；不要在 `#workarea` 直接 prepend。

### [ED-13] 斜杠菜单 / `[[` 双链补全在代码块、行内代码里也会触发并吞掉 Enter
- 严重度：P2（代码输入被补全改写）｜置信度：确认（`menu-probe.mjs` 实跑）
- 证据：`refreshSlashMenu()`（`main.ts:5573-5595`）和 `refreshWikilinkMenu()`（`main.ts:5484-5505`）只检查 `viewMode/readOnly/ime`，不检查当前块 `KIND` 或当前行是否在代码/数学上下文；`detectSlash`/`detectWikilink` 是纯文本正则（`slash-menu.ts:15-27`、`wikilink-menu.ts:19-38`）。`onKey` 在 `handleEnter` 之前调用 `handleSlashKey`/`handleWikilinkKey`（`main.ts:3396-3397`），菜单开着时 Enter 被补全消费。
- 实测：`detectSlash('```sh\n/p', …)` → `{start:6,query:'p'}`，`filterSlashItems` 返回 `['p']`；在代码块里行首打 `/p` 再按 Enter 会把 `/p` 替换成 `rewrite('p',[''])`=''（删掉代码行），`/h1` 则插入 `#  `。`detectWikilink('```ts\narr[[0', …)` → `{start:9,query:'0'}`；在代码里写 `arr[[0` 按 Enter 会插入 `[[未命名]]` 之类双链；行内代码 `` `arr[[0` `` 同样命中。
- 影响：代码块/行内代码中的数组索引、路径、斜杠命令示例在按 Enter 时被补全/改写，和 ED-07 同类但触发面更广（含行内代码和数学块）。
- 最小修复：`refreshSlashMenu`/`refreshWikilinkMenu` 先查 `blockMeta(curId, activeBlock)?.kind`，CODE/HTML/MATH（以及源码模式）不触发；`detectWikilink` 最好跳过反引号包裹的区间。

### [ED-14] 省略首尾竖线的 GFM 表格：合并单元格丢字/丢列，右键「下方加一行」只加 1 列
- 严重度：P2（合法 Markdown 表格操作破坏内容）｜置信度：确认（`table-probe2.mjs` 实跑）
- 证据：`tableMerge()`（`markup-edit.ts:188-226`）用 `line.split('|').slice(1,-1)` 取单元格，默认每行有首尾 `|`；无首尾竖线的合法 GFM 表 `a | b | c` 会被切掉首尾两列。`tableAddRow()`（`markup-edit.ts:42-47`）用 `header.split('|').length - 2` 推列数，无首尾竖线时 `3-2=1`，只加 `|  |` 一列。
- 实测输入 `a | b | c\n--- | --- | ---\n1 | 2 | 3\n4 | 5 | 6`：`isTable` true；`tableAddRow` 追加 `|  |`（应为 3 列 `|  |  |  |`）；`tableMerge(...,0,0,0,1)` 输出 `<tr><td colspan="2">b</td></tr>` 且数据行 `<tr><td>2</td><td></td></tr>`（丢弃 `a`、`c` 和两行 `1/4`、`3/6`，合并后的表格列数/内容全错）。有首尾竖线的表正常。
- 影响：常见的手写 GFM 表格（可省略首尾 `|`）一旦框选合并，表格内容丢失（可撤销）；加行生成窄行把表破坏。
- 最小修复：`tableMerge`/`tableAddRow` 复用 `tableCells()` 或先剥离首尾可选 `|` 再统一 trim/split；`tableMerge` 的 `data` 用与 `tableCells` 相同的行解析（兼容无外框与对齐行）。

### [ED-15] 定位器 `recalibrate()` 被注释成死代码；中/英文长文的折行估算只靠一个混排样例，误差大且永不自我校正
- 严重度：P2（长文滚动条/锚点准确度）｜置信度：确认（代码 + 计算）
- 证据：`calibrate()`（`virtual.ts:263-279`）用固定样例 `'中文abc，测试'` 的平均字宽算 `charsPerLine = colW / w`；`recalibrate(measured)`（501-533）原本用实测段落反推 cpl，但 `applyMeasured` 里的调用被注释（`virtual.ts:612-614`），全仓库无其他调用，`this.calibrated` 永远 false。`estimateBase` 用 `ceil(b.chars / charsPerLine)`（165）。
- 推导：16.5px 下中文每行约 744/16.5≈45 字；该样例 8 字符含 3 个拉丁+5 个全角，平均字宽约 13.7px → cpl≈54。纯中文 200 字一段实际约 5 行，估 `ceil(200/54)=4` 行（少 1 行 ≈29.7px）；纯英文 16.5px 每行约 90+ 字符，1000 字符一段实际约 11 行，按 cpl=54 估 19 行（多 8 行 ≈238px）。纯中文长文整体低估、英文长文整体高估。
- 影响：长文打开时状态栏「估算总高」/滚动条 thumb 偏差可达 10% 量级；每次滚动到未测区都靠锚点补偿；中英混排文档比单语更接近，但最常见的中文长文/英文长文都系统偏。代码里保留了完整的 `recalibrate` 设计却未启用。
- 最小修复：恢复首屏 `applyMeasured` 后靠近文首调用 `recalibrate`（按真实字体行高换算）；或块 meta 增加按字宽加权（CJK/全角/ASCII 分开计数）的「折行宽度」，前端按权重估行数。

### [ED-16] 新 CSS 覆盖掉五类 alert 的独立背景色；旧主题/旧字号规则残留，样式层叠失控
- 严重度：P2（视觉回归，影响所有 callout）｜置信度：确认（特异性/顺序）
- 证据：`style.css:2850-2858` 为 `.markdown-alert-note/tip/important/warning/caution` 各设不同浅色 `background`（`#f2f5f3`、`#f1f6f2`、`#f5f2fa`、`#faf5ea`、`#faf0ee`）；改版追加的 `style.css:5077` `#content .markdown-alert { background: var(--code-bg); }` 同为 `(1,1,0)` 优先级但位于文件末尾 → 按级联**覆盖所有类型的 background**（5078-5082 只重设了 border-left-color）。结果五类 callout 背景全部变成 `#f6f8fa`。
- 残留：`style.css:2041-2061` 的旧 `h1 32px`、`h2 21px`、`h3 18px`/旧 margin 被 5063-5066 覆盖成误导性死代码；`style.css:2882-2886` 等大量 `[data-theme='dark']` 在主题删除后不可达；任务列表两套重复规则（5108-5111 与 5114-5135）叠在一起；`main.ts:5400` `ZEN_KEY` 未使用（`zenMode = false` 常量初始化、不读 localStorage）；`virtual.ts:94` `calibrated` 永远 false 使 `calibratedCharsPerLine()`/`worstKind()` 诊断语义失真；`caret.ts:150` 注释仍写「Inkora」旧参考名。
- 影响：视觉上五类 alert 失去区分度（只有左边框颜色）；后续维护按旧规则算高度/排查颜色会再踩坑（ED-04 的遗漏与此直接相关）。
- 最小修复：把五类背景/边框统一迁移到最后一段（用新配色变量）并删旧规则；清理 `[data-theme]` 死规则、重复 checkbox 规则与未用常量/旧注释。

### [ED-17] 导出 PNG/PDF 舞台缺 `data-index='0'`，首块 H1 仍按 34px 渲染（编辑器是 40px）；任务列表导出套坏 flex
- 严重度：P2（导出与编辑器不一致）｜置信度：确认（PNG/PDF 舞台在 `#content` 内；PDF 直出 CSS 另见待交叉）
- 证据：`style.css:5064` 的 40px 规则要求 `#content .blk[data-index='0'] h1`；编辑器块由 `virtual.ts:445` 写 `el.dataset.index`，但 `makeExportStage()`（`exporter.ts:57-68`）生成的 `.blk` 只有 class、无 `data-index`。PNG 舞台 append 到 `#content`（`main.ts:4722-4723`），PDF 舞台也 append 到 `#content`（`main.ts:4627`），所以 PNG 导出里首块 H1 走 `#content h1` 34px，与编辑器 40px 不一致。`#content li:has(...)` 等规则同样作用于舞台块 → ED-05 的嵌套任务列表变形进入 PNG。
- 另：`exportPdfDirect()` 走 `pdfHtml(stage,…)`（`main.ts:4700-4708`），只把 `stage.innerHTML` 塞进极简 `<style>`（仅 body 字体/背景；无任何 `#content` 规则），所以 PDF 直出没有 40px/34px 标题、代码块背景、表格线、alert 色、任务列表布局；与 README「PDF 带当前配色、页眉和目录」不一致（页眉由 `.pdf-head` 内联进 body，目录由 `[[toc]]` 替换；样式仍缺）。打印（`printDocument`→Rust `doc_html`）是否带同套 CSS 见交叉确认。
- 最小修复：舞台块同样写 `data-index`（从 0 开始）或把首块规则同时匹配 `.md-export-stage > .blk:first-child h1`；PDF 直出把正文渲染所需 CSS（或 `#content` 对应规则）内联进 `pdfHtml`。

### [ED-18] 图片选中手柄/选中态是 `#content` 级常驻节点，块重挂/切标签后指向游离节点且不清理
- 严重度：P2（图片操作失效/错位，可能改到新文档同 index 的块）｜置信度：逻辑确认；视觉残留待真机复核
- 证据：`selectImage()`（`main.ts:6599-6638`）把 `#img-handle` append 到 `#content`（不是 `.blk` 内），`selectedImg` 为模块级引用；`virtual.ts` 的 `release`/`el.remove()`（281-286,393-399）、`patchBlocks`（864-902）、`refreshMounted`、`setBlocks` 都不会清 `selectedImg`，也不移除 `#img-handle`（全仓库无 remove 调用；只有下次点击图片才重算位置）。切标签 `gotoTab → setBlocks` 会移除旧块但不移除 `#content` 直接子节点 `#img-handle`。
- 推演：选中图片 → 滚动使该块卸载（或改其他块使其 patch/重挂，或切到另一篇文档）→ 手柄留在旧绝对坐标/新文档上；拖动时 `target=selectedImg` 是游离旧 `<img>`，`host=target.closest('.blk')` 是旧块（仍有旧 `dataset.index`），`mutateBlock(index, withImageWidth(...,url))` 会按该 index 改**当前**标签当前文档同 index 的块（若 URL 相同则成功改宽度；不同则 no-op）。旧 `.md-selected` 也随旧块移除，但 `#img-handle` 不消失。
- 影响：图片宽度调整可能失败/写错块；切标签后残留手柄；选中态与当前文档不一致。
- 最小修复：在 `setBlocks()`、`patchBlocks()`（块被替换时）、块卸载 `release()` 与 `gotoTab()` 时清 `selectedImg` 并移除/重定位 `#img-handle`；给 `#img-handle` 挂在对应 `.blk` 内或按 `img.isConnected` 自校验。

### [ED-19] 拼写检查只覆盖已挂载块且总长 20k 截断，标记挂在 overlay 绝对坐标：滚动后新块无标注、旧标记错位
- 严重度：P2（长文拼写功能不完整）｜置信度：确认（逻辑）
- 证据：`runIdle()`（`main.ts:2030-2038`）调用 `scheduleSpell()`；`spellPieces()`（1947-1968）只遍历 `content.querySelectorAll('.blk')`（当前已挂载块），超过 20,000 字符 `break`；`paintSpellRange`（1970-1995）把 `.spell-miss` 以 `overlay` 绝对坐标存在（`rect` 相对 `content`，不是相对某块）。`virtual.ts` 挂载/卸载/重排块时不重算拼写，`onMount` 也不调 `scheduleSpell()`。`applyEdit` 只 `scheduleIdle`（空闲才 spell），滚动不触发。
- 影响：长文只有拼写检查时那一屏内容有标注；滚到新区域（之前未挂载的块）没标注；若拼写后才滚动，重排/锚点修正会让 `.spell-miss` 位置漂移/盖到别的字上。README 宣称的拼写检查（macOS 系统拼写/中文错词）对长文实际覆盖不完整。
- 最小修复：按块元数据做全量拼写结果缓存（或至少挂载后按块异步 spell + 结果存块索引），标记挂块内坐标并在虚拟化重排时重画；20k 截断至少改为按视口/当前块分段而非停在前 20k 字符。

### [ED-20] 关闭窗口/标签时只看 `t.dirty`，不等 `editTail`；极快「打字后立刻关闭」可能丢最后几笔（待复核）
- 严重度：P2（数据丢失竞态，置信度待复核）｜置信度：待复核（需真机/压力复现）
- 证据：`onCloseRequested()`（`main.ts:1279-1297`）和 `closeTab()`（1170-1194）仅对 `t.dirty` 的标签询问/保存；`dirty` 在 `applyEdit()` 开头才置 true（`main.ts:2963-2969`，发生在 `invoke('edit')` 返回后）。输入事件先把 `commitInput` 放进 `enqueueTabEdit`（`main.ts:319-337`）异步 `invoke('edit')`。若在 IPC 返回前触发关窗（⌘Q/点关闭）或 ⌘W，`t.dirty` 还是 false → 跳过 `askSave`/`saveTab`（`saveTab` 本身会 `await editTail.get(t.id)`，但根本没被调用），窗口关闭，最后几笔只存在于未落盘的 Rust 会话/在途队列。
- 影响：大文档/慢机器上窗口约几毫秒到几十毫秒；普通打字后立刻 ⌘W/⌘Q 时可能丢最后 1–N 个字符。未保存的新文档（无 path）更直接丢。`beforeunload` 无兜底。
- 最小修复：`onCloseRequested`/`closeTab` 先 `await Promise.all([...tabs].map(t => editTail.get(t.id)))`，再按 `dirty` 处理；`dirty` 在入队输入时即置 true（或维护 `pendingEdits` 集合）；关窗路径等 `editTail` 完成前不调用 `close_main_window`。

### [ED-21] 文档级 `document.fonts.ready` / 400ms / `load` 多次 `v.relayout()`；每次重置全部 measured，首屏后长文重复 O(n) 估算与样式写
- 严重度：P2（性能/闪烁，长文打开抖动）｜置信度：待复核（需真机计时）
- 证据：`main()` 在首屏后连续注册：`document.fonts.ready.then(() => { v.relayout(); ... })`（`main.ts:871-874`）、`setTimeout(...,400)`（875-878）、`window.load`（879-883），且 `openDoc → gotoTab → applyReading → relayoutSoon(80)`（594,1554-1561）也会在 80ms 后触发一次 `v.relayout()`；`main()` 自身在初始化末尾又 `v.relayout()`（925）。`relayout()`（`virtual.ts:655-681`）每次都 `meta.map(estimateHeight)` + `measured=meta.map(false)` + `recompute()`（O(n) 全表重写，44k 块约 350KB 分配），再 `update()`；已挂载块才重新量。对 4.4 万块文档首屏 1 秒内可能 4–5 次全表重算；`relayoutSoon` 还叠加 `v.remeasure()` + `v.update()`（1554-1560）。
- 影响：长文打开时重复估算/重置已测高度，可能引起滚动条/内容在首屏 0–500ms 内多次重排（即使 `measured` 只保留已挂载块，滚动位置/高度提示也跳）；CPU 峰值。没有看到 `relayout` 的去重/合并。
- 最小修复：只在字体/版心/字号/行距实际变化时 relayout；启动阶段合并为一次（等 `document.fonts.ready` 后单次，去掉 400ms/load 重复）；`relayoutSoon` 去掉 `remeasure()`（relayout 已处理）。

### [ED-22] 右键「删除此行/右侧加一列」在未激活块或光标不在表格时按 `caretRaw` 计算，可能删错行/插错列；表格修改也没有 `await editTail` 保护
- 严重度：P2（边缘操作改错表格）｜置信度：待复核
- 证据：表格右键菜单（`main.ts:7128-7160`）对 `删除此行`/`右侧加一列` 用 `index === activeBlock ? caretRaw : 0`；右击时先异步 `activateAt(index,x,y)` 再 `showEditorContextMenu`（`main.ts:2187-2195`），正常情况下 activeBlock 已切到该块、caretRaw 在右击位置；但 `activateAt` 失败（块未挂载/IME 组字中 return）或光标没真正进入表格（如右击表格块空白垫边/表外）时仍用 `0`：`tableInsertCol(src, 0)` 固定插到第 0 列，`tableDeleteRow(src, 0)` 因第 0 行被排除而不删任何行（无反馈）；若 `index` 仍等于上一个活动块、`caretRaw` 是别的块残留位置，则可能删错行/插到别的列。`mutateBlock` 直接 `enqueueTabEdit`，与在途编辑队列串行，但菜单回调捕获的 `index` 在切标签/文档变化时可能已过期（`onPick` 同步调用 `mutateBlock`，未校验当前 tab/activeBlock）。
- 影响：在表格块未激活/光标不在表内时用右键菜单，插列会跑到最左而非右键的列、删行静默无效，或按残留光标删错行；与 ED-14 的无外框表叠加更危险。确切的失败触发需真机确认（标待复核）。
- 最小修复：`onPick` 前校验 `activeBlock===index` 且 `caretRaw` 落在表格内，否则先 `sourceOf(index)` 并定位到坐标；`tableInsertCol` 的 `at` 用该 index 块的点击位置（`pointToSource`）换算。

## P3

### [ED-23] 旧注释 / 旧文案 / 死代码与当前实现不一致（文档/维护风险）
- 严重度：P3｜置信度：确认
- 证据：
  - `virtual.ts:145-147` 注释 `LINE_H = 28.8 // 16px × 1.8（--md-line-h = 16.5 × 1.8，由 scale 换算）`、`GAP=18 // --md-gap` 与 `style.css:13`（20px）、`main.ts:573/590`（默认 18）三处不一致（ED-04）；`virtual.ts:138-143` 注释声称「必须与 style.css 同名变量一致」。
  - `main.ts:5400` `ZEN_KEY` 定义后未使用；`virtual.ts:94/232/501-533/655-681` `calibrated` 永远 false、`recalibrate` 为死代码；`style.css:2882-2886` 等 `[data-theme='dark']` 已不可达。
  - `slash-menu.ts:2` 注释「行首（或空白后）」与 `detectSlash`（`i>0 && src[i-1]!=='\n' return null`）不一致（README:60 写「只在行首」，实现与 README 一致）。
  - `caret.ts:150` 注释「Inkora：光标进入时显示」保留外部参考名；`main.ts:2393-2401` 视图菜单/命令面板仍有 focus/typewriter/zen，且 `ui.statusFocus/...` 在 README 描述为状态栏右侧——一致；`README.md:62`「右侧停靠大纲（⌘⇧O）」快捷键实际 Ctrl+Shift+O 调 `toggleOutline`（main.ts:2598-2602），`README:77` 说 `⌘/` 源码模式实现是 `k==='e'||'/'`（2662-2667）也支持 ⌘E，文档没提。
  - `README.md:74` 禅模式「只留正文」但 `#docbar` 等隐藏（一致），`ZEN_KEY` 未持久化（用户重启后 zen 必然关，`zenMode=false` 常量初始化，main.ts:5400）——README 没承诺持久化，但同为偏好 `focusMode/typewriterMode` 都读 localStorage，禅不存属不一致。
- 最小修复：统一常量/注释/README；删除死常量与死 CSS；`ZEN_KEY` 要么持久化要么删。

### [ED-24] 前端测试覆盖缺口：本轮改版最值得补的 9 个测试（无需写进仓库，建议）
- 严重度：P3（建议）｜置信度：建议
- 现状：`web/test` 只有 `virtual-fold.test.mjs`（延迟平移算法）、`inline-format.test.ts`（纯函数行内格式）、`phase.test.ts`（分页/表格/拼写少量纯函数）。**没有 DOM 级虚拟化、样式/估算对账、任务列表、列表 Enter 块类型、全选/跨块选区、CRLF、阅读设置、阅读/分栏宽度、输入框快捷键、草稿恢复测试**；这也是 ED-01–ED-09 能进入 main 的直接原因。
- 优先补：
  1. `virtual-estimate.test.ts`（jsdom/happy-dom 加载 style.css 或读 computed）：对每个 KIND 建块，比较 `estimateHeight` 与 `offsetHeight`，覆盖默认/字号24/行距2.4/段距32、首块 H1、H4、20 行代码、10 项任务、嵌套列表、无外框表；阈值 ±2px（防 ED-01/02/04）。
  2. `task-list.test.ts`：挂载 comrak 任务列表 + 普通 ul 嵌任务子列表，断言 `getComputedStyle(li).display !== 'flex'`、子 ul 在文字下方、外层 ul 有圆点；模拟 `change`/Space 写回 `[x]`，只读不写；键盘焦点可见。
  3. `list-enter-blocks.test.ts`：mock block meta，CODE/TABLE/HTML 中 `- item`/`1. foo` 按 Enter 不触发续写；普通/任务/有序列表仍续写（防 ED-07）。
  4. `select-all-span.test.ts`：设跨块 span → `selectAll()` → 输入字符，`edit` 的 start/end 是全文；⌘C 复制全文；旧 `.md-sel` 清空（防 ED-06）。
  5. `reading-layout.test.ts`：`applyReading` 后调用 `relayout`，断言估算高度使用新的 lineHeight/paraGap/fontSize；切换 `data-view=split`/scroller 宽度变化后 `charsPerLine`/总高更新（防 ED-01/02/03）。
  6. `table-optional-pipes.test.ts`：无首尾竖线表的 `tableAddRow` 列数、`tableMerge` 内容保留、`tableInsertCol/tableDeleteRow` 与 LF/CRLF 等价（防 ED-14；CRLF 行尾由 Rust 归一，可只测 JS 输出再规范化）。
  7. `menus-in-code.test.ts`：代码块/行内代码中 `/p`、`arr[[0` 不弹斜杠/双链菜单；`handleEnter` 不被菜单吞（防 ED-13）。
  8. `dialogs-shortcuts.test.ts`：设置/重命名/标签输入框内 ⌘A/⌘W/⌘N 不触发文档级行为；草稿：两个 untitled draft 恢复其一不覆盖另一个、保存后原 key 删除（防 ED-09/11）。
  9. 若有 Tauri mock：公式块点击后 `.math-edit` 存在且 `v.remeasure` 被调、下一块 top 更新（防 ED-08）；仅 mock `invoke('edit')` 也可测全选/跨块/关闭竞态（ED-06/20）。

### [ED-25] 专注模式（focusMode）持久化后打开非空文档：activeBlock 未初始化，整篇停在 opacity .3（交叉复核新增）
- 严重度：P1（启动即全篇变暗，像只读/故障）｜置信度：确认（代码路径 + CSS）
- 证据：`main.ts:5355-5357` `focusMode` 从 localStorage `md-focus-mode` 恢复；`openDoc()`（1014-1074）的 `Tab.activeBlock=-1`、`whole=false`，`gotoTab()`（1119-1167）`restore` 后 `v.setBlocks(target.blocks)`，启动路径没有 `activateBlock`/`applyFocusMark` 选中任何块。`main.ts:744-745` onMount 仅在 `i === activeBlock` 时加 `.focus`（-1 时无人命中）。`wireInput()` 末尾 `applyFocusMark()`（2257；实现 5372-5389）给 `#content` 加 `focus-mode`，`want = focusMode && !wholeDoc ? activeBlock : -1` → -1，清空 `.focus` 且不加；`style.css:4323-4328` `#content.focus-mode .blk{opacity:.3}` 每个块 30% 透明。只有 `mousedown` → `activateAt → activateBlock → applyFocusMark()`（2753）才恢复被点块。`newDoc()` 靠 `wholeDoc=true` 看不到块；打开已有文件/切到未点过的标签均触发。`selectAll()`（5286-5312）也不调 `applyFocusMark`，此前 `.focus` 残留亮块、其余暗，直到下一次 edit。
- 影响：上次开着「专注」的用户重启/恢复 last 文件/打开笔记，整篇正文 30% 透明度，易误判为只读或程序故障；点一下正文才亮。属于持久化开关的启动态回归。
- 最小修复：`gotoTab()`/`setBlocks` 完成后，若 `focusMode && activeBlock<0 && v.metaCount()>0` 取 `v.viewportBlock()`（或 0）设为 activeBlock 并 `applyFocusMark()`；或 `applyFocusMark()` 在 `want<0 && focusMode && !wholeDoc && v.metaCount()>0` 时回退 `v.viewportBlock()`；`selectAll` 开头调 `applyFocusMark()` 清旧 `.focus`。

## 核对过（当前实现 OK / 未发现问题）
- 现有 `npm test`、`tsc --noEmit`、`vite build`、Rust 197 项测试全过（见上）。
- `virtual.ts` 延迟平移算法（`clipU16/noteU16Splice/foldU16/foldNum/readU16/readNum/flushU16/flushOff`）：66764 次操作与朴素模型一致；ED-01/02/03/04 是常量与调用时机问题，不是平移算法错误。
- `inline-format.ts`：`toggleMarker/toggleItalic/applyLink/clearFormat` 的包围、已加粗取消、链接 URL 选区、清格式常规嵌套正确（现有测试 + 手动推导）。
- `list-enter.ts` 纯函数：普通/任务/有序列表续写与空项退出正确（仅调用方缺块类型检查，见 ED-07）。
- `ime.ts`：组字期不回写 textarea、Enter 只信 `compositionstart/end`、`suppressInput` 防重复提交；`proxy.ts` `rawToNorm/normToRaw` 对 CRLF 与代理对换算正确；未发现改版引起的 IME 逻辑回归（真机候选窗另见下）。
- `caret.ts`：`srcRange/deepestSrcEl/sourceToDom`、`align` 的合成文本/半开区间处理与注释一致；未发现本改版造成的光标映射回归。
- `paste-html.ts`：`script/style` 丢弃、`javascript:` 拦截、1MB 上限、p/h/ul/ol/pre/table/blockquote 常见路径存在；作为纯文本 fallback 合理。
- `eq-fold.ts`：跳过 code/pre/mark/katex/fm，`data-src` 区间映射正确。
- 查找：`runSearch` 有 tab+rev 过期校验；`replaceAll` 从后往前 + 一次 edit（一步撤销），`replaceCurrent` 对零宽跨块命中明确拒绝；查找框 `stopPropagation` 保留焦点，`jumpTo(..., false)` 不抢焦点。
- 自动保存：`applyAutosave` 重建单定时器；`saveTab` 先等 `editTail`；`runIdle` 组字期推迟；未保存草稿每 10s 写出（除 ED-09 的 key 问题）。
- 多标签：`gotoTab` 先 `commitU16/flushU16`、`setBlocks`；`fetchBlocks` 有 tab 过期校验；`openDoc` 复用已开标签并用 Rust `already-open` 兜底关旧会话；`onCloseRequested` 逐个脏标签三选一。
- 任务列表源码修改统一走 `edit`，撤销/重做/重索引自动生效（前提是能触发，见 ED-10）。
- `tableCellOffset`/`tableDeleteRow` 在 CRLF 下按每行含 `\r` 的 `length+1` 计算是正确的（初稿曾误判，实跑后已撤销该条）；`tableSetColWidth` 生成的混合 `\n` 注释会被 Rust `Editor::normalize_eol`（`src-tauri/src/doc/edit.rs:303-326`）统一成文档行尾，故不构成数据保真 bug。

## 未能实测 / 待交叉确认
- 真实 WebView 视觉/字体：本报告未启动 Tauri/Vite（按分工由真机截图审查员负责）。ED-05 flex 排版后果、ED-12 横幅实际挤压宽度、ED-18 手柄残留位置、ED-21 首屏 relayout 抖动，建议真机/截图交叉确认。
- `PDF 直出`：前端 `preparePrintStage` + `pdfHtml` 只带极简 style；Rust `export_pdf_file` 是否在别处补 CSS（如 WebView PrintToPdf 的页面样式）本次未跑真机确认，ED-17 的 PDF 部分按前端代码判断，标待交叉确认。
- 查找上限：`main.ts:4195 limit: 2000` 与任务描述「5000 处」的接口上限需对照 Rust `search` 命令（`search_document`）确认，本次未逐行核对。
- 真机 IME：`proxy.ts/ime.ts` 逻辑与既有测试通过，但 WebKit/WebView2 中文候选窗、组合键（⌘B 在组字中触发 `handleFormatChord`，`main.ts:2588` 未判 `isComposing`）需真机验证；组字中格式快捷键可能打断输入，建议交叉确认。
- 撤销/重做：`doUndo/doRedo` 走 Rust 历史栈 + `applyEdit`；`applyDocumentText`（main.ts:5187-5207）直接 `invoke('edit')`，**没有先 `await editTail.get(t.id)`**，若历史恢复/同步下载/草稿恢复时还有在途输入，全量替换可能插到队列里竞态（待压力测试确认是否会造成偏移错乱）；其余主路径（行内、块命令、任务勾选、斜杠、双链、表格/图片 mutate、`insertAtCaret`）都走 `edit` 队列。
- 导出 Word（docx）对任务列表/复选框的渲染由 Rust `app/docx.rs` 负责，本次未深挖（与正文编辑关系较弱）；`app/export.rs` HTML 导出有独立旧 CSS（不含新任务列表 flex，也不含新标题 34/40 字号），导出 HTML 与编辑器视觉不同是既有设计，未列为缺陷。
