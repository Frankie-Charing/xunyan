import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, powerMonitor, Tray } from 'electron'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Bridge } from './bridge.js'
import { ChatImports } from './chat-import.js'
import { Codex } from './codex.js'
import { schemas, type Command, type Handlers } from './commands.js'
import { exportContent, projectImage } from './export-content.js'
import { Jobs } from './jobs.js'
import { startReminders } from './notify-runtime.js'
import { publicUrl } from './public-links.js'
import { AppError, Store } from './store.js'
import type { ChatPreview } from '../shared/chat.js'
import type { Actor, Draft, Reply, Target, Update, Workspace } from '../shared/types.js'

const folder = dirname(fileURLToPath(import.meta.url))
const root = join(folder, '..', '..')
const isolatedHome = process.env.XUNYAN_TEST_HOME
const home = isolatedHome || (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Xunyan') : app.getPath('userData'))
mkdirSync(home, { recursive: true })
app.setPath('userData', home)
app.setAppUserModelId('local.xunyan.desktop')
const skill = app.isPackaged ? join(process.resourcesPath, 'organize-info') : join(root, 'organize-info')

let mainWindow: BrowserWindow | undefined
let todoWindow: BrowserWindow | undefined
let trays: Tray[] = []
let quitting = false
let quitApproved = false
let store: Store
let codex: Codex
let jobs: Jobs
let bridge: Bridge
let chats: ChatImports
let stopReminders: (() => void) | undefined
let chatWake: ReturnType<typeof setInterval> | undefined
const pendingTargets = new Map<'main' | 'todos', Target>()
const loadedWindows = new Set<number>()
const dirty = new Map<number, { projectId: string; docId: string }>()

function isDirty(projectId: string, docs: string[]) {
  return [...dirty.values()].some(entry => entry.projectId === projectId && docs.includes(entry.docId))
}

function createWindow(view: 'main' | 'todos') {
  const mini = view === 'todos'
  const win = new BrowserWindow({
    title: mini ? '寻雁 · 待办' : '寻雁',
    width: mini ? 440 : 1430, height: mini ? 650 : 910,
    minWidth: mini ? 340 : 900, minHeight: mini ? 420 : 580,
    backgroundColor: '#f5f3ee', show: false, icon: join(root, 'desktop', 'xunyan.png'),
    autoHideMenuBar: true, webPreferences: {
      preload: join(root, 'desktop', 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  win.webContents.session.setPermissionRequestHandler((_web, _permission, callback) => callback(false))
  win.once('ready-to-show', () => { if (view === 'main' || win === todoWindow) win.show() })
  const contentsId = win.webContents.id
  win.webContents.on('did-finish-load', () => {
    loadedWindows.add(contentsId)
    deliverTarget(win, view)
  })
  win.webContents.on('did-start-loading', () => loadedWindows.delete(contentsId))
  win.on('close', event => {
    if (!quitApproved) { event.preventDefault(); win.hide() }
  })
  win.webContents.once('destroyed', () => { dirty.delete(contentsId); loadedWindows.delete(contentsId) })
  win.loadFile(join(root, 'dist', 'index.html'), { query: { view } })
  return win
}

function deliverTarget(win: BrowserWindow, view: 'main' | 'todos') {
  const target = pendingTargets.get(view)
  if (!target || !loadedWindows.has(win.webContents.id)) return
  win.webContents.send('xunyan:target', target)
  pendingTargets.delete(view)
}

function showMain(target?: Target) {
  if (target) pendingTargets.set('main', target)
  if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createWindow('main')
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  deliverTarget(mainWindow, 'main')
}

function showTodos(target?: Target) {
  if (target) pendingTargets.set('todos', target)
  if (!todoWindow || todoWindow.isDestroyed()) todoWindow = createWindow('todos')
  if (todoWindow.isMinimized()) todoWindow.restore()
  todoWindow.show()
  todoWindow.focus()
  deliverTarget(todoWindow, 'todos')
}

function broadcast(data: Update) {
  for (const win of [mainWindow, todoWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send('xunyan:changed', data)
  }
}

async function quit() {
  if (quitting) return
  quitting = true
  if (jobs?.busy || chats?.busy) {
    const response = await dialog.showMessageBox({ type: 'warning', message: '退出寻雁并停止当前整理？',
      buttons: ['继续整理', '停止并退出'], defaultId: 0, cancelId: 0 })
    if (response.response !== 1) { quitting = false; return }
    await jobs.cancelAll()
  }
  stopReminders?.()
  clearInterval(chatWake)
  await chats?.close().catch(() => {})
  await bridge?.stop()
  codex?.close()
  store?.close()
  quitApproved = true
  app.quit()
}

function trayIcon(file: string) {
  return nativeImage.createFromPath(join(root, 'desktop', file)).resize({ width: 24, height: 24 })
}

function setupTrays() {
  const work = new Tray(trayIcon('xunyan.png'))
  const todo = new Tray(trayIcon('todo.png'))
  work.setToolTip('寻雁')
  todo.setToolTip('寻雁 · 待办')
  work.on('click', () => showMain())
  todo.on('click', () => showTodos())
  work.setContextMenu(Menu.buildFromTemplate([
    { label: '打开寻雁', click: () => showMain() },
    { label: '退出寻雁', click: () => { void quit() } },
  ]))
  todo.setContextMenu(Menu.buildFromTemplate([{ label: '打开待办小窗', click: () => showTodos() }]))
  trays = [work, todo]
}

function executable(command: string, args: string[], ms = 45_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true })
    let out = ''
    const timeout = setTimeout(() => { child.kill(); reject(new AppError('TIMEOUT', '工具运行超时。')) }, ms)
    child.stdout.on('data', value => { out = (out + value).slice(-6000) })
    child.stderr.on('data', value => { out = (out + value).slice(-6000) })
    child.on('error', error => { clearTimeout(timeout); reject(error) })
    child.on('close', code => { clearTimeout(timeout); resolve({ code: code ?? 1, out }) })
    child.stdin.end()
  })
}

function addPaths(projectId: string, actor: Actor, paths: string[]) {
  const errors: string[] = []
  let added = 0
  for (const path of paths.slice(0, 80)) {
    try {
      const file = statSync(path)
      if (!file.isFile() || file.size > 30_000_000) throw new AppError('INPUT', '请选择 30 MB 以内的文件。')
      store.addMaterial(projectId, actor, 'file', basename(path).slice(0, 160), path)
      added++
    } catch { errors.push(basename(path) + '：未能添加，请检查文件及其大小（上限 30 MB）。') }
  }
  if (paths.length > 80) errors.push('一次最多添加 80 份材料。')
  return { added, errors }
}

function usableName(text: string) {
  const label = text.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').slice(0, 100).replace(/[. ]+$/, '') || '成稿'
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(label) ? '_' + label : label
}

function localPath(path?: string) {
  if (!path || !isAbsolute(path) || process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(path)) {
    throw new AppError('INPUT', '请提供本机绝对路径。')
  }
  return path
}

async function writeExport(workspace: Workspace, draft: Draft, format: 'md' | 'docx' | 'pdf', destination: string) {
  if (existsSync(destination)) throw new AppError('EXISTS', '该文件已存在，请另选文件名。')
  const temporary = await mkdtemp(join(dirname(destination), '.xunyan-export-'))
  const assetFolder = 'xunyan-images-' + randomUUID().slice(0, 12)
  const assetPath = join(dirname(destination), assetFolder)
  let outputAssets = false
  let complete = false
  try {
    const markdown = join(temporary, 'draft.md')
    const content = await exportContent(workspace, draft, temporary, format === 'md' ? assetFolder + '/' : '')
    await writeFile(markdown, content.markdown, { flag: 'wx' })
    if (format === 'md') {
      if (content.assets.length) {
        mkdirSync(assetPath)
        outputAssets = true
        for (const asset of content.assets) await link(join(temporary, asset), join(assetPath, asset))
      }
      await link(markdown, destination)
    } else {
      const html = join(temporary, 'draft.html')
      const staged = join(temporary, 'draft.' + format)
      const rendered = await executable('python', [join(root, 'desktop', 'render-export.py'), markdown, html])
        .catch(error => { throw new AppError('EXPORT', 'Python 无法运行：' + (error as Error).message) })
      if (rendered.code !== 0) throw new AppError('EXPORT', 'Markdown 转换失败。请检查 Python 和 markdown-it-py。')
      const worker = content.assets.length ? join(root, 'desktop', 'export-office.ps1') : join(skill, 'scripts', 'export-word.ps1')
      const converted = await executable('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', worker, html, staged], 100_000)
      if (converted.code !== 0 || !existsSync(staged) || statSync(staged).size < 100) {
        throw new AppError('EXPORT', 'Word/PDF 转换失败。请检查本机 Word 或 WPS 的自动化连接。')
      }
      await link(staged, destination)
    }
    complete = true
  } finally {
    if (!complete && outputAssets) await rm(assetPath, { recursive: true, force: true })
    await rm(temporary, { recursive: true, force: true })
  }
}

async function exportDraft(projectId: string, docId: string, format: 'md' | 'docx' | 'pdf', choosePath: boolean, actor: Actor, path?: string) {
  const draft = store.draft(projectId, docId)
  const outputs = join(store.project(projectId).root, 'outputs')
  const name = usableName(draft.title)
  let destination = path ? localPath(path) : join(outputs, name + '.' + format)
  if (!path && actor === '外部 Codex') {
    for (let index = 2; existsSync(destination); index++) destination = join(outputs, `${name} (${index}).${format}`)
  } else if (!path && (choosePath || existsSync(destination))) {
    mkdirSync(outputs, { recursive: true })
    const result = await dialog.showSaveDialog({ title: '导出成稿', defaultPath: destination, filters: [{ name: format.toUpperCase(), extensions: [format] }] })
    if (result.canceled || !result.filePath) return null
    destination = result.filePath
  }
  if (extname(destination).toLowerCase() !== '.' + format) throw new AppError('INPUT', '文件扩展名与导出格式不符。')
  mkdirSync(dirname(destination), { recursive: true })
  await writeExport(store.workspace(projectId), draft, format, destination)
  return destination
}

function externalPreview(preview: ChatPreview | null, offset = 0, limit = 0) {
  if (!preview) return null
  const { messages, ...summary } = preview
  return { ...summary, total: messages.length, offset, messages: messages.slice(offset, offset + limit),
    nextOffset: limit > 0 && offset + limit < messages.length ? offset + limit : null }
}

function idleChatProject(projectId: string) {
  const run = store.workspace(projectId).run
  if (run && ['waiting', 'planning', 'running', 'reviewing', 'cancelling'].includes(run.state)) {
    throw new AppError('BUSY', '请先完成当前整理。')
  }
}

const handlers: Handlers = {
  projects: () => store.projects(),
  workspace: ({ projectId }) => store.workspace(projectId, true),
  createProject: (input, actor) => store.createProject(input.name, input.mode, actor),
  createProjectAt: async (input, actor) => {
    if (input.directory || actor === '外部 Codex') return store.createProject(input.name, input.mode, actor, localPath(input.directory))
    const result = await dialog.showOpenDialog({ title: '选择项目所在目录', properties: ['openDirectory', 'createDirectory'] })
    return result.canceled ? null : store.createProject(input.name, input.mode, actor, result.filePaths[0])
  },
  readDraft: ({ projectId, docId }) => store.draft(projectId, docId),
  createDraft: ({ projectId, ...draft }, actor) => store.writeDraft(projectId, actor, draft),
  updateDraft: ({ projectId, docId, ...draft }, actor) => {
    if (actor !== '你' && isDirty(projectId, [docId])) throw new AppError('STALE', '用户正在保存编辑，请重读成稿后重试。')
    return store.writeDraft(projectId, actor, { ...draft, id: docId })
  },
  todos: ({ projectId }) => store.todos(projectId),
  toggleTodo: ({ projectId, docId, taskId, revision, checked }, actor) => {
    if (isDirty(projectId, [docId])) throw new AppError('STALE', '成稿正在保存，请稍后重试。')
    return store.toggle(projectId, docId, taskId, revision, checked, actor)
  },
  reminder: ({ projectId, docId, taskId, muted, before, sameDay, due, revision }) => {
    if (isDirty(projectId, [docId])) throw new AppError('STALE', '成稿正在保存，请稍后重试。')
    return store.reminder(projectId, docId, taskId, muted, before, sameDay, due, revision)
  },
  addText: (input, actor) => store.addMaterial(input.projectId, actor, 'text', input.title, input.content, input.note),
  addLink: (input, actor) => {
    const url = publicUrl(input.url)
    return store.addMaterial(input.projectId, actor, 'link', url.hostname, url.href, input.note)
  },
  addFiles: async ({ projectId, paths }, actor) => {
    if (paths) return addPaths(projectId, actor, paths.map(localPath))
    if (actor === '外部 Codex') throw new AppError('INPUT', '请通过 paths 提供要添加的本机绝对文件路径。')
    const result = await dialog.showOpenDialog({ title: '添加项目材料', properties: ['openFile', 'multiSelections'] })
    return addPaths(projectId, actor, result.filePaths)
  },
  addDropped: ({ projectId, paths }, actor) => addPaths(projectId, actor, actor === '外部 Codex' ? paths.map(localPath) : paths),
  addImage: ({ projectId, image }) => {
    const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z\d+/=]+)$/.exec(image)
    if (!match) throw new AppError('INPUT', '截图格式无效。')
    return store.addImage(projectId, Buffer.from(match[2], 'base64'), '.' + match[1])
  },
  materialPreview: ({ projectId, materialId, visuals }) => jobs.preview(projectId, materialId, visuals, AbortSignal.timeout(115_000)),
  draftImage: async ({ projectId, source }) => {
    const image = await projectImage(store.workspace(projectId), source)
    return image ? 'data:image/' + image.mime + ';base64,' + (await readFile(image.path)).toString('base64') : null
  },
  editMaterial: ({ projectId, materialId, ...change }) => store.changeMaterial(projectId, materialId, change),
  removeMaterial: ({ projectId, materialId }) => store.changeMaterial(projectId, materialId),
  projectPrompt: ({ projectId, value }) => store.prompt(projectId, value),
  checkBatch: ({ projectId, materialIds, choices }) => jobs.check(projectId, materialIds, choices),
  submitChecked: ({ projectId, materialIds, instructions, target, token, allowPartial }, actor) =>
    jobs.submit(projectId, materialIds, actor, instructions, target, token, allowPartial),
  submit: ({ projectId, materialIds, instructions }, actor) => jobs.submit(projectId, materialIds, actor, instructions),
  chatBegin: ({ projectId, scope }) => {
    const current = store.workspace(projectId).run
    if (current?.privateChat && ['waiting', 'planning', 'running', 'reviewing', 'cancelling'].includes(current.state)) {
      throw new AppError('BUSY', '请先完成正在整理的聊天批次。')
    }
    return chats.begin(projectId, scope)
  },
  chatPreview: ({ projectId, offset, limit }, actor) => {
    const preview = chats.preview(projectId, actor === '外部 Codex')
    return actor === '外部 Codex' ? externalPreview(preview, offset, limit) : preview
  },
  chatClear: ({ projectId }) => chats.clear(projectId),
  chatFind: ({ projectId }) => chats.find(projectId),
  chatRead: async ({ projectId, fromCandidate }, actor) => {
    const preview = await chats.read(projectId, fromCandidate)
    return actor === '外部 Codex' ? externalPreview(preview) : preview
  },
  chatScan: ({ projectId, scope, fromCandidate }) => {
    idleChatProject(projectId)
    return chats.autoStart(projectId, scope, fromCandidate)
  },
  chatScanResume: ({ projectId }) => chats.resume(projectId, true),
  chatAutoStart: ({ projectId, scope, fromCandidate, instructions, target, mode, media }, actor) => {
    idleChatProject(projectId)
    const selected = target ? store.draft(projectId, target) : undefined
    const readOnly = mode === 'read' || mode === undefined && actor === '外部 Codex'
    const organize = readOnly ? undefined : { instructions, actor, prompt: store.prompt(projectId),
      target: selected ? { id: selected.id, revision: selected.revision } : undefined }
    return chats.autoStart(projectId, scope, fromCandidate, organize, media ?? !!organize)
  },
  chatAutoStatus: ({ projectId }) => chats.autoStatus(projectId),
  chatAutoResume: ({ projectId }) => chats.resume(projectId),
  chatPause: async ({ projectId }) => {
    if (!await chats.pause(projectId)) throw new AppError('STALE', '本批已结束。')
    return chats.autoStatus(projectId)
  },
  chatRetry: ({ projectId, date, messageId }) => chats.retry(projectId, date, messageId),
  chatImageRead: ({ projectId, messageId }) => chats.image(projectId, messageId),
  chatPaste: async ({ projectId, text }, actor) => {
    const preview = await chats.saveEdit(projectId, chats.paste(projectId, text))
    return actor === '外部 Codex' ? externalPreview(preview) : preview
  },
  chatImport: async ({ projectId, path }, actor) => {
    if (path || actor === '外部 Codex') {
      const preview = await chats.importTextFile(projectId, localPath(path))
      return actor === '外部 Codex' ? externalPreview(preview) : preview
    }
    const picked = await dialog.showOpenDialog({ title: '导入聊天文本', properties: ['openFile'], filters: [{ name: '聊天文本', extensions: ['txt', 'log', 'md'] }] })
    return picked.canceled ? null : chats.importTextFile(projectId, picked.filePaths[0])
  },
  chatEdit: async ({ projectId, messageId, ...change }, actor) => {
    const preview = await chats.saveEdit(projectId, chats.edit(projectId, change, messageId))
    return actor === '外部 Codex' ? externalPreview(preview) : preview
  },
  chatAttach: async ({ projectId, messageId, path }, actor) => {
    if (path || actor === '外部 Codex') {
      const preview = await chats.attach(projectId, messageId, localPath(path))
      return actor === '外部 Codex' ? externalPreview(preview) : preview
    }
    const picked = await dialog.showOpenDialog({ title: '补充这一条消息的文件', properties: ['openFile'] })
    return picked.canceled ? null : chats.attach(projectId, messageId, picked.filePaths[0])
  },
  chatImage: async ({ projectId, messageId, image }, actor) => {
    const preview = await chats.pasteImage(projectId, messageId, image)
    return actor === '外部 Codex' ? externalPreview(preview) : preview
  },
  chatVoiceStatus: () => chats.media.status(),
  chatVoiceConvert: async ({ projectId, messageId }, actor) => {
    const preview = await chats.voiceConvert(projectId, messageId)
    return actor === '外部 Codex' ? externalPreview(preview) : preview
  },
  chatVoiceEnable: () => chats.media.enable(),
  chatCaptureStart: ({ projectId, messageId }) => chats.captureStart(projectId, messageId),
  chatCaptureEnd: ({ projectId, use }) => chats.captureEnd(projectId, use),
  chatCheck: async ({ projectId, ids }, actor) => {
    const check = await chats.check(projectId, ids)
    return actor === '外部 Codex' ? { token: check.token, usable: check.usable, images: check.images, issues: check.issues, gaps: check.gaps } : check
  },
  chatSubmit: async ({ projectId, token, allowPartial, acceptedGaps, instructions, target }, actor) => {
    idleChatProject(projectId)
    const batch = chats.take(projectId, token, allowPartial, acceptedGaps)
    const selected = target ? store.draft(projectId, target) : undefined
    const retained = await chats.submitRetained(projectId, { instructions, actor, prompt: store.prompt(projectId),
      target: selected && { id: selected.id, revision: selected.revision } }, batch)
    if (retained) return retained
    return jobs.submitChat(projectId, instructions, target, batch, actor)
  },
  chatResetReview: ({ projectId, runId }) => {
    const run = store.run(projectId, runId)
    if (!run.privateChat || run.state !== 'reviewing') throw new AppError('STALE', '该聊天批次已结束。')
    store.finish(projectId, runId, 'failed', '')
  },
  confirm: ({ projectId, runId }) => jobs.confirm(projectId, runId),
  cancel: async ({ projectId, runId }) => {
    if (await chats.pause(projectId, runId)) return
    await jobs.cancel(projectId, runId)
    if (store.run(projectId, runId).privateChat) await chats.clear(projectId)
  },
  review: ({ projectId, runId }) => store.review(projectId, runId),
  completeReview: async ({ projectId, runId, accept }) => {
    jobs.completeReview(projectId, runId, accept)
    if (store.run(projectId, runId).privateChat) await chats.clear(projectId)
  },
  export: ({ projectId, docId, format, choosePath, path }, actor) => exportDraft(projectId, docId, format, choosePath, actor, path),
  exportProject: async ({ projectId, format, directory }, actor) => {
    const workspace = store.workspace(projectId)
    let destination: string
    if (directory) destination = localPath(directory)
    else if (actor === '外部 Codex') destination = join(workspace.project.root, 'outputs')
    else {
      const picked = await dialog.showOpenDialog({ title: '选择整项目导出目录', properties: ['openDirectory', 'createDirectory'] })
      if (picked.canceled || !picked.filePaths[0]) return null
      destination = picked.filePaths[0]
    }
    mkdirSync(destination, { recursive: true })
    const results: { title: string; destination?: string; error?: string }[] = []
    for (const draft of workspace.documents) {
      const label = usableName(draft.title)
      let name = join(destination, label + '.' + format)
      for (let index = 2; existsSync(name); index++) name = join(destination, `${label} (${index}).${format}`)
      try { await writeExport(workspace, draft, format, name); results.push({ title: draft.title, destination: name }) }
      catch (error) { results.push({ title: draft.title, error: (error as Error).message }) }
    }
    return results
  },
  showMain: () => showMain(),
  showTarget: target => showMain(target),
  showTodos: () => showTodos(),
  settings: () => store.settings(),
  setSettings: async patch => {
    const previous = store.settings()
    if (patch.codexPath && previous.codexPath !== patch.codexPath) {
      if (jobs.busy || chats.busy) throw new AppError('BUSY', '请等正在进行的整理结束后再切换 Codex。')
      codex.close()
      codex = new Codex(patch.codexPath)
      jobs = new Jobs(store, () => new Codex(store.settings().codexPath), skill, isDirty)
    }
    const next = store.setSettings(patch)
    broadcast({ projectId: '', areas: ['todos'] })
    return next
  },
  agentStatus: () => codex.status(),
  connectionStatus: () => bridge.running,
  registerMcp: async () => {
    if (!bridge.running) await bridge.start()
    const codexPath = store.settings().codexPath
    const file = join(root, 'desktop', 'mcp-server.mjs')
    const current = await executable(codexPath, ['mcp', 'get', 'xunyan', '--json'])
    if (current.code === 0) {
      if (current.out.includes('mcp-server.mjs') && current.out.replace(/\\\\/g, '\\').includes(file)) return '已登记。请在新的 Codex 会话核对工具发现。'
      throw new AppError('EXISTS', '已有名为 xunyan 的 MCP 配置，请先检查原配置。')
    }
    const result = await executable(codexPath, ['mcp', 'add', 'xunyan', '--', 'node', file, bridge.discovery])
    if (result.code !== 0) throw new AppError('AGENT', 'Codex 未能登记 MCP，请检查现有配置和权限。')
    return '已登记。请在新的 Codex 会话核对工具发现。'
  },
  quit: () => {
    if (jobs.busy || chats.busy || dirty.size) throw new AppError('BUSY', '请先完成正在进行的任务和未保存编辑。')
    setImmediate(() => { void quit() })
    return { quitting: true }
  },
  editing: ({ projectId, docId, active }, _actor, windowId) => {
    if (active) dirty.set(windowId, { projectId, docId })
    else dirty.delete(windowId)
  },
}

async function invoke(raw: string, args: unknown, actor: Actor, windowId = 0): Promise<Reply<unknown>> {
  try {
    if (!Object.hasOwn(schemas, raw)) throw new AppError('NOT_FOUND', '该操作不存在。')
    const name = raw as Command
    const input = schemas[name].parse(args)
    const handler = handlers[name] as (input: unknown, actor: Actor, id: number) => unknown
    return { ok: true, value: await handler(input, actor, windowId) ?? null }
  } catch (error) {
    const code = error instanceof AppError ? error.code : 'ERROR'
    const message = error instanceof Error ? error.message : '操作失败。'
    return { ok: false, error: { code, message } }
  }
}

if (!app.requestSingleInstanceLock()) { quitApproved = true; app.quit() }
else {
  app.on('second-instance', (_event, args) => { if (!args.includes('--mcp-background')) showMain() })
  app.on('before-quit', event => {
    if (!quitApproved) { event.preventDefault(); void quit() }
    else for (const tray of trays) tray.destroy()
  })
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null)
    store = new Store(home)
    codex = new Codex(store.settings().codexPath)
    jobs = new Jobs(store, () => new Codex(store.settings().codexPath), skill, isDirty)
    chats = new ChatImports(home, root, {
      exists: projectId => store.projects().some(project => project.id === projectId),
      receipt: (projectId, runId) => store.chatRunReceipt(projectId, runId),
      quota: async () => {
        const probe = new Codex(store.settings().codexPath)
        try { return await probe.chatQuota() } finally { probe.close() }
      },
      organize: (projectId, scope, options, journal, save, batches, gaps, signal) => {
        let target: Draft | undefined
        if (options.target) {
          try {
            const current = store.draft(projectId, options.target.id)
            if (current.revision === options.target.revision && !isDirty(projectId, [current.id])) target = current
          } catch (error) { if (!(error instanceof AppError) || error.code !== 'NOT_FOUND') throw error }
          if (!target) gaps.push('指定成稿已变化，本批另存为新稿。')
        }
        const source = `${scope.platform === 'qq' ? 'QQ' : '微信'} ${scope.start} 至 ${scope.end}`
        return jobs.organizeChat(projectId, options.instructions, target, batches, gaps, source, signal, options.actor,
          { journal, save, prompt: options.prompt })
      },
    })
    await chats.initialize()
    store.on('changed', (change: Update) => {
      broadcast(change)
      if (!change.areas.includes('run')) return
      const run = store.workspace(change.projectId).run
      if (run?.privateChat && run.state === 'done' && run.detail === '聊天整理结束，没有生成可确认的成稿。') {
        void chats.clear(change.projectId).catch(() => {})
      }
    })
    bridge = new Bridge(home, (command, args) => invoke(command, args, '外部 Codex'))
    await bridge.start().catch(error => console.error(error.message))
    ipcMain.handle('xunyan:call', (event, command: string, args: unknown) => {
      if (event.senderFrame !== event.sender.mainFrame || ![mainWindow?.webContents.id, todoWindow?.webContents.id].includes(event.sender.id)) {
        return { ok: false, error: { code: 'FORBIDDEN', message: '窗口未授权。' } }
      }
      return invoke(command, args, '你', event.sender.id)
    })
    setupTrays()
    stopReminders = startReminders(store, target => showTodos(target), Notification, powerMonitor)
    if (!process.argv.includes('--mcp-background')) showMain()
    const wakeChats = () => { void chats.wake().catch(error => console.error(error instanceof AppError ? error.code : 'Chat resume failed')) }
    chatWake = setInterval(wakeChats, 30_000)
    wakeChats()
  }).catch(error => {
    dialog.showErrorBox('寻雁未能启动', error.message)
    quitApproved = true
    app.quit()
  })
}
