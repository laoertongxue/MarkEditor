/**
 * 演示模式：按一级/二级标题切成幻灯片（最小实现）。
 */

export type PresentSlide = { title: string; body: string; block: number }

export type PresentView = {
  el: HTMLElement
  open: (slides: PresentSlide[]) => void
  close: () => void
  get visible(): boolean
}

export function createPresentView(): PresentView {
  const el = document.createElement('div')
  el.id = 'present-view'
  el.hidden = true
  el.innerHTML = `
    <div class="present-stage" tabindex="0">
      <p class="present-kicker"></p>
      <h1 class="present-title"></h1>
      <div class="present-body"></div>
    </div>
    <footer class="present-foot">
      <span class="present-idx"></span>
      <span class="present-hint">← → 翻页 · Esc / F5 退出</span>
    </footer>
  `
  document.body.appendChild(el)
  const stage = el.querySelector<HTMLElement>('.present-stage')!
  const kicker = el.querySelector<HTMLElement>('.present-kicker')!
  const title = el.querySelector<HTMLElement>('.present-title')!
  const body = el.querySelector<HTMLElement>('.present-body')!
  const idx = el.querySelector<HTMLElement>('.present-idx')!
  let slides: PresentSlide[] = []
  let i = 0

  function paint(): void {
    const s = slides[i]
    if (!s) return
    kicker.textContent = slides.length > 1 ? `第 ${i + 1} / ${slides.length} 页` : ''
    title.textContent = s.title || '（无标题）'
    body.textContent = s.body
    idx.textContent = `${i + 1} / ${slides.length}`
  }

  function move(delta: number): void {
    if (!slides.length) return
    i = Math.max(0, Math.min(slides.length - 1, i + delta))
    paint()
  }

  el.addEventListener('keydown', (e) => {
    if (el.hidden) return
    if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
      e.preventDefault()
      move(1)
    } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault()
      move(-1)
    } else if (e.key === 'Home') {
      e.preventDefault()
      i = 0
      paint()
    } else if (e.key === 'End') {
      e.preventDefault()
      i = slides.length - 1
      paint()
    }
  })

  stage.addEventListener('click', (e) => {
    const rect = stage.getBoundingClientRect()
    if (e.clientX > rect.left + rect.width * 0.55) move(1)
    else move(-1)
  })

  return {
    el,
    open(next) {
      slides = next.length
        ? next
        : [{ title: '开始书写', body: '加上一级或二级标题后，演示模式会按标题分页。', block: 0 }]
      i = 0
      el.hidden = false
      paint()
      stage.focus()
    },
    close() {
      el.hidden = true
      slides = []
    },
    get visible() {
      return !el.hidden
    },
  }
}

/** 从全文 + 大纲切幻灯片：每个 h1/h2 一页，正文取到下一标题前。 */
export function slidesFromDoc(
  text: string,
  outline: { level: number; text: string; u16_start: number; block: number }[],
): PresentSlide[] {
  const heads = outline.filter((o) => o.level <= 2)
  if (heads.length === 0) return []
  const out: PresentSlide[] = []
  for (let i = 0; i < heads.length; i++) {
    const h = heads[i]!
    const start = h.u16_start
    const end = i + 1 < heads.length ? heads[i + 1]!.u16_start : text.length
    const chunk = text.slice(start, end)
    const lines = chunk.split(/\r?\n/)
    const body = lines
      .slice(1)
      .join('\n')
      .replace(/^#+\s+/gm, '')
      .trim()
    out.push({ title: h.text, body, block: h.block })
  }
  return out
}
