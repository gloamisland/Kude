// The first and second instances are real packaged clients. The test process
// then acts as a newer requester using the on-disk protocol.
import { launchTauri, binary } from './tauri-test.mjs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
const home = await mkdtemp(join(tmpdir(), 'update-desktop-'))
const read = async (name) => JSON.parse(await readFile(join(home, 'desktop-' + name + '.json'), 'utf8'))
const until = async (check) => {
  for (let i = 0; i < 120; i++) {
    if (await check()) return
    await delay(100)
  }
  throw Error('Timed out waiting for handoff')
}
let app, nextClient
const previous = process.argv.includes('--previous')
const current = process.argv.includes('--dev')
  ? resolve('src-tauri/target/release/kude.exe')
  : binary
const original = previous ? resolve('release/AgentWorkspace-0.74.0-win-x64/AgentWorkspace.exe') : current
try {
  app = await launchTauri(home, original, {}, [], previous ? '0.74.0' : undefined)
  const page = app.page,
    owner = await read('owner')
  assert.equal(owner.protocol, 2)
  assert.equal(owner.pid, app.process().pid)
  await promisify(execFile)(original, [], {
    env: { ...process.env, TANDEM_HOME: home, TANDEM_SMOKE: '1' },
    windowsHide: true,
    timeout: 12000,
  })
  assert.deepEqual(await read('owner'), owner)
  assert.equal(app.process().exitCode, null)
  console.log('Repeated launch reused the running profile')
  const request = async () => {
    const id = randomUUID()
    const version = owner.version.replace(/\d+$/, (n) => String(Number(n) + 1))
    const temp = join(home, id)
    await writeFile(
      temp,
      JSON.stringify({
        id,
        nonce: owner.nonce,
        pid: process.pid,
        version,
        expires: Math.floor(Date.now() / 1000) + 300,
      }),
    )
    await rename(temp, join(home, 'desktop-request.json'))
    return async (status) =>
      until(async () => {
        const v = await read('response').catch(() => null)
        return v?.nonce === owner.nonce && v.id === id && v.status === status
      })
  }
  await page.getByRole('button', { name: '创建项目', exact: true }).click()
  const field = page.getByLabel('项目名称', { exact: true })
  await field.fill('升级前创建')
  await page.locator('html[data-workspace-update-ready="draft"]').waitFor()
  const response = await request()
  const notice = page.locator('.updateNotice')
  await response('pending')
  const inline = owner.version === '0.70.0' || owner.version === '0.72.0'
  if (inline) {
    await page.locator('dialog .updateNotice').waitFor()
    assert.equal(await notice.getByRole('button', { name: '立即更新' }).isDisabled(), true)
  } else {
    assert.equal(await notice.count(), 0)
    assert.equal(await field.inputValue(), '升级前创建')
    await page.keyboard.press('Escape')
    await page.locator('.floating .updateTrigger').click()
  }
  await notice.getByRole('button', { name: '暂不更新' }).click()
  await response('cancel')
  await notice.locator('[data-desktop-action=cancel-update]').waitFor({ state: 'detached' })
  if (!inline) {
    await page.getByRole('button', { name: '创建项目', exact: true }).click()
    await field.fill('升级前创建')
  }
  assert.equal(await field.inputValue(), '升级前创建')
  console.log('Deferral preserved the unsaved editor')
  await page.getByLabel('你的名字').fill('本机测试')
  let retry
  if (previous) {
    // The second request comes from the new binary itself. It waits on
    // the old instance until we save the project and explicitly accept.
    nextClient = launchTauri(home, current)
    nextClient.catch(() => {})
  } else retry = await request()
  if (previous) await until(async () => (await read('response').catch(() => null))?.status === 'pending')
  else await retry('pending')
  await page.locator('dialog').getByRole('button', { name: '创建项目', exact: true }).click()
  await page.getByRole('dialog', { name: '接入本机会话' }).getByRole('button', { name: '稍后接入' }).click()
  await page.locator('html[data-workspace-update-ready="ready"]').waitFor()
  if (!inline) await page.locator('.navFoot .updateTrigger').click()
  await page.getByRole('button', { name: /^(立即更新|重启更新)$/ }).click()
  if (retry) await retry('accept')
  await until(() => app.process().exitCode === 0)
  await app.close()
  app = await (nextClient || launchTauri(home, current))
  nextClient = undefined
  assert.notEqual((await read('owner')).pid, owner.pid)
  await app.page.getByRole('button', { name: '切换项目 · 升级前创建' }).waitFor()
  console.log('Confirmed handoff after saving, reopened the same project')
} finally {
  if (nextClient) await nextClient.then((a) => a.close()).catch(() => {})
  await app?.close()
  await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
}
