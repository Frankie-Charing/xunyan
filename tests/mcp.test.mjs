import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { Bridge } from '../dist-main/main/bridge.js'
import { schemas } from '../dist-main/main/commands.js'

test('the authenticated MCP bridge lists and dispatches every user operation by default', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xunyan-mcp-'))
  const requests = []
  const bridge = new Bridge(home, async (command, args) => {
    requests.push({ command, args })
    return { ok: true, value: null }
  })
  try {
    await bridge.start()
    const { port, token } = JSON.parse(await readFile(bridge.discovery, 'utf8'))
    const rpc = (command, args = {}, auth = token) => fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
      body: JSON.stringify({ command, args }),
    }).then(reply => reply.json())
    assert.equal((await rpc('tools', {}, 'invalid')).error, '本机连接未授权。')
    const tools = await rpc('tools')
    assert.ok(ListToolsResultSchema.safeParse({ tools }).success)
    assert.deepEqual(tools.map(tool => tool.name).sort(), Object.keys(schemas).filter(name => name !== 'editing').sort())
    assert.equal(tools.find(tool => tool.name === 'chatAutoStart').annotations.openWorldHint, true)
    const scan = tools.find(tool => tool.name === 'chatScan')
    assert.equal(scan.annotations.openWorldHint, false)
    assert.equal(Object.hasOwn(scan.inputSchema.properties, 'media'), false)
    assert.equal(tools.find(tool => tool.name === 'chatScanResume').annotations.openWorldHint, false)
    const projectId = 'd277f432-23bf-4e6d-9a82-aa76e69d752a'
    const messageId = '11d91499-0727-4368-babb-a875a829bd76'
    assert.ok(schemas.chatRetry.safeParse({ projectId, date: '2026-12-25' }).success)
    assert.ok(schemas.chatRetry.safeParse({ projectId, messageId }).success)
    assert.equal(schemas.chatRetry.safeParse({ projectId, messageId, date: '2026-12-25' }).success, false)
    assert.equal(tools.find(tool => tool.name === 'chatPreview').annotations.readOnlyHint, true)
    assert.equal(tools.find(tool => tool.name === 'removeMaterial').annotations.destructiveHint, true)
    const args = { projectId: 'test' }
    assert.equal((await rpc('chatPreview', args)).ok, true)
    assert.equal((await rpc('chatClear', args)).ok, true)
    assert.deepEqual(requests, [{ command: 'chatPreview', args }, { command: 'chatClear', args }])
  } finally {
    await bridge.stop()
    await rm(home, { recursive: true, force: true })
  }
})
