import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { plugins, catalog, pluginForAgent, validateManifest, connectionOptions } from '../gateway/plugins.mjs'
import { openGateway } from '../gateway/index.mjs'
const manifest = { schemaVersion: 1, id: 'editor-demo', label: '编辑器', format: 'config' }

test('插件目录与新建会话只展示当前设备可用的启动方式', () => {
  const desktop = plugins.find((p) => p.id === 'codex')
  assert.equal(connectionOptions(desktop).desktop, false)
  assert.equal(connectionOptions(desktop, { desktopPlugins: [desktop.id] }).desktop, true)
  assert.equal(connectionOptions(desktop, { canInstallDrivers: true }).desktop, false)
  assert.equal(connectionOptions(desktop).terminal, false)
  assert.equal(connectionOptions(desktop, { canLaunch: true }).terminal, true)
  const imported = catalog([manifest]).at(-1)
  assert.deepEqual(connectionOptions(imported, { canLaunch: true, canInstallDrivers: true }), {
    configure: true,
    notify: false,
    discover: false,
    extension: false,
    terminal: false,
    desktop: false,
  })
})

test('one catalog distinguishes executable drivers, session extensions and configuration profiles', () => {
  assert.ok(Object.isFrozen(plugins))
  assert.deepEqual(
    plugins.filter((p) => p.capabilities.includes('discover')).map((p) => p.id),
    ['codex', 'claude', 'deepseek'],
  )
  assert.equal(pluginForAgent({ host: 'Other' }).id, 'config')
  assert.equal(pluginForAgent({ host: 'Codex', pluginId: 'pi' }), undefined)
  assert.equal(pluginForAgent({ host: 'Claude Code' }).id, 'claude')
  for (const patch of [
    { command: 'shell' },
    { capabilities: ['discover'] },
    { driver: 'codex' },
    { desktopUrl: 'https://invalid/' },
    { id: 'codex' },
    { format: 'claude' },
    { id: 'constructor' },
    { schemaVersion: 2 },
    { label: 'a\nb' },
  ])
    assert.throws(() => validateManifest({ ...manifest, ...patch }))
  assert.throws(() => catalog([{ ...manifest, label: 'Codex' }]))
  const custom = catalog([manifest]).at(-1)
  assert.equal(custom.builtin, false)
  assert.deepEqual(custom.capabilities, ['mcp'])
  assert.equal(custom.host, 'Other')
  assert.equal(typeof custom.render, 'function')
})

test('plugin changes are project-local and enforced before discovery, pairing, launch and after restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-plugins-'))
  let scans = 0
  const id = randomUUID()
  const nativeAdapters = {
    Codex: {
      async discover() {
        scans++
        return [{ id, title: 'local', available: true }]
      },
    },
  }
  let g = await openGateway({ dir, nativeAdapters })
  t.after(async () => {
    await g.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const { id: projectId } = await g.action('createProject', { name: '甲', owner: '测试' })
  const call = (name, d = {}) => g.action(name, { projectId, ...d })
  const spaceId = (await call('state')).spaces[0].id
  const add = (host, pluginId) => call('addAgent', { name: '服务', spaceIds: [spaceId], host, pluginId })
  const before = await call('discoverSessions', { spaceId })
  assert.equal(before.sessions.length, 1)
  await call('setPlugin', { pluginId: 'codex', enabled: false })
  assert.equal((await call('discoverSessions', { spaceId })).sessions.length, 0)
  assert.equal(scans, 1)
  await assert.rejects(
    call('bindSessions', { spaceId, items: [{ name: '服务', key: before.sessions[0].key }] }),
  )
  await assert.rejects(add('Codex', 'codex'))
  await assert.rejects(add('Codex', 'config'))
  await assert.rejects(call('setPlugin', { pluginId: 'config', enabled: false }))
  await assert.rejects(call('removePlugin', { pluginId: 'claude' }))
  await call('addPlugin', { manifest })
  await assert.rejects(call('addPlugin', { manifest }))
  await call('removePlugin', { pluginId: manifest.id })
  await assert.rejects(add('Other', manifest.id))
  await call('addPlugin', { manifest })
  const { id: agentId } = await add('Other', manifest.id)
  await assert.rejects(call('setPlugin', { pluginId: manifest.id, enabled: false }), /关联/)
  await assert.rejects(call('removePlugin', { pluginId: manifest.id }), /关联/)
  await assert.rejects(call('piConnect', { id: agentId }))
  await assert.rejects(call('createPairing', { id: agentId }))
  await assert.rejects(call('launchAgent', { id: agentId }))
  const { id: second } = await g.action('createProject', { name: '乙', owner: '测试' })
  assert.deepEqual((await g.action('state', { projectId: second })).localPlugins, [])
  await g.close()
  g = await openGateway({ dir, nativeAdapters })
  const state = await call('state')
  assert.deepEqual(state.localPlugins, [manifest])
  assert.deepEqual(state.disabledPlugins, ['codex'])
  assert.equal(state.agents.find((a) => a.id === agentId).pluginId, manifest.id)
  assert.ok((await call('binding', { id: agentId })).config)
  await call('setPlugin', { pluginId: 'codex', enabled: true })
  assert.equal((await call('discoverSessions', { spaceId })).sessions.length, 1)
})
