/**
 * 源码 → 「可见文本 + 每字符对应源码区间」的投影（纯函数，供 caret.ts 做精确对齐）。
 *
 * 解决旧贪心 align() 的三类失效：
 * - 长 URL / 长行内 HTML 属性里夹着 >64 字符的不可见语法，旧实现直接放弃；
 * - HTML 实体（&copy; / &lt; / &nbsp; / &#x1F600;）解码后与源码字符不同，旧实现错位到段尾；
 * - 反斜杠转义（\* / \\ / \_）与行内 HTML 标签（<b>…</b>）的标签字符被当成可见文本，
 *   旧实现把光标映射到 `\` 后或标签名中间，一打字就破坏转义/标签。
 *
 * 只做投影；与真实 DOM 文本不一致时由 caret.ts 回退旧贪心（例如脚注编号、KaTeX 合成文本）。
 */

export type VisibleProjection = {
  /** 投影后的可见文本（UTF-16 code unit，与 DOM text 同单位）。 */
  text: string
  /** 每个可见 code unit 对应的源码起始偏移。 */
  starts: number[]
  /** 每个可见 code unit 对应的源码结束偏移；代理对/多 code unit 实体各 unit 共用同一 span。 */
  ends: number[]
}

/** HTML4 命名实体（CommonMark 实体语法的常用全集；HTML5 新增的极少见名未收录会回退贪心）。 */
const NAMED: Record<string, string> = {
  AElig: "\u00c6", Aacute: "\u00c1", Acirc: "\u00c2", Agrave: "\u00c0",
  Alpha: "\u0391", Aring: "\u00c5", Atilde: "\u00c3", Auml: "\u00c4",
  Beta: "\u0392", Ccedil: "\u00c7", Chi: "\u03a7", Dagger: "\u2021",
  Delta: "\u0394", ETH: "\u00d0", Eacute: "\u00c9", Ecirc: "\u00ca",
  Egrave: "\u00c8", Epsilon: "\u0395", Eta: "\u0397", Euml: "\u00cb",
  Gamma: "\u0393", Iacute: "\u00cd", Icirc: "\u00ce", Igrave: "\u00cc",
  Iota: "\u0399", Iuml: "\u00cf", Kappa: "\u039a", Lambda: "\u039b",
  Mu: "\u039c", Ntilde: "\u00d1", Nu: "\u039d", OElig: "\u0152",
  Oacute: "\u00d3", Ocirc: "\u00d4", Ograve: "\u00d2", Omega: "\u03a9",
  Omicron: "\u039f", Oslash: "\u00d8", Otilde: "\u00d5", Ouml: "\u00d6",
  Phi: "\u03a6", Pi: "\u03a0", Prime: "\u2033", Psi: "\u03a8",
  Rho: "\u03a1", Scaron: "\u0160", Sigma: "\u03a3", THORN: "\u00de",
  Tau: "\u03a4", Theta: "\u0398", Uacute: "\u00da", Ucirc: "\u00db",
  Ugrave: "\u00d9", Upsilon: "\u03a5", Uuml: "\u00dc", Xi: "\u039e",
  Yacute: "\u00dd", Yuml: "\u0178", Zeta: "\u0396", aacute: "\u00e1",
  acirc: "\u00e2", acute: "\u00b4", aelig: "\u00e6", agrave: "\u00e0",
  alefsym: "\u2135", alpha: "\u03b1", amp: "&", and: "\u2227",
  ang: "\u2220", apos: "'", aring: "\u00e5", asymp: "\u2248",
  atilde: "\u00e3", auml: "\u00e4", bdquo: "\u201e", beta: "\u03b2",
  brvbar: "\u00a6", bull: "\u2022", cap: "\u2229", ccedil: "\u00e7",
  cedil: "\u00b8", cent: "\u00a2", chi: "\u03c7", circ: "\u02c6",
  clubs: "\u2663", cong: "\u2245", copy: "\u00a9", crarr: "\u21b5",
  cup: "\u222a", curren: "\u00a4", dArr: "\u21d3", dagger: "\u2020",
  darr: "\u2193", deg: "\u00b0", delta: "\u03b4", diams: "\u2666",
  divide: "\u00f7", eacute: "\u00e9", ecirc: "\u00ea", egrave: "\u00e8",
  empty: "\u2205", emsp: "\u2003", ensp: "\u2002", epsilon: "\u03b5",
  equiv: "\u2261", eta: "\u03b7", eth: "\u00f0", euml: "\u00eb",
  euro: "\u20ac", exist: "\u2203", fnof: "\u0192", forall: "\u2200",
  frac12: "\u00bd", frac14: "\u00bc", frac34: "\u00be", frasl: "\u2044",
  gamma: "\u03b3", ge: "\u2265", gt: ">", hArr: "\u21d4",
  harr: "\u2194", hearts: "\u2665", hellip: "\u2026", iacute: "\u00ed",
  icirc: "\u00ee", iexcl: "\u00a1", igrave: "\u00ec", image: "\u2111",
  infin: "\u221e", int: "\u222b", iota: "\u03b9", iquest: "\u00bf",
  isin: "\u2208", iuml: "\u00ef", kappa: "\u03ba", lArr: "\u21d0",
  lambda: "\u03bb", lang: "\u2329", laquo: "\u00ab", larr: "\u2190",
  lceil: "\u2308", ldquo: "\u201c", le: "\u2264", lfloor: "\u230a",
  lowast: "\u2217", loz: "\u25ca", lrm: "\u200e", lsaquo: "\u2039",
  lsquo: "\u2018", lt: "<", macr: "\u00af", mdash: "\u2014",
  micro: "\u00b5", middot: "\u00b7", minus: "\u2212", mu: "\u03bc",
  nabla: "\u2207", nbsp: "\u00a0", ndash: "\u2013", ne: "\u2260",
  ni: "\u220b", not: "\u00ac", notin: "\u2209", nsub: "\u2284",
  ntilde: "\u00f1", nu: "\u03bd", oacute: "\u00f3", ocirc: "\u00f4",
  oelig: "\u0153", ograve: "\u00f2", oline: "\u203e", omega: "\u03c9",
  omicron: "\u03bf", oplus: "\u2295", or: "\u2228", ordf: "\u00aa",
  ordm: "\u00ba", oslash: "\u00f8", otilde: "\u00f5", otimes: "\u2297",
  ouml: "\u00f6", para: "\u00b6", part: "\u2202", permil: "\u2030",
  perp: "\u22a5", phi: "\u03c6", pi: "\u03c0", piv: "\u03d6",
  plusmn: "\u00b1", pound: "\u00a3", prime: "\u2032", prod: "\u220f",
  prop: "\u221d", psi: "\u03c8", quot: "\"", rArr: "\u21d2",
  radic: "\u221a", rang: "\u232a", raquo: "\u00bb", rarr: "\u2192",
  rceil: "\u2309", rdquo: "\u201d", real: "\u211c", reg: "\u00ae",
  rfloor: "\u230b", rho: "\u03c1", rlm: "\u200f", rsaquo: "\u203a",
  rsquo: "\u2019", sbquo: "\u201a", scaron: "\u0161", sdot: "\u22c5",
  sect: "\u00a7", shy: "\u00ad", sigma: "\u03c3", sigmaf: "\u03c2",
  sim: "\u223c", spades: "\u2660", sub: "\u2282", sube: "\u2286",
  sum: "\u2211", sup: "\u2283", sup1: "\u00b9", sup2: "\u00b2",
  sup3: "\u00b3", supe: "\u2287", szlig: "\u00df", tau: "\u03c4",
  there4: "\u2234", theta: "\u03b8", thetasym: "\u03d1", thinsp: "\u2009",
  thorn: "\u00fe", tilde: "\u02dc", times: "\u00d7", trade: "\u2122",
  uArr: "\u21d1", uacute: "\u00fa", uarr: "\u2191", ucirc: "\u00fb",
  ugrave: "\u00f9", uml: "\u00a8", upsih: "\u03d2", upsilon: "\u03c5",
  uuml: "\u00fc", weierp: "\u2118", xi: "\u03be", yacute: "\u00fd",
  yen: "\u00a5", yuml: "\u00ff", zeta: "\u03b6", zwj: "\u200d",
  zwnj: "\u200c",
}

function decodeNamed(name: string): string | null {
  if (Object.prototype.hasOwnProperty.call(NAMED, name)) return NAMED[name]!
  // 常见大写别名
  if (name === 'AMP' || name === 'LT' || name === 'GT' || name === 'QUOT') return NAMED[name.toLowerCase()]!
  if (name === 'COPY') return '©'
  if (name === 'REG') return '®'
  return null
}

/** 源码 `&` 起是否是一个 Markdown 实体 → 解码文本 + 结束位置（不含 & 时返回 null）。 */
export function decodeEntityAt(src: string, i: number): { text: string; end: number } | null {
  if (src[i] !== '&') return null
  const semi = src.indexOf(';', i + 1)
  if (semi < 0 || semi - i > 32) return null
  const body = src.slice(i + 1, semi)
  let text: string | null = null
  if (/^#x[0-9a-fA-F]+$/.test(body)) {
    const cp = Number.parseInt(body.slice(2), 16)
    if (cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) text = String.fromCodePoint(cp)
  } else if (/^#[0-9]+$/.test(body)) {
    const cp = Number.parseInt(body.slice(1), 10)
    if (cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) text = String.fromCodePoint(cp)
  } else if (/^[A-Za-z][A-Za-z0-9]+$/.test(body)) {
    text = decodeNamed(body)
  }
  return text != null ? { text, end: semi + 1 } : null
}

const ASCII_PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/

/** 从 `<` 起若是 HTML 标签/注释/声明/CDATA 则返回结束位置（不含则 null）。支持引号内 `>`。 */
export function htmlTagEnd(src: string, i: number): number | null {
  if (src[i] !== '<') return null
  if (src.startsWith('<!--', i)) {
    const e = src.indexOf('-->', i + 4)
    return e < 0 ? null : e + 3
  }
  if (src.startsWith('<![CDATA[', i)) {
    const e = src.indexOf(']]>', i + 9)
    return e < 0 ? null : e + 3
  }
  if (src[i + 1] === '!' || src[i + 1] === '?') {
    // DOCTYPE / 处理指令：粗略扫到 >（支持引号）
    let quote = ''
    for (let j = i + 2; j < src.length; j++) {
      const c = src[j]!
      if (quote) {
        if (c === quote) quote = ''
      } else if (c === '"' || c === "'") quote = c
      else if (c === '>') return j + 1
    }
    return null
  }
  const m = /^<\/?([A-Za-z][A-Za-z0-9-]*)/.exec(src.slice(i, i + 64))
  if (!m) return null
  let j = i + m[0].length
  // 标签名后必须是空白、/、>（否则像 <https://…> / <foo@bar> 这样的自动链接）
  if (j < src.length && !/[\s/>]/.test(src[j]!)) return null
  let quote = ''
  for (; j < src.length; j++) {
    const c = src[j]!
    if (quote) {
      if (c === quote) quote = ''
    } else if (c === '"' || c === "'") quote = c
    else if (c === '>') return j + 1
    else if (c === '<') return null
  }
  return null
}

function asciiPunct(ch: string): boolean {
  return ASCII_PUNCT.test(ch)
}

/** 找 backtick 围栏的闭合（长度恰为 n 的连续反引号串）。 */
function findBacktickClose(src: string, from: number, to: number, n: number): number {
  let i = from
  while (i < to) {
    if (src[i] === '`') {
      let k = 0
      while (i + k < to && src[i + k] === '`') k++
      if (k === n) return i
      i += k
    } else i++
  }
  return -1
}

/** 找配对的 `]`（支持嵌套方括号、反斜杠转义与反引号代码跨度）。 */
function findBracketClose(src: string, openIdx: number, to: number): number {
  let depth = 0
  let i = openIdx
  while (i < to) {
    const c = src[i]!
    if (c === '\\') {
      i += 2
      continue
    }
    if (c === '`') {
      let n = 0
      while (i + n < to && src[i + n] === '`') n++
      const close = findBacktickClose(src, i + n, to, n)
      i = close < 0 ? i + n : close + n
      continue
    }
    if (c === '[') depth++
    else if (c === ']') {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

/** 从 `(` 起找链接目标的配对 `)`（允许一层括号与反斜杠、引号）。 */
function findParenClose(src: string, openIdx: number, to: number): number {
  let depth = 0
  let i = openIdx
  let quote = ''
  while (i < to) {
    const c = src[i]!
    if (c === '\\') {
      i += 2
      continue
    }
    if (quote) {
      if (c === quote) quote = ''
    } else if ((c === '"' || c === "'") && i > openIdx + 1 && /\s/.test(src[i - 1]!)) {
      // 只有空白后的引号才是链接 title 的开始；URL 里的 it's 不能当引号（否则找不到闭合 paren）
      quote = c
    } else if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

type LinkMatch = { image: boolean; innerStart: number; innerEnd: number; end: number }

/** `[`（或 `![` 的 `[`）起是否构成链接/图片（行内/引用/快捷语法；是否真有定义交给回退校验）。 */
function parseLinkAt(src: string, bracket: number, to: number): LinkMatch | null {
  if (src[bracket] !== '[') return null
  const close = findBracketClose(src, bracket, to)
  if (close < 0) return null
  const image = bracket > 0 && src[bracket - 1] === '!'
  const innerStart = bracket + 1
  const innerEnd = close
  const next = close + 1
  if (next < to && src[next] === '(') {
    const pc = findParenClose(src, next, to)
    if (pc > next) return { image, innerStart, innerEnd, end: pc + 1 }
  }
  if (next < to && src[next] === '[') {
    const rc = findBracketClose(src, next, to)
    if (rc > next) return { image, innerStart, innerEnd, end: rc + 1 }
  }
  // 快捷引用 [text]：若没有对应定义，真实 DOM 是字面 [text] → 投影会不匹配并回退贪心
  return { image, innerStart, innerEnd, end: close + 1 }
}

/** 在 from..to 找与 c×n 长度相同的闭合分隔符串（跳过转义、代码跨度；不跨软换行限制暂不做）。 */
function findEmphasisClose(src: string, from: number, to: number, c: string, n: number): number {
  let i = from
  while (i < to) {
    const ch = src[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') {
      let k = 0
      while (i + k < to && src[i + k] === '`') k++
      const close = findBacktickClose(src, i + k, to, k)
      i = close < 0 ? i + k : close + k
      continue
    }
    if (ch === c) {
      let k = 0
      while (i + k < to && src[i + k] === c) k++
      // CommonMark：下划线不能作 word 内部的闭合（`_foo_bar_` 只有最后一个 `_` 能闭合）
      if (c === '_' && i > 0 && i + k < to && /[A-Za-z0-9]/.test(src[i - 1]!) && /[A-Za-z0-9]/.test(src[i + k]!)) {
        i += k
        continue
      }
      if (k === n) return i
      if (k > n) {
        // 嵌套：`**bold *italic***` 的尾 run 同时关闭内层 `*` 与外层 `**`。
        // 若内层（from..i）已有长度为 k-n 的同字符未闭 run，把前 k-n 个留给内层，外层用最后 n 个。
        const need = k - n
        let j = from
        while (j < i) {
          if (src[j] === '\\') {
            j += 2
            continue
          }
          if (src[j] === c) {
            let r = 0
            while (j + r < i && src[j + r] === c) r++
            if (r === need) return i + need
            j += r
            continue
          }
          j++
        }
      }
      i += k
      continue
    }
    i++
  }
  return -1
}

export function projectVisible(src: string): VisibleProjection {
  const starts: number[] = []
  const ends: number[] = []
  let text = ''

  const push = (str: string, s: number, e: number, atomic = false): void => {
    if (!str) return
    if (atomic) {
      // 代理对/多 code unit 的实体：各 unit 共用同一 span；align 构造 map 时不会让光标落进半个字符。
      for (let k = 0; k < str.length; k++) {
        text += str[k]
        starts.push(s)
        ends.push(e)
      }
      return
    }
    if (str.length === 1) {
      text += str
      starts.push(s)
      ends.push(e)
      return
    }
    // 普通字符串：按 code point 推进（保留代理对原子 span）
    let idx = 0
    let off = s
    while (idx < str.length) {
      const cp = str.codePointAt(idx)!
      const len = cp > 0xffff ? 2 : 1
      for (let k = 0; k < len; k++) {
        text += str[idx + k]
        starts.push(off)
        ends.push(off + len)
      }
      idx += len
      off += len
    }
  }

  // 块级语法不参与可见文本（DOM 里标题没有 `## `、列表项没有 `- `、任务没有 `[ ] `）。
  // 不做这层：`# 标题 &copy; 尾` 投影成 `# 标题 © 尾`，与 DOM 失配后退回贪心，实体后字符全落段尾。
  let scanFrom = 0
  let scanTo = src.length
  let blockList = false
  const atx = /^ {0,3}#{1,6}[ \t]+/.exec(src)
  if (atx) {
    scanFrom = atx[0].length
    const closeHash = /[ \t]+#+[ \t]*$/.exec(src)
    if (closeHash && closeHash.index > scanFrom) scanTo = closeHash.index
  } else {
    const firstList = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/.exec(src)
    if (firstList) {
      blockList = true
      scanFrom = firstList[0].length
    } else {
      const setext = /^([^\n]+)\r?\n {0,3}(?:=+|-+)[ \t]*(?:\r?\n)?$/.exec(src)
      if (setext && !setext[1]!.startsWith('#')) scanTo = setext[1]!.length
    }
  }

  const scan = (from: number, to: number): void => {
    let i = from
    while (i < to) {
      const ch = src[i]!

      // 硬换行：行末两个以上空格 + 换行 → 行内 <br> 后仍有一个换行文本节点（DOM 可见 \n）。
      if (ch === ' ' && src[i + 1] === ' ') {
        let j = i
        while (j < to && src[j] === ' ') j++
        if (j < to && src[j] === '\n') {
          push('\n', i, j + 1)
          i = j + 1
          continue
        }
        if (j < to && src[j] === '\r' && src[j + 1] === '\n') {
          push('\n', i, j + 2)
          i = j + 2
          continue
        }
      }

      // CRLF：DOM 文本节点归一成 \n（列表项间换行仍不可见，由下面 blockList 处理）
      if (ch === '\r' && src[i + 1] === '\n') {
        if (blockList) {
          let j = i + 2
          while (j < to && /[ \t\r\n]/.test(src[j]!)) j++
          const m = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/.exec(src.slice(j, to))
          if (m) {
            i = j + m[0].length
            continue
          }
          let only = i + 2
          while (only < to && /[ \t\r\n]/.test(src[only]!)) only++
          if (only >= to) {
            i = to
            continue
          }
        }
        push('\n', i, i + 2)
        i += 2
        continue
      }

      // 列表项之间/嵌套标记与换行不产生可见文本（块级列表）。
      if (blockList && ch === '\n') {
        let j = i + 1
        while (j < to && /[ \t\r\n]/.test(src[j]!)) j++
        const m = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/.exec(src.slice(j, to))
        if (m) {
          i = j + m[0].length
          continue
        }
        let only = i + 1
        while (only < to && /[ \t\r\n]/.test(src[only]!)) only++
        if (only >= to) {
          i = to
          continue
        }
      }

      // 反斜杠转义 / 硬换行
      if (ch === '\\') {
        if (i + 1 < to && src[i + 1] === '\n') {
          push('\n', i, i + 2)
          i += 2
          continue
        }
        if (i + 2 < to && src[i + 1] === '\r' && src[i + 2] === '\n') {
          push('\n', i, i + 3)
          i += 3
          continue
        }
        if (i + 1 < to && asciiPunct(src[i + 1]!)) {
          push(src[i + 1]!, i, i + 2, true)
          i += 2
          continue
        }
        push('\\', i, i + 1)
        i++
        continue
      }

      // HTML 实体
      if (ch === '&') {
        const ent = decodeEntityAt(src, i)
        if (ent) {
          push(ent.text, i, ent.end, true)
          i = ent.end
          continue
        }
      }

      // 自动链接 / 原始 HTML 标签
      if (ch === '<') {
        const auto = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/.exec(src.slice(i, Math.min(to, i + 2048)))
        if (auto) {
          // 内层可见文本；逐字符映射回源码（不含 < >）
          const inner = auto[1]!
          push(inner, i + 1, i + 1 + inner.length, false)
          i += auto[0].length
          continue
        }
        const email = /^<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)>/.exec(src.slice(i, Math.min(to, i + 320)))
        if (email) {
          push(email[1]!, i + 1, i + 1 + email[1]!.length, false)
          i += email[0].length
          continue
        }
        const te = htmlTagEnd(src, i)
        if (te != null && te <= to) {
          i = te
          continue
        }
      }

      // 行内代码跨度：内容里的实体/反斜杠/标记一律字面
      if (ch === '`') {
        let n = 0
        while (i + n < to && src[i + n] === '`') n++
        const close = findBacktickClose(src, i + n, to, n)
        if (close >= 0) {
          let cs = i + n
          let ce = close
          // CommonMark：两端各有一个空格且内容非全空格时，剥掉一层空格
          if (ce - cs >= 2 && src[cs] === ' ' && src[ce - 1] === ' ' && /[^ ]/.test(src.slice(cs, ce))) {
            cs++
            ce--
          }
          for (let k = cs; k < ce; k++) {
            const c = src[k]!
            if (c === '\r' && k + 1 < ce && src[k + 1] === '\n') {
              push(' ', k, k + 2)
              k++
            } else if (c === '\n') push(' ', k, k + 1)
            else push(c, k, k + 1)
          }
          i = close + n
          continue
        }
        push(src.slice(i, i + n), i, i + n)
        i += n
        continue
      }

      // 图片 / 链接
      if (ch === '!' && src[i + 1] === '[') {
        const lk = parseLinkAt(src, i + 1, to)
        if (lk && lk.end <= to) {
          i = lk.end // 图片 alt 不可见；整段语法跳过
          continue
        }
        push('!', i, i + 1)
        i++
        continue
      }
      if (ch === '[') {
        const lk = parseLinkAt(src, i, to)
        if (lk && lk.end <= to) {
          scan(lk.innerStart, lk.innerEnd)
          i = lk.end
          continue
        }
        push('[', i, i + 1)
        i++
        continue
      }

      // 简单强调/删除线/高亮（成对且长度相等的分隔符；复杂嵌套不匹配时会由 caret.ts 回退贪心）
      if (ch === '*' || ch === '_' || ch === '~' || ch === '=') {
        let n = 0
        while (i + n < to && src[i + n] === ch) n++
        const intraWordUnderscore =
          ch === '_' && i > 0 && i + n < to && /[A-Za-z0-9]/.test(src[i - 1]!) && /[A-Za-z0-9]/.test(src[i + n]!)
        const valid =
          !intraWordUnderscore &&
          ((ch === '=' && n === 2) ||
          (ch === '~' && n >= 2) ||
          ((ch === '*' || ch === '_') && n >= 1 && n <= 3))
        if (valid) {
          const close = findEmphasisClose(src, i + n, to, ch, n)
          if (close > i + n) {
            const inner = src.slice(i + n, close)
            if (inner.trim() !== '' && !/^\s/.test(inner) && !/\s$/.test(inner)) {
              scan(i + n, close)
              i = close + n
              continue
            }
          }
        }
        push(src.slice(i, i + n), i, i + n)
        i += n
        continue
      }

      // 普通字符（按 code point 推进，代理对作为一个 span）
      const cp = src.codePointAt(i)!
      const len = cp > 0xffff ? 2 : 1
      text += len === 2 ? src.slice(i, i + 2) : ch
      if (len === 2) {
        starts.push(i, i)
        ends.push(i + 2, i + 2)
      } else {
        starts.push(i)
        ends.push(i + 1)
      }
      i += len
    }
  }

  scan(scanFrom, scanTo)
  return { text, starts, ends }
}

/**
 * 源码偏移 → 元素内 DOM 可见偏移（投影精确时使用，比 align map 二分更准）。
 * 关键：源码偏移落在「最后一个可见字符之后、剩余语法里」时（例如链接文字后 `](url)` 中），
 * 应吸附到 **该字符之后**，不能二分回该字符之前。
 */
export function sourceOffsetToDomExact(p: VisibleProjection, offset: number): number {
  const n = p.text.length
  if (n === 0) return 0
  let u = 0
  while (u < n) {
    const s = p.starts[u]!
    const e = p.ends[u]!
    let k = u + 1
    while (k < n && p.starts[k] === s && p.ends[k] === e) k++
    if (offset < s) return u
    if (offset < e) return u
    if (offset === e) return k
    u = k
  }
  return n
}

/** 用投影结果对齐 DOM 文本；仅当投影文本与 DOM 完全一致时返回精确 map。 */
export function alignWithProjection(src: string, dom: string): Int32Array | null {
  const p = projectVisible(src)
  if (p.text !== dom) return null
  const n = dom.length
  const map = new Int32Array(n + 1)
  if (n === 0) {
    map[0] = 0
    return map
  }
  map[0] = p.starts[0]!
  for (let d = 1; d < n; d++) {
    const sameToken = p.starts[d] === p.starts[d - 1] && p.ends[d] === p.ends[d - 1]
    // 同一原子 token 的第二个 UTF-16 unit（代理对/多 unit 实体）之后直接跳到 token 末尾；
    // 不同可见字符之间映射到下一个字符的源码起点（跳过中间的 markdown 标记/URL/标签）。
    map[d] = sameToken ? p.ends[d]! : p.starts[d]!
  }
  map[n] = p.ends[n - 1]!
  return map
}


/**
 * 源码文本 ↔ DOM 文本的对齐表（供 caret.ts 与 Node 测试共用）。
 * `map[d]` = DOM 偏移 d（第 d 个 UTF-16 code unit 之前）对应的源码偏移；非递减。
 * 优先用投影精确对齐；投影与 DOM 不一致（脚注编号/KaTeX/列表标记等合成文本）时回退旧贪心。
 */
export function alignSource(src: string, dom: string): Int32Array | null {
  // shortcut: 单块 > 16384 字符不走投影（病态大量未配对括号/星号会 O(n²)），直接回退线性贪心；正常段落远小于此。
  if (src.length <= 16384) {
    const exact = alignWithProjection(src, dom)
    if (exact) return exact
  }
  // 回退旧贪心（脚注编号/KaTeX/列表标记等合成文本）；不再因长语法跳过 >64 字符直接放弃。
  const map = new Int32Array(dom.length + 1)
  let s = 0
  let d = 0
  let skipped = 0
  let matched = false
  while (d < dom.length && s < src.length) {
    if (src[s] === dom[d]) {
      map[d] = s
      s++
      d++
      skipped = 0
      matched = true
    } else {
      s++ // 源码里多出来的那个字符 = markdown 标记
      skipped++
      if (skipped > Math.max(64, src.length + 1)) return null
    }
  }
  if (!matched) {
    // 合成文本（脚注编号 "1"、任务列表的 "[x]" 等）：整段指到源码区间起点（标记是原子的）。
    return map
  }
  while (d <= dom.length) {
    map[d] = s
    d++
  }
  return map
}
