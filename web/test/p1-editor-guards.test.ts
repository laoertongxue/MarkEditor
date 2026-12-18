// P1-13 ~ P1-18 的最小连线回归：这些点在 DOM/keydown 路径里，抽不出纯函数，用源码守卫锁定接线。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

function between(start: string, end: string): string {
  const a = src.indexOf(start)
  assert.ok(a >= 0, `missing marker: ${start}`)
  const b = src.indexOf(end, a)
  assert.ok(b > a, `missing end marker: ${end}`)
  return src.slice(a, b)
}

// P1-13: 全选前必须清掉跨块 span，否则后续输入/复制仍作用旧 span
const selectAll = between('async function selectAll()', 'async function writeClipboardText')
assert.ok(selectAll.indexOf('clearSpan()') >= 0, 'selectAll must clearSpan()')
assert.ok(selectAll.indexOf('clearSpan()') < selectAll.indexOf('wholeDoc = true'), 'clearSpan before wholeDoc')

// P1-14: 列表续写只在真正的 LIST 块里允许（代码/表格/HTML 内不触发）
const applyList = between('function applyListEnter()', 'function applyParagraphEnter')
assert.ok(/KIND\.LIST/.test(applyList), 'applyListEnter must check KIND.LIST')

// P1-15: 点击激活公式块就要弹编辑框；插入/移除 .math-edit 后要重新量高
const activate = between('async function activateBlock(', 'async function activateAt(')
assert.ok(/scheduleMathBar\(\)/.test(activate), 'activateBlock must scheduleMathBar for formula blocks')
const mathBar = between('function showMathBar()', 'async function runIdle()')
assert.ok(/remeasure\(/.test(mathBar), 'showMathBar must remeasure after inserting/removing .math-edit')

// P1-16: 全局快捷键在输入框/弹层内要被拦截（至少 A/N/W/S/O/P/⌘,/⌘⇧M 等）
const keydown = between("document.addEventListener('keydown', (e) => {\n    if (!(e.ctrlKey || e.metaKey)) return", '/** Ctrl+W 关标签')
assert.ok(/textEntryFocused\(\)/.test(keydown) && /modalLayerOpen\(\)/.test(keydown), 'keydown lacks foreign/overlay guard')
const runCmd = between('const runCmd = (cmd: string | undefined): void => {', "      case 'new':")
assert.ok(/decideRunCmd\(cmd, textEntryFocused\(\), modalLayerOpen\(\)\)/.test(runCmd), 'runCmd lacks menu-accelerator guard decision')
assert.ok(/action === 'select-all'/.test(runCmd) && /action === 'skip'/.test(runCmd), 'runCmd must act on guard decision')

// P1-17: 专注模式在新文档/全选/初次打开时要给当前块或视口块补 .focus，不能全篇一直 0.3
const focus = between('function applyFocusMark(): void {', 'function toggleFocusMode')
assert.ok(/viewportBlock\(\)/.test(focus) || /activeBlock\s*<\s*0/.test(focus), 'applyFocusMark must fallback when activeBlock<0')
const goto = between('async function gotoTab(', '/** 关掉标签页。')
assert.ok(/applyFocusMark\(\)/.test(goto) || /focusMode/.test(goto), 'gotoTab must settle focus mode')

// P1-18: 草稿条/自动保存询问条不能再 prepend 进横向 #workarea
assert.equal(/getElementById\('workarea'\)[^\n]*prepend/.test(src), false, 'banner still prepended to #workarea')
assert.ok(/bannerHost\(|insertBefore\([^\n]*docbar|after\(bar|function bannerHost/.test(src), 'banner needs mainpane/docbar host')

// P1-06: 草稿恢复沿用旧 key；另存为后清 override 并删除新旧草稿键
const restoreDraft = between('async function openUntitledDraft(', 'function wireFrontMatter')
assert.ok(/draftKeyOverride = key/.test(restoreDraft), 'restored draft must bind old draft key')
const saveAs = between('async function doSaveAs()', 'async function resyncAfterScrub')
assert.ok(/oldDraftKey = draftKeyFor\(t\)/.test(saveAs) && /remove\(draftKeyOverride\)|draftKeyOverride = undefined/.test(saveAs), 'doSaveAs must retire old draft key')
assert.ok(/delete_draft/.test(saveAs), 'doSaveAs must delete old draft key')

// P1-10: 打开/切标签、另存为、删除后都要刷新书架
const gotoLib = between('async function gotoTab(', '/** 关掉标签页。')
assert.ok(/refreshLibrary\(\)/.test(gotoLib), 'gotoTab must refresh library')
assert.ok(/refreshLibrary\(\)/.test(saveAs), 'doSaveAs must refresh library')
const trash = between('async function trashCurrentFile()', 'async function restoreHistoryVersion')
assert.ok(/refreshLibrary\(\)/.test(trash), 'trashCurrentFile must refresh library')

// P1-09: 欢迎页最近项必须走 claim_recent 的 openRecentDocument，不可再裸 openRecentPath
assert.equal(/openRecentPath/.test(src), false, 'raw openRecentPath still exists')
assert.ok(/openRecentDocument\(index\)/.test(src), 'welcome recent must call openRecentDocument/claim_recent')
assert.ok(/resolveStartupSource\(/.test(src) && /claim_recent/.test(src), 'startup must resolve recent via claim_recent')

console.log('p1-editor-guards ok')
