/**
 * 自动保存 / 崩溃草稿的节奏：按首次变脏起算的固定周期，不因持续打字被重置。
 * 纯函数，便于回归测试；main.ts 的定时器只负责按返回值调用落盘。
 */

export const DRAFT_INTERVAL_MS = 10_000

export type CadenceInput = {
  dirty: boolean
  /** 输入法组字期间不写盘，短等再试。 */
  composing: boolean
  firstDirtyAt: number
  lastDraftAt: number
  lastAutosaveAt: number
  autosaveSecs: number
}

export type CadencePlan = {
  draft: boolean
  autosave: boolean
  /** 下一次检查的延迟；null = 当前干净，不用挂定时器。 */
  waitMs: number | null
}

export function planCadence(now: number, s: CadenceInput): CadencePlan {
  if (!s.dirty) return { draft: false, autosave: false, waitMs: null }
  if (s.composing) return { draft: false, autosave: false, waitMs: 500 }
  const draftAt = Math.max(s.firstDirtyAt, s.lastDraftAt) + DRAFT_INTERVAL_MS
  const secs = Math.max(0, Math.floor(s.autosaveSecs || 0))
  const autosaveAt =
    secs > 0 ? Math.max(s.firstDirtyAt, s.lastAutosaveAt) + secs * 1000 : Infinity
  const draft = now >= draftAt
  const autosave = now >= autosaveAt
  const nextDraft = draft ? Infinity : draftAt
  const nextAuto = autosave ? Infinity : autosaveAt
  const next = Math.min(nextDraft, nextAuto)
  return { draft, autosave, waitMs: next === Infinity ? 0 : Math.max(0, next - now) }
}
