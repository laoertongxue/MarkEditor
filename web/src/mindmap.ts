/**
 * 思维导图：按标题大纲画成可缩放的树图（最小实现）。
 */

export type MindNode = { level: number; text: string; block: number }

export type MindmapView = {
  el: HTMLElement
  open: (nodes: MindNode[], onJump: (block: number) => void) => void
  close: () => void
  get visible(): boolean
}

export function createMindmapView(): MindmapView {
  const el = document.createElement('div')
  el.id = 'mindmap-view'
  el.hidden = true
  el.innerHTML = `
    <header class="mode-view-bar">
      <strong>思维导图</strong>
      <span class="mode-view-hint">按标题层级 · Esc 退出 · ⌥⌘M · 点击节点跳转</span>
      <button type="button" class="mode-view-close" data-close>关闭</button>
    </header>
    <div class="mindmap-canvas" tabindex="0"></div>
  `
  document.body.appendChild(el)
  const canvas = el.querySelector<HTMLElement>('.mindmap-canvas')!
  let onJump: ((block: number) => void) | null = null

  el.querySelector('[data-close]')?.addEventListener('click', () => {
    el.hidden = true
  })

  return {
    el,
    open(nodes, jump) {
      onJump = jump
      el.hidden = false
      paint(canvas, nodes, (b) => onJump?.(b))
      canvas.focus()
    },
    close() {
      el.hidden = true
      onJump = null
    },
    get visible() {
      return !el.hidden
    },
  }
}

type Place = { x: number; y: number; w: number; n: MindNode; parent: number }

function paint(
  host: HTMLElement,
  nodes: MindNode[],
  onJump: (block: number) => void,
): void {
  host.innerHTML = ''
  if (nodes.length === 0) {
    host.innerHTML = '<p class="mode-view-empty">本文档没有标题。加上 # 标题后再打开导图。</p>'
    return
  }
  const minLevel = Math.min(...nodes.map((n) => n.level))
  const rowH = 48
  const colW = 200
  const boxW = 172
  const parents: number[] = []
  const leafWeight: number[] = new Array(nodes.length).fill(0)

  // 找每个节点的父节点（最近的更浅标题）。
  for (let i = 0; i < nodes.length; i++) {
    const d = nodes[i]!.level - minLevel
    let p = -1
    for (let j = i - 1; j >= 0; j--) {
      if (nodes[j]!.level - minLevel < d) {
        p = j
        break
      }
    }
    parents[i] = p
  }

  // 叶权重自底向上：无孩子为 1，否则为孩子权重和。
  for (let i = nodes.length - 1; i >= 0; i--) {
    let childSum = 0
    let hasChild = false
    for (let j = i + 1; j < nodes.length; j++) {
      if (parents[j] === i) {
        hasChild = true
        childSum += leafWeight[j] || 1
      }
      if ((nodes[j]!.level - minLevel) <= (nodes[i]!.level - minLevel)) break
    }
    leafWeight[i] = hasChild ? childSum : 1
  }

  // 按深度分配 y：同层按叶权重占位，父节点居中于子树。
  const placed: Place[] = nodes.map((n) => ({
    x: 0,
    y: 0,
    w: boxW,
    n,
    parent: -1,
  }))
  const cursorAtDepth = new Map<number, number>()

  function place(i: number, depth: number): void {
    const kids: number[] = []
    for (let j = i + 1; j < nodes.length; j++) {
      if (parents[j] === i) kids.push(j)
      if ((nodes[j]!.level - minLevel) <= depth) break
    }
    if (kids.length === 0) {
      const row = cursorAtDepth.get(depth) ?? 0
      cursorAtDepth.set(depth, row + 1)
      placed[i] = {
        x: 36 + depth * colW,
        y: 40 + row * rowH,
        w: boxW,
        n: nodes[i]!,
        parent: parents[i]!,
      }
      return
    }
    for (const k of kids) place(k, nodes[k]!.level - minLevel)
    const first = placed[kids[0]!]!
    const last = placed[kids[kids.length - 1]!]!
    placed[i] = {
      x: 36 + depth * colW,
      y: (first.y + last.y) / 2,
      w: boxW,
      n: nodes[i]!,
      parent: parents[i]!,
    }
  }

  // 森林：每个顶层根单独排。
  for (let i = 0; i < nodes.length; i++) {
    if (parents[i] === -1) place(i, nodes[i]!.level - minLevel)
  }

  // 同层可能因子树居中重叠：按深度再压一遍间距。
  const byDepth = new Map<number, number[]>()
  for (let i = 0; i < placed.length; i++) {
    const d = placed[i]!.n.level - minLevel
    const list = byDepth.get(d) ?? []
    list.push(i)
    byDepth.set(d, list)
  }
  for (const idxs of byDepth.values()) {
    idxs.sort((a, b) => placed[a]!.y - placed[b]!.y)
    for (let k = 1; k < idxs.length; k++) {
      const prev = placed[idxs[k - 1]!]!
      const cur = placed[idxs[k]!]!
      if (cur.y < prev.y + rowH) cur.y = prev.y + rowH
    }
  }

  const maxX = Math.max(...placed.map((p) => p.x)) + boxW + 48
  const maxY = Math.max(...placed.map((p) => p.y)) + 72
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', `0 0 ${maxX} ${maxY}`)
  svg.setAttribute('width', String(Math.max(maxX, host.clientWidth || 800)))
  svg.setAttribute('height', String(Math.max(maxY, 320)))

  for (const p of placed) {
    if (p.parent < 0) continue
    const parent = placed[p.parent]!
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    const x0 = parent.x + parent.w
    const y0 = parent.y + 16
    const x1 = p.x
    const y1 = p.y + 16
    const mx = (x0 + x1) / 2
    line.setAttribute('d', `M ${x0} ${y0} C ${mx} ${y0}, ${mx} ${y1}, ${x1} ${y1}`)
    line.setAttribute('class', 'mindmap-edge')
    svg.appendChild(line)
  }

  for (const p of placed) {
    const g = document.createElementNS('http://www.w3.org/2000/svg', 'g')
    g.setAttribute('class', 'mindmap-node')
    g.style.cursor = 'pointer'
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
    rect.setAttribute('x', String(p.x))
    rect.setAttribute('y', String(p.y))
    rect.setAttribute('rx', '10')
    rect.setAttribute('width', String(p.w))
    rect.setAttribute('height', '32')
    const label = document.createElementNS('http://www.w3.org/2000/svg', 'text')
    label.setAttribute('x', String(p.x + 12))
    label.setAttribute('y', String(p.y + 21))
    const t = p.n.text.length > 14 ? p.n.text.slice(0, 14) + '…' : p.n.text
    label.textContent = t
    g.appendChild(rect)
    g.appendChild(label)
    g.addEventListener('click', () => onJump(p.n.block))
    svg.appendChild(g)
  }
  host.appendChild(svg)
}
