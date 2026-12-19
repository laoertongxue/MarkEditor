# 编辑 / 所见即所得 深挖审查（2026-12-18）

> **第六批（第三轮：第二轮残留清零）**：见 [`editor-wysiwyg-deep-round3.md`](editor-wysiwyg-deep-round3.md)——修复 `<details>/<div>` 含空行容器并块+折叠高度 remeasure+展开态跨重渲染保活；估算器 EST-02..09（真实 Rust meta × 真 Chrome 72 fixtures 多数 ±0.6px）；表格 F-06/F-09/F-10/F-11/F-12（容器/嵌套表安全降级、colspan 插列、内联保真、表尾 mo-cols、只读）；Rust R-05/R-08-11/R-12/R-13/R-14/R-15 + 空编辑短路 + fuzz bad=0；嵌套行内展开保真、burst 来源/切标签边界、纯图/空标题/空列表/空任务/空引用 caret 与 IME。残留见该文档 §3。
>
> **第五批（第二轮深挖）**：见 [`editor-wysiwyg-deep-round2.md`](editor-wysiwyg-deep-round2.md)——6 路深挖（输入/表格/导出/ Rust/UX/真机）确认 60+ 项；本轮已修 HTML 块 data-src/光标、空块与模板光标、全选失焦/撤销丢焦点、foldEqIn 源感知与 foldMarks、导出公式/TOC/表宽/PNG color-mix 与专注透明度、跨表头合并错列、表格短分隔/全破折号数据行/无外竖线加行/CRLF/rowspan/colgroup 宽度、Rust CRLF defs panic/容器假定义/用户脚注区、估算器 mo-cols 行；残留清单与真机记录见该文档 §1–§3。
>
> **续报（2026-12-18 第二/三/四批）**：第二批完成 **光标-源码映射专项**（UX-01 / B-08：长 URL、HTML 实体、反斜杠转义、行内 HTML，见 [`verify-caret-mapping.md`](verify-caret-mapping.md)）；第三批完成 **Rust defs/comrak 对齐、围栏/scrub/outline、撤销 burst 合并、表格语义与交互、导出/排版/估算器/全选视觉**；第四批完成 **用户两张真机截图新增问题（真实中文 IME 预编辑/选区/候选窗/原始拼音误入文档 + 标题入口光标/拖动手柄）**。详见 [`verify-deep.md`](verify-deep.md)。

> 目标：不是重复旧 81 条，而是把「打字、光标、选区、IME、块结构、表格、代码/公式、虚拟滚动、保存/撤销、渲染与编辑一致性」再往下挖一层，找真正会在日常写作里硌手甚至丢数据/丢字的问题。
>
> 基线：`main` @ `27794db`。方法：**5 路独立深挖**（Rust 内核、前端输入/IME/光标、块命令与结构化 Markdown、渲染/排版/导出、真机窗口）+ 主审自己用真实 `comrak`/`Editor` 探针复核关键结论。各路线只读审查，未改仓库；原始报告（含逐条 file:line、最小复现、证据路径）在 [`raw/`](raw/)：
> [`core.md`](raw/core.md) · [`input-caret.md`](raw/input-caret.md) · [`blocks.md`](raw/blocks.md) · [`ux.md`](raw/ux.md)。真机路线受桌面前台频繁切换影响，只采信约 2 分钟干净窗口，结论按候选/已确认标注。
>
> 本轮落地两批修复（§3）：第一批高优先级热修 + 第二批光标-源码映射专项；用真实 Rust `Editor`、真实浏览器 mock 后端 E2E（`/tmp/audit-input/` 脚本，真 Chrome + 真 `main.ts`）、真实 Rust 渲染输出 fixture + 真 Chrome DOM 测试与纯函数测试复核。

## 0. 后续批次修复总览（本报告 §1 的"未修"标记已被后续批次覆盖）

| 原编号 | 问题 | 状态 |
|---|---|---|
| CORE-05/06/07/09/10/11/13/14 | 链接定义对齐 comrak、脚注 AST 编号、HTML 结束标记后 defs 陈旧、scrub 正文 ZWSP、outline 纯文本、撤销粒度 | ✅ 已修（295 Rust tests；fuzz 160×80×3 bad=0）；CORE-15 混合 EOL 未做 |
| UX-02 / B-14 | 表格列宽 `mo-cols` 被拆成 HtmlBlock 幽灵块；`\|` 转义错列 | ✅ 已修（Rust 并块 + 表格解析重写 + 真 Chrome 断言） |
| UX-03 / B-21 | 表格内 Enter 拆坏表格 | ✅ 已修（单元格内 `<br>`） |
| UX-04 / B-15 | 合并单元格变字面 HTML、丢内联/表头/对齐、合并后操作失效 | ✅ 已修（保留内联/`<th>`/对齐/colgroup，HTML 表支持加行/插列/删行/Tab/列宽；二次合并/对齐安全降级） |
| UX-09 | 重渲染后表格列宽手柄/选区监听丢失 | ✅ 已修（WeakSet<table> 身份重绑；右键保留 cellRange；切标签清选区） |
| B-13 / B-20 | Tab/右键加行加列光标落尾 `|` 外/前导空格前、首格 Shift+Tab 移出焦点 | ✅ 已修（tableNav/tableCellStart + 右键 caret 回调） |
| UX-05 | 阅读排版在 HTML/打印/PDF/PNG 丢失、四端版心与标题间距不一致 | ✅ 已修（真 Chrome 105 断言；打印随纸张宽有取舍） |
| UX-06 | 导出漏 `==高亮==`/`[[双链]]`/`[[toc]]` 后处理 | ✅ 已修（render-post 统一进 HTML/打印/PNG；独立双链 href="#" 仅可读） |
| UX-07 | 估算器引用/callout/嵌套列表/缩进围栏/折行表格/长 URL/24px 偏差与标定污染 | ✅ 主项已修（新 meta 字段 + 公式 + 校准；内联固定高度 HTML 仍估不准） |
| UX-08 | ⌘A 无可见选区、专注模式整篇压暗 | ✅ 已修（whole-selected 选区带 + 专注不压暗 + 方向键退出） |
| CORE-13 | 撤销每键一步 | ✅ 连续单字输入/退格合并为一次撤销（多字 IME commit/粘贴不合并） |
| 截图新增 | 真实中文 IME 组字时原始拼音误入文档/预编辑被旧字覆盖/候选窗与光标错位；大纲/块入口 raw 0 插到 `## ` 前；拖动手柄像脏点 | ✅ 已修（详见 §3 与 [`verify-deep.md`](verify-deep.md) §4；真机 Sogou 实测 `第修复四节：表格` 落盘，见 `evidence/ime-*.png`） |
| 真机 E2E 新发现（Round 3） | 长文 `out.full` 结构编辑后当前标签 `t.blocks/t.u16` 未更新：切到另一长文再切回恢复旧块表（meta 321 vs 源 322），下一键按旧 `u16_start` 写错位置 | ✅ 已修（`applyEdit` full 同步 `t.blocks/t.u16` + 守卫；真机双长文切回复测 meta 322/滚动恢复/Z 落正确位置，见 verify-deep） |

## 1. 最该先看的问题（按用户可感知严重度）

### P0 —— 会让人以为编辑器坏了 / 打开即崩

1. **空文档/删空全文后打字死亡**（CORE-01 = INPUT P1-1 = B-01）✅ **已修**
   - 现象：新建后先敲一个空格再打字、单字符 Backspace 删空、`⌘A` 后 Backspace 清空、`⌘Z` 回到 0 块——之后键盘输入全部只进透明 textarea，文档不变、光标消失、Enter 也无效；点一下正文才恢复。
   - 根因：Rust 对 0 块文档返回 `block_count:0`，前端 `applyEdit` 仍置 `wholeDoc=false, activeBlock=0`；`commitInput` 查 `blockMeta(0)` 为 undefined 直接 return；`drawCaret` 无块可画。Rust 侧输入空格也会得到 `full:true, meta:[]`，不进入空编辑态。
   - 修：`applyEdit` 收到 `block_count===0` → `beginEmptyEdit()`（整篇空态 + 整篇提交）；后台标签同样置空态；`beginEmptyEdit` 加 rAF focus 兜底。
2. **含孤立 `\r`（老 Mac CR / 粘贴进未规范化文本）导致打开 panic、块范围越界重叠**（CORE-02）🔧 **本批 Rust 修复**
   - 现象：`Editor::new("a\nb\rc\n")` 等会 `block 0..7` 越界 panic（`open_document` 调 `meta()`）；CR-only 整篇重复渲染、两个块同一范围、定义全丢。`Editor::new` 只按 `\n` 切行，但 comrak 认 `\r` 为换行；`normalize_eol` 对 LF 文档原样返回，插入 `\r`/`\r\n` 也会混合/越界。
   - 修：载入时把孤立 CR 规范化为 LF（保留 CRLF 字节）；`normalize_eol` 在 LF/CRLF 文档都统一插入换行；见 §3。

### P1 —— 日常高频，明显破坏"所见即所得"

3. **从源码模式切回 WYSIWYG 后直接打字无效**（INPUT P1-2）✅ **已修**
   - `leaveSourceOnlyState` 把 `activeBlock=-1` 后没人重新激活；proxy 有焦点但光标不显示、输入被 `commitInput` 丢弃，只能点一下正文。修：按源码光标（`srcMode.selectionStart`）定位并 `activateBlock`，空文档走 `beginEmptyEdit`。mock E2E：切回后输入 `XYZ` → 文档 `XYZhello world`。
4. **分栏下右侧 WYSIWYG 打字后左侧源码基线过期 → 再在左侧打字按旧偏移写错位置**（INPUT P1-3）✅ **已修**
   - 实测 `hello world` 后点左侧末尾输 `!` → 落到 `hello! world`。修：`commitInput` 在 `srcModeOn` 时同步 `t.fullRaw/srcRaw/srcNorm/srcMode.value`（保留源码选区映射）。E2E：`hello world!`、`hello world!??` 正确。
5. **长 URL / 长行内 HTML / HTML 实体让整段光标/点击/选区失效**（UX-01 = B-08）✅ **已修（第二批专项）**
   - `caret.ts::align` 贪心跳过 >64 字符就放弃；`deepestSrcEl` 把图片/链接当最深元素但无文本；`&copy;`/`&mdash;`/`\*`/行内 `<b>` 这类源码与可见文本不逐字对应的位置映射整段偏移到段尾。实测长链段落 110 偏移中 7 个 null、点击链接前后 7 字符全 null（`activateAt` 回退 offset 0 → 点尾巴插段首）；长图段落 119 偏移全 null；`x &copy; y` 的 `map=[0,1,10,10,10,10]`。
   - 修：新增 `caret-project.ts` 做源码→可见文本投影（实体/转义/行内 HTML/链接/图片/代码跨度/自动链接），`align` 优先精确投影，`sourceToDom` 按 token 区间吸附且失败逐级回退祖先；`deepestSrcEl` 跳过无文本 `<img>`/空锚点。真实 Rust 渲染 fixture + Chrome 全偏移验证：`sourceToDom`/`caretRect` 0 null、每个可见字符 `pointToSource` 命中、边界往返正确（151 条浏览器断言全过）。细节见 §3「第二批」与 [`verify-caret-mapping.md`](verify-caret-mapping.md)。
6. **结构编辑（Enter 拆段 / 删空行 / 粘贴多行）返回整篇所有块 HTML + meta，前端把整篇挂成 DOM**（CORE-03 = INPUT P2-4）🔧 **本批 Rust 修复**
   - 真实 `Editor` 500 段中段 Enter：`full=false, html=501 块（5.3MB）, meta=501`；前端 `patchBlocks` 给每个未挂载块建 DOM，虚拟滚动失效、onMount 全量跑。44000 块实测单键 0.37ms → 拆段 183ms / 撤销 186ms / 合段 193ms。
   - 修：`EditOut.full` 改为覆盖整篇重建（`win_from==0 && win_old_len==old_n && win_new_len==new_n`）即 `true` 且 `html` 为空，前端 `setBlocks(meta)` 只按视口重取。
7. **非 ASCII 脚注标签全部失配**（CORE-04）🔧 **本批 Rust 修复**
   - `render.rs` 用原始 `d.label` 拼 `#fn-笔记`/`id="fn-笔记"`，comrak 实际 percent-encode 为 `#fn-%E7%AC%94%E8%AE%B0` → 编号错、定义块残留自引用 sup/缺 `value`/backref。中英文混合笔记很常见。
8. **表格内按 Enter 直接破坏表格**（UX-03 = B-21）✅ **已修**
   - 原 `enterKeepsSoftNewline` 把 TABLE 归入默认软换行：表头格 Enter → `| 甲\n | 乙 |` 整表降级为一个 `<p>` 字面文本；数据行 Enter → 残行/空 td。修：`applyTableEnter` 在数据格内插入 `<br>`（GFM 单元格合法 HTML；真实 render 探针确认保留 table/th/br），行尾竖线外不动作、不默认换行。
9. **CJK 标点/空白让行内格式不生效**（B-10 + 主审探针）✅ **已修（本批重点）**
   - CommonMark 定界规则：`中**「引用」**文`、`中**文字。**文`、`x**(hello)**y`、`** hello **` 全部渲染字面 `**`；选中带尾空格/引号点 ⌘B 得到 `**hello world **` 而非加粗。修：`inline-format.ts` 重写——选区首尾空白不入标记；标点紧邻文字时自动把不参与定界的边界标点移到标记外（`中「**引用**」文`），极端全标点/含标记字符退化 `<strong>/<em>/<del>`（可再次 ⌘B 解包、clearFormat 可清）；`***both***` 按斜体不再变 `****both****`；行内代码按反引号长度选围栏并补空格；链接文字转义 `[]`；高亮含 `=`/换行退化 `<mark>`。真实 comrak 探针验证每个输出都按预期生成 strong/em/del/code/mark。
10. **斜杠 `/` 与 `[[` 菜单按 Enter 永不生效**（B-05）✅ **已修**
    - `onKey` 先处理 Enter 拆段再去 `handleSlashKey/handleWikilinkKey`，Enter 被吃掉留下 `/h1`、`[[Note`；只能 Tab/鼠标选。修：先补全菜单后 Enter；mock E2E `/h1`+Enter → 文档变 `# `。
11. **拖动重排块：一次撤销会重复/丢块；下拖到相邻块是 no-op、拖不到文末；最后块上移缺空行粘连**（B-04）✅ **已修**
    - 原实现两次 edit + 旧偏移插入/删除。新 `block-move.ts::planBlockMove` 以一次 edit 重排区间内容，按位置保留空行分隔与 CRLF，支持任意 from/to（含文末）。单测覆盖下移相邻/到文末/上移/文末换行/CRLF/含空行代码块。
12. **空列表项 Enter 不退出列表；`1)` 有序列表不续写；父项行尾 Enter 把嵌套子列表过继给新空项**（B-06 + UX P3）✅ **已修**
    - 新 `list-enter.ts`：支持 `1)` 并保留分隔符；空项 Enter 变成列表外新空段（ZWSP 占位），不把光标粘回上一条；父项行尾 Enter 把新项插在嵌套子列表/续行之后；单测 12 组。
13. **任务列表 CSS 误杀混合列表**（主审真机截图发现）✅ **已修**
    - `#content ul:has(> li > input[type='checkbox']) { list-style:none; padding-left:0 }` 让「普通项 + 任务项」同一个 `ul` 的普通项也丢圆点、失去缩进（真机截图 `普通项一/二` 无圆点，嵌套子项却有）。修：删掉 ul 层规则，只保留 `li:has(> input)` 自身去圆点；混合列表普通项保留 disc，纯任务列表仍无圆点。浏览器 DOM + export CSS 断言覆盖。
14. **跨块选区与原生粘贴/IME/命令竞态**（INPUT P1-4）✅ **已修主要路径**
    - 旧 `spanSel` 在纯文本粘贴/IME/undo/块命令后残留，下一键按旧偏移删错字。修：`onInput` 清 span；纯文本粘贴若有 span 走 `replaceSpan`；`doUndo/doRedo/runInline/runBlockCommand` 清 span；跨块行内格式改为仅普通段落（否则会 `**- a\n- b**` 包坏列表/标题；不再静默毁块，提示逐块选择）。
15. **源码模式 IME 无守卫**（INPUT P1-5）✅ **已修**
    - `srcMode` 输入原来每键直接 `commitSource`，拼音 `n/ni` 进文档与 undo。加 compositionstart/end 标记，组字中不提交，`compositionend` 提交最终值一次。
16. **切回滚动位置不同的标签时，目标块未挂载 → `activateBlock` 静默 return，proxy 残留上个标签文本，下一键串写**（INPUT P1-6）✅ **已修（静态+代码路径）**
    - `gotoTab` 先恢复 `scrollTop` 再 `setBlocks`（首轮 update 直接取目标视口）；`activateBlock` 找不到节点时 `await v.scrollToBlock(index)` 重试。未做专门双长文滚动标签 E2E。
17. **减弱动效下欢迎页「新建/示例」点完没焦点**（INPUT P2-3）✅ **已修**
    - reduce 下 `* { transition-duration:.01ms }` 让 `visibility` 参与过渡，同 tick focus 被拒。`beginEmptyEdit` 下一帧再 focus；无头 Chrome 默认 reduce，t02 E2E：active=proxy、输入 `hello` 入文档、Enter 正常。
18. **跨块 ↑/↓ 把目标块钉到视口顶端，每按一次页面滚一次**（INPUT P2-1）✅ **已修**
    - 新增 `Virtualizer.ensureBlockVisible`：目标已在可视区（留 12px 边距）不动，否则最小滚动；`moveToBlock/crossHorizontal` 用它，jump/查找仍用 `scrollToBlock`。E2E：30 段 `scrollTop` 0 按 ↓ 保持 0；虚拟 DOM 3 断言覆盖「已可见不动 / 视口外滚动并挂载 / 再调不动」。
19. **普通段落边界 Backspace/Delete 无法合并**（INPUT P2-2）✅ **部分修复**
    - 新增 `tryBlockMerge`：段首 Backspace / 段尾 Delete 删除相邻普通段落间空行并合并（单次 edit）；E2E：`hello\n\nworld` 在第二段首 Backspace → `helloworld`、1 块。**仅普通段落**；标题/列表/引用/代码等结构块边界仍不处理（避免猜语义破坏结构），留后续。
20. **代码/HTML/公式块仍执行块/行内命令**（B-07）✅ **已修（本批范围）**
    - `runBlockCommand` 拒绝 CODE/HTML 与 `$$…$$` 公式块；`runInline` 拒绝 CODE/HTML 与公式块并先 `await lastEdit`（避免刚打字立刻 ⌘B 在旧偏移插 `****`）；`runBlockCommand` 队列内用活 `caretRaw`；`runBlockCommand/runInline` 清 span。
21. **真机候选：段尾 Enter 拆段错位，随后 `- ` 把上一段变列表**（LIVE-01，**未修，待干净环境复测**）
    - 真机一次复现：新文档 `# 我的标题` Enter → 输入 `正文段落，测试 **加粗** 与 \`代码\`` → Enter → 输入 `- `，原段落整段变成列表项，草稿源码在标题后 4 个换行且 `- ` 在原段前。怀疑行内格式后 proxy 选区/自动补全与视觉不同步（或合成输入干扰）；只复现 1 次，环境被前台切换污染，未定根因。与 B-05/B-09 的代理选区/快捷键竞态相关，优先在干净真机按最短路径复测。
22. **表格列宽拖动完全不生效且污染正文**（UX-02，**未修**）：`tableSetColWidth` 追加 `<!-- mo-cols: … -->` 紧贴表格被 Rust 拆成 Table+HtmlBlock 两个块；Table 块读不到列宽，HtmlBlock 渲染空但占 ~48px；每次拖动多一块/多注释。需把列宽注释并入 Table 块或改为渲染器支持的机制。
23. **合并单元格整表变原始 HTML 字面**（UX-04，**未修**）：`tableMerge` 输出 `<td colspan>**粗体**</td><td>[链接](url)</td>`，强调/链接不渲染、`<th>`/对齐丢失、`isTable(merged)=false` 使后续加行/列/对齐/Tab/列宽全失效；在 `</table>` 后还追加字面 `|  |`。需在合并时保留 Markdown 内联/对齐或明确降级策略。
24. **HTML 导出/打印/PDF/PNG 与编辑器不一致**（UX-05/06/07，**未修**）：阅读排版设置（字号/行距/段距/字体/版心）为根内联变量，`stageDocumentHtml` 不导出 → 导出恢复默认；编辑器绝对定位块与导出普通流 margin 折叠导致标题间距/版心不同；导出舞台漏 `foldEqIn`（`==高亮==` 字面）、`enhanceWikilinks`（`[[双链]]` 字面）、PNG 路径漏 `[[toc]]` 替换。需要在导出前把阅读变量写入舞台/根并跑同样后处理。
25. **估算器系统偏差**（UX-07，**部分旧修覆盖仍偏**）：默认 16.5/1.8/18/744 实测：引用 −19~−48px、callout −20px、嵌套列表 −26px、缩进 2 格围栏 +47px（`meta_of starts_with` 未 trim）、折行表格 −24px、长 URL 段落 +59px（`meta.chars` 是源码字符数）、24px 字号段落 −41px、原始 HTML −32px；`recalibrate` 也用源码 chars 反推，首屏长 URL 会污染 cpl。
26. **全选无可见选区且专注模式整篇压暗**（UX-08，**未修**）：`⌘A` 只设 `wholeDoc=true`，proxy 透明、无选区高亮；旧光标仍闪；专注模式所有块 opacity .3。应给整篇选区一个明确 overlay/或至少状态栏+选中背景提示，并在全选时暂退专注压暗。
27. **表格被编辑重渲染后列宽手柄/单元格选区监听丢失**（UX-09，**未修**）：`tableWired` 标在复用 `.blk` 上，`patchBlocks` 只换 innerHTML，`onMount → wireTable` 见标记早退；滚出再回才恢复。
28. **表格转义竖线 `\|` 导致行列错位**（UX-10 = B-14，**未修**）：`markup-edit.ts` 按字面 `|` 切格；`tableAddRow` 2 列表加出 3 格行，`tableInsertColAt(0)` 把 `甲 \| 乙` 劈成两列。
29. **HTML 粘贴→Markdown 丢内容**（B-16，**未修**）：真实 Chrome `htmlToMarkdown`：图片消失、任务勾选态丢失、嵌套列表展平、合并表丢列、代码语言丢失、`<br>` 变软换行。
30. **双击选词/三击选段不存在**（INPUT P2-6，**未修**）：正文 mousedown 全 preventDefault，无 `dblclick`/clickCount 处理；双击只能重定位光标。
31. **行内标记展开后一打字就收起再展开，文字左右抖动**（INPUT P2-7，**未修**）：`drawCaret` 在 `imeHasOverlay()` 时 `clearInlineReveal()`，每个 ASCII input 先 pending 再回包，展开的 `**`/`` ` `` 在每个按键间闪动。
32. **撤销粒度每键一步 / 上限 1024**（CORE-13 = INPUT P3-1，**未修**）：打完一个词按 ⌘Z 只退最后一个字符；长会话 1024 步后更早历史丢；可考虑按输入 burst/词合并。
33. **其它 Rust 内核已确认问题**（详见 [`raw/core.md`](raw/core.md)，**未修**）：
    - CORE-05/06/07：链接定义扫描与 CommonMark 不一致（多行/转义/缩进代码/表格后脚注定义被吞/假定义让普通 `[a]:` 变链接），coverage oracle 500 文档 197 份有空洞。
    - CORE-08/09：`[^a b]` 空格标签、脚注编号盲扫行内代码/围栏/转义/FM。
    - CORE-10：HTML 结束标记（`-->`/`</script>` 等）被编辑后 defs 陈旧；fuzz 1200 seeds×120 steps 唯一失败类（78 seeds）。
    - CORE-11：scrub 历史改写剥离正文 ZWSP；`hello\n\nx\u200b` 不 scrub。
    - CORE-12：围栏块 `meta.lines` 未处理前导空格；另一种 4 反引号/3 反引号二次解析让内容行从 WYSIWYG 消失。
    - CORE-14：大纲纯文本丢下划线/Setext/引用式链接/脚注/HTML/残留 `*`。
    - CORE-15：混合 EOL 插入可产生 `\r\n\n`/`\r\n\r\n`（本批 normalize_eol 一并加固）。
34. **其它前端细节**（详见 [`raw/blocks.md`](raw/blocks.md)、[`raw/input-caret.md`](raw/input-caret.md)、[`raw/ux.md`](raw/ux.md)，**未修**）：
    - B-02 方向键跨块进入带行首标记块时 `raw=0`，打字插到 `- ` 前变 `x- item`；向左进代码块落闭合围栏后。
    - B-09 块命令/斜杠插入后光标总在模板末尾（`/code` 后打字 → ``` ```\n\n```const x``` 围栏破坏）。
    - B-12 clearFormat 边界/跨 span 会留下不配对标记、不认 `_`/`__`（已补 HTML 标签识别）；B-13 表格 Tab/右键加行光标在尾 `|` 外、下一格落前导空格前；B-15 合并表后菜单失效；B-17/B-18 callout/setext 转换残留；B-19 高亮跨粗体/链接/代码/软换行不折叠；B-20 有序列表 Tab 2 空格不够嵌套、普通段 Tab 两次变缩进代码块；B-22~B-26（同源图片一起改宽、带 title/括号 URL、ragged 表格、多步 undo、纯文本粘贴 span、ZWSP 段内 `/` 不弹等）。
    - INPUT P2-5：`applyEdit(expectInput=undefined)` 的 undo/redo、mutateBlock、insertAtCaret、replaceSpan 等在途时继续打字会被回写/拉回复选区（本批仅修 runInline/runBlockCommand 快打-快捷键；其它仍未统一传 expectInput/入队算偏移）。
    - INPUT P3：源码模式 ⌘Z 光标停旧偏移；组字期点正文被吞；全选/切模式缺 `isComposing` 守卫；`enterGuardUntil` 50ms 可能吞 Enter。
    - LIVE-02：新文档首行输入 `# ` 时空 H1 零高度/光标不可见，整屏空白直到输入标题文字（P3 瞬时观感）。

## 2. 审查覆盖与"查过但未发现问题"的部分（避免误判覆盖）

- **Rust**：增量索引 vs 全量重解析（LF/全 CRLF/混合 43 万次随机编辑+undo/redo）除 CORE-10 外一致；front matter 8 种边界、setext/ATX、表格/callout/`$$`/任务/嵌套列表/hard break、CRLF data-src 映射、ASCII 脚注/引用定义正向、搜索/`footnote_block`、highlight 3000 组随机 unicode/CRLF、emoji/代理对边界均通过。
- **前端输入**：`diff`/`snapPair` 代理对不切半、快速连续 ASCII 经 `expectInput` 正常 IPC 下不丢字；raw/norm CRLF 换算；ImeGuard 状态机（组字 Enter 不误拦、确认字不重复）；`deferDom`/`deferredPatch` 在既有路径未发现破绽；保存/草稿 rev 竞态与 cadence 旧修仍成立。
- **渲染/排版**：普通纯文本/粗体/链接/wikilink/任务/代码/emoji 的 `align`；常见 `applyInline` 单标记/整段；有/无外框表格常规路径；`withImageWidth` 普通图；只读守卫。
- **真机**：干净重启恢复、Cmd+N 新建、`# `+标题→H1、`**加粗**`/`` `代码` `` 输入闭合即渲染、Cmd+/ 源码模式、精确单击落点、10s 草稿落盘、保存态提示均正常。真实中文 IME 未测（合成输入仅发 Unicode 码点）；列表/任务/表格/公式/撤销/粘贴/长文/专注/分栏/大纲等多数因环境干扰未在真机覆盖，由 mock Chrome E2E 与代码探针补足。

## 3. 本轮已落地修复与验证

### 前端热修（`web/src/`）

| 领域 | 修复 | 验证 |
|---|---|---|
| 空文档状态 | `applyEdit` 0 块 → `beginEmptyEdit`；后台标签空态；rAF focus 兜底 | mock E2E t03：`⌘A`→Backspace→输入 `abc` → doc=`abc`、1 块、光标可见、Enter→`abc\n\n​`；t02(reduce)：欢迎页新建后 active=proxy、输入入库 |
| 源码切换 / 分栏 | `leaveSourceOnlyState` 按源码光标激活块；`commitInput` 同步全文基线/源码窗 | t04：切回 WYSIWYG 直接打 `XYZ` → `XYZhello world`、Enter 正常；t07：分栏左右交替 → `hello world!??` |
| 标签恢复 | `gotoTab` 先滚动后 setBlocks；`activateBlock` 未挂载自动 `scrollToBlock` | 代码路径 + 静态守卫（未做双长文标签 E2E） |
| 源码 IME | srcMode compositionstart/end/input 守卫 | 静态守卫；真实 IME 未测 |
| 跨块选区 | `onInput`/纯文本粘贴/undo/redo/runInline/runBlockCommand 清或替换 span；跨块格式仅普通段落 | 静态守卫；纯函数已测 |
| 块移动 | 新 `block-move.ts::planBlockMove` 单次 edit 重排（保留分隔/CRLF/文末） | p2-editor 6 组纯函数断言；未真机拖动 |
| 列表 Enter | `1)`/空项退出→ZWSP 新段/父项嵌套/续行/`nextMarker` | 新 `list-enter.test.ts` 12+ 断言 |
| 行内格式 | 空白 trim、CJK 标点移出或 HTML 退化、`***` 斜体、反引号围栏/空格、链接转义、`<mark>`、HTML 标签解包/clearFormat | `inline-format.test.ts` 新增 15+ 断言；comrak 探针逐条确认渲染为 strong/em/del/code/mark/table br |
| 表格 Enter | `applyTableEnter` 单元格内插 `<br>`，行尾竖线外不破坏 | 静态守卫；comrak 探针确认 `| a<br>b | c |` 仍为 table |
| 边界合并 | `tryBlockMerge`：相邻普通段落 Backspace/Delete 合并 | t05：第二段首 Backspace → `helloworld`、1 块；结构块未处理 |
| 箭头导航 | `Virtualizer.ensureBlockVisible` + 跨块导航改用 | t06b：`scrollTop` 0 按 ↓ 仍 0；浏览器虚拟 DOM 3 断言 |
| 命令保护 | CODE/HTML/公式块拒绝块/行内命令；runInline 先等 lastEdit；runBlock 活 caret | 静态守卫；mock E2E `/h1`+Enter → 文档 `# ` |
| 任务列表 CSS | 删掉 `ul:has(任务)` 整层清圆点；只由 `li:has(> input)` 去圆点 | 浏览器 DOM：纯任务无圆点、混合普通项保留 disc、纯普通 ul 保留 disc；导出 CSS 断言 |
| 补全菜单 | `/`、`[[` 菜单键处理先于 Enter 拆段 | mock E2E `/h1`→menu 可见→Enter→`# ` |

### Rust 热修（`src-tauri/src/{doc/model,doc/edit,doc/render,doc/blocks,doc/defs,app/files}.rs`）

- **CORE-02**：`Document::new` 入口把孤立 `\r`（不后随 `\n`）归一成 `\n`（`\r\n` 原样保留）；`Editor::new` 按归一后文本判 `crlf`；`normalize_eol` 先把 `\r\r\n`/`\r\n`/`\r` 归 `\n` 再按文档风格转回。测试 6 条：裸 CR 规范/打开渲染不崩不重叠/编辑撤销/LF 插入 CR 与 CRLF 归一/CRLF 混合不双空行/CR-only 保存为 LF。**已知取舍：CR-only 文件内存归一后保存写回 LF（CRLF 字节仍保持）；跨区域混合 EOL 的按区策略未做。**
- **CORE-03**：`edit.rs::out()` 用窗口替换不变量算旧块数，整篇重建（`win_from==0 && win_old_len==旧块数 && win_new_len==n`）一律 `full=true`、`html` 为空、`meta` 全量；普通局部编辑仍只返回窗口 HTML。测试 4 条：结构编辑（500 段拆段）、空文档/开头粘贴多段、整篇替换走 full 且无 HTML；局部编辑/撤销重做回归。
- **CORE-04**：`render.rs` 新增 `href_label`，脚注自引用清理、占位 `<li>` 清理、`patch_footnote_ix`/`patch_footnote_value` 统一复用 `comrak::html::escape_href`，非 ASCII 标签（中文/emoji）的 id/href 与 comrak 一致。测试 2 条（编号/定义/value/无 data-sourcepos 残留；定义引用其他脚注时占位项清理）。
- **CORE-12**：`meta_of` 的围栏判断允许 1–3 格缩进并按实际围栏长度/闭合状态扣行；`render` 的代码块 `data-src` 起点重定到块起点；`split_fence` 按实际围栏长度且缩进代码块不算围栏（4 反引号未闭合时内部 ``` 不再吞内容）。测试 4 条。
- **CORE-08**（附带）：`footnote_label_ok` 拒绝含空白脚注标签；含空格 `[^a b]:` 按 RefDef 保留可见/不产生坏链接，链接标签 `[a b]` 不受影响；测试 2 条。
- **结果**：`cargo test --lib` **269 passed**（251 + 18 新回归）；`cargo rustc --lib -- -D warnings`、`cargo clippy --all-targets -- -D warnings` 通过。CORE-05/06/07/09/10/11/13/14 与部分 CORE-15 仍未修（见 §4）。

### 第二批：光标-源码映射专项（UX-01 / B-08）

- **新增 `web/src/caret-project.ts`**：把源码投影为「可见文本 + 每 UTF-16 unit 的源码区间」。覆盖 253 个 HTML4 命名实体 + 十进制/十六进制数字实体（含 emoji）、反斜杠转义/硬换行、原始 HTML 标签/注释/CDATA/声明（引号内 `>` 支持）、自动链接（`<https://…>` 不误判标签）、行内代码跨度（内部实体/转义保字面）、图片（alt/URL 不可见）、链接（只保留文字，支持嵌套括号/引用/快捷语法）、强调/删除线/高亮标记、代理对原子 span。
- **`alignSource`**：投影与 DOM 文本完全一致时返回精确 map；不一致（脚注编号/KaTeX/列表标记/Setext 等合成文本）回退旧贪心，且把 >64 字符放弃阈值改为 `max(64, src.length+1)`；单块 >16384 字符跳过投影（病态未配对括号/星号 O(n²) 防护）。
- **`sourceOffsetToDomExact`**：源码偏移→元素内 DOM 偏移。修正「源码偏移落在最后一个可见字符之后、剩余语法中」时被二分回字符之前的问题；对实体/代理对 token 内部偏移吸附到 token 之前、末尾吸附到之后。
- **`caret.ts`**：`align` 委托 `alignSource`；`sourceToDom` 优先投影精确映射，失败回退 `align` 二分并逐级向上尝试祖先；`domToSource` 当前元素失败继续走祖先；`deepestSrcEl` 跳过无可见文本的 `[data-src]` 元素（`<img>`/空 `<a>`），保留 root 作为最后候选。
- **测试**：
  - `web/test/caret-align.test.ts`（Node，加入 `npm test`）：实体/转义/标签/长链接/长图/代码/自动链接/强调/混合 fixture 投影与精确 map；含 URL 内重复字符防误匹配；合成文本回退不抛错。
  - `web/test/caret-fixtures.json`：由真实 Rust `render_block` 生成的 14 个 fixture（9 目标 + 5 fallback）。
  - `web/test/browser/caret.html`（84 条真 Chrome 断言）：9 个目标 fixture × 8 条（投影=DOM、map、全偏移 `sourceToDom` 0 null、全偏移 `caretRect` 0 null、可见边界往返、全 DOM 边界 `domToSource`、每个可见字符 `pointToSource` 命中源码区间、整段 `sourceRangeRects` 非空）；5 个 fallback fixture × 2 条（不回归、不 null）；关键长链「尾」位置断言。
- **结果**：`npm test` 22 脚本全过；`npm run test:browser` 151 条全过；`tsc --noEmit`、`npm run build` 通过。旧症状（长链 7 null / 长图 119 全 null / 实体错位到段尾 / 转义与标签落点破坏）全部消失。
- **已知限制/未覆盖**：生僻 HTML5-only 命名实体回退旧贪心；>16384 字符单块不投影；原始 HTML 行内标签无展开标记（点击/打字不再插进标签名，但光标在内容开头 Backspace 仍可能删到 `>`）；脚注/KaTeX 合成文本仍走旧回退，仅保证不回归；真实 Tauri WebKit 中文 IME + 长链接逐键未重跑真机。

### 自动化验证命令

- `npm test`：**21 个脚本**全过（新增 `list-enter`、`wysiwyg-hotfix`）。
- `npm run test:browser`：**67 条断言**全过（原 61 + `ensureBlockVisible` 3 + 混合任务列表 3；旧任务列表断言同步调整）。
- mock 后端真 Chrome E2E（`/tmp/audit-input/`，真 `main.ts` + 真键鼠事件）：t02 reduced-motion 欢迎页输入、t03 全选删空后输入、t04 源码往返、t05 段落边界合并、t06b 箭头不吸顶、t07 分栏同步、`/h1` Enter 全部按预期。
- `cargo test --lib` **269 passed**；`cargo rustc --lib -- -D warnings`、`cargo clippy --all-targets -- -D warnings`、`tsc --noEmit`、`npm run build` 全过。
- 未在本机复测：真实 WebKit 中文 IME、真机拖动重排/列表 Enter/表格 Enter、真实长文结构编辑后虚拟 DOM 数量、双长文标签滚动互切；仍属于后续人工/真机验证。Rust full 标志与前端 `setBlocks` 的集成依赖代码路径 + 两侧各自测试，未做真实 Tauri 长文回车 E2E。

## 4. 建议下一批修复顺序（剩余）

1. **光标/defs 残余**：CORE-15 混合 LF/CRLF 按区保持；容器行内链接定义显示（当前解析正确但容器渲染空）；紧跟另一条定义的缩进第二条定义漏扫；comrak NBSP/全角空格脚注标签口径；HTML5-only 生僻命名实体；>16k 字符块投影回退；原始 HTML 行内标签展开/Backspace。
2. **真机验证缺口**：真实 Tauri 下拖动重排/列表 Enter/表格 Enter/长文结构编辑后 DOM 数量/双长文标签切换/LIVE-01 干净复测；真实中文 IME 在行内粗体、代码块、源码模式与组字中切走焦点行为；真实全选视觉。
3. **表格/导出残余**：HTML 合并表对齐/二次合并；内联转换自动链接/引用链接/脚注；合并后 Enter 软换行；跨列表头列宽；内联固定高度 HTML 估算；`deriveCharsPerLine` 末行不满低估；打印宽度随纸宽；导出 front matter 折叠。
4. **其它**：B-09 命令后光标落点、B-16 HTML 粘贴转 MD、B-17/B-18 callout/setext 转换、B-19 高亮跨格式、B-02 已随 caret-entry 修入口（出口/Shift 选择再核）、P2-7 行内标记展开闪动、双击选词、`applyEdit(expectInput)` 其余调用方竞态、INPUT P1-4 原生 IME/paste span 边界。

## 5. 结论

旧 81 条修完后，编辑主链路仍存在 **2 个 P0（空文档死态、无换行符 CR 打开崩溃）、约 15 个 P1 级正确性/日常体验问题**；本轮已修其中 **2 个 P0 的前端触发面（空文档）+ 15 个 P1/高频点**（源码切换、分栏同步、结构编辑全量挂载由 Rust 修、CJK 标点格式、表格 Enter、斜杠菜单 Enter、列表 Enter、块拖动、箭头吸顶、边界合并、任务混合列表、跨块选区、源码 IME、命令保护等），并完成 **光标-源码映射专项**（长 URL/HTML4 实体/反斜杠转义/行内 HTML/自动链接/代码跨度/链接图片；真实渲染 fixture + 151 条浏览器断言）。第三/四批又修完 defs/comrak 对齐、撤销合并、表格合并/列宽/转义/重绑、导出与排版一致、估算器、全选视觉、真实中文 IME 组字与标题入口光标/拖动手柄。**剩余风险集中在真机验证缺口（长文 DOM 量、拖动/列表/表格 Enter、双标签、LIVE-01、行内粗体/代码 IME）、混合 EOL、容器内链接定义显示、HTML 合并表二次操作、独立导出双链不可跳转、以及内联固定高度 HTML 估算**；自动化全绿不等于真机零坑，详见 [`verify-deep.md`](verify-deep.md) §5。
