import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { marketplace, harnessIndex } from '../scripts/plugin-marketplace.mjs'
import { buildPluginArchives, pluginArchives } from '../scripts/plugin-archives.mjs'

test('one catalog contains both installable marketplaces and a pinned standalone Harness bundle', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kude-plugins-'))
  t.after(() => rm(dir, { force: true, recursive: true, maxRetries: 3 }))
  const root = await marketplace(dir)
  const json = async (name) => JSON.parse(await readFile(join(root, name), 'utf8'))
  for (const host of ['claude', 'codex']) {
    const prefix = host === 'codex' ? '.agents/plugins' : '.claude-plugin'
    const catalog = await json(prefix + '/marketplace.json')
    const source = catalog.plugins[0].source
    const path = source.path || source
    assert.equal(path, './plugins/' + host)
    assert.equal((await json(path + '/.' + host + '-plugin/plugin.json')).name, 'kude')
    await json(path + '/.mcp.json')
    await readFile(join(root, path, 'sdk/client.mjs'))
  }
  const agent = await import(pathToFileURL(join(root, 'plugins/deepseek-harness/index.mjs')))
  assert.equal(typeof agent.connect, 'function')
  const git = (...args) =>
    execFileSync(
      'git',
      ['-C', root, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { windowsHide: true, encoding: 'utf8' },
    ).trim()
  git('init', '--quiet')
  git('add', '-f', '.')
  git('commit', '-qm', 'fixture', '--no-gpg-sign')
  await writeFile(join(root, 'plugins/deepseek-harness/package.json'), '{}')
  const index = harnessIndex(root, 'https://github.com/example/catalog')
  const v = index.plugins[0].versions[0]
  assert.match(v.version, /^\d+\.\d+\.\d+$/)
  assert.equal(v.source.commit, git('rev-parse', 'HEAD'))
  assert.equal(v.source.path, 'plugins/deepseek-harness')
  assert.throws(() => harnessIndex(root, 'file:///private'))
})

test('standalone packages preserve host manifests and ship only fresh files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kude-zips-'))
  t.after(() => rm(dir, { force: true, recursive: true, maxRetries: 3 }))
  await writeFile(join(dir, 'unrelated.txt'), 'never include')
  const hashes = await buildPluginArchives(dir)
  assert.equal(hashes.length, 3)
  assert.deepEqual(
    hashes.map((line) => line.split('  ')[1]),
    pluginArchives,
  )
})
