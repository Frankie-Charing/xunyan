import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { chatTime, type ChatCheck, type ChatMessage, type ChatPreview, type ChatProgress, type ChatScope, type MessageKind } from '../shared/chat.js'
import { ChatDesktop, protectChatDirectory } from './chat-desktop.js'
import { coverageFor } from './chat-pages.js'
import { ChatMedia, audioExtensions } from './chat-media.js'
import { importTranscript, messageTime, unreadWeixinBody, validateScope } from './chat-transcript.js'
import { extractAttachment } from './documents.js'
import { readPublicLink } from './public-links.js'
import { AppError } from './store.js'

type Entry = ChatMessage & { image?: string; picture?: { path: string; mime: string }; supplemental?: string }
type Checked = ChatCheck & { prepared: string; data: string[] }
type Recording = { path: string; directory: string; message: string; child: ChildProcessWithoutNullStreams; done: Promise<number> }
type Session = {
  scope: ChatScope; directory: string; controller: AbortController; desktop: ChatDesktop; entries: Entry[]; issues: string[];
  check?: Checked; pending?: Promise<unknown>; recording?: Recording
  auto?: { cursor?: Parameters<ChatDesktop['scan']>[2]; candidate: boolean; status: ChatProgress; organize: Organize;
    mediaQueue: Entry[] }
}
type Organize = (batches: AsyncIterable<ChatCheck['entries']>, gaps: string[], signal: AbortSignal) =>
  Promise<{ saved: boolean; updated: boolean; usage?: ChatProgress['usage'] }>
type MessageInput = { at: string; sender: string; kind: MessageKind; text: string; url?: string; duration?: number; transcript?: string }
const mediaFile = /\.(png|jpe?g|webp|pdf|docx|xlsx|pptx|md|txt|csv|tsv|json|log|xml)$/i

export class ChatImports {
  private sessions = new Map<string, Session>()
  private autoResults = new Map<string, ChatProgress>()
  private opening = new Set<ChatScope['platform']>()
  readonly media: ChatMedia
  private readonly staging: string
  constructor(home: string, private root: string) {
    this.staging = join(home, 'chat-staging')
    this.media = new ChatMedia(root, join(home, 'models', 'faster-whisper-small'))
  }

  async initialize() {
    await mkdir(this.staging, { recursive: true })
    if ((await lstat(this.staging)).isSymbolicLink()) throw new AppError('CHAT', '聊天暂存目录不可用。')
    for (const name of await readdir(this.staging)) {
      if (/^batch-[a-f0-9-]{36}$/.test(name)) await rm(join(this.staging, name), { recursive: true, force: true })
    }
  }

  async begin(projectId: string, scope: ChatScope) {
    validateScope(scope)
    await this.clear(projectId)
    this.autoResults.delete(projectId)
    const directory = join(this.staging, 'batch-' + randomUUID())
    await mkdir(directory)
    try { await protectChatDirectory(directory) }
    catch (error) { await rm(directory, { force: true, recursive: true }); throw error }
    const controller = new AbortController()
    this.sessions.set(projectId, {
      scope: { ...scope, chat: scope.chat.trim() }, directory, controller, desktop: new ChatDesktop(directory, controller.signal),
      entries: [], issues: [],
    })
    return this.preview(projectId)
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

  preview(projectId: string): ChatPreview | null {
    const session = this.sessions.get(projectId)
    if (!session) return null
    const messages = session.entries.map(({ image, picture, supplemental, ...entry }) => ({
      ...entry, hasImage: !!image || !!picture, transcript: entry.kind === 'voice' ? supplemental ?? entry.transcript : undefined,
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
    await rm(session.directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 })
  }

  async close() {
    await Promise.all([...this.sessions.keys()].map(projectId => this.clear(projectId)))
  }

  get busy() { return [...this.sessions.values()].some(item => item.auto && item.pending) }

  autoStatus(projectId: string) {
    return this.sessions.get(projectId)?.auto?.status ?? this.autoResults.get(projectId) ?? null
  }

  async autoStart(projectId: string, scope: ChatScope, candidate: boolean, organize: Organize) {
    if (this.opening.has(scope.platform) || this.sessions.get(projectId)?.auto ||
      [...this.sessions.values()].some(item => item.scope.platform === scope.platform && item.auto)) {
      throw new AppError('BUSY', '该客户端已有自动读取批次。')
    }
    this.opening.add(scope.platform)
    try {
      await this.begin(projectId, scope)
      const session = this.session(projectId)
      session.auto = { candidate, organize, mediaQueue: [], status: { phase: 'reading', count: 0, media: 0, pages: 0, issues: [], coverage: [] } }
      return this.resume(projectId)
    } finally { this.opening.delete(scope.platform) }
  }

  resume(projectId: string) {
    const session = this.session(projectId)
    const auto = session.auto
    if (!auto || session.pending || !['reading', 'paused'].includes(auto.status.phase)) throw new AppError('BUSY', '该批暂不可继续。')
    auto.status.phase = 'reading'
    session.pending = this.runAuto(projectId, session, auto)
    return auto.status
  }

  async image(projectId: string, id: string) {
    return await this.imageData(this.entry(this.session(projectId), id)) ?? null
  }

  private async imageData(row: Entry) {
    return row.picture ? row.picture.mime + (await readFile(row.picture.path)).toString('base64') : row.image
  }

  private async runAuto(projectId: string, session: Session, auto: NonNullable<Session['auto']>) {
    const { status } = auto
    const signal = session.controller.signal
    const deadline = Date.now() + 300_000
    const addIssue = (issue: string) => { if (!status.issues.includes(issue) && status.issues.length < 100) status.issues.push(issue) }
    const media = async () => {
      while (auto.mediaQueue.length && Date.now() < deadline) {
        signal.throwIfAborted()
        const row = auto.mediaQueue.shift()!
        await this.autoMedia(session, row)
        if (row.picture || row.supplemental) status.media++
        if (row.picture) (status.pictures ??= []).push({ id: row.id, label: row.attachment ?? '图片', quality: row.imageQuality! })
        if (row.issue) addIssue(`${row.at.replace('T', ' ')} ${row.issue}`)
      }
      return !auto.mediaQueue.length
    }
    try {
      if (!await media()) { status.phase = 'paused'; return }
      const result = await session.desktop.scan(session.scope, auto.candidate, auto.cursor, async (rows, scan) => {
        const capacity = 9000 - session.entries.length
        const page: Entry[] = rows.slice(0, capacity)
        session.entries.push(...page)
        status.count = session.entries.length
        status.pages = scan.pages
        status.coverage = coverageFor(session.scope, session.entries, false)
        status.first = session.entries.reduce((first, item) => !first || item.at < first ? item.at : first, status.first)
        status.last = session.entries.reduce((last, item) => !last || item.at > last ? item.at : last, status.last)
        for (const row of page) {
          if (row.kind !== 'text') auto.mediaQueue.push(row)
          else if (row.issue) addIssue(`${row.at.replace('T', ' ')} ${row.issue}`)
          if (row.sender === '发送人待确认') addIssue(`${row.at.replace('T', ' ')} 有发送人待核。`)
        }
        const mediaDone = await media()
        if (!mediaDone) return false
        if (page.length !== rows.length || session.entries.length >= 9000) {
          scan.continuous = false
          addIssue('临时批次条数达到上限，剩余日期待另起批次。')
          return false
        }
        return true
      }, deadline)
      auto.cursor = result.state
      for (const issue of result.state.issues) addIssue(issue)
      status.coverage = coverageFor(session.scope, session.entries, result.state.verified)
      if (status.coverage.at(-1)?.at !== session.scope.end) addIssue('逐日覆盖列表仅展示前 370 天。')
      if (result.paused && (session.entries.length < 9000 || auto.mediaQueue.length)) { status.phase = 'paused'; return }
      if (!result.state.verified) addIssue(`所选 ${session.scope.start} 至 ${session.scope.end} 的完整覆盖未核实。`)
      signal.throwIfAborted()
      const rows = session.entries.filter(row => row.kind === 'text' ? !!row.text.trim() : !!(row.picture || row.supplemental ||
        row.kind === 'share' && row.text.replace(/^\[.*?\]/, '').trim()))
      if (!rows.length) {
        status.phase = 'done'
        addIssue('没有得到可整理的内容，未生成成稿。')
        return
      }
      status.phase = 'organizing'
      const resultDraft = await auto.organize(this.autoBatches(rows), status.issues, signal)
      status.usage = resultDraft.usage
      status.phase = 'done'
      addIssue(resultDraft.saved ? resultDraft.updated ? '已更新指定成稿。' : '已保存新成稿。' : '没有与整理目标相关的内容，未保存成稿。')
    } catch (error) {
      status.phase = 'failed'
      if (!signal.aborted) addIssue(error instanceof AppError ? error.message : '自动读取或整理失败，可在官方客户端核对后重试。')
    } finally {
      session.pending = undefined
      if (status.phase !== 'paused') {
        if (this.sessions.get(projectId) === session) {
          this.sessions.delete(projectId)
          status.pictures = undefined
          this.autoResults.set(projectId, status)
          await rm(session.directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 }).catch(() => {
            addIssue('临时目录未能立即清理，下次启动时将重新清理。')
          })
        }
      }
    }
  }

  private async *autoBatches(rows: Entry[]) {
    let entries: ChatCheck['entries'] = []
    let size = 0
    let images = 0
    let imageSize = 0
    for (const row of [...rows].sort((a, b) => a.at.localeCompare(b.at))) {
      const text = [row.text, row.supplemental].filter(Boolean).join('\n')
      const image = await this.imageData(row)
      if (entries.length && (entries.length >= 600 || size + text.length > 110_000 ||
        image && (images >= 8 || imageSize + image.length > 12_000_000))) {
        yield entries
        entries = []; size = 0; images = 0; imageSize = 0
      }
      entries.push({ id: row.id, at: chatTime(row), sender: row.sender, kind: row.kind, text, url: row.url, image })
      size += text.length
      if (image) { images++; imageSize += image.length }
    }
    if (entries.length) yield entries
  }

  private async autoMedia(session: Session, row: Entry) {
    const signal = session.controller.signal
    row.issue = undefined
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (row.kind === 'share') {
          if (!row.url) throw new AppError('LINK', '分享未提供可访问链接。')
          row.supplemental = await readPublicLink(row.url, AbortSignal.any([signal, AbortSignal.timeout(12_000)]))
        } else {
          const record = row.kind === 'voice' && row.duration && row.duration <= 120 && this.media.status().model && this.media.status().engine
            ? async (pid: number, play: () => Promise<void>) => {
              const worker = await this.startRecording(session, row, pid)
              try {
                await play()
                await delay(row.duration! * 1000 + 550, undefined, { signal })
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
        }
        row.issue = row.imageQuality === 'thumbnail' ? '只取到缩略图，未取得原图。'
          : row.issue ?? (!row.picture && !row.supplemental ? '附件没有可读正文。' : undefined)
        return
      } catch (error) {
        signal.throwIfAborted()
        row.issue = error instanceof AppError ? error.message : row.kind === 'share' ? '链接无法读取为公开正文。' : '未能读取附件原件。'
        // A download or a UI action can have taken effect even when its receipt was lost.
        if (row.kind !== 'share' || /会话变化|没有|未公开/.test(row.issue)) break
      }
    }
  }

  find(projectId: string) {
    return this.run(projectId, session => session.desktop.find(session.scope))
  }

  read(projectId: string, fromCandidate: boolean) {
    return this.run(projectId, async session => {
      const result = await session.desktop.read(session.scope, fromCandidate)
      this.append(session, result.rows, result.issues)
      return this.preview(projectId)
    })
  }

  paste(projectId: string, text: string) {
    const session = this.session(projectId)
    const result = importTranscript(text, session.scope)
    this.append(session, result.rows, ['请核对粘贴或导入记录的会话归属和日期覆盖。', ...result.issues])
    return this.preview(projectId)
  }

  importTextFile(projectId: string, file: string) {
    return this.run(projectId, async () => {
      if (!/\.(txt|log|md)$/i.test(file) || (await stat(file)).size > 2_000_000) throw new AppError('CHAT', '请选择 2 MB 以内的可读文本导出。')
      const bytes = await readFile(file)
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
      let decoded: string
      try { decoded = new TextDecoder(encoding, { fatal: true }).decode(bytes) }
      catch { decoded = new TextDecoder('gb18030').decode(bytes) }
      return this.paste(projectId, decoded)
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
    const at = messageTime(change.at, session.scope)
    if (!at) throw new AppError('CHAT', '请填入所选日期内的消息时间。')
    const current = messageId ? this.entry(session, messageId) : undefined
    if (!current) this.append(session, [{ ...change, at, id: randomUUID(), supplemental: change.transcript }], [])
    else {
      if (current.kind !== change.kind && (current.attachment || current.image || current.supplemental)) {
        throw new AppError('CHAT', '已有附件的消息请保留原类型。')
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
      } else throw new AppError('CHAT', '这条消息不支持所选的文件类型。')
      item.attachment = basename(file).slice(0, 160)
      session.check = undefined
      return this.preview(projectId)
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
      return this.preview(projectId)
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
      return this.preview(projectId)
    })
  }

  check(projectId: string, ids: string[]) {
    return this.run(projectId, async session => {
      if (session.recording) throw new AppError('VOICE', '请先结束本次语音采集。')
      const entries = session.entries.filter(item => ids.includes(item.id))
      if (!entries.length || entries.length !== new Set(ids).size) throw new AppError('CHAT', '请选择可用的聊天消息。')
      const issues = [...session.issues]
      const data: string[] = []
      let totalImages = 0
      let chars = 0
      let usableCount = 0
      const preview: ChatCheck['entries'] = []
      const payload: Array<Omit<ChatCheck['entries'][number], 'image'> & { images?: { number: number; label: string }[] }> = []
      for (const item of entries) {
        session.controller.signal.throwIfAborted()
        let supplemental = item.supplemental ?? ''
        const issue = item.issue
        if (item.kind === 'share' && item.url && !supplemental) {
          const timeout = AbortSignal.any([session.controller.signal, AbortSignal.timeout(12_000)])
          supplemental = await readPublicLink(item.url, timeout).catch(() => '')
        }
        let image = item.image
        const label = item.at.replace('T', ' ') + ' · ' + item.sender
        if (image && (data.length >= 12 || totalImages + image.length > 17_000_000)) {
          issues.push(label + '：图片达到提交上限，请分批。')
          image = undefined
        }
        if (issue) issues.push(label + '：' + issue)
        const stripped = item.text.trim().replace(/^\[(?:语音|图片|文件|链接|分享|公众号|文章)[^\]]*\]\s*/, '')
        const usable = item.kind === 'text' ? !!stripped : !!(image || supplemental || (stripped && item.kind === 'voice'))
        if (usable) usableCount++
        else issues.push(label + '：正文、附件或转写未取得，已保留消息标记。')
        const text = [item.text, supplemental].filter(Boolean).join('\n')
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
      const checked: Checked = { token: randomUUID(), entries: preview, images: data.length, issues, usable: usableCount, prepared, data }
      session.check = checked
      return { token: checked.token, entries: preview, images: data.length, issues, usable: checked.usable }
    })
  }

  take(projectId: string, token: string, partial: boolean) {
    const session = this.session(projectId)
    const check = session.check
    if (!check || !check.usable || check.token !== token || (check.issues.length && !partial)) throw new AppError('STALE', '请重新预览并确认当前批次。')
    return check
  }
}
