// Local acceptance test. Neither the test gateways nor the browser use saved profiles.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { build } from 'vite'
import { chromium } from 'playwright-core'
import { openGateway } from '../gateway/index.mjs'
import { createRelay } from '../relay/server.mjs'

test('投递详情可逐条核对待发补充，再返回原消息决定是否停投', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-followup-ui-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const open = (who) => openGateway({ dir: join(dir, who), demo: false })
  let a, b, browser
  t.after(async () => {
    await browser?.close()
    await Promise.all([a?.close(), b?.close()])
    await relay.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  a = await open('a')
  b = await open('b')
  const { id: projectId } = await a.action('createProject', { name: '开发者平台', owner: '小林' })
  const act = (op, data = {}) => a.action(op, { projectId, ...data })
  const { invite } = await act('hostProject', { url: relay.url })
  await a.close()
  await cp(join(dir, 'a'), join(dir, 'alternate'), { recursive: true })
  a = await open('a')
  await b.action('joinProject', { url: relay.url, owner: '小陈', invite })
  const { project, spaces } = await b.action('state', { projectId })
  const spaceId = spaces[0].id
  const to = project.humanId
  async function presence(online) {
    const end = performance.now() + 8000
    while ((await act('state')).agents.find((p) => p.id === to)?.gatewayOnline !== online) {
      assert.ok(performance.now() < end, '等待临时网关在线状态更新')
      await wait(25)
    }
  }
  await presence(true)
  await b.close()
  await presence(false)
  const body = '确认切换前旧密钥有效吗？'
  const root = await act('send', { to, spaceId, body, kind: 'ask' })
  const child = await act('send', { to, spaceId, parentId: root.id, body: '请核对接口说明', kind: 'reply' })
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const { page, errors } = await workspacePage(browser, a)
  await page.goto(a.url)
  await page.locator('.nav').getByTitle('工作台', { exact: true }).click()
  await page.evaluate((projectId) => {
    window.dispatchEvent(new CustomEvent('workspace:offers', { detail: { projectId, action: 'queued' } }))
  }, projectId)
  await page.locator('.inboxTabs button[aria-pressed=true]').filter({ hasText: '投递队列' }).waitFor()
  await page.locator('.inboxRows button.task').filter({ hasText: body }).click()
  await page
    .locator('.inboxPreview')
    .getByRole('button', { name: /投递详情/ })
    .first()
    .click()
  const dialog = page.getByRole('dialog', { name: '投递详情', exact: true })
  const button = (name) => dialog.getByRole('button', { name, exact: true })
  const stop = async () => {
    await button('取消投递').click()
    await button('确认取消投递').click()
    await dialog.getByText(/已停止本机对此收件人/).waitFor()
  }
  await button('查看待发补充').waitFor()
  assert.equal(await button('取消投递').count(), 0)
  await page.setViewportSize({ width: 390, height: 844 })
  await button('查看待发补充').click()
  await dialog.getByText(child.body, { exact: true }).waitFor()
  await stop()
  await button('返回原消息的投递详情').click()
  await dialog.getByText(body, { exact: true }).waitFor()
  assert.equal((await act('deliveryDetails', { id: child.id })).status, 'cancelled')
  assert.equal((await act('deliveryDetails', { id: root.id })).status, 'queued')
  await stop()
  assert.equal((await act('deliveryDetails', { id: root.id })).status, 'cancelled')
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 1200, height: 780 })
  await page.locator('.roomLink').filter({ hasText: '综合讨论' }).click()
  const privateDraft = '只在原设备可见的未发送草稿'
  await page.locator('#compose').fill(privateDraft)
  await page.locator('.draftsLink').click()
  await page.locator('.draftEntry').getByText(privateDraft).waitFor()
  b = await open('alternate')
  await page.locator('.gatewayStatus').filter({ hasText: '本机已暂停' }).waitFor()
  await page.getByText('此设备的团队连接已暂停').waitFor()
  assert.equal(await page.locator('.draftsLink, .draftEntry, #compose, .feed').count(), 0)
  assert.equal(await page.getByText(privateDraft).count(), 0)
  assert.equal(await page.getByText(body).count(), 0)
  await page.locator('.gatewayStatus').click()
  const switchHere = page.getByRole('button', { name: '切回此设备', exact: true })
  await switchHere.click()
  await page.locator('.projectPreferences').getByText('取消', { exact: true }).click()
  assert.equal((await b.action('state', { projectId })).relay.status, 'online')
  await switchHere.click()
  await page.locator('.projectPreferences').screenshot({ path: 'artifacts/switch-connection.png' })
  await page.getByRole('button', { name: '确认断开另一端并切回' }).click()
  await page
    .locator('.connState.active')
    .filter({ hasText: /^在线$/ })
    .waitFor()
  assert.equal((await act('state')).relay.status, 'online')
  assert.equal((await b.action('state')).relay.replaced, true)
  await page.locator('.draftsLink').click()
  await page
    .locator('.draftEntry')
    .filter({ hasText: privateDraft })
    .getByRole('button', { name: '继续编辑' })
    .click()
  await page.locator('#compose').waitFor()
  assert.equal(await page.locator('#compose').inputValue(), privateDraft)
  assert.deepEqual(errors, [])
})

async function workspacePage(browser, a) {
  const bundle = await build({ build: { write: false }, logLevel: 'error' })
  const assets = new Map(bundle.output.map((item) => [item.fileName, item.code ?? item.source]))
  const page = await browser.newPage({ viewport: { width: 1200, height: 780 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== a.origin) return route.abort()
    if (url.pathname === '/api') return route.continue()
    const file = url.pathname.slice(1) || 'index.html'
    if (!assets.has(file)) return route.fulfill({ status: 404 })
    const contentType = file.endsWith('.html')
      ? 'text/html'
      : file.endsWith('.css')
        ? 'text/css'
        : 'application/javascript'
    return route.fulfill({ body: assets.get(file), contentType: contentType + '; charset=utf-8' })
  })
  return { page, errors }
}

test('启动时网关暂时不可用，频繁刷新不会让慢响应一直失效', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-start-'))
  const gateway = await openGateway({ dir, demo: false })
  let browser
  t.after(async () => {
    await browser?.close()
    await gateway.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  await gateway.action('createProject', { name: '同步测试', owner: '小林' })
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const { page, errors } = await workspacePage(browser, gateway)
  let interrupted = false
  const writes = []
  let attempts = 0,
    active = 0,
    peak = 0
  await page.route('**/api', async (route) => {
    const { action } = route.request().postDataJSON()
    if (['send', 'approve', 'propose', 'createProject'].includes(action)) writes.push(action)
    if (action !== 'state') return route.fallback()
    const count = ++attempts
    peak = Math.max(peak, ++active)
    try {
      if (count <= 2 || interrupted)
        return await route.fulfill({ status: 503, json: { error: '网关准备中' } })
      await wait(340)
      await route.continue()
    } finally {
      active--
    }
  })
  let reads = 0
  const recovering = page.waitForRequest(
    (req) => req.url().endsWith('/api') && req.postDataJSON().action === 'state' && ++reads === 3,
  )
  await page.goto(gateway.url)
  await page.getByText(/网关准备中/).waitFor()
  await recovering
  await page.evaluate(() => {
    window.focusBurst = setInterval(() => window.dispatchEvent(new Event('focus')), 45)
  })
  await page.locator('.nav').getByTitle('工作台', { exact: true }).waitFor({ timeout: 3000 })
  await page.evaluate(() => clearInterval(window.focusBurst))
  await page.locator('.roomLink').filter({ hasText: '综合讨论' }).click()
  const compose = page.locator('#compose')
  await page.getByRole('button', { name: '写笔记', exact: true }).click()
  const draft = '这段草稿还没有发送。'
  await compose.fill(draft)
  interrupted = true
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  const notice = page.getByRole('alert').filter({ hasText: '网关准备中' })
  await notice.waitFor()
  interrupted = false
  await notice.getByRole('button', { name: '重新连接' }).click()
  await notice.waitFor({ state: 'hidden' })
  assert.equal(await compose.inputValue(), draft)
  assert.deepEqual(writes, [])
  assert.equal(peak, 1)
  assert.deepEqual(errors, [])
})
