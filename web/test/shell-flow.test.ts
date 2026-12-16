// P1-07 / P1-09 回归：启动来源必须把最近条目交给 claim_recent；保存设置不能用旧 notes_root 覆盖新选择。
import assert from 'node:assert/strict'
import { prepareSettingsForSave, resolveStartupSource } from '../src/shell-flow.ts'

// 启动来源：外部参数优先
assert.deepEqual(resolveStartupSource(['/x.md'], '/session.md', 'last', ['/recent.md']), {
  kind: 'path',
  path: '/x.md',
})
// session 刷新次之
assert.deepEqual(resolveStartupSource([], '/session.md', 'last', ['/recent.md']), {
  kind: 'path',
  path: '/session.md',
})
// 冷启动「恢复上次打开」：只能给 recent index，不能把裸路径交去 open_document
assert.deepEqual(resolveStartupSource([], null, 'last', ['/recent.md']), {
  kind: 'recent',
  index: 0,
})
// 启动偏好 blank 或没有最近：不打开
assert.deepEqual(resolveStartupSource([], null, 'blank', ['/recent.md']), { kind: 'none' })
assert.deepEqual(resolveStartupSource([], null, 'last', []), { kind: 'none' })

// 保存设置：notes_root 以本次 staged 的新值为准，recent 才继承旧内存
const prev = { recent: ['/a.md'], notes_root: '/vault-a' }
const next = { recent: ['stale'], notes_root: '/vault-b', autosave_secs: 10 }
const merged = prepareSettingsForSave(next, prev)
assert.equal(merged.notes_root, '/vault-b')
assert.deepEqual(merged.recent, ['/a.md'])
assert.equal(merged.autosave_secs, 10)
// 修改设置但不碰笔记库时保持原值
assert.equal(prepareSettingsForSave({ ...next, notes_root: '/vault-a' }, prev).notes_root, '/vault-a')

console.log('shell-flow ok')
