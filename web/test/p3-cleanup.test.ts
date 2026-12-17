// P3 收尾：设置同步/旧值回显/命令一致/A11y/CSS 清理与 Rust 死代码守卫。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const main = read('../src/main.ts')
const ui = read('../src/ui.ts')
const html = read('../index.html')
const css = read('../src/style.css')
const readme = read('../../README.md')
const plan = read('../../docs/调整方案.md')
const lib = read('../../src-tauri/src/lib.rs')
const settingsRs = read('../../src-tauri/src/app/settings.rs')
const draftsRs = read('../../src-tauri/src/app/drafts.rs')
const historyRs = read('../../src-tauri/src/app/history.rs')
const ci = read('../../.github/workflows/ci.yml')

// P3-05：设置里写作视图文案与状态栏一致 + 按钮有选中态/aria-pressed
assert.ok(/状态栏右侧常驻；禅会收起书架、顶栏、大纲与状态栏/.test(ui), 'writing-view hint outdated')
assert.ok(/paintEditorModes/.test(ui) && /getEditorModes/.test(ui) && /aria-pressed/.test(ui), 'settings mode buttons need paint state')
assert.ok(/getEditorModes: \(\) => \(\{ focus: focusMode, typewriter: typewriterMode, zen: zenMode \}\)/.test(main), 'main must expose live editor modes')
assert.ok((ui.match(/paintEditorModes\(\)/g) || []).length >= 3, 'modes painted on show/click')
assert.ok(/\.quick-export button\.on\s*\{[^}]*background:\s*var\(--accent-soft\)/.test(css), 'selected mode button style missing')

// P3-06：旧版/非预设阅读值不伪装成预设
assert.ok(/syncReadingSelect/.test(ui) && /data-current-value|dataset\.currentValue/.test(ui), 'legacy option insertion missing')
for (const s of ['当前 ${r.colWidth}px', '当前行距 ${lh}', '当前段距 ${gap}']) assert.ok(ui.includes(s), `missing legacy option label: ${s}`)
assert.equal(/includes\(r\.lineHeight\) \? r\.lineHeight : 1\.8/.test(ui), false, 'must not misreport legacy lineHeight as 1.8')

// P3-07：命令/菜单/入口一致
assert.equal(/id: 'mode'/.test(main), false, 'mode id must be unified to sidebar')
assert.ok(/id: 'sidebar'[^\n]*CmdOrCtrl\+Shift\+M/.test(main), 'sidebar command missing')
assert.ok(/\.\.\.BLOCK_COMMANDS\.map\(/.test(main), 'command palette must include paragraph block commands')
for (const id of ['export-docx', 'print', 'pick-notes-root', 'shortcuts', 'about']) assert.ok(new RegExp(`id: '${id}'`).test(main), `missing command ${id}`)
assert.ok(/function showShortcuts\(\)[\s\S]*?for \(const c of baseCommands\)/.test(main), 'shortcut help must share baseCommands')
assert.equal(/showShortcuts[\s\S]{0,800}仅列|加粗 \$\{shortcutLabel/.test(main), false, 'handwritten shortcut list must go')
assert.ok(/uiShot === 'appearance'/.test(main) && /ui=appearance/.test(main), 'ui acceptance hook should be appearance')
assert.equal(/ui=themes|uiShot === 'themes'/.test(main), false, 'themes acceptance hook must be removed')
assert.equal(/id="toolbar"|btn-settings|srcmode-btn|setdefault-btn/.test(html), false, 'legacy hidden toolbar must be removed')
assert.equal(/btn-new|btn-settings|#srcmode-btn/.test(main.slice(main.indexOf('function wire') - 50000, main.indexOf('function wire') + 30000)), false, 'legacy toolbar wiring must be removed')
assert.ok(/const MENU: &\[MenuGroup\][\s\S]*?\("sidebar", "显示 \/ 隐藏书架", Some\("CmdOrCtrl\+Shift\+M"\)\)/.test(lib), 'native menu needs sidebar accelerator')

// P3-08：状态栏中间空槽不画线
assert.ok(/\.status-center:has\(#status-perf:empty\)\s*\{[^}]*border:\s*0[^}]*padding:\s*0/.test(css), 'empty status-center borders must be hidden')

// P3-09：dock 拉通栏且选中态更明确
assert.ok(/#shelf-dock\s*\{[^}]*width:\s*calc\(100% - 32px\)[^}]*justify-content:\s*space-around/.test(css), 'dock should span sidebar width')
assert.ok(/#shelf-dock \.dock-btn\.on\s*\{[^}]*background:\s*var\(--accent-soft\)[^}]*box-shadow:\s*inset/.test(css), 'dock active state needs stronger contrast')
assert.ok(/aria-selected/.test(main) && /classList\.toggle\('on', on\)/.test(main), 'dock state wiring missing')

// P3-11：减弱动效
assert.ok(/@media \(prefers-reduced-motion: reduce\)/.test(css), 'reduced-motion media query missing')
assert.ok(/\.md-caret\s*\{[^}]*animation:\s*none\s*!important/.test(css), 'caret blink must stop in reduced motion')
assert.ok(/animation-iteration-count:\s*1\s*!important/.test(css) && /transition-duration:\s*0\.01ms\s*!important/.test(css), 'global motion damping missing')

// P3-12：旧主题/深色/旧色板/旧 820 断点清理；重复的关键选择器归并；token 化
for (const dead of ['data-theme', '.theme-card', '.code-theme-card', '.menu-code-themes', '.theme-cards-named', 'max-width: 820px', '#7c9a84', '#ff7b72', '#0969da', '#8250df', '#cf222e', '#fff3a3']) {
  assert.equal(css.includes(dead), false, `dead CSS remains: ${dead}`)
}
assert.ok(/--danger-muted: #a64d4d;/.test(css) && /--accent-alt: #7a5f9e;/.test(css), 'no self-referential tokens')
assert.ok(/:root\s*\{[^}]*--fg-icon-muted:/.test(css) && /--mark-bg:/.test(css) && /--control-border:/.test(css) && /--shadow-dock:/.test(css) && /--shadow-menu:/.test(css), 'semantic tokens missing')
const nonRoot = css.replace(/:root\s*\{[\s\S]*?\n\}/, '')
for (const hex of ['#b83a2e', '#c5cbd0', '#dff2e8', '#7a8187', '#c9862a', '#cf222e', '#3d6df2', '#3b82f6', '#d1242f', '#d0d7de', '#b5762a', '#b44545', '#a64d4d', '#7a5f9e', '#f2f5f3', '#f1f6f2', '#f5f2fa', '#faf5ea', '#faf0ee']) assert.equal(nonRoot.includes(hex), false, `hardcoded palette color left: ${hex}`)
const count = (re: RegExp) => (css.match(re) || []).length
assert.equal(count(/^#topbar \{$/gm), 1, 'duplicate #topbar rules')
assert.equal(count(/^#docbar \{$/gm), 1, 'duplicate #docbar rules')
assert.equal(count(/^\.tab \{$/gm), 1, 'duplicate .tab rules')
assert.equal(count(/^#outline-panel\s*\{/gm), 1, 'duplicate #outline-panel rules')
assert.equal(count(/^#welcome \{$/gm), 1, 'duplicate #welcome rules')
assert.equal(count(/^#statusbar \{$/gm), 1, 'duplicate #statusbar rules')
assert.equal(count(/^\.menu \{$/gm), 1, 'duplicate .menu rules')
assert.equal(count(/^\.outline-row\.cur\s*\{/gm), 1, 'duplicate .outline-row.cur rules')

// CI 跨平台零告警：macOS/测试专用 helper 必须带 cfg，避免非 macOS -D warnings 报 dead_code
assert.ok(/#\[cfg\(target_os = "macos"\)\]\s*\nfn percent_encode/.test(lib), 'percent_encode must be macOS-only')
const spellRs = read('../../src-tauri/src/app/spell.rs')
assert.ok(/#\[cfg\(any\(target_os = "macos", test\)\)\]\s*\n(?:pub\(crate\) )?fn parse_ranges/.test(spellRs), 'parse_ranges cfg missing')
assert.ok(/#\[cfg\(any\(target_os = "macos", test\)\)\]\s*\nfn b64/.test(spellRs), 'b64 cfg missing')

// P3-01：Rust 清理 / 零 warning 门禁
assert.equal(/pub theme:|pub code_theme:|theme:\s*String|code_theme:\s*String/.test(settingsRs), false, 'legacy Settings theme fields remain')
assert.equal(/fn draft_key_for_path|sha2|Sha256/.test(draftsRs), false, 'dual draft key function remains')
assert.equal(/fn export_html\b|generate_handler!\[[^\]]*export_html/.test(lib.slice(0, lib.indexOf('pub fn run()'))), false, 'unused export_html command remains')
assert.equal(/\.lock\(\)\.unwrap\(\)/.test(read('../../src-tauri/src/lib.rs')), false, 'poison-unsafe doc mutex lock remains')
assert.ok(/fn lock<T>\(/.test(lib) && /lock\(&state\.docs\)/.test(lib), 'poison-safe lock helper should be used')
assert.ok(/#\[cfg\(test\)\]\s*\n(?:pub\s+)?(?:const MAX_VERSIONS|fn snapshot_in)/.test(historyRs), 'history test-only items should be cfg(test)')
assert.ok(/cargo rustc --manifest-path src-tauri\/Cargo\.toml --lib -- -D warnings/.test(ci) && /cargo clippy --manifest-path src-tauri\/Cargo\.toml --lib -- -D warnings/.test(ci), 'CI must enforce zero-warning lib build + strict lib clippy')
assert.ok(/cargo clippy --manifest-path src-tauri\/Cargo\.toml --all-targets -- -D warnings/.test(ci), 'CI static clippy must be blocking for all targets')
assert.ok(/npm run test:browser/.test(ci), 'CI should run browser DOM E2E on Linux')
const pkg = JSON.parse(read('../../package.json')) as { scripts: Record<string, string> }
assert.equal(pkg.scripts['test:browser'], 'node scripts/test-browser.mjs')
assert.equal(/ZEN_KEY/.test(main), false, 'unused ZEN_KEY remains')

// P3-03：文档口径
assert.ok(readme.includes('## 版本记录') && readme.includes('以下为历史记录'), 'README history section needs framing')
assert.ok(readme.includes('应用数据回收站') && readme.includes('自包含 HTML') && readme.includes('本地标签元数据为准'), 'README claims must match implementation')
assert.ok(plan.startsWith('> **历史文档（v0.2.5）**'), 'legacy adjustment plan needs historical header')

// P3-02：测试覆盖清单（9 类均有对应测试文件/用例名，DOM 级端到端另记）
assert.ok(read('../../src-tauri/src/app/docx.rs').includes('docx_有无外框表格都保留全部单元格与列数'), 'P3-04 docx test missing')
assert.ok(read('../../src-tauri/src/app/trash.rs').includes('同毫秒') || read('../../src-tauri/src/app/trash.rs').includes('restore'), 'trash collision tests missing')
console.log('p3-cleanup ok')
