// 2026-12-18 第三轮：行内标记展开保真（UX2-07）——嵌套格式/实体/链接的展开投影与计划。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { projectVisible, sourceOffsetToDomExact, type VisibleProjection } from '../src/caret-project.ts'
import { planReveal, revealProjection, type RevealPlanNode } from '../src/inline-reveal.ts'

const flat = (nodes: RevealPlanNode[]): string =>
  nodes.map((n) => (n.t === 'el' ? flat(n.children) : n.text)).join('')
const marks = (nodes: RevealPlanNode[]): string[] =>
  nodes.flatMap((n) => (n.t === 'el' ? marks(n.children) : n.t === 'mark' ? [n.text] : []))
const texts = (nodes: RevealPlanNode[]): string[] =>
  nodes.flatMap((n) => (n.t === 'el' ? texts(n.children) : n.t === 'text' ? [n.text] : []))

// 1) 展开态可见文本：语法标记原样保留、实体/转义解码、内层代码/链接不丢字
const cases: [string, string][] = [
  ['**粗体 *斜体* 后**', '**粗体 *斜体* 后**'],
  ['**粗体 `code` 后**', '**粗体 `code` 后**'],
  ['~~删除 *斜体* 后~~', '~~删除 *斜体* 后~~'],
  ['[**粗体** 链接](https://e.com)', '[**粗体** 链接](https://e.com)'],
  ['[&copy; 链接](https://e.com)', '[© 链接](https://e.com)'],
  ['**a &copy; b**', '**a © b**'],
  ['*a &copy; b*', '*a © b*'],
  ['**a \\* b**', '**a * b**'],
  ['**a  \nb**', '**a\nb**'],
  ['<https://e.com>', '<https://e.com>'],
]
for (const [raw, want] of cases) {
  assert.equal(revealProjection(raw).text, want, `revealProjection(${JSON.stringify(raw)})`)
  assert.equal(flat(planReveal(raw)), want, `planReveal(${JSON.stringify(raw)})`)
  assert.notEqual(want, projectVisible(raw).text, `reveal must expose syntax marks for ${JSON.stringify(raw)}`)
}

// 2) 嵌套：**粗体 *斜体* 后** 保留内层 em 节点，全部标记按顺序成 .md-mark
{
  const raw = '**粗体 *斜体* 后**'
  const plan = planReveal(raw, [{ s: 5, e: 9 }])
  assert.deepEqual(plan.map((n) => n.t), ['mark', 'text', 'el', 'text', 'mark'])
  assert.deepEqual(marks(plan), ['**', '*', '*', '**'])
  assert.deepEqual(texts(plan), ['粗体 ', '斜体', ' 后'])
  const el = plan[2]!
  assert.ok(el.t === 'el' && el.s === 5 && el.e === 9)
  assert.equal(flat(plan), raw)
  // 内层 code 元素
  const raw2 = '**粗体 `code` 后**'
  const p2 = planReveal(raw2, [{ s: 5, e: 11 }])
  assert.deepEqual(marks(p2), ['**', '`', '`', '**'])
  assert.deepEqual(texts(p2), ['粗体 ', 'code', ' 后'])
  assert.equal(flat(p2), raw2)
}

// 3) 链接内粗体/代码：外层 a 节点 + 内层 strong/code 都保留，方括号/URL 是 mark（不是整段链接样式）
{
  const raw = '[**粗体** 和 `代码`](https://e.com)'
  const plan = planReveal(raw, [
    { s: 1, e: 7 },
    { s: 10, e: 14 },
  ])
  assert.deepEqual(marks(plan), ['[', '**', '**', '`', '`', '](https://e.com)'])
  assert.deepEqual(texts(plan), ['粗体', ' 和 ', '代码'])
  // planReveal 的 raw 是展开根元素（这里即 <a>）的源码切片：顶层只有 strong/code 两个内层 el。
  assert.deepEqual(plan.map((n) => n.t), ['mark', 'el', 'text', 'el', 'mark'])
  const els = plan.filter((n) => n.t === 'el')
  assert.ok(els[0]!.t === 'el' && els[0]!.s === 1 && els[0]!.e === 7, JSON.stringify(els[0]))
  assert.ok(els[1]!.t === 'el' && els[1]!.s === 10 && els[1]!.e === 14, JSON.stringify(els[1]))
  assert.equal(flat(plan), revealProjection(raw).text)
  assert.equal(flat(plan), raw)
}

// 4) 实体链接：不加内层节点时 © 解码后作为正文，方括号/URL 进 mark
{
  const raw = '[&copy; 链接](https://e.com)'
  const plan = planReveal(raw)
  assert.deepEqual(marks(plan), ['[', '](https://e.com)'])
  assert.deepEqual(texts(plan), ['© 链接'])
  assert.equal(plan.some((n) => n.t === 'el'), false)
  assert.equal(flat(plan), '[© 链接](https://e.com)')
}

// 5) 展开态映射：source→DOM 精确映射与 DOM→source 边界表（实体原子/标记逐字）
{
  const raw = '[&copy; 链接](https://e.com)'
  const rp = revealProjection(raw)
  assert.equal(rp.text, '[© 链接](https://e.com)')
  assert.equal(sourceOffsetToDomExact(rp, 0), 0)
  assert.equal(sourceOffsetToDomExact(rp, 1), 1) // &copy; 起点 → ©
  assert.equal(sourceOffsetToDomExact(rp, 6), 1) // 实体内部粘在 ©
  assert.equal(sourceOffsetToDomExact(rp, 7), 2) // 分号后 → 空格前
  assert.equal(sourceOffsetToDomExact(rp, 8), 3) // 链
  assert.equal(sourceOffsetToDomExact(rp, 10), 5) // ] mark
  assert.equal(sourceOffsetToDomExact(rp, raw.length), rp.text.length)
  const map = domSourceMap(rp)
  assert.equal(map[0], 0)
  assert.equal(map[1], 1) // © 前 = 实体起点
  assert.equal(map[2], 7) // © 后 = 实体结束
  assert.equal(map[3], 8) // 链
  assert.equal(map[4], 9) // 接
  assert.equal(map[5], 10) // ] mark 起点
  assert.equal(map[rp.text.length], raw.length)
  // 无实体/转义的嵌套强调：展开后源码/DOM 逐字一致（含标记）
  for (const plain of ['**粗体 *斜体* 后**', '**粗体 `code` 后**', '~~删除 *斜体* 后~~', '[**粗体** 链接](https://e.com)']) {
    const r = revealProjection(plain)
    assert.equal(r.text, plain)
    for (let off = 0; off <= plain.length; off++) assert.equal(sourceOffsetToDomExact(r, off), off, `${plain}@${off}`)
    const m = domSourceMap(r)
    for (let d = 0; d <= plain.length; d++) assert.equal(m[d], d, `${plain} dom@${d}`)
  }
  // 实体粗体：实体内部 source→dom 粘在解码字符，DOM 边界越过整个实体
  const e = revealProjection('**a &copy; b**')
  assert.equal(e.text, '**a © b**')
  for (const off of [4, 5, 9]) assert.equal(sourceOffsetToDomExact(e, off), 4)
  assert.equal(sourceOffsetToDomExact(e, 10), 5)
  const em = domSourceMap(e)
  assert.deepEqual(Array.from(em), [0, 1, 2, 3, 4, 10, 11, 12, 13, 14])
}

// 6) 边界异常的 inner range（切进实体/可见 token）不拆节点：不能丢字
for (const inner of [[{ s: 2, e: 4 }], [{ s: 3, e: 10 }], [{ s: 0, e: 3 }]]) {
  const raw = '[&copy; 链接](https://e.com)'
  const plan = planReveal(raw, inner)
  assert.equal(flat(plan), revealProjection(raw).text, `misaligned ${JSON.stringify(inner)}`)
  assert.equal(plan.some((n) => n.t === 'el'), false)
}

// 7) 真实 Rust 渲染夹具的源码：展开计划不丢字、不重复
const fixtures = JSON.parse(readFileSync(new URL('./caret-fixtures.json', import.meta.url), 'utf8')) as { name: string; src: string; html: string }[]
for (const f of fixtures) {
  const plan = planReveal(f.src)
  assert.equal(flat(plan), revealProjection(f.src).text, `fixture ${f.name}`)
  const rp = revealProjection(f.src)
  for (let i = 1; i < rp.starts.length; i++) assert.ok(rp.starts[i]! >= rp.starts[i - 1]!, `fixture ${f.name} monotonic`)
  // 每个源码 offset 都能找到非 null 的展开 DOM 位置（向下取整到 token 起点）
  for (let off = 0; off <= f.src.length; off++) {
    const d = sourceOffsetToDomExact(rp, off)
    assert.ok(d >= 0 && d <= rp.text.length, `fixture ${f.name} off ${off}`)
  }
}

function domSourceMap(p: VisibleProjection): number[] {
  const n = p.text.length
  const map = new Array<number>(n + 1)
  if (!n) return [0]
  map[0] = p.starts[0]!
  for (let d = 1; d < n; d++) {
    const same = p.starts[d] === p.starts[d - 1] && p.ends[d] === p.ends[d - 1]
    map[d] = same ? p.ends[d]! : p.starts[d]!
  }
  map[n] = p.ends[n - 1]!
  return map
}

console.log('inline-reveal ok')
