import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { isolatedProfile } from './host-fixture.mjs'
import { openGateway } from '../gateway/index.mjs'

test('工作区入口 · 搜索和命令隔离、项目权限、空间成员、空记录、悬浮窗与安全退出', async (t) => {
  const { root, cleanup } = isolatedProfile()
  const native = process.env.KUDE_IDENTITY_FIXTURE === 'stdin'
  async function gateway() {
    if (!native)
      return openGateway({ dir: join(root, 'project'), demo: false, sessionRegistry: join(root, 'sessions') })
    const [url] = JSON.parse((await import('node:fs')).readFileSync(0, 'utf8'))
    const { origin, hash } = new URL(url)
    assert.ok(origin.startsWith('http://127.0.0.1:'))
    return {
      url,
      close: async () => {},
      async action(action, data = {}) {
        const r = await fetch(origin + '/api', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + hash.slice(9) },
          body: JSON.stringify({ action, data }),
        })
        const result = await r.json()
        if (!r.ok) throw Error(result.error)
        return result
      },
    }
  }
  const g = await gateway()
  let browser
  t.after(async () => {
    await browser?.close()
    await g.close()
    cleanup()
  })
  const { id: projectId } = await g.action('createProject', { name: '影像工作室', owner: 'Sam' })
  const room = (await g.action('state', { projectId })).spaces[0]
  await g.action('addAgent', {
    projectId,
    host: 'Other',
    name: '发布助手',
    role: '核对发布说明',
    spaceIds: [room.id],
  })
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage({
    viewport: { width: 1270, height: 800 },
    reducedMotion: 'reduce',
    colorScheme: 'dark',
  })
  page.setDefaultTimeout(4300)
  const errors = []
  page.on('pageerror', (err) => {
    errors.push(err.message)
    console.log(err.message)
  })
  function installHost() {
    window.calls = []
    window.__TAURI_INTERNALS__ = {
      invoke: async (_, { action, data }) => {
        calls.push([action, data])
        if (action === 'state') return { version: '0.79.0', desktopPlugins: [], notch: false }
        if (action === 'installed-update') return { installed: true }
        if (action === 'extension-check') return { state: 'absent' }
        return true
      },
    }
  }
  await page.addInitScript({
    content: '(' + installHost + ')();\n' + (await readFile('src-tauri/src/bridge.js', 'utf8')),
  })
  const btn = (name) => page.getByRole('button', { name, exact: true }).first()
  const esc = () => page.keyboard.press('Escape')
  const shot = async (id) => {
    await page.screenshot({ animations: 'disabled', path: 'artifacts/ux-' + id + '.png' })
  }
  try {
    await page.goto(g.url)
    await page.locator('.nav .spaceEntry').first().waitFor()
    for (const width of [375, 500, 626, 790, 880, 1270]) {
      await page.setViewportSize({ width, height: 700 })
      const search = await btn('搜索项目').boundingBox()
      const notch = await btn('悬浮窗').boundingBox()
      assert.ok(search.x + search.width <= notch.x, '搜索和悬浮窗不能重叠 · ' + width)
    }
    await page.setViewportSize({ width: 375, height: 630 })
    await btn('搜索项目').click()
    await page.getByRole('combobox', { name: '搜索项目' }).waitFor()
    await esc()
    await page.setViewportSize({ width: 1270, height: 800 })
    if (!native) {
      let scans = 0
      const fixture = (route) =>
        route.request().postDataJSON()?.action === 'discoverSessions'
          ? route.fulfill({ json: scans++ ? { sessions: [], warnings: [] } : {} })
          : route.continue()
      await page.route('**/api', fixture)
      await page.locator('.nav').getByTitle('项目 Agent', { exact: true }).click()
      await btn('接入 Agent').click()
      const picker = page.locator('dialog.sessionPicker')
      await picker.getByText(/会话列表不完整/).waitFor()
      await page.setViewportSize({ width: 375, height: 630 })
      const insets = await picker.evaluate((d) =>
        ['.modalHead', '.modalBody', '.footer'].map((s) => getComputedStyle(d.querySelector(s)).paddingLeft),
      )
      assert.equal(new Set(insets).size, 1)
      await picker.getByText('刷新', { exact: true }).click()
      await picker.getByText(/会话列表不完整/).waitFor({ state: 'hidden' })
      assert.ok(scans >= 2)
      await esc()
      await page.unroute('**/api', fixture)
      await page.setViewportSize({ width: 1270, height: 800 })
    }
    await page.locator('.nav .spaceEntry').first().click()
    await btn('查看成员与会话').click()
    await page.locator('.peopleList').waitFor()
    await page.locator('.firstRoster').getByText('继续接入').waitFor()
    assert.equal(await page.locator('.firstRoster').getByText('接入配置').count(), 0)
    await shot('people')
    await page.locator('.peopleList').getByRole('button', { name: '邀请成员' }).click()
    await page.getByRole('dialog', { name: '连接团队服务' }).waitFor()
    await esc()
    await btn('空间资料').click()
    await page.locator('.roomLibraryEmpty').waitFor()
    await shot('room')
    await page.locator('.roomLibraryEmpty').getByRole('button', { name: '新建文档' }).click()
    await page.getByRole('dialog').getByLabel('文档标题').waitFor()
    await esc()
    await btn('邀请项目成员').click()
    await page.getByRole('dialog', { name: '连接团队服务' }).waitFor()
    await esc()
    await btn('搜索项目').click()
    await page.getByRole('combobox', { name: '搜索项目' }).waitFor()
    assert.equal(await page.locator('.omniResults [role=option]').count(), 0)
    await shot('search')
    await page.getByRole('combobox', { name: '搜索项目' }).fill('综合')
    await page.locator('.omniResults [role=option]').filter({ hasText: '综合' }).first().waitFor()
    await shot('results')
    await esc()
    await page.keyboard.press('Control+Shift+p')
    await page.getByRole('combobox', { name: '快捷操作' }).fill('查阅权限')
    await page.locator('.omniResults [role=option]').filter({ hasText: 'Agent 查阅权限' }).waitFor()
    await shot('commands')
    await page.keyboard.press('Enter')
    await page.getByRole('dialog', { name: 'Agent 查阅权限' }).waitFor()
    await esc()
    await page.locator('.projectSwitch').click()
    assert.doesNotMatch(
      await page.locator('.projectMenu').innerText(),
      /邀请成员|关联已有设备|快捷操作|返回欢迎页/,
    )
    await shot('projects')
    await page.locator('.projectSwitch').click()
    await page.locator('.nav').getByTitle('资料库', { exact: true }).first().click()
    await page.locator('.docAddOptions').waitFor()
    const positions = await page
      .locator('.docAddOptions svg')
      .evaluateAll((items) => items.map((el) => el.getBoundingClientRect().left))
    assert.equal(positions.length, 2)
    assert.equal(positions[0], positions[1])
    await page.mouse.move(1, 1)
    await shot('library')
    await btn('悬浮窗').hover()
    await page.getByRole('tooltip').filter({ hasText: '显示悬浮窗' }).waitFor()
    await shot('empty')
    await page.mouse.move(1, 1)
    await btn('查阅权限').click()
    await page.getByRole('dialog', { name: 'Agent 查阅权限' }).waitFor()
    if (native) {
      const grant = page.getByRole('switch', { name: 'Codex' })
      await grant.waitFor()
      assert.equal(await grant.isChecked(), false)
      await grant.click()
      await page.getByRole('switch', { name: 'Codex', checked: true }).waitFor()
      assert.deepEqual((await g.action('localOffers', { projectId, op: 'readers' })).hosts, ['codex'])
      await shot('access')
    } else {
      await page.getByText('请在 Kude 桌面端管理查阅权限。').waitFor()
    }
    await esc()
    await page.locator('.nav').getByTitle('项目设置', { exact: true }).first().click()
    await page.locator('.prefLine').filter({ hasText: 'Agent 查阅权限' }).waitFor()
    if (native) await page.locator('.prefLine').filter({ hasText: '1 个 Agent 可直接查阅' }).waitFor()
    await shot('project-settings')
    await page.locator('.prefLine').filter({ hasText: '个人资料' }).click()
    const profile = page.getByRole('dialog', { name: '个人资料' })
    await profile.getByText('关联已有设备', { exact: true }).waitFor()
    assert.equal(await profile.getByText('项目设置', { exact: true }).count(), 0)
    assert.ok(
      await profile.evaluate(
        (el) => Math.abs(el.getBoundingClientRect().left + el.clientWidth / 2 - innerWidth / 2) < 3,
      ),
    )
    await shot('profile')
    await esc()
    await profile.waitFor({ state: 'hidden' })
    await page.locator('.prefLine').filter({ hasText: 'Agent 查阅权限' }).click()
    await page.getByRole('dialog', { name: 'Agent 查阅权限' }).waitFor()
    if (native) {
      await page.getByRole('switch', { name: 'Codex', checked: true }).click()
      await page.getByRole('switch', { name: 'Codex', checked: false }).waitFor()
      assert.deepEqual((await g.action('localOffers', { projectId, op: 'readers' })).hosts, [])
    }
    await esc()
    await page.locator('.shortcutAgent').first().click()
    await btn('协作记录').click()
    await page.getByText('还没有协作记录', { exact: true }).waitFor()
    await shot('history')
    await esc()
    await btn('Agent 插件').click()
    await page.locator('.pluginIntro').waitFor()
    await page.getByText('正在检查…').first().waitFor({ state: 'hidden' })
    await shot('plugins')
    await esc()
    await btn('应用设置').click()
    await btn('本地网关').click()
    await page.locator('.gatewayPanel code').getByText(new URL(g.url).host, { exact: true }).waitFor()
    await shot('settings')
    await btn('停止网关').click()
    await btn('退出并停止网关').waitFor()
    await shot('stop')
    await btn('取消').click()
    assert.equal(await page.evaluate(() => calls.some(([a]) => a === 'stop-gateway')), false)
    await btn('重启网关').click()
    await page.evaluate(() => (document.documentElement.dataset.workspaceUpdateReady = 'draft'))
    await btn('重启 Kude 和网关').click()
    await page.getByText(/还有未保存的内容/).waitFor()
    assert.equal(await page.evaluate(() => calls.some(([a]) => a === 'restart-gateway')), false)
    await page.evaluate(() => (document.documentElement.dataset.workspaceUpdateReady = 'ready'))
    await btn('重启网关').click()
    await btn('重启 Kude 和网关').click()
    assert.equal(await page.evaluate(() => calls.filter(([a]) => a === 'restart-gateway').length), 1)
    assert.deepEqual(errors, [])
  } catch (e) {
    await shot('error')
    throw e
  }
})
