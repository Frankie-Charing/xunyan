import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout } from 'node:timers/promises'
import { Jobs } from '../dist-main/main/jobs.js'
import { Store } from '../dist-main/main/store.js'

async function eventually(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return
    await setTimeout(12)
  }
  assert.fail('expected job state was not reached')
}

test('plan confirmation protects edited targets and only updates submitted material', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xunyan-job-'))
  const store = new Store(root)
  let generation = 0
  try {
    const project = store.createProject('跨批次测试', 'library', '你')
    const doc = store.writeDraft(project.id, '你', { title: '现稿', body: '现有正文' })
    const material = store.addMaterial(project.id, '你', 'text', '甲', '第一批')
    const codex = {
      close: () => {},
      thread: async () => ({ id: 'mock', skill: 'skill' }),
      turn: async (_thread, prompt, _images, schema) => {
        if (schema.properties.needsConfirmation) {
          return { targets: [doc.id], outline: '按对象', example: '合并示例', needsConfirmation: generation++ === 0 }
        }
        assert.equal(store.draft(project.id, doc.id).lock !== null, true)
        assert.match(prompt, /用户刚编辑/)
        assert.doesNotMatch(prompt, /留给下一批/)
        const current = store.draft(project.id, doc.id)
        return { documents: [{ id: doc.id, title: current.title, body: current.body + '\n新整理' }], report: '写回完成' }
      },
    }
    const jobs = new Jobs(store, () => codex, root, () => false)
    const run = jobs.submit(project.id, [material], '你', '')
    await eventually(() => store.run(project.id, run.id).state === 'waiting')
    assert.equal(store.draft(project.id, doc.id).lock, null)
    store.writeDraft(project.id, '你', { ...doc, body: '用户刚编辑' })
    const later = store.addMaterial(project.id, '你', 'text', '乙', '留给下一批')
    await jobs.confirm(project.id, run.id)
    await eventually(() => generation === 2 && store.run(project.id, run.id).state === 'waiting')
    await jobs.confirm(project.id, run.id)
    await eventually(() => !jobs.busy && store.run(project.id, run.id).state === 'reviewing')
    assert.equal(store.draft(project.id, doc.id).body, '用户刚编辑')
    assert.equal(store.workspace(project.id).materials.find(item => item.id === material).used, null)
    jobs.completeReview(project.id, run.id, [doc.id])
    assert.equal(store.draft(project.id, doc.id).body, '用户刚编辑\n新整理')
    assert.equal(store.workspace(project.id).materials.find(item => item.id === later).used, null)
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('preflight binds the selected version of material and reports unusable input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xunyan-preflight-'))
  const store = new Store(root)
  const jobs = new Jobs(store, () => assert.fail('preflight must not start Codex'), root, () => false)
  try {
    const project = store.createProject('预检', 'library', '你')
    const material = store.addMaterial(project.id, '你', 'text', '甲', '一')
    const checked = await jobs.check(project.id, [material], {})
    assert.equal(checked.usable, 1)
    store.changeMaterial(project.id, material, { title: '甲', note: '', text: '' })
    assert.throws(() => jobs.submit(project.id, [material], '你', '', undefined, checked.token), { code: 'STALE' })
    assert.equal((await jobs.check(project.id, [material], {})).usable, 0)
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('cancelling one project leaves the other Codex process active', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xunyan-parallel-'))
  const store = new Store(root)
  const instances = []
  const jobs = new Jobs(store, () => {
    const id = instances.length
    const instance = {
      closed: false,
      thread: async () => ({ id: String(id) }),
      close() { this.closed = true },
      turn(_thread, _prompt, _images, _schema, signal) {
        if (signal.aborted) return Promise.reject(new Error('cancelled'))
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
      },
    }
    instances.push(instance)
    return instance
  }, root, () => false)
  try {
    const projects = ['第一个', '第二个'].map(name => store.createProject(name, 'library', '你'))
    const submitted = projects.map(project => {
      const material = store.addMaterial(project.id, '你', 'text', '材料', '虚构资料')
      return jobs.submit(project.id, [material], '你', '')
    })
    await jobs.cancel(projects[0].id, submitted[0].id)
    assert.equal(instances[0].closed, true)
    assert.equal(instances[1].closed, false)
    assert.equal(store.run(projects[1].id, submitted[1].id).state, 'planning')
  } finally {
    await jobs.cancelAll()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
