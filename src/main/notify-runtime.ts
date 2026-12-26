import type { Notification, PowerMonitor } from 'electron'
import type { Store } from './store.js'
import type { Target } from '../shared/types.js'
import { nextNotificationAt, selectNotifications } from './notifications.js'

export function startReminders(store: Store, open: (target: Target) => void, Toast: typeof Notification, power: PowerMonitor) {
  const visible = new Set<Notification>()
  const waiting = new Set<string>()
  let timer: ReturnType<typeof setTimeout>
  const key = (todo: { id: string; due: string | null }) => todo.id + '::' + todo.due
  function check() {
    clearTimeout(timer)
    const now = Date.now()
    if (!store.settings().notifications || !Toast.isSupported()) return
    const todos = store.todos()
    const delivered = (task: (typeof todos)[number]) => store.delivered(task)
    const next = nextNotificationAt(todos, now, delivered)
    timer = setTimeout(safeCheck, next === null ? 30_000 : Math.min(30_000, Math.max(100, next - now)))
    for (const { todo, stages } of selectNotifications(todos, now, delivered)) {
      const identity = key(todo)
      if (waiting.has(identity)) continue
      const toast = new Toast({ title: '寻雁 · 待办即将到期', body: `${todo.title}\n${todo.projectName} · ${todo.due?.replace('T', ' ')}` })
      waiting.add(identity)
      toast.on('click', () => open({ projectId: todo.projectId, docId: todo.docId, todoId: todo.id }))
      const remove = () => { visible.delete(toast); waiting.delete(identity) }
      toast.on('close', remove)
      toast.on('failed', remove)
      toast.on('show', () => {
        // Record after the platform accepts the notification.
        store.markDelivered(todo, stages)
        waiting.delete(identity)
      })
      visible.add(toast)
      toast.show()
    }
  }
  function safeCheck() { try { check() } catch (error) { console.error('寻雁通知检查失败', error) } }
  power.on('resume', safeCheck)
  const activity = (update: { areas: string[] }) => {
    if (update.areas.includes('todos')) safeCheck()
  }
  store.on('changed', activity)
  safeCheck()
  return () => {
    clearTimeout(timer)
    power.off('resume', safeCheck)
    store.off('changed', activity)
    for (const toast of visible) toast.close()
  }
}
