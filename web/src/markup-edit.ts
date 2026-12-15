/** 表格与图片的单次源码改写。整块仍是一块。 */

export function isTable(src: string): boolean {
  const lines = src.split('\n').map((l) => l.trim()).filter(Boolean)
  if (lines.length < 2 || !lines[0].includes('|')) return false
  return /^\|?\s*:?-{3,}/.test(lines[1].replace(/\|/g, '').trim() ? lines[1] : '')
    || /\|?\s*:?-{3,}:?\s*\|/.test(lines[1])
}

type Cell = { start: number; end: number; sep: boolean }

function tableCells(src: string): Cell[] {
  const cells: Cell[] = []
  let lineStart = 0
  for (const line of src.split('\n')) {
    const sep = /:?-{3,}:?/.test(line) && line.includes('|') && !/[A-Za-z0-9\u4e00-\u9fff]/.test(line.replace(/[-:|\s]/g, ''))
    if (line.includes('|')) {
      const bars: number[] = []
      for (let i = 0; i < line.length; i++) if (line[i] === '|') bars.push(lineStart + i)
      for (let k = 0; k + 1 < bars.length; k++) {
        cells.push({ start: bars[k] + 1, end: bars[k + 1], sep })
      }
    }
    lineStart += line.length + 1
  }
  return cells
}

/** 下一个单元格的起点；越过末格返回 'add'。 */
export function tableCellOffset(src: string, at: number, dir: 1 | -1): number | 'add' | null {
  if (!isTable(src)) return null
  const cells = tableCells(src).filter((c) => !c.sep)
  if (cells.length === 0) return null
  let i = cells.findIndex((c) => at >= c.start && at <= c.end)
  if (i < 0) i = dir > 0 ? -1 : cells.length
  const n = i + dir
  if (n >= 0 && n < cells.length) return cells[n].start
  if (dir > 0 && n >= cells.length) return 'add'
  return null
}

export function tableAddRow(src: string): string {
  const lines = src.replace(/\n$/, '').split('\n')
  const header = lines.find((l) => l.includes('|') && !isSep(l)) || '|  |'
  const cols = Math.max(1, header.split('|').length - 2)
  const row = `|${'  |'.repeat(cols)}`
  return `${lines.join('\n')}\n${row}`
}

export function tableDeleteRow(src: string, at: number): string {
  const lines = src.split('\n')
  let pos = 0
  let hit = -1
  lines.forEach((line, i) => {
    const end = pos + line.length
    if (at >= pos && at <= end && line.includes('|') && !isSep(line) && i !== 0) hit = i
    pos = end + 1
  })
  if (hit < 0) return src
  lines.splice(hit, 1)
  return lines.join('\n')
}

export function tableAlign(src: string, align: 'left' | 'center' | 'right'): string {
  return src
    .split('\n')
    .map((line) => {
      if (!isSep(line)) return line
      return line.replace(/:?-{3,}:?/g, (m) => {
        const n = Math.max(3, m.replace(/:/g, '').length)
        const dash = '-'.repeat(n)
        if (align === 'center') return `:${dash}:`
        if (align === 'right') return `${dash}:`
        return dash
      })
    })
    .join('\n')
}

function isSep(line: string): boolean {
  return line.includes('|') && /:?-{3,}:?/.test(line) && !/[A-Za-z0-9\u4e00-\u9fff]/.test(line.replace(/[-:|\s]/g, ''))
}

/** 宽度写在 Markdown 图片后面：`![说明](地址){width=240}`。已经是 HTML 图片时只改 width。 */
export function withImageWidth(src: string, url: string, width: number): string {
  const w = Math.max(32, Math.min(1600, Math.round(width)))
  if (/<img\b/i.test(src) && !/!\[[^\]]*\]\(/.test(src)) {
    return src.replace(/<img\b[^>]*>/gi, (tag) => {
      if (url && !tag.includes(url)) return tag
      if (/\swidth\s*=\s*["'][^"']*["']/i.test(tag)) {
        return tag.replace(/\swidth\s*=\s*["'][^"']*["']/i, ` width="${w}"`)
      }
      if (/\swidth\s*=\s*\d+/i.test(tag)) return tag.replace(/\swidth\s*=\s*\d+/i, ` width="${w}"`)
      return tag.replace(/<img\b/i, `<img width="${w}"`)
    })
  }
  return src.replace(/!\[([^\]]*)\]\(([^)]+)\)(?:\{width=\d+\})?/g, (all, alt: string, u: string) => {
    const clean = u.trim()
    if (url && clean !== url && !url.endsWith(clean) && !clean.endsWith(url)) return all
    const altSafe = String(alt).replace(/"/g, '')
    return `<img src="${clean}" alt="${altSafe}" width="${w}">`
  })
}

export function imageWidths(src: string): { url: string; width: number }[] {
  const out: { url: string; width: number }[] = []
  const re = /!\[[^\]]*\]\(([^)]+)\)\{width=(\d+)\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) out.push({ url: m[1].trim(), width: Number(m[2]) })
  const img = /<img\b[^>]*>/gi
  let tag: RegExpExecArray | null
  while ((tag = img.exec(src))) {
    const url = /\ssrc\s*=\s*["']([^"']+)["']/i.exec(tag[0])?.[1]
    const width = /\swidth\s*=\s*["']?(\d+)/i.exec(tag[0])?.[1]
    if (url && width) out.push({ url, width: Number(width) })
  }
  return out
}

/** 光标所在数据单元格的序号（不含分隔行）。不在单元格里返回 -1。 */
export function tableDataIndex(src: string, at: number): number {
  const cells = tableCells(src).filter((c) => !c.sep)
  return cells.findIndex((c) => at >= c.start && at <= c.end)
}

export function tableColIndex(src: string, at: number): number {
  const cells = tableCells(src).filter((c) => !c.sep)
  const i = tableDataIndex(src, at)
  if (i < 0) return 0
  const rowEnd = src.indexOf('\n')
  const end = rowEnd < 0 ? src.length : rowEnd
  const cols = cells.filter((c) => c.start <= end).length || 1
  return i % cols
}

/** 在光标这一列右侧加一列。整张表仍是一块。 */
export function tableInsertCol(src: string, at: number): string {
  const col = tableColIndex(src, at)
  return src
    .split('\n')
    .map((line) => {
      if (!line.includes('|')) return line
      const parts = line.split('|')
      if (parts.length < 3) return line
      const pad = isSep(line) ? ' --- ' : '  '
      parts.splice(Math.min(parts.length - 1, col + 2), 0, pad)
      return parts.join('|')
    })
    .join('\n')
}

const COLS_MARK = /<!--\s*mo-cols:\s*([\d,\s]+)\s*-->/

/** 列宽写在表后的注释里，分隔行保持三道短横。旧稿里的短横档位不再当宽度。 */
export function tableColWidths(src: string): number[] {
  const m = src.match(COLS_MARK)
  if (!m) return []
  return m[1]
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => n >= 48)
}

export function tableSetColWidth(src: string, col: number, px: number): string {
  const w = Math.max(48, Math.min(1200, Math.round(px)))
  const sep = src.split('\n').find((line) => isSep(line))
  const cols = sep ? [...sep.matchAll(/:?-{3,}:?/g)].length : 0
  const current = tableColWidths(src)
  const widths = Array.from({ length: Math.max(cols, col + 1) }, (_, i) => current[i] || 0)
  widths[col] = w
  const body = src
    .replace(/\n?<!--\s*mo-cols:[^>]*-->/g, '')
    .split('\n')
    .map((line) => {
      if (!isSep(line)) return line
      return line.replace(/:?-{3,}:?/g, (m) => {
        const left = m.startsWith(':')
        const right = m.endsWith(':')
        return `${left ? ':' : ''}---${right ? ':' : ''}`
      })
    })
    .join('\n')
    .replace(/\s*$/, '')
  return `${body}\n<!-- mo-cols: ${widths.join(',')} -->`
}

/** 把矩形区域并成一个单元格，整表改成 HTML。Markdown 表格没有合并。 */
export function tableMerge(src: string, r0: number, c0: number, r1: number, c1: number): string {
  const top = Math.min(r0, r1)
  const bottom = Math.max(r0, r1)
  const left = Math.min(c0, c1)
  const right = Math.max(c0, c1)
  const data: string[][] = []
  for (const line of src.split('\n')) {
    if (!line.includes('|') || isSep(line) || line.includes('mo-cols')) continue
    const parts = line.split('|')
    if (parts.length < 3) continue
    data.push(parts.slice(1, -1).map((s) => s.trim()))
  }
  if (!data.length || bottom >= data.length) return src
  const cols = Math.max(...data.map((r) => r.length), right + 1)
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  let html = '<table>\n'
  for (let r = 0; r < data.length; r++) {
    html += '<tr>'
    for (let c = 0; c < cols; c++) {
      const inside = r >= top && r <= bottom && c >= left && c <= right
      if (inside && !(r === top && c === left)) continue
      let attrs = ''
      if (r === top && c === left) {
        const cs = right - left + 1
        const rs = bottom - top + 1
        if (cs > 1) attrs += ` colspan="${cs}"`
        if (rs > 1) attrs += ` rowspan="${rs}"`
      }
      html += `<td${attrs}>${esc(data[r][c] ?? '')}</td>`
    }
    html += '</tr>\n'
  }
  html += '</table>'
  return html
}

/** 同一块里把第 from 行挪到 to。越界或没动返回 null。 */
export function reorderLines(src: string, from: number, to: number): string | null {
  const lines = src.split('\n')
  if (from < 0 || to < 0 || from >= lines.length || to >= lines.length || from === to) return null
  const [line] = lines.splice(from, 1)
  lines.splice(to, 0, line)
  return lines.join('\n')
}

/**
 * 缩进当前行：列表、引用、普通段落和代码行。
 * 围栏标记行不动。已经顶格再减少时返回 null，调用方不要吃掉这个键。
 */
export function indentList(src: string, at: number, outdent: boolean): string | null {
  if (at < 0 || at > src.length) return null
  const lineStart = src.lastIndexOf('\n', Math.max(0, at - 1)) + 1
  const nl = src.indexOf('\n', lineStart)
  const lineEnd = nl < 0 ? src.length : nl
  const line = src.slice(lineStart, lineEnd)
  const apply = (next: string): string | null =>
    next === line ? null : src.slice(0, lineStart) + next + src.slice(lineEnd)
  if (/^\s*```/.test(line)) return null
  if (/^(\s*)([-*+]|\d+[.)])\s+/.test(line) || /^\s*>/.test(line) || line.length >= 0) {
    if (/^\s*>/.test(line)) {
      if (outdent) return apply(line.replace(/^(\s*)>\s?/, '$1'))
      return apply(line.replace(/^(\s*)/, '$1> '))
    }
    if (outdent) {
      const cut = line.startsWith('\t') ? 1 : line.startsWith('  ') ? 2 : line.startsWith(' ') ? 1 : 0
      if (cut === 0) return null
      return apply(line.slice(cut))
    }
    return apply(`  ${line}`)
  }
  return null
}

export function withImageAlt(src: string, url: string, alt: string): string {
  const safe = alt.replace(/[\[\]]/g, '').replace(/"/g, '')
  if (/<img\b/i.test(src)) {
    return src.replace(/<img\b[^>]*>/gi, (tag) => {
      if (url && !tag.includes(url)) return tag
      if (/\salt\s*=/i.test(tag)) return tag.replace(/\salt\s*=\s*["'][^"']*["']/i, ` alt="${safe}"`)
      return tag.replace(/<img\b/i, `<img alt="${safe}"`)
    })
  }
  return src.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (all, _alt: string, u: string) => {
    const clean = u.trim()
    if (url && clean !== url && !url.endsWith(clean) && !clean.endsWith(url)) return all
    return `![${safe}](${clean})`
  })
}

/** 把标签写进文首 YAML。已有文首就替换 tags，没有就加在最前。 */
export function tagsToFrontMatter(text: string, tags: string[]): string {
  const body = tags.map((t) => `  - ${t.replace(/\n/g, '')}`).join('\n')
  const block = tags.length ? `tags:\n${body}\n` : 'tags: []\n'
  if (text.startsWith('---\n') || text.startsWith('---\r\n')) {
    const nl = text.startsWith('---\r\n') ? '\r\n' : '\n'
    const end = text.indexOf(`${nl}---`, 3)
    if (end > 0) {
      const fm = text.slice(4, end)
      const rest = text.slice(end)
      const next = fm.replace(/^tags:[\s\S]*?(?=\n[A-Za-z_]|\n*$)/, block.trimEnd())
      const merged = /tags:/.test(fm) ? next : `${block}${fm}`
      return `---${nl}${merged.replace(/^\n/, '')}${rest.startsWith(nl) ? rest : nl + rest}`
    }
  }
  return `---\n${block}---\n\n${text}`
}

/** 用户样式只作用正文。body / #write 改写成 #content，再套 @scope。 */
export function scopeUserCss(css: string): string {
  const body = css.replace(/(^|[\s,{])body\b/g, '$1#content').replace(/#write\b/g, '#content')
  return `@scope (#content) {\n${body}\n}`
}
