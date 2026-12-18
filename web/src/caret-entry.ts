import { projectVisible } from './caret-project.ts'

const MO_COLS_TAIL = /(?:\r?\n)?[ \t]*<!--\s*mo-cols:[\s\S]*?-->[ \t]*(?:\r?\n)?[ \t]*$/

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
  if (kind === 6) {
    // HTML 块：源码从 `<table>`/`<div>` 标签开头，raw 0 不可作为光标（一打字插进标签外把块拆坏）。
    // 落在第一个可见非空白字符的源码位置（标签/属性/注释由投影跳过，标签间换行是排版空白）；
    // 纯图/纯注释块退到末尾。
    const p = projectVisible(src)
    const k = p.text.search(/\S/)
    return k >= 0 ? p.starts[k]! : src.length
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
        if (/^[ \t]*(?:`{3,}|~{3,})[ \t\r]*$/.test(last)) {
          // 停在闭合围栏行前（换行之前）
          const idx = body.lastIndexOf('\n', body.length - last.length - 1)
          const at = idx >= 0 ? idx : body.length - last.length
          // CRLF：停在 \r 之前（内容末尾），不要落在 \r 与 \n 中间。
          return at > 0 && body[at - 1] === '\r' ? at - 1 : at
        }
      }
    }
  }
  if (kind === 10) {
    // Markdown 表尾：列宽注释/尾换行不属于可见表格；最后一行末尾 `|` 之前、并跳过格内尾空白。
    const s = src.replace(MO_COLS_TAIL, '').replace(/[\r\n]+$/, '')
    let end = s.length
    while (end > 0 && /[ \t\r]/.test(s[end - 1]!)) end--
    if (end > 0 && s[end - 1] === '|') {
      end--
      while (end > 0 && /[ \t\r]/.test(s[end - 1]!)) end--
    }
    return end
  }
  if (kind === 6) {
    // HTML 块：最后一个可见非空白字符之后（不落进尾随注释/闭合标签之后）。
    const p = projectVisible(src)
    const t = p.text.replace(/\s+$/, '')
    if (t.length) return p.ends[t.length - 1]!
    return src.trimEnd().length
  }
  return src.length
}


/**
 * 把编辑结果/模板给出 caret 夹进块的可见内容范围（源码偏移）：
 * - 空 `/code` 模板 ` ```\n\n``` ` 的 Rust caret 在块尾（闭围栏之后），直接打字会变成 ` ```x` 破坏围栏；
 * - HTML 块/带 mo-cols 注释的表尾、链接/引用后的闭合标记同理，raw 落在标签/注释/围栏里一打字就改结构。
 * 段落/标题/列表/引用等普通块返回原值（块尾输入合法）。
 */
export function clampCaretOffset(src: string, kind: number, raw: number): number {
  const off = Math.max(0, Math.min(Number.isFinite(raw) ? raw : 0, src.length))
  if (kind !== 5 && kind !== 6 && kind !== 10) return off
  const start = visualStartOffset(src, kind)
  const end = visualEndOffset(src, kind)
  if (end < start) return off
  return Math.max(start, Math.min(off, end))
}
