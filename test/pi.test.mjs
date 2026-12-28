import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { mkdirSync, copyFileSync, mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { openGateway } from '../gateway/index.mjs'
import extension from '../gateway/pi.js'

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-bridge-'))
  const previous = process.env.TANDEM_HOME
  process.env.TANDEM_HOME = dir
  const g = await openGateway({ dir })
  t.after(async () => {
    await g.close()
    if (previous === undefined) delete process.env.TANDEM_HOME
    else process.env.TANDEM_HOME = previous
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const { id: projectId } = await g.action('createProject', { name: '排期', owner: '开发' })
  const call = (name, extra) => g.action(name, { projectId, ...extra })
  const { spaces } = await call('state')
  const add = (host) => call('addAgent', { name: host, host, role: '开发', spaceIds: [spaces[0].id] })
  const { id } = await add('Other')
  const offer = (cancel) => call('piConnect', { id, cancel })
  return { dir, call, add, id, offer }
}
function host(load = extension) {
  const registrations = new Map()
  let handler, close
  const ui = { select: async (_, options) => options[0], confirm: async () => true, notify: () => {} }
  load({
    on(event, f) {
      if (event === 'session_shutdown') close = f
    },
    registerCommand(name, options) {
      assert.equal(name, 'workspace')
      handler = options.handler
    },
    registerMcpServer(name, config) {
      registrations.set(name, config)
    },
    unregisterMcpServer(name) {
      registrations.delete(name)
    },
  })
  return { ui, run: () => handler('', { hasUI: true, ui }), close, registrations }
}
test('Pi only connects the selected identity, then the real stdio bridge returns project context', async (t) => {
  const { dir, offer } = await fixture(t)
  const binary = process.env.KUDE_TEST_BRIDGE
  let load = extension
  if (binary) {
    const folder = join(dir, 'resources', 'app', 'gateway')
    mkdirSync(folder, { recursive: true })
    copyFileSync(binary, join(dir, 'Kude.exe'))
    const mod = join(folder, 'pi.mjs')
    copyFileSync(new URL('../gateway/pi.js', import.meta.url), mod)
    load = (await import(pathToFileURL(mod).href)).default
  }
  const first = host(load),
    other = host(load)
  await first.run()
  assert.equal(first.registrations.size, 0)
  const { until } = await offer(false)
  assert.ok(until > Date.now())
  const folder = join(dir, 'host-links', 'pi')
  const pending = JSON.parse(readFileSync(join(folder, readdirSync(folder)[0]), 'utf8'))
  assert.deepEqual(Object.keys(pending).sort(), ['generation', 'id', 'label', 'token', 'until', 'version'])
  await Promise.all([first.run(), other.run()])
  assert.equal(first.registrations.size + other.registrations.size, 1)
  const winner = first.registrations.size ? first : other
  const { command, args } = Array.from(winner.registrations.values())[0]
  assert.equal(command, binary ? join(dir, 'Kude.exe') : process.execPath)
  if (binary) assert.equal(args[0], '--mcp-stdio')
  const child = spawn(command, args, { windowsHide: true })
  let result = ''
  child.stdout.on('data', (s) => (result += s))
  const exited = once(child, 'exit')
  child.stdin.end(
    [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/call', params: { name: 'project_context' } },
    ]
      .map((m) => JSON.stringify({ jsonrpc: '2.0', ...m }))
      .join('\n') + '\n',
  )
  assert.equal((await exited)[0], 0)
  const context = JSON.parse(result.trim().split('\n').map(JSON.parse).at(-1).result.content[0].text)
  assert.equal(context.project, '排期')
  winner.close()
  assert.equal(winner.registrations.size, 0)
})
test('Pi rejects cancelled offers, stale selections, switched sessions and unrelated host identities', async (t) => {
  const { offer, add, call, id } = await fixture(t)
  const h = host()
  await offer(false)
  await offer(true)
  await h.run()
  assert.equal(h.registrations.size, 0)
  await offer(false)
  h.ui.select = async (_, opts) => {
    await offer(false)
    return opts[0]
  }
  await h.run()
  assert.equal(h.registrations.size, 0)
  h.ui.select = async (_, opts) => {
    h.close()
    return opts[0]
  }
  await h.run()
  assert.equal(h.registrations.size, 0)
  await assert.rejects(call('piConnect', { id, participationVersion: 'stale' }), /变化/)
  const codex = await add('Codex')
  await assert.rejects(call('piConnect', { id: codex.id }), /不可用/)
})
