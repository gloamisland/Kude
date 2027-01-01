import { localOffers } from '../sdk/host.mjs'
// Opt-in integration test with a packaged driver and the installed Codex runtime.
// Run with node scripts/test-codex-plugin-loading.mjs <path-to-packaged-codex-driver.exe>
// No desktop profile, credentials, model turns, command approvals or saved threads.
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import {
  cpSync,
  readFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { Duplex } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'
import WebSocket from 'ws'

const driver = resolve(
  process.argv.slice(2).find((arg) => !arg.startsWith('--')) || 'artifacts/driver-packages/codex/driver.exe',
)
const exe = process.env.CODEX_APP_RUNTIME_CLI_PATH || 'codex.exe'

async function address() {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const ws = 'ws://127.0.0.1:' + listener.address().port
  await new Promise((done) => listener.close(done))
  return ws
}
async function verify(mode, update = false) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ku-')))
  const cwd = join(home, 'workspace'),
    codex = join(home, 'codex')
  mkdirSync(cwd)
  mkdirSync(codex)
  const env = {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    PATH: process.env.PATH,
    PATHEXT: process.env.PATHEXT,
    COMSPEC: process.env.COMSPEC,
    USERPROFILE: home,
    HOME: home,
    TEMP: join(home, 'temp'),
    TMP: join(home, 'temp'),
    LOCALAPPDATA: home,
    APPDATA: home,
    CODEX_HOME: codex,
    CODEX_APP_RUNTIME_CLI_PATH: process.env.CODEX_APP_RUNTIME_CLI_PATH,
  }
  writeFileSync(
    join(codex, 'config.toml'),
    [
      'model_provider = "offline"',
      'check_for_update_on_startup = false',
      'web_search = "disabled"',
      '[analytics]',
      'enabled = false',
      '[model_providers.offline]',
      'name = "Offline"',
      'base_url = "http://127.0.0.1:1/v1"',
      'wire_api = "responses"',
      'supports_websockets = false',
      'request_max_retries = 0',
      'stream_max_retries = 0',
    ].join('\n'),
  )
  const opt = { env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  const run = (method, overrides = {}) => {
    const init = {
      method: 'init',
      protocol: 1,
      manifest: { id: 'codex' },
      isolated: true,
      paths: { home, root: home, app: home },
    }
    const child = spawnSync(driver, [], {
      ...opt,
      env: { ...env, ...overrides },
      timeout: 75000,
      encoding: 'utf8',
      input: [init, { key: 1, method, params: {} }].map((f) => JSON.stringify(f) + '\n').join(''),
    })
    assert.equal(child.status, 0, String(child.error || child.stderr))
    const reply = JSON.parse(child.stdout)
    assert.equal(reply.ok, true, reply.error)
    return reply.result
  }
  let host, proxy, ws
  try {
    mkdirSync(env.TEMP)
    assert.equal(run('extension-check').state, 'absent')
    if (update) {
      // Stage a deliberately older manifest without the reply tool, so checking
      // only the version on disk cannot make an in-use upgrade pass.
      const folder = run('extension-folder')
      const dest = join(home, 'agent-extensions', 'codex')
      cpSync(join(home, 'manual-extensions', folder.available, 'codex'), dest, { recursive: true })
      const root = join(dest, 'plugins', 'kude')
      const manifest = join(root, '.codex-plugin', 'plugin.json')
      writeFileSync(
        manifest,
        JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), version: '0.0.1' }),
      )
      const tools = join(root, 'tools.json')
      writeFileSync(
        tools,
        JSON.stringify(JSON.parse(readFileSync(tools, 'utf8')).filter((t) => t.name !== 'reply_if_open')),
      )
      for (const args of [
        ['plugin', 'marketplace', 'add', dest],
        ['plugin', 'add', 'kude@kude-local'],
      ])
        execFileSync(exe, args, { ...opt, timeout: 30000 })
      assert.equal(run('extension-check').state, 'update')
    }
    const target = mode === 'ws' ? await address() : mode === 'proxy' ? 'unix://' : 'stdio://'
    host = spawn(exe, ['app-server', '--listen', target], opt)
    let errors = ''
    host.stderr.on('data', (v) => {
      errors = (errors + v).slice(-460)
    })
    let next = 0
    const pending = new Map()
    const onFrame = (raw) => {
      const frame = JSON.parse(String(raw))
      if (frame.method || !pending.has(frame.id)) return
      const done = pending.get(frame.id)
      pending.delete(frame.id)
      done(frame)
    }
    const send = (message) =>
      ws ? ws.send(JSON.stringify(message)) : host.stdin.write(JSON.stringify(message) + '\n')
    const rpc = async (method, params) => {
      const id = ++next
      const reply = await new Promise((done, reject) => {
        const timeout = setTimeout(() => reject(Error(method + ' timeout ' + errors)), 15000)
        pending.set(id, (frame) => {
          clearTimeout(timeout)
          done(frame)
        })
        send({ id, method, params })
      })
      if (reply.error) throw Error(method + ': ' + reply.error.message)
      return reply.result
    }
    if (mode === 'stdio') {
      createInterface({ input: host.stdout }).on('line', onFrame)
    } else {
      for (let n = 0; n < 20; n++) {
        await delay(150)
        assert.equal(host.exitCode, null, errors)
        if (mode === 'ws') {
          ws = new WebSocket(target)
        } else {
          proxy = spawn(exe, ['app-server', 'proxy'], opt)
          proxy.stderr.on('data', (v) => {
            errors = (errors + v).slice(-460)
          })
          const pipe = Duplex.from({ readable: proxy.stdout, writable: proxy.stdin })
          ws = new WebSocket('ws://localhost/', { createConnection: () => pipe, handshakeTimeout: 4000 })
        }
        if (
          await once(ws, 'open').then(
            () => true,
            () => false,
          )
        )
          break
        if (proxy?.exitCode === null) proxy.kill()
      }
      assert.equal(ws.readyState, WebSocket.OPEN, errors)
      ws.on('message', onFrame)
    }
    const hello = await rpc('initialize', {
      clientInfo: { name: 'kude_plugin_test', version: '1' },
      capabilities: { experimentalApi: true },
    })
    assert.equal(realpathSync.native(hello.codexHome), realpathSync.native(codex))
    send({ method: 'initialized' })
    const start = async () =>
      (await rpc('thread/start', { cwd, ephemeral: true, sandbox: 'read-only' })).thread.id
    const tools = async (threadId) => {
      // Without serverName, Codex may list freshly discovered tools even for a stale thread.
      const result = await rpc('mcpServerStatus/list', {
        threadId,
        serverName: 'inbox',
        detail: 'toolsAndAuthOnly',
      })
      return Object.keys(result.data.find((s) => s.name === 'inbox')?.tools || {})
    }
    const old = await start()
    const before = await tools(old)
    if (update) {
      console.log(mode, 'before upgrade', before.length, 'tools')
      assert.ok(before.includes('receive') && !before.includes('reply_if_open'))
    } else assert.deepEqual(before, [])
    const settings = mode === 'ws' ? { TANDEM_CODEX_APP_SERVER: target } : {}
    const installed = run('extension-install', settings)
    assert.equal(installed.state, 'installed')
    assert.equal(run('extension-check').state, 'installed')
    const second = await start()
    const discovered = await rpc('skills/list', { cwds: [cwd], forceReload: true })
    const skills = discovered.data
      .flatMap((row) => row.skills)
      .filter((s) => s.enabled && s.name.includes('kude'))
    console.log(mode, 'skills', skills.map((s) => s.name).join(', '))
    for (const action of ['find', 'dig', 'update', 'handoff'])
      assert.ok(
        skills.some((s) => s.name === 'kude:' + action),
        'Missing Kude skill ' + action,
      )
    const targets = [['new', second]]
    if (mode !== 'stdio' || (await tools(old)).length) targets.unshift(['existing', old])
    else console.log('stdio existing thread has no shared control endpoint and still needs verification')
    for (const [kind, id] of targets) {
      let loaded = []
      for (let n = 0; n < 30; n++) {
        loaded = await tools(id)
        if (loaded.includes('reply_if_open')) break
        await delay(200)
      }
      console.log(mode, kind, installed.version, loaded.length, 'tools')
      for (const name of [
        'receive',
        'reply_if_open',
        'ask',
        'offer_material',
        'request_material',
        'search_files',
        'check_updates',
        'propose_change',
        'change_status',
        'prepare_handoff',
      ])
        assert.ok(loaded.includes(name), kind + ' missing ' + name)
    }
    assert.equal(run('extension-install', settings).state, 'installed')
    const selected = targets[0][1],
      other = selected === old ? second : old
    assert.ok((await tools(selected)).includes('receive'))
    const registration = (id) =>
      join(home, '.kude', 'sessions', 'codex', createHash('sha256').update(id).digest('hex') + '.json')
    const tool = (threadId, name) =>
      rpc('mcpServer/tool/call', { threadId, server: 'inbox', tool: name, arguments: {} })
    const offer = await rpc('mcpServer/tool/call', {
      threadId: selected,
      server: 'inbox',
      tool: 'offer_material',
      arguments: { title: '新文档', content: '保存到临时目录' },
    })
    assert.equal(offer.isError !== true, true, JSON.stringify(offer))
    assert.equal(JSON.parse(offer.content[0].text).shared, false)
    const registry = join(home, '.kude', 'sessions')
    const reading = rpc('mcpServer/tool/call', {
      threadId: selected,
      server: 'inbox',
      tool: 'request_material',
      arguments: { query: '验收约定' },
    })
    let lookupRequest
    for (let i = 0; i < 80 && !lookupRequest; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      lookupRequest = (await localOffers({ op: 'list' }, registry)).items.find((r) => r.kind === 'lookup')
    }
    assert.ok(lookupRequest)
    await localOffers(
      {
        op: 'grant',
        id: lookupRequest.id,
        snapshot: { project: '团队', path: '验收', version: 1, content: '本次允许的正文' },
      },
      registry,
    )
    const doc = await reading
    assert.equal(JSON.parse(doc.content[0].text).document.content, '本次允许的正文')
    assert.equal(existsSync(registration(selected)), false)
    console.log(mode, 'unpaired one-time material returned')
    assert.ok(!existsSync(registration(selected)))
    const received = await tool(selected, 'receive')
    assert.ok(!received.isError)
    assert.equal(JSON.parse(received.content[0].text).status, 'awaiting_connection')
    assert.ok(existsSync(registration(selected)))
    assert.ok(!existsSync(registration(other)))
    if (targets.length === 2) assert.equal((await tool(other, 'project_context')).isError, true)
    console.log(mode, 'unpaired receive registered only the selected thread')
    assert.ok(!existsSync(registration(other)))
  } finally {
    ws?.terminate()
    for (const child of [proxy, host]) {
      if (!child || child.exitCode != null || child.signalCode != null) continue
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 120 })
  }
}
if (!process.argv.includes('--update-only')) {
  for (const mode of ['proxy', 'ws', 'stdio']) await verify(mode)
}
await verify('proxy', true)
