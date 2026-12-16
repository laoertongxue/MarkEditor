// P1-11 回归：估算器跟随真实行距/段距，固定 px 的标题/代码/引用/表格不随字号缩放；H4/首块 H1 对账。
import assert from 'node:assert/strict'
import { KIND, estimateHeight, type BlockMeta } from '../src/virtual.ts'

const b = (kind: number, lines = 1, chars = 20): BlockMeta => ({
  kind,
  lines,
  chars,
  u16_start: 0,
  start_line: 1,
})
const near = (a: number, e: number, msg?: string) =>
  assert.ok(Math.abs(a - e) < 0.01, `${msg ?? ''} got ${a}, expect ${e}`)

const m = { lineH: 39.6, gap: 32, codeLineH: 13.5 * 1.72 }

// H4 = 正文行高 + 上下 margin（14 + 10），不是旧版 round(LINE_H) + GAP
near(estimateHeight(b(KIND.H4), 50, m), 39.6 + 24, 'H4 uses runtime lineH')
near(estimateHeight(b(KIND.H4), 50, { lineH: 29.7, gap: 18, codeLineH: 23.22 }), 53.7)

// 固定 px 的标题/代码/引用/表格不随 lineH（即正文字号）放大
near(estimateHeight(b(KIND.H2), 50, m), 26 * 1.35 + 26 + 14)
near(estimateHeight(b(KIND.H3), 50, m), 19 * 1.4 + 20 + 10)
near(estimateHeight(b(KIND.CODE, 20, 20), 50, m), 20 * m.codeLineH + 30 + 22)
near(estimateHeight(b(KIND.QUOTE, 2, 20), 50, m), 2 * 28.8 + 4 + 22)
near(estimateHeight(b(KIND.TABLE, 4, 20), 50, m), 3 * 40 + 22)
near(estimateHeight(b(KIND.ALERT, 2, 20), 50, m), 2 * (14.5 * 1.7) + 26 + 22)

// 正文类：行距/段距改后必须跟着变，而非写死 28.8/18
near(estimateHeight(b(KIND.PARAGRAPH, 3, 120), 45, m), 3 * 39.6 + 32)
near(estimateHeight(b(KIND.LIST, 4, 20), 50, m), 4 * 39.6 + 32)

// 首块 H1 是 40px/1.28 + 4 + 24；普通 H1 是 34px/1.3 + 22 + 2
near(estimateHeight(b(KIND.H1), 50, m, true), 40 * 1.28 + 4 + 24)
near(estimateHeight(b(KIND.H1), 50, m, false), 34 * 1.3 + 22 + 2)

console.log('estimate ok')
