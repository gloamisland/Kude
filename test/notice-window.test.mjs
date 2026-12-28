import { useDesktopBridge } from '../gateway/binding.mjs'

if (process.env.KUDE_TEST_BRIDGE) useDesktopBridge(process.env.KUDE_TEST_BRIDGE)
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { openGateway } from '../gateway/index.mjs'
import { Notices } from '../gateway/notices.mjs'
import { createRelay } from '../relay/server.mjs'
import { isolatedProfile } from './host-fixture.mjs'

const minute = 60_000
const policy = { minutes: 30, limit: 2, gapMinutes: 1 }

async function until(check, label) {
  const deadline = Date.now() + 6000
  while (!(await check())) {
    assert.ok(Date.now() < deadline, 'Timeout: ' + label)
    await delay(20)
  }
}

// A simulated Channels client on each side. The bridge, MCP tools, delivery
// receipts, SQLite stores and loopback relay are real. Neither side runs a CLI.
async function client(config, profile, cleanup) {
  const { command, args } = JSON.parse(config).mcpServers.kude
  const child = spawn(command, args, {
    cwd: profile.cwd,
    env: profile.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  let failure,
    seq = 0
  const replies = new Map(),
    events = []
  child.stdin.on('error', (e) => {
    failure = e
  })
  const closed = once(child, 'close')
  const close = async () => {
    if (child.exitCode != null || child.signalCode) return
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 2500)
    try {
      await closed
    } finally {
      clearTimeout(timer)
    }
  }
  cleanup.push(close)
  createInterface({ input: child.stdout }).on('line', (line) => {
    const frame = JSON.parse(line)
    if (frame.method === 'notifications/claude/channel') events.push(frame.params.content)
    else replies.set(frame.id, frame)
  })
  const send = (method, params, id) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n')
  const rpc = async (method, params) => {
    const id = ++seq
    send(method, params, id)
    await until(() => failure || replies.has(id), method)
    assert.ifError(failure)
    const frame = replies.get(id)
    assert.ifError(frame.error)
    replies.delete(id)
    return frame.result
  }
  const { capabilities } = await rpc('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'KudeChannelCheck', version: '1' },
  })
  assert.deepEqual(capabilities.experimental, { 'claude/channel': {} })
  send('notifications/initialized', {})
  return {
    events,
    close,
    async call(name, args) {
      const result = await rpc('tools/call', { name, arguments: args })
      const body = result.content[0].text
      if (result.isError) throw Error(body)
      return JSON.parse(body)
    },
  }
}

async function team(t, realTime = false) {
  // Advance permit time only. Heartbeats, HTTP and test deadlines stay real.
  let now = Date.now()
  if (!realTime) t.mock.method(Notices.prototype, 'now', () => now)
  const profile = isolatedProfile(t)
  const cleanup = [],
    gateways = []
  let relay
  t.after(async () => {
    await Promise.all(cleanup.map((close) => close()))
    await Promise.all(gateways.map((g) => g.close()))
    await relay?.close()
    profile.cleanup()
  })
  relay = await createRelay({ port: 0, dbPath: ':memory:' })
  for (const name of ['A', 'B'])
    gateways.push(await openGateway({ dir: join(profile.root, name), demo: false }))
  const [A, B] = gateways
  const { id: projectId } = await A.action('createProject', { name: '退款', owner: '甲' })
  const { invite } = await A.action('hostProject', { projectId, url: relay.url })
  await B.action('joinProject', { url: relay.url, invite, owner: '乙' })
  await until(async () => (await B.action('state')).relay.status === 'online', 'shared project')
  const spaceId = (await A.action('state')).spaces[0].id
  async function install(g, name) {
    const act = (op, data) => g.action(op, { projectId, ...data })
    const { id } = await act('addAgent', { name, host: 'Claude Code', spaceIds: [spaceId] })
    const identity = async (who = id) => (await act('state')).agents.find((a) => a.id === who)
    const live = async () => (await identity()).live
    const connect = async () => {
      const host = await client((await act('binding', { id })).liveConfig, profile, cleanup)
      await until(async () => !!(await live()), name + ' channel')
      const { session } = await live()
      const arm = (sender) => act('armNotice', { id, session, spaceId, senderId: sender.id, window: policy })
      const read = async (args) => (await host.call('check_inbox', args)).map((m) => m.id)
      const arrive = async (target, tool, args) => {
        const { id } = await host.call(tool, args)
        await until(async () => (await target.act('state')).messages.some((m) => m.id === id), tool)
        return id
      }
      const notice = async (count) => {
        await until(
          async () => host.events.length >= count && (await live()).state !== 'sending',
          name + ' notice',
        )
        assert.equal(host.events.length, count)
        const content = host.events[count - 1]
        assert.doesNotMatch(content, /PRIVATE/)
        const args = JSON.parse(content.match(/\{[^{}]*"noticeId"[^{}]*\}/)?.[0] || '{}')
        assert.match(args.noticeId, /^[0-9a-f-]{36}$/i)
        assert.deepEqual(args, { triggeredOnly: true, noticeId: args.noticeId })
        return args
      }
      return {
        ...host,
        id,
        act,
        live,
        arm,
        stop: () => act('stopNotice', { id, session }),
        read,
        identity,
        connect,
        notice,
        ask: (target, body) => arrive(target, 'ask', { spaceId, to: target.id, body: 'PRIVATE ' + body }),
        reply: (target, parent) => arrive(target, 'reply', { id: parent, body: 'PRIVATE reply' }),
      }
    }
    return connect()
  }
  const [a, b] = await Promise.all([install(A, '前端'), install(B, '后端')])
  await until(async () => (await a.identity(b.id))?.online && (await b.identity(a.id))?.online, 'roster')
  const advance = async (ms) => {
    now += ms
    // A fresh roster notification wakes both long polls immediately.
    await Promise.all([a, b].map((side) => side.act('setAgent', { id: side.id })))
  }
  return { a, b, advance }
}

test('双向限时提醒只发首答，上批查收和间隔均满足后才再发，批次和次数独立', { timeout: 30000 }, async (t) => {
  const { a, b, advance } = await team(t)
  await Promise.all([a.arm(b), b.arm(a)])
  assert.deepEqual((await a.live()).window, policy)
  assert.equal((await b.identity(a.id)).live, undefined)
  const first = await a.ask(b, '单位')
  const b1 = await b.notice(1)
  assert.ok(!JSON.stringify(await b.act('state')).includes(b1.noticeId))
  assert.ok(!JSON.stringify(await a.call('project_context', {})).includes(b1.noticeId))
  const second = await a.ask(b, '币种')
  assert.deepEqual(await b.read({ triggeredOnly: true }), [])
  assert.ok((await b.read({})).includes(second))
  assert.equal((await b.live()).fetchedAt, null)
  await advance(minute)
  const third = await a.ask(b, '精度')
  await delay(500)
  assert.equal((await b.live()).used, 1)
  assert.deepEqual(await b.read(b1), [first])
  assert.equal((await a.call('delivery_status', { id: first })).status, 'delivered')
  const b2 = await b.notice(2)
  assert.notEqual(b1.noticeId, b2.noticeId)
  assert.deepEqual(await b.read(b1), [])
  assert.deepEqual(await b.read(b2), [second, third])
  assert.equal((await b.live()).state, 'sent')

  const answer = await b.reply(a, first)
  const a1 = await a.notice(1)
  assert.deepEqual(await a.read(b2), [])
  assert.deepEqual(await a.read(a1), [answer])
  const ack = await a.reply(b, answer)
  const followup = await b.reply(a, ack)
  const newQuestion = await b.ask(a, '显示格式')
  await advance(minute - 1000)
  await delay(500)
  assert.equal((await a.live()).used, 1)
  await advance(1000)
  const a2 = await a.notice(2)
  assert.deepEqual(await a.read(a2), [newQuestion])
  assert.ok((await a.read({})).includes(followup))
  await advance(minute)
  await a.ask(b, '额度外 A')
  await b.ask(a, '额度外 B')
  await delay(500)
  for (const side of [a, b]) {
    assert.equal(side.events.length, 2)
    assert.equal((await side.live()).used, 2)
    assert.equal((await side.live()).state, 'sent')
  }
})

test('限时提醒在暂停、超时、会话关闭和成员撤权后立即失效，重连不继承', { timeout: 30000 }, async (t) => {
  const { a, b, advance } = await team(t)
  await b.arm(a)
  await a.ask(b, '暂停')
  const beforePause = await b.notice(1)
  await b.act('setAgent', { id: b.id, paused: true })
  await b.act('setAgent', { id: b.id, paused: false })
  assert.equal((await b.live()).state, 'stopped')
  assert.deepEqual(await b.read(beforePause), [])
  await b.arm(a)
  await a.ask(b, '延迟')
  const late = await b.notice(2)
  assert.deepEqual(await b.read(beforePause), [])
  await advance(10 * minute + 1)
  await a.ask(b, '过期')
  await until(async () => (await b.live()).stopReason === 'unfetched', 'unfetched deadline')
  assert.deepEqual(await b.read(late), [])
  await b.arm(a)
  await b.close()
  await until(async () => !(await b.identity()).online, 'detached')
  const offline = await a.ask(b, '关闭后')
  const next = await b.connect()
  assert.equal((await next.live()).state, 'idle')
  assert.ok((await next.read({})).includes(offline))
  await assert.rejects(b.arm(a))
  await Promise.all([a.arm(next), next.arm(a)])
  await a.ask(next, '撤权前')
  await next.ask(a, '撤权前')
  const toA = await a.notice(1)
  const toB = await next.notice(1)
  const { memberId } = await a.identity(next.id)
  await a.act('revoke', { memberId })
  await until(
    async () => (await next.act('state')).relay.status === 'unauthorized' && !(await a.identity(next.id)),
    'revoked',
  )
  assert.equal((await a.live()).state, 'stopped')
  assert.equal((await a.live()).stopReason, 'access')
  assert.deepEqual(await a.read(toA), [])
  await assert.rejects(next.read(toB), /撤销|断开/)
})

test('手动停止立即撤销本批范围，自然到期只保留最后一批的查收时间', { timeout: 20000 }, async (t) => {
  const { a, b, advance } = await team(t)
  await b.arm(a)
  await a.ask(b, '手动停止')
  const cancelled = await b.notice(1)
  await b.stop()
  assert.equal((await b.live()).stopReason, 'manual')
  assert.deepEqual(await b.read(cancelled), [])
  await b.arm(a)
  await advance(29 * minute)
  const last = await a.ask(b, '最后一分钟')
  const args = await b.notice(2)
  await advance(minute)
  assert.equal((await b.live()).state, 'expired')
  const after = await a.ask(b, '自然到期后')
  await assert.rejects(b.read({ ...args, includeRead: true }), /混用/)
  await assert.rejects(b.read({ noticeId: args.noticeId }), /参数/)
  assert.deepEqual(await b.read(cancelled), [])
  assert.deepEqual(await b.read(args), [last])
  await advance(9 * minute)
  assert.deepEqual(await b.read(args), [])
  const ordinary = await b.read({})
  assert.ok(ordinary.includes(last) && ordinary.includes(after))
  assert.equal(b.events.length, 2)
})

// Optional soak check: the deferred batch must be dispatched without a
// fresh message or manual refresh, across multiple HTTP long polls.
if (process.env.TANDEM_REALTIME_TEST === '1')
  test('真实计时的两端连接跨过一分钟间隔，无新事件也能派发第二批', { timeout: 85000 }, async (t) => {
    const { a, b } = await team(t, true)
    await b.arm(a)
    const first = await a.ask(b, '真实间隔')
    assert.deepEqual(await b.read(await b.notice(1)), [first])
    const start = (await b.live()).lastAt
    const next = await a.ask(b, '间隔期间')
    await delay(Math.max(0, start + minute - Date.now()))
    const args = await b.notice(2)
    const elapsed = (await b.live()).lastAt - start
    assert.ok(elapsed >= minute)
    assert.deepEqual(await b.read(args), [next])
    assert.equal((await b.live()).state, 'sent')
    t.diagnostic('两批派发相隔 ' + elapsed + ' ms')
  })
