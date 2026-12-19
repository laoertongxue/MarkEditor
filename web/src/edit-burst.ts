/**
 * 输入 burst 能否并入上一帧撤销（Rust `Editor::edit_with_merge` 的合并链）。
 *
 * 只有「无换行的单字符纯插入 / 无换行的单字符纯删除」参与合并；
 * 粘贴多字、选区替换、换行、结构编辑（Enter/Tab/命令/拖动等不走这里）必须切开撤销帧。
 */
export function isBurstEdit(
  baseNorm: string,
  d: { start: number; end: number; text: string },
): boolean {
  const removed = baseNorm.slice(d.start, d.end)
  if (d.text === '') {
    if (!removed || removed.includes('\n')) return false
    return [...removed].length === 1
  }
  if (removed.length > 0 || d.text.includes('\n')) return false
  return [...d.text].length === 1
}

/** 输入来源是否允许并入上一帧：只有真正的连续键入（非 IME 确认、非粘贴）才合并。 */
export type BurstReason = 'input' | 'ime-confirm' | 'paste'

export function burstMerge(
  reason: BurstReason,
  baseNorm: string,
  d: { start: number; end: number; text: string },
): boolean {
  return reason === 'input' && isBurstEdit(baseNorm, d)
}

/** 空 no-op 编辑（base 区间与替换文本相同）：不要发给 Rust，避免压入空撤销帧。 */
export function isNoopEdit(
  baseNorm: string,
  d: { start: number; end: number; text: string },
): boolean {
  return baseNorm.slice(d.start, d.end) === d.text
}
