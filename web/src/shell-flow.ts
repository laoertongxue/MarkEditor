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


/** 语义化版本比较：仅接受 x.y.z（可带 -pre）；无法解析返回 0。返回 -1/0/1。 */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string): number[] | null => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim())
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
  }
  const pa = parse(a)
  const pb = parse(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! > pb[i]! ? 1 : -1
  }
  return 0
}

/**
 * 面包屑文本（标题由标签/H1 承担，不再重复文件名）：
 * - 库内：相对笔记库的祖先文件夹路径（根目录笔记显示库目录名）；
 * - 库外：当前文件所在目录，用户主目录缩写成 `~`（完整路径留在 title）。
 */
export function formatCrumb(docPath: string, notesRoot: string): string {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
  const p = norm(docPath)
  if (!p) return ''
  const root = norm(notesRoot)
  const relDir = (rel: string): string => {
    const parts = rel.split('/').filter(Boolean)
    parts.pop() // 去掉文件名
    return parts.join(' / ')
  }
  if (root && p.toLowerCase().startsWith(root.toLowerCase() + '/')) {
    const rel = p.slice(root.length + 1)
    const shown = relDir(rel)
    return shown || root.split('/').pop() || '笔记库'
  }
  const slash = p.lastIndexOf('/')
  const dir = slash >= 0 ? p.slice(0, slash) || '/' : ''
  // Windows 盘符/Unix 主目录 → ~（不把 /tmp/... 等非家目录路径误缩写）。
  return dir.replace(/^(?:[A-Za-z]:)?\/(?:Users|home)\/[^/]+(?=\/|$)/i, '~')
}
