// P2-18/19/20/23/24/26/27 守卫 + P2-21 无外框 GFM 表格行为测试
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isTable, tableAddRow, tableCellOffset, tableInsertCol, tableMerge } from '../src/markup-edit.ts'

const plain = 'a | b | c\n--- | --- | ---\n1 | 2 | 3\n4 | 5 | 6'
assert.equal(isTable(plain), true)
// 无首尾竖线：首/中/末列都能作为一格定位
assert.equal(tableCellOffset(plain, 0, 1), 3) // b 前的空格起点
assert.equal(tableCellOffset(plain, 4, 1), 7) // c 前
assert.equal(tableCellOffset(plain, 44, 1), 'add')
assert.equal(tableCellOffset(plain, 4, -1), 0)
// 加行补足 3 列
assert.equal(tableAddRow(plain).split('\n').at(-1), '  |  |  ')
// 合并保留首尾列与数据
const merged = tableMerge(plain, 0, 0, 0, 1)
assert.ok(merged.includes('colspan="2">a<'), 'merged header keeps first cell')
assert.ok(merged.includes('<td>c</td>'), 'merged header keeps last col')
for (const cell of ['1', '2', '3', '5', '6']) assert.ok(merged.includes(`<td>${cell}</td>`), `keeps cell ${cell}`)
assert.equal(merged.includes('>b<'), false, 'merged-away header cell should disappear')
// 在首列右侧插列：4 列且原有数据不丢
const ins = tableInsertCol(plain, 0)
assert.equal(ins.split('\n')[0]!.split('|').length, 4)
for (const cell of ['a', 'b', 'c']) assert.ok(ins.split('\n')[0]!.includes(cell))
// 有首尾竖线的表继续正常
const bordered = '| a | b |\n| --- | --- |\n| 1 | 2 |'
assert.equal(tableAddRow(bordered).split('\n').at(-1), '|  |  |')
assert.equal(tableInsertCol(bordered, 0).split('\n')[0]!.split('|').length, 5)

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const main = read('../src/main.ts')
const css = read('../src/style.css')
const exporter = read('../src/exporter.ts')

// P2-18：导出舞台块带 data-index，首块 40px 规则在导出中生效
assert.ok(/dataset\.index\s*=\s*String\(/.test(exporter.slice(exporter.indexOf('makeExportStage'), exporter.indexOf('elementToPngPages'))), 'export stage needs data-index')

// P2-19：任务勾选支持键盘 change 写回 + 只读拦截
assert.ok(/content\.addEventListener\('change'/.test(main), 'checkbox change listener missing')
assert.ok(/function setTaskChecked|setTaskChecked\(/.test(main), 'need explicit checked-state writer')
const checkHandler = main.slice(main.indexOf("content.addEventListener('mousedown'"), main.indexOf("content.addEventListener('mousedown'") + 1600)
assert.ok(/readOnly/.test(checkHandler), 'readOnly must guard checkbox toggle')

// P2-20：代码块/行内代码里不弹斜杠/双链补全
assert.ok(/insideInlineCode\(/.test(main), 'inline code guard missing')
for (const fn of ['refreshSlashMenu', 'refreshWikilinkMenu']) {
  const s = main.slice(main.indexOf(`function ${fn}`), main.indexOf(`function ${fn}`) + 700)
  assert.ok(/KIND\.CODE/.test(s) && /insideInlineCode\(/.test(s), `${fn} must skip code contexts`)
}

// P2-23：五类 alert 的独立浅底在末尾覆盖后仍生效（而非全被 code-bg 盖掉）
for (const [kind, bg] of [
  ['note', '#f2f5f3'],
  ['tip', '#f1f6f2'],
  ['important', '#f5f2fa'],
  ['warning', '#faf5ea'],
  ['caution', '#faf0ee'],
] as const) {
  const re = new RegExp(`#content \\.markdown-alert-${kind}\\s*\\{[^}]*background:\\s*${bg}`, 'i')
  assert.ok(re.test(css), `${kind} background should be distinct (${bg})`)
}

// P2-24：切标签/块重挂后清图片选中态与手柄
assert.ok(/function clearImageSelection\(/.test(main), 'clearImageSelection helper missing')
const goto = main.slice(main.indexOf('async function gotoTab('), main.indexOf('/** 关掉标签页。'))
assert.ok(/clearImageSelection\(/.test(goto), 'gotoTab must clear image selection')
assert.ok(/selectedImg && !selectedImg\.isConnected/.test(main), 'disconnected image selection must be cleared')

// P2-26：关窗前等编辑队列；保存时用 rev 判脏，避免保存期间新输入被清 dirty
const closeReq = main.slice(main.indexOf('async function onCloseRequested'), main.indexOf('async function onCloseRequested') + 1500)
assert.ok(/await editTail\.get\(/.test(closeReq), 'window close must await editTail')
assert.ok(/revAtSave|t\.rev\s*!==/.test(main), 'saveTab must compare rev before clearing dirty')

// P2-27：多处启动重排合并成一次 settleLayout
assert.ok(/layoutSettled|settleLayout/.test(main), 'startup relayouts should be merged')
assert.ok((main.match(/v\.relayout\(\)/g) || []).length <= 4, 'too many raw v.relayout() calls')

console.log('p2-editor ok')
