/** 编辑上下文判断（纯函数，便于回归测试）。 */

/** 光标前未闭合的行内代码反引号数为奇数 → 光标在 `inline code` 里。 */
export function insideInlineCode(raw: string, caret: number): boolean {
  const before = raw.slice(0, Math.max(0, Math.min(caret, raw.length)))
  let n = 0
  for (const ch of before) if (ch === '`') n++
  return n % 2 === 1
}

/**
 * 当前焦点是否在应用自己的文本控件里（输入框/文本域/下拉/可编辑区）。
 * `exempt` 传入编辑器自身的输入代理，正文代理不算“外部输入框”，快捷键仍归编辑器。
 */
export function isTextEntryTarget(ae: Element | null, exempt: Element[] = []): boolean {
  if (!ae || exempt.includes(ae)) return false
  const tag = ae.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return ae instanceof HTMLElement && ae.isContentEditable
}

/**
 * 系统拼写接口单次上限 20000 字：把全文按换行切成 ≤max 字的小段（尽量在换行处切），
 * 返回全文坐标区间；相邻段之间跳过的换行不进任何 chunk（与旧的直接切片行为一致）。
 */
export function spellChunks(text: string, max = 4000, min = 1000): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = []
  let offset = 0
  while (offset < text.length) {
    let end = Math.min(text.length, offset + max)
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end)
      if (nl > offset + min) end = nl
    }
    out.push({ start: offset, end })
    offset = end
    while (offset < text.length && text[offset] === '\n') offset++
  }
  return out
}

/** 跨块选择：锚点/焦点都是块内原始偏移。 */
export type SpanSel = { aBlock: number; aRaw: number; fBlock: number; fRaw: number }

/** 把锚点/焦点整理成从前往后的区间；反向拖选（从下往上）与同块反选都归一。 */
export function spanOrdered(sel: SpanSel | null): { b0: number; r0: number; b1: number; r1: number } | null {
  if (!sel) return null
  const { aBlock, aRaw, fBlock, fRaw } = sel
  if (aBlock < fBlock || (aBlock === fBlock && aRaw <= fRaw)) {
    return { b0: aBlock, r0: aRaw, b1: fBlock, r1: fRaw }
  }
  return { b0: fBlock, r0: fRaw, b1: aBlock, r1: aRaw }
}

/** 清掉 overlay 上所有跨块选区条（全选/切文档/新选择前调用）。 */
export function clearSpanMarks(root: ParentNode): void {
  root.querySelectorAll('.md-sel').forEach((n) => n.remove())
}


/** 防抖器（拼写滚动重算等）：连续 trigger 只跑最后一次；可取消；不留悬挂定时器。 */
export function createDebouncer(delayMs: number, run: () => void) {
  let timer: ReturnType<typeof setTimeout> | null = null
  return {
    trigger(ms = delayMs): void {
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        run()
      }, ms)
    },
    cancel(): void {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    },
    get pending(): boolean {
      return timer !== null
    },
  }
}

/**
 * 原生菜单/命令加速键的保护决策（runCmd 开头）：
 * - 文本控件聚焦：⌘A→控件全选、⌘Z/⇧⌘Z→控件撤销重做；关闭标签/新建/打开/查找/禅不抢；
 * - 模态层（设置页/对话框）：关闭/新建/打开/查找/撤销/重做/全选/禅都不抢；
 * - 其余交回命令分发（正文/自定义动作）。
 */
export type RunCmdDisposition = 'exec' | 'skip' | 'select-all' | 'undo' | 'redo'
const TEXT_BLOCK_CMDS = ['close-tab', 'new', 'open', 'find', 'zen']
const MODAL_BLOCK_CMDS = ['close-tab', 'new', 'open', 'find', 'undo', 'redo', 'select-all', 'zen']
export function decideRunCmd(cmd: string | undefined, textEntry: boolean, modal: boolean): RunCmdDisposition {
  if (cmd && textEntry) {
    if (cmd === 'select-all') return 'select-all'
    if (cmd === 'undo' || cmd === 'redo') return cmd
    if (TEXT_BLOCK_CMDS.includes(cmd)) return 'skip'
  }
  if (cmd && modal && MODAL_BLOCK_CMDS.includes(cmd)) return 'skip'
  return 'exec'
}
