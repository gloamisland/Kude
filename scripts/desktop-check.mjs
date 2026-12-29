// Exercise the packaged client without a debugger. Only a loaded renderer with
// no pending work can accept the native handoff. No application files are changed.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const { version } = JSON.parse(await readFile('package.json', 'utf8'))
await promisify(execFile)(process.execPath, ['scripts/driver-check.mjs', process.argv[2] || 'release'], {
  windowsHide: true,
  timeout: 15000,
})
for (const edition of ['win-x64', 'win-x64-lite']) {
  const binary = resolve(process.argv[2] || 'release', 'Kude-' + version + '-' + edition, 'Kude.exe')
  const home = await mkdtemp(join(tmpdir(), 'kude-desktop-'))
  const read = (file) =>
    readFile(join(home, file + '.json'), 'utf8')
      .then(JSON.parse)
      .catch(() => null)
  const env = {
    ...process.env,
    TANDEM_HOME: home,
    TANDEM_SMOKE: '1',
    TANDEM_BENCHMARK: '1',
    CODEX_HOME: join(home, 'codex'),
    CLAUDE_CONFIG_DIR: join(home, 'claude'),
  }
  // The full edition must work on a new Windows account. Do not let the
  // builder's Node installation hide missing desktop resources.
  {
    for (const key of Object.keys(env)) if (/^path$/i.test(key)) delete env[key]
    const system = process.env.SystemRoot
    env.PATH = [system, join(system, 'System32'), join(system, 'System32', 'Wbem')].join(';')
  }
  delete env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
  const client = spawn(binary, ['--island'], { env, windowsHide: true, stdio: 'ignore' })
  const closed = once(client, 'exit')
  const wait = (ms) => Promise.race([closed, delay(ms, null, { ref: false })])
  try {
    let owner
    for (let i = 0; i < 300 && client.exitCode == null; i++) {
      owner = await read('desktop-owner')
      if (owner) break
      await delay(100)
    }
    assert.equal(owner?.pid, client.pid, 'Desktop did not finish startup')
    assert.equal(owner.version, version)
    assert.equal(owner.protocol, 2)
    const endpoint = await read('endpoint')
    assert.equal(endpoint?.pid, client.pid, 'The Rust desktop must own the gateway listener')
    const store = join(home, 'agent-drivers')
    const seeds = join(dirname(binary), 'resources/drivers')
    const ids = (await readdir(seeds)).sort()
    assert.deepEqual((await readdir(store)).sort(), ids)
    for (const id of ids) {
      const versions = await readdir(join(store, id))
      assert.equal(versions.length, 1, 'one active version per driver')
      const dir = join(store, id, versions[0])
      const manifest = JSON.parse(await readFile(join(dir, 'plugin.json'), 'utf8'))
      assert.equal(manifest.id, id)
      assert.ok(
        (await readFile(join(dir, 'driver.exe'))).equals(await readFile(join(seeds, id, 'driver.exe'))),
      )
    }
    console.log(edition, 'verified installed drivers', ids.join(', '))
    const page = await fetch('http://127.0.0.1:' + endpoint.port + '/', { signal: AbortSignal.timeout(5000) })
    assert.equal(page.status, 200)
    assert.match(await page.text(), /<script\b/)
    await promisify(execFile)(binary, [], { env, timeout: 15000, windowsHide: true })
    assert.equal((await read('desktop-owner'))?.pid, client.pid)
    assert.equal((await read('endpoint'))?.pid, endpoint.pid)
    console.log(edition, 'started and reused its desktop and gateway')
    // Allow cold WebView2 profiles to initialize before sending the same
    // version negotiation as a newer client. Never accept a timeout or cancel.
    await delay(process.env.GITHUB_ACTIONS ? 12000 : 5000)
    const id = randomUUID()
    const request = {
      id,
      nonce: owner.nonce,
      pid: process.pid,
      version: version.replace(/\d+$/, (n) => String(Number(n) + 1)),
      expires: Math.floor(Date.now() / 1000) + 120,
    }
    await writeFile(join(home, id), JSON.stringify(request))
    await rename(join(home, id), join(home, 'desktop-request.json'))
    const result = await wait(15000)
    const reply = await read('desktop-response')
    assert.equal(reply?.id, id)
    assert.equal(reply?.status, 'accept', 'The renderer did not approve idle handoff')
    assert.deepEqual(result, [0, null])
    console.log(edition, 'renderer confirmed idle state and completed handoff')
  } finally {
    if (client.exitCode == null) {
      await writeFile(join(home, 'benchmark-stop'), 'stop')
      await wait(12000)
    }
    if (client.exitCode != null)
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 })
  }
}
