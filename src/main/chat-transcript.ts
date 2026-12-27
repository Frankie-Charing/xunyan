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

export function chatLinks(text: string, supplied?: string) {
  return [...new Set([...(supplied ? [supplied] : []), ...Array.from(text.matchAll(/https?:\/\/[^\s<>"'）】。，、；！？]+/gi),
    match => match[0].replace(/[),.;]+$/, ''))])]
}

function messageKind(text: string): { kind: MessageKind | 'emoji'; url?: string; duration?: number } {
  if (/^\[(?:动画)?表情(?:包)?\]$/.test(text)) return { kind: 'emoji' }
  const voice = /^\[(?:语音|语音消息)[ ：:]?(?:(\d{1,3})\s*(?:秒|s|″|"))?\]/i.exec(text)
  if (voice) return { kind: 'voice', duration: voice[1] ? Number(voice[1]) : undefined }
  if (/^\[(?:图片|照片)\]/.test(text)) return { kind: 'image' }
  if (/^\[(?:文件|附件)\]/.test(text)) return { kind: 'file' }
  const [url] = chatLinks(text)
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

const absoluteStamp = /^(?:(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?)|(今天|昨天|前天)|((?:星期|周)[日天一二三四五六]|\d{1,2}月\d{1,2}日))\s*(早上|上午|中午|下午|晚上)?\s*(\d{1,2})[:：](\d{2})(?::(\d{2}))?$/
const hanSpaces = /(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu
export const unreadWeixinBody = '已找到该条发送时间，正文或媒体内容待核对。'
const emptyHistoryLabel = /^(?:暂无聊天记录|没有找到相关聊天记录|未找到聊天记录|没有搜索结果|未找到相关聊天记录)$/

export function isEmptyHistoryLabel(text: string) {
  return emptyHistoryLabel.test(text.replace(/\s/g, ''))
}

export function visualWeixinDatePill(lines: OcrLine[], width: number, height: number) {
  const query = lines.filter(row => row.x < width * .64 && row.y > height * .055 && row.y < height * .125)
  const label = (row: OcrLine) => row.text.replace(/\s/g, '')
  const pill = /^(?:[囗口□]{0,4})日期[×✕xX](?:搜索)?$/
  return query.filter(row => row.x < width * .25 && pill.test(label(row))).length === 1 &&
    query.every(row => pill.test(label(row)) || /^(?:[囗口□]{1,4}|搜索|搜索聊天记录)$/.test(label(row)))
}

export function visualWeixinDateResult(lines: OcrLine[], width: number, height: number, date: string) {
  const label = (row: OcrLine) => row.text.replace(/\s/g, '')
  const heading = lines.filter(row => row.y > height * .05 && row.y < height * .22 && row.x < width * .88)
  const chip = /^发送日期[:：]?(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d{1,2}月\d{1,2}日)[×✕]?$/
  const candidates = heading.flatMap(row => {
    const inline = chip.exec(label(row))
    if (inline) return [row]
    if (!/^发送日期[:：]?$/.test(label(row))) return []
    return heading.filter(value => value.x >= row.x + row.width - 2 && value.x - row.x - row.width < width * .07 &&
      Math.abs(value.y - row.y) <= Math.max(5, row.height / 2) && chip.test(`发送日期${label(value)}`))
  })
  const raw = candidates.length === 1 ? chip.exec(label(candidates[0]))?.[1] ?? label(candidates[0]).replace(/[×✕]$/, '') : undefined
  const applied = raw && calendarDay(/^\d{4}/.test(raw) ? raw : `${date.slice(0, 4)}年${raw}`)
  const query = lines.filter(row => row.x < width * .64 && row.y > height * .055 && row.y < height * .125)
  if (!candidates.length && visualWeixinDatePill(lines, width, height)) {
    const groups = lines.filter(row => row.x < width * .24 && row.y > height * .175 && row.y < height * .255 && calendarDay(label(row)))
    if (groups.length === 1 && calendarDay(label(groups[0])) === date) return { yearConfirmed: true, top: groups[0].y, total: undefined }
  }
  if (applied !== date || heading.some(row => /^(?:发送人|群成员|搜索关键词|关键词|类型)[:：].+/.test(label(row)))) return
  const countLabel = /^(?:共|找到|共找到)(\d{1,5})条(?:聊天)?记录$/
  if (query.some(row => !candidates.includes(row) && !countLabel.test(label(row)) &&
    !/^(?:搜索|搜索聊天记录|查找聊天内容|发送日期[:：]?)$/.test(label(row)))) return
  const totals = heading.flatMap(row => {
    const count = countLabel.exec(label(row))
    return count ? [Number(count[1])] : []
  })
  return { total: totals.length === 1 ? totals[0] : undefined, yearConfirmed: /^\d{4}/.test(raw ?? '') }
}

export function visualWeixinEmptyDay(lines: OcrLine[], width: number, height: number, date: string) {
  const verified = visualWeixinDateResult(lines, width, height, date)
  if (!verified?.yearConfirmed || verified.total && verified.total > 0) return false
  const view = lines.filter(row => row.y > height * .22 && row.y + row.height < height - 14)
  const banners = view.filter(row => row.y < height * .74 && Math.abs(row.x + row.width / 2 - width / 2) < width * .22 &&
    isEmptyHistoryLabel(row.text))
  return banners.length === 1 && view.every(row => row === banners[0])
}

export function visualStamp(text: string, now: Date) {
  const value = text.replace(hanSpaces, '').replace(/(?<=\d)\s*[:：﹕∶·・]\s*(?=\d)/g, ':')
    .replace(/(?<=\d)\s+(?=\d)/g, '')
    .replace(/\s*([年月日])\s*/g, '$1')
  const clock = absoluteStamp.exec(value)
  if (!clock) return undefined
  const [, exact, relative, short, period, hour, minute, second] = clock
  const week = short && /^(?:星期|周)([日天一二三四五六])$/.exec(short)
  const monthDay = short && /^(\d{1,2})月(\d{1,2})日$/.exec(short)
  const weekday = week ? '日一二三四五六'.indexOf(week[1].replace('天', '日')) : undefined
  const elapsed = weekday !== undefined ? (now.getDay() - weekday + 7) % 7 || 7
    : relative === '昨天' ? 1 : relative === '前天' ? 2 : 0
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - elapsed)
  const year = monthDay && (+monthDay[1] > now.getMonth() + 1 || +monthDay[1] === now.getMonth() + 1 && +monthDay[2] > now.getDate())
    ? now.getFullYear() - 1 : now.getFullYear()
  const day = exact ? calendarDay(exact) : monthDay ? calendarDay(`${year}-${monthDay[1]}-${monthDay[2]}`)
    : [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
  let hours = Number(hour)
  if (period && /中午|下午|晚上/.test(period) && hours < 12) hours += 12
  if (period === '上午' && hours === 12) hours = 0
  if (!day || hours >= 24 || Number(minute) >= 60 || second !== undefined && Number(second) >= 60) return undefined
  return `${day} ${String(hours).padStart(2, '0')}:${minute}${second ? ':' + second : ''}`
}

const weixinLabel = (raw: string) => raw.replace(/\s+/g, '')
const weixinHeadingDistance = (anchor: OcrLine) => Math.max(4, anchor.height * .35)

export function weixinMainHeader(lines: OcrLine[], width: number, height: number, scope: Pick<ChatScope, 'chat' | 'kind'>) {
  const end = Math.min(125, Math.max(102, height * .108))
  const header = lines.filter(line => line.y + line.height <= end && line.x > width * .21 && line.x < width * .48)
  const name = weixinLabel(scope.chat)
  const names = header.map(line => weixinLabel(line.text))
  const withoutCount = (label: string) => label.replace(/[（(]\d{1,5}[）)]$/, '')
  const exact = names.filter(label => label === name || scope.kind === 'group' && withoutCount(label) === name)
  if (exact.length === 1) return 'exact'
  if (exact.length || scope.kind !== 'group' || name.length < 6) return
  // An OCR candidate may open the history window. Its title still has to verify the conversation.
  const probable = names.filter(label => withoutCount(label) !== label && weixinOcrName(withoutCount(label), name))
  if (probable.length === 1) return 'candidate'
}

export function weixinOcrName(observed: string, expected: string) {
  const chars = [...observed], name = [...expected]
  return chars.length === name.length && name.every((char, index) => char === chars[index] ||
    char === 'I' && /[A-Z]/.test(name[index - 1] ?? '') && /^[|丨》l]$/.test(chars[index]) ||
    /[①-⑳]/.test(char) && /^[@©◎]$/.test(chars[index]))
}

export function visualChatTranscript(lines: OcrLine[], width: number, height: number, scope: ChatScope, now = new Date()) {
  if (weixinMainHeader(lines, width, height, scope) !== 'exact') {
    throw new AppError('CLIENT', '未能从客户端顶部核对会话名称。请在所选会话的记录窗口复制或导出。')
  }
  const ordered = lines.map(line => ({ ...line, text: line.text.replace(hanSpaces, '').trim() })).sort((a, b) => a.y - b.y || a.x - b.x)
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

export type WeixinVoice = { y: number; height: number; duration: number }

export function weixinLocateLink(lines: OcrLine[], width: number, height: number) {
  const choices = lines.filter(line => /^定位到聊天(?:位置)?$/.test(line.text.replace(/\s/g, '')) &&
    line.x >= 0 && line.y >= 0 && line.x + line.width <= width && line.y + line.height <= height)
  if (choices.length === 1) return choices[0]
}

function weixinJoinNotice(line: OcrLine, width: number) {
  if (line.x < width * .22 || Math.abs(line.x + line.width / 2 - width / 2) > width * .08) return false
  const text = weixinLabel(line.text.normalize('NFKC')).replace(/[“”「」]/g, '"')
  // OCR can drop the leading inviter. The quoted member and the stock ending still have to survive.
  return /^(?:[^"。！？]{1,24}|(?:"[^"]{1,36}")?邀请)?"[^"。！？]{1,36}"加入了?群聊[。.]?$/.test(text) ||
    /^"[^"。！？]{1,36}"通过扫描(?:了)?[^。！？]{0,40}二维码加入了?群聊[。.]?$/.test(text)
}

export function visualWeixinHistory(lines: OcrLine[], width: number, height: number, scope: ChatScope,
  now = new Date(), bodyLines: OcrLine[] = [], voices: WeixinVoice[] = [], date?: string) {
  const view = lines.map(line => ({ ...line, text: line.text.replace(hanSpaces, '').trim() }))
    .filter(line => line.y > height * .225 && line.y + line.height < height - 14)
    .sort((a, b) => a.y - b.y)
  const notices = scope.kind === 'group' ? view.filter(line => weixinJoinNotice(line, width) &&
    !view.some(other => other !== line && Math.abs(other.y - line.y) < line.height / 2)) : []
  const anchors = view.filter(line => !notices.includes(line) && line.x > width * .65 && line.x + line.width < width * .98 &&
    /\d\s*[:：﹕∶·・]|(?:今天|昨天|前天|星期|\d\s*[年月日])/.test(line.text))
  const left = view.filter(line => line.x > width * .095 && line.x < width * .48)
  const rows: ChatMessage[] = []
  const cardSpots: { id: string; x: number; y: number; bottom: number }[] = []
  const voiceSpots: { id: string; y: number; top: number; bottom: number }[] = []
  let unknownSenders = 0
  let unresolved = 0
  let emojis = 0
  const activityDays = new Set<string>()
  for (const [index, anchor] of anchors.entries()) {
    const time = visualStamp(anchor.text, now)
    if (!time) { unresolved++; continue }
    const at = messageTime(time, scope)
    if (!at) continue
    activityDays.add(at.slice(0, 10))
    const heading = left.filter(line => Math.abs(line.y - anchor.y) <= weixinHeadingDistance(anchor))
    const next = Math.min(anchors[index + 1]?.y ?? height,
      notices.find(line => line.y > anchor.y)?.y ?? height)
    const insideBody = (line: OcrLine) => line.y > anchor.y + anchor.height && line.y + line.height < next - 5
    const text = left.filter(insideBody)
    const body = text.length ? text : bodyLines.filter(insideBody).sort((a, b) => a.y - b.y || a.x - b.x)
    const voice = voices.filter(bubble => bubble.y >= anchor.y + anchor.height && bubble.y - anchor.y < bubble.height &&
      bubble.y + bubble.height < next)
    const message = transcriptMessage(at, heading.length === 1 ? heading[0].text.replace(/\s+/g, ' ') : '', voice.length === 1
      ? `[语音 ${voice[0].duration}秒]` : body.map(line => line.text.replace(/[\r\n\t]/g, ' ')).join('\n'), time)
    if (!message) { emojis++; continue }
    if (!message.text) message.issue = unreadWeixinBody
    if (message.sender === '发送人待确认') unknownSenders++
    if (message.kind === 'text' && message.sender !== '发送人待确认' && body.length) {
      cardSpots.push({ id: message.id, x: body[0].x, y: body[0].y, bottom: next })
    }
    if (voice.length === 1) voiceSpots.push({ id: message.id, y: voice[0].y, top: anchor.y + anchor.height, bottom: next })
    rows.push(message)
  }
  const layout = anchors.map(anchor => anchor.y).join(',')
  const resultCountSafe = unresolved === 0 && emojis === 0 &&
    rows.every(row => !!row.text && !row.issue && row.sender !== '发送人待确认')
  let systemDay: { layout: string; complete: boolean } | undefined
  if (date && notices.length && resultCountSafe && !activityDays.has(date)) {
    const result = visualWeixinDateResult(lines, width, height, date)
    const key = (group: OcrLine[]) => JSON.stringify(group.map(line => [line.y, weixinLabel(line.text)]))
    if (result?.yearConfirmed && !anchors.length && !voices.length &&
      lines.filter(line => line.y > (result.top ?? height * .22))
        .every(line => notices.some(notice => notice.y === line.y && notice.x === line.x)) &&
      (result.total === undefined || result.total === notices.length)) {
      systemDay = { layout: key(notices), complete: result.total === notices.length }
    } else if ((result?.yearConfirmed || visualWeixinDatePill(lines, width, height)) && anchors.length === rows.length) {
      const next = rows.findIndex(row => row.at.slice(0, 10) > date)
      const day = Date.parse(date)
      if (next > 0 && Date.parse(rows[next - 1].at.slice(0, 10)) === day - 86_400_000 &&
        Date.parse(rows[next].at.slice(0, 10)) === day + 86_400_000 &&
        rows.every((row, i) => !i || rows[i - 1].at <= row.at)) {
        const between = notices.filter(line => line.y > anchors[next - 1].y && line.y < anchors[next].y)
        const nextHeading = anchors[next].y - weixinHeadingDistance(anchors[next])
        if (between.length && view.filter(line => line.y >= between[0].y && line.y < nextHeading)
          .every(line => between.includes(line)) && !voices.some(voice => voice.y >= between[0].y && voice.y < anchors[next].y) &&
          (result?.total === undefined || result.total === between.length)) {
          systemDay = { layout: key(between), complete: true }
        }
      }
    }
  }
  return { rows, cardSpots, voiceSpots, activityDays, layout, coverageSafe: false, resultCountSafe, systemDay, issues: [
    '已读取当前微信记录窗口内能识别时间的消息，请核对未加载记录与媒体。',
    ...(unknownSenders ? [`${unknownSenders} 条消息的发送人待确认。`] : []),
    ...(unresolved ? [`${unresolved} 个时间位置未能确认日期或时间，分隔相邻消息。`] : []),
    ...(emojis ? [`已略过 ${emojis} 条表情包。`] : []),
  ] }
}
