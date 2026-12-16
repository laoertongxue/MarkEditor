/** 编辑上下文判断（纯函数，便于回归测试）。 */

/** 光标前未闭合的行内代码反引号数为奇数 → 光标在 `inline code` 里。 */
export function insideInlineCode(raw: string, caret: number): boolean {
  const before = raw.slice(0, Math.max(0, Math.min(caret, raw.length)))
  let n = 0
  for (const ch of before) if (ch === '`') n++
  return n % 2 === 1
}
