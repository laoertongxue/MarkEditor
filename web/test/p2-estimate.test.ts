// P2-22：从首屏实测反推 charsPerLine（纯中文/英文样本），带阈值与范围保护。
import assert from 'node:assert/strict'
import { deriveCharsPerLine, type EstimateMetrics } from '../src/virtual.ts'
const m: EstimateMetrics = { lineH: 29.7, gap: 18, codeLineH: 23.22 }

// 纯中文：60 字占 3 行 → 实际每行 20 字；初始混排样例给 30 → 应回落到 20
assert.ok(Math.abs((deriveCharsPerLine([{ chars: 120, h: 6 * 29.7 + 18 }], m, 30) ?? 0) - 20) < 0.01)
// 纯英文：300 字符占 3 行 → 每行 100；初始 45 → 应升到 100（不超过 2× = 90）→ clamp 到 90
assert.equal(deriveCharsPerLine([{ chars: 600, h: 6 * 29.7 + 18 }], m, 45), 90)
// 偏差 <8% 不接受
assert.equal(deriveCharsPerLine([{ chars: 300, h: 6 * 29.7 + 18 }], m, 50), null)
// 样本行数不足 6 不接受
assert.equal(deriveCharsPerLine([{ chars: 100, h: 2 * 29.7 + 18 }], m, 90), null)
assert.equal(deriveCharsPerLine([], m, 45), null)
console.log('p2-estimate ok')
