# MarkEditor 输入/光标/IME/保存队列 深挖审查（2026-12-18）

只读审查：未改仓库文件。实验脚本全部在 `/tmp/audit-input/`。
验证方式：
- **真 Chrome headless + 真 `web/src/main.ts` + 真 Vite**：`/tmp/audit-input/vite.harness.mjs` 起在 1433（已停），把 `mock-init.js` 注入到 `web/index.html` 的 `main.ts` 之前；`mock-init.js` 模拟 Tauri `invoke` + 一个与 Rust `Editor` 同语义的块模型（空行分段、块内 UTF-16 偏移、结构性编辑整篇重建、undo 栈），因此测到的是**真实前端代码路径 + 真实浏览器默认行为**（CDP 真键盘/鼠标事件）。脚本 `t03`–`t07`、`t06b`。
- **Rust 真 `Editor`**：`/tmp/audit-input/rust_probe.rs` 直接链到仓库已编译的 `src-tauri/target/debug/libmo.rlib`（只读）实跑。
- 纯静态推理的条目标了「静态推理」。

---

## 实测确认（按严重度）

### P1-1 全选/清空全文后，编辑器「打字死亡」：字符只进隐藏 textarea，文档不变、光标消失、Enter 也无效
- **用户症状**：`⌘A` → `Backspace`/`Delete` 清空整篇后继续打字，屏幕没有任何反应；光标消失；连按 Enter 也不出现新段。只有「点击正文空白处」或 `⌘Z` 才能恢复。
- **file**：`web/src/main.ts:3187-3295`（`applyEdit`：`wholeDoc=false` 3194、`activeBlock=out.caret_block` 3256）、`3100-3118`（`commitInput` 里 `if (!whole && block < 0) return` / `if (!meta) return`）、`5588-5609`（`selectAll`）、`3943-3953`（`drawCaret` 在 `!blk` 时直接隐藏光标）、`3067-3094`（`beginEmptyEdit` 只在点击空白/新建时调用）。
- **实测**（`t03-selectall-delete.mjs`）：
  1. 新建 → 输入 `hello` → `⌘A`（stats 显示「已选中全文」）→ `Backspace` → `doc=""`、`blocks=0`。
  2. 输入 `abc` → `doc=""`、`proxy.value="abc"`、`.md-caret` `display:none`；按 Enter 后 `doc` 仍为 `""`。
  3. 点击正文空白处再输入 `z` → `doc="z"`（恢复）。
- **Rust 佐证**（`rust_probe.rs`）：`Editor::new("hi").edit(0,2,"")` → `block_count=0, caret_block=0, caret_u16=0, caret_source="", full=false, meta=[]`。
- **根因**：整篇删空后 `out.block_count=0`，前端 `applyEdit` 仍把 `wholeDoc` 置 false、`activeBlock=0`；`v.metaCount()===0`，`drawCaret` 找不到 `nodeAt(0)` 隐藏光标；之后 `commitInput` 走单块分支，`blockMeta(tab,0)` 为 `undefined` 直接 return，`proxy.ta.value` 里的字永远不落 Rust。`applyEdit` 没有像 `resyncAfterScrub`（`main.ts:4207/4232`）那样处理 `block_count===0` 回到 `beginEmptyEdit`/`wholeDoc` 态。
- **最小修复**：`applyEdit` 在 `origin===curId` 且 `out.block_count===0` 时进入空文档编辑态（等价 `beginEmptyEdit()`：`wholeDoc=true, activeBlock=-1, activeRaw=''`，proxy 置 `''` 并聚焦，显示光标/空占位）；或 `commitInput` 对 `wholeDoc || v.metaCount()===0` 走整篇编辑分支。注意保留 undo（`⌘Z` 应还能恢复）。
- **回归测试**：新文档输入 `hello` → Cmd+A → Backspace → 打字 `abc` → 断言 `get_document_text()=="abc"` 且 caret 可见；单段 `a` 退格删空后再打字同理；Cmd+A → Enter 后再打字同理。

### P1-2 从「源码模式」切回「所见即所得」后直接打字无效（proxy 有焦点但 activeBlock=-1）
- **用户症状**：`⌘/` 或点源码按钮进源码模式，再切回 WYSIWYG：光标不显示，直接敲字「没有」——字其实攒在透明 textarea 里，文档不变；Enter 也无效；点一下正文块才恢复。
- **file**：`web/src/main.ts:4070-4089`（`leaveSourceOnlyState` 把 `activeBlock=-1, activeRaw='', caretRaw=0, wholeDoc=false`，没有重新激活块）、`4120-4130`（`setViewMode('wysiwyg')` 只 `proxy.ta.focus()`）、`3100-3118`（`commitInput` 因 `block<0 && !whole` 返回）、`689-703`（`onInput`）、`3943-3953`（无 blk → 隐藏光标的 `drawCaret`）。
- **实测**（`t04-source-toggle.mjs`）：输入 `hello world` → 点 `#icon-source` → 再点回 → `dataset.view=wysiwyg`、`activeElement=TEXTAREA.md-proxy`、`.md-caret display:none` → 键入 `XYZ` 后 `doc="hello world"`、`proxy.value="hello worldXYZ"`；Enter 后 `doc` 仍不变；点击块后输入 `Q` → `doc="hello worldQ"`。
- **根因**：`leaveSourceOnlyState` 清空活动块后没有任何 `activateBlock`/`beginEmptyEdit`；`proxy.ta` 仍是旧单块内容但 `activeBlock=-1`，`commitInput` 静默丢弃。
- **最小修复**：`leaveSourceOnlyState` 结束时（或 `setViewMode('wysiwyg')` 的 rAF 里）按源码窗的光标位置激活对应块（至少 `activeBlock=0` + `activateBlock(0,...)`）；空文档走 `beginEmptyEdit`。`commitInput` 也可在 `activeBlock<0 && !wholeDoc && metaCount()>0` 时兜底激活。
- **回归测试**：见上流程；另测空文档源码态切回后打字、源码态 Cmd+Z 后切回。

### P1-3 分栏（split）下：WYSIWYG 侧打字后源码窗/`srcRaw` 不刷新；随后在源码窗打字按旧全文算偏移，字符落到错误位置（文档被写错）
- **用户症状**：`⌘⌥/` 分栏后，在右侧（所见即所得）打字，左侧源码不更新；再点左侧源码窗在末尾输入 `!`，`!` 跑到「hello」后面而不是末尾 → `hello! world`。
- **file**：`web/src/main.ts:3146-3163`（`commitSource` 用 `t.fullRaw` 做 diff 基线）、`3166-3178`（`syncSourceView` 在 WYSIWYG 侧纯打字路径从不被调用）、`3100-3144`（`commitInput` 不更新 `srcRaw/srcNorm/srcMode.value/t.fullRaw`）、`4056-4068`（`loadSourcePane` 只在切模式时同步一次）、`4051-4052`（全局 `srcRaw/srcNorm`）、`2381-2383`（srcMode 输入 → `commitSource`）。
- **实测**（`t07-split.mjs`）：`hello` → 点 `#icon-split`（左侧 `srcmode.value="hello"`）→ 在右侧点段落、`End`、输入 ` world` → `doc="hello world"` 而 `srcPane="hello"` → 点源码窗 `setSelectionRange(len,len)` 输入 `!` → `doc="hello! world"`、`srcPane="hello!"`；再输入 `??` → `doc="hello!?? world"`。期望 `hello world!` / `hello world!??`。
- **根因**：`commitSource` 的 `baseRaw=t.fullRaw`、`start/end=normToRaw(baseRaw,...)` 都基于**过期全文**；WYSIWYG 打字只更新 `activeRaw` 与块表，不更新 `t.fullRaw`/`srcRaw`/`srcMode.value`。`commitSource` 成功后还只把 `srcRaw=t.fullRaw` 写回（基于旧基线的结果），视图与真相永久分叉。
- **最小修复**：`commitInput`/`applyEdit`（`tab===curId && srcModeOn` 且非 `srcMode` 自己的编辑）后同步 `srcMode.value`/`srcRaw`/`srcNorm`/`t.fullRaw`（保留源码窗选区/滚动）；或 `commitSource` 在 job 内先 `get_document_text` 取最新全文做基线，并在成功后用 Rust 返回的新全文回填。切模式/输入前 `await editTail`。
- **回归测试**：split 下左右交替输入（含中段插入、删除、Enter 拆段、undo），断言两栏与 `get_document_text` 始终一致、光标位置正确。

### P2-1 跨块方向键（↑/↓）每换一个块就把目标块「钉到视口最顶端」，页面猛跳
- **用户症状**：在一屏能看到多段时按 `↓` 从第 1 段到第 2 段，视图整体上滚 48px，让第 2 段贴到顶栏下；继续 `↓` 每段都这样滚，像被强制吸顶。`↑` 同理。
- **file**：`web/src/main.ts:3489-3507`（`crossVertical` 在最后一行调用 `moveToBlock`）、`3477-3487`（`moveToBlock` 无条件 `await v.scrollToBlock(index)`）、`3509-3520`（`crossHorizontal` 同样无条件 `scrollToBlock`）、`web/src/virtual.ts:731-760`（`scrollTo(y)` 直接 `scrollTop=y`；`scrollToBlock` 把块顶对齐到 `content` 顶，**不判断是否已可见**）。
- **实测**（`t06b.mjs`，30 段）：清空焦点后 `scroller.scrollTop=0` → 点击第 0 段 → `End` → `ArrowDown`：`scrollTop` 由 `0` 跳到 `48`，`.blk[1]` 的 `getBoundingClientRect().top` 由 166 变 121（贴顶）；后续每按一次继续 +48。期望：目标块已在视口内时**不滚动**，仅在接近边缘时最小滚动。
- **根因**：跨块导航复用了「跳转到某块（查找/脚注）」的 `scrollToBlock`；它总是 `scrollTop=yAt(i)`。
- **最小修复**：`moveToBlock`/`crossHorizontal` 改用「保证可见」：若目标块矩形已在 `scroller` 可视区（留边距）内则不动；否则最小滚动到边缘。或给 `scrollToBlock` 加 `ensureVisible` 参数，导航传 true，`jumpTo` 保持现有对齐。
- **回归测试**：DOM 测试——30 块、目标块已在视口内调用 `moveToBlock`/按 `ArrowDown` 后 `scrollTop` 不变；仅在超出视口时滚动最小距离。

### P2-2 段落块边界无法用 Backspace/Delete 合并：块首 Backspace、块尾 Delete 均无反应
- **用户症状**：光标在第二段开头按 Backspace 想并到上一段 → 没反应；第一段末尾按 Delete 想删掉段间空行 → 没反应。只能先在别处删空行或选中跨块再删。
- **file**：`web/src/main.ts:3587-3641`（`onKey`：仅 `spanSel` 分支处理 Backspace/Delete，普通单块没有边界处理）、`2200+` 无 `beforeinput` 的 delete 处理、`proxy.ts` 只挂 Enter 的 `beforeinput`。textarea 只装当前块源码，偏移 0 的 Backspace / 末尾的 Delete 由浏览器原生吞掉，不会跨块。
- **实测**（`t05-boundary.mjs`）：`hello` → Enter → `world`；`Home` 后 `Backspace` → `doc` 仍 `"hello\n\nworld"`，2 块；`End` 后 `Delete` → 仍不变。期望块首 Backspace / 块尾 Delete 删除块间分隔（合并两段，光标落在拼接处），或至少跨块有一致行为。
- **根因**：缺跨块 Backspace/Delete（以及删除空行）的处理；`handleArrow` 已能跨块，删除键没有对称逻辑。
- **最小修复**：在 `onKey`/`beforeinput` 检测折叠光标 `selStart===0` 的 Backspace 与 `selEnd===value.length` 的 Delete：取相邻块 `sourceOf`，用 `edit` 删掉两块间分隔（连同当前块/上一块边界），光标放到合并点（可用 `placeCaret`/`activateBlock`）；空块直接删块。`handleEnter` 的拆段逆操作。
- **回归测试**：单行段落合并、多行段落/列表/引用边界、首块块首 Backspace 不动、末块块尾 Delete 不动、空文档/ZWSP 块。

### P2-3 「减弱动效」开启时，欢迎页点「新建文档」/「写出第一段」后编辑区没有焦点（打字无效，Enter 才偶然救回）
- **用户症状**：系统开了「减弱动态效果」（`prefers-reduced-motion: reduce`）时，冷启动欢迎页点「新建文档」或「写出第一段」，光标不出现、直接打字无反应；按一下 Enter 或点正文才恢复。普通模式不复现。
- **file**：`web/src/main.ts:1791-1813`（`wireWelcome`：`updateWelcome(true); proxy.ta.focus(); beginEmptyEdit()` 同一 tick）、`1833-1855`（`updateWelcome` 切 `#scroller.welcome-hidden` visibility）、`web/src/style.css:4940-4948`（reduce 下 `* { transition-duration: 0.01ms !important }`，让 `visibility` 也变成过渡属性）、`454-455` 无 `visibility` 过渡规则，仅 `#scroller.welcome-hidden { visibility:hidden }`（style.css:853）。
- **实测**：headless 默认即 `prefers-reduced-motion: reduce`：点欢迎页「新建文档」后 `document.activeElement=BODY`，键入 `hello` 无效果，Enter 后才出现 `\n\n\u200b`、随后 `world` 可输入（`t02-smoke` 第一轮输出）；`t01g/t01h/t01l` 证明 `focus()` 调用瞬间 `getComputedStyle(#scroller).visibility` 仍为 `hidden`（即使 class 已移除、甚至 inline `visibility:visible !important` 也仍是 hidden，50ms 后才变 visible）。用 CDP `Emulation.setEmulatedMedia(prefers-reduced-motion: no-preference)` 后同一流程 `activeElement=TEXTAREA.md-proxy`、输入正常。
- **根因**：`prefers-reduced-motion` 的全局 `transition-duration:0.01ms !important` 使 `visibility` 也进入过渡；`updateWelcome(true)` 移除 `welcome-hidden` 与 `proxy.ta.focus()` 在同一任务，focus 时元素仍被算作 `visibility:hidden` → 浏览器拒绝聚焦。
- **最小修复**：欢迎页点击后把 `proxy.ta.focus()` 延到下一帧（或 `requestAnimationFrame`/`setTimeout(0)`，或先强制 layout 再 focus）；`visibility` 不要参与 transition（`transition-property` 排除 visibility，或 reduce 规则只给 `opacity/transform`）。`beginEmptyEdit` 里的 focus 也同样处理。
- **回归测试**：`Emulation.setEmulatedMedia reduce` 下点欢迎页新建/示例 → `document.activeElement` 是 `.md-proxy` 且输入写入文档。

### P2-4 在段落中按 Enter / 粘贴多行等任何「插入换行」的编辑，Rust 返回**整篇所有块的 HTML+meta**，前端 `patchBlocks` 会把整篇文档挂成 DOM（虚拟滚动失效）
- **用户症状**（长文最明显）：在较长文档（几百块以上）里按 Enter 拆段、或粘贴多行文本，会卡一下；首屏 DOM 从「约百个节点」暴涨为全文块数（README 承诺 2.6MB/12916 块只挂约 108 个 DOM 元素）；滚动条/测量、随后的滚动卸载都变重。小文档表现为轻微停顿/闪动。
- **file**：`src-tauri/src/doc/edit.rs:497-510`（`rebuild_all = before.struct_changed || tail_verbatim_changed` → `(0, old_len, new_len)`）、`edit.rs:870-877`（`full = win_from==0 && win_old_len==n && win_new_len==n`；新旧块数不同 → false → `html` 对 `win_from..win_from+win_new_len` 全量渲染）、`web/src/main.ts:3223-3241`（`out.full` 为 false → `v.spliceBlocks(0, old_len, meta)` + `v.patchBlocks(0, out.html)`）、`web/src/virtual.ts:891-929`（`patchBlocks` 对 `htmls` 里每个 `i` 不在 `nodes` 就 createElement+appendChild → 整篇挂载并按 `offsetHeight` 全量测量）、`onMount`（`main.ts:797-833` 对每块跑 renderMath/...）。
- **实测**（`rust_probe.rs`，真 `Editor`）：
  - 500 段文档，在段中插入 `x`（普通字符）：`full=false, html.len=3, meta.len=3`（窗口仅 3 块，正常）。
  - 500 段文档，在段中插入 `\n\n`（Enter 拆段）：`full=false, html.len=501, meta.len=501, old=500 new=501`。
  - `\`\n`（Shift+Enter 硬换行，块数不变）：`full=true, html.len=0, meta.len=500`（不渲染但 `v.setBlocks` 全量摘除+重挂，见下）。
  - `edit(0,0,"\n\n")` 等 block-count 不变时 full=true 才跳过 HTML；只要拆/合块（Enter / 删空行 / 多行粘贴）就走全量。
- **根因**：`full` 语义把「整篇重建」与「块数不变」绑在一起；块数变化的结构性编辑被当成非 full 窗口编辑，却带着 `win_from=0, win_new_len=全篇` 的窗口，前端 `patchBlocks` 又把窗口里未挂载的块也建出来。
- **最小修复**：Rust 对 `win_from==0 && win_old_len==old_n && win_new_len==new_n`（整篇重建）一律置 `full=true`、不返回 html（`meta` 全量可保留或也省）；或前端对 `win_from===0 && win_old_len===oldCount` 的窗口调用 `v.setBlocks(meta)` 而不是 `patchBlocks`（按视口重取）；`patchBlocks` 应只更新 `this.nodes` 中已挂载的块，不为窗口外/未挂载块建 DOM。
- **回归测试**：Rust 单测：500 段中段 Enter → `out.full==true && out.html.is_empty()`；前端 DOM 测试：`patchBlocks` 不新增未挂载节点；E2E：长文中 Enter 后 `mountedCount()` 仍为视口量级。

---

## 静态推理 / 高置信（未在本次 harness 跑通端到端；代码链明确）

### P1-4 跨块选区（spanSel）在「原生纯文本粘贴 / IME 提交」时不被消费：只插入不替换，旧选区残留，下一键按过期偏移 `replaceSpan` 删错字
- **file**：`web/src/main.ts:7780-7800`（`paste` 监听只处理图片与 `text/html`；纯文本直接 return 让 textarea 原生粘贴）、`689-703`（`onInput` 不清 `spanSel`）、`3587-3641`（`onKey` 只在 keydown 拦截单字符/Backspace/Enter 时 `replaceSpan`；`spanSel` 生命周期仅 2308/2330/2955/3466/3524/3538/3548/5589/6331 清）、`3535-3554`（`replaceSpan` 用 `m0.u16_start + ord.r0`、`m1.u16_start + ord.r1`）。
- **路径**：跨块拖选/Shift+↓ → `.md-proxy` 选区仍是折叠在焦点块（`activateBlock` 写入），span 高亮由 overlay 画。此时按 `⌘V`（焦点在 proxy → `main.ts:2868` return 给原生粘贴）且剪贴板只有 `text/plain`（终端/地址栏/纯文本编辑器）：`paste` 监听 return → 浏览器把文本插进 proxy 折叠光标 → `input` → `onInput` → `commitInput` 只做单块插入（`baseRaw=activeRaw`，值=proxy.value），`spanSel` 不动、高亮仍按旧 `ord` 重画。随后按任意可打印键/Backspace → `onKey` 命中 `spanSel` → `replaceSpan` 用 `ord.r0/r1`（旧文本偏移，此时块内容已因插入而移动）删除错误区间。
- **同族**：`spanSel` 存在时用 IME 组字（keydown 是 `Process` 不命中 `e.key.length===1`）→ 同样只插入；`per-span` 输入不会替换选区。`undo/redo`、`runBlockCommand`（Cmd+1..6）也不清 `spanSel` → 同样留过期 span。
- **最小修复**：`onInput`/`applyEdit` 开头若 `spanSel` 非空且非 `replaceSpan` 路径，先 `clearSpan()`（或在 `onInput` 检测到 span 存在时把本次输入改走 `replaceSpan(value)` 并清 span）；`paste` 监听对纯文本且 `spanSel` 存在时走 `replaceEditorText(plain)`；`runBlockCommand`/`doUndo`/`doRedo` 前 `clearSpan()`。
- **回归测试**：跨块拖选 → 原生粘贴纯文本 → 断言替换整个 span、`.md-sel` 清空；再按按键不误删。

### P1-5 源码模式下 IME 组字无守卫：拼音中间态逐键 `edit` 进 Rust/undo 栈，一次 `⌘Z` 恢复出拼音字母
- **file**：`web/src/main.ts:2379-2383`（`srcMode.addEventListener('input', …)` 直接 `commitSource`，没有 `compositionstart/end`/`isComposing` 判断；`ImeGuard` 只挂在 `proxy.ta`）、`3146-3163`（`commitSource` 每次 diff 入 `edit`）、`3728-3736`（`doUndo` 走 Rust 一步一条）。
- **路径**：源码模式/分栏源码窗使用普通 `<textarea id="srcmode">`；中文 IME 组字时每个 `compositionupdate` 都触发 `input`（value 含预编辑串 `n`→`ni`），`commitSource` 把它写进文档并推一条 undo；`compositionend` 最终 `你` 再推一条。`⌘Z` 只回退最后一条 → 文档变 `ni`。同时 autosave/draft 可能抓到拼音中间态，每次拼音都触发 `applyEdit`→`v.spliceBlocks/patchBlocks`（隐藏的 WYSIWYG 块也重建）。
- **最小修复**：srcMode 挂 `compositionstart/update/end`（或 `e.isComposing` 检查）→ 组字期间不 `commitSource`（结束或 `input` 非组字时再提交）；与 IME 语义对齐。撤销粒度：组字确认一次提交一条。
- **回归测试**：source 模式用 `Input.imeSetComposition('ni')`+提交 `你` → Rust 文档只出现一次 `你`、undo 一步回到原文；split 源码窗同理。

### P1-6 切回「滚动位置不同」的标签：`activateBlock` 因目标块尚未挂载而静默 return → 光标不恢复、proxy 仍是上个标签的块文本；下一键把上个标签文本写进当前块
- **file**：`web/src/main.ts:1187-1238`（`gotoTab`：1204 `v.setBlocks(target.blocks)` 时 `scroller.scrollTop` 还是旧标签位置；1205 才设 `scrollTop=target.scrollY`；1208 `await v.whenSettled()`；1234-1236 `await activateBlock(target.activeBlock, src, target.caretRaw)`）、`virtual.ts:731-760`（scroll 事件/`update()` 在下一帧；`whenSettled` 只等已发出的取块）、`main.ts:2945-2970`（`activateBlock`：`const blk = v.nodeAt(index); if (!blk) return` 静默退出）、`410-422`（`restore` 先覆盖 `activeBlock/activeRaw/caretRaw`）、`7790-7820`（`sourceOf` 当前块直接返回快照 `activeRaw`）。
- **路径**：标签 A 滚到底、光标在块 200；切到标签 B（顶部）；再切回 A：`setBlocks(A)` 按**B 的 scrollTop=0** 取块 0..N；`scrollTop=A.scrollY` 触发异步 scroll/rAF；`whenSettled()` 等的是 0..N 的取块，很快 resolve；此时 `v.nodeAt(200)` 仍是 undefined → `activateBlock` 直接 return（proxy 没被 `setValue`，仍是 B 的块源码；光标也不画）。之后 scroll 事件把 A 的 200 周围挂上，但不会补 `activateBlock`/`drawCaret`。用户看到无光标；随手打字 `commitInput` 以 `activeRaw=A块200源码` 为基线、`value=B块源码+字` 做 diff → 把 A 的块 200 整块替换成 B 的文本。
- **触发条件**：两标签滚动位置相差足够大、`activeBlock` 不在旧视口取块窗口内；IPC 比下一帧快时必现（`whenSettled` 先于 scroll 后的 `update`）。`activeBlock` 没恢复也会让 `⌘A` 之外的所有键入落到错误块。
- **最小修复**：`gotoTab` 先设 `scrollTop=target.scrollY` 再 `v.setBlocks`，并在 `scrollToBlock`/`v.scrollTo(target.scrollY)` 之后 `await` 一次 rAF + `whenSettled` 再 `activateBlock`；`activateBlock` 若 `!blk` 应 `await v.scrollToBlock(index)` 重试一次；`restore` 后未成功 activate 前不要把 `activeRaw` 当基线（或 `onInput` 在 `activeBlock<0` 时先 `activateAt`）。`gotoTab` 应 `await editTail`/失败兜底。
- **回归测试**：两长文档标签不同滚动位置来回切：断言 `document.activeElement===proxy.ta`、`.md-caret` 可见且位于目标块、`proxy.value===get_block_source(active)`；直接键入后只有目标块变化且不含另一标签文本。

### P2-5 `applyEdit` 在 `expectInput===undefined` 时无条件 `writeBack(activeNorm)`：undo/redo、`replaceSpan`、`mutateBlock`、`insertAtCaret`、`runInline`、`replaceAll` 等在途期间用户继续打字会被回滚/错位
- **file**：`main.ts:3187-3295`（`expectInput` 回调 3270-3287 只在 `commitInput` 传入；`undo/redo/replaceSpan/mutateBlock/insertAtCaret/runInline/runBlockCommand/applySlashCommand/applyWikilink/replaceCurrent/replaceAll/applyDocumentText` 都是 `applyEdit(out,false,tab)` 不传）、`3270-3279`（值匹配时 `writeBack` + `setSelectionRange(out.caret_u16)` 覆盖用户新输入与新选区）、`3728-3746`（doUndo/doRedo）、`3535-3554`、`6945-6967`、`7855-7885`、`6252-6315`。
- **路径**：`⌘Z`/`⌘B`/`⌘1`/粘贴 HTML/图片插入/表格操作等发起 `edit` 期间（Rust 结构编辑可达 10–100ms），用户继续敲字/移动光标：
  1. `applyEdit` 拿到旧 `expectInput=undefined` → `writeBack` 把 textarea 新字抹掉；后续已入队的 `commitInput` 仍拿着旧 `value`，与新 `activeNorm` 做 diff → 可能把整块恢复成旧文本+新字（撤销掉刚才的操作）。
  2. `onSelection` 期间 `caretRaw` 被更新，`applyEdit` 无条件 `caretRaw=out.caret_u16` 并 `setSelectionRange` → 用户的 ←/→、Home/End、点击其他块被拉回旧位置；`activeBlock/activeRaw` 也被强制成 `out` 的块 → 若已点到别块，下一键 `commitInput` 会把旧块文本写进新块。
- **另一同族（偏移在入队前算）**：`runInline`（6293 用 `raw=activeRaw` 与 `proxy.selectionStart` 算 `r`）、`runBlockCommand`（6513 捕获 `caret=caretRaw`，job 内再 `findTarget(src,caret)`）、`handleListTab`（6891-6917 先算 `i/oldEnd/inserted/meta`）、`handleTableTab`（6930-6934 `tableCellOffset(activeRaw,caretRaw)` + `tableAddRow(activeRaw)` 闭包给 `mutateBlock`）、`replaceEditorText`（6404-6405 先算 a/b）都没有先 `await editTail`。快速「打字→立刻快捷键/粘贴/Tab」时，旧 `activeRaw` 与 proxy 选区长度不一致 → 格式标记插错位置（例如刚打 `hello` 立刻 `⌘B`：`****` 落进 `hel****lo`），或表格加行覆盖刚打的字。
- **最小修复**：所有非 `commitInput` 的编辑改走「入队后执行」：把选区/偏移计算放进 job（先 `await` 前序），或 `runInline`/`runBlockCommand`/`handleListTab`/`handleTableTab` 开头 `await editTail.get(tab)` 再读 `activeRaw`/`caretRaw`/proxy 选区；`applyEdit` 的 `writeBack`/`setSelectionRange` 只在 `proxy.ta.value` 仍等于入队快照时执行（所有调用方传 `expectInput`），或对非当前编辑不动选区。
- **回归测试**（建议在 mock 后端加 100ms 延迟）：type `a` + 立刻 `⌘B`/`⌘Z`/粘贴/Tab → 断言格式作用于刚输入文本、无回滚；type 后立刻点块 B → 断言无跨块串写；`applyEdit` 不覆盖已变化 proxy。

### P2-6 双击选词 / 三击选段在正文里完全不存在（mousedown 被 preventDefault，没有 dblclick 处理）
- **file**：`main.ts:2244-2312`（`content` mousedown：`e.preventDefault()` 后走自绘光标/span；无 `dblclick`/`clickCount`/`selection` 逻辑）、全仓 grep `dblclick|clickCount` 无命中。
- **路径**：双击正文 → 每次 mousedown 都 preventDefault → 浏览器原生选词被抑制；没有 `dblclick` 监听；`.md-proxy` 只有 1px 宽、文字透明，用户双击不到它。结果双击只重新定位光标，不能选词；三击不能选段；`⌘⇧←/→` 在 textarea 里也只是按字符/行。对照 Typora/一般编辑器是基础手势。
- **最小修复**：`content` 监听 `dblclick`，用 `pointToSource` 找词边界（中英文/URL/标点）→ 同块则 `proxy.ta.setSelectionRange` + `paintProxyRange`/`drawSpan`，跨标点或三击选整块则用 `spanSel`；或 mousedown 在 `detail>=2` 时不 preventDefault 并让 proxy 自己选（需同步选区绘制）。
- **回归测试**：双击单词 → `⌘C` 只复制单词；三击 → 选中整段；Shift+双击扩展选词。

### P2-7 行内标记（`**`/`*`/`` ` `` 等）展开时一打字就收起、补丁回来再展开：文字左右抖动/标记闪动
- **file**：`main.ts:3943-3965`（`drawCaret`：`overlayPaint=imeHasOverlay()` 时 `else if (revealEl) clearInlineReveal()`）、`689-703`（每个 ASCII `input` 都 `setPendingFromCommit` 让 `imeHasOverlay()` 为真）、`3834-3896`（`syncInlineReveal` 需等 `applyEdit`→`clearImeOverlay` 后才重新展开）、`3187-3295`（applyEdit 清 overlay 后 `scheduleDrawCaret`）。
- **路径**：光标在 `**粗体**` 内（展开显示 `**粗|体**`）→ 打一个字：`input` 同步 `setPendingFromCommit` → `imeHasOverlay()` true → `drawCaret` 立即 `clearInlineReveal()`（DOM 变回 `粗体`，前面少两个 `*` 宽），pending 幽灵画在折叠后坐标；等 IPC `applyEdit` 回来才重新展开、光标又右移两字符。慢文档/连续快打时 `imePendingText` 常驻，标记持续不显示、文字位置在「有标记/无标记」之间来回跳；光标横向位置同样每键跳动。
- **最小修复**：pending 期间**保留** reveal（`overlayPaint` 时不要 `clearInlineReveal`），`setPendingFromCommit` 的 `imePendingAt` 在 reveal 后的 raw 坐标下定位（`caretRect(blk, paintBaseRaw, off, false)` 对 reveal DOM 也能映射）；或 reveal 用占位宽度/不重排的视觉层（`md-mark` 绝对定位不占宽），避免布局移动。
- **回归测试**：`**abc**` 中 `a` 后逐键输入，记录每帧 `caretEl.getBoundingClientRect().left` 与块内文本节点位置——不应在两套 DOM 宽度间跳；连续 5 键期间 `**` 应保持可见。

### P3-1 undo 粒度是「每键一步」：打完一个词按 `⌘Z` 只退最后一个字符
- **file**：`src-tauri/src/doc/edit.rs:315-333`（每次 `edit` 都 `undo.push`，无合并/分词）；`main.ts:689-699`（每个 input 一个 `edit`）；IME 每个确认词一条、`runInline` 一次一对标记一条、Enter 一条。
- **说明**：多数桌面编辑器按词/输入批次合并，或至少连续同向输入合并；此处 1024 步上限（`UNDO_LIMIT`）在长文里约 1000 个字符就丢早期历史（`edit.rs:326-330`）。属体验/设计取舍，不是数据丢失。
- **建议**：Rust `Change` 增加时间戳/类型，连续单字符插入（<500ms、同块相邻、无新行）合并为一步；或在 `commitInput` 层做 burst 合并。回归：输入单词一次 `⌘Z` 整词回退；跨段落/停顿分步；1024 上限下的老人可回退性。

### P3-2 Shift+Enter 硬换行触发 `full=true` → `v.setBlocks` 摘除全部块并重挂；光标/选区在重挂间隙可能闪烁或丢失一帧
- **file**：`src-tauri/src/doc/edit.rs:497-510、870-877`（`\`\n` 插入 → struct_changed → rebuild_all → 块数不变 → `full=true, html=[]`）、`main.ts:3223-3227`（`v.setBlocks(out.meta)` 全摘全建）、`virtual.ts:320-339`（清空 `nodes`→`update()` 异步取回）、`main.ts:3280-3293`（`scheduleDrawCaret` 在 rAF；若取块慢于 rAF，`drawCaret` 找不到 `nodeAt` → 依赖 `lastCaretGeom`/二次重试后隐藏）。
- **说明**：没有 harness 实测到肉眼可见丢失（mock 取块太快）；但从代码路径看每次 Shift+Enter 都会「清空整个 DOM + 异步重挂视口」而非 patch 单块，至少造成一次 `onMount` 全量重跑（KaTeX/mermaid/图片/拼写）和滚动锚点重算；慢设备/大块会闪。
- **建议**：硬换行在同块内改内容，Rust 可走普通窗口（或前端收到 `full` 且 `block_count` 与旧一致时按 `patchBlocks`/局部重渲染处理）。

### P3-3 组字期间点正文其他块被吞掉（mousedown 被 preventDefault + `activateAt` 看到 `isComposing` 直接 return）
- **file**：`main.ts:2244-2312`（mousedown 先 `e.preventDefault()`；`activateAt` `2986-2988` `if (proxy.ime.isComposing) return`）。
- **说明**：组字候选窗开着时点击另一段，焦点不移、组字不结束、点击丢失；需先 Esc/Enter/空格结束组字。多数应用点击空白会提交组字再移动光标。低概率但可感知。
- **建议**：组字期间 mousedown 不要直接 return；让浏览器默认 blur 提交（不 preventDefault），或在 compositionend 后再执行待定 activate。

### P3-4 组字/全选/切模式等入口缺 `isComposing` 守卫（静态）
- `selectAll`（`main.ts:5588-5609`）组字中 `proxy.setValue` 直接打断组字；`gotoTab`（1187+）/`beginEmptyEdit`（3076+）/`setViewMode`（4091+）同样无守卫；`onKey` 的 `⌘C`/`⌘X` 在组字中用 `proxy.ta.selectionStart`（含预编辑长度）对 `activeRaw` 切片 → 复制/剪切错位。
- `⌘B/I/K` 等 `runInline` 在组字中会用含预编辑的 proxy 选区对旧 `activeRaw` 做 `applyInline`，随后 `placeProxySel` 改 textarea 选区（可能挪候选窗/打断输入）。
- 建议：上述入口统一 `if (proxy.ime.isComposing) return` 或排队到 compositionend；`gatherCopy`/`hasEditorSelection` 组字期不得用 proxy 选区。

### P3-5 源码模式 `⌘Z` 后光标停在旧数字偏移，而非撤销目标位置
- **file**：`main.ts:3166-3178`（`syncSourceView` 取旧 `srcMode.selectionStart`，截断后 `setSelectionRange(at,at)`）、`3728-3746`。
- **说明**：源码里删一段后撤销，恢复文本可能插在光标前，光标留在旧 offset 中间（`heXo`→撤销→`hel|lo` 而不是末尾/原选区）。小幅体验问题。

---

## 已排查 / 未发现新问题（或已自愈）

- `diff`/`snapPair`（`proxy.ts`）：前缀后缀对齐 + 代理对不切半；快速连续 ASCII 输入经 `expectInput` 校验不会用旧值盖新字（正常 IPC 下 `commitInput` 路径 OK）。
- `rawToNorm/normToRaw` 的 `\r\n`→`\n` 换算与 CRLF 插入：`commitInput`/`replaceSpan`/`insertAtCaret` 都按 `eolOf` 回转，Rust `normalize_eol` 兜底；未发现错位。
- 删除末尾 ZWSP 空段（`hi\n\n\u200b` → Backspace）：Rust 返回 `caret_u16=4 > caret_source.length=2`（`rust_probe` 实测），但前端 `setSelectionRange` 后 `selectionchange → onSelection` 会把 `caretRaw` 用 `normToRaw(activeRaw, selectionStart)` 夹回 5；`t05` 实测光标正常显示在 `hello` 末尾、下一次输入正确。仅 `editInflight>0` 时 `onSelection` 早退但 `caretRaw` 已更新；未观察到丢光标。
- `ImeGuard` 组字状态机（`compositionstart/end`、`suppressInput`、Enter 拦截用 `composing` 而非 `e.keyCode/isComposing`）：与 `selftest` T1–T4c 一致；未发现组字 Enter 被误拦或确认字重复（`compositionend` 后微任务清 `suppressInput` 即使导致二次 `onCommit`，`commitInput` diff 为空也幂等）。
- `applyEdit` 的 `deferDom`（组字期不重挂活动块）、`deferredPatch`、`flushDeferredPatch`、`setPendingFromCommit`：本次静态走查未发现组字期 DOM 被重挂（`spliceBlocks` 块数不变时 keepDom；组字期通常只发生单块插入）。
- `findTarget`/`rewrite`/`sourceLineSpan`/`tryListEnter`/`indentList` 纯函数：逻辑与旧测试一致，未发现新错。
- `handleArrow` 的 Shift 跨块选区、`collapseSpan` 方向（Left/Up→头、Right/Down→尾）语义正确；仅 `scrollToBlock` 吸顶问题见 P2-1。
- `planCadence`/`armSaveCadence`/`runIdle`/`saveTab` 的 `revAtSave` 竞态、`writeDrafts` 失败不打断、`draftKeyFor` 绑定：旧修正确，本次未发现新的保存/草稿输入竞态（除 P2-5 的编辑队列回写问题）。
- `virtual.ts` 的 u16/像素延迟平移（`clipU16/foldU16/...`）与 `spliceBlocks`/`patchBlocks` 窗口语义（除 P2-4 的整篇挂载）。
- `applyInline`/`clearFormat`/`applyLink` 纯函数：常见选区/整段包标记/嵌套清除路径正常，未发现必然错改（旧测试覆盖）。

## 未证实 / 仅推测（不值得当已确认缺陷）

- `deferredPatch` 单槽覆盖：组字期若先后落地两笔窗口不同的 edit（需先有跨块任务编辑 + 立刻组字），第一笔 html 可能丢；触发窗口很窄，未复现。
- `insertAtCaret` 用调用时 `caretRaw`，在图片保存/上传 await 期间继续打字会把图插到旧位置：路径明确但需慢盘/慢网，未实测。
- `moveBlock` / `replaceAll` / `applyDocumentText` 不先 `await editTail` 且用队列外偏移：与 P2-5 同族，触发需在拖拽/替换/标签写入瞬间继续打字，未单独实测。
- `handleEnter` 的 `enterGuardUntil=50ms`：理论上 `⌘Z` 后 50ms 内按 Enter 被吞（guard 只在 handled 后设置且无撤销清理）；未实测。
- `saveTab`→`resyncAfterScrub`（`scrub_zwsp_placeholders`）在保存瞬间若用户正在组字/输入：`resyncAfterScrub` 会 `v.setBlocks`/`activateBlock` 重挂，可能打断候选窗；`saveTab` 只在 `planCadence` 开始时检查 composing，未复现。
- `onKey` 的 `⌘C` 在组字中/原生右键菜单复制透明 textarea 源码：体验不一致，未实测。
- `handleTableTab` 的 `'add'` 分支 `mutateBlock(activeBlock, () => next)` 不等待队列且 `next` 由旧 `activeRaw` 算：与 P2-5 同族，未单独实测。
- `keepTypewriter` 滚动与跨块箭头组合：未测。

---

## 附：证据脚本清单（均在 /tmp/audit-input/）

| 文件 | 作用 |
|---|---|
| `mock-init.js` + `vite.harness.mjs` | 真 main.ts + mock Tauri/Rust 块模型；Vite 1433（已停） |
| `shared.mjs` / `cdp.mjs` | headless Chrome CDP 驱动、打开应用、真实键鼠/IME 事件 |
| `t03-selectall-delete.mjs` | P1-1 实测输出 |
| `t04-source-toggle.mjs` | P1-2 实测输出 |
| `t07-split.mjs` | P1-3 实测输出 |
| `t06b.mjs`（及 `t06-arrows.mjs`） | P2-1 实测输出（scrollTop 0→48） |
| `t05-boundary.mjs` | P2-2 实测输出；ZWSP 删除自愈观察 |
| `t01g/t01h/t01l/t02` | P2-3 reduced-motion focus 证据 |
| `rust_probe.rs` + `rust_probe` | P2-4 / P1-1 的 Rust 真行为（html/meta 全量、block_count=0、caret 越界） |

> 未改仓库文件；自起 Vite 1433 已 kill，headless Chrome 已 kill。
