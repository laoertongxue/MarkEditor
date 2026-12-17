// 剩余限制收敛：更新下载进度/取消、macOS PDF 纸张设置、自包含 HTML 导出、拼写滚动重扫。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const main = read('../src/main.ts')
const ui = read('../src/ui.ts')
const css = read('../src/style.css')
const readme = read('../../README.md')
const lib = read('../../src-tauri/src/lib.rs')
const exportRs = read('../../src-tauri/src/app/export.rs')
const exportTs = read('../src/export-html.ts')

// ---- P2-10 更新下载进度与取消 ----
assert.ok(/async function downloadUpdateWithProgress\(/.test(main), 'progress helper missing')
assert.ok(/update-download-progress/.test(main) && /cancel_update_download/.test(main), 'frontend must listen progress + call cancel')
assert.ok(/id = 'update-toast'/.test(main) && /正在下载更新…/.test(main) && /正在取消更新下载/.test(main), 'update toast UI missing')
assert.ok(/#fail-toast, #update-toast/.test(css), 'toast style should cover progress toast')
assert.ok(/static UPDATE_CANCEL: AtomicBool/.test(lib), 'Rust cancel flag missing')
assert.ok(/fn cancel_update_download\(\)/.test(lib) && /cancel_update_download,\n/.test(lib), 'cancel command not registered')
assert.ok(/fn save_update_stream_with\(/.test(lib) && /fn 更新下载_取消回调清理半成品/.test(lib), 'cancellable stream + test missing')
assert.ok(/"update-download-progress", \(0u64, total\)/.test(lib) && /"update-download-progress", \(bytes, total\)/.test(lib), 'Rust progress events missing')
assert.ok(/UPDATE_CANCEL\.load\(Ordering::SeqCst\)/.test(lib) && /UPDATE_CANCEL\.store\(false/.test(lib), 'cancel reset/check missing')

// ---- P2-14 macOS 导出 PDF 走系统打印面板（纸张/边距生效），Windows/Linux 保持直出 ----
const pdfFn = main.slice(main.indexOf('async function exportPdfDirect'), main.indexOf('async function exportDocumentPngPages'))
assert.ok(/os === 'macos'/.test(pdfFn) && /await printDocument\(\)/.test(pdfFn), 'macOS PDF must use print panel')
assert.ok(/存储为 PDF/.test(pdfFn), 'macOS PDF should tell user how to save')
assert.ok(/preparePrintStage\(\)/.test(pdfFn.slice(pdfFn.indexOf("os === 'macos'"))), 'Windows/Linux direct PDF path must remain')
assert.ok(/macOS 导出 PDF 走系统打印面板/.test(ui) && /不再固定 A4/.test(ui), 'settings hint must explain macOS print path')
assert.equal(/macOS 直出固定 A4|macOS 直出 PDF 仍固定/.test(readme + ui), false, 'outdated macOS A4 direct claim remains')
assert.ok(/纸张与边距对打印、Windows\/Linux 直出 PDF 与 macOS 打印面板/.test(readme), 'README PDF settings claim')

// ---- P2-16 自包含 HTML 导出（前端渲染台 + 内联 CSS/字体 + 本地图 data URL）----
const htmlFn = main.slice(main.indexOf("if (kind === 'html')"), main.indexOf("if (kind === 'pdf')"))
assert.ok(/preparePrintStage\(\)/.test(htmlFn) && /stageDocumentHtml\(stage/.test(htmlFn), 'HTML export must use rendered stage')
assert.ok(/export_html_file[\s\S]{0,120}html,/.test(htmlFn), 'HTML export must pass rendered html')
assert.ok(/export async function pageStyleText\(\): Promise<string>/.test(exportTs) && /export async function inlineCssAssets/.test(exportTs), 'CSS/font inlining missing')
assert.ok(/await pageStyleText\(\)/.test(exportTs), 'stageDocumentHtml must await inlined CSS')
assert.ok(/raw\.startsWith\('data:'\)/.test(exportTs), 'CSS url inliner missing filters')
assert.ok(/import \{ stageDocumentHtml \} from '\.\/export-html'/.test(main), 'main must use export-html module')
assert.ok(/html: Option<String>/.test(lib) && /Some\(rendered\) => rendered/.test(lib) && /None => with_doc/.test(lib), 'Rust export_html_file should accept rendered HTML with fallback')
assert.ok(/自包含 HTML/.test(readme) && !/公式为源码文本/.test(readme), 'README should claim self-contained HTML accurately')
assert.equal(/公式为源码文本/.test(ui), false, 'UI must not claim formula source text for HTML export')
assert.ok(/常规导出由前端渲染台生成自包含 HTML/.test(exportRs), 'export.rs fallback comment')

// ---- P2-25 拼写：挂载/滚动后重算（当前可见块都被检查，不只是首屏）----
assert.ok(/if \(prefs\.spellcheck\) scheduleSpellSoon\(420\)/.test(main), 'scroll should schedule respell')
assert.ok(/scheduleSpellSoon\(420\)/.test(main.slice(main.indexOf('scheduleSpellSoon(') + 20)), 'mount/scroll respell calls missing')
assert.ok(/function scheduleSpellSoon/.test(main) && /clearSpellMarks\(\)\n  void \(async/.test(main), 'stale marks must clear before respell')

console.log('residual ok')
