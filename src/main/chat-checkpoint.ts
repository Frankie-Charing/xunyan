import { createHash } from 'node:crypto'
import { lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { ChatCoverage, ChatMessage, ChatProgress, ChatScope } from '../shared/chat.js'
import type { Actor } from '../shared/types.js'
import { validateScope } from './chat-transcript.js'

export const checkpointLifetime = 7 * 86_400_000

export type ChatEntry = ChatMessage & {
  image?: string; picture?: { path: string; mime: string }; supplemental?: string
  articles?: { url: string; text: string }[]; linkGaps?: string[]
}
export type ChatOptions = { instructions: string; actor: Actor; prompt: string; target?: { id: string; revision: number } }
export type ChatJournal = {
  runId?: string
  account?: string
  completed: { digest: string; facts: { text: string; links: string[]; times: string[] }[] }[]
}
export type ChatCheckpoint = {
  version: 1; projectId: string; scope: ChatScope; touched: number; entries: ChatEntry[]; status: ChatProgress
  options?: ChatOptions; media: boolean; stage: 'reading' | 'organizing'; held: boolean; journal: ChatJournal
  coverage: ChatCoverage[]; shareCheckFailed: boolean
  approval?: { ids: string[]; gaps: string[]; accepted: string[] }
}

const picturePath = (directory: string, path: string) => {
  const name = relative(directory, path)
  return name && !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep) ? name : undefined
}

const day = z.object({ at: z.string(), state: z.enum(['verified', 'empty', 'partial', 'observed', 'failed', 'unknown']), count: z.number(),
  evidence: z.enum(['calendar', 'client-empty', 'system-only', 'client-count', 'client-ends', 'sequence', 'conflict']).optional() })
const state = z.object({
  version: z.literal(1), projectId: z.string().min(1), touched: z.number().int().positive(),
  scope: z.object({ platform: z.enum(['qq', 'wechat']), kind: z.enum(['group', 'private']), chat: z.string(), start: z.string(), end: z.string() }),
  entries: z.array(z.looseObject({ id: z.string(), at: z.string(), sender: z.string(), text: z.string(),
    kind: z.enum(['text', 'voice', 'image', 'file', 'share']), picture: z.object({ path: z.string(), mime: z.string() }).optional() })).max(9000),
  status: z.looseObject({ phase: z.enum(['reading', 'paused', 'incomplete', 'organizing', 'limited', 'done', 'failed']),
    count: z.number(), pages: z.number(), media: z.number(), issues: z.array(z.string()), coverage: z.array(day) }),
  coverage: z.array(day),
  options: z.object({ instructions: z.string(), actor: z.enum(['你', '内置 Codex', '外部 Codex']), prompt: z.string(),
    target: z.object({ id: z.string(), revision: z.number().int() }).optional() }).optional(),
  media: z.boolean(), stage: z.enum(['reading', 'organizing']), held: z.boolean(), shareCheckFailed: z.boolean(),
  approval: z.object({ ids: z.array(z.string()).max(600), gaps: z.array(z.string()), accepted: z.array(z.string()) }).optional(),
  journal: z.object({ runId: z.string().optional(), account: z.string().optional(), completed: z.array(z.object({
    digest: z.string(), facts: z.array(z.object({ text: z.string(), links: z.array(z.string()), times: z.array(z.string()) })),
  })) }),
})

export function chatInputDigest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export async function loadChatCheckpoint(directory: string): Promise<ChatCheckpoint | undefined> {
  const path = join(directory, 'checkpoint.json')
  const file = await lstat(path).catch(() => undefined)
  if (!file?.isFile() || file.isSymbolicLink()) return
  const checked = state.safeParse(JSON.parse(await readFile(path, 'utf8')))
  if (!checked.success || checked.data.touched + checkpointLifetime <= Date.now()) return
  const value = checked.data as ChatCheckpoint
  validateScope(value.scope)
  const root = await realpath(directory)
  for (const row of value.entries) {
    if (!row.picture) continue
    const stored = row.picture.path
    const resolved = isAbsolute(stored) ? undefined : await realpath(resolve(root, stored)).catch(() => undefined)
    if (resolved && picturePath(root, resolved) && (await lstat(resolved)).isFile()) row.picture.path = resolved
    else {
      row.picture = undefined
      row.issue = '暂存图片不可读，请重新补取。'
    }
  }
  return value
}

export async function writeChatCheckpoint(directory: string, checkpoint: ChatCheckpoint) {
  const entries = checkpoint.entries.map(row => {
    if (!row.picture) return row
    const path = picturePath(directory, row.picture.path)
    if (!path) throw new Error('Invalid batch picture path')
    return { ...row, picture: { ...row.picture, path } }
  })
  const payload = JSON.stringify({ ...checkpoint, entries })
  const temporary = join(directory, 'checkpoint.next')
  const file = await open(temporary, 'wx', 0o600).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
    await rm(temporary, { force: true })
    return open(temporary, 'wx', 0o600)
  })
  try {
    await file.writeFile(payload)
    await file.sync()
    await file.close()
    await rename(temporary, join(directory, 'checkpoint.json'))
  } finally {
    await file.close().catch(() => {})
    await rm(temporary, { force: true })
  }
}
