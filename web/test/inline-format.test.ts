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

// 行内格式细节：首尾空白不包进标记；CJK 标点邻接自动把标点移出或退化 HTML 标签
const ws = applyInline('hello world ', 0, 12, 'bold')
assert.equal(ws.text, '**hello world**')
assert.equal(ws.selStart, 2)
const punct = applyInline('中「引用」文', 1, 5, 'bold')
assert.equal(punct.text, '「**引用**」')
assert.equal(punct.selStart, 4)
const midParen = applyInline('x(hello)y', 1, 8, 'bold')
assert.equal(midParen.text, '(**hello**)')
const italicCjk = applyInline('中“重点”文', 1, 5, 'italic')
assert.equal(italicCjk.text, '“*重点*”')
const strikePunct = applyInline('中「删」文', 1, 4, 'strike')
assert.equal(strikePunct.text, '「~~删~~」')
// 已加粗的「」括号内文本：再按一次取消
assert.equal(applyInline('中**「引用」**文', 3, 7, 'bold').text, '「引用」')
// 三连粗斜体：按斜体应保留粗体；不能变 ****both****
assert.equal(applyInline('***both***', 0, 10, 'italic').text, '**both**')
assert.equal(applyInline('***both***', 3, 7, 'italic').text, '**both**')
// 行内代码含反引号：自动选双反引号围栏；HTML <code> 可切换
const code = applyInline('a`b', 0, 3, 'inline-code')
assert.equal(code.text, '``a`b``')
assert.equal(code.selStart, 2)
assert.equal(code.selEnd, 5)
const codeUnwrap = applyInline('<code>a`b</code>', 6, 9, 'inline-code')
assert.equal(codeUnwrap.text, 'a`b')
// 行内代码以反引号开头/结尾：围栏加空格，CommonMark 会剥掉一层空格还原内容
const codePad = applyInline('x`ay', 1, 3, 'inline-code')
assert.equal(codePad.text, '`` `a ``')
// 高亮含 = 或换行：退化为 <mark>；普通高亮仍 == ==
const hlEq = applyInline('a=b', 0, 3, 'highlight')
assert.equal(hlEq.text, '<mark>a=b</mark>')
assert.equal(applyInline('hi', 0, 2, 'highlight').text, '==hi==')
// 链接文字转义方括号/反斜杠
const linkBracket = applyInline('a]b', 0, 3, 'link')
assert.equal(linkBracket.text, '[a\\]b]()')
// HTML 标签形式可取消并清除
const strongHtml = '<strong>“文字”</strong>'
const htmlToggle = applyInline('x' + strongHtml + 'y', 1 + 8, 1 + 8 + 4, 'bold')
assert.equal(htmlToggle.text, '“文字”')
const htmlAll = '<strong>a</strong> <em>b</em> <del>c</del> <mark>d</mark> <code>e</code>'
const clearHtml = applyInline(htmlAll, 0, htmlAll.length, 'clear-format')
assert.equal(clearHtml.text, 'a b c d e')

console.log('inline-format ok')
