import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile, readFile, mkdir, appendFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import { openGateway } from '../gateway/index.mjs'
import { builtinDrivers } from '../gateway/plugin-runtime.mjs'
import { plugins } from '../gateway/plugins.mjs'
import { exposeSession } from '../sdk/host.mjs'
import { defineDriver, validateDriverManifest } from '../sdk/index.mjs'
const exec = promisify(execFile)
const manifest = {
  schemaVersion: 1,
  id: 'workbench-example',
  version: '1.0.0',
  label: 'Editor Test',
  sessionEnv: 'EDITOR_THREAD_ID',
  shell: 'powershell',
}
const sessionId = 'session.MixedCase:9'
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-sdk-'))
  const src = join(dir, 'extension'),
    notices = join(dir, 'output.jsonl')
  await mkdir(src)
  const path = join(src, 'plugin.json')
  await writeFile(path, JSON.stringify(manifest))
  await writeFile(notices, '')
  const source = `import {appendFile} from 'node:fs/promises'
 export default ({defineDriver,plugin})=>defineDriver({
   async discover({ids,signal}){
     signal.throwIfAborted()
     const id=${JSON.stringify(sessionId)}
     return ids&&!ids.has(id)?[]:[{id, available:true, title:plugin.label, privateValue:'not-for-ui'}]
   },
   async deliver(entry,text,{signal}) {
     if(entry.privateValue!=='not-for-ui') throw Error('missing driver-private routing data')
     await appendFile(${JSON.stringify(notices)},JSON.stringify(text)+'\\n',{signal})
   }
 })`
  await writeFile(join(src, 'driver.mjs'), source)
  let consent = false,
    confirmations = 0
  const options = {
    dir,
    nativeAdapters: {},
    sessionRegistry: join(dir, 'sessions'),
    driverInstaller: {
      confirmOpen: async () => consent,
      choose: async () => path,
      confirm: async (preview) => {
        assert.match(preview.sha256, /^[0-9a-f]{64}$/)
        assert.equal(preview.manifest.id, manifest.id)
        confirmations++
        return consent
      },
    },
  }
  let gateway = await openGateway(options)
  t.after(async () => {
    await gateway.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const { id: projectId } = await gateway.action('createProject', { owner: 'A', name: '测试' })
  const act = (action, d = {}) => gateway.action(action, { projectId, ...d })
  const spaceId = (await act('state')).spaces[0].id
  const scan = () => act('discoverSessions', { spaceId })
  const notice = async (index) => {
    const deadline = Date.now() + 11500
    while (Date.now() < deadline) {
      const item = (await readFile(notices, 'utf8')).trim().split('\n')[index]
      if (item) return JSON.parse(item)
      await wait(60)
    }
    assert.fail('no notification ' + index)
  }
  return {
    dir,
    src,
    act,
    spaceId,
    scan,
    notice,
    confirmations: () => confirmations,
    allow(granted = true) {
      consent = granted
    },
    async restart() {
      await gateway.close()
      gateway = await openGateway(options)
    },
    async anotherProject() {
      const { id } = await gateway.action('createProject', { owner: 'B', name: '独立项目' })
      return (op, data = {}) => gateway.action(op, { projectId: id, ...data })
    },
    async other() {
      const { id } = await gateway.action('createProject', { owner: 'A', name: '其他' })
      const space = (await gateway.action('state', { projectId: id })).spaces[0]
      return gateway.action('discoverSessions', { projectId: id, spaceId: space.id })
    },
  }
}
test('SDK contract runs bundled and independent drivers; no registry edits for an external host', async (t) => {
  const drivers = builtinDrivers()
  for (const item of plugins.filter((p) => p.driver)) assert.ok(defineDriver(drivers.get(item.id)))
  const f = await fixture(t)
  assert.deepEqual(await f.act('installDriver', { path: 'ignored' }), { cancelled: true })
  assert.deepEqual((await f.scan()).sessions, [])
  f.allow()
  assert.equal((await f.act('installDriver')).id, manifest.id)
  assert.equal(f.confirmations(), 2)
  await assert.rejects(f.act('installDriver'), /已存在/)
  assert.deepEqual((await f.other()).sessions, [])
  const [row] = (await f.scan()).sessions
  assert.equal(row.pluginLabel, manifest.label)
  assert.equal(row.pluginId, manifest.id)
  assert.doesNotMatch(JSON.stringify(row), /not-for-ui|MixedCase/)
  const {
    ids: [id],
  } = await f.act('bindSessions', { spaceId: f.spaceId, items: [{ key: row.key, name: '编辑器' }] })
  const invoke = async (message, envId = sessionId, ...params) => {
    const file = join(f.dir, 'pairings', message.match(/pairings[\\/]([a-f0-9-]{36}\.json)/)[1])
    const args = params.length
      ? params
      : ['receive', '--noticeId', message.match(/receive --noticeId ([a-f0-9-]{36})$/)[1]]
    const { stdout } = await exec(process.execPath, [resolve('gateway/session.mjs'), file, ...args], {
      env: { ...process.env, EDITOR_THREAD_ID: envId },
      windowsHide: true,
      timeout: 8500,
    })
    return JSON.parse(stdout)
  }
  const first = await f.notice(0)
  assert.equal((await invoke(first)).connected, true)
  const question = await f.act('send', { kind: 'ask', spaceId: f.spaceId, to: id, body: '谁来维护字段？' })
  const next = await f.notice(1)
  assert.doesNotMatch(next, /谁来维护字段/)
  assert.equal((await invoke(next))[0].id, question.id)
  const context = await invoke(next, sessionId, 'project_context')
  assert.equal(context.project, '测试')
  await invoke(next, sessionId, 'reply_if_open', '--id', question.id, '--body', '由接口组维护。')
  assert.ok((await f.act('state')).agents.find((a) => a.id === id).automatic.received >= 1)
  await assert.rejects(f.act('removePlugin', { pluginId: manifest.id }), /关联/)
  await f.restart()
  await assert.rejects(invoke(next))
  const [previous] = (await f.act('discoverReconnect')).sessions
  assert.equal(previous.id, id)
  await f.act('reconnectSessions', { items: [{ key: previous.key, id }] })
  assert.equal((await invoke(await f.notice(2))).connected, true)
})
test('driver consent pins installed code; corrupt cache cannot trigger execution; uninstall revokes discovery', async (t) => {
  const f = await fixture(t)
  f.allow()
  await f.act('installDriver')
  const current = await f.act('state')
  const record = current.driverPlugins[0]
  assert.ok(record.sha256)
  await appendFile(join(f.src, 'driver.mjs'), '\nthrow Error("changed")')
  assert.equal((await f.scan()).sessions.length, 1)
  await f.act('setPlugin', { pluginId: manifest.id, enabled: false })
  assert.equal((await f.scan()).sessions.length, 0)
  await appendFile(join(f.dir, 'drivers', record.sha256 + '.mjs'), ' ')
  await f.act('setPlugin', { pluginId: manifest.id, enabled: true })
  assert.equal((await f.scan()).sessions.length, 0)
  await f.act('removePlugin', { pluginId: manifest.id })
  assert.deepEqual((await f.act('state')).driverPlugins, [])
})
test('only a confirmed, enabled and capable driver may open its own application', async (t) => {
  const f = await fixture(t)
  const create = () => f.act('openPluginSession', { pluginId: manifest.id })
  await assert.rejects(create(), /不能新建/)
  await writeFile(join(f.src, 'plugin.json'), JSON.stringify({ ...manifest, openSession: true }))
  const file = join(f.src, 'driver.mjs'),
    marker = join(f.dir, 'opened')
  await writeFile(
    file,
    (await readFile(file, 'utf8')).replace(
      'async discover',
      `async openSession(){await appendFile(${JSON.stringify(marker)},'ok')},async discover`,
    ),
  )
  f.allow()
  await f.act('installDriver')
  f.allow(false)
  assert.deepEqual(await create(), { cancelled: true })
  f.allow()
  assert.deepEqual(await create(), { opened: true })
  await f.act('setPlugin', { pluginId: manifest.id, enabled: false })
  await assert.rejects(create(), /不能新建/)
  assert.equal(await readFile(marker, 'utf8'), 'ok')
})
for (const shell of ['tools', 'powershell', 'registered'])
  test('SDK CLI template delivers to the exact local host via ' + shell, async (t) => {
    const f = await fixture(t),
      dir = join(f.dir, 'generated'),
      root = join(f.dir, 'sessions')
    const cli = (...args) =>
      exec(process.execPath, [resolve('sdk/cli.mjs'), ...args], { windowsHide: true, timeout: 9000 })
    const registered = shell === 'registered'
    await cli('init', dir, manifest.id, manifest.label, ...(registered ? ['--registered'] : []))
    if (!registered) {
      const file = join(dir, 'driver.mjs')
      const src = await readFile(file, 'utf8')
      const customized = src.replace("join(homedir(), '.kude', 'sessions')", JSON.stringify(root))
      assert.notEqual(customized, src)
      await writeFile(file, customized)
      if (shell !== 'tools') {
        const path = join(dir, 'plugin.json')
        await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), shell }))
      }
    }
    await cli('check', dir)
    await assert.rejects(cli('probe', dir), /--trust/)
    const messages = []
    const host = await exposeSession({
      pluginId: manifest.id,
      sessionId,
      root,
      title: 'A live session',
      onNotice(text, { toolEnv, tools }) {
        messages.push({ text, toolEnv, tools })
      },
    })
    t.after(() => host.close())
    if (!registered) assert.match((await cli('probe', dir, '--trust')).stdout, /可用 1/)
    const packed = join(f.dir, 'bundle')
    await cli('pack', dir, packed)
    if (registered) {
      assert.deepEqual(await readdir(packed), ['plugin.json'])
      await writeFile(join(f.src, 'driver.mjs'), 'throw Error("must not load neighboring code")')
    }
    for (const filename of registered ? ['plugin.json'] : ['plugin.json', 'driver.mjs'])
      await writeFile(join(f.src, filename), await readFile(join(packed, filename)))
    f.allow()
    await f.act('installDriver')
    if (registered) {
      await f.restart()
      assert.deepEqual((await f.other()).sessions, [])
    }
    const [row] = (await f.scan()).sessions
    assert.equal(row.title, 'A live session')
    const {
      ids: [agentId],
    } = await f.act('bindSessions', { spaceId: f.spaceId, items: [{ key: row.key, name: '注册会话' }] })
    for (let i = 0; i < 120 && !messages.length; i++) await wait(100)
    if (registered || shell === 'tools') {
      const { tools, text } = messages[0]
      assert.equal(tools.action, 'receive')
      assert.doesNotMatch(text, /pairings|\.json|receive|ticket|PowerShell|Bash/)
      assert.ok((await tools.list()).some((t) => t.name === 'find_context'))
      await assert.rejects(tools.call('leave'))
      assert.equal((await tools.perform()).connected, true)
      assert.equal((await tools.call('project_context')).project, '测试')
      const q = await f.act('send', { kind: 'ask', spaceId: f.spaceId, to: agentId, body: '谁来维护字段？' })
      for (let i = 0; i < 120 && messages.length < 2; i++) await wait(100)
      assert.equal(messages[1].text, '项目有新消息。')
      const rows = await messages[1].tools.perform()
      assert.equal(rows[0].id, q.id)
      assert.equal(rows[0].body, '谁来维护字段？')
      await tools.call('reply_if_open', { id: q.id, body: '接口组负责。' })
      await host.close()
      await assert.rejects(tools.call('project_context'))
      return
    }
    const { text, toolEnv } = messages[0]
    assert.equal(toolEnv, host.toolEnv)
    assert.ok(Object.isFrozen(toolEnv))
    const pairing = join(f.dir, 'pairings', text.match(/pairings[\\/]([a-f0-9-]{36}\.json)/)[1])
    const args = [
      resolve('gateway/session.mjs'),
      pairing,
      'receive',
      '--noticeId',
      text.match(/receive --noticeId ([a-f0-9-]{36})$/)[1],
    ]
    await assert.rejects(
      exec(process.execPath, args, {
        env: { ...process.env, WORKBENCH_EXAMPLE_SESSION_ID: 'wrong' },
        windowsHide: true,
      }),
    )
    const { stdout } = await exec(process.execPath, args, {
      env: { ...process.env, ...toolEnv },
      windowsHide: true,
    })
    assert.equal(JSON.parse(stdout).connected, true)
    await host.close()
    assert.equal((await f.scan()).sessions.length, 0)
  })

test('复用同机驱动时重新确认项目，不复制会话或沿用授权', async (t) => {
  const f = await fixture(t)
  f.allow()
  await f.act('installDriver')
  const next = await f.anotherProject()
  const state = await next('state')
  const [info] = state.reusableDrivers
  assert.equal(info.id, manifest.id)
  assert.equal(info.path, undefined)
  assert.equal(state.driverPlugins?.length || 0, 0)
  const reuse = () => next('installDriver', { reuseKey: info.key })
  await assert.rejects(next('installDriver', { reuseKey: 'invalid' }))
  f.allow(false)
  assert.deepEqual(await reuse(), { cancelled: true })
  assert.equal((await next('state')).driverPlugins?.length || 0, 0)
  await rm(f.src, { recursive: true, force: true })
  f.allow()
  assert.equal((await reuse()).id, manifest.id)
  await assert.rejects(reuse())
  assert.equal((await next('state')).reusableDrivers.length, 0)
  await next('setPlugin', { pluginId: manifest.id, enabled: false })
  assert.equal((await f.scan()).sessions.length, 1)
  assert.equal(f.confirmations(), 3)
})

test('关闭网关时内置驱动和外部驱动都释放宿主资源', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-dispose-'))
  let disposed = 0
  const g = await openGateway({
    dir,
    nativeAdapters: {
      Codex: {
        discover: async () => [],
        dispose() {
          disposed++
        },
      },
    },
  })
  t.after(async () => {
    await g.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  await g.close()
  await g.close()
  assert.equal(disposed, 1)
})

test('native process packages are explicit, portable and never executed by check or pack', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kude-stdio-'))
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 3 }))
  const input = join(root, 'input'),
    output = join(root, 'dist')
  const cli = (...args) => exec(process.execPath, [resolve('sdk/cli.mjs'), ...args], { windowsHide: true })
  await cli('init', input, 'paper-test', '--process')
  const pkg = JSON.parse(await readFile(join(input, 'plugin.json'), 'utf8'))
  assert.equal(pkg.transport, 'process')
  await assert.rejects(cli('check', input))
  const m = { ...pkg, extension: 'manage', openSession: true, resumeSession: true, lifecycle: true }
  for (const change of [
    { extension: 'run' },
    { transport: 'registered' },
    { transport: undefined },
    { installer: 'custom' },
    { resumeSession: 'yes' },
    { entry: 'arbitrary.exe' },
  ]) {
    assert.throws(() => validateDriverManifest({ ...m, ...change }))
  }
  await writeFile(join(input, 'plugin.json'), JSON.stringify(m))
  await writeFile(join(input, 'driver.exe'), 'non-executable data')
  await writeFile(join(input, 'driver.mjs'), 'throw Error()')
  await cli('check', input)
  await assert.rejects(cli('probe', input))
  await cli('pack', input, output)
  assert.deepEqual((await readdir(output)).sort(), ['driver.exe', 'plugin.json'])
  assert.equal(await readFile(join(output, 'driver.exe'), 'utf8'), 'non-executable data')
  assert.deepEqual(JSON.parse(await readFile(join(output, 'plugin.json'), 'utf8')), validateDriverManifest(m))
})

test('插件图标随清单保留，只允许限定的几何路径与颜色', () => {
  const manifest = {
    schemaVersion: 1,
    id: 'quartz',
    label: 'Quartz',
    transport: 'process',
    shell: 'tools',
    version: '1.0.1',
  }
  const icon = [
    { path: 'M1 1h22v22H1Z', fill: ['#8899AA', '#112244'] },
    { path: 'M5 5h2v2H5Z', fill: '#ffffff' },
  ]
  assert.deepEqual(validateDriverManifest({ ...manifest, icon }).icon, icon)
  assert.equal(validateDriverManifest(manifest).icon, undefined)
  for (const v of [
    'icon.svg',
    null,
    [],
    Array(9).fill(icon[0]),
    [{ path: 'M0 0', fill: 'url(https://example.org)' }],
    [{ path: 'M0 0', onload: 'x' }],
    [{ path: 'M0 0<script>' }],
    [{ path: 'M' + '0'.repeat(8192) }],
  ]) {
    assert.throws(() => validateDriverManifest({ ...manifest, icon: v }))
  }
})
