/** 书架：一棵笔记树（分类 / 文件夹 / 标签 / 回收站）。正文仍由编辑器打开。 */

import { hasTag, mergeTagList } from './tags'

export type NoteCard = {
  path: string
  title: string
  preview: string
  modified_ms: number
  tags: string[]
  starred: boolean
}

export type LibraryFilter =
  | { kind: 'all' }
  | { kind: 'untagged' }
  | { kind: 'starred' }
  | { kind: 'tag'; tag: string }

type Handlers = {
  onOpen: (path: string) => void
  onPickRoot: () => void
  onTrash: () => void
}

type Folder = {
  name: string
  path: string
  folders: Map<string, Folder>
  notes: NoteCard[]
}

const ICON = {
  chevron: '<svg class="tree-chev" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>',
  folder: '<svg viewBox="0 0 24 24"><path d="M4 6h6l1.5 2H20v11H4z"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M6 4h8l4 4v12H6z"/><path d="M14 4v4h4"/></svg>',
  tag: '<svg viewBox="0 0 24 24"><path d="M4 12V5h7l8 8-7 7z"/><circle cx="8" cy="9" r="1"/></svg>',
  star: '<svg viewBox="0 0 24 24"><path d="m12 4 2.4 5 5.6.8-4 3.9 1 5.6-5-2.7-5 2.7 1-5.6-4-3.9 5.6-.8z"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M5 7h14M9 7V5h6v2M7 7l1 12h8l1-12"/></svg>',
}

function normPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '')
}

export function createLibrary(h: Handlers) {
  const el = document.createElement('div')
  el.id = 'lib-tree'
  el.tabIndex = -1
  el.addEventListener('keydown', (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    const rows = [...el.querySelectorAll<HTMLButtonElement>('.tree-row')]
    const i = rows.indexOf(document.activeElement as HTMLButtonElement)
    if (i < 0) return
    e.preventDefault()
    let next = i
    if (e.key === 'ArrowDown') next = Math.min(rows.length - 1, i + 1)
    else if (e.key === 'ArrowUp') next = Math.max(0, i - 1)
    else if (e.key === 'Home') next = 0
    else next = rows.length - 1
    rows[next]?.focus()
  })
  let notes: NoteCard[] = []
  let root = ''
  let active = ''
  let filter: LibraryFilter = { kind: 'all' }
  const collapsed = new Set<string>()
  let notice = ''

  const filtered = (): NoteCard[] => {
    const current = filter
    if (current.kind === 'starred') return notes.filter((n) => n.starred)
    if (current.kind === 'untagged') return notes.filter((n) => n.tags.length === 0)
    if (current.kind === 'tag') return notes.filter((n) => hasTag(n.tags, current.tag))
    return notes
  }

  const relPath = (path: string): string => {
    const r = normPath(root)
    const p = normPath(path)
    if (r && p.toLowerCase().startsWith(r.toLowerCase() + '/')) return p.slice(r.length + 1)
    return p.split('/').pop() || p
  }

  const buildTree = (): Folder => {
    const top: Folder = { name: '', path: '', folders: new Map(), notes: [] }
    const byPath = new Map<string, Folder>([['', top]])
    for (const n of notes) {
      const parts = relPath(n.path).split('/')
      parts.pop()
      let cur = top
      let acc = ''
      for (const seg of parts) {
        acc = acc ? `${acc}/${seg}` : seg
        let next = byPath.get(acc)
        if (!next) {
          next = { name: seg, path: acc, folders: new Map(), notes: [] }
          byPath.set(acc, next)
          cur.folders.set(seg, next)
        }
        cur = next
      }
      cur.notes.push(n)
    }
    return top
  }

  const countIn = (f: Folder): number => {
    let n = f.notes.length
    for (const sub of f.folders.values()) n += countIn(sub)
    return n
  }

  const row = (cls: string, icon: string, label: string, count = ''): HTMLButtonElement => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = cls
    b.innerHTML = `<span class="tree-ico">${icon}</span><span class="tree-label"></span>${
      count !== '' ? `<em class="tree-count">${count}</em>` : ''
    }`
    b.querySelector('.tree-label')!.textContent = label
    return b
  }

  const paint = () => {
    // 重绘前记住键盘焦点行与滚动位置；重绘后还回去（书架命令/折叠/筛选不丢焦点）。
    const activeEl = document.activeElement as HTMLElement | null
    const focusKey = activeEl && el.contains(activeEl) ? activeEl.dataset.focusKey : ''
    const prevScroll = el.scrollTop
    el.replaceChildren()
    const current = filter
    const tags = mergeTagList(notes.map((n) => n.tags))

    if (!root) {
      const empty = document.createElement('div')
      empty.className = 'lib-empty'
      const p = document.createElement('p')
      p.textContent = '选一个文件夹作为笔记库。里面的 Markdown 会列在这里，正文不会被改写。'
      const pick = document.createElement('button')
      pick.type = 'button'
      pick.className = 'lib-pick'
      pick.textContent = '选择笔记目录'
      pick.onclick = () => h.onPickRoot()
      empty.append(p, pick)
      el.appendChild(empty)
      return
    }

    const cap = document.createElement('div')
    cap.className = 'tree-cap'
    cap.textContent = '笔记'
    el.appendChild(cap)

    if (notice) {
      const n = document.createElement('p')
      n.className = 'lib-notice'
      n.setAttribute('role', 'status')
      n.textContent = notice
      el.appendChild(n)
    }

    const addCat = (
      kind: 'all' | 'untagged' | 'starred',
      label: string,
      icon: string,
      count: number,
      onClick: () => void,
    ) => {
      const on = current.kind === kind
      const b = row('tree-row tree-cat' + (on ? ' on' : ''), '', label, String(count))
      b.querySelector('.tree-ico')!.innerHTML = ICON.chevron + icon
      b.classList.toggle('open', on)
      b.dataset.focusKey = `cat:${kind}`
      b.setAttribute('aria-expanded', on ? 'true' : 'false')
      b.onclick = onClick
      el.appendChild(b)
    }

    addCat('all', '全部笔记', ICON.folder, notes.length, () => setFilter({ kind: 'all' }))
    if (current.kind === 'all') {
      const tree = buildTree()
      if (notes.length === 0) {
        const p = document.createElement('p')
        p.className = 'lib-empty tree-indent'
        p.textContent = '这个目录里还没有 Markdown。'
        el.appendChild(p)
      }
      paintFolder(tree, 1, 0)
    }

    addCat('untagged', '无标签', ICON.tag, notes.filter((n) => n.tags.length === 0).length, () =>
      setFilter({ kind: 'untagged' }),
    )
    if (current.kind === 'untagged') {
      const list = filtered()
      paintNotes(list, 1)
      if (!list.length) {
        const p = document.createElement('p')
        p.className = 'lib-empty tree-indent'
        p.textContent = '没有无标签的笔记。'
        el.appendChild(p)
      }
    }

    addCat('starred', '星标', ICON.star, notes.filter((n) => n.starred).length, () =>
      setFilter({ kind: 'starred' }),
    )
    if (current.kind === 'starred') {
      const list = filtered()
      paintNotes(list, 1)
      if (!list.length) {
        const p = document.createElement('p')
        p.className = 'lib-empty tree-indent'
        p.textContent = '还没有星标笔记。右键笔记可以加星标。'
        el.appendChild(p)
      }
    }

    const trash = row('tree-row', ICON.trash, '回收站')
    trash.dataset.focusKey = 'trash'
    trash.onclick = () => h.onTrash()
    el.appendChild(trash)

    if (tags.length) {
      const tcap = document.createElement('div')
      tcap.className = 'tree-cap'
      tcap.textContent = '标签'
      el.appendChild(tcap)
      for (const tag of tags) {
        const on = current.kind === 'tag' && current.tag === tag
        const b = row(
          'tree-row tree-tag' + (on ? ' on open' : ''),
          ICON.chevron + ICON.tag,
          `#${tag}`,
          String(notes.filter((n) => hasTag(n.tags, tag)).length),
        )
        b.dataset.focusKey = `tag:${tag}`
        b.setAttribute('aria-expanded', on ? 'true' : 'false')
        b.onclick = () => setFilter({ kind: 'tag', tag })
        el.appendChild(b)
        if (on) {
          const list = filtered()
          paintNotes(list, 1)
          if (!list.length) {
            const p = document.createElement('p')
            p.className = 'lib-empty tree-indent'
            p.textContent = '这个标签下还没有笔记。'
            el.appendChild(p)
          }
        }
      }
    }

    const change = row('tree-row tree-change', ICON.folder, '更换目录')
    change.dataset.focusKey = 'change'
    change.onclick = () => h.onPickRoot()
    el.appendChild(change)
    // 还滚动位置与焦点（元素已被 replaceChildren 换新，按 focusKey 找回同一行）。
    el.scrollTop = prevScroll
    if (focusKey) {
      const target = [...el.querySelectorAll<HTMLElement>('[data-focus-key]')].find(
        (n) => n.dataset.focusKey === focusKey,
      )
      target?.focus({ preventScroll: true })
    }
  }

  const paintNotes = (list: NoteCard[], depth: number) => {
    for (const note of list) paintNote(note, depth)
  }

  const paintNote = (note: NoteCard, depth: number) => {
    const b = document.createElement('button')
    b.type = 'button'
    const isActive = note.path === active
    b.className = 'lib-card tree-row tree-note' + (isActive ? ' on' : '')
    b.dataset.path = note.path
    b.dataset.focusKey = `note:${note.path}`
    if (isActive) b.setAttribute('aria-current', 'true')
    b.style.paddingLeft = `${10 + depth * 16}px`
    b.innerHTML = `<span class="tree-ico file">${ICON.file}</span><span class="tree-label"></span>${
      note.starred ? `<span class="tree-star">${ICON.star}</span>` : ''
    }`
    const label = b.querySelector('.tree-label')!
    label.textContent = note.title || note.path.split(/[\\/]/).pop() || '未命名'
    b.title = note.title || note.path
    b.onclick = () => h.onOpen(note.path)
    el.appendChild(b)
  }

  const paintFolder = (f: Folder, depth: number, indent: number) => {
    const dirs = [...f.folders.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh'))
    for (const sub of dirs) {
      const open = !collapsed.has(sub.path)
      const b = row(
        'tree-row tree-folder' + (open ? ' open' : ''),
        ICON.chevron + ICON.folder,
        sub.name,
        String(countIn(sub)),
      )
      b.style.paddingLeft = `${10 + indent * 16}px`
      b.dataset.focusKey = `folder:${sub.path}`
      b.setAttribute('aria-expanded', open ? 'true' : 'false')
      b.onclick = () => {
        if (collapsed.has(sub.path)) collapsed.delete(sub.path)
        else collapsed.add(sub.path)
        paint()
      }
      el.appendChild(b)
      if (open) paintFolder(sub, depth + 1, indent + 1)
    }
    for (const note of f.notes) paintNote(note, indent)
  }

  const setFilter = (next: LibraryFilter) => {
    filter = next
    paint()
  }

  return {
    el,
    setOpen(on: boolean) {
      el.hidden = !on
    },
    setRoot(path: string) {
      if (path !== root) {
        // 换目录/换库后不沿用旧筛选和折叠（否则可能显示空白/误折叠）。
        filter = { kind: 'all' }
        collapsed.clear()
        notice = ''
      }
      root = path
      paint()
    },
    setNotice(text: string) {
      if (text === notice) return
      notice = text
      paint()
    },
    setNotes(next: NoteCard[]) {
      notes = next
      // 上次选中的标签在新库里不存在时回到全部笔记，避免空白无解释。
      if (filter.kind === 'tag' && !next.some((n) => hasTag(n.tags, (filter as { tag: string }).tag))) {
        filter = { kind: 'all' }
      }
      paint()
    },
    focusActive() {
      const target =
        el.querySelector<HTMLElement>('.lib-card.on') ??
        el.querySelector<HTMLElement>('.tree-row.on') ??
        el.querySelector<HTMLElement>('.tree-row') ??
        el.querySelector<HTMLElement>('button')
      target?.focus({ preventScroll: true })
    },
    setActive(path: string) {
      active = path
      paint()
    },
    getNotes(): NoteCard[] {
      return notes
    },
    findByPath(path: string): NoteCard | null {
      return notes.find((n) => n.path === path) ?? null
    },
    relPathOf(path: string): string {
      return relPath(path)
    },
    match(q: string): NoteCard[] {
      const s = q.trim().toLowerCase()
      if (!s) return []
      // 只匹配标题与相对路径（不把用户名/根目录名当命中）；不静默截断。
      return notes.filter(
        (n) => (n.title || '').toLowerCase().includes(s) || relPath(n.path).toLowerCase().includes(s),
      )
    },
  }
}
