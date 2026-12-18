/**
 * 列表中 Enter：同级续写 / 空项退出。
 *
 * 有序列表整块是一个 List 源码块，裸插入 `\n` 很容易变成嵌套圆点或缩进错乱。
 */

const LIST_RE = /^(\s*)([-*+]|\d+[.)])(\s+)(?:(\[[ xX]\])\s+)?(.*)$/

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

  // 空列表项再 Enter → 退出列表：空项变成列表外的新空段落（ZWSP 占位），
  // 不再留下 `- a\n` 让光标粘在上一条末尾（再打字变 `- ab`，单条列表还会掉进空文档死态）。
  if (content.trim() === '' && caret >= lineStart + markerPrefixLen) {
    const beforeRaw = norm.slice(0, lineStart)
    const afterRaw = norm.slice(lineEnd)
    const before = beforeRaw.endsWith('\n') ? beforeRaw.slice(0, -1) : beforeRaw
    const after = afterRaw.startsWith('\n') ? afterRaw.slice(1) : afterRaw
    const head = before ? `${before}\n\n` : ''
    const tail = after ? `\n\n${after}` : ''
    const value = `${head}\u200b${tail}`
    return { value, sel: head.length + 1 }
  }

  // 在内容中拆行：左留本项，右开同级下一项。
  const caretInLine = Math.max(caret - lineStart, markerPrefixLen)
  const leftContent = line.slice(markerPrefixLen, caretInLine)
  const rightContent = line.slice(caretInLine)

  let nextMarker = marker
  const ord = /^(\d+)([.)])$/.exec(marker)
  if (ord) nextMarker = `${Number.parseInt(ord[1]!, 10) + 1}${ord[2]}`
  const newTask = task != null ? '[ ] ' : ''
  const leftLine =
    indent + marker + space + (task != null ? `${task} ` : '') + leftContent
  const rightLine = indent + nextMarker + space + newTask + rightContent
  // 父项行尾 Enter：嵌套子列表/续行仍属于原项，新项插在它们之后（不把子列表过继给新空项）。
  let insertAt = lineEnd
  if (rightContent.trim() === '') {
    let pos = lineEnd
    while (pos < norm.length && norm[pos] === '\n') {
      const nextStart = pos + 1
      const nl = norm.indexOf('\n', nextStart)
      const nextEnd = nl < 0 ? norm.length : nl
      const nextLine = norm.slice(nextStart, nextEnd)
      if (nextLine.trim() === '') break
      const nextIndent = /^[ \t]*/.exec(nextLine)![0].replace(/\t/g, '    ').length
      const curIndent = indent.replace(/\t/g, '    ').length
      if (nextIndent <= curIndent) break
      pos = nextEnd
    }
    insertAt = pos
  }
  const tail = norm.slice(lineEnd, insertAt)
  const value = norm.slice(0, lineStart) + leftLine + tail + '\n' + rightLine + norm.slice(insertAt)
  const sel =
    lineStart +
    leftLine.length +
    tail.length +
    1 +
    indent.length +
    nextMarker.length +
    space.length +
    newTask.length
  return { value, sel }
}
