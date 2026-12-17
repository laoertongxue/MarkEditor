// P1-07 / P1-09 回归：启动来源必须把最近条目交给 claim_recent；保存设置不能用旧 notes_root 覆盖新选择。
import assert from 'node:assert/strict'
import { compareSemver, formatCrumb, prepareSettingsForSave, resolveStartupSource } from '../src/shell-flow.ts'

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

// P2-10：版本比较用 semver（新版本才提示，不因字符串不等而反向劝降级）
assert.equal(compareSemver('0.3.1', '0.3.0'), 1)
assert.equal(compareSemver('v0.3.1', '0.3.0'), 1)
assert.equal(compareSemver('0.3.0', '0.3.0'), 0)
assert.equal(compareSemver('0.2.9', '0.3.0'), -1)
assert.equal(compareSemver('1.0.0', '0.9.9'), 1)
assert.equal(compareSemver('bad', '0.3.0'), 0)
assert.equal(compareSemver('0.3.1-beta', '0.3.1'), 0)

// P3-10：面包屑不再拼文件名；库内只显示祖先文件夹，库外缩写 ~ 并保留上级目录
assert.equal(formatCrumb('/vault/工作·产品/墨 发布计划/发布说明.md', '/vault/'), '工作·产品 / 墨 发布计划')
assert.equal(formatCrumb('/vault/根笔记.md', '/vault'), 'vault')
assert.equal(formatCrumb('/Users/laoer/Documents/其它/深/笔记.md', '/vault'), '~/Documents/其它/深')
assert.equal(formatCrumb('/tmp/a/b/笔记.md', ''), '/tmp/a/b')
assert.equal(formatCrumb('C:\\Users\\laoer\\Docs\\sub\\n.md', 'D:\\vault'), '~/Docs/sub')
assert.equal(formatCrumb('', '/vault'), '')

console.log('shell-flow ok')
