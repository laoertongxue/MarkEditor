/**
 * 代理 textarea：承载**当前块的源码**，透明地贴在渲染层的光标位置上。
 *
 * 浏览器负责 IME / 剪切板 / 键盘事件；我们只负责把 value 变成文档变更。
 * 它自己不显示文字（`color: transparent`），所以用户看到的始终是渲染结果。
 *
 * 为什么贴到光标位置而不是覆盖整块：Windows 的输入法候选窗锚在
 * **textarea 自身的 caret** 上（老 WebView2 有个 bug 会飞到屏幕左上角）。
 * 把一个 1px 宽的 textarea 挪到渲染层光标处，候选窗就落在对的地方。
 */

import { ImeGuard, isEnterKey, type ProxyInputReason } from './ime'

export type ProxyHandlers = {
  /** 输入（非组字）→ 提交当前值。ime-confirm = 组字刚确认，需 pending 防闪空；paste = 粘贴/拖入（不合并 burst）。 */
  onInput: (value: string, sel: number, reason: ProxyInputReason) => void
  /** 快捷键：返回 true 表示已处理（调用方负责 preventDefault）。 */
  onKey?: (e: KeyboardEvent) => boolean
  /**
   * Enter / 软换行（keydown 漏检时的 beforeinput 兜底）。
   * 返回 true 表示已处理，调用方会 preventDefault。
   */
  onEnter?: (shift: boolean) => boolean
  /** textarea 的选区变了（方向键 / Home / End）→ 重画光标。 */
  onSelection?: () => void
  /** 组字态变化。 */
  onComposing?: (composing: boolean) => void
  /** 预编辑串（空 = 清空幽灵）；at = 组字起点（textarea 偏移）。 */
  onPreedit?: (text: string, at: number) => void
}

export class Proxy {
  readonly ta: HTMLTextAreaElement
  readonly ime: ImeGuard

  constructor(
    private overlay: HTMLElement,
    h: ProxyHandlers,
  ) {
    const ta = document.createElement('textarea')
    ta.className = 'md-proxy'
    ta.spellcheck = false
    ta.setAttribute('autocomplete', 'off')
    ta.setAttribute('aria-label', '正文')
    this.ta = ta
    this.overlay.appendChild(ta)

    // 粘贴/拖入（含单字符）与键入走同一个 input 事件，只能靠 beforeinput.inputType 区分；
    // 一次性标记在紧随其后的 onCommit 里消费，标成 paste 让上层不并入上一段 burst。
    let pastePending = false
    ta.addEventListener('beforeinput', (e) => {
      const t = (e as InputEvent).inputType || ''
      pastePending = t === 'insertFromPaste' || t === 'insertFromPasteAsQuotation' || t === 'insertFromDrop'
    })
    this.ime = new ImeGuard(ta, {
      onCommit: (v, sel, reason) => {
        const pasted = pastePending
        pastePending = false
        h.onInput(v, sel, pasted && reason === 'input' ? 'paste' : reason)
      },
      onComposing: (c) => h.onComposing?.(c),
      onPreedit: (text, at) => h.onPreedit?.(text, at),
    })

    // keydown 可能给不出 key==='Enter'（WebKit+IME → Unidentified）；
    // 顺带记下 shift，供随后 beforeinput 兜底使用。
    let enterShift = false
    ta.addEventListener('keydown', (e) => {
      if (isEnterKey(e)) enterShift = e.shiftKey
      if (h.onKey?.(e)) {
        e.preventDefault()
        e.stopPropagation()
      }
    })
    ta.addEventListener('keyup', (e) => {
      if (isEnterKey(e)) enterShift = false
    })

    // textarea Enter → beforeinput insertLineBreak。
    // 仅当 keydown 没拦住默认换行时才会落到这里（例如 e.key 不是 Enter 但浏览器仍插入）。
    ta.addEventListener('beforeinput', (e) => {
      if (this.ime.isComposing) return
      if (e.inputType !== 'insertLineBreak' && e.inputType !== 'insertParagraph') return
      if (h.onEnter?.(enterShift)) e.preventDefault()
    })

    // textarea 里的方向键/Home/End 改的是 textarea 的选区 = 块内源码偏移，
    // 正好是我们要的语义 → 选区一变就重画光标。
    document.addEventListener('selectionchange', () => {
      if (document.activeElement === ta) h.onSelection?.()
    })
  }

  /** 换块：直接换内容（不在组字期才安全，调用方自己判断）。 */
  setValue(value: string, sel: number) {
    this.ta.value = value
    this.ta.setSelectionRange(sel, sel)
  }

  /** 把光标矩形换算成 overlay 内的坐标，贴上去（代理 textarea = 候选窗锚点）。 */
  place(rect: DOMRect, host: DOMRect) {
    const x = rect.left - host.left
    const y = rect.top - host.top
    this.ta.style.left = `${x}px`
    this.ta.style.top = `${y}px`
    this.ta.style.height = `${rect.height || 16}px`
  }
}

/**
 * 代理 textarea 的值与**原始源码**之间的换算。
 *
 * HTML 规范规定 textarea 的 value 要做"净化"：`\r\n` 与 `\r` 都被换成 `\n`。
 * 而 Rust 侧的文档是**原始字节**（Model B：原样写回，不做行尾转换）。
 * 所以块源码要存两份：
 * - `raw`：原始源码，字节真相，发给 Rust 的偏移用它；
 * - `norm`：规范化后的源码，textarea 持有它。
 *
 * 换算是逐字符的（一个 `\r\n` = 1 个归一化字符），所以偏移可以精确互换。
 */

/** 原始源码 → textarea 持有的规范化源码。 */
export function normalizeSource(raw: string): string {
  return raw.replace(/\r\n?/g, '\n')
}

/**
 * 原始偏移 → 规范化偏移。
 *
 * 注意：JS 的字符串下标就是 **UTF-16 code unit** 下标，
 * 所以代理对（emoji）占 2 个 unit——换算时必须按 2 走，否则含 emoji 的块会错位。
 */
export function rawToNorm(raw: string, rawOff: number): number {
  let r = 0
  let n = 0
  while (r < rawOff && r < raw.length) {
    if (raw.charCodeAt(r) === 13 && raw.charCodeAt(r + 1) === 10) {
      if (r + 2 > rawOff) break // 偏移落在 \r\n 中间 → 停在换行前
      r += 2
      n += 1 // \r\n 在 norm 里只占 1 个 unit
    } else {
      const w = unitWidth(raw.charCodeAt(r))
      if (r + w > rawOff) break // 落在代理对中间 → 停在前面
      r += w
      n += w
    }
  }
  return n
}

/** 规范化偏移 → 原始偏移。 */
export function normToRaw(raw: string, normOff: number): number {
  let r = 0
  let n = 0
  while (n < normOff && r < raw.length) {
    if (raw.charCodeAt(r) === 13 && raw.charCodeAt(r + 1) === 10) {
      r += 2
      n += 1
    } else {
      const w = unitWidth(raw.charCodeAt(r))
      r += w
      n += w
    }
  }
  return r
}

/** 一个 UTF-16 code unit 起始的字符占几个 unit（代理对占 2）。 */
function unitWidth(c: number): number {
  return c >= 0xd800 && c <= 0xdbff ? 2 : 1
}

/**
 * 两个字符串的差异：共同前缀 + 共同后缀，中间那段就是改动。
 *
 * 代理 textarea 的值每次只变几个字符，前后缀对齐比逐字符比对快得多。
 * 返回的 `start`/`end` 是偏移，`text` 是替换上去的内容。
 */
export function diff(
  oldS: string,
  newS: string,
): { start: number; end: number; text: string } | null {
  if (oldS === newS) return null
  const min = Math.min(oldS.length, newS.length)
  let p = 0
  while (p < min && oldS[p] === newS[p]) p++
  p = snapPair(newS, p)
  let s = 0
  while (
    s < oldS.length - p &&
    s < newS.length - p &&
    oldS[oldS.length - 1 - s] === newS[newS.length - 1 - s]
  ) {
    s++
  }
  return { start: p, end: oldS.length - s, text: newS.slice(p, newS.length - s) }
}

/** 别把代理对（emoji）切开：偏移落在代理对中间就往前退一个。 */
function snapPair(s: string, i: number): number {
  if (i > 0 && i < s.length) {
    const c = s.charCodeAt(i - 1)
    if (c >= 0xd800 && c <= 0xdbff) return i - 1
  }
  return i
}
