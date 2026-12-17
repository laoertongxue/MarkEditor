// P2-20 组件：行内代码上下文判断。
import assert from 'node:assert/strict'
import { insideInlineCode, spellChunks } from '../src/editor-context.ts'

assert.equal(insideInlineCode('arr[[0', 5), false)
assert.equal(insideInlineCode('`arr[[0`', 6), true)
assert.equal(insideInlineCode('`arr[[0`', 9), false)
assert.equal(insideInlineCode('a `b` c [[', 10), false)
assert.equal(insideInlineCode('a `b [[ c`', 8), true)
// P2-25：拼写分段：≤4000、优先换行、跳过换行、全文偏移正确
assert.deepEqual(spellChunks('abc'), [{ start: 0, end: 3 }])
assert.deepEqual(spellChunks(''), [])
const line = '字'.repeat(500) + '\n'
const big = line.repeat(20) // 10020 字
const chunks = spellChunks(big, 4000, 1000)
assert.ok(chunks.length >= 3)
assert.ok(chunks.every((c) => c.end - c.start > 0 && c.end - c.start <= 4000), JSON.stringify(chunks.map((c) => c.end - c.start)))
assert.ok(chunks.every((c, i) => i === 0 || c.start > chunks[i - 1].end), 'must skip newline between chunks')
assert.equal(chunks[0].start, 0)
assert.equal(chunks.at(-1).end, big.length)
// 无换行长行：固定 4000 切
const flat = 'x'.repeat(9000)
assert.deepEqual(spellChunks(flat), [{ start: 0, end: 4000 }, { start: 4000, end: 8000 }, { start: 8000, end: 9000 }])
// 所有 chunk 覆盖全文，仅在段边界跳过换行（每处 1 字符），不会漏字
const skipped = chunks.slice(1).reduce((n, c, i) => n + (c.start - chunks[i].end), 0)
assert.equal(chunks.reduce((n, c) => n + (c.end - c.start), 0) + skipped, big.length)
assert.equal(skipped, chunks.length - 1, 'each boundary skips exactly its newline')
for (let i = 0; i + 1 < chunks.length; i++) assert.equal(big[chunks[i].end], '\n', 'chunk boundary should land on newline here')

console.log('editor-context ok')
