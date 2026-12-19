/**
 * M1 虚拟化：高度估算器 + 虚拟滚动器。
 *
 * 三件事：
 * 1. **估算器**：块没渲染过之前，用「类型 + 行数 + 字符数」估一个高度。
 *    估不准没关系，渲染后用真实高度替换——但**估算误差会累积**
 *    （12,916 个块每个偏 12 px，滚动条就差 155,000 px），所以必须认真估。
 * 2. **虚拟滚动**：只把视口附近的块挂进 DOM，其余用 spacer 占位。
 * 3. **锚点修正**：块渲染后真实高度变了，如果这块在锚点之上，
 *    视口要同步补偿，否则滚动过程中内容会往上跳。
 */

/** 块类型编码——必须与 Rust 侧 `src-tauri/src/app/files.rs` 的 `kind` 模块一致。 */
export const KIND = {
  PARAGRAPH: 0,
  H1: 1,
  H2: 2,
  H3: 3,
  H4: 4,
  CODE: 5,
  HTML: 6,
  LIST: 7,
  QUOTE: 8,
  RULE: 9,
  TABLE: 10,
  OTHER: 11,
  /** 引用式链接定义行（`[label]: url`）。 */
  REFDEF: 12,
  /** 警告框 / callout（`> [!NOTE]`）。 */
  ALERT: 13,
} as const

export type BlockMeta = {
  kind: number
  lines: number
  chars: number
  /** 块起点的**全局** UTF-16 偏移（Rust 侧算好，前端直接加）。 */
  u16_start: number
  /** 块起始行号（1-based，Rust 侧算好；上下文栏显示“第 N 行”用）。 */
  start_line: number
  /**
   * 以下为 Rust 侧新增的估算字段（旧后端没有时全部可选，公式回退到 chars/lines）：
   * - est_chars：可见文本字符纯计数（中文/英文/数字各 1，URL/标记/图片 alt 不计；Table 为最大单元格可见字符数）。
   * - list_items / list_depth：列表项数与最大嵌套深度。
   * - table_cols / max_cell_chars：表格列数与最大单元格可见字符数。
   */
  est_chars?: number
  list_items?: number
  list_depth?: number
  table_cols?: number
  max_cell_chars?: number
  /**
   * 以下为 round-3 新增的「渲染后」估算字段（旧后端没有时全部可选，公式回退旧行为）：
   * - front_matter：块是 front matter（kind 仍为 CODE；默认折叠 ≈27px）。
   * - list_loose / list_item_chars / list_code_lines：列表是否松散、每个顶层项可见字符、列表内代码行数。
   * - table_rows / table_row_chars / table_row_breaks / table_col_chars：表格渲染行数（含表头）、
   *   每行单格最大可见字符、每行单格最大 <br> 数、每视觉列最大可见字符。
   * - html_table：HtmlBlock 是一张 <table>（同样填 table_* 字段）。
   * - para_chars：Quote / Alert 每个直接段落的可见字符数（Alert 不含标题）。
   * - has_media：块源码含图片；只用于标定时排除媒体段（高度仍按可见文本估）。
   */
  front_matter?: boolean
  list_loose?: boolean
  list_item_chars?: number[]
  list_code_lines?: number
  table_rows?: number
  table_row_chars?: number[]
  table_row_breaks?: number[]
  table_col_chars?: number[]
  html_table?: boolean
  para_chars?: number[]
  has_media?: boolean
}

/**
 * 窗口之后的块共用一个平移量，不逐个改对象。
 * 连续在同一处打字时，这一下是 O(1)，不再扫后面几万个块。
 */
export type U16Adjust = { from: number; bias: number }

export function clipU16(blocks: BlockMeta[], adj: U16Adjust, tail: number) {
  if (adj.bias === 0 || adj.from >= tail) return
  const end = Math.min(tail, blocks.length)
  for (let i = adj.from; i < end; i++) blocks[i].u16_start += adj.bias
  adj.from = tail
}

export function noteU16Splice(adj: U16Adjust, indexShift: number) {
  if (adj.bias !== 0) adj.from += indexShift
}

export function foldU16(blocks: BlockMeta[], adj: U16Adjust, from: number, delta: number) {
  if (delta === 0) return
  if (adj.bias === 0) {
    adj.from = from
    adj.bias = delta
    return
  }
  if (from === adj.from) {
    adj.bias += delta
    return
  }
  if (from > adj.from) {
    const end = Math.min(from, blocks.length)
    for (let i = adj.from; i < end; i++) blocks[i].u16_start += adj.bias
    adj.from = from
    adj.bias += delta
    return
  }
  for (let i = adj.from; i < blocks.length; i++) blocks[i].u16_start += adj.bias
  adj.from = from
  adj.bias = delta
}

export function flushU16(blocks: BlockMeta[], adj: U16Adjust) {
  if (adj.bias === 0) return
  for (let i = Math.max(0, adj.from); i < blocks.length; i++) blocks[i].u16_start += adj.bias
  adj.bias = 0
}

export function readU16(blocks: BlockMeta[], adj: U16Adjust, i: number): BlockMeta | undefined {
  const m = blocks[i]
  if (!m) return
  if (adj.bias !== 0 && i >= adj.from) {
    // 展开复制：Rust 新加的估算字段（est_chars/list_items/...）在 U16 平移后不能丢。
    return { ...m, u16_start: m.u16_start + adj.bias }
  }
  return m
}

/** 和 `foldU16` 同一套下标规则，作用在数字数组上（块的像素偏移表）。 */
export function foldNum(values: number[], adj: U16Adjust, from: number, delta: number) {
  if (delta === 0) return
  if (adj.bias === 0) {
    adj.from = from
    adj.bias = delta
    return
  }
  if (from === adj.from) {
    adj.bias += delta
    return
  }
  if (from > adj.from) {
    const end = Math.min(from, values.length)
    for (let i = adj.from; i < end; i++) values[i] += adj.bias
    adj.from = from
    adj.bias += delta
    return
  }
  for (let i = adj.from; i < values.length; i++) values[i] += adj.bias
  adj.from = from
  adj.bias = delta
}

export function readNum(values: number[], adj: U16Adjust, i: number): number {
  const v = values[i] ?? 0
  return adj.bias !== 0 && i >= adj.from ? v + adj.bias : v
}

export type FetchBlocks = (from: number, count: number) => Promise<string[]>
/** 块挂载后的回调（前端渲染的重元素：KaTeX / mermaid）。 */
export type OnMount = (el: HTMLElement, index: number) => void

/**
 * 高度估算的运行时排版指标：由 `calibrate()` 从真实 CSS 计算值读入。
 * 阅读设置改字号/行距/段距后必须重新标定，不能再用写死的 16×1.8。
 */
export type EstimateMetrics = {
  /** 正文行高（--md-line-h 的真实 px） */
  lineH: number
  /** 段间距（--md-gap 的真实 px） */
  gap: number
  /** 代码块行高（--md-code-line-h 的真实 px） */
  codeLineH: number
  /** 正文字号 px（表格/警告框等固定字号块估算列宽用；缺省 16.5）。 */
  fontSize?: number
  /** 版心宽 px（--md-col-w 的真实 px；缺省 744）。 */
  colW?: number
}

export const DEFAULT_METRICS: EstimateMetrics = {
  lineH: 29.7,
  gap: 18,
  codeLineH: 13.5 * 1.72,
}
const OVERSCAN_PX = 1500 // 视口上下各多挂载多少 px

// 表格固定 14.5px/1.7、单元格 padding 7+7 + 底边 1px；块底 margin 22。
const TABLE_FONT = 14.5
const TABLE_LINE_H = TABLE_FONT * 1.7
const TABLE_ROW_PAD = 14 + 1
const TABLE_MARGIN = 22
// 原始 HTML 文本继承 body 15px/1.5、无段距。
const HTML_FONT = 15
const HTML_LINE_H = HTML_FONT * 1.5

/**
 * 按内容比例估每列可容纳的字符数（复刻 Chrome auto table layout 的列宽分配）：
 * - 各列 max-content 之和 ≤ 表宽：剩余宽按 max-content 占比分给每列；
 * - 放不下：从 min-content（1 个汉字 + 内边距）起，按 (max-min) 占比压缩。
 * 旧后端没有 table_col_chars 时退回等宽列。
 */
function tableColumnCpl(b: BlockMeta, cols: number, colW: number): number[] {
  const equal = Math.max(4, (colW / cols - (28 * (cols - 1)) / cols) / TABLE_FONT)
  const colChars = b.table_col_chars
  if (!colChars || colChars.length !== cols) return Array.from({ length: cols }, () => equal)
  const rows = b.table_rows ?? 0
  const rowChars = b.table_row_chars ?? []
  const rowBreaks = b.table_row_breaks ?? []
  const pad = (i: number) => (i === 0 ? 0 : 28)
  // max-content 取列内最宽的一行：带 <br> 的单元格最宽行 ≈ 总字符 / 行数（有普通单元格时不缩）。
  const maxChars = colChars.map((max, i) => {
    let hasPlain = false
    let brPeak = 0
    for (let r = 0; r < rows && r < rowChars.length; r++) {
      if (rowChars[r] !== max || max <= 0) continue
      const br = rowBreaks[r] ?? 0
      if (br > 0) brPeak = Math.max(brPeak, Math.ceil(max / (br + 1)))
      else hasPlain = true
    }
    return !hasPlain && brPeak > 0 ? brPeak : Math.max(0, max)
  })
  const maxOuter = maxChars.map((n, i) => n * TABLE_FONT + pad(i))
  const minOuter = colChars.map((n, i) => (n > 0 ? TABLE_FONT : 0) + pad(i))
  const sumMax = maxOuter.reduce((a, v) => a + v, 0)
  const sumMin = minOuter.reduce((a, v) => a + v, 0)
  let widths: number[]
  if (sumMax <= colW) {
    widths = maxOuter.map((v) => (sumMax > 0 ? v + ((colW - sumMax) * v) / sumMax : colW / cols))
  } else if (sumMin >= colW) {
    widths = minOuter.map((v) => (sumMin > 0 ? (v / sumMin) * colW : colW / cols))
  } else {
    const room = colW - sumMin
    const span = sumMax - sumMin
    widths = maxOuter.map((v, i) => (span > 0 ? minOuter[i] + (room * (v - minOuter[i])) / span : colW / cols))
  }
  return widths.map((w, i) => Math.max(1, (w - pad(i)) / TABLE_FONT))
}

/**
 * 表格高度：有新字段时逐行估算（每行用能容纳该行最长单元格的列宽折行），
 * 否则退回旧的「等宽列 + 全局最长单元格套每一行」公式（兼容旧后端与旧单测）。
 */
function estimateTableHeight(b: BlockMeta, m: EstimateMetrics): number {
  const colW = m.colW ?? 744
  const cols = Math.max(1, b.table_cols || b.table_col_chars?.length || 2)
  const rowChars = b.table_row_chars
  if (!b.table_rows || !rowChars || rowChars.length === 0) {
    const maxCell = Math.max(1, b.max_cell_chars ?? Math.max(0, b.est_chars ?? b.chars))
    const cellCpl = Math.max(4, (colW / cols - (28 * (cols - 1)) / cols) / TABLE_FONT)
    const cellLines = Math.max(1, Math.ceil(maxCell / cellCpl))
    const bodyRows = Math.max(0, b.lines - 2)
    return TABLE_LINE_H + TABLE_ROW_PAD + bodyRows * (cellLines * TABLE_LINE_H + TABLE_ROW_PAD) + TABLE_MARGIN
  }
  const rowBreaks = b.table_row_breaks ?? []
  const colCpl = tableColumnCpl(b, cols, colW)
  const colChars = b.table_col_chars && b.table_col_chars.length === cols ? b.table_col_chars : null
  let total = 0
  for (let r = 0; r < rowChars.length; r++) {
    const rc = rowChars[r] ?? 0
    const br = rowBreaks[r] ?? 0
    if (rc <= 0 && br <= 0) {
      // 空行没有行盒，只剩 padding + 底边（表头/数据行均如此）。
      total += TABLE_ROW_PAD
      continue
    }
    let driverCpl = colCpl[0]
    if (colChars) {
      let exact = -1
      let capable = -1
      for (let i = 0; i < cols; i++) {
        const peak = colChars[i] ?? 0
        // 行最大单元格的字符数通常等于它所在列的峰值：优先取「峰值恰等于本行」的列（取最窄的）。
        if (peak === rc && (exact < 0 || colCpl[i] < colCpl[exact])) exact = i
        // 否则取能容纳它的最窄列。
        if (peak >= rc && (capable < 0 || peak < (colChars[capable] ?? 0) || (peak === colChars[capable] && colCpl[i] < colCpl[capable]))) capable = i
      }
      // 都不行（比任一列峰值都长：colspan 跨列单元格）→ 按整表宽折行。
      driverCpl = exact >= 0 ? colCpl[exact] : capable >= 0 ? colCpl[capable] : Math.max(4, (colW - 28) / TABLE_FONT)
    }
    const lines = Math.max(1, Math.ceil(rc / driverCpl)) + br
    total += lines * TABLE_LINE_H + TABLE_ROW_PAD
  }
  return total + TABLE_MARGIN
}

/**
 * 估算一个块的高度（px）。
 * 固定 px 的标题/代码/引用/表格不随正文字号缩放；正文类块使用 metrics.lineH。
 * `first`：文档首块 H1 样式是 40px（其余 H1 34px）。
 */
export function estimateHeight(
  b: BlockMeta,
  charsPerLine: number,
  m: EstimateMetrics = DEFAULT_METRICS,
  first = false,
): number {
  const cpl = Math.max(1, charsPerLine)
  // 可见字符估算：长 URL / 标记 / 图片 alt 不再按原始源码长度放大折行。旧后端没有该字段时回退 chars。
  const est = Math.max(0, b.est_chars ?? b.chars)
  const visual = Math.max(1, Math.ceil(est / cpl))
  // 引用/警告框旧后端没有段落计数：源码行数比折行数多出的部分按「空行分段」估（每个额外段落至少占一行）。
  // shortcut: 只按行数差估段落数，没有段落计数字段；极端硬换行的短行引用会略高估。
  const paraBreaks = Math.max(0, b.lines - visual - 1)
  switch (b.kind) {
    case KIND.H1: {
      const fs = first ? 40 : 34
      const lh = first ? 40 * 1.28 : 34 * 1.3
      const lines = Math.max(1, Math.ceil(est / Math.max(1, (m.colW ?? 744) / fs)))
      return lines * lh + (first ? 4 + 24 : 22 + 2)
    }
    case KIND.H2: {
      const lines = Math.max(1, Math.ceil(est / Math.max(1, (m.colW ?? 744) / 26)))
      return lines * (26 * 1.35) + 26 + 14
    }
    case KIND.H3: {
      const lines = Math.max(1, Math.ceil(est / Math.max(1, (m.colW ?? 744) / 19)))
      return lines * (19 * 1.4) + 20 + 10
    }
    case KIND.H4:
      return Math.max(1, Math.ceil(est / cpl)) * m.lineH + 14 + 10
    case KIND.CODE:
      // front matter 默认折叠：只剩「文件开头」按钮（实测 27px）；展开后由 remeasure 用真实高度。
      if (b.front_matter) return 27
      return b.lines * m.codeLineH + 30 + 22
    case KIND.HTML: {
      if (b.html_table || (b.table_rows ?? 0) > 0) {
        if (b.table_rows && b.table_row_chars && b.table_row_chars.length > 0) return estimateTableHeight(b, m)
        // 只有 html_table 标记、没有逐行数组：退回普通 HTML 文本折行。
      }
      // 没有可见文本的 HTML 块（纯注释 / style / script / 纯标签）实测高度 0。
      if (est === 0) return 0
      // 原始 HTML 块不走 `#content p` 的字号/行高：继承 body 15px/1.5 ≈ 22.5px 行高，也没有段距 margin。
      // body 固定 15px（不跟 `--md-font-size` 变）→ 每行容量按版心 / 15 算，不用正文校准的 cpl。
      // shortcut: 内联 style 固定高度 / 内嵌图片无法从 meta 推断（无 HTML 高度字段），只按可见字符折行估。
      const htmlCpl = Math.max(1, (m.colW ?? 744) / HTML_FONT)
      return Math.max(1, Math.ceil(est / htmlCpl)) * HTML_LINE_H
    }
    case KIND.LIST: {
      const items = Math.max(1, b.list_items ?? b.lines)
      const depth = Math.max(1, b.list_depth ?? 1)
      const itemChars = b.list_item_chars && b.list_item_chars.length > 0 ? b.list_item_chars : null
      let lines: number
      if (itemChars) {
        // 逐项 ceil：每项末行浪费不能合并池化。嵌套项文字可能并进父项 → 差额按至少 1 行/项补回。
        const topLines = itemChars.reduce((a, n) => a + Math.max(1, Math.ceil(Math.max(0, n) / cpl)), 0)
        const extraNested = Math.max(0, items - itemChars.length)
        lines = topLines + extraNested
      } else {
        lines = Math.max(items, visual)
      }
      // li margin:2px 0（顶 2 + 项间 2）；嵌套 ul 的 margin-bottom(=gap) 冒泡到父项之间，约多一个 gap-2。
      // shortcut: 用最大嵌套深度判断是否有多层，嵌套在最后一项时 margin 会与根部折叠，可能高估一个 gap-2。
      // loose list 里嵌套 ul 的 margin 被外层 p/li 的间距吞掉（实测无额外冒泡），不再加。
      const nested = depth > 1 && !b.list_loose ? Math.max(0, m.gap - 2) : 0
      // loose list 的 li 里有 <p>（margin-bottom=gap）：项间间距变成 gap（li 的 2px 折叠掉），末项 margin 也留在 ul 内。
      // list_code_lines：每个代码块在项内占 (lines*codeLineH + 30 padding) 且 pre 底 margin 22 取代项间 18 → 多 4（30+22=52 里已含）。
      // shortcut: 只按总代码行数加一次块开销；一个列表里有多个代码块时会少算 (块数-1)*52。
      const codeLines = b.list_code_lines ?? 0
      const codeH = codeLines > 0 ? codeLines * m.codeLineH + 30 + 22 : 0
      const base = b.list_loose
        ? lines * m.lineH + items * m.gap + 2 + nested
        : lines * m.lineH + items * 2 + m.gap + nested
      return base + codeH
    }
    case KIND.QUOTE: {
      // blockquote 固定 padding 2/2 + margin-bottom 22；内部 p 用正文字号/行高 + 段距。
      if (b.para_chars && b.para_chars.length > 0) {
        // 逐段 ceil：每段末行浪费不合并（para_chars 是渲染后的段落，不是源码行）。
        const paras = b.para_chars.length
        const lines = b.para_chars.reduce((a, n) => a + Math.max(1, Math.ceil(Math.max(0, n) / cpl)), 0)
        return lines * m.lineH + paras * m.gap + 4 + 22
      }
      return (visual + paraBreaks) * m.lineH + (1 + paraBreaks) * m.gap + 4 + 22
    }
    case KIND.RULE:
      return 1 + 34
    case KIND.TABLE:
      return estimateTableHeight(b, m)
    case KIND.ALERT: {
      // 警告框固定 14.5px：padding 11+11 + margin 22；标题 p 与正文 p 同为 14.5×1.7=24.65
      // （`.markdown-alert p` 的 margin:0/line-height 覆盖标题样式）；正文多段无段距。
      // Alert 内容宽度比正文窄 25px（padding 14*2 + border-left 3），行容量单独折算。
      const alertWidth = Math.max(1, (m.colW ?? 744) - 25)
      const alertCpl = Math.max(4, alertWidth / TABLE_FONT)
      let bodyLines: number
      if (b.para_chars && b.para_chars.length > 0) {
        bodyLines = b.para_chars.reduce((a, n) => a + Math.max(1, Math.ceil(Math.max(0, n) / alertCpl)), 0)
      } else {
        // 只有 `[!NOTE]` 标题、没有正文的 Alert：est=0/lines=0，不能按 1 行正文算。
        bodyLines = est === 0 && b.lines === 0 ? 0 : visual + paraBreaks
      }
      return (1 + bodyLines) * TABLE_LINE_H + 22 + 22
    }
    default:
      return visual * m.lineH + m.gap
  }
}

/**
 * 从首屏实测的段落块反推 charsPerLine（每行多少字）。
 *
 * 不能用 `(h-gap)/lineH` 的简单均值：短段的末行不满，会系统性把 cpl 拉低
 * （3×70 字 + 2×280 字曾把 45 拉到 38.6）；含图段落的固定高度更会把 cpl 拉到 27。
 * 改为「整数行交集」：
 * - 每个样本先取 `L = round((h-gap)/lineH)`，偏离整数 >0.25 的（图片/混排/异常）丢弃；
 * - 按 fallback 允许的 cpl 范围（0.5–2×）过滤离群：L 明显大于/小于该字符数可能占的行数就丢；
 * - L 行容纳 chars 个字符 ⇒ `(L-1)*cpl < chars ≤ L*cpl`，即 cpl ∈ [chars/L, chars/(L-1))（L=1 时只有下界）；
 * - 交集非空：fallback 落在交集中就保持 fallback（返回 null，不改）；否则取离 fallback 最近的交集合法值。
 * - 交集为空（样本有噪声）：退回去掉离群后的整数行均值 chars/ΣL。
 *
 * 仍只做一次、样本总行数 ≥6、与 fallback 偏差 ≥8% 才接受；结果限制在 0.5–2 倍防跑飞。
 */
export function deriveCharsPerLine(
  samples: { chars: number; h: number }[],
  m: EstimateMetrics,
  fallback: number,
): number | null {
  if (!(fallback > 0) || !(m.lineH > 0)) return null
  const loClamp = fallback * 0.5
  const hiClamp = fallback * 2
  let chars = 0
  let lines = 0
  let used = 0
  let low = 0
  let high = Infinity
  for (const s of samples) {
    if (!(s.chars > 0) || !(s.h > 0)) continue
    const raw = (s.h - m.gap) / m.lineH
    if (raw < 0.75) continue
    const L = Math.round(raw)
    // 高度不是行高 + 段距的整数倍：含图/媒体/自定义样式的段落不入样。
    if (Math.abs(raw - L) > 0.25) continue
    // 离群过滤：按允许的 cpl 范围，这段字符数最多/最少能占多少行；差太远就是离群（如含图段落）。
    const minL = Math.ceil(s.chars / hiClamp)
    const maxL = Math.ceil(s.chars / loClamp)
    if (L < minL - 1 || L > maxL + 1) continue
    chars += s.chars
    lines += L
    used++
    const lower = s.chars / L
    if (lower > low) low = lower
    if (L > 1) {
      const upper = s.chars / (L - 1)
      if (upper < high) high = upper
    }
  }
  if (used === 0 || lines < 6 || chars <= 0) return null
  let cpl: number
  if (low <= high) {
    // fallback 自洽（该字符数在 L 行内放得下，且上一行放不下）→ 短段不拉低/不抬高 cpl。
    if (fallback >= low && fallback < high) return null
    cpl = fallback < low ? low : high
  } else {
    // 交集为空：样本噪声，用去掉离群后的整数行均值（不再把末行小数计入）。
    cpl = chars / lines
  }
  if (!Number.isFinite(cpl) || cpl <= 0) return null
  cpl = Math.min(hiClamp, Math.max(loClamp, cpl))
  if (Math.abs(cpl - fallback) / fallback < 0.08) return null
  return cpl
}

/**
 * comrak 把任务列表的勾选框渲染成 `disabled`（不让用户点）。
 * 我们要在点击时改**源码**，所以把 disabled 摘掉；真正的勾选状态由源码决定。
 */
function enableCheckboxes(el: HTMLElement) {
  for (const cb of el.querySelectorAll('input[type=checkbox]')) {
    cb.removeAttribute('disabled')
  }
}

export class Virtualizer {
  private scroller: HTMLElement
  private spacer: HTMLElement
  private content: HTMLElement
  private fetchBlocks: FetchBlocks
  /** 块挂载后的回调（KaTeX / mermaid 之类的前端渲染）。 */
  private onMount?: OnMount
  /** 文档代次：换文档（setBlocks）就 +1。在途请求回来发现代次变了就作废。 */
  private gen = 0

  private meta: BlockMeta[] = []
  private heights: number[] = []
  /** heights[i] 是不是真实高度（测过的块就不再重估）。 */
  private measured: boolean[] = []
  /** offsets[i] = 前 i 个块的高度和；offsets[n] 是总高。 */
  private offsets: number[] = [0]
  private nodes = new Map<number, HTMLElement>()
  private inflight = new Set<number>()
  /** 窗口之后的块还没写进对象的 UTF-16 平移。 */
  private u16: U16Adjust = { from: 0, bias: 0 }
  /** 某一块之后的像素偏移还没写进 `offsets` 的平移。 */
  private off: U16Adjust = { from: 0, bias: 0 }
  private raf = 0
  private waiters: (() => void)[] = []
  private charsPerLine = 48
  /** 当前排版指标（真实 CSS 计算值，见 calibrate）。 */
  private metrics: EstimateMetrics = { ...DEFAULT_METRICS }
  /** 高度标定是否已经做过（只做一次，见 recalibrate）。 */
  private calibrated = false
  /** 估算误差按块类型累计（诊断用）。 */
  private errByKind = new Map<number, number>()
  private layoutMs = 0
  /** 校正过程中参考块在屏幕上的最大漂移（px）。> 1 说明内容会跳。 */
  private maxDrift = 0
  /** 最严重那一次跳动的上下文（诊断用）。 */
  private driftInfo = ''
  /** 重挂载计次：只有最后一次刷新算数（防止旧结果盖掉新内容）。 */
  private refreshSeq = 0

  constructor(
    scroller: HTMLElement,
    spacer: HTMLElement,
    content: HTMLElement,
    fetchBlocks: FetchBlocks,
    onMount?: OnMount,
  ) {
    this.scroller = scroller
    this.spacer = spacer
    this.content = content
    this.fetchBlocks = fetchBlocks
    this.onMount = onMount
    scroller.addEventListener('scroll', () => this.schedule(), { passive: true })
    window.addEventListener('resize', () => {
      this.calibrate()
      this.schedule()
    })
  }

  /**
   * 用真实 DOM 量出正文列里一行能放多少个字符，并读取当前排版指标。
   * 阅读设置改字号/行距/段距后，`relayout()` 再调这里重标定。
   */
  private calibrate() {
    const root = getComputedStyle(document.documentElement)
    const fs = parseFloat(root.getPropertyValue('--md-font-size')) || 16
    const gap = parseFloat(root.getPropertyValue('--md-gap')) || 18
    const probe = document.createElement('span')
    // 用中文样本文案：本应用正文以中文为主；旧的混排样例把 cpl 估到 53.9（纯中文实际约 45），
    // 会让 est_chars 折行系统性少算一行。换正文字体（--md-body-font）后同样要跟着量。
    probe.textContent = '中文字符测试样本中文排版'
    probe.style.cssText =
      'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;' +
      'font-family:var(--md-body-font, var(--md-font));font-size:var(--md-font-size);line-height:var(--md-line-h)'
    document.body.appendChild(probe)
    const sample = probe.textContent ?? ''
    const cs = getComputedStyle(probe)
    const lineH = parseFloat(cs.lineHeight) || fs * 1.8
    const w = probe.getBoundingClientRect().width / Math.max(1, sample.length)
    probe.remove()
    const colW = this.content.clientWidth - 32
    this.metrics = { lineH, gap, codeLineH: 13.5 * 1.72, fontSize: fs, colW }
    if (w > 0 && colW > 0) this.charsPerLine = Math.max(8, colW / w)
  }

  private release(el: HTMLElement) {
    el.querySelectorAll<HTMLImageElement>('img[data-blob]').forEach((img) => {
      const url = img.dataset.blob
      if (url) URL.revokeObjectURL(url)
    })
  }

  setBlocks(meta: BlockMeta[]) {
    // 换文档：已挂载的节点是**上一篇**的内容 → 全部摘掉重来
    // （`update()` 不会重取已挂载的块，不清就会留着旧文档的 HTML）。
    for (const [, el] of [...this.nodes]) {
      this.release(el)
      el.remove()
    }
    this.nodes.clear()
    this.gen++ // 在途的取块请求全部作废（否则旧文档的 HTML 会盖到新文档上）
    this.inflight.clear()
    this.meta = meta
    this.u16 = { from: 0, bias: 0 }
    this.off = { from: 0, bias: 0 }
    this.calibrate()
    this.heights = meta.map((b, i) => estimateHeight(b, this.charsPerLine, this.metrics, i === 0))
    this.measured = meta.map(() => false)
    this.calibrated = false
    this.recompute()
    this.update()
  }

  /** 块 `i` 的像素起点；`i === 块数` 时是总高。 */
  private yAt(i: number): number {
    return readNum(this.offsets, this.off, i)
  }

  /** 换文档：偏移表整篇重写，清掉挂起的平移。 */
  private recompute() {
    const n = this.meta.length
    this.off = { from: 0, bias: 0 }
    const off = this.offsets
    off.length = n + 1
    off[0] = 0
    let acc = 0
    for (let i = 0; i < n; i++) {
      acc += this.heights[i]
      off[i + 1] = acc
    }
    this.spacer.style.height = `${acc}px`
  }

  /** 块 `index` 的高度变了 `dh`。后面所有偏移共用一个平移，不逐个改。 */
  /** `write=false` 用于批量：偏移照改，样式等批量结束统一写一次。 */
  private addHeightDelta(index: number, dh: number, write = true) {
    if (dh === 0) return
    foldNum(this.offsets, this.off, index + 1, dh)
    if (write) this.spacer.style.height = `${this.yAt(this.meta.length)}px`
  }

  /** 把挂起的像素平移写进数组。块数变化时先铺平，再从改动处重算。 */
  private flushOff() {
    if (this.off.bias === 0) return
    for (let i = this.off.from; i < this.offsets.length; i++) this.offsets[i] += this.off.bias
    this.off.bias = 0
  }

  /** 从块 `from` 起按当前高度重写偏移。前面的前缀和不动。 */
  private recomputeFrom(from: number) {
    this.flushOff()
    const n = this.meta.length
    this.offsets.length = n + 1
    const start = from > 0 && from <= n ? from : 0
    let acc = start === 0 ? 0 : this.offsets[start]
    if (start === 0) this.offsets[0] = 0
    for (let i = start; i < n; i++) {
      acc += this.heights[i]
      this.offsets[i + 1] = acc
    }
    this.spacer.style.height = `${this.offsets[n] ?? 0}px`
  }

  /** 偏移 <= y 的第一个块的索引。 */
  private indexAt(y: number): number {
    let lo = 0
    let hi = this.meta.length - 1
    let ans = 0
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (this.yAt(mid) <= y) {
        ans = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return ans
  }

  private schedule() {
    if (this.raf) return
    this.raf = requestAnimationFrame(() => {
      this.raf = 0
      this.update()
    })
  }

  /** 视口范围外的块卸载，视口内缺失的块去取。 */
  update() {
    const n = this.meta.length
    if (n === 0) return
    const st = this.scroller.scrollTop
    const vh = this.scroller.clientHeight
    const from = this.indexAt(st)
    const to = this.indexAt(st + vh + OVERSCAN_PX)

    for (const [i, el] of [...this.nodes]) {
      if (i < from || i > to) {
        this.release(el)
        el.remove()
        this.nodes.delete(i)
      }
    }
    for (const [i, el] of this.nodes) {
      el.style.top = `${this.yAt(i)}px`
    }

    // 缺失的块按连续段合并成一次请求
    let i = from
    while (i <= to) {
      if (this.nodes.has(i) || this.inflight.has(i)) {
        i++
        continue
      }
      let j = i
      while (
        j + 1 <= to &&
        !this.nodes.has(j + 1) &&
        !this.inflight.has(j + 1)
      ) {
        j++
      }
      void this.loadSegment(i, j - i + 1)
      i = j + 1
    }
  }

  private async loadSegment(from: number, count: number) {
    const gen = this.gen
    this.inflight.add(from)
    let htmls: string[] = []
    try {
      htmls = await this.fetchBlocks(from, count)
    } finally {
      if (gen === this.gen) this.inflight.delete(from)
    }
    // 期间换了文档 → 这批结果作废。再排一次，避免旧请求占着块号时把新文档的首屏跳过了。
    if (gen !== this.gen) {
      this.update()
      return
    }

    const added: { i: number; el: HTMLElement }[] = []
    for (let k = 0; k < htmls.length; k++) {
      const i = from + k
      if (this.nodes.has(i)) continue
      const el = document.createElement('div')
      el.className = 'blk'
      el.dataset.index = String(i)
      // 先按估算高度定位再挂上去：不然新块会全部堆在 top:0，
      // 量"内容跳动"时量到的是"从 0 跳到正确位置"，不是真的跳。
      el.style.top = `${this.yAt(i)}px`
      el.innerHTML = htmls[k]
      enableCheckboxes(el)
      this.content.appendChild(el)
      this.nodes.set(i, el)
      added.push({ i, el })
    }
    if (added.length) {
      // **一次性**强制布局再读所有高度：逐个读 offsetHeight 会触发 O(n²) 次布局
      const t0 = performance.now()
      const measured = added.map(({ i, el }) => ({ i, h: el.offsetHeight }))
      const dt = performance.now() - t0
      if (this.layoutMs === 0) this.layoutMs = dt
      this.applyMeasured(measured, added.map((a) => a.i))
      // 前端渲染完（KaTeX / mermaid）高度会变 → 重新量一次
      for (const { i, el } of added) this.onMount?.(el, i)
    }
    this.checkSettled()
  }

  /**
   * 重新量一次已挂载块的高度。
   *
   * 前端渲染完重元素（mermaid 出图、KaTeX 排版）之后块会变高，
   * 不重量的话滚动条长度和锚点补偿都会偏。
   *
   * 传 `i` 只重量这一个块（局部重渲染时用，省掉全量布局读取）。
   */
  remeasure(i?: number): void {
    if (i !== undefined) {
      const el = this.nodes.get(i)
      if (!el) return
      this.applyMeasured([{ i, h: el.offsetHeight }])
      return
    }
    const measured = [...this.nodes].map(([i, el]) => ({ i, h: el.offsetHeight }))
    if (measured.length) this.applyMeasured(measured)
  }

  /**
   * 用**实测**反过来标定"每行能放多少字符"。
   *
   * 为什么要有这一步：canvas 量的是固定样例（`'中文abc，测试'`），
   * 平均字宽偏窄 → 每行字符数估多了 → 段落高度**系统性偏小**
   * → 视口里的内容会被真实高度顶下去（实测跳动 180 px）。
   * 改成从**这份文档自己的排版**反推：量过的段落块给出
   * "真实行数 = (真实高度 - 块间距) / 行高"，用它反推每行字符数。
   *
   * **只标定一次**：重估所有未测量的块会让整个布局挪动（实测 10,488 px），
   * 滚动到一半才标定 = 用户眼前的内容被推走。首屏就标定，
   * 那次挪动发生在**首帧之前**，用户看不见。
   */
  /** 返回 true 表示没测过的块全部重估了，偏移表得从头重算。 */
  private recalibrate(measured: { i: number; h: number }[]): boolean {
    if (this.calibrated) return false
    // 只在**靠近文档开头**时标定：重估所有未测量的块会让整个布局挪动，
    // 文档中间做这件事 = 用户的滚动位置被挪走几千像素。
    if (this.scroller.scrollTop > this.scroller.clientHeight * 3) return false
    const samples: { chars: number; h: number }[] = []
    for (const m of measured) {
      const meta = this.meta[m.i]
      // 用可见字符数反推：长 URL / 标记不再把 cpl 抬高。
      // 含图段落的高度主要是图片（est_chars 不含图片），会把 cpl 拉低 → 不入样。
      if (meta && meta.kind === KIND.PARAGRAPH && !meta.has_media) {
        samples.push({ chars: meta.est_chars ?? meta.chars, h: m.h })
      }
    }
    const cpl = deriveCharsPerLine(samples, this.metrics, this.charsPerLine)
    // 样本不够/偏差很小也记一次，避免每次滚动都重试。
    this.calibrated = true
    if (cpl == null) return false
    this.charsPerLine = cpl
    // 没测过的块按新系数重估（测过的用真实高度，不动）。从低到高，尾部平移能叠成一次。
    for (let i = 0; i < this.meta.length; i++) {
      if (this.measured[i]) continue
      const h = estimateHeight(this.meta[i], cpl, this.metrics, i === 0)
      const dh = h - this.heights[i]
      this.heights[i] = h
      // 批量：偏移逐块改，样式最后统一写一次。
      // （原来每块都写一次 style.height → 4.4 万块的文档 = 4.4 万次样式写。）
      this.addHeightDelta(i, dh, false)
    }
    this.spacer.style.height = `${this.yAt(this.meta.length)}px`
    return true
  }

  /** 标定出来的"每行多少字符"（诊断用）。 */
  calibratedCharsPerLine(): number {
    return this.charsPerLine
  }

  /** 估算误差累计最多的块类型（诊断用）。 */
  worstKind(): string {
    let best = -1
    let sum = 0
    for (const [kind, err] of this.errByKind) {
      if (Math.abs(err) > Math.abs(sum)) {
        sum = err
        best = kind
      }
    }
    if (best < 0) return '无'
    const name = Object.keys(KIND).find((k) => (KIND as never as Record<string, number>)[k] === best)
    return `${name} ${sum.toFixed(0)} px`
  }

  /**
   * 诊断：滚到某块，返回附近块的"估算高度 vs 真实高度"。
   * 调估算器时用来逐块对账。
   */
  async debugRowsAt(i: number): Promise<string[]> {
    await this.scrollTo(this.yAt(i))
    const out: string[] = []
    for (const [j, el] of this.nodes) {
      const meta = this.meta[j]
      if (!meta) continue
      out.push(
        `#${j} k${meta.kind} l${meta.lines} c${meta.chars}${meta.est_chars !== undefined ? ` e${meta.est_chars}` : ''} 估${estimateHeight(meta, this.charsPerLine, this.metrics, j === 0)} 实${el.offsetHeight}`,
      )
    }
    return out
  }

  /** 用真实高度替换估算值，并做视口补偿。 */
  private applyMeasured(measured: { i: number; h: number }[], fresh: number[] = []) {
    // 视口内可见块的位置——用来测"内容跳动"。
    // **新挂上的块要排除**：它们在这一帧之前从没被画过，
    // 它们的"估计位置 → 真实位置"这一下位移用户根本看不到。
    const freshSet = new Set(fresh)
    const before = new Map<number, number>()
    for (const [i, el] of this.nodes) {
      if (freshSet.has(i)) continue
      const r = el.getBoundingClientRect()
      if (r.bottom < 0 || r.top > this.scroller.clientHeight) continue
      before.set(i, r.top)
    }
    const scrollBefore = this.scroller.scrollTop
    const touched = new Set(measured.map((m) => m.i))
    // 估算误差按块类型累计（诊断用：哪类块估得最不准）。
    for (const m of measured) {
      const meta = this.meta[m.i]
      if (!meta) continue
      const err = m.h - this.heights[m.i]
      this.errByKind.set(meta.kind, (this.errByKind.get(meta.kind) ?? 0) + err)
    }

    // **锚点补偿**：锚点 = 视口顶所在的块，记下它离视口顶多远。
    // 高度变了之后按锚点重算 scrollTop → 视口里的内容**不动**。
    // 为什么不能只补"视口上方的块"：向下滚时装载的是视口**下方**的块
    // （偏移变大，视口里的块被推走），向上滚时装载的是视口**上方**的块
    // （偏移变小，视口里的块被拉回）——两个方向要一起对，锚点法才都对。
    const anchor = this.indexAt(this.scroller.scrollTop)
    const anchorDelta = this.scroller.scrollTop - this.yAt(anchor)

    const ordered = [...measured].sort((a, b) => a.i - b.i)
    for (const m of ordered) {
      if (m.h > 0 && m.i < this.heights.length) {
        const dh = m.h - this.heights[m.i]
        this.heights[m.i] = m.h
        this.measured[m.i] = true
        this.addHeightDelta(m.i, dh)
      }
    }
    // 首屏实测后反推本文字体的每行字数（纯中文/英文长文不再沿用混排样例的偏差）。
    // 只做一次、只在文档开头、受 ±2× 保护；之后仍以已测高度为准。
    this.recalibrate(ordered)
    const newScroll = this.yAt(anchor) + anchorDelta
    if (newScroll !== this.scroller.scrollTop) this.scroller.scrollTop = newScroll
    for (const [i, el] of this.nodes) {
      el.style.top = `${this.yAt(i)}px`
    }

    // 跳动 = 视口里的块在屏幕上挪了多少（滚动位置的变化已经算进屏幕坐标了）。
    for (const [i, el] of this.nodes) {
      const b = before.get(i)
      if (b === undefined) continue
      const jump = Math.abs(el.getBoundingClientRect().top - b)
      if (jump > this.maxDrift) {
        this.maxDrift = jump
        this.driftInfo = `块 #${i}｜锚点 #${anchor}｜本次测 ${measured.length} 块（参考块${touched.has(i) ? '是本次测的' : '不是'}）｜滚动位置 ${Math.round(scrollBefore)}→${Math.round(this.scroller.scrollTop)} px`
      }
    }
  }

  private checkSettled() {
    if (this.inflight.size === 0) {
      const w = this.waiters
      this.waiters = []
      for (const f of w) f()
    }
  }

  /** 等所有在途请求结束。 */
  whenSettled(): Promise<void> {
    return new Promise((resolve) => {
      if (this.inflight.size === 0) resolve()
      else this.waiters.push(resolve)
    })
  }

  /**
   * 容器宽度 / 字号变了之后整篇重估。
   *
   * 版心宽度和正文字号都会改变折行数，块高度跟着变；不重估的话滚动条长度
   * 和锚点补偿会一路偏。只重估高度，不动块内容。
   */
  relayout(): void {
    const n = this.meta.length
    this.calibrate()
    if (n === 0) {
      this.recompute()
      this.update()
      return
    }
    const st = this.scroller.scrollTop
    const anchor = Math.min(n - 1, Math.max(0, this.indexAt(st)))
    const delta = st - this.yAt(anchor)
    this.heights = this.meta.map((b, i) => estimateHeight(b, this.charsPerLine, this.metrics, i === 0))
    this.measured = this.meta.map(() => false)
    this.calibrated = false
    // 已挂载的块保留真实高度：字体/版心变化后它们的新高度必须重新量，
    // 否则（尤其是 Mermaid 这种异步长高的块）后面的块仍按估算位置摆 → 文字重叠。
    for (const [i, el] of this.nodes) {
      const h = el.offsetHeight
      if (h > 0) {
        this.heights[i] = h
        this.measured[i] = true
      }
    }
    this.recompute()
    this.update()
    this.scroller.scrollTop = Math.max(0, this.yAt(anchor) + delta)
  }

  /** 已挂载的块数。 */
  mountedCount(): number {
    return this.nodes.size
  }

  /** 某个块的 DOM 元素（没挂载返回 undefined）。 */
  nodeAt(i: number): HTMLElement | undefined {
    return this.nodes.get(i)
  }

  /** 视口顶部所在的块索引。 */
  viewportBlock(): number {
    return this.indexAt(this.scroller.scrollTop)
  }

  /**
   * 滚到 y 并保证该处的块已经挂载。
   *
   * 直接调 update()，不等 scroll 事件那一帧：scroll 事件在下一帧才派发，
   * 只 await 一帧的话 update() 还没跑，块仍然没挂载（实测踩过）。
   */
  async scrollTo(y: number): Promise<void> {
    this.scroller.scrollTop = y
    this.update()
    await this.whenSettled()
    await new Promise((r) => requestAnimationFrame(r))
  }

  /**
   * 滚到某个块（跨块跳转用：点脚注引用跳到定义块）。
   *
   * 滚完再按**真实位置**对一次：块刚挂上时高度还是估算值，
   * 偏移会差几十像素，直接跳过去会落在块中间。
   */
  async scrollToBlock(i: number): Promise<void> {
    if (i < 0 || i >= this.meta.length) return
    await this.scrollTo(this.yAt(i))
    const el = this.nodes.get(i)
    if (!el) return
    // 对齐目标是**内容的可见区顶部**，不是滚动容器的顶边：
    // 顶栏是 fixed 盖在滚动容器上面的，对齐到容器顶边会把目标块塞到顶栏底下，
    // 它随即被判定成"已经在视口上方"而卸载（实测：查找跳转到命中跳不过去，目标块直接消失）。
    // 内容原点 + 滚动量 = 可见区顶部（内容原点在滚动容器的 padding 之下，正好让开顶栏）。
    const target = this.content.getBoundingClientRect().top + this.scroller.scrollTop
    const dy = el.getBoundingClientRect().top - target
    if (Math.abs(dy) > 1) {
      this.scroller.scrollTop += dy
      this.update()
      await this.whenSettled()
    }
  }

  /**
   * 导航用：目标块已在可视区内就不滚动；否则最小滚动让它露出来。
   * 跨块方向键应使用它（而不是 scrollToBlock 把目标钉到视口顶部）。
   */
  async ensureBlockVisible(i: number): Promise<void> {
    if (i < 0 || i >= this.meta.length) return
    if (!this.nodes.has(i)) {
      await this.scrollToBlock(i)
      return
    }
    const el = this.nodes.get(i)!
    const sc = this.scroller.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    const pad = 12
    if (r.top >= sc.top + pad && r.bottom <= sc.bottom - pad) return
    let dy = 0
    if (r.top < sc.top + pad) dy = r.top - (sc.top + pad)
    else if (r.bottom > sc.bottom - pad) dy = r.bottom - (sc.bottom - pad)
    this.scroller.scrollTop += dy
    this.update()
    await this.whenSettled()
  }

  /** 某个块的元数据。平移还叠在 adj 上时，返回的是加上平移后的起点。 */
  metaAt(i: number): BlockMeta | undefined {
    return readU16(this.meta, this.u16, i)
  }

  /** 把挂起的 UTF-16 平移写进块对象。换文档之前调用，数组本身要保持绝对偏移。 */
  commitU16() {
    flushU16(this.meta, this.u16)
  }

  /** 块总数（导出全量渲染时要知道取多少块）。 */
  metaCount(): number {
    return this.meta.length
  }

  /**
   * 块在内容坐标里的顶边和高度。
   * 用已有高度表，不把未挂载的块拉进 DOM。
   */
  blockFrame(i: number): { top: number; height: number } | null {
    if (i < 0 || i >= this.heights.length) return null
    return { top: this.yAt(i), height: this.heights[i] ?? 0 }
  }

  /**
   * 重新取一遍**已挂载**块的 HTML（文档级定义改了之后用）。
   *
   * 为什么只刷已挂载的：没挂载的块在重新挂载时本来就会重新取 HTML →
   * 永远是新的；只有已经挂在屏幕上的块会留着旧内容
   * （比如链接的 URL 还是定义改动前那个）。
   */
  async refreshMounted(): Promise<void> {
    const idxs = [...this.nodes.keys()].sort((a, b) => a - b)
    if (idxs.length === 0) return
    const from = idxs[0]
    const to = idxs[idxs.length - 1]
    const seq = ++this.refreshSeq
    const htmls = await this.fetchBlocks(from, to - from + 1)
    // 期间又发生了新的刷新 → 这次的结果作废（否则旧内容会盖掉新内容）
    if (seq !== this.refreshSeq) return
    const measured: { i: number; h: number }[] = []
    for (let k = 0; k < htmls.length; k++) {
      const i = from + k
      const el = this.nodes.get(i)
      if (!el) continue
      this.release(el)
      el.innerHTML = htmls[k]
      enableCheckboxes(el)
      measured.push({ i, h: el.offsetHeight })
      // 定义改了 → 块里的图片/公式/图表要重新处理（不然还是旧内容）
      this.onMount?.(el, i)
    }
    if (measured.length) this.applyMeasured(measured)
  }

  /**
   * 编辑后块数变了：把 `[at, at+removed)` 换成新的一组块。
   *
   * 高度：被替换的块用估算值（新块还没渲染过），其余块的高度整体平移——
   * 内容没变的块，真实高度仍然有效。
   */
  spliceBlocks(at: number, removed: number, inserted: BlockMeta[]): void {
    // 块数不变（连打同一段）：保留 DOM，交给 patchBlocks 就地换 HTML。
    // 先摘再建会让「同 html 跳过」永远打不中，表/引用每键整窗闪一次。
    const keepDom = inserted.length === removed
    if (!keepDom) {
      for (const [i, el] of [...this.nodes]) {
        if (i >= at && i < at + removed) {
          this.release(el)
          el.remove()
          this.nodes.delete(i)
        }
      }
    }
    // 其余节点的索引平移（data-index 也要跟着改，否则点击会算错块）。
    const shift = inserted.length - removed
    if (shift !== 0) {
      const moved = new Map<number, HTMLElement>()
      for (const [i, el] of this.nodes) {
        const ni = i >= at + removed ? i + shift : i
        el.dataset.index = String(ni)
        moved.set(ni, el)
      }
      this.nodes = moved
    }
    clipU16(this.meta, this.u16, at + removed)
    this.meta.splice(at, removed, ...inserted)
    noteU16Splice(this.u16, inserted.length - removed)
    if (keepDom) {
      // 高度先沿用实测；patch 后 offsetHeight 再校正。避免每键用估算抖动滚动条。
      for (let i = 0; i < inserted.length; i++) {
        if (!this.measured[at + i]) {
          const h = estimateHeight(inserted[i], this.charsPerLine, this.metrics, at + i === 0)
          const dh = h - this.heights[at + i]
          this.heights[at + i] = h
          this.addHeightDelta(at + i, dh)
        }
      }
    } else {
      this.heights.splice(
        at,
        removed,
        ...inserted.map((b, k) => estimateHeight(b, this.charsPerLine, this.metrics, at + k === 0)),
      )
      this.measured.splice(at, removed, ...inserted.map(() => false))
      this.recomputeFrom(at)
    }
    this.update()
  }

  /**
   * 窗口之后的块：全局 UTF-16 起点整体平移。
   *
   * 编辑会让文档变长/变短，窗口之外那些块的**全局位置**跟着动，
   * 但它们的**内容**没变（高度也不用重估）。少了这一步，
   * 后续编辑会用过期的全局偏移 → 编辑落到别的块里去（实测踩过）。
   */
  shiftU16(from: number, delta: number) {
    foldU16(this.meta, this.u16, from, delta)
  }

  /**
   * 批量重渲染一段块（编辑后内容变了，索引没变）。
   *
   * 逐块重渲染的话，每块都要：读 `offsetHeight`（**强制重排**）→ 重建整张偏移表
   * → 重排所有已挂载节点。编辑窗口 5 块 = 5 次强制重排 + 5 次全表重建
   * （44k 块时每次 350 KB 分配）→ 一键的固定开销被放大 5 倍。
   * 批量做：**一次重排、一次重建**。
   */
  patchBlocks(from: number, htmls: string[]): void {
    if (htmls.length === 0) return
    const patched: { i: number; el: HTMLElement }[] = []
    for (let k = 0; k < htmls.length; k++) {
      const i = from + k
      let el = this.nodes.get(i)
      if (!el) {
        el = document.createElement('div')
        el.className = 'blk'
        el.dataset.index = String(i)
        this.content.appendChild(el)
        this.nodes.set(i, el)
      }
      // 同 html 跳过：连打时少一次销毁重建（表格等大块尤其明显）。
      if (el.innerHTML === htmls[k]) {
        patched.push({ i, el })
        continue
      }
      this.release(el)
      el.innerHTML = htmls[k]
      enableCheckboxes(el)
      patched.push({ i, el })
    }
    // 一次性量高度（一次布局），再统一重建偏移表 + 重排已挂载节点。
    for (const { i, el } of patched) {
      const h = el.offsetHeight
      if (h > 0 && i < this.heights.length) {
        const dh = h - this.heights[i]
        this.heights[i] = h
        this.measured[i] = true
        this.addHeightDelta(i, dh)
      }
    }
    for (const [j, e] of this.nodes) {
      e.style.top = `${this.yAt(j)}px`
    }
    // 编辑后块里的图片/公式/图表要重新处理（不然只剩裸标记）
    for (const { i, el } of patched) this.onMount?.(el, i)
  }

  /** 估算的总高（= 滚动条长度）。 */
  estimatedTotal(): number {
    return this.yAt(this.meta.length)
  }

  /** 首屏挂载时的首次布局耗时（ms）。 */
  firstLayoutMs(): number {
    return this.layoutMs
  }

  /** 校正过程中内容跳动的最大像素（0 = 完全不跳）。 */
  driftPx(): number {
    return this.maxDrift
  }

  /** 最严重那一次跳动的上下文（诊断用）。 */
  driftDetail(): string {
    return this.driftInfo
  }

  /** 清掉跳动记录（分段测时用）。 */
  resetDrift(): void {
    this.maxDrift = 0
    this.driftInfo = ''
  }

  /**
   * M1.1 验收：渲染**全部**块，测「估算总高 vs 真实总高」的误差。
   * 这是验收工具，不是产品路径——产品路径永远只渲染视口附近的块。
   */
  async measureAll(): Promise<{ estimated: number; real: number; errorPct: number }> {
    const htmls = await this.fetchBlocks(0, this.meta.length)
    const els: HTMLElement[] = []
    for (const html of htmls) {
      const el = document.createElement('div')
      el.className = 'blk'
      el.innerHTML = html
      this.content.appendChild(el)
      els.push(el)
    }
    let real = 0
    for (const el of els) real += el.offsetHeight
    for (const el of els) el.remove()
    const estimated = this.estimatedTotal()
    return {
      estimated,
      real,
      errorPct: real > 0 ? ((estimated - real) / real) * 100 : 0,
    }
  }

  /**
   * M1.2 验收：程序化滚动，收集帧间隔。
   * 先向下滚到底，再**向上**滚回来——向上滚是最容易跳的方向
   * （新挂载的块出现在已显示内容之上，高度一变整屏就会跳）。
   * 返回中位帧时间、P95 帧时间（ms）与最大跳动像素。
   */
  async benchScroll(steps: number): Promise<{ median: number; p95: number; frames: number }> {
    const max = this.scroller.scrollHeight - this.scroller.clientHeight
    const frames: number[] = []
    let last = performance.now()
    let done = false

    const tick = () => {
      const now = performance.now()
      frames.push(now - last)
      last = now
      if (!done) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)

    for (let i = 1; i <= steps; i++) {
      this.scroller.scrollTop = Math.min(max, i * (max / steps))
      await new Promise((r) => requestAnimationFrame(r))
    }
    for (let i = steps; i >= 0; i--) {
      this.scroller.scrollTop = Math.min(max, i * (max / steps))
      await new Promise((r) => requestAnimationFrame(r))
    }
    done = true
    await new Promise((r) => requestAnimationFrame(r))

    frames.sort((a, b) => a - b)
    return {
      median: frames[Math.floor(frames.length / 2)] ?? 0,
      p95: frames[Math.floor(frames.length * 0.95)] ?? 0,
      frames: frames.length,
    }
  }
}
