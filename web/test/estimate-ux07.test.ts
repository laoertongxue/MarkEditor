// UX-07：估算器与校准对账——用 raw/ux.md 实测表 + /tmp/audit-ux/out/h2.json、height.json 的真实值。
// 说明：est_chars 是「可见文本字符纯计数」（中文/英文/数字各 1，不加权）；默认 16.5px/744 下纯中文一行的真实容量
// 约 744/16.5 ≈ 45.09（calibrate 探针已改为中文样本），不是旧混排探针的 53.9。
import assert from 'node:assert/strict'
import {
  KIND,
  deriveCharsPerLine,
  estimateHeight,
  readU16,
  type BlockMeta,
  type EstimateMetrics,
} from '../src/virtual.ts'

const m: EstimateMetrics = { lineH: 29.7, gap: 18, codeLineH: 13.5 * 1.72, fontSize: 16.5, colW: 744 }
const m24: EstimateMetrics = { lineH: 43.2, gap: 18, codeLineH: 13.5 * 1.72, fontSize: 24, colW: 744 }
const CPL = 744 / 16.5 // 45.09...（纯中文一行）
const CPL24 = 744 / 24 // 31（24px 纯中文一行）

type Sample = { name: string; meta: Partial<BlockMeta> & Pick<BlockMeta, 'kind' | 'lines' | 'chars'>; actual: number; tol?: number }
const mk = (s: Sample): BlockMeta => ({ u16_start: 0, start_line: 1, ...s.meta })

// h2.json / height.json 实测：默认 16.5px · 行距 1.8(29.7) · 段距 18 · 版心 744
const samples: Sample[] = [
  // 长 URL / 长图片：可见字符只有 4–6 个，1 行；raw chars 112/130 不能放大
  { name: 'longLinkPara', meta: { kind: KIND.PARAGRAPH, lines: 1, chars: 112, est_chars: 4 }, actual: 48 },
  { name: 'longImagePara', meta: { kind: KIND.PARAGRAPH, lines: 1, chars: 130, est_chars: 6 }, actual: 48 },
  // 24px 字号下含链接/强调的普通段落（块 4）：可见 49 字 → 2 行
  { name: 'paragraph24', meta: { kind: KIND.PARAGRAPH, lines: 1, chars: 89, est_chars: 49 }, actual: 107, tol: 3 },
  // 默认字号同一段：可见 49 字 → 2 行
  { name: 'paragraphDefault', meta: { kind: KIND.PARAGRAPH, lines: 1, chars: 89, est_chars: 49 }, actual: 79, tol: 2 },
  // 引用单行 / 折行 / 两段 / 两源码行同一段
  { name: 'quoteSingle', meta: { kind: KIND.QUOTE, lines: 1, chars: 8, est_chars: 5 }, actual: 74 },
  { name: 'quoteWrapped', meta: { kind: KIND.QUOTE, lines: 1, chars: 52, est_chars: 50 }, actual: 103 },
  { name: 'quoteTwoPara', meta: { kind: KIND.QUOTE, lines: 3, chars: 19, est_chars: 12 }, actual: 121 },
  { name: 'quoteTwoSourceLinesOnePara', meta: { kind: KIND.QUOTE, lines: 2, chars: 33, est_chars: 29 }, actual: 74 },
  // callout：单行 / 折行 / 多段 / 两源码行同段
  { name: 'alertOne', meta: { kind: KIND.ALERT, lines: 1, chars: 17, est_chars: 5 }, actual: 93 },
  { name: 'alertLong', meta: { kind: KIND.ALERT, lines: 1, chars: 65, est_chars: 50 }, actual: 118 },
  { name: 'alertTwoPara', meta: { kind: KIND.ALERT, lines: 3, chars: 34, est_chars: 17 }, actual: 118 },
  { name: 'alertTwoSourceLines', meta: { kind: KIND.ALERT, lines: 2, chars: 31, est_chars: 15 }, actual: 93 },
  // 列表：嵌套（5 项/深 3）、嵌套任务（4 项/深 2）、扁平有序 3 项、单条折行任务
  { name: 'nestedList', meta: { kind: KIND.LIST, lines: 5, chars: 37, est_chars: 15, list_items: 5, list_depth: 3 }, actual: 193 },
  { name: 'nestedTask', meta: { kind: KIND.LIST, lines: 4, chars: 47, est_chars: 16, list_items: 4, list_depth: 2 }, actual: 161 },
  { name: 'orderedList', meta: { kind: KIND.LIST, lines: 3, chars: 20, est_chars: 9, list_items: 3, list_depth: 1 }, actual: 113 },
  { name: 'taskWrapped', meta: { kind: KIND.LIST, lines: 1, chars: 49, est_chars: 43, list_items: 1, list_depth: 1 }, actual: 50 },
  // 缩进围栏：Rust 修完 `lines`（扣除围栏）后 = 2 行代码
  { name: 'indentedFence', meta: { kind: KIND.CODE, lines: 2, chars: 43 }, actual: 98 },
  // 折行表格（2 列，最大单元格 44 字）与普通 3 列表格
  { name: 'wrappedTable', meta: { kind: KIND.TABLE, lines: 3, chars: 106, est_chars: 44, table_cols: 2, max_cell_chars: 44 }, actual: 126 },
  { name: 'basicTable', meta: { kind: KIND.TABLE, lines: 4, chars: 67, est_chars: 2, table_cols: 3, max_cell_chars: 2 }, actual: 141 },
  // 原始 HTML 一行：继承 body 15px/1.5 ≈ 22.5px 行高、无段距
  { name: 'htmlOneLine', meta: { kind: KIND.HTML, lines: 1, chars: 39, est_chars: 10 }, actual: 23 },
]

for (const s of samples) {
  const metrics = s.name === 'paragraph24' ? m24 : m
  const cpl = s.name === 'paragraph24' ? CPL24 : CPL
  const got = estimateHeight(mk(s), cpl, metrics, false)
  const diff = got - s.actual
  assert.ok(
    Math.abs(diff) <= (s.tol ?? 2),
    `${s.name}: est ${got.toFixed(2)} vs actual ${s.actual} (diff ${diff.toFixed(2)})`,
  )
}

// 24px 下同一段用旧混排 cpl（37.06）也应落在 2 行 → 104.4，与真实 107 差 2.6
assert.ok(
  Math.abs(estimateHeight({ kind: KIND.PARAGRAPH, lines: 1, chars: 89, est_chars: 49, u16_start: 0, start_line: 1 }, 37.06, m24) - 107) <= 3,
)

// 原始 HTML 长行：raw chars 很大，est_chars 小 → 不按源码长度折行
const rawHtml = { kind: KIND.HTML, lines: 1, chars: 400, u16_start: 0, start_line: 1 }
// 缺 est_chars 时退回 raw chars（旧字段会按 400 字折 9 行，这正是要新字段的原因）
assert.ok(estimateHeight(rawHtml, CPL, m) > 100)
assert.equal(estimateHeight({ ...rawHtml, est_chars: 10 }, CPL, m), 22.5)
assert.ok(estimateHeight({ ...rawHtml, est_chars: 200 }, CPL, m) > 22.5, 'long visible HTML still wraps')

// 缺失新字段回退：旧后端只给 chars/lines 时不能崩，仍按旧字段折行（长 URL 会偏大，这是回退取舍）
const legacyUrl: BlockMeta = { kind: KIND.PARAGRAPH, lines: 1, chars: 300, u16_start: 0, start_line: 1 }
assert.ok(Math.abs(estimateHeight(legacyUrl, CPL, m) - (Math.ceil(300 / CPL) * 29.7 + 18)) < 0.01)
const legacyList: BlockMeta = { kind: KIND.LIST, lines: 4, chars: 20, u16_start: 0, start_line: 1 }
assert.equal(estimateHeight(legacyList, 50, m), 4 * 29.7 + 4 * 2 + 18)
const legacyTable: BlockMeta = { kind: KIND.TABLE, lines: 4, chars: 20, u16_start: 0, start_line: 1 }
assert.equal(estimateHeight(legacyTable, 50, m), 3 * (14.5 * 1.7 + 14 + 1) + 22)

// 边界：空块、est_chars=0、首块 H1、只有列表项但没有 est_chars
assert.ok(Number.isFinite(estimateHeight({ kind: KIND.PARAGRAPH, lines: 0, chars: 0, est_chars: 0, u16_start: 0, start_line: 1 }, CPL, m)))
assert.ok(Number.isFinite(estimateHeight({ kind: KIND.QUOTE, lines: 0, chars: 0, est_chars: 0, u16_start: 0, start_line: 1 }, CPL, m)))
assert.equal(estimateHeight({ kind: KIND.H1, lines: 1, chars: 6, est_chars: 6, u16_start: 0, start_line: 1 }, CPL, m, true), 40 * 1.28 + 4 + 24)
assert.equal(estimateHeight({ kind: KIND.LIST, lines: 3, chars: 50, list_items: 3, list_depth: 1, u16_start: 0, start_line: 1 }, CPL, m), 3 * 29.7 + 6 + 18)

// list_depth 生效：同样的 5 项，扁平只加基础 margin；嵌套多一个 ul 底部 margin 冒泡（gap - 2）
const flat5 = estimateHeight({ kind: KIND.LIST, lines: 5, chars: 37, est_chars: 15, list_items: 5, list_depth: 1, u16_start: 0, start_line: 1 }, CPL, m)
const nested5 = estimateHeight({ kind: KIND.LIST, lines: 5, chars: 37, est_chars: 15, list_items: 5, list_depth: 3, u16_start: 0, start_line: 1 }, CPL, m)
assert.equal(nested5 - flat5, 16)

// readU16 平移后必须保留 Rust 新增估算字段（否则滚动/编辑后估算退回 raw chars）
const blocks: BlockMeta[] = [
  { kind: KIND.TABLE, lines: 3, chars: 106, est_chars: 44, list_items: 2, list_depth: 2, table_cols: 2, max_cell_chars: 44, u16_start: 10, start_line: 3 },
]
const shifted = readU16(blocks, { from: 0, bias: 7 }, 0)!
assert.equal(shifted.u16_start, 17)
assert.equal(shifted.est_chars, 44)
assert.equal(shifted.list_items, 2)
assert.equal(shifted.list_depth, 2)
assert.equal(shifted.table_cols, 2)
assert.equal(shifted.max_cell_chars, 44)
// 无平移时返回原对象
assert.equal(readU16(blocks, { from: 0, bias: 0 }, 0), blocks[0])

// 校准：同一高度下，raw chars（长 URL 很大）会把 cpl 抬高；改用可见 chars 后回到正常值。
const h6 = 6 * 29.7 + 18
const fromRaw = deriveCharsPerLine([{ chars: 400, h: h6 }], m, 45)
const fromVisible = deriveCharsPerLine([{ chars: 240, h: h6 }], m, 45)
assert.ok(fromRaw != null && fromVisible != null)
assert.ok(fromRaw > fromVisible, `raw-derived cpl ${fromRaw} should be higher than visible-derived ${fromVisible}`)
assert.ok(Math.abs(fromVisible - 40) < 0.01, `visible chars → 40 cpl, got ${fromVisible}`)
// 长 URL 段落若只看可见字符（同样 6 行但只有 20 可见字）会落到下限 0.5×，不会把 cpl 抬高
const tinyVisible = deriveCharsPerLine([{ chars: 20, h: h6 }], m, 45)
assert.equal(tinyVisible, 22.5)
// 原 p2 行为保留：raw chars 作为样本仍按 chars/lines 反推；偏差 <8% 不收；总行数 <6 不收
assert.ok(Math.abs((deriveCharsPerLine([{ chars: 120, h: 6 * 29.7 + 18 }], m, 30) ?? 0) - 20) < 0.01)
assert.equal(deriveCharsPerLine([{ chars: 300, h: 6 * 29.7 + 18 }], m, 50), null)
assert.equal(deriveCharsPerLine([{ chars: 100, h: 2 * 29.7 + 18 }], m, 90), null)

console.log('estimate-ux07 ok')
