import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { parse } from 'yaml'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { listenLocal, openGateway } from '../gateway/index.mjs'
import { createServer } from 'node:http'
import { build } from 'vite'
import { attach } from '../scripts/mcp-client.mjs'

const nativeAdapters = {
  Codex: { discover: async () => [] },
  'Claude Code': { discover: async () => [] },
}
let files
async function load(page, gateway) {
  if (!files) {
    const bundle = await build({ build: { write: false }, logLevel: 'error' })
    files = new Map(bundle.output.map((item) => [item.fileName, item.code ?? item.source]))
  }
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

test('首次启动跳过受限的系统分配端口，指定受限端口时不静默改用其他地址', async (t) => {
  const server = createServer((req, res) => res.end('ready'))
  t.after(() => server.close())
  await assert.rejects(listenLocal(server, 5061), /浏览器不允许/)
  assert.equal(server.listening, false)
  const address = server.address.bind(server)
  const blocked = [5061, 6667, 10080]
  server.address = () => (blocked.length ? { ...address(), port: blocked.shift() } : address())
  const port = await listenLocal(server, 0)
  assert.equal(blocked.length, 0)
  assert.equal(address().address, '127.0.0.1')
  assert.equal(port, address().port)
  assert.equal(await (await fetch('http://127.0.0.1:' + port)).text(), 'ready')
})
test('首次运行不创建示例，引导可跳过，真实项目直接发现会话，重启恢复工作区', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-welcome-'))
  let g, browser
  t.after(async () => {
    await browser?.close()
    await g?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  g = await openGateway({ dir, nativeAdapters })
  assert.equal((await g.action('state')).project, null)
  browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1100, height: 720 }, colorScheme: 'light' })
  const errors = []
  page.on('pageerror', (e) => {
    console.error(e)
    errors.push(e.message)
  })
  page.setDefaultTimeout(5500)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const home = button('跳过引导')
  const initialReads = []
  page.on('request', (request) => {
    if (request.url() !== g.origin + '/api' || request.method() !== 'POST') return
    const payload = request.postDataJSON()
    if (['state', 'watch'].includes(payload.action)) initialReads.push(payload)
  })
  await load(page, g)
  await home.waitFor()
  // The first watch may wait 22s. It must already be listening at the
  // snapshot revision instead of triggering another unconditional read.
  if (!initialReads.some((p) => p.action === 'watch'))
    await page.waitForRequest(
      (r) => r.method() === 'POST' && r.url() === g.origin + '/api' && r.postDataJSON().action === 'watch',
    )
  assert.equal(initialReads[0].action, 'state')
  assert.equal(initialReads[1]?.action, 'watch')
  assert.ok(initialReads[1].data.revision >= 0)
  for (const width of [1100, 320, 800, 980]) {
    await page.setViewportSize({ width, height: 700 })
    assert.ok(await page.locator('.launchHome').evaluate((node) => node.scrollWidth <= node.clientWidth))
    if (process.env.WORKSPACE_CAPTURE_WELCOME)
      await page.screenshot({ path: 'artifacts/home-' + width + '.png' })
  }
  await button('加入项目').click()
  await page.getByRole('dialog', { name: '加入团队项目' }).waitFor()
  await page.keyboard.press('Escape')
  assert.equal((await g.action('state')).projects.length, 0)
  await button('下一步').click()
  await button('上一步').click()
  await home.click()
  await button('查看协作引导').click()
  for (let i = 1; i <= 3; i++) await button('下一步').click()
  await button('完成引导').click()
  assert.equal((await g.action('state')).projects.length, 0)
  await page.reload()
  await home.waitFor()
  await button('创建项目').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('项目名称').fill('跨端协作')
  await dialog.getByLabel('你的名字').fill('林')
  assert.equal(await dialog.getByRole('radio', { name: '打开工作台' }).isChecked(), true)
  await dialog.getByRole('radio', { name: '接入本机会话' }).check()
  const submissions = []
  await page.route('**/api', async (route) => {
    const { action } = route.request().postDataJSON()
    if (action === 'createProject' || action === 'projectResult') submissions.push(action)
    if (action === 'createProject') {
      const result = await route.fetch()
      assert.ok(result.ok())
      return route.abort()
    }
    return route.continue()
  })
  await dialog.getByRole('button', { name: '创建项目' }).click()
  await page.getByRole('dialog', { name: '接入本机会话' }).waitFor()
  const state = await g.action('state')
  assert.deepEqual(submissions, ['createProject', 'projectResult'])
  assert.equal(state.projects.length, 1)
  assert.equal(state.project.name, '跨端协作')
  assert.equal(state.spaces[0].name, '综合讨论')
  assert.ok(!state.agents.some((a) => a.host !== 'Human'))
  await page.keyboard.press('Escape')
  await page.locator('.firstRun').waitFor()
  const start = page.locator('.firstRun')
  await start.getByRole('heading', { name: '开始讨论', exact: true }).waitFor()
  assert.equal(await start.getByText('从项目添加').count(), 0)
  assert.equal(await start.getByText('手动配置 MCP').isVisible(), false)
  await start.locator('summary').press('Enter')
  await start.getByRole('button', { name: '手动配对' }).waitFor()
  await start.locator('summary').press('Enter')
  const guide = page.locator('.workSteps')
  await guide.getByRole('button', { name: '选择会话' }).waitFor()
  await guide.getByRole('button', { name: '下一步' }).click()
  await guide.getByText('连接团队服务', { exact: true }).click()
  await page.getByRole('dialog').waitFor()
  await page.keyboard.press('Escape')
  await guide.getByRole('button', { name: '上一步' }).click()
  await page.locator('.workSteps').getByRole('button', { name: '选择会话' }).waitFor()
  const { id } = await g.action('addAgent', {
    projectId: state.project.id,
    host: 'Codex',
    name: '页面',
    role: '',
    spaceIds: [state.spaces[0].id],
  })
  await page.locator('.workSteps').getByText('完成会话接入').waitFor()
  assert.equal(await page.locator('.workSteps').getByText('写下问题').count(), 0)
  await g.action('setAgent', { projectId: state.project.id, id, paused: true })
  await page.locator('.workSteps').getByRole('button', { name: '查看会话' }).waitFor()
  await page.locator('.firstRun').getByText('会话已暂停').waitFor()
  await button('关闭项目引导').click()
  assert.equal(await page.locator('.workSteps').count(), 0)
  await page.close()
  await g.close()
  g = await openGateway({ dir, nativeAdapters })
  const next = await browser.newPage()
  await load(next, g)
  await next.locator('.projectHome').waitFor({ timeout: 6000 })
  await next.locator('.projectHome .homeRoom').filter({ hasText: '综合讨论' }).click()
  await next.locator('.firstRun').waitFor({ timeout: 6000 })
  assert.equal(await next.locator('dialog').count(), 0)
  const calls = []
  next.on('request', (r) => {
    if (r.url() === g.origin + '/api') calls.push(r.postDataJSON().action)
  })
  await next.locator('.projectSwitch').click()
  await next.locator('.nav').getByTitle('新建项目', { exact: true }).click()
  const form = next.getByRole('dialog', { name: '新建项目' })
  await form.getByLabel('项目名称', { exact: true }).fill('暂不接入')
  await form.getByRole('radio', { name: '打开工作台' }).check()
  if (process.env.WORKSPACE_CAPTURE_WELCOME) await next.screenshot({ path: 'artifacts/start-choice.png' })
  await form.getByRole('button', { name: '创建项目' }).click()
  await next.locator('.projectSwitch').getByText('暂不接入').waitFor()
  await next.locator('.projectHome').waitFor()
  assert.equal(await next.locator('dialog').count(), 0)
  assert.ok(!calls.includes('discoverSessions'))
  assert.deepEqual(errors, [])
})

test('批量新建会话逐个确认，取消即停止，继续启动复用既有身份', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-new-sessions-'))
  const calls = []
  let g, browser
  t.after(async () => {
    await browser?.close()
    await g?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  // Keep the real gateway and database. No actual terminals or private sessions.
  g = await openGateway({
    dir,
    demo: false,
    nativeAdapters,
    launch: async ({ agent, resume }) => {
      calls.push({ id: agent.id, host: agent.host, resume })
      return { started: calls.length !== 1 }
    },
  })
  await g.action('createProject', { name: '创建联调', owner: '测试员' })
  browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 } })
  page.setDefaultTimeout(6000)
  const button = (name) => page.getByRole('button', { name, exact: true }).first()
  const identities = async () => (await g.action('state')).agents.filter((a) => a.host !== 'Human')
  const launches = []
  page.on('request', (request) => {
    if (request.url() !== g.origin + '/api') return
    const { action, data } = request.postDataJSON()
    if (action === 'launchAgent') launches.push(data)
  })
  await load(page, g)
  await page.locator('.nav').getByTitle('项目 Agent', { exact: true }).click()
  await button('接入 Agent').click()
  await button('去新建会话').waitFor()
  if (process.env.WORKSPACE_CAPTURE_WELCOME) await page.screenshot({ path: 'artifacts/start-empty.png' })
  await button('去新建会话').click()
  await button('查找已打开的会话').waitFor()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+Shift+p')
  const commands = page.getByRole('combobox', { name: '快捷操作' })
  await commands.fill('新建会话')
  await commands.press('Enter')
  await button('查找已打开的会话').waitFor()
  assert.equal(await button('在 Codex 桌面端新建').count(), 0)
  assert.equal((await identities()).length, 0)
  assert.equal(launches.length, 0)
  await page.getByRole('button', { name: /在终端新建/ }).click()
  await page.getByLabel('项目内名称 1').fill('页面')
  await button('再加一个会话').click()
  await page.getByLabel('项目内名称 2').fill('接口')
  await page.locator('.newSession').nth(1).getByRole('button', { name: 'Claude Code' }).click()
  await page.getByLabel('负责内容 2').fill('  重试处理  ')
  if (process.env.WORKSPACE_CAPTURE_WELCOME) await page.screenshot({ path: 'artifacts/start-filled.png' })
  await button('创建并启动 2 个').click()
  await page.getByText('身份已保留，尚未启动').waitFor()
  assert.equal(calls.length, 1)
  assert.equal((await identities()).length, 1)
  await page.getByText(/已停止后续启动/).waitFor()
  await button('继续启动 2 个').click()
  await button('进入空间').waitFor()
  assert.equal(calls.length, 3)
  assert.equal(calls[0].id, calls[1].id)
  assert.deepEqual(
    calls.map((call) => call.host),
    ['Codex', 'Codex', 'Claude Code'],
  )
  assert.ok(calls.every((call) => call.resume === false))
  assert.ok(launches.every((args) => args.expectedTeam === false))
  assert.deepEqual(launches[2].expectedSession, {
    name: '接口',
    role: '重试处理',
    host: 'Claude Code',
    spaceId: (await g.action('state')).spaces[0].id,
  })
  const rows = await identities()
  assert.equal(rows.length, 2)
  assert.ok(rows.every((row) => !row.online))
  await button('进入空间').click()
  await page.locator('.firstRun').getByText('等待会话连接').waitFor()
  assert.equal(await page.locator('.firstRun').getByText('验证会话互通').count(), 0)
  if (process.env.WORKSPACE_CAPTURE_WELCOME) await page.screenshot({ path: 'artifacts/start-waiting.png' })
  await page.locator('.firstRun').getByRole('button', { name: '继续接入' }).click()
  await page.getByRole('dialog').getByText('在终端打开 Codex').waitFor()
  assert.equal(calls.length, 3)
  await page.keyboard.press('Escape')
  const current = await g.action('state')
  await g.action('addAgent', {
    projectId: current.project.id,
    host: 'Codex',
    name: '第三条会话',
    role: '',
    spaceIds: [current.spaces[0].id],
  })
  const first = page.locator('.firstRun')
  await first.getByRole('button', { name: '查看全部 3 个本机会话' }).click()
  assert.equal(await first.locator('.firstRoster button').count(), 3)
  await first.getByRole('button', { name: '收起会话' }).click()
  assert.equal(await first.locator('.firstRoster button').count(), 2)
  assert.equal(calls.length, 3)
})

test('首次引导在已有答复后优先跟进新问题，随后可回到最新回复', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-follow-'))
  const clients = []
  let g, browser
  t.after(async () => {
    await browser?.close()
    await Promise.all(clients.map((close) => close()))
    await g?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  g = await openGateway({ dir, nativeAdapters })
  browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage()
  page.setDefaultTimeout(6500)
  await load(page, g)
  const button = (el, name) => el.getByRole('button', { name, exact: true })
  const intro = page.locator('.pathGuide')
  for (let i = 0; i < 3; i++) await button(intro, '下一步').click()
  await button(intro, '完成引导').click()
  await button(page, '创建项目').click()
  const create = page.getByRole('dialog', { name: '新建项目' })
  await create.getByLabel('项目名称').fill('邀请联调')
  await create.getByLabel('你的名字').fill('联调')
  await create.getByRole('radio', { name: '接入本机会话' }).check()
  await button(create, '创建项目').click()
  await button(page.getByRole('dialog', { name: '接入本机会话' }), '稍后接入').click()
  const local = await g.action('state')
  const projectId = local.project.id
  const spaceId = local.spaces[0].id
  const add = async (name) => {
    const { id } = await g.action('addAgent', { projectId, name, host: 'Other', spaceIds: [spaceId] })
    const { call } = await attach(g, projectId, id, clients)
    return { id, call }
  }
  const front = await add('邀请页面')
  const api = await add('成员接口')
  const tour = page.locator('.workSteps')
  await page.locator('.nav').getByTitle('工作台', { exact: true }).click()
  await page.locator('.hubBar').getByTitle('项目总览', { exact: true }).click()
  for (const n of [1, 2]) {
    const ask = await front.call('ask', { spaceId, to: api.id, body: '第' + n + '问' })
    await tour.getByText('正在等答复').waitFor()
    assert.equal(await tour.getByText('查看这条回复').count(), 0)
    await api.call('reply', { id: ask.id, body: '第' + n + '次回复' })
    await tour.getByText('已收到答复').waitFor()
  }
  await button(tour, '查看这条回复').click()
  await page.locator('.focusedThread .msgBody').filter({ hasText: '第2次回复' }).waitFor()
  assert.doesNotMatch(await page.locator('.focusedThread').innerText(), /第1次回复/)
})

test('其他 MCP 在原客户端配置，窄屏切换配置不主动启动会话', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-mcp-formats-'))
  let g, browser
  t.after(async () => {
    await browser?.close()
    await g?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  g = await openGateway({ dir, nativeAdapters, demo: false, launch: async () => assert.fail('不应启动终端') })
  await g.action('createProject', { name: '接入设置', owner: '小林' })
  browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage({ viewport: { width: 340, height: 690 } })
  const actions = []
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('request', (request) => {
    if (request.url() === g.origin + '/api') actions.push(request.postDataJSON().action)
  })
  page.setDefaultTimeout(6000)
  await load(page, g)
  const dialog = page.getByRole('dialog')
  const button = (name) => dialog.getByRole('button', { name, exact: true })
  const noOverflow = async () => {
    const overflow = await dialog
      .locator('.modalBody, .agentBindingStep, .piLink')
      .evaluateAll((nodes) =>
        nodes.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className),
      )
    assert.deepEqual(overflow, [])
  }
  const manual = async () => {
    const entry = page.locator('.firstRun .manualEntry')
    if (!(await entry.evaluate((el) => el.open))) await entry.locator('summary').click()
    await entry.getByRole('button', { name: '手动配置 MCP' }).click()
  }
  await page.locator('.projectHome .homeRoom').filter({ hasText: '综合讨论' }).click()
  await manual()
  assert.equal(await button('通用 JSON').getAttribute('aria-pressed'), 'true')
  await button('DeepSeek Harness').click()
  await dialog.getByPlaceholder('例如，邀请页面').fill('消息同步')
  await dialog.getByPlaceholder('例如，处理加入团队时的页面提示').fill('检查离线同步')
  await noOverflow()
  await button('生成 MCP 配置').click()
  await dialog.getByRole('group', { name: '配置格式' }).waitFor()
  assert.equal(await button('DeepSeek Harness').getAttribute('aria-pressed'), 'true')
  const code = dialog.locator('.codeBlock pre').first()
  assert.ok(parse(await code.innerText())[0].config.command)
  assert.equal(await button('Pi').count(), 0)
  assert.equal(await button('Hermes').count(), 0)
  const addManual = async (client, name) => {
    await button('再接入一个会话').click()
    await button(client).click()
    await dialog.getByPlaceholder('例如，邀请页面').fill(name)
    await dialog.getByPlaceholder('例如，处理加入团队时的页面提示').fill('检查原会话')
    await button('生成 MCP 配置').click()
    await dialog.getByRole('group', { name: '配置格式' }).waitFor()
  }
  await addManual('通用 JSON', '通用配置')
  assert.equal(await button('Pi').count(), 0)
  const server = JSON.parse(await code.innerText()).mcpServers.kude
  await button('DeepSeek Harness').click()
  const [entry] = parse(await code.innerText())
  assert.deepEqual(entry.config, { serverName: 'kude', transport: 'stdio', ...server })
  await button('JSON').click()
  assert.deepEqual(JSON.parse(await code.innerText()).mcpServers.kude, server)
  const summary = dialog.getByText('查看 MCP 工具说明')
  assert.equal(await summary.evaluate((node) => node.parentElement.open), false)
  await button('完成').click()
  await manual()
  assert.equal(await button('Pi').count(), 0)
  assert.equal(await button('Hermes').count(), 0)
  assert.ok(!actions.some((x) => ['piConnect', 'send', 'launchAgent'].includes(x)))
  const other = (await g.action('state')).agents.filter((a) => a.host === 'Other')
  assert.deepEqual(other.map((a) => a.pluginId).sort(), ['config', 'deepseek'])
  assert.ok(other.every((a) => !a.connected))
  assert.deepEqual(errors, [])
})

test('插件选择影响新建、手动接入以及重新打开配置，关闭发现后不再扫描', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-enabled-hosts-'))
  let g, browser
  t.after(async () => {
    await browser?.close()
    await g?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  g = await openGateway({ dir, demo: false, nativeAdapters, launch: async () => assert.fail('不应启动终端') })
  const { id: projectId } = await g.action('createProject', { name: '编辑器接入', owner: '测试' })
  const manifest = { schemaVersion: 1, id: 'local-editor', label: '本机编辑器', format: 'deepseek' }
  await g.action('addPlugin', { projectId, manifest })
  for (const pluginId of ['codex', 'claude', 'deepseek'])
    await g.action('setPlugin', { projectId, pluginId, enabled: false })
  browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  const calls = []
  page.on('request', (r) => {
    if (r.url() === g.origin + '/api') calls.push(r.postDataJSON().action)
  })
  await load(page, g)
  const first = page.locator('.firstRun')
  const dialog = page.getByRole('dialog')
  const button = (name) => dialog.getByRole('button', { name, exact: true })
  await page.locator('.projectHome .homeRoom').filter({ hasText: '综合讨论' }).click()
  await first.getByText('接入本机会话').click()
  await dialog.getByText('手动配置 MCP', { exact: true }).waitFor()
  assert.equal(await dialog.getByText('在终端新建').count(), 0)
  assert.equal(await button('查找已打开的会话').count(), 0)
  await dialog.getByText('手动配置 MCP', { exact: true }).click()
  await button(manifest.label).click()
  for (const label of ['Codex', 'Claude Code', 'DeepSeek Harness', 'Pi', 'Hermes'])
    assert.equal(await button(label).count(), 0)
  await dialog.getByPlaceholder('例如，邀请页面').fill('团队资料')
  await dialog.getByPlaceholder('例如，处理加入团队时的页面提示').fill('核对术语')
  await button('生成 MCP 配置').click()
  const config = dialog.locator('.codeBlock pre').first()
  assert.equal(parse(await config.innerText())[0].config.transport, 'stdio')
  await button('完成').click()
  await page.reload()
  await page.locator('.projectHome .homeRoom').filter({ hasText: '综合讨论' }).click()
  await first.getByRole('button', { name: '继续接入' }).click()
  assert.equal(await button(manifest.label).getAttribute('aria-pressed'), 'true')
  assert.equal(await button('JSON').count(), 0)
  assert.equal(parse(await config.innerText())[0].config.transport, 'stdio')
  assert.equal(calls.filter((action) => action === 'addAgent').length, 1)
  assert.ok(!calls.some((action) => ['discoverSessions', 'launchAgent', 'piConnect'].includes(action)))
})
