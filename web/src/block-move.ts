/**
 * 拖动重排块：用**一次** edit 完成移动（保证一次撤销回到原样、不重复/不丢块、可拖到文末）。
 * 块起点来自 Rust 的 BlockMeta.u16_start；块间换行分隔按「位置」保留，不重排全文空行。
 */
export function planBlockMove(
  text: string,
  starts: number[],
  from: number,
  to: number,
): { start: number; end: number; text: string } | null {
  const n = starts.length
  if (n < 2 || from < 0 || to < 0 || from >= n || to >= n || from === to) return null
  if (starts.some((x, i) => !Number.isFinite(x) || x < 0 || (i > 0 && x < starts[i - 1]!))) return null
  if (starts[0] !== 0) return null
  const lo = Math.min(from, to)
  const hi = Math.max(from, to)
  const rangeStart = starts[lo]!
  const rangeEnd = hi + 1 < n ? starts[hi + 1]! : text.length
  if (rangeEnd > text.length || rangeEnd <= rangeStart) return null
  const contents: string[] = []
  const seps: string[] = []
  for (let i = lo; i <= hi; i++) {
    const s = starts[i]!
    const e = i + 1 < n ? starts[i + 1]! : text.length
    const unit = text.slice(s, e)
    const m = /(?:\r?\n)+$/.exec(unit)
    const sep = m ? m[0] : ''
    contents.push(sep ? unit.slice(0, unit.length - sep.length) : unit)
    seps.push(sep)
  }
  const order = Array.from({ length: hi - lo + 1 }, (_, i) => i)
  const [moved] = order.splice(from - lo, 1)
  order.splice(to - lo, 0, moved!)
  const body = order.map((idx, pos) => contents[idx]! + seps[pos]!).join('')
  return { start: rangeStart, end: rangeEnd, text: body }
}
