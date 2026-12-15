/**
 * DOM ↔ 源码偏移的双向映射。
 *
 * 渲染层由 Rust 产出，每个元素带 `data-src="<块内 UTF-16 起>:<块内 UTF-16 止>"`。
 * DOM 文本 = 源码文本**去掉 markdown 标记**后的结果（`**`、`*`、`` ` ``、`[]()`…），
 * 所以两者不能直接换算，得先"对齐"。
 *
 * 对齐算法：双指针贪心——对得上就前进，对不上就跳过源码里的一个字符
 * （那一定是标记）。跳过超过 64 个字符就放弃（返回 null），不做无意义的硬猜。
 *
 * 实测口径：纯文本、中英文混排、代码块、表格都精确命中；
 * HTML 实体（`&amp;`）与转义（`\*`）只在实体/转义**内部**有偏差，
 * 实体外的位置仍然精确（见架构文档 16.3 节）。
 */

/** DOM 里的一个位置：文本节点 + 节点内偏移。 */
export type DomPos = { node: Text; off: number }

/** 元素上的 `data-src` 区间（块内 UTF-16）。 */
export function srcRange(el: Element): { s: number; e: number } | null {
  const v = el.getAttribute('data-src')
  if (!v) return null
  const i = v.indexOf(':')
  if (i < 0) return null
  const s = Number(v.slice(0, i))
  const e = Number(v.slice(i + 1))
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null
  return { s, e }
}

/**
 * 源码文本 ↔ DOM 文本的对齐表。
 *
 * `map[d]` = DOM 偏移 `d` 对应的源码偏移。DOM 偏移 `d` 表示"第 d 个字符之前"，
 * 所以 `map` 是非递减的。
 */
export function align(src: string, dom: string): Int32Array | null {
  const map = new Int32Array(dom.length + 1)
  let s = 0
  let d = 0
  let skipped = 0
  let matched = false
  while (d < dom.length && s < src.length) {
    if (src[s] === dom[d]) {
      map[d] = s
      s++
      d++
      skipped = 0
      matched = true
    } else {
      s++ // 源码里多出来的那个字符 = markdown 标记
      skipped++
      if (skipped > 64) return null
    }
  }
  if (!matched) {
    // DOM 文本跟源码**一个字都对不上** → 这是**合成文本**（脚注编号 "1"、任务列表
    // 的 "[x]" 之类），源码里没有它 → 整段指到源码区间的**起点**（标记是原子的）。
    //
    // 不这么做的后果（实测）：脚注引用 `[^alpha]`（8:16）的 DOM 文本是 "1"，
    // 对不上 → 映射落到区间末尾 16 → 往返不幂等（光标在 8 和 16 之间漂），
    // 点脚注编号后光标落错位置，编辑就会改错地方。
    return map
  }
  while (d <= dom.length) {
    map[d] = s
    d++
  }
  return map
}

/**
 * 元素里"可见"的文本节点：**去掉纯空白的那几个**。
 *
 * 为什么必须去：comrak 输出的 HTML 在块级标签之间带换行
 * （`<blockquote>\n<p>…</p>\n</blockquote>`），浏览器把它们解析成空白文本节点，
 * 这些节点在源码里**没有对应**，留着会污染 textContent，
 * 让引用块 / 列表 / 代码块整体错位（实测偏移能差 22 个字符）。
 */
function visibleTextNodes(el: Element): Text[] {
  const out: Text[] = []
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  while (w.nextNode()) {
    const t = w.currentNode as Text
    if (t.data.trim() !== '') out.push(t)
  }
  return out
}

/** 元素里"可见"的文本（= 可见文本节点拼起来）。 */
function visibleText(el: Element): string {
  return visibleTextNodes(el)
    .map((t) => t.data)
    .join('')
}

/** DOM 偏移 → （文本节点，节点内偏移）。 */
function domOffsetToNode(el: Element, domOff: number): DomPos | null {
  const nodes = visibleTextNodes(el)
  let acc = 0
  for (const t of nodes) {
    if (domOff <= acc + t.data.length) return { node: t, off: domOff - acc }
    acc += t.data.length
  }
  const last = nodes[nodes.length - 1]
  return last ? { node: last, off: last.data.length } : null
}

/** （节点，节点内偏移）→ DOM 偏移。 */
function nodeToDomOffset(el: Element, node: Node, off: number): number {
  if (node.nodeType === Node.ELEMENT_NODE) {
    // 元素节点：off 是子节点序号 → 累加前面子节点的文本长度
    let acc = 0
    for (let i = 0; i < off && i < node.childNodes.length; i++) {
      acc += node.childNodes[i].textContent?.length ?? 0
    }
    return acc
  }
  let acc = 0
  for (const t of visibleTextNodes(el)) {
    if (t === node) return acc + off
    acc += t.data.length
  }
  return acc
}

/** 包含该源码偏移的**最深**元素（带 `data-src`）。 */
export function deepestSrcEl(root: HTMLElement, offset: number): Element | null {
  let best: Element | null = null
  let bestLen = Infinity
  const all = [root, ...Array.from(root.querySelectorAll('[data-src]'))]
  for (const el of all) {
    const r = srcRange(el)
    if (!r) continue
    if (offset < r.s || offset > r.e) continue
    const len = r.e - r.s
    if (len < bestLen) {
      best = el
      bestLen = len
    }
  }
  return best
}

/** @deprecated 内部旧名 */
function deepest(root: HTMLElement, offset: number): Element | null {
  return deepestSrcEl(root, offset)
}

/** 行内可展开源码标记的标签（Inkora：光标进入时显示 `**` / `*` / `` ` ``）。 */
export function isInlineMarkEl(el: Element): boolean {
  return /^(STRONG|B|EM|I|CODE|DEL|S|A|MARK)$/i.test(el.tagName)
}

/** 源码偏移（块内 UTF-16）→ DOM 位置。 */
export function sourceToDom(
  root: HTMLElement,
  src: string,
  offset: number,
): DomPos | null {
  const el = deepest(root, offset)
  if (!el) return null
  const r = srcRange(el)
  if (!r) return null
  const map = align(src.slice(r.s, r.e), visibleText(el))
  if (!map) return null
  // 对齐表是**元素局部**的，偏移要先减去元素起点。
  const local = offset - r.s
  // 合成文本（脚注编号 "1" 之类）：源码里没有对应字符 → `align` 返回一张**平的**表
  // （所有值相同）→ 整段指到标记**起点**，d 取 0。
  // 不能走下面的二分：二分取的是"最大的 d 使 map[d] <= local"，
  // 对平表会取到表尾 → 光标落到标记**后面**（与 `align` 的注释相矛盾）。
  let ans = 0
  if (map[map.length - 1] !== map[0]) {
    let lo = 0
    let hi = map.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (map[mid] <= local) {
        ans = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
  }
  return domOffsetToNode(el, ans)
}

/** DOM 位置 → 源码偏移（块内 UTF-16）。 */
export function domToSource(
  root: HTMLElement,
  src: string,
  node: Node,
  off: number,
): number | null {
  let el: Element | null =
    node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
  while (el && root.contains(el)) {
    const r = srcRange(el)
    if (r) {
      const map = align(src.slice(r.s, r.e), visibleText(el))
      if (!map) return null
      const domOff = nodeToDomOffset(el, node, off)
      return r.s + map[Math.min(domOff, map.length - 1)]
    }
    if (el === root) break
    el = el.parentElement
  }
  return null
}

/** 屏幕坐标 → 源码偏移。 */
export function pointToSource(
  root: HTMLElement,
  src: string,
  x: number,
  y: number,
): number | null {
  let node: Node | null = null
  let off = 0
  const d = document as unknown as {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
    caretRangeFromPoint?: (x: number, y: number) => Range | null
  }
  if (typeof d.caretPositionFromPoint === 'function') {
    const cp = d.caretPositionFromPoint(x, y)
    if (cp) {
      node = cp.offsetNode
      off = cp.offset
    }
  }
  if (!node && typeof d.caretRangeFromPoint === 'function') {
    const cr = d.caretRangeFromPoint(x, y)
    if (cr) {
      node = cr.startContainer
      off = cr.startOffset
    }
  }
  if (!node) return null
  return domToSource(root, src, node, off)
}

/** 源码区间在屏幕上的矩形（跨块选择的高亮用）。 */
export function sourceRangeRects(
  root: HTMLElement,
  src: string,
  start: number,
  end: number,
): DOMRect[] {
  if (end < start) [start, end] = [end, start]
  const a = sourceToDom(root, src, start)
  const b = sourceToDom(root, src, end)
  if (!a || !b) return []
  const range = document.createRange()
  try {
    range.setStart(a.node, a.off)
    range.setEnd(b.node, b.off)
  } catch {
    return []
  }
  return [...range.getClientRects()]
}

/** 可复用的零宽探针（插进 DOM 测光标，比 WebKit 折叠 Range 准）。 */
const caretProbe = document.createElement('span')
caretProbe.textContent = '\u200b'
caretProbe.setAttribute('data-md-caret-probe', '1')
caretProbe.style.cssText =
  'display:inline;padding:0;margin:0;border:0;outline:0;position:relative;line-height:inherit;font:inherit;'

/**
 * 源码偏移处的光标屏幕矩形。
 * @param allowMutate 允许短暂插入零宽探针（组字期必须 false，以免抖候选窗）。
 */
export function caretRect(
  root: HTMLElement,
  src: string,
  offset: number,
  allowMutate = true,
): DOMRect | null {
  const pos = sourceToDom(root, src, offset)
  if (!pos) return null

  const fromPrevChar = (): DOMRect | null => {
    if (pos.node.nodeType !== Node.TEXT_NODE || pos.off <= 0) return null
    const data = pos.node.data
    const off = Math.min(pos.off, data.length)
    let start = off - 1
    if (start > 0) {
      const c = data.charCodeAt(start)
      if (c >= 0xdc00 && c <= 0xdfff) start -= 1
    }
    const probe = document.createRange()
    try {
      probe.setStart(pos.node, start)
      probe.setEnd(pos.node, off)
      const pr = probe.getBoundingClientRect()
      if (pr.height > 0 || pr.width > 0) {
        return new DOMRect(pr.right, pr.top, 0, pr.height || 16)
      }
    } catch {
      return null
    }
    return null
  }

  const fromZwsp = (): DOMRect | null => {
    if (!allowMutate || pos.node.nodeType !== Node.TEXT_NODE) return null
    const text = pos.node
    const parent = text.parentNode
    if (!parent) return null
    const off = Math.max(0, Math.min(pos.off, text.data.length))
    let split = false
    try {
      if (off === 0) parent.insertBefore(caretProbe, text)
      else if (off >= text.data.length) parent.insertBefore(caretProbe, text.nextSibling)
      else {
        const after = text.splitText(off)
        parent.insertBefore(caretProbe, after)
        split = true
      }
      const pr = caretProbe.getBoundingClientRect()
      if (pr.height > 0 || pr.width >= 0) {
        return new DOMRect(pr.left, pr.top, 0, pr.height || 16)
      }
    } catch {
      return null
    } finally {
      if (caretProbe.parentNode) caretProbe.parentNode.removeChild(caretProbe)
      if (split && text.parentNode) text.parentNode.normalize()
    }
    return null
  }

  // 节点末尾：前一字右缘免改 DOM；探针只在前一字不可用时用。
  const endOfNode =
    pos.node.nodeType === Node.TEXT_NODE &&
    pos.off >= pos.node.data.length &&
    pos.off > 0

  if (endOfNode) {
    const prev = fromPrevChar()
    if (prev) return prev
    const zw = fromZwsp()
    if (zw) return zw
  }

  const range = document.createRange()
  try {
    range.setStart(pos.node, pos.off)
    range.collapse(true)
  } catch {
    return null
  }
  let rect = range.getBoundingClientRect()
  if (!rect || rect.height === 0) {
    const rs = range.getClientRects()
    if (rs.length) rect = rs[0]
  }
  // WebKit 折叠 Range 带着字宽 → 叠在字形上：先前一字，再探针。
  if (rect && rect.width > 0.5) {
    const prev = fromPrevChar()
    if (prev) return prev
    const zw = fromZwsp()
    if (zw) return zw
    const atStart = pos.node.nodeType === Node.TEXT_NODE && pos.off === 0
    return new DOMRect(atStart ? rect.left : rect.right, rect.top, 0, rect.height)
  }
  return rect
}
