import { randomUUID } from 'node:crypto'
import type { ChatMessage, ChatScope, MessageKind } from '../shared/chat.js'
import { AppError } from './store.js'
import type { OcrLine } from './documents.js'

const timePattern = '(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?'
const datePattern = '\\d{4}[-/.年]\\d{1,2}[-/.月]\\d{1,2}日?'
const full = new RegExp('^\\[?(' + datePattern + ')[ T\\t]+(' + timePattern + ')\\]?[ \\t]*(.+)?$')
const dayOnly = new RegExp('^[- ]*(' + datePattern + ')(?:\\s+(?:周|星期)[一二三四五六日天])?[- ]*$')
const timeThenSender = new RegExp('^\\[?(' + timePattern + ')\\]?[ \\t]+(.+)$')
const senderThenTime = new RegExp('^(.+?)[ \\t]+(' + timePattern + ')$')

export function calendarDay(raw: string) {
  const parts = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/.exec(raw)
  if (!parts) return undefined
  const [, yr, mo, dy] = parts
  const stamp = new Date(Date.UTC(+yr, +mo - 1, +dy))
  if (stamp.getUTCFullYear() !== +yr || stamp.getUTCMonth() + 1 !== +mo || stamp.getUTCDate() !== +dy) return undefined
  return yr + '-' + mo.padStart(2, '0') + '-' + dy.padStart(2, '0')
}

export function validateScope(scope: ChatScope) {
  const start = calendarDay(scope.start)
  const end = calendarDay(scope.end)
  if (!scope.chat.trim() || start !== scope.start || end !== scope.end || !start || !end || start > end) {
    throw new AppError('INPUT', '请填写会话名称和有效的起止日期。')
  }
}

export function messageTime(value: string, scope: ChatScope) {
  const date = /^\d{4}-\d\d-\d\d$/.test(value) ? calendarDay(value) : undefined
  if (date) return date >= scope.start && date <= scope.end ? date : undefined
  const match = /^([^ T]+)[ T](\d\d:\d\d(?::\d\d)?)$/.exec(value)
  const day = match && calendarDay(match[1])
  if (!day || day < scope.start || day > scope.end || !new RegExp('^' + timePattern + '$').test(match[2])) return undefined
  return day + 'T' + match[2] + (match[2].length === 5 ? ':00' : '')
}

function messageKind(text: string): { kind: MessageKind | 'emoji'; url?: string; duration?: number } {
  if (/^\[(?:动画)?表情(?:包)?\]$/.test(text)) return { kind: 'emoji' }
  const voice = /^\[(?:语音|语音消息)[ ：:]?(?:(\d{1,3})\s*(?:秒|s|″|"))?\]/i.exec(text)
  if (voice) return { kind: 'voice', duration: voice[1] ? Number(voice[1]) : undefined }
  if (/^\[(?:图片|照片)\]/.test(text)) return { kind: 'image' }
  if (/^\[(?:文件|附件)\]/.test(text)) return { kind: 'file' }
  const url = /https?:\/\/[^\s<>）】。，；]+/i.exec(text)?.[0]
  if (url || /^\[(?:分享|链接|公众号|小程序|文章)\]/.test(text)) return { kind: 'share', url }
  return { kind: 'text' }
}

export function transcriptMessage(at: string, sender: string, text: string, rawTime = at): ChatMessage | undefined {
  const { kind, url, duration } = messageKind(text)
  if (kind === 'emoji') return undefined
  return { id: randomUUID(), at, sender: sender.slice(0, 120) || '发送人待确认', kind, text, url, duration,
    timePrecision: !at.includes('T') ? 'day' : rawTime.length === 16 ? 'minute' : 'second' }
}

export function importTranscript(text: string, scope: ChatScope) {
  validateScope(scope)
  const rows: ChatMessage[] = []
  let missed = 0
  let outside = 0
  let emojis = 0
  let withoutSender = 0
  let date: string | undefined
  let current: { at: string; sender: string; lines: string[] } | undefined
  function push() {
    if (!current) return
    const { at: raw, sender, lines } = current
    current = undefined
    const content = lines.join('\n').trim()
    if (!content) return
    const at = messageTime(raw, scope)
    if (!at) { outside++; return }
    const row = transcriptMessage(at, sender, content, raw)
    if (!row) { emojis++; return }
    if (row.sender === '发送人待确认') withoutSender++
    rows.push(row)
  }
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const clean = line.trim()
    const absolute = full.exec(clean)
    const day = dayOnly.exec(clean)
    // Date headers are accepted only in supported transcript formats, never inferred from today's date.
    if (absolute) {
      push()
      date = calendarDay(absolute[1])
      if (!date) { missed++; continue }
      const [sender, ...body] = (absolute[3] ?? '').split('\t')
      current = { at: date + 'T' + absolute[2], sender: sender ?? '', lines: body }
    } else if (day) {
      push()
      date = calendarDay(day[1])
    } else if (date) {
      const forward = timeThenSender.exec(clean)
      const reverse = senderThenTime.exec(clean)
      if (forward || reverse) {
        push()
        current = { at: date + 'T' + (forward?.[1] ?? reverse![2]), sender: forward?.[2] ?? reverse![1], lines: [] }
      } else if (current) current.lines.push(line)
      else if (clean) missed++
    } else if (clean) missed++
  }
  push()
  return { rows, issues: [
    ...(missed ? [`${missed} 行缺少可识别的绝对日期或消息边界，请核对或手动补齐。`] : []),
    ...(withoutSender ? [`${withoutSender} 条消息的发送人待确认。`] : []),
    ...(outside ? [`已跳过 ${outside} 条日期区间外的消息。`] : []),
    ...(emojis ? [`已略过 ${emojis} 条表情包。`] : []),
  ] }
}

const absoluteStamp = /^(?:(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?)|(今天|昨天|前天))\s*(早上|上午|中午|下午|晚上)?\s*(\d{1,2})[:：](\d{2})(?::(\d{2}))?$/
const hanSpaces = /(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu
export const unreadWeixinBody = '已找到该条发送时间，正文或媒体内容待核对。'
function visualStamp(text: string, now: Date) {
  const value = text.replace(/(?<=\d)\s*[:：﹕∶·・]\s*(?=\d)/g, ':')
    .replace(/(?<=\d)\s+(?=\d)/g, '')
    .replace(/\s*([年月日])\s*/g, '$1')
  const clock = absoluteStamp.exec(value)
  if (!clock) return undefined
  const [, exact, relative, period, hour, minute, second] = clock
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (relative === '昨天' ? 1 : relative === '前天' ? 2 : 0))
  const day = exact ? calendarDay(exact) : [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
  let hours = Number(hour)
  if (period && /中午|下午|晚上/.test(period) && hours < 12) hours += 12
  if (period === '上午' && hours === 12) hours = 0
  if (!day || hours >= 24 || Number(minute) >= 60) return undefined
  return `${day} ${String(hours).padStart(2, '0')}:${minute}${second ? ':' + second : ''}`
}

export function visualChatTranscript(lines: OcrLine[], width: number, height: number, scope: ChatScope, now = new Date()) {
  const ordered = lines.map(line => ({ ...line, text: line.text.replace(hanSpaces, '').trim() })).sort((a, b) => a.y - b.y || a.x - b.x)
  const header = ordered.filter(line => line.y < height * .105 && line.x > width * .21 && line.x < width * .42)
  const compare = (raw: string) => raw.replace(/\s+/g, '').replace(/\s*[（(]\d+[）)]$/, '')
  if (header.filter(line => compare(line.text) === compare(scope.chat)).length !== 1) {
    throw new AppError('CLIENT', '未能从客户端顶部核对会话名称。请在所选会话的记录窗口复制或导出。')
  }
  // shortcut: only the central content band and explicit time anchors, extend after verifying new client layouts.
  const view = ordered.filter(line => line.y > height * .085 && line.y + line.height < height * .76 &&
    line.x > width * .235 && line.x + line.width < width * .94)
  const mid = width * .62
  const text: string[] = []
  let dated = false
  for (const row of view) {
    const stamp = visualStamp(row.text, now)
    const center = row.x + row.width / 2
    if (stamp && Math.abs(center - mid) < width * .105) {
      dated = true
      text.push(`${stamp} 发送人待确认`)
    } else if (dated && !/^(?:以下为新消息|查看更多消息|载入更多|聊天记录|搜索|发送)$/.test(row.text)) {
      // Text is retained as a time block because this viewport cannot reliably separate senders.
      text.push(row.text.replace(/[\r\n]/g, ' '))
    }
  }
  const result = importTranscript(text.join('\n'), scope)
  return { ...result, issues: ['当前窗口仅能读取已显示且有日期时间标记的文字。逐条边界、发送人和未加载记录请核对并补齐。', ...result.issues] }
}

export function visualWeixinHistory(lines: OcrLine[], width: number, height: number, scope: ChatScope, now = new Date()) {
  const view = lines.map(line => ({ ...line, text: line.text.replace(hanSpaces, '').trim() }))
    .filter(line => line.y > height * .225 && line.y + line.height < height - 14)
    .sort((a, b) => a.y - b.y)
  const anchors = view.filter(line => line.x > width * .65 && line.x + line.width < width * .98 &&
    /\d\s*[:：﹕∶·・]|(?:今天|昨天|前天|\d{4}\s*年)/.test(line.text))
  const left = view.filter(line => line.x > width * .095 && line.x < width * .48)
  const rows: ChatMessage[] = []
  let unknownSenders = 0
  let emojis = 0
  for (const [index, anchor] of anchors.entries()) {
    const time = visualStamp(anchor.text, now)
    if (!time) continue
    const at = messageTime(time, scope)
    if (!at) continue
    const heading = left.filter(line => Math.abs(line.y - anchor.y) <= Math.max(4, anchor.height * .35))
    const next = anchors[index + 1]?.y ?? height
    const body = left.filter(line => line.y > anchor.y + anchor.height && line.y + line.height < next - 5)
    const message = transcriptMessage(at, heading.length === 1 ? heading[0].text.replace(/\s+/g, ' ') : '',
      body.map(line => line.text.replace(/[\r\n\t]/g, ' ')).join('\n'), time)
    if (!message) { emojis++; continue }
    if (!message.text) message.issue = unreadWeixinBody
    if (message.sender === '发送人待确认') unknownSenders++
    rows.push(message)
  }
  return { rows, issues: [
    '已读取当前微信记录窗口内能识别时间的消息，请核对未加载记录与媒体。',
    ...(unknownSenders ? [`${unknownSenders} 条消息的发送人待确认。`] : []),
    ...(emojis ? [`已略过 ${emojis} 条表情包。`] : []),
  ] }
}
