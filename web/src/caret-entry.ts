/**
 * 进入一个块时的「可见内容起点/末尾」源码偏移。
 *
 * 渲染块 doc 源码里带着不可见的 Markdown 结构标记（`## `、`- `、`> `、围栏）。
 * 导航/大纲跳转若把光标放在 raw 0，视觉上看着在标题/列表开头，实际却在标记之前：
 * 一打字或中文 IME 组字就会插到 `## ` 前面，直接把标题结构破坏（真机与大纲跳转复现）。
 * 这里按块类型跳过前缀，让光标落进可见内容。
 */
export function visualStartOffset(src: string, kind: number): number {
  if (kind >= 1 && kind <= 4) {
    const m = /^ {0,3}#{1,6}[ \t]+/.exec(src)
    return m ? m[0].length : 0
  }
  if (kind === 7) {
    // LIST：首项标记 + 空白 + 可选任务 checkbox
    const m = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/.exec(src)
    return m ? m[0].length : 0
  }
  if (kind === 8) {
    // QUOTE：一串 > 前缀之后
    const m = /^(?:[ \t]*>[ \t]?)+/.exec(src)
    return m ? m[0].length : 0
  }
  if (kind === 13) {
    // ALERT：`> [!NOTE]` 标题行 + 下一行 `> ` 之后
    const m = /^[ \t]*>[ \t]*\[![A-Za-z]+\][^\n]*\n(?:(?:[ \t]*>[ \t]?)+)?/.exec(src)
    return m ? m[0].length : 0
  }
  if (kind === 5) {
    // CODE：围栏开行之后；缩进代码块跳过缩进（进块后在内容里）
    const fence = /^[ \t]*(?:`{3,}|~{3,})[^\n]*\n/.exec(src)
    if (fence) return fence[0].length
    const ind = /^[ \t]*/.exec(src)
    return ind ? ind[0].length : 0
  }
  if (kind === 10) {
    // TABLE：第一格内容起点（跳首行 `|` 与空白）
    const m = /^[ \t]*\|?[ \t]*/.exec(src)
    return m ? m[0].length : 0
  }
  return 0
}

/** 从右侧/下方进入块时的可见末尾（代码块停在闭合围栏前；其余块源码末尾）。 */
export function visualEndOffset(src: string, kind: number): number {
  if (kind === 5) {
    const fence = /^[ \t]*(?:`{3,}|~{3,})[^\n]*\n/.exec(src)
    if (fence) {
      const body = src.replace(/\r?\n$/, '')
      const lines = body.split('\n')
      if (lines.length >= 2) {
        const last = lines[lines.length - 1]!
        if (/^[ \t]*(?:`{3,}|~{3,})[ \t]*$/.test(last)) {
          // 停在闭合围栏行前（换行之前）
          const idx = body.lastIndexOf('\n', body.length - last.length - 1)
          return idx >= 0 ? idx : body.length - last.length
        }
      }
    }
  }
  return src.length
}
