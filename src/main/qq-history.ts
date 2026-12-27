import { calendarDay, messageTime, transcriptMessage } from './chat-transcript.js'
import type { ChatMessage, ChatScope } from '../shared/chat.js'
import type { OcrLine } from './documents.js'

export type AccessibleElement = {
  name?: string; role?: string; value?: string; children?: AccessibleElement[]; states?: string[]
}

const localTime = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/
const messageKinds: Record<string, string> = { 图片: '[图片]', 表情: '[表情]', 动画表情: '[表情]', 语音: '[语音]', 语音消息: '[语音]',
  文件: '[文件]', 附件: '[文件]', 视频: '[视频]' }

function walk(node: AccessibleElement): AccessibleElement[] {
  return [node, ...(node.children ?? []).flatMap(walk)]
}

function lineType(element: AccessibleElement) {
  const label = element.children?.length === 1 ? element.children[0] : element
  if (label.role === 'statictext' && label.name) return calendarDay(label.name.trim())
}

function messageNode(row: AccessibleElement) {
  if (row.role !== 'group') return
  let item = row
  for (let depth = 0; depth < 3 && item.children?.length === 1 && item.children[0].role === 'group'; depth++) item = item.children[0]
  const [avatar, header, contents] = item.children ?? []
  const [sender, clock] = header?.children ?? []
  if (avatar?.role !== 'group' || header?.role !== 'group') return
  const timed = contents?.role === 'group' && sender?.role === 'statictext' && clock?.role === 'statictext' &&
    !!sender.name?.trim() && localTime.test(clock.name?.trim() ?? '')
  const avatarGroup = avatar.children?.length === 1 && avatar.children[0].role === 'group'
  const compact = avatarGroup && !!avatar.name?.trim() && contents?.role === 'group' &&
    (!header.children?.length || !contents.children?.length)
  const shortRow = avatarGroup && !contents && header.children?.length === 1 &&
    (header.children[0].role === 'image' || (!!avatar.name?.trim() && header.children[0].role === 'group'))
  if (!timed && !compact && !shortRow) return
  const body = timed ? walk(contents) : [...walk(header), ...(contents ? walk(contents) : [])]
  const parts = body.flatMap(token => {
    const label = token.name ?? ''
    if (token.role === 'image') return [messageKinds[label] ?? '[图片]']
    if (/^(?:link|hyperlink)$/i.test(token.role ?? '')) {
      const address = token.value?.trim()
      return [label, address && address !== label && /^https?:\/\/[^\s]+$/i.test(address) ? '\n' + address + '\n' : ''].filter(Boolean)
    }
    if (!token.children?.length && /^statictext$/i.test(token.role ?? '') && label) return [label]
    return []
  })
  return { sender: timed ? sender.name!.trim() : avatar.name?.trim().replace(/的头像$/, '') ?? '',
    clock: timed ? clock.name!.trim() : undefined, body: parts.join(''), bodyNodes: body }
}

export function qqHistoryWindow(root: AccessibleElement, chat: string) {
  if (root.role !== 'dialog' || root.name?.trim() !== chat.trim()) return false
  const names = new Set(walk(root).map(element => element.name?.trim()))
  return names.has('全部') && names.has('搜索') && names.has('文件')
}

export function qqCalendarCell(grid: OcrLine[], number: number, sx: number, sy: number) {
  const nearby = (left: OcrLine, right: OcrLine, step: number) => {
    const gap = (right.x - left.x) * sx / step
    return step > 0 && step <= 3 && Math.abs(right.y - left.y) * sy <= 6 && gap >= 33 && gap <= 65
  }
  const hits = grid.filter(row => Number(row.text) === number && grid.some(other => {
    const diff = Number(other.text) - number
    return diff > 0 ? nearby(row, other, diff) : nearby(other, row, -diff)
  }))
  if (hits.length) return hits.length === 1 ? { ...hits[0], precise: true } : undefined
  const samples = grid.flatMap(left => grid.flatMap(right => {
    const n = Number(left.text), m = Number(right.text)
    if (n >= number || m <= number || !nearby(left, right, m - n)) return []
    return [{ ...left, x: left.x + (number - n) * (right.x - left.x) / (m - n),
      width: Math.max(left.width, right.width), height: Math.max(left.height, right.height), precise: false }]
  }))
  const cell = samples[0]
  if (cell && samples.every(other => Math.abs(cell.x - other.x) <= 4 && Math.abs(cell.y - other.y) <= 4)) return cell
}

export function qqCalendarGrid(grid: OcrLine[], weekday: [number, number], firstDay: number, sx: number, sy: number) {
  const pitch = weekday[1] - weekday[0]
  if (pitch * sx < 33 || pitch * sx > 65) return undefined
  const anchors = grid.flatMap(line => {
    const day = Number(line.text)
    if (!Number.isInteger(day) || day < 1 || day > 31) return []
    const slot = firstDay + day - 1
    const col = slot % 7, row = Math.floor(slot / 7)
    const x = line.x + line.width / 2, y = line.y + line.height / 2
    return Math.abs(x - weekday[0] - col * pitch) * sx <= 7 ? [{ day, col, row, y, width: line.width, height: line.height }] : []
  }).sort((a, b) => a.row - b.row)
  const fits = anchors.flatMap(top => anchors.flatMap(bottom => {
    if (bottom.row <= top.row) return []
    const step = (bottom.y - top.y) / (bottom.row - top.row)
    if (step * sy < 31 || step * sy > 66) return []
    const y = top.y - top.row * step
    const matches = anchors.filter(anchor => Math.abs(anchor.y - y - anchor.row * step) * sy <= 6)
    const days = new Set(matches.map(anchor => anchor.day))
    if (days.size < 4 || new Set(matches.map(anchor => anchor.col)).size < 3 || matches.length !== days.size) return []
    return [{ y, step, score: days.size, width: Math.max(...matches.map(anchor => anchor.width)), height: Math.max(...matches.map(anchor => anchor.height)) }]
  })).sort((a, b) => b.score - a.score)
  const best = fits[0]
  if (!best || fits.some(other => other.score === best.score && (Math.abs(best.y - other.y) * sy > 9 ||
    Math.abs(best.y + best.step * 5 - other.y - other.step * 5) * sy > 9))) return undefined
  return (day: number) => {
    const slot = firstDay + day - 1
    return { x: weekday[0] + (slot % 7) * pitch - best.width / 2,
      y: best.y + Math.floor(slot / 7) * best.step - best.height / 2,
      width: best.width, height: best.height, precise: false }
  }
}

export function qqHistoryTranscript(root: AccessibleElement, scope: ChatScope, verifiedRegion = false,
  visit?: (message: ChatMessage, element: AccessibleElement, bodyNodes: AccessibleElement[]) => void) {
  if (!verifiedRegion && !qqHistoryWindow(root, scope.chat)) return
  const groups = walk(root).flatMap(node => {
    if (node.role !== 'group' || !node.children?.some(lineType)) return []
    const rows = node.children.map(row => ({ day: lineType(row), message: messageNode(row), element: row }))
    return rows.some(row => row.message) ? [rows] : []
  })
  if (groups.length !== 1) return
  let day: string | undefined
  let gaps = 0
  let dateOnly = 0
  let outside = 0
  let emojis = 0
  const rows: ChatMessage[] = []
  const activityDays = new Set<string>()
  for (const row of groups[0]) {
    if (row.day) { day = row.day; continue }
    if (!day || !row.message) { gaps++; continue }
    const { sender, clock, body } = row.message
    const at = messageTime(clock ? `${day}T${clock}` : day, scope)
    if (!at) { outside++; continue }
    activityDays.add(day)
    const content = body.trim()
    const message = transcriptMessage(at, sender, content || '[文件或媒体待核]', clock ? `${day}T${clock}` : day)
    if (!message) { emojis++; continue }
    if (!content) { gaps++; message.issue = 'QQ 界面未提供该条正文或媒体。' }
    if (!clock) dateOnly++
    rows.push(message)
    visit?.(message, row.element, row.message.bodyNodes)
  }
  return { rows, activityDays, coverageSafe: gaps === 0, issues: [
    '已从 QQ 历史窗口提取带日期的记录。未加载的内容和媒体原件需在客户端核对。',
    ...(gaps ? [`${gaps} 个历史条目未能确认日期或正文。`] : []),
    ...(dateOnly ? [`${dateOnly} 条消息的客户端界面只显示日期，具体发送时间待核对。`] : []),
    ...(outside ? [`已跳过 ${outside} 条日期区间外的消息。`] : []),
    ...(emojis ? [`已略过 ${emojis} 条表情包。`] : []),
  ] }
}
