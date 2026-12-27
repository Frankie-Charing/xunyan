import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout } from 'node:timers/promises'
import { ChatDesktop, weixinAdjacentOverlap, weixinCalendarGrid, weixinCalendarMonth, weixinGroupResult, weixinHistoryEntry, weixinHistoryHeader, weixinHistoryTitle } from '../dist-main/main/chat-desktop.js'
import { unreadWeixinBody, weixinLocateLink, weixinMainHeader } from '../dist-main/main/chat-transcript.js'
import { ChatImports } from '../dist-main/main/chat-import.js'
import { chronologicalDays, coverageFor, mergeChatPage } from '../dist-main/main/chat-pages.js'
import { Jobs, checkedChatFacts } from '../dist-main/main/jobs.js'
import { chatDraftBody, chatDraftText, markChatSources } from '../dist-main/main/chat-draft.js'
import { AppError, Store } from '../dist-main/main/store.js'

const scope = { platform: 'qq', kind: 'group', chat: '虚构测试群', start: '2026-12-24', end: '2026-12-26' }
const item = (id, at = '2026-12-25T09:00:00', text = id) => ({ id, at, text, sender: '样例用户', kind: 'text' })

test('QQ calendar preserves a verified empty day when the visible page has no records', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const win = { id: 'w-1', pid: 1, title: scope.chat }
  desktop.read = async () => {
    desktop.active = win
    return { rows: [], issues: [] }
  }
  desktop.windows = async () => [win]
  desktop.snapshot = async () => ({ tree: {} })
  desktop.scanPage = async () => ({ rows: [], clean: true })
  desktop.qqPickCalendarDay = async (_win, _scope, day) => {
    if (day === scope.start) return { rows: [], empty: true }
    if (day === scope.end) throw new Error('unreadable')
    return { rows: [item('read')] }
  }
  const rows = []
  const { state } = await desktop.scan(scope, false, undefined, async page => { rows.push(...page); return true })
  assert.deepEqual(coverageFor(scope, rows, state.verified, state).map(day => day.state), ['empty', 'partial', 'failed'])
})

test('WeChat visual search accepts only a unique name under Groups', () => {
  const line = (text, x, y) => ({ text, x, y, width: 70, height: 12 })
  const group = line('虚构测试群', 100, 52)
  const rows = [line('群聊', 10, 10), group, line('搜索更多结果', 10, 85),
    line('聊天记录', 10, 100), line('虚构测试群', 100, 145)]
  assert.equal(weixinGroupResult(rows, '虚构测试群'), group)
  assert.equal(weixinGroupResult(rows.filter(row => row !== group), '虚构测试群'), undefined)
  assert.equal(weixinGroupResult([...rows, line('虚构测试群', 100, 66)], '虚构测试群'), undefined)
  const preferred = line('虚构测试群', 100, 24)
  assert.equal(weixinGroupResult([line('最佳匹配', 10, 0), preferred, line('群聊', 10, 37), group], '虚构测试群'), group)
})

test('a compact WeChat title can locate a history entry while an OCR candidate remains unverified', () => {
  const target = { chat: '样例AI讨论②', kind: 'group' }
  const line = (text, x, y) => ({ text, x, y, width: 122, height: 21 })
  const width = 1332, height = 668
  assert.equal(weixinMainHeader([line('样 例 A I 讨 论 ② (350)', 476, 73)], width, height, target), 'exact')
  assert.equal(weixinMainHeader([line('样 例 A | 讨 论 @ (350)', 476, 73)], width, height, target), 'candidate')
  assert.equal(weixinMainHeader([line('样例AI讨论③ (350)', 476, 73)], width, height, target), undefined)
  assert.equal(weixinMainHeader([line('样例AI讨论② (350)', 476, 123)], width, height, target), undefined)
  const entry = line('查找聊天内容', 918, 465)
  assert.equal(weixinHistoryEntry([line('群聊名称', 919, 338), entry], width, height), entry)
  assert.equal(weixinHistoryEntry([entry], width, height), undefined)
  assert.equal(weixinHistoryEntry([line('群聊名称', 919, 338), entry, line('查找聊天内容', 929, 503)], width, height), undefined)
})

test('manual and automatic WeChat callers use the open conversation before global search', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const wechat = { ...scope, platform: 'wechat' }
  const win = { id: 'w-1', pid: 2, title: '微信', app_name: 'Weixin' }
  desktop.windows = async () => [win]
  desktop.snapshot = async () => assert.fail('the previously opened conversation does not need to be searched')
  const result = { rows: [item('history')], issues: [] }
  desktop.openWeixinHistory = async (current, wanted) => {
    assert.equal(current, win)
    assert.equal(wanted, wechat)
    return result
  }
  assert.deepEqual(await desktop.find(wechat), [{ name: wechat.chat, kind: 'group' }])
  assert.equal(await desktop.read(wechat, false, false), result)
})

test('WeChat history popup requires a unique named group and scoped history controls', () => {
  const line = (text, x = 32, y = 50) => ({ text, x, y, width: 85, height: 20 })
  const toolbar = [line('搜索聊天记录', 20, 120)]
  assert.equal(weixinHistoryHeader([line('当前聊天：虚构测试群'), ...toolbar], 862, 1091, scope.chat), true)
  assert.equal(weixinHistoryHeader([line('别的群'), ...toolbar], 862, 1091, scope.chat), false)
  assert.equal(weixinHistoryHeader([line(scope.chat, 68, 315), ...toolbar], 862, 1091, scope.chat), false)
  assert.equal(weixinHistoryHeader([line(scope.chat), line('全部聊天', 160), ...toolbar], 862, 1091, scope.chat), false)
  const win = { app_name: 'Weixin', title: `"🌟🎈${scope.chat}"的聊天记录(18)` }
  assert.equal(weixinHistoryTitle(win, scope.chat), true)
  assert.equal(weixinHistoryTitle({ ...win, title: win.title.replace(scope.chat, `其他${scope.chat}`) }, scope.chat), false)
  assert.equal(weixinHistoryTitle({ ...win, app_name: 'QQ' }, scope.chat), false)
})

test('WeChat find and candidate read reuse a visually verified generic history window', async () => {
  const wechat = { ...scope, platform: 'wechat' }
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const make = (id, title) => ({ id, pid: 17, process_instance: 'sample', title, app_name: 'Weixin', bounds: { x: 0, y: 0, width: 860, height: 900 } })
  const target = make('w-1', '查找聊天内容')
  const other = make('w-2', '聊天记录')
  desktop.windows = async () => [make('w-3', '微信'), target, other]
  desktop.readVisualWindow = async win => ({ width: 860, height: 900, rows: [
    { text: win === target ? `当前聊天：${wechat.chat}` : '当前聊天：其他群', x: 32, y: 40, width: 100, height: 14 },
    { text: '搜索聊天记录', x: 50, y: 90, width: 100, height: 14 },
  ] })
  desktop.snapshot = async () => { throw new Error('Only the Qt frame is exposed') }
  desktop.weixinSearch = async () => assert.fail('The verified history window must be reused')
  assert.deepEqual(await desktop.find(wechat), [{ name: wechat.chat, kind: wechat.kind }])
  assert.deepEqual((await desktop.read(wechat, true)).rows, [])
  assert.equal(desktop.active, target)
})

test('WeChat manual find falls back to a verified visual search when UIA has no edit', async () => {
  const wechat = { ...scope, platform: 'wechat' }
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const win = { id: 'w-1', pid: 1, title: '微信', app_name: 'Weixin' }
  desktop.windows = async () => [win]
  desktop.snapshot = async () => ({ tree: { role: 'window' } })
  desktop.weixinSearch = async wanted => {
    assert.deepEqual(wanted, wechat)
    desktop.visualWeixin = { id: win.id, pid: win.pid, chat: wanted.chat, selected: true }
  }
  desktop.viewport = async (selected, wanted, visual) => {
    assert.equal(selected, win)
    assert.equal(wanted, wechat)
    assert.equal(visual, true)
    return { rows: [item('from-history')], issues: [] }
  }
  assert.deepEqual(await desktop.find(wechat), [{ name: wechat.chat, kind: wechat.kind }])
  assert.equal((await desktop.read(wechat, true)).rows[0].id, 'from-history')
})

test('WeChat calendar switches once to the preceding month and requires exact month readback', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const menu = { handle: 1, x: 0, y: 0, width: 350, height: 340 }
  const line = text => ({ text, x: 15, y: 30, width: 90, height: 25 })
  const initial = [line('2026年'), line('12月'), line('‹')]
  const november = [line('2026年11月')]
  const target = 2026 * 12 + 10
  let reads = 0
  const presses = []
  const click = async (owner, button) => { assert.equal(owner, menu); presses.push(button.text) }
  const selected = await desktop.selectWeixinCalendarMonth(menu, async () => menu,
    async () => reads++ ? november : initial, click, target, Date.now() + 1000)
  assert.equal(selected.options, november)
  assert.deepEqual(presses, ['‹'])
  await assert.rejects(desktop.selectWeixinCalendarMonth(menu, async () => menu,
    async () => initial, click, target, Date.now() + 1000), { code: 'CLIENT_CALENDAR_UNAVAILABLE', message: /没有得到预期回显/ })
  assert.deepEqual(presses, ['‹', '‹'])
  assert.equal(weixinCalendarMonth([...initial, ...november], 1020), undefined)
})

test('WeChat locates grey November cells even when OCR skips their numbers and most weekday labels', () => {
  const menu = { width: 492, height: 657, month: { x: 402, y: 134 } }
  const lines = [2, 6, 7, 8, 9, 10, 12, 16, 18, 19, 20, 21, 23, 24, 25, 30].map(day => {
    const slot = day + 5
    return { text: String(day), x: 305 + slot % 7 * 144 - 30, y: 695 + Math.floor(slot / 7) * 144, width: 60, height: 50 }
  })
  const grid = weixinCalendarGrid(lines, menu, 2026, 11)
  assert.ok(grid)
  assert.equal(grid(1).x + grid(1).width / 2, 1169)
  assert.equal(grid(4).x + grid(4).width / 2, 593)
  assert.equal(grid(5).y, 839)
  assert.equal(weixinCalendarGrid(lines, { ...menu, month: undefined }, 2026, 11), undefined)
})

test('WeChat scroll overlap requires same sender, time and displacement even with one OCR character off', () => {
  const exact = item('exact', '2026-11-02T20:54:00', '此处核对到相同正文')
  const previous = [item('start', '2026-11-02T08:27:00'), exact, item('short', exact.at, '这是可核对的备注')]
  const next = [exact, item('short', exact.at, '这是可核对的注'), item('end', '2026-11-02T21:08:00')]
  assert.equal(weixinAdjacentOverlap(previous, [296, 534, 633], next, [459, 558, 1002], 'down'), 2)
  assert.equal(weixinAdjacentOverlap(previous, [296, 534, 633], next, [459, 598, 1002], 'down'), 0)
  assert.equal(weixinAdjacentOverlap(previous, [296, 534, 633], [exact, { ...next[1], sender: '另一人' }, next[2]], [459, 558, 1002], 'down'), 0)
})

test('WeChat article card probe sees the card background without mistaking a plain message for a card', { skip: process.platform !== 'win32' }, () => {
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference='Stop'
    $tokens=$null; $errors=$null
    $ast=[System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path desktop/chat-weixin-search.ps1).Path,[ref]$tokens,[ref]$errors)
    if ($errors) { throw $errors[0].Message }
    $finder=$ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Find-HistoryCards'},$true)
    . ([scriptblock]::Create($finder.Extent.Text))
    Add-Type -AssemblyName System.Drawing
    $image=[Drawing.Bitmap]::new(844,1082)
    $canvas=[Drawing.Graphics]::FromImage($image)
    $card=[Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(235,235,235))
    try {
      $canvas.Clear([Drawing.Color]::FromArgb(247,247,247))
      $canvas.FillRectangle($card,107,321,370,201)
      $rows=@(@{id='article';x=124;y=342;bottom=549},@{id='plain';x=107;y=595;bottom=676})
      $found=@(Find-HistoryCards $image $rows @{Left=100;Top=150})
      if ($found.Count -ne 1 -or $found[0].id -ne 'article' -or $found[0].x -ne 238 -or $found[0].y -ne 496) {
        throw 'Expected the single article card on the synthetic frame.'
      }
    } finally { $card.Dispose(); $canvas.Dispose(); $image.Dispose() }
  `], { windowsHide: true, timeout: 15_000 })
})

test('an inaccessible desktop stops before retrying or acting on a chat', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  desktop.windows = async () => []
  let attempts = 0
  desktop.call = async ([command]) => { assert.equal(command, 'snapshot'); attempts++; throw new Error('Desktop unavailable') }
  await assert.rejects(desktop.scan(scope, false, undefined, async () => false), { code: 'CLIENT_DESKTOP' })
  assert.equal(attempts, 1)
})

test('scrolling a verified history window can fall back after a rejected accessibility scroll', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const a = [item('a'), item('b'), item('c')]
  const b = [item('b'), item('c'), item('d')]
  let moved = false
  let calls = 0
  desktop.scanPage = async () => ({ rows: moved ? b : a, scroll: 'ref', wheel: { x: 0, y: 0, width: 800, height: 700 } })
  desktop.call = async () => { calls++; throw Object.assign(new Error('Unsupported'), { code: 'ACTION_FAILED' }) }
  desktop.wheelHistory = async () => { moved = true }
  assert.deepEqual((await desktop.nextPage({ win: {}, previous: a }, scope, 'up')).rows, b)
  assert.equal(calls, 1)
})

test('a settling page is sampled before moving the wheel again', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const initial = [item('first'), item('second'), item('third')]
  const settled = [initial[1], initial[2], item('new')]
  const reads = [initial, [item('initially incomplete')], settled]
  desktop.scanPage = async () => ({ rows: reads.shift(), wheel: { x: 0, y: 0, width: 800, height: 700 } })
  let moves = 0
  desktop.wheelHistory = async () => { moves++ }
  const state = { win: {}, previous: initial }
  assert.deepEqual((await desktop.nextPage(state, scope, 'up')).rows, settled)
  assert.equal(moves, 1)
  assert.equal(state.scrollMethod, 'wheel')
})

test('QQ recovers a skipped boundary with one checked rollback and a smaller wheel step', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const initial = ['a', 'b', 'c'].map(id => item(id))
  const skipped = ['d', 'e', 'f'].map(id => item(id))
  const bridge = [...initial.slice(1), skipped[0]]
  let rows = initial
  const movements = []
  desktop.scanPage = async () => ({ rows, wheel: { x: 0, y: 0, width: 800, height: 700 } })
  desktop.wheelHistory = async (_win, _area, dir, distance = 120) => {
    movements.push([dir, distance])
    rows = distance === 60 ? bridge : dir === 'up' ? initial : skipped
  }
  const cursor = { win: {}, previous: initial }
  assert.deepEqual((await desktop.nextPage(cursor, scope, 'down')).rows, bridge)
  assert.deepEqual(movements, [['down', 120], ['up', 120], ['down', 60]])
  assert.equal(cursor.fineWheel, true)
})

test('opens only the visible QQ tray icon and does not treat a login window as chat', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const bounds = { x: 50, y: 100, width: 20, height: 20 }
  let opened = false
  desktop.windows = async () => opened ? [{ id: 'login', pid: 100, title: 'QQ', app_name: 'QQ' }] : []
  desktop.call = async args => {
    if (args.includes('taskbar')) return { complete: true, tree: { children: [
      { role: 'button', name: '显示隐藏的图标', bounds },
      { role: 'button', name: 'QQ', ref_id: 'pinned', bounds: { ...bounds, x: 15 } },
      { role: 'button', name: ' QQ: 虚构用户', ref_id: 'tray', bounds: { ...bounds, x: 90 } },
      { role: 'button', name: 'QQ音乐', ref_id: 'music', bounds: { ...bounds, x: 110 } },
    ] } }
    if (args[0] === 'click') {
      assert.equal(args[1], 'tray')
      opened = true
      return
    }
    if (args[0] === 'snapshot') return { tree: { children: [{ role: 'button', name: '登录' }] } }
    assert.fail(args.join(' '))
  }
  await assert.rejects(desktop.read(scope, false), { code: 'CLIENT_LOGIN' })
  assert.equal(opened, true)
})

test('QQ result sections classify options and exclude matching text in historical results', () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const entry = (ref_id, name) => ({ role: 'option', ref_id, name, children: [
    { role: 'group', children: [{ role: 'statictext', name: scope.chat }] },
  ] })
  const tree = { children: [
    { role: 'statictext', name: '联系人' }, { role: 'group', children: [entry('private')] },
    { role: 'statictext', name: '群聊' }, { role: 'group', children: [entry('group', scope.chat + ' (137)')] },
    { role: 'statictext', name: '聊天记录' }, { role: 'group', children: [entry('history')] },
  ] }
  assert.deepEqual(desktop.candidateNodes(tree, scope.chat).map(row => [row.node.ref_id, row.kind]), [
    ['private', 'private'], ['group', 'group'],
  ])
})

test('QQ identifies a history dialog when the conversation dialog has the same title', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const windows = ['chat', 'history'].map(id => ({ id, pid: 100, title: scope.chat, app_name: 'QQ' }))
  desktop.windows = async () => windows
  desktop.snapshot = async window => ({ tree: { role: 'dialog', name: scope.chat,
    children: window.id === 'history' ? ['全部', '搜索', '文件'].map(name => ({ name })) : [] },
  })
  assert.equal((await desktop.chooseWindow('qq', scope.chat)).id, 'history')
})

test('QQ automatic reading resets the active date filter only inside the verified history panel', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const win = { id: 'w-1', pid: 10, title: scope.chat, bounds: { x: 0, y: 0, width: 1200, height: 800 } }
  desktop.windows = async () => [win]
  const node = name => ({ name, bounds: { x: 990, y: 200, width: 44, height: 24 }, available_actions: ['Click'] })
  let reset = false
  let opened = false
  desktop.snapshot = async () => ({ tree: { name: scope.chat, role: 'dialog', children: [
    ...['全部', '搜索', '文件', reset ? '筛选' : '已筛选'].map(node),
    ...(opened && !reset ? ['筛选条件', '发送日期', '重置'].map(node) : []),
  ] } })
  desktop.clickClientPoint = async () => { if (opened) reset = true; opened = true }
  await desktop.clearQqDateFilter(win, scope.chat)
  assert.equal(reset, true)
  await assert.rejects(desktop.clearQqDateFilter(win, '同名以外的群'), { code: 'CLIENT_DATE' })
})

test('page stitching removes a unique overlap and preserves actual identical messages', () => {
  const repeat = item('repeat', undefined, '相同内容')
  const separator = item('separator')
  const extra = item('extra')
  const merged = mergeChatPage([item('start'), repeat, separator], [repeat, separator, repeat, extra])
  assert.equal(merged.state, 'overlap')
  assert.deepEqual(merged.rows, [repeat, extra])
  assert.deepEqual(mergeChatPage([repeat, separator], [extra, repeat, separator, item('end')]).rows.map(row => row.id), ['extra', 'end'])
  assert.equal(mergeChatPage([repeat, repeat], [repeat, extra]).state, 'uncertain')
  assert.deepEqual(coverageFor(scope, [extra], false).map(row => row.state), ['unknown', 'partial', 'unknown'])
  assert.deepEqual(coverageFor(scope, [extra], false, { spans: [{ lower: '2026-12-23', upper: '2026-12-27' }] })
    .map(row => row.state), ['empty', 'verified', 'empty'])
  assert.deepEqual(coverageFor(scope, [extra], false, { emptyDays: new Set([scope.start, extra.at.slice(0, 10)]) })
    .map(row => row.state), ['empty', 'partial', 'unknown'])
})

test('overlap tolerates line wrapping but does not treat unnamed media as sufficient anchors', () => {
  const a = item('a', undefined, '分页接续样例')
  const b = item('b', undefined, '第二条文字')
  const changed = { ...a, text: '分页\n接续样例' }
  const result = mergeChatPage([item('earlier'), a, b], [changed, b, item('later')])
  assert.equal(result.state, 'overlap')
  assert.deepEqual(result.rows.map(row => row.id), ['later'])
  const image = { ...item('image', '2026-12-25T09:01:00', '[图片]'), kind: 'image' }
  const voice = { ...item('voice', '2026-12-25T09:02:00', '[语音]'), kind: 'voice' }
  assert.equal(mergeChatPage([a, image, voice], [image, voice, b]).state, 'uncertain')
  assert.equal(chronologicalDays(['2026-12-24', '2026-12-26', '2026-12-25']), false)
})

test('QQ aligns unique bodies across compact rows and rejects conflicting times or repeated bodies', () => {
  const content = ['先看这一行', '可核对正文甲', '可核对正文乙', '可核对正文丙', '最后一行']
  const rows = content.map((text, index) => item(String(index), `2026-12-25T09:0${index}:00`, text))
  const before = rows.slice(0, 4)
  const after = rows.slice(1).map((row, i) => i < 2 ? { ...row, at: '2026-12-25', sender: '发送人待确认' } : row)
  assert.equal(mergeChatPage(before, after, 'wechat').state, 'uncertain')
  assert.deepEqual(mergeChatPage(before, after, 'qq').rows, [rows[4]])
  assert.equal(mergeChatPage(before, [after[0], after[1], { ...after[2], at: '2026-12-25T10:03:00' }, after[3]], 'qq').state, 'uncertain')
  assert.equal(mergeChatPage(before, [after[0], after[0], ...after.slice(1)], 'qq').state, 'uncertain')
})

test('empty-day decisions preserve observed activity, conflicting evidence and unseen edges', () => {
  const evidence = { emptyDays: new Set([scope.start]), activityDays: new Set([scope.start, scope.end]) }
  assert.deepEqual(coverageFor(scope, [], false, evidence).map(day => [day.state, day.evidence]),
    [['observed', 'conflict'], ['unknown', undefined], ['observed', undefined]])
  assert.equal(coverageFor(scope, [item('actual', scope.start + 'T09:00:00')], false, evidence)[0].state, 'partial')
  assert.deepEqual(coverageFor(scope, [], false, { clientEmptyDays: new Set([scope.start]) })[0],
    { at: scope.start, count: 0, state: 'empty', evidence: 'client-empty' })
  const systemOnlyDays = new Set([scope.start])
  assert.deepEqual(coverageFor(scope, [], false, { systemOnlyDays })[0],
    { at: scope.start, count: 0, state: 'empty', evidence: 'system-only' })
  assert.equal(coverageFor(scope, [item('actual', scope.start + 'T09:00:00')], false, { systemOnlyDays })[0].evidence, 'conflict')
  assert.equal(coverageFor(scope, [item('actual')], true)[1].evidence, 'conflict')
  const counted = item('counted')
  const day = counted.at.slice(0, 10)
  assert.equal(coverageFor(scope, [counted], false, { clientCountDays: new Map([[day, 1]]) })[1].evidence, 'client-count')
  assert.equal(coverageFor(scope, [counted], false, { clientCountDays: new Map([[day, 2]]) })[1].state, 'partial')
  assert.equal(coverageFor(scope, [counted], false, { clientCountDays: new Map([[day, 1]]), omittedDays: new Set([day]) })[1].state, 'partial')
})

test('continuous dates prove internal empty days but preserve unread edges and gaps', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const date = offset => `2026-12-${offset}T01:00:00`
  const before = item('before', date(23))
  const later = item('later', date(25))
  const after = item('after', date(27))
  const oldPage = [before, later]
  desktop.read = async () => {
    desktop.active = { id: 'mock', pid: 100, title: '测试窗口' }
    return { rows: [later], issues: [] }
  }
  desktop.scanPage = async () => ({ rows: oldPage, clean: true })
  desktop.nextPage = async () => ({ rows: [item('other', date(25)), after], clean: true })
  const rows = []
  const { state } = await desktop.scan({ ...scope, platform: 'wechat' }, false, undefined, async page => { rows.push(...page); return true })
  assert.equal(state.verified, false)
  assert.deepEqual(coverageFor(scope, rows, state.verified, state).map(day => day.state), ['empty', 'partial', 'empty'])
  assert.deepEqual(coverageFor(scope, rows, false, { ...state, omittedDays: new Set([scope.end]) })
    .map(day => day.state), ['empty', 'partial', 'unknown'])
})

test('a date-filtered WeChat history reads missing dates without looping over the selected date', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const win = { id: 'w-1', pid: 1, app_name: 'Weixin', title: `"🌟${scope.chat}"的聊天记录(18)` }
  const first = item('first', scope.start + 'T07:12:00')
  desktop.read = async () => { desktop.active = win; return { rows: [first], issues: [] } }
  desktop.windows = async () => [win]
  desktop.snapshot = async () => ({ tree: {} })
  desktop.scanPage = async () => ({ rows: [first], clean: false, dateFilter: true })
  desktop.nextPage = async () => assert.fail('single-date results must not be used for cross-date scrolling')
  const requested = []
  desktop.weixinPickCalendarDay = async (_win, _scope, date) => {
    requested.push(date)
    return date === scope.end ? { rows: [], systemOnly: true } : { rows: [item(date, date + 'T14:23:00')], empty: false }
  }
  const rows = []
  const { state } = await desktop.scan({ ...scope, platform: 'wechat' }, false, undefined, async page => { rows.push(...page); return true })
  assert.deepEqual(requested, ['2026-12-24', '2026-12-25', '2026-12-26'])
  assert.deepEqual(coverageFor(scope, rows, state.verified, state).map(day => day.state), ['partial', 'partial', 'empty'])
  assert.equal(coverageFor(scope, rows, false, state).at(-1).evidence, 'system-only')
})

test('read mode retains a temporary page until the same project clears it', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'xunyan-chat-read-'))
  const imports = new ChatImports(folder, '.')
  const original = ChatDesktop.prototype.scan
  const agentId = 'agent-project'
  const read = item('read', scope.start + 'T12:00:00')
  const media = { ...item('image', scope.start + 'T12:02:00'), kind: 'image' }
  imports.autoMedia = async () => assert.fail('local-read mode must not retrieve media')
  ChatDesktop.prototype.scan = async (wanted, candidate, _cursor, onPage) => {
    assert.deepEqual(wanted, scope)
    assert.equal(candidate, false)
    const state = { verified: false, issues: [], pages: 1 }
    await onPage([read, media], state)
    return { state, paused: false }
  }
  try {
    await imports.initialize()
    await imports.autoStart(agentId, scope, false)
    for (let i = 0; i < 40 && imports.busy; i++) await setTimeout(10)
    assert.equal(imports.autoStatus(agentId)?.phase, 'incomplete')
    assert.deepEqual(imports.preview(agentId).messages.map(row => row.id), [read.id, media.id])
    assert.equal((await readdir(join(folder, 'chat-staging'))).length, 1)
    await imports.clear(agentId)
    assert.deepEqual(await readdir(join(folder, 'chat-staging')), [])
  } finally {
    ChatDesktop.prototype.scan = original
    await imports.close()
    await rm(folder, { recursive: true, force: true })
  }
})

test('WeChat counts only connected pages with the same echoed date and expected total', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(id => item(id))
  const date = a.at.slice(0, 10)
  const wechat = { ...scope, platform: 'wechat' }
  desktop.nextPage = async (_cursor, _scope, direction, expectedDate) => {
    assert.equal(direction, 'down')
    assert.equal(expectedDate, date)
    return { resultCountSafe: true, dayResult: { total: 4 }, rows: [b, c, d] }
  }
  assert.deepEqual(await desktop.collectWeixinResult({}, wechat, date, [a, b, c], 4, Date.now() + 1000),
    { rows: [a, b, c, d], total: 4 })
  assert.deepEqual(await desktop.collectWeixinResult({}, wechat, date, [a, b, c], 5, Date.now() + 1000),
    { rows: [a, b, c] })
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

test('scanning the other date boundary can cross already-counted pages once', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const mid = item('middle')
  const end = item('last', '2026-12-26T09:00:00')
  const before = item('before', '2026-12-23T09:00:00')
  const after = item('after', '2026-12-27T09:00:00')
  const initial = [mid, end]
  desktop.read = async () => {
    desktop.active = { id: 'mock', pid: 2, title: '测试窗口' }
    return { rows: initial, issues: [] }
  }
  desktop.scanPage = async () => ({ rows: initial, clean: true })
  const steps = [['up', [before, mid, end]], ['down', initial], ['down', [mid, end, after]]]
  desktop.nextPage = async (_state, _scope, direction) => {
    const [expected, rows] = steps.shift()
    assert.equal(direction, expected)
    return { rows, clean: true }
  }
  const seen = []
  const { state } = await desktop.scan(scope, false, undefined, async rows => { seen.push(...rows); return true })
  assert.equal(state.verified, true)
  assert.deepEqual(seen.map(row => row.id), ['middle', 'last'])
  assert.deepEqual(coverageFor(scope, seen, false, state).map(day => day.state), ['empty', 'verified', 'verified'])
  assert.equal(steps.length, 0)
})

test('QQ keeps scanning past two pages of one date while overlap is verifiable', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(id => item(id))
  desktop.read = async () => {
    desktop.active = { id: 'mock', pid: 100, title: '测试窗口' }
    return { rows: [a, b, c], issues: [] }
  }
  desktop.scanPage = async () => ({ rows: [a, b, c], clean: true })
  const remaining = [[b, c, d], [c, d, e], [item('before', '2026-12-23T01:00:00'), a, b, c, d, e, item('after', '2026-12-27T01:00:00')]]
  desktop.nextPage = async () => ({ rows: remaining.shift(), clean: true })
  const seen = []
  const { state } = await desktop.scan(scope, false, undefined, async rows => { seen.push(...rows); return true })
  assert.equal(state.pages, 4)
  assert.equal(state.verified, true)
  assert.deepEqual(seen.map(row => row.id), ['a', 'b', 'c', 'd', 'e'])
})

test('a complete auto batch handles images in its protected directory and clears it after success', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xunyan-chat-auto-'))
  const chats = new ChatImports(root, process.cwd())
  const scan = ChatDesktop.prototype.scan
  const supplement = ChatDesktop.prototype.supplement
  try {
    await chats.initialize()
    ChatDesktop.prototype.scan = async function (_scope, _candidate, _cursor, page) {
      const state = { pages: 1, verified: true, emptyDays: new Set([scope.start, scope.end]),
        clientCountDays: new Map([['2026-12-25', 2]]), issues: ['图片需补齐。'] }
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
      assert.deepEqual(issues, [])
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

test('an incomplete batch keeps its preview, and a limited complete batch reruns only Codex', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xunyan-chat-resume-'))
  const chats = new ChatImports(root, '.')
  const scan = ChatDesktop.prototype.scan
  const project = 'project'
  const day = '2026-12-25'
  const entry = item('entry')
  let scans = 0
  let submitted = 0
  const settle = async () => {
    for (let i = 0; chats.busy && i < 100; i++) await setTimeout(10)
    return chats.autoStatus(project)
  }
  try {
    await chats.initialize()
    ChatDesktop.prototype.scan = async (_scope, _candidate, _cursor, page) => {
      scans++
      const state = { pages: 1, verified: true, emptyDays: new Set([scope.start, scope.end]),
        clientCountDays: new Map([[day, 1]]), issues: [] }
      await page([scans === 1 ? { ...entry, text: '', issue: unreadWeixinBody } : entry], state, scans > 1)
      return { state, paused: false }
    }
    await chats.autoStart(project, scope, false, async batches => {
      for await (const rows of batches) assert.deepEqual(rows.map(row => row.id), [entry.id])
      if (++submitted === 1) throw new AppError('CODEX_LIMIT', 'usage limit')
      return { saved: true, updated: false }
    })
    assert.equal((await settle()).phase, 'incomplete')
    assert.equal(chats.autoStatus(project).coverage[1].state, 'partial')
    assert.equal(chats.preview(project).messages.length, 1)
    assert.equal(submitted, 0)
    await assert.rejects(chats.autoStart(project, scope, false), { code: 'BUSY' })
    chats.resume(project)
    assert.equal((await settle()).phase, 'limited')
    assert.equal(chats.preview(project).messages[0].id, entry.id)
    await assert.rejects(chats.begin(project, scope), { code: 'BUSY' })
    chats.resume(project)
    assert.equal((await settle()).phase, 'done')
    assert.equal(submitted, 2)
    assert.equal(scans, 2)
    assert.equal(chats.preview(project), null)
  } finally {
    ChatDesktop.prototype.scan = scan
    await chats.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('chat automation reads card articles and multiple URLs once, and stops when a link has no readable body', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xunyan-chat-articles-'))
  const chats = new ChatImports(root, '.')
  const originalScan = ChatDesktop.prototype.scan
  const originalCard = ChatDesktop.prototype.weixinShare
  const one = 'https://article.example/one'
  const two = 'https://article.example/two'
  const reads = []
  let accessRestored = false
  const scopeWithCards = { ...scope, platform: 'wechat' }
  try {
    await chats.initialize()
    chats.readLink = async url => {
      reads.push(url)
      if (url.endsWith('/unreadable') && !accessRestored) throw new AppError('LINK', '需要登录。')
      return `从原文取得的内容 ${url}`
    }
    let cardUrl = one
    ChatDesktop.prototype.weixinShare = row => row.id === 'card' ? { url: cardUrl } : undefined
    ChatDesktop.prototype.scan = async (_scope, _candidate, _cursor, page, _deadline, links) => {
      assert.equal(links, true)
      const state = { pages: 1, verified: true, emptyDays: new Set([scope.start, scope.end]),
        clientCountDays: new Map([['2026-12-25', 2]]), issues: [] }
      await page([item('card', undefined, '卡片标题'), { ...item('links', undefined, `补充资料：${one}、${two}`), kind: 'share' }], state)
      return { state, paused: false }
    }
    const settle = async () => {
      for (let n = 0; chats.busy && n < 100; n++) await setTimeout(10)
      return chats.autoStatus('project')
    }
    await chats.autoStart('project', scopeWithCards, false, async batches => {
      const inputs = []
      for await (const batch of batches) inputs.push(...batch)
      assert.deepEqual(inputs.filter(row => row.text.startsWith('分享原文')).map(row => row.url), [one, two])
      assert.ok(inputs.some(row => row.text.includes('从原文取得的内容')))
      assert.ok(inputs.some(row => row.text.includes('补充资料')))
      return { saved: true, updated: false }
    })
    assert.deepEqual((await settle()).links, { found: 2, read: 2 })
    assert.deepEqual(reads, [one, two])
    cardUrl = 'https://article.example/unreadable'
    await chats.autoStart('project', scopeWithCards, false, async () => assert.fail('A card headline is not an article'))
    const incomplete = await settle()
    assert.equal(incomplete.phase, 'incomplete')
    assert.equal(incomplete.error.code, 'ARTICLE_CONTENT')
    assert.deepEqual(incomplete.links, { found: 2, read: 1 })
    assert.match(chats.preview('project').messages[0].issue, /需要登录/)
    accessRestored = true
    const repaired = await chats.retry('project', undefined, 'card')
    assert.deepEqual(repaired.links, { found: 2, read: 2 })
    assert.equal(repaired.error, undefined)
    assert.match(chats.preview('project', true).messages[0].text, /从原文取得的内容/)
  } finally {
    ChatDesktop.prototype.scan = originalScan
    ChatDesktop.prototype.weixinShare = originalCard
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
  let readbacks = 0
  desktop.snapshot = async () => {
    const ready = converted && ++readbacks >= 2
    const voiceRow = { role: 'group', children: [
      { role: 'statictext', name: '样例用户' }, { role: 'statictext', name: '09:00:00' },
      ...ready ? [{ role: 'text', name: '转文字结果', value: '第二天提交样品' }] : [
        { role: 'button', name: '语音消息', ref_id: 'voice' },
        { role: 'button', name: '转文字', ref_id: 'convert' },
      ],
    ] }
    return { complete: true, tree: { role: 'dialog', children: duplicate ? [voiceRow, structuredClone(voiceRow)] : [voiceRow] } }
  }
  desktop.call = async args => { assert.deepEqual(args, ['click', 'convert']); converted = true }
  const row = { ...item('voice'), kind: 'voice', text: '[语音]' }
  assert.deepEqual(await desktop.supplement(scope, row), { text: '第二天提交样品', label: '客户端转写' })
  duplicate = true
  converted = false
  await assert.rejects(desktop.supplement(scope, row), /唯一定位/)
})

test('WeChat group voice locates its history row and uses the highlighted incoming voice among identical durations', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'xunyan-group-voice-'))
  const desktop = new ChatDesktop(folder, new AbortController().signal)
  const wanted = { ...scope, platform: 'wechat' }
  const history = { id: 'w-1', pid: 7, process_instance: 'a', title: `"${wanted.chat}"的聊天记录`, app_name: 'Weixin' }
  const main = { ...history, id: 'w-2', title: '微信' }
  const line = (text, x, y, width = 140) => ({ text, x, y, width, height: 17 })
  const voice = (x, y, duration, highlighted = false) => ({ x, y, width: 218, height: 54, duration, highlighted,
    outgoing: false, screenX: x + 109, screenY: y + 27, frameX: 0, frameY: 0 })
  const row = { ...item('group', '2026-12-25T11:04:00', '[语音 25秒]'), kind: 'voice', duration: 25 }
  const events = []
  let highlight = true
  desktop.active = history
  desktop.windows = async () => [history, main]
  desktop.readVisualWindow = async win => win.id === history.id ? { width: 844, height: 900, rows: [
    line(row.sender, 99, 241), line('2026年12月25日 11:04', 623, 243),
    line(row.sender, 99, 365), line('2026年12月25日 11:04', 623, 366),
  ] } : { width: 1024, height: 780, rows: [line(wanted.chat, 350, 50)] }
  desktop.withVoiceBubbles = async (_win, _image, isHistory, readResult, consume) => consume(isHistory ?
    [voice(100, 271, 35), voice(100, 395, 25)] :
    [voice(376, 285, 25), { ...voice(376, 428, 25, highlight && !readResult), result: readResult ? 'transcript.png' : undefined }])
  desktop.locateWeixinVoice = async (win, source, spot) => {
    assert.equal(win.id, history.id)
    assert.equal(source.y, 395)
    assert.equal(spot.top, 383)
    events.push('定位到聊天位置')
  }
  desktop.clickVoiceMenu = async (win, source, names) => {
    assert.equal(win.id, main.id)
    assert.equal(source.y, 428)
    assert.ok(names.test('语音转文字'))
    events.push('语音转文字')
    return '语音转文字'
  }
  desktop.readWeixinVoiceResult = async file => {
    assert.equal(file, 'transcript.png')
    return '虚构群聊转写'
  }
  try {
    assert.deepEqual(await desktop.supplement(wanted, row), { text: '虚构群聊转写', label: '微信转写' })
    assert.deepEqual(events, ['定位到聊天位置', '语音转文字'])
    highlight = false
    desktop.active = undefined
    await assert.rejects(desktop.supplement(wanted, row), /无法唯一核实刚定位/)
    assert.equal(events.filter(event => event === '语音转文字').length, 1)
    const locate = line('定 位 到 聊 天 位 置', 20, 34)
    assert.equal(weixinLocateLink([locate], 400, 150), locate)
    assert.equal(weixinLocateLink([locate, { ...locate, y: 81 }], 400, 150), undefined)
  } finally { await rm(folder, { recursive: true, force: true }) }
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

test('file download accepts a delayed owned save dialog and verifies the name and destination', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xunyan-file-dialog-'))
  try {
    const desktop = new ChatDesktop(root, new AbortController().signal)
    const win = { id: 'chat', pid: 99, title: scope.chat, app_name: 'QQ' }
    const dialog = { ...win, id: 'save', title: '保存文件' }
    desktop.active = win
    let clicks = 0, waited = 0, target = ''
    desktop.windows = async () => clicks && ++waited >= 3 ? [win, dialog] : [win]
    desktop.snapshot = async window => ({ complete: true, tree: { role: 'dialog', children: window.id === win.id ? [{ role: 'group', children: [
      { role: 'statictext', name: '样例用户' }, { role: 'statictext', name: '09:00:00' },
      { role: 'button', name: '下载文件', ref_id: 'download' },
    ] }] : [{ role: 'edit', name: '文件名', value: target || '上传的样品.pdf', ref_id: 'name' },
      { role: 'button', name: '保存', ref_id: 'save' }] } })
    desktop.call = async (args, input) => {
      if (args[0] === 'snapshot') throw new Error('No context menu')
      if (args[0] === 'right-click') return
      if (args[1] === 'download') { assert.equal(args[0], 'click'); clicks++ }
      else if (args[1] === 'name') target = input
      else if (args[1] === 'save') await writeFile(target, '虚构文件内容')
      else assert.fail(args.join(' '))
    }
    const result = await desktop.supplement(scope, { ...item('attachment'), kind: 'file', text: '[文件]' })
    assert.match(result.file, /[\\/]files[\\/][a-f\d-]+\.pdf$/)
    assert.equal(result.label, '上传的样品.pdf')
    assert.equal(clicks, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const originalAction of ['另存为', '下载原图']) test(`an unnamed viewer completes ${originalAction} with the client-provided extension`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'xunyan-original-image-'))
  try {
    const desktop = new ChatDesktop(root, new AbortController().signal)
    const win = { id: 'chat', pid: 12, title: scope.chat, app_name: 'QQ', process_instance: 'test' }
    const viewer = { ...win, id: 'viewer', title: '' }
    const dialog = { ...win, id: 'save', title: '保存图片' }
    let phase = 0, target = ''
    desktop.active = win
    desktop.windows = async () => phase >= 3 ? [win, viewer, dialog] : phase ? [win, viewer] : [win]
    const preview = { role: 'image', name: '图片', ref_id: 'open', bounds: { x: 90, y: 100, width: 160, height: 120 } }
    desktop.snapshot = async window => ({ complete: true, tree: { role: 'dialog', children: window.id === 'chat' ? [{ role: 'group', children: [
      { role: 'statictext', name: '样例用户' }, { role: 'statictext', name: '09:00:00' }, preview,
    ] }] : window.id === 'viewer' ? [preview, ...(phase === 1 ? [{ role: 'button', name: '查看原图', ref_id: 'load-original' }]
      : [{ role: 'text', name: '已显示原图' }, { role: 'button', name: originalAction, ref_id: 'open-save' }])]
      : [{ role: 'edit', name: '文件名', value: target || '原图.png', ref_id: 'file-name' }, { role: 'button', name: '保存', ref_id: 'save' }] } })
    desktop.call = async (args, input) => {
      if (args[1] === 'open') phase = 1
      else if (args[1] === 'load-original') phase = 2
      else if (args[1] === 'open-save') phase = 3
      else if (args[1] === 'file-name') target = input
      else if (args[1] === 'save') await writeFile(target, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQZkAAAAASUVORK5CYII=', 'base64'))
      else assert.fail(args.join(' '))
    }
    const image = await desktop.supplement(scope, { ...item('image'), kind: 'image', text: '[图片]' })
    assert.equal(image.thumbnail, undefined)
    assert.equal(image.label, '原图.png')
    assert.match(image.file, /[\\/]images[\\/][a-f\d-]+\.png$/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('local voice fallback uses a duration read from the verified play control', async () => {
  const desktop = new ChatDesktop('.', new AbortController().signal)
  const win = { id: 'chat', pid: 99, title: scope.chat, app_name: 'QQ' }
  desktop.active = win
  desktop.windows = async () => [win]
  desktop.snapshot = async () => ({ complete: true, tree: { role: 'dialog', children: [{ role: 'group', children: [
    { role: 'statictext', name: '样例用户' }, { role: 'statictext', name: '09:00:00' },
    { role: 'button', name: '播放语音 12秒', ref_id: 'play' },
  ] }] } })
  const operations = []
  desktop.call = async args => {
    if (args[0] === 'snapshot') throw new Error('Unavailable')
    operations.push(args)
  }
  const result = await desktop.supplement(scope, { ...item('voice'), kind: 'voice', text: '[语音]' }, async (pid, play, seconds) => {
    assert.equal(pid, 99)
    assert.equal(seconds, 12)
    await play()
    return '合成转写文本'
  })
  assert.equal(result.label, '本机转写')
  assert.deepEqual(operations.at(-1), ['click', 'play'])
})

test('attachment download stops at the exact row expiry response without clicking again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xunyan-file-expired-'))
  try {
    const desktop = new ChatDesktop(root, new AbortController().signal)
    const win = { id: 'chat', pid: 99, title: scope.chat, app_name: 'QQ' }
    desktop.active = win
    desktop.windows = async () => [win]
    let downloads = 0
    desktop.snapshot = async () => ({ complete: true, tree: { role: 'dialog', children: [{ role: 'group', children: [
      { role: 'statictext', name: '样例用户' }, { role: 'statictext', name: '09:00:00' },
      downloads ? { role: 'text', name: '文件已过期' } : { role: 'button', name: '下载文件', ref_id: 'download' },
    ] }] } })
    desktop.call = async args => {
      if (args[0] === 'snapshot') throw new Error('no menu')
      assert.deepEqual(args, ['click', 'download'])
      downloads++
    }
    await assert.rejects(desktop.supplement(scope, { ...item('attachment'), kind: 'file', text: '[文件] 样品.txt' }), /原件已过期/)
    assert.equal(downloads, 1)
    assert.deepEqual(await readdir(join(root, 'files')), [])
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
          assert.doesNotMatch(prompt, /2026-12-25T09:00:00/)
          assert.deepEqual(images, ['fake image data'])
          return { facts: [{ refs: [1], text: '到下周交稿' }], omitted: [] }
        }
        assert.match(prompt, /到下周交稿/)
        assert.match(prompt, /旧稿内容/)
        assert.doesNotMatch(prompt, /原始消息标记/)
        assert.deepEqual(images, [])
        store.writeDraft(project.id, '你', { ...original, body: '用户新编辑' })
        return { title: '聊天新稿', body: '到下周交稿', sources: [{ quote: '到下周交稿', refs: [1] }] }
      },
    }), root, () => false)
    async function* batches() {
      yield [{ ...item('one', undefined, '原始消息标记'), image: 'fake image data' }]
    }
    const result = await jobs.organizeChat(project.id, '', original, batches(), ['26 日缺页。'], 'QQ 12 月', new AbortController().signal)
    assert.deepEqual(result, { saved: true, updated: false, usage: { inputTokens: 240, outputTokens: 40 } })
    assert.equal(store.draft(project.id, original.id).body, '用户新编辑')
    const created = store.workspace(project.id).documents.find(doc => doc.id !== original.id)
    assert.doesNotMatch(created.body, /26 日缺页|读取缺口/)
    assert.doesNotMatch(created.body, /原始消息标记/)
    assert.match(created.body, /\[到下周交稿\]\(#xunyan-source "消息时间：2026-12-25 09:00:00"\)/)
    assert.doesNotMatch(chatDraftText(created.body), /09:00/)
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('merged event paragraphs keep distinct event time visible and all supporting message times in hover metadata', () => {
  const body = '## 档案开放\n\n活动在 2030-05-01 开放。原文给出开放条件，讨论补充了预约方式。'
  const result = markChatSources(body, [{ quote: '原文给出开放条件，讨论补充了预约方式。', refs: [1, 2] }],
    [['2030-04-10 14:18'], ['2030-04-11 09:03']], '', true)
  assert.match(result, /消息时间：2030-04-10 14:18、2030-04-11 09:03/)
  assert.equal(chatDraftText(result), body)
  assert.equal(markChatSources(body, [], [], result), result)
  assert.throws(() => markChatSources(body, [{ quote: '活动在 2030-05-01 开放。', refs: [1] }], [['2030-04-10'], ['2030-04-11']], '', true), /有已提炼的信息未写进/)
})

test('chat drafts keep event content and genuine tables outside the reading ledger', () => {
  const input = [
    '# 样例资料库', '按五天一批从寻雁读取，所有批次集中在本篇。', '## 2026-11-01 至 2026-11-05',
    '来源为微信群「样例群」。事件下的时间和发送者可用于群内回查。', '### 展会开放',
    '展会在 2030-05-01 开放。主办方的预约细则仍待核。',
    '| 日期 | 名额 | 渠道 |\n| --- | --- | --- |\n| 5 月 1 日 | 12 | 现场 |',
    '### 逐日读取核对', '| 日期 | 条数 | 核对依据 |\n| --- | ---: | --- |\n| 11 月 1 日 | 0 | 微信日历空日 |',
    '覆盖结果指向客户端可见的消息列表。', '## 2026-11-06 至 2026-11-10', '### 预约渠道',
    '当天可在服务台登记。', '## 读取缺口', '- 某条语音未返回文字。',
  ].join('\n\n')
  const output = chatDraftBody(input)
  assert.doesNotMatch(output, /逐日读取核对|读取缺口|2026-11-0|来源为微信群|可用于群内回查|微信日历空日|按五天一批/)
  assert.match(output, /^## 展会开放$/m)
  assert.match(output, /^## 预约渠道$/m)
  assert.match(output, /2030-05-01 开放。主办方的预约细则仍待核/)
  assert.match(output, /日期 \| 名额 \| 渠道/)
  assert.equal(chatDraftBody(output), output)
})
