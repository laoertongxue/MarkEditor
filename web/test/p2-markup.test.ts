// P2-09：tagsToFrontMatter：YAML 安全引号、沿用 EOL、水平线开头不误判。
import assert from 'node:assert/strict'
import { tagsToFrontMatter } from '../src/markup-edit.ts'

const tags = ['a: b', '[x]', 'true', '2024', 'a #b', '带 "引号"']
const y = tagsToFrontMatter('hello\n', tags)
assert.ok(y.startsWith('---\n'), 'front matter must be added')
for (const t of tags) {
  const q = JSON.stringify(t)
  assert.ok(y.includes(`  - ${q}`), `tag must be YAML quoted: ${t}`)
}
assert.ok(y.endsWith('\n\nhello\n'))
assert.ok(!y.includes('\n  - a: b'), 'unquoted mapping tag')

// CRLF 文档：front matter 与替换都保持 CRLF，不混入裸 LF
const crlf = tagsToFrontMatter('---\r\ntitle: t\r\n---\r\nbody\r\n', ['日记'])
assert.ok(crlf.includes('  - "日记"'))
assert.ok(crlf.includes('title: t'))
assert.equal(/(?<!\r)\n/.test(crlf), false, 'must not introduce bare LF into CRLF doc')

// 以水平线开头的正文不能被当成 front matter 改写
const hr = '---\n\n正文\n\n---\n\n结尾\n'
const out = tagsToFrontMatter(hr, ['x'])
assert.ok(out.startsWith('---\ntags:\n  - "x"\n---\n\n---\n\n正文'), `unexpected: ${out}`)
assert.ok(out.includes('正文') && out.includes('结尾'))
assert.ok(out.endsWith('正文\n\n---\n\n结尾\n'))

// 已有 tags 且位于其他 key 之前/之后：替换不吞其它键
const existing = tagsToFrontMatter('---\ntitle: t\ntags:\n  - old\nstatus: draft\n---\nbody\n', ['new'])
assert.ok(existing.includes('title: t'))
assert.ok(existing.includes('status: draft'))
assert.ok(existing.includes('  - "new"'))
assert.equal(existing.includes('old'), false)
assert.ok(existing.includes('\n---\nbody'))

// 空标签 -> tags: []
const empty = tagsToFrontMatter('hello', [])
assert.ok(empty.includes('tags: []'))

console.log('p2-markup ok')
