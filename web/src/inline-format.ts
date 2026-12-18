/**
 * 行内格式：输入一块源码和选区，输出替换区间。不碰 DOM。
 * 高亮写成 `==文字==`，由前端收成 `<mark>`。光标走进去再展开标记。
 *
 * 细节：
 * - 选区首尾空白不包进标记（`**hello **` 在 CommonMark 里不成立）。
 * - 选区以标点开头/结尾且紧邻文字时（`中**「引用」**文`），CommonMark 两侧定界规则会拒绝强调；
 *   自动把不影响渲染的边界标点移到标记外，或退化为等价 HTML 标签（`<strong>` 等）。
 * - 行内代码按内容里的反引号长度选围栏；链接文字转义 `[`/`]`。
 */

export type InlineCommand =
  | 'bold'
  | 'italic'
  | 'inline-code'
  | 'strike'
  | 'link'
  | 'highlight'
  | 'clear-format'

export type InlineResult = {
  /** 被替换的旧区间（源码偏移）。 */
  start: number
  end: number
  /** 写进这个区间的新文本。 */
  text: string
  /** 新全文里的选区。源码没变时也用它移动光标。 */
  selStart: number
  selEnd: number
  /** 只改选区，不提交 edit。 */
  selectionOnly?: boolean
}

const ASCII_PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/
function isPunct(ch: string | undefined): boolean {
  if (!ch) return false
  return ASCII_PUNCT.test(ch) || /\p{P}/u.test(ch)
}
function isSpace(ch: string | undefined): boolean {
  return !!ch && /\s/.test(ch)
}
function trimWs(src: string, a: number, b: number): { a: number; b: number } {
  let s = a
  let e = b
  while (s < e && isSpace(src[s])) s++
  while (e > s && isSpace(src[e - 1])) e--
  return { a: s, b: e }
}
function unchanged(src: string, a: number, b: number, a2 = a, b2 = b): InlineResult {
  return { start: a, end: b, text: src.slice(a, b), selStart: a2, selEnd: b2, selectionOnly: true }
}

export function applyInline(src: string, a: number, b: number, cmd: InlineCommand): InlineResult {
  const start = Math.max(0, Math.min(a, b, src.length))
  const end = Math.max(0, Math.min(Math.max(a, b), src.length))
  switch (cmd) {
    case 'bold':
      return toggleEmphasis(src, start, end, '**', 'strong')
    case 'strike':
      return toggleEmphasis(src, start, end, '~~', 'del')
    case 'italic':
      return toggleItalic(src, start, end)
    case 'highlight':
      return toggleHighlight(src, start, end)
    case 'inline-code':
      return toggleCode(src, start, end)
    case 'link':
      return applyLink(src, start, end)
    case 'clear-format':
      return clearFormat(src, start, end)
  }
}

function replaced(src: string, start: number, end: number, text: string, selFrom: number, selTo: number): InlineResult {
  return {
    start,
    end,
    text,
    selStart: start + selFrom,
    selEnd: start + selTo,
  }
}

/** 源码 a..b 是否紧贴 HTML 标签（如 `<strong>`/`<em>`），返回标签长度。 */
function tagAround(src: string, a: number, b: number, open: string, close: string): boolean {
  return a >= open.length && b + close.length <= src.length && src.slice(a - open.length, a) === open && src.slice(b, b + close.length) === close
}
function unwrapTag(src: string, a: number, b: number, tag: string): InlineResult | null {
  const open = `<${tag}>`
  const close = `</${tag}>`
  if (!tagAround(src, a, b, open, close)) return null
  const inner = src.slice(a, b)
  return replaced(src, a - open.length, b + close.length, inner, 0, inner.length)
}

function flanked(src: string, a: number, b: number, open: string, close: string): boolean {
  if (a < open.length || b + close.length > src.length) return false
  if (src.slice(a - open.length, a) !== open) return false
  if (src.slice(b, b + close.length) !== close) return false
  if (open === '*' && a >= 2 && src[a - 2] === '*') return false
  if (close === '*' && b < src.length - 1 && src[b + 1] === '*') return false
  return true
}

/**
 * `中**“文字”**文` 这类 Chinese/English punctuation 邻接会让 CommonMark 不认强调。
 * 若两侧是「标点紧邻文字」，把边界标点留在标记外；仍不安全则退化为 HTML 标签。
 * 返回 null 表示无法安全加标记（例如全是标点/含分隔符字符）。
 */
function wrapEmphasis(
  src: string,
  a: number,
  b: number,
  open: '**' | '*' | '~~',
  tag: 'strong' | 'em' | 'del',
): InlineResult | null {
  let s = a
  let e = b
  let strippedLead = ''
  let strippedTail = ''
  // 只有当边上标点会导致定界失败时，才把标点移出标记。
  const badOpen = () => {
    const first = src[s]
    const before = s > 0 ? src[s - 1] : undefined
    return isPunct(first) && !!before && !isSpace(before) && !isPunct(before)
  }
  const badClose = () => {
    const last = src[e - 1]
    const after = e < src.length ? src[e] : undefined
    return isPunct(last) && !!after && !isSpace(after) && !isPunct(after)
  }
  while (s < e && badOpen() && isPunct(src[s])) {
    strippedLead += src[s]
    s++
  }
  while (e > s && badClose() && isPunct(src[e - 1])) {
    strippedTail = src[e - 1]! + strippedTail
    e--
  }
  const core = src.slice(s, e)
  const safe =
    core.length > 0 &&
    !badOpen() &&
    !badClose() &&
    !(open === '**' && (core.startsWith('*') || core.endsWith('*'))) &&
    !(open === '~~' && (core.startsWith('~') || core.endsWith('~'))) &&
    !(open === '*' && (core.startsWith('*') || core.endsWith('*')))
  if (safe) {
    const text = strippedLead + open + core + open + strippedTail
    return replaced(src, a, b, text, strippedLead.length + open.length, strippedLead.length + open.length + core.length)
  }
  // 两边全是标点/标记字符等极端：用等价 HTML 标签保证所见即所得。
  if (core.length > 0 && !/[<>\n]/.test(core)) {
    const html = `<${tag}>${core}</${tag}>`
    return replaced(src, s, e, html, tag.length + 2, tag.length + 2 + core.length)
  }
  return null
}

function toggleEmphasis(src: string, a: number, b: number, open: '**' | '~~', tag: 'strong' | 'del'): InlineResult {
  if (a === b) {
    const text = open + open
    return replaced(src, a, b, text, open.length, open.length)
  }
  const { a: ta, b: tb } = trimWs(src, a, b)
  if (ta >= tb) return unchanged(src, a, b)
  const inner = src.slice(ta, tb)
  // 1) 选区本身含标记：去掉
  if (inner.startsWith(open) && inner.endsWith(open) && inner.length >= open.length * 2) {
    const text = inner.slice(open.length, inner.length - open.length)
    return replaced(src, ta, tb, text, 0, text.length)
  }
  // 2) 选区紧贴标记内侧：去掉标记
  if (flanked(src, ta, tb, open, open)) {
    return replaced(src, ta - open.length, tb + open.length, inner, 0, inner.length)
  }
  // 3) 已是 HTML 标签包着：解包（允许再按一次取消）
  const un = unwrapTag(src, ta, tb, tag)
  if (un) return un
  // 4) 新包：处理空白/标点邻接
  const wrapped = wrapEmphasis(src, ta, tb, open, tag)
  if (wrapped) return wrapped
  return unchanged(src, a, b)
}

function toggleItalic(src: string, a: number, b: number): InlineResult {
  if (a === b) return replaced(src, a, b, '**', 1, 1)
  const { a: ta, b: tb } = trimWs(src, a, b)
  if (ta >= tb) return unchanged(src, a, b)
  const inner = src.slice(ta, tb)
  // 粗斜体整体：***both*** → 去掉斜体保留粗体；***both*** 内选 both 同理
  if (inner.startsWith('***') && inner.endsWith('***') && inner.length >= 6) {
    const text = `**${inner.slice(3, -3)}**`
    return replaced(src, ta, tb, text, 2, text.length - 2)
  }
  if (ta >= 3 && tb + 3 <= src.length && src.slice(ta - 3, ta) === '***' && src.slice(tb, tb + 3) === '***') {
    return replaced(src, ta - 3, tb + 3, `**${inner}**`, 2, 2 + inner.length)
  }
  const whole = inner.startsWith('*') && inner.endsWith('*') && !inner.startsWith('**') && !inner.endsWith('**') && inner.length >= 2
  if (whole) {
    const text = inner.slice(1, -1)
    return replaced(src, ta, tb, text, 0, text.length)
  }
  if (flanked(src, ta, tb, '*', '*')) {
    return replaced(src, ta - 1, tb + 1, inner, 0, inner.length)
  }
  if (tagAround(src, ta, tb, '<em>', '</em>')) return replaced(src, ta - 4, tb + 5, inner, 0, inner.length)
  if (tagAround(src, ta, tb, '<i>', '</i>')) return replaced(src, ta - 3, tb + 4, inner, 0, inner.length)
  const wrapped = wrapEmphasis(src, ta, tb, '*', 'em')
  return wrapped ?? unchanged(src, a, b)
}

function toggleHighlight(src: string, a: number, b: number): InlineResult {
  if (a === b) return replaced(src, a, b, '====', 2, 2)
  const { a: ta, b: tb } = trimWs(src, a, b)
  if (ta >= tb) return unchanged(src, a, b)
  const inner = src.slice(ta, tb)
  for (const [open, close] of [['==', '=='], ['<mark>', '</mark>']] as const) {
    if (inner.startsWith(open) && inner.endsWith(close) && inner.length >= open.length + close.length) {
      const text = inner.slice(open.length, inner.length - close.length)
      return replaced(src, ta, tb, text, 0, text.length)
    }
    if (flanked(src, ta, tb, open, close)) {
      return replaced(src, ta - open.length, tb + close.length, inner, 0, inner.length)
    }
  }
  // 我们的高亮扩展由 foldEqIn 识别 `==[^=\n]+==`；内容含 = 或换行时改用 HTML <mark>。
  if (/[=\n]/.test(inner) || inner.includes('<')) {
    const text = `<mark>${inner}</mark>`
    return replaced(src, ta, tb, text, 6, 6 + inner.length)
  }
  return replaced(src, ta, tb, `==${inner}==`, 2, 2 + inner.length)
}

function toggleCode(src: string, a: number, b: number): InlineResult {
  if (a === b) return replaced(src, a, b, '``', 1, 1)
  const { a: ta, b: tb } = trimWs(src, a, b)
  if (ta >= tb) return unchanged(src, a, b)
  const inner = src.slice(ta, tb)
  // 选区内含反引号围栏 → 去掉（支持单/多反引号围栏）
  const fenceAt = (s: number, e: number): { len: number; pad: boolean } | null => {
    let n = 0
    while (s + n < e && src[s + n] === '`') n++
    if (n === 0) return null
    let m = 0
    while (e - 1 - m >= s + n && src[e - 1 - m] === '`') m++
    const pad = s + n < e - m && src[s + n] === ' ' && src[e - 1 - m] === ' ' && n === m ? true : false
    return { len: Math.min(n, m), pad }
  }
  if (inner.startsWith('`') && inner.endsWith('`') && inner.length >= 2) {
    const f = fenceAt(ta, tb)
    if (f) {
      let text = inner.slice(f.len, inner.length - f.len)
      if (f.pad && text.startsWith(' ') && text.endsWith(' ')) text = text.slice(1, -1)
      return replaced(src, ta, tb, text, 0, text.length)
    }
  }
  if (tagAround(src, ta, tb, '<code>', '</code>')) return replaced(src, ta - 6, tb + 7, inner, 0, inner.length)
  // 选区内紧贴单个反引号（不是多反引号围栏的一部分）→ 去掉
  if (ta >= 1 && tb + 1 <= src.length && src[ta - 1] === '`' && src[tb] === '`') {
    const beforeRun = ta >= 2 && src[ta - 2] === '`'
    const afterRun = tb + 1 < src.length && src[tb + 1] === '`'
    if (!beforeRun && !afterRun) return replaced(src, ta - 1, tb + 1, inner, 0, inner.length)
  }
  // 新包：围栏长度取内容中最长反引号串 +1；首尾是反引号时两侧补空格（CommonMark 会剥掉一层）。
  let maxRun = 0
  for (const m of inner.matchAll(/`+/g)) maxRun = Math.max(maxRun, m[0].length)
  const fence = '`'.repeat(maxRun + 1)
  const pad = inner.startsWith('`') || inner.endsWith('`')
  const text = fence + (pad ? ' ' : '') + inner + (pad ? ' ' : '') + fence
  const off = fence.length + (pad ? 1 : 0)
  return replaced(src, ta, tb, text, off, off + inner.length)
}

function escapeLinkText(s: string): string {
  return s.replace(/([\\\[\]])/g, '\\$1').replace(/\n/g, ' ')
}

function applyLink(src: string, a: number, b: number): InlineResult {
  const hit = linkCovering(src, a, b)
  if (hit && hit.start <= a && hit.end >= b) {
    return {
      start: a,
      end: b,
      text: src.slice(a, b),
      selStart: hit.urlStart,
      selEnd: hit.urlEnd,
      selectionOnly: true,
    }
  }
  const inner = src.slice(a, b)
  if (/^https?:\/\//i.test(inner) || /^mailto:/i.test(inner)) {
    if (/[\s<>]/.test(inner) || /[()]/.test(inner)) {
      const dest = `<${inner.replace(/</g, '\\<').replace(/>/g, '\\>')}>`
      const text = `[](${dest})`
      return replaced(src, a, b, text, 3, 3 + inner.length)
    }
    const text = `[](${inner})`
    return replaced(src, a, b, text, 3, 3 + inner.length)
  }
  const safe = escapeLinkText(inner)
  const text = `[${safe}]()`
  const urlAt = 1 + safe.length + 2
  return replaced(src, a, b, text, urlAt, urlAt)
}

function linkCovering(
  src: string,
  a: number,
  b: number,
): { start: number; end: number; urlStart: number; urlEnd: number } | null {
  // 支持链接文字里的转义括号与目标里的成对括号（简单一层嵌套）。
  const re = /\[((?:\\.|[^\]\\])*)\]\(((?:[^()\\]|\\.|\([^()]*\))*)\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    const start = m.index
    const end = start + m[0].length
    if (b < start || a > end) continue
    if (a >= start && b <= end) {
      const urlStart = start + 1 + m[1]!.length + 2
      return { start, end, urlStart, urlEnd: end - 1 }
    }
  }
  return null
}

function clearFormat(src: string, a: number, b: number): InlineResult {
  let start = a
  let end = b
  const tags: [string, string][] = [
    ['<strong>', '</strong>'],
    ['<b>', '</b>'],
    ['<em>', '</em>'],
    ['<i>', '</i>'],
    ['<del>', '</del>'],
    ['<s>', '</s>'],
    ['<mark>', '</mark>'],
    ['<code>', '</code>'],
  ]
  for (let n = 0; n < 8; n++) {
    let changed = false
    for (const [open, close] of tags) {
      if (tagAround(src, start, end, open, close)) {
        start -= open.length
        end += close.length
        changed = true
        break
      }
    }
    if (changed) continue
    for (const [open, close] of [
      ['**', '**'],
      ['~~', '~~'],
      ['`', '`'],
      ['*', '*'],
      ['==', '=='],
    ] as const) {
      if (flanked(src, start, end, open, close)) {
        start -= open.length
        end += close.length
        changed = true
        break
      }
    }
    if (changed) continue
    const link = linkCovering(src, start, end)
    if (link && (link.start < start || link.end > end) && start >= link.start && end <= link.end) {
      start = link.start
      end = link.end
      continue
    }
    break
  }
  const chunk = src.slice(start, end)
  const text = stripMarks(chunk)
  return replaced(src, start, end, text, 0, text.length)
}

function stripMarks(chunk: string): string {
  let s = chunk
  for (let n = 0; n < 8; n++) {
    let next = s
      .replace(/<(strong|b)>([\s\S]*?)<\/\1>/g, '$2')
      .replace(/<(em|i)>([\s\S]*?)<\/\1>/g, '$2')
      .replace(/<(del|s)>([\s\S]*?)<\/\1>/g, '$2')
      .replace(/<mark>([\s\S]*?)<\/mark>/g, '$1')
      .replace(/<code>([\s\S]*?)<\/code>/g, '$1')
      .replace(/==([^=\n]+)==/g, '$1')
      .replace(/\*\*([^*]*)\*\*/g, '$1')
      .replace(/~~([^~]*)~~/g, '$1')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/(^|[^*])\*([^*\n]*)\*(?!\*)/g, '$1$2')
      .replace(/\[((?:\\.|[^\]\\])*)\]\([^)]*\)/g, '$1')
    if (next === s) break
    s = next
  }
  return s
}
