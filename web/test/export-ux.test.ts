// UX-05/06/07/08 接线与静态守卫（行为见 export-layout.html 真 Chrome 断言 + estimate-ux07 单测）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const root = (p: string) => read('../../' + p)
const main = root('web/src/main.ts')
const css = root('web/src/style.css')
const exportHtml = root('web/src/export-html.ts')
const exporter = root('web/src/exporter.ts')
const post = root('web/src/render-post.ts')
const eq = root('web/src/eq-fold.ts')
const virtual = root('web/src/virtual.ts')
const pkg = JSON.parse(root('package.json')) as { scripts: Record<string, string> }

function between(src: string, a: string, b: string): string {
  const i = src.indexOf(a)
  assert.ok(i >= 0, `missing ${a}`)
  const j = src.indexOf(b, i)
  assert.ok(j > i, `missing ${b}`)
  return src.slice(i, j)
}

// ---- UX-05：根内联排版变量、版心、BFC ----
assert.ok(/export function readingVarsStyle/.test(exportHtml), 'readingVarsStyle must be exported')
assert.ok(/name\.startsWith\('--md-'\)/.test(exportHtml), 'collect actual inline --md-* vars, not a hardcoded list')
assert.ok(/root\.style\.getPropertyValue\(name\)/.test(exportHtml), 'read current inline values')
assert.ok(/:root\{\$\{vars/.test(exportHtml), 'pageStyleText must append current root inline vars as :root{}')
assert.ok(/calc\(var\(--md-col-w\) \+ 32px\)/.test(exportHtml) && !/max-width:760px/.test(exportHtml), 'export doc width follows --md-col-w (+32 gutter)')
assert.ok(/readingVarsStyle\(\)/.test(between(exportHtml, 'export async function pageStyleText', 'export async function inlineStageImages')), 'pageStyleText reads vars per call')
assert.ok(/currentColWidth/.test(exporter) && /currentColWidth\(\) \+ 32/.test(exporter) && !/width:760px/.test(exporter), 'PNG stage width follows --md-col-w')
const exportBlk = between(css, '#content .md-export-stage .blk {', '}')
assert.ok(/display:\s*flow-root/.test(exportBlk), 'export/PNG stage blocks must be independent BFCs')
const printRoot = between(css, "html[data-printing='1'] #print-root {", '}')
assert.ok(/width:\s*min\(calc\(var\(--md-col-w\) \+ 32px\), 100%\)/.test(printRoot), 'print stage width = min(colW+32, 100%)')
assert.ok(/margin:\s*0 auto/.test(printRoot), 'print stage centered')
const printBlk = between(css, "html[data-printing='1'] #print-root .blk {", '}')
assert.ok(/display:\s*flow-root/.test(printBlk) && /padding:\s*0 16px/.test(printBlk), 'print blocks keep 16px gutter + flow-root')

// ---- UX-06：后处理进三端 ----
assert.ok(/export function enhanceWikilinks/.test(post) && /export function fillStageToc/.test(post) && /export function finalizeExportStage/.test(post))
assert.ok(/foldEqIn\(el, src \?\? ''\)/.test(post), 'finalizeExportStage folds == even when src unavailable')
assert.ok(/enhanceWikilinks\(el, src \?\? ''\)/.test(post) && /fillStageToc\(stage, opts\.toc, opts\.sources\)/.test(post))
assert.ok(!/^function enhanceWikilinks/m.test(main) && /import \{ enhanceWikilinks, finalizeExportStage \} from '\.\/render-post'/.test(main), 'editor imports shared enhanceWikilinks')
const prepPrint = between(main, 'async function preparePrintStage', 'function rememberedPage')
assert.ok(/finalizeExportStage\(stage, \{ sources, toc: items \}\)/.test(prepPrint), 'print/PDF stage runs finalizeExportStage')
assert.ok(!/querySelectorAll<HTMLElement>\('\.blk'\)\.forEach/.test(prepPrint), 'old inline TOC loop removed from preparePrintStage')
const pngExport = between(main, 'async function exportDocumentPngPages', 'async function exportDocumentPng()')
assert.ok(/finalizeExportStage\(stage, \{ sources, toc: items \}\)/.test(pngExport), 'PNG stage runs finalizeExportStage (includes TOC)')
assert.ok(/exportBlockSources/.test(main) && /get_document_text/.test(between(main, 'async function exportBlockSources', 'async function preparePrintStage')))
assert.ok(/scanEqSpans/.test(eq) && /dataSrcRange/.test(eq) && /spans\[si\]/.test(eq), 'foldEqIn maps marks via source-aware scan')
assert.ok(/if \(!spans\.length\) return/.test(eq), 'foldEqIn keeps literal == when source has no real highlight (escaped/entity)')
assert.ok(!/prefs\.foldMarks !== false\) foldEqIn/.test(main), 'foldMarks pref must not disable == highlight rendering')
assert.ok(/foldMarksApplied/.test(main) && /void v\?\.refreshMounted\(\)/.test(between(main, 'function applyPrefs(): void {', 'function applySidebarPanels')), 'toggling foldMarks remounts/refreshes immediately')

// ---- UX-07：估算字段/公式/校准接线 ----
assert.ok(/est_chars\?: number/.test(virtual) && /list_items\?: number/.test(virtual) && /list_depth\?: number/.test(virtual) && /table_cols\?: number/.test(virtual) && /max_cell_chars\?: number/.test(virtual), 'BlockMeta declares optional Rust estimator fields')
assert.ok(/return \{ \.\.\.m, u16_start: m\.u16_start \+ adj\.bias \}/.test(virtual), 'readU16 preserves new fields when shifted')
const est = between(virtual, 'export function estimateHeight(', 'export function deriveCharsPerLine(')
for (const token of ['b.est_chars ?? b.chars', 'b.list_items ?? b.lines', 'b.list_depth ?? 1', 'b.front_matter', 'b.list_item_chars', 'b.list_loose', 'b.list_code_lines', 'b.table_rows', 'b.table_row_chars', 'b.html_table', 'b.para_chars']) {
  assert.ok(est.includes(token), `estimateHeight missing ${token}`)
}
for (const token of ['b.table_cols || b.table_col_chars?.length || 2', 'b.max_cell_chars ??', 'b.lines - 2', 'b.table_row_breaks', 'b.table_col_chars', 'HTML_LINE_H']) {
  assert.ok(virtual.includes(token), `estimator missing ${token}`)
}
assert.ok(/font-family:var\(--md-body-font, var\(--md-font\)\)/.test(virtual), 'calibrate probe follows body font (UX-12)')
assert.ok(/中文字符测试样本/.test(virtual), 'calibrate probe uses CJK-dominant sample')
assert.ok(/chars: meta\.est_chars \?\? meta\.chars/.test(virtual), 'recalibrate samples use visible est_chars')

// ---- UX-08：全选视觉与退出清理 ----
assert.ok(/\.md-sel\.whole-sel\s*\{/.test(css) && /pointer-events:\s*none/.test(between(css, '.md-sel.whole-sel {', '}')), 'whole-sel band CSS')
assert.ok(/#content\.focus-mode\.whole-selected \.blk,\s*#content\.whole-selected \.blk\s*\{[^}]*opacity:\s*1/.test(css), 'focus mode does not dim whole-doc selection')
assert.ok(/#content\.whole-selected \.md-caret\s*\{[^}]*display:\s*none/.test(css), 'caret hidden while whole-selected')
assert.ok(/function syncWholeSelection/.test(main) && /function updateWholeBand/.test(main), 'syncWholeSelection/updateWholeBand')
assert.ok(/function applyFocusMark\(\)[\s\S]{0,240}syncWholeSelection\(\)/.test(main), 'applyFocusMark syncs whole selection')
const selAll = between(main, 'async function selectAll()', 'async function exitWholeSelection(')
assert.ok(/drawCaret\(\)/.test(selAll) && /applyFocusMark\(\)/.test(selAll), 'selectAll hides caret via drawCaret')
const exitSel = between(main, 'async function exitWholeSelection(', 'async function writeClipboardText')
assert.ok(/wholeDoc = false/.test(exitSel) && /clearSpan\(\)/.test(exitSel) && /applyFocusMark\(\)/.test(exitSel), 'exitWholeSelection clears class/band via applyFocusMark')
assert.ok(/e\.key === 'Escape' && wholeDoc/.test(main) && /else if \(wholeDoc\) void exitWholeSelection\(\)/.test(main), 'Esc exits whole selection')
const onKey = between(main, 'function onKey(e: KeyboardEvent): boolean {', 'function handleEnter(shift: boolean): boolean {')
assert.ok(/wholeDoc[\s\S]{0,180}ArrowLeft[\s\S]{0,180}exitWholeSelection/.test(onKey), 'arrow keys exit whole selection to doc start/end')
const applyEdit = between(main, 'function applyEdit(', '/** 跨块选择状态')
assert.ok(/wholeDoc = false/.test(applyEdit) && /applyFocusMark\(\)/.test(applyEdit), 'applyEdit clears whole selection visuals')
assert.ok(/function clearSpanPaint\(\)\s*\{[\s\S]{0,220}syncWholeSelection\(\)/.test(main), 'clearSpanPaint keeps/restores whole band')
assert.ok(/scroller\.addEventListener\([\s\S]{0,120}updateWholeBand\(\)/.test(main), 'whole band follows scroll')
assert.ok(/applyFocusMark\(\)\s*drawCaret\(\)\s*\}\s*$/.test(between(main, 'async function gotoTab(', '/** 关掉标签页。')), 'tab switch syncs whole selection')

// 测试注册
for (const t of ['estimate-ux07.test.ts', 'export-ux.test.ts']) assert.ok((pkg.scripts.test || '').includes(t), `${t} must be registered in npm test`)

console.log('export-ux guards ok')
