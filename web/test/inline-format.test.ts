import assert from 'node:assert/strict'
import { applyInline } from '../src/inline-format.ts'
import { splitEq } from '../src/eq-fold.ts'
import { stripPlaceholderZwsp, roughPlain } from '../src/text-out.ts'
import { sourceLineSpan } from '../src/paragraph.ts'

const bold = applyInline('hello', 0, 5, 'bold')
assert.equal(bold.text, '**hello**')
assert.equal(bold.selStart, 2)
assert.equal(bold.selEnd, 7)

const again = applyInline('**hello**', 2, 7, 'bold')
assert.equal(again.text, 'hello')
assert.equal(again.start, 0)
assert.equal(again.end, 9)

const italicOnBold = applyInline('**hello**', 2, 7, 'italic')
assert.equal(italicOnBold.text, '*hello*')
assert.equal('**' + italicOnBold.text + '**', '***hello***')

const unItalic = applyInline('*hello*', 1, 6, 'italic')
assert.equal(unItalic.text, 'hello')

const link = applyInline('docs', 0, 4, 'link')
assert.equal(link.text, '[docs]()')
assert.equal(link.selStart, 7)

const editUrl = applyInline('[docs](https://a)', 1, 5, 'link')
assert.equal(editUrl.selectionOnly, true)
assert.equal(editUrl.selStart, 7)
assert.equal(editUrl.selEnd, 16)

const mark = applyInline('hi', 0, 2, 'highlight')
assert.equal(mark.text, '==hi==')
const folded = splitEq('这是 ==高亮==。')
assert.equal(folded.filter((p) => p.kind === 'mark').length, 1)

const cleared = applyInline('**a** and *b*', 0, 13, 'clear-format')
assert.equal(cleared.text, 'a and b')

assert.equal(stripPlaceholderZwsp('a\n\u200b\nb'), 'a\n\nb')
assert.equal(stripPlaceholderZwsp('\u200b'), '')
assert.equal(stripPlaceholderZwsp('a\u200bb'), 'a\u200bb')

assert.equal(roughPlain('**hi** [x](y)'), 'hi x')

const lines = sourceLineSpan('one\ntwo\nthree', 4, 4)
assert.deepEqual(lines.lines, ['two'])
assert.equal(lines.start, 4)
assert.equal(lines.end, 7)

console.log('inline-format ok')
