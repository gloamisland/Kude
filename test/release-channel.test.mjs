import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parse } from 'yaml'
import {
  assets,
  editions,
  preview,
  channel,
  digest,
  manifest,
  tag,
  version,
  zip,
} from '../scripts/release-channel.mjs'
import { checkPrevious, publish } from '../scripts/release-publish.mjs'

test('release identity binds project, version and signing key', () => {
  const key = Buffer.from('untrusted comment: test\nRW' + 'A'.repeat(54)).toString('base64')
  const config = channel('example/demo', key)
  assert.equal(config.feed, preview ? 'https://api.github.com/repos/example/demo/releases' : 'https://github.com/example/demo/releases/latest/download/latest.json')
  assert.equal(
    config.url,
    'https://github.com/example/demo/releases/download/' + tag + '/Kude-' + version + '-win-x64.zip',
  )
  assert.throws(() => channel('example/demo?test', key))
  assert.throws(() => channel('example/demo', 'bad key'))
  assert.throws(() =>
    manifest(config, Buffer.from('test\ntest\ntrusted comment: test\tversion:0.0.0').toString('base64')),
  )
  const previous = { version: '0.0.0', kude_key_id: config.keyId }
  checkPrevious(previous, config)
  assert.throws(() => checkPrevious({ ...previous, version }, config))
  assert.throws(() => checkPrevious({ ...previous, version: '999.0.0' }, config))
  assert.throws(() => checkPrevious({ ...previous, kude_key_id: 'changed' }, config))
})

test('manual runs cannot sign with release secrets or publish', () => {
  const workflow = parse(readFileSync('.github/workflows/release.yml', 'utf8'))
  assert.deepEqual(Object.keys(workflow.on), ['push', 'workflow_dispatch'])
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  const { build, sign, publish } = workflow.jobs
  assert.equal(sign.needs, 'build')
  assert.deepEqual(publish.needs, ['build', 'sign'])
  assert.equal(sign.if, "github.event_name == 'push' && (startsWith(github.ref, 'refs/tags/v') || startsWith(github.ref, 'refs/tags/preview-v'))")
  assert.ok(publish.if.includes("github.event_name == 'push' && needs.build.result == 'success'"))
  assert.ok(publish.if.includes("needs.sign.result == 'success' &&"))
  assert.ok(!publish.if.includes("skipped"))
  assert.equal(assets.filter((file) => /\.(sig|json)$/.test(file)).length, 4)
  assert.ok(build.steps.some(step => step.run?.includes('npm run package:online')))
  assert.ok(sign.steps.some(step => step.run === 'npm run verify:channel'))
  assert.equal(sign.environment, 'release-signing')
  assert.deepEqual(publish.permissions, { contents: 'write' })
  assert.doesNotMatch(JSON.stringify([build, publish]), /secrets\./)
  assert.equal(sign.steps.filter((step) => JSON.stringify(step).includes('secrets.')).length, 1)
  for (const job of [build, sign, publish])
    for (const step of job.steps) if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/)
})

test('publish rechecks the tag and never promotes a partial or changed draft', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kude-mock-draft-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = channel(
    'example/demo',
    Buffer.from('untrusted comment: test\nRW' + 'A'.repeat(54)).toString('base64'),
  )
  assert.deepEqual(
    assets.filter((name) => name.endsWith('.zip')).sort(),
    ['relay', 'site', 'source', 'win-x64', 'win-x64-lite'].map((kind) => 'Kude-' + version + '-' + kind + '.zip').sort(),
  )
  const sums = []
  for (const file of assets.filter((x) => /\.(zip|exe)$/.test(x))) {
    writeFileSync(join(dir, file), file)
    sums.push(digest(join(dir, file)) + '  ' + file)
  }
  writeFileSync(
    join(
      dir,
      assets.find((x) => x.endsWith('.txt')),
    ),
    sums.join('\n'),
  )
  // Metadata fixture only. The actual signature check runs in Tauri over loopback HTTPS.
  const signature = Buffer.from('test\ntest\ntrusted comment: test\tversion:' + version).toString('base64')
  for (const { file, feed } of editions) {
    writeFileSync(join(dir, file + '.sig'), signature)
    writeFileSync(join(dir, feed), JSON.stringify(manifest(config, signature, file)))
  }
  for (const mode of ['ok', 'partial', 'changed', 'moved', 'exists']) {
    const calls = []
    const run = (cmd, sub, ...args) => {
      if (cmd === 'api') {
        if (sub.endsWith('/releases/tags/' + tag)) return JSON.stringify({ prerelease: true })
        if (sub.endsWith('/releases/latest')) return JSON.stringify({ tag_name: tag })
        return JSON.stringify({
          object: {
            type: 'commit',
            sha: mode === 'moved' && calls.includes('download') ? 'new' : 'original',
          },
        })
      }
      assert.equal(cmd, 'release')
      calls.push(sub)
      if (sub === 'list') return JSON.stringify(mode === 'exists' ? [{ tagName: tag }] : [])
      if (sub === 'create') {
        assert.ok(args.includes('--draft') && args.includes('--verify-tag'))
        assert.deepEqual(
          args.slice(-assets.length),
          assets.map((name) => join(dir, name)),
        )
      }
      if (sub === 'download') {
        const target = args.at(-1)
        cpSync(dir, target, {
          recursive: true,
          filter: (file) => mode !== 'partial' || !file.endsWith('.exe'),
        })
        if (mode === 'changed') writeFileSync(join(target, zip), 'changed')
      }
      if (sub === 'edit')
        assert.ok(
          args.includes('--draft=false') &&
            (preview
              ? args.includes('--prerelease') && args.includes('--latest=false') && !args.includes('--latest')
              : args.includes('--latest')),
        )
    }
    const act = () => publish(run, dir, 'example/demo', 'original', config)
    if (mode === 'ok') {
      act()
      assert.deepEqual(calls, ['list', 'create', 'download', 'edit'])
    } else {
      assert.throws(act)
      assert.ok(!calls.includes('edit'))
      if (mode === 'exists') assert.deepEqual(calls, ['list'])
    }
  }
})
