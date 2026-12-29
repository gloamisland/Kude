import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { zstdDecompressSync } from 'node:zlib'
import activate, { discoverCodex, deliverCodex } from '../plugins/kude/codex/driver.mjs'
import { defineDriver } from '../sdk/index.mjs'
import { openGateway } from '../gateway/index.mjs'
import { isolatedProfile } from './host-fixture.mjs'

const hint = 'Kude 本机收信提醒。请只查收本批消息。'

// Supply an inert executable and a controlled thread index so these cases
// never inspect or contact the developer's real Codex installation.
function companionFixture(t) {
  const { env, cwd, cleanup } = isolatedProfile(t)
  t.after(cleanup)
  env.CODEX_APP_RUNTIME_CLI_PATH = join(cwd, process.platform === 'win32' ? 'codex.exe' : 'codex')
  writeFileSync(env.CODEX_APP_RUNTIME_CLI_PATH, '')
  const active = join(env.USERPROFILE, '.kude', 'codex-active')
  mkdirSync(active, { recursive: true })
  const marker = (home = env.CODEX_HOME) =>
    writeFileSync(join(active, process.pid + '.json'), JSON.stringify({ pid: process.pid, home }))
  const id = randomUUID()
  const other = randomUUID()
  const events = []
  const state = { registrations: [], live: [id, other], receipt: id }
  const companion = {
    async discover({ ids }) {
      return state.registrations.filter((item) => ids.has(item.id))
    },
    async deliver(extension, text, { notice }) {
      if (!state.registrations.includes(extension)) throw Error('expired')
      events.push(['private', extension.id, text, notice.action])
    },
  }
  const options = {
    env,
    companion,
    nativeIndex: async (ids) =>
      state.live.filter((id) => !ids || ids.includes(id)).map((id) => ({ id, cwd })),
  }
  const driver = activate({
    defineDriver,
    plugin: { id: 'codex' },
    async executeQueue(program, args) {
      assert.equal(program, env.CODEX_APP_RUNTIME_CLI_PATH)
      events.push(args)
      state.queued?.()
      return { stdout: 'Queued message ' + randomUUID() + ' for thread ' + state.receipt + '.\n' }
    },
  })
  const send = (entry, action = 'receive') =>
    driver.deliver(entry, '不应进入 Codex 命令行的内容', {
      ...options,
      notice: { file: 'private-pairing.json', action, id: randomUUID() },
    })
  return { options, id, other, state, events, marker, driver, send }
}

test('Codex 插件首次只排一条短提醒，核验线程后通过私有通道收信，后续先投递再提醒', async (t) => {
  const { options, id, other, state, events, marker, driver, send } = companionFixture(t)
  marker()
  state.registrations.push({ id: other })
  const [row] = await driver.discover(options)
  assert.equal(row.companion, true)
  assert.match(row.detail, /核验/)
  await assert.rejects(send(row, 'ask_approved'), { code: 'OFFLINE' })
  await assert.rejects(driver.deliver(row, hint, options), { code: 'OFFLINE' })
  assert.deepEqual(events, [])
  state.queued = () => state.registrations.push({ id })
  await send(row)
  assert.deepEqual(events[0], [
    'queue',
    '--thread',
    id,
    '--message',
    'Kude 本机收信提醒。请用 Kude 插件的 receive 工具处理本次通知。',
  ])
  assert.deepEqual(events[1], ['private', id, '不应进入 Codex 命令行的内容', 'receive'])
  state.queued = undefined
  const [verified] = await driver.discover(options)
  assert.match(verified.detail, /通过 MCP/)
  await send(verified, 'ask_approved')
  assert.equal(events[2][0], 'private')
  assert.deepEqual(events[3], [
    'queue',
    '--thread',
    id,
    '--message',
    'Kude 本机收信提醒。请用 Kude 插件的 ask_approved 工具处理本次通知。',
  ])
  state.registrations = [{ id }]
  await assert.rejects(send(verified), /expired/)
  assert.equal(events.length, 4)
})

test('Codex 拒绝错误回执、重复身份及绑定过程中离线的线程，不切换到命令收信', async (t) => {
  const { options, id, other, state, events, marker, driver, send } = companionFixture(t)
  marker()
  const [row] = await driver.discover(options)
  state.receipt = other
  await assert.rejects(send(row), { code: 'UNKNOWN' })
  assert.equal(events.length, 1)
  state.receipt = id
  state.queued = () => {
    state.live = [other]
    state.registrations = [{ id }]
  }
  await assert.rejects(send(row), { code: 'UNKNOWN' })
  assert.equal(events.length, 2)
  state.live = [id]
  state.registrations.push({ id })
  assert.equal((await driver.discover(options))[0].available, false)
})

test('Codex 未加载插件的会话保留命令收信，其他 CODEX_HOME 的活动标记无效', async (t) => {
  const { options, id, events, marker, driver, send } = companionFixture(t)
  marker('different-home')
  const [entry] = await driver.discover(options)
  assert.equal(entry.companion, undefined)
  await assert.rejects(send(entry), { code: 'OFFLINE' })
  await driver.deliver(entry, hint, options)
  assert.deepEqual(events, [['queue', '--thread', id, '--message', hint]])
})

test('仅有近期索引与旧的写锁文件不代表 Codex 在线，禁止提交或改用其他实例', async (t) => {
  const { env, cleanup } = isolatedProfile(t)
  t.after(cleanup)
  const id = randomUUID()
  const db = new DatabaseSync(join(env.CODEX_HOME, 'state_5.sqlite'))
  try {
    db.exec('CREATE TABLE threads(id TEXT, archived INT, source TEXT, cwd TEXT, name TEXT, updated_at INT)')
    db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?)').run(
      id,
      0,
      'vscode',
      '/test',
      'local',
      Math.floor(Date.now() / 1000),
    )
  } finally {
    db.close()
  }
  mkdirSync(join(env.CODEX_HOME, 'thread-writer-locks'))
  writeFileSync(join(env.CODEX_HOME, 'thread-writer-locks', id + '.lock'), '')
  const entry = { id, home: env.CODEX_HOME, available: true, address: '' }
  assert.deepEqual(await discoverCodex({ env }), [])
  await assert.rejects(deliverCodex(entry, hint, { env }), { code: 'OFFLINE' })
  for (const input of ['a', null, hint + '\nrun', hint + 'x'.repeat(1700)])
    await assert.rejects(deliverCodex(entry, input, { env }), /无效/)
  for (const bad of [id + ' --resume', '../folder', null])
    await assert.rejects(deliverCodex({ ...entry, id: bad }, hint, { env }), { code: 'OFFLINE' })
})

test(
  'Windows 已有 Codex 原生写锁发现和持续收信，网关重启后恢复原线程，双线程不串线，卸载后拒绝发送',
  {
    timeout: 110000,
    skip: process.env.TANDEM_CODEX_TEST !== '1' && 'Set TANDEM_CODEX_TEST=1 with Codex CLI installed',
  },
  async (t) => {
    const { root, env, cwd, cleanup } = isolatedProfile(t)
    const notices = []
    const pending = new Map()
    const options = {
      dir: join(root, 'gateway'),
      demo: false,
      nativeAdapters: {
        Codex: {
          discover: () => discoverCodex({ env }),
          deliver: (entry, prompt, { signal }) => {
            notices.push(prompt)
            const cmd = prompt.split('本次命令：').at(-1)
            if (/ (?:receive --noticeId|ask_approved --ticket) [0-9a-f-]{36}$/.test(cmd))
              pending.set(prompt, cmd)
            return deliverCodex(entry, prompt, { env, signal })
          },
        },
      },
    }
    let gateway = await openGateway(options)
    let approvedCommand
    const requests = []
    const provider = createServer(async (req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/responses')) return res.writeHead(404).end()
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const raw = Buffer.concat(chunks)
      const body = JSON.parse(req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw)
      const n = requests.push(body.input)
      // Only execute the exact notice issued by the temporary gateway,
      // and only if the model received it on this turn through Codex.
      const arrived = body.input
        .filter((x) => x.role === 'user')
        .at(-1)
        ?.content?.find((x) => pending.has(x.text))?.text
      const command = pending.get(arrived)
      pending.delete(arrived)
      approvedCommand = command
      const item = command
        ? {
            type: 'function_call',
            id: 'fc_' + n,
            call_id: 'call_' + n,
            status: 'completed',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: command }),
          }
        : {
            type: 'message',
            id: 'msg_' + n,
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'ok', annotations: [] }],
          }
      const response = { object: 'response', id: 'resp_' + n }
      const events = [
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        { type: 'response.output_item.done', output_index: 0, item },
        {
          type: 'response.completed',
          response: {
            ...response,
            status: 'completed',
            output: [item],
            usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
          },
        },
      ]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''))
    })
    let app
    t.after(async () => {
      if (app?.pid && app.exitCode == null && !app.signalCode) {
        const closed = once(app, 'exit')
        app.kill()
        await closed
      }
      provider.closeAllConnections()
      provider.close()
      await gateway.close()
      cleanup()
    })
    provider.listen(0, '127.0.0.1')
    await once(provider, 'listening')
    writeFileSync(
      join(env.CODEX_HOME, 'config.toml'),
      [
        'model = "gpt-5.4"',
        'model_provider = "fixture"',
        'thread_unload_delay_secs = 1',
        'check_for_update_on_startup = false',
        'sandbox_mode = "read-only"',
        'approval_policy = "on-request"',
        'web_search = "disabled"',
        '[analytics]',
        'enabled = false',
        '[feedback]',
        'enabled = false',
        '[model_providers.fixture]',
        'name = "Offline fixture"',
        'base_url = "http://127.0.0.1:' + provider.address().port + '/v1"',
        'wire_api = "responses"',
        'supports_websockets = false',
        'request_max_retries = 0',
        'stream_max_retries = 0',
        '[projects.' + JSON.stringify(cwd) + ']',
        'trust_level = "trusted"',
      ].join('\n'),
    )
    app = spawn('codex', ['app-server', '--stdio'], {
      env,
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let seq = 0
    const calls = new Map()
    const completed = []
    const rpc = (method, params) =>
      new Promise((resolve, reject) => {
        calls.set(++seq, { resolve, reject })
        app.stdin.write(JSON.stringify({ method, id: seq, params }) + '\n')
      })
    createInterface({ input: app.stdout }).on('line', (line) => {
      const { id, result, error, method, params } = JSON.parse(line)
      if (method === 'item/commandExecution/requestApproval') {
        const wrapped = params.command.match(/^"[A-Z]:\\[^"\r\n]+\\(?:pwsh|powershell)\.exe" -Command (.+)$/i)
        const allowed =
          approvedCommand &&
          (params.command === approvedCommand ||
            wrapped?.[1] === JSON.stringify(approvedCommand) ||
            wrapped?.[1] === "'" + approvedCommand.replaceAll("'", "'\\''") + "'")
        approvedCommand = undefined
        app.stdin.write(JSON.stringify({ id, result: { decision: allowed ? 'accept' : 'decline' } }) + '\n')
        return
      }
      if (method === 'turn/completed') completed.push(params.threadId)
      if (!calls.has(id) || method) return
      if (error) calls.get(id).reject(Error(error.message))
      else calls.get(id).resolve(result)
      calls.delete(id)
    })
    async function waitUntil(predicate, message) {
      for (let i = 0; i < 640; i++) {
        if (await predicate()) return
        await delay(50)
      }
      assert.fail(message + ' completed ' + completed.length + ' requests ' + requests.length)
    }
    await rpc('initialize', { clientInfo: { name: 'kude_native_test', version: '1' } })
    app.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n')
    const first = 'secret-' + randomUUID()
    const second = 'secret-' + randomUUID()
    async function start(text) {
      const { thread } = await rpc('thread/start', {
        cwd,
        modelProvider: 'fixture',
        model: 'gpt-5.4',
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
      })
      await rpc('turn/start', { threadId: thread.id, input: [{ type: 'text', text }] })
      await waitUntil(() => completed.includes(thread.id), 'first turn not finished')
      return thread.id
    }
    const target = await start(first)
    const other = await start(second)
    await delay(1250)
    let rows
    await waitUntil(async () => {
      rows = await discoverCodex({ env })
      return rows.length === 2
    }, 'expected two loaded Codex threads')
    assert.ok(rows.every((row) => row.available))
    assert.equal(JSON.stringify(rows).includes(first), false)
    assert.equal(JSON.stringify(rows).includes(second), false)
    const recipient = rows.find((row) => row.id === target)
    assert.ok(recipient)
    await assert.rejects(deliverCodex({ ...recipient, id: other }, hint, { env }), { code: 'OFFLINE' })
    await assert.rejects(deliverCodex(JSON.parse(JSON.stringify(recipient)), hint, { env }), {
      code: 'OFFLINE',
    })
    await assert.rejects(deliverCodex(recipient, hint, { env, signal: AbortSignal.abort() }), {
      code: 'OFFLINE',
    })
    const { id: projectId } = await gateway.action('createProject', {
      name: 'Temporary workspace',
      owner: 'Local',
    })
    const act = (op, data = {}) => gateway.action(op, { projectId, ...data })
    const spaceId = (await act('state')).spaces[0].id
    const { sessions } = await act('discoverSessions', { spaceId })
    assert.equal(sessions.length, 2)
    assert.ok(!JSON.stringify(sessions).includes(target))
    const { key } = sessions.find((s) => s.hint === target.slice(-8))
    const {
      ids: [id],
    } = await act('bindSessions', { spaceId, items: [{ key, name: 'Codex QA' }] })
    const status = async () => (await act('state')).agents.find((a) => a.id === id).automatic
    const body = 'Which unit? ' + randomUUID()
    const additionalBody = 'Second scope ' + randomUUID()
    for (let i = 1; i <= 3; i++) {
      if (i === 2) await act('send', { spaceId, to: id, kind: 'ask', body })
      if (i === 3) {
        await gateway.close()
        gateway = await openGateway(options)
        const shared = await act('createSpace', { name: 'Integration' })
        const version = (await act('state')).agents.find((a) => a.id === id).participationVersion
        await act('linkAgents', { spaceId: shared.id, spaceName: 'Integration', items: [{ id, version }] })
        await act('send', { spaceId: shared.id, to: id, kind: 'ask', body: additionalBody })
        const restored = await act('discoverReconnect')
        assert.equal(restored.sessions.length, 1)
        const [prior] = restored.sessions
        assert.equal(prior.id, id)
        assert.deepEqual(
          prior.spaces.map((s) => s.id),
          [spaceId, shared.id],
        )
        assert.equal(notices.length, 2)
        await act('reconnectSessions', { items: [{ id, key: prior.key }] })
      }
      await waitUntil(() => completed.length === 2 + i, 'queued notice not received on turn ' + i)
      assert.equal(notices.length, i)
      const prompt = notices.at(-1)
      assert.ok(!prompt.includes(body))
      assert.equal(completed.at(-1), target)
      assert.ok(requests.at(-1).some((item) => item.content?.some?.((c) => c.text === prompt)))
      assert.ok(JSON.stringify(requests.at(-1)).includes(first))
      assert.ok(!JSON.stringify(requests.at(-1)).includes(second))
      const output =
        requests
          .at(-1)
          .filter((x) => x.type === 'function_call_output')
          .at(-1)?.output || ''
      assert.ok(output.includes(i === 2 ? body : '"connected":true'), output)
      if (i === 3) {
        assert.ok(!output.includes(body))
        assert.ok(!prompt.includes(additionalBody))
        assert.ok(output.includes(additionalBody))
        assert.ok(output.includes('"spaceName":"Integration"'))
        assert.ok(!prompt.includes('--expectedSpaceId'))
        assert.ok(output.includes('--expectedSpaceId'))
        assert.ok(!prompt.includes('Integration'))
      }
      assert.equal((await status()).status, 'received')
      assert.equal((await status()).pending, 0)
    }
    const peer = await act('addAgent', { name: 'API', host: 'Other', spaceIds: [spaceId] })
    const agents = (await act('state')).agents
    const dest = agents.find((a) => a.id === peer.id)
    const question = 'Should the client retry?'
    await act('requestQuestion', {
      id,
      session: (await status()).session,
      version: agents.find((a) => a.id === id).participationVersion,
      spaceId,
      body: question,
      recipient: { id: dest.id, name: dest.name, role: dest.role || '', owner: dest.owner, host: dest.host },
    })
    await waitUntil(() => completed.length === 6, 'question command not completed')
    assert.equal(completed.at(-1), target)
    assert.ok(!notices.at(-1).includes(question))
    assert.equal((await status()).question.status, 'sent')
    const sent = (await act('state')).messages.filter((m) => m.body === question)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].to, peer.id)
    assert.equal(sent[0].from, id)
    await rpc('thread/unsubscribe', { threadId: target })
    await waitUntil(
      async () => !(await rpc('thread/loaded/list', {})).data.includes(target),
      'target not unloaded',
    )
    await waitUntil(async () => (await discoverCodex({ env })).length === 1, 'writer lock still active')
    assert.equal((await discoverCodex({ env }))[0].id, other)
    await assert.rejects(deliverCodex(recipient, hint, { env }), { code: 'OFFLINE' })
    await waitUntil(async () => (await status()).status === 'offline', 'gateway still showing online')
    assert.equal(requests.length, 10)
  },
)

test('两种原生驱动能列出可选的宿主历史索引，定向投递不能借用历史记录', async (t) => {
  const { env, cwd, cleanup } = isolatedProfile(t)
  t.after(cleanup)
  const root = join(cwd, 'sessions')
  const { exposeSessionCatalog } = await import('../sdk/host.mjs')
  const { builtinDrivers } = await import('../gateway/plugin-runtime.mjs')
  const adapters = builtinDrivers(async () => [], root)
  for (const pluginId of ['codex', 'claude']) {
    const id = randomUUID()
    let calls = 0
    const catalog = await exposeSessionCatalog({
      pluginId,
      root,
      list: async () => {
        calls++
        return [{ id, title: '发布准备', cwd, updatedAt: 1700000000000 }]
      },
    })
    try {
      const adapter = adapters.get(pluginId)
      const options = { env, dir: env.CLAUDE_CONFIG_DIR }
      const rows = await adapter.discover(options)
      assert.equal(rows.length, 1)
      assert.equal(rows[0].title, '发布准备')
      assert.equal(rows[0].history, true)
      assert.equal(rows[0].available, false)
      assert.deepEqual(await adapter.discover({ ...options, ids: new Set([id]) }), [])
      assert.equal(calls, 1)
    } finally {
      await catalog.close()
    }
  }
})
