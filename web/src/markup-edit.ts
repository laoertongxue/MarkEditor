/** 表格与图片的单次源码改写。整块仍是一块。 */

export function isTable(src: string): boolean {
  const lines = src.split('\n').map((l) => l.trim()).filter(Boolean)
  if (lines.length < 2 || !lines[0].includes('|')) return false
  return /^\|?\s*:?-{3,}/.test(lines[1].replace(/\|/g, '').trim() ? lines[1] : '')
    || /\|?\s*:?-{3,}:?\s*\|/.test(lines[1])
}

type Cell = { start: number; end: number; sep: boolean }

/**
 * 一行表格的单元格区间：兼容 GFM 可选的首/尾竖线（`a | b | c` 与 `| a | b | c |` 都合法）。
 * 返回的 start/end 保留格内前后空格（插入光标/合并时再 trim）。
 */
function rowCellRanges(line: string): { start: number; end: number }[] {
  const segs: { start: number; end: number }[] = []
  let segStart = 0
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '|') {
      segs.push({ start: segStart, end: i })
      segStart = i + 1
    }
  }
  segs.push({ start: segStart, end: line.length })
  const trimmed = line.trim()
  if (trimmed.startsWith('|')) segs.shift()
  if (trimmed.endsWith('|') && segs.length) segs.pop()
  return segs
}

function rowCellTexts(line: string): string[] {
  return rowCellRanges(line).map((r) => line.slice(r.start, r.end).trim())
}

function tableCells(src: string): Cell[] {
  const cells: Cell[] = []
  let lineStart = 0
  for (const line of src.split('\n')) {
    const sep = isSep(line)
    if (line.includes('|')) {
      for (const r of rowCellRanges(line)) {
        cells.push({ start: lineStart + r.start, end: lineStart + r.end, sep })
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
  const cols = Math.max(1, rowCellTexts(header).length)
  const bordered = header.trim().startsWith('|') || header.trim().endsWith('|')
  const row = bordered ? `|${'  |'.repeat(cols)}` : Array(cols).fill('  ').join('|')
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

/** 按 DOM 列序号（0-based）在右侧插一列；不依赖已经过期/残留的光标偏移。 */
export function tableInsertColAt(src: string, col: number): string {
  const lines = src.split('\n')
  // 用一个位于第 col 列的空内容起点调用现成逻辑，保证与 tableInsertCol 完全一致。
  const tableLine = lines.find((l) => l.includes('|') && !isSep(l))
  const nextLine = lines.find((l) => isSep(l))
  const targetLine = tableLine ?? nextLine
  if (!targetLine) return src
  const cells = rowCellRanges(targetLine)
  const idx = Math.max(0, Math.min(cells.length - 1, col))
  const fakeAt = cells[idx]?.start ?? 0
  return tableInsertCol(src, fakeAt)
}

/** 按 DOM 行序号（0 = 表头）删除整行；表头不允许删（与旧 tableDeleteRow 一致）。 */
export function tableDeleteRowAt(src: string, rowIndex: number): string {
  if (rowIndex <= 0) return src
  const lines = src.split('\n')
  let seen = -1
  let pos = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (line.includes('|') && !isSep(line) && !line.includes('mo-cols')) {
      seen++
      if (seen === rowIndex) {
        // 复用 tableDeleteRow：给它一个落在该行的偏移。
        return tableDeleteRow(src, pos + 1)
      }
    }
    pos += line.length + 1
  }
  return src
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
      const cells = rowCellRanges(line).length
      if (cells < 1) return line
      const trimmed = line.trim()
      const leading = trimmed.startsWith('|')
      const pad = isSep(line) ? ' --- ' : '  '
      // 目标: 插到光标所在列右侧；有无首尾竖线都用同一公式。
      const insertAt = Math.min(parts.length, (leading ? 1 : 0) + Math.min(col + 1, cells))
      parts.splice(insertAt, 0, pad)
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
    const parts = rowCellTexts(line)
    if (!parts.length) continue
    data.push(parts)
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
  const open = /^---(\r?\n)/.exec(text)
  const quote = (t: string) => JSON.stringify(t)
  const tagLines = tags.length ? ['tags:', ...tags.map((t) => `  - ${quote(t)}`)] : ['tags: []']
  if (open) {
    const nl = open[1]
    let pos = open[0].length
    let fmEnd = -1
    let closeEnd = -1
    let delimiter = ''
    while (pos <= text.length) {
      const lineEnd = text.indexOf('\n', pos)
      const rawEnd = lineEnd < 0 ? text.length : lineEnd
      const line = text.slice(pos, rawEnd).replace(/\r$/, '')
      if ((line === '---' || line === '...') && pos > open[0].length) {
        fmEnd = pos
        closeEnd = lineEnd < 0 ? text.length : lineEnd + 1
        delimiter = line
        break
      }
      if (lineEnd < 0) break
      pos = lineEnd + 1
    }
    if (fmEnd > 0) {
      const fm = text.slice(open[0].length, fmEnd).replace(/\r\n/g, '\n')
      const fmLines = fm.replace(/\n+$/, '').split('\n')
      // 只有像 YAML 键值（首行有 key:）才当作 front matter；否则 `---` 是水平线/正文分隔。
      const first = fmLines.find((l) => l.trim() && !l.trim().startsWith('#'))
      if (first && /^[^\s:#][^:]*:\s*/.test(first)) {
        const i = fmLines.findIndex((l) => /^tags\s*:/.test(l))
        let mergedLines: string[]
        if (i >= 0) {
          let j = i + 1
          while (j < fmLines.length && (/^\s/.test(fmLines[j]!) || /^-/.test(fmLines[j]!))) j++
          mergedLines = [...fmLines.slice(0, i), ...tagLines, ...fmLines.slice(j)]
        } else {
          mergedLines = [...tagLines, ...fmLines]
        }
        const body = text.slice(closeEnd)
        return `---${nl}${mergedLines.join(nl)}${nl}${delimiter}${nl}${body}`
      }
    }
  }
  // 新建/保留 front matter：标签用 YAML 双引号，文档自身 EOL 沿用。
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const block = `${tagLines.join(nl)}${nl}`
  return `---${nl}${block}---${nl}${nl}${text}`
}
