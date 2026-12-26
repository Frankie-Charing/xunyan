import type { Todo } from '../shared/types.js'
import { dueAt, reminderTimes } from './tasks.js'

type Reminder = { stage: string; at: number }

/**
 * 取出一个待办当前可用的提醒时点。
 * 已完成、已静音、无期限/不明确日期、已到期（now >= 期限）时返回 null。
 */
function activeSchedule(todo: Todo, now: number): { deadline: number; times: Reminder[] } | null {
  if (todo.checked || todo.muted || !todo.due) return null
  const deadline = dueAt(todo.due)
  if (!deadline) return null
  const deadlineAt = deadline.getTime()
  if (now >= deadlineAt) return null
  const times = reminderTimes(todo.due, todo.before || '09:00', todo.sameDay || '')
    .filter(({ at }) => Number.isFinite(at) && at < deadlineAt)
  if (times.length === 0) return null
  return { deadline: deadlineAt, times }
}

/**
 * 纯函数：选出此刻应当通知的待办。
 * 每个待办最多返回一项，stages 为所有“时点已到且当前期限尚未登记”的阶段；
 * 即使恢复时多个时点都已错过，也只返回一条（stages 含多个阶段）。
 * 不修改 todos，也不自行登记 delivered，登记由主应用完成。
 */
export function selectNotifications(
  todos: Todo[],
  now: number,
  delivered: (todo: Todo) => Set<string>,
): Array<{ todo: Todo; stages: string[] }> {
  const selected: Array<{ todo: Todo; stages: string[] }> = []
  for (const todo of todos) {
    const schedule = activeSchedule(todo, now)
    if (!schedule) continue
    const seen = delivered(todo)
    const stages = schedule.times
      .filter(({ stage, at }) => at <= now && !seen.has(stage))
      .map(({ stage }) => stage)
    if (stages.length > 0) selected.push({ todo, stages })
  }
  return selected
}

/**
 * 纯函数：返回下一个尚未登记的未来提醒时点（毫秒时间戳），没有则返回 null。
 * 可用于主应用计算定时器等待时长。
 */
export function nextNotificationAt(
  todos: Todo[],
  now: number,
  delivered: (todo: Todo) => Set<string>,
): number | null {
  let next: number | null = null
  for (const todo of todos) {
    const schedule = activeSchedule(todo, now)
    if (!schedule) continue
    const seen = delivered(todo)
    for (const { stage, at } of schedule.times) {
      if (at > now && !seen.has(stage) && (next === null || at < next)) next = at
    }
  }
  return next
}
