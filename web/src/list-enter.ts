/**
 * 列表中 Enter：同级续写 / 空项退出。
 *
 * 有序列表整块是一个 List 源码块，裸插入 `\n` 很容易变成嵌套圆点或缩进错乱。
 */

const LIST_RE = /^(\s*)([-*+]|\d+\.)(\s+)(?:(\[[ xX]\])\s+)?(.*)$/

export type ListEnterResult = {
  value: string
  sel: number
}

/**
 * 若当前行是列表项，返回改写后的块源码与新光标；否则 null（交给 textarea 默认换行）。
 */
export function tryListEnter(norm: string, caret: number): ListEnterResult | null {
  if (caret < 0 || caret > norm.length) return null
  const lineStart = norm.lastIndexOf('\n', caret - 1) + 1
  const nextNl = norm.indexOf('\n', caret)
  const lineEnd = nextNl < 0 ? norm.length : nextNl
  const line = norm.slice(lineStart, lineEnd)
  const m = LIST_RE.exec(line)
  if (!m) return null

  const indent = m[1] ?? ''
  const marker = m[2] ?? ''
  const space = m[3] ?? ' '
  const task = m[4]
  const content = m[5] ?? ''
  const markerPrefixLen =
    indent.length + marker.length + space.length + (task != null ? task.length + 1 : 0)

  // 空列表项再 Enter → 去掉标记，退出列表（保留缩进空白行）。
  if (content.trim() === '' && caret >= lineStart + markerPrefixLen) {
    const before = norm.slice(0, lineStart)
    const after = norm.slice(lineEnd)
    const value = before + indent + after
    return { value, sel: before.length + indent.length }
  }

  // 在内容中拆行：左留本项，右开同级下一项。
  const caretInLine = Math.max(caret - lineStart, markerPrefixLen)
  const leftContent = line.slice(markerPrefixLen, caretInLine)
  const rightContent = line.slice(caretInLine)

  let nextMarker = marker
  if (/^\d+\.$/.test(marker)) {
    nextMarker = `${Number.parseInt(marker, 10) + 1}.`
  }
  const newTask = task != null ? '[ ] ' : ''
  const leftLine =
    indent + marker + space + (task != null ? `${task} ` : '') + leftContent
  const rightLine = indent + nextMarker + space + newTask + rightContent
  const value = norm.slice(0, lineStart) + leftLine + '\n' + rightLine + norm.slice(lineEnd)
  const sel =
    lineStart +
    leftLine.length +
    1 +
    indent.length +
    nextMarker.length +
    space.length +
    newTask.length
  return { value, sel }
}
