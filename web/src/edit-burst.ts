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
