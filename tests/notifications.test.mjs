import test from 'node:test'
import assert from 'node:assert/strict'
import { selectNotifications, nextNotificationAt } from '../dist-main/main/notifications.js'

function at(year, month, day, hour = 0, minute = 0, second = 0) {
  return new Date(year, month - 1, day, hour, minute, second, 0).getTime()
}

let seq = 0
function todo(overrides = {}) {
  seq += 1
  return {
    id: `t${seq}`,
    projectId: 'p1',
    projectName: '测试项目',
    docId: 'd1',
    title: `待办 ${seq}`,
    checked: false,
    due: null,
    revision: 1,
    locked: false,
    muted: false,
    before: '09:00',
    sameDay: '09:00',
    ...overrides,
  }
}

// 模拟主应用按 taskId + due + stage 记账，delivered(todo) 只读取当前期限的记录。
function deliveryStore() {
  const map = new Map()
  const key = t => `${t.id}\u0000${t.due}`
  return {
    delivered: t => map.get(key(t)) ?? new Set(),
    deliver: entries => {
      for (const { todo: t, stages } of entries) {
        const k = key(t)
        const set = map.get(k) ?? new Set()
        for (const stage of stages) set.add(stage)
        map.set(k, set)
      }
    },
  }
}

test('两个阶段：到点先后各发一次，边界时点算已到', () => {
  const t = todo({ id: 'two-stages', due: '2026-06-11', before: '09:00', sameDay: '09:00' })
  const store = deliveryStore()

  assert.deepEqual(selectNotifications([t], at(2026, 6, 10, 8, 59), store.delivered), [])

  const first = selectNotifications([t], at(2026, 6, 10, 9, 0), store.delivered)
  assert.equal(first.length, 1)
  assert.equal(first[0].todo, t)
  assert.deepEqual(first[0].stages, ['before'])
  store.deliver(first)

  assert.deepEqual(selectNotifications([t], at(2026, 6, 10, 9, 0), store.delivered), [])

  const second = selectNotifications([t], at(2026, 6, 11, 9, 0), store.delivered)
  assert.equal(second.length, 1)
  assert.equal(second[0].todo, t)
  assert.deepEqual(second[0].stages, ['sameDay'])
  store.deliver(second)

  assert.deepEqual(selectNotifications([t], at(2026, 6, 11, 9, 0), store.delivered), [])
})

test('恢复时两个时点都错过，只返回一条且包含全部未发阶段', () => {
  const t = todo({ id: 'catch-up', due: '2026-06-11', before: '09:00', sameDay: '09:00' })
  const store = deliveryStore()
  const result = selectNotifications([t], at(2026, 6, 11, 12, 0), store.delivered)
  assert.equal(result.length, 1)
  assert.equal(result[0].todo, t)
  assert.deepEqual(result[0].stages, ['before', 'sameDay'])
})

test('只发一次：不修改传入的已登记集合，登记后不再通知', () => {
  const t = todo({ id: 'once', due: '2026-06-11', before: '09:00', sameDay: '09:00' })
  const seen = new Set()
  const delivered = target => {
    assert.equal(target, t)
    return seen
  }
  const now = at(2026, 6, 11, 10, 0)

  const first = selectNotifications([t], now, delivered)
  assert.deepEqual(first.map(item => item.stages), [['before', 'sameDay']])
  assert.equal(seen.size, 0, 'selectNotifications 不应自行登记')

  for (const stage of first[0].stages) seen.add(stage)
  assert.deepEqual(selectNotifications([t], now, delivered), [])
})

test('静音、已完成不通知', () => {
  const now = at(2026, 6, 11, 10, 0)
  const todos = [
    todo({ muted: true, due: '2026-06-11' }),
    todo({ checked: true, due: '2026-06-11' }),
    todo({ muted: true, checked: true, due: '2026-06-11' }),
  ]
  assert.deepEqual(selectNotifications(todos, now, () => new Set()), [])
})

test('过期不补发：日期型/时间型到期后均不通知', () => {
  const store = deliveryStore()

  const dateOnly = todo({ id: 'date-expired', due: '2026-06-10' })
  assert.deepEqual(selectNotifications([dateOnly], at(2026, 6, 11, 0, 0), store.delivered), [])

  const timed = todo({ id: 'timed-expired', due: '2026-06-10T12:00' })
  const beforeDeadline = selectNotifications([timed], at(2026, 6, 10, 11, 59), store.delivered)
  assert.equal(beforeDeadline.length, 1)
  assert.deepEqual(beforeDeadline[0].stages, ['before', 'sameDay'])
  store.deliver(beforeDeadline)
  // 截止瞬间即过期，即使尚未登记也不补发
  assert.deepEqual(selectNotifications([timed], at(2026, 6, 10, 12, 0), store.delivered), [])
  assert.deepEqual(selectNotifications([timed], at(2026, 6, 10, 12, 1), deliveryStore().delivered), [])
})

test('不明确日期或无期限不通知', () => {
  const now = at(2026, 6, 11, 10, 0)
  const todos = [
    todo({ due: null }),
    todo({ due: '' }),
    todo({ due: '2026-02-30' }),
    todo({ due: '2026-13-01' }),
    todo({ due: '不是日期' }),
    todo({ due: '2026-06-11T24:00' }),
    todo({ due: '2026-06-11 09:00' }),
  ]
  assert.deepEqual(selectNotifications(todos, now, () => new Set()), [])
})

test('早早截止：同日提醒夹到期限前，错过后一条通知，过期不补', () => {
  const due = '2026-06-10T00:05'
  const t = todo({ id: 'early', due, before: '09:00', sameDay: null })
  const store = deliveryStore()

  assert.deepEqual(selectNotifications([t], at(2026, 6, 9, 8, 59), store.delivered), [])
  const first = selectNotifications([t], at(2026, 6, 9, 9, 0), store.delivered)
  assert.deepEqual(first.map(item => item.stages), [['before']])
  store.deliver(first)

  // 同日阶段被夹到 00:00，刚好到点通知
  const second = selectNotifications([t], at(2026, 6, 10, 0, 0), store.delivered)
  assert.deepEqual(second.map(item => item.stages), [['sameDay']])

  // 恢复场景：两个时点都错过也只发一条
  const fresh = deliveryStore()
  const missed = selectNotifications([t], at(2026, 6, 10, 0, 1), fresh.delivered)
  assert.equal(missed.length, 1)
  assert.deepEqual(missed[0].stages, ['before', 'sameDay'])

  // 到达/越过期限不补发
  assert.deepEqual(selectNotifications([t], at(2026, 6, 10, 0, 5), deliveryStore().delivered), [])
  assert.deepEqual(selectNotifications([t], at(2026, 6, 10, 0, 6), deliveryStore().delivered), [])

  // 零时整截止只剩提前一天阶段
  const midnight = todo({ id: 'midnight', due: '2026-06-10T00:00', before: '09:00', sameDay: null })
  assert.deepEqual(
    selectNotifications([midnight], at(2026, 6, 9, 10, 0), deliveryStore().delivered).map(item => item.stages),
    [['before']],
  )
  assert.deepEqual(selectNotifications([midnight], at(2026, 6, 10, 0, 0), deliveryStore().delivered), [])
})

test('未设置 before/sameDay 时按默认 09:00 处理', () => {
  const t = todo({ id: 'defaults', due: '2026-06-11', before: null, sameDay: null })
  const store = deliveryStore()
  assert.deepEqual(selectNotifications([t], at(2026, 6, 10, 8, 59), store.delivered), [])
  const first = selectNotifications([t], at(2026, 6, 10, 9, 0), store.delivered)
  assert.deepEqual(first.map(item => item.stages), [['before']])
  store.deliver(first)
  const second = selectNotifications([t], at(2026, 6, 11, 9, 0), store.delivered)
  assert.equal(second.length, 1)
  assert.deepEqual(second[0].stages, ['sameDay'])
})

test('不同待办互不影响，按输入顺序返回', () => {
  const now = at(2026, 6, 11, 10, 0)
  const a = todo({ id: 'a', due: '2026-06-11', before: '09:00', sameDay: '09:00' })
  const b = todo({ id: 'b', due: '2026-06-11', before: '10:30', sameDay: '10:30' })
  const c = todo({ id: 'c', due: '2026-06-11', before: '08:00', sameDay: '09:00' })
  const muted = todo({ id: 'm', due: '2026-06-11', muted: true })
  const checked = todo({ id: 'k', due: '2026-06-11', checked: true })
  const noDue = todo({ id: 'n', due: null })
  const store = deliveryStore()
  const todos = [a, b, c, muted, checked, noDue]

  const first = selectNotifications(todos, now, store.delivered)
  assert.deepEqual(first.map(item => item.todo.id), ['a', 'b', 'c'])
  assert.deepEqual(first.map(item => item.stages), [['before', 'sameDay'], ['before'], ['before', 'sameDay']])
  store.deliver(first)

  assert.deepEqual(selectNotifications(todos, now, store.delivered), [])

  // 另一个待办的阶段到达时，不受已登记待办影响
  const later = selectNotifications(todos, at(2026, 6, 11, 10, 30), store.delivered)
  assert.deepEqual(later.map(item => item.todo.id), ['b'])
  assert.deepEqual(later[0].stages, ['sameDay'])
})

test('nextNotificationAt 返回下一个未来未登记时点', () => {
  const t = todo({ id: 'next', due: '2026-06-11', before: '09:00', sameDay: '09:00' })
  const store = deliveryStore()

  assert.equal(nextNotificationAt([t], at(2026, 6, 10, 8, 0), store.delivered), at(2026, 6, 10, 9, 0))
  // 当前时点已到但尚未经过主应用登记时，next 只看未来的下一阶段
  assert.equal(nextNotificationAt([t], at(2026, 6, 10, 9, 0), store.delivered), at(2026, 6, 11, 9, 0))

  store.deliver([{ todo: t, stages: ['before'] }])
  assert.equal(nextNotificationAt([t], at(2026, 6, 10, 9, 1), store.delivered), at(2026, 6, 11, 9, 0))

  // 当前时点已到但未登记时，selectNotifications 负责立即通知，next 只看未来
  assert.equal(nextNotificationAt([t], at(2026, 6, 11, 9, 0), store.delivered), null)

  const expired = todo({ id: 'next-expired', due: '2026-06-10' })
  const muted = todo({ id: 'next-muted', due: '2026-06-11', muted: true })
  const invalid = todo({ id: 'next-invalid', due: '2026-02-30' })
  assert.equal(nextNotificationAt([expired, muted, invalid], at(2026, 6, 11, 8, 0), () => new Set()), null)
})
