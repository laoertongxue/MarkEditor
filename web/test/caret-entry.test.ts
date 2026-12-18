// 块入口/出口可见偏移：大纲跳转/方向键进标题、列表、引用、代码、表格不能停在 Markdown 标记前。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { visualEndOffset, visualStartOffset } from '../src/caret-entry.ts'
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
assert.equal(visualEndOffset('## 标题', H2), '## 标题'.length)

const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
const jump = main.slice(main.indexOf('async function jumpTo('), main.indexOf('// --- M6.2 大纲'))
assert.ok(/visualStartOffset\(src, meta\.kind\)/.test(jump), 'jumpTo must snap outline/block-start caret to visible content')
const cross = main.slice(main.indexOf('async function crossHorizontal('), main.indexOf('async function collapseSpan('))
assert.ok(/visualEndOffset\(src, kind\)/.test(cross) && /visualStartOffset\(src, kind\)/.test(cross), 'horizontal navigation must enter visible block content')
console.log('caret-entry ok')
