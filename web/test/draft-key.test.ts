// P1-06 回归：恢复的未命名草稿沿用原 key，不因新 tab id 相同而覆盖另一份草稿。
import assert from 'node:assert/strict'
import { draftKeyFor, draftKeyForPath } from '../src/draft-key.ts'

// 有路径：沿用原 FNV 键，改名后换新键
const a = draftKeyFor({ id: 't1', path: '/notes/a.md' })
assert.equal(a, draftKeyForPath('/notes/a.md'))
assert.ok(a.startsWith('p'))
assert.notEqual(a, draftKeyFor({ id: 't1', path: '/notes/b.md' }))

// 新的未命名草稿按 tab id
assert.equal(draftKeyFor({ id: 't1', path: '' }), 'untitled-t1')
assert.notEqual(draftKeyFor({ id: 't1', path: '' }), draftKeyFor({ id: 't2', path: '' }))

// 从 untitled-t2 恢复的草稿即使落在新的 t1 tab 上，也继续写回 untitled-t2
const restored = { id: 't1', path: '', draftKeyOverride: 'untitled-t2' }
assert.equal(draftKeyFor(restored), 'untitled-t2')
// 恢复两份草稿时各自绑定原 key，即使新 tab id 都是 t1/t2 也不会互相覆盖
assert.notEqual(draftKeyFor(restored), draftKeyFor({ id: 't1', path: '', draftKeyOverride: 'untitled-t1' }))

// 另存为后清掉 override，改用路径键（旧 key 由 main 负责删除）
const saved = { id: 't1', path: '/notes/new.md' }
assert.equal(draftKeyFor(saved), draftKeyForPath('/notes/new.md'))

console.log('draft-key ok')
