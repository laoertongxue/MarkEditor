/**
 * 界面组件：标签栏 + 搜索面板 + 大纲面板 + 设置面板。
 *
 * 这一层**不含业务逻辑**——数据从哪来、点了要干什么，全靠回调注入。
 * 这样它可以脱离应用单独测（纯 DOM 操作）。
 */

import { addTag, removeTag } from './tags'

/** 标签页的展示信息。 */
export type TabInfo = {
  id: string
  /** 文件名（未命名的新文档用"未命名"）。 */
  title: string
  dirty: boolean
}

/** 渲染标签栏。 */
export function renderTabs(
  host: HTMLElement,
  tabs: TabInfo[],
  curId: string,
  onSelect: (id: string) => void,
  onClose: (id: string) => void,
): void {
  const hadFocus = host.contains(document.activeElement)
  host.textContent = ''
  tabs.forEach((t, idx) => {
    const el = document.createElement('div')
    el.className = 'tab' + (t.id === curId ? ' cur' : '')
    el.dataset.tab = t.id
    el.title = t.title + (t.dirty ? ' · 有未保存的修改' : '')

    const main = document.createElement('button')
    main.type = 'button'
    main.className = 'tab-main'
    main.setAttribute('role', 'tab')
    main.setAttribute('aria-selected', t.id === curId ? 'true' : 'false')
    main.tabIndex = t.id === curId ? 0 : -1
    const name = document.createElement('span')
    name.className = 'tab-name'
    name.textContent = t.title
    main.appendChild(name)
    if (t.dirty) {
      const dot = document.createElement('span')
      dot.className = 'tab-dot'
      dot.title = '有未保存的修改'
      dot.setAttribute('aria-hidden', 'true')
      main.appendChild(dot)
    }
    main.onclick = () => onSelect(t.id)
    main.onkeydown = (e) => {
      const n = tabs.length
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault()
        if (!n) return
        let next = idx
        if (e.key === 'ArrowRight') next = (idx + 1) % n
        else if (e.key === 'ArrowLeft') next = (idx - 1 + n) % n
        else if (e.key === 'Home') next = 0
        else next = n - 1
        onSelect(tabs[next]!.id)
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        onSelect(t.id)
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault()
        onClose(t.id)
      }
    }

    const x = document.createElement('button')
    x.type = 'button'
    x.className = 'tab-x'
    x.textContent = '×'
    x.title = '关闭'
    x.tabIndex = -1
    x.setAttribute('aria-label', `关闭 ${t.title}`)
    x.onclick = (e) => {
      e.stopPropagation()
      onClose(t.id)
    }
    el.appendChild(main)
    el.appendChild(x)
    host.appendChild(el)
  })
  // 键盘/点击切换后标签 DOM 会重绘：把焦点交还当前标签，避免掉回 body。
  if (hadFocus) {
    const cur = host.querySelector<HTMLElement>('.tab.cur .tab-main') ?? host.querySelector<HTMLElement>('.tab-main')
    cur?.focus({ preventScroll: true })
  }
}

/** 查找替换面板的回调。 */
export type SearchPanelHandlers = {
  /** 查找框内容变了（已去抖）。 */
  onQuery: (q: string) => void
  onClose: () => void
  onPrev: () => void
  onNext: () => void
  /** 替换当前命中。 */
  onReplace: () => void
  /** 替换全部命中。 */
  onReplaceAll: () => void
}

/**
 * 查找替换面板。
 *
 * 结果列表点一下 = 选中该命中（面板**不关**，还要接着替换）；
 * 「替换」改当前命中，「全部替换」改全部命中。
 */
export function createSearchPanel(h: SearchPanelHandlers) {
  const el = document.createElement('div')
  el.id = 'search-panel'
  el.hidden = true
  const bar = document.createElement('div')
  bar.className = 'panel-bar'
  const input = document.createElement('input')
  input.type = 'text'
  input.placeholder = '在本文查找'
  input.className = 'panel-input'
  const count = document.createElement('span')
  count.className = 'panel-count'
  const close = document.createElement('button')
  close.textContent = '×'
  close.className = 'panel-x'
  close.onclick = () => h.onClose()
  bar.appendChild(input)
  bar.appendChild(count)
  bar.appendChild(close)

  // 替换行
  const repBar = document.createElement('div')
  repBar.className = 'panel-bar'
  const replaceInput = document.createElement('input')
  replaceInput.type = 'text'
  replaceInput.placeholder = '替换为…（留空 = 删除）'
  replaceInput.className = 'panel-input'
  const repBtn = document.createElement('button')
  repBtn.textContent = '替换'
  repBtn.className = 'panel-btn'
  repBtn.onclick = () => h.onReplace()
  const repAllBtn = document.createElement('button')
  repAllBtn.textContent = '全部替换'
  repAllBtn.className = 'panel-btn'
  repAllBtn.onclick = () => h.onReplaceAll()
  repBar.appendChild(replaceInput)
  repBar.appendChild(repBtn)
  repBar.appendChild(repAllBtn)

  // 上一个 / 下一个
  const navBar = document.createElement('div')
  navBar.className = 'panel-bar'
  const prevBtn = document.createElement('button')
  prevBtn.textContent = '↑ 上一个'
  prevBtn.className = 'panel-btn'
  prevBtn.onclick = () => h.onPrev()
  const nextBtn = document.createElement('button')
  nextBtn.textContent = '↓ 下一个'
  nextBtn.className = 'panel-btn'
  nextBtn.onclick = () => h.onNext()
  navBar.appendChild(prevBtn)
  navBar.appendChild(nextBtn)
  let caseSensitive = false
  let wholeWord = false
  let useRegex = false
  const flagBar = document.createElement('div')
  flagBar.className = 'panel-bar'
  const flagButtons: { key: 'case' | 'word' | 're'; el: HTMLButtonElement }[] = []
  for (const [key, label] of [
    ['case', '区分大小写'],
    ['word', '整词'],
    ['re', '正则'],
  ] as const) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'panel-btn'
    b.textContent = label
    b.setAttribute('aria-pressed', 'false')
    b.onclick = () => {
      if (key === 'case') caseSensitive = !caseSensitive
      if (key === 'word') wholeWord = !wholeWord
      if (key === 're') useRegex = !useRegex
      const on = key === 'case' ? caseSensitive : key === 'word' ? wholeWord : useRegex
      b.setAttribute('aria-pressed', on ? 'true' : 'false')
      h.onQuery(input.value)
    }
    flagBar.appendChild(b)
    flagButtons.push({ key, el: b })
  }

  // 点按钮**不许抢焦点**：焦点留在查找框里，用户才能接着打字。
  for (const b of [repBtn, repAllBtn, prevBtn, nextBtn]) {
    b.addEventListener('mousedown', (e) => e.preventDefault())
  }

  const list = document.createElement('div')
  list.className = 'panel-list'
  el.appendChild(bar)
  el.appendChild(flagBar)
  el.appendChild(repBar)
  el.appendChild(navBar)
  el.appendChild(list)
  const replaceNote = document.createElement('p')
  replaceNote.id = 'search-replace-note'
  replaceNote.className = 'settings-note'
  replaceNote.textContent = '只查这一篇。侧栏「筛文件」按文件名。全部替换是一步，撤销可以一起还原。'
  el.appendChild(replaceNote)

  let timer = 0
  input.oninput = () => {
    clearTimeout(timer)
    timer = window.setTimeout(() => h.onQuery(input.value), 180)
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') h.onClose()
    // Enter = 下一个命中（多数编辑器的习惯）
    if (e.key === 'Enter') {
      e.preventDefault()
      h.onNext()
    }
    e.stopPropagation()
  }
  input.onkeydown = onKey
  replaceInput.onkeydown = onKey

  /** 结果行（用来高亮当前命中）。 */
  const rows: HTMLElement[] = []

  /** 高亮当前命中（-1 = 无），并把计数改成"第几/共几"。 */
  function setCurrent(idx: number): void {
    for (let i = 0; i < rows.length; i++) {
      rows[i].classList.toggle('cur', i === idx)
    }
    if (rows.length === 0) {
      count.textContent = ''
      return
    }
    count.textContent = idx >= 0 ? `${idx + 1}/${rows.length}` : `${rows.length}`
  }

  return {
    el,
    input,
    replaceInput,
    flags(): { caseSensitive: boolean; wholeWord: boolean; useRegex: boolean } {
      return { caseSensitive, wholeWord, useRegex }
    },
    /** 显示面板并聚焦输入框。 */
    open(): void {
      el.hidden = false
      input.focus()
      input.select()
    },
    /** 填结果：每项是 {title, detail, onPick}。 */
    setResults(items: { title: string; detail: string; onPick: () => void }[], total: number): void {
      list.textContent = ''
      rows.length = 0
      for (const it of items) {
        const row = document.createElement('div')
        row.className = 'panel-row'
        const t = document.createElement('span')
        t.className = 'panel-row-title'
        t.textContent = it.title
        const d = document.createElement('span')
        d.className = 'panel-row-detail'
        d.textContent = it.detail
        row.appendChild(t)
        row.appendChild(d)
        row.onclick = it.onPick
        list.appendChild(row)
        rows.push(row)
      }
      setCurrent(-1)
      if (total > 0) count.textContent = `${total}`
    },
    /** 高亮当前命中（-1 = 无），并把计数改成"第几/共几"。 */
    setCurrent,
    close(): void {
      el.hidden = true
    },
    get visible(): boolean {
      return !el.hidden
    },
  }
}

/** 大纲浮层（右侧，只跟当前文档走）。 */
export function createOutlinePanel(onPick: (block: number) => void, onClose: () => void) {
  const el = document.createElement('aside')
  el.id = 'outline-panel'
  el.setAttribute('aria-label', '大纲')
  el.hidden = true
  const title = document.createElement('div')
  title.className = 'panel-title'
  const head = document.createElement('span')
  head.className = 'outline-head'
  const label = document.createElement('span')
  label.textContent = '大纲'
  const count = document.createElement('span')
  count.className = 'outline-count'
  count.textContent = ''
  head.appendChild(label)
  head.appendChild(count)
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'panel-x outline-close'
  close.textContent = '×'
  close.title = '关闭大纲'
  close.setAttribute('aria-label', '关闭大纲')
  close.onclick = () => onClose()
  title.appendChild(head)
  title.appendChild(close)
  const list = document.createElement('div')
  list.className = 'outline-list'
  el.appendChild(title)
  el.appendChild(list)
  const rows: { block: number; el: HTMLElement }[] = []

  return {
    el,
    toggle(): void {
      el.hidden = !el.hidden
    },
    setOpen(open: boolean): void {
      el.hidden = !open
    },
    get visible(): boolean {
      return !el.hidden
    },
    /** 高亮当前块之前最近的一级标题。 */
    setCurrent(block: number): void {
      let cur = -1
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].block <= block) cur = i
        else break
      }
      rows.forEach((r, i) => {
        const on = i === cur
        r.el.classList.toggle('cur', on)
        if (on) r.el.setAttribute('aria-current', 'location')
        else r.el.removeAttribute('aria-current')
      })
    },
    /** 填大纲：每项 {level, text, block}。 */
    setItems(items: { level: number; text: string; block: number }[]): void {
      list.textContent = ''
      rows.length = 0
      count.textContent = items.length ? `${items.length} 项` : ''
      if (items.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'panel-empty'
        empty.textContent = '本文档没有标题'
        list.appendChild(empty)
        return
      }
      for (const it of items) {
        // 真实 button：可 Tab 聚焦、Enter/Space 跳转；cur 状态加 aria-current。
        const row = document.createElement('button')
        row.type = 'button'
        row.className = 'outline-row'
        row.dataset.level = String(Math.max(1, Math.min(6, it.level)))
        row.dataset.block = String(it.block)
        row.textContent = it.text
        row.title = it.text
        row.onclick = () => onPick(it.block)
        list.appendChild(row)
        rows.push({ block: it.block, el: row })
      }
    },
  }
}

/** 应用设置的形状（与 Rust 侧 `app/settings.rs` 的 `Settings` 对应）。 */
export type Settings = {
  font_size: number
  image_folder: string
  autosave_secs: number
  history_limit: number
  history_days: number
  s3: {
    endpoint: string
    bucket: string
    region: string
    public_base: string
  }
  sync: {
    enabled: boolean
    auto: boolean
    endpoint: string
    bucket: string
    region: string
    prefix: string
    root: string
    access_key: string
    secret_key: string
    has_secret: boolean
    secret_in_file: boolean
    delete_ack: boolean
  }
  recent: string[]
  /** 笔记库目录。空 = 还没选。 */
  notes_root: string
}

/** @deprecated 旧极简/详细模式；外壳已改为独立侧栏开关，仅作兼容读取。 */
export type WindowMode = 'minimal' | 'detailed'

export type SidebarTab = 'files' | 'search' | 'backlinks'

/** 前端本地偏好（不进 Rust Settings；存在 localStorage，换机器不迁移）。 */
export type SettingsPrefs = {
  mode: WindowMode
  colWidth: number
  spellcheck: boolean
  autoUpload: boolean
  showOutline: boolean
  showSidebar: boolean
  sidebarTab: SidebarTab
  sidebarWidth: number
  /** 快速导出（更多菜单）用的默认格式。 */
  exportFormat: 'html' | 'pdf' | 'png'
  /** 启动：恢复上次文件 / 空白文档。 */
  startup: 'last' | 'blank'
  /** 是否写入最近打开列表。 */
  recordRecent: boolean
  /** 底部状态栏。 */
  showStatusbar: boolean
  /** 光标离开行内标记后收起。默认开。 */
  foldMarks: boolean
}

/** 阅读排版是**当前文档**的视图状态，不进全局设置。 */
export type ReadingView = {
  fontSize: number
  colWidth: number
  fontFamily: string
  lineHeight: number
  paraGap: number
}

/** 设置面板的回调。 */
export type SettingsPanelHandlers = {
  onSave: (s: Settings, docTags: { path: string; tags: string[] } | null) => void
  getPrefs: () => SettingsPrefs
  onPrefsChange: (p: SettingsPrefs) => void
  /** 取消 / Esc / 关闭：丢掉这次修改，回到打开前。 */
  onAbandon: (s: Settings, prefs: SettingsPrefs, reading: ReadingView) => void
  /** 编辑器页上的写作视图。 */
  onEditorAction: (id: 'focus' | 'typewriter' | 'zen') => void
  getEditorModes: () => { focus: boolean; typewriter: boolean; zen: boolean }
  /** 「导出」组里打开导出面板。 */
  onOpenExport: () => void
  /** 「导出」组里的快捷导出（直接拉起保存对话框）。 */
  onQuickExport: (kind: 'html' | 'pdf' | 'png') => void
  /** 测试 S3 预签名服务（不真正上传文件）。 */
  onTestS3: (cfg: Settings['s3']) => Promise<string>
  /** 测试 S3 文件同步配置。 */
  onTestSync: (cfg: Settings['sync']) => Promise<string>
  onPickSyncRoot: () => Promise<string | null>
  onPickNotesRoot: () => Promise<string | null>
  onOpenTrash: () => void
  /** 当前已打开且有路径的笔记标签；无路径时返回 null。 */
  onGetDocTags: () => { path: string; title: string; tags: string[] } | null
  onGetReading: () => ReadingView
  onSetReading: (r: ReadingView) => void
}

/** 阅读设置独立浮层：只作用于当前文档，不进入应用设置。 */
export type ReadingPopoverHandlers = {
  getReading: () => ReadingView
  getDefaults: () => ReadingView
  getLabel: () => string
  onChange: (r: ReadingView) => void
  onReset: () => void
  isDocked: () => boolean
  onToggleDock: () => boolean
  onClose: () => void
}

/** 应用设置：完整设置页，左侧分区，不再和当前文档的阅读排版混在一起。 */
export function createSettingsPage(h: SettingsPanelHandlers) {
  const el = document.createElement('div')
  el.id = 'settings-page'
  el.className = 'settings-page'
  el.hidden = true
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-modal', 'true')
  el.setAttribute('aria-labelledby', 'settings-title')
  let settingsReturnFocus: HTMLElement | null = null
  const setPageInert = (on: boolean): void => {
    const app = document.getElementById('app') as (HTMLElement & { inert?: boolean }) | null
    if (!app) return
    if (on) app.inert = true
    else app.inert = false
  }
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || el.hidden) return
    const focusables = [...el.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    )].filter((n) => n.offsetParent !== null)
    if (!focusables.length) return
    const first = focusables[0]!
    const last = focusables[focusables.length - 1]!
    const active = document.activeElement
    if (e.shiftKey && (active === first || !el.contains(active))) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && (active === last || !el.contains(active))) {
      e.preventDefault()
      first.focus()
    }
  })

  const head = document.createElement('div')
  head.className = 'settings-page-head'
  const headText = document.createElement('div')
  const title = document.createElement('h1')
  title.id = 'settings-title'
  title.textContent = '应用设置'
  const sub = document.createElement('p')
  sub.textContent = '字号、版心、字体和栏宽都在「外观」'
  headText.appendChild(title)
  headText.appendChild(sub)
  const closeBtn = document.createElement('button')
  closeBtn.className = 'settings-page-close'
  closeBtn.type = 'button'
  closeBtn.textContent = '关闭'
  closeBtn.title = '放弃本次修改并关闭 (Esc)'
  closeBtn.setAttribute('aria-label', '关闭设置（不保存）')
  closeBtn.onclick = () => abandon()
  head.appendChild(headText)
  head.appendChild(closeBtn)

  const shell = document.createElement('div')
  shell.className = 'settings-shell'
  const nav = document.createElement('aside')
  nav.className = 'settings-nav'
  nav.setAttribute('aria-label', '设置分区')
  const body = document.createElement('main')
  body.className = 'settings-content'
  shell.appendChild(nav)
  shell.appendChild(body)
  el.appendChild(head)
  el.appendChild(shell)

  // 下面沿用现有表单控件，先挂到 staging，最后再按分区移动。
  const appPane = document.createElement('div')

  // ---- 应用设置 / 外观：只保留阅读排版（配色固定，跟 ivyNote 一致）----
  const gAppearance = group('阅读排版')
  const readBox = document.createElement('div')
  readBox.id = 'reading-in-appearance'
  const readNote = document.createElement('p')
  readNote.className = 'settings-note'
  readNote.textContent = '只改当前这篇，马上生效，不跟应用设置一起保存。配色固定使用浅色。'
  const fontSeg = document.createElement('div')
  fontSeg.className = 'reading-font-seg'
  const fontButtons: { value: number; el: HTMLButtonElement }[] = []
  for (const [value, label] of [
    [15, '小'],
    [16.5, '标准'],
    [18, '大'],
    [20, '特大'],
  ] as const) {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = label
    b.onclick = () => {
      h.onSetReading({ ...h.onGetReading(), fontSize: value })
      paintReading()
    }
    fontSeg.appendChild(b)
    fontButtons.push({ value, el: b })
  }
  const widthSel = document.createElement('select')
  for (const w of [680, 744, 820]) {
    const o = document.createElement('option')
    o.value = String(w)
    o.textContent = `版心 ${w}`
    widthSel.appendChild(o)
  }
  widthSel.onchange = () => {
    h.onSetReading({ ...h.onGetReading(), colWidth: Number(widthSel.value) })
    paintReading()
  }
  const faceSel = document.createElement('select')
  for (const [value, label] of [
    ['', '默认字体'],
    ['Songti SC, SimSun, serif', '宋体'],
    ['Georgia, "Iowan Old Style", serif', 'Georgia'],
    ['Palatino, "Palatino Linotype", serif', '帕拉提诺'],
    ['ui-sans-serif, sans-serif', '黑体'],
  ] as const) {
    const o = document.createElement('option')
    o.value = value
    o.textContent = label
    faceSel.appendChild(o)
  }
  faceSel.onchange = () => {
    h.onSetReading({ ...h.onGetReading(), fontFamily: faceSel.value })
    paintReading()
  }
  const lhSel = document.createElement('select')
  for (const n of [1.4, 1.6, 1.8, 2, 2.2]) {
    const o = document.createElement('option')
    o.value = String(n)
    o.textContent = `行距 ${n}`
    lhSel.appendChild(o)
  }
  lhSel.onchange = () => {
    h.onSetReading({ ...h.onGetReading(), lineHeight: Number(lhSel.value) })
    paintReading()
  }
  const gapSel = document.createElement('select')
  for (const n of [8, 12, 18, 24, 32]) {
    const o = document.createElement('option')
    o.value = String(n)
    o.textContent = `段距 ${n}`
    gapSel.appendChild(o)
  }
  gapSel.onchange = () => {
    h.onSetReading({ ...h.onGetReading(), paraGap: nNumber(gapSel.value) })
    paintReading()
  }
  function nNumber(v: string): number {
    return Number(v)
  }
  /** 旧版/非预设值（1.7、段距 20/36、自定义版心）不能假装成预设：临时插入并选中「当前 X」选项。 */
  const syncReadingSelect = (sel: HTMLSelectElement, value: string, label: string): void => {
    sel.querySelectorAll('option[data-current-value]').forEach((o) => o.remove())
    if (![...sel.options].some((o) => o.value === value)) {
      const o = document.createElement('option')
      o.value = value
      o.textContent = label
      o.dataset.currentValue = '1'
      sel.appendChild(o)
    }
    sel.value = value
  }
  function paintReading(): void {
    const r = h.onGetReading()
    for (const b of fontButtons) b.el.classList.toggle('on', b.value === r.fontSize)
    syncReadingSelect(widthSel, String(r.colWidth), `当前 ${r.colWidth}px`)
    const face = r.fontFamily || ''
    syncReadingSelect(faceSel, face, face ? `当前字体（${face.split(',')[0]?.trim()}）` : '当前字体')
    const lh = Number.isFinite(r.lineHeight) ? r.lineHeight : 1.8
    syncReadingSelect(lhSel, String(lh), `当前行距 ${lh}`)
    const gap = Number.isFinite(r.paraGap) ? r.paraGap : 18
    syncReadingSelect(gapSel, String(gap), `当前段距 ${gap}`)
  }
  readBox.append(readNote, faceSel, fontSeg, lhSel, gapSel, widthSel)
  gAppearance.appendChild(readBox)
  appPane.appendChild(gAppearance)

  // ---- 通用 ----
  const gGeneral = group('启动与保存')
  const startupSel = document.createElement('select')
  for (const [value, label] of [
    ['last', '恢复上次打开的文件'],
    ['blank', '打开空白文档'],
  ] as const) {
    const o = document.createElement('option')
    o.value = value
    o.textContent = label
    startupSel.appendChild(o)
  }
  startupSel.onchange = () => {
    prefs.startup = startupSel.value as SettingsPrefs['startup']
    h.onPrefsChange(prefs)
  }
  gGeneral.appendChild(rowEl('墨启动时', hintEl('无外部打开请求时生效'), startupSel))
  const autosave = document.createElement('select')
  for (const secs of [0, 10, 30, 60]) {
    const o = document.createElement('option')
    o.value = String(secs)
    o.textContent = secs === 0 ? '关闭' : `${secs} 秒`
    autosave.appendChild(o)
  }
  gGeneral.appendChild(rowEl('自动保存', hintEl('每 N 秒按周期自动保存；连续打字也会写入，不会一直等停笔。没有路径的新文档不会弹出另存为。'), autosave))
  const recordRecent = switchEl(() => prefs.recordRecent, (v) => {
    prefs.recordRecent = v
    h.onPrefsChange(prefs)
  })
  gGeneral.appendChild(rowEl('记录最近打开的文件', hintEl('供命令面板与启动恢复使用'), recordRecent))
  appPane.appendChild(gGeneral)

  const gDocTags = group('添加标签')
  gDocTags.id = 'settings-doc-tags'
  const docTagsHint = document.createElement('p')
  docTagsHint.className = 'settings-hint-block'
  docTagsHint.textContent = '标签在点「完成」时写入当前文档开头（可撤销）；取消或关闭不会修改文件与标签。'
  gDocTags.appendChild(docTagsHint)
  const docTagsRow = document.createElement('div')
  docTagsRow.className = 'settings-doc-tags'
  gDocTags.appendChild(docTagsRow)
  const docTagsEmpty = document.createElement('p')
  docTagsEmpty.className = 'settings-hint-block'
  docTagsEmpty.textContent = '请先打开并保存一篇笔记，再添加标签。'
  gDocTags.appendChild(docTagsEmpty)
  appPane.appendChild(gDocTags)

  type DocTagState = { path: string; title: string; tags: string[] }
  let docTagState: DocTagState | null = null
  let docTagDirty = false
  let docTagError = ''

  function paintDocTags(forceReload = false): void {
    if (forceReload || !docTagState) {
      const cur = h.onGetDocTags()
      docTagState = cur ? { path: cur.path, title: cur.title, tags: [...cur.tags] } : null
      docTagDirty = false
      docTagError = ''
    }
    const cur = docTagState
    docTagsRow.replaceChildren()
    if (!cur) {
      docTagsEmpty.hidden = false
      docTagsRow.hidden = true
      return
    }
    docTagsEmpty.hidden = true
    docTagsRow.hidden = false
    const title = document.createElement('div')
    title.className = 'settings-doc-tags-title'
    title.textContent = cur.title || '当前笔记'
    docTagsRow.appendChild(title)
    const chips = document.createElement('div')
    chips.className = 'settings-doc-tags-chips'
    for (const tag of cur.tags) {
      const chip = document.createElement('button')
      chip.type = 'button'
      chip.className = 'settings-tag-chip'
      chip.textContent = `#${tag}`
      chip.title = '移除标签'
      chip.onclick = () => {
        cur.tags = removeTag(cur.tags, tag)
        docTagDirty = true
        docTagError = ''
        markDirty()
        paintDocTags()
      }
      chips.appendChild(chip)
    }
    const input = document.createElement('input')
    input.className = 'settings-tag-input'
    input.placeholder = '输入标签后回车'
    input.setAttribute('aria-label', '添加标签')
    input.onkeydown = (e) => {
      if (e.key !== 'Enter') return
      e.preventDefault()
      const res = addTag(cur.tags, input.value)
      if (res.error) {
        docTagError = res.error
        paintDocTags()
        requestAnimationFrame(() => docTagsRow.querySelector<HTMLInputElement>('.settings-tag-input')?.focus())
        return
      }
      if (res.tags.length !== cur.tags.length) {
        cur.tags = res.tags
        docTagDirty = true
        docTagError = ''
        markDirty()
      }
      input.value = ''
      paintDocTags()
      requestAnimationFrame(() => docTagsRow.querySelector<HTMLInputElement>('.settings-tag-input')?.focus())
    }
    chips.appendChild(input)
    docTagsRow.appendChild(chips)
    if (docTagError) {
      const err = document.createElement('p')
      err.className = 'settings-tag-error'
      err.setAttribute('role', 'alert')
      err.textContent = docTagError
      docTagsRow.appendChild(err)
    }
    const note = document.createElement('p')
    note.className = 'settings-note'
    note.textContent = '标签随 Markdown 文首 front matter 带走；星标只是本机笔记库的标记。'
    docTagsRow.appendChild(note)
  }

  // ---- 外观 / 工作区 ----
  const gWorkspace = group('窗口布局')
  const sidebarSwitch = switchEl(() => prefs.showSidebar, (v) => {
    prefs.showSidebar = v
    h.onPrefsChange(prefs)
  })
  gWorkspace.appendChild(rowEl('显示书架', hintEl('左侧笔记树；关闭即简洁模式，只留正文。大纲在右侧停靠栏，用编辑器右上角的大纲图标打开。'), sidebarSwitch))
  const statusbarSwitch = switchEl(() => prefs.showStatusbar, (v) => {
    prefs.showStatusbar = v
    h.onPrefsChange(prefs)
  })
  gWorkspace.appendChild(rowEl('显示状态栏', hintEl('底部字数与模式'), statusbarSwitch))
  appPane.appendChild(gWorkspace)

  // ---- 编辑器 ----
  const gEditor = group('编辑行为')
  const spell = switchEl(() => prefs.spellcheck, (v) => {
    prefs.spellcheck = v
    h.onPrefsChange(prefs)
  })
  gEditor.appendChild(rowEl('拼写检查', hintEl('空闲时检查。自带一小份中文易错词；整篇中文还要系统词典。代码和公式不查。'), spell))
  const fold = switchEl(() => prefs.foldMarks !== false, (v) => {
    prefs.foldMarks = v
    h.onPrefsChange(prefs)
  })
  gEditor.appendChild(rowEl('行内标记在光标离开后收起', hintEl('默认开。自动保存的间隔在「通用」。字体和版心在「外观」，只改当前这篇。'), fold))
  const modeRow = document.createElement('span')
  modeRow.className = 'quick-export'
  const modeButtons: { id: 'focus' | 'typewriter' | 'zen'; el: HTMLButtonElement }[] = []
  for (const [id, label] of [
    ['focus', '专注'],
    ['typewriter', '打字机'],
    ['zen', '禅'],
  ] as const) {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = label
    b.onclick = () => {
      h.onEditorAction(id)
      paintEditorModes()
    }
    modeRow.appendChild(b)
    modeButtons.push({ id, el: b })
  }
  function paintEditorModes(): void {
    const m = h.getEditorModes()
    for (const b of modeButtons) {
      const on = m[b.id]
      b.el.classList.toggle('on', on)
      b.el.setAttribute('aria-pressed', on ? 'true' : 'false')
    }
  }
  gEditor.appendChild(rowEl('写作视图', hintEl('状态栏右侧常驻；禅会收起书架、顶栏、大纲与状态栏。'), modeRow))
  appPane.appendChild(gEditor)

  // ---- 图像：本地图片 + 图床 ----
  const gImages = group('本地图片')
  const imgFolder = document.createElement('input')
  imgFolder.type = 'text'
  imgFolder.placeholder = './assets'
  imgFolder.className = 'settings-input'
  gImages.appendChild(rowEl('图片保存位置', hintEl('相对文档目录，空 = 默认'), imgFolder))
  const autoUpload = switchEl(() => prefs.autoUpload, (v) => {
    prefs.autoUpload = v
    h.onPrefsChange(prefs)
  })
  gImages.appendChild(rowEl('粘贴图片时自动上传到图床', hintEl('需先配置下方云端图片'), autoUpload))
  appPane.appendChild(gImages)

  const gS3 = document.createElement('section')
  gS3.className = 'settings-group settings-s3'
  const s3Head = document.createElement('div')
  s3Head.className = 'settings-s3-head'
  const s3Label = document.createElement('p')
  s3Label.className = 'settings-group-label'
  s3Label.textContent = '图床只上传图片'
  const s3Badge = document.createElement('span')
  s3Badge.className = 'settings-badge'
  s3Head.appendChild(s3Label)
  s3Head.appendChild(s3Badge)
  gS3.appendChild(s3Head)
  const s3Lead = document.createElement('p')
  s3Lead.className = 'settings-note'
  s3Lead.textContent = '粘贴图片默认存在文档旁边。图床是写作之外的功能，要自己的预签名地址才上传。'
  gS3.appendChild(s3Lead)
  const s3Details = document.createElement('details')
  s3Details.className = 'settings-details'
  const s3Sum = document.createElement('summary')
  s3Sum.textContent = '使用自己的图床（写作之外）'
  s3Details.appendChild(s3Sum)

  const s3Endpoint = s3Field('预签名服务地址', 'https://api.example.com/presign')
  const s3Bucket = s3Field('存储桶（Bucket）', 'my-bucket')
  const s3Region = s3Field('区域（Region）', 'ap-northeast-1')
  const s3Public = s3Field('公开访问 URL 前缀', 'https://cdn.example.com')
  s3Details.appendChild(s3Endpoint.el)
  const s3Grid = document.createElement('div')
  s3Grid.className = 'settings-field-grid'
  s3Grid.appendChild(s3Bucket.el)
  s3Grid.appendChild(s3Region.el)
  s3Details.appendChild(s3Grid)
  s3Details.appendChild(s3Public.el)

  const s3Note = document.createElement('p')
  s3Note.className = 'settings-note'
  s3Note.textContent = '用于粘贴/插入图片时上传到对象存储。密钥只留在预签名服务，本地不存 AWS 密钥。'
  s3Details.appendChild(s3Note)

  const s3TestRow = document.createElement('div')
  s3TestRow.className = 'settings-test-row'
  const s3Test = document.createElement('button')
  s3Test.type = 'button'
  s3Test.className = 'settings-test'
  s3Test.textContent = '测试连接'
  const s3Result = document.createElement('span')
  s3Result.className = 'settings-test-result'
  s3TestRow.appendChild(s3Test)
  s3TestRow.appendChild(s3Result)
  s3Details.appendChild(s3TestRow)
  gS3.appendChild(s3Details)
  appPane.appendChild(gS3)

  // ---- 文件：笔记目录 + 云同步 + 版本 ----
  const gVault = group('笔记目录')
  const notesRootLabel = document.createElement('span')
  notesRootLabel.className = 'settings-path'
  notesRootLabel.textContent = '还没选择。选一个文件夹后，侧栏会显示里面的笔记。'
  const notesRootBtn = document.createElement('button')
  notesRootBtn.type = 'button'
  notesRootBtn.className = 'settings-inline-action'
  notesRootBtn.textContent = '选择笔记库…'
  notesRootBtn.onclick = () => {
    void h.onPickNotesRoot().then((p) => {
      if (!p) return
      notesRoot = p
      notesRootLabel.textContent = p
      paintSyncState()
      markDirty()
    })
  }
  const notesRootCtl = document.createElement('span')
  notesRootCtl.className = 'settings-path-ctl'
  notesRootCtl.appendChild(notesRootLabel)
  notesRootCtl.appendChild(notesRootBtn)
  gVault.appendChild(rowEl('本地笔记库', hintEl('换笔记库不会改下面的同步文件夹。笔记库是写作之外的功能。'), notesRootCtl))
  appPane.appendChild(gVault)

  const syncDetails = document.createElement('section')
  syncDetails.className = 'settings-group settings-sync'
  const syncHead = document.createElement('div')
  syncHead.className = 'settings-s3-head'
  const syncSummaryText = document.createElement('p')
  syncSummaryText.className = 'settings-group-label'
  syncSummaryText.textContent = '自建对象存储（删除会双向传播）'
  const syncBadge = document.createElement('span')
  syncBadge.className = 'settings-badge'
  syncHead.appendChild(syncSummaryText)
  syncHead.appendChild(syncBadge)
  syncDetails.appendChild(syncHead)
  const syncBody = document.createElement('div')
  syncBody.className = 'settings-sync-body'
  syncDetails.appendChild(syncBody)

  let syncEnabledOn = false
  let syncAutoOn = false
  let syncHasSecret = false
  let deleteAck = false
  let secretInFile = false
  const ackBox = document.createElement('input')
  ackBox.type = 'checkbox'
  ackBox.onchange = () => {
    deleteAck = ackBox.checked
    if (!deleteAck) {
      syncEnabledOn = false
      syncAutoOn = false
    }
    paintSyncState()
  }
  const enableHint = hintEl('手动或自动同步当前 Markdown')
  const autoHint = hintEl('只同步当前文档的内容变更，不传播删除。')
  const syncEnable = switchEl(() => syncEnabledOn, (v) => {
    if (!deleteAck) return
    syncEnabledOn = v
    if (!v) syncAutoOn = false
    paintSyncState()
  })
  syncBody.appendChild(rowEl('我知道删除会双向传播', hintEl('自动同步只传播内容变更，删除仍要确认。'), ackBox))
  syncBody.appendChild(rowEl('启用笔记同步', enableHint, syncEnable))
  const syncAuto = switchEl(() => syncAutoOn, (v) => {
    if (!deleteAck || !syncEnabledOn) return
    syncAutoOn = v
    paintSyncState()
  })
  syncBody.appendChild(rowEl('保存后自动同步', autoHint, syncAuto))
  const secretFileNote = document.createElement('p')
  secretFileNote.className = 'settings-note'
  secretFileNote.textContent = '将保存在本机设置文件中'
  secretFileNote.hidden = true

  const syncCloud = document.createElement('div')
  syncCloud.hidden = true
  const syncRoot = syncField('同步文件夹', '')
  const syncRootBtn = document.createElement('button')
  syncRootBtn.type = 'button'
  syncRootBtn.className = 'settings-inline-action'
  syncRootBtn.textContent = '选择同步文件夹…'
  syncRootBtn.title = '换同步文件夹不会改上面的笔记库'
  syncRootBtn.onclick = () => {
    void h.onPickSyncRoot().then((p) => {
      if (p) {
        syncRoot.input.value = p
        paintSyncState()
      }
    })
  }
  syncRoot.el.appendChild(syncRootBtn)
  const syncEndpoint = syncField('服务地址', '')
  const syncBucket = syncField('存储桶', '')
  const syncRegion = syncField('区域', '')
  const syncPrefix = syncField('路径前缀', '')
  const syncAccess = syncField('访问密钥', '')
  const syncSecret = syncField('私密密钥', '已保存在系统钥匙串时留空', 'password')
  syncCloud.appendChild(secretFileNote)
  syncCloud.appendChild(syncRoot.el)
  syncCloud.appendChild(syncEndpoint.el)
  const syncGrid = document.createElement('div')
  syncGrid.className = 'settings-field-grid'
  syncGrid.appendChild(syncBucket.el)
  syncGrid.appendChild(syncRegion.el)
  syncCloud.appendChild(syncGrid)
  syncCloud.appendChild(syncPrefix.el)
  syncCloud.appendChild(syncAccess.el)
  syncCloud.appendChild(syncSecret.el)

  const syncNote = document.createElement('p')
  syncNote.className = 'settings-note'
  syncNote.textContent =
    '这是你自己的对象存储，不是网盘。删除会在本地和远端两边一起发生。换同步文件夹不会改笔记库。'
  syncCloud.appendChild(syncNote)

  const syncTestRow = document.createElement('div')
  syncTestRow.className = 'settings-test-row'
  const syncTest = document.createElement('button')
  syncTest.type = 'button'
  syncTest.className = 'settings-test'
  syncTest.textContent = '测试连接'
  const syncResult = document.createElement('span')
  syncResult.className = 'settings-test-result'
  syncTestRow.appendChild(syncTest)
  syncTestRow.appendChild(syncResult)
  syncCloud.appendChild(syncTestRow)
  syncBody.appendChild(syncCloud)
  appPane.appendChild(syncDetails)

  const gHistory = group('版本与回收站')
  gHistory.classList.add('settings-history')
  const historySplit = document.createElement('p')
  historySplit.className = 'settings-note'
  historySplit.textContent = '删文件进墨的应用数据回收站（可在应用内恢复，不进系统废纸篓）。删版本进版本回收站，不占下面的份数，可以再放回。同步里的删除会在本地和远端一起发生。'
  gHistory.appendChild(historySplit)
  const historyLimit = document.createElement('select')
  for (const n of [50, 100, 200, 500]) {
    const o = document.createElement('option')
    o.value = String(n)
    o.textContent = `${n} 版`
    historyLimit.appendChild(o)
  }
  const historyDays = document.createElement('select')
  for (const [value, label] of [
    ['0', '永久'],
    ['30', '30 天'],
    ['90', '90 天'],
    ['365', '365 天'],
  ]) {
    const o = document.createElement('option')
    o.value = value
    o.textContent = label
    historyDays.appendChild(o)
  }
  gHistory.appendChild(rowEl('每个文件保留', hintEl('只数还留着的版本。回收站里的不占名额，也不会被份数挤掉。'), historyLimit))
  gHistory.appendChild(rowEl('保留时长', hintEl('超过天数的旧版本清理'), historyDays))
  appPane.appendChild(gHistory)

  // ---- 导出 ----
  const gExport = group('导出')
  const exportSel = document.createElement('select')
  for (const [value, label] of [
    ['html', '网页（HTML）'],
    ['pdf', 'PDF 文档'],
    ['png', '长图（PNG）'],
  ]) {
    const o = document.createElement('option')
    o.value = value
    o.textContent = label
    exportSel.appendChild(o)
  }
  exportSel.onchange = () => {
    prefs.exportFormat = exportSel.value as SettingsPrefs['exportFormat']
    h.onPrefsChange(prefs)
  }
  gExport.appendChild(rowEl('默认格式', hintEl('更多菜单里的快速导出'), exportSel))
  const quick = document.createElement('span')
  quick.className = 'quick-export'
  const quickLabels = { html: '网页', pdf: 'PDF', png: '长图' } as const
  for (const kind of ['html', 'pdf', 'png'] as const) {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = quickLabels[kind]
    b.title = `导出${quickLabels[kind]}`
    b.onclick = () => h.onQuickExport(kind)
    quick.appendChild(b)
  }
  gExport.appendChild(rowEl('快速导出', hintEl('直接选择保存位置'), quick))
  const exportBtn = document.createElement('button')
  exportBtn.type = 'button'
  exportBtn.className = 'settings-reset'
  exportBtn.textContent = '打开导出面板…'
  exportBtn.onclick = () => h.onOpenExport()
  gExport.appendChild(rowEl('导出文档', null, exportBtn))
  const paperSel = document.createElement('select')
  for (const [value, label] of [
    ['A4', 'A4'],
    ['Letter', 'Letter'],
  ] as const) {
    const o = document.createElement('option')
    o.value = value
    o.textContent = label
    paperSel.appendChild(o)
  }
  paperSel.value = localStorage.getItem('md-pdf-paper') === 'Letter' ? 'Letter' : 'A4'
  paperSel.onchange = () => localStorage.setItem('md-pdf-paper', paperSel.value)
  const marginSel = document.createElement('select')
  for (const m of ['12mm', '16mm', '20mm', '24mm']) {
    const o = document.createElement('option')
    o.value = m
    o.textContent = m
    marginSel.appendChild(o)
  }
  const savedMargin = localStorage.getItem('md-pdf-margin')
  marginSel.value = savedMargin && ['12mm', '16mm', '20mm', '24mm'].includes(savedMargin) ? savedMargin : '16mm'
  marginSel.onchange = () => localStorage.setItem('md-pdf-margin', marginSel.value)
  const paperRow = document.createElement('span')
  paperRow.className = 'settings-path-ctl'
  paperRow.append(paperSel, marginSel)
  gExport.appendChild(rowEl('PDF 纸张与边距', hintEl('打印与导出 PDF 都沿用这里（macOS 导出 PDF 走系统打印面板，选「存储为 PDF」，不再固定 A4）。'), paperRow))
  appPane.appendChild(gExport)

  // ---- 分区导航（对齐 Inkora：通用 / 外观 / 编辑器 / 图像 / 文件 / 导出）----
  const categories: { id: string; label: string; hint: string; items: HTMLElement[] }[] = [
    { id: 'general', label: '通用', hint: '启动、自动保存、标签', items: [gGeneral, gDocTags] },
    { id: 'appearance', label: '外观', hint: '字号、版心、栏宽', items: [gAppearance, gWorkspace] },
    { id: 'editor', label: '编辑器', hint: '拼写检查', items: [gEditor] },
    { id: 'images', label: '图像', hint: '本地图片、云端图床', items: [gImages, gS3] },
    { id: 'files', label: '文件', hint: '笔记库、对象存储、本机版本', items: [gVault, syncDetails, gHistory] },
    { id: 'export', label: '导出', hint: '默认格式、快速导出', items: [gExport] },
  ]
  const categoriesEl: HTMLElement[] = []
  const navButtons: HTMLButtonElement[] = []
  let activeCategory = 'general'
  const categoryAlias: Record<string, string> = {
    sync: 'files',
    history: 'files',
    // 旧「文件与图片」拆成图像 / 文件；深链到图像更贴近图床配置
    images: 'images',
  }

  for (const cat of categories) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'settings-nav-item'
    btn.dataset.category = cat.id
    const label = document.createElement('span')
    label.className = 'settings-nav-label'
    label.textContent = cat.label
    const hint = document.createElement('span')
    hint.className = 'settings-nav-hint'
    hint.textContent = cat.hint
    btn.appendChild(label)
    btn.appendChild(hint)
    btn.onclick = () => setCategory(cat.id)
    nav.appendChild(btn)
    navButtons.push(btn)

    const section = document.createElement('section')
    section.className = 'settings-category'
    section.dataset.category = cat.id
    const catHead = document.createElement('div')
    catHead.className = 'settings-category-head'
    const h2 = document.createElement('h2')
    h2.textContent = cat.label
    catHead.appendChild(h2)
    section.appendChild(catHead)
    for (const item of cat.items) section.appendChild(item)
    if (cat.id === 'files') {
      const openTrash = document.createElement('button')
      openTrash.type = 'button'
      openTrash.className = 'settings-reset'
      openTrash.textContent = '打开回收站…'
      openTrash.onclick = () => {
        el.hidden = true
        h.onOpenTrash()
      }
      section.appendChild(rowEl('文件回收站', hintEl('恢复或彻底删除已删除的文件'), openTrash))
    }
    body.appendChild(section)
    categoriesEl.push(section)
  }

  function setCategory(id: string): void {
    const resolved = categoryAlias[id] ?? id
    activeCategory = categories.some((c) => c.id === resolved) ? resolved : 'general'
    for (const b of navButtons) {
      const on = b.dataset.category === activeCategory
      b.classList.toggle('active', on)
      b.setAttribute('aria-current', on ? 'page' : 'false')
    }
    for (const section of categoriesEl) {
      section.hidden = section.dataset.category !== activeCategory
    }
    body.scrollTop = 0
  }

  // ---- 底部 ----
  const foot = document.createElement('div')
  foot.className = 'settings-page-foot'
  const note = document.createElement('span')
  note.className = 'settings-page-note'
  note.textContent = '设置保存在本机'
  const actions = document.createElement('div')
  actions.className = 'settings-actions'
  const resetBtn = document.createElement('button')
  resetBtn.type = 'button'
  resetBtn.className = 'settings-reset'
  resetBtn.textContent = '重置应用设置'
  resetBtn.id = 'settings-reset'
  resetBtn.onclick = () => {
    void askInApp('把应用设置恢复为默认值？阅读排版不会被重置。点完成才会写入。', '恢复默认').then((ok) => {
      if (!ok) return
      resetApp()
      markDirty()
    })
  }
  const saveBtn = document.createElement('button')
  saveBtn.type = 'button'
  saveBtn.className = 'settings-save'
  saveBtn.textContent = '完成'
  saveBtn.onclick = () => finish()
  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'settings-reset'
  cancelBtn.textContent = '取消'
  cancelBtn.onclick = () => abandon()
  actions.appendChild(resetBtn)
  actions.appendChild(cancelBtn)
  actions.appendChild(saveBtn)
  foot.appendChild(note)
  foot.appendChild(actions)
  el.appendChild(foot)

  let prefs: SettingsPrefs = { ...h.getPrefs() }
  let defaultFontSize = 16.5
  let s3TestSeq = 0
  let settingsDirty = false
  let openedSnap: { settings: Settings; prefs: SettingsPrefs; reading: ReadingView } | null = null

  function updateDirty(): void {
    note.textContent = settingsDirty ? '有未保存更改 · 完成才写入，Esc 放弃' : '完成才写入。Esc 放弃这次修改'
    note.classList.toggle('has-unsaved', settingsDirty)
    saveBtn.classList.toggle('has-unsaved', settingsDirty)
  }

  function markDirty(): void {
    if (settingsDirty) return
    settingsDirty = true
    updateDirty()
  }

  el.addEventListener('input', markDirty)
  el.addEventListener('change', markDirty)
  el.addEventListener('click', (e) => {
    const target = e.target as HTMLElement
    if (target.closest('.switch')) markDirty()
  })

  function group(labelText: string): HTMLElement {
    const g = document.createElement('section')
    g.className = 'settings-group'
    const l = document.createElement('p')
    l.className = 'settings-group-label'
    l.textContent = labelText
    g.appendChild(l)
    return g
  }

  function hintEl(text: string): HTMLElement {
    const s = document.createElement('span')
    s.className = 'hint'
    s.textContent = text
    return s
  }

  function rowEl(labelText: string, hint: HTMLElement | null, control: HTMLElement): HTMLElement {
    const row = document.createElement('div')
    row.className = 'settings-row'
    const label = document.createElement('span')
    label.textContent = labelText
    if (hint) label.appendChild(hint)
    row.appendChild(label)
    row.appendChild(control)
    return row
  }

  function s3Field(labelText: string, placeholder: string): { el: HTMLElement; input: HTMLInputElement } {
    const wrap = document.createElement('div')
    wrap.className = 'settings-field'
    const label = document.createElement('label')
    const l = document.createElement('span')
    l.textContent = labelText
    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'settings-input settings-input-wide'
    input.placeholder = placeholder
    input.spellcheck = false
    label.appendChild(l)
    label.appendChild(input)
    wrap.appendChild(label)
    input.addEventListener('input', () => {
      s3Result.textContent = '未测试'
      s3Result.className = 'settings-test-result'
      paintS3State()
    })
    return { el: wrap, input }
  }

  function syncField(
    labelText: string,
    placeholder: string,
    type: 'text' | 'password' = 'text',
  ): { el: HTMLElement; input: HTMLInputElement } {
    const wrap = document.createElement('div')
    wrap.className = 'settings-field'
    const label = document.createElement('label')
    const l = document.createElement('span')
    l.textContent = labelText
    const input = document.createElement('input')
    input.type = type
    input.className = 'settings-input settings-input-wide'
    input.placeholder = placeholder
    input.spellcheck = false
    input.autocomplete = 'off'
    label.appendChild(l)
    label.appendChild(input)
    wrap.appendChild(label)
    input.addEventListener('input', paintSyncState)
    return { el: wrap, input }
  }

  function switchEl(get: () => boolean, set: (v: boolean) => void): HTMLButtonElement {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'switch'
    b.setAttribute('role', 'switch')
  b.onclick = () => {
    if (b.disabled) return
    const next = !get()
    set(next)
    paintSwitch(b, get())
  }
    return b
  }

  function paintSwitch(b: HTMLButtonElement, on: boolean): void {
    b.classList.toggle('on', on)
    b.setAttribute('aria-checked', on ? 'true' : 'false')
  }

  function paintPrefs(): void {
    paintSwitch(sidebarSwitch, prefs.showSidebar)
    paintSwitch(statusbarSwitch, prefs.showStatusbar)
    paintSwitch(spell, prefs.spellcheck)
    paintSwitch(autoUpload, prefs.autoUpload)
    paintSwitch(recordRecent, prefs.recordRecent)
    startupSel.value = prefs.startup
    exportSel.value = prefs.exportFormat
  }

  function readS3(): Settings['s3'] {
    return {
      endpoint: s3Endpoint.input.value.trim(),
      bucket: s3Bucket.input.value.trim(),
      region: s3Region.input.value.trim(),
      public_base: s3Public.input.value.trim(),
    }
  }

  function paintS3State(): void {
    const cfg = readS3()
    const configured = !!cfg.endpoint && !!cfg.bucket && !!cfg.region
    s3Badge.textContent = configured ? '已配置' : '未配置'
    s3Badge.classList.toggle('on', configured)
    s3Test.disabled = !configured
    autoUpload.disabled = !configured
    if (!configured) paintSwitch(autoUpload, false)
    else paintSwitch(autoUpload, prefs.autoUpload)
  }

  function readSync(): Settings['sync'] {
    return {
      enabled: syncEnabledOn,
      auto: syncAutoOn,
      endpoint: syncEndpoint.input.value.trim(),
      bucket: syncBucket.input.value.trim(),
      region: syncRegion.input.value.trim(),
      prefix: syncPrefix.input.value.trim(),
      root: syncRoot.input.value.trim(),
      access_key: syncAccess.input.value.trim(),
      secret_key: syncSecret.input.value,
      has_secret: syncHasSecret || !!syncSecret.input.value,
      secret_in_file: secretInFile,
      delete_ack: deleteAck,
    }
  }

  function paintSyncState(): void {
    const cfg = readSync()
    const testable =
      !!cfg.endpoint && !!cfg.bucket && !!cfg.region && !!cfg.access_key && (!!cfg.secret_key || cfg.has_secret)
    const configured = testable && !!cfg.root
    syncBadge.textContent = cfg.enabled ? (configured ? '已启用' : '配置不完整') : '未启用'
    syncBadge.classList.toggle('on', cfg.enabled && configured)
    paintSwitch(syncEnable, syncEnabledOn)
    paintSwitch(syncAuto, syncAutoOn)
    const gate = '先勾选「我知道删除会双向传播」。'
    syncEnable.disabled = !deleteAck
    syncAuto.disabled = !deleteAck || !cfg.enabled
    enableHint.textContent = deleteAck ? '手动或自动同步当前 Markdown' : gate
    autoHint.textContent = !deleteAck ? gate : cfg.enabled ? '只同步当前文档的内容变更，不传播删除。' : '先打开「启用笔记同步」。'
    syncCloud.hidden = !cfg.enabled
    syncTest.disabled = !testable
  }

  syncTest.onclick = () => {
    syncTest.disabled = true
    syncTest.textContent = '测试中…'
    syncResult.textContent = '测试中…'
    syncResult.className = 'settings-test-result'
    h.onTestSync(readSync())
      .then((msg) => {
        syncResult.textContent = msg
        syncResult.className = 'settings-test-result ok'
      })
      .catch((e) => {
        const msg = String(e?.message ?? e).replace(/^Error:\s*/, '')
        syncResult.textContent = msg
        syncResult.className = 'settings-test-result err'
      })
      .finally(() => {
        syncTest.disabled = false
        syncTest.textContent = '测试连接'
        paintSyncState()
      })
  }

  function resetApp(): void {
    prefs = {
      mode: 'detailed',
      colWidth: 744,
      spellcheck: false,
      autoUpload: true,
      showOutline: true,
      showSidebar: true,
      sidebarTab: 'files',
      sidebarWidth: 280,
      exportFormat: 'html',
      startup: 'last',
      recordRecent: true,
      showStatusbar: true,
      foldMarks: true,
    }
    imgFolder.value = ''
    autosave.value = '0'
    historyLimit.value = '100'
    historyDays.value = '0'
    s3Endpoint.input.value = ''
    s3Bucket.input.value = ''
    s3Region.input.value = ''
    s3Public.input.value = ''
    syncEnabledOn = false
    syncAutoOn = false
    syncHasSecret = false
    deleteAck = false
    ackBox.checked = false
    syncRoot.input.value = ''
    syncEndpoint.input.value = ''
    syncBucket.input.value = ''
    syncRegion.input.value = ''
    syncPrefix.input.value = ''
    syncAccess.input.value = ''
    syncSecret.input.value = ''
    syncResult.textContent = ''
    paintPrefs()
    paintS3State()
    paintSyncState()
    h.onPrefsChange(prefs)
  }

  let notesRoot = ''

  function collect(): Settings {
    return {
      font_size: defaultFontSize,
      image_folder: imgFolder.value.trim(),
      autosave_secs: Number(autosave.value) || 0,
      history_limit: Number(historyLimit.value) || 100,
      history_days: Number(historyDays.value) || 0,
      s3: readS3(),
      sync: readSync(),
      recent: [],
      notes_root: notesRoot,
    }
  }

  s3Test.onclick = () => {
    const seq = ++s3TestSeq
    s3Test.disabled = true
    s3Test.textContent = '测试中…'
    s3Result.textContent = '测试中…'
    s3Result.className = 'settings-test-result'
    h.onTestS3(readS3())
      .then((msg) => {
        if (seq !== s3TestSeq) return
        s3Result.textContent = msg
        s3Result.className = 'settings-test-result ok'
      })
      .catch((e) => {
        if (seq !== s3TestSeq) return
        const msg = String(e?.message ?? e).replace(/^Error:\s*/, '')
        s3Result.textContent = msg
        s3Result.className = 'settings-test-result err'
      })
      .finally(() => {
        if (seq !== s3TestSeq) return
        s3Test.disabled = false
        s3Test.textContent = '测试连接'
      })
  }

  function finish(): void {
    settingsDirty = false
    updateDirty()
    const changedTags =
      docTagState && docTagDirty ? { path: docTagState.path, tags: [...docTagState.tags] } : null
    h.onSave(collect(), changedTags)
  }

  function abandon(): void {
    const snap = openedSnap
    el.hidden = true
    setPageInert(false)
    if (settingsReturnFocus?.isConnected) settingsReturnFocus.focus({ preventScroll: true })
    if (snap) h.onAbandon(snap.settings, snap.prefs, snap.reading)
  }

  return {
    el,
    show(s: Settings, category?: string): void {
      openedSnap = {
        settings: JSON.parse(JSON.stringify(s)) as Settings,
        prefs: JSON.parse(JSON.stringify(h.getPrefs())) as SettingsPrefs,
        reading: JSON.parse(JSON.stringify(h.onGetReading())) as ReadingView,
      }
      if (category) activeCategory = category
      defaultFontSize = s.font_size > 0 ? s.font_size : 16.5
      prefs = { ...h.getPrefs() }
      imgFolder.value = s.image_folder ?? ''
      autosave.value = String(s.autosave_secs ?? 0)
      historyLimit.value = String(s.history_limit || 100)
      historyDays.value = String(s.history_days ?? 0)
      paintReading()
      s3Endpoint.input.value = s.s3?.endpoint ?? ''
      s3Bucket.input.value = s.s3?.bucket ?? ''
      s3Region.input.value = s.s3?.region ?? ''
      s3Public.input.value = s.s3?.public_base ?? ''
      s3Result.textContent = '未测试'
      s3Result.className = 'settings-test-result'
      syncEnabledOn = !!s.sync?.enabled
      syncAutoOn = !!s.sync?.auto
      syncHasSecret = !!s.sync?.has_secret || !!s.sync?.secret_key
      deleteAck = !!s.sync?.delete_ack
      ackBox.checked = deleteAck
      secretInFile = !!s.sync?.secret_in_file
      secretFileNote.hidden = !secretInFile
      syncSecret.input.placeholder = secretInFile ? '已写在本机设置文件' : '已保存在系统钥匙串时留空'
      syncRoot.input.value = s.sync?.root ?? ''
      syncEndpoint.input.value = s.sync?.endpoint ?? ''
      syncBucket.input.value = s.sync?.bucket ?? ''
      syncRegion.input.value = s.sync?.region ?? ''
      syncPrefix.input.value = s.sync?.prefix ?? ''
      syncAccess.input.value = s.sync?.access_key ?? ''
      syncSecret.input.value = s.sync?.secret_key ?? ''
      syncResult.textContent = '未测试'
      syncResult.className = 'settings-test-result'
      notesRoot = s.notes_root ?? ''
      notesRootLabel.textContent = notesRoot || '还没选择。选一个文件夹后，侧栏会显示里面的笔记。'
      paintPrefs()
      paintS3State()
      paintSyncState()
      docTagState = null
      docTagDirty = false
      docTagError = ''
      paintDocTags()
      paintEditorModes()
      setCategory(activeCategory)
      settingsDirty = false
      updateDirty()
      settingsReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
      setPageInert(true)
      el.hidden = false
      requestAnimationFrame(() => {
        navButtons.find((b) => b.dataset.category === activeCategory)?.focus({ preventScroll: true })
        if (activeCategory === 'general') {
          document.querySelector('#settings-doc-tags')?.scrollIntoView({ block: 'nearest' })
        }
      })
    },
    close(): void {
      el.hidden = true
      setPageInert(false)
      if (settingsReturnFocus?.isConnected) settingsReturnFocus.focus({ preventScroll: true })
    },
    /** 关闭、取消和 Esc 放弃这次修改。完成才写入。 */
    requestClose(): void {
      abandon()
    },
    refreshDocTags(): void {
      if (!docTagDirty) paintDocTags(true)
    },
    get visible(): boolean {
      return !el.hidden
    },
    collect,
  }
}

/** 当前文档的阅读排版浮层：和应用设置彻底分开。 */
export function createReadingPopover(h: ReadingPopoverHandlers) {
  const el = document.createElement('div')
  el.id = 'reading-popover'
  el.hidden = true
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-label', '阅读设置')

  const box = document.createElement('div')
  box.className = 'reading-popover-box'
  const head = document.createElement('div')
  head.className = 'reading-popover-head'
  const headText = document.createElement('div')
  const kicker = document.createElement('span')
  kicker.className = 'reading-kicker'
  kicker.textContent = '当前文档'
  const name = document.createElement('strong')
  name.className = 'reading-doc-name'
  headText.appendChild(kicker)
  headText.appendChild(name)
  const pin = document.createElement('button')
  pin.type = 'button'
  pin.className = 'reading-pin'
  pin.onclick = () => {
    docked = h.onToggleDock()
    paintDock()
  }
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'settings-page-close'
  close.textContent = '×'
  close.title = '关闭阅读设置'
  close.onclick = () => h.onClose()
  const headActions = document.createElement('span')
  headActions.className = 'reading-head-actions'
  headActions.appendChild(pin)
  headActions.appendChild(close)
  head.appendChild(headText)
  head.appendChild(headActions)

  const body = document.createElement('div')
  body.className = 'reading-popover-body'
  const g = document.createElement('div')
  g.className = 'reading-group'
  const fontLabel = document.createElement('div')
  fontLabel.className = 'reading-group-label'
  fontLabel.textContent = '正文字号'
  const fontSeg = document.createElement('div')
  fontSeg.className = 'reading-font-seg'
  const buttons: { value: number; el: HTMLButtonElement }[] = []
  for (const [value, label] of [
    [15, '小'],
    [16.5, '标准'],
    [18, '大'],
    [20, '特大'],
  ] as const) {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = label
    b.onclick = () => {
      reading = { ...reading, fontSize: value }
      paint()
      h.onChange({ ...reading })
    }
    fontSeg.appendChild(b)
    buttons.push({ value, el: b })
  }
  g.appendChild(fontLabel)
  g.appendChild(fontSeg)
  body.appendChild(g)

  const widthRow = document.createElement('label')
  widthRow.className = 'reading-row'
  const widthText = document.createElement('span')
  widthText.textContent = '版心宽度'
  const widthSel = document.createElement('select')
  for (const w of [680, 744, 820]) {
    const o = document.createElement('option')
    o.value = String(w)
    o.textContent = `${w}px`
    widthSel.appendChild(o)
  }
  widthSel.onchange = () => {
    reading = { ...reading, colWidth: Number(widthSel.value) }
    paint()
    h.onChange({ ...reading })
  }
  widthRow.appendChild(widthText)
  widthRow.appendChild(widthSel)
  body.appendChild(widthRow)

  const faceRow = document.createElement('label')
  faceRow.className = 'reading-row'
  const faceText = document.createElement('span')
  faceText.textContent = '正文字体'
  const fontFace = document.createElement('select')
  for (const [value, label] of [
    ['', '默认'],
    ['Songti SC, SimSun, serif', '宋体'],
    ['Georgia, "Iowan Old Style", serif', 'Georgia'],
    ['Palatino, "Palatino Linotype", serif', '帕拉提诺'],
    ['ui-sans-serif, sans-serif', '黑体'],
  ] as const) {
    const o = document.createElement('option')
    o.value = value
    o.textContent = label
    fontFace.appendChild(o)
  }
  fontFace.onchange = () => {
    reading = { ...reading, fontFamily: fontFace.value }
    paint()
    h.onChange({ ...reading })
  }
  faceRow.appendChild(faceText)
  faceRow.appendChild(fontFace)
  body.appendChild(faceRow)

  const lhRow = document.createElement('label')
  lhRow.className = 'reading-row'
  const lhText = document.createElement('span')
  lhText.textContent = '行距'
  const lh = document.createElement('input')
  lh.type = 'range'
  lh.min = '1.4'
  lh.max = '2.2'
  lh.step = '0.1'
  let lhTimer = 0
  lh.oninput = () => {
    clearTimeout(lhTimer)
    lhTimer = window.setTimeout(() => {
      reading = { ...reading, lineHeight: Number(lh.value) }
      paint()
      h.onChange({ ...reading })
    }, 80)
  }
  lhRow.appendChild(lhText)
  lhRow.appendChild(lh)
  body.appendChild(lhRow)

  const gapRow = document.createElement('label')
  gapRow.className = 'reading-row'
  const gapText = document.createElement('span')
  gapText.textContent = '段间距'
  const gap = document.createElement('input')
  gap.type = 'range'
  gap.min = '8'
  gap.max = '36'
  gap.step = '2'
  let gapTimer = 0
  gap.oninput = () => {
    clearTimeout(gapTimer)
    gapTimer = window.setTimeout(() => {
      reading = { ...reading, paraGap: Number(gap.value) }
      paint()
      h.onChange({ ...reading })
    }, 80)
  }
  gapRow.appendChild(gapText)
  gapRow.appendChild(gap)
  body.appendChild(gapRow)

  const preview = document.createElement('div')
  preview.className = 'reading-preview'
  const previewLabel = document.createElement('span')
  previewLabel.className = 'reading-preview-label'
  previewLabel.textContent = '排版预览'
  const previewText = document.createElement('p')
  previewText.className = 'reading-preview-text'
  previewText.textContent = '正文示例：一行字，两行字，看看当前字号和版心的阅读节奏。'
  const previewMeta = document.createElement('span')
  previewMeta.className = 'reading-preview-meta'
  preview.appendChild(previewLabel)
  preview.appendChild(previewText)
  preview.appendChild(previewMeta)
  body.appendChild(preview)

  const foot = document.createElement('div')
  foot.className = 'reading-popover-foot'
  const note = document.createElement('span')
  note.textContent = '只影响当前文档；切换文件各自恢复'
  const reset = document.createElement('button')
  reset.type = 'button'
  reset.className = 'settings-reset'
  reset.textContent = '恢复默认'
  reset.onclick = () => {
    reading = { ...h.getDefaults() }
    paint()
    h.onReset()
  }
  foot.appendChild(note)
  foot.appendChild(reset)
  box.appendChild(head)
  box.appendChild(body)
  box.appendChild(foot)
  el.appendChild(box)

  let reading = h.getReading()
  let docked = h.isDocked()

  function paintDock(): void {
    pin.textContent = docked ? '浮动' : '停靠'
    pin.title = docked ? '改为浮动面板' : '停靠到编辑区右侧'
  }

  function paint(): void {
    docked = h.isDocked()
    paintDock()
    for (const b of buttons) b.el.classList.toggle('on', b.value === reading.fontSize)
    widthSel.value = String(reading.colWidth)
    fontFace.value = reading.fontFamily || ''
    lh.value = String(reading.lineHeight || 1.8)
    gap.value = String(reading.paraGap || 18)
    previewText.style.fontSize = `${reading.fontSize}px`
    if (reading.fontFamily) previewText.style.fontFamily = reading.fontFamily
    const scale = reading.colWidth === 680 ? 82 : reading.colWidth === 744 ? 90 : 100
    previewText.style.width = `${scale}%`
    previewMeta.textContent = `${reading.fontSize}px · 版心 ${reading.colWidth}px`
  }

  return {
    el,
    show(): void {
      reading = { ...h.getReading() }
      name.textContent = h.getLabel()
      paint()
      el.hidden = false
    },
    refresh(): void {
      if (el.hidden) return
      reading = { ...h.getReading() }
      name.textContent = h.getLabel()
      paint()
    },
    close(): void {
      el.hidden = true
    },
    get visible(): boolean {
      return !el.hidden
    },
  }
}

/** 导出面板（HTML / PDF / PNG）。 */
export function createExportPanel(onPick: (kind: 'html' | 'pdf' | 'png' | 'docx') => void) {
  const el = document.createElement('div')
  el.id = 'export-panel'
  el.hidden = true
  const box = document.createElement('div')
  box.className = 'settings-box'
  const title = document.createElement('div')
  title.className = 'panel-title'
  title.textContent = '导出'
  box.appendChild(title)
  const desc = document.createElement('div')
  desc.className = 'settings-sub'
  desc.textContent = '导出 PDF 带当前配色、标题和目录（macOS 经系统打印面板选「存储为 PDF」，Windows/Linux 直接写文件）；HTML 自包含：内联样式/字体与本地图片，公式 KaTeX、图表 SVG。打印走系统对话框。'
  box.appendChild(desc)
  const actions = document.createElement('div')
  actions.className = 'settings-actions'
  const mk = (label: string, kind: 'html' | 'pdf' | 'png' | 'docx') => {
    const b = document.createElement('button')
    b.textContent = label
    b.onclick = () => {
      el.hidden = true
      onPick(kind)
    }
    actions.appendChild(b)
  }
  mk('导出 HTML', 'html')
  mk('导出 PDF', 'pdf')
  mk('导出 PNG', 'png')
  mk('导出 Word', 'docx')
  const close = document.createElement('button')
  close.textContent = '关闭'
  close.onclick = () => (el.hidden = true)
  actions.appendChild(close)
  box.appendChild(actions)
  el.appendChild(box)
  el.onclick = (e) => {
    if (e.target === el) el.hidden = true
  }
  return {
    el,
    show(): void {
      el.hidden = false
    },
    close(): void {
      el.hidden = true
    },
    get visible(): boolean {
      return !el.hidden
    },
  }
}

/** 右键菜单项。 */
export type ContextMenuItem =
  | { label: string; hint?: string; onPick: () => void }
  | { sep: true }

/**
 * 右键上下文菜单（段落命令 + 常用操作）。
 *
 * 按下菜单项时**不能**让焦点离开代理 textarea —— 焦点一丢，
 * 键盘输入就打到 body 上去了（用户会以为编辑器坏了）。
 * 所以这里在 mousedown 上 preventDefault。
 */
export function createContextMenu(items: ContextMenuItem[]) {
  const el = document.createElement('div')
  el.id = 'ctx-menu'
  el.hidden = true

  function fill(next: ContextMenuItem[]): void {
    el.textContent = ''
    for (const it of next) {
      if ('sep' in it) {
        const s = document.createElement('div')
        s.className = 'ctx-sep'
        el.appendChild(s)
        continue
      }
      const row = document.createElement('div')
      row.className = 'ctx-item'
      const label = document.createElement('span')
      label.textContent = it.label
      row.appendChild(label)
      if (it.hint) {
        const hint = document.createElement('span')
        hint.className = 'ctx-hint'
        hint.textContent = it.hint
        row.appendChild(hint)
      }
      row.onclick = () => {
        hide()
        it.onPick()
      }
      el.appendChild(row)
    }
  }
  fill(items)
  el.addEventListener('mousedown', (e) => e.preventDefault())

  function hide(): void {
    el.hidden = true
  }

  // 点外面 / 按 Esc / 滚动 → 关掉
  document.addEventListener('mousedown', (e) => {
    if (!el.hidden && !el.contains(e.target as Node)) hide()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hide()
  })
  window.addEventListener('scroll', hide, true)

  return {
    el,
    setItems: fill,
    /** 在屏幕坐标 (x, y) 处弹出（越界时往里收）。 */
    show(x: number, y: number): void {
      el.hidden = false
      el.style.left = '0px'
      el.style.top = '0px'
      const w = el.offsetWidth
      const h = el.offsetHeight
      el.style.left = `${Math.max(8, Math.min(x, window.innerWidth - w - 8))}px`
      el.style.top = `${Math.max(8, Math.min(y, window.innerHeight - h - 8))}px`
    },
    hide,
    get visible(): boolean {
      return !el.hidden
    },
  }
}

/** 上传队列面板（图片传到 S3 时的进度）。 */
export function createUploadPanel() {
  const el = document.createElement('div')
  el.id = 'upload-panel'
  el.hidden = true
  const title = document.createElement('div')
  title.className = 'panel-title'
  title.textContent = '上传队列'
  const list = document.createElement('div')
  list.className = 'upload-list'
  el.appendChild(title)
  el.appendChild(list)

  return {
    el,
    /** 更新队列：每项 {name, state, progress, error}。 */
    setTasks(tasks: { name: string; state: string; progress: number; error?: string }[]): void {
      list.textContent = ''
      el.hidden = tasks.length === 0
      for (const t of tasks) {
        const row = document.createElement('div')
        row.className = 'upload-row'
        const n = document.createElement('span')
        n.className = 'upload-name'
        n.textContent = t.name
        const s = document.createElement('span')
        s.className = 'upload-state'
        s.textContent = t.error ? `失败：${t.error}` : t.state
        row.appendChild(n)
        row.appendChild(s)
        list.appendChild(row)
      }
    },
  }
}

/** 历史版本记录（Rust `HistoryVersion`）。 */
export type HistoryVersionInfo = {
  id: string
  ts: number
  size: number
  source: string
}

export type HistoryPanelHandlers = {
  list: (path: string) => Promise<HistoryVersionInfo[]>
  read: (path: string, id: string) => Promise<string>
  restore: (path: string, id: string) => Promise<void>
  remove: (path: string, id: string) => Promise<void>
  trashed: (path: string) => Promise<HistoryVersionInfo[]>
  untrash: (path: string, id: string) => Promise<void>
  capture: (path: string) => Promise<void>
  current: (path: string) => Promise<string>
}

function historySize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function askText(message: string, value: string, okLabel: string): Promise<string | null> {
  return new Promise((resolve) => {
    const back = document.createElement('div')
    back.className = 'modal-back'
    const box = document.createElement('div')
    box.className = 'modal-box'
    const text = document.createElement('p')
    text.textContent = message
    const input = document.createElement('input')
    input.type = 'text'
    input.value = value
    input.style.width = '100%'
    const actions = document.createElement('div')
    actions.className = 'modal-actions'
    const finish = (v: string | null) => {
      back.remove()
      resolve(v)
    }
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.textContent = '取消'
    cancel.onclick = () => finish(null)
    const ok = document.createElement('button')
    ok.type = 'button'
    ok.textContent = okLabel
    ok.onclick = () => finish(input.value)
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') finish(input.value)
      if (e.key === 'Escape') finish(null)
    })
    actions.append(cancel, ok)
    box.append(text, input, actions)
    back.appendChild(box)
    document.body.appendChild(back)
    input.focus()
    input.select()
  })
}

export function askInApp(message: string, okLabel: string): Promise<boolean> {
  return new Promise((resolve) => {
    const back = document.createElement('div')
    back.className = 'modal-back'
    const box = document.createElement('div')
    box.className = 'modal-box'
    const text = document.createElement('p')
    text.textContent = message
    const actions = document.createElement('div')
    actions.className = 'modal-actions'
    const finish = (ok: boolean) => {
      back.remove()
      resolve(ok)
    }
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.textContent = '取消'
    cancel.onclick = () => finish(false)
    const ok = document.createElement('button')
    ok.type = 'button'
    ok.textContent = okLabel
    ok.onclick = () => finish(true)
    actions.append(cancel, ok)
    box.append(text, actions)
    back.appendChild(box)
    back.addEventListener('click', (e) => {
      if (e.target === back) finish(false)
    })
    document.body.appendChild(back)
  })
}

function historySource(source: string): string {
  if (source === 'manual') return '手动'
  if (source === 'save-as') return '另存前'
  return '保存前'
}

export type CommandItem = {
  id: string
  label: string
  hint?: string
  group: string
  run: () => void
}

/** 可搜索命令面板：Ctrl/Cmd+K。 */
export function createCommandPalette(initialCommands: CommandItem[]) {
  let commands = initialCommands
  const el = document.createElement('div')
  el.id = 'command-palette'
  el.hidden = true
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-label', '命令面板')

  const box = document.createElement('div')
  box.className = 'command-box'
  const title = document.createElement('p')
  title.className = 'command-title'
  title.textContent = '命令面板'
  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'command-input'
  input.placeholder = '搜索命令：设置、阅读、同步、历史…'
  input.spellcheck = false
  input.setAttribute('aria-label', '搜索命令')
  const list = document.createElement('div')
  list.className = 'command-list'
  list.setAttribute('role', 'listbox')
  const foot = document.createElement('div')
  foot.className = 'command-foot'
  foot.textContent = '↑↓ 选择 · Enter 执行 · Esc 关闭'
  box.appendChild(title)
  box.appendChild(input)
  box.appendChild(list)
  box.appendChild(foot)
  el.appendChild(box)

  let filtered: CommandItem[] = []
  let active = 0

  function close(): void {
    el.hidden = true
  }

  function run(item: CommandItem): void {
    close()
    item.run()
  }

  function render(): void {
    list.textContent = ''
    if (filtered.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'command-empty'
      empty.textContent = '没有匹配的命令'
      list.appendChild(empty)
      return
    }
    let lastGroup = ''
    filtered.forEach((item, i) => {
      if (item.group !== lastGroup) {
        lastGroup = item.group
        const g = document.createElement('p')
        g.className = 'command-group'
        g.textContent = item.group
        list.appendChild(g)
      }
      const row = document.createElement('button')
      row.type = 'button'
      row.className = 'command-row'
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', i === active ? 'true' : 'false')
      if (i === active) row.classList.add('active')
      const label = document.createElement('span')
      label.textContent = item.label
      row.appendChild(label)
      if (item.hint) {
        const hint = document.createElement('kbd')
        hint.textContent = item.hint
        row.appendChild(hint)
      }
      row.onclick = () => run(item)
      list.appendChild(row)
    })
    const selected = list.querySelectorAll('.command-row')[active] as HTMLElement | undefined
    selected?.scrollIntoView({ block: 'nearest' })
  }

  function filter(): void {
    const q = input.value.trim().toLowerCase()
    filtered = commands.filter((c) => {
      if (!q) return true
      return `${c.group} ${c.label} ${c.hint ?? ''}`.toLowerCase().includes(q)
    })
    active = 0
    render()
  }

  input.addEventListener('input', filter)
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      active = Math.min(filtered.length - 1, active + 1)
      render()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      active = Math.max(0, active - 1)
      render()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const item = filtered[active]
      if (item) run(item)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      close()
    }
  })
  el.addEventListener('mousedown', (e) => {
    if (e.target === el) close()
  })

  return {
    el,
    setCommands(next: CommandItem[]): void {
      commands = next
      if (!el.hidden) filter()
    },
    open(): void {
      el.hidden = false
      input.value = ''
      filter()
      requestAnimationFrame(() => input.focus())
    },
    close,
    get visible(): boolean {
      return !el.hidden
    },
  }
}

/** 版本历史弹窗：本地快照列表 + 源码预览 + 恢复。 */
export function createHistoryPanel(h: HistoryPanelHandlers) {
  const el = document.createElement('div')
  el.id = 'history-panel'
  el.hidden = true

  const box = document.createElement('div')
  box.className = 'history-box'
  const head = document.createElement('div')
  head.className = 'history-head'
  const headText = document.createElement('div')
  const title = document.createElement('h3')
  title.textContent = '版本历史'
  const sub = document.createElement('p')
  sub.className = 'history-sub'
  headText.appendChild(title)
  headText.appendChild(sub)
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'settings-close'
  close.textContent = '×'
  close.title = '关闭'
  close.onclick = () => hide()
  head.appendChild(headText)
  head.appendChild(close)

  const toolbar = document.createElement('div')
  toolbar.className = 'history-toolbar'
  const capture = document.createElement('button')
  capture.type = 'button'
  capture.className = 'history-action'
  capture.textContent = '保存当前版本'
  const refresh = document.createElement('button')
  refresh.type = 'button'
  refresh.className = 'history-action ghost'
  refresh.textContent = '刷新'
  const count = document.createElement('span')
  count.className = 'history-count'
  const bin = document.createElement('button')
  bin.type = 'button'
  bin.className = 'history-action ghost'
  bin.textContent = '版本回收站'
  let trashMode = false
  bin.onclick = () => {
    trashMode = !trashMode
    bin.textContent = trashMode ? '返回版本列表' : '版本回收站'
    void load()
  }
  toolbar.appendChild(capture)
  toolbar.appendChild(refresh)
  toolbar.appendChild(bin)
  toolbar.appendChild(count)

  const body = document.createElement('div')
  body.className = 'history-body'
  const list = document.createElement('div')
  list.className = 'history-list'
  const preview = document.createElement('div')
  preview.className = 'history-preview'
  preview.hidden = true
  const previewHead = document.createElement('div')
  previewHead.className = 'history-preview-head'
  const previewTitle = document.createElement('span')
  const previewRestore = document.createElement('button')
  previewRestore.type = 'button'
  previewRestore.className = 'history-action'
  previewRestore.textContent = '恢复此版本'
  const previewCompare = document.createElement('button')
  previewCompare.type = 'button'
  previewCompare.className = 'history-action ghost'
  previewCompare.textContent = '对比当前'
  const previewClose = document.createElement('button')
  previewClose.type = 'button'
  previewClose.className = 'history-action ghost'
  previewClose.textContent = '关闭预览'
  previewHead.appendChild(previewTitle)
  previewHead.appendChild(previewCompare)
  previewHead.appendChild(previewRestore)
  previewHead.appendChild(previewClose)
  const previewText = document.createElement('pre')
  previewText.className = 'history-preview-text'
  const compare = document.createElement('div')
  compare.className = 'history-compare'
  compare.hidden = true
  const compareLeft = document.createElement('pre')
  const compareRight = document.createElement('pre')
  compare.appendChild(compareLeft)
  compare.appendChild(compareRight)
  preview.appendChild(previewHead)
  preview.appendChild(previewText)
  preview.appendChild(compare)
  body.appendChild(list)
  body.appendChild(preview)

  const foot = document.createElement('div')
  foot.className = 'history-foot'
  const footNote = document.createElement('span')
  footNote.textContent = '版本只在本机 · 保留策略见设置'
  foot.appendChild(footNote)

  box.appendChild(head)
  box.appendChild(toolbar)
  box.appendChild(body)
  box.appendChild(foot)
  el.appendChild(box)

  let path = ''
  let versions: HistoryVersionInfo[] = []
  let previewId = ''

  function hide(): void {
    el.hidden = true
    preview.hidden = true
    compare.hidden = true
    previewId = ''
  }

  function dateLabel(ts: number): string {
    const d = new Date(ts)
    return d.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  }

  function render(previewTextValue = ''): void {
    list.textContent = ''
    count.textContent = versions.length ? `${versions.length} 个版本` : ''
    if (versions.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'history-empty'
      empty.textContent = trashMode
        ? '回收站里没有版本。删掉的版本会留在这里，可以放回。'
        : '还没有版本。保存一次当前文件后，下一次保存前会自动留一版。'
      list.appendChild(empty)
      return
    }
    for (const v of versions) {
      const row = document.createElement('div')
      row.className = 'history-row'
      if (v.id === previewId) row.classList.add('on')
      const when = document.createElement('span')
      when.className = 'history-time'
      when.textContent = dateLabel(v.ts)
      const meta = document.createElement('span')
      meta.className = 'history-meta'
      meta.textContent = `${historySource(v.source)} · ${historySize(v.size)}`
      const actions = document.createElement('span')
      actions.className = 'history-row-actions'
      const view = document.createElement('button')
      view.type = 'button'
      view.textContent = '预览'
      view.onclick = (e) => {
        e.stopPropagation()
        void openPreview(v.id)
      }
      const restore = document.createElement('button')
      restore.type = 'button'
      restore.textContent = '恢复'
      restore.onclick = (e) => {
        e.stopPropagation()
        void restoreVersion(v.id)
      }
      const del = document.createElement('button')
      del.type = 'button'
      del.textContent = trashMode ? '放回' : '删除'
      del.className = 'danger'
      del.onclick = (e) => {
        e.stopPropagation()
        if (trashMode) void putBack(v.id)
        else void removeVersion(v.id)
      }
      actions.appendChild(view)
      actions.appendChild(restore)
      actions.appendChild(del)
      row.appendChild(when)
      row.appendChild(meta)
      row.appendChild(actions)
      row.onclick = () => void openPreview(v.id)
      list.appendChild(row)
    }
    if (previewTextValue) previewText.textContent = previewTextValue
  }

  async function load(): Promise<void> {
    if (!path) return
    try {
      versions = trashMode ? await h.trashed(path) : await h.list(path)
      render()
    } catch (e) {
      versions = []
      list.textContent = ''
      const err = document.createElement('div')
      err.className = 'history-empty'
      err.textContent = `读取版本失败：${String(e)}`
      list.appendChild(err)
    }
  }

  async function openPreview(id: string): Promise<void> {
    try {
      previewId = id
      preview.hidden = false
      previewText.hidden = false
      compare.hidden = true
      previewTitle.textContent = '历史版本预览'
      const text = await h.read(path, id)
      if (previewId !== id) return
      previewText.textContent = text
      previewRestore.onclick = () => void restoreVersion(id)
      render()
    } catch (e) {
      footNote.textContent = `读取版本失败：${String(e)}`
    }
  }

  async function compareVersion(id: string): Promise<void> {
    try {
      const [oldText, nowText] = await Promise.all([h.read(path, id), h.current(path)])
      const left = oldText.split(/\r?\n/)
      const right = nowText.split(/\r?\n/)
      const renderSide = (target: HTMLElement, lines: string[], other: string[]) => {
        target.textContent = ''
        lines.forEach((line, i) => {
          const row = document.createElement('span')
          row.className = i < other.length && other[i] === line ? 'same' : 'changed'
          row.textContent = `${String(i + 1).padStart(4, ' ')}  ${line}\n`
          target.appendChild(row)
        })
      }
      renderSide(compareLeft, left, right)
      renderSide(compareRight, right, left)
      previewText.hidden = true
      compare.hidden = false
      previewTitle.textContent = '历史版本 ↔ 当前（左侧历史，右侧当前）'
    } catch (e) {
      footNote.textContent = `对比失败：${String(e)}`
    }
  }

  async function restoreVersion(id: string): Promise<void> {
    if (!(await askInApp('恢复这个版本？当前内容会变成未保存修改，可以撤销。', '恢复'))) return
    try {
      await h.restore(path, id)
      footNote.textContent = '恢复的版本还没有写入文件'
      preview.hidden = true
      previewId = ''
      await load()
    } catch (e) {
      footNote.textContent = `恢复失败：${String(e)}`
    }
  }

  async function removeVersion(id: string): Promise<void> {
    const ok = await askInApp('把这个版本移入版本回收站？文件还在，可以再放回。', '移入回收站')
    if (!ok) return
    try {
      await h.remove(path, id)
      if (previewId === id) preview.hidden = true
      await load()
      footNote.textContent = '已移入版本回收站'
    } catch (e) {
      footNote.textContent = `删除失败：${String(e)}`
    }
  }

  async function putBack(id: string): Promise<void> {
    try {
      await h.untrash(path, id)
      await load()
      footNote.textContent = '已放回版本列表'
    } catch (e) {
      footNote.textContent = `放回失败：${String(e)}`
    }
  }

  capture.onclick = async () => {
    if (!path) return
    try {
      await h.capture(path)
      await load()
      footNote.textContent = '已保存当前版本'
    } catch (e) {
      footNote.textContent = `保存版本失败：${String(e)}`
    }
  }
  refresh.onclick = () => void load()
  previewCompare.onclick = () => {
    if (previewId) void compareVersion(previewId)
  }
  previewClose.onclick = () => {
    preview.hidden = true
    compare.hidden = true
    previewId = ''
    render()
  }
  el.onclick = (e) => {
    if (e.target === el) hide()
  }

  return {
    el,
    show(docPath: string, label: string): void {
      path = docPath
      sub.textContent = label
      preview.hidden = true
      previewId = ''
      el.hidden = false
      void load()
    },
    close: hide,
    get visible(): boolean {
      return !el.hidden
    },
  }
}

/** 回收站条目（Rust `app::trash::TrashEntry`）。 */
export type TrashEntryInfo = {
  id: string
  original_path: string
  name: string
  deleted_at: number
  size: number
}

export type TrashPanelHandlers = {
  list: () => Promise<TrashEntryInfo[]>
  restore: (id: string) => Promise<string>
  purge: (id: string) => Promise<void>
  open: (path: string) => Promise<void>
}

function trashSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** 文件回收站：软删除文件、恢复、彻底删除。 */
export function createTrashPanel(h: TrashPanelHandlers) {
  const el = document.createElement('div')
  el.id = 'trash-panel'
  el.hidden = true
  const box = document.createElement('div')
  box.className = 'trash-box'
  const head = document.createElement('div')
  head.className = 'trash-head'
  const text = document.createElement('div')
  const title = document.createElement('h3')
  title.textContent = '回收站'
  const sub = document.createElement('p')
  sub.textContent = '移入回收站的文件不参与同步；可恢复或彻底删除'
  text.appendChild(title)
  text.appendChild(sub)
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'settings-close'
  close.textContent = '×'
  close.onclick = () => hide()
  head.appendChild(text)
  head.appendChild(close)

  const list = document.createElement('div')
  list.className = 'trash-list'
  const foot = document.createElement('div')
  foot.className = 'trash-foot'
  const count = document.createElement('span')
  foot.appendChild(count)
  box.appendChild(head)
  box.appendChild(list)
  box.appendChild(foot)
  el.appendChild(box)

  function hide(): void {
    el.hidden = true
  }

  function label(ts: number): string {
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  }

  async function load(): Promise<void> {
    list.textContent = ''
    let entries: TrashEntryInfo[] = []
    try {
      entries = await h.list()
    } catch (e) {
      const err = document.createElement('div')
      err.className = 'trash-empty'
      err.textContent = `读取回收站失败：${String(e)}`
      list.appendChild(err)
      return
    }
    count.textContent = entries.length ? `${entries.length} 项` : ''
    if (entries.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'trash-empty'
      empty.textContent = '回收站是空的。删除当前文件后会先来到这里。'
      list.appendChild(empty)
      return
    }
    for (const entry of entries) {
      const row = document.createElement('div')
      row.className = 'trash-row'
      const info = document.createElement('div')
      info.className = 'trash-info'
      const name = document.createElement('span')
      name.className = 'trash-name'
      name.textContent = entry.name
      const path = document.createElement('span')
      path.className = 'trash-path'
      path.textContent = entry.original_path
      const meta = document.createElement('span')
      meta.className = 'trash-meta'
      meta.textContent = `${label(entry.deleted_at)} · ${trashSize(entry.size)}`
      info.appendChild(name)
      info.appendChild(path)
      info.appendChild(meta)
      const actions = document.createElement('div')
      actions.className = 'trash-actions'
      const restore = document.createElement('button')
      restore.type = 'button'
      restore.className = 'history-action'
      restore.textContent = '恢复'
      restore.onclick = async () => {
        try {
          const path = await h.restore(entry.id)
          await load()
          await h.open(path)
          hide()
        } catch (e) {
          foot.textContent = `恢复失败：${String(e)}`
        }
      }
      const purge = document.createElement('button')
      purge.type = 'button'
      purge.className = 'history-action ghost'
      purge.textContent = '彻底删除'
      purge.onclick = async () => {
        if (!(await askInApp(`彻底删除「${entry.name}」？文件会从墨的回收站消失，不能再放回。`, '彻底删除'))) return
        try {
          await h.purge(entry.id)
          await load()
        } catch (e) {
          foot.textContent = `删除失败：${String(e)}`
        }
      }
      actions.appendChild(restore)
      actions.appendChild(purge)
      row.appendChild(info)
      row.appendChild(actions)
      list.appendChild(row)
    }
  }

  el.onclick = (e) => {
    if (e.target === el) hide()
  }

  return {
    el,
    show(): void {
      el.hidden = false
      void load()
    },
    close: hide,
    refresh: load,
    get visible(): boolean {
      return !el.hidden
    },
  }
}
