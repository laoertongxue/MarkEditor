#!/usr/bin/env node
// 真浏览器（系统 Chrome headless + Vite）DOM E2E：设置页交互/旧值回显/标签暂存、自包含 HTML 导出。
// 不新增 npm 依赖；需要本机有 Chrome/Chromium（CI 的 Linux runner 自带 google-chrome）。
import { createServer } from 'vite'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const root = process.cwd()
const outDir = mkdtempSync(path.join(tmpdir(), 'markeditor-browser-'))
const chrome = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean).find((p) => existsSync(p))
if (!chrome) {
  console.error('SKIP browser tests: Chrome/Chromium not found (set CHROME_PATH)')
  process.exit(0)
}

const results = { pages: {}, pdfBytes: 0, screenshotBytes: 0, htmlPath: '' }
let pendingResolve = null
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', '*')
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    res.writeHead(204); res.end()
    try { pendingResolve?.(JSON.parse(body)) } catch { /* ignore */ }
  })
})
await new Promise((r) => server.listen(1421, '127.0.0.1', r))
const vite = await createServer({ root: path.join(root, 'web'), logLevel: 'error', server: { port: 1420, strictPort: true, host: '127.0.0.1' } })
await vite.listen()

function runChrome(url, extra = [], timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const args = ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
      `--user-data-dir=${path.join(outDir, 'profile-' + Math.random().toString(36).slice(2))}`, ...extra, url]
    const p = spawn(chrome, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr.on('data', (d) => { err += d })
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('chrome timeout: ' + err.slice(-400))) }, timeoutMs)
    p.on('exit', (code) => { clearTimeout(timer); resolve({ code, err }) })
  })
}

async function runPage(page, extraArgs = [], timeoutMs = 45000) {
  const got = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`browser page ${page} timed out`)), timeoutMs)
    pendingResolve = (data) => { clearTimeout(timer); resolve(data) }
  })
  const p = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check', '--window-size=1400,900', ...extraArgs,
    `--user-data-dir=${path.join(outDir, 'profile-' + Math.random().toString(36).slice(2))}`,
    `http://127.0.0.1:1420/test/browser/${page}`], { stdio: 'ignore' })
  try { return await got } finally { p.kill('SIGKILL'); pendingResolve = null }
}

let failed = 0
try {
  // 1) 设置页 DOM 交互
  const ui = await runPage('ui.html')
  results.pages.ui = ui.results
  for (const r of ui.results) {
    if (!r.ok) failed++
    console.log(`${r.ok ? 'ok' : 'FAIL'}  ui  ${r.name}${r.detail && !r.ok ? ' — ' + r.detail : ''}`)
  }
  // 0) 光标-源码映射：真实渲染 HTML（长链接/长图/实体/转义/行内 HTML）上的点击/光标/选区
  const ca = await runPage('caret.html', [], 90000)
  results.pages.caret = ca.results
  for (const r of ca.results) {
    if (!r.ok) failed++
    console.log(`${r.ok ? 'ok' : 'FAIL'}  caret  ${r.name}${r.detail && !r.ok ? ' — ' + r.detail : ''}`)
  }
  // 1a) 真实 DOM 的虚拟滚动器：滚动挂载/卸载、换文档重置（非纯函数）
  const vd = await runPage('virtual.html')
  results.pages.virtual = vd.results
  for (const r of vd.results) {
    if (!r.ok) failed++
    console.log(`${r.ok ? 'ok' : 'FAIL'}  virtual  ${r.name}${r.detail && !r.ok ? ' — ' + r.detail : ''}`)
  }
  // 1c) 表格：合并 HTML 在真实 DOM 中的结构、合并后增删行列与光标落点、colgroup 宽度
  const tb = await runPage('table.html')
  results.pages.table = tb.results
  for (const r of tb.results) {
    if (!r.ok) failed++
    console.log(`${r.ok ? 'ok' : 'FAIL'}  table  ${r.name}${r.detail && !r.ok ? ' — ' + r.detail : ''}`)
  }
  // 1b) 系统减弱动效（Chrome emulation；若该 runner 不支持模拟则在页内标记 skip）
  const mo = await runPage('motion.html', ['--force-prefers-reduced-motion'])
  for (const r of mo.results) {
    if (!r.ok) failed++
    console.log(`${r.ok ? 'ok' : 'FAIL'}  motion  ${r.name}${r.detail && !r.ok ? ' — ' + r.detail : ''}`)
  }
  // 2) 自包含 HTML 导出
  const ex = await runPage('export.html')
  for (const r of ex.results) {
    if (!r.ok) failed++
    console.log(`${r.ok ? 'ok' : 'FAIL'}  export  ${r.name}${r.detail && !r.ok ? ' — ' + r.detail : ''}`)
  }
  // 2b) 导出排版变量/版心/间距 + 高亮/双链/目录后处理 + 全选 CSS（UX-05/06/08）
  const el = await runPage('export-layout.html', [], 120000)
  results.pages['export-layout'] = el.results
  for (const r of el.results) {
    if (!r.ok) failed++
    console.log(`${r.ok ? 'ok' : 'FAIL'}  layout  ${r.name}${r.detail && !r.ok ? ' — ' + r.detail : ''}`)
  }
  if (!ex.html) throw new Error('no exported html returned')
  const htmlPath = path.join(outDir, 'export.html')
  writeFileSync(htmlPath, ex.html)
  results.htmlPath = htmlPath
  console.log(`exported html: ${(statSync(htmlPath).size / 1024 / 1024).toFixed(2)} MiB -> ${htmlPath}`)
  // 3) 独立 file:// 打开导出件：截图 + print-to-pdf（模拟离线打开与 Linux 直出 CSS/字体路径）
  const shot = path.join(outDir, 'export.png')
  const pdf = path.join(outDir, 'export.pdf')
  await runChrome('file://' + htmlPath, ['--virtual-time-budget=4000', '--window-size=1000,1500', `--screenshot=${shot}`], 45000)
  await runChrome('file://' + htmlPath, ['--virtual-time-budget=4000', `--print-to-pdf=${pdf}`, '--no-pdf-header-footer'], 45000)
  results.screenshotBytes = existsSync(shot) ? statSync(shot).size : 0
  results.pdfBytes = existsSync(pdf) ? statSync(pdf).size : 0
  // 截图在新 headless 的某些 Linux runner 上不落盘（mac 正常）；只作诊断输出，不阻断——离线渲染由 HTML 断言 + print-to-pdf 覆盖。
  if (results.screenshotBytes < 20000) console.log(`WARN  standalone screenshot not produced on this runner (${results.screenshotBytes} B)`)
  else console.log(`ok  exported html renders standalone (${results.screenshotBytes} B png)`)
  if (results.pdfBytes < 10000) { console.log('FAIL  exported html print-to-pdf missing/tiny'); failed++ }
  else console.log(`ok  exported html print-to-pdf works (${results.pdfBytes} B pdf)`)
  console.log(`artifacts kept in ${outDir}`)
} catch (e) {
  console.error('browser test error:', e)
  failed++
} finally {
  await vite.close().catch(() => {})
  await new Promise((r) => server.close(r))
}
process.exit(failed ? 1 : 0)
