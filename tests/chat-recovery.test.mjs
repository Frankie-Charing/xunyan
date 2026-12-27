import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { ChatDesktop } from '../dist-main/main/chat-desktop.js'
import { ChatImports } from '../dist-main/main/chat-import.js'
import { checkpointLifetime, loadChatCheckpoint } from '../dist-main/main/chat-checkpoint.js'
import { reconcileChatRows } from '../dist-main/main/chat-pages.js'
import { chatQuotaSnapshot } from '../dist-main/main/codex.js'
import { Jobs } from '../dist-main/main/jobs.js'
import { AppError, Store } from '../dist-main/main/store.js'

const scope = { platform: 'wechat', kind: 'group', chat: '虚构测试会话', start: '2026-12-24', end: '2026-12-26' }
const middle = '2026-12-25'
const options = { instructions: '', actor: '你', prompt: '' }
const row = (id, text = id, kind = 'text') => ({ id, text, kind, at: middle + 'T09:00:00', sender: '测试者' })
const evidence = total => ({ pages: 1, issues: [], emptyDays: new Set([scope.start, scope.end]), clientCountDays: new Map([[middle, total]]) })

async function settle(chats, project) {
  for (let attempt = 0; chats.busy && attempt < 300; attempt++) await sleep(10)
  assert.equal(chats.busy, false)
  return chats.autoStatus(project)
}

test('same-day reconciliation retains unmatched messages, multiplicity and distinct links', () => {
  const a = row('a', '先前读到的消息'), b = row('b', '同文消息')
  const linked = { ...row('link', '同一标题', 'share'), url: 'https://example.com/one' }
  const otherLink = { ...linked, id: 'other-url', url: 'https://example.com/two' }
  const additions = reconcileChatRows([a, b, linked], [{ ...b, id: 'again' }, { ...b, id: 'second' }, otherLink])
  assert.deepEqual(additions.map(item => item.id), ['second', 'other-url'])
})

test('a date repair preserves the first WeChat view and resumes after the calendar budget', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const win = { id: 'w-1', pid: 1, app_name: 'Weixin', title: `"${scope.chat}"的聊天记录` }
  const first = row('first'), second = row('second')
  desktop.read = async () => { desktop.active = win; return { rows: [first, second], issues: [] } }
  desktop.windows = async () => [win]
  desktop.snapshot = async () => ({ tree: {} })
  const attempted = []
  desktop.weixinPickCalendarDay = async (_window, _scope, date) => {
    attempted.push(date)
    return date === middle ? { rows: [{ ...second, id: 'found again' }] } : { rows: [], empty: true }
  }
  const seen = []
  const collect = async (rows, _scan, reconcile) => { seen.push(...(reconcile ? reconcileChatRows(seen, rows) : rows)); return true }
  await desktop.scan(scope, false, undefined, collect)
  assert.deepEqual(seen.map(item => item.id), ['first', 'second'])
  assert.ok(attempted.includes(middle))
  attempted.length = 0
  const long = { ...scope, start: '2026-12-01', end: '2026-12-16' }
  const requested = new Set(Array.from({ length: 16 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`))
  const one = await desktop.scan(long, false, undefined, collect, undefined, false, requested)
  assert.equal(one.paused, true)
  assert.equal(attempted.length, 14)
  const two = await desktop.scan(long, false, one.state, collect, undefined, false, requested)
  assert.equal(two.paused, false)
  assert.equal(new Set(attempted).size, 16)
})

test('reopening a paused read only retries unverified dates and retains both pages', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xunyan-paused-read-'))
  const original = ChatDesktop.prototype.scan
  let chats = new ChatImports(home, '.')
  let rounds = 0
  try {
    ChatDesktop.prototype.scan = async (_scope, _candidate, cursor, page, _deadline, _links, requested) => {
      assert.equal(cursor, undefined)
      if (++rounds === 1) {
        const state = { ...evidence(2), emptyDays: undefined, systemOnlyDays: new Set([scope.start]) }
        await page([row('first')], state)
        return { state, paused: true }
      }
      assert.deepEqual([...requested], [middle, scope.end])
      const state = { ...evidence(2), emptyDays: new Set([scope.end]) }
      await page([row('first'), row('second')], state, true)
      return { state, paused: false }
    }
    await chats.initialize()
    await chats.autoStart('demo', scope, false)
    assert.equal((await settle(chats, 'demo')).phase, 'paused')
    await chats.close()
    chats = new ChatImports(home, '.')
    await chats.initialize()
    await chats.wake()
    assert.equal((await settle(chats, 'demo')).phase, 'done')
    assert.equal(chats.autoStatus('demo').coverage[0].evidence, 'system-only')
    assert.deepEqual(chats.preview('demo').messages.map(item => item.id), ['first', 'second'])
    assert.equal(rounds, 2)
  } finally {
    ChatDesktop.prototype.scan = original
    await chats.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('media failure is actionable instead of silently submitted and approvals cover every gap', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xunyan-media-gaps-'))
  const chats = new ChatImports(home, '.')
  const original = ChatDesktop.prototype.scan
  const supplement = ChatDesktop.prototype.supplement
  let allowed = false, organized = 0
  try {
    ChatDesktop.prototype.scan = async function (_scope, _candidate, _cursor, page) {
      const scan = evidence(2)
      await page([row('plain'), row('voice', '[语音 7秒]', 'voice')], scan, true)
      return { state: scan, paused: false }
    }
    ChatDesktop.prototype.supplement = async () => {
      if (!allowed) throw new AppError('MEDIA', '微信未返回转写。')
      return { text: '测试语音已读回', label: '微信转写' }
    }
    await chats.initialize()
    await chats.autoStart('demo', scope, false, async batches => {
      for await (const rows of batches) assert.match(rows[1].text, /测试语音已读回/)
      organized++
      return { saved: false, updated: false }
    })
    const first = await settle(chats, 'demo')
    assert.equal(first.error.code, 'MEDIA_CONTENT')
    assert.equal(organized, 0)
    const check = await chats.check('demo', ['plain', 'voice'])
    assert.deepEqual(check.gaps.map(gap => gap.id), ['message:voice'])
    assert.throws(() => chats.take('demo', check.token, true), { code: 'STALE' })
    assert.ok(chats.take('demo', check.token, true, ['message:voice']))
    allowed = true
    assert.deepEqual((await chats.retry('demo', undefined, 'voice')).gaps, [])
    assert.equal(organized, 0)
    chats.resume('demo')
    assert.equal((await settle(chats, 'demo')).phase, 'done')
    assert.equal(organized, 1)
  } finally {
    ChatDesktop.prototype.scan = original
    ChatDesktop.prototype.supplement = supplement
    await chats.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('restart after a limit reuses extracted facts and replays a save receipt without another write', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xunyan-restart-'))
  let store = new Store(home)
  const project = store.createProject('测试恢复', 'library', '你').id
  const target = store.writeDraft(project, '你', { title: '旧稿', body: '既有内容' })
  const original = ChatDesktop.prototype.scan
  let chats, scans = 0, extracts = 0, drafts = 0, allowed = false, savedJournal
  const open = async () => {
    const jobs = new Jobs(store, () => ({ close() {}, thread: async () => ({}),
      turn: async (_thread, prompt) => {
        if (prompt.includes('提炼结果：')) {
          drafts++
          return { title: '结果', body: '事实甲。\n\n事实乙。', sources: [{ quote: '事实甲。', refs: [1] }, { quote: '事实乙。', refs: [2] }] }
        }
        extracts++
        if (prompt.includes('候选乙') && !allowed) throw new AppError('CODEX_LIMIT', 'mock usage limit')
        return { facts: [{ refs: [1], text: prompt.includes('候选甲') ? '事实甲' : '事实乙' }], omitted: [] }
      } }), '.', () => false)
    const backend = {
      exists: id => id === project,
      quota: async () => ({ account: 'same-account', allowed }),
      receipt: (id, runId) => store.chatRunReceipt(id, runId),
      organize: (id, _scope, _options, journal, save, batches, gaps, signal) => {
        savedJournal = journal
        return jobs.organizeChat(id, '', target, batches, gaps, '虚构范围', signal, '你', { journal, save, prompt: '' })
      },
    }
    const instance = new ChatImports(home, '.', backend)
    instance.autoBatches = async function* (rows) { for (const item of rows) yield [item] }
    await instance.initialize()
    return { instance, backend }
  }
  try {
    ChatDesktop.prototype.scan = async (_scope, _candidate, _cursor, page) => {
      scans++
      const state = evidence(2)
      await page([row('one', '候选甲'), row('two', '候选乙')], state)
      return { state, paused: false }
    }
    ;({ instance: chats } = await open())
    await chats.autoStart(project, scope, false, { ...options, target: { id: target.id, revision: target.revision } })
    const limited = await settle(chats, project)
    assert.equal(limited.phase, 'limited')
    assert.equal(limited.extracted, 1)
    limited.nextQuotaCheck = Date.now() - 1
    await chats.close()
    store.close()
    store = new Store(home)
    const reopened = await open()
    chats = reopened.instance
    await chats.wake()
    assert.equal((await settle(chats, project)).phase, 'limited')
    assert.equal(extracts, 2)
    allowed = true
    chats.autoStatus(project).nextQuotaCheck = Date.now() - 1
    await chats.wake()
    assert.equal((await settle(chats, project)).phase, 'done')
    assert.equal(scans, 1)
    assert.equal(extracts, 3)
    assert.equal(drafts, 1)
    const saved = store.draft(project, target.id)
    assert.equal(saved.revision, target.revision + 1)
    const empty = (async function* () {})()
    assert.deepEqual(await reopened.backend.organize(project, scope, options, savedJournal,
      async () => assert.fail('A committed run must not save again'), empty, [], new AbortController().signal),
    { saved: true, updated: true })
    assert.equal(store.draft(project, target.id).revision, saved.revision)
    assert.deepEqual(await readdir(join(home, 'chat-staging')), [])
  } finally {
    ChatDesktop.prototype.scan = original
    await chats?.close()
    store.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('expired checkpoints are removed and quota percentages never authorize a retry', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xunyan-expiry-'))
  const original = ChatDesktop.prototype.scan
  const chats = new ChatImports(home, '.')
  try {
    ChatDesktop.prototype.scan = async (_scope, _candidate, _cursor, page) => {
      const state = evidence(2)
      await page([row('one')], state)
      return { state, paused: false }
    }
    await chats.initialize()
    await chats.autoStart('demo', scope, false)
    await settle(chats, 'demo')
    await chats.close()
    const [name] = await readdir(join(home, 'chat-staging'))
    const directory = join(home, 'chat-staging', name)
    const file = join(directory, 'checkpoint.json')
    const checkpoint = JSON.parse(await readFile(file, 'utf8'))
    assert.equal((await loadChatCheckpoint(directory)).entries.length, 1)
    checkpoint.touched -= checkpointLifetime + 1
    await writeFile(file, JSON.stringify(checkpoint))
    await new ChatImports(home, '.').initialize()
    assert.deepEqual(await readdir(join(home, 'chat-staging')), [])
    const unknown = chatQuotaSnapshot({ accountId: 'test', ordinaryUsageAllowed: null, rateLimits: { primary: { usedPercent: 0 } } }, 'codex')
    assert.equal(unknown.allowed, undefined)
    assert.equal(chatQuotaSnapshot({ ordinaryUsageAllowed: true }, 'codex').allowed, undefined)
  } finally {
    ChatDesktop.prototype.scan = original
    await rm(home, { recursive: true, force: true })
  }
})
