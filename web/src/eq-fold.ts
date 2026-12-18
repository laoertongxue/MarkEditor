/** 把文本里的 `==高亮==` 拆开。标记本身不进可见字。 */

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

/** 在已渲染的块里收起 `==`。`data-src` 覆盖整段标记，光标映射不用改源码。 */
export function foldEqIn(root: HTMLElement, src: string): void {
  const nodes: Text[] = []
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let n: Node | null
  while ((n = w.nextNode())) nodes.push(n as Text)
  let from = 0
  for (const node of nodes) {
    const parent = node.parentElement
    if (!parent || parent.closest('code, pre, mark, .katex, .md-math, .md-mark, .md-fm')) continue
    const pieces = splitEq(node.data)
    if (pieces.every((p) => p.kind === 'text')) continue
    const frag = document.createDocumentFragment()
    let placed = false
    for (const p of pieces) {
      if (p.kind === 'text') {
        if (p.text) frag.append(document.createTextNode(p.text))
        continue
      }
      const at = src.indexOf(p.full, from)
      const mark = document.createElement('mark')
      // 导出舞台不一定有逐块源码：找不到偏移时仍收起 `==`，只是不带 data-src（编辑态/取到源码时照旧带）。
      if (at >= 0) {
        from = at + p.full.length
        mark.setAttribute('data-src', `${at}:${at + p.full.length}`)
      }
      mark.textContent = p.inner
      frag.append(mark)
      placed = true
    }
    if (placed) node.replaceWith(frag)
  }
}
