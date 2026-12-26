import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'

const parser = unified().use(remarkParse).use(remarkGfm)
type Node = {
  type: string; value?: string; checked?: boolean | null; children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}
export interface TaskLine { title: string; checked: boolean; offset: number; due: string | null; dueSource?: { start: number; end: number } }

function plain(node: Node): string {
  return node.value ?? node.children?.map(plain).join('') ?? ''
}

export function extractTasks(markdown: string): TaskLine[] {
  const tasks: TaskLine[] = []
  function visit(node: Node) {
    if (node.type === 'listItem' && typeof node.checked === 'boolean') {
      const start = node.position?.start.offset ?? 0
      const first = node.children?.find(child => child.type === 'paragraph')
      const prefix = markdown.slice(start, markdown.indexOf('\n', start) === -1 ? undefined : markdown.indexOf('\n', start))
      const marker = /^(?:[-+*]|\d+[.)])\s+\[([ xX])\]/.exec(prefix)
      const nearby = node.children?.filter(child => child.type !== 'list').map(plain).join(' ') ?? ''
      const dateLabel = /(?:期限|截止|到期|due)\s*[:：]?\s*(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/i
      const due = dateLabel.exec(nearby)
      const value = due ? due[1] + (due[2] ? 'T' + due[2] : '') : null
      if (marker && first) {
        const line = plain(first)
        const title = line.replace(dateLabel, '').trim().replace(/[ ·—，,；;]+$/, '').trim() || line.trim()
        const task: TaskLine = {
          title,
          offset: start + marker[0].lastIndexOf('[') + 1,
          checked: node.checked,
          due: value && dueAt(value) !== null ? value : null,
        }
        if (task.due) for (const child of node.children ?? []) {
          const start = child.position?.start.offset
          const end = child.position?.end.offset
          if (child.type !== 'paragraph' || start === undefined || end === undefined) continue
          const match = dateLabel.exec(markdown.slice(start, end))
          if (match) {
            task.dueSource = { start: start + match.index, end: start + match.index + match[0].length }
            break
          }
        }
        tasks.push(task)
      }
    }
    node.children?.forEach(visit)
  }
  visit(parser.parse(markdown) as Node)
  return tasks
}

export function dueAt(due: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(due)
  if (!m) return null
  const [, year, month, day, hour = '23', minute = '59'] = m
  if (+hour > 23 || +minute > 59) return null
  const time = new Date(+year, +month - 1, +day, +hour, +minute, m[4] ? 0 : 59)
  if (time.getFullYear() !== +year || time.getMonth() !== +month - 1 || time.getDate() !== +day) return null
  return time
}

export function reminderTimes(due: string, before = '09:00', sameDay = '') {
  const deadline = dueAt(due)
  if (!deadline) return []
  const dayStart = new Date(deadline)
  dayStart.setHours(0, 0, 0, 0)
  function at(time: string, shift: number): Date {
    const result = new Date(dayStart)
    result.setDate(result.getDate() + shift)
    const [hours, minutes] = time.split(':').map(Number)
    result.setHours(hours, minutes)
    return result
  }
  const today = at(sameDay || '09:00', 0)
  if (today >= deadline || (!sameDay && today.getTime() + 30 * 60_000 > deadline.getTime())) {
    today.setTime(Math.max(dayStart.getTime(), deadline.getTime() - 30 * 60_000))
  }
  return [
    { stage: 'before', at: at(before, -1).getTime() },
    ...(today < deadline ? [{ stage: 'sameDay', at: today.getTime() }] : []),
  ]
}
