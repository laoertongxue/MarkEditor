# MarkEditor 渲染层 × 编辑体验深挖（2026-12-18，只读审查）

> 范围：`src-tauri/src/doc/render.rs` / `blocks.rs` / `model.rs`、`web/src/style.css`、`web/src/main.ts` 渲染后处理/选区/虚拟化、`virtual.ts`、`caret.ts`、`markup-edit.ts`、`list-enter.ts`、导出链路。
> 方法：源码精读 + 用仓库现成 `libmo.rlib` 编译只读渲染探针（`/tmp/audit-ux/probe/blocks`，调用真实 `BlockIndex::build`/`meta_of`/`render_block`）+ 真 Chrome headless 加载真实 `style.css`/`caret.ts`/`export-html.ts`/`exporter.ts` 实测。证据 JSON 均在 `/tmp/audit-ux/out/`；未改仓库任何文件；基线 `npm test`、`npx tsc --noEmit` 均通过。
> 说明：旧 81 条（含 P1-11/12/13/14/15/18、P2-18/21/22/23/24/25/36、P3-06 等）不再重复，只列新发现或旧修复未覆盖的同源变体。

---

## P1（高优先，核心编辑/渲染正确性）

### [UX-01] 段落里只要有「长 URL 链接 / 长 URL 图片 / 长行内 HTML」，整段的光标、点击定位、选区高亮全部错位或消失
- **用户可见症状**
  1. 一段 `段落 [链接](https://…超过约 65 字符…) 尾巴。`：
     - 鼠标点在「段落」或「尾巴」任意字上，光标**不会落在点击处**，`activateAt` 回退到块首 offset 0（`main.ts:2992` 的 `pointToSource(...) ?? 0`）；此时输入的字插到段落最前面。
     - 键盘方向键走进链接后面的「尾巴」区域后，**光标彻底消失**（`caretRect` 两帧重试后 `caretEl.style.display='none'`，`main.ts:3968-3992`）；打字仍能写入但看不见光标。
     - 文档只要包含 `![](https://…长 URL…)`（常见 CDN/签名图 URL > ~60 字符），**整个段落**从左到右都点不准、画不出光标（图片本身无可见文本节点，段落级 `align()` 也因超长语法失败）。
     - 跨块选择/查找高亮命中这段时，`sourceRangeRects` 返回空，`paintSpanOrd` 部分命中时不会回退整块色带 → 选区缺块。
  2. 同一根因也覆盖：长 URL 的引用式/带 title 链接（`](url "title")` 超 64 字符）、行内 HTML 标签属性超长（如 `<span style="…">…</span>`）、被转义的超长跨度。
- **最小复现**
  ```md
  段落 [一个很长很长的链接文字](https://example.com/a/very/long/path/that/is/definitely/more/than/64/characters/long?x=1) 尾巴。
  ```
  或
  ```md
  前文 ![示例图片](https://example.com/a/very/long/path/to/some/image/file/that/is/definitely/more/than/64/characters.png) 后文。
  ```
- **实际 vs 期望**
  - 实际（Chrome 实测，真实 `render_block` HTML + `caret.ts`）：长链段落 110 个源码偏移中 `sourceToDom`/`caretRect` 为 `null` 的有 `0,1,2,107,108,109,110`（链接前的「段落」与链接后的「 尾巴。」全部失败）；`domToSource` 对「段落 」和「 尾巴。」每个字符都返回 `null`；`pointToSource` 对 7 个可见字符全部 `null`。长图段落 119 个偏移**全部为 null**，点击「前文」「后文」全部 `null`。两长链段落 182 偏移中 9 个 null、10 个可见字符点击 null。
  - 期望：点击任意可见文字落在该字处；任意源码偏移都有可见光标或就近吸附到可见字符边界（图片/URL 作为原子时吸附到图片前/后）；选区绘制不需要可见文本节点。
- **证据**：`/tmp/audit-ux/out/caret.json`、`/tmp/audit-ux/out/debug.json`（含 `deepestSrcEl` 结果：链接区间内选到 `<a>`，区间外选到 `<p>`；`<p data-src="0:110">` 的 `align()` 因跳过 `](url)` 91 字符触发 `skipped > 64` 返回 null）。
- **根因**
  - `web/src/caret.ts:37-58` `align()` 的 `if (skipped > 64) return null`：DOM 文本与源码中间只要夹着 >64 字符的「不可见语法」（URL、图片语法、HTML 属性），整段对齐直接放弃。
  - `web/src/caret.ts:128-140` `deepestSrcEl()` 只按 `data-src` 长度取最深元素：`<img data-src>` 没有可见文本，`<a data-src>` 自身 `align()` 能成功（它只匹配链接文字，没走到尾部 URL），但链接前后的普通文本只能落到 `<p>` 上 → `<p>` 的 `align()` 失败即全段失败。
  - `caret.ts:214-250` `pointToSource()` 返回 null 后，调用方 `activateAt`（`main.ts:2986-2993`）静默用 `?? 0`，导致**输入位置**也错到段首。
- **最小修复思路**
  1. `align()` 的放弃阈值不能按「连续未匹配字符数」算：至少要在段落级允许长 URL/属性（例如阈值提到可配置/按整段长度；或改成按可见文本字符做锚点，跳过任意长度后必须在有界窗口内重新同步，避免 O(n²)）。更稳的做法：对每个带 `data-src` 的元素优先用它自身做映射；`sourceToDom`/`domToSource` 失败时**回退到祖先 `[data-src]`**，不要直接返回 null。
  2. `deepestSrcEl()` 跳过没有任何可见文本子节点的元素（`IMG`、空 `A` 等），让偏移落在它们身上时回退到父元素；`sourceToDom` 里 `domOffsetToNode` 为 null 时同样回退父级。
  3. `activateAt` 的 `?? 0` 改为「null 时不改光标/不激活」或按点击处最近的可见文本估算，禁止静默跳段首。
  4. 回归测试（Node/Chrome）：用真实渲染的 longLink / longImage / longHtml 段落，断言 `sourceToDom`、`caretRect` 在所有 0..src.length 偏移非 null，且 `pointToSource` 对每个可见字符返回所在源码区间。
- **置信度**：确认（Chrome 实测 + 源码）。

### [UX-02] 表格列宽拖动完全不生效，且每次拖动都把 `<!-- mo-cols: … -->` 写进正文变成新块
- **用户可见症状**：拖动表格列右缘的 `.col-resize` 手柄：预览期间列宽变化，松手后**列宽弹回原样**；表格下方凭空多出一段空白；文件里多出一行 `<!-- mo-cols: … -->`；再拖一次又多一个空白块/注释。保存后注释留在 `.md` 里。表格宽度设置在编辑器、PNG、HTML、PDF 中全部不生效。
- **最小复现**：任意 2 列表格，鼠标拖动表头列右缘。或直接：
  ```ts
  tableSetColWidth('| 列一 | 列二 |\n| --- | --- |\n| 甲 | 乙 |', 0, 180)
  // → "...\n<!-- mo-cols: 180,0 -->"
  ```
- **实际 vs 期望**
  - 实测：`tableSetColWidth` 产出的源码交给真实 `BlockIndex::build`/`meta_of` 后变成 **2 个块**：`Table (kind=10, src="| 列一 | 列二 |\n| --- | --- |\n| 甲 | 乙 |")` + `HtmlBlock (kind=6, src="<!-- mo-cols: 180,0 -->")`。块 0 的 `tableColWidths(src)` 返回 `[]` → `applyTableWidths` 无宽可设；块 1 渲染为不可见注释，但 `estimateHeight(HTML)` ≈ 48px，形成幽灵空白（`patchBlocks` 对 `h===0` 不写实测，高度永久留估算值）。
  - 下一次拖动：`mutateBlock` 只替换块 0 的源码（`activeRaw` 已不含注释），又追加一条注释插到旧注释前 → 每拖一次多一个 HtmlBlock，源码里注释越积越多。
  - 期望：列宽注释不切成独立顶层块（或改用不会产生顶层节点的承载方式，如表格分隔行宽度/表格块识别合并、块索引把紧跟表格的 `mo-cols` 注释并入 Table 块），`applyTableWidths` 能读到宽度；拖完列宽保持。
- **证据**：`node --experimental-strip-types` 调用真实 `tableSetColWidth` → `/tmp/audit-ux/probe/blocks` 输出（上面即实测结构）；`tableColWidths(blocks[0].src) === []`。
- **根因**
  - `web/src/markup-edit.ts:226-246` 把 `<!-- mo-cols: … -->` 追加在表格源码末尾，无空行；comrak 把紧随表格的 HTML 注释解析为独立 `HtmlBlock`；`src-tauri/src/doc/blocks.rs:parse_slice` 按顶层节点切块，不会把它并回 Table；`edit.rs` 窗口重解析后 `win_new_len` 多 1 → `applyEdit` 走块数变化路径。
  - `main.ts:7281-7292` `applyTableWidths` 只在当前块 `src` 里找注释；`blocks.rs` 的 `BlockKind::Table` 源码不含注释。
- **最小修复思路**：不要用顶层 HTML 注释存表格元数据。可改为：① 宽度编码进表格分隔行（如保留 `---` 最少 3 道、把宽度放单元格内联 HTML 属性 / 另建表格块尾部空行内注释并让 blocks.rs 把它并入 Table 块——后者仍需改块切分与 `parse_slice` 边界）；或 ② 前端把列宽存文档级侧表（`.md` 同名元数据/文档注释紧跟表格且 Rust 明确合并）。无论哪种，补 `tableSetColWidth → blocks → tableColWidths` 往返与「连续拖两次块数不增」测试。
- **置信度**：确认（真实渲染探针 + 纯函数）。

### [UX-03] 表格内按 Enter 直接破坏表格结构：表头里 Enter 把整张表降级为普通段落；正文单元格里 Enter 拆出残行/空单元格
- **用户可见症状**：光标在表格任意格子，按 Enter：
  - 在表头行（如 `| 甲 | 乙 |` 中「甲」后）：整张表瞬间变成一段字面文本 `| 甲 | 乙 | | --- | --- | | 1 | 2 |`，表格渲染消失。
  - 在数据行单元格（如 `| 1 | 2 |` 的 1 后）：表格多出残行，出现空 `<td>`，该行/后续行数据错位（实测 `| 1\n | 2 |` 被解析成 2 行、各带空单元格）。
- **最小复现**：
  1. 粘贴 `| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |`，点「甲」后按 Enter。实测源码变为 `| 甲\n | 乙 |\n| --- | --- |\n| 1 | 2 |` → 真实 `render_block` 输出 **一个 `<p>`**，不再是 `<table>`。
  2. 光标在「1」后按 Enter → 源码 `| 1\n | 2 |` → 渲染为 3 行（表头 + `1` + `2` 残行），出现空 `<td>`。
- **实际 vs 期望**：实际见上；期望表格内 Enter 不应插入裸 `\n` 拆行——可按 Typora 习惯在下方加一行（或明确不处理并阻止默认换行、提示用右键菜单加行），至少绝不能把表变成段落。
- **证据**：`main.ts:3651-3662` `handleEnter`：`handleEnter` 对 TABLE 块没有专门分支；`applyListEnter()` 仅 LIST（`:3667`）返回 false；`applyParagraphEnter()` 在 `enterKeepsSoftNewline()`（`:3675-3686` 包含 `KIND.TABLE`）直接返回 false → `handleEnter` 返回 false → textarea 默认插入 `\n`。`/tmp/audit-ux/probe/blocks` 实测上述两种源码的渲染结果（已手存于本报告命令输出，可复跑）。
- **根因**：`enterKeepsSoftNewline` 把 TABLE 与 CODE/LIST/HTML 一起归为「允许 textarea 软换行」，但表格源码行内 `\n` 不是软换行而是行结构分隔符。
- **最小修复思路**：`handleEnter` 在 `KIND.TABLE` 时：普通 Enter 改为 `mutateBlock` 追加一行（复用 `tableAddRow` 并把光标放到新行首格），Shift+Enter 可考虑在单元格内用 `<br>` 或忽略；至少 `return true` 吞掉默认换行。补「表头/数据行 Enter 后仍是 Table 块且不产生空 td」回归。
- **置信度**：确认（真实渲染探针 + 代码路径）。

### [UX-04] 合并单元格后整张表被改成原始 HTML：**行内格式变成字面星号/链接语法**，表头/对齐丢失，后续表格操作全部失效或追加垃圾文本
- **用户可见症状**
  - 右键「合并单元格」后，被合并区域保留左上角文字，但 `**粗体**` 显示成字面 `**粗体**`，`[链接](https://…)` 显示成字面 markdown；原 `==高亮==`、`*斜体*`、`<th>` 表头样式、列对齐全部丢失。
  - 合并后表格再右键：「左/中/右对齐」「右侧加一列」「删除此行」「再次合并」静默无效；「下方加一行」会在 HTML 表格后面追加字面 `|  |` 文本（表格外出现竖线字符）。
  - 合并后 Tab 不再跳格（`handleTableTab` 要求 `isTable`），列宽手柄消失（`wireTable` 只在 `isTable(src)` 时挂）。
- **最小复现**：
  ```md
  | **粗体** | `code` | [链接](https://e.com) |
  | --- | --- | --- |
  | 甲 ==高亮== | *斜体* | 普通 |
  ```
  右键拖选前两列两行 → 合并。真实 `tableMerge` 输出：
  ```html
  <table>
  <tr><td colspan="2" rowspan="2">**粗体**</td><td>[链接](https://e.com)</td></tr>
  <tr><td>普通</td></tr>
  </table>
  ```
  用真实 `probe/blocks` 渲染为 `HtmlBlock (kind=6)`，HTML 原样输出（`**粗体**`、`[链接](…)` 为纯文本）。`isTable(merged) === false`。随后 `tableAddRow(merged)` → `…</table>\n|  |`（追加字面字符）。
- **实际 vs 期望**：合并后仍应保留单元格内的 Markdown 内联渲染（粗体/链接/高亮、列对齐、表头语义）；所有表格操作（加行/加列/对齐/删除/列宽/Tab）继续可用；「下方加一行」不能写进表外正文。
- **根因**：`web/src/markup-edit.ts:250-277` `tableMerge` 直接把源码转成 `<table><tr><td>` 原始 HTML，只做 `esc()`，不渲染单元格内联 Markdown，也不保留 `align`/`<th>`；`main.ts:7294-7318` 的 `wireTable` 和 `handleTableTab` 只服务 `isTable(src)` 的 GFM 表；`tableAddRow`（`markup-edit.ts:64-74`）不校验表类型，对 HTML 表也追加 `|  |`。
- **最小修复思路**：合并不要走「整表 HTML 化」；在 GFM 表内表示合并（例如把合并区非左上角格子置空、保留 colspan 元数据）、或把 HTML 表也统一纳入表格识别与操作（`isTable` 识别 `<table>`，对 HTML 表用 DOM 操作加行/列/对齐/合并并保留内联 HTML；内联 Markdown 单元格通过先渲染再写回）。短期至少在 `tableAddRow`/菜单里对非 GFM 表禁用并提示，不要追加 `|  |`。
- **置信度**：确认（真实 `tableMerge` 输出 + 真实渲染探针 + 纯函数实测）。

---

## P2（产品打磨 / 一致性 / 边界）

### [UX-05] 阅读排版设置（字号/行距/段距/字体/版心）在 HTML 导出、打印、PDF 中全部丢失；四端正文宽度与标题间距不一致
- **用户可见症状**：在「外观 → 阅读排版」选「特大 20/24px」、宋体/Georgia、行距 2.4、段距 32、版心 680 后，编辑器立刻变化；但：
  - 导出 HTML / 打印 / 导出 PDF（macOS 打印面板、Windows/Linux 直出都走 `stageDocumentHtml`）生成的文档恢复为默认 **16.5px / 行距 29.7 / 段距 18 / 默认系统无衬线 / 版心 744**；字重排版、换行位置、页数全变。
  - 导出 PNG 继承当前排版变量（24px 等），但正文宽度只有 **664px**；HTML 导出正文宽 **728px**；编辑器默认版心宽 **744px**（选了 680 时编辑器 680）；打印/PDF 又是 A4 可打印宽。同一篇稿四处换行不同。
  - 所有静态导出的块间距是 CSS 普通流（相邻块 margin 折叠），编辑器块是独立 BFC 绝对定位（margin 各自计入块高）：编辑器里 `h1 → h2` 视觉间距约 **49.8px**（24+26），导出台/HTML 只有 **26px**；`h2 → h3` 编辑器 **33.9px**，导出 **20px**（各少 24/14px）。标题越多，导出比编辑器越紧凑。
- **最小复现**：设置特大字号 24px + 行距 2.4 + Georgia + 版心 680，写 `# 一级标题\n\n## 二级标题\n\n### 三级标题\n\n正文...`，分别看编辑器、导出 HTML、导出 PNG、打印预览。
- **实际 vs 期望（Chrome 实测）**：
  - 编辑态：`p` 宽 680、font-size 24px、line-height 52.8px、`h1→h2`=49.8px、`h2→h3`=33.9px。
  - 导出台（PNG）：`p` 宽 **664px**、font-size 24px、line-height 52.8px、`h1→h2`=**26px**、`h2→h3`=**20px**。
  - 导出 HTML（iframe 重新加载）：`p` 宽 **728px**、font-size **16.5px**、line-height **29.7px**、margin-bottom **18px**、font-family 默认 `-apple-system…`（`exportHasGeorgia=false`）、`h1→h2`=**26px**、`h2→h3`=**20px**。
  - 期望：导出/打印/PNG 与编辑器同一套排版变量、同一版心宽、同一块间距；至少导出台把当前 `--md-*` 自定义属性作为 inline style 写进导出根节点，并统一正文宽度与 margin 折叠行为。
- **证据**：`/tmp/audit-ux/out/export.json`；测量页 `/tmp/audit-ux/site/export.html`。
- **根因**
  - 排版变量是 `applyReading`（`main.ts:602-611`）写在 `document.documentElement.style` 的**内联自定义属性**，`pageStyleText()`（`export-html.ts:49-66`）只收集 `document.styleSheets`，`stageDocumentHtml`（`:84-105`）不写根内联变量 → 导出 iframe/独立文件回到样式表默认值。`printDocument`/`exportPdfDirect` 都只传 `stageDocumentHtml` 字符串。
  - 宽度：编辑器 `#content { width:min(calc(var(--md-col-w)+32px),100%) }`（`style.css:891-899`），`.blk { padding:0 16px }`（`:1915-1919`）；PNG 台 `makeExportStage` 固定 `width:760px; padding:32px` + `.blk` 16px → 664（`exporter.ts:58-72`）；导出 HTML 克隆把 `padding` 置 0、`max-width:760px` → 728；打印 `#print-root .blk { padding:0 !important }`（`:2855-2877`）。四套宽度互不相同。
  - 间距：编辑器 `.blk` 是 `position:absolute`（BFC，子元素 margin 被各自包含）；导出/打印 `.blk` 为 `position:static`（`style.css:1924-1929`、`:2873-2879`），相邻块 margin 折叠，标题的 `margin-top` 与上块 `margin-bottom` 取 max 而不是相加。
- **最小修复思路**
  1. `stageDocumentHtml` 生成 `<html>` 时把当前 `document.documentElement` 上的排版变量（`--md-font-size/--md-line-h/--md-gap/--md-col-w/--md-body-font`）写成内联 style，或让 `pageStyleText` 追加 `:root{…}`。
  2. 统一导出/打印/PNG 的正文宽度为当前 `--md-col-w`（PNG 台宽 = `colW+32` 或按列宽动态；导出 HTML `max-width` 用 colW+32；打印 `@page` 内容宽尽量对齐 colW）。
  3. 导出/打印的块布局改为每块独立 BFC（如 `.md-export-stage .blk { display: flow-root }` 或 `padding-block: 0.02px`/`overflow: clip` 等不折叠 margin 的方式），或在导出目标里统一用 `display:flow-root` 包住，保证块间距与编辑器一致；同时打印样式保留 `.blk` 的上下 margin 不被相邻块折叠。
  4. 补真 Chrome 对照测试：编辑器 vs 导出 HTML iframe vs PNG 台：`p` 宽度、font-size、line-height、`h2` 上间距一致。
- **置信度**：确认（Chrome 实测）。

### [UX-06] 导出链路漏掉前端渲染后处理：`==高亮==` 与 `[[双链]]` 在 HTML/PDF/PNG 里是字面量；`[[toc]]` 在 PNG 里是字面量（HTML/PDF 有目录）
- **用户可见症状**：编辑器里 `==高亮==` 显示绿色高亮、`[[双链笔记]]` 显示为可点链接；导出的 HTML、打印/PDF、PNG 中显示字面 `==高亮==`、`[[双链笔记]]`。含 `[[toc]]` 的文档：编辑器与打印/HTML 显示生成的目录，**PNG 导出却显示字面 `[[toc]]`**。front matter 在编辑器默认折叠为「文件开头」，导出/打印/PNG 直接展开整段 YAML。
- **最小复现**：
  ```md
  这是 ==高亮== 与 [[双链笔记]] 和正常文字。

  [[toc]]

  ## 小节一
  ```
  分别导出 HTML/PNG/打印。真实 `render_block` 块 HTML：`<p data-src="0:27">这是 ==高亮== 与 [[双链笔记]] 和正常文字。</p>`、`<p data-src="0:7">[[toc]]</p>`。
- **实际 vs 期望（Chrome 实测）**：编辑器走 `foldEqIn` 后块 0 含 `<mark>`、文本「这是 高亮 与 [[双链笔记]] …」；导出 HTML 字符串 `hasMark=false`、`hasLiteralEq=true`、`hasWikiSyntax=true`。期望导出/打印/PNG 与编辑态一致：高亮保留为 `<mark>`，双链至少保留可读样式或转换文本，PNG 的 `[[toc]]` 也生成目录。
- **证据**：`/tmp/audit-ux/out/export2.json`；`main.ts` 调用点：`foldEqIn` 仅在 `onMount`（`:813`）、`enhanceWikilinks` 仅 `:810`；`preparePrintStage`（`:4909-4961`）只调 `renderMath/renderDiagrams/resolveLocalImages`，并单独替换 `[[toc]]`（`:4924-4944`）；`exportDocumentPngPages`（`:5033-5050`）连 TOC 替换都没有；`foldEqIn` 定义见 `eq-fold.ts:29-60`。
- **最小修复思路**：把 `foldEqIn`/`enhanceWikilinks` 提成导出可复用步骤，在 `preparePrintStage` 与 `exportDocumentPngPages` 里对 stage 的每个 `.blk`（需带 `data-index`/对应 src）执行；把 `preparePrintStage` 的 TOC 替换抽成 `fillStageToc(stage)` 给 PNG 复用。补「`==高亮==` / `[[双链]]` / `[[toc]]` 导出后分别含 `<mark>` / `md-wikilink` / 目录项」的真 Chrome 断言。
- **置信度**：确认（Chrome 实测 + 调用图）。

### [UX-07] 虚拟滚动估算器仍与真实 CSS 大面积不一致：引用、callout、嵌套列表、缩进代码块、折行表格、长 URL 段落、原始 HTML 均系统性偏差
- **用户可见症状**：长文（未挂载块多）的滚动条长度、大纲/查找/脚注跳转落点、打字机居中、滚动时锚点补偿会偏；偏差随块数累计，跳动感/滚动条跳变。旧 P1-11 只修了字号缩放/固定 px/行高变量接入，以下同源问题仍在（实测 `estimateHeight` vs 浏览器 `offsetHeight`，默认 16.5px/1.8/18/744，cpl=53.9）：
- **实测对照（`/tmp/audit-ux/out/h2.json`、`height.json`）**

  | 块类型 / 样例 | 实际 px | 估算 px | 差 |
  |---|---|---:|---:|
  | 引用单行 `> 引用第二段。`（样本块 6） | 74 | 54.8 | **-19.2** |
  | 引用折行 2 行（52 字，实际 2 行） | 103 | 54.8 | **-48.2** |
  | 引用多段 `> 第一段\n>\n> 第二段` | 121 | 112.4 | -8.6 |
  | callout 单行 `> [!NOTE]\n> 一句提示。` | 93 | 72.7 | **-20.3** |
  | callout 长行（折 2 行） | 118 | 97.3 | **-20.7** |
  | callout 多段 | 118 | 121.9 | +3.9 |
  | 嵌套列表（5 个源行） | 193 | 166.5 | **-26.5** |
  | 嵌套任务列表（4 行） | 161 | 136.8 | **-24.2** |
  | 有序列表 3 项 | 113 | 107.1 | -5.9 |
  | 缩进 2 格的围栏代码块（2 行代码） | 98 | 144.9 | **+46.9** |
  | 单元格折行的 2 列表格 | 126 | 102 | **-24** |
  | 长 URL 链接段落（1 可见行） | 48 | 107.1 | **+59.1** |
  | 长 URL 图片段落（1 行） | 48 | 107.1 | **+59.1** |
  | 原始 HTML `<div style="height:80px">` | 80 | 47.7 | **-32.3** |
  | 24px 字号下含链接/强调的普通段落（块 4） | 107 | 147.6 | **-40.6** |

- **根因**
  - **QUOTE**：`virtual.ts:184-185` `visual*28.8 + 4 + 22`；实际 `#content blockquote` 内部 `<p>` 被 `#content p` 覆盖为 `--md-font-size / --md-line-h`（29.7），且 `<p>` 有 `margin-bottom: var(--md-gap)` 被 blockquote 的 padding 包住 → 每块少算约 18–22px；同时 `visual` 用 `meta.lines`（源码行数）而非折行视觉行数，多行软换行引用可能同时被高估/低估。
  - **ALERT**：`virtual.ts:190-191` `visual*24.65 + 26 + 22` 漏掉标题 `.markdown-alert-title` 的 `line-height:1.6`（23.2px）+ `margin-bottom:4px`，恒少 ~23px；`chars` 还包含 `> [!TYPE]` 标记行造成多折行时高估。
  - **LIST**：`virtual.ts:182-183` `visual*lineH + gap`；CSS 每项 `li { margin:2px 0 }`、嵌套 `<ul>` 自带 `margin-bottom:18px`/padding，嵌套越深少算越多（每项约 2px + 每层列表 ~18px）。
  - **CODE（缩进围栏）**：`blocks.rs:286` `let fenced = src.starts_with("```") || src.starts_with("~~~")`，合法 1–3 空格缩进的围栏（如 `  ```js`）被当成非围栏 → `lines` 不扣 2 行围栏，估算多 2 行 ≈ +46.4px。应 `trim_start()` 后再判断。
  - **TABLE**：`virtual.ts:188-189` 每行固定 40px，完全不看单元格文本折行；长单元格会远超估算。
  - **PARAGRAPH**：`meta.chars` 是**原始源码字符数**（`blocks.rs:304`），包含 URL、`**`、图片语法、HTML 标签；估算按 `chars/cpl` 算行数会被长 URL/图片/tofu 标记严重放大（+59px/段），24px 字号或窄版心下更容易多算一整行。
  - **HTML**：`KIND.HTML` 固定按一行的段落公式，任意 `<div style=height>`、内嵌 `<img>` 完全不匹配。
  - **recalibrate 反推污染**：`deriveCharsPerLine`（`virtual.ts:201-219`）同样用 `meta.chars` 反推 cpl；首屏段落若含长 URL/大量标记，会把 cpl 抬高并持久化（±2× 保护内），使后续所有段落估算偏小。
- **最小修复思路**
  1. `meta_of` 输出「可见字符数」（去 Markdown 标记/URL 后的文本长度）或按块类型分别提供估算用 `chars`；`deriveCharsPerLine` 也改用可见字符数。
  2. 修正每种块公式：QUOTE 改为 `visual * lineH + gap + 4 + 22`（用 `metrics.lineH`，并加内部 p 的 margin）；ALERT 加标题高度（23.2+4）；LIST 按行加 `2*items` 与嵌套深度/`ul` 间距（至少把 `lines` 拆成 items + 嵌套层数，或让 Rust 输出 list items 数）；CODE 用 `src.trim_start()` 判断围栏；TABLE 用 `chars` 估算列宽/折行（至少区分单元格最长文本）；HTML 可按块内标签粗估或保守给 `chars` 折行。
  3. 补 estimator 对账测试：把本次 `/tmp/audit-ux/out/h2.json` 的样例（尤其 quote/alert/nestedList/indentedFence/wrappedTable/longLink）固化成 Chrome/Node 对账断言。
- **置信度**：确认（Chrome 实测；`h2.json` 可复跑）。

### [UX-08] ⌘A 全选无任何可见选区，旧光标仍停在原处闪烁；专注模式下还会把整篇压暗
- **用户可见症状**：编辑器内按 ⌘A（或菜单「全选」）：屏幕上看不到任何高亮选区，之前位置的光标条仍在闪；只有状态栏一行小字「已选中全文（直接输入将替换整个文档）」。若开专注模式，`applyFocusMark` 把所有 `.focus` 移除 → 整篇 30% 透明度，像禁用/坏掉；此时直接输入/Backspace 会静默替换/删除整篇（可撤销）。
- **最小复现**：打开有内容的文档 → ⌘A → 观察无选区；输入 `x` 或 Backspace → 整个文档被替换/清空。
- **实际 vs 期望**：`selectAll`（`main.ts:5588-5608`）只设置 `wholeDoc=true`、`proxy.ta.setSelectionRange(0,len)`，不画任何 overlay 选区（`spanSel` 被 `clearSpan()` 清空），不调用 `drawCaret()`（`drawCaret` 的 `wholeDoc` 分支会隐藏旧 caret）；`drawSpan`/`paintProxyRange` 在 `wholeDoc` 时直接 return。期望全选显示整篇选区（或用 `.md-sel` 色带覆盖全文），旧 caret 隐藏，专注模式下全选仍可辨。
- **根因**：`main.ts:5588-5608`；`drawCaret` `:3944-3952` 虽会隐藏 caret 但未调用；`applyFocusMark` `:5686-5691` 的 `want = focusMode && !wholeDoc ? activeBlock : -1`；`.md-proxy` 透明（`style.css:2310-2336`）看不到原生 textarea 选区。
- **最小修复思路**：`selectAll()` 末尾给整篇画选区（可复用 `paintBand(0, total)` 或按挂载块逐块 `paintBand`，并在滚动/重挂载时保持；`MutationObserver` 里已有 `if (spanSel) drawSpan()`，可增加 wholeDoc 重绘）；调用 `drawCaret()` 隐藏旧 caret；专注模式下 `wholeDoc` 时保留整篇不压暗（或显示选区高亮而非灰掉）。补 Chrome DOM 断言：⌘A 后 `overlay` 有选区元素、caret 隐藏。
- **置信度**：确认（代码路径静态；未在真 Tauri 窗口截图，Chrome 中 proxy 样式与逻辑相同）。

### [UX-09] 表格块一旦被编辑重渲染，列宽手柄与单元格选区监听全部失效（`tableWired` 标记留在复用的 `.blk` 上）
- **用户可见症状**：表格初次渲染时列右缘有可拖手柄、可拖选单元格；一旦在表格里打字/加行/对齐/拖列宽（触发该块 `innerHTML` 替换）后：列宽手柄消失，单元格框选高亮不再响应；滚动出视口再滚回来或切标签后才恢复。定义变更导致 `refreshMounted()` 重渲染同样失效。
- **最小复现**：含表格的文档 → 在任一单元格输入一个字符 → 观察列右缘手柄消失、拖选单元格无高亮。
- **实际 vs 期望**：`wireTable`（`main.ts:7294-7318`）在 `.blk` 上写 `el.dataset.tableWired='1'` 后早退；`virtual.ts:891-913` `patchBlocks` 复用同一个 `.blk` 元素，只 `el.innerHTML = htmls[k]`（第 910 行），`dataset` 保留 → 再次 `onMount` 调 `wireTable` 直接 return；旧 `<table>` 及其 `.col-resize` 子节点和 pointerdown 监听已随 `innerHTML` 销毁。期望 `patchBlocks`/`refreshMounted` 后重新给新表格挂手柄与监听。
- **根因**：`main.ts:7295` 把「已接线」标记放在跨重渲染存活的 `.blk` 上，而不是放在每次重建的 `<table>` 上或随 innerHTML 一起清掉；`wireTable` 也没有在 `el.querySelector('table')` 变化时重置。
- **最小修复思路**：改为在 `table` 元素上打标记（`table.dataset.wired`）或 `onMount` 时先 `delete el.dataset.tableWired`/直接不早退（重复挂 listener 前先克隆替换或检查 `table.dataset`）；`patchBlocks` 替换 innerHTML 后清 `el.dataset.tableWired`；补 Chrome DOM 断言「输入后 `.col-resize` 仍存在且拖选仍高亮」。
- **置信度**：确认（代码路径）。

### [UX-10] 单元格里的转义竖线 `\|` 会让所有表格行列计算错位：加行多一列、右侧插列把原单元格劈成两列
- **用户可见症状**：表格单元格含字面 `|`（GFM 写法 `\|`）时：右键「下方加一行」加出来的行比表头多一列（渲染出 3 个 `<td>`，表头只有 2 个，错位）；「右侧加一列」会把 `甲 | 乙` 这一格从 `\|` 处劈成两列（原内容「乙」被挤到新列，列顺序/表头全乱）；Tab 跳格序列也按错误列数走。
- **最小复现**：
  ```md
  | 甲 \| 乙 | 丙 |
  | --- | --- |
  | 1 \| 2 | 3 |
  ```
  - `tableAddRow(src)` → 末行 `|  |  |  |`（3 格）；真实渲染该行 3 个 `<td>`，表头 2 个 `<th>`。
  - `tableInsertColAt(src, 0)` → `| 甲 \|  | 乙 | 丙 |\n| --- | --- | --- |\n| 1 \|  | 2 | 3 |`；真实渲染表头变成三列：`甲 |`、`乙`、`丙`（原第一格被劈开）。
- **实际 vs 期望**：期望按 GFM 单元格语义把 `\|` 视为格内字面字符，原表 2 列加一行仍是 2 列，右侧插列得到 `| 甲 \| 乙 |  | 丙 |`，不拆分已有单元格。
- **证据**：`/tmp/audit-ux/probe/blocks` 实测输出（见审查记录）；`web/src/markup-edit.ts:16-43` `rowCellRanges` 只按 `line[i] === '|'` 切分，不判断前一个字符是否为未转义 `\`；`tableAddRow`/`tableInsertColAt`/`tableCellOffset`/`tableMerge` 全部依赖它。
- **最小修复思路**：`rowCellRanges` 扫描时识别前导奇数个反斜杠的 `\|` 不作为分隔符（同时跳过行内代码里的 `|` 若需严格 GFM）；所有表操作共用同一 cell 解析器后补转义竖线/代码内竖线测试。
- **置信度**：确认（真实 `render_block` 对照）。

---

## P3（打磨 / 边界 / 可访问性变体）

### [UX-11] 列表 Enter 的两个边界：`1)` 有序标记完全不续写；在带嵌套子列表的父项末尾按 Enter 会把子列表「过继」给新空项
- **复现/实测**（`tryListEnter` 纯函数 + 真实渲染）：
  - `1) foo`、`1) foo\n2) bar` 在行尾（caret 6）按 Enter：`tryListEnter` 返回 `null`，`handleEnter` 落到「LIST 块软换行」默认插入裸 `\n` → 仍是同一列表项续行（换行不显示），**永远不产生第二个列表项**。真实 `render_block` 确认 `1) foo\n2) bar` 被 comrak 解析为 `<ol>`（kind 7），与 `1.` 等价合法。
  - `- 父项\n  - 子项` caret 4（「父项」末尾）按 Enter → `tryListEnter` 返回 `"- 父项\n- \n  - 子项"`，新空项成了子列表的父项，原「子项」被过继。任务项同理（`- [x] 父任务\n  - [ ] 子任务` 在父项末尾 Enter：新空任务带走子任务）。
- **根因**：`web/src/list-enter.ts` 的 `LIST_RE` 只匹配 `\d+\.`（不接受 `\d+\)`），`tryListEnter` 只按单行切分，没有把后续缩进子列表视为当前项的子树。
- **最小修复思路**：`LIST_RE` 支持 `\d+[.)]` 并保持 marker 类型/递增；光标在项内容末尾且其后紧跟更深缩进的子列表时，把新项插到整棵子树之后（或至少保留父子层级：新项放在子列表后同缩进），并把光标放到新项内容。补两条纯函数断言（`1)` 续写、嵌套父项 Enter 不改父子关系）。
- **置信度**：确认（纯函数 + 真实渲染探针）。

### [UX-12] 校准探针用 `--md-font` 而非正文实际字体 `--md-body-font`；更换正文字体后初始 `charsPerLine` 仍按默认无衬线计算
- **说明**：`virtual.ts:293-311 calibrate()` 的探针 `font-family:var(--md-font)`；而 `#content` 实际字体是 `var(--md-body-font, var(--md-font))`（`style.css:4424`）。选宋体/Georgia/帕拉提诺后，若首屏没有 ≥6 行段落样本（打开时滚动在文中、首屏是大量标题/表格/图片/短段落），`recalibrate()`（`:533-560`）不会修正，`charsPerLine` 沿用按默认字体测的宽度，后续段落/列表估算系统性偏差；仅当首屏有足够段落且 `scrollTop <= 3*clientHeight` 才自愈。
- **最小修复思路**：校准探针与 `#content` 用同一字体变量（`var(--md-body-font, var(--md-font))`）；`deriveCharsPerLine` 样本不足时不要置 `calibrated=true`（让后续挂载的段落样本可继续校正，或改成可重试）。P3（依赖场景；未单独做实测截图）。
- **置信度**：静态确认（代码）。

### [UX-13] 旧版非预设字号（如 17/22px）在「阅读排版」四个字号按钮上无选中态
- **说明**：旧 P3-06 修了行距/段距/版心下拉的「当前 X」回显，但字号仍只有 `[15,16.5,18,20]` 四个按钮（`ui.ts:548-567`），`paintReading` 只做 `b.value === r.fontSize`（`:644`）；`loadReadingViews` 允许 `fontSize 10–48`（`main.ts:554-565`）。升级用户 17px 文档四个按钮全不亮，点任一个即被覆盖为预设值。P3 一致性小缺口，可与 P3-06 同修（加「当前 17px」按钮或改成下拉/滑杆）。
- **置信度**：确认（代码）。

### [UX-14] `[[toc]]` 块渲染成 `nav.toc-live` 后失去 `data-src`：激活该块时光标/点击映射为 null（光标消失、点击落到块首），无法用鼠标定位编辑 `[[toc]]` 源码
- **说明**：`fillLiveToc`（`main.ts:7424-7452`）`el.replaceChildren(box)` 把 Rust 输出的 `<p data-src="0:7">[[toc]]</p>` 整个替换为 `<nav class="toc-live">`，块内不再有 `[data-src]`；`pointToSource`/`sourceToDom` 依赖 `[data-src]` → 点「目录」标题等非按钮处 `domToSource` 返回 null、`activateAt` caret 0、`caretRect` null（光标隐藏）；在块内输入后 `onMount` 因 `src.trim() !== '[[toc]]'` 停止替换才显现源码。P3（有明确工作流：删除/修改 toc 只能用源码模式或撤销）；期望保留一个带 `data-src` 的 `.toc-source` 包裹层或提供右键「编辑源码」。
- **置信度**：静态确认（代码）。

### [UX-15] 外观设置的 `onSetReading` 在设置页打开期间直接改当前文档并写 localStorage，点「取消/关闭」不回滚（与标签/其它设置的事务语义不一致）
- **说明**：`ui.ts` 的阅读控件 `onSetReading`（`main.ts:5096-5102`）立即 `applyReading` + `rememberReading` 并落 localStorage；设置页 `onAbandon`（`main.ts:5068-5085`）只还原 `settings/prefs/reading` 中 `t.reading` 的当前值，但字号/行距/版心已写入 `readingViews[path]` 并应用；新建的未保存文档 `t.path=''` 时 `rememberReading` 直接 return（不持久化），关闭后当前文档仍保留改动。设置页自己写明「只改当前这篇，马上生效，不跟应用设置一起保存」，属半文档化行为，但点右上「关闭（不保存）」仍保留阅读排版改动，容易让用户误解「取消」范围。P3 文案/事务一致性建议。
- **置信度**：静态确认（代码）。

---

## 疑似 / 未证实（需真机或更多验证，不计入上面结论）

1. **打字机模式 + 新建块未挂载时首帧光标**：`applyEdit` 后 `scheduleDrawCaret` 在 rAF 画光标；若 `drawCaret` 时 `v.nodeAt(activeBlock)` 尚未取回（新块/滚动后未挂载），进入 `!blk` 分支隐藏 caret；`loadSegment`/`onMount` 完成后没有 `scheduleDrawCaret`，理论上要等下一键才重画。实际 IPC 往返通常在首帧内完成，未在真 Tauri 窗口复现，标记待验证。
2. **`enhanceWikilinks` 对转义 `\[\[…\]\]` / 行内 HTML 里的 `[[…]]` 也转成可点双链**：`enhanceWikilinks`（`main.ts:7646-7686`）只在文本节点上正则匹配 `[[…]]`，不走源码语义；`\[\[不是双链\]\]` 渲染文本是 `[[不是双链]]`，会被误识别；`<kbd>[[x]]</kbd>` 同样。以及增强后的 `<a class="md-wikilink">` 无 `data-src`，`syncInlineReveal` 无法展开 `[[ ]]`（`isInlineMarkEl` 不含 A，且无 data-src）。源码推断，未在真机验证影响面。
3. **`foldEqIn` 的 `src.indexOf(p.full, from)` 在源码含同名文本/链接 URL 时可能错位**：文本节点的 `==x==` 可能在源码中先出现在 URL/属性/前面的代码文字里；`from` 单调但按渲染文本节点顺序取 `indexOf`，遇到 `[==x==](https://…==x==…)` 类输入可能把 `<mark data-src>` 指向 URL 内。理论边界，未构造真复现。
4. **`applyEdit` 后 `queueMicrotask` 清图片选中导致拖完手柄后选中态丢失**（`main.ts:3249-3251`）：拖列宽/图宽提交后 `selectedImg` 的 `<img>` 被 `innerHTML` 替换 → `clearImageSelection()` 移除手柄；用户需重新点选图片才能再拖。行为上可能是预期的重渲染清理，未定性为缺陷。
5. **导出 PNG 分页按块高 8000px 分组但用 `offsetHeight`（不含折叠 margin），与 `groupHeights` 假设的视觉高度有偏差**（`exporter.ts:78-107`）：可能某页略高于 8000 触发 canvas 上限或分页点偏移；未在长稿实测。
6. **`deriveCharsPerLine` / `recalibrate` 只在 `scrollTop <= 3*clientHeight` 且首屏 ≥6 行段落样本时执行**；打开即滚到中部的长文（恢复滚动位置）或首屏不是段落的文档不会校正；与 UX-07/UX-12 同源，未单独量化。

---

## 证据文件清单（均在 `/tmp/audit-ux/`）
- `probe/blocks`（只读渲染探针，链接仓库预编译 `libmo.rlib`；源码 `probe/blocks.rs`）
- `out/caret.json`、`out/debug.json`：长链接/长图/空单元格/折行表格的 `sourceToDom`/`domToSource`/`caretRect`/`pointToSource` 逐偏移实测
- `out/height.json`、`out/h2.json`：真实样式下的块高 vs `estimateHeight` 对照（默认 + 4 组阅读设置）
- `out/export.json`：编辑器 vs PNG 台 vs 导出 HTML iframe 的宽度/字体/行高/标题间距实测
- `out/export2.json`：`==高亮==`/`[[双链]]`/`[[toc]]` 编辑器与导出 HTML 对比
- 复跑：`node /tmp/audit-ux/serve.mjs` 起 1420（审查结束已停）；`node /tmp/audit-ux/gen-h2.mjs` / `gen-caret-data.mjs` 生成数据；Chrome headless 打开 `/@fs/tmp/audit-ux/site/*.html`。
