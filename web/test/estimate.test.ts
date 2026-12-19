// P1-11 / UX-07 回归：估算器跟随真实行距/段距，固定 px 的标题/代码/引用/表格不随字号缩放；H4/首块 H1 对账。
import assert from 'node:assert/strict'
import { KIND, estimateHeight, type BlockMeta } from '../src/virtual.ts'

const b = (kind: number, lines = 1, chars = 20, extra: Partial<BlockMeta> = {}): BlockMeta => ({
  kind,
  lines,
  chars,
  u16_start: 0,
  start_line: 1,
  ...extra,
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
// 引用：blockquote padding 2+2 + margin 22 + 内部 p（正文字号/行高 + 段距）
near(estimateHeight(b(KIND.QUOTE, 2, 20), 50, m), 1 * 39.6 + 32 + 4 + 22)
// 表格：固定 14.5px/1.7，行 padding 7+7 + 底边 1px，单元格按列宽折行
near(estimateHeight(b(KIND.TABLE, 4, 20), 50, m), 3 * (14.5 * 1.7 + 14 + 1) + 22)
// 警告框：固定 14.5px，padding 22 + margin 22 + 标题行 + 正文行（`.markdown-alert p` 覆盖标题样式，两行都 14.5×1.7）
near(estimateHeight(b(KIND.ALERT, 2, 20), 50, m), 2 * 14.5 * 1.7 + 22 + 22)

// 正文类：行距/段距改后必须跟着变，而非写死 28.8/18
near(estimateHeight(b(KIND.PARAGRAPH, 3, 120), 45, m), 3 * 39.6 + 32)
// 列表：每项 margin 2px 0（顶部 2 + 项间 2 → 2*items）叠加在行高和列表底部段距上
near(estimateHeight(b(KIND.LIST, 4, 20), 50, m), 4 * 39.6 + 4 * 2 + 32)

// 首块 H1 是 40px/1.28 + 4 + 24；普通 H1 是 34px/1.3 + 22 + 2（短标题 1 行；长标题按 40/34px 字宽折行）
near(estimateHeight(b(KIND.H1, 1, 4), 50, m, true), 40 * 1.28 + 4 + 24)
near(estimateHeight(b(KIND.H1), 50, m, false), 34 * 1.3 + 22 + 2)
// 真实 Chrome：`# 这是一个很长的标题×3`（est_chars=27）首块 40px 标题折 2 行 = 4 + 2*51.2 + 24 = 130.4（实测 130）
near(estimateHeight(b(KIND.H1, 1, 27, { est_chars: 27 }), 45.09, m, true), 2 * 40 * 1.28 + 4 + 24)
// H2 30 字（26px，容量 28.6 字/行）→ 2 行：2*35.1+26+14 = 110.2（实测 110）
near(estimateHeight(b(KIND.H2, 1, 30, { est_chars: 30 }), 45.09, m), 2 * 26 * 1.35 + 26 + 14)

console.log('estimate ok')
