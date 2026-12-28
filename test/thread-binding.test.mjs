import { useDesktopBridge } from '../gateway/binding.mjs'
import { fileURLToPath } from 'node:url'
if (process.env.KUDE_TEST_BRIDGE) useDesktopBridge(process.env.KUDE_TEST_BRIDGE)
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { openGateway } from '../gateway/index.mjs'
import { isolatedProfile } from './host-fixture.mjs'

const native = 'codex-mcp-client'
const first = randomUUID()
// Even a matching display suffix never authorizes a different UUID.
const other = randomUUID().slice(0, -8) + first.slice(-8)
const thread = (threadId) => ({ threadId, 'x-codex-turn-metadata': { thread_id: threadId } })

async function until(check) {
  const end = Date.now() + 5000
  while (!(await check())) {
    assert.ok(Date.now() < end, 'MCP response timeout')
    await delay(15)
  }
}

async function fixture(t) {
  const profile = isolatedProfile(t)
  const dir = join(profile.root, 'gateway')
  // Expose a placeholder to exercise notice registration without launching
  // any executable or inheriting a real Codex profile.
  await writeFile(join(profile.cwd, process.platform === 'win32' ? 'codex.exe' : 'codex'), '')
  const hosts = []
  const launch = async ({ resume, canStart }) => ({ resume, allowed: canStart() })
  let gateway = await openGateway({ dir, demo: false, launch })
  t.after(async () => {
    await Promise.all(hosts.map((close) => close()))
    await gateway.close()
    profile.cleanup()
  })
  const { id: projectId } = await gateway.action('createProject', { name: '同名会话', owner: '测试' })
  const act = (action, args = {}) => gateway.action(action, { projectId, ...args })
  const { project, spaces } = await act('state')
  const spaceId = spaces[0].id
  const { id } = await act('addAgent', { name: '前端', host: 'Codex', spaceIds: [spaceId] })
  const state = async () => (await act('state')).agents.find((a) => a.id === id)
  const restart = async () => {
    const port = Number(new URL(gateway.origin).port)
    await gateway.close()
    gateway = await openGateway({ dir, port, demo: false, launch })
  }
  const send = (body) => act('send', { to: id, kind: 'ask', spaceId, body })
  async function connect(name = native, binding, preload) {
    const { command, args } = JSON.parse((binding || (await act('binding', { id }))).config).mcpServers.kude
    if (preload && process.env.KUDE_TEST_BRIDGE)
      args[0] = fileURLToPath(new URL('../gateway/bridge.mjs', import.meta.url))
    if (preload) args.unshift('--import', 'data:text/javascript,' + encodeURIComponent(preload))
    const child = spawn(preload ? process.execPath : command, args, {
      windowsHide: true,
      env: { ...profile.env, PATH: profile.cwd },
      cwd: profile.cwd,
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    const frames = new Map()
    let sequence = 0
    const closed = once(child, 'close')
    child.stdin.on('error', () => {})
    const close = async () => {
      if (child.exitCode != null || child.signalCode) return
      child.stdin.end()
      const timer = setTimeout(() => child.kill(), 2000)
      try {
        await closed
      } finally {
        clearTimeout(timer)
      }
    }
    hosts.push(close)
    createInterface({ input: child.stdout }).on('line', (line) => {
      const frame = JSON.parse(line)
      frames.set(frame.id, frame)
    })
    const write = (id, method, params) =>
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    async function rpc(method, params) {
      const seq = ++sequence
      write(seq, method, params)
      await until(() => frames.has(seq))
      const frame = frames.get(seq)
      if (frame.error) throw Error(frame.error.message)
      return frame.result
    }
    const init = await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name, version: '1' },
    })
    write(undefined, 'notifications/initialized', {})
    async function call(_meta, tool = 'check_inbox', parameters = {}) {
      const answer = await rpc('tools/call', { name: tool, arguments: parameters, _meta })
      const text = answer.content[0].text
      if (answer.isError) throw Error(text)
      return JSON.parse(text)
    }
    return { call, close, init }
  }
  return { dir, act, project, spaceId, id, state, restart, send, connect }
}

test('桥接首次登记丢失响应可重连，工具已提交后丢失响应不自动重发', async (t) => {
  const { connect, act, spaceId } = await fixture(t)
  const cx = await connect(
    native,
    undefined,
    `
    const original = globalThis.fetch
    let registration = true
    let dropMessage = true
    globalThis.fetch = async (url, options) => {
      const request = JSON.parse(options.body)
      const response = await original(url,options)
      if ((request.action === 'attach' && registration) || (request.params.name === 'post_update' && dropMessage)) {
        registration = false
        if (request.params.name === 'post_update') dropMessage=false
        await response.text()
        throw new TypeError('fetch failed')
      }
      return response
    }
  `,
  )
  await cx.call(thread(first))
  const post = { spaceId, body: '只应发送一次', requestKey: randomUUID() }
  await assert.rejects(cx.call(thread(first), 'post_update', post), /核对投递记录/)
  assert.equal((await act('state')).messages.filter((m) => m.body === '只应发送一次').length, 1)
  const retry = await cx.call(thread(first), 'post_update', post)
  assert.equal(retry.replayed, true)
  assert.deepEqual(
    (await act('state')).messages.map((m) => m.id),
    [retry.id],
  )
})

test(
  '同一桥遇到其他 Codex 线程立即停止提醒并拒绝工具，不能用名称或末八位复用',
  { timeout: 18000 },
  async (t) => {
    const { act, project, spaceId, id, state, send, connect } = await fixture(t)
    await send('PRIVATE_QUESTION')
    const cx = await connect()
    assert.doesNotMatch(cx.init.instructions, /连接时本机收件箱有/)
    const initial = await state()
    assert.equal(initial.threadPending, true)
    assert.equal(initial.online, false)
    assert.equal(initial.live, null)
    const context = await cx.call(thread(first), 'project_context')
    assert.equal(context.self, id)
    assert.ok(!JSON.stringify(context).includes(first.slice(-8)))
    assert.equal((await state()).boundThreadHint, first.slice(-8))
    await until(async () => !!(await state()).live)
    const { session } = (await state()).live
    await act('armNotice', { id, session, senderId: project.humanId, spaceId })
    await assert.rejects(cx.call(thread(other)), /线程/)
    const blocked = await state()
    assert.ok(blocked.threadConflict && !blocked.threadPending && !blocked.online && blocked.connected)
    assert.equal(blocked.live, null)
    await assert.rejects(
      cx.call(thread(first), 'ask', { spaceId, to: project.humanId, body: '不得外发' }),
      /线程/,
    )
    assert.equal((await act('state')).messages.length, 1)
    await assert.rejects(act('armNotice', { id, session, senderId: project.humanId, spaceId }))
    await cx.close()
    const correct = await connect()
    assert.equal((await correct.call(thread(first)))[0].body, 'PRIVATE_QUESTION')
    await assert.rejects(correct.call(undefined, 'check_inbox', { threadId: first }), /线程/)
    assert.equal((await state()).threadConflict, true)
  },
)

test('本机持久化指纹，重启后要核对原线程，重置凭据才可在另一线程接管旧信', { timeout: 22000 }, async (t) => {
  const { dir, act, id, state, restart, send, connect } = await fixture(t)
  const old = await act('binding', { id })
  const cx = await connect()
  await cx.call(thread(first))
  await restart()
  await send('仅限原线程')
  assert.equal((await cx.call(thread(first)))[0].body, '仅限原线程')
  assert.equal((await state()).online, true)
  await cx.close()
  await restart()
  await assert.rejects(act('launchAgent', { id, resume: false }), /继续已有会话/)
  assert.deepEqual(await act('launchAgent', { id, resume: true }), { resume: true, allowed: true })
  const db = new DatabaseSync(join(dir, 'workspace.sqlite'), { readOnly: true })
  try {
    const record = db.prepare('SELECT data FROM projects').get().data
    const { boundThread } = JSON.parse(record).agents[0]
    assert.equal(boundThread.hint, first.slice(-8))
    assert.match(boundThread.fingerprint, /^[a-f0-9]{64}$/)
    assert.ok(!record.includes(first))
    const visible = JSON.stringify(await act('state'))
    assert.ok(!visible.includes(first) && !visible.includes(boundThread.fingerprint))
  } finally {
    db.close()
  }
  const wrong = await connect()
  assert.equal((await state()).online, false)
  await assert.rejects(wrong.call(thread(other)), /线程/)
  assert.equal((await state()).threadConflict, true)
  await wrong.close()
  const legacy = await connect('generic-host')
  assert.equal((await state()).online, false)
  await assert.rejects(legacy.call(thread(first)), /线程/)
  await legacy.close()
  await act('setAgent', { id, rotate: true })
  assert.equal((await state()).boundThreadHint, null)
  assert.deepEqual(await act('launchAgent', { id, resume: false }), { resume: false, allowed: true })
  await assert.rejects(connect(native, old), /凭据/)
  const fresh = await connect()
  const newId = randomUUID()
  assert.equal((await fresh.call(thread(newId)))[0].body, '仅限原线程')
  assert.equal((await state()).boundThreadHint, newId.slice(-8))
})

test('缺少或冲突的宿主元数据不能建立绑定，未绑定的普通 MCP 仍可使用', { timeout: 16000 }, async (t) => {
  const { id, state, connect } = await fixture(t)
  for (const meta of [undefined, { ...thread(first), threadId: other }]) {
    const cx = await connect()
    await assert.rejects(cx.call(meta, 'project_context', { threadId: first }), /线程/)
    assert.equal((await state()).boundThreadHint, null)
    assert.equal((await state()).online, false)
    await cx.close()
  }
  const generic = await connect('generic-host')
  assert.equal((await generic.call(thread(first), 'project_context')).self, id)
  assert.equal((await state()).boundThreadHint, null)
  assert.equal((await state()).online, true)
  assert.equal((await state()).live, null)
})
