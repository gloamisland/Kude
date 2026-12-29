// Exercise the files a user imports. All home paths point at a fresh test directory.
// Run only on local build output. --hosts additionally calls installed host CLIs.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { validateDriverManifest } from '../sdk/index.mjs'
const source = resolve(process.argv[2] || 'artifacts/driver-packages')
const install = process.argv.includes('--hosts')
const root = mkdtempSync(join(tmpdir(), 'kude-driver-'))
try {
  for (const id of ['codex', 'claude', 'deepseek']) {
    const dir = join(source, id)
    assert.deepEqual(readdirSync(dir).sort(), ['driver.exe', 'plugin.json'])
    const manifest = validateDriverManifest(JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8')))
    assert.equal(manifest.id, id)
    assert.ok(manifest.icon?.length, id + ' needs a bundled icon')
    const home = join(root, id),
      profile = join(home, 'dsh/profiles/desktop')
    mkdirSync(profile, { recursive: true })
    writeFileSync(
      join(profile, 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-desktop',
        private: true,
        dsh: { profile: { bundles: [] } },
        dependencies: {},
      }),
    )
    for (const file of ['cordis.yml', 'cordis.patch.yml']) writeFileSync(join(profile, file), '[]\n')
    const env = {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      PATH: install ? process.env.PATH : home,
      PATHEXT: process.env.PATHEXT,
      COMSPEC: process.env.COMSPEC,
      USERPROFILE: home,
      HOME: home,
      TEMP: home,
      TMP: home,
      LOCALAPPDATA: home,
      APPDATA: home,
      CODEX_HOME: join(home, 'codex'),
      CLAUDE_CONFIG_DIR: join(home, 'claude'),
      DSH_HOME: join(home, 'dsh'),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
    }
    // Require every bundled driver to work with the same public CLI as external plugins.
    const packed = join(home, 'sdk-output')
    const cli = fileURLToPath(new URL('../sdk/cli.mjs', import.meta.url))
    for (const args of [
      ['check', dir],
      ['pack', dir, packed],
      ['probe', packed, '--trust'],
    ]) {
      const result = spawnSync(process.execPath, [cli, ...args], {
        cwd: home,
        windowsHide: true,
        env,
        encoding: 'utf8',
        timeout: 15000,
      })
      assert.equal(result.status, 0, id + ' SDK ' + args[0] + ' ' + (result.error || result.stderr))
    }
    function call(method, params = {}, identity = id) {
      const frames = [
        {
          method: 'init',
          manifest: { ...manifest, id: identity },
          protocol: 1,
          isolated: true,
          paths: { root, home, app: home },
        },
        { method, params, key: 1 },
      ]
      const child = spawnSync(join(dir, 'driver.exe'), [], {
        cwd: home,
        windowsHide: true,
        env,
        encoding: 'utf8',
        timeout: 100000,
        input: frames.map((frame) => JSON.stringify(frame) + '\n').join(''),
      })
      assert.equal(child.status, 0, String(child.error || child.stderr))
      if (identity !== id) return assert.equal(child.stdout.trim(), '')
      const reply = JSON.parse(child.stdout)
      assert.equal(reply.key, 1)
      assert.equal(reply.ok, true, id + ' ' + method + ' ' + reply.error)
      return reply.result
    }
    call('discover', {}, id === 'codex' ? 'claude' : 'codex')
    assert.deepEqual(call('discover', { ids: null }), [])
    assert.match(call('icon-license'), /Copyright \(c\) 2023 LobeHub/)
    const folder = call('extension-folder')
    assert.equal(folder.state, 'folder')
    if (install) {
      assert.equal(call('extension-check').state, 'absent')
      for (let i = 0; i < 2; i++) {
        const result = call('extension-install')
        assert.equal(result.state, 'installed')
        assert.equal(result.version, folder.available)
      }
      assert.equal(call('extension-check').state, 'installed')
    }
    console.log(
      'OK',
      id,
      manifest.version,
      install ? 'installed twice' : 'embedded extension',
      folder.available,
    )
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 4 })
}
