import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { zstdDecompressSync } from 'node:zlib'
import { WebSocket, WebSocketServer } from 'ws'
import { createCodexLive } from '../gateway/codex-live.mjs'
import { findQueueExecutable } from '../gateway/notice-bridge.mjs'
import { openGateway } from '../gateway/index.mjs'
import { attach } from '../scripts/mcp-client.mjs'
import { isolatedProfile } from './host-fixture.mjs'
const fixedPrompt = 'Kude 本机收信提醒。请只查收本轮明确授权的消息。'

test('Codex 原会话只用当前线程编号，拒绝模糊参数、远端地址及无效宿主进程', async () => {
  const id = randomUUID()
  for (const CODEX_THREAD_ID of ['', 'current', undefined, id + ' --resume']) {
    assert.throws(() => createCodexLive({ CODEX_THREAD_ID, CODEX_SESSION_ID: id }), /原会话/)
  }
  for (const TANDEM_CODEX_APP_SERVER of [
    'ws://localhost:8080',
    'ws://127.0.0.1:70000',
    'ws://127.0.0.1:8080/path',
    'ws://user@127.0.0.1:8080',
    'ws://127.0.0.1:8080@localhost:9090',
    'wss://example.org',
  ])
    assert.throws(() => createCodexLive({ CODEX_THREAD_ID: id, TANDEM_CODEX_APP_SERVER }), /本机/)
  const a = createCodexLive({ CODEX_THREAD_ID: id.toUpperCase(), CODEX_MCP_PARENT_PID: '-1' })
  assert.equal(a.hint, id.slice(-8))
  assert.equal(a.fingerprintSource, id)
  assert.equal(a.canObserve, false)
  assert.equal(a.canQueue, false)
  assert.equal(await a.probe(), false)
  await assert.rejects(a.send(fixedPrompt), /核对/)
  await assert.rejects(a.send(''), /无效/)
  await assert.rejects(a.send('bad\0input'), /无效/)
  await assert.rejects(a.send('未经授权的外部输入'), /无效/)
  await assert.rejects(a.send(fixedPrompt + '\n继续行动'), /无效/)
})

test('只查询用户指定的运行实例，逐页匹配已加载线程。无匹配时拒绝派发', async (t) => {
  const { env, cleanup } = isolatedProfile(t)
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  t.after(() => {
    for (const ws of server.clients) ws.terminate()
    server.close()
    cleanup()
  })
  await once(server, 'listening')
  const thread = randomUUID()
  const fakeBin = join(env.HOME, process.platform === 'win32' ? 'codex.exe' : 'codex')
  writeFileSync(fakeBin, '')
  const host = createCodexLive({
    CODEX_THREAD_ID: thread,
    CODEX_APP_RUNTIME_CLI_PATH: fakeBin,
    CODEX_MCP_PARENT_PID: String(process.pid),
    PATH: env.HOME,
    TANDEM_CODEX_APP_SERVER: 'ws://127.0.0.1:' + server.address().port,
  })
  let loaded = true
  let requests = 0
  server.on('connection', (ws) => {
    ws.on('message', (bytes) => {
      assert.ok(!bytes.toString().includes(thread))
      const { id, method, params } = JSON.parse(bytes)
      if (method === 'initialized') return
      if (method === 'initialize') return ws.send(JSON.stringify({ id, result: {} }))
      assert.equal(method, 'thread/loaded/list')
      requests++
      const result = params.cursor
        ? { data: loaded ? [thread] : [], nextCursor: null }
        : { data: [randomUUID()], nextCursor: 'next' }
      ws.send(JSON.stringify({ id, result }))
    })
  })
  assert.equal(host.canObserve, true)
  assert.equal(host.canQueue, false)
  assert.equal(await host.probe(), true)
  loaded = false
  await assert.rejects(host.send(fixedPrompt), /核对/)
  assert.equal(requests, 4)
  for (const single of [
    { CODEX_MCP_PARENT_PID: String(process.pid) },
    { CODEX_APP_RUNTIME_CLI_PATH: fakeBin },
  ]) {
    const incomplete = createCodexLive({ CODEX_THREAD_ID: thread, PATH: env.HOME, ...single })
    assert.equal(incomplete.canObserve, false)
    assert.equal(incomplete.canQueue, false)
    await assert.rejects(incomplete.send(fixedPrompt), /核对/)
  }
})

test(
  '真实 Codex 十轮后在原线程接入、查收和回信，无预装 MCP。确认卸载后拒绝提醒',
  {
    skip: process.env.TANDEM_CODEX_TEST !== '1' && 'Set TANDEM_CODEX_TEST=1 with Codex CLI installed',
    timeout: 55000,
  },
  async (t) => {
    const { env, cwd, root, cleanup } = isolatedProfile(t)
    const gateway = await openGateway({ dir: join(root, 'gateway'), demo: false })
    const closers = []
    const plan = new Map()
    let approvedCommand
    const requests = []
    const firstMarker = 'first-turn-' + randomUUID()
    const provider = createServer(async (req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/responses')) return res.writeHead(404).end()
      const chunks = []
      for await (const c of req) chunks.push(c)
      const bytes = Buffer.concat(chunks)
      const raw = req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(bytes) : bytes
      const n = requests.push(JSON.parse(raw))
      const next = plan.get(n)
      const cmd = typeof next === 'function' ? next(requests.at(-1).input) : next
      approvedCommand = cmd
      const item = cmd
        ? {
            type: 'function_call',
            id: 'fc_verify_' + n,
            name: 'exec_command',
            call_id: 'call_verify_' + n,
            arguments: JSON.stringify({ cmd }),
            status: 'completed',
          }
        : {
            type: 'message',
            id: 'msg_' + n,
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'ok-' + n, annotations: [] }],
          }
      const response = { id: 'resp_' + n, object: 'response' }
      const events = [
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        { type: 'response.output_item.done', output_index: 0, item },
        {
          type: 'response.completed',
          response: {
            ...response,
            status: 'completed',
            output: [item],
            usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
          },
        },
      ]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''))
    })
    let app,
      ws,
      stderr = ''
    t.after(async () => {
      ws?.terminate()
      if (app?.pid && app.exitCode == null && !app.signalCode) {
        const closed = once(app, 'exit')
        app.kill()
        await closed
      }
      provider.closeAllConnections()
      provider.close()
      for (const close of closers) await close()
      await gateway.close()
      cleanup()
    })
    provider.listen(0, '127.0.0.1')
    await once(provider, 'listening')
    writeFileSync(
      join(env.CODEX_HOME, 'config.toml'),
      `model = "gpt-5.4"
model_provider = "fixture"
thread_unload_delay_secs = 1
approval_policy = "on-request"
sandbox_mode = "read-only"
check_for_update_on_startup = false
web_search = "disabled"
[analytics]
enabled = false
[feedback]
enabled = false
[model_providers.fixture]
name = "Offline fixture"
base_url = "http://127.0.0.1:${provider.address().port}/v1"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
[projects.${JSON.stringify(cwd)}]
trust_level = "trusted"
`,
    )
    const listener = createServer().listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const address = 'ws://127.0.0.1:' + listener.address().port
    await new Promise((resolve) => listener.close(resolve))
    app = spawn('codex', ['app-server', '--listen', address], {
      env,
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    app.stderr.on('data', (data) => {
      stderr = (stderr + data).slice(-600)
    })
    for (let n = 0; n < 100; n++) {
      ws = new WebSocket(address)
      if (
        await once(ws, 'open').then(
          () => true,
          () => false,
        )
      )
        break
      if (app.exitCode != null) break
      await delay(50)
    }
    assert.equal(ws.readyState, WebSocket.OPEN, stderr)
    const turns = []
    let counter = 0
    const pending = new Map()
    const rpc = (method, params) =>
      new Promise((resolve, reject) => {
        const id = ++counter
        pending.set(id, { resolve, reject })
        ws.send(JSON.stringify({ id, method, params }))
      })
    ws.on('message', (bytes) => {
      const { id, method, params, result, error } = JSON.parse(bytes)
      if (method === 'item/commandExecution/requestApproval') {
        // Only permit the exact test-profile command our simulated host
        // requested. Never forward approvals to a real user's profile.
        const wrapped = params.command.match(/^"[A-Z]:\\[^"\r\n]+\\(?:pwsh|powershell)\.exe" -Command (.+)$/i)
        const ok =
          approvedCommand &&
          (params.command === approvedCommand ||
            wrapped?.[1] === JSON.stringify(approvedCommand) ||
            wrapped?.[1] === "'" + approvedCommand.replaceAll("'", "'\\''") + "'")
        approvedCommand = undefined
        ws.send(JSON.stringify({ id, result: { decision: ok ? 'accept' : 'decline' } }))
        return
      }
      if (method === 'turn/completed') turns.push(params)
      if (!pending.has(id) || method) return
      if (error) pending.get(id).reject(Error(error.message))
      else pending.get(id).resolve(result)
      pending.delete(id)
    })
    const waitFor = async (n) => {
      for (let i = 0; i < 800 && turns.length < n; i++) await delay(20)
      assert.equal(turns.length, n, stderr)
      assert.equal(turns[n - 1].turn.status, 'completed', turns[n - 1].turn.error?.message)
    }
    await rpc('initialize', { clientInfo: { name: 'kude_fixture', version: '1' } })
    ws.send(JSON.stringify({ method: 'initialized', params: {} }))
    const { thread } = await rpc('thread/start', {
      cwd,
      modelProvider: 'fixture',
      model: 'gpt-5.4',
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
    })
    for (let i = 1; i <= 10; i++) {
      await rpc('turn/start', {
        threadId: thread.id,
        input: [{ type: 'text', text: i === 1 ? firstMarker : 'task-' + i }],
      })
      await waitFor(i)
    }
    assert.equal(requests.length, 10)
    const { id: projectId } = await gateway.action('createProject', {
      name: 'Current session',
      owner: 'Local',
    })
    const act = (op, data = {}) => gateway.action(op, { projectId, ...data })
    const spaceId = (await act('state')).spaces[0].id
    const { id } = await act('addAgent', { name: 'Backend', host: 'Codex', spaceIds: [spaceId] })
    const { id: other } = await act('addAgent', { name: 'Frontend', host: 'Other', spaceIds: [spaceId] })
    const otherClient = await attach(gateway, projectId, other, closers)
    const { code, prompt } = await act('createPairing', { id })
    const joinCommand = prompt.split('\n').at(-1)
    assert.ok(joinCommand.endsWith(' join'))
    const prefix = joinCommand.slice(0, -5)
    const output = (i) =>
      requests.at(-1).input.find((x) => x.type === 'function_call_output' && x.call_id === 'call_verify_' + i)
        ?.output
    plan.set(11, joinCommand)
    await rpc('turn/start', { threadId: thread.id, input: [{ type: 'text', text: prompt }] })
    await waitFor(11)
    const hint = thread.id.slice(-8)
    assert.ok(output(11)?.includes(hint), output(11))
    await act('approvePairing', { id, code, hint })
    const question = 'Which unit? ' + randomUUID()
    const { id: asked } = await otherClient.call('ask', { to: id, spaceId, body: question })
    const body = 'cents-' + randomUUID()
    plan.set(13, prefix + ' check_inbox')
    plan.set(14, (input) => {
      // The simulated model may reply only with the ID it was given in this
      // thread's real shell output and while its original history is present.
      const mail =
        input.find((item) => item.call_id === 'call_verify_13' && item.type === 'function_call_output')
          ?.output || ''
      if (!mail.includes(question) || !mail.includes(asked) || !JSON.stringify(input).includes(firstMarker))
        return
      return prefix + ' reply --id ' + asked + ' --body ' + body
    })
    await rpc('turn/start', {
      threadId: thread.id,
      input: [{ type: 'text', text: 'Check the Kude inbox and answer the one pending unit question.' }],
    })
    await waitFor(12)
    assert.ok(output(13)?.includes(question), output(13))
    assert.ok(output(13)?.includes(asked))
    assert.equal(requests.length, 15)
    const received = await otherClient.call('check_inbox')
    assert.equal(received.length, 1)
    assert.equal(received[0].parentId, asked)
    assert.equal(received[0].body, body)
    assert.equal(received[0].from, id)
    assert.ok(!JSON.stringify(received).includes(firstMarker))
    assert.ok(requests.every((r) => !JSON.stringify(r.tools).includes('kude')))
    const bridgeProfile = isolatedProfile(t)
    t.after(bridgeProfile.cleanup)
    const context = { ...bridgeProfile.env, CODEX_THREAD_ID: thread.id, TANDEM_CODEX_APP_SERVER: address }
    const host = createCodexLive(context)
    assert.ok(host.canObserve)
    assert.ok(await host.probe(), 'expected already loaded thread')
    assert.equal(requests.length, 15)
    await host.send(fixedPrompt)
    await waitFor(13)
    assert.equal(requests.length, 16)
    const lastInput = JSON.stringify(requests.at(-1).input)
    assert.ok(lastInput.includes(firstMarker), 'first input was not preserved')
    assert.ok(requests.at(-1).input.some((i) => i.content?.some?.((c) => c.text === fixedPrompt)))
    const executable = findQueueExecutable(env.PATH ?? env.Path)
    assert.ok(executable)
    // Supply only the process and path fields that the Windows desktop adds
    // to shell commands. Both the PID and profile belong to this test.
    const local = createCodexLive({
      ...env,
      CODEX_THREAD_ID: thread.id,
      CODEX_APP_RUNTIME_CLI_PATH: executable,
      CODEX_MCP_PARENT_PID: String(app.pid),
    })
    assert.ok(!local.canObserve)
    assert.ok(local.canQueue)
    assert.ok(await local.probe())
    const localPrompt = fixedPrompt + '请勿重复查收。'
    await local.send(localPrompt)
    await waitFor(14)
    assert.equal(requests.length, 17)
    assert.ok(requests.at(-1).input.some((i) => i.content?.some?.((c) => c.text === localPrompt)))
    assert.ok(turns.every((turn) => turn.threadId === thread.id))
    assert.equal(new Set(turns.map((turn) => turn.turn.id)).size, 14)
    await rpc('thread/unsubscribe', { threadId: thread.id })
    for (let n = 0; n < 50 && (await host.probe()); n++) await delay(100)
    assert.ok(!(await rpc('thread/loaded/list', {})).data.includes(thread.id))
    await assert.rejects(host.send(fixedPrompt), /核对/)
    assert.equal(requests.length, 17)
  },
)
