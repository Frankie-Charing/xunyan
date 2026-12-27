import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { chatTime, type ChatCheck, type ChatCoverage, type ChatGap, type ChatMessage, type ChatPreview, type ChatProgress, type ChatScope, type MessageKind } from '../shared/chat.js'
import { ChatDesktop, protectChatDirectory } from './chat-desktop.js'
import { coverageFor, pageRowKey, reconcileChatRows } from './chat-pages.js'
import { checkpointLifetime, loadChatCheckpoint, writeChatCheckpoint, type ChatCheckpoint, type ChatEntry, type ChatJournal, type ChatOptions } from './chat-checkpoint.js'
import type { ChatQuota } from './codex.js'
import { ChatMedia, audioExtensions } from './chat-media.js'
import { chatLinks, importTranscript, messageTime, unreadWeixinBody, validateScope } from './chat-transcript.js'
import { extractAttachment } from './documents.js'
import { clippedPublicArticle, publicUrl, readPublicLink } from './public-links.js'
import { AppError } from './store.js'

type Article = { url: string; text: string }
type Entry = ChatEntry
type Checked = ChatCheck & { prepared: string; data: string[] }
type Recording = { path: string; directory: string; message: string; child: ChildProcessWithoutNullStreams; done: Promise<number> }
type Session = {
  scope: ChatScope; directory: string; controller: AbortController; desktop: ChatDesktop; entries: Entry[]; issues: string[];
  links: Map<string, { text: string; issue?: string }>;
  check?: Checked; pending?: Promise<unknown>; recording?: Recording; writing?: Promise<void>
  auto?: AutoBatch
}
type AutoBatch = {
  cursor?: Parameters<ChatDesktop['scan']>[2]; candidate: boolean; status: ChatProgress; organize?: Organize; options?: ChatOptions; media: boolean
  touched: number; stage: ChatCheckpoint['stage']; coverage: ChatCoverage[]; shareCheckFailed: boolean; mediaQueue: Entry[]
  journal: ChatJournal; held: boolean; restored?: boolean; replay?: ReadonlySet<string>; pagesBefore?: number
  approval?: ChatCheckpoint['approval']
}
type Organize = (batches: AsyncIterable<ChatCheck['entries']>, gaps: string[], signal: AbortSignal) =>
  Promise<{ saved: boolean; updated: boolean; usage?: ChatProgress['usage'] }>
type Backend = {
  exists: (projectId: string) => boolean
  quota: () => Promise<ChatQuota>
  receipt?: (projectId: string, runId: string) => { saved: boolean; updated: boolean } | undefined
  organize: (projectId: string, scope: ChatScope, options: ChatOptions, journal: ChatJournal, save: () => Promise<void>,
    ...args: Parameters<Organize>) => ReturnType<Organize>
}
type MessageInput = { at: string; sender: string; kind: MessageKind; text: string; url?: string; duration?: number; transcript?: string }
const mediaFile = /\.(png|jpe?g|webp|pdf|docx|xlsx|pptx|md|txt|csv|tsv|json|log|xml)$/i
const kindLabel = { text: '消息正文', voice: '语音转写', image: '图片原件', file: '附件正文', share: '分享正文' }
const covered = (day: ChatCoverage) => day.state === 'verified' || day.state === 'empty'

function hasContent(row: Entry) {
  return row.kind === 'text' ? !!row.text.trim() && row.issue !== unreadWeixinBody && row.text !== '[文件或媒体待核]'
    : !!(row.supplemental?.trim() || row.picture || row.image || row.articles?.length || row.kind === 'voice' && row.transcript?.trim())
}

function contentGap(row: Entry) {
  if (row.kind === 'text') return row.issue ?? (hasContent(row) ? undefined : '这条消息正文未读到。')
  if (row.kind === 'share' && row.linkGaps?.length) return row.linkGaps.join(' ')
  if (row.kind === 'image' && row.imageQuality === 'thumbnail') return '只取到缩略图，未取得原图。'
  return row.issue ?? (hasContent(row) ? undefined : `${kindLabel[row.kind]}未取得。`)
}

export class ChatImports {
  private sessions = new Map<string, Session>()
  private autoResults = new Map<string, ChatProgress>()
  private starting = new Set<string>()
  private opening = new Set<ChatScope['platform']>()
  private closing = false
  private checking = false
  readonly media: ChatMedia
  private readonly staging: string
  private readLink = readPublicLink
  constructor(home: string, private root: string, private backend?: Backend) {
    this.staging = join(home, 'chat-staging')
    this.media = new ChatMedia(root, join(home, 'models', 'faster-whisper-small'))
  }

  async initialize() {
    await mkdir(this.staging, { recursive: true })
    if ((await lstat(this.staging)).isSymbolicLink()) throw new AppError('CHAT', '聊天暂存目录不可用。')
    const restored: { directory: string; saved: ChatCheckpoint }[] = []
    for (const entry of await readdir(this.staging, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^batch-[a-f0-9-]{36}$/.test(entry.name)) continue
      const directory = join(this.staging, entry.name)
      const saved = await loadChatCheckpoint(directory).catch(error => {
        if (error instanceof SyntaxError || error instanceof AppError) return undefined
        throw error
      })
      if (saved && (saved.status.phase !== 'done' || !saved.options && saved.entries.length) &&
        (this.backend?.exists(saved.projectId) ?? true)) restored.push({ directory, saved })
      else await rm(directory, { recursive: true, force: true })
    }
    for (const { directory, saved } of restored.sort((a, b) => b.saved.touched - a.saved.touched)) {
      if (this.sessions.has(saved.projectId)) {
        await rm(directory, { recursive: true, force: true })
        continue
      }
      const controller = new AbortController()
      const auto: AutoBatch = { ...saved, candidate: false, mediaQueue: [], restored: true }
      if (auto.status.phase === 'reading' || auto.status.phase === 'organizing') auto.status.phase = 'paused'
      auto.status.expiresAt = auto.touched + checkpointLifetime
      auto.status.extracted = auto.journal.completed.length
      this.sessions.set(saved.projectId, { scope: saved.scope, directory, controller, desktop: new ChatDesktop(directory, controller.signal),
        entries: saved.entries, issues: saved.status.issues, links: new Map(), auto })
    }
  }

  private persist(projectId: string, session: Session, progress = false) {
    const auto = session.auto
    if (!auto || this.sessions.get(projectId) !== session) return Promise.resolve()
    if (progress) auto.touched = Date.now()
    auto.status.expiresAt = auto.touched + checkpointLifetime
    auto.status.extracted = auto.journal.completed.length
    auto.status.mediaEnabled = auto.media
    session.writing = (session.writing?.catch(() => {}) ?? Promise.resolve()).then(() => {
      if (this.sessions.get(projectId) !== session) return
      return writeChatCheckpoint(session.directory, { version: 1, projectId, scope: session.scope, touched: auto.touched,
        entries: session.entries, status: auto.status, options: auto.options, media: auto.media, stage: auto.stage, held: auto.held,
        journal: auto.journal, coverage: auto.coverage, shareCheckFailed: auto.shareCheckFailed, approval: auto.approval })
    })
    return session.writing
  }

  async begin(projectId: string, scope: ChatScope) {
    validateScope(scope)
    const existing = this.sessions.get(projectId)
    if (this.starting.has(projectId) || existing?.pending || existing?.recording) throw new AppError('BUSY', '本项目正在处理聊天批次。')
    if (existing?.auto || existing?.entries.length) throw new AppError('BUSY', '本项目有已读聊天批次，请先核对、续整或清理。')
    this.starting.add(projectId)
    try {
      await this.clear(projectId)
      const directory = join(this.staging, 'batch-' + randomUUID())
      await mkdir(directory)
      try { await protectChatDirectory(directory) }
      catch (error) { await rm(directory, { force: true, recursive: true }); throw error }
      const controller = new AbortController()
      this.sessions.set(projectId, {
        scope: { ...scope, chat: scope.chat.trim() }, directory, controller, desktop: new ChatDesktop(directory, controller.signal),
        entries: [], issues: [], links: new Map(),
      })
      return this.preview(projectId)
    } finally { this.starting.delete(projectId) }
  }

  private session(projectId: string) {
    const session = this.sessions.get(projectId)
    if (!session) throw new AppError('CHAT', '临时聊天批次已清理，请重新选择会话。')
    return session
  }

  private async run<T>(projectId: string, operation: (session: Session) => Promise<T>) {
    const session = this.session(projectId)
    if (session.pending) throw new AppError('BUSY', '本批正在读取，请等待当前操作完成。')
    const task = operation(session)
    session.pending = task
    try { return await task }
    finally { session.pending = undefined }
  }

  preview(projectId: string, includeExtracts = false): ChatPreview | null {
    const session = this.sessions.get(projectId)
    if (!session) return null
    const messages = session.entries.map(({ image, picture, supplemental, articles, linkGaps, ...entry }) => ({
      ...entry, hasImage: !!image || !!picture, transcript: entry.kind === 'voice' ? supplemental ?? entry.transcript : undefined,
      ...(linkGaps?.length ? { issue: linkGaps.join(' ') } : {}),
      ...(includeExtracts && entry.kind !== 'voice' ? { text: [entry.text, supplemental, ...articles?.map(article => article.text) ?? []].filter(Boolean).join('\n') } : {}),
    }))
    return { scope: session.scope, messages, issues: session.issues, first: messages[0]?.at, last: messages.at(-1)?.at }
  }

  async clear(projectId: string) {
    this.autoResults.delete(projectId)
    const session = this.sessions.get(projectId)
    if (!session) return
    this.sessions.delete(projectId)
    session.controller.abort()
    session.recording?.child.kill()
    if (session.recording) await session.recording.done
    await session.pending?.catch(() => {})
    await session.writing?.catch(() => {})
    await rm(session.directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 })
  }

  async close() {
    this.closing = true
    await Promise.all([...this.sessions].map(async ([projectId, session]) => {
      if (!session.auto) return this.clear(projectId)
      session.controller.abort()
      session.recording?.child.kill()
      await session.recording?.done
      await session.pending?.catch(() => {})
      if (this.sessions.get(projectId) === session) await this.persist(projectId, session)
    }))
  }

  get busy() { return [...this.sessions.values()].some(item => item.pending || item.recording) }

  autoStatus(projectId: string) {
    return this.sessions.get(projectId)?.auto?.status ?? this.autoResults.get(projectId) ?? null
  }

  async autoStart(projectId: string, scope: ChatScope, candidate: boolean, organize?: Organize | ChatOptions, media = !!organize) {
    if (this.opening.has(scope.platform) || this.sessions.get(projectId)?.auto ||
      [...this.sessions.values()].some(item => item.scope.platform === scope.platform && item.auto && item.pending)) {
      throw new AppError('BUSY', '该客户端已有自动读取批次。')
    }
    this.opening.add(scope.platform)
    try {
      await this.begin(projectId, scope)
      const session = this.session(projectId)
      session.auto = { candidate, organize: typeof organize === 'function' ? organize : undefined,
        options: typeof organize === 'object' ? organize : undefined, media, mediaQueue: [], stage: 'reading', coverage: [],
        touched: Date.now(), held: false, journal: { completed: [] }, shareCheckFailed: false, status: {
        phase: 'reading', count: 0, media: 0, pages: 0, issues: [], coverage: coverageFor(session.scope, [], false),
      } }
      await this.persist(projectId, session)
      return this.resume(projectId)
    } finally { this.opening.delete(scope.platform) }
  }

  resume(projectId: string, localOnly = false, automatic = false) {
    const session = this.session(projectId)
    const auto = session.auto
    if (this.closing || !auto || session.pending || session.recording || auto.status.phase === 'done' ||
      auto.stage === 'reading' && [...this.sessions.values()].some(other => other !== session && other.scope.platform === session.scope.platform &&
        other.pending && other.auto?.stage === 'reading')) throw new AppError('BUSY', '该批暂不可继续。')
    if (auto.touched + checkpointLifetime <= Date.now()) throw new AppError('CHAT', '该批暂存已到期，请清理后重新读取。')
    if (localOnly && (auto.organize || auto.options || auto.media)) throw new AppError('INPUT', '该批包含媒体处理或整理，请使用原批次对应的续读工具。')
    if (!auto.cursor && auto.stage === 'reading' && auto.coverage.length) {
      auto.replay = new Set(auto.status.coverage.filter(day => auto.shareCheckFailed || !covered(day)).map(day => day.at))
      auto.pagesBefore = auto.status.pages
      auto.candidate = false
    }
    auto.held = false
    auto.restored = false
    auto.status.phase = auto.stage
    auto.status.error = undefined
    session.pending = this.runAuto(projectId, session, auto, automatic)
    return auto.status
  }

  async wake() {
    if (this.closing || this.checking) return
    this.checking = true
    try {
      for (const [projectId, session] of this.sessions) {
        const auto = session.auto
        if (!auto || session.pending || session.recording) continue
        if (auto.touched + checkpointLifetime <= Date.now()) { await this.clear(projectId); continue }
        if (auto.held || auto.status.phase === 'done') continue
        const due = auto.status.nextQuotaCheck
        if ((auto.restored && auto.stage === 'reading' && auto.status.phase !== 'incomplete') ||
          auto.stage === 'organizing' && (auto.restored && auto.status.phase !== 'limited' || due !== undefined && due <= Date.now())) {
          try { this.resume(projectId, false, true) }
          catch (error) { if (!(error instanceof AppError) || error.code !== 'BUSY') throw error }
        }
      }
    } finally { this.checking = false }
  }

  async pause(projectId: string, runId?: string) {
    const session = this.sessions.get(projectId)
    const auto = session?.auto
    if (!session || !auto || runId && auto.journal.runId !== runId) return false
    auto.held = true
    session.controller.abort()
    await session.pending?.catch(() => {})
    if (this.sessions.get(projectId) !== session) return true
    const controller = new AbortController()
    session.controller = controller
    session.desktop = new ChatDesktop(session.directory, controller.signal)
    auto.cursor = undefined
    auto.status.phase = 'paused'
    await this.persist(projectId, session)
    return true
  }

  async image(projectId: string, id: string) {
    return await this.imageData(this.entry(this.session(projectId), id)) ?? null
  }

  private async imageData(row: Entry) {
    return row.picture ? row.picture.mime + (await readFile(row.picture.path)).toString('base64') : row.image
  }

  private async runAuto(projectId: string, session: Session, auto: AutoBatch, automatic: boolean) {
    const { status } = auto
    const signal = session.controller.signal
    const deadline = Date.now() + 300_000
    const organize = auto.organize ?? (auto.options && this.backend ?
      (...args: Parameters<Organize>) => this.backend!.organize(projectId, session.scope, auto.options!, auto.journal,
        () => this.persist(projectId, session, auto.journal.completed.length > (status.extracted ?? 0)), ...args) : undefined)
    const startedParts = auto.journal.completed.length
    const addIssue = (issue: string) => { if (!status.issues.includes(issue) && status.issues.length < 100) status.issues.push(issue) }
    const media = async () => {
      while (auto.mediaQueue.length && Date.now() < deadline) {
        signal.throwIfAborted()
        const row = auto.mediaQueue[0]
        await this.autoMedia(session, row, deadline)
        auto.mediaQueue.shift()
        if (row.issue) addIssue(`${row.at.replace('T', ' ')} ${row.issue}`)
        for (const issue of row.linkGaps ?? []) addIssue(`${row.at.slice(0, 10)} 的分享：${issue}`)
        this.summarize(session, auto)
        await this.persist(projectId, session, !contentGap(row))
      }
      return !auto.mediaQueue.length
    }
    try {
      await this.persist(projectId, session)
      const receipt = auto.journal.runId && this.backend?.receipt?.(projectId, auto.journal.runId)
      if (receipt) {
        status.phase = 'done'
        addIssue(receipt.saved ? receipt.updated ? '已更新指定成稿。' : '已保存新成稿。' : '本批已完成，未保存成稿。')
        return
      }
      if (!automatic && auto.options && !auto.journal.account && auto.stage === 'reading') {
        const quota = await this.backend?.quota().catch((): ChatQuota => ({}))
        if (quota?.account) { auto.journal.account = quota.account; await this.persist(projectId, session) }
      }
      if (auto.stage === 'reading') {
        if (!await media()) { status.phase = 'paused'; return }
        const onPage: Parameters<ChatDesktop['scan']>[3] = async (rows, scan, reconcile) => {
          const page = this.acceptPage(session, auto, rows, scan, reconcile)
          const changed = this.recordCoverage(session, auto, scan)
          for (const row of page) {
            if (row.kind !== 'text' && auto.media) auto.mediaQueue.push(row)
            else if (row.issue) addIssue(`${row.at.replace('T', ' ')} ${row.issue}`)
            if (row.sender === '发送人待确认') addIssue(`${row.at.replace('T', ' ')} 有发送人待核。`)
          }
          this.summarize(session, auto)
          await this.persist(projectId, session, changed || page.length > 0)
          const mediaDone = await media()
          if (!mediaDone) return false
          if (session.entries.length >= 9000) {
            addIssue('临时批次条数达到上限，剩余日期待另起批次。')
            return false
          }
          return true
        }
        if (!auto.replay || auto.replay.size) {
          const result = await session.desktop.scan(session.scope, auto.candidate, auto.cursor, onPage, deadline, auto.media, auto.replay)
          auto.cursor = result.paused ? result.state : undefined
          for (const issue of result.state.issues) addIssue(issue)
          if (result.state.shareCheckFailed) auto.shareCheckFailed = true
          else if (auto.shareCheckFailed && auto.replay && !result.paused) {
            const audited = coverageFor(session.scope, session.entries, false, result.state)
            auto.shareCheckFailed = audited.some(day => auto.replay!.has(day.at) && !covered(day))
          }
          const changed = this.recordCoverage(session, auto, result.state)
          this.summarize(session, auto)
          await this.persist(projectId, session, changed)
          if (result.paused && (session.entries.length < 9000 || auto.mediaQueue.length)) { status.phase = 'paused'; return }
        }
        if (auto.media && auto.replay) {
          // Retry remaining media by day after re-binding the original session.
          const retry = session.entries.filter(row => row.kind !== 'text' && contentGap(row))
          await this.retryMedia(projectId, session, auto, retry, deadline)
        }
        auto.replay = undefined
      }
      signal.throwIfAborted()
      const usable = this.summarize(session, auto)
      if (auto.approval && status.gaps?.some(gap => !auto.approval!.accepted.includes(gap.id))) {
        auto.approval = undefined
        auto.stage = 'reading'
        status.phase = 'incomplete'
        status.error = { code: 'CHAT_GAPS_CHANGED', message: '批次出现新的读取缺口，请重新核对。' }
        return
      }
      const rows = auto.approval ? usable.filter(row => auto.approval!.ids.includes(row.id)) : usable
      const error = !auto.approval ? this.batchError(auto, !!organize) : undefined
      if (error) { status.phase = 'incomplete'; status.error = error; auto.stage = 'reading'; return }
      if (!organize) {
        status.phase = 'done'
        addIssue(rows.length || session.entries.length ? '记录已暂存，可核对后提交或清理。' : '所选日期已核实无消息。')
        return
      }
      if (!rows.length) {
        status.phase = 'done'
        addIssue('所选日期已核实无消息，无需生成成稿。')
        return
      }
      auto.stage = status.phase = 'organizing'
      const quota = await this.backend?.quota().catch((): ChatQuota => ({}))
      signal.throwIfAborted()
      status.nextQuotaCheck = undefined
      if (automatic && (!auto.journal.account || quota?.account !== auto.journal.account || quota.allowed !== true)) {
        status.phase = 'limited'
        if (quota?.account && quota.account === auto.journal.account && quota.allowed === false) {
          status.nextQuotaCheck = Math.max(Date.now() + 60_000, quota.nextCheck ?? Date.now() + 300_000)
          status.error = { code: 'CODEX_LIMIT', message: 'Codex 仍受用量限制。额度恢复后将继续整理。' }
        } else status.error = { code: 'CODEX_QUOTA_UNKNOWN', message: '无法确认原 Codex 账号的额度已恢复，请核对后手动继续。' }
        return
      }
      if (!automatic && quota?.account) auto.journal.account = quota.account
      await this.persist(projectId, session)
      const resultDraft = await organize(this.autoBatches(rows), auto.approval?.gaps ?? [], signal)
      status.usage = resultDraft.usage
      status.phase = 'done'
      addIssue(resultDraft.saved ? resultDraft.updated ? '已更新指定成稿。' : '已保存新成稿。' : '没有与整理目标相关的内容，未保存成稿。')
    } catch (error) {
      if (auto.stage === 'reading' && !signal.aborted) auto.cursor = undefined
      status.phase = signal.aborted ? 'paused' : auto.stage === 'organizing' && error instanceof AppError && error.code === 'CODEX_LIMIT' ? 'limited' : 'failed'
      if (!signal.aborted) {
        status.error = status.phase === 'limited' ? { code: 'CODEX_LIMIT', message: 'Codex 已达用量上限。已保留本批，恢复后可继续整理。' }
          : error instanceof AppError ? { code: error.code, message: error.message }
          : { code: 'CHAT_FAILED', message: '自动读取或整理失败，可在官方客户端核对后重试。' }
        if (status.phase === 'limited' && auto.journal.account && (!automatic || auto.journal.completed.length > startedParts)) {
          status.nextQuotaCheck = Date.now() + 60_000
        }
      }
    } finally {
      try {
        if (this.sessions.get(projectId) === session) {
          session.issues = status.issues
          await this.persist(projectId, session)
          if (status.phase === 'done' && (organize || !session.entries.length)) {
            this.sessions.delete(projectId)
            this.autoResults.set(projectId, status)
            status.pictures = undefined
            await rm(session.directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 }).catch(() => {
              addIssue('临时目录未能立即清理，下次启动时将重新清理。')
            })
          }
        }
      } catch {
        status.phase = 'failed'
        status.error = { code: 'CHAT_CHECKPOINT', message: '暂存未能写入。请保留寻雁窗口，检查磁盘后继续。' }
      } finally { session.pending = undefined }
    }
  }

  private acceptPage(session: Session, auto: AutoBatch, rows: ChatMessage[], scan: NonNullable<AutoBatch['cursor']>, reconcile = false) {
    const current = rows.filter(row => row.at.slice(0, 10) >= session.scope.start && row.at.slice(0, 10) <= session.scope.end)
      .map(row => this.withShareCard(session, row))
    const corrected: Entry[] = []
    if (reconcile) {
      for (const row of current) {
        if (row.kind === 'share') {
          const key = pageRowKey({ ...row, kind: 'text', url: undefined })
          const slots = session.entries.filter(item => item.kind === 'text' && pageRowKey(item) === key)
          const visible = current.filter(item => pageRowKey({ ...item, kind: 'text', url: undefined }) === key)
          if (slots.length === 1 && visible.length === 1 && row.sender !== '发送人待确认') {
            Object.assign(slots[0], { ...row, id: slots[0].id, issue: row.issue })
            corrected.push(slots[0])
          }
        }
        if (row.kind !== 'text' || !row.text.trim() || row.sender === '发送人待确认') continue
        const same = (other: ChatMessage) => other.at === row.at && other.sender === row.sender
        if (current.filter(same).length !== 1) continue
        const slots = session.entries.filter(same)
        if (slots.length === 1 && slots[0].issue === unreadWeixinBody) {
          Object.assign(slots[0], { ...row, id: slots[0].id, issue: row.issue, url: row.url })
          corrected.push(slots[0])
        }
      }
    }
    const additions = reconcile ? reconcileChatRows(session.entries, current) : current
    const capacity = 9000 - session.entries.length
    const added = additions.slice(0, capacity)
    for (const row of additions.slice(capacity)) (scan.omittedDays ??= new Set()).add(row.at.slice(0, 10))
    session.entries.push(...added)
    if (reconcile && scan.clientEndDays?.size) {
      // A filtered result cannot certify completeness if it omits an already observed row.
      for (const date of new Set(current.map(row => row.at.slice(0, 10)))) {
        if (scan.clientEndDays.has(date) && current.filter(row => row.at.startsWith(date)).length <
          session.entries.filter(row => row.at.startsWith(date)).length) scan.clientEndDays.delete(date)
      }
    }
    auto.status.pages = (auto.pagesBefore ?? 0) + scan.pages
    return [...added, ...corrected]
  }

  private recordCoverage(session: Session, auto: AutoBatch, scan: NonNullable<AutoBatch['cursor']>) {
    const previous = new Map(auto.coverage.map(day => [day.at, day]))
    const fresh = coverageFor(session.scope, session.entries, scan.rangeEmpty === true, scan)
    auto.coverage = fresh.map(day => {
      const prior = previous.get(day.at)
      if (!prior || day.evidence === 'conflict') return day
      if (prior.state === 'empty' && (day.count || day.state === 'observed') && !covered(day)) return { ...day, evidence: 'conflict' }
      if (covered(prior) && !covered(day) && prior.count === day.count && day.state !== 'observed' && !scan.omittedDays?.has(day.at)) return prior
      return day
    })
    return auto.coverage.some(day => covered(day) && !covered(previous.get(day.at) ?? { ...day, state: 'unknown' }))
  }

  private summarize(session: Session, auto: AutoBatch) {
    const { status } = auto
    const rows = session.entries.filter(hasContent)
    const sorted = [...session.entries].sort((a, b) => a.at.localeCompare(b.at))
    status.count = sorted.length
    status.first = sorted[0]?.at
    status.last = sorted.at(-1)?.at
    status.usable = rows.length
    status.media = rows.filter(row => row.kind !== 'text' && row.kind !== 'share' && !contentGap(row)).length
    const shares = sorted.filter(row => row.kind === 'share')
    status.links = { found: shares.length, read: shares.filter(row => !contentGap(row)).length }
    status.pictures = sorted.filter(row => row.picture || row.image).map(row => ({ id: row.id,
      label: row.attachment ?? '图片', quality: row.imageQuality ?? 'original' }))
    const missingBodies = new Set(sorted.filter(row => row.kind === 'text' && contentGap(row)).map(row => row.at.slice(0, 10)))
    status.coverage = (auto.coverage.length ? auto.coverage : coverageFor(session.scope, sorted, false)).map(day =>
      day.state === 'verified' && missingBodies.has(day.at) ? { ...day, state: 'partial' } : day)
    const gaps: ChatGap[] = status.coverage.filter(day => !covered(day)).map(day => ({ id: `date:${day.at}`, at: day.at,
      label: day.at, reason: day.evidence === 'conflict' ? '空日提示与已读记录冲突。' : '这一天的完整覆盖未核实。' }))
    if (status.coverage.at(-1)?.at !== session.scope.end) gaps.push({ id: 'range', label: '日期范围', reason: '超出逐日核实上限，请拆分日期。' })
    for (const row of sorted) {
      const reason = contentGap(row)
      if (reason) gaps.push({ id: `message:${row.id}`, messageId: row.id, at: row.at.slice(0, 10), label: kindLabel[row.kind], reason })
    }
    if (auto.shareCheckFailed) gaps.push({ id: 'shares', label: '分享卡片', reason: '未能核实是否有遗漏的分享卡片。' })
    status.gaps = gaps
    return rows
  }

  private batchError(auto: AutoBatch, forOrganize: boolean): ChatProgress['error'] {
    const gaps = auto.status.gaps ?? []
    if (gaps.some(gap => gap.id.startsWith('date:') || gap.id === 'range')) {
      return { code: 'COVERAGE', message: '所选日期尚未读全。请补读下方日期。' }
    }
    if (forOrganize && gaps.length) {
      const articles = gaps.some(gap => gap.label === '分享正文' || gap.id === 'shares')
      return { code: articles ? 'ARTICLE_CONTENT' : 'MEDIA_CONTENT',
        message: `还有 ${gaps.length} 项材料待核对，已暂停自动提交。` }
    }
  }

  private async readRetryDay(projectId: string, session: Session, auto: AutoBatch, date: string, deadline: number) {
    const narrow = { ...session.scope, start: date, end: date }
    auto.pagesBefore = auto.status.pages
    const result = await session.desktop.scan(narrow, false, undefined, async (rows, scan) => {
      const added = this.acceptPage(session, auto, rows, scan, true)
      const changed = this.recordCoverage(session, auto, { ...scan, rangeEmpty: false,
        clientEmptyDays: scan.rangeEmpty ? new Set([date]) : scan.clientEmptyDays })
      this.summarize(session, auto)
      await this.persist(projectId, session, changed || added.length > 0)
      return Date.now() < deadline
    }, deadline, auto.media, new Set([date]))
    this.recordCoverage(session, auto, { ...result.state, rangeEmpty: false,
      clientEmptyDays: result.state.rangeEmpty ? new Set([date]) : result.state.clientEmptyDays })
    auto.shareCheckFailed ||= result.state.shareCheckFailed === true
  }

  private async retryMedia(projectId: string, session: Session, auto: AutoBatch, rows: Entry[], deadline: number) {
    let positioned = ''
    for (const [url, result] of session.links) if (result.issue) session.links.delete(url)
    for (const row of rows.sort((a, b) => a.at.localeCompare(b.at))) {
      if (Date.now() >= deadline) return
      const date = row.at.slice(0, 10)
      if (!(row.kind === 'share' && chatLinks(row.text, row.url).length) && positioned !== date) {
        await this.readRetryDay(projectId, session, auto, date, deadline)
        positioned = date
      }
      if (row.kind === 'share' && !row.url) {
        await session.desktop.resolveVisibleWeixinLinks(session.scope, [row])
        row.url ??= session.desktop.weixinShare(row)?.url
      }
      await this.autoMedia(session, row, deadline)
      this.summarize(session, auto)
      await this.persist(projectId, session, !contentGap(row))
    }
  }

  retry(projectId: string, date?: string, messageId?: string) {
    return this.run(projectId, async session => {
      const auto = session.auto
      if (!auto || session.recording || auto.status.phase === 'done' || auto.stage !== 'reading') throw new AppError('CHAT', '当前批次没有可补读的项目。')
      if ([...this.sessions.values()].some(other => other !== session && other.scope.platform === session.scope.platform && other.pending)) {
        throw new AppError('BUSY', '该客户端正在处理另一个批次。')
      }
      const deadline = Date.now() + 60_000
      auto.cursor = undefined
      auto.pagesBefore = auto.status.pages
      try {
        if (messageId) {
          const row = this.entry(session, messageId)
          if (!auto.media) throw new AppError('CHAT', '当前是仅本机读取批次。请在预览中补充已获准的媒体。')
          if (row.kind === 'text') await this.readRetryDay(projectId, session, auto, row.at.slice(0, 10), deadline)
          else await this.retryMedia(projectId, session, auto, [row], deadline)
        } else if (date && messageTime(date, session.scope) === date) await this.readRetryDay(projectId, session, auto, date, deadline)
        else throw new AppError('INPUT', '请选择本批中的日期或消息。')
      } finally {
        this.summarize(session, auto)
        auto.status.phase = 'incomplete'
        auto.status.error = this.batchError(auto, !!(auto.organize || auto.options))
        session.check = undefined
        await this.persist(projectId, session)
      }
      return auto.status
    })
  }

  async submitRetained(projectId: string, options: ChatOptions, checked: ChatCheck) {
    const session = this.session(projectId)
    const auto = session.auto
    if (!auto) return undefined
    if (!this.backend || session.pending || session.recording || session.check?.token !== checked.token) {
      throw new AppError('STALE', '请重新预览并确认当前批次。')
    }
    const ids = checked.entries.map(row => row.id)
    if (!session.entries.some(row => ids.includes(row.id) && hasContent(row))) throw new AppError('CHAT', '所选记录没有可整理的正文或媒体。')
    auto.options = options
    auto.approval = { ids, accepted: (checked.gaps ?? []).map(gap => gap.id),
      gaps: [...new Set([...checked.issues, ...(checked.gaps ?? []).map(gap => `${gap.at ?? ''} ${gap.label}：${gap.reason}`.trim())])] }
    auto.stage = 'organizing'
    auto.status.phase = 'paused'
    session.check = undefined
    return this.resume(projectId)
  }

  async saveEdit(projectId: string, preview: ChatPreview | null) {
    const session = this.session(projectId)
    if (session.auto) {
      session.auto.approval = undefined
      session.auto.stage = 'reading'
      session.auto.status.phase = 'incomplete'
      session.auto.status.nextQuotaCheck = undefined
      this.summarize(session, session.auto)
      session.auto.status.error = this.batchError(session.auto, !!(session.auto.organize || session.auto.options))
      await this.persist(projectId, session, true)
    }
    return preview
  }

  private async *autoBatches(rows: Entry[]) {
    let entries: ChatCheck['entries'] = []
    let size = 0
    let images = 0
    let imageSize = 0
    const usedLinks = new Set<string>()
    for (const row of [...rows].sort((a, b) => a.at.localeCompare(b.at))) {
      const common = { at: chatTime(row), sender: row.sender, kind: row.kind }
      const inputs = [{ ...common, id: row.id, text: [row.text, row.supplemental ?? row.transcript].filter(Boolean).join('\n'),
        url: row.url, image: await this.imageData(row) }]
      for (const article of row.articles ?? []) {
        if (usedLinks.has(article.url)) continue
        usedLinks.add(article.url)
        inputs.push({ ...common, id: `${row.id}-link-${usedLinks.size}`, text: `分享原文\n${article.text}`, url: article.url, image: undefined })
      }
      for (const entry of inputs) {
        const { text, image } = entry
        if (entries.length && (entries.length >= 600 || size + text.length > 110_000 ||
          image && (images >= 8 || imageSize + image.length > 12_000_000))) {
          yield entries
          entries = []; size = 0; images = 0; imageSize = 0
        }
        entries.push(entry)
        size += text.length
        if (image) { images++; imageSize += image.length }
      }
    }
    if (entries.length) yield entries
  }

  private async readArticles(session: Session, row: Entry, deadline: number) {
    const urls = chatLinks(row.text, row.url)
    const previous = new Map(row.articles?.map(article => [article.url, article.text]))
    row.articles = []
    row.linkGaps = []
    if (!urls.length) { row.linkGaps.push('卡片没有取得公开链接，请补原文网址。'); return }
    for (const address of urls) {
      session.controller.signal.throwIfAborted()
      let url: string
      try { url = publicUrl(address).href }
      catch { row.linkGaps.push('有链接未通过公开网址核验。'); continue }
      const known = previous.get(url)
      if (known && !known.endsWith(clippedPublicArticle)) { row.articles.push({ url, text: known }); continue }
      if (Date.now() >= deadline) {
        if (known) row.articles.push({ url, text: known })
        row.linkGaps.push('本批读取时间已到，剩余链接正文待补。')
        continue
      }
      let result = session.links.get(url)
      if (!result) {
        const timeout = AbortSignal.any([session.controller.signal, AbortSignal.timeout(Math.max(1, Math.min(12_000, deadline - Date.now())))])
        try {
          const text = await this.readLink(url, timeout)
          result = { text, ...(text.endsWith(clippedPublicArticle) ? { issue: '原文超过读取上限，仍有内容待补。' } : {}) }
        } catch (error) {
          session.controller.signal.throwIfAborted()
          result = { text: '', issue: error instanceof AppError ? error.message : '链接未取得可读正文。' }
        }
        session.links.set(url, result)
      }
      const text = known && result.issue && known.length > result.text.length ? known : result.text
      if (text) row.articles.push({ url, text })
      if (result.issue) row.linkGaps.push(result.issue)
    }
  }

  private async autoMedia(session: Session, row: Entry, deadline: number) {
    const signal = session.controller.signal
    row.issue = undefined
    if (row.kind === 'share') { await this.readArticles(session, row, deadline); return }
    try {
      const record = row.kind === 'voice' && this.media.status().model && this.media.status().engine
        ? async (pid: number, play: () => Promise<void>, duration: number) => {
          const worker = await this.startRecording(session, { ...row, duration }, pid)
          try {
            await play()
            await delay(duration * 1000 + 550, undefined, { signal })
            worker.child.stdin.end('\n')
            if (await worker.done !== 0) throw new AppError('VOICE', '语音采集未完成或受到其他声音干扰。')
            return await this.media.transcribe(worker.path, worker.directory, signal)
          } finally {
            if (worker.child.exitCode === null) worker.child.kill()
            await worker.done
            await rm(worker.path, { force: true })
          }
        } : undefined
      const resolved = await session.desktop.supplement(session.scope, row, record)
      if (resolved.file) {
        try {
          await this.readAttachment(session, row, resolved.file)
          if (row.image) {
            row.picture = { path: resolved.file, mime: row.image.slice(0, row.image.indexOf(',') + 1) }
            row.image = undefined
            row.imageQuality = resolved.thumbnail ? 'thumbnail' : 'original'
          }
        } finally { if (!row.picture) await rm(resolved.file, { force: true }) }
      } else if (resolved.text) row.supplemental = resolved.text
      row.attachment = resolved.label
      row.issue = row.imageQuality === 'thumbnail' ? '只取到缩略图，未取得原图。'
        : row.issue ?? (!row.picture && !row.supplemental ? '附件没有可读正文。' : undefined)
      return
    } catch (error) {
      signal.throwIfAborted()
      row.issue = error instanceof AppError ? error.message : '未能读取附件原件。'
    }
  }

  find(projectId: string) {
    return this.run(projectId, session => session.desktop.find(session.scope))
  }

  read(projectId: string, fromCandidate: boolean) {
    return this.run(projectId, async session => {
      const result = await session.desktop.read(session.scope, fromCandidate)
      this.append(session, result.rows.map(row => this.withShareCard(session, row)), result.issues)
      return this.saveEdit(projectId, this.preview(projectId))
    })
  }

  voiceConvert(projectId: string, id: string) {
    return this.run(projectId, async session => {
      const row = this.entry(session, id)
      if (session.scope.platform !== 'wechat' || row.kind !== 'voice') throw new AppError('VOICE', '请选择本批识别到的一条微信语音。')
      if (session.recording) throw new AppError('BUSY', '请先完成正在采集的语音。')
      const result = await session.desktop.supplement(session.scope, row)
      if (!result.text) throw new AppError('VOICE', '未读回这条微信语音的转写。')
      row.supplemental = result.text
      row.attachment = result.label
      row.issue = undefined
      session.check = undefined
      return this.saveEdit(projectId, this.preview(projectId))
    })
  }

  private withShareCard(session: Session, row: Entry): Entry {
    if (row.kind !== 'text') return row
    const [url] = chatLinks(row.text, row.url)
    if (url) return { ...row, kind: 'share', url }
    const card = session.scope.platform === 'wechat' ? session.desktop.weixinShare(row) : undefined
    return card ? { ...row, kind: 'share', url: card.url } : row
  }

  paste(projectId: string, text: string) {
    const session = this.session(projectId)
    if (session.pending || session.recording) throw new AppError('BUSY', '本批正在读取，请稍后补录。')
    const result = importTranscript(text, session.scope)
    this.append(session, result.rows, ['请核对粘贴或导入记录的会话归属和日期覆盖。', ...result.issues])
    return this.preview(projectId)
  }

  importTextFile(projectId: string, file: string) {
    return this.run(projectId, async session => {
      if (!/\.(txt|log|md)$/i.test(file) || (await stat(file)).size > 2_000_000) throw new AppError('CHAT', '请选择 2 MB 以内的可读文本导出。')
      const bytes = await readFile(file)
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
      let decoded: string
      try { decoded = new TextDecoder(encoding, { fatal: true }).decode(bytes) }
      catch { decoded = new TextDecoder('gb18030').decode(bytes) }
      const result = importTranscript(decoded, session.scope)
      this.append(session, result.rows, ['请核对粘贴或导入记录的会话归属和日期覆盖。', ...result.issues])
      return this.saveEdit(projectId, this.preview(projectId))
    })
  }

  private append(session: Session, rows: Entry[], issues: string[]) {
    const known = new Map<string, number>()
    const signature = (row: Entry) => JSON.stringify([row.at, row.sender, row.kind, row.text, row.url])
    for (const row of session.entries) {
      const key = signature(row)
      known.set(key, (known.get(key) ?? 0) + 1)
    }
    const added = rows.filter(row => {
      const key = signature(row)
      const available = known.get(key) ?? 0
      if (!available) return true
      known.set(key, available - 1)
      return false
    })
    const merged = [...session.entries, ...added]
    if (merged.length > 600 || merged.reduce((size, entry) => size + entry.text.length, 0) > 900_000) {
      throw new AppError('CHAT', '该批最多预览 600 条消息或 90 万字。请按较短日期区间分批导入。')
    }
    session.entries = merged.sort((first, second) => first.at.localeCompare(second.at))
    session.issues = [...new Set([...session.issues, ...issues])].slice(0, 25)
    session.check = undefined
  }

  edit(projectId: string, change: MessageInput, messageId?: string) {
    const session = this.session(projectId)
    if (session.pending || session.recording) throw new AppError('BUSY', '本批正在读取，请稍后补录。')
    const at = messageTime(change.at, session.scope)
    if (!at) throw new AppError('CHAT', '请填入所选日期内的消息时间。')
    const current = messageId ? this.entry(session, messageId) : undefined
    if (!current) this.append(session, [{ ...change, at, id: randomUUID(), supplemental: change.transcript }], [])
    else {
      if (current.kind !== change.kind && (current.attachment || current.image || current.supplemental)) {
        throw new AppError('CHAT', '已有附件的消息请保留原类型。')
      }
      if (current.url !== change.url || current.text !== change.text || current.kind !== change.kind) {
        current.articles = undefined
        current.linkGaps = undefined
      }
      Object.assign(current, change, { at })
      if (current.issue === unreadWeixinBody && current.kind === 'text' && current.text.trim()) current.issue = undefined
      if (current.kind === 'voice' && change.transcript !== undefined) current.supplemental = change.transcript
      session.entries.sort((first, second) => first.at.localeCompare(second.at))
      session.check = undefined
    }
    return this.preview(projectId)
  }

  private entry(session: Session, id: string) {
    const item = session.entries.find(row => row.id === id)
    if (!item) throw new AppError('CHAT', '该条消息已不在本批记录里。')
    return item
  }

  attach(projectId: string, id: string, file: string) {
    return this.run(projectId, async session => {
      const item = this.entry(session, id)
      const details = await stat(file)
      if (!details.isFile() || details.size > 30_000_000) throw new AppError('CHAT', '请选择 30 MB 以内的文件。')
      if (item.kind === 'voice') {
        if (!audioExtensions.test(file)) throw new AppError('VOICE', '请选择 WAV、MP3、M4A、AAC、OGG、FLAC 等音频。')
        item.supplemental = await this.media.transcribe(file, session.directory, session.controller.signal)
        item.image = undefined
        item.issue = undefined
      } else if ((item.kind === 'file' || item.kind === 'image' || item.kind === 'share') && mediaFile.test(file)) {
        await this.readAttachment(session, item, file)
        if (item.kind === 'share' && item.supplemental?.trim() && !item.issue) {
          item.linkGaps = undefined
          item.articles = undefined
        }
      } else throw new AppError('CHAT', '这条消息不支持所选的文件类型。')
      item.attachment = basename(file).slice(0, 160)
      session.check = undefined
      return this.saveEdit(projectId, this.preview(projectId))
    })
  }

  private async readAttachment(session: Session, item: Entry, file: string) {
    const value = await extractAttachment(file, session.controller.signal, false, session.directory)
    if (item.kind === 'image' && !value.visuals[0]) throw new AppError('CHAT', '图片不可读，请换一份截图或图片文件。')
    const image = value.visuals[0]?.image
    const existing = session.entries.filter(row => row !== item).reduce((total, row) => total + (row.image?.length ?? 0), 0)
    if (image && existing + image.length > 24_000_000) throw new AppError('CHAT', '本批图片预览空间已满，请分批整理。')
    item.image = image
    item.supplemental = value.text
    item.issue = !value.text.trim() && !image ? value.issues.join(' ') || '文件没有可读正文。'
      : value.issues.filter(issue => !image || !/OCR|未识别到图片文字/.test(issue)).join(' ') || undefined
  }

  pasteImage(projectId: string, id: string, data: string) {
    return this.run(projectId, async session => {
      const item = this.entry(session, id)
      if (item.kind !== 'image' && item.kind !== 'share') throw new AppError('CHAT', '请把截图补到对应的图片或分享消息。')
      const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z\d+/=]+)$/.exec(data)
      if (!match) throw new AppError('CHAT', '截图格式无效。')
      const path = join(session.directory, randomUUID() + '.' + match[1])
      await writeFile(path, Buffer.from(match[2], 'base64'), { flag: 'wx' })
      try { await this.readAttachment(session, item, path) }
      finally { await rm(path, { force: true }) }
      item.attachment = '已补充截图'
      item.imageQuality = 'thumbnail'
      session.check = undefined
      return this.saveEdit(projectId, this.preview(projectId))
    })
  }

  async captureStart(projectId: string, id: string) {
    return this.run(projectId, async session => {
      if (session.recording) throw new AppError('VOICE', '本批已经有一条语音正在采集。')
      const item = this.entry(session, id)
      if (item.kind !== 'voice' || !item.duration || item.duration < 1 || item.duration > 120) {
        throw new AppError('VOICE', '请先填写客户端展示的语音时长（1 至 120 秒）。')
      }
      const status = this.media.status()
      if (!status.engine || !status.model) throw new AppError('VOICE', '请先启用离线转写。')
      const pid = await session.desktop.playbackPid(session.scope)
      session.recording = await this.startRecording(session, item, pid)
      return true
    })
  }

  private async startRecording(session: Session, item: Entry, pid: number): Promise<Recording> {
      const directory = join(session.directory, 'audio')
      await mkdir(directory, { recursive: true })
      const path = join(directory, randomUUID() + '.wav')
      const worker = join(this.root, 'desktop', 'chat-loopback.exe')
      const child = spawn(worker, [String(pid), String(item.duration! + 8), path], { windowsHide: true, signal: session.controller.signal })
      let ready = false
      const done = new Promise<number>(resolve => {
        child.on('error', () => resolve(1))
        child.on('close', code => resolve(code ?? 1))
      })
      child.stderr.resume()
      child.stdin.on('error', () => {})
      const timeout = setTimeout(() => { if (!ready) child.kill() }, 8_000)
      const started = await new Promise<boolean>(resolve => {
        child.stdout.on('data', value => { if (String(value).includes('READY')) { ready = true; resolve(true) } })
        void done.then(() => resolve(false))
      })
      clearTimeout(timeout)
      if (!started) { await rm(path, { force: true }); throw new AppError('VOICE', '无法开始目标进程录音。可改用语音文件或已有转写。') }
      return { path, directory, message: item.id, child, done }
  }

  captureEnd(projectId: string, use: boolean) {
    return this.run(projectId, async session => {
      const recording = session.recording
      if (!recording) throw new AppError('VOICE', '本批没有活动录音。')
      session.recording = undefined
      recording.child.stdin.end('\n')
      try {
        if (await recording.done !== 0) throw new AppError('VOICE', '采集没有得到可用声音。')
        if (use) {
          await session.desktop.playbackPid(session.scope)
          const item = this.entry(session, recording.message)
          item.supplemental = await this.media.transcribe(recording.path, recording.directory, session.controller.signal)
          item.attachment = '本机转写'
          item.issue = undefined
          session.check = undefined
        }
      } finally { await rm(recording.path, { force: true }) }
      return use ? this.saveEdit(projectId, this.preview(projectId)) : this.preview(projectId)
    })
  }

  check(projectId: string, ids: string[]) {
    return this.run(projectId, async session => {
      if (session.recording) throw new AppError('VOICE', '请先结束本次语音采集。')
      const entries = session.entries.filter(item => ids.includes(item.id)).map(item => this.withShareCard(session, item))
      if (!entries.length || entries.length !== new Set(ids).size) throw new AppError('CHAT', '请选择可用的聊天消息。')
      const missing = entries.filter(item => item.kind === 'share' && !item.supplemental && !chatLinks(item.text, item.url).length)
      if (missing.length) {
        await session.desktop.resolveVisibleWeixinLinks(session.scope, missing).catch(() => session.controller.signal.throwIfAborted())
        for (const item of missing) item.url ??= session.desktop.weixinShare(item)?.url
      }
      for (const [url, result] of session.links) if (result.issue) session.links.delete(url)
      const issues = [...session.issues]
      const data: string[] = []
      let totalImages = 0
      let chars = 0
      let usableCount = 0
      const preview: ChatCheck['entries'] = []
      const payload: Array<Omit<ChatCheck['entries'][number], 'image'> & { images?: { number: number; label: string }[] }> = []
      for (const item of entries) {
        session.controller.signal.throwIfAborted()
        const supplemental = item.supplemental ?? item.transcript ?? ''
        const issue = item.issue
        if (item.kind === 'share' && (!item.articles?.length || item.linkGaps?.length) && !supplemental) await this.readArticles(session, item, Date.now() + 25_000)
        let image = await this.imageData(item)
        const label = item.at.replace('T', ' ') + ' · ' + item.sender
        if (image && (data.length >= 12 || totalImages + image.length > 17_000_000)) {
          issues.push(label + '：图片达到提交上限，请分批。')
          image = undefined
        }
        if (issue) issues.push(label + '：' + issue)
        for (const gap of item.linkGaps ?? []) issues.push(label + '：' + gap)
        const stripped = item.text.trim().replace(/^\[(?:语音|图片|文件|链接|分享|公众号|文章)[^\]]*\]\s*/, '')
        const usable = item.kind === 'text' ? !!stripped : !!(image || supplemental || item.articles?.length || (stripped && item.kind === 'voice'))
        if (usable) usableCount++
        else issues.push(label + '：正文、附件或转写未取得，已保留消息标记。')
        const text = [item.text, supplemental, ...item.articles?.map(article => `分享原文 ${article.url}\n${article.text}`) ?? []].filter(Boolean).join('\n')
        chars += text.length
        if (chars > 135_000) throw new AppError('CHAT', '选中消息和附件正文超过本批上限，请分批整理。')
        const entry = { id: item.id, at: item.at, sender: item.sender, kind: item.kind, text, url: item.url }
        preview.push({ ...entry, image })
        if (image) {
          totalImages += image.length
          payload.push({ ...entry, images: [{ number: data.push(image), label: '聊天图片' }] })
        } else payload.push(entry)
      }
      const prepared = JSON.stringify({ source: session.scope, messages: payload, gaps: issues })
      if (prepared.length > 230_000) throw new AppError('CHAT', '该批提交资料过长，请分批整理。')
      if (session.auto) {
        this.summarize(session, session.auto)
        await this.persist(projectId, session)
      }
      const gaps = session.auto?.status.gaps
      const checked: Checked = { token: randomUUID(), entries: preview, images: data.length, issues, gaps, usable: usableCount, prepared, data }
      session.check = checked
      return { token: checked.token, entries: preview, images: data.length, issues, gaps, usable: checked.usable }
    })
  }

  take(projectId: string, token: string, partial: boolean, accepted: string[] = []) {
    const session = this.session(projectId)
    const check = session.check
    if (!check || !check.usable || check.token !== token || ((check.issues.length || check.gaps?.length) && !partial) ||
      check.gaps?.some(gap => !accepted.includes(gap.id))) throw new AppError('STALE', '请重新预览并逐项确认当前批次的缺口。')
    return check
  }
}
