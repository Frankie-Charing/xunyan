import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../dist-main/main/store.js'
import { publicUrl } from '../dist-main/main/public-links.js'

function scenario(run) {
  const root = mkdtempSync(join(tmpdir(), 'xunyan-store-'))
  const store = new Store(root)
  try { run(store, root) } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
}

test('manual edits, stale external writes and job locks share one atomic contract', () => scenario(store => {
  const one = store.createProject('验收', 'actions', '你')
  const two = store.createProject('另一个项目', 'share', '你')
  const first = store.writeDraft(one.id, '你', { title: '清单', body: '- [ ] 核对材料\n  期限：2027-03-04 09:30' })
  const second = store.writeDraft(two.id, '外部 Codex', { title: '分享稿', body: '当前现稿' })
  assert.throws(() => store.writeDraft(two.id, '外部 Codex', { id: first.id, revision: 1, title: '不允许', body: '' }), { code: 'NOT_FOUND' })
  const input = store.addMaterial(one.id, '你', 'text', '第二批', '新材料')
  const run = store.createRun(one.id, [input], '你')
  store.plan(one.id, run.id, [first.id], '提纲', '示例', true)
  const manual = store.writeDraft(one.id, '你', { ...first, body: first.body + '\n\n保留手工备注' })
  assert.throws(() => store.lock(one.id, run.id), { code: 'STALE' })
  store.plan(one.id, run.id, [first.id], '更新提纲', '示例', true)
  store.lock(one.id, run.id)
  assert.throws(() => store.writeDraft(one.id, '你', { ...manual, body: '不允许' }), { code: 'LOCKED' })
  const direct = store.writeDraft(two.id, '外部 Codex', { ...second, body: '可编辑' })
  assert.equal(direct.body, '可编辑')
  assert.throws(() => store.applyRun(one.id, run.id, [{ id: second.id, title: '不允许', body: '跨项目' }], ''), { code: 'RESULT' })
  assert.equal(store.draft(one.id, first.id).lock, run.id)
  store.applyRun(one.id, run.id, [{ id: first.id, title: manual.title, body: manual.body + '\n已核验' }], '测试完成')
  assert.equal(store.run(one.id, run.id).state, 'reviewing')
  store.completeReview(one.id, run.id, [first.id])
  const updated = store.draft(one.id, first.id)
  assert.equal(updated.lock, null)
  assert.match(updated.body, /保留手工备注/)
  assert.throws(() => store.writeDraft(one.id, '外部 Codex', { ...manual, body: '旧版本' }), { code: 'STALE' })
  assert.equal(store.workspace(one.id).materials[0].used !== null, true)
}))

test('review commit is atomic when an accepted draft is stale and supports partial acceptance', () => scenario(store => {
  const project = store.createProject('逐篇审稿', 'library', '你')
  const first = store.writeDraft(project.id, '你', { title: '甲', body: '甲初稿' })
  const second = store.writeDraft(project.id, '你', { title: '乙', body: '乙初稿' })
  const input = store.addMaterial(project.id, '你', 'text', '资料', '资料正文')
  const run = store.createRun(project.id, [input], '你')
  store.plan(project.id, run.id, [first.id, second.id], '', '', false)
  store.lock(project.id, run.id)
  store.applyRun(project.id, run.id, [{ ...first, body: '甲新稿' }, { ...second, body: '乙新稿' }], '')
  store.writeDraft(project.id, '你', { ...second, body: '乙手工版' })
  assert.throws(() => store.completeReview(project.id, run.id, [first.id, second.id]), { code: 'STALE' })
  assert.equal(store.draft(project.id, first.id).body, '甲初稿')
  store.completeReview(project.id, run.id, [first.id])
  assert.equal(store.draft(project.id, first.id).body, '甲新稿')
  assert.equal(store.draft(project.id, second.id).body, '乙手工版')
  assert.equal(store.workspace(project.id).materials[0].used, null)
}))

test('task identity, due-date reminders and markdown checkbox stay linked', () => scenario(store => {
  const project = store.createProject('提醒', 'actions', '你')
  const doc = store.writeDraft(project.id, '你', { title: '行动', body: '- [ ] 回信\n  期限：2027-03-04 09:30\n\n- [ ] 查资料' })
  const found = store.todos(project.id)
  assert.equal(found[0].due, '2027-03-04T09:30')
  assert.equal(found[0].title, '回信')
  assert.equal(found[1].due, null)
  const task = found[0]
  store.reminder(project.id, doc.id, task.id, true, '08:00', '08:30')
  store.markDelivered(task, ['before'])
  assert.deepEqual([...store.delivered(task)], ['before'])
  store.toggle(project.id, doc.id, task.id, doc.revision, true, '外部 Codex')
  const current = store.todos(project.id)[0]
  assert.equal(current.id, task.id)
  assert.equal(current.checked, true)
  assert.equal(current.muted, true)
  assert.match(store.draft(project.id, doc.id).body, /^- \[x\]/)
  assert.throws(() => store.toggle(project.id, doc.id, task.id, doc.revision, false, '外部 Codex'), { code: 'STALE' })
  const saved = store.draft(project.id, doc.id)
  store.writeDraft(project.id, '你', { ...saved, body: saved.body.replace('2027-03-04', '2027-03-05') })
  const postponed = store.todos(project.id)[0]
  assert.equal(postponed.id, task.id)
  assert.equal(postponed.muted, true)
  assert.deepEqual([...store.delivered(postponed)], [])
}))

test('untrusted public material URLs cannot request file or private literal addresses', () => {
  for (const url of ['file:///C:/Users/private', 'http://127.0.0.1/', 'http://[::1]/', 'http://example.org:8080/', 'https://user:pw@example.org/']) {
    assert.throws(() => publicUrl(url), { code: 'INPUT' })
  }
  assert.equal(publicUrl('https://example.org/a').hostname, 'example.org')
})
