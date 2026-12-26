import type { ChatCoverage, ChatMessage, ChatScope } from '../shared/chat.js'

export function chatKey(row: ChatMessage) {
  return JSON.stringify([row.at, row.sender, row.kind, row.text, row.url])
}

export function mergeChatPage(previous: ChatMessage[], next: ChatMessage[]) {
  if (!previous.length) return { rows: next, state: 'first' as const }
  const before = previous.map(chatKey)
  const after = next.map(chatKey)
  if (before.length === after.length && before.every((value, index) => value === after[index])) {
    return { rows: [], state: 'unchanged' as const }
  }
  const matches: ChatMessage[][] = []
  for (let n = 2; n <= Math.min(before.length, after.length); n++) {
    if (new Set(after.slice(0, n)).size > 1 && before.slice(-n).every((value, index) => value === after[index])) {
      matches.push(next.slice(n))
    }
    if (new Set(after.slice(-n)).size > 1 && after.slice(-n).every((value, index) => value === before[index])) {
      matches.push(next.slice(0, -n))
    }
  }
  if (matches.length === 1) return { rows: matches[0], state: 'overlap' as const }
  // shortcut: ambiguous pages stop coverage verification, add stable client message IDs when available
  return { rows: next, state: 'uncertain' as const }
}

export function coverageFor(scope: ChatScope, rows: ChatMessage[], verified: boolean, limit = 370): ChatCoverage[] {
  const days = new Map<string, number>()
  for (const row of rows) {
    const day = row.at.slice(0, 10)
    days.set(day, (days.get(day) ?? 0) + 1)
  }
  const result: ChatCoverage[] = []
  for (const date = new Date(scope.start + 'T00:00:00Z'); result.length < limit; date.setUTCDate(date.getUTCDate() + 1)) {
    const at = date.toISOString().slice(0, 10)
    if (at > scope.end) break
    const count = days.get(at) ?? 0
    result.push({ at, count, state: verified ? count ? 'verified' : 'empty' : count ? 'partial' : 'unknown' })
    if (at === scope.end) break
  }
  return result
}
