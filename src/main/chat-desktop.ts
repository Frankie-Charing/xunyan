import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { basename, extname, isAbsolute, join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { ChatCandidate, ChatMessage, ChatPlatform, ChatScope } from '../shared/chat.js'
import { chatKey, mergeChatPage } from './chat-pages.js'
import { calendarDay, importTranscript, visualChatTranscript, visualWeixinHistory } from './chat-transcript.js'
import { layoutOcr } from './documents.js'
import { qqHistoryTranscript } from './qq-history.js'
import { AppError } from './store.js'

type Bounds = { x: number; y: number; width: number; height: number }
type Element = { name?: string; role?: string; value?: string; ref_id?: string; children?: Element[]; available_actions?: string[]; bounds?: Bounds }
type NativeWindow = { id: string; pid: number; app_name: string; title: string; accessible?: boolean; minimized?: boolean; process_instance?: string;
  bounds?: Bounds }
type Snapshot = { tree: Element; complete?: boolean; truncated?: boolean; window?: { id: string } }
type Scan = { win: NativeWindow; previous: ChatMessage[]; lower: string; upper: string; issues: string[]; visited: Set<string>;
  pending?: ChatMessage[]; verified: boolean; continuous: boolean; pages: number; direction?: 'down' | 'up'; switched?: boolean }
const allDays = { start: '1900-01-01', end: '9999-12-31' }
const applications: Record<ChatPlatform, RegExp> = {
  qq: /^(?:qq|qqnt)(?:\.exe)?$/i, wechat: /^(?:微信|wechat|weixin)(?:\.exe)?$/i,
}
const nativeNames: Record<ChatPlatform, string[]> = { qq: ['QQ'], wechat: ['Weixin', 'WeChat', '微信'] }
const searches = /^(?:搜索|全局搜索|搜索联系人|搜索联系人和群聊|搜索联系人、群聊|Search)$/i
const histories = /^(?:(?:查看|打开|查找|搜索)?聊天记录|消息记录|历史记录|History)$/i
const resultNames = /^(?:搜索结果|联系人|好友|群聊|群组|Contacts|Groups)$/i
const historyRegions = /^(?:(?:聊天|搜索|消息)记录(?:列表)?|聊天消息(?:列表)?|消息列表|搜索结果(?:列表)?|History|Messages)$/i
const exec = promisify(execFile)

export async function protectChatDirectory(directory: string) {
  if (process.platform !== 'win32') return
  const options = { windowsHide: true, timeout: 8_000 }
  const { stdout } = await exec('whoami.exe', ['/user', '/fo', 'csv', '/nh'], options)
  const sid = stdout.match(/"((?:S-\d+)(?:-\d+)+)"\s*$/i)?.[1]
  if (!sid) throw new AppError('CHAT', '无法核对临时目录的 Windows 用户。')
  try {
    await exec('icacls.exe', [directory, '/inheritance:r', '/grant:r',
      '*' + sid + ':(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '/Q'], options)
  } catch { throw new AppError('CHAT', '无法限制聊天暂存目录的读取权限。') }
}

export function elements(root: Element): Element[] {
  return [root, ...(root.children ?? []).flatMap(elements)]
}

function describeRegion(row: Element) {
  return elements(row).flatMap(child => [child.name, typeof child.value === 'string' ? child.value : undefined])
    .filter((value, index, values): value is string => !!value?.trim() && value !== values[index - 1]).join('\n')
}

function launcher() {
  return process.env.XUNYAN_AGENT_DESKTOP || 'D:/Programme/github-apps/agent-desktop/agent-desktop.exe'
}

function weixinHistoryTitle(win: NativeWindow, name: string) {
  return applications.wechat.test(win.app_name) && win.title.replace(/\s*[（(]\d+[）)]\s*$/, '').trim() === name + '的聊天记录'
}

function matchesTitle(win: NativeWindow, name: string) {
  return [name, name + ' - 聊天记录', '聊天记录 - ' + name].includes(win.title) || weixinHistoryTitle(win, name)
}

export class ChatDesktop {
  private active?: NativeWindow
  private scanRoot?: { id: string; ref: string; qq: boolean }
  constructor(private directory: string, private signal: AbortSignal) {}

  private call<T>(args: string[], input?: string): Promise<T> {
    this.signal.throwIfAborted()
    const tool = launcher()
    if (!existsSync(tool)) throw new AppError('CLIENT', '本机未找到 agent-desktop，仍可手动导入聊天记录。')
    return new Promise((resolve, reject) => {
      const child = execFile(tool, args, {
        windowsHide: true, signal: this.signal, timeout: 15_000, maxBuffer: 5_000_000,
        env: { ...process.env, AGENT_DESKTOP_HOME: join(this.directory, 'desktop') },
      }, (error, out) => {
        try {
          const value = JSON.parse(out)
          if (!value.ok) {
            const code = value.error?.code
            const m = code === 'TIMEOUT' ? '客户端读取超时。'
              : code === 'STALE_REF' || code === 'AMBIGUOUS_TARGET' ? '客户端控件变化或存在同名控件。'
              : code === 'UNSUPPORTED_ACTION' ? '客户端没有公开此控件操作。'
              : '客户端控件未能核实。'
            reject(new AppError('CLIENT', m))
            return
          }
          resolve(value.data as T)
        } catch { reject(new AppError('CLIENT', error?.killed ? '客户端读取超时或已停止。' : '无法读取客户端界面。请打开官方客户端后重试。')) }
      })
      child.stdin?.on('error', () => {})
      child.stdin?.end(input)
    })
  }

  private async windows(platform: ChatPlatform) {
    const result = new Map<string, NativeWindow>()
    for (const name of nativeNames[platform]) {
      for (const win of await this.call<NativeWindow[]>(['list-windows', '--app', name, '--timeout-ms', '3000'])) {
        if (applications[platform].test(win.app_name) && win.accessible !== false && !win.minimized) result.set(win.id, win)
      }
      if (result.size) break
    }
    return [...result.values()]
  }

  private snapshot(win: NativeWindow, full = false) {
    const chromium = applications.qq.test(win.app_name)
    return this.call<Snapshot>(['snapshot', '--window-id', win.id, '--max-depth', chromium ? '24' : '35',
      ...(chromium ? ['--force-electron-a11y', ...(!full ? ['--interactive-only'] : [])] : []),
      ...(full || chromium ? ['--include-bounds'] : []), '--timeout-ms', chromium ? '11500' : '7500'])
  }

  private async chooseWindow(platform: ChatPlatform, chat?: string) {
    const windows = await this.windows(platform)
    const bound = windows.find(win => win.id === this.active?.id && win.process_instance === this.active.process_instance)
    const titleMatch = windows.filter(win => chat && matchesTitle(win, chat))
    if (titleMatch.length === 1) return titleMatch[0]
    if (bound) return bound
    if (platform === 'wechat') {
      const main = windows.filter(win => (win.bounds?.width ?? 0) >= 600 && (win.bounds?.height ?? 0) >= 450)
      if (main.length === 1) return main[0]
    }
    if (windows.length === 1) return windows[0]
    throw new AppError('CLIENT', windows.length ? '有多个聊天窗口，请保留要处理的窗口。' : '请从系统托盘打开正在使用的 QQ 或微信主窗口，再重试。')
  }

  private candidateNodes(tree: Element, name: string) {
    const roots = elements(tree).filter(node => resultNames.test(node.name?.trim() ?? '') && node.children?.length)
    const matches = new Map<string, { node: Element; kind?: ChatCandidate['kind'] }>()
    for (const root of roots) for (const node of elements(root)) {
      const item = /^(?:button|listitem|treeitem|dataitem|list item|tree item)$/i.test(node.role ?? '') && node.name?.trim() === name
      const group = node.role === 'group' && node.available_actions?.includes('Click') && node.available_actions.includes('SetFocus') &&
        node.children?.flatMap(child => [child, ...(child.children ?? [])]).some(child =>
          /^(?:statictext|text|label)$/i.test(child.role ?? '') && child.name?.trim() === name)
      if (!node.ref_id || (!item && !group)) continue
      const kind = /^(群聊|群组|Groups)$/i.test(root.name ?? '') ? 'group'
        : /^(联系人|好友|Contacts)$/i.test(root.name ?? '') ? 'private' : undefined
      if (!matches.has(node.ref_id) || kind) matches.set(node.ref_id, { node, kind })
    }
    return [...matches.values()]
  }

  async find(scope: ChatScope): Promise<ChatCandidate[]> {
    const win = await this.chooseWindow(scope.platform, scope.chat)
    this.active = win
    const before = await this.snapshot(win)
    const fields = elements(before.tree).filter(node => node.ref_id && /^(?:edit|text ?field|textbox|searchbox|combobox)$/i.test(node.role ?? '') &&
      searches.test(node.name?.trim() ?? ''))
    if (fields.length !== 1) throw new AppError('CLIENT', '未能唯一识别客户端搜索框，请先打开目标会话。')
    await this.call(['set-value', fields[0].ref_id!, '--stdin'], scope.chat)
    for (let i = 0; i < 3; i++) {
      await delay(250, undefined, { signal: this.signal })
      const found = this.candidateNodes((await this.snapshot(win)).tree, scope.chat)
      if (found.length) return found.map(item => ({ name: scope.chat, kind: item.kind }))
    }
    return []
  }

  private verified(tree: Element, win: NativeWindow, name: string) {
    if (matchesTitle(win, name)) return true
    const all = elements(tree)
    const trusted = new Set(all.filter(node => /^(?:heading|titlebar|title bar)$/i.test(node.role ?? '')))
    for (const node of all) {
      if (!/^(?:toolbar|tool bar)$/i.test(node.role ?? '')) continue
      const children = elements(node)
      if (children.some(item => histories.test(item.name?.trim() ?? ''))) for (const child of children) trusted.add(child)
    }
    const same = [...trusted].filter(node => node.name?.trim() === name)
    return same.length === 1
  }

  async read(scope: ChatScope, chooseCandidate: boolean, filter = true) {
    let win = await this.chooseWindow(scope.platform, scope.chat)
    let snapshot
    try { snapshot = await this.snapshot(win) }
    catch (error) {
      if (chooseCandidate || scope.platform !== 'wechat') throw error
      return this.viewport(win, scope)
    }
    if (scope.platform === 'qq' && !chooseCandidate) {
      const history = qqHistoryTranscript(snapshot.tree, scope)
      if (history) { this.active = win; return history }
    }
    if (chooseCandidate) {
      const hits = this.candidateNodes(snapshot.tree, scope.chat).filter(item => !item.kind || item.kind === scope.kind)
      if (hits.length !== 1) throw new AppError('CLIENT', '搜索结果已改变或存在同名会话，请手动打开目标会话。')
      await this.call(['click', hits[0].node.ref_id!])
      await delay(450, undefined, { signal: this.signal })
      win = await this.chooseWindow(scope.platform, scope.chat)
      snapshot = await this.snapshot(win)
      if (scope.platform === 'qq') {
        const history = qqHistoryTranscript(snapshot.tree, scope)
        if (history) { this.active = win; return history }
      }
    }
    if (!this.verified(snapshot.tree, win, scope.chat)) {
      if (!chooseCandidate && scope.platform === 'wechat') return this.viewport(win, scope)
      throw new AppError('CLIENT', '无法确认当前会话身份，请核对会话名称或导入指定记录。')
    }
    let regions = this.regions(snapshot.tree)
    if (!regions.length) {
      if (weixinHistoryTitle(win, scope.chat)) return this.viewport(win, scope)
      const buttons = elements(snapshot.tree).filter(node => node.ref_id && histories.test(node.name?.trim() ?? '') &&
        /^(?:button|menubutton|menu item)$/i.test(node.role ?? ''))
      if (buttons.length !== 1) throw new AppError('CLIENT', '请在官方客户端打开此会话的聊天记录窗口。')
      await this.call(['click', buttons[0].ref_id!])
      await delay(450, undefined, { signal: this.signal })
      win = await this.chooseWindow(scope.platform, scope.chat)
      snapshot = await this.snapshot(win)
      if (!this.verified(snapshot.tree, win, scope.chat)) throw new AppError('CLIENT', '聊天记录窗口没有可核验的会话名称。')
      regions = this.regions(snapshot.tree)
    }
    if (regions.length !== 1) throw new AppError('CLIENT', '未能唯一定位消息列表，请在客户端按日期筛选后复制或导出。')
    let filters = false
    let filterIssue = ''
    if (filter) {
      try { filters = await this.setDateRange(win, snapshot.tree, scope) }
      catch (error) {
        this.signal.throwIfAborted()
        if (/会话已变化/.test(String(error))) throw error
        filterIssue = '客户端日期筛选未能确认。'
      }
    }
    if (filters || filterIssue) {
      snapshot = await this.snapshot(win)
      if (!this.verified(snapshot.tree, win, scope.chat)) throw new AppError('CLIENT', '日期筛选后无法核对原会话。')
      regions = this.regions(snapshot.tree)
      if (regions.length !== 1) throw new AppError('CLIENT', '日期筛选后消息列表发生变化，请检查客户端。')
    }
    const parsed = importTranscript(describeRegion(regions[0]), scope)
    this.active = win
    return { ...parsed, issues: [
      ...(filterIssue ? [filterIssue] : []),
      filters ? '客户端起止日期已核对。仅读取界面可访问的消息，请核对是否有缺页。'
        : '仅读取当前记录窗口中带绝对时间的可访问消息。请比对客户端的日期范围，缺页可用复制或导出补齐。',
      ...parsed.issues,
    ] }
  }

  private async viewport(win: NativeWindow, scope: ChatScope) {
    const images = join(this.directory, 'screenshots')
    await mkdir(images, { recursive: true })
    const image = join(images, randomUUID() + '.png')
    try {
      await this.call(['screenshot', '--window-id', win.id, image])
      const png = await readFile(image)
      if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) throw new AppError('CLIENT', '无法读取目标窗口画面。')
      const width = png.readUInt32BE(16)
      const height = png.readUInt32BE(20)
      const history = weixinHistoryTitle(win, scope.chat)
      if (width < (history ? 600 : 900) || height < (history ? 500 : 400)) throw new AppError('CLIENT', '请展开微信窗口及目标会话。')
      const rows = await layoutOcr(image, images, this.signal)
      const result = history ? visualWeixinHistory(rows, width, height, scope) : visualChatTranscript(rows, width, height, scope)
      this.active = win
      return result
    } finally { await rm(image, { force: true }) }
  }

  async scan(scope: ChatScope, candidate: boolean, cursor: Scan | undefined,
    onPage: (rows: ChatMessage[], scan: Scan) => Promise<boolean>, stopAt = Date.now() + 300_000) {
    const wide = { ...scope, ...allDays }
    let state = cursor
    if (!state) {
      // Open the same verified entry used by manual reading before acting on its history region.
      let initial: Awaited<ReturnType<ChatDesktop['read']>> | undefined
      for (let attempt = 0; attempt < 2; attempt++) {
        try { initial = await this.read(scope, candidate, false); break }
        catch (error) {
          this.signal.throwIfAborted()
          if (candidate || attempt || /同名|身份|会话名称/.test(String(error))) throw error
        }
      }
      if (!initial || !this.active) throw new AppError('CLIENT', '无法确认会话。')
      state = { win: this.active, previous: [], lower: '', upper: '', issues: [], visited: new Set(), verified: false, continuous: true, pages: 0 }
      let filtered = false
      if (matchesTitle(state.win, scope.chat)) {
        try {
          const nearby = (day: string, offset: number) => {
            const value = new Date(day + 'T00:00:00Z')
            value.setUTCDate(value.getUTCDate() + offset)
            const iso = value.toISOString().slice(0, 10)
            return calendarDay(iso) ?? day
          }
          const filter = { ...scope, start: nearby(scope.start, -1), end: nearby(scope.end, 1) }
          const tree = (await this.snapshot(state.win)).tree
          if ((await this.windows(scope.platform)).some(item => item.id === state!.win.id && item.pid === state!.win.pid &&
            item.process_instance === state!.win.process_instance && matchesTitle(item, scope.chat))) {
            filtered = await this.setDateRange(state.win, tree, filter)
          }
        } catch (error) {
          this.signal.throwIfAborted()
          state.issues.push(error instanceof AppError ? error.message : '无法核实客户端日期筛选。')
        }
      }
      // A verified one-page read remains usable if a larger snapshot times out.
      const ready = await this.scanPage(state.win, wide).catch(error => {
        this.signal.throwIfAborted()
        state!.issues.push(error instanceof AppError ? error.message : '无法读取完整的历史消息区域。')
        return undefined
      })
      if (!ready || !ready.rows.length) {
        if (filtered && ready?.explicitEmpty && !initial.rows.length) {
          state.verified = true
          state.pages++
          await onPage([], state)
          return { state, paused: false }
        }
        state.continuous = false
        state.issues.push(...initial.issues, '历史窗口未提供可验证的分页范围。')
        state.pages++
        state.previous = initial.rows
        await onPage(initial.rows, state)
        return { state, paused: false }
      }
      state.pending = ready.rows
      if (!ready.clean) state.continuous = false
      if (ready.problem) state.issues.push(ready.problem)
    }
    while (Date.now() < stopAt) {
      this.signal.throwIfAborted()
      if (state.pending) {
        const page = state.pending
        const hash = createHash('sha256').update(JSON.stringify(page.map(chatKey))).digest('hex')
        const visited = state.visited.has(hash)
        state.visited.add(hash)
        const merge = mergeChatPage(state.previous, page)
        if (!visited && merge.state === 'uncertain') {
          state.continuous = false
          state.issues.push('相邻页重叠无法唯一匹配，保留待核条目。')
        }
        const days = page.map(row => row.at.slice(0, 10)).sort()
        if (!state.lower || days[0] < state.lower) state.lower = days[0]
        if (!state.upper || days.at(-1)! > state.upper) state.upper = days.at(-1)!
        const rows = visited ? [] : merge.rows.filter(row => row.at.slice(0, 10) >= scope.start && row.at.slice(0, 10) <= scope.end)
        state.pages++
        state.previous = page
        state.pending = undefined
        if (!await onPage(rows, state)) return { state, paused: true }
      }
      if (state.lower < scope.start && state.upper > scope.end) {
        state.verified = state.continuous
        break
      }
      const needed = state.lower >= scope.start ? 'up' : 'down'
      const direction = state.switched ? state.direction! : needed
      if (state.direction && state.direction !== direction) state.switched = true
      state.direction = direction
      try {
        const page = await this.nextPage(state, wide, direction)
        if (!page.clean) state.continuous = false
        if (page.problem) state.issues.push(page.problem)
        state.pending = page.rows
      } catch (error) {
        this.signal.throwIfAborted()
        state.issues.push(error instanceof AppError ? error.message : '历史翻页失败。')
        break
      }
    }
    return { state, paused: Date.now() >= stopAt && !state.verified }
  }

  private async scanPage(win: NativeWindow, scope: ChatScope) {
    const windows = await this.windows(scope.platform)
    if (!windows.some(item => item.id === win.id && item.pid === win.pid && item.process_instance === win.process_instance &&
      (!win.title || item.title === win.title))) throw new AppError('CLIENT', '客户端会话变化，已停止读取。')
    let snapshot: Snapshot | undefined
    let scoped = false
    if (this.scanRoot?.id === win.id && matchesTitle(win, scope.chat)) {
      const drill = await this.call<Snapshot>(['snapshot', '--root', this.scanRoot.ref, '--max-depth', '24', '--timeout-ms', '7500']).catch(() => undefined)
      if (drill?.window?.id === win.id && drill.complete !== false && !drill.truncated) {
        snapshot = drill; scoped = true
      } else this.scanRoot = undefined
    }
    snapshot ??= await this.snapshot(win, true)
    const qq = scope.platform === 'qq' ? qqHistoryTranscript(snapshot.tree, scope, scoped && this.scanRoot?.qq) : undefined
    if (!qq && !this.verified(snapshot.tree, win, scope.chat)) throw new AppError('CLIENT', '客户端会话变化，已停止读取。')
    const regions = scoped ? [snapshot.tree] : this.regions(snapshot.tree)
    const root = regions.length === 1 ? regions[0] : qq || weixinHistoryTitle(win, scope.chat) ? snapshot.tree : undefined
    const areas = root ? elements(root).filter(node => node.ref_id && /^(?:scrollarea|scroll area)$/i.test(node.role ?? '')) : []
    const parsed = qq ?? (regions.length === 1 ? importTranscript(describeRegion(regions[0]), scope) :
      weixinHistoryTitle(win, scope.chat) ? await this.viewport(win, scope) : undefined)
    const explicitEmpty = snapshot.complete !== false && !snapshot.truncated && !!root &&
      elements(root).some(node => /^(?:statictext|text|label)$/i.test(node.role ?? '') &&
        /^(?:暂无聊天记录|没有找到相关聊天记录|未找到聊天记录)$/.test(node.name?.trim() ?? ''))
    if (!parsed && !explicitEmpty) throw new AppError('CLIENT', '未能定位历史消息区域。')
    const rows = parsed?.rows ?? []
    const clean = snapshot.complete !== false && !snapshot.truncated &&
      !parsed?.issues.some(issue => /未能确认日期|行缺少|核对未加载记录与媒体|表情包/.test(issue))
    if (!scoped && regions.length === 1 && regions[0].ref_id && snapshot.complete !== false && !snapshot.truncated && matchesTitle(win, scope.chat)) {
      this.scanRoot = { id: win.id, ref: regions[0].ref_id, qq: !!qq }
    }
    return { rows, clean, explicitEmpty: explicitEmpty && !rows.length,
      problem: snapshot.complete === false || snapshot.truncated ? '辅助功能快照被截断，可能遗漏本页记录。' : undefined,
      scroll: areas.length === 1 && snapshot.complete !== false && !snapshot.truncated ? areas[0].ref_id : undefined }
  }

  async supplement(scope: ChatScope, row: ChatMessage,
    record?: (pid: number, play: () => Promise<void>) => Promise<string>): Promise<{ text?: string; file?: string; label?: string; thumbnail?: boolean }> {
    const win = this.active
    if (!win || !row.at.includes('T') || row.sender === '发送人待确认') throw new AppError('MEDIA', '无法核实该媒体所在的消息。')
    const verifiedTree = async () => {
      const live = (await this.windows(scope.platform)).find(item => item.id === win.id && item.pid === win.pid &&
        item.process_instance === win.process_instance && item.title === win.title)
      if (!live) throw new AppError('MEDIA', '客户端会话变化，已停止媒体操作。')
      const snapshot = await this.snapshot(live, true)
      if (snapshot.complete === false || snapshot.truncated ||
        !this.verified(snapshot.tree, live, scope.chat) && !qqHistoryTranscript(snapshot.tree, scope)) {
        throw new AppError('MEDIA', '无法核实媒体所在会话。')
      }
      return snapshot.tree
    }
    const rawTime = row.at.split('T')[1]
    const label = row.kind === 'voice' ? /语音/ : row.kind === 'image' ? /图片|原图|照片/ : /文件|下载|附件/
    const findRow = (tree: Element) => {
      const rows = elements(tree).filter(node => node.children?.length && /^(?:group|listitem|dataitem|list item)$/i.test(node.role ?? '')).filter(node => {
        const descendants = elements(node)
        return descendants.some(item => item.name?.trim() === row.sender || item.name?.trim() === row.sender + '的头像') &&
          descendants.some(item => [rawTime, rawTime.slice(0, 5), row.at, row.at.replace('T', ' ')].includes(item.name?.trim() ?? '')) &&
          descendants.some(item => /^(?:button|image|listitem|menuitem)$/i.test(item.role ?? '') && label.test(item.name ?? ''))
      })
      const smallest = rows.filter(node => !rows.some(other => other !== node && elements(node).includes(other)))
      if (smallest.length !== 1) throw new AppError('MEDIA', '未找到可唯一定位的媒体消息。')
      return smallest[0]
    }
    const action = (root: Element, names: RegExp) => {
      const hits = elements(root).filter(node => node.ref_id && /^(?:button|menuitem|menu item|link)$/i.test(node.role ?? '') &&
        names.test(node.name?.trim() ?? ''))
      return hits.length === 1 ? hits[0].ref_id : undefined
    }
    const click = async (ref: string) => { await this.call(['click', ref]) }
    const context = async (ref: string | undefined, names: RegExp) => {
      if (!ref) return undefined
      const menu = () => this.call<Snapshot>(['snapshot', '--window-id', win.id, '--surface', 'menu', '--timeout-ms', '900'])
        .catch(() => undefined)
      if (await menu()) return undefined
      await this.call(['right-click', ref]).catch(() => undefined)
      this.signal.throwIfAborted()
      const opened = await menu()
      if (opened?.window?.id !== win.id || opened.complete === false || opened.truncated) return undefined
      const entryAction = action(opened.tree, names)
      if (!entryAction) await this.call(['press', 'escape', '--window-id', win.id]).catch(() => {})
      return entryAction
    }
    let entry = findRow(await verifiedTree())
    const mediaNodes = elements(entry).filter(node => /^(?:button|image)$/i.test(node.role ?? '') && label.test(node.name ?? ''))
    const targetRef = mediaNodes.length === 1 ? mediaNodes[0].ref_id : undefined
    if (row.kind === 'voice') {
      const transcript = (node: Element) => {
        const hits = elements(node).filter(item => /^(?:语音转文字结果|转文字结果|转写结果)[:：]?$/.test(item.name?.trim() ?? '') &&
          item.value?.trim())
        return hits.length === 1 ? hits[0].value!.trim().slice(0, 75000) : undefined
      }
      const existing = transcript(entry)
      if (existing) return { text: existing, label: '客户端转写' }
      const names = /^(?:语音转文字|转文字|转为文字)$/
      const convert = action(entry, names) ?? await context(targetRef ?? entry.ref_id, names)
      if (convert) {
        await click(convert)
        for (const interval of [450, 1250]) {
          await delay(interval, undefined, { signal: this.signal })
          entry = findRow(await verifiedTree())
          const text = transcript(entry)
          if (text) return { text, label: '客户端转写' }
        }
      }
      const play = action(entry, /^(?:播放语音|播放语音消息|播放)$/)
      if (play && record) return { text: await record(win.pid, () => click(play)), label: '本机转写' }
      throw new AppError('MEDIA', '该语音未提供可核实的转写结果或播放控件。')
    }
    const body = row.text.replace(/^\[(?:文件|附件|图片|照片)\]\s*/, '')
    const originalName = /(?:^|\s)([^\\/:*?"<>|\r\n]+?\.(?:jpe?g|png|webp|pdf|docx|xlsx|pptx|md|txt|csv|tsv|json|log|xml))(?=\s|$)/i.exec(body)?.[1]?.trim()
    const suffix = row.kind === 'image' ? extname(originalName ?? '.jpg') || '.jpg' : extname(originalName ?? '')
    if (!suffix) throw new AppError('MEDIA', '附件名称或格式无法核实。')
    const dir = join(this.directory, row.kind === 'image' ? 'images' : 'files')
    const target = join(dir, randomUUID() + suffix)
    await mkdir(dir, { recursive: true })
    const currentWindows = await this.windows(scope.platform)
    const added = async () => (await this.windows(scope.platform)).filter(item => item.pid === win.pid &&
      item.process_instance === win.process_instance && !currentWindows.some(before => before.id === item.id))
    const saveNames = /^(?:图片另存为|另存为|保存原图|保存到电脑)(?:…|\.\.\.)?$/
    let save = action(entry, saveNames)
    let baseline: NativeWindow[] = currentWindows
    let viewer: NativeWindow | undefined
    if (!save && row.kind === 'image') {
      const view = action(entry, /^(?:查看原图|查看图片|打开图片)$/) ?? targetRef
      if (view) {
        await click(view)
        await delay(300, undefined, { signal: this.signal })
        const viewers = (await added()).filter(item => /图片|照片|image/i.test(item.title))
        if (viewers.length === 1) {
          viewer = viewers[0]
          const picture = await this.snapshot(viewer, true)
          if (picture.complete !== false && !picture.truncated) save = action(picture.tree, saveNames)
          baseline = [...baseline, viewers[0]]
        }
      }
    }
    if (!save && !viewer && row.kind === 'file') save = await context(targetRef ?? entry.ref_id, saveNames)
    if (save) {
      await click(save)
      await delay(350, undefined, { signal: this.signal })
      const dialogs = (await added()).filter(item => !baseline.some(before => before.id === item.id) && /^(?:另存为|保存|Save As)$/i.test(item.title))
      if (dialogs.length !== 1) throw new AppError('MEDIA', '另存为窗口无法唯一核实。')
      const dialog = await this.snapshot(dialogs[0], true)
      const fields = elements(dialog.tree).filter(node => node.ref_id && /^(?:edit|text field|textbox|combobox)$/i.test(node.role ?? '') &&
        /^(?:文件名|File name)(?:\([A-Z]\))?[:：]?$/i.test(node.name?.trim() ?? ''))
      if (fields.length !== 1) throw new AppError('MEDIA', '另存为窗口没有可确认的文件名输入框。')
      await this.call(['set-value', fields[0].ref_id!, '--stdin'], target)
      const refreshed = await this.snapshot(dialogs[0], true)
      const verified = elements(refreshed.tree).some(node => node.role === fields[0].role && node.value === target)
      const commit = action(refreshed.tree, /^(?:保存|Save)(?:\([A-Z]\))?$/i)
      if (!verified || !commit) throw new AppError('MEDIA', '保存位置无法核实。')
      await click(commit)
    } else {
      const download = action(entry, /^(?:下载|下载文件|下载图片)$/)
      if (download) {
        await click(download)
        await delay(650, undefined, { signal: this.signal })
        entry = findRow(await verifiedTree())
      }
      const paths = elements(entry).filter(node => /^(?:本地路径|文件路径|保存路径)[:：]?$/.test(node.name?.trim() ?? '') &&
        typeof node.value === 'string')
      const source = paths.length === 1 && paths[0].value
      const home = process.env.USERPROFILE
      if (!source || !home || !isAbsolute(source) || !originalName || basename(source).toLowerCase() !== originalName.toLowerCase()) {
        if (row.kind === 'image') {
          let thumbnails = mediaNodes.filter(node => node.role === 'image' && node.bounds)
          if (viewer) {
            const found = await this.snapshot(viewer, true)
            if (found.complete !== false && !found.truncated) {
              thumbnails = elements(found.tree).filter(node => node.role === 'image' && node.bounds && node.bounds.width >= 64 && node.bounds.height >= 64)
            }
          }
          if (thumbnails.length === 1 && (!viewer || viewer.bounds)) {
            const path = await this.thumbnail(viewer ?? win, thumbnails[0].bounds!)
            return { file: path, label: '仅缩略图', thumbnail: true }
          }
        }
        throw new AppError('MEDIA', download ? '客户端未公开已下载文件的可核实路径。' : '当前客户端未提供可核实的下载或另存为控件。')
      }
      const path = await realpath(source)
      const within = relative(await realpath(home), path)
      const stat = await lstat(path)
      const cache = scope.platform === 'qq' ? /(?:^|[\\/])(?:FileRecv|nt_qq[\\/]nt_data[\\/]File)(?:[\\/]|$)/i :
        /(?:^|[\\/])(?:xwechat_files[\\/][^\\/]+[\\/]msg[\\/](?:file|attach)|WeChat Files[\\/][^\\/]+[\\/]FileStorage)(?:[\\/]|$)/i
      if (!within || within.startsWith('..') || isAbsolute(within) || !cache.test(within) || !stat.isFile() || stat.size > 30_000_000) {
        throw new AppError('MEDIA', '客户端附件路径不在可核对的用户目录内，或文件超过 30 MB。')
      }
      await copyFile(path, target, constants.COPYFILE_EXCL)
    }
    let size = -1
    for (const interval of [200, 500, 1000, 2000]) {
      await delay(interval, undefined, { signal: this.signal })
      const file = await lstat(target).catch(() => undefined)
      if (!file?.isFile() || file.isSymbolicLink()) continue
      if (file.size > 30_000_000) throw new AppError('MEDIA', '附件超过 30 MB。')
      if (file.size > 0 && file.size === size) return { file: target, label: originalName ?? '原图' }
      size = file.size
    }
    throw new AppError('MEDIA', '附件下载未完成或客户端未保存到隔离目录。')
  }

  private async thumbnail(win: NativeWindow, bounds: Bounds) {
    const window = win.bounds
    if (!window || ![window.x, window.y, window.width, window.height, bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) ||
      bounds.width < 20 || bounds.height < 20 || bounds.x < window.x || bounds.y < window.y ||
      bounds.x + bounds.width > window.x + window.width || bounds.y + bounds.height > window.y + window.height) {
      throw new AppError('MEDIA', '无法确定缩略图的独立区域。')
    }
    const directory = join(this.directory, 'screenshots')
    await mkdir(directory, { recursive: true })
    const raw = join(directory, randomUUID() + '.png')
    const crop = join(directory, randomUUID() + '.png')
    try {
      await this.call(['screenshot', '--window-id', win.id, raw])
      const { nativeImage } = await import('electron')
      const image = nativeImage.createFromPath(raw)
      const size = image.getSize()
      const sx = size.width / window.width
      const sy = size.height / window.height
      if (image.isEmpty() || Math.abs(sx - sy) > 0.03) throw new AppError('MEDIA', '截图与窗口坐标不一致。')
      const left = Math.ceil((bounds.x - window.x) * sx)
      const top = Math.ceil((bounds.y - window.y) * sy)
      const right = Math.floor((bounds.x + bounds.width - window.x) * sx)
      const bottom = Math.floor((bounds.y + bounds.height - window.y) * sy)
      if (right <= left || bottom <= top) throw new AppError('MEDIA', '缩略图区域为空。')
      await writeFile(crop, image.crop({ x: left, y: top, width: right - left, height: bottom - top }).toPNG(), { flag: 'wx' })
      return crop
    } finally { await rm(raw, { force: true }) }
  }

  private async nextPage(state: Scan, scope: ChatScope, direction: 'up' | 'down') {
    let before = await this.scanPage(state.win, scope)
    if (!before.scroll) throw new AppError('CLIENT', '没有可核实的历史滚动控件，日期覆盖未知。')
    const same = (rows: ChatMessage[]) => rows.length === state.previous.length &&
      rows.every((row, index) => chatKey(row) === chatKey(state.previous[index]))
    if (!same(before.rows)) throw new AppError('CLIENT', '历史窗口位置已变化，已停止自动翻页。')
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!before.scroll) break
      try { await this.call(['scroll', before.scroll, '--direction', direction, '--amount', '3']) }
      catch { this.signal.throwIfAborted() }
      for (const interval of [220, 550]) {
        await delay(interval, undefined, { signal: this.signal })
        const page = await this.scanPage(state.win, scope)
        if (page.rows.length && !same(page.rows)) return page
        before = page
      }
    }
    throw new AppError('CLIENT', '翻页两次后未检测到新记录，无法核实日期边界。')
  }

  private async setDateRange(win: NativeWindow, tree: Element, scope: ChatScope) {
    function dateControl(root: Element, name: string) {
      const matches = elements(root).filter(node => node.name?.trim() === name && node.ref_id &&
        /^(?:edit|textbox|date picker|datepicker|text ?field)$/i.test(node.role ?? ''))
      return matches.length === 1 ? matches[0] : undefined
    }
    const start = dateControl(tree, '开始日期')
    const end = dateControl(tree, '结束日期')
    if (!start || !end || start.ref_id === end.ref_id) return false
    await this.call(['set-value', start.ref_id!, '--stdin'], scope.start)
    const refreshed = await this.snapshot(win)
    if (!this.verified(refreshed.tree, win, scope.chat)) throw new AppError('CLIENT', '当前会话已变化，请手动核对日期。')
    const next = dateControl(refreshed.tree, '结束日期')
    if (!next) throw new AppError('CLIENT', '客户端结束日期控件已变化，请手动核对。')
    await this.call(['set-value', next.ref_id!, '--stdin'], scope.end)
    const applied = await this.snapshot(win)
    if (!this.verified(applied.tree, win, scope.chat) ||
      calendarDay(dateControl(applied.tree, '开始日期')?.value?.trim() ?? '') !== scope.start ||
      calendarDay(dateControl(applied.tree, '结束日期')?.value?.trim() ?? '') !== scope.end) {
      throw new AppError('CLIENT', '客户端日期控件未确认起止值。')
    }
    return true
  }

  private regions(tree: Element) {
    const roots = elements(tree).filter(node => historyRegions.test(node.name?.trim() ?? '') &&
      /^(?:list|group|pane|document|edit|text)$/i.test(node.role ?? '') && (node.children?.length || node.value))
    return roots.filter(node => !roots.some(parent => parent !== node && elements(parent).includes(node)))
  }

  async playbackPid(scope: ChatScope) {
    const win = await this.chooseWindow(scope.platform, scope.chat)
    const snapshot = await this.snapshot(win)
    if (!this.verified(snapshot.tree, win, scope.chat) || !this.regions(snapshot.tree).length || !Number.isSafeInteger(win.pid) || win.pid <= 0) {
      throw new AppError('CLIENT', '无法确认语音所在客户端，请提供该条语音文件或转写。')
    }
    return win.pid
  }
}
