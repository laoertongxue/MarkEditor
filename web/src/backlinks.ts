/**
 * 反向链接面板：列出笔记库里链到当前文档的条目。
 */

export type BacklinkHit = {
  path: string
  title: string
  excerpt: string
  line: number
}

export type BacklinksPanel = {
  el: HTMLElement
  setOpen: (open: boolean) => void
  setItems: (items: BacklinkHit[], targetLabel: string) => void
  setEmpty: (msg: string, action?: { label: string; run: () => void }) => void
  get visible(): boolean
}

export function createBacklinksPanel(onOpen: (path: string, line?: number) => void): BacklinksPanel {
  const el = document.createElement('div')
  el.id = 'backlinks-panel'
  el.className = 'side-panel'
  el.hidden = true

  const head = document.createElement('div')
  head.className = 'panel-title'
  head.textContent = '反向链接'
  el.appendChild(head)
  const hint = document.createElement('p')
  hint.className = 'panel-empty'
  hint.textContent = '写作之外：笔记库里谁链到这篇。'
  el.appendChild(hint)

  const sub = document.createElement('p')
  sub.className = 'side-panel-sub'
  sub.id = 'backlinks-sub'
  sub.textContent = '打开笔记目录并选中文档后，这里列出谁链到了这里。'
  el.appendChild(sub)

  const list = document.createElement('div')
  list.className = 'panel-list backlinks-list'
  el.appendChild(list)

  return {
    el,
    setOpen(open) {
      el.hidden = !open
    },
    setItems(items, targetLabel) {
      sub.textContent = targetLabel
        ? `链到「${targetLabel}」的文档`
        : '链到当前文档的文档'
      list.innerHTML = ''
      if (items.length === 0) {
        const empty = document.createElement('p')
        empty.className = 'side-panel-empty'
        empty.textContent = '暂无反向链接。可在其他笔记里用 [标题](路径) 或 [[标题]] 链过来。'
        list.appendChild(empty)
        return
      }
      for (const hit of items) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'backlink-row'
        const title = document.createElement('span')
        title.className = 'backlink-title'
        title.textContent = hit.title || hit.path.split(/[\\/]/).pop() || hit.path
        if (hit.line > 0) {
          const ln = document.createElement('span')
          ln.className = 'backlink-line'
          ln.textContent = `L${hit.line}`
          title.appendChild(ln)
        }
        const ex = document.createElement('span')
        ex.className = 'backlink-excerpt'
        ex.textContent = hit.excerpt
        btn.appendChild(title)
        btn.appendChild(ex)
        btn.addEventListener('click', () => onOpen(hit.path, hit.line))
        list.appendChild(btn)
      }
    },
    setEmpty(msg: string, action?: { label: string; run: () => void }) {
      sub.textContent = '反向链接'
      list.innerHTML = ''
      const empty = document.createElement('div')
      empty.className = 'side-panel-empty'
      const p = document.createElement('p')
      p.textContent = msg
      empty.appendChild(p)
      if (action) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.textContent = action.label
        btn.onclick = () => action.run()
        empty.appendChild(btn)
      }
      list.appendChild(empty)
    },
    get visible() {
      return !el.hidden
    },
  }
}
