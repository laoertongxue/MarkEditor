/**
 * 斜杠菜单：行首（或空白后）输入 `/` 后弹出，复用段落命令表。
 */

import { BLOCK_COMMANDS, type BlockCommand, type BlockCommandItem } from './paragraph.ts'
import { shortcutLabel } from './shortcuts.ts'

export type SlashMatch = {
  /** `/` 在源码中的起点（与 caret 同一坐标系）。 */
  start: number
  /** `/` 之后、光标之前的过滤串。 */
  query: string
}

/** 光标前是否构成斜杠触发（同行、无空白查询）。 */
export function detectSlash(src: string, caret: number): SlashMatch | null {
  if (caret < 1 || caret > src.length) return null
  let i = caret - 1
  while (i >= 0 && src[i] !== '\n' && src[i] !== '/') i--
  if (i < 0 || src[i] !== '/') return null
  // 只在行首。空白后面的 / 会撞上路径和英文，不弹出。
  if (i > 0 && src[i - 1] !== '\n') return null
  const query = src.slice(i + 1, caret)
  if (!query) return { start: i, query: '' }
  if (/[\s\n]/.test(query)) return null
  return { start: i, query }
}

export function filterSlashItems(query: string): BlockCommandItem[] {
  const q = query.trim().toLowerCase()
  if (!q) return BLOCK_COMMANDS
  return BLOCK_COMMANDS.filter(
    (c) =>
      c.cmd.includes(q) ||
      c.label.toLowerCase().includes(q) ||
      (c.accel ? shortcutLabel(c.accel).toLowerCase().includes(q) : false),
  )
}

export type SlashMenu = {
  el: HTMLElement
  open: boolean
  index: number
  match: SlashMatch | null
  items: BlockCommandItem[]
  show: (anchor: { left: number; top: number; height: number }, match: SlashMatch, items: BlockCommandItem[]) => void
  hide: () => void
  move: (delta: number) => void
  current: () => BlockCommandItem | null
}

export function createSlashMenu(onPick: (cmd: BlockCommand, match: SlashMatch) => void): SlashMenu {
  const el = document.createElement('div')
  el.id = 'slash-menu'
  el.className = 'slash-menu'
  el.hidden = true
  el.setAttribute('role', 'listbox')
  el.setAttribute('aria-label', '插入块')
  document.body.appendChild(el)

  const state: SlashMenu = {
    el,
    open: false,
    index: 0,
    match: null,
    items: [],
    show(anchor, match, items) {
      state.match = match
      state.items = items
      state.index = 0
      state.open = items.length > 0
      el.hidden = !state.open
      if (!state.open) return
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
    const hint = document.createElement('p')
    hint.className = 'slash-empty'
    hint.textContent = '行首输入 / 插入块，Esc 关闭'
    el.appendChild(hint)
    if (state.items.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'slash-empty'
      empty.textContent = '无匹配'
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
      label.textContent = item.label
      btn.appendChild(label)
      if (item.accel) {
        const kbd = document.createElement('kbd')
        kbd.textContent = shortcutLabel(item.accel)
        btn.appendChild(kbd)
      }
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        if (state.match) onPick(item.cmd, state.match)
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
