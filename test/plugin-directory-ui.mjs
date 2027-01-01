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

test('本机插件与项目接入分离，配置导入不创建身份，使用中的工具不可停用', async (t) => {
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
  const extensions = page.getByRole('dialog', { name: 'Agent 插件' })
  assert.equal(await extensions.locator('.hostExtension').count(), 3)
  assert.equal(await extensions.getByRole('switch').count(), 0)
  assert.doesNotMatch(await extensions.innerText(), /当前项目|接入会话|MCP|驱动|接入验证|已有会话/)
  await page.keyboard.press('Escape')
  await button('项目设置').click()
  await button('项目接入管理').click()
  await toggle('Codex').waitFor()
  assert.ok(await toggle('Codex').isDisabled())
  assert.equal(await toggle('其他 MCP').count(), 0)
  if (process.env.WORKSPACE_CAPTURE_PLUGINS) await page.screenshot({ path: 'artifacts/plugin-directory.png' })
  assert.equal(await toggle('Hermes').count(), 0)
  assert.equal(await toggle('Pi').count(), 0)
  await toggle('DeepSeek Harness').click()
  await page.locator('.pluginToggle [aria-checked="false"]').waitFor()
  assert.ok(!(await toggle('DeepSeek Harness').isChecked()))
  await page.locator('.advancedConnections summary').click()
  await button('导入 MCP 模板').click()
  const editor = page.getByLabel('插件声明（JSON）')
  const add = button('添加到项目')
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
  assert.equal(await page.locator('.pluginName').getByText('MCP 模板').count(), 1)
  for (const width of [320, 660, 1100]) {
    await page.setViewportSize({ width, height: 690 })
    assert.ok(
      await page.locator('.projectConnections .modalBody').evaluate((el) => el.scrollWidth <= el.clientWidth),
    )
    if (process.env.WORKSPACE_CAPTURE_PLUGINS)
      await page.screenshot({ path: 'artifacts/plugin-directory-' + width + '.png' })
  }
  await button('配置 MCP').click()
  assert.equal(await button(item.label).getAttribute('aria-pressed'), 'true')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+Shift+p')
  await page.getByRole('combobox', { name: '快捷操作' }).fill('项目接入')
  await page.getByRole('option', { name: /项目接入管理/ }).click()
  await page.locator('.advancedConnections summary').click()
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
      `export default () => {
        let opened=false
        return {
          async openSession(){opened=true},
          async discover(){
            const rows=[{id:'same-id',title:opened?'新会话':'本机任务',available:true}]
            if (${id === 'test-driver-b'}) rows.push(
              {id:'archived',title:'旧版需求',history:true,available:false},
              {id:'conflicting',cwd:'D:/Projects/前台任务',history:true,available:true}
            )
            return rows
          },
          async deliver(){}
        }
      }`,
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
  await button('项目设置').click()
  await button('项目接入管理').click()
  await page.locator('.advancedConnections summary').click()
  await button('添加驱动').click()
  await page.getByText('已取消安装，未添加驱动').waitFor()
  assert.deepEqual((await gateway.action('state')).driverPlugins, [])
  approved = true
  for (const name of ['编辑器甲', '编辑器乙']) {
    await button('添加驱动').click()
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
  const archive = dialog.getByRole('region', { name: '历史会话' })
  await archive.getByText('旧版需求', { exact: true }).waitFor()
  await archive.locator('bdi').filter({ hasText: '前台任务' }).waitFor()
  assert.equal(await archive.getByRole('checkbox').count(), 0)
  assert.equal(await dialog.getByRole('checkbox').count(), 1)
  await fit()
  await shot('filter-small')
  await tab('全部').click()
  assert.equal(await checkbox.count(), 2)
  await tab('编辑器甲').click()
  assert.match(await checkbox.getAttribute('aria-label'), /编辑器甲/)
  assert.equal(await archive.count(), 0)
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
  await button('确认接入').click()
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
  const ready = page.locator('.firstRun .firstRoster')
  await ready.getByText(/消息处理/).waitFor()
  assert.doesNotMatch(await ready.innerText(), /编辑器乙/)
  await button('查看成员与会话').click()
  const entry = page.locator('.roster').filter({ hasText: '消息处理' })
  await entry.waitFor()
  assert.doesNotMatch(await entry.innerText(), /编辑器乙/)
  await page.locator('.composeBar .dest').click()
  const search = page.locator('.targets').getByPlaceholder('搜索成员、会话或职责')
  await search.fill('编辑器乙')
  const recipient = page.locator('.targets [data-recipient="' + bound[0].id + '"]')
  assert.equal(await recipient.count(), 0)
  await search.fill('消息处理')
  await recipient.waitFor()
  assert.doesNotMatch(await recipient.innerText(), /编辑器乙/)
  assert.doesNotMatch(await page.locator('body').innerText(), /Other|其他 MCP 客户端/)
  assert.deepEqual(errors, [])
})

test('未建项目也能管理本机插件，按应用展示状态和权限，取消不会发起安装', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kude-plugin-welcome-'))
  let gateway, browser
  t.after(async () => {
    await browser?.close()
    await gateway?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  gateway = await openGateway({ dir, demo: false })
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1080, height: 720 }, colorScheme: 'dark' })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(6000)
  await renderCatalog(page, gateway)
  await page.evaluate(() => {
    document.documentElement.dataset.workspaceVersion = '0.79.0'
    window.dispatchEvent(new CustomEvent('workspace:desktop'))
    window.installs = 0
    document.addEventListener('click', (e) => {
      if (e.target.closest('[data-desktop-action="extension-install"]')) window.installs++
    })
    window.addEventListener('workspace:extension-query', ({ detail: pluginId }) => {
      const status = {
        claude: { state: 'absent' },
        codex: { state: 'installed', version: '1.0.0' },
        deepseek: { state: 'update', version: '0.1.3', available: '0.1.4' },
      }[pluginId]
      window.dispatchEvent(
        new CustomEvent('workspace:extension', {
          detail: { pluginId, action: 'extension-check', ...status },
        }),
      )
    })
  })
  await page.getByRole('button', { name: 'Agent 插件', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Agent 插件' })
  await dialog.getByText('已安装 · v1.0.0').waitFor()
  await dialog.locator('#plugin-deepseek').getByText('更新', { exact: true }).waitFor()
  const badges = dialog.locator('.hostBadge [data-driver-icon]')
  assert.deepEqual(await badges.evaluateAll((nodes) => nodes.map((el) => el.dataset.driverIcon)), [
    'codex',
    'claude',
    'deepseek',
  ])
  assert.equal(await badges.locator('linearGradient stop').count(), 3)
  assert.equal(await badges.locator('image, use, script, foreignObject').count(), 0)
  if (process.env.WORKSPACE_CAPTURE_PLUGINS) {
    await page.screenshot({ path: 'artifacts/kude-plugins.png' })
    await dialog.screenshot({ path: 'artifacts/icons-dark.png' })
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light'
    })
    await dialog.screenshot({ path: 'artifacts/icons-light.png' })
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark'
    })
  }
  await dialog.locator('#plugin-claude').getByText('安装', { exact: true }).click()
  await dialog.getByText(/所有工作区/).waitFor()
  await dialog.getByText(/读取项目资料/).waitFor()
  await dialog.getByText('取消', { exact: true }).click()
  assert.equal(await page.evaluate(() => window.installs), 0)
  await page.setViewportSize({ width: 360, height: 610 })
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('workspace:extension', {
        detail: { pluginId: 'codex', action: 'extension-check', error: 'Codex · 检查超时。请稍后再试。' },
      }),
    ),
  )
  await dialog.getByRole('alert').filter({ hasText: /Codex/ }).waitFor()
  await dialog.locator('#plugin-codex').getByText('重新检查').waitFor()
  assert.equal(await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false)
  if (process.env.WORKSPACE_CAPTURE_PLUGINS)
    await page.screenshot({ path: 'artifacts/kude-plugins-small.png' })
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: '加入项目', exact: true }).waitFor()
  if (process.env.WORKSPACE_CAPTURE_PLUGINS) {
    await page.setViewportSize({ width: 1100, height: 720 })
    await page.screenshot({ path: 'artifacts/kude-welcome.png' })
  }
  assert.deepEqual(errors, [])
})

test('桌面插件面板按声明展示自定义扩展，移除和恢复不会触碰宿主安装', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kude-stdio-ui-'))
  let gateway, browser
  t.after(async () => {
    await browser?.close()
    await gateway?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  gateway = await openGateway({ dir, demo: false })
  await gateway.action('createProject', { name: 'Desk', owner: 'Local' })
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1040, height: 700 } })
  page.setDefaultTimeout(7500)
  const failures = [],
    calls = []
  page.on('pageerror', (e) => failures.push(e.message))
  await renderCatalog(page, gateway)
  const unloaded = new Set()
  let quartzVersion = '1.0.0'
  let codexVersion = '1.1.0'
  await page.route('**/api', async (route) => {
    const { action, data } = route.request().postDataJSON()
    if (action === 'state') {
      const state = await gateway.action('state', data)
      return route.fulfill({
        json: {
          ...state,
          canInstallDrivers: true,
          unloadedAdapters: [...unloaded],
          driverPackages: [
            { id: 'codex', label: 'Codex', version: codexVersion },
            {
              id: 'quartz',
              label: 'Quartz',
              version: quartzVersion,
              icon: [
                { path: 'M2 12L12 2L22 12L12 22Z', fill: quartzVersion === '1.0.0' ? '#3355aa' : '#118877' },
              ],
              transport: 'process',
              extension: 'manage',
            },
          ].filter((p) => !unloaded.has(p.id)),
          driverPlugins: unloaded.has('quartz')
            ? []
            : [
                {
                  managed: true,
                  manifest: {
                    id: 'quartz',
                    label: 'Quartz',
                    version: '1.0.0',
                    schemaVersion: 1,
                    shell: 'tools',
                    transport: 'process',
                    extension: 'manage',
                  },
                  sha256: 'a'.repeat(64),
                },
              ],
        },
      })
    }
    if (action === 'manageExtension') {
      assert.equal(data.pluginId, 'quartz')
      calls.push(data.method)
      return route.fulfill({ json: { state: data.method === 'extension-install' ? 'installed' : 'missing' } })
    }
    if (action === 'driverPackage') {
      if (data.method === 'import') unloaded.delete('quartz')
      else if (data.method === 'update' && data.pluginId === 'quartz') quartzVersion = '1.1.0'
      else if (data.method === 'update' && data.pluginId === 'codex') codexVersion = '1.2.0'
      else if (data.method === 'restore') unloaded.delete(data.pluginId)
      else if (data.method === 'remove') unloaded.add(data.pluginId)
      else throw Error('Unexpected action')
      return route.fulfill({ json: { loaded: data.method !== 'remove', id: data.pluginId || 'quartz' } })
    }
    return route.continue()
  })
  await page.reload()
  await page.evaluate(() => {
    document.documentElement.dataset.workspaceVersion = '0.79.0'
    window.dispatchEvent(new CustomEvent('workspace:desktop'))
    window.codexChecks = 0
    window.addEventListener('workspace:extension-query', ({ detail: pluginId }) => {
      if (pluginId === 'codex') window.codexChecks++
      window.dispatchEvent(
        new CustomEvent('workspace:extension', {
          detail: { pluginId, action: 'extension-check', state: 'installed', version: '1.0.0' },
        }),
      )
    })
  })
  await page.getByRole('button', { name: 'Agent 插件', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'Agent 插件' })
  const item = panel.locator('.hostExtension').filter({ hasText: 'Quartz' })
  const button = (name) => item.getByRole('button', { name, exact: true })
  const icon = item.locator('[data-driver-icon="quartz"] path')
  assert.equal(await icon.getAttribute('fill'), '#3355aa')
  await button('检查安装').click()
  await button('安装').click()
  await button('卸载插件').click()
  await button('安装').waitFor()
  const bundled = panel.locator('#plugin-codex')
  await bundled.getByRole('button', { name: 'Codex', exact: true }).click()
  await panel.locator('.packageManager summary').click()
  const checks = await page.evaluate(() => window.codexChecks)
  await panel.getByRole('button', { name: '从文件更新 Codex' }).click()
  await panel.locator('.packageLine').filter({ hasText: 'Codex' }).getByText('v1.2.0').waitFor()
  await page.waitForFunction((previous) => window.codexChecks > previous, checks)
  await panel.getByRole('button', { name: '卸载 Codex 驱动' }).click()
  await bundled.waitFor({ state: 'hidden' })
  await panel.getByRole('button', { name: '恢复 Codex 驱动', exact: true }).click()
  await bundled.waitFor()
  await panel.getByRole('button', { name: '从文件更新 Quartz' }).click()
  await panel.locator('.packageLine').filter({ hasText: 'Quartz' }).getByText('v1.1.0').waitFor()
  assert.equal(await icon.getAttribute('fill'), '#118877')
  await panel.getByRole('button', { name: '卸载 Quartz 驱动' }).click()
  await item.waitFor({ state: 'hidden' })
  await panel.getByRole('button', { name: '从文件安装驱动' }).click()
  await item.waitFor()
  await button('检查安装').waitFor()
  assert.deepEqual(calls, ['extension-check', 'extension-install', 'extension-uninstall'])
  assert.deepEqual(failures, [])
})
