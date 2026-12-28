import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { openGateway } from '../gateway/index.mjs'
import { Store } from '../gateway/db.mjs'
import { migrateLegacy } from '../gateway/legacy-vault.mjs'
import { newProject, secret } from '../gateway/project.mjs'

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tauri-sidecar-'))
  t.sidecars = []
  t.after(async () => {
    for (const stop of t.sidecars) await stop()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
  })
  return dir
}
async function fixture(t, dir, delegate) {
  const proc = spawn(process.execPath, [resolve('gateway/tauri-service.mjs')], {
    env: {
      ...process.env,
      TANDEM_HOME: dir,
      CLAUDE_CONFIG_DIR: join(dir, 'cc'),
      CODEX_HOME: join(dir, 'cx'),
      TANDEM_NODE: 'untrusted-node',
      KUDE_MCP_BINARY: process.env.KUDE_TEST_BRIDGE || '',
    },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const finished = once(proc, 'exit').then(([code]) => code)
  t.sidecars.push(async () => {
    proc.stdin.end()
    await finished
  })
  const lines = createInterface({ input: proc.stdout, terminal: false })
  const waiting = new Map()
  let serial = 0
  const write = (data) => proc.stdin.write(JSON.stringify(data) + '\n')
  const ready = new Promise((resolve, reject) => {
    lines.on('line', async (line) => {
      const data = JSON.parse(line)
      if (data.event) {
        resolve(data)
        return
      }
      const { id, method, params } = data
      if (method) {
        try {
          write({ id, result: await delegate(method, params) })
        } catch {
          write({ id, error: '拒绝' })
        }
        return
      }
      const pending = waiting.get(id)
      if (!pending) return
      waiting.delete(id)
      if (data.error) pending.reject(Error(data.error))
      else pending.resolve(data.result)
    })
    lines.once('close', () => reject(Error('sidecar stopped before readiness')))
  })
  const control = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++serial
      waiting.set(id, { resolve, reject })
      write({ id, method, params })
    })
  const hello = await ready
  const call = async (action, data = {}) => {
    const response = await fetch(hello.origin + '/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + hello.url.split('=')[1] },
      body: JSON.stringify({ action, data }),
    })
    const result = await response.json()
    if (!response.ok) throw Error(result.error)
    return result
  }
  return { control, hello, call, finished, end: () => proc.stdin.end() }
}

test('all credential rows use one migration transaction, with no partial write after a failed verification', async (t) => {
  const home = await temp(t)
  const data = new Map()
  const vault = {
    seal: async (value) => {
      const id = 'dpapi:' + randomUUID()
      data.set(id, value)
      return id
    },
    open: async (id) => data.get(id),
    migrate: (db) => migrateLegacy(db, home, vault),
  }
  const store = new Store(home)
  try {
    const p = newProject('测试', '测试')
    p.credentials = { token: secret() }
    const key = secret()
    p.agents = [{ key }]
    store.save(p)
    const { token } = await store.hostCredential(p.id, 'http://127.0.0.1', secret)
    const enrollment = secret()
    await store.prepareEnrollment('new-member', p.id, enrollment)
    const snapshot = () =>
      ['projects', 'pending_hosts', 'pending_enrollments'].map((table) =>
        JSON.stringify(store.db.prepare('select * from ' + table).all()),
      )
    const original = snapshot()
    await assert.rejects(
      migrateLegacy(store, home, { ...vault, open: async (id) => (data.size < 3 ? data.get(id) : '') }),
    )
    assert.deepEqual(snapshot(), original)
    await vault.migrate(store)
    const migrated = snapshot()
    assert.ok(migrated.every((row) => row.includes('dpapi:')))
    for (const s of [p.credentials.token, key, token, enrollment])
      assert.ok(!migrated.some((row) => row.includes(s)))
    await vault.migrate(store)
    assert.deepEqual(snapshot(), migrated)
    store.vault = vault
    const [loaded] = await store.projects()
    assert.ok(loaded.credentials.token === p.credentials.token && loaded.agents[0].key === key)
    assert.ok((await store.pendingEnrollment('new-member')).memberToken === enrollment)
    assert.ok((await store.hostCredential(p.id, 'http://127.0.0.1', secret)).token === token)
  } finally {
    store.close()
  }
})

test(
  'Tauri service gates native desktop actions, persistent protected records and shutdown on private pipes',
  { timeout: 35000 },
  async (t) => {
    const dir = await temp(t),
      protectedValues = new Map(),
      opened = []
    const driver = join(dir, 'extension')
    await mkdir(driver)
    const file = join(driver, 'plugin.json')
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        id: 'own-editor',
        label: '自定义',
        shell: 'tools',
        version: '1.0.0',
        openSession: true,
      }),
    )
    await writeFile(
      join(driver, 'driver.mjs'),
      "export default ({defineDriver})=>defineDriver({discover(){return [{id:'custom-01',title:'任务会话',available:true}]},deliver(){throw Error('unused')},openSession(){}})",
    )
    let confirmed = false,
      prompt,
      continueInstall
    const delegate = async (method, p) => {
      if (method === 'seal') {
        const ref = 'dpapi:' + randomUUID()
        protectedValues.set(ref, p.value)
        return ref
      }
      if (method === 'open') return protectedValues.get(p.value)
      if (method === 'openProtocol') {
        opened.push(p.pluginId)
        return true
      }
      if (method === 'chooseDriver') return file
      if (method === 'confirmDriver') {
        prompt = p
        if (confirmed) return true
        return new Promise((resolve) => {
          continueInstall = () => resolve(false)
        })
      }
      if (method === 'confirmOpen') return true
      throw Error('native request unsupported')
    }
    const first = await fixture(t, dir, delegate)
    assert.equal(first.hello.event, 'ready')
    assert.ok(first.hello.desktopPlugins.some((p) => p.id === 'codex' && p.url === 'codex://threads/new'))
    assert.match(
      (await fetch(first.hello.origin)).headers.get('content-security-policy'),
      /connect-src 'self' ipc: http:\/\/ipc.localhost/,
    )
    const second = await fixture(t, dir, delegate)
    assert.equal(second.hello.code, 'WORKSPACE_IN_USE')
    assert.notEqual(await second.finished, 0)
    await assert.rejects(first.control('not_allowed'))
    const { id: projectId } = await first.call('createProject', { owner: '测试', name: '临时项目' })
    const state = await first.call('state', { projectId })
    const spaceId = state.spaces[0].id
    assert.ok(state.canLaunch && state.canInstallDrivers)
    await assert.rejects(first.control('openDesktop', { projectId, pluginId: 'unknown' }))
    assert.equal(await first.control('openDesktop', { projectId, pluginId: 'codex' }), true)
    assert.deepEqual(opened, ['codex'])
    const pending = first.call('installDriver', { projectId })
    for (let i = 0; i < 90 && !continueInstall; i++) await sleep(30)
    assert.ok(prompt)
    assert.equal(prompt.path, file)
    assert.equal(prompt.projectName, '临时项目')
    assert.equal(prompt.version, '1.0.0')
    assert.match(prompt.sha256, /^[a-f0-9]{64}$/)
    assert.match(await first.control('shutdown', { update: true }), /插件|请求/)
    continueInstall()
    assert.equal((await pending).cancelled, true)
    confirmed = true
    await first.call('installDriver', { projectId })
    assert.ok(
      (await first.call('discoverSessions', { projectId, spaceId })).sessions.some(
        (p) => p.pluginId === 'own-editor' && p.title === '任务会话',
      ),
    )
    assert.ok((await first.call('openPluginSession', { projectId, pluginId: 'own-editor' })).opened)
    await first.call('removePlugin', { projectId, pluginId: 'own-editor' })
    const { id } = await first.call('addAgent', {
      projectId,
      name: '助手',
      host: 'Other',
      pluginId: 'config',
      spaceIds: [spaceId],
    })
    assert.equal(protectedValues.size, 1)
    const server = JSON.parse((await first.call('binding', { projectId, id })).config).mcpServers.kude
    if (process.env.KUDE_TEST_BRIDGE) {
      assert.equal(resolve(server.command), resolve(process.env.KUDE_TEST_BRIDGE))
      assert.equal(server.args[0], '--mcp-stdio')
      assert.equal(server.args.length, 2)
    } else {
      assert.equal(server.command, process.execPath.replaceAll('\\', '/'))
      assert.ok((await readFile(server.args[0], 'utf8')).includes('node:'))
    }
    assert.equal(await first.control('blocker'), '')
    assert.equal(await first.control('shutdown', { update: true }), '')
    assert.equal(await first.finished, 0)
    await assert.rejects(access(join(dir, 'endpoint.json')))
    const after = await fixture(t, dir, delegate)
    assert.ok((await after.call('state', { projectId })).agents.some((a) => a.id === id))
    after.end()
    assert.equal(await after.finished, 0)
    await assert.rejects(access(join(dir, 'endpoint.json')))
  },
)

test('browser only gateway retains original CSP without desktop IPC or application credentials', async (t) => {
  const dir = await temp(t),
    g = await openGateway({ dir, nativeAdapters: {} })
  try {
    assert.doesNotMatch((await fetch(g.origin)).headers.get('content-security-policy'), /ipc:/)
  } finally {
    await g.close()
  }
})
