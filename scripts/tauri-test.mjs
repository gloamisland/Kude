// Only connect to the WebView2 runtime spawned by this fixture. Never a user's profile.
import { chromium } from 'playwright-core'
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

const { version } = JSON.parse(await readFile('package.json', 'utf8'))
export const binary = resolve('release', 'Kude-' + version + '-win-x64', 'Kude.exe')
export async function launchTauri(
  home,
  executable = binary,
  extra = {},
  args = [],
  expectedVersion = version,
) {
  await mkdir(home, { recursive: true })
  const relativeHome = relative(await realpath(tmpdir()), await realpath(home))
  assert.ok(relativeHome && !relativeHome.startsWith('..') && !isAbsolute(relativeHome))
  const reserve = createServer()
  reserve.listen(0, '127.0.0.1')
  await once(reserve, 'listening')
  const port = reserve.address().port
  await new Promise((done) => reserve.close(done))
  const marker = join(home, 'benchmark-stop')
  await rm(marker, { force: true })
  const proc = spawn(executable, args, {
    windowsHide: true,
    env: {
      ...process.env,
      ...extra,
      TANDEM_HOME: home,
      TANDEM_SMOKE: '1',
      TANDEM_BENCHMARK: '1',
      CLAUDE_CONFIG_DIR: join(home, 'claude'),
      CODEX_HOME: join(home, 'codex'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        '--remote-debugging-address=127.0.0.1 --remote-debugging-port=' +
        port +
        ' --disable-renderer-backgrounding --disable-background-timer-throttling --disable-backgrounding-occluded-windows',
    },
  })
  let browser,
    stderr = ''
  proc.stderr.on('data', (d) => {
    stderr += d.toString()
  })
  const closed = once(proc, 'exit')
  const close = async () => {
    if (proc.exitCode == null) await writeFile(marker, 'stop')
    await Promise.race([
      closed,
      delay(12000, undefined, { ref: false }).then(() => {
        throw Error('Tauri client did not close')
      }),
    ])
    await browser?.close().catch(() => {})
    assert.equal(proc.exitCode, 0)
  }
  try {
    const end = Date.now() + 35000
    const addr = 'http://127.0.0.1:' + port
    while (Date.now() < end) {
      if (proc.exitCode !== null)
        throw Error('Tauri startup failed ' + proc.exitCode + ' ' + stderr.replace(/#session=[^ ]+/g, ''))
      if (!browser) {
        const res = await fetch(addr + '/json/version').catch(() => null)
        if (res?.ok) browser = await chromium.connectOverCDP(addr, { timeout: 9000 })
      }
      const endpoint = await readFile(join(home, 'endpoint.json'), 'utf8')
        .then(JSON.parse)
        .catch(() => null)
      const page =
        endpoint &&
        browser
          ?.contexts()
          .flatMap((c) => c.pages())
          .find((p) => p.url().startsWith('http://127.0.0.1:' + endpoint.port + '/'))
      if (page) {
        page.setDefaultTimeout(11500)
        await page.locator('.projectSwitch,.launchHome').first().waitFor({ timeout: 18000 })
        const result = await page.waitForFunction(
          () =>
            document.documentElement.dataset.workspaceVersion || document.documentElement.dataset.nativeError,
        )
        assert.equal(await result.jsonValue(), expectedVersion, 'Tauri command bridge is unavailable')
        return { page, process: () => proc, browser, close }
      }
      await delay(120)
    }
    throw Error('Timed out waiting for the isolated local webview')
  } catch (e) {
    await close().catch(() => {})
    throw e
  }
}
