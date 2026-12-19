import { invoke } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { openUrl } from '@tauri-apps/plugin-opener'
import './style.css'
import {
  Virtualizer,
  KIND,
  clipU16,
  foldU16,
  flushU16,
  noteU16Splice,
  readU16,
  type BlockMeta,
  type U16Adjust,
} from './virtual'
import {
  Proxy,
  diff,
  normalizeSource,
  normToRaw,
  rawToNorm,
} from './proxy'
import { isEnterKey } from './ime'
import {
  caretRect,
  deepestSrcEl,
  domToSource,
  fallbackCaretElement,
  isInlineMarkEl,
  pointToSource,
  sourceRangeRects,
  sourceToDom,
  srcRange,
} from './caret'
import { BLOCK_COMMANDS, findTarget, rewrite, sourceLineSpan, type BlockCommand } from './paragraph'
import { applyInline, type InlineCommand } from './inline-format'
import { shortcutLabel } from './shortcuts'
import { roughPlain, stripPlaceholderZwsp } from './text-out'
import { htmlToMarkdown, MAX_HTML } from './paste-html'
import {
  isHtmlTable,
  isTable,
  imageWidths,
  indentList,
  tableAddRow,
  tableAlign,
  tableCaretCell,
  tableCellStart,
  tableCellStartAtIndex,
  tableColWidths,
  tableDataIndex,
  tableDeleteRowAt,
  tableInsertColAt,
  tableInsertColTarget,
  tableMerge,
  tableNav,
  tableRowCount,
  tableSetColWidth,
  reorderLines,
  tagsToFrontMatter,
  withImageAlt,
  withImageWidth,
} from './markup-edit'
import { foldEqIn } from './eq-fold'
import { enhanceWikilinks, finalizeExportStage } from './render-post'
import { planBlockMove } from './block-move'
import { burstMerge, isNoopEdit, type BurstReason } from './edit-burst'
import { proxyAnchorFor } from './ime-overlay'
import { clampCaretOffset, visualEndOffset, visualStartOffset } from './caret-entry'
import { replaceWithReveal } from './inline-reveal'
import { projectVisible } from './caret-project'
import { englishMisses, zhMisses } from './spell'

const INLINE_ITEMS: { cmd: InlineCommand; label: string; accel?: string }[] = [
  { cmd: 'bold', label: '加粗', accel: 'CmdOrCtrl+B' },
  { cmd: 'italic', label: '斜体', accel: 'CmdOrCtrl+I' },
  { cmd: 'inline-code', label: '行内代码', accel: 'CmdOrCtrl+Shift+`' },
  { cmd: 'strike', label: '删除线', accel: 'CmdOrCtrl+Shift+X' },
  { cmd: 'highlight', label: '高亮', accel: 'CmdOrCtrl+Shift+H' },
  { cmd: 'link', label: '链接', accel: 'CmdOrCtrl+K' },
  { cmd: 'clear-format', label: '清除格式', accel: 'CmdOrCtrl+\\' },
]
import { createSlashMenu, detectSlash, filterSlashItems, type SlashMatch } from './slash-menu'
import { tryListEnter } from './list-enter'
import {
  createWikilinkMenu,
  detectWikilink,
  filterWikiNotes,
  wikiInsertText,
  type WikiItem,
  type WikiMatch,
} from './wikilink-menu'
import { revealItemInDir } from '@tauri-apps/plugin-opener'
import { createBacklinksPanel } from './backlinks'
import type { BacklinkHit } from './backlinks'
import { createMindmapView } from './mindmap'
import { createPresentView, slidesFromDoc } from './present'
import { renderMath, runMathSelfTest } from './render-math'
import { renderDiagrams, runDiagramSelfTest } from './render-diagram'
import { elementToPng, elementToPngPages, makeExportStage, printHtml, runExportSelfTest } from './exporter'
import { createLibrary, type NoteCard } from './library'
import { draftKeyFor, draftKeyForPath, draftKeysToRetire, pickReusableUntitledTab } from './draft-key'
import { planCadence } from './save-cadence'
import { clearSpanMarks, createDebouncer, decideRunCmd, insideInlineCode, isTextEntryTarget, spellChunks, spanOrdered, type SpanSel } from './editor-context'
import { compareSemver, formatCrumb, prepareSettingsForSave, resolveStartupSource } from './shell-flow'
import { stageDocumentHtml } from './export-html'
import { UploadQueue, runS3SelfTest, testS3Config } from './s3'
import {
  createCommandPalette,
  createContextMenu,
  createExportPanel,
  createHistoryPanel,
  createOutlinePanel,
  createSearchPanel,
  createReadingPopover,
  createSettingsPage,
  createTrashPanel,
  createUploadPanel,
  renderTabs,
  type CommandItem,
  type ContextMenuItem,
  type Settings,
  type SettingsPrefs,
  type ReadingView,
  type SidebarTab,
  type TabInfo,
  type TrashEntryInfo,
  type WindowMode,
  askInApp,
  askText,
} from './ui'

type DocMeta = {
  path: string
  byte_len: number
  block_count: number
  blocks: BlockMeta[]
}

type NoteScan = {
  notes: NoteCard[]
  truncated: boolean
  total_markdown: number
  skipped_dirs: string[]
}

/** Rust 侧 `app::files::SaveOut`：落盘路径 + 是否刮掉了 Enter 占位 ZWSP。 */
type SaveOut = {
  path: string
  scrubbed: boolean
}

/** Rust 侧 `doc::edit::EditOut` 的前端镜像。 */
type EditOut = {
  block_count: number
  caret_block: number
  caret_u16: number
  caret_block_u16: number
  caret_source: string
  u16_delta: number
  win_from: number
  win_old_len: number
  win_new_len: number
  meta: BlockMeta[]
  html: string[]
  /** 整篇重建：块表整体替换（此时 html 为空，前端按视口重取）。 */
  full: boolean
  /** 文档级定义（脚注/引用定义）这次变了 → 要把已挂载的块重渲染。 */
  defs_changed: boolean
}

/** Rust 侧 `app::s3_sync::SyncResult`。 */
type SyncResult = {
  action: string
  message: string
  remote_key: string
  conflict_path: string | null
  remote_text: string | null
}

type SyncRootResult = {
  uploaded: number
  downloaded: number
  deleted_remote: number
  trashed_local: number
  conflicts: number
  in_sync: number
  skipped: number
  errors: string[]
  conflict_paths: string[]
  pending_deletes: number
  pending_delete_names: string[]
}

/** Rust 侧 `app::search::SearchHit`。 */
type SearchHit = {
  block: number
  u16_start: number
  u16_end: number
  line: number
  preview: string
}

/** Rust 侧 `app::outline::OutlineItem`。 */
type OutlineItem = {
  block: number
  level: number
  text: string
  u16_start: number
}

/** Rust 侧 `app::media::SavedImage`。 */
type SavedImage = {
  abs_path: string
  rel_path: string
}

/** 一个标签页（文档）。 */
type Tab = {
  id: string
  path: string
  dirty: boolean
  blocks: BlockMeta[]
  activeBlock: number
  activeRaw: string
  activeNorm: string
  caretRaw: number
  titleBase: string
  /** 成功落地的编辑次数。查找结果绑在这个版本上。 */
  rev: number
  /** 源码模式，或整篇选中时，已确认的全文。 */
  fullRaw: string
  /** 代理框里现在是整篇，不是当前块。跟着标签走，不能留在全局上。 */
  whole: boolean
  /** 后台标签上还没写进块对象的 UTF-16 平移。当前标签的平移在虚拟滚动器里。 */
  u16: U16Adjust
  /** 上次成功落盘的时间（ms）；未命名的新文档为 0。 */
  savedAt: number
  /** 打开时的字节数（状态栏 KB 用；编辑后不实时重算）。 */
  byteLen: number
  /** 当前文档的阅读排版；按文件路径持久化，切换标签各自保留。 */
  reading: ReadingView
  /** 恢复了历史版本或草稿，还没写入文件。 */
  restoredPending?: boolean
  /** 从旧未命名草稿恢复：沿用原草稿键，避免新 tab id 覆盖另一份草稿。 */
  draftKeyOverride?: string
  /** 切走时的滚动位置。新标签是 0。 */
  scrollY?: number
}

const scroller = document.querySelector<HTMLElement>('#scroller')!
const spacer = document.querySelector<HTMLElement>('#spacer')!
const content = document.querySelector<HTMLElement>('#content')!
const stats = document.querySelector<HTMLElement>('#stats')!

// --- 编辑层（M2）-------------------------------------------------------
/** 光标 + 代理 textarea 的容器：挂在 content 里，随内容一起滚动。 */
const overlay = document.createElement('div')
overlay.id = 'overlay'
const caretEl = document.createElement('div')
caretEl.className = 'md-caret'
overlay.appendChild(caretEl)
/** 组字预编辑幽灵：代理 textarea 透明，必须单独画出来。 */
const preeditEl = document.createElement('span')
preeditEl.className = 'md-ime-preedit'
preeditEl.hidden = true
overlay.appendChild(preeditEl)
content.appendChild(overlay)

/** 已确认、等 patch 的实心字（空 = 无）。 */
let imePendingText = ''
/** pending 在 paintBase 规范化源码上的起点。 */
let imePendingAt = 0
/** 组字中的预编辑串（空 = 未组字）。 */
let imeComposingText = ''
/** 预编辑起点（无 pending 时）；有 pending 时组字接在 pending 后。 */
let imeComposingAt = 0
/**
 * 与当前活动块 DOM 对齐的源码。组字/pending 定位必须用它，
 * 不能用已超前的 activeRaw（否则 sourceToDom 对不上旧 DOM）。
 */
let paintBaseRaw = ''
/** 组字期推迟的 DOM 补丁（避免候选窗被 innerHTML 抖掉）。 */
let deferredPatch: EditOut | null = null
/** 上一帧光标几何：patch 瞬间映射失败时不 display:none，避免丢光标/闪烁重置。 */
let lastCaretGeom: { left: number; top: number; height: number } | null = null
/** 量不到光标时只再约一帧，第二帧仍没有就收起，不循环重试。 */
let caretMissPending = false
let caretSteadyTimer = 0
let caretRaf = 0

function holdCaretSteady(): void {
  caretEl.classList.add('steady')
  if (caretSteadyTimer) clearTimeout(caretSteadyTimer)
  caretSteadyTimer = window.setTimeout(() => {
    caretSteadyTimer = 0
    caretEl.classList.remove('steady')
  }, 320)
}

function scheduleDrawCaret(): void {
  if (caretRaf) cancelAnimationFrame(caretRaf)
  caretRaf = requestAnimationFrame(() => {
    caretRaf = 0
    drawCaret()
  })
}

function imeOverlayText(): string {
  return imePendingText + imeComposingText
}

function imeOverlayAt(): number {
  return imePendingText ? imePendingAt : imeComposingAt
}

function imeHasOverlay(): boolean {
  return !!(imePendingText || imeComposingText)
}

/** 源码编辑模式（逃生开关）：一块覆盖全屏的纯 textarea。 */
const srcMode = document.createElement('textarea')
srcMode.id = 'srcmode'
srcMode.spellcheck = false
srcMode.setAttribute('aria-label', 'Markdown 源码')
{
  const mainpane = document.querySelector('#mainpane')
  const scrollerEl = document.querySelector('#scroller')
  if (mainpane && scrollerEl) mainpane.insertBefore(srcMode, scrollerEl)
  else document.body.appendChild(srcMode)
}

type ViewMode = 'wysiwyg' | 'source' | 'split'
let viewMode: ViewMode = 'wysiwyg'

let v: Virtualizer
let activeBlock = -1
/** 当前块的**原始**源码（Rust 给的字节真相）。DOM 映射与发给 Rust 的偏移都用它。 */
let activeRaw = ''
/** 当前块的规范化源码（textarea 持有它：HTML 规范会把 `\r\n` 换成 `\n`）。 */
let activeNorm = ''
/** 光标在**原始**源码里的偏移。 */
let caretRaw = 0
let lastKeyDown = 0
/** 最近一次编辑的 promise（自检要 await 它）。 */
let lastEdit: Promise<void> | null = null
/** 每个标签一条队列：下一笔差分用上一笔已经确认的源码。 */
const editTail = new Map<string, Promise<void>>()
/** 在途编辑笔数：>0 时 selectionchange 少画、ASCII 走 pending 填 IPC 缝。 */
let editInflight = 0

function enqueueTabEdit(tab: string, job: () => Promise<void>): Promise<void> {
  const prev = editTail.get(tab) ?? Promise.resolve()
  editInflight++
  const run = prev.then(job, job).finally(() => {
    editInflight = Math.max(0, editInflight - 1)
  })
  editTail.set(
    tab,
    run.then(
      () => undefined,
      () => undefined,
    ),
  )
  return run
}
/** 当前文档的路径（空 = 还没打开）。 */
let docPath = ''
/** 有未保存的改动（标题上显示 ●）。 */
let dirty = false
/** 自动同步进行中：防止同步触发保存、保存又触发同步。 */
let autoSyncing = false
/** 标题里的块数等信息（换文档后要重算）。 */
let titleBase = '墨'
/** 自检要的全量样本。日常按键不往这里堆。 */
const latencies: number[] = []
/** 状态栏用的固定窗口。 */
const LAT_WIN = 128
const latWindow: number[] = []
let collectAllLat = false

function noteLatency(ms: number) {
  if (collectAllLat) latencies.push(ms)
  latWindow.push(ms)
  if (latWindow.length > LAT_WIN) latWindow.shift()
  if (!showDiag) paintStats()
}
/** 光标定位偏差（px）：代理 textarea 位置 vs 渲染层 caret 矩形。 */
let caretDev = { dx: 0, dy: 0 }
/** 整篇选中模式（Ctrl+A）：代理 textarea 持有全文。 */
let wholeDoc = false

// --- 标签页（M6 / FA.3）------------------------------------------------
const tabs: Tab[] = []
let curId = ''
let tabSeq = 0

function cur(): Tab | null {
  return tabs.find((t) => t.id === curId) ?? null
}
/** 当前标签页 id（发给 Rust 的每个命令都要带）。 */
function tid(): string {
  return curId
}

/** 把模块级的"当前文档"状态存进标签页对象（切走前调用）。 */
function snapshot() {
  const t = cur()
  if (!t) return
  t.dirty = dirty
  t.path = docPath
  t.activeBlock = activeBlock
  t.activeRaw = activeRaw
  t.activeNorm = activeNorm
  t.caretRaw = caretRaw
  t.titleBase = titleBase
  t.whole = wholeDoc
  t.scrollY = scroller.scrollTop
}

/** 从标签页对象恢复"当前文档"状态（切进来时调用）。 */
function restore(t: Tab) {
  dirty = t.dirty
  docPath = t.path
  activeBlock = t.activeBlock
  activeRaw = t.activeRaw
  activeNorm = t.activeNorm
  paintBaseRaw = t.activeRaw
  caretRaw = t.caretRaw
  titleBase = t.titleBase
  wholeDoc = t.whole
  clearImeOverlay(false)
  deferredPatch = null
}

// --- 应用设置（M6.5）---------------------------------------------------
let settings: Settings = {
  font_size: 0,
  image_folder: '',
  autosave_secs: 0,
  history_limit: 100,
  history_days: 0,
  s3: { endpoint: '', bucket: '', region: '', public_base: '' },
  sync: {
    enabled: false,
    auto: false,
    endpoint: '',
    bucket: '',
    region: '',
    prefix: '',
    root: '',
    access_key: '',
    secret_key: '',
    has_secret: false,
    secret_in_file: false,
    delete_ack: false,
  },
  recent: [],
  notes_root: '',
}

/** 笔记库路径的规范形式（/tmp 在 macOS 实际是 /private/tmp）；用于判断稿件是否在库里。 */
let notesRootCanon = ''

// --- 前端本地偏好（侧栏 / 版心 / 拼写 / 粘贴上传）-----------------------
const PREF = {
  mode: 'md-window-mode',
  col: 'md-col-width',
  spell: 'md-spellcheck',
  upload: 'md-paste-upload',
  outlineOpen: 'md-outline-open',
  sidebar: 'md-show-sidebar',
  sidebarTab: 'md-sidebar-tab',
  sidebarWidth: 'md-sidebar-width',
  export: 'md-export-format',
  startup: 'md-startup',
  recordRecent: 'md-record-recent',
  statusbar: 'md-show-statusbar',
  fold: 'md-fold-marks',
}

function loadPrefs(): SettingsPrefs {
  const read = (k: string): string | null => {
    try {
      return localStorage.getItem(k)
    } catch {
      return null
    }
  }
  const mode = read(PREF.mode)
  const col = Number(read(PREF.col))
  const tab = read(PREF.sidebarTab)
  // 旧版「大纲」在左侧栏：升级后改为右侧停靠栏；默认随 ivyNote 展开。
  const legacyOutline = tab === 'outline'
  const outlineRaw = read(PREF.outlineOpen)
  const width = Number(read(PREF.sidebarWidth))
  // 旧「极简」用户默认收起侧栏；其余默认打开。
  const sidebarRaw = read(PREF.sidebar)
  const showSidebar =
    sidebarRaw === null ? mode !== 'minimal' : sidebarRaw !== '0'
  const startup = read(PREF.startup)
  return {
    mode: mode === 'minimal' || mode === 'detailed' ? mode : 'detailed',
    colWidth: col === 680 || col === 744 || col === 820 ? col : 744,
    spellcheck: read(PREF.spell) === '1',
    autoUpload: read(PREF.upload) !== '0',
    showOutline: legacyOutline || outlineRaw !== '0',
    showSidebar,
    sidebarTab: tab === 'search' || tab === 'files' || tab === 'backlinks' ? tab : 'files',
    sidebarWidth: width >= 220 && width <= 420 ? width : 280,
    exportFormat: (['html', 'pdf', 'png'] as const).includes(
      read(PREF.export) as 'html' | 'pdf' | 'png',
    )
      ? (read(PREF.export) as 'html' | 'pdf' | 'png')
      : 'html',
    startup: startup === 'blank' ? 'blank' : 'last',
    recordRecent: read(PREF.recordRecent) !== '0',
    showStatusbar: read(PREF.statusbar) !== '0',
    foldMarks: read(PREF.fold) !== '0',
  }
}

function savePrefs(): void {
  try {
    localStorage.setItem(PREF.mode, prefs.mode)
    localStorage.setItem(PREF.col, String(prefs.colWidth))
    localStorage.setItem(PREF.spell, prefs.spellcheck ? '1' : '0')
    localStorage.setItem(PREF.upload, prefs.autoUpload ? '1' : '0')
    localStorage.setItem(PREF.outlineOpen, prefs.showOutline ? '1' : '0')
    localStorage.setItem(PREF.sidebar, prefs.showSidebar ? '1' : '0')
    localStorage.setItem(PREF.sidebarTab, prefs.sidebarTab)
    localStorage.setItem(PREF.sidebarWidth, String(prefs.sidebarWidth))
    localStorage.setItem(PREF.export, prefs.exportFormat)
    localStorage.setItem(PREF.startup, prefs.startup)
    localStorage.setItem(PREF.recordRecent, prefs.recordRecent ? '1' : '0')
    localStorage.setItem(PREF.statusbar, prefs.showStatusbar ? '1' : '0')
    localStorage.setItem(PREF.fold, prefs.foldMarks === false ? '0' : '1')
  } catch {
    /* 隐私模式等场景忽略 */
  }
}

let prefs: SettingsPrefs = loadPrefs()
document.documentElement.dataset.sidebar = prefs.showSidebar ? '1' : '0'
document.documentElement.dataset.sidebarTab = prefs.sidebarTab
document.documentElement.dataset.statusbar = prefs.showStatusbar ? '1' : '0'
document.documentElement.style.setProperty('--md-col-w', `${prefs.colWidth}px`)
document.documentElement.style.setProperty('--sidebar-w', `${prefs.sidebarWidth}px`)

// --- 当前文档的阅读排版 --------------------------------------------------
// 阅读字号/版心不是全局设置：按文件路径记住，切换标签时各自恢复。
const READING_KEY = 'md-reading-views'
const READING_DOCK_KEY = 'md-reading-dock'
const READING_DOCK_WIDTH_KEY = 'md-reading-dock-width'
const READING_DOCK_MIN = 900
let readingViews: Record<string, ReadingView> = loadReadingViews()

function loadReadingViews(): Record<string, ReadingView> {
  try {
    const raw = localStorage.getItem(READING_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, Partial<ReadingView>>
    const out: Record<string, ReadingView> = {}
    for (const [path, r] of Object.entries(parsed)) {
      if (!path || !r) continue
      const fontSize = Number(r.fontSize)
      const colWidth = Number(r.colWidth)
      if (fontSize >= 10 && fontSize <= 48 && colWidth >= 400 && colWidth <= 1200) {
        const lineHeight = Number(r.lineHeight)
        const paraGap = Number(r.paraGap)
        out[path] = {
          fontSize,
          colWidth,
          fontFamily: typeof r.fontFamily === 'string' ? r.fontFamily : '',
          lineHeight: lineHeight >= 1.2 && lineHeight <= 2.4 ? lineHeight : 1.8,
          paraGap: paraGap >= 0 && paraGap <= 48 ? paraGap : 18,
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

function saveReadingViews(): void {
  try {
    localStorage.setItem(READING_KEY, JSON.stringify(readingViews))
  } catch {
    /* 隐私模式等场景忽略 */
  }
}

function readingDefaults(): ReadingView {
  return {
    fontSize: 16.5,
    colWidth: 744,
    fontFamily: '',
    lineHeight: 1.8,
    paraGap: 18,
  }
}

function readingForPath(path: string): ReadingView {
  return (path && readingViews[path]) || readingDefaults()
}

function rememberReading(path: string, r: ReadingView): void {
  if (!path) return
  readingViews[path] = { ...r }
  saveReadingViews()
}

function applyReading(r: ReadingView): void {
  document.documentElement.style.setProperty('--md-font-size', `${r.fontSize}px`)
  document.documentElement.style.setProperty('--md-col-w', `${r.colWidth}px`)
  document.documentElement.style.setProperty('--md-line-h', `calc(var(--md-font-size) * ${r.lineHeight || 1.8})`)
  document.documentElement.style.setProperty('--md-gap', `${r.paraGap || 18}px`)
  if (r.fontFamily) document.documentElement.style.setProperty('--md-body-font', r.fontFamily)
  else document.documentElement.style.removeProperty('--md-body-font')
  lastColWidth = r.colWidth
  relayoutSoon(80)
}

/** 当前文档在设置面板里的标题。 */
function docLabel(): string {
  const t = cur()
  if (!t?.path) return '未命名文档'
  return t.path.split(/[\\/]/).pop() || t.path
}


// 侧栏/模式视图：在 main() 之前创建，避免 await 恢复时踩 TDZ（WebKit HMR 下曾报 backlinksPanel）。
const sidebarSearchEl = (() => {
  const el = document.createElement('div')
  el.id = 'sidebar-search'
  el.hidden = true
  el.innerHTML = `
    <div class="panel-title">筛文件</div>
    <input type="search" placeholder="按文件名筛选" aria-label="按文件名筛选笔记" />
    <div class="panel-empty">按文件名筛选；也可以按正文在整个笔记库中查找。</div>
    <div id="file-filter-hits"></div>
    <button type="button" id="vault-search" class="panel-btn">在笔记库中查找正文</button>
    <div id="vault-status" class="panel-empty"></div>
    <div id="vault-hits"></div>
  `
  const input = el.querySelector('input')!
  const fileHits = el.querySelector<HTMLElement>('#file-filter-hits')!
  const paintFileFilter = () => {
    fileHits.replaceChildren()
    const q = input.value.trim()
    if (!q) return
    const hits = library.match(q)
    if (!hits.length) {
      const empty = document.createElement('div')
      empty.className = 'panel-empty'
      empty.textContent = '没有匹配的文件。'
      fileHits.appendChild(empty)
      return
    }
    for (const note of hits) {
      const rel = library.relPathOf(note.path)
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'panel-btn'
      b.title = rel
      const base = note.title || rel.split(/[\\/]/).pop() || note.path
      b.textContent = rel && rel !== base ? `${base} · ${rel}` : base
      b.onclick = () => void openDoc(note.path, true)
      fileHits.appendChild(b)
    }
  }
  input.addEventListener('input', paintFileFilter)
  el.querySelector('#vault-search')?.addEventListener('click', () => void searchVault(input.value))
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    paintFileFilter()
  })
  return el
})()
const outlinePanel = createOutlinePanel(
  (block) => void jumpTo(block, 0),
  () => setOutline(false),
)
const backlinksPanel = createBacklinksPanel((path, line) => {
  void (async () => {
    await openDoc(path, true)
    if (line && line > 0) await jumpToDocLine(line)
  })()
})
const mindmapView = createMindmapView()
const presentView = createPresentView()
const library = createLibrary({
  onOpen: (path) => void openDoc(path, true),
  onPickRoot: () => void pickNotesRoot(),
  onTrash: () => trashPanel.show(),
})

const proxy = new Proxy(overlay, {
  onInput: (value, sel, reason) => {
    // 原生纯文本粘贴/IME 会绕过 span 替换：不能让旧跨块高亮留到下一键按旧偏移删错字。
    if (spanSel) clearSpan()
    // 短 pending 填 IPC 缝：IME 确认与 ASCII 都先画，等 patch 后再清。
    // 同窗 keepDom 后邻居不再整窗拆挂，叠影风险已低。
    setPendingFromCommit(value)
    const tab = tid()
    const block = activeBlock
    const whole = wholeDoc
    const now = performance.now()
    const t0 = lastKeyDown > 0 && now - lastKeyDown < 200 ? lastKeyDown : now
    lastKeyDown = 0
    lastEdit = enqueueTabEdit(tab, () => commitInput(tab, block, whole, value, t0, reason))
    const caret = Number.isFinite(sel) ? sel : (proxy.ta.selectionStart ?? value.length)
    refreshSlashMenu(value, caret)
    void refreshWikilinkMenu(value, caret)
  },
  onKey: (e) => onKey(e),
  onEnter: (shift) => handleEnter(shift),
  onSelection: () => {
    // 组字期 textarea 选区含预编辑长度，不能用来推文档 caret。
    if (proxy.ime.isComposing) {
      drawCaret()
      return
    }
    caretRaw = normToRaw(activeRaw, proxy.ta.selectionStart ?? 0)
    // 在途 edit 会 scheduleDrawCaret；这里再画是旧 DOM 上的一帧，徒增双绘跳动。
    if (editInflight > 0) return
    drawCaret()
    const caret = proxy.ta.selectionStart ?? 0
    refreshSlashMenu(activeNorm, caret)
    void refreshWikilinkMenu(activeNorm, caret)
  },
  onComposing: (composing) => {
    caretEl.classList.toggle('composing', composing)
    if (!composing) {
      imeComposingText = ''
      flushDeferredPatch()
    }
    drawCaret()
  },
  onPreedit: (text, at) => {
    imeComposingText = text
    if (!imePendingText) {
      imeComposingAt = at
      const base = paintBaseRaw || activeRaw
      caretRaw = normToRaw(base, Math.min(at, normalizeSource(base).length))
    }
    drawCaret()
  },
})
proxy.ta.spellcheck = false
srcMode.spellcheck = prefs.spellcheck

// --- 打开 ---------------------------------------------------------------

async function main() {
  // macOS WKWebView：代理 opacity:0 压 CJK 方块光标；WebView2 不加，避免候选窗错位。
  {
    const ua = navigator.userAgent
    if (/AppleWebKit/i.test(ua) && !/Chrome|Chromium|Edg\//i.test(ua)) {
      document.documentElement.classList.add('md-webkit')
    }
  }
  settings = await invoke<Settings>('load_settings')
  applySettings()
  void invoke<string>('app_platform')
    .then((os) => {
      document.documentElement.dataset.platform = os
      applyRevealPhrase(os)
    })
    .catch(() => undefined)

  const pending = await invoke<string[]>('take_pending_paths')
  // 外部打开请求优先；HMR/刷新用 sessionStorage；冷启动按「通用 → 启动」。
  // 「恢复上次打开」必须走 claim_recent：Rust open_document 只接受本次授权过的路径。
  const startupSource = resolveStartupSource(
    pending,
    sessionStorage.getItem('md-path'),
    prefs.startup,
    settings.recent,
  )
  let path: string | null = null
  if (startupSource.kind === 'path') path = startupSource.path
  else if (startupSource.kind === 'recent') {
    try {
      path = await invoke<string | null>('claim_recent', { index: startupSource.index })
    } catch {
      path = null
    }
  }
  // sessionStorage 的路径重启后也补一次授权：若它仍在 recent 里，claim_recent 会重新 grant。
  if (path && startupSource.kind === 'path' && !pending[0]) {
    const recentIndex = settings.recent.indexOf(path)
    if (recentIndex >= 0) {
      try {
        const granted = await invoke<string | null>('claim_recent', { index: recentIndex })
        if (granted) path = granted
      } catch {
        /* 保留原路径再试 openDoc */
      }
    }
  }

  const t0 = performance.now()
  v = new Virtualizer(
    scroller,
    spacer,
    content,
    (from, count) => fetchBlocks(from, count),
    (el, i) => {
      // details 展开态跨重渲染保留（否则块内打一个字就闭合）；高度变了立即重新量。
      if (restoreDetailsOpen(el, i)) v?.remeasure(i)
      // 专注模式：重挂当下就标 .focus，避免先以 0.3 透明度上屏再闪亮。
      // 启动/刚打开文档时 activeBlock 可能还是 -1：以视口块作为当前块。
      if (focusMode && !wholeDoc) {
        // activeBlock 可能不在视口（长文全选删除后撤销恢复：caret_block=0 而 scroll 在文末）；
        // 节点没挂载时回退到视口块，否则没有任何 .focus → 整篇 0.3 透明（真机复现）。
        let want = activeBlock >= 0 ? activeBlock : (v?.viewportBlock() ?? -1)
        if (want >= 0 && !v?.nodeAt(want)) want = v?.viewportBlock() ?? -1
        if (i === want) el.classList.add('focus')
      }
      // 前端渲染的重元素（KaTeX / mermaid / 本地图片）：块挂上之后才处理。
      void (async () => {
        const h0 = el.offsetHeight
        await renderMath(el)
        await renderDiagrams(el)
        await resolveLocalImages(el, i)
        const src = i === activeBlock && activeRaw ? activeRaw : await sourceOf(i)
        enhanceWikilinks(el, src ?? undefined)
        wireFrontMatter(el, i)
        // `==高亮==` 是正式渲染语法，与「标记在光标离开后是否收起」无关；旧门控让 foldMarks=false
        // 时高亮彻底变成字面 ==高亮==（与 **粗体** 行为不一致）。始终折叠。
        if (src) foldEqIn(el, src)
        if (src) {
          applyImageWidths(el, src)
          if (isTable(src) || isHtmlTable(src)) {
            applyTableWidths(el, src)
            wireTable(el, i, src)
          }
        }
        wireDocAnchors(el)
        wireBlockGrip(el, i)
        wireLinkHints(el)
        if (src) void fillLiveToc(el, src)
        paintFindMarks()
        // 公式和图表的盒子要算进块高，否则下一块会盖上来。
        // 高度变了才重量。重量很贵（要读全量布局）——每次按键都重量的话，
        // "按键→上屏"的 P95 会从 3 ms 顶到 50 ms 以上（实测踩过）。
        const heavy = !!el.querySelector('.md-math, .md-math-display, .md-mermaid')
        if (heavy || el.offsetHeight !== h0) v.remeasure(i)
        if (prefs.spellcheck) scheduleSpellSoon(420)
      })()
    },
  )
  // 分栏/书架/大纲切换会改 #scroller 宽度：宽度变了必须重标 charsPerLine 并重估整篇。
  let lastScrollerWidth = scroller.clientWidth
  new ResizeObserver(() => {
    const w = scroller.clientWidth
    if (w !== lastScrollerWidth) {
      lastScrollerWidth = w
      relayoutSoon(40)
    }
  }).observe(scroller)
  // 调试钩子：调估算器时用 CDP 直接对账"估算 vs 真实"。
  ;(window as unknown as { __md: Virtualizer }).__md = v
  // 调试钩子：Rust 的每个命令都要带 tab id，验收脚本要拿它。
  ;(window as unknown as { __mdTab: () => string }).__mdTab = () => tid()
  // 调试钩子：编辑路径的分段耗时（invoke 往返 / applyEdit）。
  ;(window as unknown as { __mdEditTimings: number[] }).__mdEditTimings = editTimings
  // 调试钩子：自动保存定时器的状态（验收脚本要看它有没有真的挂上）。
  ;(window as unknown as { __mdAutosave: () => { secs: number; armed: boolean } }).__mdAutosave =
    () => ({ secs: autosaveSecs, armed: autosaveTimer !== 0 })
  ;(window as unknown as { __mdGrant: (path: string) => Promise<void> }).__mdGrant = (path) =>
    invoke('debug_grant_path', { path })
  ;(window as unknown as { __mdOpen: (path: string) => Promise<unknown> }).__mdOpen = (path) =>
    openDoc(path, true)
  ;(window as unknown as { __mdSource: () => Promise<string> }).__mdSource = () =>
    invoke('get_document_text', { tab: tid() })
  ;(window as unknown as { __mdPath: () => string }).__mdPath = () => docPath
  ;(window as unknown as { __mdFocusEditor: () => Promise<boolean> }).__mdFocusEditor = async () => {
    if (v.metaCount() === 0) beginEmptyEdit()
    else {
      await v.scrollTo(0)
      const src = await sourceOf(0)
      if (src !== null) await activateBlock(0, src, src.length)
    }
    proxy.ta.focus()
    return document.activeElement === proxy.ta
  }

  let meta: DocMeta
  try {
    meta = path ? await openDoc(path, false) : await newDoc()
  } catch (e) {
    renderStats(`没打开：${String(e)}`)
    meta = await newDoc()
  }
  const tMeta = performance.now()
  await v.whenSettled()
  const tFirst = performance.now()
  sessionStorage.setItem('md-path', docPath)
  if (path) lastSavedAt = Date.now()

  wireInput()
  paintShortcutChrome()
  // 左侧书架：一棵树（筛文件 / 双链也在书架里切换）；大纲是右侧停靠栏。
  const shelfBody = document.querySelector<HTMLElement>('#sidebar-body')!
  shelfBody.appendChild(library.el)
  shelfBody.appendChild(sidebarSearchEl)
  shelfBody.appendChild(backlinksPanel.el)
  void refreshLibrary()
  // 冷启动多文件（Finder 多选/命令行多个）：首篇已打开，其余逐个开新标签。
  if (pending.length > 1) void openManyPaths(pending.slice(1))
  document.body.appendChild(settingsPanel.el)
  document.body.appendChild(readingPanel.el)
  document.querySelector('#workarea')!.appendChild(outlinePanel.el)
  void invoke<string>('app_version')
    .then((v) => {
      const badge = document.getElementById('brand-ver')
      if (badge && v) badge.textContent = `v${v}`
    })
    .catch(() => undefined)
  if (readingDocked) applyReadingDock(true, false)
  document.body.appendChild(searchPanel.el)
  document.body.appendChild(exportPanel.el)
  document.body.appendChild(historyPanel.el)
  document.body.appendChild(trashPanel.el)
  document.body.appendChild(uploadPanel.el)
  document.body.appendChild(commandPalette.el)
  document.body.appendChild(ctxMenu.el)
  wireSidebarChrome()
  wireWelcome()
  applyPrefs()
  syncSrcButtons()
  updateDocInfo()
  updateWelcome()
  shellReady = true
  syncTopbarHeight()
  // 侧栏开合会改滚动容器尺寸 → 虚拟滚动器要重新算视口。
  new ResizeObserver(() => v?.update()).observe(scroller)
  scroller.addEventListener(
    'scroll',
    () => {
      if (!v?.nodeAt(activeBlock)) document.getElementById('math-bar')?.remove()
    },
    { passive: true },
  )
  // 窗口尺寸变了（含最大化 / 拖边）：宽度变了要重新校准折行与高度。
  let resizeTimer = 0
  window.addEventListener('resize', () => {
    syncReadingDockForWidth()
    if (readingPanel.visible) positionReadingPanel()
    clearTimeout(resizeTimer)
    resizeTimer = window.setTimeout(() => {
      v.relayout()
      updateDocStats()
    }, 120)
  })
  // 字体/样式就绪后只校准一次：多个触发源（fonts.ready / 400ms / load）合并，避免反复全量重排。
  let layoutSettled = false
  const settleLayout = (): void => {
    if (layoutSettled) return
    layoutSettled = true
    v.relayout()
    updateDocStats()
  }
  void document.fonts.ready.then(settleLayout)
  window.setTimeout(settleLayout, 400)
  window.addEventListener('load', settleLayout)
  // 大纲高亮与“第 N 行”跟着视口走（没点过正文时以视口顶部块为准）。
  let scrollTick = 0
  scroller.addEventListener(
    'scroll',
    () => {
      if (scrollTick) return
      scrollTick = requestAnimationFrame(() => {
        scrollTick = 0
        outlinePanel.setCurrent(activeBlock >= 0 ? activeBlock : v.viewportBlock())
        if (activeBlock < 0) updateDirtyUI()
        if (prefs.spellcheck) scheduleSpellSoon(420)
      })
    },
    { passive: true },
  )
  // 顶栏高度会变（标签行换行、状态栏文字变长、字号缩放）→ 用 ResizeObserver 跟着改。
  // 只在启动时量一次的话，滚动容器的 padding 会比顶栏矮一截（实测 53 vs 71）：
  // 文档顶部被顶栏盖住，顶部那一条还点不到（右键菜单弹不出来、Ctrl+1 不生效都是它引起的）。
  new ResizeObserver(() => syncTopbarHeight()).observe(
    document.querySelector<HTMLElement>('#topbar')!,
  )
  // 应用已运行时再双击 .md → 单实例插件 → Rust 发事件 → 这里打开。
  void listenOpenRequests()
  void listenClose()
  // 拖进来的 .md 文件（FA.6）
  void listenDragDrop()
  renderTabBar()

  const elements = elementsOf()
  baseParts = [
    `${(meta.byte_len / 1024).toFixed(0)} KB`,
    `${meta.block_count} 块`,
    `挂载 ${v.mountedCount()} 块 / ${elements} 元素`,
    `取索引 ${(tMeta - t0).toFixed(1)} ms`,
    `首屏 ${(tFirst - tMeta).toFixed(1)} ms（布局 ${v.firstLayoutMs().toFixed(1)} ms）`,
    `总 ${(tFirst - t0).toFixed(1)} ms`,
    // 首屏高度校正的位移：估算高度换成真实高度时，视口里的块挪了多远。
    `首屏校正 ${v.driftPx().toFixed(1)} px`,
    `每行 ${v.calibratedCharsPerLine().toFixed(0)} 字`,
    `估算偏差 ${v.worstKind()}`,
  ]
  renderStats()
  // 样式/字体已就绪：用真实的正文字号重新校准一次（生产构建里 JS 可能先于 CSS 生效）。
  v.relayout()
  updateDocStats()
  const params = new URLSearchParams(location.search)
  if (params.has('all')) {
    const m = await v.measureAll()
    baseParts.push(
      `估算总高 ${(m.estimated / 1000).toFixed(1)}k px / 真实 ${(m.real / 1000).toFixed(1)}k px / 误差 ${m.errorPct.toFixed(2)}%`,
    )
  }
  // ?bench=N → M1.2 验收：程序化滚动 N 步，收集帧间隔
  if (params.has('bench')) {
    const b = await v.benchScroll(Number(params.get('bench')) || 120)
    baseParts.push(
      `滚动 中位 ${b.median.toFixed(1)} ms / P95 ${b.p95.toFixed(1)} ms / 跳动 ${v.driftPx().toFixed(1)} px`,
    )
  }
  renderStats()

  // ?selftest / ?diag：验收脚本可直接触发段落换行（生产路径不挂全局）。
  if (params.has('selftest') || params.has('diag') || params.has('verify')) {
    ;(window as unknown as { __mdHandleEnter: (shift?: boolean) => boolean }).__mdHandleEnter = (
      shift = false,
    ) => handleEnter(!!shift)
  }

  // ?selftest=1 → M2 验收：IME 6/6 + caret 往返 + 按键上屏 + Enter/ZWSP
  if (params.has('selftest')) {
    try {
      const r = await runSelfTest()
      renderStats(r + '｜' + (await runModuleSelfTests()))
    } catch (e) {
      // 自检挂掉要**看得见**：之前异常被 promise 吞掉，状态栏一直停在基线数据，
      // 看起来像"自检没跑"（多标签改造漏传 tab 就是这样被藏住的）。
      renderStats(`自检抛异常：${String(e)}`)
    }
  }
  // ?ui=appearance|mindmap|present|backlinks|outline|source|split → 验收入口（不依赖前台快捷键）
  const uiShot = params.get('ui')
  if (uiShot === 'appearance') void openSettings('appearance')
  else if (uiShot === 'mindmap') void openMindmap()
  else if (uiShot === 'present') void openPresent()
  else if (uiShot === 'backlinks') setSidebarTab('backlinks')
  else if (uiShot === 'outline') setOutline(true)
  else if (uiShot === 'source') void toggleSourceMode()
  else if (uiShot === 'split') void toggleSplitPreview()
  else if (uiShot === 'focus') {
    toggleFocusMode()
    void (window as unknown as { __mdFocusEditor?: () => Promise<boolean> }).__mdFocusEditor?.()
  }
  else if (uiShot === 'typewriter') toggleTypewriterMode()
  else if (uiShot === 'zen') toggleZenMode(true)

  // ?verify=1 → 总验收：滚动 + 编辑 + 定位（含"滚动中输入"）
  if (params.has('verify')) {
    const W = window as unknown as { __verifyStage?: string }
    try {
      W.__verifyStage = 'benchScroll'
      v.resetDrift()
      const b = await v.benchScroll(120)
      const d1 = driftText()
      W.__verifyStage = 'scrollType'
      v.resetDrift()
      const st = await benchScrollType(30)
      const d2 = driftText()
      W.__verifyStage = 'selftest'
      const r = await runSelfTest()
      renderStats(
        `滚动 中位 ${b.median.toFixed(1)} ms / P95 ${b.p95.toFixed(1)} ms / 跳动 ${d1}` +
          `｜滚动中输入 中位 ${median(st).toFixed(1)} ms / P95 ${p95(st).toFixed(1)} ms（n=${st.length}）/ 跳动 ${d2}` +
          `｜${r}`,
      )
      W.__verifyStage = 'done'
    } catch (e) {
      const stage = W.__verifyStage
      W.__verifyStage = 'error'
      renderStats(`验收异常（${stage}）：${String(e)}`)
    }
  }
}

/** 取块 HTML；期间切了标签就作废（否则旧标签的结果会盖到新标签上）。 */
async function fetchBlocks(from: number, count: number): Promise<string[]> {
  const id = curId
  const htmls = await invoke<string[]>('get_blocks_html', { tab: id, from, count })
  if (id !== curId) return []
  return htmls
}

/** 打开一个文件到新标签页（或替换当前标签页）。同一规范路径复用已有标签。 */
async function openDoc(path: string, newTab: boolean): Promise<DocMeta> {
  const key = await invoke<string>('canonical_path', { path })
  const opened = tabs.find((t) => t.path === key)
  if (opened) {
    await gotoTab(opened.id)
    return {
      path: key,
      byte_len: 0,
      block_count: opened.blocks.length,
      blocks: opened.blocks,
    }
  }
  const id = newTab ? `t${++tabSeq}` : curId || `t${++tabSeq}`
  let meta: DocMeta
  try {
    meta = await invoke<DocMeta>('open_document', { tab: id, path: key })
  } catch (e) {
    const already = /already-open:(\S+)/.exec(String(e))
    if (!already) throw e
    const existing = tabs.find((x) => x.id === already[1])
    if (existing) {
      await gotoTab(existing.id)
      return {
        path: key,
        byte_len: 0,
        block_count: existing.blocks.length,
        blocks: existing.blocks,
      }
    }
    // Rust 侧还有一个这个文件的会话，但前端已经没有那个标签了 —— 典型场景：
    // 页面刷新 / 开发时热重载后 Rust 进程还在。旧会话先关掉，再用新标签重新打开
    // （不关的话 `open_document` 永远返回 already-open，页面停在一个 0 块的假标签上）。
    await invoke('close_document', { tab: already[1] })
    meta = await invoke<DocMeta>('open_document', { tab: id, path: key })
  }
  const t: Tab = {
    id,
    path: meta.path || key,
    dirty: false,
    blocks: meta.blocks,
    activeBlock: -1,
    activeRaw: '',
    activeNorm: '',
    caretRaw: 0,
    titleBase: `墨 · ${meta.block_count}块`,
    rev: 0,
    fullRaw: '',
    whole: false,
    u16: { from: 0, bias: 0 },
    savedAt: Date.now(),
    byteLen: meta.byte_len,
    reading: readingForPath(meta.path || key),
  }
  const exist = tabs.findIndex((x) => x.id === id)
  if (exist >= 0) tabs[exist] = t
  else tabs.push(t)
  await gotoTab(id)
  rememberRecent(t.path)
  void maybeOfferDraft(t)
  return meta
}

/** 新建一个空文档（新标签页）。 */
async function newDoc(forceHideWelcome = true): Promise<DocMeta> {
  const id = `t${++tabSeq}`
  const meta = await invoke<DocMeta>('new_document', { tab: id })
  const t: Tab = {
    id,
    path: '',
    dirty: false,
    blocks: meta.blocks,
    activeBlock: -1,
    activeRaw: '',
    activeNorm: '',
    caretRaw: 0,
    titleBase: '墨 · 空文档',
    rev: 0,
    fullRaw: '',
    whole: false,
    u16: { from: 0, bias: 0 },
    savedAt: 0,
    byteLen: 0,
    reading: readingDefaults(),
  }
  tabs.push(t)
  await gotoTab(id)
  beginEmptyEdit()
  if (shellReady && forceHideWelcome) updateWelcome(true)
  offerAutosaveOnce()
  return meta
}

/** #content 里当前的 DOM 元素数（诊断用）。 */
function elementsOf(): number {
  return content.getElementsByTagName('*').length
}

/** 顶部栏的高度写进 CSS 变量——滚动容器要给它让位。 */
function syncTopbarHeight() {
  const bar = document.querySelector<HTMLElement>('#topbar')
  if (!bar) return
  document.documentElement.style.setProperty('--topbar-h', `${bar.offsetHeight}px`)
}

/**
 * 切标签后的下一笔 edit 必须 merge=false：Rust 的合并链是 per-Editor 的，
 * 不切断的话回 A 再打一个字会把切走前 A 的 burst 一起合并（一次撤销删掉切走前的字）。
 * 只有目标标签还有未闭合的合并链时才切（新标签/刚 IME 确认/刚撤销后没有链，不必把首字单独成帧）。
 */
let breakMergeNext = false
const mergeOpenTabs = new Set<string>()
function takeBreakMerge(): boolean {
  const v = breakMergeNext
  breakMergeNext = false
  return v
}

/** 切到某个标签页（重建视图 + 恢复光标状态）。 */
async function gotoTab(id: string): Promise<void> {
  clearImageSelection()
  clearCellRange()
  const target = tabs.find((t) => t.id === id)
  if (!target) return
  const switched = id !== curId
  if (switched) {
    breakMergeNext = mergeOpenTabs.has(target.id)
    snapshot()
    curId = id
    restore(target)
    searchHits = []
    searchBind = null
    searchCur = -1
  }
  v.commitU16()
  flushU16(target.blocks, target.u16)
  applyReading(target.reading)
  readingPanel.refresh()
  // 先恢复目标标签滚动位置，再 setBlocks：首轮 update 直接取目标视口（否则 activateBlock 可能找不到目标块）。
  if (switched) scroller.scrollTop = target.scrollY ?? 0
  v.setBlocks(target.blocks)
  docCharsCache = -1
  lastSavedAt = target.savedAt
  await v.whenSettled()
  updateTitle()
  renderTabBar()
  updateDocInfo()
  updateDocStats()
  library.setActive(docPath)
  updateCrumb()
  void refreshLibrary()
  void refreshOutline()
  applyFocusMark()
  if (prefs.showSidebar && prefs.sidebarTab === 'backlinks') void refreshBacklinks()
  if (srcModeOn) {
    srcRaw = await invoke<string>('get_document_text', { tab: id })
    srcNorm = normalizeSource(srcRaw)
    target.fullRaw = srcRaw
    target.whole = false
    wholeDoc = false
    srcMode.value = srcNorm
  } else if (target.whole) {
    wholeDoc = true
    activeBlock = -1
    activeRaw = target.fullRaw
    activeNorm = normalizeSource(target.fullRaw)
    caretRaw = activeRaw.length
    proxy.setValue(activeNorm, 0)
    proxy.ta.setSelectionRange(0, activeNorm.length)
  } else if (target.activeBlock >= 0) {
    const src = await sourceOf(target.activeBlock)
    if (src !== null) await activateBlock(target.activeBlock, src, target.caretRaw)
  }
  // 切回一个全选态的标签：重新画全选带并藏掉光标。
  applyFocusMark()
  drawCaret()
}

/** 关掉标签页。脏的先问保存 / 不保存 / 取消。 */
async function closeTab(id: string): Promise<boolean> {
  const t = tabs.find((x) => x.id === id)
  if (!t) return true
  if (t.id === curId) await editTail.get(t.id)
  if (t.dirty) {
    if (t.id !== curId) await gotoTab(t.id)
    const choice = await askSave(tabTitle(t), !!t.restoredPending, !t.path)
    if (choice === 'cancel') return false
    if (choice === 'save') {
      const ok = await saveTab(t)
      if (!ok) return false
    } else if (choice === 'discard') {
      void invoke('delete_draft', { key: draftKeyFor(t) }).catch(() => undefined)
    }
  }
  await invoke('close_document', { tab: id })
  dropImgBytes(id)
  const i = tabs.indexOf(t)
  tabs.splice(i, 1)
  if (curId === id) {
    curId = ''
    const next = tabs[Math.min(i, tabs.length - 1)]
    if (next) await gotoTab(next.id)
    else {
      // 关掉最后一个标签：回到欢迎页（不是永久压在空白未命名页后面）。
      await newDoc(false)
      welcomeDismissed = false
      updateWelcome()
    }
  }
  renderTabBar()
  return true
}

/** 存某个标签页的文档。没有路径就走另存为。 */
async function saveTab(t: Tab): Promise<boolean> {
  if (!t.path) {
    if (t.id !== curId) await gotoTab(t.id)
    return doSaveAs()
  }
  try {
    // 与 loadSourcePane 一样：先等编辑队列，避免 Enter 未落盘就保存。
    await editTail.get(t.id)
    const revAtSave = t.rev
    const out = await invoke<SaveOut>('save_document', { tab: t.id })
    // 保存期间又输入过（rev 变了）：磁盘上只是旧版本，不能清脏标记/草稿。
    if (t.rev !== revAtSave) {
      renderTabBar()
      return true
    }
    t.dirty = false
    t.savedAt = Date.now()
    if (t.id === curId) {
      dirty = false
      lastSavedAt = t.savedAt
      t.restoredPending = false
      updateTitle()
    }
    void invoke('delete_draft', { key: draftKeyFor(t) }).catch(() => undefined)
    armSaveCadence()
    if (out.scrubbed) await resyncAfterScrub(t)
    renderTabBar()
    void refreshLibrary()
    if (!autoSyncing && settings.sync.enabled && settings.sync.auto) {
      autoSyncing = true
      queueMicrotask(() => {
        void syncCurrent().finally(() => {
          autoSyncing = false
        })
      })
    }
    return true
  } catch (e) {
    renderStats(`保存失败：${String(e)}`)
    return false
  }
}

function tabTitle(t: Tab): string {
  return t.path ? t.path.split(/[\\/]/).pop()! : '未命名'
}

type SaveChoice = 'save' | 'discard' | 'cancel'

/** 保存 / 不保存 / 取消。关标签和关窗口共用。 */
function askSave(name: string, restored = false, untitled = false): Promise<SaveChoice> {
  return new Promise((resolve) => {
    const back = document.createElement('div')
    back.className = 'modal-back'
    const box = document.createElement('div')
    box.className = 'modal-box'
    const text = document.createElement('p')
    text.textContent = untitled
      ? `「${name}」还没有保存位置。`
      : restored
        ? `「${name}」恢复的版本还没有写入文件。`
        : `「${name}」有未保存的修改。`
    const actions = document.createElement('div')
    actions.className = 'modal-actions'
    const finish = (choice: SaveChoice) => {
      back.remove()
      resolve(choice)
    }
    for (const [label, choice] of [
      [untitled ? '另存为' : '保存', 'save'],
      ['不保存', 'discard'],
      ['取消', 'cancel'],
    ] as const) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.textContent = label
      btn.onclick = () => finish(choice)
      actions.appendChild(btn)
    }
    box.appendChild(text)
    box.appendChild(actions)
    back.appendChild(box)
    document.body.appendChild(back)
  })
}

let closePrompt = false

/** 关窗口：每个脏标签都走同一条三选一。全部处理完才销毁窗口。 */
async function onCloseRequested() {
  if (closePrompt) return
  closePrompt = true
  try {
    for (const t of [...tabs]) {
      if (!tabs.includes(t)) continue
      await gotoTab(t.id)
      // 先等该标签的编辑队列落地，再看 dirty（极快「打字后立刻关窗」不丢最后一笔）。
      await editTail.get(t.id)
      if (!t.dirty) continue
      const choice = await askSave(tabTitle(t), !!t.restoredPending, !t.path)
      if (choice === 'cancel') return
      if (choice === 'save') {
        const ok = await saveTab(t)
        if (!ok) return
      } else if (choice === 'discard') {
        void invoke('delete_draft', { key: draftKeyFor(t) }).catch(() => undefined)
      }
    }
    await invoke('close_main_window')
  } finally {
    closePrompt = false
  }
}

/** 状态栏的基础信息（M1 的测量结果）；`?diag` 时展开完整串，平时压成右下角精简指标。 */
let baseParts: string[] = []
let statsExtra = ''
let statsTimer = 0
const showDiag = /[?&](selftest|verify|all|diag)(?:=|&|$)/.test(location.search)

function humanStatus(): string {
  const bits = [lastCharText, `第 ${lineOfCaret()} 行`]
  if (dirty) bits.push('未保存')
  else if (lastSavedAt > 0) bits.push(`已保存 ${fmtTime(lastSavedAt)}`)
  else bits.push('已保存')
  return bits.join('  ·  ')
}

/** 中间栏：索引 / 首屏 / 总 / 按键。 */
function compactTimingText(): string {
  const bits: string[] = []
  if (baseParts[3]) bits.push(baseParts[3].replace(/^取索引/, '索引'))
  if (baseParts[4]) bits.push(compactFirstPaint(baseParts[4]))
  if (baseParts[5]) bits.push(baseParts[5])
  bits.push(latWindow.length > 0 ? `按键 ${median(latWindow).toFixed(1)} ms` : '按键 —')
  return bits.join(' · ')
}

/** `首屏 12.3 ms（布局 8.1 ms）` → 状态栏精简成 `首屏 12.3 ms`。 */
function compactFirstPaint(s: string): string {
  const m = /^首屏\s+([\d.]+)\s*ms/.exec(s)
  return m ? `首屏 ${m[1]} ms` : s
}

let selectionChars = 0

function selectionCountText(): string {
  const ord = spanOrdered(spanSel)
  if (ord && (ord.b0 !== ord.b1 || ord.r0 !== ord.r1)) {
    return selectionChars > 0 ? `已选 ${selectionChars} 字` : ''
  }
  const a = proxy.ta.selectionStart ?? 0
  const b = proxy.ta.selectionEnd ?? a
  const n = Math.abs(b - a)
  return n > 0 ? `已选 ${n} 字` : ''
}

function paintStats(): void {
  const bar = document.querySelector('#statusbar')
  bar?.classList.toggle('diag', showDiag)
  if (showDiag) {
    stats.textContent = [...baseParts, ...(statsExtra ? [statsExtra] : [])].join(' | ')
    if (ui.statusPerf) ui.statusPerf.textContent = compactTimingText()
  } else {
    stats.textContent = statsExtra || ''
    if (ui.statusPerf) ui.statusPerf.textContent = selectionCountText()
  }
  bar?.classList.toggle('flash', !showDiag && !!statsExtra)
}

function renderStats(extra?: string) {
  statsExtra = extra ?? ''
  paintStats()
  if (showDiag || !extra) return
  clearTimeout(statsTimer)
  statsTimer = window.setTimeout(() => {
    statsExtra = ''
    paintStats()
  }, 4000)
}

/** 失败提示：叠在窗口底边，不推动正文。同一条替换上一条。 */
let failTimer = 0
function reportFailure(message: string, action?: { label: string; run: () => void }): void {
  let el = document.getElementById('fail-toast')
  if (!el) {
    el = document.createElement('div')
    el.id = 'fail-toast'
    el.setAttribute('role', 'alert')
    document.body.appendChild(el)
  }
  el.replaceChildren()
  const msg = document.createElement('span')
  msg.textContent = message
  el.appendChild(msg)
  if (action) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = action.label
    btn.onclick = () => {
      el!.hidden = true
      action.run()
    }
    el.appendChild(btn)
  }
  const close = document.createElement('button')
  close.type = 'button'
  close.textContent = '关闭'
  close.onclick = () => {
    el!.hidden = true
  }
  el.appendChild(close)
  el.hidden = false
  window.clearTimeout(failTimer)
  failTimer = window.setTimeout(() => {
    el!.hidden = true
  }, 6000)
}

// --- 窗口模式 / 上下文栏 / 文档信息 ------------------------------------

const ui = {
  statusSaved: document.querySelector<HTMLElement>('#status-saved'),
  statusChars: document.querySelector<HTMLButtonElement>('#status-chars'),
  statusLine: document.querySelector<HTMLElement>('#status-line'),
  statusPerf: document.querySelector<HTMLElement>('#status-perf'),
  statusFocus: document.querySelector<HTMLButtonElement>('#status-focus'),
  statusTypewriter: document.querySelector<HTMLButtonElement>('#status-typewriter'),
  statusZen: document.querySelector<HTMLButtonElement>('#status-zen'),
  sourceBtn: document.querySelector<HTMLButtonElement>('#icon-source'),
  splitBtn: document.querySelector<HTMLButtonElement>('#icon-split'),
  welcome: document.querySelector<HTMLElement>('#welcome'),
}

let lastSavedAt = 0
let docCharsCache = -1
let docInfoTimer = 0
let lastCharText = '0 字'

function docChars(): number {
  if (docCharsCache >= 0) return docCharsCache
  if (typeof v === 'undefined') return 0
  let n = 0
  for (let i = 0, c = v.metaCount(); i < c; i++) n += v.metaAt(i)?.chars ?? 0
  docCharsCache = n
  lastCharText = `${n.toLocaleString('zh-CN')} 字`
  return n
}

/** 编辑后块数/字数变了：先标脏，再防抖重算一次（4 万块逐块加也就几毫秒）。 */
function scheduleDocInfo(): void {
  docCharsCache = -1
  clearTimeout(docInfoTimer)
  docInfoTimer = window.setTimeout(() => {
    updateDocInfo()
    updateDocStats()
    void refreshOutline()
  }, 160)
}

function fmtTime(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function updateCrumb(): void {
  const el = document.getElementById('crumb')
  if (!el) return
  if (!docPath) {
    el.textContent = '未命名'
    el.title = ''
    return
  }
  el.textContent = formatCrumb(docPath, notesRootCanon || settings.notes_root || '')
  el.title = docPath
}

function lineOfCaret(): number {
  if (wholeDoc) return 1
  const idx = activeBlock >= 0 ? activeBlock : (v?.viewportBlock() ?? -1)
  if (idx < 0) return 1
  return v?.metaAt(idx)?.start_line ?? 1
}

function updateDirtyUI(): void {
  if (ui.statusSaved) {
    ui.statusSaved.textContent = dirty
      ? '未保存 · 点击保存'
      : lastSavedAt > 0
        ? `已保存 · ${fmtTime(lastSavedAt)}`
        : '已保存'
    ui.statusSaved.classList.toggle('is-dirty', dirty)
    ui.statusSaved.title = dirty ? (cur()?.path ? '点击保存到当前文件' : '点击另存为') : ''
  }
  if (ui.statusChars) ui.statusChars.textContent = lastCharText
  if (ui.statusLine) ui.statusLine.textContent = `第 ${lineOfCaret()} 行`
  outlinePanel.setCurrent(activeBlock >= 0 ? activeBlock : (v?.viewportBlock() ?? 0))
  if (!showDiag) paintStats()
  updateWelcome()
}

function updateDocInfo(): void {
  if (typeof v === 'undefined') return
  const chars = docChars()
  lastCharText = `${chars.toLocaleString('zh-CN')} 字`
  if (ui.statusChars) ui.statusChars.textContent = lastCharText
  updateDirtyUI()
}

/** 状态栏的文档信息（KB / 块 / 挂载元素）：切标签、打开新文档、编辑后刷新。 */
function updateDocStats(): void {
  if (typeof v === 'undefined') return
  const t = cur()
  if (!t) return
  // 启动早期 / 切标签时 baseParts 可能还没灌过首屏基线，至少保证右下角三项有值。
  while (baseParts.length < 3) baseParts.push('')
  baseParts[0] = `${Math.round((t.byteLen || 0) / 1024)} KB`
  baseParts[1] = `${v.metaCount()} 块`
  baseParts[2] = `挂载 ${v.mountedCount()} 块 / ${elementsOf()} 元素`
  if (baseParts.length >= 9) {
    baseParts[7] = `每行 ${v.calibratedCharsPerLine().toFixed(0)} 字`
    baseParts[8] = `估算偏差 ${v.worstKind()}`
  }
  paintStats()
}

/** 刷新右侧大纲浮层（没有显示就跳过）。 */
async function refreshOutline(): Promise<void> {
  if (!outlinePanel.visible) return
  try {
    const items = await invoke<OutlineItem[]>('outline_document', { tab: tid() })
    outlinePanel.setItems(items)
    outlinePanel.setCurrent(activeBlock >= 0 ? activeBlock : (v?.viewportBlock() ?? 0))
  } catch {
    /* 大纲失败不影响编辑 */
  }
}

function syncSrcButtons(): void {
  const sourceOn = viewMode === 'source'
  const splitOn = viewMode === 'split'
  if (ui.sourceBtn) {
    ui.sourceBtn.classList.toggle('on', sourceOn)
    ui.sourceBtn.setAttribute('aria-pressed', sourceOn ? 'true' : 'false')
  }
  if (ui.splitBtn) {
    ui.splitBtn.classList.toggle('on', splitOn)
    ui.splitBtn.setAttribute('aria-pressed', splitOn ? 'true' : 'false')
  }
  document.documentElement.dataset.view = viewMode
}

/** 版心宽度 / 字号变了才需要整篇重新估高；模式切换只是视口尺寸变。 */
let lastColWidth = prefs.colWidth
let relayoutTimer = 0

function relayoutSoon(wait = 30): void {
  clearTimeout(relayoutTimer)
  relayoutTimer = window.setTimeout(() => {
    v?.relayout()
    v?.remeasure()
    v?.update()
    if (wholeDoc) updateWholeBand()
  }, wait)
}

let foldMarksApplied: boolean | null = null
function applyPrefs(): void {
  const foldNow = prefs.foldMarks !== false
  if (foldMarksApplied !== null && foldMarksApplied !== foldNow) {
    // 开关只控制“光标离开后标记是否收起”；已挂载块若正在展开/收起要立即重渲染，
    // 否则当前屏保持旧状态，滚走再回来才变（UX2-03）。
    clearInlineReveal()
    void v?.refreshMounted()
  }
  foldMarksApplied = foldNow
  document.documentElement.dataset.sidebar = prefs.showSidebar ? '1' : '0'
  document.documentElement.dataset.sidebarTab = prefs.sidebarTab
  document.documentElement.dataset.statusbar = prefs.showStatusbar ? '1' : '0'
  // 兼容设置停靠等仍读 data-mode 的样式。
  document.documentElement.dataset.mode = prefs.showSidebar ? 'detailed' : 'minimal'
  document.documentElement.style.setProperty('--sidebar-w', `${prefs.sidebarWidth}px`)
  document.documentElement.style.setProperty('--content-inset', '28px')
  proxy.ta.spellcheck = false
  srcMode.spellcheck = prefs.spellcheck
  applySidebarPanels()
  outlinePanel.setOpen(prefs.showOutline)
  document
    .querySelector<HTMLButtonElement>('#icon-sidebar')
    ?.setAttribute('aria-pressed', prefs.showSidebar ? 'true' : 'false')
  document
    .querySelector<HTMLButtonElement>('#icon-outline')
    ?.setAttribute('aria-pressed', prefs.showOutline ? 'true' : 'false')
  for (const b of document.querySelectorAll<HTMLButtonElement>('#shelf-dock .dock-btn[data-tab]')) {
    const on = prefs.sidebarTab === b.dataset.tab
    b.setAttribute('aria-selected', on ? 'true' : 'false')
    b.classList.toggle('on', on)
  }
  updateCrumb()
  updateDocInfo()
  requestAnimationFrame(() => v?.update())
  void refreshOutline()
}

function applySidebarPanels(): void {
  const open = prefs.showSidebar
  library.setOpen(open && prefs.sidebarTab === 'files')
  sidebarSearchEl.hidden = !(open && prefs.sidebarTab === 'search')
  backlinksPanel.setOpen(open && prefs.sidebarTab === 'backlinks')
  if (open && prefs.sidebarTab === 'backlinks') void refreshBacklinks()
}

function setSidebarTab(tab: SidebarTab): void {
  prefs.sidebarTab = tab
  prefs.showSidebar = true
  savePrefs()
  applyPrefs()
}

function toggleSidebar(): void {
  prefs.showSidebar = !prefs.showSidebar
  savePrefs()
  applyPrefs()
}

function setMode(mode: WindowMode): void {
  // 兼容旧命令：极简 = 收起侧栏，详细 = 打开侧栏。
  prefs.mode = mode
  prefs.showSidebar = mode === 'detailed'
  savePrefs()
  applyPrefs()
}

function toggleMode(): void {
  setMode(prefs.showSidebar ? 'minimal' : 'detailed')
}


function wireSidebarChrome(): void {
  const dockTabs = [...document.querySelectorAll<HTMLButtonElement>('#shelf-dock .dock-btn[data-tab]')]
  // 三块内容区与 tab 关联（aria-controls 在 index.html；这里补 tabpanel 语义）。
  library.el.setAttribute('role', 'tabpanel')
  library.el.setAttribute('aria-labelledby', 'dock-files')
  sidebarSearchEl.setAttribute('role', 'tabpanel')
  sidebarSearchEl.setAttribute('aria-labelledby', 'dock-search')
  backlinksPanel.el.setAttribute('role', 'tabpanel')
  backlinksPanel.el.setAttribute('aria-labelledby', 'dock-backlinks')
  for (const b of dockTabs) {
    b.addEventListener('click', () => {
      const tab = b.dataset.tab as SidebarTab
      if (!tab) return
      if (prefs.showSidebar && prefs.sidebarTab === tab) return
      setSidebarTab(tab)
    })
    b.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
      e.preventDefault()
      const i = dockTabs.indexOf(b)
      let next = i
      if (e.key === 'ArrowRight') next = (i + 1) % dockTabs.length
      else if (e.key === 'ArrowLeft') next = (i - 1 + dockTabs.length) % dockTabs.length
      else if (e.key === 'Home') next = 0
      else next = dockTabs.length - 1
      const target = dockTabs[next]!
      setSidebarTab(target.dataset.tab as SidebarTab)
      target.focus({ preventScroll: true })
    })
  }
  document.querySelector('#sidebar-collapse')?.addEventListener('click', () => toggleSidebar())
  document.querySelector('#shelf-new')?.addEventListener('click', () => {
    if (settings.notes_root) void createLibraryNote()
    else void newDoc()
  })
  document.querySelector('#shelf-settings')?.addEventListener('click', () => void openSettings())
  const split = document.querySelector<HTMLElement>('#sidebar-split')
  if (!split) return
  let dragging = false
  split.addEventListener('pointerdown', (e) => {
    if (!prefs.showSidebar) return
    dragging = true
    split.classList.add('dragging')
    split.setPointerCapture(e.pointerId)
    e.preventDefault()
  })
  split.addEventListener('pointermove', (e) => {
    if (!dragging) return
    const x = e.clientX
    const left = document.getElementById('sidebar')?.getBoundingClientRect().left ?? 0
    const next = Math.max(220, Math.min(420, x - left))
    prefs.sidebarWidth = next
    document.documentElement.style.setProperty('--sidebar-w', `${next}px`)
    v?.update()
  })
  const endDrag = (e: PointerEvent) => {
    if (!dragging) return
    dragging = false
    split.classList.remove('dragging')
    try { split.releasePointerCapture(e.pointerId) } catch { /* */ }
    savePrefs()
    relayoutSoon()
  }
  split.addEventListener('pointerup', endDrag)
  split.addEventListener('pointercancel', endDrag)
}

/** 欢迎页只在冷启动空文档出现；点过新建/打开/开始编辑后本会话不再弹出。 */
let welcomeDismissed = false
/** 首屏挂好之后，后续 newDoc / 点入编辑才 dismiss 欢迎页。 */
let shellReady = false

const SAMPLE_DOC = `# 第一段

这一段可以改，里面有一个[链接](https://example.com)。

| 甲 | 乙 |
| --- | --- |
| 1 | 2 |

$$
e=mc^2
$$

![示意图](data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='40'%3E%3Crect width='120' height='40' fill='%23f4efe6'/%3E%3Ctext x='12' y='26' font-size='16' fill='%23333'%3E%E7%A4%BA%E6%84%8F%3C/text%3E%3C/svg%3E)
`

function wireWelcome(): void {
  const host = ui.welcome
  if (!host) return
  host.querySelector('[data-welcome="new"]')?.addEventListener('click', () => {
    const t = cur()
    const alreadyEmpty = !!t && !t.path && !t.dirty && (typeof v === 'undefined' || v.metaCount() === 0 || docChars() === 0)
    const go = alreadyEmpty ? Promise.resolve() : newDoc()
    void go.then(() => {
      updateWelcome(true)
      proxy.ta.focus()
      beginEmptyEdit()
    })
  })
  host.querySelector('[data-welcome="open"]')?.addEventListener('click', () => void doOpen())
  host.querySelector('[data-welcome="sample"]')?.addEventListener('click', () => {
    const t = cur()
    const alreadyEmpty =
      !!t && !t.path && !t.dirty && (typeof v === 'undefined' || v.metaCount() === 0 || docChars() === 0)
    const go = alreadyEmpty ? Promise.resolve() : newDoc()
    void go.then(async () => {
      updateWelcome(true)
      beginEmptyEdit()
      const tab = tid()
      await enqueueTabEdit(tab, async () => {
        const out = await invoke<EditOut>('edit', {
          tab,
          start: 0,
          end: 0,
          text: SAMPLE_DOC,
        })
        applyEdit(out, false, tab)
      })
    })
  })
  host.querySelector('[data-welcome="folder"]')?.addEventListener('click', () => {
    void pickNotesRoot().then(() => {
      setSidebarTab('files')
      updateWelcome()
    })
  })
}

function updateWelcome(forceHide = false): void {
  const host = ui.welcome
  if (!host) return
  if (forceHide) {
    welcomeDismissed = true
    host.hidden = true
    document.getElementById('scroller')?.classList.toggle('welcome-hidden', false)
    return
  }
  if (welcomeDismissed) {
    host.hidden = true
    document.getElementById('scroller')?.classList.toggle('welcome-hidden', false)
    return
  }
  const t = cur()
  const emptyUntitled =
    !!t && !t.path && !t.dirty && (typeof v === 'undefined' || v.metaCount() === 0 || docChars() === 0)
  const show = !t || emptyUntitled
  host.hidden = !show
  document.getElementById('scroller')?.classList.toggle('welcome-hidden', show)
  if (show) void fillWelcomeRecent()
}

/** 标签栏。 */
function renderTabBar() {
  const host = document.querySelector<HTMLElement>('#tabs')!
  const infos: TabInfo[] = tabs.map((t) => ({
    id: t.id,
    title: t.path ? t.path.split(/[\\/]/).pop()!.replace(/\.(md|markdown|mdown)$/i, '') : '未命名',
    dirty: t.dirty,
  }))
  renderTabs(
    host,
    infos,
    curId,
    (id) => void gotoTab(id),
    (id) => void closeTab(id),
  )
  updateDirtyUI()
}

/** 应用设置到界面（自动保存等）。阅读字号/版心由当前文档的 reading 控制。 */
function applySettings() {
  applyAutosave()
  maybeStartupNotices()
}

// --- 自动保存 -----------------------------------------------------------

/** 自动保存定时器（0 = 没在跑）。 */
let autosaveTimer = 0
/** 定时器当前的间隔（秒）——变了才重建，免得叠加多个定时器。 */
let autosaveSecs = 0

/**
 * 按设置重建自动保存定时器。
 *
 * 上限 3600 秒：Rust 侧 `Settings::sanitize` 也钳到 3600，两边口径一致。
 */
function applyAutosave() {
  autosaveSecs = Math.min(3600, Math.max(0, Math.floor(settings.autosave_secs || 0)))
  armSaveCadence()
}

let cadenceFirstDirtyAt = 0
let cadenceLastDraftAt = 0
let cadenceLastAutosaveAt = 0

/** 任意编辑后调用：记首次变脏；后续按键只确保定时器在走，不重置周期间隔。 */
function scheduleIdle() {
  if (!tabs.some((t) => t.dirty)) return
  if (cadenceFirstDirtyAt === 0) cadenceFirstDirtyAt = performance.now()
  armSaveCadence()
}

function cadenceInput(dirty: boolean) {
  return {
    dirty,
    composing: proxy.ime.isComposing,
    firstDirtyAt: cadenceFirstDirtyAt,
    lastDraftAt: cadenceLastDraftAt,
    lastAutosaveAt: cadenceLastAutosaveAt,
    autosaveSecs,
  }
}

/** 按 planCadence 排下一次检查：草稿 10s 一写，自动保存每 N 秒一写；干净时清空起点。 */
function armSaveCadence() {
  clearTimeout(autosaveTimer)
  autosaveTimer = 0
  const now = performance.now()
  const dirty = tabs.some((t) => t.dirty)
  if (!dirty) {
    cadenceFirstDirtyAt = 0
    cadenceLastDraftAt = 0
    cadenceLastAutosaveAt = 0
    return
  }
  if (cadenceFirstDirtyAt === 0) cadenceFirstDirtyAt = now
  const plan = planCadence(now, cadenceInput(true))
  if (plan.waitMs === null) return
  const delay = plan.draft || plan.autosave ? 0 : Math.max(50, plan.waitMs)
  autosaveTimer = window.setTimeout(() => {
    autosaveTimer = 0
    void runIdle()
  }, delay)
}

async function writeDrafts() {
  for (const t of tabs) {
    if (!t.dirty) continue
    try {
      const text = await invoke<string>('get_document_text', { tab: t.id })
      await invoke('write_draft', {
        key: draftKeyFor(t),
        path: t.path,
        title: tabTitle(t),
        text,
      })
    } catch {
      /* 草稿失败不打断编辑 */
    }
  }
}

async function maybeOfferDraft(t: Tab) {
  if (!t.path) return
  try {
    const draft = await invoke<{ text: string; newer: boolean } | null>('read_draft', { key: draftKeyFor(t) })
    if (!draft?.newer || draft.text === undefined) {
      offerAutosaveOnce()
      return
    }
    const current = await invoke<string>('get_document_text', { tab: t.id })
    if (current === draft.text) {
      await invoke('delete_draft', { key: draftKeyFor(t) })
      offerAutosaveOnce()
      return
    }
    showDraftBanner(t, draft.text)
    return
  } catch {
    /* 没有草稿 */
  }
  offerAutosaveOnce()
}

/** 关掉确认不删草稿。恢复或丢弃才删。 */
/** 提示条挂编辑器顶栏下方（不能进横向 #workarea，否则会变成左侧一列）。 */
function bannerHost(): HTMLElement {
  return document.getElementById('mainpane') || document.body
}
function insertBanner(bar: HTMLElement): void {
  const docbar = document.getElementById('docbar')
  const host = bannerHost()
  if (docbar && docbar.parentElement === host) host.insertBefore(bar, docbar.nextSibling)
  else host.prepend(bar)
}

function showDraftBanner(t: Tab, text: string): void {
  document.getElementById('autosave-ask')?.remove()
  let bar = document.getElementById('draft-banner')
  if (!bar) {
    bar = document.createElement('div')
    bar.id = 'draft-banner'
    insertBanner(bar)
  }
  bar.replaceChildren()
  const msg = document.createElement('span')
  const title = document.createElement('strong')
  title.textContent = '恢复草稿'
  msg.textContent = '这篇有一份更新的草稿，还没写入文件。'
  const restore = document.createElement('button')
  restore.type = 'button'
  restore.textContent = '恢复'
  restore.onclick = () => {
    bar!.remove()
    offerAutosaveOnce()
    void (async () => {
      if (t.id !== curId) await gotoTab(t.id)
      await applyDocumentText(t, text)
      t.restoredPending = true
      await invoke('delete_draft', { key: draftKeyFor(t) })
    })()
  }
  const later = document.createElement('button')
  later.type = 'button'
  later.textContent = '以后再说'
  later.onclick = () => {
    bar!.remove()
    offerAutosaveOnce()
  }
  const drop = document.createElement('button')
  drop.type = 'button'
  drop.textContent = '丢弃'
  drop.onclick = () => {
    bar!.remove()
    offerAutosaveOnce()
    void invoke('delete_draft', { key: draftKeyFor(t) })
  }
  bar.append(title, msg, restore, later, drop)
}

let spellGen = 0

/** 滚动/重挂后当前屏文字变了：防抖重算（旧标记先清，避免脱离块后漂移）。 */
const spellDebouncer = createDebouncer(380, () => scheduleSpell())
function scheduleSpellSoon(ms = 380): void {
  if (!prefs.spellcheck || srcModeOn) return
  spellDebouncer.trigger(ms)
}

function scheduleSpell() {
  if (!prefs.spellcheck || srcModeOn || proxy.ime.isComposing) {
    clearSpellMarks()
    return
  }
  const bag = spellPieces()
  if (!bag.text.trim()) {
    clearSpellMarks()
    return
  }
  const gen = ++spellGen
  clearSpellMarks()
  void (async () => {
    let ranges: { start: number; end: number }[] = []
    try {
      const sys = await systemSpellRanges(bag.text)
      if (gen !== spellGen) return
      ranges = [...sys, ...englishMisses(bag.text), ...zhMisses(bag.text)]
    } catch {
      if (gen !== spellGen) return
      ranges = [...englishMisses(bag.text), ...zhMisses(bag.text)]
    }
    if (gen !== spellGen) return
    clearSpellMarks()
    let n = 0
    for (const miss of ranges) {
      if (n >= 2000) break
      n += paintSpellRange(bag.pieces, miss.start, miss.end)
    }
  })()
}

function spellPieces(): { text: string; pieces: { node: Text; start: number; len: number }[] } {
  const pieces: { node: Text; start: number; len: number }[] = []
  let text = ''
  const blks = [...content.querySelectorAll<HTMLElement>('.blk')]
  for (const blk of blks) {
    const walker = document.createTreeWalker(blk, NodeFilter.SHOW_TEXT)
    let node: Node | null
    while ((node = walker.nextNode())) {
      const parent = (node as Text).parentElement
      if (!parent || parent.closest('code, pre, .katex, .md-math')) continue
      const raw = node.textContent || ''
      if (!raw.trim()) continue
      if (text) text += '\n'
      pieces.push({ node: node as Text, start: text.length, len: raw.length })
      text += raw
    }
  }
  return { text, pieces }
}

/** 系统拼写接口单次最多 20000 字：按换行切成 ≤4000 字的小段，偏移还原为全文坐标。 */
async function systemSpellRanges(text: string): Promise<{ start: number; end: number }[]> {
  const out: { start: number; end: number }[] = []
  for (const { start: offset, end } of spellChunks(text)) {
    const chunk = text.slice(offset, end)
    const r = await invoke<{ system: boolean; ranges: [number, number][] }>('spellcheck_text', { text: chunk })
    if (!r.system) break // 非 macOS 没有系统词典，由本地词表处理
    for (const [start, len] of r.ranges) out.push({ start: offset + start, end: offset + start + len })
  }
  return out
}

function paintSpellRange(
  pieces: { node: Text; start: number; len: number }[],
  start: number,
  end: number,
): number {
  let n = 0
  const host = content.getBoundingClientRect()
  for (const piece of pieces) {
    const a = Math.max(start, piece.start)
    const b = Math.min(end, piece.start + piece.len)
    if (b <= a || !piece.node.isConnected) continue
    const range = document.createRange()
    range.setStart(piece.node, a - piece.start)
    range.setEnd(piece.node, b - piece.start)
    const rect = range.getBoundingClientRect()
    if (!rect.width) continue
    const mark = document.createElement('div')
    mark.className = 'spell-miss'
    mark.style.left = `${rect.left - host.left + content.scrollLeft}px`
    mark.style.top = `${rect.bottom - host.top + content.scrollTop - 2}px`
    mark.style.width = `${rect.width}px`
    overlay.appendChild(mark)
    n++
  }
  return n
}

function clearSpellMarks() {
  overlay.querySelectorAll('.spell-miss').forEach((n) => n.remove())
}

let mathTimer = 0
function scheduleMathBar() {
  clearTimeout(mathTimer)
  mathTimer = window.setTimeout(showMathBar, 80)
}

function showMathBar() {
  // 先收掉上一块的编辑框并把它被撑高的块重测，避免残留高度 / 压住下一块。
  const oldBlocks = new Set<number>()
  document.querySelectorAll<HTMLElement>('.math-edit').forEach((n) => {
    const host = n.closest<HTMLElement>('.blk')
    const i = Number(host?.dataset.index)
    if (Number.isFinite(i) && host) oldBlocks.add(i)
    n.remove()
  })
  for (const i of oldBlocks) v?.remeasure(i)
  if (srcModeOn || activeBlock < 0) return
  const src = activeRaw
  const trimmed = src.trim()
  const formula = trimmed.startsWith('$$') || trimmed.startsWith('$') || trimmed.startsWith('```math') || trimmed.startsWith('```katex')
  if (!formula) return
  const blk = v?.nodeAt(activeBlock)
  if (!blk) return
  const area = document.createElement('textarea')
  area.className = 'math-edit'
  area.value = src
  area.spellcheck = false
  area.setAttribute('aria-label', '编辑公式')
  const index = activeBlock
  const tabAtShow = tid()
  const before = src
  area.addEventListener('blur', () => {
    const next = area.value
    // 切了标签就丢弃旧块编辑，不能把旧 index 写进当前文档。
    if (next !== before && tid() === tabAtShow) void mutateBlock(index, () => next)
  })
  blk.appendChild(area)
  v?.remeasure(activeBlock)
}

async function runIdle() {
  const plan = planCadence(performance.now(), cadenceInput(tabs.some((t) => t.dirty)))
  if (!plan.draft && !plan.autosave) {
    armSaveCadence()
    return
  }
  if (plan.draft) {
    await writeDrafts()
    cadenceLastDraftAt = performance.now()
  }
  if (plan.autosave) {
    await runAutosave()
    cadenceLastAutosaveAt = performance.now()
  }
  scheduleSpell()
  armSaveCadence()
}

/** 定时到了：把所有**脏**标签存盘（没路径的新文档跳过——存不了）。 */
async function runAutosave() {
  let saved = 0
  for (const t of tabs) {
    if (!t.dirty || !t.path) continue
    if (await saveTab(t)) saved++
  }
  if (saved > 0) renderStats(`已自动保存 ${saved} 个文档`)
}

/** 记住最近打开的文件。 */
function rememberRecent(path: string) {
  if (!path || !prefs.recordRecent) return
  settings.recent = [path, ...settings.recent.filter((p) => p !== path)].slice(0, 20)
  void invoke('save_settings', { settings }).then(() => invoke('refresh_app_menu').catch(() => undefined))
}

// --- 输入接线 -----------------------------------------------------------

/**
 * `<details>` 的 open 是 DOM 状态，不进 Markdown 源码；块内编辑触发重渲染后默认回到源码态（闭合），
 * 用户每打一个字就被折叠、正文不可见。按「文档路径+块序号+details 顺序+summary 文本」记住运行时
 * 展开态，重挂时恢复并 remeasure；改 summary 文本后 key 变化不再套用旧状态。
 */
const detailsOpenMemo = new Map<string, boolean>()
function detailsMemoKey(blkIndex: number, ord: number, summary: string): string {
  return `${docPath}\u0000${blkIndex}\u0000${ord}\u0000${summary}`
}
function detailsSummary(d: HTMLDetailsElement): string {
  return d.querySelector(':scope > summary')?.textContent ?? ''
}
function rememberDetailsOpen(blk: HTMLElement, target: HTMLDetailsElement): void {
  const idx = Number(blk.dataset.index)
  if (!Number.isFinite(idx)) return
  const all = Array.from(blk.querySelectorAll('details'))
  const ord = all.indexOf(target)
  if (ord >= 0) detailsOpenMemo.set(detailsMemoKey(idx, ord, detailsSummary(target)), target.open)
}
function restoreDetailsOpen(el: HTMLElement, index: number): boolean {
  let changed = false
  const all = Array.from(el.querySelectorAll('details'))
  all.forEach((d, ord) => {
    const key = detailsMemoKey(index, ord, detailsSummary(d))
    if (!detailsOpenMemo.has(key)) return
    const want = detailsOpenMemo.get(key)!
    if (d.open !== want) {
      d.open = want
      changed = true
    }
  })
  return changed
}

function wireInput() {
  // 点击渲染层 → 把点击位置换算成源码偏移 → 激活该块。
  // 键盘 Space 勾选只触发 change、不经过 mousedown：按新的 checked 状态真正写回源码。
  content.addEventListener('change', (e) => {
    const t = e.target
    if (!(t instanceof HTMLInputElement) || t.type !== 'checkbox') return
    if (readOnly) {
      t.checked = !t.checked
      renderStats('只读模式不能修改任务')
      return
    }
    void setTaskChecked(t, t.checked)
  })
  // 原生 <details> 折叠/展开会改变块高（且 toggle 不冒泡，用捕获）：
  // 不 remeasure 的话虚拟器仍按旧高度排下一块，展开正文会被下一块盖住/点不到（真机复现）。
  content.addEventListener(
    'toggle',
    (e) => {
      const el = e.target as HTMLElement | null
      if (!el || el.tagName !== 'DETAILS') return
      const blk = el.closest('.blk') as HTMLElement | null
      const idx = Number(blk?.dataset.index)
      if (blk && Number.isFinite(idx)) {
        rememberDetailsOpen(blk, el as HTMLDetailsElement)
        v?.remeasure(idx)
      }
    },
    true,
  )
  content.addEventListener('dragover', (e) => {
    const types = e.dataTransfer?.types
    if (types && [...types].includes('application/x-mo-block')) e.preventDefault()
  })
  content.addEventListener('drop', (e) => {
    const raw = e.dataTransfer?.getData('application/x-mo-block') || ''
    if (!raw) return
    e.preventDefault()
    const from = Number(raw)
    const blk = (e.target as HTMLElement).closest?.('.blk') as HTMLElement | null
    const to = Number(blk?.dataset.index)
    if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) return
    void moveBlock(from, to)
  })
  content.addEventListener('mousedown', (e) => {
    const t = e.target as HTMLElement
    if (t.id === 'img-handle' || t.closest?.('.fm-toggle') || t.closest?.('.col-resize')) return
    const img = t.closest?.('img') as HTMLImageElement | null
    if (img) selectImage(img)
    // 任务列表的勾选框：点击 = 勾选/取消勾选（改源码里的 "[ ]" ↔ "[x]"）。
    if (t instanceof HTMLInputElement && t.type === 'checkbox') {
      e.preventDefault()
      if (readOnly) {
        renderStats('只读模式不能修改任务')
        return
      }
      void toggleTask(t)
      return
    }
    // 脚注引用（M3.1）：点 <sup> 跳到定义块——定义可能在文档另一头。
    const fnref = t.closest?.('sup.footnote-ref') as HTMLElement | null
    if (fnref) {
      e.preventDefault()
      void jumpToFootnote(fnref)
      return
    }
    // 单击打开链接。⌥ 单击才把光标放进文字里编辑。
    const editLink = e.altKey
    const wiki = t.closest?.('a.md-wikilink') as HTMLAnchorElement | null
    if (wiki && !editLink) {
      e.preventDefault()
      void openWikilink(wiki.dataset.wiki || wiki.textContent || '')
      return
    }
    const link = t.closest?.('a[href]') as HTMLAnchorElement | null
    if (link && !editLink) {
      const href = link.getAttribute('href') ?? ''
      if (/^(https?:|mailto:)/i.test(href)) {
        e.preventDefault()
        void openUrl(href)
        return
      }
    }
    const blk = t.closest?.('.blk') as HTMLElement | null
    if (!blk) {
      if (v.metaCount() === 0) {
        e.preventDefault()
        beginEmptyEdit()
      }
      return
    }
    const index = Number(blk.dataset.index)
    if (!Number.isFinite(index)) return
    e.preventDefault() // 别让浏览器把焦点/原生光标抢走
    const seq = ++dragSeq
    dragging = true
    const shift = e.shiftKey
    void (async () => {
      if (shift && activeBlock >= 0) {
        dragBlock = activeBlock
        dragRaw = caretRaw
      }
      await activateAt(index, e.clientX, e.clientY)
      if (seq !== dragSeq) return
      if (!shift) {
        dragBlock = activeBlock
        dragRaw = caretRaw
      } else if (dragBlock >= 0 && (index !== dragBlock || caretRaw !== dragRaw)) {
        spanSel = { aBlock: dragBlock, aRaw: dragRaw, fBlock: index, fRaw: caretRaw }
        void drawSpan()
      }
    })()
  })
  document.addEventListener('mousemove', (e) => {
    if (!dragging || e.buttons !== 1 || viewMode === 'source' || wholeDoc) return
    const el = document.elementFromPoint(e.clientX, e.clientY)
    const hit = el?.closest?.('.blk') as HTMLElement | null
    if (!hit) return
    const index = Number(hit.dataset.index)
    if (!Number.isFinite(index) || dragBlock < 0) return
    const seq = dragSeq
    void (async () => {
      const src = await sourceOf(index)
      const node = v.nodeAt(index)
      if (seq !== dragSeq || src == null || !node) return
      const raw = pointToSource(node, src, e.clientX, e.clientY) ?? 0
      if (index === dragBlock && raw === dragRaw) {
        if (spanSel) clearSpan()
        return
      }
      spanSel = { aBlock: dragBlock, aRaw: dragRaw, fBlock: index, fRaw: raw }
      if (index !== activeBlock) await activateBlock(index, src, raw, true, true)
      else {
        caretRaw = raw
        const n = rawToNorm(activeRaw, raw)
        proxy.ta.setSelectionRange(n, n)
        drawCaret()
      }
    })()
  })
  document.addEventListener('mouseup', () => {
    dragging = false
  })
  // 右键：正文 → 段落命令；侧栏笔记卡 → 中文快捷菜单。
  // 其余壳层拦截 WebView 英文「Reload / Inspect Element」。
  // Shift+右键在输入框内放行原生复制粘贴菜单。
  //
  // 监听挂在 document 的**捕获**阶段：实测 WebView2 派发的 contextmenu
  // 不冒泡（`bubbles === false`）→ 挂在 #content 的冒泡阶段收不到事件。
  document.addEventListener(
    'contextmenu',
    (e) => {
      const t = e.target as HTMLElement
      if (e.shiftKey && t.closest?.('input, textarea, [contenteditable="true"]')) return
      const noteCard = t.closest?.('.lib-card') as HTMLElement | null
      if (noteCard?.dataset.path) {
        e.preventDefault()
        showLibraryContextMenu(e.clientX, e.clientY, noteCard.dataset.path)
        return
      }
      if (t.closest?.('#content')) {
        e.preventDefault()
        const blk = t.closest?.('.blk') as HTMLElement | null
        const index = blk ? Number(blk.dataset.index) : NaN
        void (async () => {
          if (Number.isFinite(index)) await activateAt(index, e.clientX, e.clientY)
          // 右键保留已框选的单元格（合并要用）：点在选区内保留；点在未选区/表外重置或清空。
          const cell = t.closest?.('td,th') as HTMLTableCellElement | null
          const table = cell?.closest('table') as HTMLTableElement | null
          // 只对顶层可编辑表维护框选：容器表（引用/列表）、嵌套表、只读不画高亮/不留陈旧 cellRange（F-06/F-12/只读）。
          const tableEditable = !!table && !readOnly && (isTable(activeRaw) || isHtmlTable(activeRaw))
          if (table && Number.isFinite(index) && tableEditable) {
            const hit = cellAt(table, cell!)
            if (hit) {
              if (e.shiftKey && cellRange?.table === table) {
                cellRange = { ...cellRange, r1: hit.r, c1: hit.c }
                paintCellRange(table)
              } else {
                const inRange =
                  !!cellRange &&
                  cellRange.table === table &&
                  hit.r >= Math.min(cellRange.r0, cellRange.r1) &&
                  hit.r <= Math.max(cellRange.r0, cellRange.r1) &&
                  hit.c >= Math.min(cellRange.c0, cellRange.c1) &&
                  hit.c <= Math.max(cellRange.c0, cellRange.c1)
                if (!inRange) {
                  cellRange = { index, table, r0: hit.r, c0: hit.c, r1: hit.r, c1: hit.c }
                  paintCellRange(table)
                }
              }
            }
          } else if (cellRange) {
            clearCellRange()
          }
          showEditorContextMenu(e.clientX, e.clientY, t)
        })()
        return
      }
      if (t.closest?.('#app, #sidebar, #library, #topbar, #statusbar, #more-menu')) {
        e.preventDefault()
      }
    },
    true,
  )
  // 源码模式：整篇文档一个 textarea，改动同样走 edit 命令。
  // textarea 的 value 会被规范成 LF，所以这里存两份：raw（发给 Rust 的偏移用它）
  // 与 norm（textarea 持有它）。
  // 源码窗也有中文 IME：组字中间态不能逐键写入 Rust/撤销栈（否则 ⌘Z 会回到拼音）。
  let srcComposing = false
  let srcPaste = false
  const queueSourceCommit = (value: string, reason: BurstReason) => {
    const tab = tid()
    lastEdit = enqueueTabEdit(tab, () => commitSource(tab, value, reason))
  }
  srcMode.addEventListener('compositionstart', () => {
    srcComposing = true
  })
  srcMode.addEventListener('compositionend', () => {
    srcComposing = false
    // IME 确认（哪怕单字）单独成帧，不并入之前的键入 burst。
    queueSourceCommit(srcMode.value, 'ime-confirm')
  })
  srcMode.addEventListener('beforeinput', (e) => {
    const t = (e as InputEvent).inputType || ''
    srcPaste = t === 'insertFromPaste' || t === 'insertFromPasteAsQuotation' || t === 'insertFromDrop'
  })
  srcMode.addEventListener('input', (e) => {
    if (srcComposing || e.isComposing) return
    const pasted = srcPaste
    srcPaste = false
    queueSourceCommit(srcMode.value, pasted ? 'paste' : 'input')
  })
  srcMode.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || e.altKey || e.ctrlKey || e.metaKey) return
    const at = srcMode.selectionStart ?? 0
    const next = indentList(srcMode.value, at, e.shiftKey)
    if (next == null) return
    e.preventDefault()
    if (next === srcMode.value) return
    const delta = next.length - srcMode.value.length
    srcMode.value = next
    const caret = Math.max(0, at + delta)
    srcMode.setSelectionRange(caret, caret)
    srcMode.dispatchEvent(new Event('input', { bubbles: true }))
  })
  scroller.addEventListener('mousedown', (e) => {
    if (v.metaCount() !== 0) return
    const t = e.target as HTMLElement
    if (t.closest?.('.blk')) return
    e.preventDefault()
    beginEmptyEdit()
  })

  // 顶栏：源码切换。
  ui.sourceBtn?.addEventListener('click', () => void toggleSourceMode())
  document.querySelector('#tab-add')?.addEventListener('click', () => void newDoc())
  document.querySelector('#tabs')?.addEventListener(
    'wheel',
    (e) => {
      const w = e as WheelEvent
      if (Math.abs(w.deltaY) <= Math.abs(w.deltaX)) return
      const el = w.currentTarget as HTMLElement
      el.scrollLeft += w.deltaY
      w.preventDefault()
    },
    { passive: false },
  )
  document.querySelector('#icon-sidebar')?.addEventListener('click', () => toggleSidebar())
  document.querySelector('#icon-outline')?.addEventListener('click', () => setOutline(!prefs.showOutline))
  ui.statusFocus?.addEventListener('click', () => toggleFocusMode())
  ui.statusTypewriter?.addEventListener('click', () => toggleTypewriterMode())
  ui.statusZen?.addEventListener('click', () => toggleZenMode())
  ui.statusChars?.addEventListener('click', () => showWordCount())
  ui.statusSaved?.addEventListener('click', () => {
    if (dirty) void doSave()
  })
  ui.splitBtn?.addEventListener('click', () => void toggleSplitPreview())
  applyFocusMark()
  applyTypewriterChrome()
  applyZenChrome()
  syncSrcButtons()

  // 「更多」菜单。
  const moreBtn = document.querySelector<HTMLButtonElement>('#icon-more')!
  const moreMenu = document.querySelector<HTMLElement>('#more-menu')!
  const menuItems = (): HTMLButtonElement[] => [...moreMenu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
  const setMenu = (open: boolean, restoreFocus = false): void => {
    const was = !moreMenu.hidden
    moreMenu.hidden = !open
    moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
    if (open) {
      requestAnimationFrame(() => menuItems()[0]?.focus({ preventScroll: true }))
    } else if (restoreFocus && was) {
      moreBtn.focus({ preventScroll: true })
    }
  }
  moreMenu.addEventListener('keydown', (e) => {
    const items = menuItems()
    if (!items.length) return
    const i = items.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'Escape') {
      e.preventDefault()
      setMenu(false, true)
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      let next = i
      if (e.key === 'ArrowDown') next = (i + 1 + items.length) % items.length
      else if (e.key === 'ArrowUp') next = (i - 1 + items.length) % items.length
      else if (e.key === 'Home') next = 0
      else next = items.length - 1
      items[next]?.focus()
    }
  })
  moreMenu.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('button[role="menuitem"]')) setMenu(false, true)
  })
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    setMenu(moreMenu.hasAttribute('hidden'))
  })
  // 更多菜单与原生菜单栏共用一套分发：Rust 侧菜单条目的 id 就是这里的 case 值。
  const runCmd = (cmd: string | undefined): void => {
    // 原生菜单「全选」：源码 textarea 聚焦时也必须选源码本身（textEntryFocused 豁免了正文代理/源码框）。
    if (cmd === 'select-all' && document.activeElement === srcMode) {
      srcMode.select()
      return
    }
    // 原生菜单加速键会绕过 DOM keydown：在这里给文本控件/弹层做第二道保护（决策矩阵见 editor-context）。
    const action = decideRunCmd(cmd, textEntryFocused(), modalLayerOpen())
    if (action === 'select-all') {
      const ae = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null
      ae?.select?.()
      return
    }
    if (action === 'undo' || action === 'redo') {
      try {
        document.execCommand(action)
      } catch {
        /* 浏览器不支持时忽略 */
      }
      return
    }
    if (action === 'skip') return
    switch (cmd) {
      case 'new':
        void newDoc()
        break
      case 'open':
        void doOpen()
        break
      case 'save':
        void doSave()
        break
      case 'save-as':
        void doSaveAs()
        break
      case 'save-all':
        void saveAll()
        break
      case 'reveal-in-finder':
        void revealInFinder()
        break
      case 'copy-path':
        void copyDocPath()
        break
      case 'rename':
        void renameCurrentDoc()
        break
      case 'edit-tags':
        void openSettings('general')
        break
      case 'toggle-statusbar':
        toggleStatusbar()
        break
      case 'word-count':
        showWordCount()
        break
      case 'close-tab':
        if (curId) await_closeTab(curId)
        break
      case 'undo':
        void doUndo()
        break
      case 'redo':
        void doRedo()
        break
      case 'copy':
        void copyRendered()
        break
      case 'select-all':
        void selectAll()
        break
      case 'find':
        void openSearch()
        break
      case 'p':
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
      case 'quote':
      case 'ul':
      case 'ol':
      case 'task':
      case 'code':
      case 'math':
      case 'callout':
      case 'hr':
      case 'table':
        void runBlockCommand(cmd as BlockCommand)
        break
      case 'footnote':
        void insertFootnote()
        break
      case 'toc':
        void insertToc()
        break
      case 'check-update':
        void checkUpdates(true)
        break
      case 'copy-plain':
        void copyPlainText()
        break
      case 'copy-html':
        void copyHtml()
        break
      case 'copy-markdown':
        void copyMarkdown()
        break
      case 'bold':
      case 'italic':
      case 'inline-code':
      case 'strike':
      case 'link':
      case 'highlight':
      case 'clear-format':
        void runInline(cmd as InlineCommand)
        break
      case 'insert-image':
        pickImage()
        break
      case 'print':
        void printDocument()
        break
      case 'export-docx':
        void doExport('docx')
        break
      case 'pick-notes-root':
        void pickNotesRoot()
        break
      case 'about':
        void showAbout()
        break
      case 'shortcuts':
        showShortcuts()
        break
      case 'look-up':
        void lookUpSelection()
        break
      case 'focus':
        toggleFocusMode()
        break
      case 'typewriter':
        toggleTypewriterMode()
        break
      case 'zen':
        toggleZenMode()
        break
      case 'read-only':
        void setReadOnly(!readOnly)
        break
      case 'fullscreen':
        void toggleFullscreen()
        break
      case 'split':
        void toggleSplitPreview()
        break
      case 'zoom-in':
        void applyZoom(viewZoom + 0.1)
        break
      case 'zoom-out':
        void applyZoom(viewZoom - 0.1)
        break
      case 'zoom-reset':
        void applyZoom(1)
        break
      case 'export':
        void openExport()
        break
      case 'quick-export':
        void doExport(prefs.exportFormat)
        break
      case 'source':
        void toggleSourceMode()
        break
      case 'outline':
        void toggleOutline()
        break
      case 'library':
        setSidebarTab('files')
        library.focusActive()
        break
      case 'sidebar':
        toggleSidebar()
        break
      case 'reading-settings':
        toggleReadingPanel()
        break
      case 'mindmap':
        void openMindmap()
        break
      case 'present':
        void openPresent()
        break
      case 'app-settings':
        void openSettings()
        break
      case 'command-palette':
        openCommandPalette()
        break
      case 'history':
        void openHistory()
        break
      case 'sync':
        void syncCurrent()
        break
      case 'sync-root':
        void syncRoot()
        break
      case 'trash':
        trashPanel.show()
        break
      case 'trash-file':
        void trashCurrentFile()
        break
      case 'default':
        void setDefaultApp()
        break
      default:
        break
    }
  }
  moreMenu.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-cmd]')
    if (!btn) return
    setMenu(false)
    runCmd(btn.dataset.cmd)
  })
  // 原生菜单栏（Rust 侧）：点条目或按加速键 → 发事件 → 走同一套分发。
  void import('@tauri-apps/api/event').then(({ listen }) => {
    void listen<string>('menu-cmd', (event) => {
      const id = event.payload
      if (id === 'recent-empty') return
      if (id.startsWith('recent-')) {
        const n = Number(id.slice('recent-'.length))
        if (Number.isFinite(n)) openRecentDocument(n)
        return
      }
      runCmd(id)
    })
  })
  document.addEventListener('click', () => setMenu(false))
  document.addEventListener('click', (e) => {
    if (!readingPanel.visible || readingDocked) return
    const target = e.target as Node
    if (readingPanel.el.contains(target)) return
    const elTarget = e.target as HTMLElement
    if (elTarget.closest('#icon-reading') || elTarget.closest('#more-menu')) return
    closeReadingPanel()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    document.querySelector('.lib-ctx-menu')?.remove()
    setMenu(false)
    if (slashMenu.open) slashMenu.hide()
    else if (wikilinkMenu.open) wikilinkMenu.hide()
    else if (mindmapView.visible || presentView.visible) closeModeViews()
    else if (commandPalette.visible) commandPalette.close()
    else if (exportPanel.visible) exportPanel.close()
    else if (searchPanel.visible) searchPanel.close()
    else if (historyPanel.visible) historyPanel.close()
    else if (trashPanel.visible) trashPanel.close()
    else if (readingPanel.visible) closeReadingPanel()
    else if (settingsPanel.visible) settingsPanel.requestClose()
    else if (zenMode) toggleZenMode(false)
    else if (outlinePanel.visible) setOutline(false)
    else if (fullscreen) void toggleFullscreen()
    else if (wholeDoc) void exitWholeSelection()
  })

  // F5 演示、F8 专注、F9 打字机、F11 全屏。
  document.addEventListener('keydown', (e) => {
    if (e.key === 'F5') {
      e.preventDefault()
      if (presentView.visible) presentView.close()
      else void openPresent()
    } else if (e.key === 'F8') {
      e.preventDefault()
      toggleFocusMode()
    } else if (e.key === 'F9') {
      e.preventDefault()
      toggleTypewriterMode()
    } else if (e.key === 'F11') {
      e.preventDefault()
      void toggleFullscreen()
    }
  })

  // 虚拟滚动会重挂块 → 新挂的块也得标一次专注；启动时的缩放也在这里恢复。
  // 只看 #content 的直接子节点（块挂载）；零宽探针在块内部，不会进这里。
  const contentEl = document.getElementById('content')
  if (contentEl) {
    new MutationObserver(() => {
      applyFocusMark()
      if (spanSel) void drawSpan()
    }).observe(contentEl, { childList: true })
  }
  if (viewZoom !== 1) void applyZoom(viewZoom)

  // Enter 文档级兜底：焦点偶尔不在 1px proxy 上时，textarea 监听收不到 Return。
  // 焦点已在 proxy 时绝不再处理——否则会与 textarea keydown 各插一次 `\n\n`。
  document.addEventListener(
    'keydown',
    (e) => {
      if (!isEnterKey(e) || e.ctrlKey || e.metaKey || e.altKey) return
      if (viewMode === 'source' || readOnly || proxy.ime.isComposing) return
      const ae = document.activeElement as HTMLElement | null
      if (ae === proxy.ta) return
      if (ae) {
        const tag = ae.tagName
        if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
        if (ae.isContentEditable) return
        if (!content.contains(ae) && ae !== document.body && ae !== document.documentElement) return
      }
      proxy.ta.focus({ preventScroll: true })
      if (handleEnter(e.shiftKey)) e.preventDefault()
    },
    true,
  )

  // 保存/打开的快捷键放**文档级**：代理 textarea 未必有焦点（刚打开文件时），
  // 而这两个键又不需要光标位置。Ctrl+Z/Y 仍然只在 textarea 上（要作用于编辑历史）。
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return
    // 输入框/对话框/设置页里的按键先交给控件本身：否则 ⌘A/⌘W/⌘N/⌘Z 等会误作用正文或关闭标签。
    if (textEntryFocused() || modalLayerOpen()) return
    // IME 组字中不抢格式/保存/查找等命令（见 onKey 同守卫）。
    if (proxy.ime.isComposing) return
    const k = e.key.toLowerCase()
    if (k === 'k' && !e.shiftKey && !e.altKey) {
      e.preventDefault()
      if (editorFocused()) void runInline('link')
      else openCommandPalette()
      return
    }
    if (k === 'p' && e.shiftKey && !e.altKey) {
      e.preventDefault()
      openCommandPalette()
      return
    }
    if (editorFocused() && handleFormatChord(e)) {
      e.preventDefault()
      return
    }
    if (k === 's') {
      e.preventDefault()
      if (e.altKey) void saveAll()
      else void (e.shiftKey ? doSaveAs() : doSave())
      return
    }
    if (k === 'o') {
      // Ctrl+Shift+O = 大纲；Ctrl+O = 打开
      if (e.shiftKey) {
        e.preventDefault()
        void toggleOutline()
      } else {
        e.preventDefault()
        void doOpen()
      }
      return
    }
    if (k === 'n' && !e.shiftKey) {
      e.preventDefault()
      void newDoc()
      return
    }
    if (k === 'w') {
      e.preventDefault()
      if (curId) await_closeTab(curId)
      return
    }
    if (k === 'f' && !e.shiftKey) {
      e.preventDefault()
      void openSearch()
      return
    }
    if (k === 'a' && !e.shiftKey) {
      // 源码/分栏源码窗聚焦时 ⌘A 是 textarea 原生全选；不能抢成 WYSIWYG 的整篇 wholeDoc 选择
      // （否则选不中源码、还会把隐藏的 WYSIWYG 代理/选区带置成 wholeDoc 状态）。
      if (document.activeElement === srcMode) return
      e.preventDefault()
      void selectAll()
      return
    }
    if (k === 'c' && e.shiftKey && !e.altKey) {
      if (focusInForeignField()) return
      e.preventDefault()
      void copyMarkdown()
      return
    }
    if (k === 'c' && !e.shiftKey) {
      if (focusInForeignField()) return
      e.preventDefault()
      void copyRendered()
      return
    }
    if (k === 'x' && !e.shiftKey && !e.altKey) {
      if (focusInForeignField()) return
      if (!hasEditorSelection()) return
      e.preventDefault()
      void cutSelection()
      return
    }
    if (k === 'v' && !e.shiftKey && !e.altKey) {
      if (focusInForeignField()) return
      if (document.activeElement === proxy.ta || document.activeElement === srcMode) return
      e.preventDefault()
      if (viewMode === 'source') srcMode.focus()
      else proxy.ta.focus({ preventScroll: true })
      void pasteFromClipboard()
      return
    }
    if (k === 'm' && e.shiftKey) {
      e.preventDefault()
      toggleMode()
      return
    }
    if ((k === 'e' || k === '/') && !e.shiftKey && !e.altKey) {
      if (focusInForeignField()) return
      e.preventDefault()
      void toggleSourceMode()
      return
    }
    if (k === '/' && e.altKey) {
      e.preventDefault()
      void toggleSplitPreview()
      return
    }
    if (k === 'm' && e.altKey) {
      e.preventDefault()
      if (mindmapView.visible) mindmapView.close()
      else void openMindmap()
      return
    }
    if (k === 'enter' && e.shiftKey) {
      e.preventDefault()
      toggleZenMode()
      return
    }
    if (k === ',') {
      e.preventDefault()
      void openSettings()
      return
    }
    // 视图缩放：Ctrl+= / Ctrl+- 调，Ctrl+Alt+0 回 100%（Ctrl+0..6 已经是段落命令）。
    if (k === '=' || k === '+') {
      e.preventDefault()
      void applyZoom(viewZoom + 0.1)
      return
    }
    if (k === '-') {
      e.preventDefault()
      void applyZoom(viewZoom - 0.1)
      return
    }
    if (k === '0' && e.altKey) {
      e.preventDefault()
      void applyZoom(1)
      return
    }
    // Ctrl+0..6 = 段落命令（Typora 的习惯）：0 → 正文，1..6 → 标题
    if (!e.shiftKey && /^[0-6]$/.test(k)) {
      e.preventDefault()
      void runBlockCommand(k === '0' ? 'p' : (`h${k}` as BlockCommand))
      return
    }
  })
}

/** Ctrl+W 关标签（不能在 async 的 keydown 里 await，所以包一层）。 */
function await_closeTab(id: string) {
  void closeTab(id)
}

/** 取块源码（当前块直接用缓存）。 */
async function sourceOf(index: number): Promise<string | null> {
  // 整篇选中时 activeRaw 是全文，不能当成这一块的源码。
  if (!wholeDoc && index === activeBlock) return activeRaw
  return await invoke<string | null>('get_block_source', { tab: tid(), index })
}

/** 激活某块并把光标放到指定偏移（块内、原始源码空间）。 */
async function activateBlock(
  index: number,
  src: string,
  caret: number,
  focus = true,
  keepSpan = false,
) {
  if (proxy.ime.isComposing) return
  let blk = v.nodeAt(index)
  if (!blk) {
    // 切标签/退源码模式时目标块可能还不在旧视口窗口里：先滚过去再挂载。
    await v.scrollToBlock(index)
    blk = v.nodeAt(index)
  }
  if (!blk) return
  if (!keepSpan) clearSpan()
  if (cellRange && cellRange.index !== index) clearCellRange()
  clearInlineReveal()
  activeBlock = index
  activeRaw = src
  activeNorm = normalizeSource(src)
  paintBaseRaw = src
  caretRaw = clampCaretOffset(activeRaw, v.metaAt(index)?.kind ?? 0, caret)
  wholeDoc = false
  const t = cur()
  if (t) t.whole = false
  clearImeOverlay(false)
  deferredPatch = null
  proxy.setValue(activeNorm, rawToNorm(activeRaw, caretRaw))
  // `focus=false`：查找面板在用的时候**不能抢焦点** ——
  // 焦点一走，用户接着打的字就打到文档里去了（查找框里打字却改到了正文）。
  if (focus) proxy.ta.focus({ preventScroll: true })
  applyFocusMark()
  drawCaret()
  updateDirtyUI()
  // 激活新块后重排公式编辑条：公式块弹出，非公式块收起旧编辑条并恢复高度。
  scheduleMathBar()
  if (blk.querySelector('.md-fm')) {
    fmOpen = true
    blk.classList.remove('fm-collapsed')
    const btn = blk.querySelector('.fm-toggle')
    if (btn) btn.textContent = '收起文件开头'
    v.remeasure(index)
  }
}

/** 点击渲染层 → 换算成源码偏移 → 激活该块。 */
async function activateAt(index: number, x: number, y: number) {
  if (proxy.ime.isComposing) return
  const src = await sourceOf(index)
  if (src === null) return
  const blk = v.nodeAt(index)
  if (!blk) return
  // 点空白/图片/空代码块等无文本位置：不要回退 raw 0（标题/列表/代码/HTML 会插到结构标记前）；
  // 落到可见内容起点（空围栏/空列表项在标记之后，HTML 在首字或末尾）。
  const kind = v.metaAt(index)?.kind ?? 0
  await activateBlock(index, src, pointToSource(blk, src, x, y) ?? visualStartOffset(src, kind))
}

/**
 * 点脚注引用 → 跳到定义块（M3.1）。
 *
 * 定义块可能在文档另一头，所以是**跨块**跳转：
 * 先让 Rust 查标签 → 块索引，再让虚拟滚动器滚过去，最后把光标放进定义块。
 */
/** 块元数据。当前标签的平移在虚拟滚动器上，后台标签的平移在 `t.u16` 上。 */
function blockMeta(tab: string, i: number): BlockMeta | undefined {
  if (tab === curId) return v.metaAt(i)
  const t = tabs.find((x) => x.id === tab)
  if (!t) return
  return readU16(t.blocks, t.u16, i)
}

async function jumpToFootnote(sup: HTMLElement) {
  const a = sup.querySelector('a[href^="#fn-"]')
  const href = a?.getAttribute('href') ?? ''
  let label = href.slice('#fn-'.length)
  try {
    // comrak 的 escape_href 会把非安全字符百分号编码
    label = decodeURIComponent(label)
  } catch {
    /* 转义坏了就按原样查 */
  }
  const idx = await invoke<number | null>('footnote_block', { tab: tid(), label })
  if (idx === null || idx === undefined) return
  await v.scrollToBlock(idx)
  const src = await sourceOf(idx)
  if (src !== null) await activateBlock(idx, src, 0)
}

/**
 * 勾选 / 取消勾选任务列表项：把源码里的 "[ ]" ↔ "[x]" 换掉。
 *
 * 走的是**同一条 edit 路径**（全局 UTF-16 区间），所以撤销/重做、
 * 窗口重索引全都自动生效，不需要额外的历史机制。
 */
async function toggleTask(input: HTMLInputElement) {
  return setTaskChecked(input, !input.checked)
}

/** 按目标勾选态改源码（鼠标 mousedown 在默认切换前调用 toggleTask；键盘 Space 走 change）。 */
async function setTaskChecked(input: HTMLInputElement, checked: boolean) {
  const li = input.closest('li') as HTMLElement | null
  const blk = li?.closest('.blk') as HTMLElement | null
  if (!li || !blk) return
  const index = Number(blk.dataset.index)
  const tab = tid()
  lastEdit = enqueueTabEdit(tab, async () => {
    const src =
      tab === curId && !wholeDoc && index === activeBlock
        ? activeRaw
        : await invoke<string | null>('get_block_source', { tab, index })
    if (src === null) return
    const range = srcRange(li)
    if (!range) return
    const m = /\[([ xX])\]/.exec(src.slice(range.s, range.e))
    if (!m) return
    const meta = blockMeta(tab, index)
    if (!meta) return
    const local = range.s + m.index
    const out = await invoke<EditOut>('edit', {
      tab,
      start: meta.u16_start + local,
      end: meta.u16_start + local + 3,
      text: checked ? '[ ]' : '[x]',
    })
    applyEdit(out, true, tab)
    await syncSourceView(tab)
  })
}

/** 这个文档的行尾风格（Model B：写回磁盘要保持原样）。 */
function eolOf(raw: string): string {
  return raw.includes('\r\n') ? '\r\n' : '\n'
}

/** 编辑路径的分段耗时（诊断用）：每次编辑记 [invoke 往返, applyEdit] 毫秒。 */
const editTimings: number[] = []

/** 空文档没有块。点进来或新建之后，从偏移 0 开始打字。 */
function beginEmptyEdit() {
  wholeDoc = true
  activeBlock = -1
  activeRaw = ''
  activeNorm = ''
  caretRaw = 0
  const t = cur()
  if (t) {
    t.activeBlock = -1
    t.activeRaw = ''
    t.activeNorm = ''
    t.caretRaw = 0
    t.fullRaw = ''
    t.whole = true
  }
  proxy.setValue('', 0)
  proxy.ta.focus({ preventScroll: true })
  if (shellReady && ui.welcome && !ui.welcome.hidden) updateWelcome(true)
  // reduced-motion 下 visibility 也参与 0.01ms 过渡：同 tick focus 可能被拒，下一帧再确认焦点。
  requestAnimationFrame(() => {
    if (wholeDoc && !proxy.ime.isComposing) proxy.ta.focus({ preventScroll: true })
  })
}

/**
 * 用这一笔执行时已经确认的源码做差分。
 * 全文模式替换的是差分区间，不能拿插入的那几个字去盖掉整篇。
 */
async function commitInput(tab: string, block: number, whole: boolean, value: string, t0: number, reason: BurstReason = 'input') {
  const t = tabs.find((x) => x.id === tab)
  if (!t) return
  if (!whole && block < 0) return
  const onScreen = tab === curId
  const baseRaw = whole ? t.fullRaw : onScreen ? activeRaw : t.activeRaw
  const baseNorm = whole ? normalizeSource(baseRaw) : onScreen ? activeNorm : t.activeNorm
  const d = diff(baseNorm, value)
  // 空 no-op：不发给 Rust（edit 仍会压入空撤销帧，F9/F10）。
  if (!d || isNoopEdit(baseNorm, d)) return
  const localStart = normToRaw(baseRaw, d.start)
  const localEnd = normToRaw(baseRaw, d.end)
  let start = localStart
  let end = localEnd
  if (!whole) {
    const meta = blockMeta(tab, block)
    if (!meta) return
    start = meta.u16_start + localStart
    end = meta.u16_start + localEnd
  }
  const inserted = d.text.replace(/\n/g, eolOf(baseRaw))
  // 连续单字键入/退格合并为一帧撤销；IME 确认（含单字）、单字粘贴、换行、选区替换不合并。
  // 切标签后的第一笔也不合并（Rust 侧 merge=false 同时清 merge_tail）。
  const merge = !takeBreakMerge() && burstMerge(reason, baseNorm, d)
  const now = performance.now()
  const out = await invoke<EditOut>('edit', {
    tab,
    start,
    end,
    text: inserted,
    merge,
  })
  if (whole) t.fullRaw = baseRaw.slice(0, localStart) + inserted + baseRaw.slice(localEnd)
  // 分栏：右侧 WYSIWYG 编辑后，左侧源码窗/全文基线也要同步（否则之后再点左侧输入会按旧全文算偏移写错位置）。
  if (!whole && tab === curId && srcModeOn) {
    const baseFull = t.fullRaw
    if (baseFull) {
      const rawDelta = inserted.length - (end - start)
      const s0 = srcMode.selectionStart ?? 0
      const e0 = srcMode.selectionEnd ?? s0
      t.fullRaw = baseFull.slice(0, start) + inserted + baseFull.slice(end)
      srcRaw = t.fullRaw
      srcNorm = normalizeSource(srcRaw)
      srcMode.value = srcNorm
      if (document.activeElement !== srcMode) {
        const map = (pos: number) => (pos >= end ? Math.min(srcNorm.length, pos + rawDelta) : Math.min(pos, srcNorm.length))
        srcMode.setSelectionRange(map(s0), map(e0))
      }
    }
  }
  const tInvoke = performance.now()
  applyEdit(out, false, tab, value)
  if (merge) mergeOpenTabs.add(tab)
  editTimings.push(tInvoke - now, performance.now() - tInvoke)
  noteLatency(performance.now() - t0)
  if (tab === curId) {
    if (showDiag) {
      renderStats(`按键→上屏 ${median(latWindow).toFixed(1)} ms (n=${latWindow.length})`)
    } else {
      paintStats()
    }
  }
  if (tab === curId) {
    const caret = rawToNorm(activeRaw, caretRaw)
    refreshSlashMenu(activeNorm, caret)
    void refreshWikilinkMenu(activeNorm, caret)
  }
}

/** 源码模式：差分对着上一笔已确认的全文，成功后才改 srcRaw 和待保存。 */
async function commitSource(tab: string, value: string, reason: BurstReason = 'input') {
  const t = tabs.find((x) => x.id === tab)
  if (!t) return
  const baseRaw = t.fullRaw
  const baseNorm = normalizeSource(baseRaw)
  const d = diff(baseNorm, value)
  if (!d || isNoopEdit(baseNorm, d)) return
  const text = d.text.replace(/\n/g, eolOf(baseRaw))
  const start = normToRaw(baseRaw, d.start)
  const end = normToRaw(baseRaw, d.end)
  // 源码窗连续打字/退格也按 burst 合并撤销；IME 确认/粘贴/切标签后不合并。
  const merge = !takeBreakMerge() && burstMerge(reason, baseNorm, d)
  const out = await invoke<EditOut>('edit', { tab, start, end, text, merge })
  t.fullRaw = baseRaw.slice(0, start) + text + baseRaw.slice(end)
  applyEdit(out, false, tab)
  if (merge) mergeOpenTabs.add(tab)
  if (tab === curId && srcModeOn) {
    srcRaw = t.fullRaw
    srcNorm = normalizeSource(srcRaw)
  }
}

/** 源码框不经过代理差分的那些编辑（撤销、替换、插图）落地后，把框和全文对齐到 Rust。 */
async function syncSourceView(tab: string) {
  if (!srcModeOn || tab !== curId) return
  const text = await invoke<string>('get_document_text', { tab })
  if (!srcModeOn || tab !== curId) return
  const t = tabs.find((x) => x.id === tab)
  if (t) t.fullRaw = text
  srcRaw = text
  srcNorm = normalizeSource(text)
  const sel = srcMode.selectionStart ?? srcNorm.length
  srcMode.value = srcNorm
  const at = Math.min(sel, srcNorm.length)
  srcMode.setSelectionRange(at, at)
}

/** 把 Rust 的编辑结果落到发起编辑的那个标签上。已经切走了就不改当前视图。 */
/**
 * 把一笔编辑的结果落到视图上。
 *
 * `expectInput` 是这笔编辑入队时代理框里的内容：用户可能在这笔跑完之前又敲了字，
 * 那时无条件回写会把新敲的字抹掉（快打时丢字）。传了它就只在代理框还是原样时才回写。
 */
function applyEdit(out: EditOut, keepCaret = false, origin = curId, expectInput?: string) {
  // 任何非 commitInput/commitSource 的编辑（Enter/命令/撤销/重做/粘贴块…）merge=false，Rust 侧 merge_tail 已清；
  // commit 路径在 applyEdit 之后按实际 merge 重新登记。避免切回标签时误判“还有链”而孤立首字。
  mergeOpenTabs.delete(origin)
  const t = tabs.find((x) => x.id === origin)
    if (t) {
      t.dirty = true
      t.rev++
    if (!keepCaret) t.whole = false
  }
  if (!keepCaret && origin === curId) wholeDoc = false
  if (origin !== curId) {
    if (t) {
      if (out.full) {
        // 整篇重建：后台标签的块表整体换掉。
        t.blocks = out.meta
        t.u16 = { from: 0, bias: 0 }
      } else {
        clipU16(t.blocks, t.u16, out.win_from + out.win_old_len)
        t.blocks.splice(out.win_from, out.win_old_len, ...out.meta)
        noteU16Splice(t.u16, out.win_new_len - out.win_old_len)
        foldU16(t.blocks, t.u16, out.win_from + out.win_new_len, out.u16_delta)
      }
      if (!keepCaret) {
        if (out.block_count === 0) {
          t.activeBlock = -1
          t.activeRaw = ''
          t.activeNorm = ''
          t.caretRaw = 0
          t.whole = true
          t.fullRaw = ''
        } else {
          t.activeBlock = out.caret_block
          t.activeRaw = out.caret_source
          t.activeNorm = normalizeSource(out.caret_source)
          t.caretRaw = out.caret_u16
        }
      }
    }
    renderTabBar()
    scheduleIdle()
    return
  }
  // 组字期禁止重挂活动块 DOM（候选窗会抖）；元数据仍更新，HTML 延后。
  // 同窗块数不变时 spliceBlocks 会 keepDom，组字期也不会把活动窗摘掉。
  const deferDom = proxy.ime.isComposing && !keepCaret
  // patch 会改 innerHTML；先丢掉行内展开，避免持有游离 DOM。
  if (!deferDom) clearInlineReveal()
  if (out.full) {
    // 整篇重建：块表整体替换，HTML 由虚拟滚动器按视口重新取
    // （Rust 端不再为 4 万块逐块渲染——那要 5 秒）。
    // 标签页的 blocks 必须指向新数组：否则切走再切回会用旧块表（块数/起点全部错位），
    // 下一键按旧 meta 的 u16_start 写进错误位置（真机长文两标签复现）。
    if (t) {
      t.blocks = out.meta
      t.u16 = { from: 0, bias: 0 }
    }
    if (deferDom) deferredPatch = out
    else v.setBlocks(out.meta)
  } else {
    // 块表与索引平移（编辑可能拆块/并块）。块数不变 → 保留 DOM。
    v.spliceBlocks(out.win_from, out.win_old_len, out.meta)
    // 窗口之外的块：全局 UTF-16 起点平移（内容没变，但位置动了）。
    v.shiftU16(out.win_from + out.win_new_len, out.u16_delta)
    if (deferDom) {
      deferredPatch = out
    } else {
      // 窗口内的块一起重渲染；同 html 跳过对 keepDom 邻居生效。
      v.patchBlocks(out.win_from, out.html)
      // 定义变了（改了 URL、加了脚注引用…）→ 引用它的块要重新渲染，
      // 否则链接还指着旧 URL、脚注编号还是旧的。
      if (out.defs_changed) void v.refreshMounted()
    }
  }
  dirty = true
  updateTitle()
  renderTabBar()
  docCharsCache = -1
  scheduleDocInfo()
  // 编辑/重挂后图片可能已不是同一个节点：悬空选中/手柄必须清掉，防止拖到错误块。
  queueMicrotask(() => {
    if (selectedImg && !selectedImg.isConnected) clearImageSelection()
  })
  if (keepCaret) {
    scheduleIdle()
    return
  }
  // 删空全文 / 撤销回 0 块：回到整篇编辑态（与 beginEmptyEdit 一致），否则下一键在 commitInput 里找不到块被静默丢弃。
  if (out.block_count === 0) {
    clearInlineReveal()
    beginEmptyEdit()
    if (t) {
      t.dirty = true
      t.whole = true
    }
    applyFocusMark()
    scheduleDrawCaret()
    updateDirtyUI()
    scheduleDocInfo()
    scheduleIdle()
    return
  }
  activeBlock = out.caret_block
  activeRaw = out.caret_source
  activeNorm = normalizeSource(activeRaw)
  // 空代码模板/HTML 块/表尾注释：Rust 给的 caret 可能在闭围栏/标签/注释之后，夹回可见内容内；
  // 否则回车后直接打字会把 ``` 追加成 ```x（代码块失闭围栏、整块渲染坏）。
  caretRaw = clampCaretOffset(activeRaw, v.metaAt(activeBlock)?.kind ?? 0, out.caret_u16)
  if (t) {
    t.activeBlock = activeBlock
    t.activeRaw = activeRaw
    t.activeNorm = activeNorm
    t.caretRaw = caretRaw
  }
  // 用户在这笔跑完之前又敲了字 → 代理框里是更新的内容。
  // 这时既不能拿旧文本盖回去（抹掉新敲的字），也不能动选区
  // （拨回旧位置 → 下一次按键插到新字前面 → 顺序错乱）。
  // 下一笔队列里的编辑会自己把这块拉齐。
  if (expectInput === undefined || proxy.ta.value === expectInput) {
    proxy.ime.writeBack(activeNorm)
    // 文末 Enter 用 ZWSP 占住的空段：选中它，下一键直接替换，不留幽灵字符。
    if (activeNorm === '\u200b') {
      proxy.ta.setSelectionRange(0, 1)
    } else {
      const at = rawToNorm(activeRaw, caretRaw)
      proxy.ta.setSelectionRange(at, at)
    }
  }
  if (!deferDom) {
    paintBaseRaw = activeRaw
    if (expectInput === undefined || proxy.ta.value === expectInput) {
      clearImeOverlay(false)
    } else {
      setPendingFromCommit(proxy.ta.value)
    }
  }
  applyFocusMark()
  // 撤销/整篇重建（典型：全选删除后撤销恢复长文）时 caret 可能落在文末/文首而 scroll 还在别处：
  // activeBlock 未挂载 → 光标不可见、打字改到屏幕外。任何编辑只要 caret 块未挂载，都滚进视口并重刷焦点。
  // （不能只看 out.full：真机 undo 时 out.full 未必为 true，仍会恢复 321 块而 activeBlock 不在窗口。）
  if (!deferDom && !keepCaret && activeBlock >= 0 && activeBlock < v.metaCount() && !v.nodeAt(activeBlock)) {
    const idx = activeBlock
    const originTab = origin
    // 换文档后 spacer 新高度在同一任务里还没被 WebKit 布局：立刻 set scrollTop 会按旧 scrollHeight
    // clamp（撤销恢复长文时实测被夹回 0）。等一帧布局后再滚。
    requestAnimationFrame(() => {
      if (originTab !== curId || activeBlock !== idx || !v || v.nodeAt(idx)) return
      void v.scrollToBlock(idx).then(() => {
        if (originTab === curId && activeBlock === idx) {
          applyFocusMark()
          scheduleDrawCaret()
        }
      })
    })
  }
  // patch 后下一帧再量，避免 innerHTML 当帧测空导致丢光标。
  scheduleDrawCaret()
  updateDirtyUI()
  scheduleDocInfo()
  scheduleIdle()
  scheduleMathBar()
}

/** 跨块选择状态；同块里的选择交给 textarea。类型与排序见 editor-context.ts。 */
let spanSel: SpanSel | null = null
let dragPlain = ''
let spanPaint = 0
let navTail: Promise<void> = Promise.resolve()
let dragging = false
let dragSeq = 0
let dragBlock = -1
let dragRaw = 0

function clearSpanPaint() {
  clearSpanMarks(overlay)
  // 全选带也是 .md-sel；普通选区清理不能把它顺手删掉（仍处于 wholeDoc 时补回来）。
  if (wholeDoc) syncWholeSelection()
}

function clearSpan() {
  spanSel = null
  spanPaint++
  clearSpanPaint()
}

function queueNav(job: () => Promise<void>) {
  navTail = navTail.then(job, job)
}

const SPAN_BAND_MAX = 200

function paintBand(top: number, height: number): void {
  if (height < 1) return
  const mark = document.createElement('div')
  mark.className = 'md-sel'
  mark.style.left = '0px'
  mark.style.top = `${top}px`
  mark.style.width = `${Math.max(content.clientWidth, 1)}px`
  mark.style.height = `${height}px`
  wireSelDrag(mark)
  overlay.appendChild(mark)
}

/** 全选选区带：整篇只画一层，随滚动贴住视口（不依赖已挂载块数）。 */
function wholeSelectionBand(): HTMLElement | null {
  return overlay.querySelector<HTMLElement>(':scope > .whole-sel')
}

function updateWholeBand(): void {
  const band = wholeSelectionBand()
  if (!band) return
  const n = v?.metaCount() ?? 0
  let total = 0
  if (n > 0) {
    const last = v.blockFrame(n - 1)
    if (last) total = last.top + last.height
  }
  const st = scroller.scrollTop
  const top = Math.min(st, total)
  const h = Math.max(0, Math.min(st + scroller.clientHeight, total) - top)
  band.style.left = '0px'
  band.style.top = `${top}px`
  band.style.width = `${Math.max(content.clientWidth, 1)}px`
  band.style.height = `${h}px`
  band.hidden = h < 1
}

/** 按 wholeDoc 状态同步全选视觉（#content.whole-selected / 选区带 / 专注模式不压暗）。 */
function syncWholeSelection(): void {
  const on = wholeDoc && (v?.metaCount() ?? 0) > 0
  if (content.classList.contains('whole-selected') !== on) {
    content.classList.toggle('whole-selected', on)
    scroller.classList.toggle('whole-selected', on)
  }
  const band = wholeSelectionBand()
  if (!on) {
    band?.remove()
    return
  }
  if (!band) {
    const el = document.createElement('div')
    el.className = 'md-sel whole-sel'
    el.setAttribute('aria-hidden', 'true')
    overlay.appendChild(el)
  }
  updateWholeBand()
}

// 焦点离开编辑器（Tab/点工具栏/输入框）时清掉整篇选区态：不能留下 wholeDoc + 选区带
// 但输入无效（LIVE/F8）。不抢回焦点，只还原状态。
document.addEventListener('focusin', (e) => {
  if (!wholeDoc) return
  const t = e.target as Node | null
  if (t && (t === proxy.ta || t === srcMode || content.contains(t))) return
  wholeDoc = false
  const tab = cur()
  if (tab) tab.whole = false
  clearSpan()
  applyFocusMark()
  drawCaret()
})

scroller.addEventListener(
  'scroll',
  () => {
    if (wholeDoc) updateWholeBand()
  },
  { passive: true },
)
window.addEventListener('resize', () => {
  if (wholeDoc) updateWholeBand()
})

function paintGlyphs(el: HTMLElement, src: string, s: number, e: number, host: DOMRect): number {
  let n = 0
  for (const r of sourceRangeRects(el, src, s, e)) {
    if (r.width < 1 || r.height < 1) continue
    const mark = document.createElement('div')
    mark.className = 'md-sel'
    mark.style.left = `${r.left - host.left}px`
    mark.style.top = `${r.top - host.top}px`
    mark.style.width = `${r.width}px`
    mark.style.height = `${r.height}px`
    wireSelDrag(mark)
    overlay.appendChild(mark)
    n++
  }
  return n
}

function wireSelDrag(mark: HTMLElement): void {
  mark.draggable = true
  mark.addEventListener('dragstart', (e) => {
    const text = dragPlain
    if (!text) {
      e.preventDefault()
      return
    }
    e.dataTransfer?.setData('text/plain', text)
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy'
  })
  mark.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return
    const x = e.clientX
    const y = e.clientY
    const up = (ev: MouseEvent) => {
      window.removeEventListener('mouseup', up)
      if (Math.hypot(ev.clientX - x, ev.clientY - y) > 1) return
      mark.style.pointerEvents = 'none'
      const under = document.elementFromPoint(x, y) as HTMLElement | null
      mark.style.pointerEvents = ''
      const blk = under?.closest?.('.blk') as HTMLElement | null
      const index = Number(blk?.dataset.index)
      if (!Number.isFinite(index)) return
      void activateAt(index, x, y)
    }
    window.addEventListener('mouseup', up)
  })
}

async function drawSpan() {
  if (proxy.ime.isComposing) return
  const gen = ++spanPaint
  clearSpanPaint()
  dragPlain = ''
  selectionChars = 0
  const ord = spanOrdered(spanSel)
  if (ord && !(ord.b0 === ord.b1 && ord.r0 === ord.r1)) {
    await paintSpanOrd(ord, gen)
    return
  }
  if (gen !== spanPaint) return
  paintProxyRange()
}

async function paintSpanOrd(
  ord: { b0: number; r0: number; b1: number; r1: number },
  gen: number,
): Promise<void> {
  const count = ord.b1 - ord.b0 + 1
  if (count > SPAN_BAND_MAX) {
    const a = v.blockFrame(ord.b0)
    const b = v.blockFrame(ord.b1)
    if (a && b) paintBand(a.top, Math.max(1, b.top + b.height - a.top))
  }
  const host = overlay.getBoundingClientRect()
  const parts: string[] = []
  for (let i = ord.b0; i <= ord.b1; i++) {
    if (gen !== spanPaint) return
    const el = count > SPAN_BAND_MAX ? null : v.nodeAt(i)
    const frame = v.blockFrame(i)
    const src = i === activeBlock ? activeRaw : await sourceOf(i)
    if (gen !== spanPaint || src == null) return
    const s = i === ord.b0 ? ord.r0 : 0
    const e = i === ord.b1 ? ord.r1 : src.length
    if (e <= s) continue
    parts.push(src.slice(s, e))
    if (!el) {
      if (count <= SPAN_BAND_MAX && frame) paintBand(frame.top, frame.height)
      continue
    }
    if (paintGlyphs(el, src, s, e, host) === 0 && frame) paintBand(frame.top, frame.height)
  }
  if (gen === spanPaint) {
    dragPlain = parts.join('\n')
    selectionChars = [...dragPlain].length
    announceSelection()
  }
}

/** 块内键盘选区：只量活动块，不把别的块拉进来。 */
function paintProxyRange(): void {
  if (wholeDoc || activeBlock < 0) return
  const a = proxy.ta.selectionStart ?? 0
  const b = proxy.ta.selectionEnd ?? a
  if (a === b) return
  const el = v.nodeAt(activeBlock)
  if (!el) return
  const s = normToRaw(activeRaw, Math.min(a, b))
  const e = normToRaw(activeRaw, Math.max(a, b))
  if (e <= s) return
  dragPlain = activeRaw.slice(s, e)
  selectionChars = [...dragPlain].length
  announceSelection()
  paintGlyphs(el, activeRaw, s, e, overlay.getBoundingClientRect())
}

async function placeCaret(block: number, src: string, raw: number, shift: boolean) {
  raw = Math.max(0, Math.min(raw, src.length))
  if (shift) {
    if (!spanSel) spanSel = { aBlock: activeBlock, aRaw: caretRaw, fBlock: block, fRaw: raw }
    else {
      spanSel.fBlock = block
      spanSel.fRaw = raw
    }
    if (block !== activeBlock) await activateBlock(block, src, raw, true, true)
    else {
      caretRaw = raw
      const n = rawToNorm(src, raw)
      proxy.ta.setSelectionRange(n, n)
      drawCaret()
    }
    return
  }
  clearSpan()
  if (block === activeBlock) {
    caretRaw = raw
    const n = rawToNorm(src, raw)
    proxy.ta.setSelectionRange(n, n)
    drawCaret()
    return
  }
  await activateBlock(block, src, raw)
}

async function moveToBlock(index: number, dir: -1 | 1, x: number, shift: boolean) {
  if (index < 0 || index >= v.metaCount()) return
  await v.ensureBlockVisible(index)
  const src = await sourceOf(index)
  const blk = v.nodeAt(index)
  if (src == null || !blk) return
  const box = blk.getBoundingClientRect()
  const y = dir < 0 ? box.bottom - 10 : box.top + 10
  const hit = pointToSource(blk, src, x, y)
  await placeCaret(index, src, hit ?? (dir < 0 ? src.length : 0), shift)
}

async function crossVertical(dir: -1 | 1, shift: boolean) {
  const blk = v.nodeAt(activeBlock)
  const rect = blk ? caretRect(blk, activeRaw, caretRaw) : null
  if (blk && rect) {
    const x = rect.left + 1
    const y = dir < 0 ? rect.top - 8 : rect.bottom + 8
    const box = blk.getBoundingClientRect()
    if (y > box.top && y < box.bottom) {
      const hit = pointToSource(blk, activeRaw, x, y)
      if (hit != null && hit !== caretRaw) {
        await placeCaret(activeBlock, activeRaw, hit, shift)
        return
      }
    }
    await moveToBlock(activeBlock + dir, dir, rect.left, shift)
    return
  }
  await moveToBlock(activeBlock + dir, dir, 0, shift)
}

async function crossHorizontal(dir: -1 | 1, shift: boolean) {
  const index = activeBlock + dir
  if (index < 0 || index >= v.metaCount()) return
  await v.ensureBlockVisible(index)
  const src = await sourceOf(index)
  if (src == null) return
  // 进入标记块（标题/列表/引用/代码/表格）时跳过不可见结构标记；停在 raw 0 会让打字插到 `## ` 前。
  const kind = blockMeta(curId, index)?.kind ?? 0
  const edge = dir < 0 ? visualEndOffset(src, kind) : visualStartOffset(src, kind)
  // 停在块与块的交界上时，两边偏移中间往往只隔着换行，选区画不出来。
  // 延伸选择时迈进相邻块一个字符，高亮、复制和替换才有可见的范围。
  const raw = shift && src.length > 0 ? (dir < 0 ? Math.max(0, edge - 1) : Math.min(src.length, edge + 1)) : edge
  await placeCaret(index, src, raw, shift)
}

async function collapseSpan(key: string) {
  const ord = spanOrdered(spanSel)
  clearSpan()
  if (!ord) return
  const toEnd = key === 'ArrowRight' || key === 'ArrowDown'
  const block = toEnd ? ord.b1 : ord.b0
  const raw = toEnd ? ord.r1 : ord.r0
  await v.scrollToBlock(block)
  const src = await sourceOf(block)
  if (src == null) return
  await activateBlock(block, src, raw)
}

async function replaceSpan(text: string) {
  const ord = spanOrdered(spanSel)
  if (!ord || (ord.b0 === ord.b1 && ord.r0 === ord.r1)) {
    clearSpan()
    return
  }
  const tab = tid()
  const m0 = v.metaAt(ord.b0)
  const m1 = v.metaAt(ord.b1)
  if (!m0 || !m1) return
  const start = m0.u16_start + ord.r0
  const end = m1.u16_start + ord.r1
  const inserted = text.replace(/\n/g, eolOf(activeRaw))
  clearSpan()
  lastEdit = enqueueTabEdit(tab, async () => {
    const out = await invoke<EditOut>('edit', { tab, start, end, text: inserted })
    applyEdit(out, false, tab)
    await syncSourceView(tab)
  })
}

function handleArrow(e: KeyboardEvent): boolean {
  const key = e.key
  const shift = e.shiftKey
  const ta = proxy.ta
  const pos = ta.selectionStart ?? 0
  const end = ta.selectionEnd ?? pos
  if (!shift && pos !== end && !spanSel) return false
  if (spanSel && !shift) {
    queueNav(() => collapseSpan(key))
    return true
  }
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const dir = key === 'ArrowLeft' ? -1 : 1
    const atStart = pos === 0 && end === 0
    const atEnd = pos === ta.value.length && end === ta.value.length
    if (!spanSel && ((dir < 0 && !atStart) || (dir > 0 && !atEnd))) return false
    if (spanSel && ((dir < 0 && pos > 0) || (dir > 0 && pos < ta.value.length))) {
      queueNav(async () => {
        const src = activeRaw
        const step = dir < 0 ? Math.max(0, caretRaw - 1) : Math.min(src.length, caretRaw + 1)
        await placeCaret(activeBlock, src, step, true)
      })
      return true
    }
    queueNav(() => crossHorizontal(dir, shift))
    return true
  }
  queueNav(() => crossVertical(key === 'ArrowUp' ? -1 : 1, shift))
  return true
}

/**
 * 段首 Backspace / 段尾 Delete：删掉两段之间的空行分隔，把相邻普通段落并成一段。
 * 只处理相邻的普通段落（标题/列表/引用/代码等结构块首尾不猜语义，留给块命令或源码模式）。
 */
function tryBlockMerge(dir: -1 | 1): boolean {
  if (viewMode === 'source' || readOnly || wholeDoc || activeBlock < 0 || spanSel) return false
  const index = activeBlock
  const other = index + dir
  if (other < 0 || other >= v.metaCount()) return false
  if (blockMeta(curId, index)?.kind !== KIND.PARAGRAPH || blockMeta(curId, other)?.kind !== KIND.PARAGRAPH) return false
  const pos = proxy.ta.selectionStart ?? 0
  if (pos !== (proxy.ta.selectionEnd ?? pos)) return false
  if (dir < 0 ? pos !== 0 : pos !== proxy.ta.value.length) return false
  const tab = tid()
  lastEdit = enqueueTabEdit(tab, async () => {
    if (tid() !== tab || activeBlock !== index) return
    const curMeta = blockMeta(tab, index)
    const otherMeta = blockMeta(tab, other)
    if (!curMeta || !otherMeta) return
    if (curMeta.kind !== KIND.PARAGRAPH || otherMeta.kind !== KIND.PARAGRAPH) return
    const curSrc = await sourceOf(index)
    if (curSrc == null) return
    const delStart = dir < 0 ? otherMeta.u16_start + (await sourceOf(other))!.length : curMeta.u16_start + curSrc.length
    const delEnd = dir < 0 ? curMeta.u16_start : otherMeta.u16_start
    if (delEnd <= delStart) return
    const out = await invoke<EditOut>('edit', { tab, start: delStart, end: delEnd, text: '' })
    applyEdit(out, false, tab)
  })
  return true
}

function onKey(e: KeyboardEvent): boolean {
  lastKeyDown = performance.now()
  // 组字期间按键交还输入法/原生 textarea：Cmd+Z/Cmd+B/Tab 若在这里改文档会与未提交预编辑
  // 互相踩（提交后旧文字复活/格式丢失，F6）。
  if (proxy.ime.isComposing) return false
  const mod = e.ctrlKey || e.metaKey
  if (wholeDoc && !mod && !e.altKey && e.key === 'Tab') {
    // 全选态 Tab 不得把焦点抛到工具栏而把整个选区带/wholeDoc 卡住（F8）：先退出整篇选择。
    e.preventDefault()
    void exitWholeSelection('viewport')
    return true
  }
  if (
    wholeDoc &&
    !mod &&
    !e.altKey &&
    (e.key === 'Home' || e.key === 'End' || e.key === 'PageUp' || e.key === 'PageDown')
  ) {
    // Home/End/PageUp/PageDown 同方向键：退出全选并落文首/文末（否则 proxy 只把选区缩成 0 点，
    // wholeDoc/选区带仍在，下一键把整篇标题插坏 F8）。
    e.preventDefault()
    void exitWholeSelection(e.key === 'End' || e.key === 'PageDown' ? 'end' : 'start')
    return true
  }
  if (!mod && !e.altKey && e.key === 'Escape' && wholeDoc) {
    e.preventDefault()
    void exitWholeSelection()
    return true
  }
  // 全选态按方向键：直接收起整篇选区，把光标落到文首/文末并显示常规光标。
  if (
    wholeDoc &&
    !mod &&
    !e.altKey &&
    (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown')
  ) {
    e.preventDefault()
    void exitWholeSelection(e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? 'start' : 'end')
    return true
  }
  if (mod && !e.altKey && e.key.toLowerCase() === 'c') {
    if (e.shiftKey) void copyMarkdown()
    else void copyRendered()
    return true
  }
  if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'x' && hasEditorSelection()) {
    void cutSelection()
    return true
  }
  // 普通段落边界：段首 Backspace / 段尾 Delete 删除段间空行并合并（否则 textarea 单块边界按键无反应）。
  if (!mod && !e.altKey && e.key === 'Backspace' && tryBlockMerge(-1)) return true
  if (!mod && !e.altKey && e.key === 'Delete' && tryBlockMerge(1)) return true
  if (
    spanSel &&
    !mod &&
    !e.altKey &&
    (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Delete' || isEnterKey(e))
  ) {
    const text = isEnterKey(e) ? '\n' : e.key.length === 1 ? e.key : ''
    void replaceSpan(text)
    return true
  }
  // 补全菜单（/ 与 [[）要先于 Enter 拆段处理：否则 Enter 永远选不中候选项。
  if (!mod && !e.altKey && handleSlashKey(e)) return true
  if (!mod && !e.altKey && handleWikilinkKey(e)) return true
  // Enter：非组字。组字 Enter 由 ImeGuard preventDefault（选词，不换行）。
  // 用 isEnterKey（看 code）——WebKit+IME 下 e.key 常不是 'Enter'。
  if (isEnterKey(e) && !mod && !e.altKey && !proxy.ime.isComposing) {
    if (handleEnter(e.shiftKey)) return true
  }
  if (!mod && !e.altKey && e.key === 'Tab' && handleTableTab(e.shiftKey)) return true
  if (!mod && !e.altKey && e.key === 'Tab' && handleListTab(e.shiftKey)) return true
  if (
    !mod &&
    !e.altKey &&
    viewMode !== 'source' &&
    !wholeDoc &&
    activeBlock >= 0 &&
    !proxy.ime.isComposing &&
    (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown')
  ) {
    if (handleArrow(e)) return true
  }
  if (!mod) return false
  const k = e.key.toLowerCase()
  if (k === 'z') {
    if (e.shiftKey) void doRedo()
    else void doUndo()
    return true
  }
  if (k === 'y') {
    void doRedo()
    return true
  }
  return false
}

/** 同一按键 keydown+beforeinput 可能各来一次，避免插入两遍。 */
let enterGuardUntil = 0

/**
 * Enter 换行（keydown / beforeinput 共用）。
 * 列表续写优先；否则段落拆段 `\n\n`；Shift → 硬换行 `\\\n`。
 * 代码/表等块返回 false，交给 textarea 默认软换行。
 */
function handleEnter(shift: boolean): boolean {
  if (viewMode === 'source' || readOnly) return false
  if (proxy.ime.isComposing) return false
  const now = performance.now()
  if (now < enterGuardUntil) return true
  let handled = false
  if (applyTableEnter()) return true
  if (shift) handled = applyHardBreakEnter()
  else if (!wholeDoc && activeBlock >= 0 && applyListEnter()) handled = true
  else handled = applyParagraphEnter()
  if (handled) enterGuardUntil = now + 50
  return handled
}

/** 表格单元格内 Enter：插入 GFM 单元格可用的 `<br>`，避免把表格行拆成残行/整表降级为段落。 */
function applyTableEnter(): boolean {
  if (viewMode === 'source' || readOnly || wholeDoc || activeBlock < 0) return false
  if (blockMeta(curId, activeBlock)?.kind !== KIND.TABLE || !isTable(activeRaw)) return false
  const startRaw = normToRaw(activeRaw, proxy.ta.selectionStart ?? 0)
  const endRaw = normToRaw(activeRaw, proxy.ta.selectionEnd ?? proxy.ta.selectionStart ?? 0)
  // 不在任何数据格内（例如行尾竖线外）就什么也不做，绝不让默认换行破坏表格。
  if (tableDataIndex(activeRaw, Math.min(startRaw, activeRaw.length)) < 0) return true
  const value = proxy.ta.value.slice(0, proxy.ta.selectionStart ?? 0) + '<br>' + proxy.ta.value.slice(proxy.ta.selectionEnd ?? proxy.ta.selectionStart ?? 0)
  return commitBlockValue(value, (proxy.ta.selectionStart ?? 0) + 4)
}

/** 列表项内 Enter → 同级续写或空项退出；成功则已提交编辑。 */
function applyListEnter(): boolean {
  // 只在当前块确实是列表时续写；代码块/表格/HTML 里的 "- item" 行不能被改写。
  if (activeBlock < 0 || blockMeta(tid(), activeBlock)?.kind !== KIND.LIST) return false
  const caret = proxy.ta.selectionStart ?? 0
  if (proxy.ta.selectionEnd !== caret) return false
  const fix = tryListEnter(proxy.ta.value, caret)
  if (!fix) return false
  return commitBlockValue(fix.value, fix.sel)
}

/** 代码/表/原样 HTML/列表块不走段落拆段，交给 textarea 默认 `\n`。 */
function enterKeepsSoftNewline(): boolean {
  if (wholeDoc || activeBlock < 0) return false
  const meta = blockMeta(curId, activeBlock)
  if (!meta) return false
  return (
    meta.kind === KIND.CODE ||
    meta.kind === KIND.LIST ||
    meta.kind === KIND.TABLE ||
    meta.kind === KIND.HTML
  )
}

/** 代理框写值并入队编辑（段落 Enter / 硬换行 / 列表续写共用）。 */
function commitBlockValue(value: string, sel: number, pending = false): boolean {
  proxy.setValue(value, sel)
  if (pending) setPendingFromCommit(value)
  const tab = tid()
  const block = activeBlock
  const whole = wholeDoc
  const t0 = performance.now()
  lastEdit = enqueueTabEdit(tab, () => commitInput(tab, block, whole, value, t0))
  return true
}

/** 段落/标题等 Enter → 插入空行拆成新段（所见即所得换行）。 */
function applyParagraphEnter(): boolean {
  if (enterKeepsSoftNewline()) return false
  const caret = proxy.ta.selectionStart ?? 0
  const end = proxy.ta.selectionEnd ?? caret
  const norm = proxy.ta.value
  const after = norm.slice(end)
  // 光标后只剩空白时也要 ZWSP 占住新段（`hello|   ` → 否则 `\n\n   ` 仍是 1 块）。
  // 空白留在旧段末尾，避免丢字符，也避免 ZWSP 块变成 `\u{200b}   ` 刮不掉。
  const onlyWs = after.trim() === ''
  const br = onlyWs ? '\n\n\u200b' : '\n\n'
  const value = onlyWs
    ? norm.slice(0, caret) + after + br
    : norm.slice(0, caret) + br + after
  const sel = onlyWs ? caret + after.length + br.length : caret + br.length
  return commitBlockValue(value, sel, true)
}

/** Shift+Enter → CommonMark 硬换行（渲染为 <br>）。 */
function applyHardBreakEnter(): boolean {
  if (enterKeepsSoftNewline()) return false
  const caret = proxy.ta.selectionStart ?? 0
  const end = proxy.ta.selectionEnd ?? caret
  const norm = proxy.ta.value
  const value = norm.slice(0, caret) + '\\\n' + norm.slice(end)
  return commitBlockValue(value, caret + 2)
}

async function doUndo() {
  clearSpan()
  const tab = tid()
  lastEdit = enqueueTabEdit(tab, async () => {
    const out = await invoke<EditOut | null>('undo', { tab })
    if (out) applyEdit(out, false, tab)
    await syncSourceView(tab)
  })
  await lastEdit
}

async function doRedo() {
  clearSpan()
  const tab = tid()
  lastEdit = enqueueTabEdit(tab, async () => {
    const out = await invoke<EditOut | null>('redo', { tab })
    if (out) applyEdit(out, false, tab)
    await syncSourceView(tab)
  })
  await lastEdit
}

function clearImeOverlay(clearComposingClass = true): void {
  imePendingText = ''
  imePendingAt = 0
  imeComposingText = ''
  imeComposingAt = 0
  preeditEl.hidden = true
  preeditEl.textContent = ''
  preeditEl.classList.remove('pending')
  proxy.ta.style.width = '1px'
  if (clearComposingClass) caretEl.classList.remove('composing')
}

/** @deprecated 兼容自检旧名 */
function clearImePreedit(): void {
  clearImeOverlay()
}

/** 确认后立刻画待落盘字（与当前 DOM 对齐的 paintBase 上定位）。 */
function setPendingFromCommit(value: string): void {
  const baseNorm = normalizeSource(paintBaseRaw || activeRaw)
  // 组字中 value 尾部是预编辑，只把组字起点之前的当成已确认。
  const committed = proxy.ime.isComposing ? value.slice(0, proxy.ime.composeStart) : value
  const d = diff(baseNorm, committed)
  if (!d || !d.text) {
    if (!proxy.ime.isComposing) {
      imePendingText = ''
      imePendingAt = 0
      imeComposingText = ''
    }
    drawCaret()
    return
  }
  imePendingText = d.text
  imePendingAt = d.start
  if (!proxy.ime.isComposing) imeComposingText = ''
  if (!proxy.ime.isComposing) caretEl.classList.remove('composing')
  drawCaret()
}

function flushDeferredPatch(): void {
  const out = deferredPatch
  if (!out || proxy.ime.isComposing) return
  deferredPatch = null
  if (out.full) {
    v.setBlocks(out.meta)
  } else {
    v.patchBlocks(out.win_from, out.html)
    if (out.defs_changed) void v.refreshMounted()
  }
  paintBaseRaw = activeRaw
  // 可能已有下一笔确认字的 pending：按当前 value 重算，勿直接清空。
  if (proxy.ta.value !== normalizeSource(paintBaseRaw)) {
    setPendingFromCommit(proxy.ta.value)
  } else {
    clearImeOverlay(false)
    scheduleDrawCaret()
  }
}

/**
 * 代理框 / 幽灵字跟**光标所在元素**的字体对齐（标题 26px/粗体、行内粗体、代码等），
 * 不是块外壳 .blk（它只继承 body 15px）——否则标题里组字时预编辑只有 15px，宽度/候选窗/光标全偏。
 */
function syncProxyFont(blk: HTMLElement, src: string, off: number): void {
  let host: Element | null = null
  const pos = sourceToDom(blk, src, off)
  if (pos) {
    const n: Node = pos.node
    host = n.nodeType === Node.TEXT_NODE ? n.parentElement : n instanceof Element ? n : null
  }
  if (!host) host = fallbackCaretElement(blk, off) ?? deepestSrcEl(blk, off) ?? blk
  const cs = getComputedStyle(host)
  const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily}`
  proxy.ta.style.font = font
  proxy.ta.style.letterSpacing = cs.letterSpacing
  preeditEl.style.font = font
  preeditEl.style.letterSpacing = cs.letterSpacing
}

/** 光标进入行内样式时展开 markdown 标记（所见即所得：离开再收起）。 */
let revealEl: HTMLElement | null = null
let revealHtml = ''
let revealRaw = ''
let revealBlock = -1

function clearInlineReveal(): void {
  if (!revealEl) return
  if (revealEl.isConnected) {
    revealEl.innerHTML = revealHtml
    revealEl.classList.remove('md-inline-reveal')
  }
  revealEl = null
  revealHtml = ''
  revealRaw = ''
  revealBlock = -1
}

/** 展开：html 里所有 Markdown 语法（含内层 `**`、`*`、`` ` ``、`[`/`](url)`）都进 `.md-mark`；
 *  内层行内格式元素（em/strong/code/del/a/mark）保留原节点递归展开；实体/转义按可见文本显示。 */
function applyInlineReveal(el: HTMLElement, raw: string, r: { s: number; e: number }): void {
  const inner: Element[] = []
  for (const c of Array.from(el.querySelectorAll('[data-src]'))) {
    if (!isInlineMarkEl(c)) continue
    const cr = srcRange(c)
    if (!cr || cr.s < r.s || cr.e > r.e || (cr.s === r.s && cr.e === r.e)) continue
    inner.push(c)
  }
  replaceWithReveal(el, raw, inner, r.s)
}

/** @returns 是否改动了 DOM（调用方需在改动后重测光标）。 */
function syncInlineReveal(): boolean {
  if (prefs.foldMarks === false && revealEl && revealBlock === activeBlock) return false
  if (wholeDoc || activeBlock < 0 || proxy.ime.isComposing || imeHasOverlay()) {
    if (revealEl) {
      clearInlineReveal()
      return true
    }
    return false
  }
  const blk = v?.nodeAt(activeBlock)
  if (!blk) {
    if (revealEl) {
      clearInlineReveal()
      return true
    }
    return false
  }
  if (revealBlock >= 0 && revealBlock !== activeBlock) {
    clearInlineReveal()
  }
  // 已展开：只要光标还在同一个展开元素的源码区间内（含内层 em/strong/code），就保持外层展开。
  // 否则光标移进内层子元素时 deepestSrcEl 会切到子元素，外层标记瞬间收起/只剩内层标记。
  if (revealEl && revealEl.isConnected && revealBlock === activeBlock) {
    const rr = srcRange(revealEl)
    if (rr && caretRaw >= rr.s && caretRaw < rr.e) {
      const raw = activeRaw.slice(rr.s, rr.e)
      if (raw !== revealRaw) {
        revealRaw = raw
        applyInlineReveal(revealEl, raw, rr)
        return true
      }
      return false
    }
    clearInlineReveal()
    return true
  }
  const el = deepestSrcEl(blk, caretRaw)
  if (!el || el === blk || !isInlineMarkEl(el)) {
    if (revealEl) {
      clearInlineReveal()
      return true
    }
    return false
  }
  const r = srcRange(el)
  // data-src 是半开区间 [s, e)：光标落在 e 上 = 已离开，必须收起。
  if (!r || caretRaw < r.s || caretRaw >= r.e) {
    if (revealEl) {
      clearInlineReveal()
      return true
    }
    return false
  }
  const raw = activeRaw.slice(r.s, r.e)
  // 没有可见文字（纯图/空链接）或源码里根本没有可展开的标记（`raw === 可见文本`）→ 不展开。
  const visible = projectVisible(raw).text
  if (!visible || raw === visible) {
    if (revealEl) {
      clearInlineReveal()
      return true
    }
    return false
  }
  clearInlineReveal()
  revealEl = el as HTMLElement
  revealHtml = el.innerHTML
  revealRaw = raw
  revealBlock = activeBlock
  el.classList.add('md-inline-reveal')
  applyInlineReveal(el as HTMLElement, raw, r)
  return true
}

/** 画光标，并把代理 textarea 挪到光标处（IME 候选窗的锚点）。 */
function drawCaret(fromRetry = false) {
  const blk = v?.nodeAt(activeBlock)
  if (!blk || wholeDoc) {
    clearInlineReveal()
    caretEl.style.display = 'none'
    lastCaretGeom = null
    preeditEl.hidden = true
    paintTableCell()
    syncImeStrip()
    return
  }
  // 组字/pending 时 DOM 可能尚未含新字，必须用 paintBase 定位。
  const overlayPaint = imeHasOverlay()
  // 所见即所得：进入行内样式展开 `**` 等标记，离开收起；须在测光标前完成。
  if (!overlayPaint) syncInlineReveal()
  else if (revealEl) clearInlineReveal()
  const srcForCaret = overlayPaint ? paintBaseRaw || activeRaw : activeRaw
  const offForCaret = overlayPaint
    ? normToRaw(srcForCaret, Math.min(imeOverlayAt(), normalizeSource(srcForCaret).length))
    : caretRaw
  // 字体按光标所在元素（标题/行内粗体/代码）同步，须在测预编辑宽度前完成。
  syncProxyFont(blk, srcForCaret, offForCaret)
  // 组字期禁止改 DOM（零宽探针会抖候选窗）。
  const rect = caretRect(blk, srcForCaret, offForCaret, !overlayPaint)
  const host = overlay.getBoundingClientRect()
  const gap = 1
  if (!rect) {
    // 保留上一帧几何，勿 display:none（会丢光标并重启闪烁）。
    if (lastCaretGeom) {
      caretEl.style.display = 'block'
      caretEl.style.left = `${lastCaretGeom.left}px`
      caretEl.style.top = `${lastCaretGeom.top}px`
      caretEl.style.height = `${lastCaretGeom.height}px`
      holdCaretSteady()
      proxy.ta.style.width = '1px'
      proxy.place(
        new DOMRect(host.left + lastCaretGeom.left, host.top + lastCaretGeom.top, 1, lastCaretGeom.height),
        host,
      )
    }
    if (!fromRetry) {
      if (!caretMissPending) {
        caretMissPending = true
        requestAnimationFrame(() => {
          caretMissPending = false
          drawCaret(true)
        })
      }
    } else {
      caretEl.style.display = 'none'
    }
    if (!overlayPaint) preeditEl.hidden = true
    syncImeStrip()
    return
  }
  caretMissPending = false
  const left = rect.left - host.left + gap
  const top = rect.top - host.top
  const height = Math.max(rect.height || 16, 14)

  // 待落盘实心字 + 组字幽灵：贴在插入点；光标画在文字**右侧**（不能叠在首字上）。
  if (overlayPaint) {
    const text = imeOverlayText()
    preeditEl.hidden = false
    preeditEl.classList.toggle('pending', !!imePendingText && !imeComposingText)
    preeditEl.textContent = text
    preeditEl.style.left = `${left}px`
    preeditEl.style.top = `${top}px`
    preeditEl.style.height = `${height}px`
    preeditEl.style.lineHeight = `${height}px`
    const w = Math.max(preeditEl.offsetWidth, 8)
    caretEl.style.display = 'block'
    caretEl.style.left = `${left + w}px`
    caretEl.style.top = `${top}px`
    caretEl.style.height = `${height}px`
    lastCaretGeom = { left: left + w, top, height }
    holdCaretSteady()
    // 候选窗锚点：WebKit 组字期固定代理框（挪动会打断 Sogou marked text），其它平台/非组字跟到预编辑末尾。
    const webkit = document.documentElement.classList.contains('md-webkit')
    const anchor = proxyAnchorFor(rect, height, w, proxy.ime.isComposing, webkit)
    proxy.ta.style.width = `${anchor.width}px`
    proxy.place(new DOMRect(anchor.left, anchor.top, anchor.width, anchor.height), host)
  } else {
    preeditEl.hidden = true
    preeditEl.textContent = ''
    preeditEl.classList.remove('pending')
    caretEl.style.display = 'block'
    caretEl.style.left = `${left}px`
    caretEl.style.top = `${top}px`
    caretEl.style.height = `${height}px`
    lastCaretGeom = { left, top, height }
    holdCaretSteady()
    proxy.ta.style.width = '1px'
    proxy.place(new DOMRect(rect.left + gap, rect.top, 1, height), host)
  }

  // 定位偏差：代理 textarea vs 渲染层 caret（组字期比的是末尾锚点）。
  const ta = proxy.ta.getBoundingClientRect()
  const caretBox = caretEl.getBoundingClientRect()
  caretDev = {
    dx: Math.abs(ta.left - caretBox.left),
    dy: Math.abs(ta.top - caretBox.top),
  }
  paintTableCell()
  syncImeStrip()
  void drawSpan()
  keepTypewriter(rect)
}

// --- 视图：所见即所得 / 源码 / 分栏预览 ---------------------------------

let srcRaw = ''
let srcNorm = ''
/** 源码窗是否打开（纯源码或分栏左侧）。兼容旧判断。 */
let srcModeOn = false

async function loadSourcePane(): Promise<void> {
  const tab = tid()
  await editTail.get(tab)
  srcRaw = await invoke<string>('get_document_text', { tab })
  srcNorm = normalizeSource(srcRaw)
  const t = tabs.find((x) => x.id === tab)
  if (t) {
    t.fullRaw = srcRaw
    t.whole = false
  }
  wholeDoc = false
  syncWholeSelection()
  srcMode.value = srcNorm
}

async function leaveSourceOnlyState(): Promise<void> {
  const tab = tid()
  const meta = await invoke<DocMeta>('doc_meta', { tab })
  const t = cur()
  if (t) t.blocks = meta.blocks
  docCharsCache = -1
  if (meta.blocks.length === 0) {
    v.setBlocks([])
    await v.whenSettled()
    beginEmptyEdit()
    return
  }
  // 回到源码光标所在块，而不是把 activeBlock 留成 -1（否则打字全丢进代理框）。
  const rawOff = normToRaw(srcRaw, srcMode.selectionStart ?? 0)
  let index = 0
  for (let i = 0; i < meta.blocks.length; i++) {
    if ((meta.blocks[i]?.u16_start ?? 0) <= rawOff) index = i
    else break
  }
  const start = meta.blocks[index]?.u16_start ?? 0
  scroller.scrollTop = (scroller.scrollTop || 0) // no-op; keep scroll from previous view
  v.setBlocks(meta.blocks)
  await v.scrollToBlock(index)
  const src = await invoke<string | null>('get_block_source', { tab, index })
  if (src !== null) await activateBlock(index, src, Math.max(0, Math.min(src.length, rawOff - start)))
  else beginEmptyEdit()
}

async function setViewMode(mode: ViewMode): Promise<void> {
  const prev = viewMode
  if (mode === prev) {
    syncSrcButtons()
    return
  }
  viewMode = mode
  srcModeOn = mode === 'source' || mode === 'split'
  syncSrcButtons()
  slashMenu.hide()
  wikilinkMenu.hide()

  if (mode === 'source') {
    await loadSourcePane()
    srcMode.focus()
    srcMode.setSelectionRange(0, 0)
    srcMode.scrollTop = 0
    updateDocInfo()
    return
  }

  if (mode === 'split') {
    await loadSourcePane()
    if (prev === 'source') await leaveSourceOnlyState()
    updateDocInfo()
    requestAnimationFrame(() => v?.update())
    return
  }

  // wysiwyg
  if (prev === 'source') await leaveSourceOnlyState()
  else if (prev === 'split') {
    // 分栏里可能改过源码：块表已由 applyEdit 更新，只需清掉源码窗焦点态
    docCharsCache = -1
  }
  updateDocInfo()
  requestAnimationFrame(() => {
    v?.update()
    proxy.ta.focus({ preventScroll: true })
  })
}

async function toggleSourceMode(on?: boolean): Promise<void> {
  const want = on ?? viewMode !== 'source'
  await setViewMode(want ? 'source' : 'wysiwyg')
}

async function toggleSplitPreview(on?: boolean): Promise<void> {
  const want = on ?? viewMode !== 'split'
  await setViewMode(want ? 'split' : 'wysiwyg')
}

// --- 打开 / 保存（M0.6）-------------------------------------------------

/** 标题：文件名 + 脏标记（●）+ 块数。 */
function updateTitle() {
  const name = docPath ? docPath.split(/[\\/]/).pop()! : '未命名'
  document.title = `${dirty ? '● ' : ''}${name} · ${titleBase}`
}

/** Ctrl+S：**原样写回**磁盘（Model B）。 */
async function doSave() {
  const t = cur()
  if (!t) return
  if (!t.path) return doSaveAs()
  await saveTab(t)
}

/** Ctrl+Shift+S：另存为。对话框在 Rust 里，未命名文档也走这里。 */
async function doSaveAs(): Promise<boolean> {
  const t = cur()
  if (!t) return false
  try {
    await editTail.get(t.id)
    const oldDraftKey = draftKeyFor(t)
    const out = await invoke<SaveOut | null>('save_document_as', { tab: t.id })
    if (!out) return false
    const p = out.path
    const oldPath = t.path
    t.path = p
    t.draftKeyOverride = undefined
    if (oldPath && oldPath !== p) delete readingViews[oldPath]
    rememberReading(p, t.reading)
    if (t.id === curId) docPath = p
    sessionStorage.setItem('md-path', p)
    dirty = false
    t.dirty = false
    t.savedAt = Date.now()
    lastSavedAt = t.savedAt
    updateTitle()
    if (out.scrubbed) await resyncAfterScrub(t)
    // 未命名/旧路径的草稿键随另存为一起 retire，避免欢迎页再冒出旧草稿。
    for (const key of draftKeysToRetire(oldDraftKey, p)) {
      void invoke('delete_draft', { key }).catch(() => undefined)
    }
    armSaveCadence()
    renderTabBar()
    await refreshLibrary()
    updateCrumb()
    if (prefs.showSidebar && prefs.sidebarTab === 'backlinks') void refreshBacklinks()
    renderStats(`已另存为 · ${p}`)
    rememberRecent(p)
    return true
  } catch (e) {
    renderStats(`另存为失败：${String(e)}`)
    return false
  }
}

/** 保存刮掉 ZWSP 后：任意标签都刷新块表；当前标签再对齐光标。 */
async function resyncAfterScrub(t: Tab): Promise<void> {
  t.fullRaw = ''
  const meta = await invoke<DocMeta>('doc_meta', { tab: t.id })
  t.blocks = meta.blocks
  t.byteLen = meta.byte_len
  if (t.id !== curId) {
    if (meta.block_count === 0) {
      t.activeBlock = -1
      t.activeRaw = ''
      t.activeNorm = ''
      t.caretRaw = 0
      return
    }
    let idx = t.activeBlock
    if (idx < 0 || idx >= meta.block_count) idx = meta.block_count - 1
    const src = await invoke<string | null>('get_block_source', { tab: t.id, index: idx })
    if (src === null) {
      t.activeBlock = -1
      t.activeRaw = ''
      t.activeNorm = ''
      t.caretRaw = 0
      return
    }
    t.activeBlock = idx
    t.activeRaw = src
    t.activeNorm = normalizeSource(src)
    t.caretRaw = Math.min(t.caretRaw, src.length)
    return
  }
  v.setBlocks(meta.blocks)
  await v.whenSettled()
  if (meta.block_count === 0) {
    activeBlock = -1
    activeRaw = ''
    activeNorm = ''
    caretRaw = 0
    paintBaseRaw = ''
    t.activeBlock = -1
    t.activeRaw = ''
    t.activeNorm = ''
    t.caretRaw = 0
    applyFocusMark()
    drawCaret()
    return
  }
  let idx = activeBlock
  if (idx < 0 || idx >= meta.block_count) idx = meta.block_count - 1
  const src = await invoke<string | null>('get_block_source', { tab: t.id, index: idx })
  if (src === null) return
  await activateBlock(idx, src, Math.min(caretRaw, src.length))
}

async function revealInFinder(): Promise<void> {
  if (!docPath) {
    renderStats('请先保存文档')
    return
  }
  try {
    await revealItemInDir(docPath)
    renderStats(revealPhrase)
  } catch (e) {
    reportFailure(`${revealPhrase}失败：${String(e).replace(/^Error:\s*/, '')}`)
  }
}

async function copyDocPath(): Promise<void> {
  if (!docPath) {
    renderStats('请先保存文档')
    return
  }
  try {
    await navigator.clipboard.writeText(docPath)
    renderStats('已复制路径')
  } catch (e) {
    renderStats(`复制失败：${String(e)}`)
  }
}

async function renameCurrentDoc(): Promise<void> {
  const t = cur()
  if (!t?.path) {
    renderStats('请先保存文档再重命名')
    return
  }
  const current = t.path.split(/[\\/]/).pop() || '未命名.md'
  const next = await askText('新文件名', current, '重命名')
  if (next == null) return
  const name = next.trim()
  if (!name || name === current) return
  try {
    const p = await invoke<string>('rename_document', { tab: t.id, newName: name })
    const oldPath = t.path
    t.path = p
    if (oldPath && oldPath !== p) {
      delete readingViews[oldPath]
      if (prefs.recordRecent) {
        settings.recent = [p, ...settings.recent.filter((x) => x !== oldPath && x !== p)].slice(0, 20)
        void invoke('save_settings', { settings })
      }
    }
    if (t.id === curId) docPath = p
    sessionStorage.setItem('md-path', p)
    rememberReading(p, t.reading)
    // 草稿键按路径 FNV：改名后旧键的草稿删掉（新路径由 Rust 迁移历史/标签/同步状态）。
    if (oldPath && oldPath !== p) void invoke('delete_draft', { key: draftKeyForPath(oldPath) }).catch(() => undefined)
    updateTitle()
    renderTabBar()
    rememberRecent(p)
    await refreshLibrary()
    if (prefs.showSidebar && prefs.sidebarTab === 'backlinks') void refreshBacklinks()
    renderStats(`已重命名 · ${p.split(/[\\/]/).pop()}`)
  } catch (e) {
    renderStats(`重命名失败：${String(e)}`)
  }
}

function toggleStatusbar(): void {
  prefs.showStatusbar = !prefs.showStatusbar
  savePrefs()
  applyPrefs()
  renderStats(prefs.showStatusbar ? '状态栏：开' : '状态栏：关')
}

function showWordCount(): void {
  const chars = docChars()
  const blocks = typeof v !== 'undefined' ? v.metaCount() : 0
  const name = docPath ? docPath.split(/[\\/]/).pop()! : '未命名'
  const line = `${name} · ${chars.toLocaleString('zh-CN')} 字 · ${blocks} 块`
  renderStats(line)
  updateDocInfo()
  document.getElementById('wordcount-pop')?.remove()
  const back = document.createElement('div')
  back.id = 'wordcount-pop'
  back.className = 'modal-back'
  const box = document.createElement('div')
  box.className = 'modal-box'
  const p = document.createElement('p')
  p.textContent = line
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.textContent = '关闭'
  btn.onclick = () => back.remove()
  box.append(p, btn)
  back.appendChild(box)
  back.addEventListener('click', (e) => {
    if (e.target === back) back.remove()
  })
  document.body.appendChild(back)
}

/** Ctrl+O：打开另一个文件（**新标签页**）。 */
async function doOpen() {
  const path = await invoke<string | null>('pick_open_path')
  if (!path) return
  await openDoc(path, true)
  updateWelcome(true)
}

/**
 * 打开一个文件并重建视图（换文档 = 新的块表 + 清掉旧的光标状态）。
 *
 * 有未保存的改动时**先存盘再打开**——不弹模态框（原生对话框容易被忽略），
 * 也不静默丢弃正在写的东西。存盘失败就不打开。
 */
async function openPath(path: string) {
  // 始终开新标签：当前标签的未保存内容不受影响，不需要先保存/询问。
  await openDoc(path, true)
  updateWelcome(true)
}

/** 同一个路径打开失败（授权/权限/编码）时的统一提示，不吞错误。 */
async function openManyPaths(paths: string[]): Promise<void> {
  for (const p of paths) {
    try {
      await openPath(p)
    } catch (e) {
      renderStats(`没打开 ${p.split(/[\\/]/).pop() || p}：${String(e).replace(/^Error:\s*/, '')}`)
    }
  }
}

// --- M6.1 搜索 / M9.1 查找替换 ------------------------------------------

/** 当前搜索的命中（全局 UTF-16 区间）。 */
let searchHits: SearchHit[] = []
/** 这些命中是哪个标签、哪一版文档搜出来的。对不上就丢掉重搜。 */
let searchBind: { tab: string; rev: number } | null = null
/** 当前命中的下标（-1 = 没选中）。 */
let searchCur = -1

const searchPanel = createSearchPanel({
  onQuery: (q) => void runSearch(q),
  onClose: () => {
    searchPanel.el.style.top = ''
    searchPanel.close()
  },
  onPrev: () => void selectHit(searchCur - 1),
  onNext: () => void selectHit(searchCur + 1),
  onReplace: () => void replaceCurrent(),
  onReplaceAll: () => void replaceAll(),
})

async function openSearch() {
  searchPanel.open()
  await runSearch(searchPanel.input.value)
}

/**
 * 搜索并填结果。
 *
 * `keepIndex`：重搜后要选中第几条（替换之后要停在"下一条"上）。
 */
async function runSearch(query: string, keepIndex = 0) {
  if (!query.trim()) {
    searchHits = []
    searchBind = null
    searchCur = -1
    searchPanel.setResults([], 0)
    paintFindMarks()
    return
  }
  const tab = tid()
  const rev = cur()?.rev ?? 0
  try {
    const flags = searchPanel.flags()
    const hits = await invoke<SearchHit[]>('search_document', {
      tab,
      query,
      limit: 2000,
      caseSensitive: flags.caseSensitive,
      wholeWord: flags.wholeWord,
      regex: flags.useRegex,
    })
    if (tab !== curId || (cur()?.rev ?? 0) !== rev) return
    searchHits = hits
    searchBind = { tab, rev }
    searchCur = hits.length ? Math.min(keepIndex, hits.length - 1) : -1
    const rows = hits.map((h, i) => ({
      title: h.preview,
      detail: `行 ${h.line}`,
      onPick: () => void selectHit(i),
    }))
    if (hits.length >= 2000) {
      rows.push({
        title: '还有更多，只列出前 2000 条',
        detail: '',
        onPick: () => undefined,
      })
    }
    searchPanel.setResults(rows, hits.length)
    paintFindMarks()
    if (searchCur >= 0) {
      await jumpTo(searchHits[searchCur].block, searchHits[searchCur].u16_start, false)
    }
    searchPanel.setCurrent(searchCur)
  } catch (e) {
    const msg = String(e).replace(/^Error:\s*/, '')
    searchHits = []
    searchBind = null
    searchCur = -1
    searchPanel.setResults([], 0)
    paintFindMarks()
    if (msg.includes('表达式太慢')) reportFailure('表达式太慢，已停止')
    else if (msg.includes('正则无效')) reportFailure(msg)
    else reportFailure(`搜索失败：${msg}`)
  }
}

/** 选中第 i 条命中（循环），并把光标跳过去（**不抢焦点**，查找框里还要继续打字）。 */
async function selectHit(i: number) {
  if (searchHits.length === 0) return
  const n = searchHits.length
  searchCur = ((i % n) + n) % n
  searchPanel.setCurrent(searchCur)
  const h = searchHits[searchCur]
  await jumpTo(h.block, h.u16_start, false)
}

/**
 * 替换**当前**这一条命中，然后停在下一条上。
 *
 * 替换走的是**同一条 edit 路径**（全局 UTF-16 区间）→ 撤销/重做自动生效。
 */
async function replaceCurrent() {
  const tab = tid()
  const text = searchPanel.replaceInput.value
  const query = searchPanel.input.value
  const at = searchCur
  lastEdit = enqueueTabEdit(tab, async () => {
    const t = tabs.find((x) => x.id === tab)
    if (!searchBind || searchBind.tab !== tab || searchBind.rev !== t?.rev) {
      searchHits = []
      searchBind = null
      if (tab === curId) {
        await runSearch(query)
        renderStats('查找结果已过期，已按当前文档重新搜索')
      }
      return
    }
    const h = searchHits[at]
    if (!h) return
    if (h.u16_end <= h.u16_start) {
      renderStats('这条命中跨块空白（零宽），不替换')
      return
    }
    const out = await invoke<EditOut>('edit', {
      tab,
      start: h.u16_start,
      end: h.u16_end,
      text,
    })
    applyEdit(out, false, tab)
    await syncSourceView(tab)
    if (tab === curId) await runSearch(query, at)
  })
  await lastEdit
}

/**
 * 替换**全部**命中。
 *
 * 从后往前替换 → 前面那些命中的偏移不受影响（编辑在后半段不影响前半段的偏移）。
 * 一次 edit 换完全部命中，撤销一步就能回来。
 */
async function replaceAll() {
  const query = searchPanel.input.value
  if (!query.trim()) return
  const text = searchPanel.replaceInput.value
  const tab = tid()
  lastEdit = enqueueTabEdit(tab, async () => {
    let hits: SearchHit[]
    try {
      hits = await invoke<SearchHit[]>('search_document', { tab, query, limit: 0 })
    } catch (e) {
      renderStats(`替换失败：${String(e)}`)
      return
    }
    if (tab !== curId) return
    const targets = hits.filter((h) => h.u16_end > h.u16_start).sort((a, b) => b.u16_start - a.u16_start)
    const fresh = await invoke<string>('get_document_text', { tab })
    let next = fresh
    for (const h of targets) {
      next = next.slice(0, h.u16_start) + text + next.slice(h.u16_end)
    }
    const out = await invoke<EditOut>('edit', { tab, start: 0, end: fresh.length, text: next })
    applyEdit(out, false, tab)
    await syncSourceView(tab)
    if (tab === curId) await runSearch(query)
    renderStats(`已替换 ${targets.length} 处`)
    const note = document.getElementById('search-replace-note')
    if (note) note.textContent = `已替换 ${targets.length} 处，撤销一步可以全部还原`
  })
  await lastEdit
}

/** 跳到某个块的某个**全局** UTF-16 偏移。 */
async function jumpTo(block: number, globalU16: number, focus = true) {
  await v.scrollToBlock(block)
  const src = await sourceOf(block)
  if (src === null) return
  const meta = v.metaAt(block)
  let local = meta ? Math.max(0, globalU16 - meta.u16_start) : 0
  // 大纲/块级跳转（globalU16=块起点）：落到可见内容起点，别停在 `## ` / `- ` / `> ` 前面，
  // 否则用户看着在标题开头，一打字或 IME 组字却插到标记前，直接破坏块结构。
  if (meta && local === 0 && globalU16 <= meta.u16_start) local = visualStartOffset(src, meta.kind)
  await activateBlock(block, src, local, focus)
  requestAnimationFrame(() => nudgeFindClear())
}

// --- M6.2 大纲 / 反向链接 / 导图演示 ------------------------------------

let backlinksGen = 0
async function refreshBacklinks(): Promise<void> {
  const gen = ++backlinksGen
  const path = cur()?.path || docPath
  if (!path) {
    backlinksPanel.setEmpty('先打开一篇有路径的文档，才能查反向链接。')
    return
  }
  if (!settings.notes_root) {
    backlinksPanel.setEmpty('还没有笔记库。选择一个文件夹后，侧栏会列出里面的笔记。', {
      label: '选择笔记库文件夹',
      run: () => void pickNotesRoot(),
    })
    return
  }
  try {
    const hits = await invoke<BacklinkHit[]>('find_backlinks', { target: path })
    // 慢扫描回来时已切了文档/取消选择：丢弃过期结果，避免串台。
    if (gen !== backlinksGen || (cur()?.path || docPath) !== path) return
    const label = path.split(/[\\/]/).pop() || path
    backlinksPanel.setItems(hits, label)
  } catch (e) {
    if (gen !== backlinksGen) return
    backlinksPanel.setEmpty(`扫描失败：${String(e)}`)
  }
}

/** 按 1-based 行号跳到对应块（反向链接定位）。 */
async function jumpToDocLine(line1: number): Promise<void> {
  try {
    await v.whenSettled()
    const n = v.metaCount()
    if (n === 0) return
    let block = 0
    for (let i = 0; i < n; i++) {
      const m = v.metaAt(i)
      if (!m) continue
      if (m.start_line <= line1) block = i
      else break
    }
    const meta = v.metaAt(block)
    await jumpTo(block, meta?.u16_start ?? 0, true)
  } catch (e) {
    renderStats(`定位失败：${String(e)}`)
  }
}

async function openMindmap(): Promise<void> {
  try {
    const items = await invoke<OutlineItem[]>('outline_document', { tab: tid() })
    mindmapView.open(
      items.map((o) => ({ level: o.level, text: o.text, block: o.block })),
      (block) => {
        mindmapView.close()
        void jumpTo(block, 0)
      },
    )
  } catch (e) {
    renderStats(`导图失败：${String(e)}`)
  }
}

async function openPresent(): Promise<void> {
  try {
    const text = await invoke<string>('get_document_text', { tab: tid() })
    const items = await invoke<OutlineItem[]>('outline_document', { tab: tid() })
    presentView.open(slidesFromDoc(text, items))
  } catch (e) {
    renderStats(`演示失败：${String(e)}`)
  }
}

function closeModeViews(): void {
  if (mindmapView.visible) mindmapView.close()
  if (presentView.visible) presentView.close()
}

let refreshLibraryGen = 0

async function refreshLibrary() {
  const gen = ++refreshLibraryGen
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
  if (settings.notes_root) {
    try {
      notesRootCanon = norm(await invoke<string>('canonical_path', { path: settings.notes_root }))
    } catch {
      notesRootCanon = norm(settings.notes_root)
    }
  } else {
    notesRootCanon = ''
  }
  const vault = notesRootCanon
  const p = norm(docPath)
  // 选了笔记库：书架始终显示整棵库（即使当前稿在库外，也不会悄悄切成任意目录）。
  // 没选笔记库：单文件模式，书架显示当前稿所在目录。
  const folder = vault || (p ? p.slice(0, p.lastIndexOf('/')) : '')
  library.setRoot(folder)
  library.setActive(docPath)
  wikiNotesAt = 0
  if (!folder) {
    library.setNotes([])
    wikiNotesCache = []
    updateCrumb()
    return
  }
  try {
    const scan =
      folder === vault && vault
        ? await invoke<NoteScan>('list_notes')
        : await invoke<NoteScan>('list_folder_notes', { folder })
    if (gen !== refreshLibraryGen) return
    library.setNotes(scan?.notes ?? [])
    const bits: string[] = []
    if (scan?.truncated) bits.push(`共 ${scan.total_markdown} 篇，书架只显示前 ${scan.notes.length} 篇`)
    if (scan?.skipped_dirs?.length) bits.push(`已跳过 ${scan.skipped_dirs.length} 个无法读取的目录`)
    library.setNotice(bits.join('；'))
  } catch (e) {
    if (gen !== refreshLibraryGen) return
    library.setNotes([])
    library.setNotice(`读笔记库失败：${String(e).replace(/^Error:\s*/, '')}`)
    renderStats(`笔记库：${String(e).replace(/^Error:\s*/, '')}`)
  }
  if (gen !== refreshLibraryGen) return
  updateCrumb()
  const newBtn = document.getElementById('shelf-new')
  if (newBtn) {
    const label = settings.notes_root ? '新建笔记' : '新建文档'
    newBtn.title = label
    newBtn.setAttribute('aria-label', label)
  }
}

async function pickNotesRoot() {
  const path = await invoke<string | null>('pick_notes_root')
  if (!path) return
  settings.notes_root = path
  await invoke('save_settings', { settings })
  await refreshLibrary()
  updateCrumb()
  if (prefs.showSidebar && prefs.sidebarTab === 'backlinks') void refreshBacklinks()
  renderStats('笔记目录已设置')
}

async function createLibraryNote() {
  if (!settings.notes_root) {
    await pickNotesRoot()
    if (!settings.notes_root) return
  }
  const path = await invoke<string>('create_note')
  await openDoc(path, true)
  await refreshLibrary()
}

/** 设置页「完成」后统一落地标签：改当前文档内存文本（可撤销）+ 立即更新 notes-meta。 */
async function applyDocTags(path: string, tags: string[]): Promise<void> {
  if (!docPath || path !== docPath) return
  const t = cur()
  if (!t) return
  const text = await invoke<string>('get_document_text', { tab: t.id })
  const next = tagsToFrontMatter(text, tags)
  if (next !== text) await applyDocumentText(t, next)
  const note = library.findByPath(docPath) ?? {
    path: docPath,
    title: docPath.split(/[\\/]/).pop()?.replace(/\.md$/i, '') || '未命名',
    preview: '',
    modified_ms: 0,
    tags: [],
    starred: false,
  }
  await updateNote(note, { tags })
}

async function updateNote(note: NoteCard, patch: { tags?: string[]; starred?: boolean }) {
  try {
    const card = await invoke<NoteCard>('set_note_meta', {
      path: note.path,
      tags: patch.tags ?? note.tags,
      starred: patch.starred ?? note.starred,
    })
    await refreshLibrary()
    library.setActive(docPath || card.path)
    updateCrumb()
    if (settingsPanel.visible) settingsPanel.refreshDocTags()
  } catch (e) {
    // 未选笔记库/稿在库外时 set_note_meta 必失败：明确告诉用户原因与下一步，不静默。
    reportFailure(`星标/标签保存失败：${String(e).replace(/^Error:\s*/, '')}`, {
      label: '选择笔记库',
      run: () => void openSettings('files'),
    })
  }
}

function showLibraryContextMenu(x: number, y: number, path: string): void {
  const note = library.findByPath(path)
  if (!note) return
  document.querySelector('.lib-ctx-menu')?.remove()
  const menu = document.createElement('div')
  menu.className = 'menu lib-ctx-menu'
  menu.setAttribute('role', 'menu')
  const add = (label: string, run: () => void, danger = false) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.role = 'menuitem'
    b.textContent = label
    if (danger) b.className = 'danger'
    b.onclick = () => {
      menu.remove()
      run()
    }
    menu.appendChild(b)
  }
  add('打开', () => void openDoc(path, true))
  add(note.starred ? '取消星标' : '加星标', () => void updateNote(note, { starred: !note.starred }))
  add('编辑标签…', () => {
    void openDoc(path, true).then(() => void openSettings('general'))
  })
  add('移入回收站', () => {
    void (async () => {
      await openDoc(path, true)
      await trashCurrentFile()
    })()
  }, true)
  document.body.appendChild(menu)
  const pad = 8
  const rect = menu.getBoundingClientRect()
  menu.style.left = `${Math.min(x, window.innerWidth - rect.width - pad)}px`
  menu.style.top = `${Math.min(y, window.innerHeight - rect.height - pad)}px`
  const btns = [...menu.querySelectorAll<HTMLButtonElement>('button')]
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      menu.remove()
      library.focusActive()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || !btns.length) return
    e.preventDefault()
    const cur = btns.indexOf(document.activeElement as HTMLButtonElement)
    let next = cur < 0 ? 0 : cur
    if (e.key === 'ArrowDown') next = (cur + 1 + btns.length) % btns.length
    else if (e.key === 'ArrowUp') next = (cur - 1 + btns.length) % btns.length
    else if (e.key === 'Home') next = 0
    else next = btns.length - 1
    btns[next]?.focus()
  })
  btns[0]?.focus({ preventScroll: true })
  const close = (ev: Event) => {
    if (ev.target instanceof Node && menu.contains(ev.target)) return
    menu.remove()
    document.removeEventListener('mousedown', close, true)
  }
  setTimeout(() => document.addEventListener('mousedown', close, true), 0)
}

function setOutline(open: boolean): void {
  if (prefs.showOutline === open) return
  prefs.showOutline = open
  savePrefs()
  applyPrefs()
}

function toggleOutline(): void {
  setOutline(!prefs.showOutline)
}

// --- M6.3 导出 ----------------------------------------------------------

const exportPanel = createExportPanel((kind) => void doExport(kind))

async function openExport() {
  exportPanel.show()
}

async function doExport(kind: 'html' | 'pdf' | 'png' | 'docx') {
  const base = (docPath || '未命名').replace(/\.md$/i, '')
  try {
    if (kind === 'html') {
      renderStats('正在导出 HTML…')
      // 与打印/PDF 共用前端渲染台：KaTeX/Mermaid/高亮/本地图（data URL）与内联 CSS/字体一起落盘。
      const { stage, cleanup } = await preparePrintStage()
      try {
        const title = base.split(/[\\/]/).pop() || '未命名'
        const { paper, margin } = rememberedPage()
        const html = await stageDocumentHtml(stage, title, paper, margin)
        const p = await invoke<string | null>('export_html_file', {
          tab: tid(),
          defaultName: `${base}.html`,
          html,
        })
        if (!p) {
          renderStats('已取消导出')
          return
        }
        renderStats(`已导出 HTML · ${p}`)
      } finally {
        cleanup()
      }
      return
    }
    if (kind === 'pdf') {
      await exportPdfDirect()
      return
    }
    if (kind === 'docx') {
      renderStats('正在导出…')
      const p = await invoke<string | null>('export_docx_file', {
        tab: tid(),
        defaultName: `${base}.docx`,
      })
      if (!p) {
        renderStats('已取消导出')
        return
      }
      renderStats(`已导出 Word · ${p}`)
      return
    }
    const pages = await exportDocumentPngPages()
    const p = pages.length > 1
      ? await invoke<string | null>('export_png_pages', { defaultName: `${base}.png`, pages })
      : await invoke<string | null>('export_png_file', { defaultName: `${base}.png`, bytes: pages[0] })
    if (!p) {
      renderStats('已取消导出')
      return
    }
    renderStats(pages.length > 1 ? `已导出 ${pages.length} 张 PNG · ${p}` : `已导出 PNG · ${p}`)
  } catch (e) {
    const msg = String(e).replace(/^Error:\s*/, '')
    reportFailure(msg.includes('太长') ? msg : `导出失败：${msg}`, {
      label: '再试一次',
      run: () => void doExport(kind),
    })
  }
}

/**
 * 直接导出 PDF：把整篇摆到 `#content` 的打印舞台，切到浅色 + 打印布局，
 * 让 WebView2 的 PrintToPdf 直接写盘（不弹系统打印框）。路径由 Rust 决定：
 * 文档同目录同名 `.pdf`；未保存文档放「文档/墨/未命名-时间戳.pdf」。
 */
/** 导出舞台逐块源码：一次取全文，按块 u16 偏移切；==高亮== 的 data-src 靠它保留。 */
async function exportBlockSources(count: number): Promise<(string | null)[]> {
  const text = await invoke<string>('get_document_text', { tab: tid() }).catch(() => '')
  const out: (string | null)[] = []
  for (let i = 0; i < count; i++) {
    const m = v.metaAt(i)
    if (!m || !text) {
      out.push(null)
      continue
    }
    const next = i + 1 < count ? v.metaAt(i + 1) : undefined
    out.push(text.slice(m.u16_start, next?.u16_start ?? text.length))
  }
  return out
}

async function preparePrintStage(): Promise<{ stage: HTMLElement; cleanup: () => void }> {
  const htmls = await invoke<string[]>('get_blocks_html', {
    tab: tid(),
    from: 0,
    count: v.metaCount(),
  })
  const sources = await exportBlockSources(htmls.length)
  const stage = makeExportStage(htmls)
  stage.id = 'print-root'
  stage.style.cssText =
    'position:absolute;left:-30000px;top:0;width:min(calc(var(--md-col-w) + 32px),100%);padding:0;margin:0;background:var(--paper,#fff);color:var(--ink,#1f2328)'
  const title = (docPath || '未命名').split(/[\\/]/).pop()?.replace(/\.md$/i, '') || '未命名'
  const head = document.createElement('header')
  head.className = 'pdf-head'
  head.textContent = title
  stage.prepend(head)
  const items = await invoke<OutlineItem[]>('outline_document', { tab: tid() }).catch(() => [] as OutlineItem[])
  content.appendChild(stage)
  document.documentElement.dataset.printing = '1'
  const cleanup = () => {
    stage.remove()
    delete document.documentElement.dataset.printing
  }
  try {
    await renderMath(stage)
    await renderDiagrams(stage)
    await resolveLocalImages(stage)
    await waitImages(stage)
    // 与编辑器 onMount 同一顺序：先把公式/图表渲染完，再跑 ==高亮==/[[双链]]/[[toc]] 后处理；
    // 否则 `$a == b, c == d$` 会先被折成 mark（公式丢 `==`）、`$[[x]]$` 被转成双链（丢方括号）。
    finalizeExportStage(stage, { sources, toc: items })
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
  } catch (e) {
    cleanup()
    throw e
  }
  return { stage, cleanup }
}

function rememberedPage(): { paper: string; margin: string } {
  const paperRaw = localStorage.getItem('md-pdf-paper')
  const marginRaw = localStorage.getItem('md-pdf-margin')
  const paper = paperRaw === 'Letter' ? 'Letter' : 'A4'
  const margin = marginRaw === '12mm' || marginRaw === '20mm' || marginRaw === '24mm' ? marginRaw : '16mm'
  if (paperRaw !== paper) localStorage.setItem('md-pdf-paper', paper)
  if (marginRaw !== margin) localStorage.setItem('md-pdf-margin', margin)
  return { paper, margin }
}

async function printDocument(): Promise<void> {
  let cleanup: (() => void) | null = null
  try {
    renderStats('正在准备打印…')
    const { paper, margin } = rememberedPage()
    // 打印走前端已渲染的打印台：本地图转 data URL、公式 KaTeX、高亮与表格样式都在。
    const prep = await preparePrintStage()
    cleanup = prep.cleanup
    const title = (docPath || '未命名').split(/[\\/]/).pop()?.replace(/\.md$/i, '') || '未命名'
    const html = await stageDocumentHtml(prep.stage, title, paper, margin)
    printHtml(html)
    // 打印对话框是异步的：稍后再拆掉离屏打印台（不能立刻 cleanup）。
    setTimeout(() => cleanup?.(), 2500)
    renderStats(`已打开打印对话框 · ${paper} · 边距 ${margin}`)
  } catch (e) {
    cleanup?.()
    reportFailure(`打印失败：${String(e).replace(/^Error:\s*/, '')}`, {
      label: '再试一次',
      run: () => void printDocument(),
    })
  }
}

async function exportPdfDirect(): Promise<void> {
  // macOS 的 WKWebView createPDF 不能按 @page 设纸张/边距：改走系统打印面板（选「存储为 PDF」），
  // 这样设置里的纸张与边距才真正生效；Windows/Linux 继续直接写文件。
  const os = await invoke<string>('app_platform').catch(() => '')
  if (os === 'macos') {
    await printDocument()
    renderStats('macOS：在打印面板选「存储为 PDF」· 纸张与边距按设置生效')
    return
  }
  const { stage, cleanup } = await preparePrintStage()
  try {
    renderStats('正在生成 PDF…')
    const base = (docPath || '未命名').replace(/\.md$/i, '')
    const title = base.split(/[\\/]/).pop() || '未命名'
    const { paper, margin } = rememberedPage()
    const p = await invoke<string | null>('export_pdf_file', {
      tab: tid(),
      defaultName: `${base}.pdf`,
      html: await stageDocumentHtml(stage, title, paper, margin),
    })
    if (!p) {
      renderStats('已取消导出')
      return
    }
    renderStats(`已导出 PDF · ${p.split(/[\\/]/).pop()}`)
    rememberRecent(docPath)
  } catch (e) {
    reportFailure(`导出 PDF 失败：${String(e).replace(/^Error:\s*/, '')}`, {
      label: '重试',
      run: () => void exportPdfDirect(),
    })
  } finally {
    cleanup()
  }
}

async function exportDocumentPngPages(): Promise<Uint8Array[]> {
  const htmls = await invoke<string[]>('get_blocks_html', {
    tab: tid(),
    from: 0,
    count: v.metaCount(),
  })
  const sources = await exportBlockSources(htmls.length)
  const items = await invoke<OutlineItem[]>('outline_document', { tab: tid() }).catch(() => [] as OutlineItem[])
  const stage = makeExportStage(htmls)
  content.appendChild(stage)
  try {
    await renderMath(stage)
    await renderDiagrams(stage)
    await resolveLocalImages(stage)
    await waitImages(stage)
    // PNG 之前漏了后处理；顺序与打印/编辑态一致：公式/图表先渲染，再 mark/双链/[[toc]]。
    finalizeExportStage(stage, { sources, toc: items })
    return await elementToPngPages(stage)
  } finally {
    stage.remove()
  }
}

async function exportDocumentPng(): Promise<Uint8Array> {
  const pages = await exportDocumentPngPages()
  return pages[0] ?? new Uint8Array()
}

// --- M6.5 设置 ----------------------------------------------------------

const uploadPanel = createUploadPanel()

const settingsPanel = createSettingsPage({
  onSave: (s, docTags) => void saveSettings(s, docTags),
  getPrefs: () => prefs,
  onPrefsChange: (p) => {
    prefs = { ...p }
    savePrefs()
    applyPrefs()
  },
  onAbandon: (s, p, reading) => {
    const recent = settings.recent
    Object.assign(settings, s)
    settings.recent = recent
    prefs = { ...p }
    savePrefs()
    const t = cur()
    if (t) {
      t.reading = { ...reading }
      rememberReading(t.path, t.reading)
      applyReading(t.reading)
    }
    applySettings()
    applyPrefs()
  },
  onEditorAction: (id) => {
    if (id === 'focus') toggleFocusMode()
    else if (id === 'typewriter') toggleTypewriterMode()
    else toggleZenMode()
  },
  getEditorModes: () => ({ focus: focusMode, typewriter: typewriterMode, zen: zenMode }),
  onOpenExport: () => void openExport(),
  onQuickExport: (kind) => void doExport(kind),
  onOpenTrash: () => trashPanel.show(),
  onTestS3: (cfg) => testS3Config(cfg),
  onTestSync: (cfg) => invoke<string>('s3_sync_test', { config: cfg }),
  onPickSyncRoot: () => invoke<string | null>('pick_sync_root'),
  onPickNotesRoot: () => invoke<string | null>('pick_notes_root'),
  onGetDocTags: () => {
    if (!docPath) return null
    const note = library.findByPath(docPath)
    const title = docPath.split(/[\\/]/).pop()?.replace(/\.md$/i, '') || '当前笔记'
    return { path: docPath, title: note?.title || title, tags: note?.tags ? [...note.tags] : [] }
  },
  onGetReading: () => cur()?.reading ?? readingDefaults(),
  onSetReading: (r) => {
    const t = cur()
    if (!t) return
    t.reading = { ...r }
    rememberReading(t.path, t.reading)
    applyReading(t.reading)
    updateDocInfo()
  },
})

let readingDockPreferred = localStorage.getItem(READING_DOCK_KEY) === '1'
let readingDockWidth = Math.max(248, Math.min(480, Number(localStorage.getItem(READING_DOCK_WIDTH_KEY)) || 332))
let readingDocked = readingDockPreferred && window.innerWidth >= READING_DOCK_MIN

const readingPanel = createReadingPopover({
  getReading: () => cur()?.reading ?? readingDefaults(),
  getDefaults: readingDefaults,
  getLabel: docLabel,
  onChange: (r) => {
    const t = cur()
    if (!t) return
    t.reading = { ...r }
    rememberReading(t.path, t.reading)
    applyReading(t.reading)
    updateDocInfo()
  },
  onReset: () => {
    const t = cur()
    if (!t) return
    t.reading = readingDefaults()
    rememberReading(t.path, t.reading)
    applyReading(t.reading)
    updateDocInfo()
  },
  isDocked: () => readingDocked,
  onToggleDock: () => toggleReadingDock(),
  onClose: () => closeReadingPanel(),
})

const historyPanel = createHistoryPanel({
  list: (path) => invoke('history_list', { path }),
  read: (path, id) => invoke('history_read', { path, id }),
  restore: (path, id) => restoreHistoryVersion(path, id),
  remove: (path, id) => invoke('history_delete', { path, id }),
  trashed: (path) => invoke('history_trashed', { path }),
  untrash: (path, id) => invoke('history_untrash', { path, id }),
  capture: (path) => invoke('history_capture', { path }).then(() => undefined),
  current: async (path) => {
    const t = tabs.find((x) => x.path === path)
    if (!t) throw new Error('这个文件已经不在标签里了')
    if (t.id !== curId) await gotoTab(t.id)
    return invoke<string>('get_document_text', { tab: t.id })
  },
})

const trashPanel = createTrashPanel({
  list: () => invoke<TrashEntryInfo[]>('trash_list'),
  restore: (id) => invoke<string>('trash_restore', { id }),
  purge: (id) => invoke('trash_purge', { id }),
  open: (path) => openDoc(path, true).then(() => undefined),
})

let revealPhrase = '在访达中显示'

const baseCommands: CommandItem[] = [
  { id: 'app-settings', group: '帮助', label: '设置…', hint: shortcutLabel('CmdOrCtrl+,'), run: () => void openSettings() },
  { id: 'command-palette', group: '帮助', label: '命令面板', hint: shortcutLabel('CmdOrCtrl+Shift+P'), run: () => openCommandPalette() },
  { id: 'reading-settings', group: '视图', label: '阅读设置…', run: openReadingPanel },
  // 段落块命令与原生「段落」菜单 / 右键菜单共用 BLOCK_COMMANDS 同一份 id、标签与加速键。
  ...BLOCK_COMMANDS.map((c) => ({
    id: c.cmd,
    group: '段落',
    label: c.label,
    hint: c.accel ? shortcutLabel(c.accel) : undefined,
    run: () => void runBlockCommand(c.cmd),
  })),
  { id: 'footnote', group: '段落', label: '插入脚注', run: () => void insertFootnote() },
  { id: 'toc', group: '段落', label: '插入目录', run: () => void insertToc() },
  { id: 'check-update', group: '帮助', label: '检查更新', run: () => void checkUpdates(true) },
  { id: 'sidebar', group: '视图', label: '显示 / 隐藏书架', hint: shortcutLabel('CmdOrCtrl+Shift+M'), run: toggleSidebar },
  { id: 'library', group: '视图', label: '笔记库', run: () => { setSidebarTab('files'); library.focusActive() } },
  { id: 'new', group: '文件', label: '新建文档', hint: shortcutLabel('CmdOrCtrl+N'), run: () => void newDoc() },
  { id: 'open', group: '文件', label: '打开文档', hint: shortcutLabel('CmdOrCtrl+O'), run: () => void doOpen() },
  { id: 'save', group: '文件', label: '保存', hint: shortcutLabel('CmdOrCtrl+S'), run: () => void doSave() },
  { id: 'save-as', group: '文件', label: '另存为', hint: shortcutLabel('CmdOrCtrl+Shift+S'), run: () => void doSaveAs() },
  { id: 'save-all', group: '文件', label: '保存所有', hint: shortcutLabel('CmdOrCtrl+Alt+S'), run: () => void saveAll() },
  { id: 'close-tab', group: '文件', label: '关闭标签', hint: shortcutLabel('CmdOrCtrl+W'), run: () => { if (curId) await_closeTab(curId) } },
  { id: 'reveal-in-finder', group: '文件', label: revealPhrase, run: () => void revealInFinder() },
  { id: 'copy-path', group: '文件', label: '复制路径', run: () => void copyDocPath() },
  { id: 'rename', group: '文件', label: '重命名…', run: () => void renameCurrentDoc() },
  { id: 'edit-tags', group: '文件', label: '编辑标签…', run: () => void openSettings('general') },
  { id: 'history', group: '文件', label: '版本历史', run: () => void openHistory() },
  { id: 'trash', group: '文件', label: '回收站', run: () => trashPanel.show() },
  { id: 'sync', group: '文件', label: '同步当前文档', run: () => void syncCurrent() },
  { id: 'sync-root', group: '文件', label: '同步笔记目录', run: () => void syncRoot() },
  { id: 'trash-file', group: '文件', label: '移入回收站', run: () => void trashCurrentFile() },
  { id: 'export', group: '文件', label: '导出…', run: () => void openExport() },
  { id: 'quick-export', group: '文件', label: '按默认格式导出', run: () => void doExport(prefs.exportFormat) },
  { id: 'export-docx', group: '文件', label: '导出 Word…', run: () => void doExport('docx') },
  { id: 'print', group: '文件', label: '打印…', run: () => void printDocument() },
  { id: 'pick-notes-root', group: '文件', label: '选择笔记库文件夹…', run: () => void pickNotesRoot() },
  { id: 'copy-plain', group: '格式', label: '复制为纯文本', run: () => void copyPlainText() },
  { id: 'copy-html', group: '格式', label: '复制为 HTML', run: () => void copyHtml() },
  { id: 'copy-markdown', group: '格式', label: '复制为 Markdown', hint: shortcutLabel('CmdOrCtrl+Shift+C'), run: () => void copyMarkdown() },
  ...INLINE_ITEMS.map((c) => ({
    id: c.cmd,
    group: '格式',
    label: c.label,
    hint: c.accel ? shortcutLabel(c.accel) : undefined,
    run: () => void runInline(c.cmd),
  })),
  { id: 'insert-image', group: '格式', label: '插入图片…', run: () => pickImage() },
  { id: 'search', group: '编辑', label: '查找 / 替换', hint: shortcutLabel('CmdOrCtrl+F'), run: () => void openSearch() },
  { id: 'source', group: '视图', label: '切换源码模式', hint: shortcutLabel('CmdOrCtrl+/'), run: () => void toggleSourceMode() },
  { id: 'split', group: '视图', label: '分栏预览', hint: shortcutLabel('CmdOrCtrl+Alt+/'), run: () => void toggleSplitPreview() },
  { id: 'outline', group: '视图', label: '大纲', hint: shortcutLabel('CmdOrCtrl+Shift+O'), run: () => void toggleOutline() },
  { id: 'focus', group: '视图', label: '专注模式', hint: 'F8', run: toggleFocusMode },
  { id: 'typewriter', group: '视图', label: '打字机模式', hint: 'F9', run: toggleTypewriterMode },
  { id: 'zen', group: '视图', label: '禅模式', hint: shortcutLabel('CmdOrCtrl+Shift+Enter'), run: () => toggleZenMode() },
  { id: 'mindmap', group: '视图', label: '思维导图', hint: shortcutLabel('CmdOrCtrl+Alt+M'), run: () => void openMindmap() },
  { id: 'present', group: '视图', label: '演示模式', hint: 'F5', run: () => void openPresent() },
  { id: 'toggle-statusbar', group: '视图', label: '显示 / 隐藏状态栏', run: toggleStatusbar },
  { id: 'word-count', group: '视图', label: '字数统计', run: showWordCount },
  { id: 'read-only', group: '视图', label: '只读模式', run: () => void setReadOnly(!readOnly) },
  { id: 'fullscreen', group: '视图', label: '全屏', hint: 'F11', run: () => void toggleFullscreen() },
  { id: 'zoom-in', group: '视图', label: '放大', hint: shortcutLabel('CmdOrCtrl+='), run: () => void applyZoom(viewZoom + 0.1) },
  { id: 'zoom-out', group: '视图', label: '缩小', hint: shortcutLabel('CmdOrCtrl+-'), run: () => void applyZoom(viewZoom - 0.1) },
  { id: 'zoom-reset', group: '视图', label: '实际大小（100%）', hint: shortcutLabel('CmdOrCtrl+Alt+0'), run: () => void applyZoom(1) },
  { id: 'default', group: '帮助', label: '设为默认 Markdown 编辑器', run: () => void setDefaultApp() },
  { id: 'shortcuts', group: '帮助', label: '快捷键', run: showShortcuts },
  { id: 'about', group: '帮助', label: '关于墨', run: () => void showAbout() },
]

const commandPalette = createCommandPalette(baseCommands)

function openSettingsCategory(category: string): void {
  void openSettings(category)
}

function openRecentDocument(index: number): void {
  void (async () => {
    try {
      const path = await invoke<string | null>('claim_recent', { index })
      if (!path) return
      await openDoc(path, true)
      updateWelcome(true)
    } catch (e) {
      // 打不开不等于文件不在：保留 recent 条目，用户可重试/自行处理，不静默删历史。
      reportFailure(`打不开：${String(e).replace(/^Error:\s*/, '')}`)
    }
  })()
}

function openCommandPalette(): void {
  const title = commandPalette.el.querySelector('.command-title')
  if (title) title.textContent = `命令面板 · ${shortcutLabel('CmdOrCtrl+Shift+P')}`
  const staticAndContext: CommandItem[] = [...baseCommands]

  for (const t of tabs) {
    staticAndContext.push({
      id: `tab-${t.id}`,
      group: '切换标签',
      label: tabTitle(t) + (t.dirty ? ' •' : ''),
      hint: t.path ? pathLabel(t.path) : '未保存',
      run: () => void gotoTab(t.id),
    })
  }

  for (const note of library.getNotes().slice(0, 40)) {
    staticAndContext.push({
      id: `note-${note.path}`,
      group: '笔记库文件',
      label: `文件：${note.title || pathLabel(note.path)}`,
      hint: note.path,
      run: () => void openDoc(note.path, true),
    })
  }

  settings.recent.slice(0, 12).forEach((path, index) => {
    staticAndContext.push({
      id: `recent-${index}`,
      group: '最近打开',
      label: `打开最近：${pathLabel(path)}`,
      hint: path,
      run: () => openRecentDocument(index),
    })
  })

  for (const [category, label] of [
    ['general', '通用'],
    ['appearance', '外观'],
    ['editor', '编辑器'],
    ['images', '图像'],
    ['files', '文件'],
    ['export', '导出'],
  ] as const) {
    staticAndContext.push({
      id: `settings-${category}`,
      group: '设置直达',
      label: `设置：${label}`,
      run: () => openSettingsCategory(category),
    })
  }

  commandPalette.setCommands(staticAndContext)
  commandPalette.open()

  const t = cur()
  if (!t?.path) return
  void invoke<OutlineItem[]>('outline_document', { tab: t.id })
    .then((items) => {
      if (!commandPalette.visible) return
      const withOutline = [
        ...staticAndContext,
        ...items.map((item) => ({
          id: `outline-${item.block}`,
          group: '当前文档',
          label: `跳转：${item.text}`,
          hint: `H${item.level}`,
          run: () => void jumpTo(item.block, item.u16_start),
        })),
      ]
      commandPalette.setCommands(withOutline)
    })
    .catch(() => {
      /* 大纲失败不影响命令面板 */
    })
}

function readingButton(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>('#icon-reading')
}

function positionReadingPanel(): void {
  if (readingDocked) return
  const btn = readingButton()
  const topbar = document.querySelector<HTMLElement>('#topbar')
  const top = (btn?.getBoundingClientRect().bottom ?? topbar?.getBoundingClientRect().bottom ?? 48) + 8
  const right = btn
    ? Math.max(12, Math.round(window.innerWidth - btn.getBoundingClientRect().right))
    : 16
  readingPanel.el.style.top = `${Math.round(top)}px`
  readingPanel.el.style.right = `${right}px`
}

function readingDockEl(): HTMLElement {
  return readingPanel.el
}

function ensureReadingDockHandle(): void {
  const el = readingDockEl()
  if (el.querySelector('.reading-dock-resize')) return
  const handle = document.createElement('div')
  handle.className = 'reading-dock-resize'
  handle.title = '拖动调整宽度'
  handle.onpointerdown = (e) => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = readingDockWidth
    const max = Math.min(480, Math.max(260, window.innerWidth * 0.5))
    const move = (ev: PointerEvent): void => {
      readingDockWidth = Math.max(240, Math.min(max, startWidth + startX - ev.clientX))
      el.style.setProperty('--reading-dock-w', `${Math.round(readingDockWidth)}px`)
      v?.update()
    }
    const up = (): void => {
      localStorage.setItem(READING_DOCK_WIDTH_KEY, String(Math.round(readingDockWidth)))
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      v?.relayout()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  el.appendChild(handle)
}

function syncReadingDockForWidth(): void {
  const should = readingDockPreferred && window.innerWidth >= READING_DOCK_MIN
  if (should !== readingDocked) applyReadingDock(should, false)
}

function applyReadingDock(docked: boolean, persist = true): void {
  readingDocked = docked
  if (persist) {
    readingDockPreferred = docked
    localStorage.setItem(READING_DOCK_KEY, docked ? '1' : '0')
  }
  document.documentElement.dataset.readingDock = docked ? '1' : '0'
  const el = readingPanel.el
  el.style.setProperty('--reading-dock-w', `${Math.round(readingDockWidth)}px`)
  el.style.top = ''
  el.style.right = ''
  const area = document.querySelector<HTMLElement>('#workarea')
  if (docked && area) {
    el.classList.add('docked')
    ensureReadingDockHandle()
    area.appendChild(el)
  } else {
    el.classList.remove('docked')
    document.body.appendChild(el)
  }
  readingPanel.refresh()
  if (!docked && readingPanel.visible) positionReadingPanel()
  requestAnimationFrame(() => {
    v?.relayout()
    v?.update()
  })
}

function toggleReadingDock(): boolean {
  applyReadingDock(!readingDocked)
  return readingDocked
}

function closeReadingPanel(): void {
  readingPanel.close()
  const btn = readingButton()
  btn?.classList.remove('active')
  btn?.setAttribute('aria-expanded', 'false')
}

function openReadingPanel(): void {
  void openSettings('appearance')
}

function toggleReadingPanel(): void {
  openReadingPanel()
}

async function openSettings(category?: string) {
  closeReadingPanel()
  settingsPanel.show(settings, category)
  requestAnimationFrame(() => v?.update())
}

function pathLabel(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path
}

async function openHistory(): Promise<void> {
  const t = cur()
  if (!t?.path) {
    renderStats('先保存这个文档，再查看版本历史')
    return
  }
  if (t.dirty && !(await saveTab(t))) return
  historyPanel.show(t.path, pathLabel(t.path))
}

async function trashCurrentFile(): Promise<void> {
  const t = cur()
  if (!t?.path) {
    renderStats('当前文档还没有保存路径')
    return
  }
  if (!(await askInApp(`把「${pathLabel(t.path)}」移入回收站？文件会移到墨的应用数据回收站（可在应用内恢复），不会进系统废纸篓。`, '移入回收站'))) return
  if (t.dirty && !(await saveTab(t))) return
  try {
    await invoke('trash_file', { path: t.path })
    await closeTab(t.id)
    await refreshLibrary()
    renderStats('已移入回收站')
  } catch (e) {
    renderStats(`移入回收站失败：${String(e).replace(/^Error:\s*/, '')}`)
  }
}

async function restoreHistoryVersion(path: string, id: string): Promise<void> {
  const t = tabs.find((x) => x.path === path)
  if (!t) throw new Error('这个文件已经不在标签里了')
  const text = await invoke<string>('history_read', { path, id })
  const before = await invoke<string>('get_document_text', { tab: t.id })
  if (before === text) {
    renderStats('当前内容就是这个版本')
    return
  }
  if (t.id !== curId) await gotoTab(t.id)
  await applyDocumentText(t, text)
  renderStats('已恢复历史版本，尚未写盘；确认后按保存')
  updateDocInfo()
}

/** 把整篇文本作为一次可撤销的编辑落进当前文档（不写盘）。 */
async function applyDocumentText(t: Tab, text: string): Promise<void> {
  const before = await invoke<string>('get_document_text', { tab: t.id })
  if (before === text) return
  const out = await invoke<EditOut>('edit', {
    tab: t.id,
    start: 0,
    end: before.length,
    text,
  })
  applyEdit(out, false, t.id)
  t.fullRaw = text
  t.whole = false
  if (srcModeOn) await syncSourceView(t.id)
}

async function syncCurrent(): Promise<void> {
  const t = cur()
  if (!t?.path) {
    renderStats('先保存这个文档，再同步')
    return
  }
  if (t.dirty && !(await saveTab(t))) return
  renderStats('正在同步到 S3…')
  try {
    const r = await invoke<SyncResult>('sync_document', { tab: t.id })
    if (r.action === 'downloaded' && r.remote_text !== null) {
      await applyDocumentText(t, r.remote_text)
      if (!(await saveTab(t))) {
        renderStats('远端版本已进入编辑器，但保存失败；内容未丢失')
        return
      }
    }
    const suffix = r.conflict_path ? ` · ${pathLabel(r.conflict_path)}` : ''
    renderStats(`${r.message}${suffix}`)
  } catch (e) {
    reportFailure(`同步失败：${String(e).replace(/^Error:\s*/, '')}`, {
      label: '打开设置',
      run: () => void openSettings(),
    })
  }
}

async function syncRoot(allowDelete = false): Promise<void> {
  renderStats('正在同步整个笔记目录…')
  try {
    const r = await invoke<SyncRootResult>('sync_root', {
      openPaths: tabs.filter((t) => t.path).map((t) => t.path),
      allowDelete,
    })
    if (!allowDelete && r.pending_deletes > 0) {
      const names = (r.pending_delete_names || []).slice(0, 12).join('\n')
      const ok = await askInApp(
        `有 ${r.pending_deletes} 处删除会在本地和远端一起发生。\n${names}`,
        '继续删除',
      )
      if (ok) {
        await syncRoot(true)
        return
      }
      renderStats('已跳过删除')
      return
    }
    const bits = [
      `上传 ${r.uploaded}`,
      `下载 ${r.downloaded}`,
      `删除远端 ${r.deleted_remote}`,
      `移入回收站 ${r.trashed_local}`,
      `冲突 ${r.conflicts}`,
      `一致 ${r.in_sync}`,
    ]
    if (r.errors.length) bits.push(`错误 ${r.errors.length}`)
    renderStats(`目录同步完成：${bits.join(' · ')}`)
    if (r.conflict_paths.length) {
      renderStats(`目录同步完成：${bits.join(' · ')} · 冲突副本 ${r.conflict_paths.length} 个`)
    }
  } catch (e) {
    reportFailure(`目录同步失败：${String(e).replace(/^Error:\s*/, '')}`, {
      label: '打开设置',
      run: () => void openSettings(),
    })
  }
}

async function saveSettings(s: Settings, docTags: { path: string; tags: string[] } | null = null) {
  settings = prepareSettingsForSave(s, settings)
  applySettings()
  await invoke('save_settings', { settings })
  if (docTags) await applyDocTags(docTags.path, docTags.tags)
  settingsPanel.close()
  await refreshLibrary()
  updateCrumb()
  if (prefs.showSidebar && prefs.sidebarTab === 'backlinks') void refreshBacklinks()
  requestAnimationFrame(() => v?.update())
  renderStats(docTags ? '设置已保存；标签改动已写入文档，保存后随文件带走（可撤销）' : '设置已保存')
  updateDocInfo()
}

// --- Ctrl+A / Ctrl+C ----------------------------------------------------

/** Ctrl+A：选中**全部源码**（不是 DOM）——直接输入就替换整个文档。 */
async function selectAll() {
  if (proxy.ime.isComposing) return
  clearSpan()
  const text = await invoke<string>('get_document_text', { tab: tid() })
  wholeDoc = true
  activeBlock = -1
  activeRaw = text
  activeNorm = normalizeSource(text)
  caretRaw = text.length
  const t = cur()
  if (t) {
    t.fullRaw = text
    t.whole = true
    t.activeBlock = -1
    t.activeRaw = text
    t.activeNorm = activeNorm
    t.caretRaw = text.length
  }
  proxy.setValue(activeNorm, activeNorm.length)
  proxy.ta.setSelectionRange(0, activeNorm.length)
  // 启动首屏/菜单触发时 activeElement 可能还是 BODY：不聚焦代理框的话全选带出现了，
  // 但普通字符/Backspace 落在 BODY 上全无效（LIVE2-01）。
  proxy.ta.focus({ preventScroll: true })
  applyFocusMark()
  // 旧光标停在全选前的位置会继续闪：wholeDoc 分支会把它隐藏。
  drawCaret()
  renderStats('已选中全文（直接输入将替换整个文档）')
}

/** Esc/方向键退出全选：恢复常规块编辑，同时清掉全选带/专注压暗（整篇内容/撤销栈不动）。 */
async function exitWholeSelection(edge: 'viewport' | 'start' | 'end' = 'viewport'): Promise<void> {
  if (!wholeDoc) return
  wholeDoc = false
  const t = cur()
  if (t) t.whole = false
  clearSpan()
  applyFocusMark()
  drawCaret()
  const n = v?.metaCount() ?? 0
  if (n === 0) {
    beginEmptyEdit()
    return
  }
  const idx = edge === 'start' ? 0 : edge === 'end' ? n - 1 : Math.max(0, Math.min(n - 1, v.viewportBlock()))
  const src = await sourceOf(idx)
  if (src != null) {
    // 与大纲/跨块入口一致：不要停在 `## ` / `- ` / `> ` / 代码围栏前，否则退出全选后一打字/IME 就插到标记前。
    const kind = v.metaAt(idx)?.kind ?? 0
    const at = edge === 'end' ? visualEndOffset(src, kind) : visualStartOffset(src, kind)
    await activateBlock(idx, src, at)
  } else beginEmptyEdit()
}

/** 写剪贴板：剪贴板 API 在窗口失焦 / 没授权时会失败 → 退回老办法。 */
async function writeClipboardText(text: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    renderStats(done)
  } catch (e) {
    if (legacyCopy(text)) renderStats(done)
    else reportFailure(`复制失败：${String(e)}`, { label: '再试一次', run: () => void writeClipboardText(text, done) })
  }
}

async function writeClipboardRich(plain: string, html: string, done: string): Promise<void> {
  const text = stripPlaceholderZwsp(plain)
  const markup = stripPlaceholderZwsp(html)
  try {
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([markup], { type: 'text/html' }),
        'text/plain': new Blob([text], { type: 'text/plain' }),
      }),
    ])
    renderStats(done)
  } catch (e) {
    if (legacyCopy(text)) renderStats(done)
    else reportFailure(`复制失败：${String(e)}`, { label: '再试一次', run: () => void writeClipboardRich(text, markup, done) })
  }
}

/** 老办法复制：临时 textarea + execCommand（剪贴板 API 不可用时的退路）。 */
function legacyCopy(text: string): boolean {
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  ta.remove()
  return ok
}

// --- Typora 对齐：专注 / 只读 / 缩放 / 全屏 / 保存所有 / 复制为 -----------

const FOCUS_KEY = 'md-focus-mode'
const ZOOM_KEY = 'md-view-zoom'
let focusMode = localStorage.getItem(FOCUS_KEY) === '1'
/** 视图缩放倍数（缩的是 WebView，不是字号）。 */
let viewZoom = Number(localStorage.getItem(ZOOM_KEY)) || 1
let fullscreen = false
let readOnly = false

/**
 * 专注模式：只亮当前块，其余压暗。
 *
 * 在 `activateBlock` / `applyEdit` / 切换专注 / 虚拟滚动重挂时调用——
 * 不进 `drawCaret`（按键热路径）。块未变时不扫 DOM；chip 文案只在开关变化时写。
 */
let focusPaintBlock = -2
let focusPaintOn = false
let focusChipOn: boolean | null = null
function applyFocusMark(): void {
  const root = document.getElementById('content')
  if (!root) return
  root.classList.toggle('focus-mode', focusMode)
  syncWholeSelection()
  if (ui.statusFocus && focusChipOn !== focusMode) {
    ui.statusFocus.classList.toggle('on', focusMode)
    ui.statusFocus.textContent = '专注'
    ui.statusFocus.setAttribute('aria-pressed', focusMode ? 'true' : 'false')
    focusChipOn = focusMode
  }
  // activeBlock 为 -1（刚开始打开/刚全选）时不能一个 .focus 都没有，否则整篇 0.3 透明；
  // 专注模式下回退到视口中的块，用户点正文后由 activeBlock 接管。
  let want = focusMode && !wholeDoc ? activeBlock : -1
  // 全选删除→撤销恢复长文时 activeBlock=caret_block=0 但 scroll 仍在文末，nodeAt(0) 未挂载；
  // 不过滤会一个 .focus 都不标 → 整篇 0.3 透明（真机复现）。不在视口就回退视口块。
  if (focusMode && !wholeDoc && want >= 0 && !v?.nodeAt(want)) want = -1
  if (focusMode && !wholeDoc && want < 0 && (v?.metaCount() ?? 0) > 0) {
    want = v?.viewportBlock() ?? 0
  }
  const next = want >= 0 ? (v?.nodeAt(want) ?? null) : null
  if (focusPaintOn === focusMode && focusPaintBlock === want && (!next || next.classList.contains('focus'))) {
    return
  }
  for (const el of root.querySelectorAll<HTMLElement>('.blk.focus')) el.classList.remove('focus')
  if (next) next.classList.add('focus')
  focusPaintOn = focusMode
  focusPaintBlock = want
}

function toggleFocusMode(): void {
  focusMode = !focusMode
  localStorage.setItem(FOCUS_KEY, focusMode ? '1' : '0')
  applyFocusMark()
}

const TYPEWRITER_KEY = 'md-typewriter'
let typewriterMode = localStorage.getItem(TYPEWRITER_KEY) === '1'
let zenMode = false

function applyTypewriterChrome(): void {
  if (ui.statusTypewriter) {
    ui.statusTypewriter.classList.toggle('on', typewriterMode)
    ui.statusTypewriter.textContent = '打字机'
    ui.statusTypewriter.setAttribute('aria-pressed', typewriterMode ? 'true' : 'false')
  }
}

function toggleTypewriterMode(): void {
  typewriterMode = !typewriterMode
  localStorage.setItem(TYPEWRITER_KEY, typewriterMode ? '1' : '0')
  applyTypewriterChrome()
  if (typewriterMode) drawCaret()
}

/** 打字机：把当前光标行滚到视口中部。 */
function keepTypewriter(rect: DOMRect): void {
  if (!typewriterMode || viewMode === 'source') return
  const mid = scroller.clientHeight * 0.45
  const host = scroller.getBoundingClientRect()
  const y = rect.top - host.top + scroller.scrollTop
  const next = Math.max(0, y - mid)
  if (Math.abs(scroller.scrollTop - next) > 2) scroller.scrollTop = next
}

function applyZenChrome(): void {
  document.documentElement.dataset.zen = zenMode ? '1' : '0'
  if (ui.statusZen) {
    ui.statusZen.classList.toggle('on', zenMode)
    ui.statusZen.textContent = '禅'
    ui.statusZen.setAttribute('aria-pressed', zenMode ? 'true' : 'false')
    ui.statusZen.title = zenMode ? '禅（Esc 退出）' : `禅 (${shortcutLabel('CmdOrCtrl+Shift+Enter')})`
  }
  requestAnimationFrame(() => v?.update())
}

function toggleZenMode(on?: boolean): void {
  const want = on ?? !zenMode
  if (want === zenMode) {
    applyZenChrome()
    return
  }
  // 禅模式只靠 CSS 藏书架 / 大纲 / 文档栏 / 状态栏；不动偏好，退出时自然恢复。
  zenMode = want
  applyZenChrome()
}

/** 斜杠菜单：过滤段落命令并在光标旁弹出。 */
const slashMenu = createSlashMenu((cmd, match) => {
  void applySlashCommand(cmd, match)
})

/** `[[` 双链补全。 */
let wikiNotesCache: WikiItem[] = []
let wikiNotesAt = 0
const wikilinkMenu = createWikilinkMenu((item, match) => {
  void applyWikilink(item, match)
})

async function ensureWikiNotes(): Promise<WikiItem[]> {
  if (!settings.notes_root) {
    wikiNotesCache = []
    return wikiNotesCache
  }
  const now = Date.now()
  if (wikiNotesCache.length > 0 && now - wikiNotesAt < 8000) return wikiNotesCache
  try {
    const scan = await invoke<NoteScan>('list_notes')
    const notes = scan?.notes ?? []
    wikiNotesCache = notes.map((n) => ({
      title: n.title || n.path.split(/[\\/]/).pop()?.replace(/\.md$/i, '') || n.path,
      path: n.path,
      hint: n.path.split(/[\\/]/).slice(-2).join('/'),
    }))
    wikiNotesAt = now
  } catch {
    wikiNotesCache = []
  }
  return wikiNotesCache
}

async function refreshWikilinkMenu(normSrc: string, normCaret: number): Promise<void> {
  if (viewMode === 'source' || readOnly || proxy.ime.isComposing || slashMenu.open) {
    wikilinkMenu.hide()
    return
  }
  // 代码块/行内代码里的 `[[` 是代码，不是双链补全。
  const curMeta = activeBlock >= 0 ? blockMeta(tid(), activeBlock) : undefined
  if ((curMeta && (curMeta.kind === KIND.CODE || curMeta.kind === KIND.HTML)) || insideInlineCode(normSrc, normCaret)) {
    wikilinkMenu.hide()
    return
  }
  const match = detectWikilink(normSrc, normCaret)
  if (!match) {
    wikilinkMenu.hide()
    return
  }
  const notes = await ensureWikiNotes()
  const items = filterWikiNotes(notes, match.query)
  const blk = v?.nodeAt(activeBlock)
  const rect = blk ? caretRect(blk, activeRaw, caretRaw) : null
  const anchor = rect
    ? { left: rect.left, top: rect.top, height: rect.height || 16 }
    : (() => {
        const host = scroller.getBoundingClientRect()
        return { left: host.left + 48, top: host.top + 48, height: 20 }
      })()
  wikilinkMenu.show(anchor, match, items)
}

function handleWikilinkKey(e: KeyboardEvent): boolean {
  if (!wikilinkMenu.open) return false
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    wikilinkMenu.move(1)
    return true
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault()
    wikilinkMenu.move(-1)
    return true
  }
  if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault()
    const match = wikilinkMenu.match
    if (!match) return true
    const item = wikilinkMenu.current()
    if (item) void applyWikilink(item, match)
    else {
      const title = match.query.trim() || '未命名'
      void applyWikilink({ title, path: '' }, match)
    }
    return true
  }
  if (e.key === 'Escape') {
    e.preventDefault()
    wikilinkMenu.hide()
    return true
  }
  return false
}

async function applyWikilink(item: WikiItem, match: WikiMatch): Promise<void> {
  wikilinkMenu.hide()
  if (viewMode === 'source') return
  await lastEdit
  const tab = tid()
  const text = wikiInsertText(item.title)
  lastEdit = enqueueTabEdit(tab, async () => {
    if (activeBlock >= 0 && !wholeDoc) {
      const meta = blockMeta(tab, activeBlock)
      if (!meta) return
      const src = activeRaw
      const norm = normalizeSource(src)
      const caret = Math.min(norm.length, match.start + 2 + match.query.length)
      const m = detectWikilink(norm, caret) ?? match
      const start = meta.u16_start + normToRaw(src, m.start)
      const end = meta.u16_start + normToRaw(src, m.start + 2 + m.query.length)
      const out = await invoke<EditOut>('edit', { tab, start, end, text })
      applyEdit(out, false, tab)
      await syncSourceView(tab)
    } else {
      const full = await invoke<string>('get_document_text', { tab })
      const norm = normalizeSource(full)
      const caret = Math.min(norm.length, match.start + 2 + match.query.length)
      const m = detectWikilink(norm, caret) ?? (detectWikilink(norm, norm.length) ?? match)
      const start = normToRaw(full, m.start)
      const end = normToRaw(full, m.start + 2 + m.query.length)
      const out = await invoke<EditOut>('edit', { tab, start, end, text })
      applyEdit(out, false, tab)
      await syncSourceView(tab)
    }
  })
  await lastEdit
}

function refreshSlashMenu(normSrc: string, normCaret: number): void {
  if (viewMode === 'source' || readOnly || proxy.ime.isComposing) {
    slashMenu.hide()
    return
  }
  // 代码块/行内代码里的 `/` 不弹斜杠菜单，避免吞掉 Enter。
  const curMeta = activeBlock >= 0 ? blockMeta(tid(), activeBlock) : undefined
  if ((curMeta && (curMeta.kind === KIND.CODE || curMeta.kind === KIND.HTML)) || insideInlineCode(normSrc, normCaret)) {
    slashMenu.hide()
    return
  }
  const match = detectSlash(normSrc, normCaret)
  if (!match) {
    slashMenu.hide()
    return
  }
  wikilinkMenu.hide()
  const items = filterSlashItems(match.query)
  const blk = v?.nodeAt(activeBlock)
  const rect = blk ? caretRect(blk, activeRaw, caretRaw) : null
  if (!rect) {
    // 空文档：锚到编辑区中上部
    const host = scroller.getBoundingClientRect()
    slashMenu.show({ left: host.left + 48, top: host.top + 48, height: 20 }, match, items)
    return
  }
  slashMenu.show({ left: rect.left, top: rect.top, height: rect.height || 16 }, match, items)
}

function handleSlashKey(e: KeyboardEvent): boolean {
  if (!slashMenu.open) return false
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    slashMenu.move(1)
    return true
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault()
    slashMenu.move(-1)
    return true
  }
  if (e.key === 'Enter' || e.key === 'Tab') {
    const item = slashMenu.current()
    const match = slashMenu.match
    if (item && match) {
      e.preventDefault()
      void applySlashCommand(item.cmd, match)
      return true
    }
  }
  if (e.key === 'Escape') {
    e.preventDefault()
    slashMenu.hide()
    return true
  }
  return false
}

async function applySlashCommand(cmd: BlockCommand, match: SlashMatch): Promise<void> {
  slashMenu.hide()
  if (viewMode === 'source') return
  await lastEdit
  const tab = tid()
  // 斜杠触发时整行就是 `/query`：一次 edit 换成目标块模板。
  const text = rewrite(cmd, [''])
  lastEdit = enqueueTabEdit(tab, async () => {
    if (activeBlock >= 0 && !wholeDoc) {
      const meta = blockMeta(tab, activeBlock)
      if (!meta) return
      const src = activeRaw
      const norm = normalizeSource(src)
      const caret = Math.min(norm.length, match.start + 1 + match.query.length)
      const m = detectSlash(norm, caret) ?? match
      const start = meta.u16_start + normToRaw(src, m.start)
      const end = meta.u16_start + normToRaw(src, m.start + 1 + m.query.length)
      const out = await invoke<EditOut>('edit', { tab, start, end, text })
      applyEdit(out, false, tab)
      await syncSourceView(tab)
    } else {
      const full = await invoke<string>('get_document_text', { tab })
      const norm = normalizeSource(full)
      const caret = Math.min(norm.length, match.start + 1 + match.query.length)
      const m = detectSlash(norm, caret) ?? (detectSlash(norm, norm.length) ?? match)
      const start = normToRaw(full, m.start)
      const end = normToRaw(full, m.start + 1 + m.query.length)
      const out = await invoke<EditOut>('edit', { tab, start, end, text })
      applyEdit(out, true, tab)
      await syncSourceView(tab)
    }
  })
  await lastEdit
  proxy.ta.focus({ preventScroll: true })
}

async function applyZoom(z: number): Promise<void> {
  viewZoom = Math.min(2, Math.max(0.5, Math.round(z * 100) / 100))
  localStorage.setItem(ZOOM_KEY, String(viewZoom))
  try {
    await invoke('set_view_zoom', { factor: viewZoom })
    renderStats(`缩放 ${Math.round(viewZoom * 100)}%`)
  } catch (e) {
    renderStats(`缩放失败：${String(e)}`)
  }
}

async function toggleFullscreen(): Promise<void> {
  fullscreen = !fullscreen
  try {
    await invoke('set_fullscreen', { on: fullscreen })
    renderStats(fullscreen ? '全屏' : '已退出全屏')
  } catch (e) {
    fullscreen = !fullscreen
    renderStats(`全屏切换失败：${String(e)}`)
  }
}

/** 只读：Rust 侧拦所有改文档的调用；前端只负责让 textarea 收不到输入。 */
async function setReadOnly(on: boolean): Promise<void> {
  try {
    await invoke('set_read_only', { on })
  } catch (e) {
    // Rust 侧没切成功就别改前端状态，否则两边不一致（看起来只读、其实能改）。
    renderStats(`只读切换失败：${String(e)}`)
    return
  }
  readOnly = on
  proxy.ta.readOnly = on
  srcMode.readOnly = on
  // 只读时不暴露表格列宽手柄/框选（wireTable 只读早退）；退出只读后重挂已挂载块补回接线。
  if (on) {
    clearCellRange()
    content.querySelectorAll('.col-resize').forEach((n) => n.remove())
  } else {
    void v?.refreshMounted()
  }
  renderStats(on ? '只读模式：开（不能编辑）' : '只读模式：关')
}

/** 保存所有脏标签（没有路径的会切过去走另存为）。 */
async function saveAll(): Promise<void> {
  const dirty = tabs.filter((t) => t.dirty)
  if (!dirty.length) {
    renderStats('没有需要保存的文档')
    return
  }
  let ok = 0
  for (const t of dirty) if (await saveTab(t)) ok++
  renderStats(`已保存 ${ok}/${dirty.length} 个文档`)
}

/**
 * HTML → 纯文本（块级元素补换行）。
 *
 * `DOMParser` 出来的文档没有布局，`innerText` 不可用，只能自己走一遍。
 */
function htmlToText(html: string): string {
  const body = new DOMParser().parseFromString(html, 'text/html').body
  const out: string[] = []
  const walk = (n: Node): void => {
    if (n.nodeType === Node.TEXT_NODE) {
      out.push(n.nodeValue ?? '')
      return
    }
    if (n.nodeType !== Node.ELEMENT_NODE) return
    const tag = (n as HTMLElement).tagName
    const block = /^(P|DIV|H[1-6]|LI|UL|OL|BLOCKQUOTE|PRE|TR|TABLE|HR|SECTION|ARTICLE)$/.test(tag)
    if (block) out.push('\n')
    n.childNodes.forEach(walk)
    if (block || tag === 'BR') out.push('\n')
  }
  walk(body)
  return out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

type Copied = { plain: string; html: string; markdown: string }

function escapeHtml(s: string): string {
  return s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'))
}

function fragmentOf(el: HTMLElement, src: string, s: number, e: number): { plain: string; html: string } | null {
  const a = sourceToDom(el, src, s)
  const b = sourceToDom(el, src, e)
  if (!a || !b) return null
  const range = document.createRange()
  try {
    range.setStart(a.node, a.off)
    range.setEnd(b.node, b.off)
  } catch {
    return null
  }
  const box = document.createElement('div')
  box.appendChild(range.cloneContents())
  return { plain: box.innerText, html: box.innerHTML }
}

async function gatherCopy(): Promise<Copied> {
  if (document.activeElement === srcMode) {
    const a = srcMode.selectionStart ?? 0
    const b = srcMode.selectionEnd ?? a
    const slice = stripPlaceholderZwsp(a === b ? srcMode.value : srcMode.value.slice(Math.min(a, b), Math.max(a, b)))
    return { plain: slice, html: `<pre>${escapeHtml(slice)}</pre>`, markdown: slice }
  }
  const ord = spanOrdered(spanSel)
  if (ord && !(ord.b0 === ord.b1 && ord.r0 === ord.r1)) return gatherSpan(ord)
  if (wholeDoc) {
    const html = await invoke<string>('doc_html', { tab: tid() })
    const md = stripPlaceholderZwsp(await invoke<string>('get_document_text', { tab: tid() }))
    return { plain: stripPlaceholderZwsp(htmlToText(html)), html, markdown: md }
  }
  const a = proxy.ta.selectionStart ?? 0
  const b = proxy.ta.selectionEnd ?? a
  if (a !== b && activeBlock >= 0) {
    const s = normToRaw(activeRaw, Math.min(a, b))
    const e = normToRaw(activeRaw, Math.max(a, b))
    const md = stripPlaceholderZwsp(activeRaw.slice(s, e))
    const el = v?.nodeAt(activeBlock)
    const frag = el ? fragmentOf(el, activeRaw, s, e) : null
    const plain = stripPlaceholderZwsp(frag?.plain || roughPlain(md))
    return { plain, html: frag?.html || `<p>${escapeHtml(plain)}</p>`, markdown: md }
  }
  const md = stripPlaceholderZwsp(activeRaw)
  const el = v?.nodeAt(activeBlock)
  const plain = stripPlaceholderZwsp(el?.innerText || roughPlain(md))
  return { plain, html: el?.innerHTML || `<p>${escapeHtml(plain)}</p>`, markdown: md }
}

async function gatherSpan(ord: { b0: number; r0: number; b1: number; r1: number }): Promise<Copied> {
  const text = await invoke<string>('get_document_text', { tab: tid() })
  const m0 = v.metaAt(ord.b0)
  const m1 = v.metaAt(ord.b1)
  const markdown = stripPlaceholderZwsp(
    m0 && m1 ? text.slice(m0.u16_start + ord.r0, m1.u16_start + ord.r1) : '',
  )
  const plains: string[] = []
  const htmls: string[] = []
  const n = v.metaCount()
  for (let i = ord.b0; i <= ord.b1; i++) {
    const meta = v.metaAt(i)
    if (!meta) continue
    const bEnd = i + 1 < n ? (v.metaAt(i + 1)?.u16_start ?? text.length) : text.length
    const localS = i === ord.b0 ? ord.r0 : 0
    const localE = i === ord.b1 ? ord.r1 : bEnd - meta.u16_start
    const full = text.slice(meta.u16_start, bEnd)
    const slice = full.slice(localS, localE)
    const el = v.nodeAt(i)
    const frag = el ? fragmentOf(el, full, localS, localE) : null
    plains.push(stripPlaceholderZwsp(frag?.plain || roughPlain(slice)))
    htmls.push(frag?.html || `<p>${escapeHtml(roughPlain(slice))}</p>`)
  }
  return { plain: plains.join('\n'), html: htmls.join(''), markdown }
}

/** ⌘C：看见的字，并带上 text/html。 */
async function copyRendered(): Promise<void> {
  const c = await gatherCopy()
  await writeClipboardRich(c.plain, c.html, `已复制 ${c.plain.length} 字符`)
}

/** ⌘⇧C / 复制为 Markdown：源码，先去掉占位零宽字符。 */
async function copyMarkdown(): Promise<void> {
  const c = await gatherCopy()
  await writeClipboardText(c.markdown, `已复制 Markdown ${c.markdown.length} 字符`)
}

/** 复制为纯文本：选区 → 渲染后的文字；没选区 → 当前块；整篇选中 → 整篇。 */
async function copyPlainText(): Promise<void> {
  const c = await gatherCopy()
  await writeClipboardText(c.plain, `已复制纯文本 ${c.plain.length} 字符`)
}

/** 复制为 HTML：剪贴板里带 `text/html`，粘到 Word / 邮件里是排好版的。 */
async function copyHtml(): Promise<void> {
  const c = await gatherCopy()
  await writeClipboardRich(c.plain, c.html, `已复制 HTML ${c.html.length} 字符`)
}

/** 欢迎页、更多菜单、顶栏按钮上的快捷键，按当前系统写成 ⌘ 或 Ctrl。 */
function paintShortcutChrome(): void {
  document.querySelectorAll<HTMLElement>('[data-accel]').forEach((el) => {
    const accel = el.dataset.accel
    if (!accel) return
    const label = shortcutLabel(accel)
    if (el.tagName === 'KBD') el.textContent = label
    else if (el.hasAttribute('title')) {
      const name = el.getAttribute('aria-label') || ''
      el.title = name ? `${name} (${label})` : label
    }
  })
}

/** 查找框、设置框：编辑快捷键不要抢走。代理框和源码框不算。 */
/** 当前焦点是否在应用内文本控件（不是正文代理框/源码框）。 */
function textEntryFocused(): boolean {
  return isTextEntryTarget(document.activeElement, [proxy.ta, srcMode])
}

/** 是否有模态层（三选一对话框、应用内 ask、全屏设置页）挡在正文前。 */
function modalLayerOpen(): boolean {
  return !!document.querySelector('.modal-back') || settingsPanel.visible
}

function focusInForeignField(): boolean {
  const ae = document.activeElement as HTMLElement | null
  if (!ae || ae === proxy.ta || ae === srcMode) return false
  const tag = ae.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return ae.isContentEditable
}

function editorFocused(): boolean {
  if (readOnly || focusInForeignField()) return false
  const ae = document.activeElement
  if (ae === proxy.ta || ae === srcMode) return true
  return viewMode !== 'source'
}

function editingSource(): boolean {
  if (viewMode === 'source') return true
  return viewMode === 'split' && document.activeElement === srcMode
}

function hasEditorSelection(): boolean {
  if (document.activeElement === srcMode) {
    return (srcMode.selectionStart ?? 0) !== (srcMode.selectionEnd ?? 0)
  }
  const ord = spanOrdered(spanSel)
  if (ord && !(ord.b0 === ord.b1 && ord.r0 === ord.r1)) return true
  if (wholeDoc) return true
  const a = proxy.ta.selectionStart ?? 0
  return a !== (proxy.ta.selectionEnd ?? a)
}

function handleFormatChord(e: KeyboardEvent): boolean {
  if (e.altKey) return false
  const k = e.key.toLowerCase()
  if (k === 'b' && !e.shiftKey) {
    void runInline('bold')
    return true
  }
  if (k === 'i' && !e.shiftKey) {
    void runInline('italic')
    return true
  }
  if (k === 'x' && e.shiftKey) {
    void runInline('strike')
    return true
  }
  if (k === 'h' && e.shiftKey) {
    void runInline('highlight')
    return true
  }
  if (e.code === 'Backquote' && e.shiftKey) {
    void runInline('inline-code')
    return true
  }
  if (!e.shiftKey && (k === '\\' || e.code === 'Backslash')) {
    void runInline('clear-format')
    return true
  }
  return false
}

function placeProxySel(raw: string, selStart: number, selEnd: number): void {
  const ns = rawToNorm(raw, Math.max(0, Math.min(selStart, raw.length)))
  const ne = rawToNorm(raw, Math.max(0, Math.min(selEnd, raw.length)))
  proxy.ta.setSelectionRange(Math.min(ns, ne), Math.max(ns, ne))
  caretRaw = Math.min(selStart, raw.length)
  drawCaret()
}

async function runInline(cmd: InlineCommand): Promise<void> {
  if (readOnly) return
  clearSpan()
  if (editingSource()) {
    const tab = tid()
    const norm = srcMode.value
    const a = srcMode.selectionStart ?? 0
    const b = srcMode.selectionEnd ?? a
    const r = applyInline(norm, a, b, cmd)
    if (r.selectionOnly) {
      srcMode.setSelectionRange(r.selStart, r.selEnd)
      return
    }
    const start = normToRaw(srcRaw, r.start)
    const end = normToRaw(srcRaw, r.end)
    lastEdit = enqueueTabEdit(tab, async () => {
      const out = await invoke<EditOut>('edit', {
        tab,
        start,
        end,
        text: r.text.replace(/\n/g, eolOf(srcRaw)),
      })
      applyEdit(out, false, tab)
      await syncSourceView(tab)
      srcMode.focus()
      srcMode.setSelectionRange(r.selStart, r.selEnd)
    })
    return
  }
  const ord = spanOrdered(spanSel)
  if (ord && !(ord.b0 === ord.b1 && ord.r0 === ord.r1) && ord.b0 !== ord.b1) {
    await runInlineSpan(cmd, ord)
    return
  }
  if (activeBlock < 0) return
  const tab = tid()
  const index = activeBlock
  // 刚打完字立刻按 ⌘B 时，等前一笔 edit 落地再读 activeRaw/选区，避免在旧源码偏移上插标记。
  if (lastEdit) await lastEdit
  if (activeBlock !== index || tid() !== tab) return
  const inlineKind = blockMeta(tab, index)?.kind
  if (inlineKind === KIND.CODE || inlineKind === KIND.HTML) {
    renderStats('代码块 / HTML 块里不能加行内格式')
    return
  }
  const raw = activeRaw
  if (raw.trim().startsWith('$$') && raw.trim().endsWith('$$')) {
    renderStats('公式块里不能加行内格式，请直接编辑公式源码')
    return
  }
  const a = normToRaw(raw, proxy.ta.selectionStart ?? 0)
  const b = normToRaw(raw, proxy.ta.selectionEnd ?? a)
  const lo = ord && ord.b0 === ord.b1 ? Math.min(ord.r0, ord.r1) : Math.min(a, b)
  const hi = ord && ord.b0 === ord.b1 ? Math.max(ord.r0, ord.r1) : Math.max(a, b)
  const r = applyInline(raw, lo, hi, cmd)
  if (r.selectionOnly) {
    placeProxySel(raw, r.selStart, r.selEnd)
    proxy.ta.focus({ preventScroll: true })
    return
  }
  lastEdit = enqueueTabEdit(tab, async () => {
    const meta = blockMeta(tab, index)
    if (!meta) return
    const out = await invoke<EditOut>('edit', {
      tab,
      start: meta.u16_start + r.start,
      end: meta.u16_start + r.end,
      text: r.text.replace(/\n/g, eolOf(raw)),
    })
    applyEdit(out, false, tab)
    await syncSourceView(tab)
    if (tab === curId) {
      placeProxySel(activeRaw, r.selStart, r.selEnd)
      proxy.ta.focus({ preventScroll: true })
    }
  })
}

async function runInlineSpan(
  cmd: InlineCommand,
  ord: { b0: number; r0: number; b1: number; r1: number },
): Promise<void> {
  const tab = tid()
  const jobs: { index: number; src: string; s: number; e: number }[] = []
  for (let i = ord.b0; i <= ord.b1; i++) {
    // 跨块行内格式只对普通段落安全：列表/标题/引用/代码等块首有结构标记，包上 ** 会直接破块。
    if (blockMeta(tab, i)?.kind !== KIND.PARAGRAPH) {
      renderStats('跨块格式只支持普通段落；列表/标题/代码块请逐块选择')
      return
    }
    const src = await sourceOf(i)
    if (src == null) continue
    const s = i === ord.b0 ? ord.r0 : 0
    const e = i === ord.b1 ? ord.r1 : src.length
    if (e <= s) continue
    jobs.push({ index: i, src, s, e })
  }
  clearSpan()
  lastEdit = enqueueTabEdit(tab, async () => {
    for (const job of jobs.reverse()) {
      const r = applyInline(job.src, job.s, job.e, cmd)
      if (r.selectionOnly) continue
      const meta = blockMeta(tab, job.index)
      if (!meta) continue
      const out = await invoke<EditOut>('edit', {
        tab,
        start: meta.u16_start + r.start,
        end: meta.u16_start + r.end,
        text: r.text.replace(/\n/g, eolOf(job.src)),
      })
      applyEdit(out, false, tab)
    }
    await syncSourceView(tab)
    if (tab === curId) proxy.ta.focus({ preventScroll: true })
  })
}

function selectAroundCaret(re: RegExp): void {
  if (activeBlock < 0) return
  const src = activeRaw
  const at = caretRaw
  re.lastIndex = 0
  let m: RegExpExecArray | null
  const flags = re.flags.includes('g') ? re : new RegExp(re.source, re.flags + 'g')
  while ((m = flags.exec(src))) {
    const end = m.index + m[0].length
    if (at >= m.index && at <= end) {
      placeProxySel(src, m.index, end)
      proxy.ta.focus({ preventScroll: true })
      return
    }
  }
}

async function cutSelection(): Promise<void> {
  if (!hasEditorSelection()) return
  await copyRendered()
  await replaceEditorText('')
}

async function replaceEditorText(text: string): Promise<void> {
  const ord = spanOrdered(spanSel)
  if (ord && !(ord.b0 === ord.b1 && ord.r0 === ord.r1)) {
    await replaceSpan(text)
    await lastEdit
    return
  }
  if (editingSource() || document.activeElement === srcMode) {
    const tab = tid()
    const a = srcMode.selectionStart ?? 0
    const b = srcMode.selectionEnd ?? a
    const start = normToRaw(srcRaw, Math.min(a, b))
    const end = normToRaw(srcRaw, Math.max(a, b))
    lastEdit = enqueueTabEdit(tab, async () => {
      const out = await invoke<EditOut>('edit', {
        tab,
        start,
        end,
        text: text.replace(/\n/g, eolOf(srcRaw)),
      })
      applyEdit(out, false, tab)
      await syncSourceView(tab)
    })
    await lastEdit
    return
  }
  if (activeBlock < 0 && !wholeDoc) return
  const tab = tid()
  const index = activeBlock
  const raw = activeRaw
  const a = normToRaw(raw, proxy.ta.selectionStart ?? 0)
  const b = normToRaw(raw, proxy.ta.selectionEnd ?? a)
  lastEdit = enqueueTabEdit(tab, async () => {
    if (wholeDoc || index < 0) {
      const base = (await invoke<string>('get_document_text', { tab })) || ''
      const out = await invoke<EditOut>('edit', {
        tab,
        start: 0,
        end: base.length,
        text: text.replace(/\n/g, eolOf(base)),
      })
      applyEdit(out, false, tab)
      await syncSourceView(tab)
      return
    }
    const meta = blockMeta(tab, index)
    if (!meta) return
    const out = await invoke<EditOut>('edit', {
      tab,
      start: meta.u16_start + Math.min(a, b),
      end: meta.u16_start + Math.max(a, b),
      text: text.replace(/\n/g, eolOf(raw)),
    })
    applyEdit(out, false, tab)
    await syncSourceView(tab)
  })
  await lastEdit
}

function pickImage(): void {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.onchange = () => {
    const f = input.files?.[0]
    if (f) void insertImage(f)
  }
  input.click()
}

async function pasteFromClipboard(): Promise<void> {
  if (focusInForeignField()) return
  let html = ''
  let plain = ''
  try {
    const items = await navigator.clipboard.read()
    for (const item of items) {
      if (item.types.includes('text/html')) html = await (await item.getType('text/html')).text()
      if (item.types.includes('text/plain')) plain = await (await item.getType('text/plain')).text()
    }
  } catch {
    try {
      plain = await navigator.clipboard.readText()
    } catch (e) {
      reportFailure(`无法读取剪贴板：${String(e)}`)
      return
    }
  }
  await insertClipboard(html, plain)
}

async function insertClipboard(html: string, plain: string): Promise<void> {
  if (html.length > MAX_HTML) {
    reportFailure('HTML 超过 1 MB，已按纯文本粘贴')
    if (plain) await replaceEditorText(plain)
    return
  }
  if (html) {
    const md = htmlToMarkdown(html)
    if (md) {
      await replaceEditorText(md)
      return
    }
  }
  if (plain) await replaceEditorText(plain)
}

// --- 段落命令 + 右键菜单 -----------------------------------------------

/**
 * 执行一个段落命令：把当前段落改写成另一种块（标题 / 列表 / 引用 / 代码块…）。
 *
 * 走的是**同一条 edit 路径**（全局 UTF-16 区间）→ 撤销/重做、块表更新、
 * 光标映射全都自动生效，不需要另建历史机制。
 */
async function runBlockCommand(cmd: BlockCommand) {
  if (readOnly) return
  clearSpan()
  if (editingSource()) {
    const tab = tid()
    const norm = srcMode.value
    const a = srcMode.selectionStart ?? 0
    const b = srcMode.selectionEnd ?? a
    const span = sourceLineSpan(norm, a, b)
    const text = rewrite(cmd, span.lines)
    const start = normToRaw(srcRaw, span.start)
    const end = normToRaw(srcRaw, span.end)
    lastEdit = enqueueTabEdit(tab, async () => {
      const out = await invoke<EditOut>('edit', {
        tab,
        start,
        end,
        text: text.replace(/\n/g, eolOf(srcRaw)),
      })
      applyEdit(out, false, tab)
      await syncSourceView(tab)
      const at = span.start
      srcMode.focus()
      srcMode.setSelectionRange(at, at + text.length)
    })
    return
  }
  const tab = tid()
  const index = activeBlock
  const caret = caretRaw
  if (index < 0) return
  const curKind = blockMeta(tab, index)?.kind
  // 代码/HTML/公式块里改块类型会把围栏/代码行剥坏；正文类块才允许段落命令。
  if (curKind === KIND.CODE || curKind === KIND.HTML) {
    renderStats('代码块 / HTML 块里不能改块类型，请先切回正文')
    return
  }
  lastEdit = enqueueTabEdit(tab, async () => {
  const src =
    tab === curId && !wholeDoc && index === activeBlock
      ? activeRaw
      : await invoke<string | null>('get_block_source', { tab, index })
  if (src === null) return
  if (src.trim().startsWith('$$') && src.trim().endsWith('$$')) {
    renderStats('公式块里不能改块类型，请直接编辑公式源码')
    return
  }
  const meta = blockMeta(tab, index)
  if (!meta) return
  // 前序输入刚落盘时 activeRaw/caretRaw 已更新；用队列执行时的活值，避免在旧偏移上改错行。
  const liveCaret = tab === curId && index === activeBlock ? Math.min(caretRaw, src.length) : caret
  // 列表块只改光标所在的那一项（列表是容器，整块改会连别的项一起改）。
  const target = findTarget(src, liveCaret, meta.kind === KIND.LIST)
  if (!target) return
  const nextText = rewrite(cmd, target.lines)
  // 已经是目标类型（Ctrl+0 对普通段落 / 重复套同类型）时不要发空编辑：
  // 之前会压一层 no-op 撤销帧，Cmd+Z 第一次看起来没反应（F9）。
  if (nextText === target.lines.join('\n')) {
    if (tab === curId) proxy.ta.focus({ preventScroll: true })
    return
  }
  const out = await invoke<EditOut>('edit', {
    tab,
    start: meta.u16_start + target.start,
    end: meta.u16_start + target.end,
    text: nextText,
  })
  applyEdit(out, false, tab)
  await syncSourceView(tab)
  if (tab === curId) proxy.ta.focus({ preventScroll: true })
  })
}

/** 右键菜单打开时现组：链接、有选区时的行内格式、块类型。 */
const ctxMenu = createContextMenu([])

let fmOpen = false
let selectedImg: HTMLImageElement | null = null

/** 清掉图片选中态与浮动手柄（切标签、块重挂/改内容后调用）。 */
function clearImageSelection(): void {
  selectedImg?.classList.remove('md-selected')
  selectedImg = null
  content.querySelectorAll('img.md-selected').forEach((n) => n.classList.remove('md-selected'))
  document.getElementById('img-handle')?.remove()
}
let findGen = 0
let vaultGen = 0

function applyRevealPhrase(os: string): void {
  revealPhrase =
    os === 'windows' ? '在资源管理器中显示' : os === 'linux' ? '在文件管理器中显示' : '在访达中显示'
  document.querySelectorAll<HTMLButtonElement>('button[data-cmd="reveal-in-finder"]').forEach((b) => {
    b.textContent = revealPhrase
  })
  const item = baseCommands.find((c) => c.id === 'reveal-in-finder')
  if (item) item.label = revealPhrase
}

function showNote(title: string, body: HTMLElement): void {
  const back = document.createElement('div')
  back.className = 'modal-back'
  const box = document.createElement('div')
  box.className = 'modal-box'
  const h = document.createElement('p')
  h.textContent = title
  const close = document.createElement('button')
  close.type = 'button'
  close.textContent = '关闭'
  close.onclick = () => back.remove()
  box.append(h, body, close)
  back.appendChild(box)
  back.addEventListener('click', (e) => {
    if (e.target === back) back.remove()
  })
  document.body.appendChild(back)
}

async function showAbout(): Promise<void> {
  let ver = ''
  try {
    ver = await invoke<string>('app_version')
  } catch {
    ver = ''
  }
  const body = document.createElement('div')
  const p = document.createElement('p')
  p.textContent = `墨 ${ver} 是免费的所见即所得 Markdown 编辑器。文件仍是 Markdown。长文只排版屏幕上的块。可以导出 HTML、PDF、Word 和 PNG。这个版本没有签名。`
  const a = document.createElement('button')
  a.type = 'button'
  a.textContent = '打开 Releases'
  a.onclick = () => void openUrl('https://github.com/laoertongxue/MarkEditor/releases')
  body.append(p, a)
  showNote('关于墨', body)
}

function showShortcuts(): void {
  const body = document.createElement('div')
  // 快捷键表与命令面板/原生菜单同源（baseCommands 的 id/label/hint），不再手写 8 条。
  const seen = new Set<string>()
  for (const c of baseCommands) {
    if (!c.hint) continue
    const key = `${c.label}|${c.hint}`
    if (seen.has(key)) continue
    seen.add(key)
    const p = document.createElement('p')
    p.textContent = `${c.label}  ${c.hint}`
    body.appendChild(p)
  }
  showNote('快捷键', body)
}

async function lookUpSelection(): Promise<void> {
  let text = ''
  if (document.activeElement === srcMode) {
    const a = srcMode.selectionStart ?? 0
    const b = srcMode.selectionEnd ?? a
    text = srcMode.value.slice(Math.min(a, b), Math.max(a, b))
  } else {
    const a = proxy.ta.selectionStart ?? 0
    const b = proxy.ta.selectionEnd ?? a
    text = proxy.ta.value.slice(Math.min(a, b), Math.max(a, b))
    if (!text.trim() && dragPlain.trim()) text = dragPlain
  }
  const phrase = text.trim()
  if (!phrase) {
    renderStats('先选中要查询的文字')
    return
  }
  try {
    await invoke('lookup_text', { text: phrase })
  } catch (e) {
    renderStats(String(e).replace(/^Error:\s*/, ''))
  }
}

let welcomeFill = 0
async function fillWelcomeRecent(): Promise<void> {
  const host = document.getElementById('welcome-recent')
  if (!host) return
  const gen = ++welcomeFill
  const paths = settings.recent.slice(0, 5).map((path, index) => ({ path, index }))
  let drafts: { key: string; title: string; path: string }[] = []
  try {
    drafts = await invoke('list_untitled_drafts')
  } catch {
    drafts = []
  }
  const untitled = drafts.filter((d) => !d.path)
  if (gen !== welcomeFill) return
  host.replaceChildren()
  if (!paths.length && !untitled.length) return
  const kicker = document.createElement('div')
  kicker.className = 'kicker'
  kicker.textContent = '最近'
  host.appendChild(kicker)
  for (const { path, index } of paths) {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = path.split(/[\\/]/).pop() || path
    b.title = path
    b.onclick = () => openRecentDocument(index)
    host.appendChild(b)
  }
  for (const d of untitled) {
    const row = document.createElement('div')
    row.className = 'welcome-recent-row'
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = `${d.title || '未命名'} · 未保存`
    b.title = '恢复这份未保存草稿'
    b.onclick = () => void openUntitledDraft(d.key)
    const del = document.createElement('button')
    del.type = 'button'
    del.className = 'welcome-recent-del'
    del.textContent = '×'
    del.title = '丢弃这份草稿'
    del.setAttribute('aria-label', `丢弃草稿：${d.title || '未命名'}`)
    del.onclick = () => {
      void invoke('delete_draft', { key: d.key })
        .then(() => fillWelcomeRecent())
        .catch(() => undefined)
    }
    row.append(b, del)
    host.appendChild(row)
  }
}

async function openUntitledDraft(key: string): Promise<void> {
  const draft = await invoke<{ text: string } | null>('read_draft', { key })
  if (!draft?.text) return
  // 复用启动时那个空的「未命名」标签，避免多开一个空标签；恢复后继续写回原 key。
  let t: Tab | null = pickReusableUntitledTab(tabs) ?? null
  if (t) {
    if (t.id !== curId) await gotoTab(t.id)
  } else {
    await newDoc()
    t = cur()
  }
  if (!t) return
  t.draftKeyOverride = key
  await applyDocumentText(t, draft.text)
  t.restoredPending = true
  scheduleIdle()
  updateWelcome(true)
}

function wireFrontMatter(el: HTMLElement, index: number): void {
  if (!el.querySelector('.md-fm') || el.querySelector('.fm-toggle')) return
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'fm-toggle'
  btn.textContent = fmOpen ? '收起文件开头' : '文件开头'
  btn.title = '这段写在文件里，导出时会带上。'
  el.classList.toggle('fm-collapsed', !fmOpen)
  btn.onclick = (e) => {
    e.preventDefault()
    e.stopPropagation()
    fmOpen = el.classList.contains('fm-collapsed')
    el.classList.toggle('fm-collapsed', !fmOpen)
    btn.textContent = fmOpen ? '收起文件开头' : '文件开头'
    v.remeasure(index)
  }
  el.prepend(btn)
  v.remeasure(index)
}

function paintFindMarks(): void {
  const gen = ++findGen
  overlay.querySelectorAll('.md-find').forEach((n) => n.remove())
  const panel = document.getElementById('search-panel')
  if (!searchHits.length || !v) {
    if (panel) panel.style.top = ''
    return
  }
  void (async () => {
    const byBlock = new Map<number, SearchHit[]>()
    for (const h of searchHits) {
      const list = byBlock.get(h.block) || []
      list.push(h)
      byBlock.set(h.block, list)
    }
    const blocks = [...byBlock.keys()].sort((a, b) => a - b)
    const host = content.getBoundingClientRect()
    if (blocks.length > SPAN_BAND_MAX) {
      const a = v.blockFrame(blocks[0]!)
      const b = v.blockFrame(blocks[blocks.length - 1]!)
      if (a && b && gen === findGen) paintFindBand(a.top, Math.max(1, b.top + b.height - a.top))
      if (gen === findGen) nudgeFindClear()
      return
    }
    for (const block of blocks) {
      if (gen !== findGen) return
      const el = v.nodeAt(block)
      const frame = v.blockFrame(block)
      const meta = v.metaAt(block)
      if (!el || !meta) {
        if (frame) paintFindBand(frame.top, frame.height)
        continue
      }
      const src = block === activeBlock && activeRaw ? activeRaw : await sourceOf(block)
      if (gen !== findGen || src == null) continue
      for (const h of byBlock.get(block) || []) {
        const rects = sourceRangeRects(el, src, h.u16_start - meta.u16_start, h.u16_end - meta.u16_start)
        for (const rect of rects) {
          if (rect.width < 1) continue
          const mark = document.createElement('div')
          mark.className = 'md-find'
          mark.style.left = `${rect.left - host.left + content.scrollLeft}px`
          mark.style.top = `${rect.top - host.top + content.scrollTop}px`
          mark.style.width = `${rect.width}px`
          mark.style.height = `${Math.max(2, rect.height)}px`
          overlay.appendChild(mark)
        }
      }
    }
    if (gen === findGen) nudgeFindClear()
  })()
}

function paintFindBand(top: number, height: number): void {
  if (height < 1) return
  const mark = document.createElement('div')
  mark.className = 'md-find'
  mark.style.left = '0px'
  mark.style.top = `${top}px`
  mark.style.width = `${Math.max(content.clientWidth, 1)}px`
  mark.style.height = `${height}px`
  overlay.appendChild(mark)
}

/** 查找面板盖住命中时，先把正文往下让；已经到顶就改把面板挪到命中下面。 */
function nudgeFindClear(): void {
  const panel = document.getElementById('search-panel')
  if (!panel || panel.hidden) {
    if (panel) panel.style.top = ''
    return
  }
  const marks = [...overlay.querySelectorAll<HTMLElement>('.md-find')]
  if (!marks.length) return
  const pr = panel.getBoundingClientRect()
  const covered = marks.find((m) => {
    const r = m.getBoundingClientRect()
    return r.width >= 1 && r.bottom > pr.top && r.top < pr.bottom && r.right > pr.left && r.left < pr.right
  })
  if (!covered) {
    panel.style.top = ''
    return
  }
  const r = covered.getBoundingClientRect()
  const delta = pr.bottom - r.top + 12
  if (scroller.scrollTop - delta >= 0) {
    scroller.scrollTop -= delta
    panel.style.top = ''
    return
  }
  panel.style.top = `${Math.round(r.bottom + 8)}px`
}

async function searchVault(query: string): Promise<void> {
  const q = query.trim()
  const host = document.getElementById('vault-hits')
  const status = document.getElementById('vault-status')
  const setStatus = (text: string, withPicker = false): void => {
    if (!status) return
    status.replaceChildren()
    status.textContent = text
    if (withPicker) {
      const pick = document.createElement('button')
      pick.type = 'button'
      pick.className = 'panel-btn'
      pick.textContent = '选择笔记库文件夹'
      pick.onclick = () => void pickNotesRoot()
      status.appendChild(pick)
    }
  }
  host?.replaceChildren()
  if (!q) {
    setStatus('先输入要查找的文字。')
    return
  }
  if (!settings.notes_root) {
    setStatus('还没有笔记库。选择一个文件夹后，才能在笔记库中查找。', true)
    return
  }
  const gen = ++vaultGen
  setStatus('正在笔记库中查找…')
  try {
    const hits = await invoke<{ path: string; line: number; preview: string }[]>('search_notes', {
      query: q,
      limit: 80,
    })
    if (gen !== vaultGen || !host) return
    host.replaceChildren()
    if (!hits.length) {
      setStatus('笔记库里没有找到匹配的正文。')
      renderStats('笔记库里没有找到')
      return
    }
    setStatus(`找到 ${hits.length} 处`)
    for (const hit of hits) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'panel-btn'
      b.textContent = `${hit.path.split(/[\\/]/).pop() || hit.path} · ${hit.preview}`
      b.onclick = () => {
        vaultGen++
        void openDoc(hit.path, true).then(() => {
          if (hit.line > 0) void jumpToDocLine(hit.line)
        })
      }
      host.appendChild(b)
    }
    renderStats(`笔记库 ${hits.length} 处`)
  } catch (e) {
    if (gen !== vaultGen) return
    setStatus(`查找失败：${String(e).replace(/^Error:\s*/, '')}`)
  }
}

function handleListTab(shift: boolean): boolean {
  if (viewMode === 'source' || readOnly || wholeDoc || activeBlock < 0) return false
  const next = indentList(activeRaw, caretRaw, shift)
  if (next == null) return false
  if (next === activeRaw) return true
  let i = 0
  while (i < activeRaw.length && i < next.length && activeRaw[i] === next[i]) i++
  let tail = 0
  while (
    tail < activeRaw.length - i &&
    tail < next.length - i &&
    activeRaw[activeRaw.length - 1 - tail] === next[next.length - 1 - tail]
  ) {
    tail++
  }
  const oldEnd = activeRaw.length - tail
  const inserted = next.slice(i, next.length - tail)
  const want = Math.max(0, Math.min(next.length, caretRaw + (next.length - activeRaw.length)))
  const tab = tid()
  const index = activeBlock
  const meta = blockMeta(tab, index)
  if (!meta) return true
  lastEdit = enqueueTabEdit(tab, async () => {
    const out = await invoke<EditOut>('edit', {
      tab,
      start: meta.u16_start + i,
      end: meta.u16_start + oldEnd,
      text: inserted,
    })
    applyEdit(out, false, tab)
    if (tab !== curId) return
    caretRaw = Math.min(want, activeRaw.length)
    const t = tabs.find((x) => x.id === tab)
    if (t) t.caretRaw = caretRaw
    placeProxySel(activeRaw, caretRaw, caretRaw)
  })
  return true
}

function handleTableTab(shift: boolean): boolean {
  if (viewMode === 'source' || readOnly || wholeDoc || activeBlock < 0) return false
  if (!isTable(activeRaw) && !isHtmlTable(activeRaw)) return false
  const at = tableNav(activeRaw, caretRaw, shift ? -1 : 1)
  if (at === 'add') {
    // 末格 Tab：加行后把光标放到新行第一格内容起点（不能留在块尾/尾 | 之外）。
    void mutateBlock(
      activeBlock,
      (src) => tableAddRow(src),
      (next) => tableCellStartAtIndex(next, tableRowCount(next) - 1, 0),
    )
    return true
  }
  if (typeof at === 'number') {
    caretRaw = at
    const t = cur()
    if (t) t.caretRaw = at
    placeProxySel(activeRaw, at, at)
    drawCaret()
    return true
  }
  // 首格 Shift+Tab：吞掉按键（调用方 preventDefault），留在编辑器内，不能把焦点 Tab 出去。
  return true
}

/**
 * 整块替换。`caret` 可选：根据替换后的块源码算出新光标位置（表格加行/加列/删行/合并用），
 * 在编辑落地后设置并重画，避免默认落到块尾（尾 `|` 之外）。
 */
function mutateBlock(
  index: number,
  map: (src: string) => string,
  caret?: (next: string) => number | null,
): Promise<void> {
  if (readOnly) return Promise.resolve()
  const tab = tid()
  const job = enqueueTabEdit(tab, async () => {
    const src =
      index === activeBlock
        ? activeRaw
        : await invoke<string | null>('get_block_source', { tab, index })
    if (src == null) return
    const next = map(src)
    if (next === src) return
    const meta = blockMeta(tab, index)
    if (!meta) return
    const out = await invoke<EditOut>('edit', {
      tab,
      start: meta.u16_start,
      end: meta.u16_start + src.length,
      text: next,
    })
    applyEdit(out, false, tab)
    if (tab !== curId || index !== activeBlock || !caret) return
    const want = caret(activeRaw)
    if (want == null) return
    const at = Math.max(0, Math.min(want, activeRaw.length))
    caretRaw = at
    const t = tabs.find((x) => x.id === tab)
    if (t) t.caretRaw = at
    placeProxySel(activeRaw, at, at)
  })
  lastEdit = job
  return job
}

function selectImage(img: HTMLImageElement): void {
  if (selectedImg && !selectedImg.isConnected) clearImageSelection()
  content.querySelectorAll('img.md-selected').forEach((n) => n.classList.remove('md-selected'))
  selectedImg = img
  img.classList.add('md-selected')
  let handle = document.getElementById('img-handle')
  if (!handle) {
    handle = document.createElement('div')
    handle.id = 'img-handle'
    content.appendChild(handle)
    handle.addEventListener('pointerdown', (e) => {
      if (!selectedImg) return
      e.preventDefault()
      e.stopPropagation()
      const target = selectedImg
      const startX = e.clientX
      const startW = target.getBoundingClientRect().width
      const move = (ev: PointerEvent) => {
        target.style.width = `${Math.max(32, Math.round(startW + ev.clientX - startX))}px`
      }
      const up = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        const w = Math.max(32, Math.round(startW + ev.clientX - startX))
        target.style.width = ''
        if (Math.abs(w - startW) < 4) return
        const host = target.closest('.blk') as HTMLElement | null
        const index = Number(host?.dataset.index)
        const url = target.dataset.rel || ''
        if (!Number.isFinite(index) || !url) return
        void mutateBlock(index, (src) => withImageWidth(src, url, w))
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
    })
  }
  const ir = img.getBoundingClientRect()
  const cr = content.getBoundingClientRect()
  handle.style.left = `${ir.right - cr.left + content.scrollLeft - 6}px`
  handle.style.top = `${ir.bottom - cr.top + content.scrollTop - 6}px`
}

function replaceImageFile(index: number, url: string): void {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.onchange = () => {
    const file = input.files?.[0]
    if (!file) return
    void (async () => {
      try {
        const buf = new Uint8Array(await file.arrayBuffer())
        const ext = (file.name.split('.').pop() || 'png').toLowerCase()
        const saved = await invoke<SavedImage>('save_image', {
          tab: tid(),
          bytes: buf,
          ext,
          folder: settings.image_folder || '',
        })
        await mutateBlock(index, (src) => (url ? src.split(url).join(saved.rel_path) : src))
      } catch (e) {
        reportFailure(`图片替换失败：${String(e).replace(/^Error:\s*/, '')}`, {
          label: '重新选择',
          run: () => replaceImageFile(index, url),
        })
      }
    })()
  }
  input.click()
}

function markImageFail(img: HTMLImageElement): void {
  const note = document.createElement('span')
  note.className = 'img-fail'
  note.textContent = '图片打不开'
  img.replaceWith(note)
}

let startupNoticesDone = false

function maybeStartupNotices(): void {
  if (startupNoticesDone) return
  startupNoticesDone = true
  try {
    if (!localStorage.getItem('md-seen-open-help')) {
      localStorage.setItem('md-seen-open-help', '1')
      const body = document.createElement('div')
      const p = document.createElement('p')
      p.textContent = '第一次打开若被系统拦住：在访达里对「墨」右键，选「打开」。这个版本没有签名。已发布的安装包只有 Apple Silicon，Intel 要等下一次发布。'
      body.appendChild(p)
      showNote('第一次打开', body)
    }
  } catch {
    /* 隐私模式忽略 */
  }
  queueMicrotask(() => void checkUpdates(false))
}

function offerAutosaveOnce(): void {
  if (settings.autosave_secs !== 0) return
  if (document.getElementById('draft-banner') || document.getElementById('autosave-ask')) return
  try {
    if (localStorage.getItem('md-autosave-asked')) return
  } catch {
    return
  }
  showAutosaveAsk()
}

function showAutosaveAsk(): void {
  if (document.getElementById('autosave-ask') || document.getElementById('draft-banner')) return
  try {
    localStorage.setItem('md-autosave-asked', '1')
  } catch {
    /* */
  }
  const bar = document.createElement('div')
  bar.id = 'autosave-ask'
  const title = document.createElement('strong')
  title.textContent = '自动保存'
  const msg = document.createElement('span')
  msg.textContent = '现在关着。打开后，停笔一会儿会写入文件。只问这一次。'
  const on = document.createElement('button')
  on.type = 'button'
  on.textContent = '打开'
  on.onclick = () => {
    bar.remove()
    try {
      localStorage.setItem('md-autosave-asked', '1')
    } catch {
      /* */
    }
    settings.autosave_secs = 10
    applyAutosave()
    void invoke('save_settings', { settings })
    renderStats('自动保存已打开，间隔 10 秒')
  }
  const keep = document.createElement('button')
  keep.type = 'button'
  keep.textContent = '保持关闭'
  keep.onclick = () => {
    bar.remove()
    try {
      localStorage.setItem('md-autosave-asked', '1')
    } catch {
      /* */
    }
  }
  bar.append(title, msg, on, keep)
  insertBanner(bar)
}

/** 下载更新：状态提示条 + 进度事件 + 取消按钮；完成后由调用方让用户决定显示文件。 */
async function downloadUpdateWithProgress(url: string): Promise<string> {
  const el = document.createElement('div')
  el.id = 'update-toast'
  el.setAttribute('role', 'status')
  el.setAttribute('aria-live', 'polite')
  const msg = document.createElement('span')
  msg.textContent = '正在下载更新… 0%'
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.textContent = '取消'
  el.append(msg, cancel)
  document.body.appendChild(el)
  let cancelled = false
  const { listen } = await import('@tauri-apps/api/event')
  const unlisten = await listen<[number, number | null]>('update-download-progress', (ev) => {
    if (cancelled) return
    const [got, total] = ev.payload || [0, null]
    if (total && total > 0) {
      const pct = Math.max(0, Math.min(100, Math.round((got / total) * 100)))
      msg.textContent = `正在下载更新… ${pct}%（${(got / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB）`
    } else {
      msg.textContent = `正在下载更新… ${(got / 1048576).toFixed(1)} MB`
    }
  })
  cancel.onclick = () => {
    if (cancelled) return
    cancelled = true
    cancel.disabled = true
    msg.textContent = '正在取消更新下载…'
    void invoke('cancel_update_download')
  }
  try {
    return await invoke<string>('download_update', { url })
  } catch (e) {
    if (cancelled) throw new Error('已取消下载更新')
    throw e
  } finally {
    unlisten()
    el.remove()
  }
}

async function checkUpdates(manual: boolean): Promise<void> {
  try {
    const res = await fetch('https://api.github.com/repos/laoertongxue/MarkEditor/releases/latest')
    if (!res.ok) throw new Error(String(res.status))
    const data = (await res.json()) as {
      tag_name?: string
      assets?: { name: string; browser_download_url: string }[]
    }
    const latest = (data.tag_name || '').replace(/^v/, '')
    const cur = await invoke<string>('app_version')
    if (!latest || compareSemver(latest, cur) <= 0) {
      if (manual) renderStats('已是最新版本')
      return
    }
    const [os, arch] = await Promise.all([invoke<string>('app_platform'), invoke<string>('app_arch')])
    const url = pickUpdateUrl(data.assets || [], os, arch)
    reportFailure(`有新版本 ${latest}`, {
      label: url ? '下载' : '打开发布页',
      run: () => {
        if (!url) {
          void openUrl('https://github.com/laoertongxue/MarkEditor/releases')
          return
        }
        void downloadUpdateWithProgress(url)
          .then((p) => {
            renderStats(`已下载到 ${p}`)
            // 不再自动打开安装包：由用户决定在文件夹里查看/自行启动。
            reportFailure(`更新已下载到：${p}`, {
              label: '在文件夹中显示',
              run: () => void revealItemInDir(p).catch(() => undefined),
            })
          })
          .catch((e) => {
            const text = String(e).replace(/^Error:\s*/, '')
            if (text.includes('已取消下载更新')) renderStats('已取消下载更新（未留下半成品）')
            else reportFailure(`下载失败：${text}`)
          })
      },
    })
  } catch (e) {
    if (manual) reportFailure(`检查更新失败：${String(e).replace(/^Error:\s*/, '')}`)
  }
}

function pickUpdateUrl(
  assets: { name: string; browser_download_url: string }[],
  os: string,
  arch: string,
): string {
  const arm = arch === 'aarch64' || arch === 'arm64'
  const hit = assets.find((a) => {
    const n = a.name.toLowerCase()
    if (os === 'macos') return n.endsWith('.dmg') && (arm ? /aarch64|arm64/.test(n) : /x64|x86_64|intel/.test(n))
    if (os === 'windows') return n.endsWith('.msi') && (arm ? /aarch64|arm64/.test(n) : !/aarch64|arm64/.test(n))
    return n.endsWith('.appimage') || n.endsWith('.deb')
  })
  return hit?.browser_download_url || ''
}

async function insertFootnote(): Promise<void> {
  if (readOnly) return
  const tab = tid()
  lastEdit = enqueueTabEdit(tab, async () => {
    const fresh = await invoke<string>('get_document_text', { tab })
    let n = 1
    while (fresh.includes(`[^${n}]`)) n++
    const meta = !wholeDoc && activeBlock >= 0 ? blockMeta(tab, activeBlock) : undefined
    const at = meta ? Math.min(fresh.length, meta.u16_start + caretRaw) : Math.min(fresh.length, caretRaw)
    let out = await invoke<EditOut>('edit', {
      tab,
      start: fresh.length,
      end: fresh.length,
      text: `\n\n[^${n}]: `,
    })
    applyEdit(out, true, tab)
    out = await invoke<EditOut>('edit', {
      tab,
      start: at,
      end: at,
      text: `[^${n}]`,
    })
    applyEdit(out, false, tab)
  })
}

async function insertToc(): Promise<void> {
  if (readOnly) return
  const tab = tid()
  const fresh = await invoke<string>('get_document_text', { tab })
  if (fresh.includes('[[toc]]')) {
    renderStats('这篇已经有目录')
    return
  }
  lastEdit = enqueueTabEdit(tab, async () => {
    const out = await invoke<EditOut>('edit', { tab, start: 0, end: 0, text: '[[toc]]\n\n' })
    applyEdit(out, false, tab)
  })
}

function applyImageWidths(el: HTMLElement, src: string): void {
  const widths = imageWidths(src)
  if (!widths.length) return
  el.querySelectorAll<HTMLImageElement>('img').forEach((img) => {
    const rel = img.dataset.rel || img.getAttribute('src') || ''
    const hit = widths.find((w) => rel === w.url || rel.endsWith(`/${w.url}`) || w.url.endsWith(rel))
    if (hit) img.style.width = `${hit.width}px`
  })
  const texts: Text[] = []
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  let node: Node | null
  while ((node = walker.nextNode())) texts.push(node as Text)
  for (const t of texts) {
    if (!t.data.includes('{width=') || t.parentElement?.closest('code, pre')) continue
    t.data = t.data.replace(/\{width=\d+\}/g, '')
  }
}

function applyTableWidths(el: HTMLElement, src: string): void {
  const widths = tableColWidths(src)
  const table = el.querySelector('table')
  if (!table || !widths.length) return
  table.style.tableLayout = 'fixed'
  const cols = table.querySelectorAll('colgroup col')
  if (cols.length) {
    // 合并后的 HTML 表按视觉列设宽：cell 带 colspan，不能按子节点序号套。
    cols.forEach((colEl, i) => {
      const w = widths[i]
      if (w && colEl instanceof HTMLElement) colEl.style.width = `${w}px`
    })
    return
  }
  table.querySelectorAll('tr').forEach((tr) => {
    ;[...tr.children].forEach((cell, i) => {
      const w = widths[i]
      if (w && cell instanceof HTMLElement) cell.style.width = `${w}px`
    })
  })
}

const wiredTables = new WeakSet<HTMLTableElement>()

function wireTable(el: HTMLElement, index: number, src: string): void {
  // 只读不挂列宽手柄/框选监听；容器表（引用/列表）与嵌套表在 isTable/isHtmlTable 已拒绝（F-06/F-12）。
  if (readOnly || (!isTable(src) && !isHtmlTable(src))) return
  const table = el.querySelector('table')
  if (!table) return
  // 接线标记挂在每次重渲染都会重建的 <table> 上（不是跨 innerHTML 存活的 .blk）：
  // patchBlocks/refreshMounted 换掉 innerHTML 后新表是新对象 → 一定重新绑手柄与选区监听。
  if (wiredTables.has(table)) return
  wiredTables.add(table)
  table.dataset.tableKind = isHtmlTable(src) ? 'html' : 'md'
  if (cellRange && !cellRange.table.isConnected) cellRange = null
  const row = table.querySelector('tr')
  if (!row) return
  ;[...row.children].forEach((cell) => {
    if (!(cell instanceof HTMLElement)) return
    const pos = cell instanceof HTMLTableCellElement ? tableCellGridPos(table, cell) : null
    const col = pos ? pos.col + pos.colspan - 1 : [...row.children].indexOf(cell)
    const grip = document.createElement('div')
    grip.className = 'col-resize'
    grip.addEventListener('pointerdown', (e) => {
      if (readOnly) return
      e.preventDefault()
      e.stopPropagation()
      const startX = e.clientX
      const start = cell.getBoundingClientRect().width
      // 拖列宽后整块重写会把光标默认甩到块尾；活动表保留原光标（命令注释在表体之后，表体偏移不变）。
      const keepCaret = index === activeBlock ? caretRaw : -1
      const move = (ev: PointerEvent) => {
        cell.style.width = `${Math.max(48, Math.round(start + ev.clientX - startX))}px`
      }
      const up = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        const w = Math.max(48, Math.round(start + ev.clientX - startX))
        void mutateBlock(
          index,
          (src) => tableSetColWidth(src, col, w),
          keepCaret >= 0 ? (next) => Math.min(keepCaret, next.length) : undefined,
        )
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
    })
    cell.appendChild(grip)
  })
  table.addEventListener('pointerdown', (e) => {
    if (readOnly) return
    if ((e.target as HTMLElement).closest('.col-resize')) return
    // 右键 pointerdown 不清掉已框选的 cellRange（右键菜单还要拿它合并）；未选区在 contextmenu 里重置。
    if (e.button !== 0) return
    const hit = cellAt(table, e.target as Element)
    if (!hit) return
    if (e.shiftKey && cellRange?.table === table) {
      cellRange = { index, table, r0: cellRange.r0, c0: cellRange.c0, r1: hit.r, c1: hit.c }
    } else {
      cellRange = { index, table, r0: hit.r, c0: hit.c, r1: hit.r, c1: hit.c }
    }
    paintCellRange(table)
  })
  table.addEventListener('pointerover', (e) => {
    if (readOnly || (e.buttons & 1) === 0 || cellRange?.table !== table) return
    const hit = cellAt(table, e.target as Element)
    if (!hit) return
    cellRange = { index, table, r0: cellRange.r0, c0: cellRange.c0, r1: hit.r, c1: hit.c }
    paintCellRange(table)
  })
}

/** 点击格在视觉网格中的行列（colspan/rowspan 会移位；Markdown 表恒为 1）。 */
function tableCellGridPos(
  table: HTMLTableElement,
  cell: HTMLTableCellElement,
): { row: number; col: number; colspan: number; rowspan: number } {
  const rows = [...table.rows]
  const carry: number[] = []
  let found: { row: number; col: number; colspan: number; rowspan: number } | null = null
  for (let r = 0; r < rows.length && !found; r++) {
    let col = 0
    const next: number[] = []
    for (const c of [...rows[r]!.children] as HTMLTableCellElement[]) {
      if (!(c instanceof HTMLTableCellElement)) continue
      while ((carry[col] ?? 0) > 0) col++
      const cs = Math.max(1, c.colSpan || 1)
      const rs = Math.max(1, c.rowSpan || 1)
      if (c === cell) found = { row: r, col, colspan: cs, rowspan: rs }
      if (rs > 1) for (let k = 0; k < cs; k++) next[col + k] = Math.max(next[col + k] ?? 0, rs - 1)
      col += cs
    }
    for (let c = 0; c < carry.length; c++) {
      const n = carry[c] ?? 0
      if (n > 1) next[c] = Math.max(next[c] ?? 0, n - 1)
    }
    carry.length = 0
    for (let k = 0; k < next.length; k++) carry[k] = next[k] ?? 0
  }
  return (
    found ?? {
      row: cell.parentElement instanceof HTMLTableRowElement ? cell.parentElement.rowIndex : 0,
      col: cell.cellIndex,
      colspan: Math.max(1, cell.colSpan || 1),
      rowspan: Math.max(1, cell.rowSpan || 1),
    }
  )
}

function cellAt(table: HTMLTableElement, el: Element): { r: number; c: number } | null {
  const cell = el.closest('td, th')
  if (!cell || !table.contains(cell)) return null
  const row = cell.parentElement
  if (!(row instanceof HTMLTableRowElement)) return null
  const r = [...table.rows].indexOf(row)
  const c = [...row.children].indexOf(cell)
  if (r < 0 || c < 0) return null
  return { r, c }
}

let cellRange: { index: number; table: HTMLTableElement; r0: number; c0: number; r1: number; c1: number } | null = null

function clearCellRange(): void {
  cellRange = null
  content.querySelectorAll('td.md-cell-range, th.md-cell-range').forEach((n) => n.classList.remove('md-cell-range'))
}

function paintCellRange(table: HTMLTableElement): void {
  table.querySelectorAll('td, th').forEach((n) => n.classList.remove('md-cell-range'))
  if (!cellRange || cellRange.table !== table) return
  const top = Math.min(cellRange.r0, cellRange.r1)
  const bottom = Math.max(cellRange.r0, cellRange.r1)
  const left = Math.min(cellRange.c0, cellRange.c1)
  const right = Math.max(cellRange.c0, cellRange.c1)
  ;[...table.rows].forEach((row, r) => {
    if (r < top || r > bottom) return
    ;[...row.children].forEach((cell, c) => {
      if (c >= left && c <= right) cell.classList.add('md-cell-range')
    })
  })
}

async function moveBlock(from: number, to: number): Promise<void> {
  if (readOnly || from === to) return
  const tab = tid()
  lastEdit = enqueueTabEdit(tab, async () => {
    // 一次 edit 完成重排：undo 一步恢复原样，不会重复/丢块；块起点以 queue 执行时为准。
    const n = tab === curId ? v.metaCount() : (tabs.find((x) => x.id === tab)?.blocks.length ?? 0)
    if (from < 0 || to < 0 || from >= n || to >= n) return
    const text = await invoke<string>('get_document_text', { tab })
    const starts = Array.from({ length: n }, (_, i) => blockMeta(tab, i)?.u16_start ?? 0)
    const plan = planBlockMove(text, starts, from, to)
    if (!plan || plan.text === text.slice(plan.start, plan.end)) return
    const out = await invoke<EditOut>('edit', { tab, start: plan.start, end: plan.end, text: plan.text })
    applyEdit(out, false, tab)
  })
  await lastEdit
}

function wireLinkHints(el: HTMLElement): void {
  el.querySelectorAll<HTMLAnchorElement>('a[href], a.md-wikilink').forEach((a) => {
    if (a.closest('sup.footnote-ref')) return
    a.title = '单击打开，⌥ 单击编辑'
  })
}

function wireBlockGrip(el: HTMLElement, index: number): void {
  if (el.querySelector('.blk-grip')) return
  const grip = document.createElement('button')
  grip.type = 'button'
  grip.className = 'blk-grip'
  grip.draggable = true
  grip.title = '拖动调整这段的顺序'
  grip.setAttribute('aria-label', '拖动调整这段的顺序')
  grip.tabIndex = -1
  grip.textContent = '⋮⋮'
  grip.addEventListener('dragstart', (e) => {
    e.dataTransfer?.setData('application/x-mo-block', String(index))
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
  })
  el.appendChild(grip)
}

async function fillLiveToc(el: HTMLElement, src: string): Promise<void> {
  if (src.trim() !== '[[toc]]') return
  const items = await invoke<OutlineItem[]>('outline_document', { tab: tid() })
  const box = document.createElement('nav')
  box.className = 'toc-live'
  const title = document.createElement('strong')
  title.textContent = '目录'
  box.appendChild(title)
  if (!items.length) {
    const empty = document.createElement('p')
    empty.textContent = '这篇还没有标题。'
    box.appendChild(empty)
  }
  for (const o of items) {
    if (o.text.trim() === '目录') continue
    const a = document.createElement('button')
    a.type = 'button'
    a.className = 'toc-jump'
    a.style.paddingLeft = `${(o.level - 1) * 12}px`
    a.textContent = o.text
    a.onclick = (e) => {
      e.preventDefault()
      e.stopPropagation()
      void jumpTo(o.block, o.u16_start, true)
    }
    box.appendChild(a)
  }
  el.replaceChildren(box)
}

function wireDocAnchors(el: HTMLElement): void {
  el.querySelectorAll<HTMLAnchorElement>('a[href^="#"]').forEach((a) => {
    if (a.dataset.tocWired) return
    a.dataset.tocWired = '1'
    a.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      if (a.closest('sup.footnote-ref')) return
      e.preventDefault()
      const label = (a.textContent || '').trim()
      const href = decodeURIComponent((a.getAttribute('href') || '').slice(1))
      void (async () => {
        const items = await invoke<OutlineItem[]>('outline_document', { tab: tid() })
        const hit = items.find((o) => o.text.trim() === label || o.text.trim() === href)
        if (hit) await jumpTo(hit.block, hit.u16_start, true)
      })()
    })
  })
}

function paintTableCell(): void {
  content.querySelectorAll('td.md-cell, th.md-cell').forEach((n) => n.classList.remove('md-cell'))
  if (wholeDoc || activeBlock < 0) return
  const blk = v?.nodeAt(activeBlock)
  if (!blk) return
  if (isTable(activeRaw)) {
    const i = tableDataIndex(activeRaw, caretRaw)
    if (i < 0) return
    blk.querySelectorAll('td, th')[i]?.classList.add('md-cell')
    return
  }
  if (!isHtmlTable(activeRaw)) return
  const pos = tableCaretCell(activeRaw, caretRaw)
  if (!pos) return
  const table = blk.querySelector('table')
  if (!table) return
  const rows = [...table.rows]
  let n = 0
  for (let r = 0; r < pos.row && r < rows.length; r++) n += rows[r]!.children.length
  n += pos.cell
  table.querySelectorAll('td, th')[n]?.classList.add('md-cell')
}

function announceSelection(): void {
  let live = document.getElementById('selection-live')
  if (!live) {
    live = document.createElement('div')
    live.id = 'selection-live'
    live.className = 'sr-only'
    live.setAttribute('aria-live', 'polite')
    document.body.appendChild(live)
  }
  live.textContent = selectionChars > 0 ? `已选 ${selectionChars} 字` : ''
}

function syncImeStrip(): void {
  const strip = document.getElementById('ime-strip')
  if (!strip) return
  strip.hidden = true
  strip.textContent = ''
}

function showEditorContextMenu(x: number, y: number, target: HTMLElement): void {
  const items: ContextMenuItem[] = []
  const img = target.closest?.('img') as HTMLImageElement | null
  const blk = target.closest?.('.blk') as HTMLElement | null
  const index = Number(blk?.dataset.index)
  if (img && Number.isFinite(index)) {
    const url = img.dataset.rel || img.getAttribute('src') || ''
    items.push({
      label: '替换',
      onPick: () => replaceImageFile(index, url),
    })
    items.push({
      label: '写图注',
      onPick: () => {
        void askText('图注会写进图片的说明', img.alt || '', '写入').then((alt) => {
          if (alt == null) return
          void mutateBlock(index, (src) => withImageAlt(src, url, alt))
        })
      },
    })
    for (const [label, w] of [
      ['小', 240],
      ['中', 480],
      ['大', 720],
    ] as const) {
      items.push({
        label,
        onPick: () => void mutateBlock(index, (src) => withImageWidth(src, url, w)),
      })
    }
    items.push({ sep: true })
  }
  const table = target.closest?.('table') as HTMLTableElement | null
  if (table && Number.isFinite(index)) {
    const blockSrc = index === activeBlock ? activeRaw : ''
    if (!isTable(blockSrc) && !isHtmlTable(blockSrc)) {
      // 引用/列表内嵌表、手写嵌套表：不暴露会拆容器/插错表的编辑项（F-06/F-12）。
      items.push({
        label: '引用/列表内的表格暂不支持表格操作',
        onPick: () => renderStats('引用/列表内的表格暂不支持表格操作'),
      })
      items.push({ sep: true })
    } else if (readOnly) {
      // 只读：不提供表格编辑项（也不让拖宽/合并改 DOM）。
      items.push({ label: '只读模式：不能修改表格', onPick: () => renderStats('只读模式：不能修改表格') })
      items.push({ sep: true })
    } else {
      // 用右键点到的真实单元格行列定位；不再依赖可能陈旧/属于别的块的 caretRaw。
      const cell = target.closest?.('td,th') as HTMLTableCellElement | null
      const tableKind = table.dataset.tableKind || (index === activeBlock && isHtmlTable(activeRaw) ? 'html' : 'md')
      const htmlTable = tableKind === 'html'
      let clickedRow = -1
      let clickedCol = -1
      if (cell) {
        if (htmlTable) {
          // 合并后的 HTML 表：colspan/rowspan 会移位，按视觉网格取行与列尾；新列插在列尾之后。
          const pos = tableCellGridPos(table, cell)
          clickedRow = pos.row
          clickedCol = pos.col + pos.colspan - 1
        } else {
          clickedRow = cell.parentElement instanceof HTMLTableRowElement ? cell.parentElement.rowIndex : -1
          clickedCol = cell.cellIndex
        }
      }
      if (!htmlTable) {
        // 合并后的 HTML 表对齐降级为安全 no-op（菜单隐藏）；Markdown 表照旧。
        items.push({ label: '左对齐', onPick: () => void mutateBlock(index, (src) => tableAlign(src, 'left')) })
        items.push({ label: '居中', onPick: () => void mutateBlock(index, (src) => tableAlign(src, 'center')) })
        items.push({ label: '右对齐', onPick: () => void mutateBlock(index, (src) => tableAlign(src, 'right')) })
      }
      items.push({
        label: '下方加一行',
        onPick: () =>
          void mutateBlock(
            index,
            (src) => tableAddRow(src),
            (next) => tableCellStartAtIndex(next, tableRowCount(next) - 1, 0),
          ),
      })
      items.push({
        label: '右侧加一列',
        onPick: () =>
          void mutateBlock(
            index,
            (src) => tableInsertColAt(src, clickedCol >= 0 ? clickedCol : 0),
            (next) => {
              // 新格落点 = tableInsertColTarget 的视觉列（colspan 内部会挪到跨列格之后，F-09）；
              // 按视觉列查新格，不再用 DOM 子格序号 +1（跨列时会指到旧格）。
              const target = tableInsertColTarget(next, clickedCol >= 0 ? clickedCol : 0)
              const at = tableCellStart(next, Math.max(0, clickedRow), target)
              return at ?? tableCellStartAtIndex(next, 0, 0)
            },
          ),
      })
      if (clickedRow > 0) {
        items.push({
          label: '删除此行',
          onPick: () =>
            void mutateBlock(
              index,
              (src) => tableDeleteRowAt(src, clickedRow),
              (next) => tableCellStartAtIndex(next, Math.min(clickedRow, Math.max(0, tableRowCount(next) - 1)), 0),
            ),
        })
      }
      if (
        !htmlTable &&
        cellRange &&
        cellRange.table === table &&
        (cellRange.r0 !== cellRange.r1 || cellRange.c0 !== cellRange.c1)
      ) {
        const range = cellRange
        const top = Math.min(range.r0, range.r1)
        const left = Math.min(range.c0, range.c1)
        items.push({
          label: '合并单元格',
          onPick: () => {
            void mutateBlock(
              index,
              (src) => tableMerge(src, range.r0, range.c0, range.r1, range.c1),
              (next) => tableCellStart(next, top, left),
            )
            cellRange = null
            paintCellRange(table)
          },
        })
      }
      items.push({ sep: true })
    }
  }
  const wiki = target.closest?.('a.md-wikilink') as HTMLAnchorElement | null
  const link = !wiki ? (target.closest?.('a[href]') as HTMLAnchorElement | null) : null
  if (wiki) {
    const title = wiki.dataset.wiki || wiki.textContent || ''
    items.push({ label: '编辑双链', onPick: () => selectAroundCaret(/\[\[[^\]]+\]\]/) })
    items.push({ label: '打开笔记', onPick: () => void openWikilink(title) })
    items.push({ sep: true })
  } else if (link) {
    const href = link.getAttribute('href') ?? ''
    if (/^(https?:|mailto:)/i.test(href)) {
      items.push({ label: '编辑链接', onPick: () => void runInline('link') })
      items.push({ label: '打开链接', onPick: () => void openUrl(href) })
      items.push({ sep: true })
    }
  }
  if (hasEditorSelection()) {
    for (const c of INLINE_ITEMS) {
      items.push({
        label: c.label,
        hint: c.accel ? shortcutLabel(c.accel) : undefined,
        onPick: () => void runInline(c.cmd),
      })
    }
    items.push({ sep: true })
  }
  for (const c of BLOCK_COMMANDS) {
    items.push({
      label: c.label,
      hint: c.accel ? shortcutLabel(c.accel) : undefined,
      onPick: () => void runBlockCommand(c.cmd),
    })
  }
  items.push({ sep: true })
  items.push({ label: '复制', onPick: () => void copyRendered() })
  items.push({
    label: '复制为 Markdown',
    hint: shortcutLabel('CmdOrCtrl+Shift+C'),
    onPick: () => void copyMarkdown(),
  })
  items.push({ label: '撤销', onPick: () => void doUndo() })
  items.push({ label: '重做', onPick: () => void doRedo() })
  items.push({ label: '查找', onPick: () => void openSearch() })
  items.push({ label: '保存', onPick: () => void doSave() })
  ctxMenu.setItems(items)
  ctxMenu.show(x, y)
}

// --- M5 图片：粘贴 / 拖入 -----------------------------------------------

/**
 * 相对路径的图片按文档所在目录去读。
 * 字节由 Rust 返回，并且必须落在这个目录里。不用 asset 协议：它的范围放开后收不回来。
 */
/** 远程图原样留着。单字母加冒号（`C:`）是盘符，不是 scheme。 */
function remoteImage(src: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(src) || src.startsWith('//')
}

function assetImage(src: string): boolean {
  return /^asset:/i.test(src) || /^https?:\/\/asset\.localhost\b/i.test(src)
}

/**
 * 图片字节缓存（按 标签 + 文档路径 + 图片路径）。
 *
 * 块每次重新挂载都会走 `resolveLocalImages`：不缓存的话，同一张图要被 Rust 读一次、
 * 再序列化成 JSON 数组传过来、再编一次 blob（2 MB 的图 ≈ 7 MB JSON 文本，解析就要几十毫秒）。
 * 缓存后每张图只付一次，块重挂载直接复用字节。
 *
 * 键里带**文档路径**：同一个标签可以换文档（`openDoc(path, false)` 复用当前标签），
 * 只按「标签 + 图片路径」键的话，另一篇文档里同名相对路径的图片会串过来。
 *
 * 缓存的是**字节**不是 blob URL：块卸载时 `virtual.ts` 会 revoke 掉那个 URL，
 * 缓存 URL 的话重新挂载就会拿到一个已失效的地址（图片变裂图）。
 */
const imgBytes = new Map<string, Uint8Array<ArrayBuffer>>()

async function openWikilink(title: string): Promise<void> {
  const q = title.trim()
  if (!q) return
  if (!settings.notes_root) {
    renderStats('还没有笔记库。选择一个文件夹后，才能打开双链。')
    return
  }
  const notes = await ensureWikiNotes()
  const lower = q.toLowerCase()
  const hit =
    notes.find((n) => n.title.toLowerCase() === lower) ||
    notes.find((n) => (n.path.split(/[\\/]/).pop() || '').replace(/\.md$/i, '').toLowerCase() === lower) ||
    notes.find((n) => n.title.toLowerCase().includes(lower))
  if (!hit?.path) {
    renderStats(`未找到笔记「${q}」`)
    return
  }
  await openDoc(hit.path, true)
}

async function resolveLocalImages(el: HTMLElement, index?: number): Promise<void> {
  const imgs = el.querySelectorAll<HTMLImageElement>('img[src]')
  if (imgs.length === 0) return
  const tab = tid()
  const docPath = cur()?.path ?? ''
  for (const img of imgs) {
    img.removeAttribute('srcset')
    const src = img.getAttribute('src') ?? ''
    if (!src) continue
    img.dataset.rel = src
    if (assetImage(src)) {
      markImageFail(img)
      continue
    }
    if (remoteImage(src)) {
      img.addEventListener('error', () => markImageFail(img), { once: true })
      continue
    }
    img.removeAttribute('src')
    if (tab !== curId || !img.isConnected) continue
    try {
      const key = `${tab}\u0000${docPath}\u0000${src}`
      let bytes = imgBytes.get(key)
      if (!bytes) {
        const raw = await invoke<ArrayBuffer | number[]>('read_doc_image', { tab, src })
        // Rust 回的是原始字节 → ArrayBuffer；数字数组是旧路径的兜底（慢但能用）。
        // 两种都不是 → 直接报错，别悄悄画一张空图。
        if (!(raw instanceof ArrayBuffer) && !Array.isArray(raw)) {
          throw new Error(`图片没有拿到字节：${typeof raw}`)
        }
        bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw)
        imgBytes.set(key, bytes)
      }
      if (tab !== curId || !img.isConnected) continue
      const url = URL.createObjectURL(new Blob([bytes]))
      img.dataset.blob = url
      img.src = url
      if (index !== undefined) {
        img.addEventListener('load', () => v.remeasure(index), { once: true })
      }
    } catch (e) {
      markImageFail(img)
      console.warn('读取本地图片失败', src, e)
    }
  }
}

/** 关掉标签时回收它读过的图片字节（内存里那份）。 */
function dropImgBytes(tab: string): void {
  for (const k of imgBytes.keys()) {
    if (!k.startsWith(`${tab}\u0000`)) continue
    imgBytes.delete(k)
  }
}

/** 等一批图片加载完（不等的话导出的 PNG 里是空白）。 */
async function waitImages(el: HTMLElement, timeout = 3000): Promise<void> {
  await Promise.all(
    [...el.querySelectorAll('img')].map(
      (im) =>
        im.complete
          ? null
          : new Promise((r) => {
              im.addEventListener('load', () => r(null), { once: true })
              im.addEventListener('error', () => r(null), { once: true })
              setTimeout(() => r(null), timeout)
            }),
    ),
  )
}

/** 粘贴：图片仍存盘；网页 / Word 的 HTML 转成 Markdown 再插入。 */
document.addEventListener('paste', (e) => {
  if (focusInForeignField()) return
  const data = e.clipboardData
  if (!data) return
  const items = data.items
  if (items) {
    for (const it of items) {
      if (!it.type.startsWith('image/')) continue
      const f = it.getAsFile()
      if (!f) continue
      e.preventDefault()
      void insertImage(f)
      return
    }
  }
  const html = data.getData('text/html')
  if (!html) {
    if (spanSel) {
      e.preventDefault()
      void replaceSpan(data.getData('text/plain'))
    }
    return
  }
  e.preventDefault()
  const plain = data.getData('text/plain')
  void insertClipboard(html, plain)
})

/** 拖进来的图片文件 → 存盘 → 插入 markdown。 */
document.addEventListener('drop', (e) => {
  const files = e.dataTransfer?.files
  if (!files || files.length === 0) return
  const img = [...files].find((f) => f.type.startsWith('image/'))
  if (!img) return
  e.preventDefault()
  void insertImage(img)
})

/** 存图片 + 在光标处插入 `![name](rel)`。 */
async function insertImage(file: File) {
  try {
    const buf = new Uint8Array(await file.arrayBuffer())
    const ext = (file.name.split('.').pop() || 'png').toLowerCase()
    const alt = file.name.replace(/\.[^.]+$/, '')
    // 配了 S3 且允许自动上传 → 传上去，markdown 里写公开 URL；
    // 否则存到文档旁边，写相对路径。
    if (settings.s3.endpoint && prefs.autoUpload) {
      const url = await uploadQueue().enqueue(file.name, buf, file.type || 'image/png')
      await insertAtCaret(`![${alt}](${url})`)
      renderStats(`图片已上传 · ${url}`)
      return
    }
    const saved = await invoke<SavedImage>('save_image', {
      tab: tid(),
      bytes: buf,
      ext,
      folder: settings.image_folder || '',
    })
    await insertAtCaret(`![${alt}](${saved.rel_path})`)
    renderStats(`图片已保存 · ${saved.abs_path}`)
  } catch (e) {
    reportFailure(`图片插入失败：${String(e).replace(/^Error:\s*/, '')}`, {
      label: '重新选择',
      run: () => pickImage(),
    })
  }
}

/** 上传队列（配置变了就换一个，保证串行上传的是同一批）。 */
let uploadQ: UploadQueue | null = null
let uploadQCfg = ''
function uploadQueue(): UploadQueue {
  const key = JSON.stringify(settings.s3)
  if (!uploadQ || uploadQCfg !== key) {
    uploadQ = new UploadQueue(settings.s3, (tasks) => uploadPanel.setTasks(tasks))
    uploadQCfg = key
  }
  return uploadQ
}

/** 在光标处插入一段文本（走同一条 edit 路径）。 */
async function insertAtCaret(text: string) {
  const tab = tid()
  const block = activeBlock
  const whole = wholeDoc
  const caret = caretRaw
  lastEdit = enqueueTabEdit(tab, async () => {
    const t = tabs.find((x) => x.id === tab)
    if (block < 0 || whole) {
      const base = t?.fullRaw ?? ''
      const at = Math.max(0, Math.min(caret, base.length))
      const out = await invoke<EditOut>('edit', { tab, start: at, end: at, text })
      if (t) t.fullRaw = base.slice(0, at) + text + base.slice(at)
      applyEdit(out, false, tab)
      await syncSourceView(tab)
      return
    }
    const meta = blockMeta(tab, block)
    const raw = tab === curId && !whole ? activeRaw : t?.activeRaw ?? ''
    if (!meta) return
    const at = meta.u16_start + caret
    const out = await invoke<EditOut>('edit', {
      tab,
      start: at,
      end: at,
      text: `\n${text}\n`.replace(/\n/g, eolOf(raw)),
    })
    applyEdit(out, false, tab)
    await syncSourceView(tab)
  })
  await lastEdit
}

// --- FA.6：把 .md 文件拖进窗口 → 打开 -----------------------------------

async function listenDragDrop() {
  try {
    await getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type !== 'drop') return
      const paths = event.payload.paths ?? []
      const md = paths.filter((p) => /\.(md|markdown|mdown|mkd)$/i.test(p))
      if (md.length) {
        // 一次拖入多篇：逐篇开新标签；首篇失败时短暂重试（授权注册有微小异步）。
        void (async () => {
          for (let i = 0; i < md.length; i++) {
            const p = md[i]!
            try {
              await openPath(p)
            } catch {
              await new Promise((r) => setTimeout(r, 50))
              try {
                await openPath(p)
              } catch (e) {
                renderStats(`没打开 ${p.split(/[\\/]/).pop() || p}：${String(e)}`)
              }
            }
          }
        })()
        return
      }
      // 非 markdown 文件：明确说一声，别让人以为"没反应"。
      if (paths.length > 0) {
        renderStats(`只支持打开 Markdown 文件（拖进来的是 ${paths[0]}）`)
      }
    })
  } catch (e) {
    renderStats(`拖放监听没装上：${String(e)}`)
  }
}

// --- 热启动（应用已运行时再双击 .md）------------------------------------

async function listenOpenRequests() {
  const { listen } = await import('@tauri-apps/api/event')
  await listen<string>('open-request', (event) => {
    // 队列里可能有同一批多选的其它文件；取走全部按序打开，不只处理事件里的第一个。
    void (async () => {
      try {
        const queued = await invoke<string[]>('take_pending_paths')
        await openManyPaths(queued.length ? queued : [event.payload])
      } catch {
        await openManyPaths([event.payload])
      }
    })()
  })
  // macOS 的 Opened 事件可能早于前端监听注册；补取一次启动队列，
  // 否则冷启动用“打开方式”仍然没有反应。
  const pending = await invoke<string[]>('take_pending_paths')
  for (const path of pending) void openPath(path)
}

async function listenClose() {
  const { listen } = await import('@tauri-apps/api/event')
  await listen('close-requested', () => {
    void onCloseRequested()
  })
  // 告诉 Rust"关闭前确认"这套已经能接了 —— 在这之前，Rust 直接放行窗口关闭
  // （前端没起来时拦下来也没人处理，用户点 X 会毫无反应）。
  await invoke('set_close_ready')
}

/** 设为默认打开程序（只能引导，不能静默抢——见计划 17.3）。 */
async function setDefaultApp() {
  const os = await invoke<string>('app_platform')
  if (os === 'windows') {
    try {
      // Win11 支持深链到本应用的条目；Win10 会忽略查询串，打开通用页面。
      await openUrl('ms-settings:defaultapps?registeredAppUser=墨')
    } catch (e) {
      renderStats(`打不开系统设置页：${String(e)}`)
    }
    return
  }
  renderStats(
    os === 'macos'
      ? 'macOS：在 Finder 里选中 .md → ⌘I →「打开方式」→「更改全部…」'
      : 'Linux：在系统「默认应用」里把「墨」设为 Markdown 的打开方式',
  )
}

// --- 自检与验收工具（M1/M2/M3 的 ?selftest / ?verify）-------------------

/** 跳动数值 + 上下文（诊断用）。 */
function driftText(): string {
  const d = v.driftDetail()
  return `${v.driftPx().toFixed(1)} px${d ? '（' + d + '）' : ''}`
}

/**
 * "滚动中输入"基准：滚到新位置 → 激活刚挂载的块 → 输入一个字符 → 测延迟。
 */
async function benchScrollType(steps: number): Promise<number[]> {
  const lat: number[] = []
  for (let i = 0; i < steps; i++) {
    await v.scrollTo(scroller.scrollTop + 4000)
    const idx = v.viewportBlock()
    if (!v.nodeAt(idx)) continue
    const src = await sourceOf(idx)
    if (src === null) continue
    await activateBlock(idx, src, 0)
    const ta = proxy.ta
    const pos = ta.selectionStart ?? 0
    ta.value = activeNorm.slice(0, pos) + 'x' + activeNorm.slice(pos)
    ta.setSelectionRange(pos + 1, pos + 1)
    const t0 = performance.now()
    ta.dispatchEvent(new InputEvent('input', { bubbles: true }))
    await lastEdit
    lat.push(performance.now() - t0)
  }
  return lat
}

function median(a: number[]): number {
  if (a.length === 0) return 0
  const s = [...a].sort((x, y) => x - y)
  return s[Math.floor(s.length / 2)]
}

function p95(a: number[]): number {
  if (a.length === 0) return 0
  const s = [...a].sort((x, y) => x - y)
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
}

/** 模块级自检（数学 / 图表 / 导出 / S3 上传）。逐个跑，避免互相干扰 DOM。 */
async function runModuleSelfTests(): Promise<string> {
  const parts: string[] = []
  for (const t of [runMathSelfTest, runDiagramSelfTest, runExportSelfTest, runS3SelfTest]) {
    try {
      parts.push(await t())
    } catch (e) {
      parts.push(`FAIL 自检抛异常：${String(e)}`)
    }
  }
  // 真实文档的 PNG 导出（整篇，不落盘）
  try {
    const bytes = await exportDocumentPng()
    parts.push(
      `${bytes.length > 1000 ? 'PASS' : 'FAIL'} 整篇 PNG 导出（${bytes.length} 字节）`,
    )
  } catch (e) {
    parts.push(`FAIL 整篇 PNG 导出失败：${String(e)}`)
  }
  return parts.join('｜')
}

// --- 自检（M2 验收）------------------------------------------------------

async function runSelfTest(): Promise<string> {
  collectAllLat = true
  const results: { name: string; ok: boolean; detail: string }[] = []
  const assert = (name: string, ok: boolean, detail = '') =>
    results.push({ name, ok, detail })

  // 自检要编辑**顶部**的块；前面的滚动基准可能把视口推到几万像素深处，
  // 不先滚回顶部，顶部那块根本没挂载（实测踩过）。
  await v.scrollTo(0)

  // 找一块有内容的块来测。
  let target = 0
  for (let i = 0; i < 50; i++) {
    const m = v.metaAt(i)
    if (m && m.chars > 8) {
      target = i
      break
    }
  }
  const src = await invoke<string | null>('get_block_source', { tab: tid(), index: target })
  if (src === null) return '自检失败：取不到块源码'
  const blk = v.nodeAt(target)
  if (!blk) return '自检失败：块没挂载'
  activeBlock = target
  activeRaw = src
  activeNorm = normalizeSource(src)
  paintBaseRaw = src
  caretRaw = 0
  clearImeOverlay(false)
  deferredPatch = null
  proxy.setValue(activeNorm, 0)
  drawCaret()

  // --- T1 组字期间外部 commit 不回写 value ---
  const ta = proxy.ta
  ta.focus()
  // 先真的进入组字态，否则 writeBack 本来就允许写（判据就错了）。
  ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  proxy.ime.writeBack('SHOULD-NOT-APPLY')
  const vAfterWrite = ta.value
  ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }))
  assert(
    'T1 组字期间外部回写不改变 textarea.value',
    vAfterWrite === activeNorm,
    `value=${JSON.stringify(vAfterWrite.slice(0, 12))}`,
  )

  // --- T2 组字期间 Enter 被拦截（靠 this.composing，须先 compositionstart）---
  ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  const kd2 = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  Object.defineProperty(kd2, 'isComposing', { value: true })
  ta.dispatchEvent(kd2)
  assert('T2 组字期间 Enter 被拦截', kd2.defaultPrevented)
  ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }))
  await Promise.resolve()

  // --- T3 裸 keyCode 229 / 假 isComposing 不拦 ---
  const kd3 = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  Object.defineProperty(kd3, 'keyCode', { value: 229 })
  Object.defineProperty(kd3, 'isComposing', { value: true })
  ta.dispatchEvent(kd3)
  assert('T3 无 composition 会话时不拦截 Enter（即使 isComposing/229）', !kd3.defaultPrevented)

  // --- T4 非组字状态 Enter 不被拦截 ---
  const kd4 = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  ta.dispatchEvent(kd4)
  assert('T4 非组字状态 Enter 不被拦截', !kd4.defaultPrevented)

  // --- T4c 组字态下即使 isComposing=false 也拦截（靠 this.composing）---
  ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  const kd4c = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  Object.defineProperty(kd4c, 'keyCode', { value: 229 })
  Object.defineProperty(kd4c, 'isComposing', { value: false })
  ta.dispatchEvent(kd4c)
  assert('T4c 组字态 Enter 被拦截（this.composing）', kd4c.defaultPrevented)
  ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }))
  await Promise.resolve()

  // --- T4b 组字预编辑幽灵：update 出现；value 未变时 end 后应清空（无 pending）---
  paintBaseRaw = activeRaw
  ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  ta.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: '墨' }))
  assert('T4b 组字期预编辑节点可见', !preeditEl.hidden && preeditEl.textContent === '墨')
  ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '墨' }))
  await Promise.resolve()
  await Promise.resolve()
  const t4bClear =
    !!preeditEl.hidden || (preeditEl.textContent ?? '') === '' || !imeHasOverlay()
  assert('T4b 组字结束且 value 未变时预编辑清空', t4bClear)

  // --- T5 代理 textarea 定位到渲染层 caret（偏差 < 1 px）---
  caretRaw = Math.min(2, activeRaw.length)
  proxy.setValue(activeNorm, rawToNorm(activeRaw, caretRaw))
  drawCaret()
  assert(
    'T5 代理 textarea 已定位到渲染层 caret（偏差 < 1 px）',
    caretDev.dx < 1 && caretDev.dy < 1,
    `dx=${caretDev.dx.toFixed(2)} dy=${caretDev.dy.toFixed(2)}`,
  )

  // --- T6 文末 Enter：ZWSP 占住新段；下一键盖掉；Shift+Enter 硬换行不拆段 ---
  // 在临时标签上跑，结束即关，不改用户当前文档。
  {
    const homeId = tid()
    const seed = 'hi'
    await newDoc()
    const tab = tid()
    beginEmptyEdit()
    const wipe = await invoke<EditOut>('edit', { tab, start: 0, end: 0, text: seed })
    applyEdit(wipe, false, tab)
    await v.whenSettled()
    const src0 = await invoke<string | null>('get_block_source', { tab, index: 0 })
    if (src0 !== null) await activateBlock(0, src0, src0.length)
    const blocksBeforeEnter = v.metaCount()
    const entered = handleEnter(false)
    await lastEdit
    await v.whenSettled()
    const afterEnter = await invoke<string>('get_document_text', { tab })
    const blocksAfterEnter = v.metaCount()
    assert(
      'T6a 文末 Enter 产生新段（ZWSP 占位）',
      entered &&
        blocksAfterEnter === blocksBeforeEnter + 1 &&
        afterEnter.endsWith('\u200b') &&
        afterEnter.includes('\n\n'),
      `entered=${entered} blocks ${blocksBeforeEnter}→${blocksAfterEnter} text=${JSON.stringify(afterEnter.slice(-8))}`,
    )
    if (activeNorm === '\u200b' || proxy.ta.value === '\u200b') {
      proxy.setValue('x', 1)
      const t0 = performance.now()
      lastEdit = enqueueTabEdit(tab, () => commitInput(tab, activeBlock, wholeDoc, 'x', t0))
      await lastEdit
    }
    const afterType = await invoke<string>('get_document_text', { tab })
    assert(
      'T6b 下一键盖掉 ZWSP',
      !afterType.includes('\u200b') && afterType.includes('x'),
      `text=${JSON.stringify(afterType)}`,
    )
    const srcHard = await invoke<string | null>('get_block_source', { tab, index: activeBlock })
    if (srcHard !== null) await activateBlock(activeBlock, srcHard, srcHard.length)
    const blocksBeforeHard = v.metaCount()
    const hard = handleEnter(true)
    await lastEdit
    await v.whenSettled()
    const afterHard = await invoke<string>('get_document_text', { tab })
    assert(
      'T6c Shift+Enter 硬换行不拆段',
      hard && v.metaCount() === blocksBeforeHard && afterHard.includes('\\\n'),
      `hard=${hard} blocks ${blocksBeforeHard}→${v.metaCount()} text=${JSON.stringify(afterHard.slice(-12))}`,
    )
    // T6d：光标在尾随空格前 Enter → 仍要新段（空白留在旧段）。
    {
      const spaced = 'hello   '
      const fullNow = await invoke<string>('get_document_text', { tab })
      const reset = await invoke<EditOut>('edit', {
        tab,
        start: 0,
        end: fullNow.length,
        text: spaced,
      })
      applyEdit(reset, false, tab)
      await v.whenSettled()
      const srcSp = await invoke<string | null>('get_block_source', { tab, index: 0 })
      if (srcSp !== null) await activateBlock(0, srcSp, 5) // 在 'o' 后、空格前
      // 代理框选区与 caret 对齐到 5。
      proxy.setValue(spaced, 5)
      const beforeSp = v.metaCount()
      const enteredSp = handleEnter(false)
      await lastEdit
      await v.whenSettled()
      const afterSp = await invoke<string>('get_document_text', { tab })
      assert(
        'T6d 尾随空格前 Enter 仍出新段',
        enteredSp &&
          v.metaCount() === beforeSp + 1 &&
          afterSp.endsWith('\u200b') &&
          afterSp.startsWith('hello   '),
        `entered=${enteredSp} blocks ${beforeSp}→${v.metaCount()} text=${JSON.stringify(afterSp)}`,
      )
    }
    // 丢弃临时标签（不走询问保存）。
    const tmp = tabs.find((x) => x.id === tab)
    if (tmp) {
      tmp.dirty = false
      await invoke('close_document', { tab })
      dropImgBytes(tab)
      const i = tabs.indexOf(tmp)
      if (i >= 0) tabs.splice(i, 1)
    }
    if (curId === tab) curId = ''
    if (tabs.some((x) => x.id === homeId)) await gotoTab(homeId)
    else if (tabs[0]) await gotoTab(tabs[0].id)
    renderTabBar()
    await v.whenSettled()
    const restored = await invoke<string | null>('get_block_source', { tab: tid(), index: target })
    if (restored !== null && v.nodeAt(target)) {
      await activateBlock(target, restored, 0)
    }
  }

  // --- M3.3 光标落在 markdown 标记上的规则（定死 + 断言）---
  // 规则 1：落在标记内部（`**`、`# ` 等）的源码偏移 → 吸附到该标记**所属元素的起始**渲染位置。
  const host = document.createElement('div')
  host.innerHTML = '<strong data-src="0:6">粗体</strong>'
  const pMark = sourceToDom(host, '**粗体**', 0)
  assert(
    'M3.3 标记内的偏移吸附到所属元素的起始',
    pMark !== null && pMark.off === 0,
    `off=${pMark?.off}`,
  )
  // 半开区间：端点 e 仍可映射到元素末尾（测光标），但所见即所得展开必须视为已离开。
  assert(
    'M3.3 data-src 端点仍能 deepest 到行内元素（caret 用）',
    deepestSrcEl(host, 6)?.tagName === 'STRONG',
  )
  // WebKit 字形盒：末字偏移必须落到右缘，不能叠在末字上。
  {
    const cjk = document.createElement('div')
    cjk.style.cssText = 'position:fixed;left:-9999px;top:0;font:16px/24px sans-serif'
    cjk.textContent = '哇的哇大哇'
    document.body.appendChild(cjk)
    const text = cjk.firstChild as Text
    const end = text.data.length
    const fakePos = { node: text, off: end }
    const range = document.createRange()
    range.setStart(fakePos.node, fakePos.off)
    range.collapse(true)
    const rawBox = range.getBoundingClientRect()
    const fixed = caretRect(cjk, text.data, end)
    document.body.removeChild(cjk)
    assert('M3.3b 中文末字光标有矩形', !!fixed && fixed.height > 0)
    if (rawBox.width > 0.5 && fixed) {
      assert(
        'M3.3b 中文末字光标在右缘而非叠字',
        Math.abs(fixed.left - rawBox.right) < 1 || fixed.left >= rawBox.left + rawBox.width - 1,
        `fixed.left=${fixed.left.toFixed(2)} raw=[${rawBox.left.toFixed(2)},${rawBox.right.toFixed(2)}]`,
      )
    }
  }
  // 规则 2：块里没有可渲染文本（如 `---`）→ 整块没有 caret 位置。
  const host2 = document.createElement('div')
  host2.innerHTML = '<hr data-src="0:3">'
  assert('M3.3 无可渲染文本的块没有 caret 位置', sourceToDom(host2, '---', 0) === null)

  // --- D9 合成文本（脚注编号）映射到标记起点 ---
  // 脚注编号 "1" 在源码里没有对应字符 → 对不上时必须整段指到标记起点，
  // 否则点编号后光标落错位置、后续编辑改错地方（实测 23 处不一致）。
  // 夹具要跟 comrak 的真实输出一致（含 data-src，否则 sourceToDom 找不到区间）。
  const host3 = document.createElement('div')
  host3.innerHTML =
    '<sup data-src="0:4" class="footnote-ref"><a href="#fn-a" id="fnref-a" data-footnote-ref>1</a></sup>'
  const pSyn = sourceToDom(host3, '[^a]', 0)
  assert(
    'D9 合成文本（脚注编号）映射到标记起点',
    pSyn !== null && pSyn.off === 0,
    `off=${pSyn?.off}`,
  )

  // --- caret 往返：源码偏移 → DOM → 源码偏移 ---
  // 判据不是"完全相等"：markdown 标记（`**`、`` `# ``）在 DOM 里根本没有位置，
  // 落在标记里的偏移只能吸附到最近的渲染位置。真正要保证的是**一致性**——
  // 往返之后再往返，DOM 位置必须不变（光标不会"漂"）。
  let checked = 0
  let inconsistent = 0
  let noPos = 0
  let exact = 0
  let maxDev = 0
  const badCases: string[] = []
  for (let bi = 0; bi < 12; bi++) {
    const m = v.metaAt(bi)
    if (!m) break
    const bsrc = await invoke<string | null>('get_block_source', { tab: tid(), index: bi })
    const bel = v.nodeAt(bi)
    if (bsrc === null || !bel) continue
    for (let o = 0; o <= bsrc.length; o++) {
      const p1 = sourceToDom(bel, bsrc, o)
      if (!p1) {
        noPos++ // 源码里的标记位置 / 无文本元素（如 ---），DOM 里本来就没位置
        continue
      }
      const back = domToSource(bel, bsrc, p1.node, p1.off)
      if (back === null) {
        noPos++
        continue
      }
      const p2 = sourceToDom(bel, bsrc, back)
      if (!p2 || p2.node !== p1.node || p2.off !== p1.off) {
        inconsistent++
        if (badCases.length < 6) {
          badCases.push(
            `块${bi} 偏移${o}→${back}: DOM ${JSON.stringify(p1.node.data.slice(0, 10))}@${p1.off} vs ${p2 ? JSON.stringify(p2.node.data.slice(0, 10)) + '@' + p2.off : 'null'}`,
          )
        }
        continue
      }
      checked++
      if (back === o) exact++
      const dev = Math.abs(back - o)
      if (dev > maxDev) maxDev = dev
    }
  }
  assert(
    'caret 往返映射一致（往返后位置不变）',
    inconsistent === 0 && checked > 0,
    `检查 ${checked} 个偏移，不一致 ${inconsistent} 处，完全相等 ${exact} 处，最大偏差 ${maxDev}，无 DOM 位置 ${noPos} 处（markdown 标记位置 / 无文本元素）${badCases.length ? '｜' + badCases.join('；') : ''}`,
  )

  // --- T6/T7 连续输入 20 次：源码/光标一致 + 每一步都回读 Rust 校验 ---
  const beforeEdits = activeNorm
  let mismatch = ''
  for (let i = 0; i < 20; i++) {
    const pos = proxy.ta.selectionStart ?? 0
    const want = activeNorm.slice(0, pos) + 'x' + activeNorm.slice(pos)
    ta.value = want
    ta.setSelectionRange(pos + 1, pos + 1)
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }))
    ta.dispatchEvent(new InputEvent('input', { bubbles: true }))
    await lastEdit
    // 回读 Rust：块源码必须**正好**是用户输入的值。
    // 这一步是独立校验——前端自说自话时（都从 Rust 取状态）发现不了偏移过期。
    const rs = await invoke<string | null>('get_block_source', { tab: tid(), index: activeBlock })
    if (normalizeSource(rs ?? '') !== want) {
      mismatch = `第 ${i + 1} 步：Rust=${JSON.stringify((rs ?? '').slice(0, 16))} 期望=${JSON.stringify(want.slice(0, 16))}`
      break
    }
  }
  assert(
    'T6 输入后源码与光标一致',
    mismatch === '' &&
      activeNorm === ta.value &&
      caretRaw === normToRaw(activeRaw, proxy.ta.selectionStart ?? -1),
    mismatch || `source=${JSON.stringify(activeNorm.slice(0, 12))} caret=${caretRaw}`,
  )
  const med = median(latencies)
  const p95v = p95(latencies)
  // 判据用**中位数**：n=20 时 P95 就是"次大值"，单个离群点就顶穿。
  // 离群点已定位为**渲染进程的绘制积压**，不是编辑路径变慢——
  // 分段计时实测：那一帧 invoke 往返 53 ms，但 applyEdit 只占 1 ms，
  // Rust 侧的计算可以忽略（5 次连跑里只有 1 次出现，且 P95 其余时候是 3.7–4.5 ms）。
  // 中位数才是"打字跟不跟手"的判据；P95 与全部样本写进明细，尾部退化也看得见。
  assert(
    'T7 按键→上屏中位 < 16 ms',
    med < 16,
    `中位 ${med.toFixed(1)} ms / P95 ${p95v.toFixed(1)} ms（n=${latencies.length}）｜样本 ${latencies.map((x) => x.toFixed(0)).join(',')}`,
  )

  // --- T8 撤销/重做：20 步全部撤销后源码还原，再全部重做 ---
  for (let i = 0; i < 20; i++) {
    const out = await invoke<EditOut | null>('undo', { tab: tid() })
    if (out) applyEdit(out)
  }
  assert('T8 撤销 20 步后源码还原', activeNorm === beforeEdits, `now=${JSON.stringify(activeNorm.slice(0, 12))} was=${JSON.stringify(beforeEdits.slice(0, 12))}`)
  const afterUndo = activeNorm
  for (let i = 0; i < 20; i++) {
    const out = await invoke<EditOut | null>('redo', { tab: tid() })
    if (out) applyEdit(out)
  }
  assert('T8 重做 20 步后源码还原', activeNorm !== afterUndo, `now=${JSON.stringify(activeNorm.slice(0, 12))}`)

  // --- 段落命令：纯函数的改写结果（锁定前缀规则）---
  const cmdCases: [BlockCommand, string[], string][] = [
    ['h1', ['正文'], '# 正文'],
    ['h3', ['正文'], '### 正文'],
    ['p', ['# 标题'], '标题'],
    ['quote', ['正文'], '> 正文'],
    ['ul', ['正文'], '- 正文'],
    ['ol', ['正文'], '1. 正文'],
    ['task', ['正文'], '- [ ] 正文'],
    ['code', ['正文'], '```\n正文\n```'],
    ['math', ['正文'], '$$\n正文\n$$'],
    ['callout', ['正文'], '> [!NOTE]\n> 正文'],
    ['p', ['> 引用'], '引用'],
  ]
  const cmdBad = cmdCases
    .filter(([cmd, lines, want]) => rewrite(cmd, lines) !== want)
    .map(([cmd, lines, want]) => `${cmd}(${JSON.stringify(lines)}) → ${JSON.stringify(rewrite(cmd, lines))}，期望 ${JSON.stringify(want)}`)
  assert(
    '段落命令改写结果正确',
    cmdBad.length === 0,
    cmdBad.join('；') || `${cmdCases.length} 个用例`,
  )

  // --- 列表块里命令只作用在光标所在的那一项 ---
  const listSrc = '- 第一项\n- 第二项\n  续行\n- 第三项\n'
  const t2 = findTarget(listSrc, listSrc.indexOf('第二项'), true)
  const t3 = findTarget(listSrc, listSrc.indexOf('第三项'), true)
  assert(
    '列表命令只改光标所在项',
    t2 !== null && t3 !== null && t2.lines.length === 2 && t3.lines.length === 1,
    `第二项=${JSON.stringify(t2?.lines)} 第三项=${JSON.stringify(t3?.lines)}`,
  )

  // --- 自动保存：定时器跟着设置走（0 = 关）---
  const savedSecs = settings.autosave_secs
  settings.autosave_secs = 1
  applyAutosave()
  const armed = autosaveTimer !== 0
  settings.autosave_secs = 0
  applyAutosave()
  const disarmed = autosaveTimer === 0
  settings.autosave_secs = savedSecs
  applyAutosave()
  assert(
    '自动保存定时器随设置开关',
    armed && disarmed,
    `开=${armed} 关=${disarmed} 原设置=${savedSecs}`,
  )

  // --- M9.1 查找替换：搜到 → 替换 → 撤销还原 ---
  // 用当前块的前 4 个字符当"查找词"→ 不依赖文档内容，任何文档都能测。
  const probe = activeRaw.slice(0, 4)
  let replaceOk = false
  let replaceDetail = '没找到可替换的命中'
  if (probe.length >= 2) {
    const hits = await invoke<SearchHit[]>('search_document', { tab: tid(), query: probe, limit: 10 })
    const h = hits.find((x) => x.u16_end > x.u16_start)
    if (h) {
      const out = await invoke<EditOut>('edit', {
        tab: tid(),
        start: h.u16_start,
        end: h.u16_end,
        text: 'ZZ',
      })
      applyEdit(out)
      const mid = await invoke<string>('get_document_text', { tab: tid() })
      const undone = await invoke<EditOut | null>('undo', { tab: tid() })
      if (undone) applyEdit(undone)
      const back = await invoke<string>('get_document_text', { tab: tid() })
      replaceOk = mid.includes('ZZ') && !back.includes('ZZ')
      replaceDetail = `查找词=${JSON.stringify(probe)} 命中 ${hits.length} 处｜替换后含 ZZ=${mid.includes('ZZ')}｜撤销后含 ZZ=${back.includes('ZZ')}`
    }
  }
  assert('查找替换：替换生效且可撤销', replaceOk, replaceDetail)

  // --- 滚动定位：目标块必须还在 DOM 里 ---
  // 曾经滚过去正好把目标块顶出挂载窗口（对齐到滚动容器顶边 → 目标块藏到顶栏底下
  // → 被判定成"在视口上方"而卸载），查找跳转到命中因此跳不过去。
  const jumpIdx = Math.min(2, v.metaCount() - 1)
  await v.scrollToBlock(jumpIdx)
  await v.whenSettled()
  const jumpEl = v.nodeAt(jumpIdx)
  const jumpTop = jumpEl ? jumpEl.getBoundingClientRect().top : null
  assert(
    '滚动定位后目标块仍在视口里',
    jumpEl !== undefined && jumpTop !== null && jumpTop >= 0 && jumpTop < scroller.clientHeight,
    `块 ${jumpIdx} 挂载=${jumpEl !== undefined} top=${jumpTop === null ? 'null' : jumpTop.toFixed(1)}`,
  )
  await v.scrollTo(0)

  const pass = results.filter((r) => r.ok).length
  const detail = results
    .map((r) => `${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' — ' + r.detail : ''}`)
    .join('；')
  return (
    `自检 ${pass}/${results.length} 通过` +
    `｜按键→上屏 中位 ${median(latencies).toFixed(1)} ms / P95 ${p95(latencies).toFixed(1)} ms` +
    `｜caret 偏差 ${caretDev.dx.toFixed(2)}/${caretDev.dy.toFixed(2)} px` +
    `｜${detail}`
  )
}

void main()
