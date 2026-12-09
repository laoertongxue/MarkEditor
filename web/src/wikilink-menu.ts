/**
 * `[[` 双链补全：输入 [[ 后按笔记库标题过滤，选中插入 [[标题]]。
 */

export type WikiMatch = {
  /** `[[` 在源码中的起点 */
  start: number
  /** `[[` 之后、光标之前的查询串（不含 `|` 别名） */
  query: string
}

export type WikiNote = {
  path: string
  title: string
}

export type WikiItem = {
  title: string
  path: string
  hint?: string
}

/** 光标前是否构成未闭合的 `[[query`（同行、尚未写 `]]`）。 */
export function detectWikilink(src: string, caret: number): WikiMatch | null {
  if (caret < 2 || caret > src.length) return null
  let i = caret - 1
  while (i >= 1) {
    const ch = src[i]!
    if (ch === '\n') return null
    if (ch === ']' && src[i - 1] === ']') return null
    if (ch === '[' && src[i - 1] === '[') {
      const query = src.slice(i + 1, caret)
      if (query.includes('|') || query.includes('#') || query.includes(']')) return null
      if (/\n/.test(query)) return null
      return { start: i - 1, query }
    }
    i--
  }
  return null
}

export function filterWikiNotes(notes: WikiNote[], query: string, limit = 40): WikiItem[] {
  const q = query.trim().toLowerCase()
  const scored: { item: WikiItem; score: number }[] = []
  for (const n of notes) {
    const title = (n.title || pathStem(n.path)).trim()
    if (!title) continue
    const t = title.toLowerCase()
    const stem = pathStem(n.path).toLowerCase()
    let score = -1
    if (!q) score = 0
    else if (t === q || stem === q) score = 100
    else if (t.startsWith(q) || stem.startsWith(q)) score = 80
    else if (t.includes(q) || stem.includes(q)) score = 40
    if (score < 0) continue
    scored.push({
      item: {
        title,
        path: n.path,
        hint: pathLabel(n.path),
      },
      score,
    })
  }
  scored.sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title, 'zh'))
  return scored.slice(0, limit).map((s) => s.item)
}

function pathStem(path: string): string {
  const base = path.split(/[\\/]/).pop() || path
  return base.replace(/\.md$/i, '')
}

function pathLabel(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/')
  return parts.slice(-2).join('/')
}

export type WikilinkMenu = {
  el: HTMLElement
  open: boolean
  index: number
  match: WikiMatch | null
  items: WikiItem[]
  show: (anchor: { left: number; top: number; height: number }, match: WikiMatch, items: WikiItem[]) => void
  hide: () => void
  move: (delta: number) => void
  current: () => WikiItem | null
}

export function createWikilinkMenu(onPick: (item: WikiItem, match: WikiMatch) => void): WikilinkMenu {
  const el = document.createElement('div')
  el.id = 'wikilink-menu'
  el.className = 'slash-menu wikilink-menu'
  el.hidden = true
  el.setAttribute('role', 'listbox')
  el.setAttribute('aria-label', '插入双链')
  document.body.appendChild(el)

  const state: WikilinkMenu = {
    el,
    open: false,
    index: 0,
    match: null,
    items: [],
    show(anchor, match, items) {
      state.match = match
      state.items = items
      state.index = 0
      state.open = true
      el.hidden = false
      paint()
      const pad = 8
      const maxLeft = window.innerWidth - el.offsetWidth - pad
      const left = Math.max(pad, Math.min(anchor.left, maxLeft))
      let top = anchor.top + anchor.height + 6
      if (top + el.offsetHeight > window.innerHeight - pad) {
        top = Math.max(pad, anchor.top - el.offsetHeight - 6)
      }
      el.style.left = `${left}px`
      el.style.top = `${top}px`
    },
    hide() {
      state.open = false
      state.match = null
      state.items = []
      state.index = 0
      el.hidden = true
      el.innerHTML = ''
    },
    move(delta) {
      if (!state.open || state.items.length === 0) return
      const n = state.items.length
      state.index = (state.index + delta + n * 8) % n
      paint()
      el.querySelector<HTMLElement>('.on')?.scrollIntoView({ block: 'nearest' })
    },
    current() {
      return state.items[state.index] ?? null
    },
  }

  function paint(): void {
    el.innerHTML = ''
    if (state.items.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'slash-empty'
      empty.textContent = state.match?.query
        ? '无匹配笔记。回车将插入当前文字为双链。'
        : '输入标题过滤笔记，或直接回车插入。'
      el.appendChild(empty)
      return
    }
    state.items.forEach((item, i) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.role = 'option'
      btn.className = i === state.index ? 'on' : ''
      btn.setAttribute('aria-selected', i === state.index ? 'true' : 'false')
      const label = document.createElement('span')
      label.textContent = item.title
      btn.appendChild(label)
      if (item.hint) {
        const kbd = document.createElement('kbd')
        kbd.textContent = item.hint
        btn.appendChild(kbd)
      }
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        if (state.match) onPick(item, state.match)
      })
      btn.addEventListener('mouseenter', () => {
        state.index = i
        paint()
      })
      el.appendChild(btn)
    })
  }

  return state
}

/** 把未闭合的 `[[query` 换成完整 `[[title]]`。 */
export function wikiInsertText(title: string): string {
  const t = title.replace(/[\[\]]/g, '').trim() || '未命名'
  return `[[${t}]]`
}
