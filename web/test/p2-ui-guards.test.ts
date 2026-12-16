// P2-36 ~ P2-43 / P2-45 / P2-46 最小回归守卫：可访问性接线、可见性、token 与焦点。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const html = read('../index.html')
const css = read('../src/style.css')
const ui = read('../src/ui.ts')
const main = read('../src/main.ts')
const lib = read('../src/library.ts')

// P2-36：把手默认隐藏、只有 hover/focus-within 才显；li 把手不再常驻插进任务项
assert.ok(/\.blk-grip\s*\{[^}]*opacity:\s*0\s*;/.test(css), 'blk-grip default hidden')
assert.ok(/\.blk:hover\s+\.blk-grip[^{]*\{[^}]*opacity:\s*[.0-9]+\s*;/.test(css), 'blk-grip shows on hover')
assert.equal(/\.li-grip/.test(main), false, 'main must not create li-grip buttons')
assert.ok(/aria-label/.test(main.slice(main.indexOf('function wireBlockGrip'), main.indexOf('function wireDocAnchors')) || ''), 'grip needs aria-label')
assert.ok(/tabIndex\s*=\s*-1/.test(main.slice(main.indexOf('function wireBlockGrip'), main.indexOf('function wireDocAnchors')) || ''), 'grip must leave Tab order')

// P2-37：--ink/--mono 未定义变量不再引用
assert.equal(/var\(--ink\b/.test(css), false, 'undefined --ink remains')
assert.equal(/var\(--mono\b/.test(css), false, 'undefined --mono remains')

// P2-38：大纲行改成 button、有 aria-current、cur 用强调条（h1 也可见），关闭按钮扩大
const outline = ui.slice(ui.indexOf('export function createOutlinePanel'), ui.indexOf('export type OutlineItem') > 0 ? ui.indexOf('export type OutlineItem') : undefined)
assert.ok(/createElement\('button'\)/.test(outline), 'outline rows should be buttons')
assert.ok(/aria-current/.test(outline), 'outline needs aria-current')
assert.ok(/\.outline-row\.cur[^{]*\{[^}]*(::before|background|box-shadow)/.test(css), '.outline-row.cur needs visible marker not just weight')
assert.ok(/\.outline-close[^{]*\{[^}]*width:\s*2[4-9]px/.test(css), 'outline close hit target >=24px')

// P2-39：状态栏模式按钮 ≥24px 高、字号 ≥12px
assert.ok(/#statusbar\s*\{[^}]*height:\s*28px/.test(css), 'statusbar height should be 28')
assert.ok(/\.status-right\s+\.status-chip[^{]*\{[^}]*(min-height:\s*24px|height:\s*24px)[^}]*font-size:\s*12px|\.status-right\s+\.status-chip[^{]*\{[^}]*font-size:\s*12px[^}]*(min-height:\s*24px|height:\s*24px)/.test(css), 'mode chips need 24px hit + 12px font')

// P2-40：未保存状态可键盘操作（button）+ aria-live
assert.ok(/<button[^>]*id="status-saved"[^>]*>/.test(html), '#status-saved should be a button')
assert.ok(/id="status-saved"[^>]*aria-live="polite"|aria-live="polite"[^>]*id="status-saved"/.test(html), 'status-saved needs aria-live')

// P2-41：dock tab 与 tabpanel 关联、有方向键、设置按钮可命名；头部重复搜索移除
assert.ok(/data-tab="files"[^>]*aria-controls="lib-tree"/.test(html), 'files tab aria-controls')
assert.ok(/data-tab="search"[^>]*aria-controls="sidebar-search"/.test(html), 'search tab aria-controls')
assert.ok(/data-tab="backlinks"[^>]*aria-controls="backlinks-panel"/.test(html), 'backlinks tab aria-controls')
assert.ok(/id="shelf-settings"[^>]*aria-label="设置"[^>]*aria-haspopup="dialog"/.test(html), 'settings dock needs aria-label/haspopup')
assert.equal(/id="shelf-search"/.test(html), false, 'duplicate header search should be removed')
assert.ok(/setAttribute\('role', 'tabpanel'\)/.test(main) && /ArrowRight/.test(main), 'tabpanel role + dock arrow keys needed')

// P2-42：更多菜单打开聚焦首项、方向键/Esc、关闭归还焦点
const menu = main.slice(main.indexOf("document.querySelector('#icon-more')"), main.indexOf('  moreMenu.addEventListener') + 1)
assert.ok(/focus\(/.test(main.slice(main.indexOf('const setMenu ='), main.indexOf('const setMenu =') + 600)), 'setMenu open should focus first menuitem')
assert.ok(/moreMenu\.addEventListener\('keydown'/.test(main), 'more menu needs keydown handling')

// P2-43：欢迎页盖过 topbar/docbar 并能纵向滚动（短窗不裁切）
assert.ok(/#welcome\s*\{[^}]*z-index:\s*(3\d|[4-9]\d)/.test(css), 'welcome z-index must clear topbar/docbar')
assert.ok(/#welcome\s*\{[^}]*overflow-y:\s*auto/.test(css), 'welcome needs vertical scroll')

// P2-45：设置页模态语义、inert、焦点圈禁
assert.ok(/role',\s*'dialog'|role="dialog"/.test(ui), 'settings page role=dialog')
assert.ok(/aria-modal/.test(ui), 'settings page aria-modal')
assert.ok(/aria-labelledby/.test(ui), 'settings page aria-labelledby')
assert.ok(/\.inert\s*=\s*true/.test(ui) && /\.inert\s*=\s*false/.test(ui), 'settings page must toggle #app inert')
assert.ok(/e.key !== 'Tab'/.test(ui) && /const focusables = \[\.\.\.el\.querySelectorAll/.test(ui), 'settings page focus trap Tab listener')

// P2-46：书架行 aria-current/aria-expanded、重绘后恢复焦点、右键菜单 Esc/聚焦
assert.ok(/aria-current/.test(lib) && /aria-expanded/.test(lib), 'tree needs aria-current/aria-expanded')
assert.ok(/dataset\.focusKey|data-focus-key/.test(lib), 'tree should restore focus after repaint')
assert.ok(/focusActive\(\)/.test(lib) && /library\.focusActive\(\)/.test(main), 'library command should focus a visible row')
assert.ok(/const btns|menu\.querySelectorAll<HTMLButtonElement>\('button'\)/.test(main.slice(main.indexOf('function showLibraryContextMenu'), main.indexOf('function showLibraryContextMenu') + 2600)), 'context menu needs focusable items')
assert.ok(/lib-ctx-menu/.test(main.slice(main.indexOf("document.addEventListener('keydown', (e) => {\n    if (e.key !== 'Escape')"), main.indexOf("document.addEventListener('keydown', (e) => {\n    if (e.key !== 'Escape')") + 1400)), 'Escape handler must close lib context menu')

console.log('p2-ui-guards ok')
