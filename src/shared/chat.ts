export type ChatPlatform = 'qq' | 'wechat'
export type ChatKind = 'group' | 'private'
export type MessageKind = 'text' | 'voice' | 'image' | 'file' | 'share'
export type ChatCoverage = { at: string; state: 'verified' | 'empty' | 'partial' | 'unknown'; count: number }
export interface ChatProgress {
  phase: 'reading' | 'paused' | 'organizing' | 'done' | 'failed'
  count: number; media: number; pages: number; issues: string[]; coverage: ChatCoverage[]
  first?: string; last?: string
  usage?: { inputTokens: number; outputTokens: number }
  pictures?: { id: string; label: string; quality: 'original' | 'thumbnail' }[]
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
  entries: { id: string; at: string; sender: string; kind: MessageKind; text: string; url?: string; image?: string }[]
}
