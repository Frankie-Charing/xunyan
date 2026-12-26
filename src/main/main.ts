import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, powerMonitor, Tray } from 'electron'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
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
import type { Actor, Draft, Reply, Settings, Target, Update, Workspace } from '../shared/types.js'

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

async function exportDraft(projectId: string, docId: string, format: 'md' | 'docx' | 'pdf', choosePath: boolean) {
  const draft = store.draft(projectId, docId)
  const outputs = join(store.project(projectId).root, 'outputs')
  mkdirSync(outputs, { recursive: true })
  let destination = join(outputs, usableName(draft.title) + '.' + format)
  if (choosePath || existsSync(destination)) {
    const result = await dialog.showSaveDialog({ title: '导出成稿', defaultPath: destination, filters: [{ name: format.toUpperCase(), extensions: [format] }] })
    if (result.canceled || !result.filePath) return null
    destination = result.filePath
  }
  if (extname(destination).toLowerCase() !== '.' + format) throw new AppError('INPUT', '文件扩展名与导出格式不符。')
  await writeExport(store.workspace(projectId), draft, format, destination)
  return destination
}

const handlers: Handlers = {
  projects: () => store.projects(),
  workspace: ({ projectId }, actor) => store.workspace(projectId, actor === '你'),
  createProject: (input, actor) => store.createProject(input.name, input.mode, actor),
  createProjectAt: async (input, actor) => {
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
  addFiles: async ({ projectId }, actor) => {
    const result = await dialog.showOpenDialog({ title: '添加项目材料', properties: ['openFile', 'multiSelections'] })
    return addPaths(projectId, actor, result.filePaths)
  },
  addDropped: ({ projectId, paths }, actor) => addPaths(projectId, actor, paths),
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
  chatPreview: ({ projectId }) => chats.preview(projectId),
  chatClear: ({ projectId }) => chats.clear(projectId),
  chatFind: ({ projectId }) => chats.find(projectId),
  chatRead: ({ projectId, fromCandidate }) => chats.read(projectId, fromCandidate),
  chatAutoStart: ({ projectId, scope, fromCandidate, instructions, target }) => {
    const workspace = store.workspace(projectId)
    if (workspace.run && ['waiting', 'planning', 'running', 'reviewing', 'cancelling'].includes(workspace.run.state)) {
      throw new AppError('BUSY', '请先完成当前整理。')
    }
    const selected = target ? store.draft(projectId, target) : undefined
    const owner = jobs
    const description = `${scope.platform === 'qq' ? 'QQ' : '微信'} ${scope.start} 至 ${scope.end}`
    return chats.autoStart(projectId, scope, fromCandidate, (batches, gaps, signal) =>
      owner.organizeChat(projectId, instructions, selected, batches, gaps, description, signal))
  },
  chatAutoStatus: ({ projectId }) => chats.autoStatus(projectId),
  chatAutoResume: ({ projectId }) => chats.resume(projectId),
  chatImageRead: ({ projectId, messageId }) => chats.image(projectId, messageId),
  chatPaste: ({ projectId, text }) => chats.paste(projectId, text),
  chatImport: async ({ projectId }) => {
    const picked = await dialog.showOpenDialog({ title: '导入聊天文本', properties: ['openFile'], filters: [{ name: '聊天文本', extensions: ['txt', 'log', 'md'] }] })
    return picked.canceled ? null : chats.importTextFile(projectId, picked.filePaths[0])
  },
  chatEdit: ({ projectId, messageId, ...change }) => chats.edit(projectId, change, messageId),
  chatAttach: async ({ projectId, messageId }) => {
    const picked = await dialog.showOpenDialog({ title: '补充这一条消息的文件', properties: ['openFile'] })
    return picked.canceled ? null : chats.attach(projectId, messageId, picked.filePaths[0])
  },
  chatImage: ({ projectId, messageId, image }) => chats.pasteImage(projectId, messageId, image),
  chatVoiceStatus: () => chats.media.status(),
  chatVoiceEnable: () => chats.media.enable(),
  chatCaptureStart: ({ projectId, messageId }) => chats.captureStart(projectId, messageId),
  chatCaptureEnd: ({ projectId, use }) => chats.captureEnd(projectId, use),
  chatCheck: ({ projectId, ids }) => chats.check(projectId, ids),
  chatSubmit: ({ projectId, token, allowPartial, instructions, target }) => {
    const batch = chats.take(projectId, token, allowPartial)
    return jobs.submitChat(projectId, instructions, target, batch)
  },
  chatResetReview: ({ projectId, runId }) => {
    const run = store.run(projectId, runId)
    if (!run.privateChat || run.state !== 'reviewing') throw new AppError('STALE', '该聊天批次已结束。')
    store.finish(projectId, runId, 'failed', '')
  },
  confirm: ({ projectId, runId }) => jobs.confirm(projectId, runId),
  cancel: async ({ projectId, runId }) => {
    await jobs.cancel(projectId, runId)
    if (store.run(projectId, runId).privateChat) await chats.clear(projectId)
  },
  review: ({ projectId, runId }) => store.review(projectId, runId),
  completeReview: async ({ projectId, runId, accept }) => {
    jobs.completeReview(projectId, runId, accept)
    if (store.run(projectId, runId).privateChat) await chats.clear(projectId)
  },
  export: ({ projectId, docId, format, choosePath }) => exportDraft(projectId, docId, format, choosePath),
  exportProject: async ({ projectId, format }) => {
    const workspace = store.workspace(projectId)
    const picked = await dialog.showOpenDialog({ title: '选择整项目导出目录', properties: ['openDirectory', 'createDirectory'] })
    if (picked.canceled) return null
    const results: { title: string; destination?: string; error?: string }[] = []
    for (const draft of workspace.documents) {
      const label = usableName(draft.title)
      let name = join(picked.filePaths[0], label + '.' + format)
      for (let index = 2; existsSync(name); index++) name = join(picked.filePaths[0], `${label} (${index}).${format}`)
      try { await writeExport(workspace, draft, format, name); results.push({ title: draft.title, destination: name }) }
      catch (error) { results.push({ title: draft.title, error: (error as Error).message }) }
    }
    return results
  },
  showTarget: target => showMain(target),
  showTodos: () => showTodos(),
  settings: () => store.settings(),
  setSettings: async patch => {
    const previous = store.settings()
    if (patch.codexPath && previous.codexPath !== patch.codexPath) {
      if (jobs.busy) throw new AppError('BUSY', '请等正在进行的整理结束后再切换 Codex。')
      codex.close()
      codex = new Codex(patch.codexPath)
      jobs = new Jobs(store, () => new Codex(store.settings().codexPath), skill, isDirty)
    }
    if (patch.external === true) await bridge.start()
    if (patch.external === false) await bridge.stop()
    const next = store.setSettings(patch as Partial<Settings>)
    broadcast({ projectId: '', areas: ['todos'] })
    return next
  },
  agentStatus: () => codex.status(),
  connectionStatus: () => bridge.running,
  registerMcp: async () => {
    if (!store.settings().external) throw new AppError('INPUT', '请先启用外部 Codex 连接。')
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
  app.on('second-instance', () => showMain())
  app.on('before-quit', event => {
    if (!quitApproved) { event.preventDefault(); void quit() }
    else for (const tray of trays) tray.destroy()
  })
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null)
    chats = new ChatImports(home, root)
    await chats.initialize()
    store = new Store(home)
    store.on('changed', (change: Update) => {
      broadcast(change)
      if (!change.areas.includes('run')) return
      const run = store.workspace(change.projectId).run
      if (run?.privateChat && run.state === 'done' && run.detail === '聊天整理结束，没有生成可确认的成稿。') {
        void chats.clear(change.projectId).catch(() => {})
      }
    })
    codex = new Codex(store.settings().codexPath)
    jobs = new Jobs(store, () => new Codex(store.settings().codexPath), skill, isDirty)
    bridge = new Bridge(home, (command, args) => invoke(command, args, '外部 Codex'))
    if (store.settings().external) await bridge.start().catch(error => console.error(error.message))
    else await bridge.stop()
    ipcMain.handle('xunyan:call', (event, command: string, args: unknown) => {
      if (event.senderFrame !== event.sender.mainFrame || ![mainWindow?.webContents.id, todoWindow?.webContents.id].includes(event.sender.id)) {
        return { ok: false, error: { code: 'FORBIDDEN', message: '窗口未授权。' } }
      }
      return invoke(command, args, '你', event.sender.id)
    })
    setupTrays()
    stopReminders = startReminders(store, target => showTodos(target), Notification, powerMonitor)
    showMain()
  }).catch(error => {
    dialog.showErrorBox('寻雁未能启动', error.message)
    quitApproved = true
    app.quit()
  })
}
