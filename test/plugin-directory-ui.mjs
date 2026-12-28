import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { openGateway } from '../gateway/index.mjs'

async function renderCatalog(page, gateway) {
  const bundle = await build({ build: { write: false }, logLevel: 'error' })
  const files = new Map(bundle.output.map((item) => [item.fileName, item.code ?? item.source]))
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== gateway.origin) return route.abort()
    if (url.pathname === '/api') return route.continue()
    const name = url.pathname.slice(1) || 'index.html'
    if (!files.has(name)) return route.fulfill({ status: 404 })
    return route.fulfill({
      body: files.get(name),
      contentType: name.endsWith('.html')
        ? 'text/html; charset=utf-8'
        : name.endsWith('.css')
          ? 'text/css'
          : 'application/javascript',
    })
  })
  await page.goto(gateway.url)
}

test('Agent 插件按项目管理，配置导入不创建身份，使用中的插件不可停用', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-plugins-'))
  let gateway, browser
  t.after(async () => {
    await browser?.close()
    await gateway?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const empty = { discover: async () => [] }
  gateway = await openGateway({ dir, nativeAdapters: { Codex: empty, 'Claude Code': empty } })
  await gateway.action('createProject', { name: '接入验证', owner: '测试员' })
  const state = await gateway.action('state')
  await gateway.action('addAgent', {
    projectId: state.project.id,
    host: 'Codex',
    name: '邀请页面',
    spaceIds: [state.spaces[0].id],
  })
  browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1100, height: 720 } })
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const button = (name) => page.getByRole('button', { name, exact: true })
  const toggle = (name) => page.getByRole('switch', { name, exact: true })
  await renderCatalog(page, gateway)
  await button('Agent 插件').click()
  await toggle('Codex').waitFor()
  assert.ok(await toggle('Codex').isDisabled())
  assert.equal(await toggle('其他 MCP').count(), 0)
  if (process.env.WORKSPACE_CAPTURE_PLUGINS) await page.screenshot({ path: 'artifacts/plugin-directory.png' })
  assert.equal(await toggle('Hermes').count(), 0)
  assert.equal(await toggle('Pi').count(), 0)
  await toggle('DeepSeek Harness').click()
  await page.locator('.pluginToggle [aria-checked="false"]').waitFor()
  assert.ok(!(await toggle('DeepSeek Harness').isChecked()))
  await button('导入配置插件').click()
  const editor = page.getByLabel('插件声明（JSON）')
  const add = button('导入并启用')
  const item = { schemaVersion: 1, id: 'my-test', label: '自选编辑器', format: 'config' }
  await editor.fill(JSON.stringify({ ...item, command: 'forbidden' }))
  assert.ok(await add.isDisabled())
  await page.locator('.pluginImport input[type=file]').setInputFiles({
    name: 'plugin.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(item)),
  })
  await add.click()
  await toggle(item.label).waitFor()
  assert.ok(await toggle(item.label).isChecked())
  assert.equal((await gateway.action('state')).agents.filter((a) => a.host !== 'Human').length, 1)
  assert.equal(await page.getByText('本人添加').count(), 1)
  for (const width of [320, 660, 1100]) {
    await page.setViewportSize({ width, height: 690 })
    assert.ok(
      await page.locator('.pluginDirectory .modalBody').evaluate((el) => el.scrollWidth <= el.clientWidth),
    )
    if (process.env.WORKSPACE_CAPTURE_PLUGINS)
      await page.screenshot({ path: 'artifacts/plugin-directory-' + width + '.png' })
  }
  await button('配置 MCP').click()
  assert.equal(await button(item.label).getAttribute('aria-pressed'), 'true')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox', { name: '搜索项目' }).fill('插件')
  await page.getByRole('option', { name: /Agent 插件/ }).click()
  await page.getByRole('button', { name: /自选编辑器/ }).click()
  await button('移除').click()
  await button('确认移除').click()
  await toggle(item.label).waitFor({ state: 'detached' })
  assert.deepEqual((await gateway.action('state')).localPlugins, [])
  assert.deepEqual(errors, [])
})

test('安装驱动时允许取消，相同会话标识可按插件筛选并只接入选中的宿主', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-driver-picker-'))
  let gateway, browser
  t.after(async () => {
    await browser?.close()
    await gateway?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  // Two temporary drivers deliberately share the same local session ID.
  // Neither queries a user profile nor touches an actual client.
  const fixture = async (id, label) => {
    const folder = join(dir, id)
    await mkdir(folder)
    const manifest = {
      schemaVersion: 1,
      id,
      label,
      version: '1.0.0',
      ...(id === 'test-driver-b' && { openSession: true }),
      shell: 'bash',
      sessionEnv: 'TEST_SESSION_ID',
    }
    await writeFile(join(folder, 'plugin.json'), JSON.stringify(manifest))
    await writeFile(
      join(folder, 'driver.mjs'),
      "export default () => {let opened=false;return {async openSession(){opened=true},async discover(){return [{id:'same-id',title:opened?'新会话':'本机任务',available:true}]},async deliver(){}}}",
    )
    return join(folder, 'plugin.json')
  }
  const first = await fixture('test-driver-a', '编辑器甲')
  const second = await fixture('test-driver-b', '编辑器乙')
  const choices = [first, first, second]
  let approved = false
  const openConfirmations = []
  const empty = { discover: async () => [] }
  gateway = await openGateway({
    dir,
    nativeAdapters: { Codex: empty, 'Claude Code': empty },
    driverInstaller: {
      async choose() {
        return choices.shift()
      },
      async confirm() {
        return approved
      },
      async confirmOpen(label) {
        openConfirmations.push(label)
        return openConfirmations.length > 1
      },
    },
  })
  await gateway.action('createProject', { name: '本机驱动联调', owner: '测试' })
  browser = await chromium.launch({
    channel: process.env.WORKSPACE_BROWSER || 'msedge',
    args: ['--disable-lcd-text'],
  })
  const page = await browser.newPage({ viewport: { width: 1060, height: 830 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(7000)
  await renderCatalog(page, gateway)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const shot = async (name) => {
    if (process.env.WORKSPACE_CAPTURE_PLUGINS)
      await dialog.screenshot({ path: 'artifacts/driver-' + name + '.png' })
  }
  const fit = async () => {
    assert.deepEqual(
      await dialog
        .locator('.modalBody,.footer,.sessionSearch,.pluginMatrix,.pluginDetail,.reviewSessions')
        .evaluateAll((nodes) =>
          nodes
            .filter(
              (el) =>
                el.scrollWidth > el.clientWidth + 1 ||
                (el.matches('.pluginMatrix') && el.scrollHeight > el.clientHeight + 1),
            )
            .map((el) => el.className),
        ),
      [],
    )
  }
  await button('Agent 插件').click()
  await button('安装本机驱动').click()
  await page.getByText('已取消安装，未添加驱动').waitFor()
  assert.deepEqual((await gateway.action('state')).driverPlugins, [])
  approved = true
  for (const name of ['编辑器甲', '编辑器乙']) {
    await button('安装本机驱动').click()
    await dialog.getByRole('switch', { name }).waitFor()
  }
  const state = await gateway.action('state')
  assert.equal(state.agents.filter((a) => a.host !== 'Human').length, 0)
  await dialog.locator('.driverFingerprint summary').click()
  await dialog.getByText(state.driverPlugins[1].sha256).waitFor()
  await fit()
  await shot('detail')
  await page.setViewportSize({ width: 340, height: 710 })
  await dialog.locator('.pluginDetail').scrollIntoViewIfNeeded()
  await fit()
  await shot('detail-small')
  await dialog.getByRole('button', { name: '发现本机会话', exact: true }).click()
  const tab = (name) => dialog.getByRole('group', { name: '筛选客户端' }).getByTitle(name, { exact: true })
  await tab('编辑器乙').waitFor()
  assert.equal(await tab('编辑器乙').getAttribute('aria-pressed'), 'true')
  const checkbox = dialog.getByRole('checkbox')
  assert.equal(await checkbox.count(), 1)
  assert.match(await checkbox.getAttribute('aria-label'), /编辑器乙/)
  await fit()
  await shot('filter-small')
  await tab('全部').click()
  assert.equal(await checkbox.count(), 2)
  await tab('编辑器甲').click()
  assert.match(await checkbox.getAttribute('aria-label'), /编辑器甲/)
  await dialog.getByRole('button', { name: '新建会话', exact: true }).click()
  assert.equal(await dialog.getByRole('button', { name: '在 编辑器甲 新建' }).count(), 0)
  const openSession = dialog.getByRole('button', { name: '在 编辑器乙 新建', exact: true })
  await openSession.click()
  await openSession.click()
  await dialog.getByText(/已请求打开 编辑器乙/).waitFor()
  assert.deepEqual(openConfirmations, ['编辑器乙', '编辑器乙'])
  assert.equal(await tab('编辑器乙').getAttribute('aria-pressed'), 'true')
  await dialog.getByRole('checkbox', { name: /新会话.*编辑器乙/ }).waitFor()
  assert.equal(await checkbox.count(), 1)
  assert.equal((await gateway.action('state')).agents.filter((a) => a.host !== 'Human').length, 0)
  await shot('opened-small')
  await checkbox.check()
  await button('下一步').click()
  await dialog.getByText('编辑器乙', { exact: true }).waitFor()
  assert.doesNotMatch(await dialog.innerText(), /Other/)
  await dialog.getByLabel('项目内名称 1').fill('消息处理')
  await fit()
  await button('接入并自动收信').click()
  await dialog
    .locator('.joinResult')
    .getByText(/编辑器乙/)
    .first()
    .waitFor()
  assert.doesNotMatch(await dialog.innerText(), /Other/)
  await shot('joined')
  const bound = (await gateway.action('state')).agents.filter((a) => a.host === 'Other')
  assert.deepEqual(
    bound.map((a) => a.pluginId),
    ['test-driver-b'],
  )
  await page.setViewportSize({ width: 1360, height: 840 })
  await button('进入空间').click()
  await page.locator('.firstRun .firstRoster').getByText('编辑器乙', { exact: true }).waitFor()
  await button('查看参与 Agent').click()
  await page
    .locator('.roster')
    .getByText(/编辑器乙/)
    .waitFor()
  await page.locator('.composeBar .dest').click()
  await page.getByPlaceholder('查找参与会话、成员或职责').fill('编辑器乙')
  await page
    .getByTitle(/消息处理.*编辑器乙/)
    .first()
    .waitFor()
  assert.doesNotMatch(await page.locator('body').innerText(), /Other|其他 MCP 客户端/)
  assert.deepEqual(errors, [])
})
