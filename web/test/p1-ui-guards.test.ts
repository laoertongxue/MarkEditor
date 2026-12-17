// P1-19 ~ P1-22 最小回归：标签页键盘/语义、+ 不随标签滚走、对比度 token、窄窗断点。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const ui = readFileSync(new URL('../src/ui.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

function between(src: string, a: string, b: string): string {
  const i = src.indexOf(a)
  assert.ok(i >= 0, `missing ${a}`)
  const j = src.indexOf(b, i + a.length)
  assert.ok(j > i, `missing ${b}`)
  return src.slice(i, j)
}

// P1-19: 标签有 tab 语义、可聚焦，支持方向键/Enter/Delete；关闭是独立可访问按钮
assert.ok(/id="tabs"[^>]*role="tablist"/.test(html), '#tabs needs role=tablist')
const tabs = between(ui, 'export function renderTabs(', '/** 查找替换面板的回调。 */')
assert.ok(/setAttribute\('role', 'tab'\)/.test(tabs), 'tab needs role=tab')
assert.ok(/aria-selected/.test(tabs), 'tab needs aria-selected')
assert.ok(/tabIndex/.test(tabs), 'tab needs roving tabindex')
assert.ok(/ArrowRight/.test(tabs) && /ArrowLeft/.test(tabs), 'tab needs arrow key navigation')
assert.ok(/ArrowRight/.test(tabs) && /onkeydown/.test(tabs), 'tab needs keydown handler')
assert.ok(/setAttribute\('aria-label', `关闭/.test(tabs), 'close control needs aria-label')
assert.ok(/document\.createElement\('button'\)/.test(tabs), 'close/add should be real buttons')
assert.equal(/\bdiv\.tab\b|className = 'tab'/.test(tabs), true)

// P1-21: + 挪出滚动容器；标签有最大宽度省略
assert.ok(/id="tab-add"/.test(html), 'tab-add button missing in index.html')
assert.ok(/id="tabs"[^>]*><\/div>\s*<button[^>]*id="tab-add"/.test(html), 'tab-add must sit outside #tabs scroll container')
assert.ok(main.indexOf("querySelector('#tab-add')") >= 0, 'main must wire #tab-add')
const tabRule = css.match(/#topbar[\s\S]*?\.tab \{[\s\S]*?\}/)
assert.ok(/\.tab\s*\{[^}]*max-width\s*:\s*\d+px/.test(css), '.tab needs max-width')
assert.ok(/\.tab-name\s*\{[^}]*min-width\s*:\s*0/.test(css), '.tab-name needs min-width:0')
assert.ok(/#tabs\s*\{[^}]*(overflow-x\s*:\s*auto|scroll)/.test(css), '#tabs scrolling missing')

// P1-20: 次级文字对比度提升；图标/版本徽标不再低对比
assert.ok(/--fg-faint:\s*#6b7176/.test(css), '--fg-faint should be darkened to #6b7176')
assert.ok(/\.tree-note \.tree-ico\s*\{[^}]*color:\s*var\(--fg-icon-muted\)/.test(css) && /--fg-icon-muted:\s*#7a8187/.test(css), 'tree note icon should be readable')
assert.ok(/\.brand-ver\s*\{[^}]*color:\s*var\(--accent\)[^}]*background:\s*var\(--accent-soft\)/.test(css), 'brand-ver should use token pair')

// P1-22: 窄窗断点：隐藏/收窄停靠大纲并限制书架宽度，不再把正文挤成 100px
assert.ok(/@media \(max-width:\s*900px\)\s*\{[\s\S]*#outline-panel\s*\{[^}]*display\s*:\s*none/.test(css), '<=900px must hide docked outline')
assert.ok(/@media \(max-width:\s*900px\)\s*\{[\s\S]*#sidebar\s*\{[^}]*width\s*:\s*min\(var\(--sidebar-w/.test(css), '<=900px must clamp sidebar width')

// P1-08: 设置右上按钮不再伪装成「完成/保存并关闭」
const settingsHead = between(ui, 'const closeBtn = document.createElement(', 'head.appendChild(closeBtn)')
assert.ok(closeBtnTextOk(settingsHead), 'settings close button copy/title mismatch')
function closeBtnTextOk(s: string): boolean {
  return /textContent = '关闭'/.test(s) && /放弃本次修改并关闭/.test(s) && !/保存并关闭/.test(s)
}
// P1-07: 保存设置不能被旧 notes_root 覆盖
assert.ok(/prepareSettingsForSave\(s, settings\)/.test(main), 'saveSettings must use prepareSettingsForSave')
assert.equal(/s\.notes_root = settings\.notes_root/.test(main), false, 'saveSettings still overwrites notes_root')

console.log('p1-ui-guards ok')
