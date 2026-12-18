/**
 * 导出/打印/PNG 共用的前端渲染后处理：`[[双链]]`、`==高亮==`、`[[toc]]`。
 *
 * 编辑态在 onMount 里做同样的事（`enhanceWikilinks` 直接从本模块 import，两端同一实现）；
 * 导出舞台只是克隆 HTML，不经过 onMount，所以要在生成舞台后显式跑一遍。
 */
import { foldEqIn } from './eq-fold'
import { tableColWidths } from './markup-edit'

export type ExportTocItem = { level: number; text: string }

/** 把渲染结果里的 `[[标题]]` / `[[标题|别名]]` 文本换成可读双链。跳过 code/pre/a，文本走 textContent 安全转义。 */
export function enhanceWikilinks(el: HTMLElement, src?: string): void {
  const skip = new Set(['CODE', 'PRE', 'A', 'SCRIPT', 'STYLE'])
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  let node: Node | null
  while ((node = walker.nextNode())) {
    const text = node as Text
    const parent = text.parentElement
    if (!parent || skip.has(parent.tagName)) continue
    // 跳过代码/链接/公式/图表（含 renderMath 前的 raw `[data-math-style]` 与之后的 KaTeX/SVG）：
    // 导出链路原先在 renderMath 之前跑后处理，`$a == b, c == d$` 被折成 mark 后公式丢 `==`，
    // `$[[x]]$` 被转成双链后丢方括号；编辑器顺序是 renderMath → enhanceWikilinks，导出要一致。
    // 原生行内 HTML（kbd/u/sub/sup/...）里的字面 [[x]] 也不转（用户写 HTML 示例）。
    if (parent.closest('code, pre, a, script, style, svg, .katex, .md-math, .md-math-display, .md-mermaid, [data-math-style]')) continue
    if (parent.closest('kbd, u, sub, sup, samp, var')) continue
    if (!/\[\[[^\]]+\]\]/.test(text.nodeValue ?? '')) continue
    if (src !== undefined) {
      // 源码里是 `\[\[不是双链\]\]`（转义示例）：没有未转义的 `[[` 就不该生成可点双链。
      const host = parent.closest('[data-src]')
      const raw = host?.getAttribute('data-src') ?? ''
      const k = raw.indexOf(':')
      const sl = k > 0 ? src.slice(Number(raw.slice(0, k)), Number(raw.slice(k + 1))) : src
      let hasUnescaped = false
      for (let p = sl.indexOf('[['); p >= 0; p = sl.indexOf('[[', p + 2)) {
        let bs = 0
        while (p - 1 - bs >= 0 && sl[p - 1 - bs] === '\\') bs++
        if (bs % 2 === 0) {
          hasUnescaped = true
          break
        }
      }
      if (!hasUnescaped) continue
    }
    nodes.push(text)
  }
  const re = /\[\[([^\]|#\n]+?)(?:\|([^\]]+))?\]\]/g
  for (const text of nodes) {
    const parent = text.parentNode
    // 导出舞台在 append 到文档之前就要处理后处理（离屏 iframe/HTML 字符串），不能用 isConnected 过滤。
    if (!parent) continue
    const value = text.nodeValue ?? ''
    const frag = document.createDocumentFragment()
    let last = 0
    re.lastIndex = 0
    let m: RegExpExecArray | null
    let hit = false
    while ((m = re.exec(value))) {
      const title = m[1]!.trim()
      if (!title) continue
      hit = true
      if (m.index > last) frag.appendChild(document.createTextNode(value.slice(last, m.index)))
      const a = document.createElement('a')
      a.className = 'md-wikilink'
      a.href = '#'
      a.dataset.wiki = title
      a.textContent = (m[2] || title).trim()
      a.title = `打开「${title}」`
      frag.appendChild(a)
      last = m.index + m[0].length
    }
    if (!hit) continue
    if (last < value.length) frag.appendChild(document.createTextNode(value.slice(last)))
    parent.replaceChild(frag, text)
  }
}

/**
 * 把 `[[toc]]` 块替换成静态目录 nav（HTML/打印/PNG 共用，无脚本）。
 * 不能只看 textContent：代码块/行内代码里恰好只有 `[[toc]]` 时也会匹配，整个代码块会被换成目录。
 * 有逐块源码时按源码精确判断（与编辑态 fillLiveToc 一致）；没有源码时至少排除带子元素的块。
 */
export function fillStageToc(stage: HTMLElement, items: ExportTocItem[], sources?: (string | null | undefined)[]): void {
  stage.querySelectorAll<HTMLElement>('.blk').forEach((el, k) => {
    const idx = Number(el.dataset.index)
    const src = sources?.[Number.isFinite(idx) ? idx : k]
    if (src !== undefined) {
      if (src == null || src.trim() !== '[[toc]]') return
    } else {
      if (el.children.length > 0 || (el.textContent || '').trim() !== '[[toc]]') return
    }
    const nav = document.createElement('nav')
    nav.className = 'toc-live'
    const strong = document.createElement('strong')
    strong.textContent = '目录'
    nav.appendChild(strong)
    let count = 0
    for (const o of items) {
      if (!o || (o.text || '').trim() === '目录') continue
      const p = document.createElement('p')
      p.style.paddingLeft = `${(Math.max(1, o.level) - 1) * 12}px`
      p.textContent = o.text
      nav.appendChild(p)
      count++
    }
    if (count === 0) {
      const p = document.createElement('p')
      p.textContent = '这篇还没有标题。'
      nav.appendChild(p)
    }
    el.replaceChildren(nav)
  })
}

export type FinalizeExportOptions = {
  /** 与 `.blk[data-index]` 对齐的逐块源码（用于高亮 mark 的 data-src；缺失时仍渲染 <mark>，只是不带 data-src）。 */
  sources?: (string | null | undefined)[]
  /** `outline_document` 的结果；提供时把 `[[toc]]` 替换为目录。 */
  toc?: ExportTocItem[]
}

/** 导出台里的表格也要套上编辑器拖出来的列宽（Markdown 表靠 `mo-cols` 注释，HTML 表靠 colgroup）。 */
function applyExportTableWidths(el: HTMLElement, src: string): void {
  const widths = tableColWidths(src)
  const table = el.querySelector('table')
  if (!table || !widths.length) return
  table.style.tableLayout = 'fixed'
  const cols = table.querySelectorAll('colgroup col')
  if (cols.length) {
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

/** 导出/打印/PNG 舞台的统一后处理。幂等：重复调用不会二次包 mark/anchor。 */
export function finalizeExportStage(stage: HTMLElement, opts: FinalizeExportOptions = {}): void {
  // [[toc]] 必须先替换：先跑双链会把 [[toc]] 变成 data-wiki="toc" 的锚点，目录就认不出来了。
  if (opts.toc) fillStageToc(stage, opts.toc, opts.sources)
  stage.querySelectorAll<HTMLElement>('.blk').forEach((el, k) => {
    const i = Number(el.dataset.index)
    const src = opts.sources?.[Number.isFinite(i) ? i : k] ?? null
    enhanceWikilinks(el, src ?? '')
    foldEqIn(el, src ?? '')
    if (src) applyExportTableWidths(el, src)
  })
}
