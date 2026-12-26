import { calendarDay, messageTime, transcriptMessage } from './chat-transcript.js'
import type { ChatMessage, ChatScope } from '../shared/chat.js'

export type AccessibleElement = {
  name?: string; role?: string; children?: AccessibleElement[]; states?: string[]
}

const localTime = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/
const messageKinds: Record<string, string> = { 图片: '[图片]', 表情: '[表情]', 动画表情: '[表情]', 语音: '[语音]', 视频: '[视频]' }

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
  const parts = (timed ? walk(contents) : [...walk(header), ...(contents ? walk(contents) : [])]).flatMap(token => {
    const label = token.name ?? ''
    if (token.role === 'image') return [messageKinds[label] ?? '[图片]']
    if (!token.children?.length && /^(?:statictext|link|hyperlink)$/i.test(token.role ?? '') && label) return [label]
    return []
  })
  return { sender: timed ? sender.name!.trim() : avatar.name?.trim().replace(/的头像$/, '') ?? '',
    clock: timed ? clock.name!.trim() : undefined, body: parts.join('') }
}

export function qqHistoryTranscript(root: AccessibleElement, scope: ChatScope, verifiedRegion = false) {
  if (!verifiedRegion) {
    const names = new Set(walk(root).map(element => element.name?.trim()))
    if (root.role !== 'dialog' || root.name?.trim() !== scope.chat.trim() || !names.has('全部') || !names.has('搜索') || !names.has('文件')) return
  }
  const groups = walk(root).flatMap(node => {
    if (node.role !== 'group' || !node.children?.some(lineType)) return []
    const rows = node.children.map(row => ({ day: lineType(row), message: messageNode(row) }))
    return rows.some(row => row.message) ? [rows] : []
  })
  if (groups.length !== 1) return
  let day: string | undefined
  let gaps = 0
  let dateOnly = 0
  let outside = 0
  let emojis = 0
  const rows: ChatMessage[] = []
  for (const row of groups[0]) {
    if (row.day) { day = row.day; continue }
    if (!day || !row.message) { gaps++; continue }
    const { sender, clock, body } = row.message
    const at = messageTime(clock ? `${day}T${clock}` : day, scope)
    if (!at) { outside++; continue }
    const content = body.trim()
    const message = transcriptMessage(at, sender, content || '[文件或媒体待核]', clock ? `${day}T${clock}` : day)
    if (!message) { emojis++; continue }
    if (!content) { gaps++; message.issue = 'QQ 界面未提供该条正文或媒体。' }
    if (!clock) dateOnly++
    rows.push(message)
  }
  return { rows, issues: [
    '已从 QQ 历史窗口提取带日期的记录。未加载的内容和媒体原件需在客户端核对。',
    ...(gaps ? [`${gaps} 个历史条目未能确认日期或正文。`] : []),
    ...(dateOnly ? [`${dateOnly} 条消息的客户端界面只显示日期，具体发送时间待核对。`] : []),
    ...(outside ? [`已跳过 ${outside} 条日期区间外的消息。`] : []),
    ...(emojis ? [`已略过 ${emojis} 条表情包。`] : []),
  ] }
}
