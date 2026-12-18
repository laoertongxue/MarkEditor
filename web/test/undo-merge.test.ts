// CORE-13：连续单字输入/退格合并为一帧撤销——前端 burst 判据 + 跨层接线守卫。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isBurstEdit } from '../src/edit-burst.ts'

assert.equal(isBurstEdit('', { start: 0, end: 0, text: 'a' }), true)
assert.equal(isBurstEdit('ab', { start: 2, end: 2, text: 'c' }), true)
assert.equal(isBurstEdit('正文', { start: 2, end: 2, text: '字' }), true)
assert.equal(isBurstEdit('a', { start: 1, end: 1, text: '😀' }), true, '单个 emoji 是一个 code point')
assert.equal(isBurstEdit('a', { start: 1, end: 1, text: 'ab' }), false, '多字粘贴不合并')
assert.equal(isBurstEdit('a', { start: 1, end: 1, text: '你好' }), false, 'IME 整词提交先单独成帧')
assert.equal(isBurstEdit('a', { start: 1, end: 1, text: '\n' }), false, '换行切开撤销')
assert.equal(isBurstEdit('a\nb', { start: 2, end: 2, text: 'c' }), true, '普通单字仍合并')
assert.equal(isBurstEdit('abc', { start: 1, end: 2, text: 'X' }), false, '选区替换不合并')
assert.equal(isBurstEdit('abc', { start: 2, end: 3, text: '' }), true, 'Backspace 单字合并')
assert.equal(isBurstEdit('abc', { start: 1, end: 2, text: '' }), true, 'Delete 单字合并')
assert.equal(isBurstEdit('a\nb', { start: 1, end: 2, text: '' }), false, '删换行不合并')
assert.equal(isBurstEdit('abc', { start: 1, end: 3, text: '' }), false, '多字删除不合并')
assert.equal(isBurstEdit('a', { start: 0, end: 1, text: '' }), true)

const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
const commitInput = main.slice(main.indexOf('async function commitInput('), main.indexOf('async function commitSource('))
assert.ok(/const merge = isBurstEdit\(baseNorm, d\)/.test(commitInput))
assert.ok(/invoke<EditOut>\('edit', \{[\s\S]*?text: inserted,\s*merge,/.test(commitInput), 'commitInput must send merge flag')
const commitSource = main.slice(main.indexOf('async function commitSource('), main.indexOf('/** 源码框不经过代理差分的那些编辑'))
assert.ok(/invoke<EditOut>\('edit', \{ tab, start, end, text, merge: isBurstEdit\(baseNorm, d\) \}\)/.test(commitSource), 'commitSource must send merge flag')
// 结构/命令类 edit 默认不传 merge（undefined/false = 逐帧）
const lib = readFileSync(new URL('../../src-tauri/src/lib.rs', import.meta.url), 'utf8')
assert.ok(/fn edit\([\s\S]{0,300}merge:\s*Option<bool>/.test(lib), 'Tauri edit command needs optional merge arg')
assert.ok(/let merge = merge\.unwrap_or\(false\)/.test(lib) && /edit_with_merge\(start,\s*end,\s*&text,\s*merge\)/.test(lib), 'edit command must call edit_with_merge(..., merge.unwrap_or(false))')
const edit = readFileSync(new URL('../../src-tauri/src/doc/edit.rs', import.meta.url), 'utf8')
assert.ok(/pub fn edit_with_merge\(/.test(edit) && /pub fn edit\(/.test(edit), 'Editor needs edit + edit_with_merge')
console.log('undo-merge ok')
