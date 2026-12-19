/** 表格与图片的单次源码改写。整块仍是一块。 */

const MO_COLS_LINE = /^\s*<!--\s*mo-cols:[\s\S]*?-->\s*$/

/** 顶层 GFM 表行最多缩进 3 个空格；`>`、列表项、4+ 缩进/tab 都是容器或代码块（F-06）。 */
function isTopLevelTableRow(line: string): boolean {
  if (!/^ {0,3}\S/.test(line)) return false
  const body = line.replace(/^ {0,3}/, '')
  return !body.startsWith('>') && !/^(?:[-+*]|\d+[.)])[ \t]+/.test(body)
}

// shortcut: 表格操作仅支持顶层表；引用/列表内嵌表与嵌套 HTML 表只读不接线，需要时再升级为 prefix-aware / depth-aware。
export function isTable(src: string): boolean {
  const lines = src
    .split('\n')
    .map((l) => l.replace(/\r$/, '').trim())
    .filter((l) => l)
  if (lines.length < 2 || !lines[0]!.includes('|')) return false
  if (!isSep(lines[1]!)) return false
  // GFM：表头与分隔行格数必须一致，否则 comrak 不认成表（F-06 疑似 #3）。
  if (rowCellRanges(lines[0]!).length !== rowCellRanges(lines[1]!).length) return false
  // 只接受顶层表：引用/列表内嵌表、缩进代码里的表没有可靠的前缀改写（F-06）。
  return src
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.includes('|'))
    .every(isTopLevelTableRow)
}

/** 合并后的表是原始 HTML（`<table>`），不再走 GFM 解析。 */
export function isHtmlTable(src: string): boolean {
  // 只接受顶层、非嵌套的 `<table>`：容器内表（F-06）与手写嵌套表（F-12）的 DOM 操作会落错。
  if (!/^ {0,3}<table\b/i.test(src)) return false
  if ((src.match(/<table\b/gi) ?? []).length !== 1) return false
  return /<\/table\s*>/i.test(src)
}

type Cell = { start: number; end: number; sep: boolean }

/** 前面是否有奇数个反斜杠：`\|` 被转义，`\\|` 不是。 */
function escapedAt(s: string, i: number): boolean {
  let n = 0
  while (i - 1 - n >= 0 && s[i - 1 - n] === '\\') n++
  return n % 2 === 1
}

/**
 * 一行表格的单元格区间：兼容 GFM 可选的首/尾竖线（`a | b | c` 与 `| a | b | c |` 都合法）。
 * 返回的 start/end 保留格内前后空格（插入光标/合并时再 trim）。
 * `\|`（奇数个反斜杠）是格内字面竖线，不参与分列；`\\|` 仍是分隔符。
 */
function rowCellRanges(line: string): { start: number; end: number }[] {
  const cuts: number[] = []
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '|' && !escapedAt(line, i)) cuts.push(i)
  }
  if (!cuts.length) return [{ start: 0, end: line.length }]
  const first = line.length - line.trimStart().length
  const last = line.trimEnd().length - 1
  let lo = 0
  let hi = cuts.length
  if (cuts[0] === first) lo = 1
  if (cuts[cuts.length - 1] === last) hi = cuts.length - 1
  if (hi < lo) return []
  const segs: { start: number; end: number }[] = []
  let segStart = lo === 1 ? cuts[0]! + 1 : 0
  for (let k = lo; k < hi; k++) {
    segs.push({ start: segStart, end: cuts[k]! })
    segStart = cuts[k]! + 1
  }
  const end = hi < cuts.length ? cuts[hi]! : line.length
  segs.push({ start: segStart, end })
  return segs
}

function rowCellTexts(line: string): string[] {
  return rowCellRanges(line).map((r) => line.slice(r.start, r.end).trim())
}

function outerPipes(line: string): { left: boolean; right: boolean } {
  const first = line.length - line.trimStart().length
  const trimmed = line.trimEnd()
  const last = trimmed.length - 1
  return {
    left: first < line.length && line[first] === '|' && !escapedAt(line, first),
    right: last >= 0 && trimmed[last] === '|' && !escapedAt(trimmed, last),
  }
}

/** 单元格内容起点：跳过格内前导空白；空白格落在内容区末尾（仍在格内）。 */
function contentStart(src: string, start: number, end: number): number {
  let i = Math.max(0, Math.min(start, src.length))
  const stop = Math.max(i, Math.min(end, src.length))
  while (i < stop && /\s/.test(src[i]!)) i++
  return i
}

type MdRow = { line: string; lineStart: number; cells: { start: number; end: number }[]; sep: boolean }

function mdRows(src: string, includeSep: boolean): MdRow[] {
  const rows: MdRow[] = []
  let lineStart = 0
  let pipeRows = 0
  for (const line of src.split('\n')) {
    if (!MO_COLS_LINE.test(line) && line.includes('|')) {
      // 分隔行只可能是表头后的第 2 个表格行；正文里的 `| --- | --- |` 是全破折号数据行（F-03）。
      const sep = pipeRows === 1 && isSep(line)
      pipeRows++
      if (includeSep || !sep) rows.push({ line, lineStart, cells: rowCellRanges(line), sep })
    }
    lineStart += line.length + 1
  }
  return rows
}

type ColsTail = { start: number; end: number; values: number[] }

/**
 * 表尾的整行 `mo-cols` 注释：位于最后一个表格行之后（可隔空行、可多行、可多条），
 * 单元格内/表前的同样文本不算（F-11）。`start` 是首条注释行首，`end` 是源码末尾。
 */
function trailingCols(src: string, tableEnd: number): ColsTail | null {
  const tail = src.slice(tableEnd)
  const re = /<!--\s*mo-cols:\s*([\d,\s]+?)\s*-->/g
  let m: RegExpExecArray | null
  let prev = 0
  let first = -1
  let values: number[] | null = null
  while ((m = re.exec(tail))) {
    const gap = tail.slice(prev, m.index)
    // 注释必须独占整行：与表行/上一条注释之间只隔空白且至少有一个换行。
    if (!/^\s*$/.test(gap) || !gap.includes('\n')) break
    let after = m.index + m[0].length
    while (after < tail.length && (tail[after] === ' ' || tail[after] === '\t')) after++
    if (after < tail.length && tail[after] !== '\n' && tail[after] !== '\r') break
    if (first < 0) first = prev + gap.lastIndexOf('\n') + 1
    values = m[1]!
      .split(',')
      .map((x) => Number(x.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0)
    prev = after
  }
  if (first < 0 || values == null || !/^\s*$/.test(tail.slice(prev))) return null
  return { start: tableEnd + first, end: src.length, values }
}

/** 表格源码的结束偏移（HTML 为最后一个 `</table>` 之后；Markdown 为最后一个表格行行尾）。 */
function tableEndOffset(src: string): number | null {
  if (isHtmlTable(src)) return parseHtmlTable(src)?.closeEnd ?? null
  if (!isTable(src)) return null
  const rows = mdRows(src, true)
  const last = rows[rows.length - 1]
  if (!last) return null
  const line = last.line.endsWith('\r') ? last.line.slice(0, -1) : last.line
  return last.lineStart + line.length
}

/** 只替换表尾列宽注释（保留单元格内字面注释）；`keepTrailingNewline` 沿用插列旧行为。 */
function writeTrailingCols(out: string, widths: number[], keepTrailingNewline: boolean): string {
  const eol = eolOf(out)
  const end = tableEndOffset(out)
  const tail = end != null ? trailingCols(out, end) : null
  let base = tail ? out.slice(0, tail.start) : out
  base = base.replace(/[ \t\r\n]+$/, '')
  return `${base}${eol}<!-- mo-cols: ${widths.join(',')} -->${keepTrailingNewline ? eol : ''}`
}

function tableCells(src: string): Cell[] {
  if (!isTable(src)) return []
  const cells: Cell[] = []
  for (const row of mdRows(src, true)) {
    for (const r of row.cells) {
      cells.push({ start: row.lineStart + r.start, end: row.lineStart + r.end, sep: row.sep })
    }
  }
  return cells
}

/** 下一个单元格的起点（含前导空白的格起点）；越过末格返回 'add'。 */
export function tableCellOffset(src: string, at: number, dir: 1 | -1): number | 'add' | null {
  if (!isTable(src)) return null
  const cells = tableCells(src).filter((c) => !c.sep)
  if (cells.length === 0) return null
  let i = cells.findIndex((c) => at >= c.start && at <= c.end)
  if (i < 0) i = dir > 0 ? -1 : cells.length
  const n = i + dir
  if (n >= 0 && n < cells.length) return cells[n]!.start
  if (dir > 0 && n >= cells.length) return 'add'
  return null
}

/**
 * Tab 导航目标：返回目标单元格的**内容起点**（跳过前导空白，`|   x |` 落在 x 前）。
 * 末格向右返回 'add'（调用方加行）；首格向左返回 null（调用方要 preventDefault 留在编辑器内）。
 * Markdown 表与合并后的 HTML 表共用；方向键的上一格同样放内容起点。
 */
export function tableNav(src: string, at: number, dir: 1 | -1): number | 'add' | null {
  if (isHtmlTable(src)) {
    const info = parseHtmlTable(src)
    if (!info) return null
    const cells = info.rows.flatMap((r) => r.cells)
    if (!cells.length) return null
    const pos = Math.max(0, Math.min(at, src.length))
    let i = cells.findIndex((c) => pos >= c.start && pos <= c.end)
    if (i < 0) {
      if (dir > 0) {
        const next = cells.findIndex((c) => c.start > pos)
        if (next < 0) return 'add'
        const c = cells[next]!
        return contentStart(src, c.contentStart, c.contentEnd)
      }
      let prev = -1
      for (let k = 0; k < cells.length; k++) if (cells[k]!.end <= pos) prev = k
      if (prev < 0) return null
      const c = cells[prev]!
      return contentStart(src, c.contentStart, c.contentEnd)
    }
    const n = i + dir
    if (n >= cells.length) return dir > 0 ? 'add' : null
    if (n < 0) return null
    const c = cells[n]!
    return contentStart(src, c.contentStart, c.contentEnd)
  }
  if (!isTable(src)) return null
  const cells = tableCells(src).filter((c) => !c.sep)
  if (!cells.length) return null
  const pos = Math.max(0, Math.min(at, src.length))
  const i = cells.findIndex((c) => pos >= c.start && pos <= c.end)
  if (i < 0) {
    if (dir > 0) {
      const next = cells.findIndex((c) => c.start > pos)
      if (next < 0) return 'add'
      const c = cells[next]!
      return contentStart(src, c.start, c.end)
    }
    let prev = -1
    for (let k = 0; k < cells.length; k++) if (cells[k]!.end <= pos) prev = k
    if (prev < 0) return null
    const c = cells[prev]!
    return contentStart(src, c.start, c.end)
  }
  const n = i + dir
  if (n >= cells.length) return dir > 0 ? 'add' : null
  if (n < 0) return null
  const c = cells[n]!
  return contentStart(src, c.start, c.end)
}

/** 表格行数（0 = 表头；Markdown 不含分隔行/列宽注释，HTML 为 `<tr>` 数）。 */
export function tableRowCount(src: string): number {
  if (isHtmlTable(src)) return parseHtmlTable(src)?.rows.length ?? 0
  return isTable(src) ? mdRows(src, false).length : 0
}

/**
 * 第 row 行第 col 列单元格的内容起点（跳过前导空白）。
 * Markdown：row=非分隔行序号（0=表头）、col=列号；HTML：row=`<tr>` 序号、col=视觉列号（含 colspan/rowspan）。
 */
export function tableCellStart(src: string, row: number, col: number): number | null {
  if (isHtmlTable(src)) {
    const info = parseHtmlTable(src)
    const tr = info?.rows[row]
    if (!tr) return null
    const cell = tr.cells.find((c) => c.col <= col && col < c.col + c.colspan)
    if (!cell) return null
    return contentStart(src, cell.contentStart, cell.contentEnd)
  }
  if (!isTable(src)) return null
  const rows = mdRows(src, false)
  const r = rows[row]
  const range = r?.cells[col]
  if (!r || !range) return null
  return contentStart(src, r.lineStart + range.start, r.lineStart + range.end)
}

/** 按 DOM 子格序号取内容起点（HTML 表 row=`<tr>` 序号、cell=行内子格序号；Markdown 表回退为列号）。 */
export function tableCellStartAtIndex(src: string, row: number, cell: number): number | null {
  if (isHtmlTable(src)) {
    const info = parseHtmlTable(src)
    const c = info?.rows[row]?.cells[cell]
    return c ? contentStart(src, c.contentStart, c.contentEnd) : null
  }
  if (!isTable(src)) return null
  return tableCellStart(src, row, cell)
}

/** 光标所在单元格（row=表行序号，cell=行内子格序号）；用于合并后的 HTML 表高亮，Markdown 表同语义。 */
export function tableCaretCell(src: string, at: number): { row: number; cell: number } | null {
  if (isHtmlTable(src)) {
    const info = parseHtmlTable(src)
    if (!info) return null
    for (const r of info.rows) {
      for (const c of r.cells) {
        if (at >= c.contentStart && at <= c.contentEnd) return { row: r.index, cell: c.cellIndex }
      }
    }
    return null
  }
  if (!isTable(src)) return null
  const rows = mdRows(src, false)
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!
    for (let c = 0; c < row.cells.length; c++) {
      const range = row.cells[c]!
      if (at >= row.lineStart + range.start && at <= row.lineStart + range.end) return { row: r, cell: c }
    }
  }
  return null
}

/** 追加一行：Markdown 加在表体末尾（列宽注释之前）；合并后的 HTML 表加在 `</tbody>`/`</table>` 前，列数正确。 */
export function tableAddRow(src: string): string {
  if (isHtmlTable(src)) return htmlAddRow(src)
  if (!isTable(src)) return src
  const eol = eolOf(src)
  const lines = src.replace(/\r?\n$/, '').split(/\r?\n/)
  const rows = mdRows(src, true)
  const last = rows[rows.length - 1]
  if (!last) return src
  // 插在最后一个表格行之后、空行/表尾列宽注释之前（F-11）：Rust 才把新行留在表内并保住注释位置。
  const at = src.slice(0, last.lineStart).split('\n').length
  const header = rows[0]!.line.replace(/\r$/, '')
  const cols = Math.max(1, rowCellRanges(header).length)
  // 无外竖线表的新空行若写成 `  |  `，comrak 会判成表外段落；带一次外竖线仍属同一张表（F-04）。
  const row = `|${'  |'.repeat(cols)}`
  lines.splice(at, 0, row)
  return lines.join(eol)
}

/** 删除光标所在数据行；表头行不删。 */
export function tableDeleteRow(src: string, at: number): string {
  if (isHtmlTable(src)) {
    const info = parseHtmlTable(src)
    const row = info?.rows.find((r) => at >= r.start && at <= r.end)
    if (!info || !row || row.index === 0) return src
    return removeHtmlRow(src, info, row)
  }
  if (!isTable(src)) return src
  const eol = eolOf(src)
  const lines = src.split(/\r?\n/)
  let pos = 0
  let seen = 0
  let pipeRows = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const end = pos + line.length
    if (line.includes('|') && !MO_COLS_LINE.test(line)) {
      const sep = pipeRows === 1 && isSep(line)
      pipeRows++
      if (!sep) {
        if (seen > 0 && at >= pos && at <= end) {
          lines.splice(i, 1)
          return lines.join(eol)
        }
        seen++
      }
    }
    pos = end + 1
  }
  return src
}

/**
 * 在右侧插一列（col 为被点击/光标所在列的视觉列号，新列插在 col 之后）。
 * Markdown 按统一 cell 解析重建每行并补齐 ragged 行；合并后的 HTML 表按视觉列边界插 `<th>`/`<td>`。
 */
export function tableInsertColAt(src: string, col: number): string {
  if (isHtmlTable(src)) return htmlInsertCol(src, col)
  if (!isTable(src)) return src
  const lines = src.split('\n')
  const rowIdxs: number[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (line.includes('|') && !MO_COLS_LINE.test(line)) rowIdxs.push(i)
  }
  if (!rowIdxs.length) return src
  const width = Math.max(1, ...rowIdxs.map((i) => rowCellRanges(lines[i]!).length))
  const req = Number.isFinite(col) ? Math.floor(col) : 0
  const target = Math.max(0, Math.min(width - 1, req))
  let pipeRows = 0
  for (const idx of rowIdxs) {
    const line = lines[idx]!
    const sep = pipeRows === 1 && isSep(line)
    pipeRows++
    const raw = rowCellRanges(line).map((r) => line.slice(r.start, r.end))
    const trail = line.endsWith('\r') ? '\r' : ''
    if (raw.length && raw[raw.length - 1]!.endsWith('\r')) raw[raw.length - 1] = raw[raw.length - 1]!.slice(0, -1)
    const pad = sep ? ' --- ' : '  '
    while (raw.length < width) raw.push(pad)
    raw.splice(Math.min(target + 1, raw.length), 0, pad)
    const outer = outerPipes(line)
    lines[idx] = `${outer.left ? '|' : ''}${raw.join('|')}${outer.right ? '|' : ''}${trail}`
  }
  let out = lines.join('\n')
  const widths = tableColWidths(src)
  if (widths.length) {
    // 插列必须同步移动列宽（新空列占 0，原宽度随原列右移），否则 180px 落到新空列（F-08）。
    widths.splice(Math.min(target + 1, widths.length), 0, 0)
    const hadNl = /\r?\n$/.test(src)
    out = writeTrailingCols(out, widths, hadNl)
  }
  return out
}

/** 在光标所在列的右侧加一列。整张表仍是一块。 */
export function tableInsertCol(src: string, at: number): string {
  if (isHtmlTable(src)) {
    const info = parseHtmlTable(src)
    const cell = info?.rows.flatMap((r) => r.cells).find((c) => at >= c.start && at <= c.end)
    return tableInsertColAt(src, cell ? cell.col + cell.colspan - 1 : 0)
  }
  return tableInsertColAt(src, tableColIndex(src, at))
}

/** 按 DOM 行序号（0 = 表头）删除整行；表头不允许删（与旧 tableDeleteRow 一致）。 */
export function tableDeleteRowAt(src: string, rowIndex: number): string {
  if (!(rowIndex > 0)) return src
  if (isHtmlTable(src)) {
    const info = parseHtmlTable(src)
    const row = info?.rows[rowIndex]
    if (!info || !row) return src
    return removeHtmlRow(src, info, row)
  }
  if (!isTable(src)) return src
  const rows = mdRows(src, false)
  const target = rows[rowIndex]
  if (!target) return src
  return tableDeleteRow(src, target.lineStart)
}

/**
 * 对齐：Markdown 改分隔行的冒号；HTML（合并后）表不改（菜单里隐藏，安全 no-op）。
 */
export function tableAlign(src: string, align: 'left' | 'center' | 'right'): string {
  if (isHtmlTable(src)) return src
  if (!isTable(src)) return src
  const lines = src.split('\n')
  let pipeRows = 0
  const sepIdx = lines.findIndex((line) => {
    if (!line.includes('|') || MO_COLS_LINE.test(line)) return false
    const hit = pipeRows === 1 && isSep(line)
    pipeRows++
    return hit
  })
  return lines
    .map((line, idx) => {
      if (idx !== sepIdx) return line
      return line.replace(/:?-+:?/g, (m) => {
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
  if (!line.includes('|')) return false
  const cells = rowCellRanges(line).map((r) => line.slice(r.start, r.end).trim())
  // GFM 分隔格允许 1 个及以上 `-`（含对齐冒号）；每格都必须匹配，不能只看行里出现过 `---`（F-02）。
  return cells.length > 0 && cells.every((t) => /^:?-+:?$/.test(t))
}

// --- 合并后的 HTML 表：解析与操作（不引第三方依赖，只认表格结构标签） --------------

type HtmlCellInfo = {
  tag: string
  attrs: string
  row: number
  cellIndex: number
  start: number
  openEnd: number
  closeStart: number
  end: number
  contentStart: number
  contentEnd: number
  colspan: number
  rowspan: number
  col: number
}

type HtmlRowInfo = {
  index: number
  start: number
  openEnd: number
  closeStart: number
  end: number
  cells: HtmlCellInfo[]
}

type HtmlTableInfo = {
  openStart: number
  openEnd: number
  closeStart: number
  closeEnd: number
  cols: number
  rows: HtmlRowInfo[]
}

function parseHtmlTable(src: string): HtmlTableInfo | null {
  // 嵌套表（外层块里出现第二个 `<table`）不支持：正则列/行索引会落进内层表（F-12）。
  if ((src.match(/<table\b/gi) ?? []).length !== 1) return null
  const open = /<table\b[^>]*>/i.exec(src)
  if (!open || open.index !== src.length - src.trimStart().length) return null
  const openStart = open.index
  const openEnd = openStart + open[0].length
  const closeRe = /<\/table\s*>/gi
  closeRe.lastIndex = openEnd
  const close = closeRe.exec(src)
  if (!close) return null
  const closeStart = close.index
  const closeEnd = closeStart + close[0].length
  const inner = src.slice(openEnd, closeStart)
  const rows: HtmlRowInfo[] = []
  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi
  let carry: number[] = []
  let cols = 0
  let rm: RegExpExecArray | null
  while ((rm = rowRe.exec(inner))) {
    const rowStart = openEnd + rm.index
    const rowOpenEnd = rowStart + rm[0].indexOf('>') + 1
    const rowCloseStart = openEnd + rm.index + rm[0].lastIndexOf('</tr')
    const rowEnd = openEnd + rm.index + rm[0].length
    const rowIndex = rows.length
    const content = rm[1] ?? ''
    const cells: HtmlCellInfo[] = []
    const cellRe = /<(th|td)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi
    let cm: RegExpExecArray | null
    let col = 0
    let next: number[] = []
    while ((cm = cellRe.exec(content))) {
      while ((carry[col] ?? 0) > 0) col++
      const tag = cm[1]!.toLowerCase()
      const attrs = cm[2] ?? ''
      const csRaw = Number(/\bcolspan\s*=\s*["']?(\d+)/i.exec(attrs)?.[1] ?? 1)
      const rsRaw = Number(/\browspan\s*=\s*["']?(\d+)/i.exec(attrs)?.[1] ?? 1)
      const colspan = Math.max(1, Math.min(64, Number.isFinite(csRaw) ? csRaw : 1))
      const rowspan = Math.max(1, Math.min(64, Number.isFinite(rsRaw) ? rsRaw : 1))
      const start = rowOpenEnd + cm.index
      const openEndCell = start + cm[0].indexOf('>') + 1
      const innerText = cm[3] ?? ''
      const closeStartCell = start + cm[0].lastIndexOf('</')
      const end = start + cm[0].length
      const contentStartCell = openEndCell
      const contentEndCell = contentStartCell + innerText.length
      cells.push({
        tag,
        attrs,
        row: rowIndex,
        cellIndex: cells.length,
        start,
        openEnd: openEndCell,
        closeStart: closeStartCell,
        end,
        contentStart: contentStartCell,
        contentEnd: contentEndCell,
        colspan,
        rowspan,
        col,
      })
      if (rowspan > 1) {
        for (let k = 0; k < colspan; k++) next[col + k] = Math.max(next[col + k] ?? 0, rowspan - 1)
      }
      col += colspan
      cols = Math.max(cols, col)
    }
    for (let c = 0; c < carry.length; c++) {
      const n = carry[c] ?? 0
      if (n > 1) next[c] = Math.max(next[c] ?? 0, n - 1)
    }
    carry = next
    next = []
    rows.push({ index: rowIndex, start: rowStart, openEnd: rowOpenEnd, closeStart: rowCloseStart, end: rowEnd, cells })
  }
  return { openStart, openEnd, closeStart, closeEnd, cols: Math.max(1, cols), rows }
}

function removeHtmlRow(src: string, info: HtmlTableInfo, row: HtmlRowInfo): string {
  const edits: { start: number; end: number; text: string }[] = []
  // 1) 上方跨过被删行的 rowspan 收缩（删“被覆盖的行”）。
  for (const r of info.rows) {
    if (r.index >= row.index) continue
    for (const c of r.cells) {
      if (c.rowspan <= 1 || c.row + c.rowspan <= row.index) continue
      const ns = c.rowspan - 1
      const tag = src.slice(c.start, c.openEnd)
      const nextTag =
        ns > 1
          ? tag.replace(/\browspan\s*=\s*["']?\d+["']?/i, `rowspan="${ns}"`)
          : tag.replace(/\s*\browspan\s*=\s*["']?\d+["']?/i, '')
      edits.push({ start: c.start, end: c.openEnd, text: nextTag })
    }
  }
  // 2) 被删行自己拥有 rowspan>1 的单元格：下方原本被它覆盖的行会少格左移（F-07）。
  //    在被覆盖的每个后续行、对应视觉列前补空 `<td></td>`；覆盖列数 = colspan，逐列补。
  for (const c of row.cells) {
    if (c.rowspan <= 1) continue
    const lastCovered = Math.min(info.rows.length - 1, row.index + c.rowspan - 1)
    for (let rr = row.index + 1; rr <= lastCovered; rr++) {
      const tr = info.rows[rr]!
      const target = tr.cells.find((x) => x.col >= c.col)
      let at: number
      if (target) at = target.start
      else if (tr.cells.length) {
        const lastCell = tr.cells[tr.cells.length - 1]!
        at = lastCell.col + lastCell.colspan <= c.col ? lastCell.end : tr.openEnd
      } else at = tr.openEnd
      edits.push({ start: at, end: at, text: '<td></td>'.repeat(c.colspan) })
    }
  }
  // 3) 删除整行（含行尾换行；保留前后空白结构）
  let a = row.start
  while (a > 0 && (src[a - 1] === ' ' || src[a - 1] === '\t')) a--
  let b = row.end
  if (src[b] === '\r') b++
  if (src[b] === '\n') b++
  edits.push({ start: a, end: b, text: '' })
  edits.sort((x, y) => y.start - x.start || y.end - x.end)
  let out = src
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end)
  return out
}

function htmlAddRow(src: string): string {
  if (!isHtmlTable(src)) return src
  const info = parseHtmlTable(src)
  if (!info) return src
  const cols = Math.max(1, info.cols)
  const row = `<tr>${'<td></td>'.repeat(cols)}</tr>`
  const body = src.slice(info.openEnd, info.closeStart)
  const tbodyRe = /<\/tbody\s*>/gi
  let last: RegExpExecArray | null = null
  let m: RegExpExecArray | null
  while ((m = tbodyRe.exec(body))) last = m
  const at = last ? info.openEnd + last.index : info.closeStart
  const before = src.slice(0, at)
  const after = src.slice(at)
  const nl = eolOf(src)
  const sep = before.endsWith('\n') ? '' : nl
  return `${before}${sep}${row}${nl}${after}`
}

/** 插列的视觉列目标：边界落在任意跨列单元格内部时，挪到这些跨列格之后的最大列尾（F-09）。 */
function htmlInsertBoundary(info: HtmlTableInfo, col: number): number {
  const req = Math.max(0, Number.isFinite(col) ? Math.floor(col) : 0)
  let boundary = Math.min(info.cols, req + 1)
  for (let again = true; again; ) {
    again = false
    for (const row of info.rows) {
      for (const c of row.cells) {
        if (c.col < boundary && boundary < c.col + c.colspan) {
          boundary = c.col + c.colspan
          again = true
        }
      }
    }
  }
  return Math.min(info.cols, boundary)
}

/** `tableInsertColAt` 对应的新列视觉列号（0-based）：main.ts 的 caret 回调按它定位新格（F-09）。 */
export function tableInsertColTarget(src: string, col: number): number {
  if (isHtmlTable(src)) {
    const info = parseHtmlTable(src)
    return info ? htmlInsertBoundary(info, col) : 0
  }
  if (!isTable(src)) return 0
  const width = Math.max(1, ...mdRows(src, true).map((r) => r.cells.length))
  const req = Number.isFinite(col) ? Math.floor(col) : 0
  return Math.max(0, Math.min(width - 1, req)) + 1
}

function htmlInsertCol(src: string, col: number): string {
  if (!isHtmlTable(src)) return src
  const info = parseHtmlTable(src)
  if (!info || !info.rows.length) return src
  const boundary = htmlInsertBoundary(info, col)
  const inserts: { at: number; html: string }[] = []
  for (const row of info.rows) {
    // 统一插在首个「视觉列 >= boundary」的格之前；跨列格不会被劈开（boundary 已避开其内部）。
    let k = row.cells.findIndex((c) => c.col >= boundary)
    if (k < 0) k = row.cells.length
    const hasTh = row.cells.some((c) => c.tag === 'th') || (row.cells.length === 0 && row.index === 0 && info.rows.some((r) => r.cells.some((c) => c.tag === 'th')))
    const cellHtml = hasTh ? '<th></th>' : '<td></td>'
    const at = k < row.cells.length ? row.cells[k]!.start : row.cells.length ? row.cells[row.cells.length - 1]!.end : row.openEnd
    inserts.push({ at, html: cellHtml })
  }
  inserts.sort((a, b) => b.at - a.at)
  let out = src
  for (const ins of inserts) out = out.slice(0, ins.at) + ins.html + out.slice(ins.at)
  // 列宽（colgroup + mo-cols 注释）随新列平移：新空列占 0，原宽度留给原列（F-08）。
  const existingWidths = tableColWidths(src)
  const cgRe = /<colgroup\b[^>]*>([\s\S]*?)<\/colgroup\s*>/i
  const cg = cgRe.exec(out)
  if (cg) {
    const inner = cg[1] ?? ''
    const colMatches = [...inner.matchAll(/<col\b[^>]*>/gi)]
    const atCol = Math.min(boundary, colMatches.length)
    const pos = atCol < colMatches.length ? colMatches[atCol]!.index! : inner.length
    const newInner = inner.slice(0, pos) + '<col>' + inner.slice(pos)
    out = out.slice(0, cg.index) + `<colgroup>${newInner}</colgroup>` + out.slice(cg.index + cg[0].length)
  }
  if (existingWidths.length) {
    const widths = [...existingWidths]
    widths.splice(Math.min(boundary, widths.length), 0, 0)
    const hadNl = /\r?\n$/.test(src)
    out = writeTrailingCols(out, widths, hadNl)
  }
  return out
}

function eolOf(src: string): string {
  return src.includes('\r\n') ? '\r\n' : '\n'
}

function htmlSetColWidth(src: string, col: number, w: number): string {
  if (!isHtmlTable(src)) return src
  const info = parseHtmlTable(src)
  if (!info) return src
  const tail = trailingCols(src, info.closeEnd)
  // 只删表尾的列宽注释；表格单元格/内部字面 `<!-- mo-cols -->` 保留（F-11）。
  let body = (tail ? src.slice(0, tail.start) : src).replace(/\s+$/, '')
  const existing = tableColWidths(src)
  const cgRe = /<colgroup\b[^>]*>([\s\S]*?)<\/colgroup\s*>/i
  const cgMatch = cgRe.exec(body)
  const colgroupCols = ((cgMatch?.[1] ?? '').match(/<col\b/gi) ?? []).length
  const c = Math.max(0, Number.isFinite(col) ? Math.floor(col) : 0)
  const cols = Math.max(info.cols, existing.length, colgroupCols, c + 1)
  const widths = Array.from({ length: cols }, (_, i) => existing[i] || 0)
  widths[c] = w
  const group = `<colgroup>${widths.map((x) => (x ? `<col style="width:${x}px">` : '<col>')).join('')}</colgroup>`
  if (cgMatch) {
    body = body.replace(cgRe, group)
  } else {
    const at = info.openEnd
    body = `${body.slice(0, at)}${eolOf(src)}${group}${body.slice(at)}`
  }
  return `${body}${eolOf(src)}<!-- mo-cols: ${widths.join(',')} -->`
}

// --- 合并：单元格内联 Markdown → 安全 HTML -------------------------------------

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/** 普通文本转义，但保留合法 HTML 实体（`&amp;` 不二次转义成字面）。 */
function escText(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (ch === '&') {
      const m = /^&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});/.exec(s.slice(i))
      if (m) {
        out += m[0]
        i += m[0].length - 1
        continue
      }
      out += '&amp;'
    } else if (ch === '<') out += '&lt;'
    else if (ch === '>') out += '&gt;'
    else if (ch === '"') out += '&quot;'
    else if (ch === "'") out += '&#39;'
    else out += ch
  }
  return out
}

function decodeEntitiesForCheck(s: string): string {
  return s
    .replace(/&#(x[0-9a-f]+|\d+);?/gi, (_, n: string) => {
      const code = n[0]?.toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : parseInt(n, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&colon;/gi, ':')
    .replace(/&(?:tab|newline);/gi, '')
}

function safeUrl(url: string, image = false): string | null {
  const u = url.trim()
  if (!u) return null
  const probe = decodeEntitiesForCheck(u).replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase()
  if (!probe) return null
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(probe)
  if (scheme) {
    if (image && /^data:image\/(?:png|jpe?g|gif|webp|bmp);/.test(probe)) return u
    if (!/^(?:https?|mailto|tel|ftp)$/.test(scheme[1]!)) return null
  }
  return u
}

function unescapeMd(s: string): string {
  return s.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1')
}

function attrValue(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
  const m = re.exec(attrs)
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null
}

const RAW_INLINE_TAGS = new Set(['br', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'strike', 'code', 'mark', 'sub', 'sup', 'kbd', 'small', 'a', 'img'])
const RAW_TAG = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^<>]*?)?)(\/?)>/

/** 只放行编辑器自己会写的安全行内标签/属性；其它原始 HTML 一律转义，防 XSS 与破表。 */
function sanitizeHtmlTag(raw: string): string | null {
  const m = RAW_TAG.exec(raw)
  if (!m) return null
  const closing = m[1] === '/'
  const tag = m[2]!.toLowerCase()
  const attrs = m[3] ?? ''
  if (!RAW_INLINE_TAGS.has(tag)) return null
  if (tag === 'br') return closing ? '' : '<br>'
  if (tag === 'a') {
    if (closing) return '</a>'
    const href = attrValue(attrs, 'href')
    const title = attrValue(attrs, 'title')
    const name = attrValue(attrs, 'name')
    const safe = href != null ? safeUrl(unescapeMd(href)) : null
    if (safe == null) {
      // 无 href 的锚点：保留安全的 name（comrak 的 `<a name="x">y</a>` 不再只剩悬空闭标签）。
      if (name != null && name.trim() !== '') return `<a name="${escText(name)}">`
      return ''
    }
    return `<a href="${escText(safe)}"${title != null ? ` title="${escText(title)}"` : ''}>`
  }
  if (tag === 'img') {
    if (closing) return ''
    const src = attrValue(attrs, 'src')
    const alt = attrValue(attrs, 'alt') ?? ''
    const safe = src != null ? safeUrl(unescapeMd(src), true) : null
    if (safe == null) return escText(alt)
    const w = attrValue(attrs, 'width')
    const wn = w && /^\d{1,4}$/.test(w.trim()) ? w.trim() : ''
    return `<img src="${escText(safe)}" alt="${escText(alt)}"${wn ? ` width="${wn}"` : ''}>`
  }
  return `${closing ? '</' : '<'}${tag}>`
}

function readBracket(s: string, i: number): { text: string; end: number } | null {
  let depth = 0
  for (let j = i; j < s.length; j++) {
    if (s[j] === '\\') {
      j++
      continue
    }
    if (s[j] === '[') depth++
    else if (s[j] === ']') {
      depth--
      if (depth === 0) return { text: s.slice(i + 1, j), end: j + 1 }
    }
  }
  return null
}

function readLinkDest(s: string, i: number): { url: string; title: string; end: number } | null {
  let j = i + 1
  let title = ''
  while (j < s.length && /\s/.test(s[j]!)) j++
  let url = ''
  if (s[j] === '<') {
    j++
    while (j < s.length && s[j] !== '>') {
      if (s[j] === '\\' && j + 1 < s.length) {
        url += s[j]! + s[j + 1]!
        j += 2
        continue
      }
      url += s[j]
      j++
    }
    if (s[j] !== '>') return null
    j++
  } else {
    let depth = 0
    while (j < s.length) {
      const c = s[j]!
      if (c === '\\' && j + 1 < s.length) {
        url += c + s[j + 1]!
        j += 2
        continue
      }
      if (c === '(') {
        depth++
        url += c
        j++
        continue
      }
      if (c === ')') {
        if (depth === 0) break
        depth--
        url += c
        j++
        continue
      }
      if (/\s/.test(c)) break
      url += c
      j++
    }
  }
  while (j < s.length && /\s/.test(s[j]!)) j++
  if (s[j] === '"' || s[j] === "'" || s[j] === '(') {
    const close = s[j] === '(' ? ')' : s[j]
    j++
    while (j < s.length && s[j] !== close) {
      if (s[j] === '\\' && j + 1 < s.length) {
        const nxt = s[j + 1]!
        // 与 Markdown 转义一致：标点转义还原成字面（`\"` → `"`），其余保留反斜杠。
        title += /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(nxt) ? nxt : '\\' + nxt
        j += 2
        continue
      }
      title += s[j]
      j++
    }
    if (s[j] === close) j++
    while (j < s.length && /\s/.test(s[j]!)) j++
  }
  if (s[j] !== ')') return null
  return { url, title, end: j + 1 }
}

/** 图片 alt 的纯文本形态：与 comrak 对齐——去掉强调/删除线/代码/链接标记，还原 `\|` 等转义，实体保留。 */
function mdAltText(s: string): string {
  return mdInlineToHtml(s, true)
}

/** 轻量但覆盖编辑器常见写法的单元格内联 Markdown → HTML（合并后仍是渲染结果，不是字面源码）；`plain` 输出纯文本。 */
function mdInlineToHtml(s: string, plain = false): string {
  const len = s.length
  let out = ''
  let i = 0
  let anchors = 0
  while (i < len) {
    const ch = s[i]!
    // 反斜杠转义：\| \* \[ \` 等 → 字面
    if (ch === '\\' && i + 1 < len && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(s[i + 1]!)) {
      out += escText(s[i + 1]!)
      i += 2
      continue
    }
    // 行内代码：内部全部字面
    if (ch === '`') {
      let n = 1
      while (s[i + n] === '`') n++
      let j = i + n
      let found = -1
      while (j < len) {
        if (s[j] === '`') {
          let k = j
          while (s[k] === '`') k++
          if (k - j === n) {
            found = j
            break
          }
          j = k
        } else j++
      }
      if (found >= 0) {
        let code = s.slice(i + n, found).replace(/\n/g, ' ')
        // GFM 表格里代码跨度内的字面竖线也必须写成 \|（否则先被分格）；渲染时还原为 |。
        code = code.replace(/\\\|/g, '|')
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) code = code.slice(1, -1)
        out += plain ? escHtml(code) : `<code>${escHtml(code)}</code>`
        i = found + n
        continue
      }
      out += escText('`'.repeat(n))
      i += n
      continue
    }
    // 图片 ![alt](url){width=240}
    if (ch === '!' && s[i + 1] === '[') {
      const br = readBracket(s, i + 1)
      if (br && br.end < len && s[br.end] === '(') {
        const dest = readLinkDest(s, br.end)
        if (dest) {
          let end = dest.end
          let width = ''
          const wm = /^\{width=(\d+)\}/.exec(s.slice(end))
          if (wm) {
            width = wm[1]!
            end += wm[0].length
          }
          const url = safeUrl(unescapeMd(dest.url), true)
          if (plain) out += mdAltText(br.text)
          else if (url) out += `<img src="${escText(url)}" alt="${mdAltText(br.text)}"${width ? ` width="${width}"` : ''}>`
          else out += mdAltText(br.text)
          i = end
          continue
        }
      }
      out += '!'
      i++
      continue
    }
    // 链接 / 双链文本：[[...]] 留给 enhanceWikilinks 在 DOM 上收成可点双链
    if (ch === '[') {
      if (s[i + 1] === '[') {
        const end = s.indexOf(']]', i + 2)
        if (end > i + 2) {
          // GFM 表格里双链别名写作 `[[Note\|alias]]`；渲染时还原 `\|`，否则 enhanceWikilinks 目标变 `Note\`。
          out += escText(unescapeMd(s.slice(i, end + 2)))
          i = end + 2
          continue
        }
      }
      const br = readBracket(s, i)
      if (br && br.end < len && s[br.end] === '(') {
        const dest = readLinkDest(s, br.end)
        if (dest) {
          const url = safeUrl(unescapeMd(dest.url))
          if (plain) out += mdInlineToHtml(br.text, true)
          else if (url) {
            const title = dest.title ? ` title="${escText(unescapeMd(dest.title))}"` : ''
            out += `<a href="${escText(url)}"${title}>`
            anchors++
            out += mdInlineToHtml(br.text)
            anchors--
            out += '</a>'
          } else out += mdInlineToHtml(br.text)
          i = dest.end
          continue
        }
      }
      out += '['
      i++
      continue
    }
    // 原始行内 HTML：只放行白名单，<br>/<mark> 等保留；其它转义
    if (ch === '<') {
      const m = RAW_TAG.exec(s.slice(i))
      if (m) {
        if (plain) {
          out += escText(m[0])
          i += m[0].length
          continue
        }
        const clean = sanitizeHtmlTag(m[0])
        if (clean != null) {
          if (clean === '</a>') {
            // 只关掉真实输出过的开标签：不安全的 `<a href=javascript:>` 不能留悬空 `</a>`。
            if (anchors > 0) {
              out += clean
              anchors--
            }
          } else {
            if (clean.startsWith('<a ')) anchors++
            out += clean
          }
          i += m[0].length
          continue
        }
      }
      out += '&lt;'
      i++
      continue
    }
    // 强调 / 删除线 / 高亮
    if (ch === '*' || ch === '_' || ch === '~' || ch === '=') {
      let run = 1
      while (s[i + run] === ch) run++
      const emLike = ch === '*' || ch === '_'
      const strike = ch === '~'
      // comrak：单个或两个 `~` 是删除线；3+ 个波浪线整体当字面（`~~~x~~~` 不是 del）。
      if (strike && run > 2) {
        out += escText(ch.repeat(run))
        i += run
        continue
      }
      const valid = emLike || (strike ? run <= 2 : run === 2)
      const mrun = emLike ? run : strike ? run : 2
      const openerOk =
        valid &&
        i + mrun < len &&
        !/\s/.test(s[i + mrun]!) &&
        (ch !== '_' || i === 0 || !/[A-Za-z0-9]/.test(s[i - 1]!))
      if (openerOk) {
        let j = i + mrun
        let close = -1
        while (j < len) {
          if (s[j] === '\\') {
            j += 2
            continue
          }
          if (s[j] === '`') {
            let n = 1
            while (s[j + n] === '`') n++
            let k = j + n
            while (k < len) {
              if (s[k] === '`') {
                let q = k
                while (s[q] === '`') q++
                if (q - k === n) {
                  k = q
                  break
                }
                k = q
              } else k++
            }
            j = k
            continue
          }
          if (s[j] === ch) {
            let k = j
            while (s[k] === ch) k++
            const clen = k - j
            const closes =
              j > i + mrun &&
              !/\s/.test(s[j - 1]!) &&
              (ch !== '_' || k >= len || !/[A-Za-z0-9]/.test(s[k]!)) &&
              (emLike ? (mrun === 1 ? clen === 1 : clen >= mrun) : strike ? clen === mrun : clen >= mrun)
            if (closes) {
              close = j
              break
            }
            j = k
            continue
          }
          j++
        }
        if (close > i + mrun) {
          const inner = mdInlineToHtml(s.slice(i + mrun, close), plain)
          if (plain) out += inner
          else if (ch === '~') out += `<del>${inner}</del>`
          else if (ch === '=') out += `<mark>${inner}</mark>`
          else if (mrun >= 3) out += `<strong><em>${inner}</em></strong>`
          else if (mrun === 2) out += `<strong>${inner}</strong>`
          else out += `<em>${inner}</em>`
          i = close + mrun
          continue
        }
      }
      out += escText(ch)
      i++
      continue
    }
    // HTML 实体保持；裸 & 转义
    if (ch === '&') {
      const m = /^&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});/.exec(s.slice(i))
      if (m) {
        out += m[0]
        i += m[0].length
        continue
      }
      out += '&amp;'
      i++
      continue
    }
    out += escText(ch)
    i++
  }
  return out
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
  while ((m = re.exec(src))) out.push({ url: m[1]!.trim(), width: Number(m[2]) })
  const img = /<img\b[^>]*>/gi
  let tag: RegExpExecArray | null
  while ((tag = img.exec(src))) {
    const url = /\ssrc\s*=\s*["']([^"']+)["']/i.exec(tag[0])?.[1]
    const width = /\swidth\s*=\s*["']?(\d+)/i.exec(tag[0])?.[1]
    if (url && width) out.push({ url, width: Number(width) })
  }
  return out
}

/** 光标所在数据单元格的序号（不含分隔行/列宽注释）。不在单元格里返回 -1。 */
export function tableDataIndex(src: string, at: number): number {
  const cells = tableCells(src).filter((c) => !c.sep)
  return cells.findIndex((c) => at >= c.start && at <= c.end)
}

/** 光标所在视觉列号（0-based）；ragged 行按本行格序号算。 */
export function tableColIndex(src: string, at: number): number {
  if (!isTable(src)) return 0
  for (const row of mdRows(src, false)) {
    for (let c = 0; c < row.cells.length; c++) {
      const r = row.cells[c]!
      if (at >= row.lineStart + r.start && at <= row.lineStart + r.end) return c
    }
  }
  return 0
}

/** 列宽写在表后的注释里（合并后的 HTML 表也保留该注释，或退而读 `<colgroup>`）。占位 0 不丢。 */
export function tableColWidths(src: string): number[] {
  // 只认表尾整行注释：数据格内/表前的 `<!-- mo-cols -->` 不是列宽（F-11）。
  const end = tableEndOffset(src)
  const tail = end != null ? trailingCols(src, end) : null
  if (tail) return tail.values
  if (isHtmlTable(src)) {
    const cg = /<colgroup\b[^>]*>([\s\S]*?)<\/colgroup\s*>/i.exec(src)
    if (!cg) return []
    const out: number[] = []
    const colRe = /<col\b[^>]*>/gi
    let c: RegExpExecArray | null
    while ((c = colRe.exec(cg[1] ?? ''))) {
      const w = /\bwidth\s*[:=]\s*["']?(\d+)/i.exec(c[0])?.[1]
      out.push(w ? Number(w) : 0)
    }
    return out
  }
  return []
}

export function tableSetColWidth(src: string, col: number, px: number): string {
  const w = Math.max(48, Math.min(1200, Math.round(px)))
  if (isHtmlTable(src)) return htmlSetColWidth(src, col, w)
  if (!isTable(src)) return src
  const c = Math.max(0, Number.isFinite(col) ? Math.floor(col) : 0)
  const sepLines = src.split('\n')
  let pipeRows = 0
  let sep = ''
  for (const line of sepLines) {
    if (!line.includes('|') || MO_COLS_LINE.test(line)) continue
    if (pipeRows === 1 && isSep(line)) {
      sep = line
      break
    }
    pipeRows++
  }
  const sepCols = sep ? [...sep.matchAll(/:?-+:?/g)].length : 0
  const rows = mdRows(src, false)
  const cols = Math.max(sepCols, c + 1, ...rows.map((r) => r.cells.length))
  const current = tableColWidths(src)
  const widths = Array.from({ length: Math.max(cols, c + 1) }, (_, i) => current[i] || 0)
  widths[c] = w
  let pRows = 0
  const body = src
    .split('\n')
    .map((line) => {
      if (!line.includes('|') || MO_COLS_LINE.test(line)) return line
      const hit = pRows === 1 && isSep(line)
      pRows++
      if (!hit) return line
      return line.replace(/:?-+:?/g, (m) => {
        const left = m.startsWith(':')
        const right = m.endsWith(':')
        return `${left ? ':' : ''}---${right ? ':' : ''}`
      })
    })
    .join('\n')
  // 只删/重写表尾列宽注释；数据格里的字面 `<!-- mo-cols -->` 原样保留（F-11）。
  return writeTrailingCols(body, widths, false)
}

/**
 * 把矩形区域并成一个单元格，整表改成 HTML（Markdown 表格没有合并）。
 * 单元格 Markdown 内联转成安全 HTML；表头行保留 `<th>`；分隔行的对齐保留到单元格 `style`；
 * colspan/rowspan 保留；被 rowspan 完全覆盖的行不输出空 `<tr>`；列宽保留为 `<colgroup>` + 注释。
 */
export function tableMerge(src: string, r0: number, c0: number, r1: number, c1: number): string {
  if (isHtmlTable(src) || !isTable(src)) return src
  const rows: string[][] = []
  let sepCells: string[] = []
  let pipeRows = 0
  for (const line of src.split('\n')) {
    if (!line.includes('|') || MO_COLS_LINE.test(line)) continue
    const sep = pipeRows === 1 && isSep(line)
    pipeRows++
    if (sep) {
      if (!sepCells.length) sepCells = rowCellTexts(line)
      continue
    }
    const parts = rowCellTexts(line)
    if (parts.length) rows.push(parts)
  }
  const header = rows[0]
  if (!header || !rows.length) return src
  const cols = Math.max(1, header.length, sepCells.length, ...rows.map((r) => r.length))
  const top = Math.max(0, Math.min(r0, r1))
  const bottom = Math.min(rows.length - 1, Math.max(r0, r1))
  const left = Math.max(0, Math.min(c0, c1))
  const right = Math.min(cols - 1, Math.max(c0, c1))
  if (top > bottom || left > right) return src
  const align = sepCells.map((t) => {
    const x = t.trim()
    if (/^:.*:$/.test(x)) return 'center'
    if (/^:/.test(x)) return 'left'
    if (/:$/.test(x)) return 'right'
    return ''
  })
  const widths = tableColWidths(src)
  const alignAttr = (c: number) => (align[c] ? ` style="text-align:${align[c]}"` : '')
  const rowHtml = (r: number, tag: 'th' | 'td'): string => {
    let out = ''
    for (let c = 0; c < cols; c++) {
      const inside = r >= top && r <= bottom && c >= left && c <= right
      if (inside && !(r === top && c === left)) continue
      let attrs = ''
      if (r === top && c === left) {
        const cs = right - left + 1
        // 整行宽合并时被 rowspan 完全覆盖的行不输出（见下方循环）；rowspan 收窄为实际保留的行数，
        // 否则残留的 rowspan 会在之后“下方加一行”时吞掉新行。
        const rs = left === 0 && right === cols - 1 ? 1 : bottom - top + 1
        if (cs > 1) attrs += ` colspan="${cs}"`
        if (rs > 1) attrs += ` rowspan="${rs}"`
      }
      attrs += alignAttr(c)
      out += `<${tag}${attrs}>${mdInlineToHtml(rows[r]?.[c] ?? '')}</${tag}>`
    }
    return out
  }
  const nl = eolOf(src)
  let html = `<table>${nl}`
  if (widths.length) {
    const total = Math.max(cols, widths.length)
    const colsHtml = Array.from({ length: total }, (_, i) => {
      const w = widths[i] || 0
      return w ? `<col style="width:${w}px">` : '<col>'
    }).join('')
    html += `<colgroup>${colsHtml}</colgroup>${nl}`
  }
  // 跨 thead→tbody 的 rowspan 在浏览器里**不会跨行组生效**（实测 Chrome）：表头合并行若带
  // rowspan 进入数据行，下一行的剩余格会掉到第 0 列、压在合并格下面，整列错位。
  // 合并范围触及表头且 colspan/rowspan 跨入数据行时，改用单个 <tbody>：表头行保留 <th>，
  // 所有行在同一行组里，rowspan 才真正跨行（CSS 按 #content th 选择，不依赖 thead）。
  const fullWidth = left === 0 && right === cols - 1
  const crossHeaderRowspan = top === 0 && bottom >= 1 && !fullWidth
  if (crossHeaderRowspan) {
    html += `<tbody>${nl}<tr>${rowHtml(0, 'th')}</tr>${nl}`
    for (let r = 1; r < rows.length; r++) {
      const cells = rowHtml(r, 'td')
      if (cells) html += `<tr>${cells}</tr>${nl}`
    }
    html += `</tbody>${nl}`
  } else {
    html += `<thead>${nl}<tr>${rowHtml(0, 'th')}</tr>${nl}</thead>${nl}`
    let body = ''
    for (let r = 1; r < rows.length; r++) {
      const cells = rowHtml(r, 'td')
      // 整行都被 rowspan 覆盖时不输出空 <tr></tr>
      if (cells) body += `<tr>${cells}</tr>${nl}`
    }
    if (body) html += `<tbody>${nl}${body}</tbody>${nl}`
  }
  html += '</table>'
  if (widths.length) html += `${nl}<!-- mo-cols: ${widths.join(',')} -->`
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
