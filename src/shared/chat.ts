export type ChatPlatform = 'qq' | 'wechat'
export type ChatKind = 'group' | 'private'
export type MessageKind = 'text' | 'voice' | 'image' | 'file' | 'share'
export const chatSourceTarget = '#xunyan-source'
export type ChatCoverage = {
  at: string; state: 'verified' | 'empty' | 'partial' | 'observed' | 'failed' | 'unknown'; count: number
  evidence?: 'calendar' | 'client-empty' | 'system-only' | 'client-count' | 'client-ends' | 'sequence' | 'conflict'
}
export type ChatGap = { id: string; at?: string; messageId?: string; label: string; reason: string }
export interface ChatProgress {
  phase: 'reading' | 'paused' | 'incomplete' | 'organizing' | 'limited' | 'done' | 'failed'
  count: number; media: number; pages: number; issues: string[]; coverage: ChatCoverage[]
  usable?: number
  links?: { found: number; read: number }
  first?: string; last?: string
  error?: { code: string; message: string }
  usage?: { inputTokens: number; outputTokens: number }
  pictures?: { id: string; label: string; quality: 'original' | 'thumbnail' }[]
  gaps?: ChatGap[]
  expiresAt?: number
  extracted?: number
  nextQuotaCheck?: number
  mediaEnabled?: boolean
}

export interface ChatScope { platform: ChatPlatform; chat: string; kind: ChatKind; start: string; end: string }
export interface ChatCandidate { name: string; kind?: ChatKind }
export interface ChatMessage {
  id: string; at: string; sender: string; kind: MessageKind; text: string; url?: string; duration?: number
  attachment?: string; hasImage?: boolean; issue?: string
  transcript?: string
  imageQuality?: 'original' | 'thumbnail'
  timePrecision?: 'day' | 'minute' | 'second'
}
export function chatTime(row: Pick<ChatMessage, 'at' | 'timePrecision'>) {
  return row.timePrecision === 'minute' ? row.at.slice(0, 16) : row.at
}
export interface ChatPreview {
  scope: ChatScope; messages: ChatMessage[]; issues: string[]; first?: string; last?: string
}
export interface ChatCheck {
  token: string; usable: number; images: number; issues: string[];
  gaps?: ChatGap[]
  entries: { id: string; at: string; sender: string; kind: MessageKind; text: string; url?: string; image?: string }[]
}
