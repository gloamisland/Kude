import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { openGateway } from '../gateway/index.mjs'
import { useDesktopBridge } from '../gateway/binding.mjs'
import { Changes } from '../gateway/changes.mjs'

// Bound every observation, including cleanup. A broken 20-second long poll must
// fail the test promptly instead of blocking other tests or leaving a process.
async function until(predicate, description) {
  const end = Date.now() + 4500
  while (!predicate()) {
    assert.ok(Date.now() < end, 'Timed out: ' + description)
    await sleep(10)
  }
}

const binary = process.env.KUDE_TEST_BRIDGE
if (binary) useDesktopBridge(binary)
function bridge(binding) {
  const { command, args } = JSON.parse(binding.config).mcpServers.kude
  if (binary) {
    assert.equal(resolve(command), resolve(binary))
    assert.equal(args[0], '--mcp-stdio')
  }
  const child = spawn(command || process.execPath, args, {
    windowsHide: true,
    timeout: 14000,
  })
  const frames = new Map()
  let ended = false,
    failed
  child.stderr.resume()
  child.stdin.on('error', (e) => {
    failed = e
  })
  child.once('error', (e) => {
    failed = e
  })
  child.once('close', () => {
    ended = true
  })
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    try {
      const frame = JSON.parse(line)
      assert.equal(frame.jsonrpc, '2.0')
      assert.ok(!frames.has(frame.id), 'Duplicate reply for ' + frame.id)
      frames.set(frame.id, frame)
    } catch (e) {
      failed = e
    }
  })
  const send = (id, method, params) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  async function response(id) {
    await until(() => failed || ended || frames.has(id), 'MCP response ' + id)
    if (failed) throw failed
    assert.ok(frames.has(id), 'Bridge exited before response ' + id)
    return frames.get(id)
  }
  const call = (id, name, args = {}) => send(id, 'tools/call', { name, arguments: args })
  return {
    frames,
    send,
    response,
    call,
    async initialize(denied) {
      send('init', 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      })
      const frame = await response('init')
      if (denied) return assert.match(frame.error?.message || '', denied)
      assert.equal(frame.result?.protocolVersion, '2025-06-18')
      assert.equal(
        frame.result.serverInfo.version,
        JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version,
      )
      assert.ok(frame.result.capabilities.tools)
      send(undefined, 'notifications/initialized', {})
    },
    async value(id) {
      const frame = await response(id)
      assert.ok(!frame.error, frame.error?.message)
      const value = frame.result.content[0].text
      assert.ok(!frame.result.isError, value)
      return JSON.parse(value)
    },
    async close() {
      if (!ended) child.stdin.end()
      const deadline = Date.now() + 1500
      while (!ended && Date.now() < deadline) await sleep(10)
      if (!ended) child.kill()
      await until(() => ended, 'MCP bridge to exit')
    },
  }
}

test('桥接仅在同一网关上重试一次登记，不重放工具或跟随已替换的实例', { timeout: 12000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-attach-'))
  const endpoint = join(dir, 'endpoint.json'),
    grant = join(dir, 'grant.json')
  const args = [fileURLToPath(new URL('../gateway/bridge.mjs', import.meta.url)), grant]
  const frames = []
  let mode = 'recover'
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const frame = JSON.parse(Buffer.concat(chunks))
    frames.push(frame)
    if (mode === 'replace') publish('replacement')
    if (mode === 'reject') {
      res.writeHead(403)
      return res.end(JSON.stringify({ error: '拒绝登记' }))
    }
    if (mode !== 'recover' || frames.length === 1 || frame.action === 'call') return res.destroy()
    res.end(JSON.stringify({ tools: [] }))
  })
  const publish = (instance) =>
    writeFileSync(endpoint, JSON.stringify({ port: server.address().port, instance, pid: process.pid }))
  const clients = []
  t.after(async () => {
    await Promise.all(clients.map((c) => c.close()))
    await new Promise((done) => server.close(done))
    rmSync(dir, { recursive: true, force: true })
  })
  await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done))
  writeFileSync(grant, JSON.stringify({ endpoint, projectId: 'test', agentId: 'self', key: 'temporary' }))
  const connect = async (denied) => {
    publish('initial')
    frames.length = 0
    const c = bridge({
      config: JSON.stringify({
        mcpServers: { kude: binary ? { command: binary, args: ['--mcp-stdio', grant] } : { args } },
      }),
    })
    clients.push(c)
    await c.initialize(denied)
    return c
  }
  const first = await connect()
  assert.equal(frames.length, 2)
  assert.deepEqual(frames[0], frames[1])
  first.call('ask', 'ask', { body: 'Only once' })
  assert.equal((await first.response('ask')).result.isError, true)
  assert.equal(frames.filter((f) => f.action === 'call').length, 1)
  await first.close()
  mode = 'fail'
  await connect(/连接中断/)
  assert.equal(frames.length, 2)
  mode = 'reject'
  await connect(/拒绝登记/)
  assert.equal(frames.length, 1)
  mode = 'replace'
  await connect(/已变化/)
  assert.equal(frames.length, 1)
})

async function fixture(t) {
  const tmp = realpathSync.native(tmpdir())
  const dir = realpathSync.native(mkdtempSync(join(tmp, 'workspace-stdio-')))
  let g = await openGateway({ dir, demo: false })
  const clients = []
  t.after(async () => {
    try {
      await Promise.all(clients.map((c) => c.close()))
    } finally {
      await g.close()
      assert.equal(dirname(realpathSync.native(dir)), tmp)
      assert.ok(dir.startsWith(join(tmp, 'workspace-stdio-')))
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const { id: projectId } = await g.action('createProject', { name: '隔离测试', owner: '测试员' })
  const act = (op, data = {}) => g.action(op, { projectId, ...data })
  const privateSpace = (await act('state')).spaces[0].id
  const { id: sharedSpace } = await act('createSpace', { name: '共享' })
  const add = async (name) => (await act('addAgent', { name, host: 'Other', spaceIds: [privateSpace] })).id
  const connect = async (id, denied) => {
    const client = bridge(await act('binding', { id }))
    clients.push(client)
    await client.initialize(denied)
    return client
  }
  // A transparent spy on the actual gateway wait operation establishes when
  // a waiter is live, and verifies cancellation reaches the HTTP request.
  const wait = t.mock.method(Changes.prototype, 'wait')
  const signals = () => wait.mock.calls.map((c) => c.arguments[2]).filter(Boolean)
  const restart = async () => {
    const port = Number(new URL(g.origin).port)
    await g.close()
    g = await openGateway({ dir, demo: false, port })
  }
  return { act, add, connect, privateSpace, sharedSpace, signals, restart }
}

test('现有 MCP 桥在同端口网关重启后立即恢复，避免重放提问和抢占已有会话', { timeout: 18000 }, async (t) => {
  const { act, add, connect, restart, privateSpace, signals } = await fixture(t)
  const id = await add('原会话')
  const other = await add('收件人')
  const a = await connect(id)
  a.call(1, 'check_inbox', { waitSeconds: 20 })
  await until(() => signals().length > 0, 'wait before gateway shutdown')
  await restart()
  assert.ok((await a.response(1)).result.isError)
  a.call(2, 'ask', { to: other, spaceId: privateSpace, body: '重启后的第一条消息' })
  const first = await a.value(2)
  assert.deepEqual(
    (await act('state')).messages.map((m) => m.id),
    [first.id],
  )
  await restart()
  const replacement = await connect(id)
  a.call(3, 'ask', { to: other, spaceId: privateSpace, body: '不能覆盖新会话' })
  assert.ok((await a.response(3)).result.isError)
  assert.deepEqual(
    (await act('state')).messages.map((m) => m.id),
    [first.id],
  )
  replacement.call(4, 'project_context')
  assert.equal((await replacement.value(4)).self, id)
})

test(
  'stdio 等待不阻塞 ping，可取消独立请求，实际到信只返回给仍在等待的调用',
  { timeout: 18000 },
  async (t) => {
    const { act, add, connect, privateSpace, sharedSpace, signals } = await fixture(t)
    const id = await add('收信人')
    const a = await connect(id)
    a.send('tools', 'tools/list')
    const tools = (await a.response('tools')).result.tools
    assert.equal(tools.find((t) => t.name === 'project_guide').annotations.readOnlyHint, true)
    const schema = tools.find((tool) => tool.name === 'check_inbox').inputSchema.properties.waitSeconds
    assert.equal(schema.maximum, 20)
    for (const request of [1, 2, 3, 4])
      a.call(request, 'check_inbox', { waitSeconds: 20, spaceId: privateSpace })
    await until(() => signals().length === 4, 'four simultaneous idle waits')
    a.send('alive', 'ping', {})
    assert.deepEqual((await a.response('alive')).result, {})
    a.call(5, 'check_inbox', { waitSeconds: 20 })
    assert.equal((await a.response(5)).error.code, -32000)
    for (const requestId of [1, 2])
      a.send(undefined, 'notifications/cancelled', { requestId, reason: 'user stopped waiting' })
    await until(
      () => signals().filter((s) => s.aborted).length === 2,
      'only cancelled HTTP requests to abort',
    )
    a.send('again', 'ping', {})
    assert.deepEqual((await a.response('again')).result, {})
    const message = await act('send', { kind: 'ask', body: '第一条', spaceId: privateSpace, to: id })
    assert.deepEqual(
      (await a.value(3)).map((m) => m.id),
      [message.id],
    )
    assert.deepEqual(
      (await a.value(4)).map((m) => m.id),
      [message.id],
    )
    await assert.rejects(act('send', { kind: 'ask', body: '其他空间', spaceId: sharedSpace, to: id }))
    a.call(8, 'check_inbox', { waitSeconds: 20, spaceId: privateSpace, after: message.id })
    const another = await act('send', { kind: 'ask', body: '第二条', spaceId: privateSpace, to: id })
    assert.deepEqual(
      (await a.value(8)).map((m) => m.id),
      [another.id],
    )
    a.call(6, 'check_inbox', { waitSeconds: 21 })
    assert.equal((await a.response(6)).result.isError, true)
    a.call(7, 'check_inbox', { after: another.id, waitSeconds: 1 })
    assert.deepEqual(await a.value(7), [])
    assert.ok(!a.frames.has(1) && !a.frames.has(2) && !a.frames.has(undefined))
  },
)

test(
  '离线收件按最新空间权限过滤，另一身份、重复会话和已轮换凭据均无法读信',
  { timeout: 18000 },
  async (t) => {
    const { act, add, connect, privateSpace, sharedSpace, signals } = await fixture(t)
    const id = await add('原收件人')
    const other = await add('并发身份')
    const secret = await act('send', {
      to: id,
      spaceId: privateSpace,
      kind: 'ask',
      body: 'PRIVATE_OFFLINE_MESSAGE',
    })
    await assert.rejects(act('setAgent', { id, spaceIds: [sharedSpace] }))
    const isolated = await add('独立会话')
    const [a, b] = await Promise.all([connect(isolated), connect(other)])
    await connect(isolated, /占用/)
    for (const client of [a, b]) {
      client.call(1, 'check_inbox', { includeRead: true })
      assert.deepEqual(await client.value(1), [])
      client.call(2, 'check_inbox', { spaceId: privateSpace, includeRead: true })
      assert.deepEqual(await client.value(2), [])
      client.call(3, 'acknowledge', { id: secret.id })
      assert.equal((await client.response(3)).result.isError, true)
      client.call(4, 'project_context')
      assert.equal((await client.value(4)).pending, 0)
    }
    a.call('idle', 'check_inbox', { spaceId: privateSpace, waitSeconds: 20 })
    await until(() => signals().length > 0, 'wait before role change')
    await act('setAgent', { id: isolated, role: '退出空间', spaceIds: [] })
    assert.equal((await a.response('idle')).result.isError, true)
    await act('setAgent', { id: isolated, spaceIds: [privateSpace] })
    const previous = signals().length
    a.call('rotate', 'check_inbox', { spaceId: privateSpace, waitSeconds: 20 })
    await until(() => signals().length > previous, 'wait before grant rotation')
    await act('setAgent', { id: isolated, rotate: true })
    assert.equal((await a.response('rotate')).result.isError, true)
    a.call('old', 'check_inbox', { includeRead: true })
    assert.equal((await a.response('old')).result.isError, true)
    const fresh = await connect(id)
    fresh.call('fresh', 'check_inbox')
    assert.deepEqual(
      (await fresh.value('fresh')).map((m) => m.id),
      [secret.id],
    )
    assert.ok(!JSON.stringify([...a.frames.values(), ...b.frames.values()]).includes(secret.body))
  },
)
