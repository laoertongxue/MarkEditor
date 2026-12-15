/**
 * 行内格式：输入一块源码和选区，输出替换区间。不碰 DOM。
 * 高亮写成 `==文字==`，由前端收成 `<mark>`。光标走进去再展开标记。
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

const MARKER: Record<'bold' | 'inline-code' | 'strike', string> = {
  bold: '**',
  'inline-code': '`',
  strike: '~~',
}

export function applyInline(src: string, a: number, b: number, cmd: InlineCommand): InlineResult {
  const start = Math.max(0, Math.min(a, b, src.length))
  const end = Math.max(0, Math.min(Math.max(a, b), src.length))
  switch (cmd) {
    case 'bold':
    case 'inline-code':
    case 'strike':
      return toggleMarker(src, start, end, MARKER[cmd])
    case 'italic':
      return toggleItalic(src, start, end)
    case 'highlight':
      return toggleMarker(src, start, end, '==')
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

function toggleMarker(src: string, a: number, b: number, open: string, close = open): InlineResult {
  const inner = src.slice(a, b)
  if (inner.startsWith(open) && inner.endsWith(close) && inner.length >= open.length + close.length) {
    const text = inner.slice(open.length, inner.length - close.length)
    return replaced(src, a, b, text, 0, text.length)
  }
  if (flanked(src, a, b, open, close)) {
    const text = src.slice(a, b)
    return replaced(src, a - open.length, b + close.length, text, 0, text.length)
  }
  const text = open + inner + close
  return replaced(src, a, b, text, open.length, open.length + inner.length)
}

function flanked(src: string, a: number, b: number, open: string, close: string): boolean {
  if (a < open.length || b + close.length > src.length) return false
  if (src.slice(a - open.length, a) !== open) return false
  if (src.slice(b, b + close.length) !== close) return false
  if (open === '*' && a >= 2 && src[a - 2] === '*') return false
  if (close === '*' && b < src.length - 1 && src[b + 1] === '*') return false
  return true
}

function toggleItalic(src: string, a: number, b: number): InlineResult {
  const inner = src.slice(a, b)
  const whole =
    inner.startsWith('*') &&
    inner.endsWith('*') &&
    !inner.startsWith('**') &&
    !inner.endsWith('**') &&
    inner.length >= 2
  if (whole) {
    const text = inner.slice(1, -1)
    return replaced(src, a, b, text, 0, text.length)
  }
  if (flanked(src, a, b, '*', '*')) {
    const text = inner
    return replaced(src, a - 1, b + 1, text, 0, text.length)
  }
  const text = `*${inner}*`
  return replaced(src, a, b, text, 1, 1 + inner.length)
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
    const text = `[](${inner})`
    return replaced(src, a, b, text, 1, 1)
  }
  const text = `[${inner}]()`
  const urlAt = 1 + inner.length + 2
  return replaced(src, a, b, text, urlAt, urlAt)
}

function linkCovering(
  src: string,
  a: number,
  b: number,
): { start: number; end: number; urlStart: number; urlEnd: number } | null {
  const re = /\[([^\]]*)\]\(([^)]*)\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    const start = m.index
    const end = start + m[0].length
    if (b < start || a > end) continue
    if (a >= start && b <= end) {
      const urlStart = start + 1 + m[1].length + 2
      return { start, end, urlStart, urlEnd: end - 1 }
    }
  }
  return null
}

function clearFormat(src: string, a: number, b: number): InlineResult {
  let start = a
  let end = b
  for (let n = 0; n < 8; n++) {
    if (flanked(src, start, end, '**', '**')) {
      start -= 2
      end += 2
      continue
    }
    if (flanked(src, start, end, '~~', '~~')) {
      start -= 2
      end += 2
      continue
    }
    if (flanked(src, start, end, '`', '`')) {
      start -= 1
      end += 1
      continue
    }
    if (flanked(src, start, end, '*', '*')) {
      start -= 1
      end += 1
      continue
    }
    if (flanked(src, start, end, '==', '==')) {
      start -= 2
      end += 2
      continue
    }
    if (flanked(src, start, end, '<mark>', '</mark>')) {
      start -= 6
      end += 7
      continue
    }
    const link = linkCovering(src, start, end)
    if (link && link.start < start && link.end > end) {
      start = link.start
      end = link.end
      continue
    }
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
  for (let n = 0; n < 6; n++) {
    const next = s
      .replace(/<mark>([\s\S]*?)<\/mark>/g, '$1')
      .replace(/==([^=\n]+)==/g, '$1')
      .replace(/\*\*([^*]*)\*\*/g, '$1')
      .replace(/~~([^~]*)~~/g, '$1')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/(^|[^*])\*([^*\n]*)\*(?!\*)/g, '$1$2')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    if (next === s) break
    s = next
  }
  return s
}
