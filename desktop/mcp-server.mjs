import { readFile } from 'node:fs/promises'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const discovery = process.argv[2]
if (!discovery) throw new Error('寻雁连接地址缺失。请在应用中重新连接。')

async function rpc(command, args) {
  let connection
  try { connection = JSON.parse(await readFile(discovery, 'utf8')) }
  catch { throw new Error('请打开寻雁并启用外部 Codex 连接。') }
  if (!Number.isInteger(connection.port) || !/^[0-9a-f]{64}$/.test(connection.token)) {
    throw new Error('寻雁连接信息无效。')
  }
  const response = await fetch('http://127.0.0.1:' + connection.port + '/rpc', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + connection.token, 'content-type': 'application/json' },
    body: JSON.stringify({ command, args }), signal: AbortSignal.timeout(30_000), redirect: 'error',
  })
  if (!response.ok) throw new Error('寻雁连接不可用，请在应用中检查状态。')
  return response.json()
}

const server = new Server({ name: 'xunyan', version: '0.1.0' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await rpc('tools', {}) }))
server.setRequestHandler(CallToolRequestSchema, async request => {
  try {
    const result = await rpc(request.params.name, request.params.arguments ?? {})
    return {
      isError: !result.ok,
      content: [{ type: 'text', text: JSON.stringify(result.ok ? (result.value ?? null) : result.error) }],
    }
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error.message }] }
  }
})
await server.connect(new StdioServerTransport())
