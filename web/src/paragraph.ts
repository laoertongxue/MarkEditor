/**
 * 段落命令：把当前段落改写成另一种块（Typora 的「段落」菜单）。
 *
 * 全部走**改源码**这条路：复用现成的 `edit` 通路 →
 * 撤销/重做、块表更新、光标映射全都自动生效，不用另建一套历史机制。
 *
 * 这一层是**纯函数**：输入块内源码，输出替换文本，不碰 DOM。
 */

/** 段落命令 id。 */
export type BlockCommand =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'p'
  | 'quote'
  | 'ol'
  | 'ul'
  | 'task'
  | 'code'
  | 'math'
  | 'callout'
  | 'hr'
  | 'table'

/** 菜单里的一项。 */
export type BlockCommandItem = {
  cmd: BlockCommand
  label: string
  /** 与原生菜单相同的加速键，显示时再换成平台写法。 */
  accel?: string
}

/** 段落命令表（顺序 = 菜单顺序）。 */
export const BLOCK_COMMANDS: BlockCommandItem[] = [
  { cmd: 'h1', label: '标题 1', accel: 'CmdOrCtrl+1' },
  { cmd: 'h2', label: '标题 2', accel: 'CmdOrCtrl+2' },
  { cmd: 'h3', label: '标题 3', accel: 'CmdOrCtrl+3' },
  { cmd: 'h4', label: '标题 4', accel: 'CmdOrCtrl+4' },
  { cmd: 'h5', label: '标题 5', accel: 'CmdOrCtrl+5' },
  { cmd: 'h6', label: '标题 6', accel: 'CmdOrCtrl+6' },
  { cmd: 'p', label: '正文', accel: 'CmdOrCtrl+0' },
  { cmd: 'quote', label: '引用' },
  { cmd: 'ul', label: '无序列表' },
  { cmd: 'ol', label: '有序列表' },
  { cmd: 'task', label: '任务列表' },
  { cmd: 'code', label: '代码块' },
  { cmd: 'math', label: '公式块' },
  { cmd: 'callout', label: '警告框' },
  { cmd: 'hr', label: '分割线' },
  { cmd: 'table', label: '表格' },
]

/**
 * 源码框里，选区盖住的那些行（textarea 已是 LF）。
 * `end` 不含行尾换行。没有选区时只取光标所在行。
 */
export function sourceLineSpan(
  norm: string,
  a: number,
  b: number,
): { start: number; end: number; lines: string[] } {
  const from = Math.max(0, Math.min(a, b))
  const to = Math.max(0, Math.min(Math.max(a, b), norm.length))
  const start = norm.lastIndexOf('\n', Math.max(0, from - 1)) + 1
  let end = to
  if (to > from && norm[to - 1] === '\n') end = to - 1
  else {
    const nl = norm.indexOf('\n', to)
    end = nl < 0 ? norm.length : nl
  }
  if (end < start) end = start
  const slice = norm.slice(start, end)
  return { start, end, lines: slice.length ? slice.split('\n') : [''] }
}

/** 插入的表格模板。 */
const TABLE_TEMPLATE = ['| 列 1 | 列 2 |', '| --- | --- |', '|  |  |'].join('\n')

/** 行首结构：缩进 + 块标记 + 正文。 */
type Head = { indent: string; marker: string; text: string }

/**
 * 拆出行首的块标记（标题 / 引用 / 列表 / 任务列表）。
 *
 * 只拆**一层**标记：`> - x` 会拆成引用 + 列表（引用先拆），
 * 拆完剩下的 `- x` 由下一层处理——这里一次只拆一种，够用。
 */
export function splitHead(line: string): Head {
  const indent = /^[ \t]*/.exec(line)![0]
  let rest = line.slice(indent.length)
  let marker = ''
  const m =
    /^#{1,6}[ \t]+/.exec(rest) ??
    /^>[ \t]?/.exec(rest) ??
    /^[-*+][ \t]+\[[ xX]\][ \t]+/.exec(rest) ??
    /^[-*+][ \t]+/.exec(rest) ??
    /^\d+[.)][ \t]+/.exec(rest)
  if (m) {
    marker = m[0]
    rest = rest.slice(marker.length)
  }
  return { indent, marker, text: rest }
}

/**
 * 块内每一行的范围（UTF-16）。
 *
 * `end` **不含**行尾的 `\r\n`：替换区间不碰行尾，
 * 换行符由 Rust 侧按文档的行尾风格统一写（`Editor::normalize_eol`）。
 */
export function lineRanges(src: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = []
  let start = 0
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== '\n') continue
    let end = i
    if (end > start && src[end - 1] === '\r') end--
    out.push({ start, end })
    start = i + 1
  }
  if (out.length > 0 && start === src.length) {
    // 末尾是换行 → 不再多算一个空行
    return out
  }
  out.push({ start, end: src.length })
  return out
}

/** 命令的作用范围。 */
export type Target = {
  /** 目标在块内的起始偏移（UTF-16）。 */
  start: number
  /** 目标在块内的结束偏移（不含行尾）。 */
  end: number
  /** 目标各行的原文（不含行尾）。 */
  lines: string[]
}

/** 这一行是不是列表项？是的话返回它的缩进宽度。 */
function itemIndent(src: string, r: { start: number; end: number }): number | null {
  const m = /^([ \t]*)(?:[-*+][ \t]+|\d+[.)][ \t]+)/.exec(src.slice(r.start, r.end))
  return m ? m[1].length : null
}

/**
 * 找出命令该作用在哪几行。
 *
 * - 列表块：光标所在的**那一个列表项**（列表是容器，整块改会把别的项也改掉）。
 * - 其它块：整块。
 */
export function findTarget(src: string, caret: number, isList: boolean): Target | null {
  const ranges = lineRanges(src)
  if (ranges.length === 0) return null
  // 光标所在的行（落在行尾算上一行）
  let caretLine = ranges.findIndex((r) => caret >= r.start && caret <= r.end)
  if (caretLine < 0) caretLine = 0
  let from = 0
  let to = ranges.length - 1
  if (isList) {
    // 往上找最近的一个列表项起点（光标可能在项的续行里）
    for (let i = caretLine; i >= 0; i--) {
      if (itemIndent(src, ranges[i]) !== null) {
        from = i
        break
      }
    }
    const indent = itemIndent(src, ranges[from]) ?? 0
    // 往下找下一个**同级**列表项 → 那是这一项的边界（嵌套的项不算）
    for (let i = caretLine + 1; i < ranges.length; i++) {
      const ind = itemIndent(src, ranges[i])
      if (ind !== null && ind <= indent) {
        to = i - 1
        break
      }
    }
  }
  const lines: string[] = []
  for (let i = from; i <= to; i++) lines.push(src.slice(ranges[i].start, ranges[i].end))
  return { start: ranges[from].start, end: ranges[to].end, lines }
}

/** 给一行套上新标记（保留缩进）。 */
function mark(prefix: string, text: string): string {
  const indent = /^[ \t]*/.exec(text)![0]
  return `${indent}${prefix} ${text.slice(indent.length)}`
}

/**
 * 算出命令改写后的**替换文本**（不含行尾，行尾由原文保留）。
 *
 * @param cmd 命令
 * @param lines 目标各行的原文
 */
export function rewrite(cmd: BlockCommand, lines: string[]): string {
  const heads = lines.map(splitHead)
  // 列表项的续行缩进 = 首行缩进 + 标记长度；改成段落/标题时要把这层缩进去掉，
  // 否则续行会变成缩进代码块。
  const base = heads[0].indent.length + heads[0].marker.length
  const texts = heads.map((h, i) => {
    let t = h.text
    if (i > 0) {
      let k = 0
      while (k < base && (t[0] === ' ' || t[0] === '\t')) {
        t = t.slice(1)
        k++
      }
    }
    return h.indent + t
  })
  switch (cmd) {
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      // 标题只能有一行 → 后面的行退回普通段落
      const n = Number(cmd[1])
      return [mark('#'.repeat(n), texts[0]), ...texts.slice(1)].join('\n')
    }
    case 'p':
      return texts.join('\n')
    case 'quote':
      return texts.map((t) => mark('>', t)).join('\n')
    case 'ul':
      return texts.map((t) => mark('-', t)).join('\n')
    case 'ol':
      return texts.map((t) => mark('1.', t)).join('\n')
    case 'task':
      return texts.map((t) => mark('- [ ]', t)).join('\n')
    case 'code':
      return ['```', ...texts, '```'].join('\n')
    case 'math':
      return ['$$', ...texts, '$$'].join('\n')
    case 'callout':
      // 标记必须**单独一行**：`> [!NOTE] 正文` 会把正文当成标题
      return ['> [!NOTE]', ...texts.map((t) => mark('>', t))].join('\n')
    case 'hr':
      // 空行隔开：紧跟在段落后面会被当成 setext 标题（"文字\n---" = H2）
      return [...texts, '', '---'].join('\n')
    case 'table':
      return [...texts, '', TABLE_TEMPLATE].join('\n')
  }
}
