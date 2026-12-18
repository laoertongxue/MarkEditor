// 真实中文 IME（Sogou/WKWebView）组字修复：代理锚点、预编辑可见性/字体、光标落点回归守卫。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { proxyAnchorFor } from '../src/ime-overlay.ts'

const rect = { left: 360, top: 420 }

// macOS WebKit 组字期：代理 textarea 必须固定在组字起点（每次 update 挪动会打断 marked text，
// 输入法提前 compositionend 并把原始拼音 xiuf 写进文档）。
assert.deepEqual(proxyAnchorFor(rect, 30, 40, true, true), { left: 360, top: 420, width: 1, height: 30 })
// 非组字 / 非 WebKit（Windows WebView2 候选窗锚在 textarea caret）：跟到预编辑末尾
assert.deepEqual(proxyAnchorFor(rect, 30, 40, false, true), { left: 400, top: 420, width: 1, height: 30 })
assert.deepEqual(proxyAnchorFor(rect, 30, 40, true, false), { left: 400, top: 420, width: 1, height: 30 })
assert.deepEqual(proxyAnchorFor(rect, 30, 0, false, false), { left: 360, top: 420, width: 1, height: 30 })

const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

// 锚点接线 + webkit 判定
assert.ok(/const webkit = document\.documentElement\.classList\.contains\('md-webkit'\)/.test(main))
assert.ok(/proxyAnchorFor\(rect, height, w, proxy\.ime\.isComposing, webkit\)/.test(main))
assert.equal(/proxy\.place\(new DOMRect\(rect\.left \+ w, rect\.top, 1, height\), host\)/.test(main), false, 'old unconditional move during composition must be gone')

// 预编辑字体必须取光标所在元素（标题 26px 粗体/行内粗体/代码），不能取 .blk 外壳（body 15px）
const spf = main.slice(main.indexOf('function syncProxyFont('), main.indexOf('function syncProxyFont(') + 1200)
assert.ok(/syncProxyFont\(blk: HTMLElement, src: string, off: number\)/.test(spf))
assert.ok(/sourceToDom\(blk, src, off\)/.test(spf) && /getComputedStyle\(host\)/.test(spf), 'proxy/preedit font must come from caret element')
assert.ok(/preeditEl\.style\.font = font/.test(spf))
assert.ok(/syncProxyFont\(blk, srcForCaret, offForCaret\)/.test(main))
assert.ok(main.indexOf('function syncProxyFont(') > 0 && /syncProxyFont\(blk, srcForCaret, offForCaret\)/.test(main))

// 预编辑幽灵不透明底色压住旧字 + 高层级；#overlay 必须在块文字之上
const pre = css.slice(css.indexOf('.md-ime-preedit {'), css.indexOf('.md-ime-preedit {') + 600)
assert.ok(/background:\s*var\(--bg\)/.test(pre), 'preedit needs opaque background to cover underlying glyphs')
assert.ok(/z-index:\s*3[0-9]/.test(pre), 'preedit z-index above blocks')
assert.ok(/#overlay\s*\{[^}]*z-index:\s*(3[0-9]|[4-9][0-9])/.test(css), 'overlay must be above blocks')
// 拖动手柄挪进左侧外沿并做成可辨按钮，不在标题正上方显示成脏点
const grip = css.slice(css.indexOf('.blk-grip {'), css.indexOf('.blk-grip {') + 500)
assert.ok(/left:\s*-\d+px/.test(grip) && /border-radius:\s*4px/.test(grip), 'grip should sit in gutter with button shape')
assert.ok(/\.blk \.blk-grip:hover\s*\{[^}]*background:/.test(css))

console.log('ime-overlay ok')
