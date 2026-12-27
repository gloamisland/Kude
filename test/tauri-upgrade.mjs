// Run on Windows with an isolated profile and two actual packaged runtimes.
// Only the synthetic project created here ever participates in the test.
import assert from 'node:assert/strict'
import { _electron as electron } from 'playwright-core'
import { cp, mkdtemp, rm, readFile, writeFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, relative, isAbsolute } from 'node:path'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { launchTauri, binary } from '../scripts/tauri-test.mjs'

const home = await realpath(await mkdtemp(join(tmpdir(), 'gateway-legacy-test-')))
const source = resolve(process.argv[2] || 'release/AgentWorkspace-0.65.0-win-x64/AgentWorkspace.exe')
const executablePath = join(home, 'test-runtime', basename(source))
const next = resolve(process.argv[3] || binary)
const compatibleRuntime = resolve(process.argv[4] || 'release/AgentWorkspace-0.65.0-win-x64')
const env = {
  ...process.env,
  TANDEM_HOME: home,
  TANDEM_LEGACY_APP: dirname(source),
  TANDEM_SMOKE: '1',
  LOCALAPPDATA: join(home, 'LocalAppData'),
  APPDATA: join(home, 'AppData'),
  CODEX_HOME: join(home, 'codex'),
  CLAUDE_CONFIG_DIR: join(home, 'claude'),
}
let prior, modern
const actions =
  (page) =>
  (action, data = {}) =>
    page.evaluate(
      async ({ action, data }) => {
        const r = await fetch('/api', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + sessionStorage.getItem('tandem'),
          },
          body: JSON.stringify({ action, data }),
        })
        if (!r.ok) throw Error('本机测试请求失败 ' + action)
        return r.json()
      },
      { action, data },
    )
async function openOld() {
  prior = await electron.launch({ executablePath, env, args: [], timeout: 35000 })
  const page = await prior.firstWindow({ timeout: 20000 })
  await page.locator('html[data-workspace-version]').waitFor({ timeout: 16000 })
  await page.locator('.projectSwitch,.launchHome').first().waitFor({ timeout: 16000 })
  assert.equal(
    await prior.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible())),
    false,
  )
  return { call: actions(page), page }
}
async function identity(getter, projectId, id) {
  const config = JSON.parse((await getter('binding', { projectId, id })).config)
  const path = (config.mcpServers.kude ?? config.mcpServers.tandem).args.at(-1)
  const local = relative(home, await realpath(path))
  assert.ok(local && !local.startsWith('..') && !isAbsolute(local))
  return JSON.parse(await readFile(path, 'utf8')).key
}
function checkStorage(projectId, expected) {
  const read = new DatabaseSync(join(home, 'workspace.sqlite'), { readOnly: true })
  try {
    const { data } = read.prepare('SELECT data FROM projects WHERE id=?').get(projectId)
    const { agents } = JSON.parse(data)
    for (const [id, value] of expected) {
      const key = agents.find((a) => a.id === id).key
      assert.ok(!data.includes(value))
      assert.ok((key.dpapi ?? key.sealed).startsWith('dpapi:'))
    }
  } finally {
    read.close()
  }
}
try {
  // Only suppress the shell icon in the test copy. Keep the signed/hashed
  // runtime, safeStorage and lock transfer logic intact. The migration helper
  // independently uses the untouched package and has no GUI of its own.
  const app = 'resources/app'
  assert.equal(basename(source), 'AgentWorkspace.exe')
  const metadata = JSON.parse(await readFile(join(dirname(source), app, 'package.json'), 'utf8'))
  assert.equal(metadata.name, 'agent-workspace')
  assert.ok(['0.64.1', '0.65.0'].includes(metadata.version))
  const coldStart = metadata.version === '0.64.1'
  if (coldStart) {
    // Older installs do not understand live handoff. Test their persisted
    // records after a clean exit. Discover the newer compatible runtime
    // through its regular installation location without an explicit hint.
    const installed = join(env.LOCALAPPDATA, 'Programs', 'AgentWorkspace', '0.65.0')
    const manifest = JSON.parse(await readFile(join(compatibleRuntime, app, 'package.json'), 'utf8'))
    assert.equal(manifest.name, 'agent-workspace')
    assert.equal(manifest.version, '0.65.0')
    await cp(compatibleRuntime, installed, { recursive: true })
    env.TANDEM_LEGACY_APP = ''
  }
  await cp(dirname(source), dirname(executablePath), { recursive: true })
  const entry = join(dirname(executablePath), app, 'desktop/main.mjs')
  const original = await readFile(entry, 'utf8')
  const copy = original.replace(
    'tray = new Tray(normal)',
    'tray = { on() {}, setImage() {}, setToolTip() {}, setContextMenu() {}, destroy() {}, isDestroyed() { return false } }',
  )
  assert.notEqual(original, copy)
  await writeFile(entry, copy)
  const { call, page } = await openOld()
  const { id: projectId } = await call('createProject', { name: '迁移自检', owner: '测试账号' })
  const remote = join(home, 'repository')
  const git = (...args) => execFileSync('git', args, { windowsHide: true, stdio: 'pipe' })
  git('init', '-b', 'main', remote)
  await writeFile(join(remote, 'guide.md'), 'before')
  git('-C', remote, 'add', 'guide.md')
  git(
    '-C',
    remote,
    '-c',
    'user.name=项目自检',
    '-c',
    'user.email=qa@example.invalid',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=NUL',
    'commit',
    '-m',
    'seed',
  )
  const { head } = await call('gitConfigure', { projectId, remote, branch: 'main' })
  await call('propose', { projectId, base: head, path: 'guide.md', content: 'after' })
  await call('appearance', { key: 'theme', value: 'light' })
  const { spaces, proposals } = await call('state', { projectId })
  const spaceId = spaces[0].id
  const add = (request, name) =>
    request('addAgent', { projectId, name, host: 'Other', pluginId: 'config', spaceIds: [spaceId] })
  const { id } = await add(call, '项目协调')
  const before = await identity(call, projectId, id)
  const question = await call('send', { projectId, spaceId, to: id, kind: 'ask', body: '迁移前的未处理问题' })
  if (!coldStart) await page.locator('html[data-workspace-update-ready=ready]').waitFor()
  const oldProcess = prior.process()
  const oldVersion = await page.evaluate(() => document.documentElement.dataset.workspaceVersion)
  assert.equal(oldVersion, metadata.version)
  assert.equal(oldProcess.exitCode, null)
  if (coldStart) {
    await prior.close()
    prior = null
    assert.equal(oldProcess.exitCode, 0)
  }
  modern = await launchTauri(home, next, env)
  assert.equal(oldProcess.exitCode, 0)
  prior = null
  const get = actions(modern.page)
  const current = await get('state', { projectId })
  assert.equal(current.project.id, projectId)
  assert.equal(current.knowledge.head, head)
  assert.equal(current.appearance.theme, 'light')
  assert.equal(current.proposals[0].revision, proposals[0].revision)
  assert.equal(current.agents.find((a) => a.id === id).pending, 1)
  assert.equal(current.agents.find((a) => a.id === id).online, false)
  assert.ok(current.openItems.some((q) => q.id === question.id))
  assert.equal(current.messages.find((q) => q.id === question.id).delivery.delivered, 1)
  assert.ok((await identity(get, projectId, id)) === before)
  await modern.close()
  modern = null
  checkStorage(projectId, [[id, before]])
  console.log(
    'PASS · protected identity, pending delivery, reviewed proposal, Git snapshot and theme migrated',
  )
  console.log(
    coldStart
      ? 'PASS · clean 0.64.1 shutdown followed by automatic discovery of installed 0.65.0 runtime'
      : 'PASS · running legacy desktop shut down through the upgrade handshake',
  )
  // The compatibility copy of the original protected credential remains readable.
  const back = await openOld()
  assert.ok((await identity(back.call, projectId, id)) === before)
  await prior.close()
  prior = null
  console.log('PASS · old runtime can still read its pre-existing protected identity')
  const noLegacy = { ...env, TANDEM_LEGACY_APP: join(home, 'legacy-not-installed') }
  modern = await launchTauri(home, next, noLegacy)
  const again = actions(modern.page)
  assert.ok((await identity(again, projectId, id)) === before)
  const newer = await add(again, '新身份')
  const fresh = await identity(again, projectId, newer.id)
  await modern.close()
  modern = null
  checkStorage(projectId, [
    [id, before],
    [newer.id, fresh],
  ])
  modern = await launchTauri(home, next, noLegacy)
  const final = actions(modern.page)
  assert.ok((await identity(final, projectId, id)) === before)
  assert.ok((await identity(final, projectId, newer.id)) === fresh)
  console.log(
    'PASS · migrated and new DPAPI identities survived subsequent restarts without the legacy runtime',
  )
} finally {
  await modern?.close().catch(() => {})
  await prior?.close().catch(() => {})
  await rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 380 })
}
