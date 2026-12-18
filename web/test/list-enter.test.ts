// B-06 / P3：列表 Enter 续写、空项退出、嵌套子列表、1) 有序列表、父项行尾拆项。
import assert from 'node:assert/strict'
import { tryListEnter } from '../src/list-enter.ts'

const a = tryListEnter('- item', 6)!
assert.equal(a.value, '- item\n- ')
assert.equal(a.sel, 9)
const t = tryListEnter('- [ ] task', 10)!
assert.equal(t.value, '- [ ] task\n- [ ] ')
const n = tryListEnter('1. one', 6)!
assert.equal(n.value, '1. one\n2. ')
assert.equal(n.sel, 10)
// 1) 也是合法有序列表，必须续写并保留分隔符风格
const p = tryListEnter('1) one', 6)
assert.ok(p, '1) ordered list must continue')
assert.equal(p!.value, '1) one\n2) ')
assert.equal(p!.sel, 10)
const p10 = tryListEnter('10) ten', 7)!
assert.equal(p10.value, '10) ten\n11) ')
assert.equal(p10.sel, 12)

// 空项退出：变成列表外的新空段落（ZWSP 占位），不把光标粘到上一条
const exitTail = tryListEnter('- a\n- ', 6)!
assert.equal(exitTail.value, '- a\n\n\u200b')
assert.equal(exitTail.sel, 6)
const exitMid = tryListEnter('- a\n- \n- b', 6)!
assert.equal(exitMid.value, '- a\n\n\u200b\n\n- b')
const exitOnly = tryListEnter('- ', 2)!
assert.equal(exitOnly.value, '\u200b')
assert.equal(exitOnly.sel, 1)

// 父项行尾 Enter：新项插在嵌套子列表之后，子列表仍归父项
const parent = tryListEnter('- parent\n  - child1\n  - child2\n- next', 8)!
assert.equal(parent.value, '- parent\n  - child1\n  - child2\n- \n- next')
assert.equal(parent.sel, parent.value.indexOf('- \n- next') + 2)
// 行尾续行也留在原项
const cont = tryListEnter('- parent\n  continuation\n- next', 8)!
assert.equal(cont.value, '- parent\n  continuation\n- \n- next')
// 行中拆项仍立即开同级新项
const mid = tryListEnter('- hello world', 8)!
assert.equal(mid.value, '- hello \n- world')
assert.equal(mid.sel, '- hello \n- '.length)

console.log('list-enter ok')
