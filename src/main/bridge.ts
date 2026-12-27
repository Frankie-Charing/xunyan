import { createServer, type Server } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { rename, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { externalCommands, schemas, type Command } from './commands.js'
import type { Reply } from '../shared/types.js'

export class Bridge {
  readonly discovery: string
  private server?: Server
  private secret = ''
  get running() { return this.server?.listening === true }
  constructor(home: string, private dispatch: (command: string, args: unknown) => Promise<Reply<unknown>>) {
    this.discovery = join(home, 'mcp-connection.json')
  }

  async start() {
    if (this.server) return
    this.secret = randomBytes(32).toString('hex')
    const server = this.server = createServer(async (request, response) => {
      const reply = (code: number, body: unknown) => {
        response.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        response.end(JSON.stringify(body))
      }
      const sent = Buffer.from(request.headers.authorization ?? '')
      const expected = Buffer.from('Bearer ' + this.secret)
      if (request.socket.remoteAddress !== '127.0.0.1' || request.headers.origin ||
          sent.length !== expected.length || !timingSafeEqual(sent, expected)) {
        reply(403, { error: '本机连接未授权。' }); return
      }
      if (request.method !== 'POST' || request.url !== '/rpc') { reply(404, {}); return }
      try {
        let bytes = 0
        const chunks: Buffer[] = []
        for await (const chunk of request) {
          bytes += chunk.length
          if (bytes > 9_000_000) { reply(413, { error: '请求过大。' }); return }
          chunks.push(chunk)
        }
        const { command, args } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (command === 'tools') {
          reply(200, Object.entries(externalCommands).map(([name, description]) => ({
            name, description, inputSchema: toSchema(name as Command),
            annotations: {
              readOnlyHint: ['projects', 'workspace', 'readDraft', 'todos', 'review', 'settings', 'connectionStatus',
                'draftImage', 'chatPreview', 'chatAutoStatus', 'chatImageRead', 'chatVoiceStatus'].includes(name),
              destructiveHint: ['cancel', 'chatClear', 'chatResetReview', 'completeReview', 'editMaterial', 'projectPrompt',
                'updateDraft', 'removeMaterial', 'setSettings', 'quit'].includes(name),
              openWorldHint: ['materialPreview', 'checkBatch', 'submit', 'submitChecked', 'confirm', 'agentStatus', 'chatVoiceEnable',
                'chatAutoStart', 'chatAutoResume', 'chatRetry', 'chatVoiceConvert', 'chatSubmit'].includes(name),
            },
          })))
        } else if (typeof command === 'string' && Object.hasOwn(externalCommands, command)) {
          reply(200, await this.dispatch(command, args))
        } else reply(404, { error: '未知操作。' })
      } catch { reply(400, { error: '不能解析本机请求。' }) }
    })
    server.requestTimeout = 40_000
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const address = server.address() as { port: number }
      const pending = this.discovery + '.' + randomBytes(8).toString('hex') + '.tmp'
      try {
        await writeFile(pending, JSON.stringify({ port: address.port, token: this.secret }), { mode: 0o600, flag: 'wx' })
        await rename(pending, this.discovery)
      } finally { await rm(pending, { force: true }).catch(() => {}) }
    } catch (error) {
      this.server = undefined
      server.close()
      throw error
    }
  }

  async stop() {
    const server = this.server
    this.server = undefined
    this.secret = ''
    if (server) {
      server.closeAllConnections()
      server.close()
    }
    await rm(this.discovery, { force: true }).catch(() => {})
  }
}

import { toJSONSchema } from 'zod'
function toSchema(command: Command) { return toJSONSchema(schemas[command]) }
