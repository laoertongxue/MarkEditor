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
  {
    kind: KIND.TABLE, lines: 3, chars: 106, est_chars: 44, list_items: 2, list_depth: 2, table_cols: 2, max_cell_chars: 44,
    table_rows: 3, table_row_chars: [2, 44, 2], table_row_breaks: [0, 0, 0], table_col_chars: [2, 44],
    html_table: true, para_chars: [3, 4], front_matter: true, has_media: true, list_loose: true, list_item_chars: [2, 3], list_code_lines: 1,
    u16_start: 10, start_line: 3,
  },
]
const shifted = readU16(blocks, { from: 0, bias: 7 }, 0)!
assert.equal(shifted.u16_start, 17)
assert.equal(shifted.est_chars, 44)
assert.equal(shifted.list_items, 2)
assert.equal(shifted.list_depth, 2)
assert.equal(shifted.table_cols, 2)
assert.equal(shifted.max_cell_chars, 44)
assert.deepEqual(shifted.table_row_chars, [2, 44, 2])
assert.deepEqual(shifted.table_row_breaks, [0, 0, 0])
assert.deepEqual(shifted.table_col_chars, [2, 44])
assert.equal(shifted.html_table, true)
assert.deepEqual(shifted.para_chars, [3, 4])
assert.equal(shifted.front_matter, true)
assert.equal(shifted.has_media, true)
assert.equal(shifted.list_loose, true)
assert.deepEqual(shifted.list_item_chars, [2, 3])
assert.equal(shifted.list_code_lines, 1)
// 无平移时返回原对象
assert.equal(readU16(blocks, { from: 0, bias: 0 }, 0), blocks[0])

// ---- round-3：真实 Rust BlockMeta（新字段）× 真实 Chrome DOM 高度（2026-12-19，默认 16.5px / 行距 29.7 / 段距 18 / 版心 744） ----
// 数据来自 /tmp/round3-estimator：r3-probe（真实 Editor::meta_all）→ measure.html 真实 offsetHeight。
const r3: Sample[] = [
  // EST-02 合并 HTML 表：html_table 走行级表格公式（此前被当普通 HTML 块估 22.5）
  { name: 'mergedTable', meta: { kind: KIND.HTML, lines: 9, chars: 145, est_chars: 4, table_cols: 2, max_cell_chars: 4, html_table: true, table_rows: 3, table_row_chars: [4, 1, 1], table_row_breaks: [0, 0, 0], table_col_chars: [2, 2] }, actual: 141, tol: 1 },
  { name: 'mergedTableMocols', meta: { kind: KIND.HTML, lines: 10, chars: 171, est_chars: 4, table_cols: 2, max_cell_chars: 4, html_table: true, table_rows: 3, table_row_chars: [4, 1, 1], table_row_breaks: [0, 0, 0], table_col_chars: [2, 2] }, actual: 141, tol: 1 },
  // 跨列（colspan）长表头：行最大字符数超过任一列峰值 → 按整表宽折 2 行；实测 166
  { name: 'mergedTableLongHeader', meta: { kind: KIND.HTML, lines: 9, chars: 500, est_chars: 72, table_cols: 2, max_cell_chars: 72, html_table: true, table_rows: 3, table_row_chars: [72, 1, 1], table_row_breaks: [0, 0, 0], table_col_chars: [36, 36] }, actual: 166, tol: 1 },
  { name: 'mergedTableLongCell', meta: { kind: KIND.HTML, lines: 9, chars: 200, est_chars: 42, table_cols: 2, max_cell_chars: 42, html_table: true, table_rows: 3, table_row_chars: [4, 42, 1], table_row_breaks: [0, 0, 0], table_col_chars: [2, 42] }, actual: 141, tol: 1 },
  { name: 'htmlTableOneLong', meta: { kind: KIND.HTML, lines: 14, chars: 339, est_chars: 42, table_cols: 2, max_cell_chars: 42, html_table: true, table_rows: 8, table_row_chars: [2, 42, 2, 2, 2, 2, 2, 2], table_row_breaks: [0, 0, 0, 0, 0, 0, 0, 0], table_col_chars: [2, 42] }, actual: 339, tol: 1 },
  { name: 'htmlTableBr', meta: { kind: KIND.HTML, lines: 12, chars: 220, est_chars: 9, table_cols: 2, max_cell_chars: 9, html_table: true, table_rows: 3, table_row_chars: [2, 9, 1], table_row_breaks: [0, 2, 0], table_col_chars: [2, 9] }, actual: 190, tol: 1 },
  { name: 'htmlTable3Long', meta: { kind: KIND.HTML, lines: 12, chars: 334, est_chars: 42, table_cols: 3, max_cell_chars: 42, html_table: true, table_rows: 6, table_row_chars: [2, 42, 1, 1, 1, 1], table_row_breaks: [0, 0, 0, 0, 0, 0], table_col_chars: [2, 2, 42] }, actual: 260, tol: 1 },
  // EST-03 非对称表：table_col_chars 按内容比例分列宽 + table_row_chars 逐行折行
  { name: 'tableOneLong', meta: { kind: KIND.TABLE, lines: 9, chars: 142, est_chars: 42, table_cols: 2, max_cell_chars: 42, table_rows: 8, table_row_chars: [2, 42, 2, 2, 2, 2, 2, 2], table_row_breaks: [0, 0, 0, 0, 0, 0, 0, 0], table_col_chars: [2, 42] }, actual: 339, tol: 1 },
  { name: 'tableLong', meta: { kind: KIND.TABLE, lines: 4, chars: 99, est_chars: 55, table_cols: 2, max_cell_chars: 55, table_rows: 3, table_row_chars: [2, 55, 1], table_row_breaks: [0, 0, 0], table_col_chars: [2, 55] }, actual: 190, tol: 1 },
  { name: 'tableShortCols', meta: { kind: KIND.TABLE, lines: 8, chars: 85, est_chars: 2, table_cols: 2, max_cell_chars: 2, table_rows: 7, table_row_chars: [2, 1, 1, 1, 1, 1, 1], table_row_breaks: [0, 0, 0, 0, 0, 0, 0], table_col_chars: [2, 2] }, actual: 299, tol: 1 },
  { name: 'table3Long', meta: { kind: KIND.TABLE, lines: 7, chars: 147, est_chars: 42, table_cols: 3, max_cell_chars: 42, table_rows: 6, table_row_chars: [2, 42, 1, 1, 1, 1], table_row_breaks: [0, 0, 0, 0, 0, 0], table_col_chars: [2, 2, 42] }, actual: 260, tol: 1 },
  // EST-04 单元格 <br>：table_row_breaks 计行（该行 3 行）
  { name: 'tableBr', meta: { kind: KIND.TABLE, lines: 4, chars: 61, est_chars: 9, table_cols: 2, max_cell_chars: 9, table_rows: 3, table_row_chars: [2, 9, 1], table_row_breaks: [0, 2, 0], table_col_chars: [2, 9] }, actual: 190, tol: 1 },
  // 空单元格行没有行盒（只有 padding + 底边）：实测 77（旧公式 101.3）
  { name: 'tableEmpty', meta: { kind: KIND.TABLE, lines: 3, chars: 31, est_chars: 1, table_cols: 2, max_cell_chars: 1, table_rows: 2, table_row_chars: [1, 0], table_row_breaks: [0, 0], table_col_chars: [1, 1] }, actual: 77, tol: 1 },
  // EST-05 列表：list_item_chars 逐项 ceil + list_loose 段距 + list_code_lines 代码高度
  { name: 'listLoose', meta: { kind: KIND.LIST, lines: 19, chars: 109, est_chars: 89, list_items: 10, list_depth: 1, list_loose: true, list_item_chars: [7, 7, 7, 7, 7, 7, 7, 7, 7, 8], list_code_lines: 0 }, actual: 479, tol: 2 },
  { name: 'listLooseWrap', meta: { kind: KIND.LIST, lines: 19, chars: 779, est_chars: 759, list_items: 10, list_depth: 1, list_loose: true, list_item_chars: [74, 74, 74, 74, 74, 74, 74, 74, 74, 75], list_code_lines: 0 }, actual: 776, tol: 2 },
  { name: 'listMulti', meta: { kind: KIND.LIST, lines: 12, chars: 626, est_chars: 604, list_items: 11, list_depth: 1, list_loose: true, list_item_chars: [2, 59, 59, 59, 59, 59, 59, 59, 59, 59, 60], list_code_lines: 0 }, actual: 824, tol: 2 },
  { name: 'listWrap', meta: { kind: KIND.LIST, lines: 10, chars: 766, est_chars: 746, list_items: 10, list_depth: 1, list_item_chars: [70, 74, 74, 74, 74, 74, 74, 74, 74, 75], list_code_lines: 0 }, actual: 632, tol: 2 },
  { name: 'listLongItems', meta: { kind: KIND.LIST, lines: 10, chars: 2870, est_chars: 2850, list_items: 10, list_depth: 1, list_item_chars: [284, 284, 284, 284, 284, 284, 284, 284, 284, 285], list_code_lines: 0 }, actual: 2117, tol: 2 },
  { name: 'listCode', meta: { kind: KIND.LIST, lines: 9, chars: 72, est_chars: 47, list_items: 3, list_depth: 1, list_loose: true, list_item_chars: [3, 3, 3], list_code_lines: 2 }, actual: 244, tol: 2 },
  { name: 'listNested', meta: { kind: KIND.LIST, lines: 5, chars: 37, est_chars: 19, list_items: 5, list_depth: 3, list_item_chars: [12, 3], list_code_lines: 0 }, actual: 193, tol: 2 },
  // EST-06 front matter：默认折叠只剩按钮（实测 27）；kind 仍是 CODE
  { name: 'fmBig', meta: { kind: KIND.CODE, lines: 22, chars: 307, est_chars: 286, front_matter: true }, actual: 27, tol: 1 },
  { name: 'frontMatter', meta: { kind: KIND.CODE, lines: 5, chars: 47, est_chars: 43, front_matter: true }, actual: 27, tol: 1 },
  // EST-08 quote / alert：para_chars 逐段 ceil（不是源码行推 paraBreaks）
  { name: 'quoteShort', meta: { kind: KIND.QUOTE, lines: 5, chars: 41, est_chars: 32, para_chars: [13, 17] }, actual: 121, tol: 1 },
  { name: 'quote', meta: { kind: KIND.QUOTE, lines: 4, chars: 25, est_chars: 18, para_chars: [11, 5] }, actual: 121, tol: 1 },
  { name: 'quoteLong', meta: { kind: KIND.QUOTE, lines: 3, chars: 567, est_chars: 562, para_chars: [280, 280] }, actual: 478, tol: 1 },
  { name: 'alertLong', meta: { kind: KIND.ALERT, lines: 3, chars: 367, est_chars: 352, para_chars: [70, 280] }, actual: 266, tol: 1 },
  { name: 'callout', meta: { kind: KIND.ALERT, lines: 3, chars: 40, est_chars: 21, para_chars: [8, 11] }, actual: 118, tol: 1 },
  { name: 'alertShort', meta: { kind: KIND.ALERT, lines: 1, chars: 15, est_chars: 3, para_chars: [3] }, actual: 93, tol: 1 },
  // 只有标题、没有正文的 Alert（para_chars 为空被省略）：实测 69
  { name: 'alertEmpty', meta: { kind: KIND.ALERT, lines: 0, chars: 12, est_chars: 0 }, actual: 69, tol: 1 },
  // EST-09 HTML：est_chars=0 估 0；普通 HTML 按 body 15px/1.5 行高与 15px 字宽折行
  { name: 'htmlCommentOnly', meta: { kind: KIND.HTML, lines: 1, chars: 51, est_chars: 0 }, actual: 0, tol: 0.01 },
  { name: 'htmlStyleOnly', meta: { kind: KIND.HTML, lines: 3, chars: 30, est_chars: 0 }, actual: 0, tol: 0.01 },
  { name: 'htmlLong280', meta: { kind: KIND.HTML, lines: 1, chars: 291, est_chars: 280 }, actual: 135, tol: 1 },
  { name: 'htmlLong70', meta: { kind: KIND.HTML, lines: 1, chars: 74, est_chars: 70 }, actual: 45, tol: 1 },
  // 长标题折行（此前固定按 1 行算）
  { name: 'headingLongH2', meta: { kind: KIND.H2, lines: 1, chars: 33, est_chars: 30 }, actual: 110, tol: 1 },
  { name: 'headingLongH3', meta: { kind: KIND.H3, lines: 1, chars: 52, est_chars: 48 }, actual: 83, tol: 1 },
]
for (const s of r3) {
  const got = estimateHeight(mk(s), CPL, m, false)
  const diff = got - s.actual
  assert.ok(Math.abs(diff) <= (s.tol ?? 1), `${s.name}: est ${got.toFixed(2)} vs actual ${s.actual} (diff ${diff.toFixed(2)})`)
}
// 首块 H1 40px：27 字 → 2 行（实测 130）
assert.ok(Math.abs(estimateHeight(mk({ name: 'x', meta: { kind: KIND.H1, lines: 1, chars: 29, est_chars: 27 }, actual: 0 }), CPL, m, true) - 130) <= 1)
// 旧后端：有 front_matter 字段前仍按 CODE 源码行估（展开态也就是这个高度）
assert.equal(estimateHeight({ kind: KIND.CODE, lines: 5, chars: 47, est_chars: 43, u16_start: 0, start_line: 1 }, CPL, m), 5 * 23.22 + 52)

// ---- 校准（EST-07）：整数行交集 + 离群/含图样本过滤 ----
// 同一高度下 raw chars 大者推出更高 cpl：400 字 6 行 ⇒ cpl ∈ [66.67, 80)，fallback 45 不在区间 → 66.67。
const h6 = 6 * 29.7 + 18
const fromRaw = deriveCharsPerLine([{ chars: 400, h: h6 }], m, 45)
assert.ok(fromRaw != null && Math.abs(fromRaw - 400 / 6) < 0.01)
// 240 字 6 行 ⇒ cpl ∈ [40, 48)；fallback 45 自洽（240 ≤ 6×45 且 > 5×45）→ 不再把 45 拉低到 40。
assert.equal(deriveCharsPerLine([{ chars: 240, h: h6 }], m, 45), null)
// 真实 Chrome calText（3×70 字 2 行 h=77 + 2×280 字 7 行 h=226）：交集 [40, 46.67) 含 45.09 → 保持 fallback。
const calTextSamples = [
  { chars: 70, h: 77 }, { chars: 70, h: 77 }, { chars: 70, h: 77 },
  { chars: 280, h: 226 }, { chars: 280, h: 226 },
]
assert.equal(deriveCharsPerLine(calTextSamples, m, 45.09), null)
// 含图段落（est_chars=14 但实测 288px ≈ 9 行）：离群被丢弃；cpl 不落到旧值 26.98。
assert.equal(deriveCharsPerLine([{ chars: 14, h: 288 }, { chars: 6, h: 48 }], m, 45.09), null)
assert.equal(deriveCharsPerLine([{ chars: 14, h: 288 }, ...calTextSamples], m, 45.09), null)
// 长 URL/图片段（20 可见字却占 6 行）同样是离群 → 不再被当成 22.5 的 cpl 下限。
assert.equal(deriveCharsPerLine([{ chars: 20, h: h6 }], m, 45), null)
// fallback 偏高：120 字 6 行 ⇒ cpl ∈ [20, 24)；fallback 30 不在区间 → 收到上界 24（旧均值 20）。
assert.ok(Math.abs((deriveCharsPerLine([{ chars: 120, h: h6 }], m, 30) ?? 0) - 24) < 0.01)
// 短段 + 长段交集排除 fallback：70 字 2 行 + 280 字 6 行 ⇒ [46.67, 56)，fallback 42 偏低 → 46.67。
assert.ok(Math.abs((deriveCharsPerLine([{ chars: 70, h: 77 }, { chars: 280, h: h6 }], m, 42) ?? 0) - 280 / 6) < 0.01)
// 原 p2 行为保留：偏差 <8% 不收；总行数 <6 不收。
assert.equal(deriveCharsPerLine([{ chars: 300, h: 6 * 29.7 + 18 }], m, 50), null)
assert.equal(deriveCharsPerLine([{ chars: 100, h: 2 * 29.7 + 18 }], m, 90), null)

console.log('estimate-ux07 ok')
