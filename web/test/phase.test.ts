import assert from 'node:assert/strict'
import { groupHeights, blockTooTall, PNG_PAGE_PX } from '../src/png-pages.ts'
import { isTable, tableAddRow, tableAlign, tableCellOffset, tableInsertCol, indentList, withImageWidth, imageWidths, tableSetColWidth, tableColWidths, tableMerge, reorderLines, tagsToFrontMatter, scopeUserCss } from '../src/markup-edit.ts'
import { englishMisses, zhMisses } from '../src/spell.ts'
import { detectSlash } from '../src/slash-menu.ts'

const pages = groupHeights([100, 100, PNG_PAGE_PX], PNG_PAGE_PX)
assert.equal(pages.length, 2)
assert.deepEqual(pages[0], [0, 1])
assert.deepEqual(pages[1], [2])
assert.equal(blockTooTall([PNG_PAGE_PX + 1]), true)
assert.equal(blockTooTall([100, 200]), false)

const table = '| a | b |\n| --- | --- |\n| 1 | 2 |\n'
assert.equal(isTable(table), true)
assert.equal(tableCellOffset(table, 3, 1) !== null, true)
assert.equal(tableAlign(table, 'center').includes(':---:'), true)
assert.equal(tableAddRow(table).trim().endsWith('|  |  |'), true)

const md = '看 ![猫](cat.png) 吧'
const widened = withImageWidth(md, 'cat.png', 240)
assert.equal(widened.includes('<img'), true)
assert.match(widened, /width="240"/)
assert.equal(imageWidths(widened)[0]?.width, 240)
assert.equal(imageWidths('![猫](cat.png){width=80}')[0]?.width, 80)
assert.equal(md.includes('width'), false)
assert.equal(tableInsertCol(table, 3).includes('| a |  | b |'), true)
assert.equal(indentList('- 甲\n', 3, false), '  - 甲\n')
assert.equal(indentList('- 甲\n', 3, true), null)
assert.equal(indentList('正文\n', 1, false), '  正文\n')
assert.equal(indentList('> 引用\n', 3, false)?.startsWith('> > ') || indentList('> 引用\n', 3, false)?.includes('> >'), true)
const sized = tableSetColWidth(table, 0, 180)
assert.equal(sized.includes('<!-- mo-cols:'), true)
assert.equal(tableColWidths(sized)[0], 180)
assert.equal(sized.includes('----'), false)
const merged = tableMerge(table, 1, 0, 1, 1)
assert.match(merged, /colspan="2"/)
assert.equal(reorderLines('- a\n- b\n- c', 0, 2), '- b\n- c\n- a')
assert.equal(detectSlash('see /usr', 6), null)
assert.equal(detectSlash('/标题', 1)?.query, '')
assert.equal(zhMisses('这里写做为').length, 1)

const yaml = tagsToFrontMatter('hello\n', ['日记'])
assert.ok(yaml.startsWith('---\n'))
assert.ok(yaml.includes('日记'))
assert.ok(yaml.includes('hello'))
const scoped = scopeUserCss('body { color: red } #write { margin: 0 }')
assert.ok(scoped.includes('@scope (#content)'))
assert.ok(scoped.includes('#content { color: red }'))
assert.equal(scoped.includes('body'), false)

assert.equal(englishMisses('the recieve').length, 1)
assert.equal(englishMisses('the recieve')[0].start, 4)
assert.equal(englishMisses('Hello').length, 0)

console.log('phase ok')
