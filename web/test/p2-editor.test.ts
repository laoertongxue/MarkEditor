// P2-18/19/20/23/24/26/27 守卫 + P2-21 无外框 GFM 表格行为测试
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isTable, tableAddRow, tableCellOffset, tableDeleteRowAt, tableInsertCol, tableInsertColAt, tableMerge } from '../src/markup-edit.ts'

const plain = 'a | b | c\n--- | --- | ---\n1 | 2 | 3\n4 | 5 | 6'
assert.equal(isTable(plain), true)
// 无首尾竖线：首/中/末列都能作为一格定位
assert.equal(tableCellOffset(plain, 0, 1), 3) // b 前的空格起点
assert.equal(tableCellOffset(plain, 4, 1), 7) // c 前
assert.equal(tableCellOffset(plain, 44, 1), 'add')
assert.equal(tableCellOffset(plain, 4, -1), 0)
// 加行补足 3 列
assert.equal(tableAddRow(plain).split('\n').at(-1), '|  |  |  |')
// 合并保留首尾列与数据
const merged = tableMerge(plain, 0, 0, 0, 1)
assert.ok(merged.includes('colspan="2">a<'), 'merged header keeps first cell')
assert.ok(merged.includes('<th>c</th>'), 'merged header keeps last col as <th>')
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
// P2-28：按点击行列操作（不依赖陈旧 caret）
const insAt = tableInsertColAt(plain, 1)
assert.equal(insAt.split('\n')[0]!.split('|').length, 4)
assert.ok(insAt.split('\n')[0]!.indexOf('a') < insAt.split('\n')[0]!.indexOf('b'))
assert.equal(tableDeleteRowAt(plain, 2), 'a | b | c\n--- | --- | ---\n1 | 2 | 3')
assert.equal(tableDeleteRowAt(plain, 0), plain, 'header row must not be deleted')

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const main = read('../src/main.ts')
const css = read('../src/style.css')
const exporter = read('../src/exporter.ts')

assert.ok(/tableInsertColAt\(src, clickedCol/.test(main) && /tableDeleteRowAt\(src, clickedRow/.test(main), 'table menu must use clicked row/col')
assert.equal(/tableInsertCol\(src, index === activeBlock \? caretRaw/.test(main), false, 'stale caret table insert remains')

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

// P2-23：五类 alert 的独立浅底在末尾覆盖后仍生效（而非全被 code-bg 盖掉；颜色已收进 :root token）
for (const [kind, bg] of [
  ['note', '#f2f5f3'],
  ['tip', '#f1f6f2'],
  ['important', '#f5f2fa'],
  ['warning', '#faf5ea'],
  ['caution', '#faf0ee'],
] as const) {
  assert.ok(new RegExp(`--alert-${kind}-bg:\\s*${bg}`).test(css), `${kind} token should keep ${bg}`)
  const re = new RegExp(`#content \\.markdown-alert-${kind}\\s*\\{[^}]*background:\\s*var\\(--alert-${kind}-bg\\)`, 'i')
  assert.ok(re.test(css), `${kind} background should use token (${bg})`)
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

// P2-25：拼写长文分段 + 滚动/重挂后重算（不再固定 20k/20000 截断）
assert.ok(/systemSpellRanges/.test(main) && /scheduleSpellSoon/.test(main), 'spell chunking/recompute missing')
assert.equal(/text\.length >= 20000/.test(main), false, 'spell 20k cap remains')
assert.ok(/n >= 2000/.test(main), 'spell mark cap should be raised')
const spellChunk = main.slice(main.indexOf('async function systemSpellRanges'), main.indexOf('function paintSpellRange'))
assert.ok(/offset \+ start/.test(spellChunk) && /spellChunks\(text\)/.test(spellChunk), 'spell chunk offsets must be restored')
const ctxTs = read('../src/editor-context.ts')
assert.ok(/export function spellChunks\(text: string, max = 4000/.test(ctxTs), 'spell chunk splitter must default to 4000')

// P2-15/17：打印与 PDF 共用前端渲染后的打印台 + 内联 CSS/图片；不再走裸 doc_html
const printFn = main.slice(main.indexOf('async function printDocument'), main.indexOf('async function exportPdfDirect'))
assert.ok(/preparePrintStage\(\)/.test(printFn) && /stageDocumentHtml\(/.test(printFn), 'print should use rendered stage')
assert.equal(/doc_html/.test(printFn), false, 'print must not use bare Rust doc_html')
const pdfFn = main.slice(main.indexOf('async function exportPdfDirect'), main.indexOf('async function exportDocumentPngPages'))
assert.ok(/stageDocumentHtml\(stage/.test(pdfFn), 'PDF should use stageDocumentHtml')
const exportTs = read('../src/export-html.ts')
assert.ok(/inlineStageImages/.test(exportTs) && /blobToDataUrl/.test(exportTs), 'PDF/print should inline blob images')
assert.ok(/pageStyleText/.test(exportTs), 'export should collect app CSS')
const exportRs = read('../../src-tauri/src/app/export.rs')
assert.ok(/\.hl-keyword/.test(exportRs), 'HTML export CSS should include highlight classes')
assert.ok(/import \{ stageDocumentHtml \} from '\.\/export-html'/.test(main) && /@page\{size:\$\{paper\};margin:\$\{margin\}\}/.test(exportTs), 'print/pdf @page must use paper/margin')
assert.ok(/parse_pdf_page_spec/.test(read('../../src-tauri/src/lib.rs')), 'Windows PDF must parse @page settings')

// P2-44：macOS Overlay 隐藏原生标题（不再重复「墨」）；平台标记与安全区；窗口标题本地化
const conf = read('../../src-tauri/tauri.conf.json')
assert.ok(/"titleBarStyle":\s*"Overlay"/.test(conf) && /"hiddenTitle":\s*true/.test(conf), 'macOS overlay titlebar config missing')
assert.ok(/dataset\.platform = os/.test(main), 'platform dataset missing')
assert.ok(/data-platform='macos'\] #shelf-head/.test(css) && /padding-top:\s*40px/.test(css), 'macOS traffic-light safe area missing')
assert.ok(/data-tauri-drag-region/.test(read('../index.html')), 'drag region missing')
assert.ok(/set_title\(app_display_name\(\)\)/.test(read('../../src-tauri/src/lib.rs')), 'localized window title missing')

console.log('p2-editor ok')

// B-04：块拖动重排规划（单次 edit；下移相邻/到文末、上移、文末换行保留）
import { planBlockMove } from '../src/block-move.ts'
const doc3 = 'A\n\nB\n\nC'
const starts3 = [0, 3, 6]
assert.deepEqual(planBlockMove(doc3, starts3, 0, 1), { start: 0, end: 6, text: 'B\n\nA\n\n' })
assert.deepEqual(planBlockMove(doc3, starts3, 0, 2), { start: 0, end: 7, text: 'B\n\nC\n\nA' })
assert.deepEqual(planBlockMove(doc3, starts3, 2, 0), { start: 0, end: 7, text: 'C\n\nA\n\nB' })
assert.deepEqual(planBlockMove(doc3, starts3, 1, 0), { start: 0, end: 6, text: 'B\n\nA\n\n' })
assert.equal(planBlockMove(doc3, starts3, 1, 1), null)
assert.equal(planBlockMove(doc3, starts3, 0, 9), null)
// 文末有换行 + CRLF：保留行尾风格与分隔位置
const crlfDoc = 'A\r\n\r\nB\r\n\r\nC\r\n'
assert.deepEqual(planBlockMove(crlfDoc, [0, crlfDoc.indexOf('B'), crlfDoc.indexOf('C')], 0, 2), { start: 0, end: crlfDoc.length, text: 'B\r\n\r\nC\r\n\r\nA\r\n' })
// 富块（含空行的代码块不应被拆）：块起点由 Rust 给出，仅按起点切片
const rich = '```\ncode\n\nmore\n```\n\npara'
const richStarts = [0, rich.indexOf('para')]
assert.deepEqual(planBlockMove(rich, richStarts, 0, 1), { start: 0, end: rich.length, text: 'para\n\n' + '```\ncode\n\nmore\n```' })
