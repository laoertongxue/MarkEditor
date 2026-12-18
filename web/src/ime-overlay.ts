/**
 * 组字期间代理 textarea 的锚点决策。
 *
 * macOS WKWebView + 搜狗等输入法：每次 compositionupdate 都挪动被聚焦的隐藏 textarea 会打断
 * 系统 marked text，输入法把当前拼音拆成多段 compositionend 并提交原始拼音（实测：标题中
 * 组字到第 4 键提前 end `xiuf`，下一个 `u` 另起一段，原始 xiufu 进文档）。
 * WebKit 上组字开始后把代理框固定在组字起点，只移动预编辑幽灵与光标；候选窗锚在起点。
 * Windows/WebView2 的候选窗在 textarea 内部 caret 上，仍需跟到预编辑末尾。
 */
export function proxyAnchorFor(
  rect: { left: number; top: number },
  height: number,
  preeditW: number,
  composing: boolean,
  webkit: boolean,
): { left: number; top: number; width: number; height: number } {
  const stationary = webkit && composing
  return {
    left: stationary ? rect.left : rect.left + preeditW,
    top: rect.top,
    width: 1,
    height,
  }
}
