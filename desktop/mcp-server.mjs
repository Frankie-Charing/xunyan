import { readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const discovery = process.argv[2]
if (!discovery) throw new Error('寻雁连接地址缺失。请在应用中重新连接。')

const slow = new Set(['chatFind', 'chatRead', 'chatClear', 'chatCheck', 'chatAttach', 'chatVoiceEnable', 'chatCaptureEnd',
  'chatPause', 'chatRetry', 'chatVoiceConvert',
  'materialPreview', 'checkBatch', 'confirm', 'export', 'exportProject'])
let starting

async function readConnection() {
  let connection
  try { connection = JSON.parse(await readFile(discovery, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return; throw error }
  if (!Number.isInteger(connection.port) || connection.port < 1 || connection.port > 65535 || !/^[0-9a-f]{64}$/.test(connection.token)) {
    throw new Error('寻雁连接信息无效。')
  }
  return connection
}

async function startApp(stale) {
  const home = process.env.XUNYAN_TEST_HOME ?? (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Xunyan'))
  if (process.platform !== 'win32' || !home || resolve(discovery).toLowerCase() !== resolve(home, 'mcp-connection.json').toLowerCase()) {
    throw new Error('寻雁尚未运行，请检查该 MCP 配置对应的安装。')
  }
  const exe = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '寻雁.exe')
  const app = spawn(exe, ['--mcp-background'], { detached: true, stdio: 'ignore', windowsHide: true })
  await new Promise((ready, reject) => {
    app.once('spawn', ready)
    app.once('error', reject)
  }).catch(() => { throw new Error('当前 MCP 配置没有指向可启动的寻雁安装。') })
  app.unref()
  for (let attempt = 0; attempt < 60; attempt++) {
    const connection = await readConnection()
    if (connection && connection.token !== stale) return connection
    await wait(250)
  }
  throw new Error('寻雁启动后没有就绪，请检查本机程序。')
}

async function connectionFor(stale) {
  const connection = await readConnection()
  if (connection && connection.token !== stale) return connection
  return starting ??= startApp(stale).finally(() => { starting = undefined })
}

async function rpc(command, args, signal) {
  const deadline = AbortSignal.timeout(slow.has(command) ? 180_000 : 30_000)
  const options = connection => ({
    method: 'POST',
    headers: { authorization: 'Bearer ' + connection.token, 'content-type': 'application/json' },
    body: JSON.stringify({ command, args }), signal: signal ? AbortSignal.any([signal, deadline]) : deadline, redirect: 'error',
  })
  const dispatch = connection => fetch('http://127.0.0.1:' + connection.port + '/rpc', options(connection))
  const active = await connectionFor()
  let response = await dispatch(active).catch(error => {
    if (error.cause?.code === 'ECONNREFUSED') return undefined
    throw error
  })
  // A refused connection or failed authorization cannot have dispatched the command.
  if (!response || response.status === 403) response = await dispatch(await connectionFor(active.token))
  if (!response.ok) throw new Error('寻雁连接不可用，请在应用中检查状态。')
  return response.json()
}

const server = new Server({ name: 'xunyan', version: '0.1.0' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await rpc('tools', {}) }))
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  try {
    const { name, arguments: args } = request.params
    const result = await rpc(name, args ?? {}, extra.signal)
    if (['chatImageRead', 'draftImage'].includes(name) && result.ok && typeof result.value === 'string') {
      const image = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z\d+/=]+)$/.exec(result.value)
      if (image) return { content: [{ type: 'image', mimeType: image[1], data: image[2] }] }
    }
    return {
      isError: !result.ok,
      content: [{ type: 'text', text: JSON.stringify(result.ok ? (result.value ?? null) : result.error) }],
    }
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error.message }] }
  }
})
await server.connect(new StdioServerTransport())
