# MarkEditor 块级编辑 / 结构化 Markdown UX 深挖审查（2026-12-18，只读）

范围：`web/src/paragraph.ts`、`list-enter.ts`、`inline-format.ts`、`markup-edit.ts`、`caret.ts`、`eq-fold.ts`、`paste-html.ts`、`main.ts` 的接线，以及 Rust `doc/edit.rs` 的 EditOut 光标/撤销语义。
方法：只读读码 + `/tmp/audit-blocks/*.ts` 纯函数断言 + `marked` 渲染对照 + headless Chrome 实跑 `htmlToMarkdown`（脚本：`probe1~6.ts`、`paste-harness.html`、`mdcheck*.mjs`）。未改仓库，未跑原生窗口。
基线：`npx tsc --noEmit` 通过；`npm test` 全绿（现有测试没有覆盖下面多数路径）。

> 说明：`marked` 是 CommonMark/GFM 参考实现，用来对照“写出的源码实际渲染成什么”；`data-src` / `EditOut` 语义取自 Rust 源码。标注“静态确认”的条目没有跑整机，但由确定的代码路径推出；建议修前用真机复核一次。

---

## P0

### [B-01] 清空当前唯一块后编辑器进入“空文档死状态”：光标隐藏，后续输入/Enter 被静默丢弃
- 严重度：P0（输入完全无响应；无数据可丢但用户以为应用卡死）｜置信度：高（静态路径确定）
- 位置：`web/src/main.ts:3100-3144`（`commitInput`），`3114-3115`；`3187-3295`（`applyEdit`，`3194` 把 `wholeDoc=false`，`3256-3265` 把 `activeBlock=0`、`activeRaw=''` 授予空文档）；`3449-3475`、`3943-3953`（`drawCaret` 查 `v.nodeAt(0)` 为空 → 隐藏光标/preedit）
- 最小复现（WYSIWYG）：
  1. 新建文档，键入 `a` → 再 Backspace 删除（或新建后任意输入再全选删空；或 ⌘A → Backspace 删全篇）。
  2. 再键入 `b`、按 Enter。
- 实际：文档保持空，`proxy.ta.value` 里是 `b` 但没有任何 `edit` 发出、光标消失、无渲染。用户必须点一下空白区（`scroller`/`content` 的 mousedown 在 `main.ts:2285-2288` / `2397-2403` 调 `beginEmptyEdit()`）或切标签才恢复。⌘Z 可撤销回上一步。
  路径：删空 → Rust `out.block_count=0`、`caret_block=0`、`caret_source=''`；`applyEdit` 设 `wholeDoc=false`、`activeBlock=0`；下一次 `onInput` → `commitInput`：`whole && block<0` 不命中，走 `if (!whole) { const meta=blockMeta(tab,0); if(!meta) return }` → 直接 return，不调 `edit`。Enter 同路径（`applyParagraphEnter` → `commitBlockValue` → `commitInput` 同样丢）。
- 期望：块表为空时应回到 `beginEmptyEdit()`（`wholeDoc=true, activeBlock=-1`）或让 `commitInput` 在 `block>=metaCount` 时走整篇插入分支；至少不能静默丢键。
- 最小修复：`applyEdit` 末尾/`commitInput` 入口判断 `v.metaCount()===0`（或 `blockMeta` 缺失且 `activeRaw===''`）→ 重置为 `wholeDoc=true, activeBlock=-1, activeRaw=''`，并把后续输入按 `whole=true` 插入；`drawCaret` 在空文档不要隐藏代理光标。补测试：新文档 `input('a') → backspace → input('b')` 后 `get_document_text==='b'`；⌘A+Backspace 后再输入；单字符列表项删空后再输入。

---

## P1

### [B-02] 方向键跨块进入“带行首标记”的块时，原始光标停在偏移 0；一打字就插在标记前，直接毁掉列表/引用/标题/任务/代码/表格/提醒框
- 严重度：P1｜置信度：高（静态 + 纯逻辑）
- 位置：`web/src/main.ts:3509-3520`（`crossHorizontal`：向右 `raw=0`、向左 `raw=src.length`），`3571-3582`（`handleArrow` 调用），`3449-3475`（`placeCaret`/`activateBlock` 不吸附），`2945-2983`
- 复现：文档 `First\n\n- item`；光标在 `First` 末尾按 →（右方向键），目视光标出现在 `item` 的 `i` 前（`sourceToDom` 把 raw 0 画成列表文字起点）；按 `x`。
- 实际：`edit` 在列表块 raw 0 插入 → 文档 `First\n\nx- item`，`marked` 渲染为段落 `x- item`（列表被毁）。同理：标题 `# H` → `x# H`；引用 `> q` → `x> q`；任务 `- [ ] t` → `x- [ ] t`；围栏代码 `` ```js…``` `` → `x```js…` 整块失效；提醒框 `> [!NOTE]` → `x> [!NOTE]`；表格 `| a | b |` → `x| a | b |`。向左进入上一代码块时 raw=src.length 落在闭合围栏之后，目视在代码末尾但打字追加到 fence 后（如 `` ```js…```x `` 使闭合围栏失效，x 变代码内容）；进入表格末尾同理落在尾 `|` 后（多出被忽略的列）。
- 期望：跨块落点应先映射到 DOM 可见文本边界（列表/引用/标题/任务要落在正文起点，代码/表格/HTML 不应落在语法标记外）；至少 `raw=0` 应吸附到 `align` 的第一个可见字符位置。
- 最小修复：`crossHorizontal` 对 `dir>0` 用 `sourceToDom/domToSource` 求“首段可见文字起点”或对块首做 `snapToContentStart(src)`（跳过 `#`/`>`/`-`/`\d+.`/任务标记/围栏/表格首管道）；`dir<0` 同样吸附到最后一个可见内容之后（代码块是闭合围栏前、表格是尾管道前）。测试：向右进入 6 类块后键入 x，块类型/标记保持；向左进入代码块后键入 x 不破坏围栏。

### [B-03] 跨块格式化（⌘B/⌘I/⌘⇧X/⌘⇧H/⌘K/⌘\）对中间块把整段源（含 `# `、`- `、`> `、围栏、表格管道）当普通文字包标记，破坏块结构
- 严重度：P1（最常见的“跨块选中加粗”坏块/坏源码）｜置信度：高（代码 + marked 渲染）
- 位置：`web/src/main.ts:6317-6349`（`runInlineSpan`：中间块 `s=0, e=src.length`，`6334` 直接 `applyInline(job.src, 0, src.length, cmd)`）；入口 `6280-6284`
- 复现：文档
  ```
  - 项一
  - 项二

  结尾
  ```
  从第一项文字拖到“结尾”选中，按 ⌘B。中间列表块被包成 `**- 项一\n- 项二**`。`marked` 渲染：`<p>**- 项一</p><ul><li>项二**</li></ul>`（列表只剩一项、字面 `**`）。`**# 标题**` → 段落字面 `# 标题`；`**> 引用**` → 粗体字面 `> 引用`；`**```js\ncode\n```**` → 围栏消失变成粗体行内代码；`**| a | b |**` → 表格失效。起始块从块起点选、结束块选到块尾时同样包含其标记。
- 期望：跨块加粗应只包各块可见正文（保留 `# `、`- `、`> `、围栏、表格），或明确不支持跨块而对结构块跳过并提示。
- 最小修复：`runInlineSpan` 按块类型/`data-src` 取“可格式化区间”：标题跳过 `#{1,6} `，引用/列表/任务逐行跳过前缀，代码/表格/HTML/公式整块跳过或按行内文本节点处理；起止块也先 `snapToContent`。另：每个块一次 `edit` → N 次撤销（见 B-04 的撤销分组），应合并为单次历史。
- 测试：跨列表/引用/标题/代码/表格确认后块类型与内容字符都保持；⌘Z 一次全部还原。

### [B-04] 块/列表拖动重排（moveBlock）：撤销一次 → 块重复或消失；向下拖到相邻块是 no-op、永远无法拖到文末；最后一块向上拖会粘进目标段
- 严重度：P1（拖拽后 ⌘Z 产生重复内容/短暂丢块；重排功能本身不完整）｜置信度：高（代码 + 文本模拟 `probe4.ts`）
- 位置：`web/src/main.ts:7372-7398`（`moveBlock` 两次 `edit`）、`2234-2243`（drop）、Rust `src-tauri/src/doc/edit.rs:315-333` 每次 `edit` 各推一条 undo、`335-341` 一次 undo 只弹一条
- 复现与实测：
  - 文档 `A\n\nB\n\nC`（或带单个尾 `\n`）。把 `A` 拖到 `C`（`to=2`，`from=0`）：`insertAt=C.start > start`，先插 `A\n\n` 到 C 前，再删原 A → `B\n\nA\n\nC`。按一次 ⌘Z：只撤销第二步（重插原 A），第一步插入的副本还在 → `A\n\nB\n\nA\n\nC`（**A 重复**）。第二次 ⌘Z 才恢复。把最后一块 `C` 向上拖：先删原 C 再在目标前插；一次 ⌘Z 只撤插入 → **C 消失**，第二次才回来。
  - `A\n\nB` 只有两块时把 A 拖到 B（`to=1`）：`insertAt=B.start > start`，先插 A 到 B 前、再删原 A → 结果仍是 `A\n\nB`（**no-op**）。任意文档把某块拖到当前最后一块：`insertAt=最后一块.start`，只会在它前面插入 → **没有任何路径能把块拖到文末/与最后一块交换**；向下拖到紧邻下一块也无效，必须拖到再下一块。
  - 最后一块 `C` 向上拖到 A：`chunk = text.slice(C.start, text.length)`。文件以单个 `\n` 结尾时 `chunk='C\n'`，插到 A 前 → `C\nA\n\nB\n\n`（`marked`：`<p>C A</p>`，**C 与 A 合并成一段**）；无尾换行时 `chunk='C'` → `CA` 直接粘连。只有文件以空行结尾才正常。
- 期望：一次拖拽 = 一次撤销单位（Rust 需要事务/批量编辑或前端合并 undo）；下放应支持“插到目标后/文末”；最后一块上移也要带分隔空行。
- 最小修复：把“删旧+插新”做成 Rust 单次原子操作（或给 `Editor` 加 `begin_batch/commit_batch` 合并 Change）；`moveBlock` 以 `[start, min(afterEnd, nextBlockStart)]` 分块并统一带 `\n\n` 分隔；向下 drop 依据指针在目标上半/下半选择 before/after，并给文末一个落点；最后一块 `chunk` 补齐分隔符。
- 测试：单次 undo 还原；上移最后一块后仍为新块+目标段；首块下移到末块；相邻交换；连续多次拖拽后 undo/redo 完整。

### [B-05] 斜杠菜单 / `[[` 双链菜单按 Enter 永远不执行选中项：Enter 先被 `handleEnter` 吃掉，把段落拆开且留下 `/xxx`、`[[xxx`
- 严重度：P1（两个结构化输入补全的主确认键失效；Tab/鼠标仍可用）｜置信度：高（静态，顺序确定）
- 位置：`web/src/main.ts:3609-3615`：`handleEnter(e.shiftKey)` 在 `handleSlashKey` / `handleWikilinkKey` **之前**；`3651-3662`（`handleEnter`）、`3701-3716`（`applyParagraphEnter` 对 PARAGRAPH 恒返回 true）；`5917-5944` / `5822-5852` 中 Enter 分支实际不可达（菜单只在 PARAGRAPH 能弹：CODE/HTML 已被 `5895`/`5800` 排除）。
- 复现：段落行首键入 `/h1` → 菜单弹出 → 按 Enter。实际：`applyParagraphEnter` 在光标处插入 `\n\n\u200b` 拆段，`/h1` 原文保留、菜单被输入刷新隐藏；`/h1` 不会被换成 `# `。`[[Note` 同理 → 拆段留下 `[[Note`，不会插入 `[[Note]]`。按 Tab 或鼠标点菜单项才会生效。
- 期望：菜单打开时 Enter（以及 Esc/↑↓）优先由菜单消费；仅当菜单未消费时再走 Enter 拆段/列表续项。
- 最小修复：`onKey` 把 `handleSlashKey` / `handleWikilinkKey` 挪到 `handleEnter` 之前（与旧审计文字描述一致）；或让 `handleEnter` 在 `slashMenu.open || wikilinkMenu.open` 时直接 return false。补测试：`/h1`+Enter → 块变 H1；`[[Note`+Enter → 替换成 `[[Note]]`；menu 关闭后 Enter 正常拆段。

### [B-06] 空列表项按 Enter“退出列表”后，光标落回上一个列表项末尾；继续打字仍写进列表，根本没有退出成新段落
- 严重度：P1（README 明示的“空项退出”实际不成立；单条目列表删空则落入 B-01 死状态）｜置信度：高（`tryListEnter` 输出 + `EditOut` 推导）
- 位置：`web/src/list-enter.ts:34-40`（返回 `value=before+indent+after`, `sel=before.length+indent.length`）；`web/src/main.ts:3665-3673`、`3689-3697`、`3100-3144`；Rust `doc/edit.rs:836-865`（`caret_byte=start+inserted.len()`，`block_of` 把落在块尾/尾换行的偏移归到最后一个块）
- 复现：列表块 `- a\n- `（两项，第二项空），光标在第二项末尾按 Enter。`tryListEnter('- a\n- ', 6)` → `{value:'- a\n', sel:4}`；diff 仅删 `"- "`，文档变 `- a\n`；Rust caret 字节=4，落在 list 块（`- a` 0..3）之后、下一块之前，`block_of(4)` 归到 list 本身 → 光标映射到 `- a` 末尾。用户再键入 `b` → `- ab`（仍为列表项），不是 `- a\n\nb`。尾部还有下一段时同样落回最后一个列表项末尾。单条目空列表 `- ` → `value=''`，整块消失；若还有上一段则光标落到上一段末尾，否则触发 B-01。
- 期望：空项 Enter 后应移除当前项并把光标放到列表之后的独立空段落（可像段落 Enter 一样用 `\n\n\u200b` 占位由下一个新块承接）；或者至少把光标放到一个真实的新段落块，而不是上一个条目内。
- 最小修复：`tryListEnter` 空项分支返回带占位的新段落（若列表后有内容用 `\n\n`、若在文末用 `\n\n\u200b` 并让 `commitBlockValue` 选住占位），或 `applyListEnter` 在空项时直接用 `applyParagraphEnter` 式的 ZWSP 新段插入并退出；渲染/编辑后验证新块是 PARAGRAPH 且键入 `b` 得 `- a\n\nb`。测试：`- a\n- `+Enter+`b`；单条 `- `+Enter+`b`；嵌套空项。
- 相关同源：`- a\n- ` 光标在空项但不在行尾（如 caret=5，空格前）时 `tryListEnter` 不退出而是新增一项（输出 `- a\n- \n- `）；可一并覆盖。

### [B-07] 代码块/HTML/公式/表格/front matter 里仍可执行块命令和行内快捷键：⌘0..6 会把代码行里的 `# `、`- `、`> ` 剥掉；⌘B/⌘K/⌘⇧H 往代码里插 `**`/`[]()`/`==`；⌘\ 会删掉代码里的 `*`/`~`/反引号
- 严重度：P1（编辑代码/Markdown 教程时的静默源码损坏）｜置信度：高（静态 + `applyInline`/`rewrite` 实跑）
- 位置：`web/src/main.ts:2924-2927`（⌘0..6 无条件 `runBlockCommand`）、`2806`/`6214-6242`（`handleFormatChord` 无块类型/行内代码检查）、`6252-6315`（`runInline` 无 guard）、`6489-6540`（`runBlockCommand` 无 guard）、`7583-7591`（右键有选区就把 7 个 INLINE_ITEMS 全列出）；`paragraph.ts:92-107`（`splitHead` 无条件剥 `#`/`>`/`-`/任务/`1.` 标记）、`198-247`（`rewrite` 复用它）
- 复现与实测（`probe1.ts`/`probe2.ts`）：
  - 代码块
    ```
    ```js
    # note
    - item
    ```
    ```
    按 ⌘0（或右键“正文”）：`rewrite('p', lines)` → ` ```js\nnote\nitem\n``` `（仍是代码块但 `# `、`- ` 消失！）。⌘1 则变成 `# ```js\nnote\nitem\n``` `，围栏被拆坏。对已有代码块再选“代码块”：`rewrite('code', ['```js','x','```'])` → ` ```\n```js\nx\n```\n``` `（围栏立即闭合、结构错乱）；对含围栏的引用/列表项转换同样（`probe1` 输出）。
  - 代码块中选中 `const` 按 ⌘B：`applyInline('```js\nconst a = 1\n```', 6, 11, 'bold')` 在源码里包 `**const**`，代码块内显示字面 `**`。⌘K → 写入 `[]()`；⌘⇧H → `==`；⌘\ 对选中含 `*`/`~`/反引号的代码走 `stripMarks`（`inline-format.ts:199-214`）：例如 `a ** b` 两对星号或 `` `a*b*c` `` 内容（实测 `[4,11]` → `abc`）会被剥掉。
  - 行内代码同理：光标/选区在 `` `code` `` 内按 ⌘B 会在反引号内插 `**`，渲染仍是代码里多出 `**`（`applyInline('`code`',1,5,'bold')` → `` `**code**` ``）。
  - front matter（Rust 映射为 KIND.CODE，`blocks.rs:266` + `kind_code`）⌘1/⌘0/右键段落命令同样会改 YAML 行；含 `  - tag` 的行会被 `splitHead` 当列表剥掉 `- `。
- 期望：CODE/HTML/MATH/FM 块不接收行内格式与块改写（或代码块内快捷键 no-op/交给原生）；行内代码、公式、链接 URL 内不插入强调标记；右键菜单按上下文过滤。
- 最小修复：`runInline` 开头按 `blockMeta.kind`（CODE/HTML/HTML 类；MATH 若用 ```math 围栏也走 CODE）与 `insideInlineCode(raw, caret)` 直接 return；`handleFormatChord` 同理可交回；`runBlockCommand` 对 CODE/HTML/ALERT? 至少 CODE/HTML 拒绝或只允许转 `p` 且按“原样文本”处理（不要 `splitHead` 剥标记）；`rewrite` 的 `code`/`math` 要按内容最长反引号/`$$` 选更长围栏。
- 测试：代码块/行内代码/公式/front matter 中 ⌘B/⌘I/⌘⇧X/⌘⇧H/⌘K/⌘\ 不改源码；⌘0..6、右键块命令不改代码内容（或明确禁用）；`rewrite('code')` 对含 ` ``` ` 的行不破 fence。

### [B-08] 命名 HTML 实体（`&lt;` `&gt;` `&copy;` `&nbsp;` `&mdash;` …）之后的光标映射整段失效：点到实体后任何位置都跳到段尾，打字也追加到段尾
- 严重度：P1（真实 WYSIWYG 映射错误；实体很常见）｜置信度：高（`align` 实跑 `probe5.ts`）
- 位置：`web/src/caret.ts:37-70`（`align`：DOM 对不上就只 `s++`；一旦把源码剩余全跳过，`while(d<=dom.length) map[d]=s` 把后面所有 DOM 偏移全指到 `src.length`），`10-13` 注释声称“只在实体内部有偏差”只对 `&amp;` 成立；`domToSource 191-211`、`pointToSource 214-242`
- 实测（`align` 返回值，DOM 偏移 → 源偏移）：
  - `x &copy; y` / DOM `x © y`：`map=[0,1,10,10,10,10]`；DOM 偏移 2..5（© 及其后）全部映射到 10（段尾）。点击 © 之后任意位置 → `caretRaw=10`，在段尾追加。
  - `a &mdash; b **c**` / DOM `a — b c`：`map=[0,1,17,17,17,17,17,17]`；`—` 之后连加粗的 `c` 都映射到段尾（点击 c 中部 → 光标跳到段尾）。
  - `a&nbsp;b`、`a &lt; b`、`&quot;`、`&#169;` 同理（源码首字符 `&` 与解码后的 `<`/`"`/`©`/不换行空格不等）。`&amp;` 因 DOM 首字符正好是 `&` 才正常。
- 期望：解码后的实体应整体视为一个原子映射；DOM 落在实体字符之前/之后，源偏移分别落在实体起点/终点；实体之后恢复精确映射。
- 最小修复：`align` 不要“跳过源码直到偶然匹配”：对源码里的实体/反斜杠转义解码成 DOM 形式逐段对齐（或预先把源码转成“DOM 视图 + 每字符源偏移”，实体作为一个 1:1 单元）；至少当剩余源码全是实体/转义时回退为按解码文本匹配，不要返回平坦末尾表。补测试：`&copy;`/`&lt;`/`&nbsp;`/`&mdash;` 后点击、选区、sourceToDom 往返。
- 同一根因的两个次生 bug（实测）：
  - 转义字符前：`hello \*world\* end` DOM `hello *world* end`，DOM 偏移 6（`*` 前）→ 源偏移 7（反斜杠之后、`*` 前）。点击 `*` 前/从左侧进入后打字，会插在 `\` 与 `*` 之间 → `\x*` 使转义失效，渲染成强调。
  - 行内 HTML 开头：`<b>bold</b> x`，DOM 偏移 0 → 源偏移 1（`<` 与 `b` 之间）；在最前面打字把 `<b>` 改成 `<xb>`，标签被破坏。

---

## P2

### [B-09] 空列表项退出后的“新段落”缺失已在 B-06；此处列块命令光标落点：所有块命令/斜杠插入后光标在替换文本末尾，代码/公式/表格/分割线后一打字就在围栏外/表外
- 严重度：P2（高频光标跳动 + 斜杠插入代码块/公式块后打字破坏闭合）｜置信度：高（Rust `out` + `applySlashCommand` 实算）
- 位置：`src-tauri/src/doc/edit.rs:836-865`（`out(caret_byte = start + inserted.len())`）；`main.ts:6489-6540`（`runBlockCommand` 不指定 caret）；`5946-5980`（`applySlashCommand`，`rewrite(cmd,[''])`）；`paragraph.ts:235-246`
- 复现/实测：
  - 斜杠 `/code` 选“代码块”：替换文本 ` ```\n\n``` `，光标在闭合 fence 之后（源长 7）。直接键入 `const x=1` → 源变 `` ```\n\n```const x=1 ``；`marked` 渲染成代码块内容 ` ```x… `（闭合围栏因带后缀失效，用户代码前多出 ` ``` `）。右键/菜单把段落转代码块同样光标在闭合 fence 后。
  - `/math` → `$$\n\n$$`，光标在第二行 `$$` 后；输入 `x^2` → `$$x^2` 破坏公式闭合；`/table` → 光标在表格尾 `|` 后，输入内容落到尾管道外（或多出被 GFM 忽略的列）；`/hr` → `\n\n---`，光标在 `---` 后，输入 `x` 得 `---x`，HR 变成段落。
  - 任意块命令（含 ⌘0..6）：`caret_byte=start+inserted.len()` → 光标跳到块尾。在长段中间按 ⌘1，光标从行中跳到标题末尾；对已是正文的段落按 ⌘0/已是 H1 按 ⌘1 也会把光标移到段尾并额外产生一次 `edit`（同文本 undo 条目）。表格/图片改写的 `mutateBlock` 同样把光标置块尾（见 B-13）。
- 期望：块命令保留逻辑光标（至少相对正文偏移）；插入模板时把光标放进可输入处（代码/公式围栏内、表格首格、hr 后新段落/前文保留），而不是模板末尾。
- 最小修复：`runBlockCommand` 计算新源码内目标 caret（标题/引用/列表等映射原正文偏移；代码块放在开围栏换行后；公式同理；table 放首格；hr 后插 `\n\n\u200b` 或保留原位）并用 Rust 的 `caret_u16` 覆盖，或改 `edit` 支持显式 caret；`applySlashCommand` 对 `code/math/table/hr` 使用模板专用 caret；同文本命令先比较 `rewrite` 结果，相同则不 `edit`。
- 测试：段中 ⌘1 后 caret 仍在原文字处；`/code` 输入直接进入围栏内；`/math`、`/table` 首格、`/hr` 后输入得到正文；重复 ⌘0 不跳尾。

### [B-10] 行内格式不处理选区首尾空白 / 与 CJK 标点相邻：加粗/斜体/删除线/高亮写进源码却根本不渲染（字面星号/波浪号/等号）
- 严重度：P2｜置信度：高（`applyInline` + `marked` 实测 `probe2.ts`）
- 位置：`web/src/inline-format.ts:63-84`（`toggleMarker` 直接 `open+inner+close`）、`86-104`（`toggleItalic`）、`77-84`（`flanked` 只看紧邻标记，不处理空白/标点边界）
- 复现/实测：
  - 选中 `hello `（含尾空格）按 ⌘B → `**hello **world`，`marked`：`**hello **world` 原样（不粗）。选 ` world`（含前空格）→ `hello** world**` 原样。斜体/删除线/高亮同理（`*hello *`、`~~hello ~~`、`==hello ==` 均不渲染；高亮连 `eq-fold` 的 `==([^=\n]+?)==` 也匹配不到含首尾空格的情形）。
  - 中文：「你好（重点）世界」选 `（重点）` 按 ⌘B → `你好**（重点）**世界`，`marked` 不解析（开 `**` 前是汉字非空白、后是标点；闭 `**` 前是标点、后是汉字 → 非 flanking）。`“重点”`、`「重点」` 同样；`** hello**` 更直接。
  - 期望：选区的首尾空白移到标记外并排除；对 CJK 标点邻接做保护（例如把标记紧贴到非空白内容内、必要时在标点处使用零宽/兼容写法，或前后各补空格并相应调整选区，保证渲染后确实粗体）。
- 最小修复：写入前 trim 首尾空白并只包内容、更新 `selStart/selEnd`；按 CommonMark flanking 规则预检，若开/闭边界被标点/非空白破坏则调整（如把标记放在空白内侧，或对 `**（重点）**` 在开标记前/闭标记后加分隔空格并保持选区语义）；统一覆盖 4 种对称标记。补测试：带首尾空格、4 种标记、`（…）`/`“…”`/`「…」` 的渲染断言。

### [B-11] 对“粗体+斜体”选区再按斜体会叠加星号（`***both***` → `****both****`，渲染成双 strong），斜体无法取消
- 严重度：P2｜置信度：高（`probe2.ts` 实测）
- 位置：`web/src/inline-format.ts:86-104`，尤其 `81-82` 的 `flanked` 在 `open==='*'` 时遇到前面已有 `*` 直接返回 false；`108` 一带
- 复现：`***both***`，选正文 `both`（或整段）按 ⌘I：
  - `applyInline('***both***', 3, 7, 'italic')` → `****both****`；`marked` → `<strong><strong>both</strong></strong>`（斜体丢失、强调层级变怪）。
  - 再按一次 ⌘I 继续加 `*`（`*****both*****`），永远回不到 `**both**`；对整段 `***both***` 按 ⌘I 同样变 `****both****`。反向：对 `**bold**` 选内文按 ⌘I 得 `***bold***` 正常，再按一次 ⌘I 本应去掉斜体却变 `****bold****`。
- 期望：`***x***` 上 ⌘I 应检测“已同时有 * 与 **”并去掉外层单星 → `**x**`；⌘B 已能正确去 `**` 留 `*x*`，斜体应对称。
- 最小修复：`toggleItalic` 不再用 `flanked` 的星号守卫判断；改为检查选区外是 `***`→去掉一对单星留 `**`、或 `**...**` 内包 `*` 的去/加；用正则/计数确定外层的星号 run，再返回新选区。测试：`***x***`、`**x**`、`*x*` 三种起点上重复 ⌘I/⌘B 的往返。

### [B-12] 清除格式（⌘\）在“跨多个格式片段/从片段内部开始”的选区留下不配对标记、字面 `**`/`==`；不认 `_`/`__`/HTML 标签，还会剥掉行内代码里的字符
- 严重度：P2｜置信度：高（`probe2/probe3/probe6.ts` + `marked`）
- 位置：`web/src/inline-format.ts:147-197`（`clearFormat` 的 `flanked` 只看紧贴选区两端的成对标记）、`77-84`、`199-214`（`stripMarks` 正则白名单）
- 复现/实测：
  - 源 `**a** and *b*`（渲染 “a and b”），用鼠标选中整段可见文字：`align` 映射 raw 选区 `[2,12]`（不含首 `**`、闭 `*`）。⌘\ → `applyInline` 结果 `**a and *b*` → `marked`：字面 `**` + `<em>b</em>`；开头的 `**` 变不配对，粗体没清掉反而露出星号。
  - 整段选中 `**a** **b**`（渲染 “a b” → raw `[2,9]`）：输出 `a b`（OK）；但若选区是 `[2,10]`（含末尾 `*`）→ `**a b**`（仍是粗体）；只有整块 `[0,11]` 才彻底。`**a** plain **b**` 选 `[2,16]` → `**a plain b**`（变成整段粗体，而不是去格式）。`==a== ==b==` 整段可见文本 → `==a b==`（没清且仍高亮）。
  - 选中 `**a** and *b*` 的一部分或在粗体内开始、跨到外面（如 `[2,9]`） → `**a and *b*` 字面 `**`。
  - 不认：`_ital_`、`__bold__`（`marked` 确认渲染成 em/strong）→ clear 原样返回；`<b>`/`<i>`/`<u>` 等 HTML 标签原样返回。
  - 行内代码：源 `` `a*b*c` `` 选中内部 `a*b*c` 按 ⌘\ → 输出 `abc`（`stripMarks` 剥掉字面 `*`，代码内容被改）；`use `a*b*c` code` 选 `` `a*b*c` `` → `use abc code`（连反引号带内容一起被拆成普通文本）。
- 期望：按“最终可见文本 + 光标正确映射”清除：覆盖选区碰到的所有强调/删除线/高亮/链接/代码标记并成对移除，不留下单边标记；不跨越行内代码改其字面；至少支持 `_`/`__`/常见 HTML 标签。
- 最小修复：先规范化选区（若任一端落在某对标记内部则扩到整对；对跨多个 span 的选区按 DOM 文本节点/`data-src` 求每个行内元素的完整范围后去除其标记），`stripMarks` 增加 `_`/`__`、`<b>`/`<strong>`/`<i>`/`<em>`/`<u>`/`<s>`，并跳过 `` `…` `` 内部；对链接按完整 `[label](url)` 处理。测试：上述 7 个用例 + 撤销一次。

### [B-13] 表格 Tab/右键加行后光标落在块尾（尾 `|` 之外）：直接打字被写进“多余列”而不显示；表格 Tab 到下一格落在单元格前导空格之前；首格 Shift+Tab 可能把焦点移出编辑器
- 严重度：P2｜置信度：高（`probe1.ts` + `marked`）
- 位置：`web/src/main.ts:6928-6943`（`handleTableTab`；`'add'` 分支 `void mutateBlock`）、`6945-6967`（`mutateBlock` → `applyEdit` → 光标块尾）、`markup-edit.ts:64-71`（`tableAddRow` 返回以行尾 `|` 结束）、`52-62`（`tableCellOffset` 返回 `cells[n].start`，含前导空格）
- 复现/实测：
  - 表格最后一行最后一格按 Tab：`tableAddRow` 追加 `|  |  |`；Rust 把 caret 放到整块源末尾（尾 `|` 之后）。直接键入 `x` → 源码 `…|  |  |x`；`marked` 渲染中 x 不出现（GFM 丢弃超列）。再按 Tab：`at=src.length` 不在任何 cell → 回 `cells[0].start`，跳到表头第一格，而不是新行第一格。右键“下方加一行/右侧加一列”同样让 caret 在块尾，此时输入同样进不了表格。
  - Tab 到下一格：`tableCellOffset` 返回 `cells[n].start`（单元格含前导空格的区间起点）。`a | b | c` 从第一格 Tab → 光标 raw 3（` b ` 的空格前）；键入 `x` → `a |x b | c`，单元格变成 `x b`（多出空格，且原本对齐的空格被吃掉）。
  - 表格首格 Shift+Tab：`tableCellOffset` 返回 null → `handleListTab`：多数行无前导空格返回 null → `onKey` 返回 false → 浏览器默认 Shift+Tab 把焦点移出编辑器（若有前导空格的表行，则被 `indentList` 去掉空格，改变源码缩进）。
- 期望：加行/加列后光标进新行/新列的第一格；Tab 到下一格放在 trim 后内容起点；首格 Shift+Tab 留在编辑器内（no-op 或由表格处理）。
- 最小修复：`tableCellOffset` 对跳转返回 `c.start + (c.text 前导空白数)`（保持 `tableColIndex` 等不变；或加 `tableCellCaretOffset`）；`handleTableTab` 的 `'add'` 分支 await 新 meta 后把光标放到新行首格；`mutateBlock` 支持显式 caret；表首 Shift+Tab 返回 true 吞掉。测试：最后格 Tab→输入落新行首格；Tab 后输入无额外空格；首格 Shift+Tab 焦点保持。

### [B-14] 表格含转义竖线 `\|` 的单元格：列定位/加列/合并全部错列、丢字
- 严重度：P2｜置信度：高（`probe1.ts` 实跑）
- 位置：`web/src/markup-edit.ts:16-30`（`rowCellRanges` 按裸 `|` 切）、`36-49`、`194-212`（`tableInsertCol` 用 `split('|')`）、`250-284`（`tableMerge`）
- 复现/实测：源
  ```
  | a \| b | c |
  | --- | --- |
  | 1 | 2 |
  ```
  （合法 GFM：第一格文字 `a | b`）
  - `tableInsertCol(src, 0)` → `"| a \\|  | b | c |\n| --- | --- | --- |\n| 1 |  | 2 |"`：空插入列跑到 `\|` 后、原 `b` 被挤成新列，数据行变成 `1 |  | 2`（错列）。
  - `tableMerge(src,1,0,1,1)` → `<td>a \</td><td>b</td><td>c</td>`：转义破坏、表头多出一列，`colspan=2` 只覆盖原 `a` 一半。
  - `tableDataIndex` 把 `\|` 两侧当两个 cell；`paintTableCell` 高亮错格。
- 期望：`\|` 作为单元格内容，不参与分列；`rowCellRanges` 统一跳过被奇数个反斜杠转义的 `|`（同样处理行内代码里的 `\|`），`tableInsertCol` 用同一套 cells 而不是 `split('|')`。
- 最小修复：`rowCellRanges` 循环里判断前一字符是否为未转义 `\`；`tableInsertCol` 基于 ranges 重建；`tableMerge` 的 `rowCellTexts` 解转义 `\|`→`|`。测试：`a \| b | c` 的加列/合并/Tab/高亮。

### [B-15] 合并单元格把整表转 HTML：所有单元格里的 Markdown 行内格式变字面文本、对齐/列宽丢失；合并后右键仍出 Markdown 表格菜单，“下方加一行”追加字面 `|  |` 段落；合并区域覆盖到表末会生成空 `<tr></tr>`
- 严重度：P2｜置信度：高（`probe1.ts` + `marked`/DOM 逻辑）
- 位置：`web/src/markup-edit.ts:250-284`（`tableMerge`：直接 `esc(data[r][c])` 不渲染 Markdown；不输出 `align`/`mo-cols`；最右整行合并仍输出 `<tr></tr>`）；`web/src/main.ts:7534-7565`（只要 `blk.querySelector('table')` 就给 Markdown 表格菜单）；`markup-edit.ts:64-71`（`tableAddRow` 对 HTML 回落成 `|  |`）
- 实测：
  - `tableMerge('| **a** | [l](u) | \`c\` |\n| --- | --- | --- |\n| 1 | 2 | 3 |',1,0,1,1)` → `<td>**a**</td><td>[l](u)</td><td>\`c\`</td>`：合并后 `**a**`、链接、行内代码全部以字面源码显示（HTML 块内不再解析 Markdown）；`tableColWidths` 的 `<!-- mo-cols -->` 丢失。
  - 对合并后的 HTML 表格右键“下方加一行”：`tableAddRow(html)` 返回 `…</table>\n|  |` → 文档尾部多出字面段落 `|  |`。左/中/右对齐在 HTML 表上静默 no-op；右侧加一列/删除行同样 no-op（但菜单仍显示）。
  - `tableMerge('| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |',1,0,2,1)` → 第二数据行是 `<tr></tr>`（空行节点）。
- 期望：合并前把各格的行内 Markdown 转成 HTML；保留列对齐与列宽（或至少提示会丢失）；合并后的 HTML 表不显示 Markdown 表格菜单，或支持增删行列；整行合并跳过空 `<tr>`。
- 最小修复：`tableMerge` 对单元格先走一个轻量 inline Markdown→HTML（`**`/`*`/`~~`/`` ` ``/`[..](..)`/`==`）并保留原有 `align` 属性/列宽；`showEditorContextMenu` 按 `isTable(src)`（或 `data-md-table`）决定是否给表格项；`tableAddRow` 对 `<table>` 源返回 `src`；合并后跳过 `r>top` 且该行所有列均被覆盖的 `<tr>`。测试：含行内格式/对齐/列宽的合并渲染；合并后右键菜单；合并末两行。

### [B-16] 从编辑器复制（带 HTML）再粘贴回来会丢图片、任务勾选态、嵌套层级、合并单元格、代码语言、硬换行
- 严重度：P2（WYSIWYG 内部复制粘贴/网页粘贴的数据丢失）｜置信度：高（headless Chrome 实跑 `paste-html.ts`，`paste-harness.html` 输出）
- 位置：`web/src/paste-html.ts:31-104`（`render` 的 switch 无 `IMG`/`INPUT` 分支），`118-121`（`list` 展平嵌套 `render(li).trim()` 后直接拼行），`123-142`（`tableToMd` 忽略 `colspan/rowspan`），`56-59`（`PRE` 丢 `language-*`），`39-40`（`BR` → `\n` 在 Markdown 是软换行）；（接线）`web/src/main.ts:7780-7800` 有 HTML 必走 `htmlToMarkdown`，`6077-6106`/`6135-6138` 复制会带 text/html
- 实测（Chrome `htmlToMarkdown` 结果）：
  - 任务列表 `<ul><li><input type=checkbox checked> done</li><li><input type=checkbox> todo</li></ul>` → `"- done\n- todo"`（勾选态与任务列表全丢）；行内 checkbox → `"inline"`。
  - 含图段落 `<p>text <img src="a.png" alt="cat" width="240"> tail</p>` → `"text  tail"`（**图片整段消失**）。在编辑器里复制含图段落再粘贴，图片就没了。
  - 嵌套列表 `<ul><li>parent<ul><li>child</li></ul></li></ul>` → `"- parent\n- child"`（层级展平）。
  - 合并表 → `| a | b |\n| --- | --- |\n| 1 |  |\n| 3 | 4 |`（合并丢失、空列）。
  - `<pre><code class="language-js">const x = 1\n</code></pre>` → ` ```\nconst x = 1\n``` `（js 语言丢失，语法高亮消失）。
  - `<p>line1<br>line2</p>` → `"line1\nline2"`（渲染成同一段空格，硬换行丢失）。
- 期望：内部复制/粘贴无损（至少图片、任务勾选、嵌套列表、合并表、代码语言、br 保留）；或复制时额外写一个 `application/x-mo-markdown` 私有类型，粘贴优先用它（`copyRendered` 已经能拿到 markdown，见 `gatherCopy`）。
- 最小修复：`paste` 事件优先读自定义 Markdown 类型；`htmlToMarkdown` 补 `IMG`→`![alt](src)`、`INPUT[type=checkbox]`→任务项/`- [x]`、列表递归缩进、`PRE` 取 `language-*`、`BR`→`  \n` 或 `\\\n`、表格 `colspan/rowspan` 降级保留列。测试：上面的 6 个 HTML 用例往返。

### [B-17] 提醒框（callout）切换到其它块类型会残留字面 `[!NOTE]`；引用里包的列表转列表/正文残留内部 `- `；引用/列表的多层标记只剥一层
- 严重度：P2｜置信度：高（`probe1.ts`）
- 位置：`web/src/paragraph.ts:92-107`（`splitHead` 一次只剥一种标记，且 `> ` 只剥一层；没有 `[!TYPE]` 概念）、`198-247`（`rewrite` 的 `p`/`h*`/`ul`/`ol`/`task` 全部直接 `mark` 上 `heads[].text`）；`main.ts:6489-6540`（ALERT 不特殊处理，右键/命令面板都能选）
- 实测：
  - `rewrite('p', ['> [!NOTE]', '> 这是提示'])` → `"[!NOTE]\n这是提示"`；`h1` → `"# [!NOTE]\n这是提示"`；`ul` → `"- [!NOTE]\n- 这是提示"`；`task` 同理；`[!WARNING]`/`[!TIP]` 同样。用户从警告框切正文后看到一行字面 `[!NOTE]`。
  - `rewrite('p', ['> - a', '> - b'])` → `"- a\n- b"`（选了“正文”却得到列表，因为内层 `- ` 没被剥）；`ul` → `"- - a\n- - b"`；`ol` → `"1. - a\n1. - b"`；`h1` → `"# - a\n- b"`。引用里标题 `> # h` 转正文 → `# h`（还是标题）。`> 1. x` 转 ul → `- 1. x`。
  - 嵌套引用/任务内嵌同上（只剥一层）。
- 期望：`rewrite` 剥掉所有“容器前缀”（可循环 `splitHead` 直到 `marker` 为空，识别 `> [!TYPE]` 整行作为 callout 头丢弃，并在 `p` 时把剩下的 `- `/`# ` 当正文/或按层级全部剥掉）；callout 转其它类型时去掉 marker 行。
- 最小修复：`splitHead` 支持迭代（返回 `layers`）或提供 `stripAllHeads(line)`；`rewrite` 各 case 用“最终 text”；`[!TYPE]` 行在非 `callout` 命令时跳过；`callout` 命令若已有 marker 行不重复加。测试：alert→p/h1/ul/quote；`> - a`→p/ul/ol/task/h1；`> # h`→p；嵌套 `> - [ ] x`。

### [B-18] Setext 标题（`Title\n====` / `Title\n---`）无法转换：选“正文”无变化，选 H1/H2 把下划线留在正文里
- 严重度：P2（合法 CommonMark 输入的块命令失效/产生垃圾文本）｜置信度：高（`probe1.ts` + 语义推导）
- 位置：`web/src/paragraph.ts:92-107`（`splitHead` 不认 setext 下划线行）、`215-226`（`h*` 只加 `#` 到首行，其余行原样；`p` 原样 join）
- 实测：`rewrite('p', ['Title','===='])` → `"Title\n===="`（仍是 H1，no-op）；`rewrite('h1', ...)` → `"# Title\n===="`（`====` 变正文）；`h2` → `"## Title\n===="`；`h3` → `"### Title\n===="`；`quote` → `"> Title\n> ===="`（引用里的 setext 标题 + 下划线变文字）；`ul` → `"- Title\n- ===="`（多出 `- ====` 列表项）。`Title\n---` 同理；`p` 无变化且仍是 H2。
- 期望：识别 setext 标题块（首行后紧跟 `^ {0,3}(=+|-+)\s*$`）：转 `p`/其他时丢弃/按级别转换下划线；`h1` 只保留 `# Title`。
- 最小修复：`rewrite` 开头若 `lines.length>=2 && /^ {0,3}(=+|-+)\s*$/.test(lines[1])` 且首行非空 → 视为 setext 标题：先把 `lines = [lines[0]]` 再走 switch（`p` 得首行；`h*` 得 `# Title`；`ul` 得 `- Title`）。测试：`Title\n====`/`Title\n---` 各命令输出。

### [B-19] “格式 > 高亮”（⌘⇧H / `==…==`）跨行内元素或跨软换行时不折叠：页面显示字面 `==`；只有纯单文本节点的选区能生效
- 严重度：P2｜置信度：高（`eq-fold.ts` 逻辑 + `probe2.ts` + `marked`）
- 位置：`web/src/eq-fold.ts:5-18`（`splitEq` 正则 `==([^=\n]+?)==`，按**单个文本节点**分别匹配）、`21-36`（逐 text node `splitEq`）；`web/src/main.ts:813`/`wire...` 只在渲染时 `foldEqIn(el, src)`；`web/src/inline-format.ts:44-45`、`63-75`（直接包 `==`）
- 复现/实测：
  - 源 `a **b** c`，鼠标从 `a` 拖到 `c`（raw `0..9`），按 ⌘⇧H → `==a **b** c==`；`marked`：`==a <strong>b</strong> c==`（强元素/文本节点被拆开）。`foldEqIn` 逐节点：第一个文本节点 `"==a "` 没有闭合 `==`，结尾 `" c=="` 没有开；页面直接显示 `==a b c==`（粗体在中间）。
  - 同理跨 `[链接](url)`、`` `代码` ``、斜体、`<mark>` 等任何 inline 元素，高亮全部变字面 `==`。跨软换行（`==a\nb==`）也被 `[^=\n]` 拒绝。
  - 反向：已有 `==a **b** c==`（手写）同样不渲染；`**==重点==**` 能渲染是因为 `==` 在同一 strong 文本节点内。
- 期望：高亮跨行内节点也应包裹；或 ⌘⇧H 对跨 inline 元素的选区明确拒绝/改用 `<mark>` 方案；`splitEq` 应能跨文本节点配对（至少跨软换行与 weak break）。
- 最小修复：在 `foldEqIn` 前把块内所有“可折叠文本节点”的文本拼接按块级映射配对 `==`，再按节点边界切分 `<mark>`（`data-src` 用拼接偏移）；或 `applyInline('highlight')` 改成写 `<mark>`（comrak unsafe 允许）并让 `clearFormat` 已支持 `<mark>`。测试：`==a **b** c==`、`==a [l](u) b==`、`==a\nb==` 的渲染与光标映射。

### [B-20] Ordered list 的 Tab 缩进只加 2 空格，`1. ` 需要 3 空格、`10. ` 需要 4 空格：按 Tab 不会形成嵌套，列表层级不变
- 严重度：P2｜置信度：高（`indentList` 输出 + `marked` 对照）
- 位置：`web/src/markup-edit.ts:299-321`（`indentList`：非引用/非代码行一律 `  ${line}`，`318`）；`web/src/main.ts:6889-6926`（`handleListTab` 任何块都调它）
- 实测：
  - `indentList('1. a\n2. b', 2, false)` → `'  1. a\n2. b'`；`marked.parse('1. a\n  1. b')` → 两个**同级** `<li>`（平铺），只有 3 空格 `1. a\n   1. b` 才嵌套。`10. a` 需要 4 空格，加 2 也不嵌套。
  - 对普通段落/标题 Tab 加 2 空格：按两次（4 空格）→ 块变缩进代码块；对 `~~~` 围栏行 Tab 不被 `^\s*```` 守卫拦住，会加 2 空格（围栏仍有效但语义变了）；对提醒框首行 Tab 变 `> > [!NOTE]`、Shift+Tab 变 `[!NOTE]`（ALERT 失效）。
  - 表中 Shift+Tab 首格/或未命中 cell 时落到 `indentList`（见 B-13）。
  - `indentList` 永远只动光标所在行；选中多行按 Tab 只缩进一行并折叠选区。
- 期望：Tab 缩进量 = 该列表项 marker 宽度（`- `/`* `=2`、`1. `=3、`10. `=4、`1) `=3、`- [ ] `=6` 时按内容列），按层级嵌套；块命令只对列表项（或按块类型白名单）生效；ALERT/FM 行不参与。
- 最小修复：`indentList` 计算 `needed = /^(\s*)([-*+]|\d+[.)])(\s+)/` 的 marker+space 宽度（任务项用该宽度）而不是固定 2；`handleListTab` 仅对 `KIND.LIST`/普通段落（或显式允许的块）调用；围栏守卫加 `~~~`；ALERT 不处理。测试：`1. a`/`10. a`/`- [ ] a` Tab 后 `marked` 渲染确为嵌套；Shift+Tab 回退；多行选区。

### [B-21] 空文档/新段占位 ZWSP 相关的几个 Enter/占位边缘：Enter 在段落开头无可视效果；Shift+Enter 在列表块变软换行；表格内按 Enter 把一行拆成两行
- 严重度：P2/P3｜置信度：高（代码路径；不逐条实机）
- 位置：`web/src/main.ts:3701-3716`（`applyParagraphEnter` 只在文末/空白后加 ZWSP；段首无占位）、`3675-3686`（`enterKeepsSoftNewline` 含 LIST/TABLE）、`3719-3726`（`applyHardBreakEnter` 对 LIST 返回 false）
- 复现/说明：
  - 段落 `hello` 光标在最前按 Enter：插入 `\n\n` 但前/后无可编辑空块（`after` 非空白不加 ZWSP），块仍是 `hello`、caret 回到正文 0；画面几乎无变化，只能再按一次在同一段前继续堆空行；无法在段前新建空段落。选 `First\n\nSecond` 在 `Second` 开头 Enter 同理。
  - 列表项内 Shift+Enter：`applyHardBreakEnter` 因 `enterKeepsSoftNewline()`（LIST=true）直接 return false，回退 textarea 默认换行 = 软换行（不是 `\\\n` 硬换行）；同一按键在标题/引用/普通段是硬换行，行为不一致。
  - 表格 cell 内 Enter：`enterKeepsSoftNewline()` TABLE=true → 默认 `\n` 插入表格源码。`| a | b |\n| --- | --- |\n| he\nllo | x |` → `marked` 渲染为两行：`he`（第二列空）/`llo | x`，单元格数据被拆行错位。应阻止或移到下一行。
- 最小修复：段首 Enter 可插入 `\u200b\n\n` 占位空段（用与段尾相同 ZWSP 策略）；`applyHardBreakEnter` 先于 `enterKeepsSoftNewline` 或在 LIST 内也写 `\\\n`；表格 Enter 拦截为“移到下一行/忽略”。测试：段首 Enter 产生新块/可见空段；列表 Shift+Enter 出现 `\\\n`；表格 Enter 不改变行数。

---

## P3

### [B-22] 表格 Tab / 首格等细节（部分归入 B-13/B-20）：不完整行插列错位；首格 Shift+Tab 焦点逃逸；`tableMerge` 空 `<tr>`
- 位置：`markup-edit.ts:194-212`（`tableInsertCol` 每行按本行 `cells` 夹 `col+1`，对 ragged 行插错位置）、`250-284`；`main.ts:6916-6926`
- 实测：`| a | b |\n| --- | --- |\n| 1 |`（合法，缺一格）在 col 0 插入：输出 `| a |  | b |\n| --- | --- | --- |\n| 1 |  |`（新列插到了 `1` 后面而不是前面；按表头应在 a 前）。`tableMerge` 对最右整行合并输出 `<tr></tr>`（见 B-15）。表首格 Shift+Tab 焦点逃逸（见 B-13）。
- 修复：`tableInsertCol` 以表头列数/分隔行列数为准，按 header col 计算插入下标；对 ragged 行先补齐空 cell。

### [B-23] 多步操作不是一个 undo 单位：跨块格式化每块一条、插入脚注两条、表格/图片 mutate 各一条
- 位置：`main.ts:6317-6349`（每块一次 `edit`）、`7223-7247`（`insertFootnote` 先追加定义再插引用）、`6945-6967`（`mutateBlock` 一次 edit，本身只一条但光标问题见上）；Rust `edit.rs:315-333`
- 实际：跨 3 块加粗需按 3 次 ⌘Z；插入脚注后按一次 ⌘Z 只删引用，文档尾部留 `\n\n[^1]: ` 悬空定义（无引用定义 comrak 不渲染，但源里存在）；再按一次才干净。moveBlock 见 B-04（最严重）。
- 最小修复：Rust 加事务批量编辑或前端把连续 `edit` 合并成一个 Change；脚注先算好两个位置后一次提交（或包同一批）；测试单次 ⌘Z 还原整个操作。

### [B-24] 纯文本粘贴不走 `replaceEditorText`，跨块选区时粘贴只落到单块/无视 span 选区；跨块复制粘贴格式/图片等 HTML 路径另见 B-16
- 严重度：P3（依赖剪贴板无 HTML 的场景）｜置信度：中高（静态）
- 位置：`web/src/main.ts:7780-7800`（`paste` 监听：无 image 且无 text/html 时直接 return，不 preventDefault、不调 `replaceEditorText`）、`3599-3608`（只有 keydown 的 span 替换）、`6374-6431`；`spanSel` 的跨块范围在原生 textarea paste 中不会被替换
- 复现（推理）：跨块拖选若干段 → 从纯文本编辑器复制一段文字 → ⌘V：浏览器原生把文字插进 proxy textarea 当前（折叠）插入点 → 仅修改 activeBlock 的一处，原跨块选区仍保留/未替换。若剪贴板带 HTML 则走 `replaceEditorText` 会正确替换 span。还有：多行纯文本粘贴进段落只插 `\n`（软换行，渲染成空格），不拆段/不转硬换行。
- 期望：paste 事件对纯文本也 `preventDefault()` 并走 `replaceEditorText(plain)`（自动尊重 spanSel/整篇选区）；对多行纯文本按需要转段落/硬换行。
- 修复：`paste` 末尾无条件处理 plain（`insertClipboard('', plain)`）；补跨块选区 ⌘V 测试。

### [B-25] 其它小项（逐一列出，未单独立大条）
- **拖动列表项重排实际不存在**：README 第 60 行称“块和列表项可拖动重排”，但 `wireBlockGrip`（`main.ts:7407-7422`）只给整块 `.blk` 加 grip；旧 `.li-grip` 的 DOM/拖拽逻辑已在 `462dd69` 移除，只剩 `style.css:4583/4608` 死样式、`main.ts:54` 未用的 `reorderLines` 导入、`markup-edit.ts:287-293` 未用的 `reorderLines`。列表项不能单独拖动（`reorderLines` 无调用）。P3 文档/功能缺口。
- **`reorderLines` 是死代码且导入未用**（同上），可删或补回；`withImageAlt`/`withImageWidth` 只按 URL 匹配，同段两张同 src 图片会一起改（`probe1.ts`：`![a](p.png) ![b](p.png)` → 两张都改成 width 240/alt X）。`withImageWidth` 对带 title 的 `![alt](a.png "Logo")` 或 URL 含括号的图片匹配失败/整段 no-op（`probe1.ts`：`![w](https://x/F_(a).png)` 不变）；`withImageAlt` 对 alt 含 `\]` 的图片不生效。
- **`detectSlash` 在带 ZWSP 占位的段落**：新段 ZWSP 后若按 End/→ 再打 `/`，源码为 `\u200b/…`，`src[i-1]` 是 ZWSP 而非 `\n` → 不弹斜杠菜单（`slash-menu.ts:22`）。直接键入 `/` 会替换 ZWSP 所以正常，边缘。
- **`insideInlineCode` 只数反引号奇偶**：转义 `` \` `` 也计数、多反引号 code span 边界不全；仅影响菜单抑制（可能误隐藏/误显示）。
- **`indentList` 在 `\nabc` 时偏移 0 选错行**（`lastIndexOf('\n', Max(0, at-1))+1`，at=0 且首字符为换行时 lineStart=1；块源码通常不以换行开头，低概率）。
- **`withImageWidth` 的 URL 匹配用 `url.endsWith(clean)`**：可能把相对路径后缀相同的另一张图替换/改写（如 `a/cat.png` 与 `cat.png`），且同一块全部同 URL 图片。P3。
- **`tableColWidths` 过滤 `<48` 的值会吞掉占位 0**：`<!-- mo-cols: 0,300 -->` 被读成 `[300]`，`applyTableWidths` 把宽度套到第 0 列（合并后的 HTML 表 resize 会出现，见 B-15）。
- **`runInline`/`runBlockCommand` 不在计算前 `await lastEdit/editTail`**：快速「打字 → 立刻 ⌘B/⌘1」时 `activeRaw` 可能还是上一笔，`applyInline` 基于旧 raw 计算范围、job 却用新 meta，可能打在错误位置（对照 `applyWikilink` 有 `await lastEdit`）。概率低，列疑似（需时序压测）。

---

## 疑似 / 未证实（建议真机复核）

1. **“框选单元格后右键合并”可能根本不可达**：`wireTable` 的 `table.addEventListener('pointerdown', …)`（`main.ts:7324-7334`）不检查 `e.button`，右键 pointerdown 会把 `cellRange` 重置为当前单格；随后 `contextmenu` → `showEditorContextMenu` 的合并项条件 `cellRange.r0 !== r1 || c0 !== c1`（`7556`）已不成立 → 菜单不显示“合并单元格”。只有 `Shift+右键` 能保留/扩展范围。置信度：中高（Pointer Events 规范下右键会发 `pointerdown`；未能在真机 WebKit 复核事件顺序）。建议 Chrome CDP 右键或真机验证；修复：`wireTable` pointerdown 仅 `e.button === 0` 时改 `cellRange`；`contextmenu` 在重置前保存范围。
2. **`cellRange` 跨标签/重渲染陈旧**：模块级 `cellRange` 只在合并成功时置 null（`main.ts:7355/7562`），切标签、切文档、表格重渲染/增删行都不清。在文档 A 选一块，切到文档 B 同一 index 的表格右键 → 仍可能显示“合并单元格”，用旧行列合并 B 表错误区域。置信度：中（静态确定无清理，但需 UI 实测）。
3. **`runInline`/`runBlockCommand` 与在途 `commitInput` 的竞态**（见 B-25 最后一条）：快速输入后立即格式化可能错位；需用慢 IPC/时序测试复现。
4. **`applyEdit` 中 `wholeDoc` 保持问题（applySlashCommand wholeDoc 分支 `applyEdit(out, true, tab)`）**：在 `selectAll` 状态下触发斜杠命令（实际 `/` 菜单在 wholeDoc 时 `refreshSlashMenu` 可能不弹？）或 `applyWikilink` 的 wholeDoc 分支 `applyEdit(out,false)` 是否会因 `wholeDoc` 仍 true 导致光标/activeRaw 为空。未逐路径实测，列疑似。
5. **右键菜单/命令面板在非编辑器焦点时执行 `runInline`**：`runCmd` 的 `decideRunCmd` 对 `bold`/`italic`/块命令在 `textEntryFocused()` 时仍返回 `exec`（`editor-context.ts:93-100` 只有 select-all/undo/redo 和少数 skip）；若设置页输入框聚焦时通过原生菜单触发“格式→加粗”/段落菜单，或命令面板在输入框场景被打开后执行，可能改到正文（`runInline` 无 `editorFocused()` 判断）。置信度：低中各半，需真实菜单触发验证。
6. **`runBlockCommand` 在 ALERT 上“标题1”后 alert 是否被拆成 H1 + paragraph**：`rewrite('h1', alert)` 输出 `# [!NOTE]\n这是提示`，理论上 H1 标题为 `[!NOTE]` + 段落；纯函数已确认输出，但未真机确认 comrak 解析结果。可归入 B-17。

---

## 已检查暂未发现新问题 / 正常项

- `sourceLineSpan`（`paragraph.ts:61-78`）：单行/多行/反向选区/末尾换行/空选区 结果符合注释，无新发现。
- `lineRanges` 对 CRLF 的 `end` 排除 `\r` 正确；`findTarget` 对嵌套列表项边界（同缩进划分、续行归并）在常见样本上正确。
- 列表 Enter 的普通续写（`- foo`、`* item`、`+ item`、`1. item`、`3. item`、任务 `[x]`/`[ ]`、缩进 `\t` 列表）除 `1)` 外输出与 sel 正确；**`1) foo`（CommonMark 合法的 `)` 有序标记）不被 `LIST_RE` 匹配 → Enter 落到软换行，不续项**（`list-enter.ts:7` 仅 `\d+\.`；`paragraph.ts`/`indentList` 都接受 `[.)]`，前后不一致）。应并入 B-06 或单列：`1) foo`+Enter 应续 `2) `。我把它并入 B-06 相关修复。
- `applyInline` 常规单标记：`hello`→`**hello**`、`**hello**` 内/整段取消、`*hello*` 取消、`***hello***` 内 ⌘B 取消为 `*hello*`、链接选择/编辑 URL、删除线 `~~`、`==` 基本切换 正确（`probe2.ts`）。
- `clear-format` 对整段 `**a** and *b*`（raw 0..13）、嵌套 `**a *b* c**`（0..11）、纯 `_` 单标记内部的常规选区能清对（问题只在边界/跨 span，见 B-12）。
- `tableCellOffset`/`tableAddRow`/`tableInsertCol`/`tableMerge`/`tableAlign`/`tableDeleteRowAt` 对常规有/无首尾竖线的 2–3 列等宽表、`tableInsertColAt` 按 header 列、`tableDeleteRowAt` 表头保护：`probe1.ts`/现有 `p2-editor.test.ts` 通过（问题集中在 `\|`、ragged 行、HTML 合并表、Tab 后光标，见 B-13~B-15、B-22）。
- `withImageWidth` 对普通远程图/相对图输出 `<img width>` 并能被 `imageWidths` 读回；`imageWidths` 正则基本往返 OK；`tagsToFrontMatter` 现有测试通过（未深挖）。
- `applyInline` 对纯 LF 跨行（`a\nb`）加粗正确（CRLF 双换行是 `runInline` 层的 `text.replace(/\n/g, eolOf(raw))` 问题——**CRLF 文档里跨行加粗/清除格式会把原 `\r\n` 变成 `\r\r\n`，再经 Rust `normalize_eol` 变 `\r\n\r\n`，即多出一个空行**；最小修复：`runInline`/`runInlineSpan` 发送前 `.replace(/\r\n/g,'\n').replace(/\n/g, eolOf(raw))`，或 Rust 端统一后不再二次替换。此条应并入 P2；`probe2.ts` 实测 `sent="**a\r\r\nb**"` → `normalize_eol` 得 `**a\r\n\r\nb**`。位置 `main.ts:6306`、`6342`、`3147` 同类；`replaceSpan`、`insertAtCaret` 也把用户文本 LF→EOL 是先做（文本一般无 CR），但 `applyInline` 返回的 text 来自 raw 片段，含 `\r\n`！归为 **B-26（P2，CRLF 多行行内格式多插空行）**。）
- `caret.ts` 的 `sourceToDom`/`domToSource` 在纯文本、加粗、链接、wikilink、任务、代码、emoji 样本上往返单调正确（`probe5.ts`）；实体/转义/行内 HTML 例外见 B-08。
- `runBlockCommand` 单次 `edit` 的 undo 语义（普通块转换）本身一步还原；`applyParagraphEnter` 的 `onlyWs`/ZWSP 占位与现有 selftest T6a-d 一致；未发现 ZWSP 在普通 Enter 路径的额外问题（除 B-01/B-21）。
- 只读模式：`runBlockCommand`/`runInline`/`handleEnter`/`handleListTab`/`handleTableTab`/`paste` 有 readOnly 守卫；`content` checkbox 有只读拦截（P2-19 已修）。
- 任务勾选 `setTaskChecked` 正则取 `<li>` 内首个 `[ xX]` 正常顺序；未发现嵌套任务误勾（未真机）。
- 现有测试全部通过，但与本轮相关的纯函数测试覆盖缺口：`paragraph.ts` 无测试、`list-enter` 无测试、`caret.align` 无测试、`eq-fold` 无测试、`runInlineSpan`/`moveBlock`/表格 Tab 流程/空文档转换/粘贴往返均无测试。

---

## 脚本索引（/tmp/audit-blocks/）
- `probe1.ts`：paragraph `rewrite`/`findTarget`、`tryListEnter`、`indentList`、`table*`、图片 helper、slash/wikilink detect 的批量输出。
- `probe2.ts`：`applyInline` 30+ 选区 × `marked` 渲染对照、CRLF roundtrip。
- `probe3.ts`/`probe6.ts`：clear-format 边界、列表空项、跨格式选区。
- `probe4.ts`：`moveBlock` 文本级模拟与单次 undo 结果。
- `probe5.mjs`：`align` 对实体/转义/链接/任务/wikilink/emoji 的映射表。
- `paste-harness.html` + `paste-html.js`：headless Chrome 实跑 `htmlToMarkdown` 的 11 个剪贴板用例。
- `mdcheck*.mjs`：`marked` 渲染对照（`** hello**`、`1. a\n  1. b`、`**- a`、`C\nA\n`、表格断行等）。
