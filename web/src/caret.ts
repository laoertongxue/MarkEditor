import { alignSource, projectVisible, sourceOffsetToDomExact } from './caret-project.ts'
import { revealProjection } from './inline-reveal.ts'

/**
 * DOM ↔ 源码偏移的双向映射。
 *
 * 渲染层由 Rust 产出，每个元素带 `data-src="<块内 UTF-16 起>:<块内 UTF-16 止>"`。
 * DOM 文本 = 源码文本**去掉 markdown 标记**后的结果（`**`、`*`、`` ` ``、`[]()`…），
 * 所以两者不能直接换算，得先"对齐"。
 *
 * 对齐算法：优先用 caret-project 的「源码 → 可见文本 + 源码区间」投影做精确对齐
 * （处理 HTML 实体、反斜杠转义、长 URL/图片语法、行内 HTML 标签、代码跨度等）；
 * 投影与 DOM 文本不一致（脚注合成编号、KaTeX、列表标记等）时回退到双指针贪心。
 * 贪心兜底不再按 64 字符直接放弃，避免长语法再次让整段映射为 null。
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
  return alignSource(src, dom)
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
  // 行内展开态：DOM 里全是源码标记/解码文字/内层元素，空白也是展开文本的一部分
  // （如 `a *b* *c* d` 的独立空格节点），不能再按“纯空白节点丢弃”（那是给块级标签之间 comrak 排版换行用的）。
  const revealed = el.closest('.md-inline-reveal') !== null
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  while (w.nextNode()) {
    const t = w.currentNode as Text
    if (revealed || t.data.trim() !== '') out.push(t)
  }
  return out
}

/** 展开态元素用 `revealProjection`（源码标记原样 + 实体/转义解码后的 DOM 文本）；收起态用 `projectVisible`。 */
function projectionFor(el: Element, slice: string) {
  if (slice.length > 16384) return null
  return el.closest('.md-inline-reveal') !== null ? revealProjection(slice) : projectVisible(slice)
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
  for (let i = 0; i < nodes.length; i++) {
    const t = nodes[i]!
    const end = acc + t.data.length
    // 边界归属后一个文本节点：`\`code\`尾` 光标在 4（代码后、尾前）应归“尾”所在父级，
    // 否则行内元素边界处代理字体/预编辑被前一个 strong/code 带走（F7）。
    // 末节点末尾仍归末节点。
    if (domOff < end || (i === nodes.length - 1 && domOff === end)) return { node: t, off: domOff - acc }
    acc = end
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
  // 边界归属（F7）：偏移恰等于前一个行内元素/代码的 data-src 尾 `e` 时，若还有元素**严格包含**该偏移
  //（父块或后一个行内元素，s <= offset < e），归属后者——否则 `\`code\`尾` 的 4 会落回 code 末尾，
  // 代理字体/预编辑/光标取等宽 14.19px，`**粗**尾` 取到 bold 700，内层 `*斜体*` 后取到 italic。
  // 没有任何严格包含者时（行内元素恰在块尾），仍允许端点 e 归该元素（M3.3 自测/末字光标）。
  let strictBest: Element | null = null
  let strictLen = Infinity
  let boundBest: Element | null = null
  let boundLen = Infinity
  const all = [root, ...Array.from(root.querySelectorAll('[data-src]'))]
  for (const el of all) {
    const r = srcRange(el)
    if (!r) continue
    if (offset < r.s || offset > r.e) continue
    // <br>/<input> 没有可见文本且不带自己的坐标语义：让偏移落到父级行盒对齐。
    // 其余空元素（空标题/空 li/空引用/纯图/空链接）必须参与：否则纯图块落在 p 上映射 null，
    // 多列表项时空 li 被跳过、光标全画到第一个 li 行。
    if (el !== root && (el.textContent ?? '').trim() === '' && /^(BR|INPUT)$/i.test(el.tagName)) continue
    const len = r.e - r.s
    if (offset < r.e) {
      // 等长区间（p 与唯一行内 a、ul 与唯一空 li、p 与纯图）取更深的那个：
      // [链接](url) 整块只有链接时 p/a 都是 0:L，不取 a 就永远不展开；ul/li 同长不取 li 字体就错。
      if (len < strictLen || (len === strictLen && strictBest && strictBest !== el && strictBest.contains(el))) {
        strictBest = el
        strictLen = len
      }
    } else if (offset === r.e) {
      if (len < boundLen || (len === boundLen && boundBest && boundBest !== el && boundBest.contains(el))) {
        boundBest = el
        boundLen = len
      }
    }
  }
  return strictBest ?? boundBest
}

/** 没有可见文本的块/原子（空代码块、空标题/列表项、纯图段落）兜底定位元素：含该偏移的最深 [data-src]。 */
export function fallbackCaretElement(root: HTMLElement, offset: number): Element | null {
  let best: Element | null = null
  let bestLen = Infinity
  for (const el of [root, ...Array.from(root.querySelectorAll('[data-src]'))]) {
    const r = srcRange(el)
    if (!r || offset < r.s || offset > r.e) continue
    const len = r.e - r.s
    // 同区间取更深：空 li 与 ul 同长时选 li（li 字体/行盒/勾选框缩进）；纯图 p/img 同长时选 img。
    if (len < bestLen || (len === bestLen && best && best !== el && best.contains(el))) {
      best = el
      bestLen = len
    }
  }
  return best
}

/** 图片/复选框/HR 等原子节点：光标在其前后时用元素左右缘定位，不能退到父块左上角。 */
function atomCaretRect(root: HTMLElement, offset: number): DOMRect | null {
  let best: { el: Element; r: DOMRect; s: number; e: number; dist: number; len: number } | null = null
  for (const el of Array.from(root.querySelectorAll('img, svg, hr, input'))) {
    const rr = srcRange(el)
    if (!rr) continue
    const box = el.getBoundingClientRect()
    if (!(box.width > 0 || box.height > 0)) continue
    const dist = offset < rr.s ? rr.s - offset : offset > rr.e ? offset - rr.e : 0
    const len = rr.e - rr.s
    if (!best || dist < best.dist || (dist === best.dist && len < best.len)) {
      best = { el, r: box, s: rr.s, e: rr.e, dist, len }
    }
  }
  if (!best) return null
  const mid = (best.s + best.e) / 2
  const x = offset <= best.s ? best.r.left : offset >= best.e ? best.r.right : offset < mid ? best.r.left : best.r.right
  return new DOMRect(x, best.r.top, 0, Math.max(12, best.r.height))
}

function fallbackCaretRect(root: HTMLElement, offset: number): DOMRect | null {
  // 原子元素优先：纯图段落 offset 0 → 图左缘，offset=len → 图右缘；链接内图片同理。
  const atom = atomCaretRect(root, offset)
  if (atom) return atom
  let el = fallbackCaretElement(root, offset)
  while (el) {
    const r = el.getBoundingClientRect()
    if (r.width > 0 || r.height > 0) {
      const cs = getComputedStyle(el)
      const padL = parseFloat(cs.paddingLeft) || 0
      const padT = parseFloat(cs.paddingTop) || 0
      const lh = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 15) * 1.5
      // 空 h1/空 li/空引用 rect 高度可能是 0：仍用真实 rect 的左边/上边 + 行高，y 取 rect.top。
      const x = r.left + Math.min(padL, Math.max(0, r.width - 1))
      const y = r.top + Math.min(padT, Math.max(0, r.height - 1))
      const h = Math.max(12, Math.max(lh, r.height))
      return new DOMRect(x, y, 0, h)
    }
    el = el.parentElement
  }
  return null
}

/** @deprecated 内部旧名 */
function deepest(root: HTMLElement, offset: number): Element | null {
  return deepestSrcEl(root, offset)
}

/** 行内可展开源码标记的标签（Inkora：光标进入时显示 `**` / `*` / `` ` ``）。 */
export function isInlineMarkEl(el: Element): boolean {
  return /^(STRONG|B|EM|I|CODE|DEL|S|A|MARK)$/i.test(el.tagName)
}

/** 空元素是否块级：块级空元素停在自身用几何兜底；内联/原子元素可继续向上找有文字的块。 */
function isBlockLevelEl(el: Element): boolean {
  return /^(P|DIV|LI|UL|OL|H[1-6]|BLOCKQUOTE|PRE|TD|TH|TR|TABLE|THEAD|TBODY|HR|SECTION|ARTICLE|FIGURE|FIGCAPTION|DL|DT|DD)$/i.test(el.tagName)
}

/** 源码偏移（块内 UTF-16）→ DOM 位置。 */
export function sourceToDom(
  root: HTMLElement,
  src: string,
  offset: number,
): DomPos | null {
  let el: Element | null = deepest(root, offset)
  let targetOff = offset
  if (!el) {
    // 偏移落在所有 data-src 区间之外（块源尾部换行 / 占位 ZWSP / mo-cols 注释区）：
    // 选距离最近且最深的区间并把偏移夹进其末端——撤销后 caretRaw=块源长度（含尾部换行）时
    // 若直接 null，drawCaret 会永久隐藏光标（真机复现）。
    let best: Element | null = null
    let bestScore = Infinity
    let bestLen = Infinity
    for (const cand of [root, ...Array.from(root.querySelectorAll('[data-src]'))]) {
      const rr = srcRange(cand)
      if (!rr) continue
      const clamped = Math.max(rr.s, Math.min(offset, rr.e))
      const dist = Math.abs(clamped - offset)
      const len = rr.e - rr.s
      if (dist < bestScore || (dist === bestScore && (len < bestLen || (len === bestLen && best && best !== cand && best.contains(cand))))) {
        best = cand
        bestScore = dist
        bestLen = len
        targetOff = clamped
      }
    }
    if (!best) return null
    el = best
  }
  while (el) {
    const r = srcRange(el)
    if (r && targetOff >= r.s && targetOff <= r.e) {
      const elSlice = src.slice(r.s, r.e)
      const dom = visibleText(el)
      // 对齐表是**元素局部**的，偏移要先减去元素起点。
      const local = targetOff - r.s
      // 与 caret-project 同样跳过超长病态块（那里也用 16384 上限）；超长走贪心回退。
      const proj = projectionFor(el, elSlice)
      if (proj && proj.text === dom) {
        // 空 DOM：块级空元素（空标题/空 li/空引用/纯图段落/空代码块）没有文本位置 →
        // 不再爬回父级借用兄弟文字（多列表项会把光标画到上一项行尾），直接交给 caretRect 的几何兜底。
        // 原子/内联空元素（长段落里的图片、纯图链接、空链接）则继续向上爬到有可见文字的块，
        // 保持旧的逐偏移映射（长图/混合段落 sourceToDom 全偏移非 null）。
        if (dom === '' && elSlice.trim() !== '' && isBlockLevelEl(el)) return null
        // 精确投影：按 token 区间吸附（含语法间隙/实体/转义/代理对），不把偏移倒回上一个字之前。
        const pos = domOffsetToNode(el, sourceOffsetToDomExact(proj, local))
        if (pos) return pos
      } else {
        const map = align(elSlice, dom)
        if (map) {
          // 合成文本（脚注编号 "1" 之类）：`align` 返回一张**平的**表（所有值相同）→ 整段指到标记起点。
          let ans = 0
          if (map[map.length - 1] !== map[0]) {
            let lo = 0
            let hi = map.length - 1
            while (lo <= hi) {
              const mid = (lo + hi) >> 1
              if (map[mid]! <= local) {
                ans = mid
                lo = mid + 1
              } else {
                hi = mid - 1
              }
            }
          }
          const pos = domOffsetToNode(el, ans)
          if (pos) return pos
        }
      }
    }
    if (el === root) break
    el = el.parentElement
  }
  return null
}

/** 元素子节点边界两侧若有原子节点（img/svg/hr/input），返回对应的源码偏移（块内绝对偏移）。 */
function atomicBoundarySource(el: Element, off: number): number | null {
  const atomOf = (c: Node): { s: number; e: number } | null => {
    if (c.nodeType !== Node.ELEMENT_NODE) return null
    const e = c as Element
    if (/^(IMG|SVG|HR|INPUT)$/i.test(e.tagName)) return srcRange(e)
    if ((e.textContent ?? '').trim() === '') {
      const a = e.querySelector('img, svg, hr, input')
      if (a) return srcRange(a)
    }
    return null
  }
  let left: number | null = null
  let right: number | null = null
  for (let i = Math.min(off, el.childNodes.length) - 1; i >= 0; i--) {
    const c = el.childNodes[i]!
    const a = atomOf(c)
    if (a) {
      left = a.e
      break
    }
    if ((c.textContent ?? '').trim() !== '') return null
  }
  for (let i = Math.max(0, off); i < el.childNodes.length; i++) {
    const c = el.childNodes[i]!
    const a = atomOf(c)
    if (a) {
      right = a.s
      break
    }
    if ((c.textContent ?? '').trim() !== '') return null
  }
  if (left == null && right == null) return null
  return left != null ? left : right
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
      const slice = src.slice(r.s, r.e)
      const dom = visibleText(el)
      // 纯图/图片链接：点击落在没有文字的 p/a 子节点边界时，用相邻 img 的 data-src 判断在图片前还是后。
      if (el === node && node.nodeType === Node.ELEMENT_NODE) {
        const ab = atomicBoundarySource(el, off)
        if (ab != null) return Math.max(r.s, Math.min(ab, r.e))
      }
      // 空块（空标题/空 li/空引用/空任务/空代码块）：DOM 没有可见文本，点击/元素边界一律落到块尾，
      // 之后 activateBlock 的 clampCaretOffset 再夹进可见内容（空代码模板→闭围栏前）。
      if (dom === '' && (el.textContent ?? '').trim() === '' && !el.querySelector('img, svg, hr')) return r.e
      const proj = projectionFor(el, slice)
      const domOff = Math.max(0, Math.min(nodeToDomOffset(el, node, off), dom.length))
      if (proj && proj.text === dom) {
        // 原始 HTML 块/实体/属性：按投影精确反查，避免 align 贪心在标签/属性字符里错配。
        if (domOff >= dom.length) return r.e
        return r.s + proj.starts[domOff]!
      }
      const map = align(slice, dom)
      if (map) {
        return r.s + map[Math.min(domOff, map.length - 1)]!
      }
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
  if (!a || !b) {
    // 纯图/空块没有文本节点，建不了 Range：用两端几何兜底（纯图整块选区 → 图宽矩形；空块 1px）。
    const ra = a ? null : fallbackCaretRect(root, start)
    const rb = b ? null : fallbackCaretRect(root, end)
    if (ra && rb && rb.left >= ra.left && ra.height > 0) {
      return [new DOMRect(ra.left, Math.min(ra.top, rb.top), Math.max(1, rb.left - ra.left), Math.max(ra.height, rb.height))]
    }
    return []
  }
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
  if (!pos) return fallbackCaretRect(root, offset)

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
  return rect ?? fallbackCaretRect(root, offset)
}
