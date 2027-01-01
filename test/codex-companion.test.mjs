import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { openGateway } from '../gateway/index.mjs'
import activate from '../plugins/kude/codex/driver.mjs'
import registryDriver from '../sdk/template/driver.mjs'
import { isolatedProfile } from './host-fixture.mjs'

const native = process.env.KUDE_TEST_NATIVE_HOST
const json = (path) => JSON.parse(readFileSync(path, 'utf8'))

async function bounded(promise, timeout, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(label + ' timed out')), timeout)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function fixture(t) {
  const { root, env, cwd, cleanup } = isolatedProfile(t)
  let stop
  t.after(async () => {
    try {
      await stop?.()
    } finally {
      cleanup()
    }
  })
  const out = join(root, 'local marketplace')
  execFileSync(process.execPath, ['scripts/package-codex.mjs', out, ...(native ? [native] : [])], {
    windowsHide: true,
    timeout: 20000,
  })
  const market = json(join(out, '.agents/plugins/marketplace.json'))
  const folder = join(out, market.plugins[0].source.path)
  const manifest = json(join(folder, '.codex-plugin/plugin.json'))
  const config = json(join(folder, manifest.mcpServers)).mcpServers.inbox
  assert.equal(config.command, native ? './kude-host.exe' : 'node')
  assert.deepEqual(config.env_vars, ['CODEX_HOME'])
  assert.equal(config.cwd, '.')
  const child = spawn(native ? join(folder, config.command) : process.execPath, config.args, {
    env,
    cwd: join(folder, config.cwd),
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  })
  const presence = join(env.HOME, '.kude', 'codex-active', child.pid + '.json')
  const registry = join(env.HOME, '.kude', 'sessions')
  const pending = new Map()
  const lines = createInterface({ input: child.stdout })
  let next = 0
  let failure
  function fail(error) {
    failure ??= error
    for (const request of pending.values()) request.reject(failure)
    pending.clear()
  }
  // Install before the first RPC. A signal-terminated child has a null exitCode
  // even after exit, so a late once('exit') could otherwise wait forever.
  const closed = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      fail(Error('MCP process closed: ' + (signal || code)))
      resolve(code)
    })
  })
  child.on('error', fail)
  child.stdin.on('error', fail)
  lines.on('error', fail)
  stop = async () => {
    child.stdin.end()
    try {
      assert.equal(await bounded(closed, 5000, 'MCP shutdown'), 0)
      assert.ok(!existsSync(presence))
      const registrations = join(registry, 'codex')
      if (existsSync(registrations)) assert.deepEqual(readdirSync(registrations), [])
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await bounded(closed, 3000, 'MCP termination')
      throw error
    } finally {
      lines.close()
      child.stdin.destroy()
      child.stdout.destroy()
      child.unref()
    }
  }
  lines.on('line', (line) => {
    try {
      const message = JSON.parse(line)
      pending.get(message.id)?.resolve(message)
    } catch (error) {
      fail(error)
    }
  })
  async function rpc(method, params = {}) {
    if (failure) throw failure
    const id = ++next
    const response = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
    try {
      return await bounded(response, 15000, 'MCP ' + (params.name ?? method))
    } finally {
      pending.delete(id)
    }
  }
  const call = async (threadId, name, args = {}, extra = {}) =>
    (await rpc('tools/call', { name, arguments: args, _meta: { threadId, ...extra } })).result
  const initialize = () =>
    rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'codex-mcp-client' } })
  return { root, env, cwd, registry, presence, child, rpc, call, initialize }
}

test('Codex 插件只发布进程状态，列工具不接入，拒绝伪造或冲突的线程和票据', { timeout: 45000 }, async (t) => {
  const f = fixture(t)
  assert.ok((await f.rpc('initialize', { clientInfo: { name: 'other' } })).error)
  assert.ok(!existsSync(f.presence))
  assert.ok((await f.initialize()).result)
  assert.deepEqual(json(f.presence), { pid: f.child.pid, home: f.env.CODEX_HOME })
  const { tools } = (await f.rpc('tools/list')).result
  for (const name of [
    'offer_material',
    'search_files',
    'read_file',
    'check_updates',
    'propose_change',
    'change_status',
    'reply',
  ])
    assert.ok(
      tools.some((t) => t.name === name),
      name,
    )
  assert.ok(tools.some((x) => x.name === 'reply_if_open'))
  const thread = randomUUID()
  for (const response of [
    await f.call(undefined, 'receive', { threadId: thread }),
    await f.call(thread, 'receive', {}, { 'x-codex-turn-metadata': { thread_id: randomUUID() } }),
    await f.call(thread, 'ask_approved', { ticket: randomUUID() }),
    await f.call(thread, 'ask_approved'),
    await f.call(thread, 'draft_answer'),
    await f.call(thread, 'receive', { noticeId: randomUUID() }),
    await f.call(thread, 'project_context'),
    await f.call(thread, 'unknown'),
  ])
    assert.equal(response.isError, true)
  assert.ok(!existsSync(f.registry))
  const args = { title: '跨项目成果', content: '校对后再共享' }
  const result = await f.call(thread, 'offer_material', args)
  assert.equal(JSON.parse(result.content[0].text).shared, false)
  assert.equal((await f.call(thread, 'project_context')).isError, true)
  assert.equal((await f.call(thread, 'offer_material', { ...args, path: 'secret.txt' })).isError, true)
  const dir = join(f.env.USERPROFILE, '.kude', 'sessions', '.offers')
  await f.call(thread, 'offer_material', args)
  assert.equal(readdirSync(dir).length, 1)
  assert.equal(json(join(dir, readdirSync(dir)[0])).content, args.content)
})

test('Codex 已安装但尚未接入时说明下一步，不把等待配对报作权限错误', { timeout: 30000 }, async (t) => {
  const f = fixture(t)
  await f.initialize()
  const thread = randomUUID()
  const result = await f.call(thread, 'receive')
  assert.ok(!result.isError)
  const info = JSON.parse(result.content[0].text)
  assert.equal(info.connected, false)
  assert.equal(info.status, 'awaiting_connection')
  assert.match(info.hint, /接入本机会话/)
  assert.equal((await f.call(thread, 'project_context')).isError, true)
})

test('Codex 同一 MCP 进程双线程冷启动、定向查收、回复隔离及退出撤销', { timeout: 75000 }, async (t) => {
  const f = fixture(t)
  await f.initialize()
  await f.rpc('tools/list')
  const threads = [randomUUID(), randomUUID()]
  const env = {
    ...f.env,
    CODEX_APP_RUNTIME_CLI_PATH: join(f.root, process.platform === 'win32' ? 'codex.exe' : 'codex'),
  }
  writeFileSync(env.CODEX_APP_RUNTIME_CLI_PATH, '')
  const defineDriver = (driver) => driver
  const companion = registryDriver({
    defineDriver,
    plugin: { id: 'codex', shell: 'tools' },
    registry: f.registry,
  })
  const options = {
    env,
    companion,
    nativeIndex: async (ids) =>
      threads
        .filter((id) => !ids || [...ids].includes(id))
        .map((id) => ({ id, title: 'same title', cwd: f.cwd, updatedAt: 1 })),
  }
  const queued = []
  const driver = activate({
    defineDriver,
    plugin: { id: 'codex' },
    async executeQueue(program, args) {
      const id = args[2]
      const result = f.call(id, 'receive')
      // fetch() consumes this promise later, sometimes after its sibling fails.
      result.catch(() => {})
      queued.push({ id, args, result })
      return { stdout: 'Queued message ' + randomUUID() + ' for thread ' + id + '.\n' }
    },
  })
  const gateway = await openGateway({
    dir: join(f.root, 'project'),
    demo: false,
    nativeAdapters: {
      codex: {
        discover: (opts) => driver.discover({ ...options, ...opts }),
        deliver: (entry, text, opts) => driver.deliver(entry, text, { ...options, ...opts }),
      },
    },
  })
  try {
    const { id: projectId } = await gateway.action('createProject', { name: '同目录双对话', owner: '用户' })
    const act = (op, data = {}) => gateway.action(op, { projectId, ...data })
    const spaceId = (await act('state')).spaces[0].id
    const { sessions } = await act('discoverSessions', { spaceId })
    assert.equal(sessions.length, 2)
    const items = threads.map((id, index) => ({
      key: sessions.find((row) => row.hint === id.slice(-8)).key,
      name: 'Codex ' + index,
    }))
    const { ids } = await act('bindSessions', { spaceId, items })
    async function fetch(id, index) {
      const deadline = Date.now() + 20000
      while (Date.now() < deadline && queued.filter((row) => row.id === id).length <= index)
        await delay(50, undefined, { signal: t.signal })
      const row = queued.filter((row) => row.id === id)[index]
      assert.ok(row, 'no queued notice')
      assert.deepEqual(row.args.slice(0, 4), ['queue', '--thread', id, '--message'])
      assert.match(row.args[4], /receive/)
      assert.doesNotMatch(row.args[4], /ticket|noticeId|pairings|--session|PRIVATE|\.exe|\.json/)
      const result = await row.result
      assert.ok(!result.isError, JSON.stringify(result))
      return JSON.parse(result.content[0].text)
    }
    const welcomes = await Promise.all(threads.map((thread) => fetch(thread, 0)))
    assert.ok(welcomes.every((item) => item.connected))
    for (const thread of threads) {
      const context = await f.call(thread, 'project_context')
      assert.equal(JSON.parse(context.content[0].text).project, '同目录双对话')
    }
    const question = await act('send', { spaceId, kind: 'ask', to: ids[0], body: 'PRIVATE' })
    const [msg] = await fetch(threads[0], 1)
    assert.equal(msg.body, 'PRIVATE')
    assert.equal(msg.id, question.id)
    for (const thread of threads)
      assert.deepEqual(JSON.parse((await f.call(thread, 'receive')).content[0].text), [])
    const answer = { id: msg.id, body: '已核对' }
    assert.equal((await f.call(threads[1], 'reply_if_open', answer)).isError, true)
    assert.ok(!(await f.call(threads[0], 'reply_if_open', answer)).isError)
    const replies = (await act('state')).messages.filter((item) => item.parentId === msg.id)
    assert.deepEqual(
      replies.map((reply) => reply.from),
      [ids[0]],
    )
    assert.equal(queued.length, 3)
  } finally {
    await bounded(gateway.close(), 10000, 'Kude gateway shutdown')
  }
})
