import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  chmodSync,
  readdirSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildInstaller } from '../scripts/build-installer.mjs'

export function testInstaller(source, sandbox) {
  const testId = 'KudeTest-' + randomUUID()
  const dir = join(sandbox, '测试 安装', testId)
  mkdirSync(dir, { recursive: true })
  const target = join(dir, 'setup.exe')
  const app = join(dir, 'Kude.exe')
  const uninstall = join(dir, 'uninstall.exe')
  const project = join(dir, 'data/project.txt')
  const options = { windowsVerbatimArguments: true, windowsHide: true, timeout: 60000 }
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + testId
  const install = (...args) => execFileSync(target, ['/S', ...args, '/D=' + dir], options)
  try {
    buildInstaller(source, '0.79.0', { target, testId })
    const newDir = join(dir, 'new folder', 'Kude')
    execFileSync(target, ['/S', '/D=' + newDir], options)
    assert.ok(existsSync(join(newDir, 'Kude.exe')))
    assert.ok(existsSync(join(newDir, 'data/.kude-local')))
    execFileSync(join(newDir, 'uninstall.exe'), ['/S', '_?=' + newDir], options)
    assert.ok(!existsSync(join(newDir, 'Kude.exe')))
    // An existing unrelated folder must not be claimed on first installation.
    const shared = join(dir, 'unrelated folder')
    mkdirSync(join(shared, 'data'), { recursive: true })
    writeFileSync(join(shared, 'data/notes.txt'), 'personal')
    execFileSync(target, ['/S', '/D=' + shared], options)
    assert.ok(!existsSync(join(shared, 'data/.kude-local')))
    execFileSync(join(shared, 'uninstall.exe'), ['/S', '_?=' + shared], options)
    assert.equal(readFileSync(join(shared, 'data/notes.txt'), 'utf8'), 'personal')
    writeFileSync(join(dir, 'data'), 'unrelated')
    assert.throws(() => install())
    assert.ok(!existsSync(app))
    rmSync(join(dir, 'data'))
    install()
    assert.deepEqual(readFileSync(app), readFileSync(join(source, 'Kude.exe')))
    assert.ok(existsSync(join(dir, 'resources/app/package.json')))
    writeFileSync(project, 'unchanged')
    rmSync(app)
    rmSync(uninstall)
    mkdirSync(join(dir, '0.78.0'))
    writeFileSync(join(dir, '0.78.0', 'Kude.exe'), 'legacy')
    writeFileSync(join(dir, 'installed.json'), '{"version":"0.78.0"}')
    execFileSync('reg.exe', ['add', key, '/v', 'DisplayVersion', '/d', '0.78.0', '/f'], options)
    install()
    assert.equal(readFileSync(project, 'utf8'), 'unchanged')
    assert.ok(!existsSync(join(dir, '0.79.0')))
    writeFileSync(app, 'damaged')
    install()
    assert.deepEqual(readFileSync(app), readFileSync(join(source, 'Kude.exe')))
    buildInstaller(source, '0.80.0', { target, testId })
    const resource = join(dir, 'resources/app/package.json')
    const extra = join(dir, 'resources/app/personal.txt')
    writeFileSync(extra, 'keep')
    writeFileSync(app, 'old binary')
    writeFileSync(resource, 'old resource')
    const previous = readdirSync(dir)
    const oldUninstaller = readFileSync(uninstall)
    const assertUnchanged = () => {
      assert.equal(readFileSync(app, 'utf8'), 'old binary')
      assert.equal(readFileSync(resource, 'utf8'), 'old resource')
      assert.deepEqual(readFileSync(uninstall), oldUninstaller)
      assert.equal(readFileSync(project, 'utf8'), 'unchanged')
      assert.deepEqual(readdirSync(dir), previous)
      assert.match(
        execFileSync('reg.exe', ['query', key, '/v', 'DisplayVersion'], options).toString(),
        /0\.79\.0/,
      )
    }
    const update = (env = process.env) => execFileSync(target, ['/S', '/UPDATE'], { ...options, env })
    chmodSync(resource, 0o444)
    try {
      assert.throws(
        () => update(),
        (err) => err.status > 0,
      )
      assert.throws(
        () => execFileSync(uninstall, ['/S', '_?=' + dir], options),
        (err) => err.status > 0,
      )
      assertUnchanged()
    } finally {
      chmodSync(resource, 0o666)
    }
    const locked = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        [
          '$h=[IO.File]::Open($env:KUDE_RESOURCE,"Open","Read","None")',
          'try { $p=Start-Process -FilePath $env:KUDE_SETUP -ArgumentList @("/S","/UPDATE") -WindowStyle Hidden -PassThru -Wait',
          'Write-Output $p.ExitCode } finally { $h.Dispose() }',
        ].join('; '),
      ],
      {
        windowsHide: true,
        timeout: 90000,
        encoding: 'utf8',
        env: { ...process.env, KUDE_RESOURCE: resource, KUDE_SETUP: target },
      },
    )
    assert.equal(locked.status, 0, locked.stderr)
    assert.match(locked.stdout.trim(), /^[1-9]\d*$/)
    assertUnchanged()
    assert.throws(
      () => update({ ...process.env, KUDE_TEST_FAIL_AFTER_SWAP: '1' }),
      (err) => err.status > 0,
    )
    assertUnchanged()
    update()
    assert.deepEqual(readFileSync(resource), readFileSync(join(source, 'resources/app/package.json')))
    assert.deepEqual(readFileSync(app), readFileSync(join(source, 'Kude.exe')))
    assert.match(
      execFileSync('reg.exe', ['query', key, '/v', 'DisplayVersion'], options).toString(),
      /0\.80\.0/,
    )
    assert.equal(readFileSync(project, 'utf8'), 'unchanged')
    const external = join(sandbox, testId + '-uninstall.exe')
    copyFileSync(uninstall, external)
    execFileSync(external, ['/S', '_?=' + dir], options)
    assert.ok(!existsSync(app))
    assert.ok(!existsSync(uninstall))
    assert.ok(!existsSync(join(dir, 'resources/app/package.json')))
    assert.equal(readFileSync(extra, 'utf8'), 'keep')
    assert.ok(existsSync(target))
    assert.equal(readFileSync(join(dir, '0.78.0', 'Kude.exe'), 'utf8'), 'legacy')
    assert.equal(readFileSync(project, 'utf8'), 'unchanged')
    // A personal file kept under resources must not prevent reusing the directory.
    writeFileSync(resource, 'not Kude')
    assert.throws(
      () => install(),
      (err) => err.status > 0,
    )
    assert.equal(readFileSync(resource, 'utf8'), 'not Kude')
    rmSync(resource)
    install()
    assert.equal(readFileSync(project, 'utf8'), 'unchanged')
    assert.equal(readFileSync(extra, 'utf8'), 'keep')
    execFileSync(external, ['/S', '_?=' + dir], options)
    assert.ok(!existsSync(app))
    console.log('NSIS install, rollback, upgrade, uninstall and reinstall passed')
  } finally {
    try {
      execFileSync('reg.exe', ['delete', key, '/f'], { ...options, stdio: 'ignore' })
    } catch {}
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const sandbox = mkdtempSync(join(tmpdir(), 'kude-installer-'))
  try {
    const source = join(sandbox, 'source')
    mkdirSync(join(source, 'resources/app'), { recursive: true })
    mkdirSync(join(source, 'resources/extensions/codex/plugins/kude'), { recursive: true })
    writeFileSync(join(source, 'resources/extensions/codex/plugins/kude/kude-host.exe'), 'test host')
    writeFileSync(join(source, 'Kude.exe'), 'test payload')
    writeFileSync(join(source, 'resources/app/package.json'), '{}')
    testInstaller(source, sandbox)
  } finally {
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 4 })
  }
}
