import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { importTranscript, messageTime, visualChatTranscript, visualWeixinDateResult, visualWeixinEmptyDay, visualWeixinHistory } from '../dist-main/main/chat-transcript.js'
import { qqCalendarCell, qqCalendarGrid, qqHistoryTranscript } from '../dist-main/main/qq-history.js'
import { weixinHistoryTitle } from '../dist-main/main/chat-desktop.js'
import { ChatImports } from '../dist-main/main/chat-import.js'
import { Jobs } from '../dist-main/main/jobs.js'
import { Store } from '../dist-main/main/store.js'

const scope = { platform: 'qq', kind: 'group', chat: '虚构群', start: '2026-12-24', end: '2026-12-26' }

test('WeChat uses the history timestamp of the matching voice bubble', () => {
  const chat = { ...scope, platform: 'wechat', kind: 'private', chat: '测试会话' }
  const window = { app_name: 'Weixin.exe', title: '与"测试会话"的聊天记录' }
  assert.equal(weixinHistoryTitle(window, chat.chat), true)
  assert.equal(weixinHistoryTitle(window, '其他会话'), false)

  const anchor = (text, y) => ({ text, x: 610, y, width: 189, height: 17 })
  const lines = [anchor('2026 年 12 月 24 日 16 ： 42', 270), anchor('2026 年 12 月 24 日 16 ： 41', 390)]
  const first = { y: 297, height: 54, duration: 7 }
  const second = { y: 417, height: 54, duration: 4 }
  const result = visualWeixinHistory(lines, 844, 1082, chat, new Date(), [], [first, second])
  assert.deepEqual(result.rows.map(({ kind, at, duration }) => [kind, at, duration]), [
    ['voice', '2026-12-24T16:42:00', 7], ['voice', '2026-12-24T16:41:00', 4],
  ])
  assert.deepEqual(result.voiceSpots.map(({ y }) => y), [first.y, second.y])
  const ambiguous = visualWeixinHistory(lines, 844, 1082, chat, new Date(), [], [first, { ...first, y: 305 }, second])
  assert.deepEqual(ambiguous.voiceSpots.map(({ y }) => y), [second.y])
})

test('QQ calendar locates unreadable dates only with corroborated neighbors or a verified grid', () => {
  const firstDay = 2
  const fixture = [14, 15, 23, 25, 26].map(day => ({ text: String(day), width: 22, height: 18,
    x: 900 + (firstDay + day - 1) % 7 * 51 - 11, y: 570 + Math.floor((firstDay + day - 1) / 7) * 48 - 9 }))
  assert.equal(qqCalendarCell(fixture, 24, 1, 1)?.precise, false)
  assert.equal(qqCalendarCell(fixture, 17, 1, 1), undefined)
  const fitted = qqCalendarGrid(fixture, [900, 951], firstDay, 1, 1)
  assert.equal(fitted(17).x, 1093)
  assert.equal(fitted(17).y, 657)
  assert.equal(qqCalendarGrid(fixture.slice(0, 3), [900, 951], firstDay, 1, 1), undefined)
  assert.equal(qqCalendarGrid(fixture, [951, 900], firstDay, 1, 1), undefined)
})

test('QQ emoji-only dates still signal that messages exist', () => {
  const group = (...children) => ({ role: 'group', children })
  const word = name => ({ role: 'statictext', name })
  const avatar = { ...group(group()), name: '虚构发送人的头像' }
  const list = group(group(word('2026/12/24')), group(avatar, group({ role: 'image', name: '表情' })))
  const root = { role: 'dialog', name: scope.chat, children: [group(word('搜索'), word('全部'), word('文件')), list] }
  const result = qqHistoryTranscript(root, scope)
  assert.deepEqual(result.rows, [])
  assert.deepEqual([...result.activityDays], [scope.start])
  assert.equal(result.coverageSafe, true)
})

test('WeChat empty result needs the exact applied date and a dedicated blank-results screen', () => {
  const line = (text, x, y, width = 150) => ({ text, x, y, width, height: 16 })
  const heading = line('发送日期：2026 年 12 月 24 日', 55, 75)
  const empty = line('没有找到相关聊天记录', 350, 430)
  assert.equal(visualWeixinEmptyDay([heading, empty], 862, 1091, scope.start), true)
  assert.equal(visualWeixinEmptyDay([empty], 862, 1091, scope.start), false)
  assert.equal(visualWeixinEmptyDay([heading, empty], 862, 1091, scope.end), false)
  assert.equal(visualWeixinEmptyDay([heading, empty, line('某条记录', 55, 310)], 862, 1091, scope.start), false)
  assert.equal(visualWeixinEmptyDay([heading, empty, line('关键词：合同', 50, 90)], 862, 1091, scope.start), false)
  assert.equal(visualWeixinEmptyDay([heading, line('暂无文件', 370, 410)], 862, 1091, scope.start), false)
})

test('WeChat confirms a split date tag and rejects ambiguous counts and search text', () => {
  const line = (text, x, y, width) => ({ text, x, y, width, height: 20 })
  const day = [line('发送日期', 55, 86, 83), line('12 月 24 日 ×', 147, 86, 119)]
  const count = line('共找到 6 条聊天记录', 510, 180, 195)
  assert.deepEqual(visualWeixinDateResult([...day, count], 862, 1091, scope.start), { total: 6, yearConfirmed: false })
  assert.equal(visualWeixinEmptyDay([...day, line('暂无聊天记录', 350, 430, 150)], 862, 1091, scope.start), false)
  assert.equal(visualWeixinDateResult([...day, count], 862, 1091, scope.end), undefined)
  assert.equal(visualWeixinDateResult([...day, count, line('另一个关键词', 316, 86, 120)], 862, 1091, scope.start), undefined)
  assert.equal(visualWeixinDateResult([...day, count, line('共 8 条记录', 62, 183, 111)], 862, 1091, scope.start).total, undefined)
})

test('WeChat verifies a date-only tag against the full date heading and recovers body text from its own column', () => {
  const line = (text, x, y, width = 100) => ({ text, x, y, width, height: 17 })
  const tags = [line('囗 囗 日 期 × 搜 索', 62, 95, 167), line('2026 年 12 月 24 日', 39, 230, 160)]
  assert.deepEqual(visualWeixinDateResult(tags, 844, 1082, scope.start), { yearConfirmed: true, top: 230, total: undefined })
  assert.equal(visualWeixinDateResult(tags, 844, 1082, scope.end), undefined)
  assert.equal(visualWeixinDateResult([...tags, line('合同', 310, 95)], 844, 1082, scope.start), undefined)
  const rows = [...tags, line('样例发送人', 105, 295), line('12 月24日 08:59', 682, 296), line('误把头像并到正文', 38, 325, 420)]
  const actual = visualWeixinHistory(rows, 844, 1082, scope, new Date('2026-12-27'), [line('独立裁切回读的正文', 106, 325)])
  assert.equal(actual.rows[0].text, '独立裁切回读的正文')
  assert.equal(actual.resultCountSafe, true)
})

test('WeChat verifies a group join notification against the selected date and preserves other information', () => {
  const chat = { ...scope, platform: 'wechat', start: '2026-11-23', end: '2026-11-25' }
  const date = '2026-11-24'
  const line = (text, x, y, width = 105) => ({ text, x, y, width, height: 18 })
  const notice = line('邀 請 "样例成员" 加 入 了 群 聊', 294, 514, 245)
  const read = (lines, voices = [], selected = date, target = chat) =>
    visualWeixinHistory(lines, 819, 820, target, new Date(2026, 11, 27), [], voices, selected)
  const heading = line('发送日期：2026 年 11 月 24 日', 55, 75, 240)
  const count = line('共 1 条聊天记录', 540, 155, 150)
  assert.equal(read([heading, notice]).systemDay?.complete, false)
  assert.equal(read([heading, count, notice]).systemDay?.complete, true)
  assert.deepEqual(read([heading, count, notice]).rows, [])
  assert.equal(read([heading, { ...count, text: '共 2 条记录' }, notice]).systemDay, undefined)
  assert.equal(read([heading, notice, line('截图上还有未归类内容', 90, 555)]).systemDay, undefined)
  assert.equal(read([heading, notice], [{ y: 630, height: 54, duration: 7 }]).systemDay, undefined)
  assert.equal(read([heading, notice], [], chat.end).systemDay, undefined)
  assert.equal(read([heading, notice], [], date, { ...chat, kind: 'private' }).systemDay, undefined)

  const post = (day, y, text) => [line('样例发送人', 90, y - 1), line(`11 月 ${day} 日 21:32`, 641, y, 133), line(text, 94, y + 35, 245)]
  const neighbors = [...post(23, 332, '前一日的文章标题'), notice, ...post(25, 568, '后一日的文章标题')]
  const positioned = read([line('日期×搜索', 60, 75), ...neighbors])
  assert.deepEqual(positioned.rows.map(row => row.text), ['前一日的文章标题', '后一日的文章标题'])
  assert.equal(positioned.systemDay?.complete, true)
  assert.equal(read(neighbors).systemDay, undefined)
  assert.equal(read([line('日期×搜索', 60, 75), ...neighbors, line('未归类的一行', 120, 548)]).systemDay, undefined)
  const regular = read([heading, ...post(24, 410, notice.text), notice])
  assert.equal(regular.rows[0].text.replace(/\s/g, ''), notice.text.replace(/\s/g, ''))
  assert.equal(regular.systemDay, undefined)
})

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

test('WeChat OCR resolves Chinese month-day and weekday labels within the requested range', () => {
  const line = (text, y) => ({ text, y, x: 680, width: 136, height: 18 })
  const result = visualWeixinHistory([line('12 月 24 日 10:05', 352), line('星期五 16:12', 505), line('12月28日 08:00', 655)],
    862, 1091, { ...scope, platform: 'wechat' }, new Date(2026, 11, 27))
  assert.deepEqual(result.rows.map(row => row.at), ['2026-12-24T10:05:00', '2026-12-25T16:12:00'])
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
      assert.doesNotMatch(prompt, /2026-12-24T09:15:00/)
      return { documents: [{ id: null, title: '虚构成稿', body: '只会持久化这一份成稿。',
        sources: [{ quote: '只会持久化这一份成稿。', refs: [1] }] }], report: '不持久化的报告' }
    },
  }), resolve('organize-info'), () => false)
  async function until(check) {
    for (let attempt = 0; attempt < 100; attempt++) { if (check()) return; await pause(10) }
    assert.fail('chat state timed out')
  }
  try {
    const project = store.createProject('测试', 'share', '你')
    const prepared = JSON.stringify({ source: scope, gaps: [], messages: [{ id: 'one', at: '2026-12-24T09:15:00',
      sender: '虚构发言人', kind: 'text', text: '只在内存里的原话' }] })
    const run = jobs.submitChat(project.id, '仅本批补充', undefined, { prepared, data: [], usable: 1 })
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
    assert.match(store.workspace(project.id).documents[0].body, /消息时间：2026-12-24 09:15:00/)
    assert.deepEqual(store.workspace(project.id).materials, [])
    assert.throws(() => store.review(project.id, run.id), { code: 'STALE' })
  } finally {
    await jobs.cancelAll()
    store.close()
    await rm(home, { recursive: true, force: true })
  }
})
