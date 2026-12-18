// P2-20 组件：行内代码上下文判断。
import assert from 'node:assert/strict'
import { clearSpanMarks, createDebouncer, decideRunCmd, insideInlineCode, spellChunks, spanOrdered } from '../src/editor-context.ts'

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

// P1-13：跨块选区排序（正向/反向/同块反选/空）
assert.equal(spanOrdered(null), null)
assert.deepEqual(spanOrdered({ aBlock: 2, aRaw: 5, fBlock: 7, fRaw: 3 }), { b0: 2, r0: 5, b1: 7, r1: 3 })
assert.deepEqual(spanOrdered({ aBlock: 7, aRaw: 3, fBlock: 2, fRaw: 5 }), { b0: 2, r0: 5, b1: 7, r1: 3 })
assert.deepEqual(spanOrdered({ aBlock: 4, aRaw: 9, fBlock: 4, fRaw: 2 }), { b0: 4, r0: 2, b1: 4, r1: 9 })
assert.deepEqual(spanOrdered({ aBlock: 4, aRaw: 2, fBlock: 4, fRaw: 2 }), { b0: 4, r0: 2, b1: 4, r1: 2 })
// clearSpanMarks 在 Node 里用最小伪 DOM 验证只删 .md-sel
const removed = []
const fakeRoot = { querySelectorAll: (sel) => sel === '.md-sel' ? [{ remove: () => removed.push('a') }, { remove: () => removed.push('b') }] : [] }
clearSpanMarks(fakeRoot)
assert.deepEqual(removed, ['a', 'b'])

// P2-25：拼写滚动防抖：连续 trigger 只跑一次、可取消、完成后可再次触发
let fired = 0
const deb = createDebouncer(25, () => fired++)
deb.trigger(); deb.trigger(); deb.trigger()
assert.equal(deb.pending, true)
await new Promise((r) => setTimeout(r, 50))
assert.equal(fired, 1, 'coalesced triggers should run once')
assert.equal(deb.pending, false)
deb.trigger(); deb.cancel()
assert.equal(deb.pending, false)
await new Promise((r) => setTimeout(r, 45))
assert.equal(fired, 1, 'cancelled trigger must not run')
deb.trigger(5)
await new Promise((r) => setTimeout(r, 25))
assert.equal(fired, 2, 'debouncer can fire again after cancel/run')

// P1-16：原生菜单加速键保护矩阵（文本控件 / 模态层 / 普通）
assert.equal(decideRunCmd('select-all', true, false), 'select-all')
assert.equal(decideRunCmd('select-all', true, true), 'select-all', 'text-entry rule runs before modal')
assert.equal(decideRunCmd('undo', true, false), 'undo')
assert.equal(decideRunCmd('redo', true, true), 'redo')
for (const c of ['close-tab', 'new', 'open', 'find', 'zen']) {
  assert.equal(decideRunCmd(c, true, false), 'skip', `text entry blocks ${c}`)
  assert.equal(decideRunCmd(c, false, true), 'skip', `modal blocks ${c}`)
}
for (const c of ['undo', 'redo', 'select-all']) assert.equal(decideRunCmd(c, false, true), 'skip', `modal blocks ${c}`)
assert.equal(decideRunCmd('bold', true, false), 'exec', 'non-blocked native format still dispatches (preserve old semantics)')
assert.equal(decideRunCmd('save', false, true), 'exec', 'save is not in blocked modal set')
assert.equal(decideRunCmd('select-all', false, false), 'exec')
assert.equal(decideRunCmd(undefined, true, true), 'exec')

console.log('editor-context ok')
