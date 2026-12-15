/**
 * 快捷键的平台写法。原生菜单仍用 CmdOrCtrl，由系统画；
 * 右键、更多菜单、欢迎页、命令面板读这里。
 */

const MAC =
  typeof navigator !== 'undefined' &&
  (/Mac|iPhone|iPad/.test(navigator.platform) || navigator.userAgent.includes('Mac'))

export function isMac(): boolean {
  return MAC
}

/** `CmdOrCtrl+Shift+S` → macOS `⌘⇧S`，其他系统 `Ctrl+Shift+S`。 */
export function shortcutLabel(accel: string): string {
  if (!accel) return ''
  if (!MAC) {
    return accel.replace(/CmdOrCtrl/g, 'Ctrl')
  }
  return accel
    .replace(/CmdOrCtrl/g, '⌘')
    .replace(/Alt/g, '⌥')
    .replace(/Shift/g, '⇧')
    .replace(/Enter/g, '↩')
    .replace(/\+/g, '')
}
