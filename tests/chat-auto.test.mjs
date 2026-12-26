import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout } from 'node:timers/promises'
import { ChatDesktop } from '../dist-main/main/chat-desktop.js'
import { ChatImports } from '../dist-main/main/chat-import.js'
import { coverageFor, mergeChatPage } from '../dist-main/main/chat-pages.js'
import { Jobs, checkedChatFacts } from '../dist-main/main/jobs.js'
import { Store } from '../dist-main/main/store.js'

const scope = { platform: 'qq', kind: 'group', chat: '虚构测试群', start: '2026-12-24', end: '2026-12-26' }
const item = (id, at = '2026-12-25T09:00:00', text = id) => ({ id, at, text, sender: '样例用户', kind: 'text' })

test('page stitching removes a unique overlap and preserves actual identical messages', () => {
  const repeat = item('repeat', undefined, '相同内容')
  const separator = item('separator')
  const extra = item('extra')
  const merged = mergeChatPage([item('start'), repeat, separator], [repeat, separator, repeat, extra])
  assert.equal(merged.state, 'overlap')
  assert.deepEqual(merged.rows, [repeat, extra])
  assert.equal(mergeChatPage([repeat, repeat], [repeat, extra]).state, 'uncertain')
  assert.deepEqual(coverageFor(scope, [extra], false).map(row => row.state), ['unknown', 'partial', 'unknown'])
  assert.deepEqual(coverageFor(scope, [extra], true).map(row => row.state), ['empty', 'verified', 'empty'])
})

test('scanner resumes at a paused page without emitting it again and verifies both date bounds', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const before = item('before', '2026-12-23T01:00:00')
  const first = item('first', '2026-12-24T01:00:00')
  const middle = item('middle')
  const last = item('last', '2026-12-26T01:00:00')
  const after = item('after', '2026-12-27T01:00:00')
  const initialPage = [before, first, middle]
  desktop.read = async () => {
    desktop.active = { id: 'mock', pid: 100, title: '测试窗口', app_name: 'QQ' }
    return { rows: [first, middle], issues: [] }
  }
  desktop.scanPage = async () => ({ rows: initialPage, clean: true })
  desktop.nextPage = async (_scan, _scope, direction) => {
    assert.equal(direction, 'down')
    return { rows: [first, middle, last, after], clean: true }
  }
  const seen = []
  const paused = await desktop.scan(scope, false, undefined, async rows => { seen.push(...rows); return false })
  assert.equal(paused.paused, true)
  const done = await desktop.scan(scope, false, paused.state, async rows => { seen.push(...rows); return true })
  assert.equal(done.state.verified, true)
  assert.deepEqual(seen.map(row => row.id), ['first', 'middle', 'last'])
})

test('auto batch handles images in its protected directory and clears it after success', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xunyan-chat-auto-'))
  const chats = new ChatImports(root, process.cwd())
  const scan = ChatDesktop.prototype.scan
  const supplement = ChatDesktop.prototype.supplement
  try {
    await chats.initialize()
    ChatDesktop.prototype.scan = async function (_scope, _candidate, _cursor, page) {
      const state = { pages: 1, verified: false, issues: ['翻页超时。'] }
      await page([item('message'), { ...item('media'), kind: 'image', text: '[图片]' }], state)
      return { state, paused: false }
    }
    ChatDesktop.prototype.supplement = async function () {
      const path = join(this.directory, 'example.png')
      await writeFile(path, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQZkAAAAASUVORK5CYII=', 'base64'))
      return { file: path, label: '虚构图片.png' }
    }
    let processed = false
    await chats.autoStart('project', scope, false, async (batches, issues) => {
      assert.ok(issues.includes('翻页超时。'))
      for await (const rows of batches) assert.match(rows[1].image, /^data:image\/png;base64,/)
      processed = true
      return { saved: true, updated: false }
    })
    for (let n = 0; n < 300 && chats.autoStatus('project').phase !== 'done'; n++) await setTimeout(20)
    for (let n = 0; n < 100 && (await readdir(join(root, 'chat-staging'))).length; n++) await setTimeout(10)
    assert.equal(processed, true)
    assert.deepEqual(await readdir(join(root, 'chat-staging')), [])
  } finally {
    ChatDesktop.prototype.scan = scan
    ChatDesktop.prototype.supplement = supplement
    await chats.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('chat model coverage rejects missing, invalid or conflicting source indices', () => {
  assert.throws(() => checkedChatFacts({ facts: [{ refs: [1], text: '有用' }], omitted: [] }, 2), /编号/)
  assert.throws(() => checkedChatFacts({ facts: [{ refs: [1], text: '有用' }], omitted: [{ refs: [1, 2], reason: '无关' }] }, 2), /编号/)
  assert.deepEqual(checkedChatFacts({ facts: [{ refs: [1, 2], text: '归并' }], omitted: [] }, 2), [{ refs: [1, 2], text: '归并' }])
})

test('native voice reads only the matched message and refuses duplicate media rows', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const win = { id: 'same', pid: 99, process_instance: 'current', title: scope.chat, app_name: 'QQ' }
  desktop.active = win
  desktop.windows = async () => [win]
  let converted = false
  let duplicate = false
  desktop.snapshot = async () => {
    const voiceRow = { role: 'group', children: [
      { role: 'statictext', name: '样例用户' }, { role: 'statictext', name: '09:00:00' },
      { role: 'button', name: '语音消息', ref_id: 'voice' },
      ...converted ? [{ role: 'text', name: '转文字结果', value: '第二天提交样品' }]
        : [{ role: 'button', name: '转文字', ref_id: 'convert' }],
    ] }
    return { complete: true, tree: { role: 'dialog', children: duplicate ? [voiceRow, structuredClone(voiceRow)] : [voiceRow] } }
  }
  desktop.call = async args => { assert.deepEqual(args, ['click', 'convert']); converted = true }
  const row = { ...item('voice'), kind: 'voice', text: '[语音]' }
  assert.deepEqual(await desktop.supplement(scope, row), { text: '第二天提交样品', label: '客户端转写' })
  duplicate = true
  await assert.rejects(desktop.supplement(scope, row), /唯一定位/)
})

test('native attachment saves only through a matching window into its classified batch directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xunyan-media-save-'))
  const desktop = new ChatDesktop(root, new AbortController().signal)
  const win = { id: 'chat', pid: 22, process_instance: 'current', title: scope.chat, app_name: 'QQ' }
  const dialog = { ...win, id: 'save', title: '另存为' }
  desktop.active = win
  let shown = false
  let target = ''
  desktop.windows = async () => shown ? [win, dialog] : [win]
  desktop.snapshot = async window => ({ complete: true, tree: {
    role: 'dialog', children: window.id === 'chat' ? [{ role: 'group', children: [
      { role: 'statictext', name: '样例用户' }, { role: 'statictext', name: '09:00:00' },
      { role: 'button', name: '下载文件', ref_id: 'file' }, { role: 'button', name: '另存为', ref_id: 'save-ref' },
    ] }] : [
      { role: 'edit', name: '文件名', ref_id: 'name-ref', value: target },
      { role: 'button', name: '保存', ref_id: 'commit-ref' },
    ],
  } })
  desktop.call = async (args, input) => {
    if (args[1] === 'save-ref') shown = true
    else if (args[1] === 'name-ref') { assert.equal(args[0], 'set-value'); target = input }
    else if (args[1] === 'commit-ref') {
      assert.match(target, /[\\/]files[\\/][0-9a-f-]+\.txt$/)
      await writeFile(target, '虚构附件正文')
    } else assert.fail(args.join(' '))
  }
  try {
    const result = await desktop.supplement(scope, { ...item('attachment'), kind: 'file', text: '[文件] 同名.txt' })
    assert.equal(result.file, target)
    assert.equal(result.label, '同名.txt')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('automatic writing sees compact evidence without original media and preserves an old draft edited during generation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xunyan-chat-save-'))
  const store = new Store(root)
  try {
    const project = store.createProject('聊天整理', 'library', '你')
    const original = store.writeDraft(project.id, '你', { title: '旧稿', body: '旧稿内容' })
    let thread = 0
    const jobs = new Jobs(store, () => ({
      close() {},
      thread: async () => ({ id: String(++thread) }),
      turn: async (session, prompt, images, _schema, _signal, _progress, usage) => {
        usage(120, 20)
        if (session.id === '1') {
          assert.match(prompt, /原始消息标记/)
          assert.deepEqual(images, ['fake image data'])
          return { facts: [{ refs: [1], text: '到下周交稿' }], omitted: [] }
        }
        assert.match(prompt, /到下周交稿/)
        assert.match(prompt, /旧稿内容/)
        assert.doesNotMatch(prompt, /原始消息标记/)
        assert.deepEqual(images, [])
        store.writeDraft(project.id, '你', { ...original, body: '用户新编辑' })
        return { title: '聊天新稿', body: '到下周交稿' }
      },
    }), root, () => false)
    async function* batches() {
      yield [{ ...item('one', undefined, '原始消息标记'), image: 'fake image data' }]
    }
    const result = await jobs.organizeChat(project.id, '', original, batches(), ['26 日缺页。'], 'QQ 12 月', new AbortController().signal)
    assert.deepEqual(result, { saved: true, updated: false, usage: { inputTokens: 240, outputTokens: 40 } })
    assert.equal(store.draft(project.id, original.id).body, '用户新编辑')
    const created = store.workspace(project.id).documents.find(doc => doc.id !== original.id)
    assert.match(created.body, /26 日缺页/)
    assert.doesNotMatch(created.body, /原始消息标记/)
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
