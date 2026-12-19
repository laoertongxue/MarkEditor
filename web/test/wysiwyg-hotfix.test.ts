// 2026-12-18 深挖热修批次的接线守卫（行为测试见 inline-format/list-enter/block-move/browser）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const main = read('../src/main.ts')
const css = read('../src/style.css')
const virtual = read('../src/virtual.ts')

function between(src: string, a: string, b: string): string {
  const i = src.indexOf(a)
  assert.ok(i >= 0, `missing ${a}`)
  const j = src.indexOf(b, i)
  assert.ok(j > i, `missing ${b}`)
  return src.slice(i, j)
}

// 空文档/删空全文：applyEdit 必须回到整篇空编辑态（否则下一键在 commitInput 找不到块被丢弃）
const applyEdit = between(main, 'function applyEdit(', '/** 跨块选择状态')
assert.ok(/out\.block_count === 0/.test(applyEdit) && /beginEmptyEdit\(\)/.test(applyEdit), 'applyEdit must enter empty-doc state when block_count=0')
assert.ok(/out\.block_count === 0/.test(applyEdit.slice(0, applyEdit.indexOf("if (origin !== curId)"))) === false, 'sanity')
// 源码切换回 WYSIWYG：leaveSourceOnlyState 必须重新激活块或进入空态
const leave = between(main, 'async function leaveSourceOnlyState', 'async function setViewMode')
assert.ok(/activateBlock\(/.test(leave) && /beginEmptyEdit\(\)/.test(leave), 'leaveSourceOnlyState must activate block/empty state')
// 分栏：WYSIWYG 编辑后必须同步 srcRaw/srcNorm/srcMode.value
const commitInput = between(main, 'async function commitInput(', 'async function commitSource')
assert.ok(/srcModeOn/.test(commitInput) && /srcMode\.value = srcNorm/.test(commitInput) && /t\.fullRaw =/.test(commitInput), 'commitInput must keep source pane in sync in split view')
// gotoTab 先设 scrollTop 再 setBlocks；activateBlock 缺节点时先滚动挂载
const goto = between(main, 'async function gotoTab(', '/** 关掉标签页。')
assert.ok(goto.indexOf("scroller.scrollTop = target.scrollY") < goto.indexOf('v.setBlocks(target.blocks)'), 'gotoTab must restore scroll before setBlocks')
const activate = between(main, 'async function activateBlock(', 'async function activateAt')
assert.ok(/scrollToBlock\(index\)/.test(activate), 'activateBlock must scroll target into view when unmounted')
// 欢迎页/空态 focus 下一帧重试（reduced-motion 下 visibility 过渡会让同 tick focus 被拒）
assert.ok(/requestAnimationFrame\(\(\) => \{\s*if \(wholeDoc && !proxy\.ime\.isComposing\) proxy\.ta\.focus/.test(main), 'beginEmptyEdit needs rAF focus retry')
// 源码窗 IME 守卫：组字中不提交，compositionend 提交最终值
const srcInput = between(main, "srcMode.addEventListener('compositionstart'", 'srcMode.addEventListener(\'keydown\'')
assert.ok(/srcComposing/.test(srcInput) && /srcComposing \|\| e\.isComposing/.test(srcInput) && /compositionend/.test(srcInput), 'source textarea needs IME composition guard')
// 跨块选区残留：span 输入/粘贴/undo/命令时必须清理或整段替换
assert.ok(/if \(spanSel\) clearSpan\(\)/.test(between(main, 'onInput: (value, sel, reason) => {', 'onKey: (e) => onKey(e)')))
assert.ok(/if \(spanSel\) \{\s*e\.preventDefault\(\)\s*void replaceSpan\(data\.getData\('text\/plain'\)\)/.test(main), 'plain paste must replace span')
assert.ok(/async function doUndo\(\) \{\s*clearSpan\(\)/.test(main) && /async function doRedo\(\) \{\s*clearSpan\(\)/.test(main), 'undo/redo must clear span')
assert.ok(/async function runBlockCommand[\s\S]{0,80}clearSpan\(\)/.test(main) && /async function runInline[\s\S]{0,80}clearSpan\(\)/.test(main), 'inline/block commands must clear span')
// 补全菜单 Enter 必须先于拆段处理
const onKey = between(main, 'function onKey(e: KeyboardEvent): boolean {', 'function handleEnter(shift: boolean): boolean {')
assert.ok(onKey.indexOf('handleSlashKey(e)') < onKey.indexOf('handleEnter(e.shiftKey)') && onKey.indexOf('handleWikilinkKey(e)') < onKey.indexOf('handleEnter(e.shiftKey)'), 'slash/wikilink key handling must precede Enter split')
// 表格内 Enter：插 <br>，不再让默认换行破坏表格
assert.ok(/if \(applyTableEnter\(\)\) return true/.test(main), 'handleEnter must call applyTableEnter')
const tableEnter = between(main, 'function applyTableEnter(): boolean {', 'function applyListEnter(): boolean {')
assert.ok(/<br>/.test(tableEnter) && /tableDataIndex\(/.test(tableEnter), 'table Enter must insert <br> inside cell')
// 普通段落边界 Backspace/Delete 合并；仅段落，不猜结构块
assert.ok(/e\.key === 'Backspace' && tryBlockMerge\(-1\)/.test(main) && /e\.key === 'Delete' && tryBlockMerge\(1\)/.test(main), 'block boundary merge wiring missing')
const merge = between(main, 'function tryBlockMerge(', 'function onKey(')
assert.ok(/KIND\.PARAGRAPH/.test(merge) && /invoke<EditOut>\('edit'/.test(merge), 'merge must be paragraph-only single edit')
// 代码/HTML/公式块块命令与行内格式保护
assert.ok(/curKind === KIND\.CODE \|\| curKind === KIND\.HTML/.test(main) && /公式块里不能改块类型/.test(main), 'block command code/html/formula guard')
assert.ok(/inlineKind === KIND\.CODE \|\| inlineKind === KIND\.HTML/.test(main) && /公式块里不能加行内格式/.test(main), 'inline format guard')
assert.ok(/await lastEdit/.test(between(main, 'async function runInline(', 'const raw = activeRaw')), 'runInline must drain pending edit before offsets')
assert.ok(/跨块格式只支持普通段落/.test(main), 'cross-block inline format must reject structural blocks')
// 拖动重排：一次 edit 计划；不再两次 edit（undo 重复/丢块）
const move = between(main, 'async function moveBlock(', 'function wireLinkHints')
assert.ok(/planBlockMove\(/.test(move) && (move.match(/invoke<EditOut>\('edit'/g) || []).length === 1, 'moveBlock must be single edit via planBlockMove')
// 导航滚动：ensureBlockVisible 而非吸顶 scrollToBlock
assert.ok(/async ensureBlockVisible\(/.test(virtual), 'Virtualizer.ensureBlockVisible missing')
assert.ok(/await v\.ensureBlockVisible\(index\)/.test(between(main, 'async function moveToBlock(', 'async function crossVertical')) && /await v\.ensureBlockVisible\(index\)/.test(between(main, 'async function crossHorizontal(', 'async function collapseSpan')), 'arrow navigation must use ensureBlockVisible')
// 任务列表：不得在 ul 层用 :has(任务) 清圆点/padding（混合列表普通项会丢圆点）
assert.equal(/#content\s+ul:has\([^)]*input\[type='checkbox'\]/.test(css), false, 'no ul-level task bullet removal')
assert.ok(/#content\s+li:has\(> input\[type='checkbox'\]\)\s*\{[^}]*list-style:\s*none/.test(css), 'task li removes own bullet')
// 列表 Enter 模板不再写死 '.' 序号
const listEnter = read('../src/list-enter.ts')
assert.ok(/\\d\+\[\.\)\]/.test(listEnter), 'ordered list Enter must accept 1) as well as 1.')

console.log('wysiwyg-hotfix ok')

// 回归：整篇重建（out.full）后当前标签的 t.blocks/t.u16 必须换成新数组/归零。
// 否则切走再切回用旧块表：长文 Enter 后 meta 321 vs 源 322 块，下一键按旧 u16_start 写错位。
const applyEditFull = between(main, 'const deferDom = proxy.ime.isComposing', '} else {\n    // 块表与索引平移')
assert.ok(/t\.blocks = out\.meta/.test(applyEditFull) && /t\.u16 = \{ from: 0, bias: 0 \}/.test(applyEditFull), 'full applyEdit must update current tab block table/u16')
assert.ok(applyEditFull.indexOf('t.blocks = out.meta') < applyEditFull.indexOf('v.setBlocks(out.meta)'), 'update tab table before/with setBlocks')
console.log('tab-full ok')


// 源码模式 ⌘A/菜单全选：必须原生选 srcMode 文本，不能抢成 WYSIWYG wholeDoc 选择
{
  const aBranch = main.slice(main.indexOf("if (k === 'a' && !e.shiftKey) {"), main.indexOf("if (k === 'c' && e.shiftKey"))
  assert.ok(/document\.activeElement === srcMode\) return/.test(aBranch), 'Cmd+A in source mode must fall through to native textarea select')
  const runCmd = main.slice(main.indexOf('const runCmd = (cmd: string | undefined): void => {'), main.indexOf('const runCmd = (cmd: string | undefined): void => {') + 700)
  assert.ok(/cmd === 'select-all' && document\.activeElement === srcMode/.test(runCmd) && /srcMode\.select\(\)/.test(runCmd), 'native menu select-all must select source textarea')
  console.log('source-selectall ok')
}


// 专注模式：activeBlock 不在视口（全选清空后撤销恢复长文）时必须回退视口块，不能整篇 0.3 透明
{
  const fm = between(main, 'function applyFocusMark(): void {', 'function toggleFocusMode(): void {')
  assert.ok(/want >= 0 && !v\?\.nodeAt\(want\)\) want = -1/.test(fm), 'applyFocusMark must fall back when active block not mounted')
  const mount = between(main, '    (el, i) => {', '      // 前端渲染的重元素')
  assert.ok(/!v\?\.nodeAt\(want\)\) want = v\?\.viewportBlock/.test(mount), 'onMount focus must fall back to viewport block')
  console.log('focus-fallback ok')
}


// 全选删除后撤销恢复长文：caret 在文首而 scroll 在文末时必须滚回 caret 块，不能屏幕外打字
{
  const ae = between(main, 'function applyEdit(', '/** 跨块选择状态')
  assert.ok(/!deferDom && !keepCaret && activeBlock >= 0 && activeBlock < v\.metaCount\(\) && !v\.nodeAt\(activeBlock\)/.test(ae), 'any edit must detect offscreen caret block')
  assert.ok(/v\.scrollToBlock\(idx\)\.then/.test(ae) && /applyFocusMark\(\)/.test(ae.slice(ae.indexOf('v.scrollToBlock(idx)'))), 'full rebuild must scroll caret block into view and refresh focus')
  console.log('full-scroll-caret ok')
}

// ---- 第二轮深挖输入/全选/IME/HTML 光标回归守卫 ----
{
  const caretTs = read('../src/caret.ts')
  const select = between(main, 'async function selectAll() {', '/** Esc/方向键退出全选')
  assert.ok(/proxy\.ta\.focus\(\{ preventScroll: true \}\)/.test(select), 'Cmd+A must focus proxy so typing/Backspace work from unfocused startup')
  assert.ok(/if \(proxy\.ime\.isComposing\) return/.test(select), 'selectAll must ignore IME composing')
  const onKeyFn = between(main, 'function onKey(e: KeyboardEvent): boolean {', 'if (mod && !e.altKey && e.key.toLowerCase() === \'c\')')
  assert.ok(/if \(proxy\.ime\.isComposing\) return false/.test(onKeyFn), 'IME composing keys must not run editor shortcuts')
  assert.ok(/e\.key === 'Tab'/.test(onKeyFn) && /e\.key === 'Home'/.test(onKeyFn) && /e\.key === 'PageDown'/.test(onKeyFn), 'whole-selection Tab/Home/End/PageUp/PageDown must exit selection')
  assert.ok(/document\.addEventListener\('focusin'/.test(main) && /if \(!wholeDoc\) return/.test(main), 'focus leaving editor must clear whole-selection state')
  const docKey = between(main, "document.addEventListener('keydown', (e) => {", "const k = e.key.toLowerCase()")
  assert.ok(/if \(proxy\.ime\.isComposing\) return/.test(docKey), 'document shortcuts must not run during IME composing')
  assert.ok(/fallbackCaretElement/.test(main) && /fallbackCaretElement\(blk, off\)/.test(main), 'syncProxyFont must fall back to empty/atom block element font')
  const act = between(main, 'async function activateAt(index: number, x: number, y: number)', 'async function jumpToFootnote')
  assert.ok(/pointToSource\(blk, src, x, y\) \?\? visualStartOffset\(src, kind\)/.test(act), 'activateAt must fall back to visible start, never raw 0')
  const blockCmd = between(main, 'async function runBlockCommand(cmd: BlockCommand)', '/** 右键菜单打开时现组')
  assert.ok(/if \(nextText === target\.lines\.join\('\\n'\)\)/.test(blockCmd), 'Ctrl+0 on already-body paragraph must not create no-op undo frame')
  assert.ok(/fallbackCaretElement/.test(caretTs) && /return fallbackCaretRect\(root, offset\)/.test(caretTs), 'caretRect must fall back for no-visible-text blocks/atoms')
  assert.ok(/fallbackCaretElement/.test(caretTs) && /i === nodes\.length - 1 && domOff === end/.test(caretTs), 'DOM boundary offsets should belong to next text node (proxy font at inline boundary)')
  console.log('input-round2 ok')
}


// 第三轮：原生 <details> toggle 不冒泡 → 捕获监听 remeasure 当前块，否则展开正文被下一块盖住
{
  const tg = between(main, "content.addEventListener(\n    'toggle'", "content.addEventListener('dragover'")
  assert.ok(/el\.tagName !== 'DETAILS'/.test(tg) && /closest\('\.blk'\)/.test(tg) && /v\?\.remeasure\(idx\)/.test(tg), 'details toggle must remeasure its block')
  assert.ok(/true,\s*\n\s*\)/.test(tg), 'toggle listener must use capture (toggle does not bubble)')
  assert.ok(/rememberDetailsOpen\(blk, el as HTMLDetailsElement\)/.test(tg), 'toggle must remember runtime open state')
  const mount = between(main, '(el, i) => {', '// 专注模式：重挂当下')
  assert.ok(/restoreDetailsOpen\(el, i\)/.test(mount) && /detailsOpenMemo/.test(main), 'onMount must restore details open state before remeasure')
  console.log('details-toggle ok')
}
