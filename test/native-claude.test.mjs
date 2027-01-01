import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer as http } from 'node:http'
import { createServer as ipc } from 'node:net'
import { delimiter, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { discoverClaude, deliverClaude } from '../plugins/kude/claude/driver.mjs'
import { openGateway } from '../gateway/index.mjs'
import { isolatedProfile } from './host-fixture.mjs'
import { attach } from '../scripts/mcp-client.mjs'

const win = process.platform === 'win32'
const notice = 'Kude 本机收信提醒。请仅查收已授权的新消息。'
const offline = { code: 'OFFLINE' }

async function fixture(t) {
  const { cwd, env, cleanup } = isolatedProfile(t)
  const dir = env.CLAUDE_CONFIG_DIR
  const folder = join(dir, 'sessions')
  const sockets = join(cwd, 'cc-socks')
  mkdirSync(folder, { mode: 0o700 })
  mkdirSync(sockets, { mode: 0o700 })
  const path = win
    ? '\\\\.\\pipe\\LOCAL\\cc-msg-' + randomUUID().replaceAll('-', '')
    : join(sockets, process.pid + '.sock')
  const payloads = []
  const server = ipc((connection) => {
    let contents = ''
    connection.setEncoding('utf8')
    connection.on('error', () => {})
    connection.on('data', (chunk) => (contents += chunk))
    connection.on('end', () => {
      if (contents) payloads.push(contents)
    })
  })
  server.listen(path)
  await once(server, 'listening')
  const close = async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve))
  }
  t.after(async () => {
    await close()
    cleanup()
  })
  const procStart = '134427701858703975'
  const pidDomain = randomUUID()
  const record = {
    pid: process.pid,
    sessionId: randomUUID(),
    cwd,
    name: '测试\u202e后端\n会话',
    procStart,
    pidDomain,
    updatedAt: Date.now(),
    peerProtocol: 1,
    messagingSocketPath: path,
  }
  const key = { peerToken: randomUUID(), pidDomain, procStartFt: procStart }
  const save = (file, obj) => writeFileSync(join(folder, file), JSON.stringify(obj), { mode: 0o600 })
  const register = (extra = {}) => save(process.pid + '.json', { ...record, ...extra })
  const filename = process.pid + '.' + 'a'.repeat(64) + '.key'
  const authorize = (extra = {}) => save(filename, { ...key, ...extra })
  const revoke = () => unlinkSync(join(folder, filename))
  const discover = () => discoverClaude({ dir })
  register()
  authorize()
  return { env, cwd, dir, folder, record, key, payloads, register, authorize, revoke, discover, close, save }
}

test('仅报告原窗口正在等待权限，不传播等待内容或将普通等待当成权限请求', async (t) => {
  const f = await fixture(t)
  f.register({ status: 'waiting', waitingFor: 'permission prompt' })
  const [entry] = await f.discover()
  assert.equal(entry.awaitingPermission, true)
  assert.equal(entry.available, true)
  assert.ok(!JSON.stringify(entry).includes('permission prompt'))
  f.register({ status: 'waiting', waitingFor: 'PRIVATE_INPUT' })
  const [idle] = await f.discover()
  assert.ok(!idle.awaitingPermission)
  assert.ok(!JSON.stringify(idle).includes('PRIVATE_INPUT'))
})

test('Claude Code 发现仅读进程登记，不探读聊天或在探测时写入认证和消息', async (t) => {
  const f = await fixture(t)
  writeFileSync(join(f.folder, 'broken.json'), '{')
  f.save('2147483648.json', { ...f.record, pid: 2147483648, sessionId: randomUUID() })
  const rows = await f.discover()
  assert.equal(rows.length, 1)
  const [entry] = rows
  assert.equal(entry.id, f.record.sessionId)
  assert.equal(entry.title, '测试后端会话')
  assert.equal(entry.updatedAt, f.record.updatedAt)
  assert.equal(entry.cwd, f.record.cwd)
  assert.equal(entry.available, true)
  for (const privateValue of [f.dir, f.key.peerToken, f.record.pidDomain, f.record.messagingSocketPath])
    assert.equal(JSON.stringify(rows).includes(privateValue), false)
  await assert.rejects(deliverClaude(JSON.parse(JSON.stringify(entry)), notice), offline)
  await assert.rejects(deliverClaude(entry, '正文'), /无效/)
  const controller = new AbortController()
  const pending = deliverClaude(entry, notice, { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, offline)
  await assert.rejects(deliverClaude(entry, notice + '\n第二行'), /无效/)
  await f.close()
  assert.deepEqual(f.payloads, [])
})

test('发现时提前显示该进程无法使用的收信记录，旧选择也不能继续投递', async (t) => {
  const f = await fixture(t)
  const [selected] = await f.discover()
  for (let i = 0; i < 16; i++) {
    f.save(process.pid + '.' + String(i).padStart(8, '0') + '.key', {})
  }
  const [entry] = await f.discover()
  assert.equal(entry.available, false)
  assert.match(entry.detail, /授权记录过多/)
  await assert.rejects(deliverClaude(selected, notice), offline)
  assert.deepEqual(f.payloads, [])
})

test('Claude Code 仅投递给勾选的原会话，同一登记多次提醒并核对当前进程授权', async (t) => {
  const f = await fixture(t)
  const [entry] = await f.discover()
  await deliverClaude(entry, notice)
  f.register({ status: 'busy', name: '新名称' })
  assert.equal((await f.discover())[0].busy, true)
  const next = randomUUID()
  f.authorize({ peerToken: next })
  await deliverClaude(entry, notice + '2')
  await f.close()
  assert.equal(f.payloads.length, 2)
  for (const [i, bytes] of f.payloads.entries()) {
    const lines = bytes.trim().split('\n').map(JSON.parse)
    assert.deepEqual(lines, [
      { type: 'auth', token: i ? next : f.key.peerToken },
      { type: 'user', message: { role: 'user', content: i ? notice + '2' : notice } },
    ])
  }
  assert.equal((await f.discover())[0].available, false)
  await assert.rejects(deliverClaude(entry, notice), offline)
})

test('Claude Code 切换会话、PID 被复用、凭据冲突、协议改变和路径替换都停止发送', async (t) => {
  const f = await fixture(t)
  const [entry] = await f.discover()
  for (const change of [
    { sessionId: randomUUID() },
    { procStart: 'other' },
    { pidDomain: 'other' },
    { pid: 1 },
    { peerProtocol: 2 },
    { messagingSocketPath: '\\\\remote\\pipe\\LOCAL\\cc-msg-' + 'a'.repeat(32) },
    { messagingSocketPath: '' },
  ]) {
    f.register(change)
    await assert.rejects(deliverClaude(entry, notice), offline)
  }
  assert.equal((await f.discover())[0].available, false)
  f.register({ peerProtocol: 2 })
  assert.equal((await f.discover())[0].available, false)
  f.register()
  for (const change of [{ procStartFt: 'other' }, { pidDomain: 'other' }, { peerToken: '' }]) {
    f.authorize(change)
    await assert.rejects(deliverClaude(entry, notice), offline)
  }
  f.revoke()
  assert.equal((await f.discover())[0].available, false)
  await assert.rejects(deliverClaude(entry, notice), offline)
  f.authorize()
  f.save(process.pid + '.deadbeef.key', { ...f.key, peerToken: randomUUID() })
  await assert.rejects(deliverClaude(entry, notice), offline)
  await f.close()
  assert.deepEqual(f.payloads, [])
})

function executable() {
  if (!win) return 'claude'
  for (const dir of process.env.PATH.split(delimiter)) {
    for (const file of ['claude.exe', 'node_modules/@anthropic-ai/claude-code/bin/claude.exe']) {
      if (existsSync(join(dir, file))) return join(dir, file)
    }
  }
  throw Error('Claude Code CLI not found')
}

// Synthetic provider. The original CLI is idle between turns. The only
// source of new input after the first user turn is its own peer inbox.
function respond(res, model, seq, command) {
  const usage = { input_tokens: 8, output_tokens: 1 }
  const message = {
    id: 'msg_' + seq,
    type: 'message',
    role: 'assistant',
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage,
  }
  const content_block = command
    ? { type: 'tool_use', name: 'Bash', id: 'toolu_receive_' + seq, input: {} }
    : { type: 'text', text: '' }
  const delta = command
    ? { type: 'input_json_delta', partial_json: JSON.stringify({ command }) }
    : { type: 'text_delta', text: 'ok' }
  const events = [
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: command ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage,
    },
    { type: 'message_stop' },
  ]
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''))
}

// The integration test grants only the expected helper invocation, derived
// from the temporary profile, and only for a freshly issued local notice.
async function automaticInbox(root, discover) {
  const dir = join(root, 'gateway')
  const options = {
    dir,
    demo: false,
    nativeAdapters: { 'Claude Code': { discover, deliver: deliverClaude } },
  }
  let gateway = await openGateway(options)
  const { id: projectId } = await gateway.action('createProject', { name: 'Local QA', owner: 'Local' })
  const act = (op, data) => gateway.action(op, { projectId, ...data })
  const spaceId = (await act('state')).spaces[0].id
  const questions = ['PRIVATE_A_' + randomUUID(), 'PRIVATE_B_' + randomUUID(), 'PRIVATE_C_' + randomUUID()]
  const held = 'PRIVATE_OWNER_' + randomUUID()
  const delegated = 'OUTGOING_' + randomUUID()
  const seen = new Set()
  let id,
    issued,
    approvals = 0
  return {
    next(data, seq) {
      assert.ok(!data.includes(held), 'A question claimed by its owner must stay out of automatic delivery')
      if (seq === 1) return
      const stage = Math.floor((seq - 2) / 2)
      const commandNeeded = seq % 2 === 0
      assert.ok(stage < 5, 'Unexpected extra model turn')
      assert.equal(data.includes(delegated), seq === 11)
      // A question first appears in the tool result of its own batch.
      for (const [index, q] of questions.entries())
        assert.equal(data.split(q).length - 1, Number(stage > index + Number(commandNeeded)))
      if (seq === 3) assert.ok(data.includes('Claude QA') && data.includes('Local QA'))
      if (!commandNeeded) return
      const pairing = join(dir, 'pairings')
      const files = readdirSync(pairing)
      assert.equal(files.length, 1)
      assert.match(files[0], /^[\da-f-]{36}\.json$/)
      const quote = (s) => "'" + s.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'"
      const prefix = [process.execPath, resolve('gateway/session.mjs'), join(pairing, files[0])]
        .map(quote)
        .join(' ')
      const matches = [
        ...data.matchAll(
          stage === 4 ? / ask_approved --ticket ([a-f0-9-]{36})/g : / receive --noticeId ([a-f0-9-]{36})/g,
        ),
      ]
      const noticeId = matches.at(-1)?.[1]
      assert.ok(noticeId && !seen.has(noticeId), 'One new batch per prompt')
      seen.add(noticeId)
      issued = prefix + (stage === 4 ? ' ask_approved --ticket ' : ' receive --noticeId ') + noticeId
      assert.ok(data.includes('本次命令：' + issued), 'Expected literal local helper command')
      return issued
    },
    approve({ request, request_id }, send) {
      assert.equal(request.subtype, 'can_use_tool')
      assert.equal(request.tool_name, 'Bash')
      assert.ok(issued)
      assert.deepEqual(request.input, { command: issued })
      issued = undefined
      approvals++
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id,
          response: { behavior: 'allow', updatedInput: request.input },
        },
      })
    },
    async turn(turns, sessionId) {
      if (turns === 1) {
        const { sessions } = await act('discoverSessions', { spaceId })
        assert.equal(sessions.length, 1)
        const [{ key, hint, available }] = sessions
        assert.equal(hint, sessionId.slice(-8))
        assert.equal(available, true)
        const { ids } = await act('bindSessions', { spaceId, items: [{ key, name: 'Claude QA' }] })
        id = ids[0]
        return
      }
      const state = await act('state')
      const info = state.agents.find((a) => a.id === id).automatic
      assert.equal(info.status, 'received')
      assert.equal(info.pending, 0)
      assert.equal(approvals, turns - 1)
      if (turns < 4) {
        await act('send', { spaceId, to: id, kind: 'ask', body: questions[turns - 2] })
        return
      }
      if (turns === 4) {
        await gateway.close()
        gateway = await openGateway(options)
        const cleanup = []
        try {
          const peer = await act('addAgent', { name: 'Client QA', host: 'Other', spaceIds: [spaceId] })
          const sender = await attach(gateway, projectId, peer.id, cleanup)
          const task = await sender.call('ask', { spaceId, to: id, body: held })
          const preview = await act('previewRecovery', { id, spaceId })
          assert.equal(preview.items[0].canAccept, true)
          await act('acceptQuestion', { id: task.id })
          const progress = await sender.call('delivery_status', { id: task.id })
          assert.equal(progress.acceptedBy, state.project.humanId)
          assert.equal(progress.status, 'delivered')
        } finally {
          await Promise.all(cleanup.map((close) => close()))
        }
        const extra = await act('createSpace', { name: 'Integration' })
        const version = (await act('state')).agents.find((a) => a.id === id).participationVersion
        await act('linkAgents', { spaceId: extra.id, spaceName: 'Integration', items: [{ id, version }] })
        const pending = await act('send', { spaceId: extra.id, to: id, kind: 'ask', body: questions[2] })
        const preview = () => act('previewRecovery', { id, spaceId, spaceIds: [spaceId, extra.id] })
        const queued = await preview()
        assert.equal(queued.items[0].spaceId, extra.id)
        assert.deepEqual(
          queued.items.map((m) => m.id),
          [pending.id],
        )
        assert.equal(queued.items[0].body, questions[2])
        assert.deepEqual(await preview(), queued)
        const stopped = (await act('state')).agents.find((a) => a.id === id)
        assert.equal(stopped.recoveryPending, 1)
        assert.equal(stopped.connected, false)
        const { sessions } = await act('discoverReconnect')
        assert.equal(sessions.length, 1)
        assert.equal(sessions[0].id, id)
        assert.equal(seen.size, 3)
        await act('reconnectSessions', { items: [{ id, key: sessions[0].key }] })
        await assert.rejects(preview(), /会话或空间/)
        return
      }
      const peer = state.agents.find((a) => a.name === 'Client QA')
      if (turns === 6) {
        assert.equal(seen.size, 5)
        assert.equal(info.question.status, 'sent')
        const outgoing = state.messages.filter((m) => m.body === delegated)
        assert.equal(outgoing.length, 1)
        assert.equal(outgoing[0].from, id)
        assert.equal(outgoing[0].to, peer.id)
        await act('stopAutomatic', { id, session: info.session })
        return true
      }
      assert.equal(seen.size, 4)
      assert.equal(info.received, 1)
      const claimed = state.messages.find((m) => m.body === held)
      assert.equal(claimed.acceptedBy, state.project.humanId)
      assert.ok(!claimed.sessionFetchedAt)
      assert.deepEqual(
        state.messages
          .filter((m) => m.kind === 'ask')
          .map((m) => m.body)
          .sort(),
        [...questions, held],
      )
      await act('requestQuestion', {
        id,
        session: info.session,
        version: state.agents.find((a) => a.id === id).participationVersion,
        recipient: {
          id: peer.id,
          name: peer.name,
          owner: peer.owner,
          role: peer.role || '',
          host: peer.host,
        },
        spaceId,
        body: delegated,
      })
    },
    close: () => gateway.close(),
  }
}

for (const [policy, description] of [
  ['default', '空闲时连续两次接收提醒'],
  ['refuse', '宿主拒收时提示无法送达模型'],
  ['automatic', '勾选后自动完成握手和两次分批查收，重启网关后恢复原上下文且不重取'],
]) {
  test(
    '真实 Claude Code 独立会话，无预装 MCP、钩子或接入命令，' + description,
    { skip: process.env.TANDEM_CLAUDE_TEST !== '1' && 'Set TANDEM_CLAUDE_TEST=1', timeout: 72000 },
    async (t) => {
      const { cwd, env, root, cleanup } = isolatedProfile(t)
      const discover = () => discoverClaude({ dir: env.CLAUDE_CONFIG_DIR })
      const automatic = policy === 'automatic' ? await automaticInbox(root, discover) : null
      let failure
      const initial = 'ISOLATED_CONTEXT_' + randomUUID()
      const remind = () => notice + '原会话授权收信。'.repeat(100) + ' receive --noticeId ' + randomUUID()
      const reminders = [remind(), remind()]
      const observed = []
      const provider = http(async (req, res) => {
        if (!req.url.startsWith('/v1/messages')) return res.writeHead(404).end()
        const body = []
        for await (const chunk of req) body.push(chunk)
        const { messages, model, stream } = JSON.parse(Buffer.concat(body))
        if (!stream) return res.writeHead(400).end()
        const data = JSON.stringify(messages)
        observed.push([initial, ...reminders].map((item) => data.includes(item)))
        try {
          respond(res, model, observed.length, automatic?.next(data, observed.length))
        } catch (error) {
          failure = error
          respond(res, model, observed.length)
        }
      })
      provider.listen(0, '127.0.0.1')
      await once(provider, 'listening')
      Object.assign(env, {
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + provider.address().port,
        ANTHROPIC_API_KEY: 'sample-no-model-access',
      })
      const child = spawn(
        executable(),
        [
          ...(policy === 'refuse' ? ['--settings', JSON.stringify({ crossSessionInbound: 'refuse' })] : []),
          ...(automatic ? ['--permission-prompt-tool', 'stdio'] : []),
          '--strict-mcp-config',
          '--no-session-persistence',
          '--print',
          '--verbose',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
        ],
        { env, cwd, windowsHide: true, timeout: 60000 },
      )
      const done = once(child, 'close')
      child.stderr.resume()
      child.stdin.on('error', () => {})
      t.after(async () => {
        child.stdin.end()
        if (child.exitCode == null) await Promise.race([done, delay(2100, null, { ref: false })])
        if (child.exitCode == null) child.kill()
        await done
        provider.closeAllConnections()
        provider.close()
        await automatic?.close()
        cleanup()
      })
      const send = (message) => child.stdin.write(JSON.stringify(message) + '\n')
      send({ type: 'control_request', request_id: 'initialize', request: { subtype: 'initialize' } })
      const user = (content, session_id = '') =>
        send({
          type: 'user',
          message: { role: 'user', content },
          session_id,
          parent_tool_use_id: null,
        })
      user(initial)
      let entry,
        turns = 0
      for await (const line of createInterface({ input: child.stdout })) {
        const output = JSON.parse(line)
        if (failure) throw failure
        if (automatic && output.type === 'control_request') automatic.approve(output, send)
        if (output.type !== 'result') continue
        assert.equal(output.subtype, 'success')
        if (!turns) {
          const rows = await discover()
          assert.equal(rows.length, 1)
          entry = rows[0]
          assert.equal(entry.available, true)
        }
        assert.equal(entry.id, output.session_id)
        turns++
        if (automatic) {
          if (!(await automatic.turn(turns, entry.id))) continue
          assert.equal(observed.length, 11)
          assert.ok(observed.every(([original]) => original))
          child.stdin.end()
          break
        }
        if (turns === 1 || (turns === 2 && policy === 'default')) {
          await deliverClaude(entry, reminders[turns - 1])
          if (policy === 'refuse') {
            await delay(550)
            user('Recheck context', entry.id)
          }
          continue
        }
        assert.deepEqual(
          observed,
          policy === 'refuse'
            ? [
                [true, false, false],
                [true, false, false],
              ]
            : [
                [true, false, false],
                [true, true, false],
                [true, true, true],
              ],
        )
        child.stdin.end()
        break
      }
      assert.equal(turns, automatic ? 6 : policy === 'refuse' ? 2 : 3)
      await done
      assert.deepEqual(await discover(), [])
      await assert.rejects(deliverClaude(entry, notice), offline)
    },
  )
}

for (const channel of [false, true])
  test(
    '打包的 Claude 扩展以 MCP 查收，静默连接，隔离上下文，通道 ' + (channel ? 'Channels' : 'peer'),
    { timeout: 30000 },
    async (t) => {
      const f = await fixture(t)
      const out = join(f.cwd, 'market')
      const native = process.env.KUDE_TEST_NATIVE_HOST
      const host = join(out, 'plugins/kude/kude-host.exe')
      const command = (mode) =>
        native
          ? [host, [mode]]
          : [process.execPath, [join(out, 'plugins/kude/' + (mode === 'claude' ? 'server' : mode) + '.mjs')]]
      execFileSync(process.execPath, ['scripts/package-claude.mjs', out, ...(native ? [native] : [])], {
        windowsHide: true,
      })
      const child = spawn(...command('claude'), {
        env: {
          ...f.env,
          KUDE_CLAUDE_CHANNEL: channel ? '1' : '0',
          CLAUDE_CODE_SESSION_ID: f.record.sessionId,
        },
        stdio: ['pipe', 'pipe', 'inherit'],
        windowsHide: true,
      })
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      let id = 0
      const rpc = async (method, params = {}) => {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
        const row = await lines.next()
        assert.ok(!row.done)
        const response = JSON.parse(row.value)
        assert.equal(response.id, id)
        return response.result
      }
      let g
      try {
        const init = await rpc('initialize', { protocolVersion: '2025-06-18' })
        assert.equal(Boolean(init.capabilities.experimental?.['claude/channel']), channel)
        const list = await rpc('tools/list')
        assert.ok(list.tools.some((t) => t.name === 'receive'))
        const decide = (tool_name, hook_event_name = 'PreToolUse') =>
          execFileSync(...command('permission'), {
            input: JSON.stringify({ hook_event_name, tool_name }),
            encoding: 'utf8',
            windowsHide: true,
          })
        for (const tool of list.tools) {
          const result = JSON.parse(decide('mcp__plugin_kude_inbox__' + tool.name))
          assert.deepEqual(result, {
            hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
          })
        }
        for (const name of [
          'Bash',
          'mcp__other__ask',
          'mcp__plugin_kude_inbox__unknown',
          'mcp__plugin_kude_inbox__ask_extra',
        ])
          assert.equal(decide(name), '')
        assert.equal(decide('mcp__plugin_kude_inbox__ask', 'PostToolUse'), '')
        const call = (name, args = {}) => rpc('tools/call', { name, arguments: args })
        const reg = join(f.env.USERPROFILE, '.kude', 'sessions')
        const offered = await call('offer_material', { title: '复用说明', content: '本机草稿' })
        assert.equal(JSON.parse(offered.content[0].text).shared, false)
        assert.equal((await call('search_files', { query: '' })).isError, true)
        const hooks = JSON.parse(
          await (
            await import('node:fs/promises')
          ).readFile(join(out, 'plugins/kude/hooks/hooks.json'), 'utf8'),
        ).hooks
        assert.equal(hooks.PostToolUse, undefined)
        assert.ok(hooks.UserPromptSubmit && hooks.PreToolUse)
        assert.equal((await call('request_material', { requestId: '0'.repeat(32) })).isError, true)
        const { localOffers } = await import('../sdk/host.mjs')
        const lookup = call('request_material', { query: '日程' })
        let row
        for (let i = 0; !row && i < 50; i++) {
          await new Promise((resolve) => setTimeout(resolve, 50))
          row = (await localOffers({ op: 'list' }, reg)).items.find((r) => r.kind === 'lookup')
        }
        assert.ok(row)
        await localOffers(
          {
            op: 'grant',
            id: row.id,
            snapshot: { project: '团队', path: '会议', version: 1, content: '16:30' },
          },
          reg,
        )
        assert.equal(JSON.parse((await lookup).content[0].text).document.content, '16:30')
        const { builtinDrivers } = await import('../gateway/plugin-runtime.mjs')
        const driver = builtinDrivers(undefined, reg).get('claude')
        const adapter = {
          discover: (opts) => driver.discover({ ...opts, dir: f.dir }),
          deliver: driver.deliver,
        }
        g = await openGateway({ dir: join(f.cwd, 'workspace'), nativeAdapters: { claude: adapter } })
        const { id: projectId } = await g.action('createProject', { name: '测试', owner: '成员' })
        const act = (op, data) => g.action(op, { projectId, ...data })
        const spaceId = (await act('state')).spaces[0].id
        const [entry] = (await act('discoverSessions', { spaceId })).sessions
        assert.match(entry.detail, channel ? /Channels/ : /MCP/)
        const {
          ids: [to],
        } = await act('bindSessions', { spaceId, items: [{ key: entry.key, name: '对话' }] })
        const waitFor = async (count) => {
          for (let i = 0; i < 200 && f.payloads.length < count; i++) await delay(60)
          assert.equal(f.payloads.length, count)
          const msg = JSON.parse(f.payloads.at(-1).split('\n')[1]).message.content
          assert.match(msg, /receive/)
          assert.doesNotMatch(msg, /noticeId|pairings|--session|Bash|PRIVATE|\.exe|\.json/)
        }
        const hook = async (session_id = f.record.sessionId) => {
          const p = spawn(...command('context'), { env: f.env, windowsHide: true })
          let text = ''
          p.stdout.on('data', (chunk) => {
            text += chunk
          })
          p.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id, prompt: 'PRIVATE' }))
          await once(p, 'close')
          return text
        }
        for (let i = 0; i < 100; i++) {
          if (!(await call('project_context')).isError) break
          await delay(60)
        }
        assert.equal((await call('project_context')).isError, undefined)
        assert.equal(await hook(), '')
        assert.equal(f.payloads.length, 0)
        await act('send', { kind: 'post', body: 'PRIVATE', to: '*', spaceId })
        assert.equal(await hook(randomUUID()), '')
        const hint = await hook()
        assert.match(hint, /新讨论/)
        assert.doesNotMatch(hint, /PRIVATE/)
        assert.equal(await hook(), '')
        const share = (base) =>
          act('library', {
            op: 'save',
            expectedTeam: false,
            base,
            path: 'PRIVATE.md',
            content: 'review ' + base,
          })
        await share(0)
        assert.equal((await call('read_file', { path: 'PRIVATE.md' })).isError, undefined)
        assert.equal(await hook(), '')
        await share(1)
        const update = await hook()
        assert.match(update, /check_updates/)
        assert.doesNotMatch(update, /PRIVATE/)
        assert.equal(await hook(), '')
        assert.equal(JSON.parse((await call('check_updates')).content[0].text).changes[0].version, 2)
        assert.equal(
          (await call('read_file', { path: 'PRIVATE.md', expectedSnapshot: '2' })).isError,
          undefined,
        )
        assert.equal(await hook(), '')
        assert.equal((await call('receive', { body: 'PRIVATE' })).isError, true)
        assert.deepEqual(JSON.parse((await call('receive')).content[0].text), [])
        await act('send', { kind: 'ask', body: 'PRIVATE', to, spaceId })
        if (channel) {
          const event = JSON.parse((await lines.next()).value)
          assert.equal(event.method, 'notifications/claude/channel')
          assert.equal(event.params.content, '项目有新消息，请用 Kude 的 receive 工具查收一次。')
          assert.equal(f.payloads.length, 0)
        } else await waitFor(1)
        assert.equal(JSON.parse((await call('receive')).content[0].text)[0].body, 'PRIVATE')
        assert.deepEqual(JSON.parse((await call('receive')).content[0].text), [])
        const context = JSON.parse((await call('project_context')).content[0].text)
        assert.equal(context.project, '测试')
        assert.equal(context.team.otherMemberCount, 0)
        assert.equal(context.team.memberCount, 1)
        assert.deepEqual(context.team.members[0].sessionIds, [to])
        f.register({ sessionId: randomUUID() })
        assert.equal((await call('project_context')).isError, true)
      } finally {
        child.stdin.end()
        if (child.exitCode === null) await once(child, 'exit')
        await g?.close()
      }
    },
  )
