import type { ChatCoverage, ChatMessage, ChatPlatform, ChatScope } from '../shared/chat.js'

export function chatKey(row: ChatMessage) {
  return JSON.stringify([row.at, row.sender, row.kind, row.text, row.url])
}

export function pageRowKey(row: ChatMessage) {
  const body = row.text.replace(/\r\n?/gu, '\n').trim()
    .replace(/(?<=\p{Script=Han}) *\n *(?=\p{Script=Han})/gu, '')
    .replace(/(?<=\p{L})\n(?=\p{L})/gu, ' ')
  return chatKey({ ...row, text: body })
}

// A replay may see only part of a day. Retain the strongest observed multiplicity of each message.
export function reconcileChatRows(before: ChatMessage[], observed: ChatMessage[]) {
  const groups = new Map<string, Map<string, number>>()
  for (const row of before) {
    const key = pageRowKey({ ...row, url: undefined })
    const group = groups.get(key) ?? new Map<string, number>()
    const url = row.url ?? ''
    group.set(url, (group.get(url) ?? 0) + 1)
    groups.set(key, group)
  }
  const additions = new Set<ChatMessage>()
  for (const row of [...observed.filter(row => row.url), ...observed.filter(row => !row.url)]) {
    const key = pageRowKey({ ...row, url: undefined })
    const group = groups.get(key)
    const url = row.url ?? ''
    const slot = group?.has(url) ? url : group?.has('') ? '' : !url ? group?.keys().next().value : undefined
    if (!group || slot === undefined) additions.add(row)
    else {
      const count = group.get(slot)!
      if (count === 1) group.delete(slot)
      else group.set(slot, count - 1)
    }
  }
  return observed.filter(row => additions.has(row))
}

function anchorKey(row: ChatMessage, key: string) {
  const body = row.text.trim().replace(/^\[[^\]]+\]\s*/, '')
  return !row.issue && (row.kind === 'text' && body && row.sender && row.sender !== '发送人待确认' ||
    row.kind !== 'text' && (row.url || row.attachment || /\.[a-z\d]{2,8}$/i.test(body))) ? key : undefined
}

export function chronologicalDays(days: string[]) {
  let order = 0
  for (let index = 1; index < days.length; index++) {
    const move = days[index] < days[index - 1] ? -1 : days[index] > days[index - 1] ? 1 : 0
    if (move && order && move !== order) return false
    if (move) order = move
  }
  return true
}

export function mergeChatPage(previous: ChatMessage[], next: ChatMessage[], platform?: ChatPlatform): {
  rows: ChatMessage[]; state: 'first' | 'unchanged' | 'overlap' | 'uncertain'; joined?: ChatMessage[]
} {
  if (!previous.length) return { rows: next, state: 'first', joined: next }
  const before = previous.map(pageRowKey)
  const after = next.map(pageRowKey)
  if (before.length === after.length && before.every((value, index) => value === after[index])) {
    return { rows: [], state: 'unchanged', joined: previous }
  }
  const beforeAnchors = previous.map((row, index) => anchorKey(row, before[index]))
  const afterAnchors = next.map((row, index) => anchorKey(row, after[index]))
  const separateAnchors = (keys: (string | undefined)[]) => new Set(keys.filter(Boolean)).size >= 2
  function positions(shorter: string[], longer: string[], anchors: (string | undefined)[]) {
    if (shorter.length < 2 || !separateAnchors(anchors)) return []
    const result: number[] = []
    for (let index = 0; index <= longer.length - shorter.length; index++) {
      if (shorter.every((value, offset) => value === longer[index + offset])) result.push(index)
    }
    return result
  }
  if (before.length < after.length) {
    const found = positions(before, after, beforeAnchors)
    if (found.length === 1) return { rows: [...next.slice(0, found[0]), ...next.slice(found[0] + before.length)], state: 'overlap', joined: next }
  } else if (after.length < before.length && positions(after, before, afterAnchors).length === 1) {
    return { rows: [], state: 'overlap', joined: previous }
  }
  const matches: { rows: ChatMessage[]; joined: ChatMessage[] }[] = []
  for (let n = 2; n <= Math.min(before.length, after.length); n++) {
    if (separateAnchors(afterAnchors.slice(0, n)) && before.slice(-n).every((value, index) => value === after[index])) {
      const rows = next.slice(n)
      matches.push({ rows, joined: [...previous, ...rows] })
    }
    if (separateAnchors(afterAnchors.slice(-n)) && after.slice(-n).every((value, index) => value === before[index])) {
      const rows = next.slice(0, -n)
      matches.push({ rows, joined: [...rows, ...previous] })
    }
  }
  if (matches.length === 1) return { ...matches[0], state: 'overlap' }
  if (!matches.length && platform === 'qq') {
    // QQ can collapse the time and sender in a row as it leaves the visible area.
    const coarse = (row: ChatMessage) => pageRowKey({ ...row, at: row.at.slice(0, 10), sender: '' })
    const left = previous.map(coarse), right = next.map(coarse)
    const unique = (keys: string[]) => {
      const index = new Map<string, number>()
      for (const [position, key] of keys.entries()) index.set(key, index.has(key) ? -1 : position)
      return index
    }
    const leftIndex = unique(left), rightIndex = unique(right)
    const offsets = new Set<number>()
    for (const [j, row] of next.entries()) {
      const key = right[j], i = leftIndex.get(key) ?? -1
      if (row.kind === 'text' && row.text.trim() && i >= 0 && rightIndex.get(key) === j) offsets.add(i - j)
    }
    const aligned = [...offsets].filter(offset => {
      const start = Math.max(0, offset), end = Math.min(previous.length, offset + next.length)
      let anchors = 0, exact = 0
      for (let i = start; i < end; i++) {
        const j = i - offset, a = previous[i], b = next[j]
        const same = before[i] === after[j]
        if (!same && (a.kind !== 'text' || left[i] !== right[j] || a.at.includes('T') && b.at.includes('T') && a.at !== b.at ||
          a.sender !== b.sender && a.sender !== '发送人待确认' && b.sender !== '发送人待确认')) return false
        if (a.kind === 'text' && a.text.trim() && !a.issue && !b.issue && leftIndex.get(left[i]) === i && rightIndex.get(right[j]) === j) {
          anchors++
          if (same && a.sender && a.sender !== '发送人待确认') exact++
        }
      }
      return anchors >= 3 && exact >= 1
    })
    if (aligned.length === 1) {
      const offset = aligned[0]
      const prefix = next.slice(0, Math.max(0, -offset))
      const suffix = next.slice(Math.max(0, previous.length - offset))
      return { rows: [...prefix, ...suffix], joined: [...prefix, ...previous, ...suffix], state: 'overlap' }
    }
  }
  // shortcut: ambiguous pages stop coverage verification, add stable client message IDs when available
  return { rows: next, state: 'uncertain' }
}

export type ChatDayEvidence = {
  emptyDays?: ReadonlySet<string>
  clientEmptyDays?: ReadonlySet<string>
  systemOnlyDays?: ReadonlySet<string>
  clientCountDays?: ReadonlyMap<string, number>
  clientEndDays?: ReadonlySet<string>
  activityDays?: ReadonlySet<string>
  failedDays?: ReadonlySet<string>
  spans?: { lower: string; upper: string }[]
  omittedDays?: ReadonlySet<string>
}

export function dayEvidence(at: string, evidence?: ChatDayEvidence, wholeRange = false, hasRows = false): ChatCoverage['evidence'] {
  const calendar = evidence?.emptyDays?.has(at)
  const client = wholeRange || evidence?.clientEmptyDays?.has(at)
  const systemOnly = evidence?.systemOnlyDays?.has(at)
  if ((calendar || client || systemOnly) && (hasRows || evidence?.activityDays?.has(at))) return 'conflict'
  if (evidence?.omittedDays?.has(at)) return undefined
  if (systemOnly) return 'system-only'
  if (calendar) return 'calendar'
  if (client) return 'client-empty'
  if (evidence?.clientEndDays?.has(at) && (hasRows || evidence.activityDays?.has(at))) return 'client-ends'
  if (evidence?.spans?.some(span => span.lower < at && at < span.upper)) return 'sequence'
}

export function coverageFor(scope: ChatScope, rows: ChatMessage[], rangeEmpty: boolean, evidence?: ChatDayEvidence): ChatCoverage[] {
  const days = new Map<string, number>()
  for (const row of rows) {
    const day = row.at.slice(0, 10)
    days.set(day, (days.get(day) ?? 0) + 1)
  }
  const result: ChatCoverage[] = []
  for (const date = new Date(scope.start + 'T00:00:00Z'); result.length < 370; date.setUTCDate(date.getUTCDate() + 1)) {
    const at = date.toISOString().slice(0, 10)
    if (at > scope.end) break
    const count = days.get(at) ?? 0
    const source = dayEvidence(at, evidence, rangeEmpty, count > 0)
    const total = evidence?.clientCountDays?.get(at)
    const counted = source !== 'conflict' && !evidence?.omittedDays?.has(at) && total !== undefined && total > 0 && total === count
    const observed = !!count || evidence?.activityDays?.has(at)
    const complete = counted || total === undefined && !!source && source !== 'conflict'
    result.push({ at, count, state: count ? complete ? 'verified' : 'partial'
      : observed ? 'observed' : complete ? 'empty' : evidence?.failedDays?.has(at) ? 'failed' : 'unknown',
    ...(counted ? { evidence: 'client-count' as const } : source ? { evidence: source } : {}) })
    if (at === scope.end) break
  }
  return result
}
