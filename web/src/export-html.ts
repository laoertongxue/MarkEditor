/**
 * 自包含 HTML 导出 / 打印 / 直出 PDF 的公共渲染 HTML 生成器。
 * 从当前页样式表提取 CSS 并把同源字体/资产与本地 blob 图片转 data URL，
 * 供真实 Chrome 测试页与主程序共用（不依赖 Tauri）。
 */

export async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(blob)
  })
}

/** 把 CSS 里同源字体/图片 url(...) 转成 data URL（KaTeX 字体随 HTML 一起走，不依赖外部文件）。 */
export async function inlineCssAssets(css: string): Promise<string> {
  const urls = new Set<string>()
  const re = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(css))) {
    const raw = (m[2] || '').trim()
    if (!raw || raw.startsWith('data:') || raw.startsWith('#') || /^https?:/i.test(raw)) continue
    urls.add(raw)
  }
  const map = new Map<string, string>()
  await Promise.all(
    [...urls].map(async (raw) => {
      try {
        const abs = new URL(raw, document.baseURI).href
        const res = await fetch(abs)
        if (!res.ok) return
        map.set(raw, await blobToDataUrl(await res.blob()))
      } catch {
        /* 单个字体/资产拿不到就保留原 url，不拖垮整篇导出 */
      }
    }),
  )
  if (!map.size) return css
  return css.replace(re, (all, _q: string, raw: string) => {
    const hit = map.get(raw.trim())
    return hit ? `url("${hit}")` : all
  })
}

let pageCssPromise: Promise<string> | null = null

/**
 * 当前根节点上内联设置的排版变量（`applyReading` 写在 `document.documentElement.style`）。
 * 独立导出文档/打印 iframe 只有样式表里的默认 `:root`，必须把这些变量重新写回去。
 * 不只收集硬编码的几项：本次实际设置的全部 `--md-*` 都保留（字号/行高/段距/字体/版心等）。
 */
export function readingVarsStyle(root: HTMLElement = document.documentElement): string {
  const out: string[] = []
  for (let i = 0; i < root.style.length; i++) {
    const name = root.style[i]
    if (!name || !name.startsWith('--md-')) continue
    const value = root.style.getPropertyValue(name).trim()
    if (value) out.push(`${name}:${value}`)
  }
  return out.join(';')
}

/** 把当前页加载的全部样式表拼成文本并内联同源资产（缓存一次，同页多次导出复用）。 */
export async function pageStyleText(): Promise<string> {
  if (!pageCssPromise) {
    const collect = (): string => {
      let out = ''
      for (const sheet of [...document.styleSheets]) {
        try {
          for (const rule of [...sheet.cssRules]) out += rule.cssText + '\n'
        } catch {
          /* 跨源样式表不可读：跳过 */
        }
      }
      return out
    }
    pageCssPromise = inlineCssAssets(collect()).catch(() => collect())
  }
  const base = await pageCssPromise
  // 每次导出时现取当前根内联排版变量（缓存样式表时不带它们，否则改设置后会导出旧值）。
  const vars = readingVarsStyle()
  return vars ? `${base}\n:root{${vars.replace(/<\//g, '<\\/')}}` : base
}

/** 导出/打印克隆体里的本地图片当前是 blob:（只在 WebView 内有效）：转成 data URL。 */
export async function inlineStageImages(stage: HTMLElement): Promise<void> {
  await Promise.all(
    [...stage.querySelectorAll<HTMLImageElement>('img')].map(async (img) => {
      const src = img.getAttribute('src') || ''
      if (!src.startsWith('blob:')) return
      try {
        const blob = await (await fetch(src)).blob()
        img.setAttribute('src', await blobToDataUrl(blob))
      } catch {
        /* 保留原 src，不因单张图失败拖垮整篇导出 */
      }
    }),
  )
}

/** 把打印台克隆成可独立打开的正文 HTML（内联 app CSS；去掉离屏定位，版心跟随 --md-col-w）。 */
export async function stageDocumentHtml(
  stage: HTMLElement,
  title: string,
  paper: string,
  margin: string,
): Promise<string> {
  const clone = stage.cloneNode(true) as HTMLElement
  clone.style.cssText =
    'position:static;left:auto;top:auto;width:calc(var(--md-col-w) + 32px);max-width:100%;margin:0 auto;padding:0;background:#fff;color:#1f2328'
  await inlineStageImages(clone)
  const safe = title.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'))
  const assets = `<style>${await pageStyleText()}</style><style>@page{size:${paper};margin:${margin}} html,body{margin:0;padding:0;background:#fff} #content{position:static!important;transform:none!important;left:auto!important;width:auto!important;height:auto!important} .md-export-stage{position:static!important;left:auto!important;top:auto!important;width:calc(var(--md-col-w) + 32px);max-width:100%;margin:0 auto;padding:0} .md-export-stage .blk{position:static;display:flow-root;padding:0 16px}</style>`
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${safe}</title>${assets}</head><body><div id="content">${clone.outerHTML}</div></body></html>`
}
