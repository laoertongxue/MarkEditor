// P1-12 回归：任务列表不能把 li 变成横向 flex；去圆点只作用于真正的任务列表。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
// 找到任务列表相关规则（按选择器切块）
const blocks = css.split('}')
const body = (sel: string) =>
  blocks
    .filter((blk) => blk.includes(sel))
    .map((blk) => blk.slice(blk.indexOf('{')))
    .join('\n')

// li 不能是 display:flex（嵌套 ul/p 会被排到文字右侧）
for (const blk of blocks) {
  if (blk.includes("li:has(> input[type='checkbox'])") && blk.includes('{')) {
    assert.equal(/display\s*:\s*flex/.test(blk), false, 'task li must not be flex')
  }
}
// ul 去圆点只允许匹配「直接子 li 含 checkbox」的任务列表，不能用后代 :has(input) 误伤外层普通列表
assert.equal(/#content\s+ul:has\(input\[type='checkbox'\]\)/.test(css), false, 'broad ul:has(input) still present')
// ul 层不再用 :has(...任务) 清圆点/内边距（混合列表里普通项会丢圆点；嵌套 :has 也不合法）。
// 任务项去圆点由 li:has(> input) 单独负责，普通 li 仍继承 ul 的 disc。
assert.equal(/#content\s+ul:has\([^)]*input\[type='checkbox'\]/.test(css), false, 'no ul-level task bullet removal (breaks mixed lists)')
assert.ok(/#content\s+li:has\(>\s*input\[type='checkbox'\]\)\s*\{[^}]*list-style:\s*none/.test(css), 'task li itself must remove its bullet')
// 勾选框保留为绝对定位标记，文本与嵌套块回到正常流
assert.ok(/li:has\(>\s*input\[type='checkbox'\]\)[^{]*\{[^}]*position\s*:\s*relative/.test(css))
assert.ok(/li:has\(>\s*input\[type='checkbox'\]\)[^{]*\{[^}]*padding-left\s*:\s*\d+px/.test(css))
// 只保留一套任务列表样式块
assert.equal(css.split('/* --- 任务列表：').length - 1, 1)

console.log('task-css ok')
