// 块入口/出口可见偏移：大纲跳转/方向键进标题、列表、引用、代码、表格不能停在 Markdown 标记前。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { clampCaretOffset, visualEndOffset, visualStartOffset } from '../src/caret-entry.ts'
const H1 = 1, H2 = 2, CODE = 5, LIST = 7, QUOTE = 8, TABLE = 10, ALERT = 13, PARA = 0

assert.equal(visualStartOffset('## 第四节：表格', H2), 3)
assert.equal(visualStartOffset('# 标题', H1), 2)
assert.equal(visualStartOffset('###   hello', 3), 6)
assert.equal(visualStartOffset('正文无前缀', PARA), 0)
assert.equal(visualStartOffset('- 普通项', LIST), 2)
assert.equal(visualStartOffset('- [ ] 待办', LIST), 6)
assert.equal(visualStartOffset('- [x] 完成', LIST), 6)
assert.equal(visualStartOffset('1. 有序', LIST), 3)
assert.equal(visualStartOffset('10) 有序', LIST), 4)
assert.equal(visualStartOffset('  - 嵌套', LIST), 4)
assert.equal(visualStartOffset('> 引用', QUOTE), 2)
assert.equal(visualStartOffset('>> 嵌套引用', QUOTE), 3)
assert.equal(visualStartOffset('> [!NOTE]\n> 提示正文', ALERT), '> [!NOTE]\n> '.length)
assert.equal(visualStartOffset('```js\nconst x = 1\n```', CODE), '```js\n'.length)
assert.equal(visualStartOffset('  ```js\nx\n  ```', CODE), '  ```js\n'.length)
assert.equal(visualStartOffset('    indented code', CODE), 4, '缩进代码块跳过缩进')
assert.equal(visualStartOffset('| 甲 | 乙 |\n| --- | --- |', TABLE), 2)

const fenced = '```js\nconst x = 1\n```'
assert.equal(visualEndOffset(fenced, CODE), '```js\nconst x = 1'.length, '代码块从下方进入停在闭合围栏前')
const fenced2 = '~~~\na\nb\n~~~\n'
assert.equal(visualEndOffset(fenced2, CODE), '~~~\na\nb'.length)
// CRLF 文档：闭合围栏校验不能因行尾 \r 失效，否则从左箭头进代码块落在围栏之后
const fencedCrlf = '```\r\ncode\r\n```\r\n'
assert.equal(visualEndOffset(fencedCrlf, CODE), '```\r\ncode'.length)
assert.equal(visualEndOffset('## 标题', H2), '## 标题'.length)

const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
const jump = main.slice(main.indexOf('async function jumpTo('), main.indexOf('// --- M6.2 大纲'))
assert.ok(/visualStartOffset\(src, meta\.kind\)/.test(jump), 'jumpTo must snap outline/block-start caret to visible content')
const cross = main.slice(main.indexOf('async function crossHorizontal('), main.indexOf('async function collapseSpan('))
assert.ok(/visualEndOffset\(src, kind\)/.test(cross) && /visualStartOffset\(src, kind\)/.test(cross), 'horizontal navigation must enter visible block content')
const exitWhole = main.slice(main.indexOf('async function exitWholeSelection('), main.indexOf('/** 写剪贴板'))
assert.ok(/visualStartOffset\(src, kind\)/.test(exitWhole) && /visualEndOffset\(src, kind\)/.test(exitWhole), 'whole-selection arrow/Esc exit must not land before block markers')
console.log('caret-entry ok')


// HTML 块 / Markdown 表尾列宽注释：进入不能落在标签或注释里（一打字破坏 HTML/表）
{
  const html = '<table>\n<tr><td>甲</td></tr>\n</table>\n<!-- mo-cols: 180,0 -->'
  assert.equal(visualStartOffset(html, 6), html.indexOf('甲'))
  const end = visualEndOffset(html, 6)
  assert.equal(html.slice(end - 1, end), '甲')
  const div = '<div title="x">hello <b>bold</b></div>'
  assert.equal(visualStartOffset(div, 6), div.indexOf('hello'))
  assert.equal(visualEndOffset(div, 6), div.indexOf('bold') + 'bold'.length)
  const table = '| a | b |\n| --- | --- |\n| 1 | 2 |\n<!-- mo-cols: 180,0 -->\n'
  assert.equal(visualEndOffset(table, 10), table.indexOf('2 |') + 1, 'table end sits before trailing pipe, not in mo-cols comment')
  assert.ok(visualEndOffset(table, 10) < table.indexOf('<!--'))
  console.log('html-table-entry ok')
}


// 空 `/code` 模板 / HTML 块 / 带注释表尾：caret 夹进可见内容，不能留在闭围栏/标签之后
{
  const empty = '```\n\n```'
  assert.equal(clampCaretOffset(empty, 5, empty.length), 4, 'empty code template caret goes before closing fence')
  assert.equal(clampCaretOffset('```\ncode\n```', 5, 13), 8)
  assert.equal(clampCaretOffset('```\ncode\n```', 5, 2), 4)
  const html = '<div>hi</div>'
  assert.equal(clampCaretOffset(html, 6, html.length), html.indexOf('>') + 1 + 2)
  const table = '| a | b |\n| --- | --- |\n| 1 | 2 |\n<!-- mo-cols: 10,20 -->'
  assert.equal(clampCaretOffset(table, 10, table.length), table.indexOf('2 |') + 1)
  assert.equal(clampCaretOffset('plain', 0, 99), 5)
  console.log('clamp-caret ok')
}
