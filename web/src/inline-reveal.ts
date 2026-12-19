/**
 * 行内标记展开（所见即所得）：光标进入 `**粗体 *斜体* 后**` / `[**粗体** 链接](url)` 等元素时，
 * 显示全部 Markdown 语法（`.md-mark` 弱化）并保留内层格式节点（em/strong/code/…）与实体解码。
 *
 * 旧实现只做 `raw.indexOf(visible)` 的连续字面切分：只要有嵌套元素或实体，整段退化成 raw 纯文本
 * （0 个 .md-mark、内层节点被抹掉、整段套外层样式）。这里复用 `projectVisible` 的源码→可见投影：
 * - 投影里可见的字符按解码后的文本显示（实体 ©、转义 *、行内代码内容…）；
 * - 投影跳过的源码区间（`**`、`*`、`` ` ``、`~~`、`[`/`](url)`、标签…）按原文显示为 `.md-mark`；
 * - 内层带 data-src 的行内格式元素保留原节点，递归按同样规则展开其子节点。
 *
 * `revealProjection` 还供 caret.ts 在展开态对齐 DOM：展开后元素可见文本 = 投影文本
 * （`[&copy; 链接](url)` → `[© 链接](url)`），偏移映射与收起态同一套精确算法，不因 `&copy;` 被解码而失配。
 */
import { projectVisible, type VisibleProjection } from './caret-project.ts'

type Entry = { ch: string; s: number; e: number; mark: boolean }

/** 展开态 DOM 文本的逐字符条目：mark=源码原样显示的语法，否则=投影里的可见字符。 */
function revealEntries(src: string): Entry[] {
  const p = projectVisible(src)
  const out: Entry[] = []
  let prevEnd = 0
  let u = 0
  const n = p.text.length
  while (u < n) {
    const s = p.starts[u]!
    const e = p.ends[u]!
    // 两个可见 token 之间的源码（markdown 标记/URL/标签）原样显示为 mark。
    for (let k = prevEnd; k < s; k++) out.push({ ch: src[k]!, s: k, e: k + 1, mark: true })
    let k = u + 1
    while (k < n && p.starts[k] === s && p.ends[k] === e) k++
    for (let j = u; j < k; j++) out.push({ ch: p.text[j]!, s, e, mark: false })
    if (e > prevEnd) prevEnd = e
    u = k
  }
  for (let k = prevEnd; k < src.length; k++) out.push({ ch: src[k]!, s: k, e: k + 1, mark: true })
  return out
}

/** 展开态的可见文本投影（与收起态 `projectVisible` 同形，供 caret.ts 精确对齐用）。 */
export function revealProjection(src: string): VisibleProjection {
  const es = revealEntries(src)
  return {
    text: es.map((x) => x.ch).join(''),
    starts: es.map((x) => x.s),
    ends: es.map((x) => x.e),
  }
}

export type RevealPlanNode =
  | { t: 'mark'; text: string }
  | { t: 'text'; text: string }
  | { t: 'el'; s: number; e: number; children: RevealPlanNode[] }

export type RevealSpan = { s: number; e: number }

function planRange(raw: string, es: Entry[], from: number, to: number, spans: RevealSpan[]): RevealPlanNode[] {
  // 只取完全落在 [from,to) 内的条目；边界若切进一个可见 token（内外层嵌套边界对不上），
  // 保守整段按 raw mark 显示（映射会退回贪心，但不会丢字/显示错乱）。
  const inside = es.filter((x) => x.s >= from && x.e <= to)
  // 覆盖校验：条目必须恰好铺满 [from,to)（实体/转义/硬换行一个可见 token 跨多个源码 unit，不能按字数比）。
  if (to > from) {
    if (!inside.length || inside[0]!.s !== from || inside[inside.length - 1]!.e !== to) {
      return [{ t: 'mark', text: raw.slice(from, to) }]
    }
  }

  // 内层元素里还有更深的内层元素：只把「直接子元素」作为 el 节点，嵌套的交给递归。
  const direct: RevealSpan[] = []
  for (const r of spans) {
    if (!(r.s >= from && r.e <= to && r.e > r.s)) continue
    let nested = false
    for (const o of spans) {
      if (o !== r && o.s <= r.s && o.e >= r.e && (o.s < r.s || o.e > r.e)) {
        nested = true
        break
      }
    }
    if (!nested) direct.push(r)
  }
  direct.sort((a, b) => a.s - b.s || a.e - b.e)
  const bounds = new Set<number>()
  for (const r of direct) {
    bounds.add(r.s)
    bounds.add(r.e)
  }

  type Atom = { t: 'mark' | 'text'; text: string; s: number; e: number }
  const atoms: Atom[] = []
  let i = 0
  while (i < inside.length) {
    const e0 = inside[i]!
    let j = i + 1
    let prevE = e0.e
    while (j < inside.length) {
      const c = inside[j]!
      if (c.mark !== e0.mark) break
      // 不跨内层元素边界合并（`[**粗体**` 的 `[` 与 `**` 是两个 mark，中间是 <strong> 的起点）。
      if (bounds.has(c.s) || bounds.has(prevE)) break
      if (c.mark && c.s !== prevE) break
      prevE = Math.max(prevE, c.e)
      j++
    }
    atoms.push({ t: e0.mark ? 'mark' : 'text', text: inside.slice(i, j).map((x) => x.ch).join(''), s: e0.s, e: inside[j - 1]!.e })
    i = j
  }

  // 只保留边界与 atom 对齐的内层元素；切进实体/可见 token 中间的异常区间不拆元素（raw 原样进 mark/text）。
  const atomStarts = new Set(atoms.map((a) => a.s))
  const atomEnds = new Set(atoms.map((a) => a.e))
  const aligned = direct.filter(
    (r) => (r.s === from || atomEnds.has(r.s)) && (r.e === to || atomStarts.has(r.e)),
  )
  const out: RevealPlanNode[] = []
  let ai = 0
  for (const r of aligned) {
    while (ai < atoms.length && atoms[ai]!.e <= r.s) {
      const a = atoms[ai]!
      out.push({ t: a.t, text: a.text })
      ai++
    }
    while (ai < atoms.length && atoms[ai]!.s < r.e) ai++
    const nested = spans.filter((o) => o !== r && o.s >= r.s && o.e <= r.e && (o.s > r.s || o.e < r.e))
    out.push({ t: 'el', s: r.s, e: r.e, children: planRange(raw, es, r.s, r.e, nested) })
  }
  while (ai < atoms.length) {
    const a = atoms[ai]!
    out.push({ t: a.t, text: a.text })
    ai++
  }
  return out
}

/**
 * 展开计划：`raw` 为元素源码区间，`inner` 为内层行内格式元素的源码区间（均相对 raw 起点）。
 * 返回按 DOM 顺序的 mark/text/el 树；`el` 的 s/e 是相对 raw 的区间，调用方按区间找回原 DOM 节点。
 */
export function planReveal(raw: string, inner: RevealSpan[] = []): RevealPlanNode[] {
  const spans = inner.filter((r) => r.s >= 0 && r.e <= raw.length && r.e > r.s)
  return planRange(raw, revealEntries(raw), 0, raw.length, spans)
}

/** 把计划里的文本/标记/内层元素拼成 DOM 子节点（内层元素保留原节点、只替换其子节点）。 */
export function materializeReveal(nodes: RevealPlanNode[], elMap: Map<string, Element> = new Map()): Node[] {
  const out: Node[] = []
  for (const n of nodes) {
    if (n.t === 'mark') {
      const m = document.createElement('span')
      m.className = 'md-mark'
      m.textContent = n.text
      out.push(m)
    } else if (n.t === 'text') {
      out.push(document.createTextNode(n.text))
    } else {
      const el = elMap.get(`${n.s}:${n.e}`)
      if (!el) {
        out.push(document.createTextNode(n.children.map((c) => (c.t === 'el' ? '' : c.text)).join('')))
        continue
      }
      el.replaceChildren(...materializeReveal(n.children, elMap))
      out.push(el)
    }
  }
  return out
}

/** 在元素上执行展开：保存原 innerHTML 由调用方负责；内层行内格式元素按 data-src 区间保留。 */
export function replaceWithReveal(el: HTMLElement, raw: string, innerEls: Element[], base = 0): void {
  const inner: RevealSpan[] = []
  const map = new Map<string, Element>()
  for (const c of innerEls) {
    const v = c.getAttribute('data-src')
    if (!v) continue
    const k = v.indexOf(':')
    if (k < 0) continue
    const s = Number(v.slice(0, k)) - base
    const e = Number(v.slice(k + 1)) - base
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e > raw.length || e <= s) continue
    inner.push({ s, e })
    map.set(`${s}:${e}`, c)
  }
  el.replaceChildren(...materializeReveal(planReveal(raw, inner), map))
}
