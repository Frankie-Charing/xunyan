import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { importTranscript, messageTime, visualChatTranscript, visualWeixinHistory } from '../dist-main/main/chat-transcript.js'
import { qqHistoryTranscript } from '../dist-main/main/qq-history.js'
import { ChatImports } from '../dist-main/main/chat-import.js'
import { Jobs } from '../dist-main/main/jobs.js'
import { Store } from '../dist-main/main/store.js'

const scope = { platform: 'qq', kind: 'group', chat: '虚构群', start: '2026-12-24', end: '2026-12-26' }

test('QQ history extracts only date-grouped rows, even with a selected date label in the filter', () => {
  const group = (...children) => ({ role: 'group', children })
  const word = name => ({ role: 'statictext', name })
  const post = (clock, ...tokens) => group(group(group(group(), group(word('虚构发送人'), word(clock)), group(...tokens), group())))
  const list = group(group(word('2026/12/26')), post('23:59', word('最'), word('末')),
    group(word('2026/12/23')), post('23:59', word('排除')),
    group(word('2026/12/24')), post('00:00', { role: 'image', name: '图片' }))
  const root = { role: 'dialog', name: scope.chat,
    children: [{ role: 'document', children: [group(group(word('搜索'), word('全部'), word('文件')), group(list), group(word('2026/12/24')))] }] }
  const result = qqHistoryTranscript(root, scope)
  assert.deepEqual(result.rows.map(row => [row.at, row.kind, row.text]), [
    ['2026-12-26T23:59:00', 'text', '最末'], ['2026-12-24T00:00:00', 'image', '[图片]'],
  ])
  assert.equal(qqHistoryTranscript(root, { ...scope, chat: '别的群' }), undefined)
})

test('QQ history keeps one row per compact message and preserves date-only precision', () => {
  const group = (...children) => ({ role: 'group', children })
  const word = name => ({ role: 'statictext', name })
  const avatar = { ...group(group()), name: '虚构发送人的头像' }
  const item = (body, footer) => group(group(group(avatar, body, footer)))
  const list = group(group(word('2026/12/24')),
    item(group(group(word('第一条'))), group()),
    item(group(), group(group(word('合并记录')))),
    item(group(group(word('第一条'))), group()),
    group(group(group(group(group()), group({ role: 'image', name: '图片' })))),
    group(group(group(avatar, group(group(word('短布局')))))),
    group(word('2026/12/27')), item(group(word('范围外')), group()))
  const root = { role: 'dialog', name: scope.chat,
    children: [group(group(word('搜索'), word('全部'), word('文件')), group(list))] }
  const result = qqHistoryTranscript(root, scope)
  assert.deepEqual(result.rows.map(({ at, sender, text }) => [at, sender, text]), [
    ['2026-12-24', '虚构发送人', '第一条'], ['2026-12-24', '虚构发送人', '合并记录'], ['2026-12-24', '虚构发送人', '第一条'],
    ['2026-12-24', '发送人待确认', '[图片]'],
    ['2026-12-24', '虚构发送人', '短布局'],
  ])
  assert.ok(result.issues.some(issue => issue.includes('只显示日期')))
  assert.equal(messageTime('2026-12-24', scope), '2026-12-24')
  assert.equal(messageTime('2026-12-27', scope), undefined)
})

test('transcript import keeps inclusive calendar days, validates absolute times and skips emoji', () => {
  const result = importTranscript([
    '未注明日期的文字', '2026-12-23 23:59 张三\t范围外的首条', '2026年12月24日', '李四 00:00', '首天',
    '2026-12-25 10:03 王五\t[语音 11秒]', '2026-12-26 23:59:59 赵六\t末天', '2026-12-26 23:59 张三\t[表情]',
    '2026-12-27 00:00 张三\t范围外的次日',
  ].join('\n'), scope)
  assert.deepEqual(result.rows.map(row => [row.at, row.sender, row.kind]),
    [['2026-12-24T00:00:00', '李四', 'text'], ['2026-12-25T10:03:00', '王五', 'voice'], ['2026-12-26T23:59:59', '赵六', 'text']])
  assert.equal(result.rows[1].duration, 11)
  assert.ok(result.issues.some(issue => issue.includes('区间外')))
  assert.equal(messageTime('2026-02-30T10:00', { ...scope, start: '2026-02-01' }), undefined)
  assert.equal(messageTime('2026-12-24T24:00', scope), undefined)
})

test('chat preview token is invalidated by edits and stale staging is removed without touching other files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xunyan-chat-check-'))
  const chats = new ChatImports(root, resolve('.'))
  try {
    await chats.initialize()
    await chats.begin('one', scope)
    const preview = chats.paste('one', '2026-12-24 09:05 张三\t虚构原文')
    const id = preview.messages[0].id
    const first = await chats.check('one', [id])
    assert.throws(() => chats.take('one', first.token, false), { code: 'STALE' })
    assert.match(chats.take('one', first.token, true).prepared, /虚构原文/)
    chats.edit('one', { at: preview.messages[0].at, sender: '张三', kind: 'text', text: '虚构更正' }, id)
    assert.throws(() => chats.take('one', first.token, true), { code: 'STALE' })
    const [directory] = await readdir(join(root, 'chat-staging'))
    await writeFile(join(root, 'chat-staging', directory, 'interrupted.txt'), '虚构临时数据')
    await writeFile(join(root, 'keep.txt'), '原文件')
    await new ChatImports(root, resolve('.')).initialize()
    assert.deepEqual(await readdir(join(root, 'chat-staging')), [])
    assert.equal(await readFile(join(root, 'keep.txt'), 'utf8'), '原文件')
  } finally {
    await chats.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('viewport import requires an exact chat header and only reads timed blocks in the conversation area', () => {
  const line = (text, x, y, width = 110) => ({ text, x, y, width, height: 15 })
  const rows = [
    line('虚构群（8）', 255, 40), line('其他会话的预览', 32, 220),
    line('没有时间的内容', 410, 145), line('昨天 09:20', 570, 180),
    line('虚构正文', 355, 227), line('2026-12-23 12:45', 550, 270, 155),
    line('区间外', 355, 320), line('输入框草稿', 355, 685),
  ]
  const result = visualChatTranscript(rows, 1000, 800, scope, new Date(2026, 11, 26))
  assert.equal(result.rows.length, 1)
  assert.equal(result.rows[0].text, '虚构正文')
  assert.equal(result.rows[0].at, '2026-12-25T09:20:00')
  assert.throws(() => visualChatTranscript(rows, 1000, 800, { ...scope, chat: '同名虚构群' }), { code: 'CLIENT' })
})

test('WeChat history reads scoped right-aligned dates and keeps timestamp-looking text in its original row', () => {
  const line = (text, x, y, width = 110) => ({ text, x, y, width, height: 17 })
  const result = visualWeixinHistory([
    line('日期 2026 年 12 月 24 日', 100, 95), line('上一条未确定日期', 120, 251),
    line('虚构发送人', 108, 310), line('2026 年 12 月 24 日 09 ： 15', 650, 311, 153),
    line('2026-12-26 10:01 像时间的正文', 122, 357, 283),
    line('昨天 10 ： 15', 712, 458, 85), line('第二条正文', 122, 501),
    line('2026 年 12 月 23 日 08 ： 00', 650, 560, 153), line('日期范围外的正文', 122, 600),
  ], 862, 1091, { ...scope, platform: 'wechat' }, new Date(2026, 11, 26))
  assert.deepEqual(result.rows.map(({ at, sender, text }) => [at, sender, text]), [
    ['2026-12-24T09:15:00', '虚构发送人', '2026-12-26 10:01 像时间的正文'],
    ['2026-12-25T10:15:00', '发送人待确认', '第二条正文'],
  ])
})

test('WeChat history keeps a timed row whose body is unavailable without marking an empty day complete', () => {
  const now = new Date(2026, 11, 26)
  const layout = [{ text: '昨天 14：05', x: 713, y: 322, width: 85, height: 19 }]
  const result = visualWeixinHistory(layout, 862, 1091, { ...scope, platform: 'wechat' }, now)
  assert.equal(result.rows.length, 1)
  assert.equal(result.rows[0].at, '2026-12-25T14:05:00')
  assert.equal(result.rows[0].text, '')
  assert.ok(result.rows[0].issue)
  assert.deepEqual(visualWeixinHistory([], 862, 1091, scope, now).rows, [])
  assert.ok(visualWeixinHistory([], 862, 1091, scope, now).issues.length)
})

test('chat prompt, outline, transcript and pending new draft stay out of SQLite until approval', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xunyan-chat-review-'))
  const store = new Store(home)
  let closed = false
  const jobs = new Jobs(store, () => ({
    close() { closed = true },
    thread: async () => ({ id: 'mock' }),
    turn: async (_thread, prompt, images, schema) => {
      assert.match(prompt, /只在内存里的原话/)
      assert.equal(images.length, 0)
      if (schema.properties.outline) return { targets: [], outline: '临时敏感提纲', example: '临时敏感示例', needsConfirmation: true }
      return { documents: [{ id: null, title: '虚构成稿', body: '只会持久化这一份成稿。' }], report: '不持久化的报告' }
    },
  }), resolve('organize-info'), () => false)
  async function until(check) {
    for (let attempt = 0; attempt < 100; attempt++) { if (check()) return; await pause(10) }
    assert.fail('chat state timed out')
  }
  try {
    const project = store.createProject('测试', 'share', '你')
    const run = jobs.submitChat(project.id, '仅本批补充', undefined, { prepared: '只在内存里的原话', data: [], usable: 1 })
    await until(() => store.run(project.id, run.id).state === 'waiting')
    assert.equal(store.workspace(project.id).run.outline, '')
    assert.equal(store.workspace(project.id, true).run.outline, '临时敏感提纲')
    await jobs.confirm(project.id, run.id)
    await until(() => closed && store.run(project.id, run.id).state === 'reviewing')
    assert.equal(store.workspace(project.id).documents.length, 0)
    const database = new DatabaseSync(join(project.root, 'project.sqlite'), { readOnly: true })
    try {
      assert.equal(database.prepare('SELECT count(*) AS n FROM reviews').get().n, 0)
      const persisted = JSON.stringify(database.prepare('SELECT * FROM runs').all())
      assert.doesNotMatch(persisted, /只在内存|敏感|报告|仅本批补充/)
    } finally { database.close() }
    const [candidate] = store.review(project.id, run.id)
    assert.equal(candidate.isNew, true)
    jobs.completeReview(project.id, run.id, [candidate.id])
    assert.equal(store.workspace(project.id).documents[0].title, '虚构成稿')
    assert.deepEqual(store.workspace(project.id).materials, [])
    assert.throws(() => store.review(project.id, run.id), { code: 'STALE' })
  } finally {
    await jobs.cancelAll()
    store.close()
    await rm(home, { recursive: true, force: true })
  }
})
