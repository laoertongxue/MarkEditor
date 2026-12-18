/**
 * M6.3 导出：HTML / PDF / PNG。
 *
 * - HTML：前端渲染台生成自包含 HTML（内联 CSS/字体、本地图 data URL、KaTeX/Mermaid 已渲染）→ Rust 存盘；
 *   未传渲染 HTML 的旧调用回退 Rust 简化导出。
 * - PDF：把那段 HTML 放进隐藏 iframe，调 `print()` → 用户选"Microsoft Print to PDF"。
 *   （浏览器不提供"直接存 PDF"的 API，Typora 也是走系统打印。）
 * - PNG：html2canvas 把**渲染视图**画到 canvas 上 → toBlob → 落盘。
 */

import html2canvas from 'html2canvas'
import { PNG_PAGE_PX, blockTooTall, groupHeights } from './png-pages'

/** 当前阅读排版的版心宽（根内联 `--md-col-w`，读不到时用样式表默认 744）。 */
export function currentColWidth(): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--md-col-w').trim()
  const n = parseFloat(raw)
  return Number.isFinite(n) && n > 0 ? n : 744
}

/**
 * 在隐藏 iframe 里打印一段 HTML。
 *
 * `doPrint` 可注入（自检用假的）——真的打印会弹系统打印框，
 * 自检里弹框会把测试卡住。
 */
export function printHtml(
  html: string,
  doPrint: (w: Window) => void = (w) => w.print(),
): void {
  const iframe = document.createElement('iframe')
  iframe.style.position = 'fixed'
  iframe.style.right = '0'
  iframe.style.bottom = '0'
  iframe.style.width = '0'
  iframe.style.height = '0'
  iframe.style.border = '0'
  document.body.appendChild(iframe)
  // **onload 必须先挂上再写内容**：document.write/close 触发的 load 事件
  // 可能在我们挂 handler 之前就派发了 → 打印永远不弹（自检抓到过这个）。
  iframe.onload = () => {
    try {
      iframe.contentWindow?.focus()
      if (iframe.contentWindow) doPrint(iframe.contentWindow)
    } catch {
      /* 浏览器拒绝打印：忽略（调用方会看到"打印失败"提示） */
    }
    setTimeout(() => iframe.remove(), 1000)
  }
  const doc = iframe.contentDocument
  if (!doc) return
  doc.open()
  doc.write(html)
  doc.close()
}

/**
 * 造一个"导出台"：把要导出的 HTML 摆成**普通流**的元素。
 *
 * 为什么要台子：虚拟滚动的块是**绝对定位**的（`style.top` = 虚拟偏移），
 * 容器 `#content` 自身高度为 0 → 直接对它截图得到的是**空画布**（实测 toBlob 返回 null）。
 * 而且 html2canvas 对自定义滚动容器不可靠。台子放在 `#content` 里（样式照常生效），
 * 块改成普通流 → 画出来是完整的一篇。
 */
export function makeExportStage(htmls: string[]): HTMLElement {
  const stage = document.createElement('div')
  stage.className = 'md-export-stage'
  // 与编辑器同版心：外层 colW+32，`.blk` 左右 padding 16 → 正文宽 colW（默认 744，不再固定 664）。
  stage.style.cssText =
    `position:absolute;left:-30000px;top:0;width:${currentColWidth() + 32}px;background:#fff;color:#1f2328;padding:32px 0;`
  htmls.forEach((h, i) => {
    const d = document.createElement('div')
    d.className = 'blk'
    // 与编辑器块同步 data-index：首块 40px H1 等规则在导出舞台同样命中。
    d.dataset.index = String(i)
    d.innerHTML = h
    stage.appendChild(d)
  })
  return stage
}

/**
 * 超长文档按块高分页。单块超过画布上限时说明太长，请改用 PDF。
 * 只在导出时调用。
 */
export async function elementToPngPages(stage: HTMLElement): Promise<Uint8Array[]> {
  const blocks = [...stage.querySelectorAll<HTMLElement>(':scope > .blk')]
  const heights = blocks.map((b) => b.offsetHeight || 1)
  if (blockTooTall(heights, PNG_PAGE_PX)) {
    throw new Error('这篇太长，一张图画不下。请改用打印或 PDF。')
  }
  const groups = heights.length ? groupHeights(heights, PNG_PAGE_PX) : [[0]]
  if (groups.length <= 1) return [await elementToPng(stage)]
  const pages: Uint8Array[] = []
  for (const group of groups) {
    const page = document.createElement('div')
    page.className = 'md-export-stage'
    page.style.cssText = stage.style.cssText
    for (const i of group) {
      const node = blocks[i]
      if (node) page.appendChild(node.cloneNode(true))
    }
    ;(stage.parentElement ?? document.body).appendChild(page)
    try {
      pages.push(await elementToPng(page))
    } finally {
      page.remove()
    }
  }
  return pages
}

/** 把元素画成 PNG 字节。 */
export async function elementToPng(el: HTMLElement): Promise<Uint8Array> {
  const canvas = await html2canvas(el, {
    backgroundColor: getComputedStyle(document.body).backgroundColor || '#ffffff',
    scale: 2,
    logging: false,
  })
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('canvas 转 PNG 失败')
  return new Uint8Array(await blob.arrayBuffer())
}

/** 把元素画成 PNG 并下载（浏览器下载，不经过 Rust）。 */
export async function exportPng(el: HTMLElement, fileName: string): Promise<void> {
  const bytes = await elementToPng(el)
  // Uint8Array 的 buffer 可能是 SharedArrayBuffer → Blob 不收，这里转成普通 ArrayBuffer。
  const blob = new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'image/png' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName.endsWith('.png') ? fileName : `${fileName}.png`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}

/** 自检：html2canvas 能不能把一个元素画成 PNG（不下载）。 */
export async function runExportSelfTest(): Promise<string> {
  const out: string[] = []
  const el = document.createElement('div')
  el.style.cssText = 'width:120px;height:40px;background:#0969da;color:#fff'
  el.textContent = '导出自检'
  document.body.appendChild(el)
  try {
    const bytes = await elementToPng(el)
    const ok = bytes.length > 100 && bytes[0] === 0x89 && bytes[1] === 0x50
    out.push(`${ok ? 'PASS' : 'FAIL'} html2canvas 能画出 PNG（${bytes.length} 字节，PNG 魔数 ${ok ? '正确' : '不对'}）`)
  } catch (e) {
    out.push(`FAIL html2canvas 画 PNG 失败：${String(e)}`)
  } finally {
    el.remove()
  }
  // PDF 路径：HTML 能进打印 iframe（用假的 print，不弹系统打印框）
  let printed = 0
  printHtml('<html><body><p>PDF 自检</p></body></html>', () => {
    printed++
  })
  await new Promise((r) => setTimeout(r, 400))
  out.push(
    `${printed === 1 ? 'PASS' : 'FAIL'} 导出的 HTML 能载入打印 iframe（不弹打印框）`,
  )
  const pass = out.filter((s) => s.startsWith('PASS')).length
  return `导出自检 ${pass}/${out.length} 通过｜${out.join('；')}`
}
