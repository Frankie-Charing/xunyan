import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { basename, extname, isAbsolute, join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import type { ChatCandidate, ChatMessage, ChatPlatform, ChatScope } from '../shared/chat.js'
import { chatKey, chronologicalDays, coverageFor, dayEvidence, mergeChatPage, pageRowKey } from './chat-pages.js'
import { calendarDay, importTranscript, isEmptyHistoryLabel, unreadWeixinBody, visualChatTranscript, visualStamp, visualWeixinDatePill, visualWeixinDateResult, visualWeixinEmptyDay, visualWeixinHistory, weixinLocateLink, weixinMainHeader, weixinOcrName } from './chat-transcript.js'
import { layoutOcr, type OcrLine } from './documents.js'
import { qqCalendarCell, qqCalendarGrid, qqHistoryTranscript, qqHistoryWindow } from './qq-history.js'
import { AppError } from './store.js'
import { publicUrl } from './public-links.js'

type Bounds = { x: number; y: number; width: number; height: number }
type VoiceBubble = Bounds & { screenX: number; screenY: number; frameX: number; frameY: number; duration: number; outgoing: boolean; highlighted?: boolean; result?: string }
type CalendarPopup = Bounds & { handle: number; year?: { x: number; y: number }; month?: { x: number; y: number } }
type Element = { name?: string; role?: string; value?: string; ref_id?: string; children?: Element[]; available_actions?: string[]; bounds?: Bounds; states?: string[] }
type NativeWindow = { id: string; pid: number; app_name: string; title: string; accessible?: boolean; minimized?: boolean; process_instance?: string;
  bounds?: Bounds }
type Snapshot = { tree: Element; complete?: boolean; truncated?: boolean; window?: { id: string } }
type DateRead = { rows: ChatMessage[]; empty?: boolean; systemOnly?: boolean; activityDays?: ReadonlySet<string>; total?: number; ends?: boolean }
type Scan = { win: NativeWindow; previous: ChatMessage[]; lower: string; upper: string; issues: string[]; visited: Set<string>;
  pending?: ChatMessage[]; verified: boolean; rangeEmpty?: boolean; pages: number; direction?: 'down' | 'up'; switched?: boolean;
  olderDirection?: 'down' | 'up'; days?: Set<string>; triedDays?: Set<string>; emptyDays?: Set<string>; clientEmptyDays?: Set<string>; systemOnlyDays?: Set<string>;
  activityDays?: Set<string>; pendingActivity?: ReadonlySet<string>; failedDays?: Set<string>; clientCountDays?: Map<string, number>; clientEndDays?: Set<string>;
  omittedDays?: Set<string>; spans?: { lower: string; upper: string }[]; span?: { lower: string; upper: string }; pageClean?: boolean;
  calendarOnly?: boolean; unstitchedPages?: number; pageChain?: ChatMessage[]; scrollMethod?: 'native' | 'wheel'; returnPages?: Set<string>;
  qqDateScopeVerified?: boolean; wheelRecovery?: Set<'up' | 'down'>; fineWheel?: boolean;
  shareCheckFailed?: boolean }
const allDays = { start: '1900-01-01', end: '9999-12-31' }
const applications: Record<ChatPlatform, RegExp> = {
  qq: /^(?:qq|qqnt)(?:\.exe)?$/i, wechat: /^(?:微信|wechat|weixin)(?:\.exe)?$/i,
}
const nativeNames: Record<ChatPlatform, string[]> = { qq: ['QQ'], wechat: ['Weixin', 'WeChat', '微信'] }
const searches = /^(?:搜索|全局搜索|搜索联系人|搜索联系人和群聊|搜索联系人、群聊|Search)$/i
const histories = /^(?:(?:查看|打开|查找|搜索)?聊天记录|消息记录|历史记录|History)$/i
const signIn = /^(?:登录|扫码登录|账密登录|进入微信|切换账号|手机确认登录)$/
const resultNames = /^(?:搜索结果|联系人|好友|群聊|群组|Contacts|Groups)$/i
const historyRegions = /^(?:(?:聊天|搜索|消息)记录(?:列表)?|聊天消息(?:列表)?|消息列表|搜索结果(?:列表)?|History|Messages)$/i
const weixinMainTitle = /^(?:微信|Weixin|WeChat)$/i
const weixinGenericHistory = /^(?:查找聊天内容|查找聊天记录|搜索聊天记录|聊天记录)$/
const exec = promisify(execFile)
const normalizedLabel = (raw: string) => raw.replace(/\s/g, '').replace(/[（(]\d+[）)]$/, '')
const pageKey = (rows: ChatMessage[]) => createHash('sha256').update(JSON.stringify(rows.map(pageRowKey))).digest('hex')

export function weixinGroupResult(lines: OcrLine[], name: string) {
  const likely = /^(最佳匹配|最常使用|最常联系|最近使用|最近会话|最匹配)$/
  const headings = lines.filter(row => likely.test(normalizedLabel(row.text)) ||
    /^(群聊|联系人|聊天记录|文件|公众号|小程序|网页)$|搜索.*结果/.test(normalizedLabel(row.text))).sort((a, b) => a.y - b.y)
  const groups = headings.filter(row => normalizedLabel(row.text) === '群聊')
  const sections = groups.length ? groups : headings.filter(row => likely.test(normalizedLabel(row.text)))
  const rows = sections.flatMap(section => {
    const stop = headings[headings.indexOf(section) + 1]?.y ?? Infinity
    return lines.filter(row => row.y > section.y + section.height && row.y + row.height < stop && row.x > section.x)
  })
  const expected = normalizedLabel(name)
  const exact = rows.filter(row => normalizedLabel(row.text) === expected)
  if (exact.length) return exact.length === 1 ? exact[0] : undefined
  // OCR candidates can open the group, but its history or exact header must verify the name.
  const matches = expected.length < 6 ? [] : rows.filter(row => {
    const label = normalizedLabel(row.text)
    return label.length <= expected.length + 3 && weixinOcrName(label.slice(-expected.length), expected)
  })
  return matches.length === 1 ? matches[0] : undefined
}

export function weixinAdjacentOverlap(previous: ChatMessage[], before: number[], next: ChatMessage[], after: number[], direction: 'up' | 'down') {
  const normalized = (row: ChatMessage) => row.text.normalize('NFKC').replace(/[\p{P}\p{S}\s]/gu, '')
  const near = (left: string, right: string) => {
    if (left === right) return true
    if (Math.abs(left.length - right.length) > 1 || Math.min(left.length, right.length) < 5) return false
    const first = [...left].findIndex((char, i) => char !== right[i])
    const i = first === -1 ? left.length : first
    return left.slice(i + (left.length >= right.length ? 1 : 0)) === right.slice(i + (right.length >= left.length ? 1 : 0))
  }
  const matches = []
  for (let size = 2; size <= Math.min(previous.length, next.length); size++) {
    const start = direction === 'down' ? previous.length - size : 0
    const end = direction === 'down' ? 0 : next.length - size
    const shift = before[start] - after[end]
    if (direction === 'down' ? shift < 3 : shift > -3) continue
    const exact = new Set<string>()
    const stamps = new Set<string>()
    let aligned = 0, plausible = 0
    for (let index = 0; index < size; index++) {
      const a = previous[start + index], b = next[end + index]
      if (a.at !== b.at || a.sender !== b.sender || a.kind !== b.kind || Math.abs(before[start + index] - after[end + index] - shift) > 5) break
      aligned++
      stamps.add(a.at)
      const key = pageRowKey(a)
      if (key === pageRowKey(b)) exact.add(key)
      else if (!near(normalized(a), normalized(b))) continue
      plausible++
    }
    if (aligned === size && (exact.size >= 2 || exact.size === 1 && (plausible === size || stamps.size >= 3))) matches.push(size)
  }
  return matches.length === 1 ? matches[0] : 0
}

function weixinSearchLabel(raw: string) {
  return normalizedLabel(raw).replace(/^[Q0ＯO○〇◎⌕·]{1,2}(?=\p{Script=Han})/iu, '').replace(/[×✕✖丨|]+$/, '')
}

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

export function weixinHistoryTitle(win: Pick<NativeWindow, 'app_name' | 'title'>, name: string) {
  if (!applications.wechat.test(win.app_name)) return false
  if ([`${name} - 聊天记录`, `聊天记录 - ${name}`, `查找聊天内容 - ${name}`].includes(win.title.trim())) return true
  const match = /^(.+?)\s*的聊天记录(?:\s*[（(]\d+[）)])?$/u.exec(win.title.trim())
  const label = match?.[1].trim()
  if (!label) return false
  if (label === name) return true
  const quoted = /^(?:与\s*)?(?:"([^"]+)"|“([^”]+)”)$/u.exec(label)
  const channel = quoted?.[1] ?? quoted?.[2] ?? label
  return channel === name || channel.replace(/^(?:\p{Extended_Pictographic}[\uFE0E\uFE0F]?\s*)+/u, '') === name
}

export function weixinHistoryHeader(rows: OcrLine[], width: number, height: number, chat: string) {
  const top = rows.filter(row => row.y < Math.min(240, height * .24) && row.x < width * .88)
    .map(row => normalizedLabel(row.text))
  const name = normalizedLabel(chat)
  const groups = top.filter(label => [name, `${name}的聊天记录`, `当前聊天：${name}`, `当前聊天:${name}`, `查找聊天内容：${name}`].includes(label))
  return groups.length === 1 && top.some(label => /^(?:查找聊天内容|聊天记录|搜索聊天记录|搜索|日期|图片与视频|文件)$/.test(label)) &&
    !top.includes('全部聊天')
}

export function weixinHistoryEntry(rows: OcrLine[], width: number, height: number) {
  const panel = rows.filter(row => row.x > width * .65 && row.y > height * .125 && row.y + row.height < height - 12)
  if (!panel.some(row => /^(?:聊天信息|群聊名称|群公告|群管理|群成员|群聊备注|消息免打扰|置顶聊天|保存到通讯录)$/.test(normalizedLabel(row.text)))) return
  const entries = panel.filter(row => /^(?:查找聊天内容|查找聊天记录)$/.test(normalizedLabel(row.text)))
  return entries.length === 1 ? entries[0] : undefined
}

export function weixinCalendarMonth(lines: OcrLine[], height: number) {
  const heading = lines.filter(line => line.y < height * .27)
  const labels = heading.map(line => normalizedLabel(line.text))
  const full = labels.flatMap(label => {
    const match = /^(\d{4})(?:年|[-/.])(0?[1-9]|1[0-2])月?$/.exec(label)
    return match ? [Number(match[1]) * 12 + Number(match[2]) - 1] : []
  })
  const years = labels.filter(label => /^\d{4}年$/.test(label))
  const months = labels.filter(label => /^(?:0?[1-9]|1[0-2])月$/.test(label))
  if (years.length === 1 && months.length === 1) full.push(parseInt(years[0]) * 12 + parseInt(months[0]) - 1)
  const distinct = new Set(full)
  if (distinct.size !== 1 || years.length > 1 || months.length > 1) return
  const month = full[0]
  if (years.length && parseInt(years[0]) !== Math.floor(month / 12) || months.length && parseInt(months[0]) !== month % 12 + 1) return
  return { month, heading }
}

export function weixinCalendarGrid(options: OcrLine[], menu: Pick<CalendarPopup, 'width' | 'height' | 'month'>, year: number, month: number) {
  const height = menu.height * 3, width = menu.width * 3
  const number = /^(?:[1-9]|[12]\d|3[01])$/
  const tokens = options.flatMap(line => number.test(normalizedLabel(line.text)) ? [line] : line.words?.filter(word => word.text) ?? [line])
  const weekday = tokens.filter(line => line.y > height * .23 && line.y < height * .34 &&
    /^[日天一二三四五六]$/.test(normalizedLabel(line.text))).sort((a, b) => a.x - b.x)
  const labels = weekday.map(line => normalizedLabel(line.text)).join('').replace('天', '日')
  const cleanWeek = /^(日一二三四五六|一二三四五六日)$/.test(labels) && weekday.every(line => Math.abs(line.y - weekday[0].y) <= 20)
  const grid = tokens.flatMap(line => {
    const text = normalizedLabel(line.text)
    return line.y > height * .30 && line.y < height * .82 && number.test(text) ? [{ ...line, text }] : []
  })
  const sunday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay()
  if (cleanWeek) {
    const centers = weekday.slice(0, 2).map(line => line.x + line.width / 2) as [number, number]
    return qqCalendarGrid(grid, centers, (sunday + (labels[0] === '一' ? 6 : 0)) % 7, 1 / 3, 1 / 3)
  }
  if (!menu.month) return
  const center = (line: OcrLine) => line.x + line.width / 2
  const median = (values: number[]) => values.sort((left, right) => left - right)[Math.floor(values.length / 2)]
  const matches = [sunday, (sunday + 6) % 7].flatMap(first => {
    const slot = (line: OcrLine) => first + Number(line.text) - 1
    const pitches = grid.flatMap(left => grid.flatMap(right => {
      const gap = slot(right) - slot(left)
      if (gap <= 0 || Math.floor(slot(left) / 7) !== Math.floor(slot(right) / 7) || Math.abs(left.y - right.y) > 14) return []
      const pitch = (center(right) - center(left)) / gap
      return pitch >= 99 && pitch <= 195 ? [pitch] : []
    }))
    if (pitches.length < 3) return []
    const pitch = median(pitches)
    const left = median(grid.map(line => center(line) - (slot(line) % 7) * pitch))
    if (Math.abs(left + 3 * pitch - width / 2) > width * .035) return []
    const fit = qqCalendarGrid(grid, [left, left + pitch], first, 1 / 3, 1 / 3)
    return fit ? [fit] : []
  })
  return matches.length === 1 ? matches[0] : undefined
}

function matchesTitle(win: NativeWindow, name: string) {
  return [name, name + ' - 聊天记录', '聊天记录 - ' + name].includes(win.title) || weixinHistoryTitle(win, name)
}

export class ChatDesktop {
  private active?: NativeWindow
  private trayTried = false
  private visualWeixin?: { id: string; pid: number; chat: string; selected: boolean }
  private historyWeixin?: NativeWindow & { chat: string }
  private shareScan?: { scope: ChatScope; stopAt: number; copy: boolean; selected?: Set<string>; failed?: boolean }
  private shares = new Map<string, { url?: string }>()
  private scanRoot?: { id: string; ref: string }
  private qqMediaPage?: { id: string; rows: ChatMessage[] }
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
            reject(new AppError(typeof code === 'string' && /^[A-Z_]{3,40}$/.test(code) ? code : 'CLIENT', m))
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
    let windows = await this.windows(platform)
    const needsMain = platform === 'wechat' && !chat
    const available = (items: NativeWindow[]) => needsMain ? items.some(win => weixinMainTitle.test(win.title.trim())) : items.length > 0
    if (!available(windows) && !this.trayTried) {
      this.trayTried = true
      const taskbar = await this.call<Snapshot>(['snapshot', '--surface', 'taskbar', '--max-depth', '16', '--include-bounds']).catch(() => undefined)
      this.signal.throwIfAborted()
      if (!taskbar) throw new AppError('CLIENT_DESKTOP', '无法访问 Windows 桌面或系统托盘。请确认桌面已解锁后重试。')
      const nodes = taskbar && taskbar.complete !== false && !taskbar.truncated ? elements(taskbar.tree) : []
      const overflow = nodes.filter(node => node.role === 'button' && node.bounds && node.name === '显示隐藏的图标')
      const icons = nodes.filter(node => node.role === 'button' && node.ref_id && node.bounds && overflow.length === 1 &&
        node.bounds.x > overflow[0].bounds!.x && node.bounds.y === overflow[0].bounds!.y &&
        (platform === 'qq' ? /^QQ\s*[:：]/i.test(node.name?.trim() ?? '') : /^微信$/.test(node.name?.trim() ?? '')))
      if (icons.length === 1) {
        await this.call(['click', icons[0].ref_id!]).catch(() => undefined)
        for (const interval of [350, 800]) {
          await delay(interval, undefined, { signal: this.signal })
          windows = await this.windows(platform)
          if (available(windows)) break
        }
      }
    }
    if (platform === 'wechat') {
      if (chat) {
        const history = await this.findWeixinHistory(windows, chat)
        if (history) return history
        windows = windows.filter(win => !weixinGenericHistory.test(win.title.trim()))
      } else {
        const main = windows.filter(win => weixinMainTitle.test(win.title.trim()))
        if (main.length === 1) return main[0]
        throw new AppError('CLIENT_SEARCH', '微信主窗口无法唯一核实，无法使用全局搜索。')
      }
    }
    const bound = windows.find(win => win.id === this.active?.id && win.process_instance === this.active.process_instance)
    const titleMatch = windows.filter(win => chat && matchesTitle(win, chat))
    if (titleMatch.length === 1) return titleMatch[0]
    if (platform === 'qq' && chat && titleMatch.length > 1) {
      const history = []
      for (const item of titleMatch) {
        const snapshot = await this.snapshot(item).catch(() => undefined)
        this.signal.throwIfAborted()
        if (snapshot && qqHistoryWindow(snapshot.tree, chat)) history.push(item)
      }
      if (history.length === 1) return history[0]
      throw new AppError('CLIENT', 'QQ 存在多个同名窗口，且未能唯一确认历史记录窗口。')
    }
    if (titleMatch.length > 1) throw new AppError('CLIENT', '微信存在多个同名历史窗口，已停止以免读取错误会话。')
    if (bound) return bound
    if (platform === 'wechat') {
      const main = windows.filter(win => (win.bounds?.width ?? 0) >= 600 && (win.bounds?.height ?? 0) >= 450)
      if (main.length === 1) return main[0]
      const nativeMain = main.filter(win => weixinMainTitle.test(win.title.trim()))
      if (nativeMain.length === 1) return nativeMain[0]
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
    // QQ labels sections with a static sibling and represents each result as an option.
    for (const section of elements(tree)) {
      let kind: ChatCandidate['kind'] | undefined
      for (const child of section.children ?? []) {
        const label = child.name?.trim() ?? ''
        if (/^(?:statictext|heading|label)$/i.test(child.role ?? '')) {
          kind = /^(群聊|群组)$/.test(label) ? 'group' : /^(联系人|好友)$/.test(label) ? 'private' : undefined
          continue
        }
        if (!kind) continue
        for (const option of elements(child)) {
          if (option.role !== 'option' || !option.ref_id) continue
          const title = option.name?.trim()
          const direct = (option.children ?? []).some(group => group.children?.some(node =>
            /^(?:statictext|text|label)$/i.test(node.role ?? '') && node.name?.trim() === name))
          if (title === name || kind === 'group' && direct && title?.replace(/\s+[（(][^（）()\r\n]{1,12}[）)]$/, '') === name ||
            (!title && direct)) matches.set(option.ref_id, { node: option, kind })
        }
      }
    }
    return [...matches.values()]
  }

  async find(scope: ChatScope): Promise<ChatCandidate[]> {
    const win = await this.chooseWindow(scope.platform, scope.chat)
    const group = () => [{ name: scope.chat, kind: scope.kind }]
    if (scope.platform === 'wechat' && this.isWeixinHistory(win, scope.chat)) return group()
    if (scope.platform === 'wechat' && scope.kind === 'group' && weixinMainTitle.test(win.title.trim()) &&
      await this.openWeixinHistory(win, scope)) return group()
    this.active = win
    const before = await this.snapshot(win).catch(error => {
      this.signal.throwIfAborted()
      if (scope.platform !== 'wechat' || scope.kind !== 'group') throw error
      return undefined
    })
    if (!before) { await this.weixinSearch(scope); return group() }
    this.checkSignedIn(before.tree)
    const fields = elements(before.tree).filter(node => node.ref_id && /^(?:edit|text ?field|textbox|searchbox|combobox)$/i.test(node.role ?? '') &&
      searches.test(node.name?.trim() ?? ''))
    if (!fields.length && scope.platform === 'wechat' && scope.kind === 'group') {
      await this.weixinSearch(scope)
      return group()
    }
    if (fields.length !== 1) throw new AppError('CLIENT_SEARCH', fields.length
      ? '客户端公开了多个搜索框，无法确认全局搜索入口。'
      : '当前客户端界面未公开可操作的搜索框。请在目标会话的聊天记录窗口重试。')
    if (fields[0].value?.trim() !== scope.chat) await this.call(['set-value', fields[0].ref_id!, '--stdin'], scope.chat)
    for (const interval of [250, 450, 800]) {
      await delay(interval, undefined, { signal: this.signal })
      const found = this.candidateNodes((await this.snapshot(win)).tree, scope.chat)
      if (found.length) return found.map(item => ({ name: scope.chat, kind: item.kind }))
    }
    return []
  }

  private checkSignedIn(tree: Element) {
    const nodes = elements(tree)
    if (nodes.some(node => /^(?:button|link)$/i.test(node.role ?? '') && signIn.test(node.name?.trim() ?? '')) &&
      !nodes.some(node => searches.test(node.name?.trim() ?? ''))) {
      throw new AppError('CLIENT_LOGIN', '当前显示的是登录界面。请使用系统托盘中已登录的客户端。')
    }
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
    if (this.shareScan || scope.platform !== 'wechat') return this.readWindow(scope, chooseCandidate, filter)
    this.shareScan = { scope, stopAt: Date.now() + 30_000, copy: false }
    try { return await this.readWindow(scope, chooseCandidate, filter) }
    finally { this.shareScan = undefined }
  }

  private async readWindow(scope: ChatScope, chooseCandidate: boolean, filter: boolean) {
    let win = await this.chooseWindow(scope.platform, scope.chat)
    const history = scope.platform === 'wechat' && this.isWeixinHistory(win, scope.chat)
    const visual = scope.platform === 'wechat' && this.visualWeixin
    if (chooseCandidate && !history && visual && visual.id === win.id && visual.pid === win.pid && visual.chat === scope.chat && visual.selected) {
      return await this.openWeixinHistory(win, scope) ?? this.viewport(win, scope, true)
    }
    if (!chooseCandidate && scope.platform === 'wechat' && weixinMainTitle.test(win.title.trim())) {
      const opened = await this.openWeixinHistory(win, scope)
      if (opened) return opened
    }
    let snapshot
    try { snapshot = await this.snapshot(win) }
    catch (error) {
      this.signal.throwIfAborted()
      if (scope.platform !== 'wechat' || chooseCandidate && !history) throw error
      return this.viewport(win, scope)
    }
    this.checkSignedIn(snapshot.tree)
    if (scope.platform === 'qq' && !chooseCandidate) {
      const history = qqHistoryTranscript(snapshot.tree, scope)
      if (history) { this.active = win; return history }
    }
    if (chooseCandidate && !history) {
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
      if (scope.platform === 'wechat' && (!chooseCandidate || history)) return this.viewport(win, scope)
      throw new AppError('CLIENT', '无法确认当前会话身份，请核对会话名称或导入指定记录。')
    }
    let regions = this.regions(snapshot.tree)
    if (!regions.length) {
      if (scope.platform === 'wechat' && (history || weixinMainTitle.test(win.title.trim()))) return this.viewport(win, scope)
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

  private async viewport(win: NativeWindow, scope: ChatScope, selectedVisually = false, checkEmptyDate?: string) {
    const titled = weixinHistoryTitle(win, scope.chat)
    const history = this.isWeixinHistory(win, scope.chat)
    const shareScan = history && this.shareScan?.scope.chat === scope.chat ? this.shareScan : undefined
    const image = history ? join(this.directory, 'screenshots', randomUUID() + '.png') : undefined
    try {
      const { rows, width, height, bodyRows } = await this.readVisualWindow(win, scope, image, checkEmptyDate)
      if (width < (history ? 600 : 900) || height < (history ? 500 : 400)) throw new AppError('CLIENT', '请展开微信窗口及目标会话。')
      if (history && !titled && !weixinHistoryHeader(rows, width, height, scope.chat)) {
        throw new AppError('CLIENT', '微信查找窗口未显示可核对的目标会话及搜索范围。')
      }
      const voices = image ? await this.withVoiceBubbles(win, image, true, false, async bubbles => bubbles).catch(() => {
        this.signal.throwIfAborted()
        return []
      }) : []
      const historyResult = history ? visualWeixinHistory(rows, width, height, scope, new Date(), bodyRows, voices, checkEmptyDate) : undefined
      const result = historyResult ?? visualChatTranscript(rows, width, height, scope)
      if (image && shareScan && historyResult) await this.collectWeixinShares(win, image, historyResult.rows, historyResult.cardSpots, shareScan)
      if (!history) this.visualWeixin = { id: win.id, pid: win.pid, chat: scope.chat, selected: selectedVisually }
      this.active = win
      const dateFilter = history && rows.some(line => line.y < height * .22 && line.x > width * .68 &&
        /^日期(?:\d|[一二三四五六])$/.test(normalizedLabel(line.text)))
      const emptyDay = history && !!checkEmptyDate && !result.rows.length && visualWeixinEmptyDay(rows, width, height, checkEmptyDate)
      const dayResult = history && checkEmptyDate ? visualWeixinDateResult(rows, width, height, checkEmptyDate) : undefined
      return { ...result, height, dateFilter, dayPill: history && visualWeixinDatePill(rows, width, height), emptyDay, dayResult,
        systemDay: historyResult?.systemDay }
    } finally { if (image) await rm(image, { force: true }) }
  }

  private shareKey(row: ChatMessage) {
    return JSON.stringify([row.at, row.sender, row.text.split('\n', 1)[0].normalize('NFKC').replace(/\s/g, '')])
  }

  private async weixinNative(win: NativeWindow, action: string, ...args: string[]) {
    const handle = /^w-(\d+)$/.exec(win.id)?.[1]
    if (!handle) throw new AppError('MEDIA', '无法核实微信窗口。')
    const script = fileURLToPath(new URL('../../desktop/chat-weixin-search.ps1', import.meta.url))
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-File', script,
      '-Action', action, '-WindowHandle', handle, '-ProcessId', String(win.pid), ...args],
    { windowsHide: true, timeout: 12_000, signal: action === 'card-dismiss' ? undefined : this.signal })
    return stdout.trim()
  }

  private async withVoiceBubbles<T>(win: NativeWindow, image: string, history: boolean, readResult: boolean,
    consume: (bubbles: VoiceBubble[]) => Promise<T>) {
    const dir = await mkdtemp(join(this.directory, 'weixin-voice-'))
    try {
      const bubbles = JSON.parse(await this.weixinNative(win, 'voice-bubbles', '-SourcePath', image,
        '-OutputPath', join(dir, 'bubble'), ...(history ? ['-History'] : []))) as VoiceBubble[]
      for (const bubble of bubbles) {
        bubble.result = readResult && bubble.result && /^bubble-\d+\.png$/.test(bubble.result) ? join(dir, bubble.result) : undefined
      }
      return await consume(bubbles)
    } finally { await rm(dir, { recursive: true, force: true }) }
  }

  private async clickVoiceMenu(win: NativeWindow, bubble: VoiceBubble, labels: RegExp) {
    const dir = await mkdtemp(join(this.directory, 'weixin-menu-'))
    const image = join(dir, 'menu.png')
    const point = ['-X', String(bubble.screenX), '-Y', String(bubble.screenY)]
    let menu: (Bounds & { handle: number }) | undefined
    try {
      const opened = await this.weixinNative(win, 'card-menu', ...point, '-OutputPath', image).catch(() => '')
      if (opened) throw new AppError('MEDIA', '微信已打开其他菜单，请关闭后重试。')
      await this.clickClientPoint(win, bubble.screenX, bubble.screenY, true)
      menu = JSON.parse(await this.weixinNative(win, 'card-menu', ...point, '-OutputPath', image)) as Bounds & { handle: number }
      const choices = (await layoutOcr(image, this.directory, this.signal)).flatMap(line => {
        const label = normalizedLabel(line.text).replace(/^[\[囡囗□■◎]+/, '')
        return labels.test(label) ? [{ label, line }] : []
      })
      if (choices.length !== 1) throw new AppError('MEDIA', '微信菜单未显示唯一可用的语音操作。')
      const { label, line } = choices[0]
      const x = (line.x + line.width / 2) / 3, y = (line.y + line.height / 2) / 3
      if (x <= 0 || x >= menu.width || y <= 0 || y >= menu.height) throw new AppError('MEDIA', '无法核实微信语音菜单位置。')
      await this.clickClientPoint({ ...win, id: `w-${menu.handle}` }, menu.x + x, menu.y + y, false, win.id.slice(2))
      menu = undefined
      return label
    } finally {
      if (menu) await this.weixinNative(win, 'card-dismiss', '-MenuHandle', String(menu.handle)).catch(() => {})
      await rm(dir, { recursive: true, force: true })
    }
  }

  private async locateWeixinVoice(win: NativeWindow, source: VoiceBubble, spot: { top: number; bottom: number },
    width: number, height: number, image: string) {
    const left = Math.max(Math.ceil(width * .64), source.x + source.width + 8)
    const top = Math.ceil(spot.top)
    const w = Math.min(600, width - 14 - left)
    const h = Math.floor(Math.min(height - 12, spot.bottom - 4, source.y + source.height + 6) - top)
    if (w >= 20 && h >= 12 && h <= 130) {
      const { frameX, frameY } = source
      const lines = await this.clientPointer(win, source.screenX, source.screenY,
        ['-HoverImage', image, '-CropX', String(frameX + left), '-CropY', String(frameY + top), '-CropWidth', String(w), '-CropHeight', String(h)])
        .then(() => layoutOcr(image, this.directory, this.signal)).catch(() => {
          this.signal.throwIfAborted()
          return []
        })
      const link = weixinLocateLink(lines, w * 3, h * 3)
      if (link) {
        await this.clickClientPoint(win, frameX + left + (link.x + link.width / 2) / 3,
          frameY + top + (link.y + link.height / 2) / 3, false, undefined, source)
        return
      }
    }
    await this.clickVoiceMenu(win, source, /^定位到聊天位置$/)
  }

  private async readWeixinVoiceResult(image: string, directory: string) {
    const lines = await layoutOcr(image, directory, this.signal)
    return lines.sort((a, b) => a.y - b.y || a.x - b.x).map(line => line.text).join('\n')
      .replace(/(?<=[\p{Script=Han}，。！？、；：]) +(?=[\p{Script=Han}，。！？、；：])/gu, '').trim()
  }

  private async weixinVoice(scope: ChatScope, row: ChatMessage, history: NativeWindow) {
    const dir = await mkdtemp(join(this.directory, 'weixin-locate-'))
    const image = join(dir, 'window.png')
    const liveHistory = async () => {
      const live = (await this.windows('wechat')).find(win => win.id === history.id && win.pid === history.pid &&
        win.process_instance === history.process_instance && win.title === history.title)
      if (!live || !this.isWeixinHistory(live, scope.chat)) throw new AppError('MEDIA', '微信历史窗口已变化。')
      return live
    }
    try {
      const live = await liveHistory()
      const { rows, width, height, bodyRows } = await this.readVisualWindow(live, scope, image)
      if (!weixinHistoryTitle(live, scope.chat) && !weixinHistoryHeader(rows, width, height, scope.chat)) {
        throw new AppError('MEDIA', '无法核实语音所在的微信历史窗口。')
      }
      const { source, spot } = await this.withVoiceBubbles(live, image, true, false, async bubbles => {
        const parsed = visualWeixinHistory(rows, width, height, scope, new Date(), bodyRows, bubbles)
        const found = parsed.rows.filter(item => item.kind === 'voice' && item.at === row.at && item.duration === row.duration && item.sender === row.sender)
        const spot = found.length === 1 && parsed.voiceSpots.find(item => item.id === found[0].id)
        const matches = spot ? bubbles.filter(bubble => bubble.y === spot.y && bubble.duration === row.duration) : []
        if (!spot || matches.length !== 1) throw new AppError('MEDIA', '未能在当前微信历史窗口核实这条语音。请重新读取对应页面。')
        return { source: matches[0], spot }
      })
      await this.locateWeixinVoice(live, source, spot, width, height, join(dir, 'locate.png'))

      const main = async () => {
        const options = (await this.windows('wechat')).filter(win => weixinMainTitle.test(win.title.trim()) && win.pid === history.pid &&
          win.process_instance === history.process_instance)
        if (options.length !== 1) throw new AppError('MEDIA', '无法核实定位后的微信主窗口。')
        const win = options[0]
        const view = await this.readVisualWindow(win, scope, image)
        if (weixinMainHeader(view.rows, view.width, view.height, scope) !== 'exact') {
          throw new AppError('MEDIA', '微信定位后的会话名称与目标不符。')
        }
        return win
      }
      let selected: { outgoing: boolean; signature?: string; index: number } | undefined
      const target = (bubbles: VoiceBubble[]) => {
        const ordered = [...bubbles].sort((a, b) => a.y - b.y)
        const same = ordered.filter(bubble => bubble.duration === row.duration)
        const signature = JSON.stringify(ordered.map(bubble => [bubble.duration, bubble.outgoing, bubble.x, bubble.width]))
        if (!selected) {
          const highlighted = same.filter(bubble => bubble.highlighted)
          const match = same.length === 1 ? same[0] : highlighted.length === 1 ? highlighted[0] : undefined
          if (match) {
            selected = { outgoing: match.outgoing, signature: same.length > 1 ? signature : undefined, index: ordered.indexOf(match) }
            return match
          }
        } else if (selected.signature === signature) return ordered[selected.index]
        else if (!selected.signature && same.length === 1 && same[0].outgoing === selected.outgoing) return same[0]
        throw new AppError('MEDIA', '微信主会话无法唯一核实刚定位的语音。')
      }
      const nativeLabels = /^(?:语音转文字|转文字|展开文字|显示文字|收起文字)$/
      const apply = async (labels: RegExp) => {
        const win = await main()
        return this.withVoiceBubbles(win, image, false, false, bubbles => this.clickVoiceMenu(win, target(bubbles), labels))
      }
      let action = await apply(nativeLabels)
      if (action === '收起文字') action = await apply(/^(?:语音转文字|转文字|展开文字|显示文字)$/)
      for (const interval of [350, 850, 1600, 2500, 4000, 5000]) {
        await delay(interval, undefined, { signal: this.signal })
        const win = await main()
        const text = await this.withVoiceBubbles(win, image, false, true, async bubbles => {
          const result = target(bubbles).result
          if (!result) return
          return this.readWeixinVoiceResult(result, dir)
        })
        if (/^(?:语音)?(?:转文字|转写|转换)失败[。.]?$/.test(text ?? '')) throw new AppError('MEDIA', '微信提示这条语音转文字失败。')
        if (text && !/^(?:正在)?(?:语音)?(?:转文字|转写|转换)(?:中)?[….。]*$/.test(text)) {
          return { text, label: /^(?:展开|显示)/.test(action) ? '微信转写（已保存的结果）' : '微信转写' }
        }
      }
      throw new AppError('MEDIA', '微信尚未显示这条语音可读取的转写。')
    } finally { await rm(dir, { recursive: true, force: true }) }
  }

  weixinShare(row: ChatMessage) { return this.shares.get(this.shareKey(row)) }

  async resolveVisibleWeixinLinks(scope: ChatScope, rows: ChatMessage[]) {
    if (scope.platform !== 'wechat' || !rows.length) return
    const win = await this.chooseWindow('wechat', scope.chat)
    if (!this.isWeixinHistory(win, scope.chat)) return
    this.shareScan = { scope, stopAt: Date.now() + 30_000, copy: true, selected: new Set(rows.map(row => this.shareKey(row))) }
    try { await this.viewport(win, scope) }
    finally { this.shareScan = undefined }
  }

  private async collectWeixinShares(win: NativeWindow, image: string, rows: ChatMessage[],
    spots: Array<{ id: string; x: number; y: number; bottom: number }>, scan: NonNullable<ChatDesktop['shareScan']>) {
    const { scope, stopAt } = scan
    const handle = /^w-(\d+)$/.exec(win.id)?.[1]
    if (!handle || Date.now() >= stopAt) {
      if (spots.length && scan.copy) scan.failed = true
      return
    }
    const keys = new Map(rows.filter(row => row.at.slice(0, 10) >= scope.start && row.at.slice(0, 10) <= scope.end)
      .map(row => [row.id, this.shareKey(row)]))
    const counts = new Map<string, number>()
    for (const key of keys.values()) counts.set(key, (counts.get(key) ?? 0) + 1)
    const pending = spots.filter(spot => {
      const key = keys.get(spot.id)
      return key && (scan.selected ? scan.selected.has(key) && !this.shares.get(key)?.url : !this.shares.has(key))
    })
    if (!pending.length) return
    const script = fileURLToPath(new URL('../../desktop/chat-weixin-search.ps1', import.meta.url))
    const native = async (action: string, ...args: string[]) => {
      if (action !== 'card-dismiss') this.signal.throwIfAborted()
      const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-File', script,
        '-Action', action, '-WindowHandle', handle, '-ProcessId', String(win.pid), ...args],
      { windowsHide: true, timeout: 10_000 })
      return stdout.trim()
    }
    try {
      const cards = JSON.parse(await native('history-cards', '-SourcePath', image, '-RowsJson', JSON.stringify(pending))) as
        Array<{ id: string; x: number; y: number }>
      const source = cards.length && scan.copy ? await readFile(image) : undefined
      for (const card of cards) {
        const key = keys.get(card.id)
        const original = pending.find(spot => spot.id === card.id)
        if (!key || !original || this.shares.get(key)?.url) continue
        const found: { url?: string } = {}
        this.shares.set(key, found)
        if (!scan.copy || Date.now() >= stopAt || counts.get(key) !== 1) continue
        const live = (await this.windows('wechat')).find(item => item.id === win.id && item.pid === win.pid &&
          item.process_instance === win.process_instance && item.title === win.title)
        if (!live?.bounds || !win.bounds || ['x', 'y', 'width', 'height'].some(k => live.bounds![k as keyof Bounds] !== win.bounds![k as keyof Bounds])) continue
        const menuImage = join(this.directory, 'screenshots', randomUUID() + '.png')
        const proof = join(this.directory, 'screenshots', randomUUID() + '.png')
        let menu: (Bounds & { handle: number }) | undefined
        try {
          await this.call(['screenshot', '--window-id', live.id, proof])
          const fresh = await readFile(proof)
          if (!source?.equals(fresh)) {
            const width = fresh.readUInt32BE(16), height = fresh.readUInt32BE(20)
            const lines = await layoutOcr(proof, this.directory, this.signal)
            if (!weixinHistoryTitle(live, scope.chat) && !weixinHistoryHeader(lines, width, height, scope.chat)) continue
            const current = visualWeixinHistory(lines, width, height, scope)
            const same = current.rows.filter(row => this.shareKey(row) === key)
            if (same.length !== 1 || !current.cardSpots.some(spot => spot.id === same[0].id &&
              Math.abs(spot.x - original.x) <= 2 && Math.abs(spot.y - original.y) <= 2)) continue
          }
          const point = ['-X', String(card.x), '-Y', String(card.y)]
          const before = await native('card-menu', ...point, '-OutputPath', menuImage).catch(() => '')
          if (before) break
          await this.clickClientPoint(live, card.x, card.y, true)
          menu = JSON.parse(await native('card-menu', ...point, '-OutputPath', menuImage)) as Bounds & { handle: number }
          const options = await layoutOcr(menuImage, this.directory, this.signal)
          const link = options.filter(line => /^(?:复制链接|复制网址|CopyLink|CopyURL)$/i.test(normalizedLabel(line.text)))
          const copy = link.length ? link : options.filter(line => /^(?:复制|Copy)$/i.test(normalizedLabel(line.text)))
          if (copy.length !== 1) continue
          const item = copy[0]
          const x = Math.round(menu.x + (item.x + item.width / 2) / 3), y = Math.round(menu.y + (item.y + item.height / 2) / 3)
          if (x <= menu.x || x >= menu.x + menu.width || y <= menu.y || y >= menu.y + menu.height) continue
          const result = await native('card-copy', '-MenuHandle', String(menu.handle), '-X', String(x), '-Y', String(y))
          if (result) found.url = publicUrl((JSON.parse(result) as { url: string }).url).href
        } catch { this.signal.throwIfAborted() }
        finally {
          if (menu) await native('card-dismiss', '-MenuHandle', String(menu.handle)).catch(() => {})
          await rm(menuImage, { force: true })
          await rm(proof, { force: true })
        }
      }
    } catch { this.signal.throwIfAborted(); scan.failed = true }
  }

  private isWeixinHistory(win: NativeWindow, chat: string) {
    const history = this.historyWeixin
    return weixinHistoryTitle(win, chat) || history?.chat === chat && history.id === win.id && history.pid === win.pid &&
      history.title === win.title && history.process_instance === win.process_instance
  }

  private async findWeixinHistory(windows: NativeWindow[], chat: string) {
    const titled = windows.filter(win => weixinHistoryTitle(win, chat))
    if (titled.length > 1) throw new AppError('CLIENT', '微信存在多个同名历史窗口，已停止以免读取错误会话。')
    if (titled.length === 1) return titled[0]
    const candidates = windows.filter(win => win.bounds && win.bounds.width >= 600 && win.bounds.height >= 500 &&
      weixinGenericHistory.test(win.title.trim()))
    const found = []
    for (const win of candidates) {
      try {
        const { rows, width, height } = await this.readVisualWindow(win)
        if (weixinHistoryHeader(rows, width, height, chat)) found.push(win)
      } catch { this.signal.throwIfAborted() }
    }
    if (found.length > 1) throw new AppError('CLIENT', '微信存在多个指向目标会话的查找窗口。')
    if (found.length === 1) {
      this.historyWeixin = { ...found[0], chat }
      return found[0]
    }
  }

  private async openWeixinHistory(win: NativeWindow, scope: ChatScope) {
    const bind = async (candidate: NativeWindow) => {
      if (candidate.pid !== win.pid || candidate.process_instance !== win.process_instance || candidate.id === win.id ||
        !candidate.bounds || candidate.bounds.width < 600 || candidate.bounds.height < 500) return
      this.historyWeixin = { ...candidate, chat: scope.chat }
      try { return await this.viewport(candidate, scope) }
      catch (error) {
        this.historyWeixin = undefined
        this.signal.throwIfAborted()
        if (!(error instanceof AppError) || !error.message.includes('未显示可核对的目标会话')) throw error
      }
    }
    const before = await this.windows('wechat')
    const owned = before.filter(item => item.pid === win.pid && item.id !== win.id)
    const named = owned.filter(item => weixinHistoryTitle(item, scope.chat))
    if (named.length > 1) throw new AppError('CLIENT_HISTORY', '微信存在多个同名的聊天记录窗口。')
    const reuse = named.length ? named : owned.filter(item => weixinGenericHistory.test(item.title.trim()))
    if (reuse.length === 1) {
      const existing = await bind(reuse[0])
      if (existing) return existing
    }
    const handle = /^w-(\d+)$/.exec(win.id)?.[1]
    if (process.platform !== 'win32' || !handle || !win.bounds) return
    const image = join(this.directory, 'screenshots', randomUUID() + '.png')
    const crop = join(this.directory, 'screenshots', randomUUID() + '.png')
    const script = fileURLToPath(new URL('../../desktop/chat-weixin-search.ps1', import.meta.url))
    const invoke = async (action: 'more' | 'history-entry', ...args: string[]) => {
      const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script, '-Action', action,
        '-WindowHandle', handle, '-ProcessId', String(win.pid), '-SourcePath', image, ...args],
      { windowsHide: true, timeout: 10_000, signal: this.signal })
      return stdout.trim()
    }
    let stage = '核对微信当前会话'
    try {
      const inspect = async () => {
        await rm(image, { force: true })
        return this.readVisualWindow(win, scope, image)
      }
      let view = await inspect()
      if (!weixinMainHeader(view.rows, view.width, view.height, scope)) return
      if (scope.kind === 'private') {
        stage = '打开微信聊天记录'
        const stdout = await invoke('more', '-History')
        if (!stdout) return
        const point = JSON.parse(stdout) as Pick<Bounds, 'x' | 'y'>
        if (point.x < win.bounds.x || point.x >= win.bounds.x + win.bounds.width ||
          point.y < win.bounds.y || point.y > win.bounds.y + win.bounds.height * .23) return
        await this.clickClientPoint(win, point.x, point.y)
        for (const interval of [250, 550]) {
          await delay(interval, undefined, { signal: this.signal })
          const matches = (await this.windows('wechat')).filter(item => item.pid === win.pid && item.process_instance === win.process_instance &&
            weixinHistoryTitle(item, scope.chat))
          if (matches.length === 1) return await bind(matches[0])
          if (matches.length > 1) break
        }
        return
      }
      const entryAt = async () => {
        await rm(crop, { force: true })
        const map = JSON.parse(await invoke('history-entry', '-OutputPath', crop)) as
          { x: number; y: number; scale: number; frameX: number; frameY: number }
        const panel = (await layoutOcr(crop, this.directory, this.signal)).map(row => ({ ...row, x: map.x + row.x / map.scale,
          y: map.y + row.y / map.scale, width: row.width / map.scale, height: row.height / map.scale }))
        const entry = weixinHistoryEntry(panel, view.width, view.height) ?? weixinHistoryEntry(view.rows, view.width, view.height)
        if (entry) return { x: map.frameX + entry.x + entry.width / 2, y: map.frameY + entry.y + entry.height / 2 }
      }
      stage = '回读群详情里的「查找聊天内容」'
      let entry = await entryAt()
      if (!entry) {
        stage = '定位微信标题栏的三点菜单'
        const stdout = await invoke('more')
        if (!stdout) throw new AppError('CLIENT_HISTORY', '当前微信窗口未检测到唯一的三点菜单。')
        const point = JSON.parse(stdout) as Pick<Bounds, 'x' | 'y'>
        if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || point.x < win.bounds.x + win.bounds.width - 100 ||
          point.x >= win.bounds.x + win.bounds.width || point.y < win.bounds.y + 50 || point.y > win.bounds.y + 125) {
          throw new AppError('CLIENT_HISTORY', '三点菜单的坐标与微信窗口不一致。')
        }
        await this.clickClientPoint(win, point.x, point.y)
        stage = '回读群详情里的「查找聊天内容」'
        for (const wait of [350, 550]) {
          await delay(wait, undefined, { signal: this.signal })
          view = await inspect()
          if (!weixinMainHeader(view.rows, view.width, view.height, scope)) break
          entry = await entryAt()
          if (entry) break
        }
      }
      const actual = (await this.windows('wechat')).find(item => item.id === win.id && item.pid === win.pid &&
        item.process_instance === win.process_instance && item.title === win.title)?.bounds
      if (!entry) throw new AppError('CLIENT_HISTORY', '已定位微信当前群聊，群详情里尚未读到唯一的「查找聊天内容」。')
      if (!actual || Object.keys(actual).some(key => actual[key as keyof Bounds] !== win.bounds![key as keyof Bounds]) ||
        !Number.isFinite(entry.x) || !Number.isFinite(entry.y) || entry.x < actual.x || entry.x >= actual.x + actual.width ||
        entry.y < actual.y || entry.y >= actual.y + actual.height) throw new AppError('CLIENT_HISTORY', '微信窗口已移动，历史入口坐标未核实。')
      stage = '打开独立聊天记录窗口'
      await this.clickClientPoint(win, entry.x, entry.y)
      for (const wait of [400, 750]) {
        await delay(wait, undefined, { signal: this.signal })
        const candidates = (await this.windows('wechat')).filter(item => item.pid === win.pid && item.process_instance === win.process_instance &&
          item.id !== win.id && (!before.some(old => old.id === item.id && old.title === item.title) || weixinHistoryTitle(item, scope.chat)))
        if (candidates.length === 1) {
          const opened = await bind(candidates[0])
          if (opened) return opened
        } else if (candidates.length > 1) break
      }
      throw new AppError('CLIENT_HISTORY', '已操作微信查找入口，独立历史窗口的会话名或搜索范围未核实。')
    } catch (error) {
      this.signal.throwIfAborted()
      if (error instanceof AppError) throw error
      throw new AppError('CLIENT_HISTORY', `${stage}失败，请核对客户端是否仍在当前会话。`)
    } finally { await rm(image, { force: true }); await rm(crop, { force: true }) }
  }

  private async readVisualWindow(win: NativeWindow, scope?: ChatScope, savedImage?: string, filterDate?: string) {
    const images = join(this.directory, 'screenshots')
    await mkdir(images, { recursive: true })
    const image = savedImage ?? join(images, randomUUID() + '.png')
    try {
      await this.call(['screenshot', '--window-id', win.id, image])
      const png = await readFile(image)
      if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) throw new AppError('CLIENT', '无法读取目标窗口画面。')
      const width = png.readUInt32BE(16)
      const height = png.readUInt32BE(20)
      const rows = await layoutOcr(image, images, this.signal)
      let bodyRows: OcrLine[] | undefined
      const handle = /^w-(\d+)$/.exec(win.id)?.[1]
      if (scope?.platform === 'wechat' && handle && this.isWeixinHistory(win, scope.chat)) {
        const readBand = async (action: 'history-filter' | 'history-dates' | 'history-body') => {
          const crop = join(images, randomUUID() + '.png')
          try {
            const script = fileURLToPath(new URL('../../desktop/chat-weixin-search.ps1', import.meta.url))
            const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script, '-Action', action,
              '-WindowHandle', handle, '-ProcessId', String(win.pid), '-SourcePath', image, '-OutputPath', crop],
            { windowsHide: true, timeout: 12_000, signal: this.signal })
            const { x, y, scale } = JSON.parse(stdout) as { x: number; y: number; scale: number }
            return (await layoutOcr(crop, images, this.signal)).map(line => ({ ...line, x: x + line.x / scale, y: y + line.y / scale,
              width: line.width / scale, height: line.height / scale }))
          } catch { this.signal.throwIfAborted(); return [] }
          finally { await rm(crop, { force: true }) }
        }
        if (filterDate && !visualWeixinDatePill(rows, width, height) && !visualWeixinDateResult(rows, width, height, filterDate)) {
          const top = Math.floor(height * .053)
          const candidate = [...rows.filter(line => line.y < top || line.y >= top + Math.floor(height * .16)), ...await readBand('history-filter')]
          if (visualWeixinDateResult(candidate, width, height, filterDate)) rows.splice(0, rows.length, ...candidate)
        }
        const right = (row: OcrLine) => row.x > width * .68 && row.y > height * .205
        const dates = rows.filter(row => right(row) && /(?:\d\s*[年月日]|\d\s*[:：])/.test(row.text))
        const now = new Date()
        if (dates.some(row => !visualStamp(row.text, now))) {
          for (const corrected of await readBand('history-dates')) {
            if (!visualStamp(corrected.text, now)) continue
            const former = rows.findIndex(row => right(row) && Math.abs(row.y - corrected.y) < 9)
            if (former >= 0) rows[former] = corrected
            else rows.push(corrected)
          }
        }
        if (filterDate && visualWeixinHistory(rows, width, height, scope).rows.some(row => row.issue === unreadWeixinBody)) {
          bodyRows = await readBand('history-body')
        }
      }
      if (scope?.platform === 'wechat' && handle && width >= 900 && !this.isWeixinHistory(win, scope.chat) &&
        !weixinMainHeader(rows, width, height, scope)) {
        const header = join(images, randomUUID() + '.png')
        try {
          const script = fileURLToPath(new URL('../../desktop/chat-weixin-search.ps1', import.meta.url))
          const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script, '-Action', 'header',
            '-WindowHandle', handle, '-ProcessId', String(win.pid), '-SourcePath', image, '-OutputPath', header],
          { windowsHide: true, timeout: 12_000, signal: this.signal })
          const { x, y, scale } = JSON.parse(stdout) as { x: number; y: number; scale: number }
          const matches = (await layoutOcr(header, images, this.signal)).map(row => ({ ...row, x: x + row.x / scale, y: y + row.y / scale,
            width: row.width / scale, height: row.height / scale })).filter(row => weixinMainHeader([row], width, height, scope))
          if (matches.length === 1) rows.push(matches[0])
        } catch { this.signal.throwIfAborted() }
        finally { await rm(header, { force: true }) }
      }
      return { rows, width, height, bodyRows }
    } finally { if (!savedImage) await rm(image, { force: true }) }
  }

  private async weixinSearch(scope: ChatScope) {
    if (process.platform !== 'win32' || scope.kind !== 'group') throw new AppError('CLIENT_SEARCH', '微信界面没有可核实的搜索控件。')
    const win = await this.chooseWindow('wechat')
    const handle = /^w-(\d+)$/.exec(win.id)?.[1]
    if (!handle || !win.bounds) throw new AppError('CLIENT_SEARCH', '微信主窗口无法绑定。')
    const box = win.bounds
    const script = fileURLToPath(new URL('../../desktop/chat-weixin-search.ps1', import.meta.url))
    const dir = join(this.directory, 'screenshots')
    await mkdir(dir, { recursive: true })
    const png = join(dir, randomUUID() + '.png')
    const invoke = (...args: string[]) => {
      return new Promise<string>((resolve, reject) => {
        this.signal.throwIfAborted()
        const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-File', script,
          '-WindowHandle', handle, '-ProcessId', String(win.pid), ...args],
        { windowsHide: true, timeout: 15_000, signal: args[1] === 'search' ? undefined : this.signal, maxBuffer: 256_000 }, (error, output) => {
          if (error) reject(new AppError('CLIENT_SEARCH', '微信搜索框或搜索弹窗未通过本机核验。'))
          else if (this.signal.aborted) reject(this.signal.reason)
          else resolve(output)
        })
        child.stdin?.on('error', () => {})
        child.stdin?.end(args[1] === 'search' ? scope.chat : undefined)
      })
    }
    try {
      await invoke('-Action', 'band', '-OutputPath', png)
      let fields = this.wechatSearchField(await layoutOcr(png, dir, this.signal), scope.chat)
      if (!fields.length) {
        const picture = await this.readVisualWindow(win)
        if (Math.abs(box.width / picture.width - box.height / picture.height) <= .05) {
          const scale = 3 * box.width / picture.width
          fields = this.wechatSearchField(picture.rows.map(row => ({ ...row, x: row.x * scale, y: row.y * scale,
            width: row.width * scale, height: row.height * scale })), scope.chat)
        }
      }
      if (fields.length !== 1) throw new AppError('CLIENT_SEARCH', '微信左上角搜索框无法从画面唯一核实。')
      await rm(png, { force: true })
      const safeX = Math.round(box.x + Math.min(300, (fields[0].x + fields[0].width) / 3 - 5))
      const safeY = Math.round(box.y + (fields[0].y + fields[0].height / 2) / 3)
      const existing = weixinSearchLabel(fields[0].text) === normalizedLabel(scope.chat)
      await invoke('-Action', 'search', '-X', String(safeX), '-Y', String(safeY), ...(existing ? ['-Existing'] : []))
      let popup: (Bounds & { handle: number }) | undefined
      let result: OcrLine | undefined
      for (const wait of [0, 600]) {
        if (wait) await delay(wait, undefined, { signal: this.signal })
        await rm(png, { force: true })
        popup = JSON.parse(await invoke('-Action', 'popup', '-OutputPath', png)) as Bounds & { handle: number }
        result = this.wechatSearchResult(await layoutOcr(png, dir, this.signal), scope.chat)
        if (result) break
      }
      if (!popup || !result) throw new AppError('CLIENT_SEARCH', '微信搜索弹窗没有唯一匹配的群聊名称。')
      const x = Math.round(popup.x + (result.x + result.width / 2) / 3)
      const y = Math.round(popup.y + (result.y + result.height / 2) / 3)
      if (!Number.isSafeInteger(popup.handle) || x < popup.x || x >= popup.x + popup.width || y < popup.y || y >= popup.y + popup.height) {
        throw new AppError('CLIENT_SEARCH', '微信搜索结果位置异常。')
      }
      const input = fileURLToPath(new URL('../../desktop/chat-wheel.ps1', import.meta.url))
      await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', input, '-WindowHandle', String(popup.handle),
        '-ProcessId', String(win.pid), '-OwnerWindow', handle, '-X', String(x), '-Y', String(y), '-Click'],
      { windowsHide: true, timeout: 12_000 })
      this.signal.throwIfAborted()
      for (const wait of [400, 750]) {
        await delay(wait, undefined, { signal: this.signal })
        try { return await this.openWeixinHistory(win, scope) ?? await this.viewport(win, scope, true) }
        catch (error) {
          this.signal.throwIfAborted()
          if (!(error instanceof AppError) || !error.message.includes('客户端顶部核对会话名称') || wait === 750) throw error
        }
      }
      throw new AppError('CLIENT', '微信搜索后未能核对目标会话。')
    } finally { await rm(png, { force: true }) }
  }

  private wechatSearchResult(rows: OcrLine[], chat: string) {
    return weixinGroupResult(rows, chat)
  }

  private wechatSearchField(rows: OcrLine[], chat: string) {
    const name = normalizedLabel(chat)
    return rows.filter(row => {
      const label = weixinSearchLabel(row.text)
      return (/^.{0,3}搜索(?:\(Ctrl\+F\))?$/i.test(label) || label === name || name.length >= 6 && weixinOcrName(label, name)) &&
        row.x >= 210 && row.x <= 780 && row.y >= 90 && row.y <= 360
    })
  }

  async scan(scope: ChatScope, candidate: boolean, cursor: Scan | undefined,
    onPage: (rows: ChatMessage[], scan: Scan, reconcile?: boolean) => Promise<boolean>, stopAt = Date.now() + 300_000, links = false,
    days?: ReadonlySet<string>) {
    this.shareScan = scope.platform === 'wechat' ? { scope, stopAt, copy: links } : undefined
    try {
      const result = await this.scanHistory(scope, candidate, cursor, onPage, stopAt, days)
      if (this.shareScan?.failed) result.state.shareCheckFailed = true
      return result
    }
    finally { this.shareScan = undefined }
  }

  private async scanHistory(scope: ChatScope, candidate: boolean, cursor: Scan | undefined,
    onPage: (rows: ChatMessage[], scan: Scan, reconcile?: boolean) => Promise<boolean>, stopAt: number, requested?: ReadonlySet<string>) {
    const wide = { ...scope, ...allDays }
    let state = cursor
    if (!state) {
      // Open the same verified entry used by manual reading before acting on its history region.
      let initial: Awaited<ReturnType<ChatDesktop['read']>> | undefined
      for (let attempt = 0; attempt < 2; attempt++) {
        try { initial = await this.read(scope, candidate, false); break }
        catch (error) {
          this.signal.throwIfAborted()
          if (!candidate && !attempt && /无法确认当前会话身份|客户端顶部核对会话名称/.test(String(error))) {
            const found = await this.find(scope)
            const hits = found.filter(hit => !hit.kind || hit.kind === scope.kind)
            if (hits.length !== 1) {
              throw new AppError('CLIENT', hits.length > 1 ? '客户端返回多个同名会话，已停止以免读取错误会话。'
                : '客户端搜索未返回与显示名和会话类型完全匹配的会话。')
            }
            candidate = true
            continue
          }
          if (candidate || attempt || error instanceof AppError && ['CLIENT_LOGIN', 'CLIENT_DESKTOP', 'CLIENT_HISTORY'].includes(error.code) ||
            /同名|身份|会话名称/.test(String(error))) throw error
        }
      }
      if (!initial || !this.active) throw new AppError('CLIENT', '无法确认会话。')
      state = { win: this.active, previous: [], lower: '', upper: '', issues: [], visited: new Set(), verified: false, pages: 0 }
      const initialActivity = 'activityDays' in initial && initial.activityDays instanceof Set ? initial.activityDays : undefined
      let qqReset = false
      if (scope.platform === 'qq' && matchesTitle(state.win, scope.chat)) {
        state.qqDateScopeVerified = false
        try { await this.clearQqDateFilter(state.win, scope.chat); qqReset = state.qqDateScopeVerified = true }
        catch (error) {
          this.signal.throwIfAborted()
          state.issues.push(error instanceof AppError ? error.message : 'QQ 当前日期筛选未能核实。')
        }
      }
      if (!requested && qqReset && scope.start === scope.end && !initial.rows.length && !initialActivity?.has(scope.start)) {
        state.emptyDays = new Set()
        state.triedDays = new Set([scope.start])
        try {
          const day = await this.qqPickCalendarDay(state.win, scope, scope.start, state.emptyDays)
          if (day.empty) {
            if (!state.emptyDays.has(scope.start)) state.clientEmptyDays = new Set([scope.start])
            state.verified = true
            await onPage([], state)
            return { state, paused: false }
          }
          if (day.rows.length) initial = { ...initial, rows: day.rows }
          if (day.activityDays?.size) state.activityDays = new Set(day.activityDays)
        } catch (error) {
          this.signal.throwIfAborted()
          if (!(error instanceof AppError) || error.code !== 'CLIENT_DATE_UNKNOWN') state.failedDays = new Set([scope.start])
          state.issues.push(error instanceof AppError ? error.message : 'QQ 单日筛选未能核实，继续读取历史窗口。')
        }
      }
      if (scope.platform === 'wechat' && this.visualWeixin?.id === state.win.id && !this.isWeixinHistory(state.win, scope.chat)) {
        try {
          const history = await this.openWeixinHistory(state.win, scope)
          if (history && this.active) { state.win = this.active; initial = history }
        } catch (error) {
          this.signal.throwIfAborted()
          state.issues.push(error instanceof AppError ? error.message : '微信查找入口未能核实，保留当前会话读取结果。')
        }
      }
      let filtered = false
      if (!requested && matchesTitle(state.win, scope.chat)) {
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
      const shortWeixinRange = scope.platform === 'wechat' && this.isWeixinHistory(state.win, scope.chat) &&
        Date.parse(scope.end) - Date.parse(scope.start) < 14 * 86_400_000
      if (shortWeixinRange || requested) {
        state.calendarOnly = true
        const visible = initial.rows.filter(row => !requested || requested.has(row.at.slice(0, 10)))
        state.activityDays = new Set([...(initialActivity ?? visible.map(row => row.at.slice(0, 10)))].filter(day => !requested || requested.has(day)))
        state.days = new Set(visible.map(row => row.at.slice(0, 10)))
        state.pages++
        if (!await onPage(visible, state, !!requested)) return { state, paused: true }
      } else {
        // A verified one-page read remains usable if a larger snapshot times out.
        let ready = await this.scanPage(state.win, wide).catch(error => {
          this.signal.throwIfAborted()
          state!.issues.push(error instanceof AppError ? error.message : '无法读取完整的历史消息区域。')
          return undefined
        })
        if (ready && !ready.rows.length && ready.wheel && !ready.dateFilter && scope.platform === 'wechat') {
          try { ready = await this.nextPage(state, wide, 'up') }
          catch (error) {
            this.signal.throwIfAborted()
            state.issues.push(error instanceof AppError ? error.message : '微信可见消息中未找到日期锚点。')
          }
        }
        if (!ready || !ready.rows.length) {
          if (scope.platform === 'qq' && filtered && ready?.explicitEmpty && !initial.rows.length && !ready.activityDays?.size) {
            state.verified = true
            state.rangeEmpty = true
            state.pages++
            await onPage([], state)
            return { state, paused: false }
          }
          state.issues.push(...initial.issues, '历史窗口未提供可验证的分页范围。')
          state.pages++
          state.previous = initial.rows
          for (const day of [...initialActivity ?? [], ...ready?.activityDays ?? []]) (state.activityDays ??= new Set()).add(day)
          state.days = new Set(initial.rows.map(row => row.at.slice(0, 10)))
          state.calendarOnly = scope.platform === 'qq' ? matchesTitle(state.win, scope.chat) : this.isWeixinHistory(state.win, scope.chat)
          const proceed = await onPage(initial.rows, state)
          if (!state.calendarOnly || !proceed) return { state, paused: !proceed }
        } else {
          state.pending = ready.rows
          state.pendingActivity = ready.activityDays
          state.pageClean = ready.clean
          state.calendarOnly = ready.dateFilter
          if (ready.problem) state.issues.push(ready.problem)
        }
      }
    }
    while ((state.pending || !state.calendarOnly) && Date.now() < stopAt) {
      this.signal.throwIfAborted()
      if (state.pending) {
        const page = state.pending
        const hash = pageKey(page)
        const visited = state.visited.has(hash)
        state.visited.add(hash)
        const merge = mergeChatPage(state.previous, page, scope.platform)
        const chain = state.pageChain && state.pageChain.length > state.previous.length && merge.state === 'overlap'
          ? mergeChatPage(state.pageChain, page, scope.platform) : merge
        const additions = chain.joined ? chain.rows : merge.rows
        state.pageChain = chain.joined ?? merge.joined ?? page
        if (!visited && merge.state === 'uncertain') {
          state.issues.push('相邻页重叠无法唯一匹配，保留待核条目。')
          state.unstitchedPages = (state.unstitchedPages ?? 0) + 1
        } else if (merge.state === 'overlap') {
          state.unstitchedPages = 0
        }
        const order = page.map(row => row.at.slice(0, 10))
        const activity = state.activityDays ??= new Set()
        for (const day of state.pendingActivity ?? order) activity.add(day)
        const sequence = state.pageClean && state.qqDateScopeVerified !== false && chronologicalDays(order)
        const days = order.sort()
        if (!sequence || merge.state === 'uncertain' || chain.joined && !chronologicalDays(chain.joined.map(row => row.at.slice(0, 10)))) {
          state.span = undefined
        }
        if (sequence) {
          if (!state.span) (state.spans ??= []).push(state.span = { lower: days[0], upper: days.at(-1)! })
          else {
            if (days[0] < state.span.lower) state.span.lower = days[0]
            if (days.at(-1)! > state.span.upper) state.span.upper = days.at(-1)!
          }
        }
        if (!state.lower || days[0] < state.lower) state.lower = days[0]
        if (!state.upper || days.at(-1)! > state.upper) state.upper = days.at(-1)!
        const rows = visited ? [] : additions.filter(row => row.at.slice(0, 10) >= scope.start && row.at.slice(0, 10) <= scope.end)
        state.days ??= new Set()
        for (const row of rows) state.days.add(row.at.slice(0, 10))
        state.pages++
        state.previous = page
        state.pending = undefined
        state.pendingActivity = undefined
        if (!await onPage(rows, state)) return { state, paused: true }
      }
      if (state.calendarOnly) break
      const days = coverageFor(scope, [], false, state)
      if (days.at(-1)?.at === scope.end && days.every(day => day.evidence && day.evidence !== 'conflict')) { state.verified = true; break }
      if (state.lower < scope.start && state.upper > scope.end) break
      if (scope.platform === 'qq' && scope.start !== scope.end && (state.unstitchedPages ?? 0) >= 2 && (state.days?.size ?? 0) < 2 &&
        !state.triedDays?.size) {
        state.issues.push('连续两页未核实重叠且仍集中在同一天，改用 QQ 日历核对未读日期。')
        break
      }
      const older = state.olderDirection ?? 'up'
      const needed = state.lower >= scope.start ? older : older === 'up' ? 'down' : 'up'
      const direction = state.switched ? state.direction! : needed
      if (state.direction && state.direction !== direction) state.switched = true
      state.direction = direction
      try {
        let moved = direction
        let page
        try { page = await this.nextPage(state, wide, moved) }
        catch (error) {
          this.signal.throwIfAborted()
          if (state.pages !== 1 || !(error instanceof AppError) || error.code !== 'CLIENT_SCROLL' ||
            !error.message.includes('未检测到新记录')) throw error
          const opposite = direction === 'up' ? 'down' : 'up'
          page = await this.nextPage(state, wide, opposite)
          moved = opposite
          state.direction = opposite
        }
        const others = page.rows.map(row => row.at).sort()
        const previous = state.previous.map(row => row.at).sort()
        if (others[0] < previous[0] && others.at(-1)! <= previous.at(-1)!) state.olderDirection = moved
        if (others[0] >= previous[0] && others.at(-1)! > previous.at(-1)!) state.olderDirection = moved === 'up' ? 'down' : 'up'
        const targetKey = pageKey(page.rows)
        if (state.visited.has(targetKey) && (!state.switched || state.returnPages?.has(targetKey))) {
          state.issues.push('滚动后回到已读页，未能继续核实日期边界。')
          break
        }
        if (state.switched) (state.returnPages ??= new Set()).add(targetKey)
        if (page.problem) state.issues.push(page.problem)
        state.pending = page.rows
        state.pendingActivity = page.activityDays
        state.pageClean = page.clean
      } catch (error) {
        this.signal.throwIfAborted()
        state.issues.push(error instanceof AppError ? error.message : '历史翻页失败。')
        break
      }
    }
    const localCalendar = scope.platform === 'qq' || this.isWeixinHistory(state.win, scope.chat)
    let moreDates = false
    if (!state.verified && localCalendar && state.pages && Date.now() < stopAt) {
      state.triedDays ??= new Set()
      const days = new Date(scope.start + 'T00:00:00Z')
      let lastDateError = ''
      let attempted = 0
      while (Date.now() < stopAt) {
        const date = days.toISOString().slice(0, 10)
        if (date > scope.end) break
        const proof = dayEvidence(date, state, false, state.days?.has(date))
        if ((!requested || requested.has(date)) && (!proof || proof === 'conflict') && !state.clientCountDays?.has(date) && !state.triedDays.has(date)) {
          if (attempted === 14) { moreDates = true; break }
          attempted++
          state.triedDays.add(date)
          try {
            const emptyDays = state.emptyDays ??= new Set()
            const { rows, empty, systemOnly, activityDays, total, ends } = await (scope.platform === 'qq' ? this.qqPickCalendarDay(state.win, scope, date,
              emptyDays, state.qqDateScopeVerified !== false) : this.weixinPickCalendarDay(state.win, scope, date, stopAt, emptyDays))
            lastDateError = ''
            if (empty) {
              const reasons = emptyDays.has(date) ? emptyDays : state.clientEmptyDays ??= new Set()
              reasons.add(date)
            }
            if (systemOnly) (state.systemOnlyDays ??= new Set()).add(date)
            for (const day of activityDays ?? rows.map(row => row.at.slice(0, 10))) (state.activityDays ??= new Set()).add(day)
            if (total !== undefined) (state.clientCountDays ??= new Map()).set(date, total)
            if (ends && rows.length) (state.clientEndDays ??= new Set()).add(date)
            if (rows.length) (state.days ??= new Set()).add(date)
            state.failedDays?.delete(date)
            state.pages++
            if (!await onPage(rows, state, true)) return { state, paused: true }
          } catch (error) {
            this.signal.throwIfAborted()
            if (!(error instanceof AppError) || error.code !== 'CLIENT_DATE_UNKNOWN') (state.failedDays ??= new Set()).add(date)
            const reason = error instanceof AppError ? error.message : '客户端日期控件不可用。'
            state.issues.push(`${date} 的日期读取未核实：${reason}`)
            if (error instanceof AppError && error.code === 'CLIENT_CALENDAR_UNAVAILABLE') break
            if (lastDateError === reason) {
              state.issues.push('连续两次遇到相同日期控件错误，已停止日历操作。')
              break
            }
            lastDateError = reason
          }
        }
        days.setUTCDate(days.getUTCDate() + 1)
      }
      const coverage = coverageFor(scope, [], false, state)
      if (coverage.at(-1)?.at === scope.end && coverage.every(day => day.evidence !== 'conflict' &&
        !state.omittedDays?.has(day.at) && (day.evidence || state.clientCountDays?.has(day.at)))) state.verified = true
    }
    if (moreDates) state.calendarOnly = true
    return { state, paused: (moreDates || Date.now() >= stopAt) && !state.verified }
  }

  private async clearQqDateFilter(win: NativeWindow, chat: string) {
    const read = async () => {
      const current = (await this.windows('qq')).find(item => item.id === win.id && item.pid === win.pid &&
        item.process_instance === win.process_instance && item.title === win.title)
      if (!current?.bounds) throw new AppError('CLIENT_DATE', 'QQ 筛选所在的历史窗口已变化。')
      const snapshot = await this.snapshot(current, true)
      if (!qqHistoryWindow(snapshot.tree, chat) || snapshot.truncated || snapshot.complete === false) {
        throw new AppError('CLIENT_DATE', '未能核实 QQ 筛选所属的历史窗口。')
      }
      const b = current.bounds
      const all = elements(snapshot.tree)
      if (all.some(node => /^(?:edit|textbox|text field|search box)$/i.test(node.role ?? '') && node.value?.trim() ||
        /^(?:文件|图片(?:与视频)?|视频|链接|语音)$/.test(node.name?.trim() ?? '') && node.states?.includes('selected'))) {
        throw new AppError('CLIENT_DATE', 'QQ 历史窗口仍有关键词或类型筛选。')
      }
      const controls = all.filter(node => node.bounds && node.bounds.width > 0 &&
        node.bounds.x > b.x + b.width * .66 && node.bounds.y < b.y + b.height * .52)
      return { current, controls }
    }
    const active = /^(?:已筛选|筛选\s*[（(]?\d+[）)]?)$/
    const press = async (window: NativeWindow, node: Element) => {
      const b = node.bounds!
      await this.clickClientPoint(window, b.x + b.width / 2, b.y + b.height / 2)
      await delay(350, undefined, { signal: this.signal })
    }
    let { current, controls } = await read()
    const badges = controls.filter(node => active.test(node.name?.trim() ?? '') && node.available_actions?.includes('Click'))
    if (!badges.length) return
    if (badges.length === 1 && !controls.some(node => node.name === '筛选条件')) {
      await press(current, badges[0])
      ;({ current, controls } = await read())
    }
    const clear = controls.filter(node => node.name === '重置' && node.available_actions?.includes('Click'))
    if (clear.length !== 1 || !controls.some(node => node.name === '筛选条件') || !controls.some(node => node.name === '发送日期')) {
      throw new AppError('CLIENT_DATE', '无法唯一核实 QQ 历史记录筛选的重置入口。')
    }
    await press(current, clear[0])
    const after = (await read()).controls
    if (after.some(node => active.test(node.name?.trim() ?? '')) || !after.some(node => node.name === '筛选')) {
      throw new AppError('CLIENT_DATE', 'QQ 历史记录筛选重置后的状态未核实。')
    }
  }

  private async weixinPickCalendarDay(win: NativeWindow, scope: ChatScope, date: string, stopAt: number, emptyDays = new Set<string>()): Promise<DateRead> {
    const currentHistory = async () => (await this.windows('wechat')).find(item => item.id === win.id && item.pid === win.pid &&
      item.process_instance === win.process_instance && this.isWeixinHistory(item, scope.chat))
    const live = await currentHistory()
    const handle = /^w-(\d+)$/.exec(win.id)?.[1]
    if (!live?.bounds || !handle) throw new AppError('CLIENT_CALENDAR_UNAVAILABLE', '微信历史窗口身份已变化。')
    const dir = join(this.directory, 'screenshots')
    const image = join(dir, randomUUID() + '.png')
    const crop = join(dir, randomUUID() + '.png')
    const script = fileURLToPath(new URL('../../desktop/chat-weixin-search.ps1', import.meta.url))
    let stage = '读取日期工具栏'
    const invoke = async <T>(action: string, ...args: string[]) => {
      await rm(crop, { force: true })
      const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script, '-Action', action,
        '-WindowHandle', handle, '-ProcessId', String(win.pid), '-OutputPath', crop, ...args],
      { windowsHide: true, timeout: 10_000, signal: this.signal })
      return JSON.parse(stdout) as T
    }
    try {
      await mkdir(dir, { recursive: true })
      const view = await this.readVisualWindow(live, undefined, image)
      if (!weixinHistoryTitle(live, scope.chat) && !weixinHistoryHeader(view.rows, view.width, view.height, scope.chat)) {
        throw new AppError('CLIENT_CALENDAR_UNAVAILABLE', '微信日期工具栏所属会话已变化。')
      }
      const sx = live.bounds.width / view.width, sy = live.bounds.height / view.height
      if (Math.abs(sx - sy) > .05) throw new AppError('CLIENT_CALENDAR_UNAVAILABLE', '微信日期工具栏坐标未通过核验。')
      const toolbar = await invoke<{ x: number; y: number; scale: number }>('date-toolbar', '-SourcePath', image)
      const buttons = (await layoutOcr(crop, dir, this.signal)).filter(line => /^日期(?:\d+|[一二三四五六])?$/.test(normalizedLabel(line.text)))
      if (buttons.length !== 1) throw new AppError('CLIENT_CALENDAR_UNAVAILABLE', '无法唯一核实微信历史窗口的日期控件。')
      const button = buttons[0]
      const x = Math.round(live.bounds.x + (toolbar.x + (button.x + button.width / 2) / toolbar.scale) * sx)
      const y = Math.round(live.bounds.y + (toolbar.y + (button.y + button.height / 2) / toolbar.scale) * sy)
      const popup = () => invoke<CalendarPopup>('date-popup', '-X', String(x), '-Y', String(y))
      stage = '打开日期弹窗'
      let menu = await popup().catch(() => undefined)
      if (!menu) {
        await this.clickClientPoint(live, x, y)
        await delay(350, undefined, { signal: this.signal })
        menu = await popup()
      }
      const [year, month, day] = date.split('-').map(Number)
      const click = async (target: Bounds & { handle: number }, line: Bounds) => {
        const dx = (line.x + line.width / 2) / 3, dy = (line.y + line.height / 2) / 3
        if (!Number.isSafeInteger(target.handle) || target.handle < 1 || dx < 0 || dx >= target.width || dy < 0 || dy >= target.height) {
          throw new AppError('CLIENT_DATE', '微信日期弹窗控件坐标未通过核验。')
        }
        await this.clickClientPoint({ ...live, id: `w-${target.handle}` }, target.x + dx, target.y + dy, false, handle)
      }
      stage = '切换到目标月份'
      const ocr = () => layoutOcr(crop, dir, this.signal, true)
      const selectOption = async (current: CalendarPopup, key: 'year' | 'month', value: number) => {
        const point = current[key]
        if (!point) throw new AppError('CLIENT_CALENDAR_UNAVAILABLE', '微信日历的年月选择控件未能核实。')
        const coords = ['-X', String(Math.round(current.x + point.x)), '-Y', String(Math.round(current.y + point.y))]
        await this.clickClientPoint({ ...live, id: `w-${current.handle}` }, current.x + point.x, current.y + point.y, false, handle)
        await delay(250, undefined, { signal: this.signal })
        const list = await invoke<CalendarPopup>('date-options', ...coords, '-CalendarHandle', String(current.handle))
        const options = (await ocr()).filter(line => new RegExp(`^${value}${key === 'year' ? '年?' : '月'}$`).test(normalizedLabel(line.text)))
        if (options.length !== 1) throw new AppError('CLIENT_CALENDAR_UNAVAILABLE', '微信日历的目标年月选项未能唯一核实。')
        await click(list, options[0])
      }
      const selected = await this.selectWeixinCalendarMonth(menu, popup, ocr, click, year * 12 + month - 1, stopAt, selectOption)
      menu = selected.menu
      const grid = weixinCalendarGrid(selected.options, menu, year, month)
      if (!grid) throw new AppError('CLIENT_DATE', '未能核实微信日历的日期网格。')
      const monthPrefix = date.slice(0, 7)
      const now = new Date()
      const today = calendarDay(`${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`)!
      const cells = Array.from({ length: new Date(Date.UTC(year, month, 0)).getUTCDate() }, (_, i) => {
        const number = i + 1
        return { date: `${monthPrefix}-${String(number).padStart(2, '0')}`, cell: grid(number) }
      }).filter(entry => entry.date >= scope.start && entry.date <= scope.end && entry.date <= today)
      const tones = await this.calendarTones(crop, cells.map(entry => ({
        x: Math.round(entry.cell.x - 10), y: Math.round(entry.cell.y - 10),
        width: Math.ceil(entry.cell.width + 20), height: Math.ceil(entry.cell.height + 20),
      })), 3)
      for (const [index, entry] of cells.entries()) if (tones[index] === 'gray') emptyDays.add(entry.date)
      if (emptyDays.has(date)) return { rows: [], empty: true }
      const tone = tones[cells.findIndex(entry => entry.date === date)]
      if (tone !== 'active' && tone !== 'selected') throw new AppError('CLIENT_DATE', '未能核实微信目标日期格的状态。')
      stage = '选择目标日期'
      if (tone !== 'selected') await click(menu, grid(day))
      await delay(300, undefined, { signal: this.signal })
      stage = '读取选中日期后的确定按钮'
      menu = await popup().catch(() => undefined)
      this.signal.throwIfAborted()
      if (menu) {
        const confirm = (await layoutOcr(crop, dir, this.signal)).filter(line => /^(?:确定|确认|应用)$/.test(normalizedLabel(line.text)) &&
          line.y > menu!.height * 3 * .75)
        if (confirm.length !== 1) throw new AppError('CLIENT_DATE', '微信日期弹窗没有唯一的确定按钮。')
        await click(menu, confirm[0])
      }
      stage = '回读已应用的日期和结果'
      const wide = { ...scope, ...allDays }
      let emptySeen = false
      let systemLayout: string | undefined
      let partial: DateRead | undefined
      for (const wait of [450, 900]) {
        await delay(wait, undefined, { signal: this.signal })
        const current = await currentHistory()
        if (!current) throw new AppError('CLIENT_CALENDAR_UNAVAILABLE', '微信历史窗口身份已变化。')
        const result = await this.viewport(current, wide, false, date)
        const rows = result.rows.filter(row => row.at.slice(0, 10) === date)
        const activityDays = 'activityDays' in result && result.activityDays instanceof Set && result.activityDays.has(date) ? new Set([date]) : undefined
        if (rows.length || activityDays) {
          if (!result.dayResult) { partial = { rows, activityDays }; continue }
          const total = result.dayResult?.total
          const countSafe = 'resultCountSafe' in result && result.resultCountSafe && rows.length === result.rows.length
          if (!countSafe || total && rows.length > total) return { rows, activityDays }
          if (!total) {
            if (result.dayResult.top !== undefined && 'layout' in result && typeof result.layout === 'string' && result.layout) {
              return { ...await this.collectWeixinDateBounds(current, wide, date, rows, result.layout, stopAt), activityDays }
            }
            return { rows, activityDays }
          }
          return { ...await this.collectWeixinResult(current, wide, date, rows, total, stopAt), activityDays }
        }
        if (result.emptyDay && emptySeen) return { rows: [], empty: true }
        emptySeen = result.emptyDay
        const systemDay = result.systemDay
        if (systemDay && systemDay.layout === systemLayout &&
          (systemDay.complete || await this.confirmWeixinSystemDay(current, wide, date, systemLayout, stopAt))) {
          return { rows: [], systemOnly: true }
        }
        systemLayout = systemDay?.layout
      }
      if (partial) return partial
      throw new AppError('CLIENT_DATE_UNKNOWN', '微信日期操作后未核实筛选回显与当日结果，覆盖仍未知。')
    } catch (error) {
      this.signal.throwIfAborted()
      if (error instanceof AppError) throw error
      throw new AppError('CLIENT_DATE', `微信${stage}失败，未能核对指定日期。`)
    } finally { await rm(image, { force: true }); await rm(crop, { force: true }) }
  }

  private async selectWeixinCalendarMonth(menu: Bounds & { handle: number }, popup: () => Promise<Bounds & { handle: number }>,
    read: () => Promise<OcrLine[]>, click: (target: Bounds & { handle: number }, line: OcrLine) => Promise<void>,
    target: number, stopAt: number, selectOption?: (menu: CalendarPopup, key: 'year' | 'month', value: number) => Promise<void>) {
    let options = await read()
    let observed = weixinCalendarMonth(options, menu.height * 3)
    for (let step = 0; observed && step < 12 && Math.abs(target - observed.month) <= 12; step++) {
      if (observed.month === target) return { menu, options }
      if (Date.now() >= stopAt) break
      const delta = Math.sign(target - observed.month)
      const label = delta < 0 ? /^(?:[<＜‹〈❮⟨←]|上(?:一|个)?月)$/ : /^(?:[>＞›〉❯⟩→]|下(?:一|个)?月)$/
      const buttons = observed.heading.filter(line => label.test(normalizedLabel(line.text)))
      let expected = observed.month + delta
      if (buttons.length === 1) await click(menu, buttons[0])
      else if (selectOption) {
        const year = Math.floor(target / 12)
        const wrongYear = Math.floor(observed.month / 12) !== year
        await selectOption(menu, wrongYear ? 'year' : 'month', wrongYear ? year : target % 12 + 1)
        expected = wrongYear ? year * 12 + observed.month % 12 : target
      } else throw new AppError('CLIENT_CALENDAR_UNAVAILABLE', '微信日历未提供可唯一核实的月切换按钮。')
      await delay(200, undefined, { signal: this.signal })
      const next = await popup()
      if (next.handle !== menu.handle) throw new AppError('CLIENT_CALENDAR_UNAVAILABLE', '微信月份切换后的日期弹窗已变化。')
      menu = next
      options = await read()
      observed = weixinCalendarMonth(options, menu.height * 3)
      if (observed?.month !== expected) throw new AppError('CLIENT_CALENDAR_UNAVAILABLE', '微信日历月份切换没有得到预期回显。')
    }
    if (observed?.month === target) return { menu, options }
    throw new AppError('CLIENT_CALENDAR_UNAVAILABLE', '微信日历未能定位到目标年月。')
  }

  private async calendarTones(image: string, cells: Bounds[], scale = 1) {
    if (!cells.length) return []
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
      fileURLToPath(new URL('../../desktop/chat-calendar.ps1', import.meta.url)), '-Image', image,
      '-CellsJson', JSON.stringify(cells), '-Scale', String(scale)],
    { windowsHide: true, timeout: 8_000, signal: this.signal })
    const tones = JSON.parse(stdout) as string[]
    return Array.isArray(tones) && tones.length === cells.length ? tones : []
  }

  private async confirmWeixinSystemDay(win: NativeWindow, scope: ChatScope, date: string, layout: string, stopAt: number) {
    if (!win.bounds) return false
    for (const direction of ['up', 'down'] as const) {
      if (Date.now() >= stopAt) return false
      const live = (await this.windows('wechat')).find(item => item.id === win.id && item.pid === win.pid &&
        item.process_instance === win.process_instance && this.isWeixinHistory(item, scope.chat))
      if (!live?.bounds) return false
      try {
        await this.wheelHistory(live, live.bounds, direction)
        await delay(450, undefined, { signal: this.signal })
        if ((await this.viewport(live, scope, false, date)).systemDay?.layout !== layout) return false
      } catch { this.signal.throwIfAborted(); return false }
    }
    return true
  }

  private async collectWeixinDateBounds(win: NativeWindow, scope: ChatScope, date: string, rows: ChatMessage[], layout: string, stopAt: number): Promise<DateRead> {
    if (!win.bounds || !rows.length) return { rows }
    let frame = { rows, y: layout.split(',').map(Number) }
    let collected = rows
    const step = async (direction: 'up' | 'down') => {
      if (Date.now() >= stopAt) return
      const live = (await this.windows('wechat')).find(item => item.id === win.id && item.pid === win.pid &&
        item.process_instance === win.process_instance && this.isWeixinHistory(item, scope.chat))
      if (!live?.bounds) return
      await this.wheelHistory(live, live.bounds, direction)
      await delay(450, undefined, { signal: this.signal })
      const after = await this.viewport(live, scope, false, date)
      if (!('layout' in after) || typeof after.layout !== 'string' || !('resultCountSafe' in after) ||
        !after.rows.length || after.rows.some((row, i) => i > 0 && row.at < after.rows[i - 1].at)) return
      const positions = after.layout.split(',').map(Number)
      if (positions.length !== after.rows.length || frame.y.length !== frame.rows.length) return
      const clipped = after.rows.map((row, i) => (row.issue || !row.text || row.sender === '发送人待确认') ? i : -1).filter(i => i >= 0)
      if (!after.resultCountSafe && (!clipped.length || clipped.some(i => i !== 0 && i !== after.rows.length - 1 ||
        positions[i] > after.height * .28 && positions[i] < after.height * .89))) return
      const next = { rows: after.rows.filter((_, i) => !clipped.includes(i)), y: positions.filter((_, i) => !clipped.includes(i)) }
      if (after.resultCountSafe && pageKey(frame.rows) === pageKey(next.rows) &&
        frame.y.every((y, i) => Math.abs(y - next.y[i]) <= 2) && (after.dayResult || after.dayPill)) {
        return { end: true, overlap: frame.rows.length, next }
      }
      const overlap = weixinAdjacentOverlap(frame.rows, frame.y, next.rows, next.y, direction)
      if (overlap) return { end: false, overlap, next }
    }
    const dayRows = () => collected.filter(row => row.at.slice(0, 10) === date)
    try {
      let lower = false
      for (let page = 0; page < 6; page++) {
        const moved = await step('up')
        if (!moved) return { rows: dayRows() }
        if (moved.end) { lower = true; break }
        collected = [...moved.next.rows.slice(0, -moved.overlap), ...collected]
        frame = moved.next
        if (frame.rows[0].at.slice(0, 10) < date) { lower = true; break }
      }
      if (!lower) return { rows: dayRows() }
      collected = [...frame.rows]
      for (let page = 0; page < 24; page++) {
        if (frame.rows.at(-1)!.at.slice(0, 10) > date) return { rows: dayRows(), ends: true }
        const moved = await step('down')
        if (!moved) break
        if (moved.end) return { rows: dayRows(), ends: true }
        collected.push(...moved.next.rows.slice(moved.overlap))
        frame = moved.next
      }
    } catch { this.signal.throwIfAborted() }
    return { rows: dayRows() }
  }

  private async collectWeixinResult(win: NativeWindow, scope: ChatScope, date: string, rows: ChatMessage[], total: number, stopAt: number): Promise<DateRead> {
    let collected = rows
    const cursor: Scan = { win, previous: rows, lower: date, upper: date, issues: [], verified: false, pages: 1,
      visited: new Set([pageKey(rows)]) }
    for (let page = 0; collected.length < total && page < 4 && Date.now() < stopAt; page++) {
      try {
        const next = await this.nextPage(cursor, scope, 'down', date)
        if (!next.resultCountSafe || next.dayResult?.total !== total || next.rows.some(row => row.at.slice(0, 10) !== date)) break
        if (mergeChatPage(cursor.previous, next.rows).state !== 'overlap') break
        const merge = mergeChatPage(collected, next.rows)
        if (!merge.joined || merge.joined.length > total) break
        collected = merge.joined
        cursor.previous = next.rows
        cursor.visited.add(pageKey(next.rows))
      } catch { this.signal.throwIfAborted(); break }
    }
    return { rows: collected, ...(collected.length === total ? { total } : {}) }
  }

  private async qqPickCalendarDay(win: NativeWindow, scope: ChatScope, date: string, emptyDays = new Set<string>(), allowEmpty = true): Promise<DateRead> {
    const observe = async () => {
      const current = (await this.windows('qq')).find(item => item.id === win.id && item.pid === win.pid &&
        item.process_instance === win.process_instance && item.title === win.title)
      if (!current?.bounds) throw new AppError('CLIENT_DATE', 'QQ 历史窗口已变化。')
      const snapshot = await this.snapshot(current, true)
      if (!qqHistoryWindow(snapshot.tree, scope.chat) || snapshot.truncated || snapshot.complete === false) {
        throw new AppError('CLIENT_DATE', '无法核实 QQ 日期控件所属的会话。')
      }
      return { current, controls: elements(snapshot.tree).filter(node => node.bounds && node.bounds.width > 0) }
    }
    const pressLabel = async (label: string) => {
      const { current, controls } = await observe()
      const hits = controls.filter(node => node.name?.trim() === label && node.available_actions?.includes('Click'))
      if (hits.length !== 1) throw new AppError('CLIENT_DATE', `「${label}」控件无法唯一定位。`)
      const b = hits[0].bounds!
      await this.clickClientPoint(current, b.x + b.width / 2, b.y + b.height / 2)
      await delay(250, undefined, { signal: this.signal })
    }
    let { current, controls } = await observe()
    const panel = (nodes: Element[]) => nodes.filter(node => node.name?.trim() === '发送日期' && node.bounds &&
      node.bounds.x > current.bounds!.x + current.bounds!.width * .67 &&
      nodes.some(title => title.name?.trim() === '筛选条件' && title.bounds && Math.abs(title.bounds.x - node.bounds!.x) <= 12 &&
        node.bounds!.y - title.bounds.y >= 35 && node.bounds!.y - title.bounds.y <= 120))
    const namedPicker = (nodes: Element[]) => nodes.filter(node => /^(?:选择时间|选择日期)$/.test(node.name?.trim() ?? ''))
    if (!namedPicker(controls).length && !panel(controls).length) {
      const filter = controls.filter(node => /^(?:筛选(?:\s*[（(]?\d+[）)]?)?|已筛选)$/.test(node.name?.trim() ?? '') && node.available_actions?.includes('Click'))
      if (filter.length !== 1) throw new AppError('CLIENT_DATE', 'QQ 筛选入口不可用。')
      await pressLabel(filter[0].name!.trim())
      ;({ current, controls } = await observe())
    }
    const picker = namedPicker(controls)
    const datePanel = panel(controls)
    if (picker.length !== 1 && datePanel.length !== 1) throw new AppError('CLIENT_DATE', 'QQ 日期筛选未显示。')
    const selectedDates = (nodes: Element[], heading?: Bounds) => heading ? nodes.filter(node => node.name && calendarDay(node.name.trim()) &&
      node.bounds && Math.abs(node.bounds.x - heading.x) < 45 && node.bounds.y - heading.y >= 22 &&
      node.bounds.y - heading.y <= 92 && node.available_actions?.includes('Click')) : []
    const heading = datePanel[0]?.bounds
    const selected = selectedDates(controls, heading)
    const readDay = async () => {
      this.scanRoot = undefined
      const snapshot = await this.snapshot(current, true)
      if (snapshot.complete === false || snapshot.truncated || !qqHistoryWindow(snapshot.tree, scope.chat)) return
      const result = qqHistoryTranscript(snapshot.tree, { ...scope, ...allDays })
      if (result?.activityDays.has(date)) {
        const rows = result.rows.filter(row => row.at.slice(0, 10) === date)
        if (rows.length) this.qqMediaPage = { id: current.id, rows }
        return { rows, activityDays: new Set([date]) }
      }
      if (result?.activityDays.size || !allowEmpty) return
      const nodes = elements(snapshot.tree)
      const filter = panel(nodes)
      const values = filter.length === 1 ? selectedDates(nodes, filter[0].bounds) : []
      const b = current.bounds!
      const empty = nodes.filter(node => node.role === 'statictext' && isEmptyHistoryLabel(node.name ?? '') && node.bounds &&
        node.bounds.x > b.x + b.width * .20 && node.bounds.x < b.x + b.width * .68 &&
        node.bounds.y > b.y + b.height * .23 && node.bounds.y < b.y + b.height * .75)
      if (values.length === 1 && calendarDay(values[0].name!.trim()) === date && empty.length === 1) return { rows: [], empty: true }
    }
    if (selected.length === 1 && calendarDay(selected[0].name!.trim()) === date) {
      const result = await readDay()
      if (result) return result
    }
    const pickerBounds = picker[0]?.bounds ?? selected[0]?.bounds ?? { x: heading!.x, y: heading!.y + 48, width: 160, height: 24 }
    const locateDay = async () => {
      const image = join(this.directory, 'screenshots', randomUUID() + '.png')
      try {
        const picture = await this.readVisualWindow(current, undefined, image)
        const window = current.bounds!
        const sx = window.width / picture.width, sy = window.height / picture.height
        if (Math.abs(sx - sy) > .05) return
        const grid = picture.rows.map(row => ({ ...row, text: row.text.replace(/\s/g, '') })).filter(row => /^\d{1,2}$/.test(row.text) &&
          row.x * sx > window.width * .53 && row.y * sy > window.height * .18 && row.y * sy < window.height * .94)
        const fresh = await observe()
        if (Object.entries(window).some(([key, value]) => fresh.current.bounds?.[key as keyof Bounds] !== value)) return
        const month = date.slice(0, 7)
        const headings = fresh.controls.filter(node => node.role === 'statictext' && node.name?.trim() === month && node.bounds)
        if (headings.length !== 1) return
        const header = headings[0].bounds!
        const weekdays = fresh.controls.filter(node => node.role === 'statictext' && /^(?:日|一)$/.test(node.name?.trim() ?? '') &&
          node.bounds && node.bounds.y > header.y + 25 && node.bounds.y < header.y + 85 && node.bounds.x > current.bounds!.x + current.bounds!.width * .53)
        const sunday = weekdays.filter(node => node.name?.trim() === '日')
        const monday = weekdays.filter(node => node.name?.trim() === '一')
        const first = new Date(`${month}-01T00:00:00Z`).getUTCDay()
        const recover = sunday.length === 1 && monday.length === 1
          ? qqCalendarGrid(grid, [sunday[0], monday[0]].map(node => (node.bounds!.x + node.bounds!.width / 2 - window.x) / sx) as [number, number], first, sx, sy)
          : undefined
        const now = new Date()
        const today = calendarDay(`${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`)!
        const regions = Array.from({ length: 31 }, (_, index) => {
          const day = `${month}-${String(index + 1).padStart(2, '0')}`
          if (day !== date && (day < scope.start || day > scope.end || day > today || emptyDays.has(day) || calendarDay(day) !== day)) return []
          const cell = qqCalendarCell(grid, index + 1, sx, sy) ?? recover?.(index + 1)
          if (!cell) return []
          const center = { x: cell.x + cell.width / 2, y: cell.y + cell.height / 2 }
          const px = window.x + center.x * sx, py = window.y + center.y * sy
          if (py - header.y <= 50 || py - header.y >= 365 || Math.abs(header.x + header.width / 2 - px) >= 250) return []
          const width = Math.min(64, Math.max(4, Math.ceil(cell.width + 6)))
          const height = Math.min(48, Math.max(4, Math.ceil(cell.height + 8)))
          const box = { x: Math.round(center.x - width / 2), y: Math.round(center.y - height / 2), width, height }
          return [{ day, px, py, box, precise: cell.precise }]
        }).flat()
        if (!regions.length) return
        const tones = await this.calendarTones(image, regions.map(region => region.box))
        if (!tones.length) return
        if (allowEmpty) for (const [index, region] of regions.entries()) {
          if (tones[index] === 'gray' && region.day <= today) emptyDays.add(region.day)
        }
        const index = regions.findIndex(region => region.day === date)
        const target = regions[index]
        if (target && (emptyDays.has(date) || target.precise || tones[index] === 'active')) {
          return { x: target.px, y: target.py, empty: emptyDays.has(date) }
        }
      } finally { await rm(image, { force: true }) }
    }
    let cell = await locateDay()
    if (!cell) {
      if (picker.length === 1) await pressLabel(picker[0].name!.trim())
      else {
        await this.clickClientPoint(current, pickerBounds.x + 55, pickerBounds.y + 12)
        await delay(280, undefined, { signal: this.signal })
      }
      cell = await locateDay()
    }
    if (!cell) throw new AppError('CLIENT_DATE', '无法在 QQ 日历唯一核实指定日期格。')
    if (cell.empty) return { rows: [], empty: true }
    try { await this.clickClientPoint(current, cell.x, cell.y) }
    catch (error) {
      this.signal.throwIfAborted()
      if (!(error instanceof AppError) || error.code !== 'CLIENT_UI') throw error
      const fresh = await observe()
      const number = String(Number(date.slice(-2)))
      const adjacent = fresh.controls.filter(node => node.name?.trim() === number && node.ref_id && node.available_actions?.includes('Click') &&
        node.bounds && Math.abs(node.bounds.x + node.bounds.width / 2 - cell.x) < 22 &&
        Math.abs(node.bounds.y + node.bounds.height / 2 - cell.y) < 22)
      if (adjacent.length !== 1) throw error
      await this.call(['click', adjacent[0].ref_id!])
    }
    for (const interval of [450, 950]) {
      await delay(interval, undefined, { signal: this.signal })
      const result = await readDay()
      if (result) return result
    }
    throw new AppError('CLIENT_DATE_UNKNOWN', '选择后没有读到可核实日期的历史条目，日期覆盖未知。')
  }

  private clickClientPoint(win: NativeWindow, x: number, y: number, right = false, owner?: string, reveal?: VoiceBubble) {
    return this.clientPointer(win, x, y, ['-Click', ...(right ? ['-Right'] : []), ...(owner ? ['-OwnerWindow', owner] : []),
      ...(reveal ? ['-Reveal', '-HoverX', String(reveal.screenX), '-HoverY', String(reveal.screenY)] : [])])
  }

  private async clientPointer(win: NativeWindow, x: number, y: number, args: string[]) {
    const handle = /^w-(\d+)$/.exec(win.id)?.[1]
    if (!handle) throw new AppError('CLIENT_UI', '客户端窗口句柄无法核实。')
    try {
      this.signal.throwIfAborted()
      await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('../../desktop/chat-wheel.ps1', import.meta.url)),
        '-WindowHandle', handle, '-ProcessId', String(win.pid), '-X', String(Math.round(x)), '-Y', String(Math.round(y)), ...args],
      { windowsHide: true, timeout: 12_000 })
      this.signal.throwIfAborted()
    } catch {
      this.signal.throwIfAborted()
      throw new AppError('CLIENT_UI', '客户端控件不可点或被遮挡。')
    }
  }

  private async scanPage(win: NativeWindow, scope: ChatScope, filterDate?: string) {
    const live = (await this.windows(scope.platform)).find(item => item.id === win.id && item.pid === win.pid && item.process_instance === win.process_instance &&
      (!win.title || item.title === win.title))
    if (!live) throw new AppError('CLIENT', '客户端会话变化，已停止读取。')
    const visualHistory = scope.platform === 'wechat' && this.isWeixinHistory(live, scope.chat)
    let snapshot: Snapshot | undefined
    let scoped = false
    if (this.scanRoot?.id === win.id && matchesTitle(win, scope.chat)) {
      const drill = await this.call<Snapshot>(['snapshot', '--root', this.scanRoot.ref, '--max-depth', '24', '--timeout-ms', '7500']).catch(() => undefined)
      if (drill?.window?.id === win.id && drill.complete !== false && !drill.truncated) {
        snapshot = drill; scoped = true
      } else this.scanRoot = undefined
    }
    snapshot ??= await this.snapshot(win, true).catch(error => {
      this.signal.throwIfAborted()
      if (!visualHistory) throw error
      return { tree: {}, complete: false }
    })
    const qq = scope.platform === 'qq' ? qqHistoryTranscript(snapshot.tree, scope) : undefined
    const visualMain = scope.platform === 'wechat' && this.visualWeixin?.id === live.id && this.visualWeixin.pid === live.pid &&
      this.visualWeixin.chat === scope.chat && !visualHistory ? this.visualWeixin : undefined
    if (!qq && !visualMain && !visualHistory && !this.verified(snapshot.tree, win, scope.chat)) throw new AppError('CLIENT', '客户端会话变化，已停止读取。')
    const regions = scoped ? [snapshot.tree] : this.regions(snapshot.tree)
    const root = regions.length === 1 ? regions[0] : qq || visualHistory ? snapshot.tree : undefined
    const scrollable = (node: Element) => node.ref_id && (node.available_actions?.includes('Scroll') ||
      /^(?:scrollarea|scroll area)$/i.test(node.role ?? ''))
    const candidates = root ? elements(root).filter(scrollable) : []
    const areas = candidates.filter(node => !candidates.some(inner => node !== inner && elements(node).includes(inner)))
    const parsed = qq ?? (visualHistory && (filterDate || !weixinHistoryTitle(win, scope.chat)) ? await this.viewport(live, scope, false, filterDate) :
      regions.length === 1 ? importTranscript(describeRegion(regions[0]), scope) :
      visualMain || visualHistory ? await this.viewport(live, scope, visualMain?.selected, filterDate) : undefined)
    const explicitEmpty = snapshot.complete !== false && !snapshot.truncated && !!root &&
      elements(root).some(node => /^(?:statictext|text|label)$/i.test(node.role ?? '') &&
        isEmptyHistoryLabel(node.name ?? ''))
    if (!parsed && !explicitEmpty) throw new AppError('CLIENT', '未能定位历史消息区域。')
    const rows = parsed?.rows ?? []
    const activityDays = parsed && 'activityDays' in parsed && parsed.activityDays instanceof Set
      ? new Set<string>(parsed.activityDays) : undefined
    if (qq) this.qqMediaPage = { id: live.id, rows }
    const qqNarrowed = !!qq && (scoped || elements(snapshot.tree).some(node =>
      /^(?:已筛选|筛选\s*[（(]?\d+[）)]?)$/.test(node.name?.trim() ?? '') ||
      /^(?:edit|textbox|text field|search box)$/i.test(node.role ?? '') && !!node.value?.trim() ||
      /^(?:文件|图片(?:与视频)?|视频|链接|语音)$/.test(node.name?.trim() ?? '') && node.states?.includes('selected')))
    const clean = snapshot.complete !== false && !snapshot.truncated && !qqNarrowed &&
      (qq ? qq.coverageSafe : !visualHistory && !visualMain && !parsed?.issues.some(issue => /未能确认日期|行缺少|表情包/.test(issue)))
    if (!qq && !scoped && regions.length === 1 && regions[0].ref_id && snapshot.complete !== false && !snapshot.truncated && matchesTitle(win, scope.chat)) {
      this.scanRoot = { id: win.id, ref: regions[0].ref_id }
    }
    return { rows, activityDays, clean, explicitEmpty: explicitEmpty && !rows.length && !activityDays?.size,
      dayResult: parsed && 'dayResult' in parsed ? parsed.dayResult as { total?: number } | undefined : undefined,
      resultCountSafe: parsed && 'resultCountSafe' in parsed && parsed.resultCountSafe === true,
      dateFilter: parsed && 'dateFilter' in parsed ? parsed.dateFilter === true : false,
      problem: snapshot.complete === false || snapshot.truncated ? '辅助功能快照被截断，可能遗漏本页记录。'
        : qqNarrowed ? 'QQ 当前列表存在筛选或仅能读取局部控件，本页无法核实完整覆盖。' : undefined,
      scroll: areas.length === 1 && snapshot.complete !== false && !snapshot.truncated ? areas[0].ref_id : undefined,
      wheel: (visualMain && !!parsed || qq && !scoped && qqHistoryWindow(snapshot.tree, scope.chat) || visualHistory) &&
        live.bounds && live.bounds.width >= 600 && live.bounds.height >= 500 ? live.bounds : undefined,
    }
  }

  async supplement(scope: ChatScope, row: ChatMessage,
    record?: (pid: number, play: () => Promise<void>, duration: number) => Promise<string>): Promise<{ text?: string; file?: string; label?: string; thumbnail?: boolean }> {
    const win = this.active
    if (scope.platform === 'wechat' && row.kind === 'voice' && row.duration) {
      try {
        const history = win && this.isWeixinHistory(win, scope.chat) ? win : await this.findWeixinHistory(await this.windows('wechat'), scope.chat)
        if (history) return await this.weixinVoice(scope, row, history)
      }
      catch (error) {
        this.signal.throwIfAborted()
        if (error instanceof AppError) throw error
        throw new AppError('MEDIA', '微信语音或转写控件暂时无法核实，请重新读取聊天记录。')
      }
    }
    if (!win || scope.platform !== 'qq' && (!row.at.includes('T') || row.sender === '发送人待确认')) {
      throw new AppError('MEDIA', '无法核实该媒体所在的消息。')
    }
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
    const rawTime = row.at.split('T')[1] ?? ''
    const label = row.kind === 'voice' ? /语音/ : row.kind === 'image' ? /图片|原图|照片/ : /文件|下载|附件/
    let qqBody: Element[] | undefined
    const findRow = (tree: Element, refreshed = false) => {
      qqBody = undefined
      if (scope.platform === 'qq' && qqHistoryWindow(tree, scope.chat)) {
        const visible: { key: string; message: ChatMessage; element: Element; body: Element[] }[] = []
        qqHistoryTranscript(tree, scope, false, (message, element, body) => {
          visible.push({ key: chatKey(message), message, element: element as Element, body: body as Element[] })
        })
        const mapped = visible.filter(item => item.key === chatKey(row))
        let match = mapped.length === 1 ? mapped[0] : undefined
        if (!match && (mapped.length > 1 || refreshed) && this.qqMediaPage?.id === win.id) {
          const previous = this.qqMediaPage.rows.filter(item => item.at.slice(0, 10) >= scope.start && item.at.slice(0, 10) <= scope.end)
          const index = previous.findIndex(item => item.id === row.id)
          if (index >= 0 && previous.length === visible.length) {
            const target = visible[index].message
            const sameSlot = target.at === row.at && target.sender === row.sender && target.kind === row.kind
            const neighbors = visible.filter((_, position) => position !== index).map(item => item.key)
            if (sameSlot && new Set(neighbors).size >= 2 && previous.every((item, position) =>
              refreshed && position === index || chatKey(item) === visible[position].key)) match = visible[index]
          }
        }
        if (match) { qqBody = match.body; return match.element }
        if (!rawTime || mapped.length > 1) throw new AppError('MEDIA', 'QQ 历史页中该媒体无法和日期、发件人及内容唯一对应。')
      }
      const postAction = row.kind === 'voice' ? /^(?:语音转文字结果|转文字结果|转写结果|转写失败)(?:[:：].*)?$/
        : /^(?:本地路径|文件路径|保存路径|原图路径|原图保存路径|正在下载|下载中|文件已过期|图片已过期)(?:[:：].*)?$/
      const rows = elements(tree).filter(node => node.children?.length && /^(?:group|listitem|dataitem|list item)$/i.test(node.role ?? '')).filter(node => {
        const descendants = elements(node)
        return descendants.some(item => item.name?.trim() === row.sender || item.name?.trim() === row.sender + '的头像') &&
          descendants.some(item => [rawTime, rawTime.slice(0, 5), row.at, row.at.replace('T', ' ')].includes(item.name?.trim() ?? '')) &&
          descendants.some(item => /^(?:button|image|listitem|menuitem)$/i.test(item.role ?? '') && label.test(item.name ?? '') ||
            refreshed && postAction.test(item.name?.trim() ?? ''))
      })
      const smallest = rows.filter(node => !rows.some(other => other !== node && elements(node).includes(other)))
      if (smallest.length !== 1) throw new AppError('MEDIA', '未找到可唯一定位的媒体消息。')
      return smallest[0]
    }
    const action = (root: Element, names: RegExp) => {
      const hits = elements(root).filter(node => node.ref_id && names.test(node.name?.trim() ?? '') &&
        (/^(?:button|menuitem|menu item|link)$/i.test(node.role ?? '') ||
          node.role === 'statictext' && node.available_actions?.includes('Click')))
      const leaves = hits.filter(node => !hits.some(other => other !== node && elements(node).includes(other)))
      return leaves.length === 1 ? leaves[0].ref_id : undefined
    }
    const click = async (ref: string) => { await this.call(['click', ref]) }
    const context = async (ref: string | undefined, names: RegExp, point?: Bounds) => {
      if (!ref && !point) return undefined
      const menu = async () => {
        const result = await this.call<Snapshot>(['snapshot', '--window-id', win.id, '--surface', 'menu', '--timeout-ms', '900']).catch(() => undefined)
        if (result?.window?.id !== win.id || result.complete === false || result.truncated) return
        const menus = elements(result.tree).filter(node => /^(?:menu|context ?menu|popup ?menu)$/i.test(node.role ?? '') &&
          elements(node).some(item => /^(?:menuitem|menu item)$/i.test(item.role ?? '')))
        return menus.length === 1 ? menus[0] : undefined
      }
      if (await menu()) return undefined
      if (ref) {
        await this.call(['right-click', ref]).catch(async error => {
          this.signal.throwIfAborted()
          if (point && error instanceof AppError && ['AMBIGUOUS_TARGET', 'UNSUPPORTED_ACTION', 'ACTION_NOT_SUPPORTED', 'ACTION_FAILED'].includes(error.code) && !await menu()) {
            await this.clickClientPoint(win, point.x + point.width / 2, point.y + point.height / 2, true)
          }
        })
      } else if (point) await this.clickClientPoint(win, point.x + point.width / 2, point.y + point.height / 2, true)
      this.signal.throwIfAborted()
      let opened = await menu()
      if (!opened) { await delay(240, undefined, { signal: this.signal }); opened = await menu() }
      if (!opened) return undefined
      const entryAction = action(opened, names)
      if (!entryAction) await this.call(['press', 'escape', '--window-id', win.id]).catch(() => {})
      return entryAction
    }
    let entry = findRow(await verifiedTree())
    const mediaLabels = () => (qqBody ?? elements(entry)).map(node => node.name?.trim() ?? '')
    const mediaNodes = (qqBody ?? elements(entry)).filter(node => /^(?:button|image)$/i.test(node.role ?? '') &&
      (label.test(node.name ?? '') || qqBody && row.kind === 'image' && node.role === 'image' && !node.name?.trim()) &&
      (!node.bounds || node.bounds.width > 0 && node.bounds.height > 0))
    const targetRef = mediaNodes.length === 1 ? mediaNodes[0].ref_id : undefined
    const targetBounds = mediaNodes.length === 1 ? mediaNodes[0].bounds : undefined
    if (row.kind === 'voice') {
      const transcript = (node: Element) => {
        const hits = elements(node).flatMap(item => {
          const label = item.name?.trim() ?? ''
          const parsed = /^(?:语音转文字结果|转文字结果|转写结果)(?:[:：]\s*(.*))?$/.exec(label)
          const value = parsed && (item.value?.trim() || parsed[1]?.trim())
          return value ? [value] : []
        })
        return hits.length === 1 ? hits[0].slice(0, 75000) : undefined
      }
      const existing = transcript(entry)
      if (existing) return { text: existing, label: '客户端转写' }
      const names = /^(?:语音转文字|转文字|转为文字|转成文字|转写)$/
      const convert = action(entry, names) ?? await context(targetRef ?? entry.ref_id, names, targetBounds)
      if (convert) {
        await click(convert)
        for (const interval of [450, 1200, 2450]) {
          await delay(interval, undefined, { signal: this.signal })
          entry = findRow(await verifiedTree(), true)
          const text = transcript(entry)
          if (text) return { text, label: '客户端转写' }
          if (mediaLabels().some(label => /^(?:转写失败|语音转文字失败|暂不支持转文字)$/.test(label))) break
        }
      }
      const play = action(entry, /^(?:播放语音(?:消息)?|播放)(?:[：: ]?\d{1,3}\s*(?:秒|[″"]))?$/)
      const durations = new Set(mediaLabels().flatMap(label => {
        const value = /^(?:语音(?:消息)?|播放语音(?:消息)?)[：: ]?(\d{1,3})\s*(?:秒|[″"])$/.exec(label)
        return value ? [Number(value[1])] : []
      }))
      const duration = row.duration ?? (durations.size === 1 ? [...durations][0] : undefined)
      if (play && record && duration && duration >= 1 && duration <= 120) {
        return { text: await record(win.pid, () => click(play), duration), label: '本机转写' }
      }
      throw new AppError('MEDIA', convert ? '客户端未返回可核实的语音转写结果。' : '该语音未提供可核实的转写或播放控件。')
    }
    const body = row.text.replace(/^\[(?:文件|附件|图片|照片)\]\s*/, '')
    const supported = /\.(?:jpe?g|png|webp|pdf|docx|xlsx|pptx|md|txt|csv|tsv|json|log|xml)$/i
    let originalName = /(?:^|\s)([^\\/:*?"<>|\r\n]+?\.(?:jpe?g|png|webp|pdf|docx|xlsx|pptx|md|txt|csv|tsv|json|log|xml))(?=\s|$)/i.exec(body)?.[1]?.trim()
    const dir = join(this.directory, row.kind === 'image' ? 'images' : 'files')
    let target = ''
    const makeTarget = (name: string) => {
      if (!supported.test(name) || row.kind === 'image' && !/\.(?:jpe?g|png|webp)$/i.test(name)) {
        throw new AppError('MEDIA', '客户端未提供可核实且受支持的附件格式。')
      }
      return join(dir, randomUUID() + extname(name).toLowerCase())
    }
    await mkdir(dir, { recursive: true })
    const currentWindows = await this.windows(scope.platform)
    const added = async () => (await this.windows(scope.platform)).filter(item => item.pid === win.pid &&
      item.process_instance === win.process_instance && !currentWindows.some(before => before.id === item.id))
    const originalSave = /^(?:保存原图|原图另存为)(?:…|\.\.\.)?$/
    const saveNames = /^(?:图片另存为|另存为|保存原图|保存到电脑)(?:…|\.\.\.)?$/
    let save = action(entry, row.kind === 'image' ? originalSave : saveNames)
    let baseline: NativeWindow[] = currentWindows
    let viewer: NativeWindow | undefined
    let viewerDownload: string | undefined
    if (!save && row.kind === 'image') {
      const view = action(entry, /^(?:查看原图|查看图片|打开图片)$/) ?? targetRef
      const verifiedImage = mediaNodes.filter(node => node.role === 'image' && node.bounds)
      if (view || verifiedImage.length === 1) {
        const openImage = () => {
          const b = verifiedImage[0].bounds!
          return this.clickClientPoint(win, b.x + b.width / 2, b.y + b.height / 2)
        }
        try { if (view) await click(view); else await openImage() }
        catch (error) {
          this.signal.throwIfAborted()
          if (!(error instanceof AppError) || !['AMBIGUOUS_TARGET', 'STALE_REF', 'ACTION_FAILED', 'ACTION_NOT_SUPPORTED', 'UNSUPPORTED_ACTION', 'CLIENT_UI'].includes(error.code)) throw error
          if (view && verifiedImage.length === 1 && !(await added()).length) {
            await openImage().catch(() => {})
          }
        }
        let picture: Snapshot | undefined
        for (const pause of [300, 650]) {
          await delay(pause, undefined, { signal: this.signal })
          const viewers = (await added()).filter(item => !item.title.trim() || /图片|照片|image|\.(?:png|jpe?g|webp)$/i.test(item.title))
          if (viewers.length > 1) break
          if (viewers.length !== 1) continue
          const snapshot = await this.snapshot(viewers[0], true)
          const image = elements(snapshot.tree).filter(node => node.role === 'image' && node.bounds && node.bounds.width >= 64 && node.bounds.height >= 64)
          if (snapshot.complete !== false && !snapshot.truncated && (/图片|照片|image/i.test(viewers[0].title) || image.length === 1 &&
            action(snapshot.tree, /^(?:查看原图|加载原图|保存原图|原图另存为)$/))) {
            viewer = viewers[0]; picture = snapshot; break
          }
        }
        if (viewer && picture) {
          if (picture.complete !== false && !picture.truncated) {
            const load = action(picture.tree, /^(?:查看原图|加载原图)(?:…|\.\.\.)?$/)
            if (load) {
              await click(load)
              for (const pause of [500, 1250]) {
                await delay(pause, undefined, { signal: this.signal })
                picture = await this.snapshot(viewer, true)
                if (picture.complete !== false && !picture.truncated &&
                  elements(picture.tree).some(node => /^(?:已显示原图|已加载原图|正在显示原图)$/.test(node.name?.trim() ?? ''))) {
                  save = action(picture.tree, saveNames)
                  break
                }
              }
            }
            if (picture.complete !== false && !picture.truncated) {
              save ??= action(picture.tree, originalSave)
              viewerDownload = action(picture.tree, /^下载原图(?:…|\.\.\.)?$/)
            }
          }
          baseline = [...baseline, viewer]
        }
      }
    }
    if (!save && !viewer && (row.kind === 'file' || targetBounds)) {
      save = await context(targetRef ?? entry.ref_id, row.kind === 'image' ? originalSave : saveNames, targetBounds)
    }
    const findSaveDialog = async (intervals: number[]) => {
      let dialogWindow: NativeWindow | undefined
      for (const pause of intervals) {
        if (pause) await delay(pause, undefined, { signal: this.signal })
        const dialogs = (await added()).filter(item => !baseline.some(before => before.id === item.id) &&
          /^(?:另存为|保存|保存图片|保存文件|Save As|Save)$/i.test(item.title.trim()))
        if (dialogs.length > 1) throw new AppError('MEDIA', '客户端打开了多个保存窗口，已停止附件操作。')
        if (dialogs.length === 1) { dialogWindow = dialogs[0]; break }
      }
      return dialogWindow
    }
    const saveInDialog = async (dialogWindow: NativeWindow) => {
      const dialog = await this.snapshot(dialogWindow, true)
      const fields = elements(dialog.tree).filter(node => node.ref_id && /^(?:edit|text field|textbox|combobox)$/i.test(node.role ?? '') &&
        /^(?:文件名|File name)(?:\([A-Z]\))?[:：]?$/i.test(node.name?.trim() ?? ''))
      if (dialog.complete === false || dialog.truncated || fields.length !== 1) throw new AppError('MEDIA', '另存为窗口没有可确认的文件名输入框。')
      const offered = basename(fields[0].value?.trim() ?? '')
      if (row.kind === 'file' && originalName && supported.test(offered) && offered.toLowerCase() !== originalName.toLowerCase()) {
        throw new AppError('MEDIA', '客户端另存为的文件名与原消息不一致。')
      }
      originalName ??= supported.test(offered) ? offered : undefined
      const typeFields = elements(dialog.tree).filter(node => /^(?:保存类型|文件类型|Save as type)(?:\([A-Z]\))?[:：]?$/i.test(node.name?.trim() ?? ''))
      const formats = new Set(typeFields.length === 1 ? (typeFields[0].value ?? '').match(/\*\.[a-z\d]{2,8}/gi)
        ?.map(value => value.toLowerCase().replace(/\.jpeg$/, '.jpg')) : [])
      const chosen = offered && extname(offered) ? offered : originalName ||
        (formats.size === 1 ? `原件${[...formats][0].slice(1)}` : '')
      target = makeTarget(chosen)
      await this.call(['set-value', fields[0].ref_id!, '--stdin'], target)
      const refreshed = await this.snapshot(dialogWindow, true)
      const verified = refreshed.complete !== false && !refreshed.truncated &&
        elements(refreshed.tree).some(node => node.role === fields[0].role && node.value === target)
      const commit = action(refreshed.tree, /^(?:保存|Save)(?:\([A-Z]\))?$/i)
      if (!verified || !commit) throw new AppError('MEDIA', '保存位置无法核实。')
      await click(commit)
    }
    if (save) {
      await click(save)
      const dialog = await findSaveDialog([350, 850, 1450])
      if (!dialog) throw new AppError('MEDIA', '另存为窗口无法唯一核实。')
      await saveInDialog(dialog)
    } else {
      const download = viewerDownload ?? action(entry, row.kind === 'image' ? /^下载原图$/ : /^(?:下载|下载文件)$/)
      const localPath = (root = entry) => {
        const labels = row.kind === 'image' ? /^(?:原图路径|原图保存路径)[:：]?$/ : /^(?:本地路径|文件路径|保存路径)[:：]?$/
        const paths = elements(root).filter(node => labels.test(node.name?.trim() ?? '') &&
          typeof node.value === 'string')
        return paths.length === 1 ? paths[0].value : undefined
      }
      const expired = () => mediaLabels().some(label => /^(?:文件已过期|图片已过期|原图已过期|该文件已被清理|文件不存在|原文件已失效)$/.test(label))
      let source = localPath()
      if (!source && download && !expired()) {
        await click(download)
        for (const interval of [450, 1200, 2450]) {
          await delay(interval, undefined, { signal: this.signal })
          const dialog = await findSaveDialog([0])
          if (dialog) { await saveInDialog(dialog); break }
          if (viewer && viewerDownload) {
            const fresh = (await added()).find(window => window.id === viewer?.id)
            if (!fresh) break
            const picture = await this.snapshot(fresh, true)
            if (picture.complete !== false && !picture.truncated) source = localPath(picture.tree)
          } else {
            entry = findRow(await verifiedTree(), true)
            source = localPath()
          }
          if (source || expired()) break
        }
      }
      if (!target) {
        if (!originalName && source && isAbsolute(source) && supported.test(basename(source))) originalName = basename(source)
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
          if (expired()) throw new AppError('MEDIA', '客户端提示原件已过期或无法找到。')
          if (download && mediaLabels().some(label => /^(?:正在下载|下载中)(?:[ .…]*\d+\s*%)?[ .…]*$/.test(label))) {
            throw new AppError('MEDIA', '客户端仍在下载，本批未取得原件。')
          }
          throw new AppError('MEDIA', download ? '客户端未公开已下载文件的可核实路径。' : '当前客户端未提供可核实的下载或另存为控件。')
        }
        const path = await realpath(source)
        const within = relative(await realpath(home), path)
        const stat = await lstat(path)
        const cache = scope.platform === 'qq' ? /(?:^|[\\/])(?:FileRecv|nt_qq[\\/]nt_data[\\/](?:File|Pic))(?:[\\/]|$)/i :
          /(?:^|[\\/])(?:xwechat_files[\\/][^\\/]+[\\/]msg[\\/](?:file|attach)|WeChat Files[\\/][^\\/]+[\\/]FileStorage)(?:[\\/]|$)/i
        if (!within || within.startsWith('..') || isAbsolute(within) || !cache.test(within) || !stat.isFile() || stat.size > 30_000_000) {
          throw new AppError('MEDIA', '客户端附件路径不在可核对的用户目录内，或文件超过 30 MB。')
        }
        target = makeTarget(originalName)
        await copyFile(path, target, constants.COPYFILE_EXCL)
      }
    }
    let size = -1
    for (const interval of [200, 500, 1000, 2000]) {
      await delay(interval, undefined, { signal: this.signal })
      const file = await lstat(target).catch(() => undefined)
      if (!file?.isFile() || file.isSymbolicLink()) continue
      if (file.size > 30_000_000) throw new AppError('MEDIA', '附件超过 30 MB。')
      if (file.size > 0 && file.size === size) return { file: target, label: originalName ?? (row.kind === 'image' ? '原图' : '附件原件') }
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

  private async nextPage(state: Scan, scope: ChatScope, direction: 'up' | 'down', filterDate?: string) {
    let before = await this.scanPage(state.win, scope, filterDate)
    const previousKey = pageKey(state.previous)
    const fresh = (key: string) => key !== previousKey &&
      (!state.visited?.has(key) || state.switched && !state.returnPages?.has(key))
    if (pageKey(before.rows) !== previousKey) {
      if (!state.previous.length || mergeChatPage(state.previous, before.rows, scope.platform).state === 'overlap') return before
      throw new AppError('CLIENT', '历史窗口位置变化且与上一页无法核对，已停止自动翻页。')
    }
    if (!before.scroll && !before.wheel) throw new AppError('CLIENT', '没有可核实的历史滚动控件，日期覆盖未知。')
    let accepted = false
    let refusal: AppError | undefined
    const methods: ('native' | 'wheel')[] = state.scrollMethod === 'wheel' ? ['wheel', 'native'] : ['native', 'wheel']
    const supported = methods.filter(method => method === 'native' ? !!before.scroll : !!before.wheel)
    if (supported.length === 1) supported.push(supported[0])
    for (const method of supported) {
      let delivered = false
      try {
        if (method === 'native' && before.scroll) await this.call(['scroll', before.scroll, '--direction', direction, '--amount', '1'])
        else if (method === 'wheel' && before.wheel) await this.wheelHistory(state.win, before.wheel, direction, state.fineWheel ? 60 : 120)
        else continue
        delivered = true
        accepted = true
      }
      catch (error) {
        this.signal.throwIfAborted()
        if (error instanceof AppError) refusal = error
        if (refusal?.code === 'POLICY_DENIED') break
      }
      let candidate: typeof before | undefined
      for (const interval of delivered ? [220, 550, 850] : [250]) {
        await delay(interval, undefined, { signal: this.signal })
        const page = await this.scanPage(state.win, scope, filterDate)
        before = page
        if (!page.rows.length || !fresh(pageKey(page.rows))) continue
        const merge = mergeChatPage(state.previous, page.rows, scope.platform)
        if (merge.state === 'overlap' || candidate && pageKey(candidate.rows) === pageKey(page.rows)) {
          if (merge.state !== 'overlap' && delivered && method === 'wheel' && page.wheel && scope.platform === 'qq' &&
            !state.fineWheel && !state.wheelRecovery?.has(direction)) {
            (state.wheelRecovery ??= new Set()).add(direction)
            const opposite = direction === 'up' ? 'down' : 'up'
            try {
              await this.wheelHistory(state.win, page.wheel, opposite)
              await delay(350, undefined, { signal: this.signal })
              const restored = await this.scanPage(state.win, scope)
              if (!restored.wheel || pageKey(restored.rows) !== previousKey) {
                if (restored.rows.length && fresh(pageKey(restored.rows))) {
                  return { ...restored, clean: false, problem: 'QQ 滚动回退未能复原接续锚点。' }
                }
                throw new AppError('CLIENT_SCROLL', '无法核实回退位置。')
              }
              await this.wheelHistory(state.win, restored.wheel, direction, 60)
              await delay(450, undefined, { signal: this.signal })
              const finer = await this.scanPage(state.win, scope)
              if (mergeChatPage(state.previous, finer.rows, 'qq').state === 'overlap' && fresh(pageKey(finer.rows))) {
                state.fineWheel = true
                state.scrollMethod = 'wheel'
                return finer
              }
              if (finer.rows.length && fresh(pageKey(finer.rows))) {
                return { ...finer, clean: false, problem: 'QQ 缩小滚动步长后仍缺少唯一重叠。' }
              }
            } catch { this.signal.throwIfAborted() }
            throw new AppError('CLIENT_SCROLL', 'QQ 缩小滚动步长后无法接续，改用日期筛选。')
          }
          if (delivered) state.scrollMethod = method
          return page
        }
        candidate = page
      }
      if (candidate && fresh(pageKey(before.rows)) && before.rows.length) {
        return { ...before, clean: false, problem: '翻页后未取得可复核的稳定重叠，保留当前页候选。' }
      }
    }
    if (!accepted && refusal) throw new AppError('CLIENT_SCROLL', refusal.code === 'CLIENT_SCROLL'
      ? refusal.message : `客户端滚动未执行（${refusal.code}），日期覆盖未核实。`)
    throw new AppError('CLIENT_SCROLL', '客户端滚动后未检测到新记录，无法核实日期边界。')
  }

  private async wheelHistory(win: NativeWindow, area: Bounds, direction: 'up' | 'down', distance = 120) {
    const handle = /^w-(\d+)$/.exec(win.id)?.[1]
    if (process.platform !== 'win32' || !handle) throw new AppError('CLIENT_SCROLL', '无法绑定可滚动的 Windows 历史窗口。')
    const script = fileURLToPath(new URL('../../desktop/chat-wheel.ps1', import.meta.url))
    try {
      this.signal.throwIfAborted()
      await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script, '-WindowHandle', handle,
        '-ProcessId', String(win.pid), '-X', String(Math.round(area.x + area.width * .58)),
        '-Y', String(Math.round(area.y + area.height * .68)), '-Delta', String(direction === 'up' ? distance : -distance)],
      { windowsHide: true, timeout: 12_000 })
      this.signal.throwIfAborted()
    } catch {
      this.signal.throwIfAborted()
      throw new AppError('CLIENT_SCROLL', '历史窗口被遮挡或失去焦点，已停止发送滚轮。')
    }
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
    if (calendarDay(start.value?.trim() ?? '') !== scope.start) await this.call(['set-value', start.ref_id!, '--stdin'], scope.start)
    const refreshed = await this.snapshot(win)
    if (!this.verified(refreshed.tree, win, scope.chat)) throw new AppError('CLIENT', '当前会话已变化，请手动核对日期。')
    const next = dateControl(refreshed.tree, '结束日期')
    if (!next) throw new AppError('CLIENT', '客户端结束日期控件已变化，请手动核对。')
    if (calendarDay(next.value?.trim() ?? '') !== scope.end) await this.call(['set-value', next.ref_id!, '--stdin'], scope.end)
    const matches = (snapshot: Snapshot) => this.verified(snapshot.tree, win, scope.chat) &&
      calendarDay(dateControl(snapshot.tree, '开始日期')?.value?.trim() ?? '') === scope.start &&
      calendarDay(dateControl(snapshot.tree, '结束日期')?.value?.trim() ?? '') === scope.end
    let applied = await this.snapshot(win)
    if (!matches(applied)) {
      await delay(350, undefined, { signal: this.signal })
      applied = await this.snapshot(win)
    }
    if (!matches(applied)) throw new AppError('CLIENT_DATE', '客户端日期写入后未回显预期起止日期。')
    const apply = elements(applied.tree).filter(node => node.ref_id && node.role === 'button' && /^(?:应用筛选|应用日期筛选)$/.test(node.name ?? ''))
    if (apply.length > 1) throw new AppError('CLIENT_DATE', '无法唯一确认日期筛选应用按钮。')
    if (apply.length === 1) {
      await this.call(['click', apply[0].ref_id!])
      if (!matches(await this.snapshot(win))) throw new AppError('CLIENT_DATE', '应用筛选后无法核对起止日期。')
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
