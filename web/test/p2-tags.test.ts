// P2-05：标签合并/添加规则（大小写、长度、数量、不静默丢弃）。
import assert from 'node:assert/strict'
import { addTag, cleanTag, hasTag, mergeTagList, removeTag, MAX_TAG_LEN, MAX_TAGS } from '../src/tags.ts'

assert.equal(cleanTag('  #工作 '), '工作')
assert.equal(cleanTag('a\nb'), 'ab')
assert.deepEqual(mergeTagList([['AI', '工作'], ['ai', '生活', '工作']]), ['工作', '生活', 'AI'])
assert.equal(hasTag(['AI'], 'ai'), true)
assert.equal(hasTag(['AI'], '工作'), false)
assert.deepEqual(removeTag(['AI', '工作'], 'ai'), ['工作'])

const ok = addTag(['AI'], '#工作')
assert.equal(ok.error, undefined)
assert.deepEqual(ok.tags, ['AI', '工作'])
assert.ok(addTag(['AI'], 'ai').error, 'case-insensitive duplicate should error')
assert.ok(addTag([], '').error)
assert.ok(addTag([], 'x'.repeat(MAX_TAG_LEN + 1)).error)
let many: string[] = []
for (let i = 0; i < MAX_TAGS; i++) many.push(`t${i}`)
assert.ok(addTag(many, 'one-more').error)
assert.equal(addTag(many, 'one-more').tags.length, MAX_TAGS)
console.log('p2-tags ok')
