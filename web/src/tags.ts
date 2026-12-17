/** 标签输入的纯规则：与 Rust normalize_tags 口径一致（24 字、12 个、大小写不敏感去重）。 */

export const MAX_TAG_LEN = 24
export const MAX_TAGS = 12

export function tagKey(tag: string): string {
  return tag.trim().toLowerCase()
}

export function cleanTag(raw: string): string {
  return raw.replace(/[\r\n]/g, '').trim().replace(/^#+/, '').trim()
}

/** 跨笔记合并标签分类：大小写不敏感，保留首次出现的写法。 */
export function mergeTagList(lists: string[][]): string[] {
  const map = new Map<string, string>()
  for (const list of lists) {
    for (const raw of list) {
      const t = cleanTag(raw)
      if (!t) continue
      const key = tagKey(t)
      if (!map.has(key)) map.set(key, t)
    }
  }
  return [...map.values()].sort((a, b) => a.localeCompare(b, 'zh'))
}

export function hasTag(tags: string[], tag: string): boolean {
  const k = tagKey(tag)
  return tags.some((t) => tagKey(t) === k)
}

/** 添加标签：返回新列表或人类可读错误（不静默丢弃）。 */
export function addTag(tags: string[], raw: string): { tags: string[]; error?: string } {
  const tag = cleanTag(raw)
  if (!tag) return { tags, error: '标签不能为空。' }
  if ([...tag].length > MAX_TAG_LEN) return { tags, error: `标签最长 ${MAX_TAG_LEN} 个字（当前 ${[...tag].length}）。` }
  if (hasTag(tags, tag)) return { tags, error: `已有同名标签「${tag}」。` }
  if (tags.length >= MAX_TAGS) return { tags, error: `一篇笔记最多 ${MAX_TAGS} 个标签。` }
  return { tags: [...tags, tag] }
}

export function removeTag(tags: string[], tag: string): string[] {
  const k = tagKey(tag)
  return tags.filter((t) => tagKey(t) !== k)
}
