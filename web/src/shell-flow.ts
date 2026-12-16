/** 壳层流程的纯决策：启动打开哪个来源、保存设置时保留哪些旧字段。 */

export type StartupSource =
  | { kind: 'path'; path: string }
  | { kind: 'recent'; index: number }
  | { kind: 'none' }

/**
 * 启动来源优先级：外部待打开 > 本次会话刷新 > 「恢复上次打开」的最近条目。
 * 最近条目只给 index：它必须经 Rust `claim_recent` 授权后才能 open_document。
 */
export function resolveStartupSource(
  pending: string[],
  sessionPath: string | null,
  startup: string,
  recent: string[],
): StartupSource {
  if (pending[0]) return { kind: 'path', path: pending[0] }
  if (sessionPath) return { kind: 'path', path: sessionPath }
  if (startup === 'last' && recent.length > 0) return { kind: 'recent', index: 0 }
  return { kind: 'none' }
}

/**
 * 保存设置时只继承上一版的 recent（菜单最近记录可能刚被 rememberRecent 更新）。
 * notes_root 等字段以本次 staged 的 next 为准，不能被旧内存值覆盖。
 */
export function prepareSettingsForSave<
  T extends { recent: string[]; notes_root: string },
  P extends { recent: string[]; notes_root?: string },
>(next: T, prev: P): T {
  return { ...next, recent: prev.recent }
}
