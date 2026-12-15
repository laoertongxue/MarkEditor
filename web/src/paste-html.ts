/**
 * 粘贴网页 / Word：只认一小撮标签，转成 Markdown。脚本和样式丢掉。
 * 超过 1 MB 的 HTML 由调用方退回纯文本。
 */

const MAX_HTML = 1_000_000

export { MAX_HTML }

export function htmlToMarkdown(html: string): string | null {
  if (!html || html.length > MAX_HTML) return null
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(html, 'text/html')
  } catch {
    return null
  }
  doc.querySelectorAll('script, style, noscript, iframe, object').forEach((n) => n.remove())
  const md = renderChildren(doc.body).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  return md
}

function renderChildren(el: Node): string {
  let out = ''
  el.childNodes.forEach((n) => {
    out += render(n)
  })
  return out
}

function render(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').replace(/[ \t\r\f\v]+/g, ' ')
  if (node.nodeType !== Node.ELEMENT_NODE) return ''
  const el = node as HTMLElement
  const tag = el.tagName
  if (tag === 'SCRIPT' || tag === 'STYLE') return ''
  const inner = () => renderChildren(el)
  switch (tag) {
    case 'BR':
      return '\n'
    case 'STRONG':
    case 'B':
      return wrap('**', inner())
    case 'EM':
    case 'I':
      return wrap('*', inner())
    case 'DEL':
    case 'S':
    case 'STRIKE':
      return wrap('~~', inner())
    case 'MARK':
      return wrapTag('mark', inner())
    case 'CODE':
      if (el.parentElement?.tagName === 'PRE') return el.textContent ?? ''
      return '`' + inner().replace(/`/g, '') + '`'
    case 'PRE': {
      const code = (el.textContent ?? '').replace(/\n$/, '')
      return `\n\`\`\`\n${code}\n\`\`\`\n`
    }
    case 'A': {
      const href = el.getAttribute('href') ?? ''
      const text = inner().trim()
      if (!href || /^javascript:/i.test(href)) return text
      return `[${text}](${href})`
    }
    case 'H1':
    case 'H2':
    case 'H3':
    case 'H4':
    case 'H5':
    case 'H6':
      return `\n${'#'.repeat(Number(tag[1]))} ${inner().trim()}\n`
    case 'P':
    case 'DIV':
      return `\n${inner().trim()}\n`
    case 'BLOCKQUOTE':
      return (
        '\n' +
        inner()
          .trim()
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n') +
        '\n'
      )
    case 'UL':
      return '\n' + list(el, (i, text) => `- ${text}`, false) + '\n'
    case 'OL':
      return '\n' + list(el, (i, text) => `${i + 1}. ${text}`, true) + '\n'
    case 'LI':
      return inner().trim()
    case 'TABLE':
      return `\n${tableToMd(el)}\n`
    case 'THEAD':
    case 'TBODY':
    case 'TFOOT':
    case 'TR':
    case 'TH':
    case 'TD':
      return inner()
    default:
      return inner()
  }
}

function wrap(marker: string, text: string): string {
  const t = text.trim()
  if (!t) return ''
  return marker + t + marker
}

function wrapTag(tag: string, text: string): string {
  const t = text.trim()
  if (!t) return ''
  return `<${tag}>${t}</${tag}>`
}

function list(el: HTMLElement, line: (i: number, text: string) => string, ordered: boolean): string {
  const items = [...el.children].filter((c) => c.tagName === 'LI')
  return items.map((li, i) => line(ordered ? i : 0, render(li).trim())).join('\n')
}

function tableToMd(table: HTMLElement): string {
  const rows = [...table.querySelectorAll('tr')]
  const cells = rows.map((tr) =>
    [...tr.children]
      .filter((c) => c.tagName === 'TD' || c.tagName === 'TH')
      .map((td) => render(td).trim().replace(/\|/g, '\\|').replace(/\n+/g, ' ')),
  )
  const body = cells.filter((r) => r.length > 0)
  if (body.length === 0) return ''
  const width = Math.max(...body.map((r) => r.length))
  const pad = (r: string[]) => {
    const row = r.slice()
    while (row.length < width) row.push('')
    return `| ${row.join(' | ')} |`
  }
  const head = pad(body[0])
  const sep = `| ${Array.from({ length: width }, () => '---').join(' | ')} |`
  const rest = body.slice(1).map(pad)
  return [head, sep, ...rest].join('\n')
}
