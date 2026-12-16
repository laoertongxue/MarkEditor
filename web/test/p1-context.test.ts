// P2-20 组件：行内代码上下文判断。
import assert from 'node:assert/strict'
import { insideInlineCode } from '../src/editor-context.ts'

assert.equal(insideInlineCode('arr[[0', 5), false)
assert.equal(insideInlineCode('`arr[[0`', 6), true)
assert.equal(insideInlineCode('`arr[[0`', 9), false)
assert.equal(insideInlineCode('a `b` c [[', 10), false)
assert.equal(insideInlineCode('a `b [[ c`', 8), true)
console.log('editor-context ok')
