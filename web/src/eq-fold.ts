/** 把文本里的 `==高亮==` 拆开。标记本身不进可见字。 */
import { projectVisible } from './caret-project.ts'

export type EqPiece = { kind: 'text'; text: string } | { kind: 'mark'; full: string; inner: string }

export function splitEq(text: string): EqPiece[] {
  const re = /==([^=\n]+?)==/g
  const out: EqPiece[] = []
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ kind: 'text', text: text.slice(last, m.index) })
    out.push({ kind: 'mark', full: m[0], inner: m[1] })
    last = m.index + m[0].length
  }
  if (last === 0) return [{ kind: 'text', text }]
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) })
  return out
}

export type EqSpan = { start: number; end: number; inner: string }

function skipQuotedParen(src: string, open: number): number {
  let i = open + 1
  let depth = 1
  let quote = ''
  while (i < src.length) {
    const c = src[i]!
    if (c === '\\') {
      i += 2
      continue
    }
    if (quote) {
      if (c === quote) quote = ''
      i++
      continue
    }
    if ((c === '"' || c === "'") && i > open + 1 && /\s/.test(src[i - 1]!)) {
      quote = c
      i++
      continue
    }
    if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return -1
}

function skipBracket(src: string, open: number): number {
  let i = open + 1
  let depth = 1
  while (i < src.length) {
    const c = src[i]!
    if (c === '\\') {
      i += 2
      continue
    }
    if (c === '`') {
      let n = 0
      while (src[i + n] === '`') n++
      let j = i + n
      let close = -1
      while (j < src.length) {
        if (src[j] === '`') {
          let k = 0
          while (src[j + k] === '`') k++
          if (k === n) {
            close = j
            break
          }
          j += k
        } else j++
      }
      i = close < 0 ? i + n : close + n
      continue
    }
    if (c === '[') depth++
    else if (c === ']') {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return -1
}

/**
 * 扫出源码里**真正属于可见文本**的 `==…==` 区间（块内 UTF-16）。
 * 跳过：反斜杠转义、行内代码跨度、原始 HTML 标签/注释、链接目标、图片 alt、引用定义后缀。
 * 与旧 `src.indexOf(p.full)` 不同：前面行内代码/URL/属性里先出现同名 `==x==` 不会被错配；
 * 源码里是 `\=\=x\=\=` / `&equals;` 时没有区间 → 保持字面（不再被吞成高亮）。
 */
export function scanEqSpans(src: string): EqSpan[] {
  const spans: EqSpan[] = []
  let i = 0
  const n = src.length
  while (i < n) {
    const ch = src[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') {
      let run = 0
      while (src[i + run] === '`') run++
      let j = i + run
      let close = -1
      while (j < n) {
        if (src[j] === '`') {
          let k = 0
          while (src[j + k] === '`') k++
          if (k === run) {
            close = j
            break
          }
          j += k
        } else j++
      }
      i = close < 0 ? i + run : close + run
      continue
    }
    if (ch === '<') {
      if (src.startsWith('<!--', i)) {
        const e = src.indexOf('-->', i + 4)
        i = e < 0 ? i + 1 : e + 3
        continue
      }
      // HTML 标签 / 自动链接：尖括号整段跳过（标签内引号 > 不提前结束）
      let k = i + 1
      let quote = ''
      while (k < n) {
        const c = src[k]!
        if (quote) {
          if (c === quote) quote = ''
        } else if ((c === '"' || c === "'") && k > i + 1 && /\s/.test(src[k - 1]!)) {
          quote = c
        } else if (c === '>') {
          k++
          break
        } else if (c === '<' || c === '\n') break
        k++
      }
      if (k > i + 1 && src[k - 1] === '>') {
        i = k
        continue
      }
      i++
      continue
    }
    if (ch === '!' && src[i + 1] === '[') {
      const close = skipBracket(src, i + 1)
      if (close > 0) {
        let end = close
        if (src[end] === '(') {
          const pc = skipQuotedParen(src, end)
          if (pc > 0) end = pc
        } else if (src[end] === '[') {
          const rc = skipBracket(src, end)
          if (rc > 0) end = rc
        }
        i = end
        continue
      }
      i++
      continue
    }
    if (ch === ']' && src[i + 1] === '(') {
      const pc = skipQuotedParen(src, i + 1)
      if (pc > 0) {
        i = pc
        continue
      }
      i++
      continue
    }
    if (ch === ']' && src[i + 1] === '[') {
      const rc = skipBracket(src, i + 1)
      if (rc > 0) {
        i = rc
        continue
      }
      i++
      continue
    }
    if (ch === '=' && src[i + 1] === '=') {
      const c = i + 2
      if (c < n && src[c] !== '=' && src[c] !== '\n') {
        let j = c
        let close = -1
        while (j < n) {
          if (src[j] === '\n') break
          if (src[j] === '=' && src[j + 1] === '=') {
            close = j
            break
          }
          j++
        }
        if (close > c) {
          const rawInner = src.slice(c, close)
          // DOM 文本节点里的高亮不跨内联元素/格式（Rust 不渲染 ==，节点按元素切开）；
          // 带未转义 Markdown 语法的区间不作为可折叠区间，避免挡住后面真正的高亮。
          const plainRaw = rawInner.replace(/\\[\s\S]/g, '')
          if (!/[<>`*_~\[\]]/.test(plainRaw)) {
            const inner = projectVisible(rawInner).text
            if (inner && !inner.includes('\n')) {
              spans.push({ start: i, end: close + 2, inner })
              i = close + 2
              continue
            }
          }
        }
      }
      i++
      continue
    }
    i++
  }
  return spans
}

type Range = { s: number; e: number }

function dataSrcRange(el: Element | null, root: HTMLElement): Range {
  let cur: Element | null = el
  while (cur) {
    const v = cur.getAttribute('data-src')
    if (v) {
      const k = v.indexOf(':')
      if (k > 0) {
        const s = Number(v.slice(0, k))
        const e = Number(v.slice(k + 1))
        if (Number.isFinite(s) && Number.isFinite(e)) return { s, e }
      }
    }
    if (cur === root) break
    cur = cur.parentElement
  }
  return { s: 0, e: Number.MAX_SAFE_INTEGER }
}

/** 在已渲染的块里收起 `==`。`data-src` 覆盖整段标记（含实体/转义写法），光标映射不用改源码。 */
export function foldEqIn(root: HTMLElement, src: string): void {
  const spans = scanEqSpans(src)
  if (!spans.length) return
  const nodes: Text[] = []
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let n: Node | null
  while ((n = w.nextNode())) nodes.push(n as Text)
  let si = 0
  const skip = 'code, pre, mark, .katex, .md-math, .md-math-display, .md-mark, .md-fm, .md-mermaid, svg, script, style, [data-math-style]'
  for (const node of nodes) {
    const parent = node.parentElement
    if (!parent || parent.closest(skip)) continue
    const range = dataSrcRange(parent, root)
    while (si < spans.length && spans[si]!.start < range.s) si++
    if (si >= spans.length || spans[si]!.start >= range.e) continue
    const data = node.data
    const pieces: (string | HTMLElement)[] = []
    let last = 0
    let changed = false
    while (si < spans.length && spans[si]!.start < range.e) {
      const sp = spans[si]!
      if (sp.end > range.e) {
        si++
        continue
      }
      // DOM 节点里高亮仍以字面 `==inner==` 存在（实体解码后的可见 inner）；按字面找，不误伤同名正文。
      const full = `==${sp.inner}==`
      const at = data.indexOf(full, last)
      if (at < 0) break
      if (at > last) pieces.push(data.slice(last, at))
      const mark = document.createElement('mark')
      mark.setAttribute('data-src', `${sp.start}:${sp.end}`)
      mark.textContent = sp.inner
      pieces.push(mark)
      last = at + full.length
      changed = true
      si++
    }
    if (!changed) continue
    if (last < data.length) pieces.push(data.slice(last))
    const frag = document.createDocumentFragment()
    for (const p of pieces) {
      if (typeof p === 'string') {
        if (p) frag.append(document.createTextNode(p))
      } else frag.append(p)
    }
    node.replaceWith(frag)
  }
}
