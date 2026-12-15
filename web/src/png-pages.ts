/** scale 2 时画布约 16000px，所以按 CSS 高度 8000 分页。 */
export const PNG_PAGE_PX = 8000

/** 按块高把下标分成若干页。单块高于上限时调用方改走 PDF。 */
export function groupHeights(heights: number[], max = PNG_PAGE_PX): number[][] {
  const groups: number[][] = []
  let cur: number[] = []
  let h = 0
  heights.forEach((bh, i) => {
    const piece = Math.max(1, Math.ceil(bh))
    if (cur.length > 0 && h + piece > max) {
      groups.push(cur)
      cur = []
      h = 0
    }
    cur.push(i)
    h += piece
  })
  if (cur.length) groups.push(cur)
  return groups
}

export function blockTooTall(heights: number[], max = PNG_PAGE_PX): boolean {
  return heights.some((h) => h > max)
}
