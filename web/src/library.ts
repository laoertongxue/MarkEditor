/** 笔记库：全部笔记 / 无标签 / 星标 / 标签。正文仍由编辑器打开。 */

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
  onToggleStar: (note: NoteCard) => void
  onPickRoot: () => void
  onCreate: () => void
  onTrash: () => void
  onTags: (note: NoteCard, tags: string[]) => void
  /** 点了某个分类 / 标签：切回笔记列表（收起筛文件 / 双链视图）。 */
  onShowList: () => void
}

export function createLibrary(h: Handlers) {
  const ICON = {
    doc: '<svg viewBox="0 0 24 24"><path d="M5 4h9l4 4v12H5z"/><path d="M14 4v4h4"/></svg>',
    tag: '<svg viewBox="0 0 24 24"><path d="M4 12V5h7l8 8-7 7z"/><circle cx="8" cy="9" r="1"/></svg>',
    star: '<svg viewBox="0 0 24 24"><path d="m12 4 2.4 5 5.6.8-4 3.9 1 5.6-5-2.7-5 2.7 1-5.6-4-3.9 5.6-.8z"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M5 7h14M9 7V5h6v2M7 7l1 12h8l1-12"/></svg>',
    folder: '<svg viewBox="0 0 24 24"><path d="M4 6h6l1.5 2H20v11H4z"/></svg>',
  }
  const nav = document.createElement('nav')
  nav.id = 'lib-nav'
  nav.setAttribute('aria-label', '笔记分类')
  nav.tabIndex = -1
  const listEl = document.createElement('section')
  listEl.id = 'lib-list'
  listEl.innerHTML = `
    <header class="lib-list-head">
      <strong id="lib-title">全部笔记</strong>
      <button type="button" id="lib-new" class="lib-text">新建</button>
    </header>
    <div id="lib-cards"></div>
  `
  const title = listEl.querySelector<HTMLElement>('#lib-title')!
  const cards = listEl.querySelector<HTMLElement>('#lib-cards')!
  listEl.querySelector('#lib-new')!.addEventListener('click', () => h.onCreate())

  let notes: NoteCard[] = []
  let root = ''
  let active = ''
  let filter: LibraryFilter = { kind: 'all' }

  const filtered = (): NoteCard[] => {
    const current = filter
    if (current.kind === 'starred') return notes.filter((n) => n.starred)
    if (current.kind === 'untagged') return notes.filter((n) => n.tags.length === 0)
    if (current.kind === 'tag') return notes.filter((n) => n.tags.includes(current.tag))
    return notes
  }

  const paint = () => {
    const current = filter
    const tags = [...new Set(notes.flatMap((n) => n.tags))].sort((a, b) => a.localeCompare(b, 'zh'))
    nav.replaceChildren()
    const addBtn = (label: string, count: number, on: boolean, click: () => void, icon = '') => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'lib-nav-btn' + (on ? ' on' : '')
      b.innerHTML = `<span class="lib-nav-label">${icon}<span>${label}</span></span><em>${count}</em>`
      b.onclick = click
      nav.appendChild(b)
    }
    if (!root) {
      const empty = document.createElement('div')
      empty.className = 'lib-empty'
      empty.innerHTML = `<p>选一个文件夹作为笔记库。里面的 Markdown 会列在这里，正文不会被改写。</p>`
      const pick = document.createElement('button')
      pick.type = 'button'
      pick.className = 'lib-pick'
      pick.textContent = '选择笔记目录'
      pick.onclick = () => h.onPickRoot()
      empty.appendChild(pick)
      nav.appendChild(empty)
    } else {
      const aside = document.createElement('p')
      aside.className = 'lib-cap'
      aside.textContent = '当前稿子所在的文件夹；笔记库在设置里另选。'
      nav.appendChild(aside)
      addBtn('全部笔记', notes.length, filter.kind === 'all', () => setFilter({ kind: 'all' }), ICON.doc)
      addBtn(
        '无标签',
        notes.filter((n) => n.tags.length === 0).length,
        filter.kind === 'untagged',
        () => setFilter({ kind: 'untagged' }),
        ICON.tag,
      )
      addBtn(
        '星标',
        notes.filter((n) => n.starred).length,
        filter.kind === 'starred',
        () => setFilter({ kind: 'starred' }),
        ICON.star,
      )
      const trash = document.createElement('button')
      trash.type = 'button'
      trash.className = 'lib-nav-btn'
      trash.innerHTML = `<span class="lib-nav-label">${ICON.trash}<span>回收站</span></span>`
      trash.onclick = () => h.onTrash()
      nav.appendChild(trash)
      if (tags.length) {
        const cap = document.createElement('p')
        cap.className = 'lib-cap'
        cap.textContent = '标签（写在文件开头）'
        nav.appendChild(cap)
        for (const tag of tags) {
          addBtn(
            `#${tag}`,
            notes.filter((n) => n.tags.includes(tag)).length,
            current.kind === 'tag' && current.tag === tag,
            () => setFilter({ kind: 'tag', tag }),
          )
        }
      }
      const change = document.createElement('button')
      change.type = 'button'
      change.className = 'lib-nav-btn faint'
      change.innerHTML = `<span class="lib-nav-label">${ICON.folder}<span>更换目录</span></span>`
      change.onclick = () => h.onPickRoot()
      nav.appendChild(change)
    }

    title.textContent =
      current.kind === 'all'
        ? '全部笔记'
        : current.kind === 'untagged'
          ? '无标签'
          : current.kind === 'starred'
            ? '星标'
            : `#${current.tag}`

    const list = filtered()
    cards.replaceChildren()
    if (!root) {
      const p = document.createElement('p')
      p.className = 'lib-empty'
      p.textContent = '打开一篇 Markdown，或选一个文件夹作为笔记库。'
      cards.appendChild(p)
      return
    }
    if (list.length === 0) {
      const p = document.createElement('p')
      p.className = 'lib-empty'
      p.textContent = notes.length === 0 ? '这个目录里还没有 Markdown。' : '这一类里没有笔记。'
      cards.appendChild(p)
    }
    for (const note of list) {
      const row = document.createElement('button')
      row.type = 'button'
      row.className = 'lib-card' + (note.path === active ? ' on' : '')
      row.dataset.path = note.path
      const when = note.modified_ms ? fmt(note.modified_ms) : ''
      row.innerHTML = `<span class="lib-card-title"></span><span class="lib-card-preview"></span><span class="lib-card-tags"></span><span class="lib-card-meta"></span>`
      row.querySelector('.lib-card-title')!.textContent = note.title
      row.querySelector('.lib-card-preview')!.textContent = note.preview || '没有更多内容'
      const tagsEl = row.querySelector('.lib-card-tags')!
      const shown = note.tags.slice(0, 2)
      if (shown.length === 0) {
        tagsEl.remove()
      } else {
        for (const tag of shown) {
          const chip = document.createElement('span')
          chip.className = 'lib-card-tag'
          chip.textContent = `#${tag}`
          tagsEl.appendChild(chip)
        }
        if (note.tags.length > 2) {
          const more = document.createElement('span')
          more.className = 'lib-card-tag more'
          more.textContent = `+${note.tags.length - 2}`
          tagsEl.appendChild(more)
        }
      }
      row.querySelector('.lib-card-meta')!.textContent = when
      const star = document.createElement('span')
      star.className = 'lib-star' + (note.starred ? ' on' : '')
      star.textContent = note.starred ? '★' : '☆'
      star.title = note.starred ? '取消星标' : '加星标'
      star.onclick = (e) => {
        e.stopPropagation()
        h.onToggleStar(note)
      }
      row.appendChild(star)
      row.onclick = () => h.onOpen(note.path)
      cards.appendChild(row)
    }
  }

  const setFilter = (next: LibraryFilter) => {
    filter = next
    paint()
    h.onShowList()
  }

  return {
    navEl: nav,
    listEl,
    setOpen(on: boolean) {
      nav.hidden = !on
    },
    setListOpen(on: boolean) {
      listEl.hidden = !on
    },
    setRoot(path: string) {
      root = path
      paint()
    },
    setNotes(next: NoteCard[]) {
      notes = next
      paint()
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
    match(q: string): NoteCard[] {
      const s = q.trim().toLowerCase()
      if (!s) return []
      return notes
        .filter((n) => n.title.toLowerCase().includes(s) || n.path.toLowerCase().includes(s))
        .slice(0, 40)
    },
  }
}

function fmt(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
