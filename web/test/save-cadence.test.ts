// P1-03 回归：连续打字不能把自动保存/崩溃草稿无限推迟；草稿 10s 周期与自动保存间隔解耦。
import assert from 'node:assert/strict'
import { DRAFT_INTERVAL_MS, planCadence } from '../src/save-cadence.ts'

const base = {
  dirty: true,
  composing: false,
  firstDirtyAt: 0,
  lastDraftAt: 0,
  lastAutosaveAt: 0,
  autosaveSecs: 0,
}

// 干净时不用挂定时器
assert.deepEqual(planCadence(0, { ...base, dirty: false }), {
  draft: false,
  autosave: false,
  waitMs: null,
})

// 自动保存关闭：首次变脏后第 10s 必须写草稿（不因期间持续打字/更新 lastEdit 而重置）
assert.deepEqual(planCadence(9999, base), {
  draft: false,
  autosave: false,
  waitMs: 1,
})
assert.equal(planCadence(10_000, base).draft, true)
assert.equal(planCadence(10_000, base).autosave, false)

// 写完第一份草稿后，下一个 10s 周期再写，而不是从最后一次按键重算
const afterDraft = { ...base, lastDraftAt: 10_000 }
assert.equal(planCadence(10_001, afterDraft).draft, false)
assert.equal(planCadence(10_001, afterDraft).waitMs, DRAFT_INTERVAL_MS - 1)
assert.equal(planCadence(20_000, afterDraft).draft, true)

// 自动保存 30s：10s 先写草稿，30s 一起触发；两周期都从首次变脏起算
assert.deepEqual(planCadence(10_000, { ...base, autosaveSecs: 30 }), {
  draft: true,
  autosave: false,
  waitMs: 20_000,
})
const afterDraft30 = { ...base, autosaveSecs: 30, lastDraftAt: 10_000 }
assert.equal(planCadence(20_000, afterDraft30).draft, true)
assert.equal(planCadence(20_000, afterDraft30).autosave, false)
assert.equal(planCadence(30_000, { ...afterDraft30, lastDraftAt: 20_000 }).autosave, true)

// 自动保存 10s：与草稿同拍
assert.deepEqual(planCadence(10_000, { ...base, autosaveSecs: 10 }), {
  draft: true,
  autosave: true,
  waitMs: 0,
})

// 组字期间不写盘，短等重试（即使已到点）
assert.deepEqual(planCadence(25_000, { ...base, composing: true, autosaveSecs: 10 }), {
  draft: false,
  autosave: false,
  waitMs: 500,
})

// 自动保存周期非法/负数时按关闭处理
assert.equal(planCadence(10_000, { ...base, autosaveSecs: -5 }).autosave, false)

console.log('save-cadence ok')
