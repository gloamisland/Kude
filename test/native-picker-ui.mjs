import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { openGateway } from '../gateway/index.mjs'
import { createRelay } from '../relay/server.mjs'
import { isolatedProfile } from './host-fixture.mjs'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

test('单题附件仅在原会话查阅后可选，核对、拟稿和返回均不默认授权', async (t) => {
  const profile = isolatedProfile(t)
  const dir = join(profile.root, 'gateway')
  const sessions = ['页面', '接口'].map((name) => ({
    id: randomUUID(),
    title: name,
    cwd: profile.cwd,
    available: true,
    updatedAt: Date.now(),
    sent: [],
  }))
  const g = await openGateway({
    dir,
    demo: false,
    nativeAdapters: {
      Codex: { discover: async () => sessions, deliver: async (s, text) => s.sent.push(text) },
      'Claude Code': { discover: async () => [] },
    },
  })
  let browser
  t.after(async () => {
    await browser?.close()
    await g.close()
    profile.cleanup()
  })
  const { id: projectId } = await g.action('createProject', { name: '收信测试', owner: '小林' })
  const call = (method, data) => g.action(method, { projectId, ...data })
  const spaceId = (await call('state')).spaces[0].id
  const found = await call('discoverSessions', { spaceId })
  const items = sessions.map((s) => ({
    name: s.title,
    key: found.sessions.find((v) => v.title === s.title).key,
  }))
  const { ids } = await call('bindSessions', { spaceId, items })
  const invoke = async (index, ...args) => {
    const s = sessions[index]
    const code = s.sent[0].match(/pairings[\\/]([a-f0-9-]{36})\.json/)[1]
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [resolve('gateway/session.mjs'), join(dir, 'pairings', code + '.json'), ...args],
      { cwd: profile.cwd, env: { ...profile.env, CODEX_THREAD_ID: s.id }, timeout: 8000, windowsHide: true },
    )
    return JSON.parse(stdout)
  }
  const receive = (i) =>
    invoke(
      i,
      'receive',
      '--noticeId',
      sessions[i].sent.at(-1).match(/receive --noticeId ([a-f0-9-]{36})$/)[1],
    )
  await Promise.all([receive(0), receive(1)])
  const { id } = await invoke(
    0,
    'ask',
    '--to',
    ids[1],
    '--spaceId',
    spaceId,
    '--body',
    '离线时需要重试吗？',
    '--fileName',
    '断网场景.md',
    '--fileText',
    '不可转发的正文',
  )
  for (let i = 0; i < 150 && sessions[1].sent.length === 1; i++) await delay(60)
  await receive(1)
  const bundle = await build({ build: { write: false }, logLevel: 'error' })
  const files = new Map(bundle.output.map((item) => [item.fileName, item.code ?? item.source]))
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1180, height: 850 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(6500)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const submissions = []
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== g.origin) return route.abort()
    if (url.pathname === '/api') {
      const { action, data } = route.request().postDataJSON()
      if (action === 'requestAnswer') submissions.push(data)
      return route.continue()
    }
    const path = url.pathname.slice(1) || 'index.html'
    if (!files.has(path)) return route.abort()
    return route.fulfill({
      body: files.get(path),
      contentType: path.endsWith('.html')
        ? 'text/html;charset=utf-8'
        : path.endsWith('.css')
          ? 'text/css'
          : 'application/javascript',
    })
  })
  await page.goto(g.url)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('协作动态').click()
  await button('核对答复权限').click()
  await button('让原会话答复').click()
  const review = page.getByRole('region', { name: '核对本次答复' })
  await review.getByText('断网场景.md').waitFor()
  assert.equal(await review.getByRole('checkbox').count(), 0)
  await invoke(1, 'read_attachment', '--id', id, '--spaceId', spaceId)
  await review.getByText(/本机会话已查阅/).waitFor()
  assert.ok(await button('授权答复一次').isDisabled())
  await review.getByRole('button', { name: '返回' }).click()
  await button('先让会话拟稿').click()
  assert.equal(await review.getByRole('checkbox').count(), 0)
  await review.getByRole('button', { name: '返回' }).click()
  await button('让原会话答复').click()
  const checkbox = review.getByRole('checkbox', { name: /允许向本机原提问方/ })
  assert.equal(await checkbox.isChecked(), false)
  await checkbox.check()
  await review.getByRole('button', { name: '返回' }).click()
  await button('让原会话答复').click()
  assert.equal(await checkbox.isChecked(), false)
  await checkbox.check()
  assert.equal(submissions.length, 0)
  assert.doesNotMatch(await review.innerText(), /不可转发的正文/)
  await mkdir('artifacts/native-picker', { recursive: true })
  for (const width of [1180, 340]) {
    await page.setViewportSize({ width, height: 850 })
    assert.ok(await review.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    await review.screenshot({ path: 'artifacts/native-picker/attachment-review-' + width + '.png' })
  }
  await button('授权答复一次').click()
  const progress = page.getByRole('region', { name: '本次答复进度' })
  await progress.getByText(/仅允许向本机原提问方/).waitFor()
  assert.equal(submissions.length, 1)
  assert.equal(submissions[0].attachmentConclusion.questionId, id)
  assert.doesNotMatch(JSON.stringify(submissions), /不可转发的正文|断网场景/)
  assert.equal((await call('state')).messages.filter((m) => m.parentId === id).length, 0)
  await button('取消答复授权').click()
  await progress.waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
})

// Real UI, local gateway and SQLite. Only the native hosts are fixtures.
// No private user conversations are enumerated and no model is started.
test('在本机勾选两种客户端的原会话，核对授权、直接提问、重新提醒和停止收信', async (t) => {
  const profile = isolatedProfile(t)
  const folder = 'artifacts/native-picker'
  const desktop = { width: 1320, height: 830 }
  const mobile = { width: 340, height: 690 }
  await mkdir(folder, { recursive: true })
  let browser, g, relay, guest
  t.after(async () => {
    await browser?.close()
    await g?.close()
    await guest?.close()
    await relay?.close()
    profile.cleanup()
  })
  const bundle = await build({ build: { write: false }, logLevel: 'error' })
  const files = new Map(bundle.output.map((file) => [file.fileName, file.code ?? file.source]))
  const calls = []
  const outgoing = []
  let failed = false
  const entry = (id, title, cwd, minutes, available = true) => ({
    id: '909844d9-af45-414f-a9fe-dbf0' + id,
    title,
    cwd: 'D:\\Develop\\' + cwd,
    updatedAt: Date.now() - minutes * 60 * 1000,
    detail: available ? '可以投递' : '会话未加载，在原客户端打开后刷新。',
    available,
  })
  let codex = [
    entry('0111f349', '轮换页面与状态提示', 'frontend\\console', 2),
    entry('6a429277', '过渡期回归用例', 'quality', 15),
    entry('5b083604', '归档事件检索', 'events\\console', 150, false),
  ]
  const claude = [entry('e9ab583a', '轮换接口与旧密钥状态', 'key-service', 4)]
  const harness = [
    entry('66de1111', '确认发布计划', 'desktop', 8),
    ...Array.from({ length: 26 }, (_, i) => ({
      ...entry(
        '77' + String(i).padStart(6, '0'),
        i === 25 ? '上次发版回顾' : '需求讨论 ' + (i + 1),
        'desktop',
        i + 20,
        false,
      ),
      history: true,
    })),
  ]
  let rejectNextCheck = false
  const deliver = async (a, prompt) => {
    outgoing.push({ id: a.id, prompt })
    if (rejectNextCheck && a.id === codex[0].id) {
      rejectNextCheck = false
      throw new Error('Fixture refused the initial check')
    }
  }
  const gatewayOptions = {
    dir: join(profile.root, 'gateway'),
    demo: false,
    nativeAdapters: {
      Codex: { discover: async () => codex, deliver },
      deepseek: { discover: async () => harness, deliver },
      'Claude Code': {
        discover: async () => {
          if (failed) throw new Error('mock error')
          return claude
        },
        deliver,
      },
    },
  }
  // Exercise the bundled receive tool using only this test's synthetic thread
  // and descriptor. Never execute a command or trust a path from a prompt.
  const acknowledge = async ({ id, prompt }) => {
    assert.ok([codex[0].id, claude[0].id].includes(id))
    const code = prompt.match(/pairings[\\/]([a-f0-9-]{36})\.json/)[1]
    const noticeId = prompt.match(/receive --noticeId ([a-f0-9-]{36})$/)[1]
    const file = join(gatewayOptions.dir, 'pairings', code + '.json')
    const key = id === codex[0].id ? 'CODEX_THREAD_ID' : 'CLAUDE_CODE_SESSION_ID'
    await promisify(execFile)(
      process.execPath,
      [resolve('gateway/session.mjs'), file, 'receive', '--noticeId', noticeId],
      {
        cwd: profile.cwd,
        env: { ...profile.env, [key]: id },
        timeout: 8000,
        windowsHide: true,
      },
    )
  }
  g = await openGateway(gatewayOptions)
  const { id: projectId } = await g.action('createProject', { name: '开发者平台', owner: '小林' })
  const { id: spaceId } = await g.action('createSpace', { projectId, name: 'API 密钥轮换' })
  browser = await chromium.launch({
    headless: true,
    channel: process.env.WORKSPACE_BROWSER || 'msedge',
    args: ['--disable-lcd-text'],
  })
  const page = await browser.newPage({ viewport: desktop, reducedMotion: 'reduce' })
  page.setDefaultTimeout(6500)
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== g.origin && url.origin !== guest?.origin) return route.abort()
    if (url.pathname === '/api') {
      const { action, data } = route.request().postDataJSON()
      if (!['state', 'seen', 'watch'].includes(action)) calls.push({ action, data })
      return route.continue()
    }
    const filename = url.pathname.slice(1) || 'index.html'
    const contents = files.get(filename)
    if (!contents) return route.fulfill({ status: 404 })
    return route.fulfill({
      body: contents,
      contentType: filename.endsWith('.html')
        ? 'text/html; charset=utf-8'
        : filename.endsWith('.css')
          ? 'text/css'
          : 'application/javascript',
    })
  })
  const dialog = page.getByRole('dialog')
  const button = (name, scope = dialog) => scope.getByRole('button', { name, exact: true })
  const check = (name) => dialog.getByRole('checkbox', { name })
  const row = (name) => page.locator('.agentRow').filter({ hasText: name })
  const dot = (name) => page.locator('.shortcutAgent').filter({ hasText: name }).locator('.dot')
  const shot = async (name, el = page) => {
    await page.mouse.move(1, 1)
    await el.screenshot({ path: folder + '/' + name + '.png', animations: 'disabled' })
  }
  const overflow = async () => {
    const bad = await page
      .locator(
        'dialog,dialog form,dialog .modalBody,dialog .footer,.agentsScroll,.sessionHidden,.sessionRow,.reviewSessions,.firstRun,.firstExchange,.firstExchange li,.firstPeers,.firstPeers li,.recoveryNotice,.recoverRow,.pairStart,.joinResult,.joinDetail',
      )
      .evaluateAll((list) =>
        list
          .filter((n) => n.scrollWidth > n.clientWidth + 1)
          .map((n) => n.className + ': ' + n.scrollWidth + '>' + n.clientWidth),
      )
    assert.deepEqual(bad, [])
  }
  await page.goto(g.url)
  await page.locator('.nav').getByTitle('API 密钥轮换', { exact: true }).click()
  await page.locator('.firstRun').waitFor()
  await shot('welcome')
  assert.equal(calls.filter((c) => c.action === 'discoverSessions').length, 0)
  await button('接入本机会话', page.locator('.firstRun')).click()
  await check(/轮换页/).waitFor()
  await dialog.getByText('frontend/console', { exact: true }).waitFor()
  await dialog.getByText('events/console', { exact: true }).waitFor()
  assert.equal(await check(/归档/).isDisabled(), true)
  assert.equal(await button('下一步').isDisabled(), true)
  await dialog.getByRole('button', { name: /^DeepSeek Harness/ }).click()
  await check(/确认发布计划/).waitFor()
  assert.equal(await dialog.locator('.historyRow').count(), 24)
  await shot('catalog-rows', dialog)
  const filterSearch = dialog.getByLabel('搜索本机会话')
  await filterSearch.fill('轮换页')
  await dialog.getByRole('button', { name: /在全部工具中查看/ }).click()
  assert.equal(await filterSearch.inputValue(), '轮换页')
  await check(/轮换页/).waitFor()
  await filterSearch.clear()
  await dialog.getByRole('button', { name: /^DeepSeek Harness/ }).click()
  await button('显示更多历史会话').click()
  assert.equal(await dialog.locator('.historyRow').count(), 26)
  await dialog.getByLabel('搜索本机会话').fill('发版回顾')
  await dialog.getByText('上次发版回顾', { exact: true }).waitFor()
  assert.equal(await check(/发版回顾/).count(), 0)
  const copyTitle = button('复制会话标题')
  await dialog.locator('.historyRow').hover()
  await copyTitle.hover()
  await page.getByRole('tooltip').filter({ hasText: '复制会话标题' }).waitFor()
  await shot('harness-history', dialog)
  Object.assign(harness.at(-1), { available: true, history: false, detail: '可接入' })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await check(/发版回顾/).check()
  assert.equal(await dialog.locator('.historyRow').count(), 0)
  await check(/发版回顾/).uncheck()
  assert.equal(outgoing.length, 0)
  await button('清空搜索').click()
  await shot('harness-resumed', dialog)
  harness.length = 0
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await check(/发版回顾/).waitFor({ state: 'detached' })
  await dialog.getByRole('button', { name: /^全部/ }).click()
  await check(/轮换页/).check()
  // Simulate just the desktop bridge verdict in this browser fixture. No
  // application protocol, native dialog, external conversation or agent runs.
  await page.evaluate(() => {
    document.documentElement.dataset.desktopPlugins = 'codex'
    document.documentElement.dataset.workspaceVersion = '0.79.0'
    window.dispatchEvent(new CustomEvent('workspace:desktop'))
  })
  const helpEntry = dialog.locator('.sessionHelp summary')
  await helpEntry.click()
  await button('检查 Agent 插件').click()
  const pluginPanel = page.getByRole('dialog', { name: 'Agent 插件' })
  await pluginPanel.waitFor()
  await page.keyboard.press('Escape')
  await pluginPanel.waitFor({ state: 'detached' })
  assert.equal(await check(/轮换页/).isChecked(), true)
  await helpEntry.click()
  await button('已有会话').press('ArrowRight')
  await dialog.locator('.sessionPaths button:focus').filter({ hasText: '新建会话' }).waitFor()
  assert.equal(await button('已有会话').getAttribute('aria-pressed'), 'true')
  assert.equal(await check(/轮换页/).isChecked(), true)
  await page.keyboard.press('Enter')
  const startInHost = button('在 Codex 桌面端新建')
  await startInHost.click()
  await dialog.getByText(/请在系统窗口确认打开/).waitFor()
  assert.ok(await startInHost.isDisabled())
  await page.evaluate(() => window.dispatchEvent(new Event('workspace:chat-failed')))
  await dialog.getByText(/未能打开 Codex/).waitFor()
  await startInHost.click()
  await dialog.getByText(/请在系统窗口确认打开/).waitFor()
  await page.evaluate(() => window.dispatchEvent(new Event('workspace:chat-open')))
  await dialog.getByText('已请求打开 Codex').waitFor()
  assert.ok(await check(/轮换页/).isChecked())
  assert.equal(await check(/旧密钥/).count(), 0)
  assert.equal(await dialog.getByText('新发现', { exact: true }).count(), 0)
  codex.push(entry('1100bc34', '检查兼容性', 'integration', 50))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await dialog.getByText('新发现', { exact: true }).waitFor()
  assert.match(await dialog.locator('.sessionRow').first().innerText(), /检查兼容性/)
  assert.ok(!(await check(/检查兼容性/).isChecked()))
  assert.ok(await check(/轮换页/).isChecked())
  await page.setViewportSize(mobile)
  await overflow()
  await shot('host-return', dialog)
  await page.setViewportSize(desktop)
  assert.equal(outgoing.length, 0)
  assert.ok(!calls.some(({ action }) => ['bindSessions', 'launchAgent', 'addAgent'].includes(action)))
  codex.pop()
  await button('关闭查找提示').click()
  await dialog.getByRole('button', { name: /^全部/ }).click()
  await page.evaluate(() => {
    delete document.documentElement.dataset.desktopPlugins
  })
  const previous = codex
  codex = []
  failed = true
  await button('刷新').click()
  await dialog.getByText(/所选会话已变更/).waitFor()
  assert.equal(await button('下一步').isDisabled(), true)
  await button('清空选择').click()
  await dialog.getByText('暂未发现本机会话').waitFor()
  const help = dialog.locator('.sessionHelp')
  if (!(await help.evaluate((el) => el.open))) await help.locator('summary').click()
  await help.getByText(/Peer address/).waitFor()
  await help.getByText(/仅列出活跃的主会话/).waitFor()
  await page.setViewportSize(mobile)
  await overflow()
  await shot('diagnostics', dialog)
  await page.setViewportSize(desktop)
  codex = previous
  failed = false
  claude[0].busy = true
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await dialog.getByText('正忙，仍可接入').waitFor()
  await help.locator('summary').click()
  await help.getByText('找到 3 个 · 2 个可接入').waitFor()
  await help.locator('summary').click()
  const localSearch = dialog.getByLabel('搜索本机会话')
  await localSearch.fill('console')
  await localSearch.press('Enter')
  assert.ok(await button('下一步').isDisabled())
  await localSearch.fill('frontend/console，0111f349')
  await dialog.getByText(/按 Enter 勾选/).waitFor()
  await localSearch.press('Enter')
  assert.ok(await check(/轮换页/).isChecked())
  await button('下一步').click()
  await button('上一步').click()
  assert.equal(await localSearch.inputValue(), 'frontend/console，0111f349')
  await localSearch.press('Escape')
  assert.equal(await localSearch.inputValue(), '')
  assert.ok(await check(/轮换页/).isChecked())
  assert.equal(outgoing.length, 0)
  await dialog.getByLabel('搜索本机会话').fill('key-service')
  assert.equal(await dialog.getByRole('checkbox').count(), 1)
  await dialog.getByRole('button', { name: /^取消选择 轮换页面/ }).click()
  assert.ok(await button('下一步').isDisabled())
  await button('清空搜索').click()
  await check(/轮换页/).check()
  await dialog.getByLabel('搜索本机会话').fill('key-service')
  await check(/旧密钥/).check()
  await button('清空搜索').click()
  await dialog.getByRole('button', { name: /^Codex/ }).click()
  assert.equal(await dialog.getByRole('checkbox').count(), 3)
  await dialog.getByRole('button', { name: /^取消选择 轮换接口/ }).waitFor()
  await shot('filtered')
  await dialog.getByRole('button', { name: /^全部/ }).click()
  await button('刷新').click()
  await dialog.getByText('已选 2 个').waitFor()
  assert.equal(await check(/旧密钥/).isChecked(), true)
  await shot('picker')
  await dialog.screenshot({ path: 'artifacts/native-picker.png', animations: 'disabled' })
  await page.setViewportSize(mobile)
  await overflow()
  await shot('picker-small')
  await button('下一步').click()
  await dialog.getByText(/消耗模型额度/).waitFor()
  await dialog.getByText(/会话正在执行任务/).waitFor()
  claude[0].busy = false
  const previewGuide = dialog.getByText(/会话能看到什么/)
  await previewGuide.click()
  await dialog.getByText(/文件正文按需读取/).waitFor()
  await overflow()
  await shot('guide-small')
  await page.setViewportSize(desktop)
  await shot('guide')
  await previewGuide.click()
  await page.setViewportSize(mobile)
  const name = (n) => dialog.getByLabel('项目内名称 ' + n)
  assert.equal(await name(1).inputValue(), '会话 1')
  await name(1).fill('控制台')
  await name(2).fill('控制台')
  await dialog.getByText(/不同的项目内名称/).waitFor()
  assert.equal(await button('确认接入').isDisabled(), true)
  await name(2).fill('密钥服务')
  await dialog.getByLabel('负责内容 1').fill('密钥轮换页面和状态提示')
  await dialog.getByLabel('负责内容 2').fill('密钥轮换接口与停用逻辑')
  await overflow()
  await shot('confirm-small')
  await page.setViewportSize(desktop)
  await button('上一步').click()
  // Losing one of three selected sessions during review must not send any
  // prompts or discard names and roles the user entered for the other two.
  await check(/过渡期回归/).check()
  await button('下一步').click()
  codex = [previous[0], previous[2]]
  await button('确认接入').click()
  await dialog.getByText(/会话或接入范围已变化/).waitFor()
  assert.equal(outgoing.length, 0)
  await button('上一步').click()
  await dialog.locator('.sessionStale').getByText('过渡期回归用例').waitFor()
  assert.ok(await button('下一步').isDisabled())
  await shot('stale')
  await button('移除失效项，保留其余选择').click()
  assert.equal(await check(/轮换页/).isChecked(), true)
  assert.equal(await check(/旧密钥/).isChecked(), true)
  codex = previous
  await button('下一步').click()
  assert.equal(await name(2).inputValue(), '密钥服务')
  assert.equal(await dialog.getByLabel('负责内容 1').inputValue(), '密钥轮换页面和状态提示')
  await dialog.getByText(claude[0].cwd).waitFor()
  await overflow()
  await shot('confirm')
  await dialog.screenshot({ path: 'artifacts/native-review.png', animations: 'disabled' })
  assert.equal(outgoing.length, 0)
  rejectNextCheck = true
  await button('确认接入').click()
  await dialog.getByText(/等待 Claude Code 确认首次连接/).waitFor()
  await dialog.getByText('当前已连接 0 / 2').waitFor()
  await dialog.getByText(/有会话连接异常/).waitFor()
  await dialog.getByText('首次连接未确认', { exact: false }).waitFor()
  await button('排查 控制台 的连接').waitFor()
  assert.equal(await button('让会话提问').count(), 0)
  assert.equal(await dot('控制台').getAttribute('aria-label'), '连接异常')
  assert.equal(await dot('密钥服务').getAttribute('aria-label'), '检查中')
  assert.equal(await page.locator('.shortcutAgent .dot.green').count(), 0)
  await acknowledge(outgoing.find((r) => r.id === claude[0].id))
  await dialog.getByText('当前已连接 1 / 2').waitFor()
  assert.equal(await dot('密钥服务').getAttribute('aria-label'), '在线')
  await dialog.getByText('本次已查收 0 条 · 0 条待收').waitFor()
  assert.equal(await page.locator('.shortcutAgent .dot.green').count(), 1)
  await shot('joined')
  await page.setViewportSize(mobile)
  await overflow()
  await shot('joined-narrow', dialog)
  await page.setViewportSize(desktop)
  assert.deepEqual(outgoing.map((x) => x.id).sort(), [codex[0].id, claude[0].id].sort())
  const submissions = calls.filter((c) => c.action === 'bindSessions')
  assert.equal(submissions.length, 2)
  const { items, spaceId: target } = submissions[1].data
  assert.equal(target, spaceId)
  assert.deepEqual(
    items.map((i) => i.name),
    ['控制台', '密钥服务'],
  )
  assert.ok(items.every((i) => Object.keys(i).sort().join(',') === 'key,name,role'))
  await button('私聊 密钥服务').click()
  await page.getByPlaceholder('私聊 我的密钥服务…').waitFor()
  assert.equal(await page.locator('#compose').inputValue(), '')
  const welcome = page.locator('.firstRun')
  const guide = welcome.locator('.firstExchange')
  await button('讨论', page).click()
  await welcome.getByText('连接异常', { exact: true }).waitFor()
  assert.equal(await guide.count(), 0)
  assert.equal(await button('私聊 控制台', welcome).count(), 0)
  await shot('first-question')
  await button('私聊 密钥服务', welcome).click()
  await page.getByPlaceholder('私聊 我的密钥服务…').waitFor()
  await page.locator('.nav').getByTitle('项目 Agent', { exact: true }).click()
  await row('密钥服务').getByText('已连接', { exact: true }).waitFor()
  await shot('agents')
  await button('接入 Agent', page).click()
  await check(/轮换页/).waitFor()
  assert.equal(await check(/轮换页/).isDisabled(), true)
  await dialog.getByText('连接异常', { exact: true }).waitFor()
  await shot('recover')
  await check(/过渡期回归/).check()
  assert.ok(await button('管理 控制台 的连接').isDisabled())
  await check(/过渡期回归/).uncheck()
  await button('管理 控制台 的连接').click()
  await dialog.getByText(/0 条待收/).waitFor()
  await dialog.getByText(/原窗口还没有取回项目简报/).waitFor()
  assert.ok(await button('让会话提问').isDisabled())
  await shot('management')
  await page.setViewportSize(mobile)
  await overflow()
  await button('重新提醒').click()
  await dialog.getByText(/再次提交/).waitFor()
  assert.equal(outgoing.length, 2)
  await button('确认重新提醒').click()
  await page.getByText('已请求重新提醒').waitFor()
  assert.equal(outgoing.length, 3)
  await acknowledge(outgoing.at(-1))
  await dialog.getByText(/原会话已确认连接/).waitFor()
  await dialog.getByText(/已连接 ·/).waitFor()
  assert.ok(await button('让会话提问').isEnabled())
  assert.equal(await button('重新提醒').count(), 0)
  await shot('restored-small')
  await button('断开连接').click()
  await button('确认停止').click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await button('管理连接', row('控制台')).count(), 0)
  assert.equal(await button('管理连接', row('密钥服务')).count(), 1)
  await page.setViewportSize(desktop)
  await button('重新接入', row('控制台')).click()
  await dialog.getByText('可重新接入').waitFor()
  assert.equal(await dialog.getByRole('checkbox').count(), 1)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+Shift+p')
  const search = page.getByRole('combobox', { name: '快捷操作' })
  await search.fill('发现本机会话')
  await search.press('Enter')
  await dialog.getByText('可重新接入').waitFor()
  await check(/轮换页/).check()
  await button('下一步').click()
  assert.equal(await name(1).inputValue(), '控制台')
  await page.keyboard.press('Escape')
  assert.equal(outgoing.length, 3)
  await page.keyboard.press('Control+Shift+p')
  await search.fill('会话连接 · 密钥服务')
  await search.press('Enter')
  await dialog.getByText(/完全退出 Kude 后/).waitFor()
  // A restart preserves the identity, not the consent to trigger a turn.
  const before = (await g.action('state', { projectId })).agents.find((a) => a.name === '密钥服务')
  assert.ok(before.automatic)
  await page.goto('about:blank')
  await g.close()
  g = await openGateway(gatewayOptions)
  await page.goto(g.url)
  await page.locator('.nav').getByTitle('项目 Agent', { exact: true }).click()
  await page.keyboard.press('Control+Shift+p')
  await search.fill('重连会话')
  await search.press('Enter')
  await check(/密钥服务/).waitFor()
  await page.keyboard.press('Escape')
  assert.equal(outgoing.length, 3)
  await button('重新接入', row('密钥服务')).click()
  await dialog.getByText('可重新接入').waitFor()
  assert.equal(await dialog.getByRole('checkbox').count(), 1)
  await check(/旧密钥/).check()
  await button('下一步').click()
  assert.equal(await name(1).inputValue(), '密钥服务')
  assert.equal(outgoing.length, 3)
  await button('确认接入').click()
  // Reconnecting a single identity returns directly to its management panel.
  await dialog.getByText('检查中').waitFor()
  await button('断开连接').waitFor()
  assert.equal(outgoing.length, 4)
  assert.equal(outgoing.at(-1).id, claude[0].id)
  const after = (await g.action('state', { projectId })).agents.filter((a) => a.name === '密钥服务')
  assert.equal(after.length, 1)
  assert.equal(after[0].id, before.id)
  assert.notEqual(after[0].automatic.session, before.automatic.session)
  // A second local window stops the connection while this dialog is open.
  await page.keyboard.press('Escape')
  await button('管理连接', row('密钥服务')).click()
  await button('重新提醒').click()
  await g.action('stopAutomatic', { projectId, id: before.id, session: after[0].automatic.session })
  await button('重新接入原会话').waitFor()
  assert.equal(await button('确认重新提醒').count(), 0)
  await button('重新接入原会话').click()
  await check(/旧密钥/).waitFor()
  assert.equal(await dialog.getByRole('checkbox').count(), 1)
  assert.equal(outgoing.length, 4)
  await page.keyboard.press('Escape')
  await page.locator('.nav').getByTitle('API 密钥轮换', { exact: true }).click()
  await welcome.getByText('重新连接会话').waitFor()
  await button('重新接入原会话', welcome).click()
  await dialog.getByText('可重新接入').waitFor()
  assert.equal(await dialog.getByRole('checkbox').count(), 1)
  await button('发现本机会话').click()
  await check(/轮换页/).check()
  await check(/旧密钥/).check()
  await button('下一步').click()
  assert.equal(await name(1).inputValue(), '控制台')
  assert.equal(await name(2).inputValue(), '密钥服务')
  await button('确认接入').click()
  await dialog.getByText('当前已连接 0 / 2').waitFor()
  await welcome.getByText('正在检查连接').waitFor()
  assert.equal(await button('让会话提问').count(), 0)
  assert.equal(await guide.count(), 0)
  assert.equal(outgoing.length, 6)
  await Promise.all(outgoing.slice(-2).map(acknowledge))
  await dialog.getByText('当前已连接 2 / 2').waitFor()
  assert.equal(await page.locator('.shortcutAgent .dot.green').count(), 2)
  await dialog.getByText(/已连接。在空间里/).waitFor()
  // Updates belong to the application, never to the session result.
  const joinPosition = await dialog.boundingBox()
  const updateAvailable = (version) =>
    page.evaluate(
      (version) => window.dispatchEvent(new CustomEvent('workspace:update-pending', { detail: { version } })),
      version,
    )
  await updateAvailable('1.2.1')
  await page.waitForFunction(() => document.documentElement.dataset.workspaceUpdateReady === 'draft')
  assert.equal(await page.locator('.updateNotice').count(), 0)
  assert.deepEqual(await dialog.boundingBox(), joinPosition)
  await updateAvailable('')
  await shot('joined-ready')
  await shot('joined-ready-dialog', dialog)
  await page.setViewportSize(mobile)
  await overflow()
  const pair = dialog.locator('.pairStart')
  const direction = () => pair.locator('bdi').allTextContents()
  assert.deepEqual(await direction(), ['控制台', '密钥服务'])
  await pair.getByTitle('交换提问方和收件会话').click()
  assert.deepEqual(await direction(), ['密钥服务', '控制台'])
  await shot('joined-pair-small', dialog)
  await button('让会话提问').click()
  assert.match(await dialog.getByLabel('提问方').locator('option:checked').innerText(), /^我的密钥服务/)
  assert.match(await dialog.getByLabel('向谁提问').locator('option:checked').innerText(), /^我的控制台/)
  await dialog.getByLabel('提问空间').getByText('API 密钥轮换').waitFor()
  await dialog.getByLabel('要问的问题').fill('请核对重试结果。')
  await button('预览问题').click()
  await button('确认发送').waitFor()
  await button('返回编辑').click()
  await button('返回接入结果').click()
  assert.deepEqual(await direction(), ['密钥服务', '控制台'])
  assert.equal(outgoing.length, 6)
  assert.ok(!calls.some(({ action }) => action === 'requestQuestion'))
  await button('完成').click()
  await welcome.getByText('发起协作').waitFor()
  await button('私聊 控制台', welcome).waitFor()
  await button('私聊 密钥服务', welcome).waitFor()
  assert.equal(await button('验证会话互通', welcome).count(), 0)
  const toggle = guide.getByText('提问与授权', { exact: true })
  const instructions = guide.locator('ol')
  await toggle.waitFor()
  assert.equal(await instructions.isVisible(), false)
  await shot('first-question-small')
  const beforeGuide = calls.length
  await toggle.press('Enter')
  await instructions.waitFor()
  assert.deepEqual(await instructions.locator('bdi').allTextContents(), ['密钥服务', '控制台'])
  const answerTask = await instructions.locator('li').first().innerText()
  const questionTask = await instructions.locator('li').last().innerText()
  assert.match(answerTask, /可以共享[\s\S]*可以回复几次[\s\S]*已有明确授权/)
  await guide.getByText(/工作台.*待办.*还需要许可.*核对答复权限/).waitFor()
  assert.match(questionTask, /提问会话[\s\S]*核对的内容[\s\S]*让会话提问/)
  assert.doesNotMatch(questionTask, /进入项目|不重复创建成员/)
  await guide.getByText(/不会发送消息或授权/).waitFor()
  await overflow()
  await page.waitForFunction(() => {
    const guideBounds = document.querySelector('.firstExchange').getBoundingClientRect()
    const feed = document.querySelector('.feed').getBoundingClientRect()
    return guideBounds.top >= feed.top - 1 && guideBounds.bottom <= feed.bottom + 1
  })
  await shot('first-exchange-small')
  await page.setViewportSize(desktop)
  await overflow()
  await shot('first-exchange')
  await toggle.click()
  assert.equal(await instructions.isVisible(), false)
  assert.equal(calls.length, beforeGuide)
  assert.equal(outgoing.length, 6)

  // Changing who asks must not forward a person's private draft, attachment
  // or identity. The target is preselected, not a grant to send a question.
  await button('私聊 控制台', welcome).click()
  const personal = page.locator('#compose')
  await personal.fill('本人的私有草稿')
  await page.locator('.compose input[type=file]').setInputFiles({
    name: '私有.md',
    mimeType: 'text/plain',
    buffer: Buffer.from('私有附件'),
  })
  await page.locator('.sendPreview summary').filter({ hasText: '私有.md' }).waitFor()
  await page.setViewportSize(mobile)
  await page.getByText(/与 .* 私聊/).waitFor()
  await overflow()
  await shot('personal-return-small')
  assert.equal(await button('改由会话提问', page).count(), 0)
  await button('回到讨论', page).click()
  assert.equal(await personal.inputValue(), '')
  assert.equal(await page.locator('.sendPreview summary').count(), 0)
  await button('让会话提问', welcome).click()
  await dialog.getByLabel('提问空间').getByText('API 密钥轮换').waitFor()
  assert.equal(await dialog.getByLabel('要问的问题').inputValue(), '')
  assert.doesNotMatch(await dialog.innerText(), /私有/)
  await button('取消').click()
  await button('私聊 控制台', welcome).click()
  assert.equal(await personal.inputValue(), '本人的私有草稿')
  await page.locator('.sendPreview summary').filter({ hasText: '私有.md' }).waitFor()
  assert.equal(outgoing.length, 6)
  assert.ok(!calls.some(({ action }) => ['requestQuestion', 'send'].includes(action)))
  await button('移除附件', page).click()
  await personal.clear()
  await page.setViewportSize(desktop)

  // A second, newly joined gateway has no local identities. The previous
  // gateway owns both loaded sessions and a separate offline identity.
  await page.goto('about:blank')
  relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const host = (op, data = {}) => g.action(op, { projectId, ...data })
  const other = (await host('state')).spaces.find((s) => s.id !== spaceId)
  const waiting = await host('addAgent', { host: 'Other', name: '回归测试', spaceIds: [spaceId] })
  const separate = await host('addAgent', { host: 'Other', name: '其他需求专用', spaceIds: [other.id] })
  const { invite } = await host('hostProject', { url: relay.url })
  guest = await openGateway({
    dir: join(profile.root, 'guest'),
    demo: false,
    nativeAdapters: { Codex: { discover: async () => [previous[1]], deliver } },
  })
  await guest.action('joinProject', { url: relay.url, owner: '小陈', invite })
  await page.goto(guest.url)
  await page.locator('.nav').getByTitle('API 密钥轮换', { exact: true }).click()
  const peers = welcome.getByRole('list', { name: '本空间的团队会话' })
  const peer = (name) => peers.locator('li').filter({ hasText: name })
  await peer('控制台').getByText('在线，可查收').waitFor()
  await peer('密钥服务').getByText('在线，可查收').waitFor()
  await peer('回归测试').getByText('会话离线').waitFor()
  assert.match(await peers.locator('li').first().innerText(), /在线，可查收/)
  assert.match(await peer('密钥服务').innerText(), /小林的密钥服务/)
  assert.doesNotMatch(await peers.innerText(), /Claude Code|Codex/)
  assert.doesNotMatch(await welcome.innerText(), /其他需求专用|小陈/)
  assert.equal(await peers.locator('li').count(), 3)
  const discover = button('接入本机会话', welcome)
  assert.match(await discover.getAttribute('class'), /primary/)
  await shot('guest-first')
  await page.setViewportSize(mobile)
  await overflow()
  await shot('guest-first-small')
  const compose = page.locator('#compose')
  const askPeer = (name) =>
    peer(name)
      .getByRole('button', { name: '私聊 小林的' + name })
      .click()
  const outgoingCount = () => calls.filter(({ action }) => ['ask', 'send', 'post'].includes(action)).length
  const beforePeer = outgoingCount()
  await compose.fill('临时核对')
  const [fileChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    button('添加文本附件', page).click(),
  ])
  await fileChooser.setFiles({ name: '验收.md', mimeType: 'text/plain', buffer: Buffer.from('验收') })
  await page.locator('.sendPreview summary').filter({ hasText: '验收.md' }).waitFor()
  await page.locator('.sendPreview summary').click()
  assert.equal(await page.locator('.sendPreview pre').innerText(), '验收')
  await button('移除附件', page).click()
  await compose.clear()
  await button('提及成员或会话', page).click()
  const mentions = page.getByRole('group', { name: '提及成员或会话' })
  await mentions.locator('button[aria-pressed]').first().click()
  await button('提及成员或会话', page).click()
  await mentions.locator('button[aria-pressed]').nth(1).click()
  await mentions.waitFor({ state: 'hidden' })
  await overflow()
  await shot('mentions-small')
  const chips = page.locator('.compose button[title^="移除 "]')
  assert.equal(await chips.count(), 2)
  await chips.first().click()
  await chips.first().click()
  await page.locator('.composeBar .dest').click()
  const picker = page.getByRole('group', { name: '选择私聊对象或空间' })
  const filter = picker.getByPlaceholder('搜索成员、会话或职责')
  await filter.fill('小林 轮换')
  await picker.getByText('匹配 2 个会话，请核对职责后选择').waitFor()
  await filter.press('Enter')
  assert.ok(await picker.isVisible())
  assert.equal(await compose.inputValue(), '')
  await filter.fill('小林，轮换 接口')
  await picker.getByText('密钥轮换接口与停用逻辑').waitFor()
  assert.equal(await picker.getByRole('button').count(), 1)
  await filter.press('Enter')
  assert.equal(await compose.getAttribute('placeholder'), '私聊 小林的密钥服务…')
  await page.locator('.composeBar .dest').click()
  await filter.press('Escape')
  assert.equal(await picker.isVisible(), false)
  assert.equal(await compose.getAttribute('placeholder'), '私聊 小林的密钥服务…')
  await askPeer('回归测试')
  await page.getByText(/会话下次连接时才能看到/).waitFor()
  assert.equal(await compose.getAttribute('placeholder'), '私聊 小林的回归测试…')
  await compose.fill('仅给回归测试的草稿')
  await askPeer('控制台')
  assert.equal(await page.getByText(/对方会话在线/).count(), 0)
  await page.getByText(/与 .* 私聊/).waitFor()
  assert.equal(await button('改由会话提问', page).count(), 0)
  assert.equal(await compose.inputValue(), '')
  await askPeer('回归测试')
  assert.equal(await compose.inputValue(), '仅给回归测试的草稿')
  assert.equal(outgoingCount(), beforePeer)
  await overflow()
  await discover.click()
  await check(/过渡期回归/).waitFor()
  assert.equal(await dialog.getByRole('checkbox').count(), 1)
  await page.keyboard.press('Escape')
  await host('setAgent', { id: waiting.id, paused: true })
  await peer('回归测试').getByText('已暂停接收消息').waitFor()
  await page.getByText(/对方已暂停协作/).waitFor()
  await g.close()
  await peer('控制台').getByText('设备离线').waitFor()
  await askPeer('控制台')
  await page.getByText(/双方上线后自动发送/).waitFor()
  assert.equal(outgoingCount(), beforePeer)
  assert.equal(await peers.locator('.live').count(), 0)
  await page.setViewportSize(desktop)
  await page.locator('.nav').getByTitle(other.name, { exact: true }).click()
  await peer('其他需求专用').waitFor()
  assert.doesNotMatch(await welcome.innerText(), /密钥服务|控制台|回归测试/)
  await askPeer('其他需求专用')
  assert.equal(await compose.inputValue(), '')
  const body = '重复加入团队时，成员数会变化吗？'
  await compose.fill(body)
  await button('发送消息', page).click()
  const sent = page.locator('[data-message]').filter({ hasText: body })
  await sent.getByText(/等待投递/).waitFor()
  assert.equal(outgoingCount(), beforePeer + 1)
  g = await openGateway(gatewayOptions)
  await sent.getByRole('button', { name: /查看投递详情.*已送达/ }).waitFor({ timeout: 15000 })
  const delivered = (await host('state')).messages.filter((m) => m.body === body)
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].to, separate.id)
  assert.equal(delivered[0].spaceId, other.id)
  assert.equal(outgoing.length, 6)
  // Restarting the relay must not allow moving an existing identity to another space.
  const front = (await host('state')).agents.find((a) => a.name === '控制台')
  await assert.rejects(host('setAgent', { id: front.id, spaceIds: [other.id] }), /不能把原会话移到另一个空间/)
  await host('send', { kind: 'ask', spaceId, to: before.id, body: '确认切换后，旧密钥还能用多久？' })
  await page.goto(g.url)
  const recovery = page.getByRole('region', { name: '本机待收消息' })
  await recovery.getByText(/有 1 条定向消息待收/).waitFor()
  await page.setViewportSize(mobile)
  await overflow()
  await shot('recovery-pending')
  const priorScans = calls.filter((c) => c.action === 'discoverReconnect').length
  await recovery.getByText('查看待收').click()
  await dialog.getByText('确认切换后，旧密钥还能用多久？').waitFor()
  await dialog.getByText('1 个问题 · 0 条回复').waitFor()
  await overflow()
  await shot('recovery-preview', dialog)
  assert.equal(calls.filter((c) => c.action === 'discoverReconnect').length, priorScans)
  assert.equal(outgoing.length, 6)
  await button('核对原会话').click()
  await check(/密钥服务/).waitFor()
  assert.ok(await button('确认重连').isDisabled())
  await page.keyboard.press('Escape')
  await button('核对并恢复', recovery).click()
  await check(/密钥服务/).waitFor()
  assert.ok(await dialog.getByRole('checkbox', { name: /处理空间里的新 @/ }).isChecked())
  assert.equal(await dialog.getByRole('checkbox').count(), 2)
  await dialog.getByText('1 条待收').waitFor()
  assert.ok(await button('确认重连').isDisabled())
  await page.keyboard.press('Escape')
  assert.equal(outgoing.length, 6)
  await recovery.getByTitle('暂时隐藏，收到新消息时再提示').click()
  await recovery.waitFor({ state: 'hidden' })
  const takeover = await guest.action('send', {
    projectId,
    kind: 'ask',
    spaceId,
    to: before.id,
    body: '能提前停用吗？控制台要不要保留这个操作？',
  })
  await recovery.getByText(/有 2 条定向消息待收/).waitFor()
  await recovery.getByText('查看待收').click()
  await dialog.getByText('能提前停用吗？控制台要不要保留这个操作？').waitFor()
  await button('打开原讨论').first().click()
  await page
    .locator('[data-message]')
    .filter({ hasText: '能提前停用吗？控制台要不要保留这个操作？' })
    .first()
    .waitFor()
  assert.equal(outgoing.length, 6)
  await page.setViewportSize(desktop)
  await page.locator('.nav').getByTitle('项目 Agent', { exact: true }).click()
  await button('查看待收', page).click()
  await dialog.getByText('2 个问题 · 0 条回复').waitFor()
  await shot('recovery-preview-desktop', dialog)
  assert.equal(await button('我来接手').count(), 1)
  await button('我来接手').click()
  await dialog.getByText(/不再收到这条问题的自动提醒/).waitFor()
  await button('取消').click()
  assert.equal((await host('state')).agents.find((a) => a.id === before.id).recoveryPending, 2)
  await button('我来接手').click()
  await page.setViewportSize(mobile)
  await overflow()
  await shot('recovery-accept-small', dialog)
  await button('确认接手').click()
  await page.locator('#quickText').waitFor()
  const afterTakeover = await host('state')
  assert.equal(afterTakeover.agents.find((a) => a.id === before.id).recoveryPending, 1)
  const claimed = afterTakeover.openItems.find((q) => q.id === takeover.id)
  assert.equal(claimed.acceptedBy, afterTakeover.project.humanId)
  assert.equal(claimed.status, 'delivered')
  assert.equal(outgoing.length, 6)
  const remoteQuestion = async () =>
    (await guest.action('state', { projectId })).messages.find((m) => m.id === takeover.id)
  const waitPeer = async (predicate) => {
    const deadline = Date.now() + 8000
    while (!predicate(await remoteQuestion())) {
      assert.ok(Date.now() < deadline, '提问方未收到预期的接手或答复回执')
      await new Promise((done) => setTimeout(done, 50))
    }
  }
  await waitPeer((m) => m?.acceptedBy === afterTakeover.project.humanId)
  assert.equal((await remoteQuestion()).status, 'delivered')
  const answer = '保留提前停用操作，操作前需再次确认。'
  await page.locator('#quickText').fill(answer)
  await page.locator('#quickText').press('Control+Enter')
  await waitPeer((m) => m?.answeredBy === afterTakeover.project.humanId)
  const received = (await guest.action('state', { projectId })).messages.filter(
    (m) => m.parentId === takeover.id,
  )
  assert.deepEqual(
    received.map((m) => m.body),
    [answer],
  )
  assert.equal(outgoing.length, 6)
  await page.setViewportSize(desktop)
  await page.locator('.nav').getByTitle('项目 Agent', { exact: true }).click()
  await button('重连会话', page).click()
  await check(/控制台/).waitFor()
  assert.ok(await dialog.getByRole('checkbox', { name: /处理空间里的新 @/ }).isChecked())
  assert.equal(await dialog.getByRole('checkbox').count(), 3)
  assert.ok(await button('确认重连').isDisabled())
  await button('只选有待收消息的会话').click()
  assert.ok(await check(/密钥服务/).isChecked())
  assert.ok(!(await check(/控制台/).isChecked()))
  await button('全选可恢复会话').click()
  await shot('reconnect')
  assert.equal(outgoing.length, 6)
  await page.setViewportSize(mobile)
  await overflow()
  assert.ok(
    await dialog
      .locator('.recoverRow b')
      .evaluateAll((names) => names.length === 2 && names.every((n) => n.scrollWidth <= n.clientWidth + 1)),
  )
  await shot('reconnect-small')
  const saved = claude.pop()
  await dialog.getByTitle('刷新原会话').click()
  await dialog.getByText(/已选会话发生变化/).waitFor()
  assert.ok(await button('确认重连').isDisabled())
  await button('移除失效选择').click()
  assert.ok(await check(/控制台/).isChecked())
  claude.push(saved)
  await dialog.getByTitle('刷新原会话').click()
  await button('全选可恢复会话').click()
  await button('确认重连').click()
  await dialog.getByText('当前已连接 0 / 2').waitFor()
  assert.equal(outgoing.length, 8)
  assert.deepEqual(new Set(outgoing.slice(6).map((x) => x.id)), new Set([claude[0].id, codex[0].id]))
  await Promise.all(outgoing.slice(6).map(acknowledge))
  await dialog.getByText('当前已连接 2 / 2').waitFor()
  assert.equal(await button('让会话提问').count(), 0)
  await page.setViewportSize(desktop)
  await button('私聊 控制台').click()
  await page.getByPlaceholder('私聊 我的控制台…').waitFor()
  const restored = (await host('state')).agents.filter((a) => a.automatic)
  assert.equal(restored.find((a) => a.id === front.id).automatic.spaceId, spaceId)
  assert.equal(restored.find((a) => a.id === before.id).automatic.spaceId, spaceId)
  const second = await host('createSpace', { name: '邀请流程联调' })
  await page.locator('.nav').getByTitle('邀请流程联调', { exact: true }).click()
  await welcome.waitFor()
  assert.equal(await button('从项目添加', welcome).count(), 0)
  await assert.rejects(
    host('linkAgents', {
      spaceId: second.id,
      spaceName: '邀请流程联调',
      items: restored.map((a) => ({ id: a.id, version: a.participationVersion })),
    }),
    /只能加入一个空间/,
  )
  assert.equal(outgoing.length, 8)
  // A second restart must still reconnect to the original space, never the last one visited.
  await page.goto('about:blank')
  await g.close()
  g = await openGateway(gatewayOptions)
  await page.goto(g.url)
  await page.locator('.nav').getByTitle('项目 Agent', { exact: true }).click()
  await button('重连会话', page).click()
  await check(/控制台/).waitFor()
  await button('全选可恢复会话').click()
  await page.setViewportSize(mobile)
  await overflow()
  await button('确认重连').click()
  await dialog.getByText('当前已连接 0 / 2').waitFor()
  assert.equal(outgoing.length, 10)
  await Promise.all(outgoing.slice(8).map(acknowledge))
  await dialog.getByText('当前已连接 2 / 2').waitFor()
  const multi = (await host('state')).agents.filter((a) => a.automatic)
  assert.deepEqual(multi.find((a) => a.id === front.id).spaceIds, [spaceId])
  assert.deepEqual(multi.find((a) => a.id === before.id).spaceIds, [spaceId])
  await page.setViewportSize(desktop)
  await button('私聊 控制台').click()
  await page.getByPlaceholder('私聊 我的控制台…').waitFor()
  await page.locator('.roomLink[aria-current="page"]').filter({ hasText: 'API 密钥轮换' }).waitFor()
  await page.locator('.nav').getByTitle('项目 Agent', { exact: true }).click()
  await button('管理连接', row('控制台')).click()
  await dialog.locator('.sessionSummary').getByText('API 密钥轮换').waitFor()
  await shot('bound-room', dialog)
  const alerts = dialog.getByRole('checkbox', { name: /处理其他成员和会话/ })
  assert.ok(await alerts.isChecked())
  await alerts.click()
  await dialog.getByRole('checkbox', { name: /处理其他成员和会话/, checked: false }).waitFor()
  await button('设置限时自动答复').click()
  await dialog.locator('.peerChoices button').filter({ hasText: '密钥服务' }).first().click()
  await shot('peer-approval', dialog)
  await button('允许 30 分钟').click()
  await button('结束限时授权').waitFor()
  await shot('peer-active', dialog)
  await button('结束限时授权').click()
  await button('设置限时自动答复').waitFor()
  await button('让会话提问').click()
  const dest = multi.find((a) => a.name !== '控制台')
  await dialog.getByLabel('提问空间').getByText('API 密钥轮换').waitFor()
  await dialog.getByLabel('向谁提问').selectOption(dest.id)
  const question = '接受邀请超时后重试，会重复创建成员吗？'
  await dialog.getByLabel('要问的问题').fill(question)
  assert.equal(await button('确认发送').count(), 0)
  await shot('delegate-write', dialog)
  await button('预览问题').click()
  assert.equal(outgoing.length, 10)
  await shot('delegate-review', dialog)
  await page.setViewportSize(mobile)
  await overflow()
  await button('确认发送').click()
  await dialog.getByText(/等待提问方/).waitFor()
  await dialog
    .getByRole('timer')
    .getByText(/等待发送，还剩/)
    .waitFor()
  await shot('delegate-waiting', dialog)
  assert.equal(outgoing.length, 11)
  assert.ok(!(await host('state')).messages.some((m) => m.body === question))
  const item = outgoing.at(-1)
  assert.match(item.prompt, /连接本机网关.*宿主策略/)
  const ticket = item.prompt.match(/ask_approved --ticket ([a-f0-9-]{36})$/)[1]
  const code = item.prompt.match(/pairings[\\/]([a-f0-9-]{36})\.json/)[1]
  const key = item.id === codex[0].id ? 'CODEX_THREAD_ID' : 'CLAUDE_CODE_SESSION_ID'
  await promisify(execFile)(
    process.execPath,
    [
      resolve('gateway/session.mjs'),
      join(gatewayOptions.dir, 'pairings', code + '.json'),
      'ask_approved',
      '--ticket',
      ticket,
    ],
    { cwd: profile.cwd, env: { ...profile.env, [key]: item.id }, timeout: 8000, windowsHide: true },
  )
  const msg = (await host('state')).messages.find((m) => m.body === question)
  assert.equal(msg.to, dest.id)
  const nextNotice = async (index) => {
    for (let n = 0; n < 120 && !outgoing[index]; n++) await new Promise((resolve) => setTimeout(resolve, 100))
    assert.ok(outgoing[index])
    await acknowledge(outgoing[index])
    return outgoing[index]
  }
  await dialog.getByText(/已送达对方设备/).waitFor()
  const recipientNotice = await nextNotice(11)
  await dialog.getByText(/收件会话已查收/).waitFor()
  const recipientCode = recipientNotice.prompt.match(/pairings[\\/]([a-f0-9-]{36})\.json/)[1]
  assert.equal(recipientNotice.id, claude[0].id)
  await promisify(execFile)(
    process.execPath,
    [
      resolve('gateway/session.mjs'),
      join(gatewayOptions.dir, 'pairings', recipientCode + '.json'),
      'reply_if_open',
      '--id',
      msg.id,
      '--expectedSpaceId',
      spaceId,
      '--body',
      '不会，返回原成员。',
    ],
    {
      cwd: profile.cwd,
      env: { ...profile.env, CLAUDE_CODE_SESSION_ID: recipientNotice.id },
      timeout: 8000,
      windowsHide: true,
    },
  )
  await dialog.getByText(/正在等待提问会话查收最新答复/).waitFor()
  await nextNotice(12)
  await dialog.getByText(/提问会话已查收最新答复/).waitFor()
  await overflow()
  await shot('delegate-returned', dialog)
  await button('打开原问题').click()
  await page
    .locator('[data-message="' + msg.id + '"]')
    .first()
    .waitFor()
  await page.setViewportSize(desktop)
  await host('stopAutomatic', {
    id: msg.from,
    session: multi.find((a) => a.id === msg.from).automatic.session,
  })
  await promisify(execFile)(
    process.execPath,
    [
      resolve('gateway/session.mjs'),
      join(gatewayOptions.dir, 'pairings', recipientCode + '.json'),
      'reply',
      '--id',
      msg.id,
      '--expectedSpaceId',
      spaceId,
      '--body',
      '补充：重试时进入项目首页。',
    ],
    {
      cwd: profile.cwd,
      env: { ...profile.env, CLAUDE_CODE_SESSION_ID: recipientNotice.id },
      timeout: 8000,
      windowsHide: true,
    },
  )
  await page.goto('about:blank')
  await g.close()
  g = await openGateway(gatewayOptions)
  await page.goto(g.url)
  await page.locator('.nav').getByTitle('工作台', { exact: true }).click()
  await page.locator('.hubBar').getByTitle('待办与跟进', { exact: true }).click()
  await page.locator('.inboxTabs button').filter({ hasText: '处理记录' }).click()
  await page.locator('.inboxRows button.task').filter({ hasText: question }).click()
  await shot('delegate-recovery-inbox')
  await button('检查连接', page).click()
  await check(/控制台/).waitFor()
  assert.ok(await dialog.getByRole('checkbox', { name: /处理空间里的新 @/ }).isChecked())
  assert.equal(await dialog.getByRole('checkbox').count(), 2)
  assert.equal(outgoing.length, 13)
  await check(/控制台/).check()
  await button('确认重连').click()
  await nextNotice(13)
  await dialog.getByText('当前已连接 1 / 1').waitFor()
  await page.keyboard.press('Escape')
  await page
    .locator('.inboxPreview')
    .getByText(/提问会话已查收最新答复/)
    .waitFor()
  assert.equal(outgoing.length, 14)
  const directQuestion = '邀请过期时页面显示什么？'
  const directAsk = await host('send', {
    to: msg.from,
    spaceId: spaceId,
    kind: 'ask',
    body: directQuestion,
  })
  await nextNotice(14)
  await page.locator('.nav').getByTitle('API 密钥轮换', { exact: true }).click()
  await page.getByRole('button', { name: '私聊', exact: true }).click()
  const directBubble = page.locator('[data-message="' + directAsk.id + '"]').first()
  await directBubble.hover()
  await directBubble.getByTitle('打开讨论串并回复').click()
  await button('核对答复权限', page.locator('[data-message="' + directAsk.id + '"]').first()).click()
  await page.locator('.inboxPreview').getByText(directQuestion).waitFor()
  await button('让原会话答复', page).click()
  await shot('answer-review')
  await page.setViewportSize(mobile)
  await shot('answer-review-small')
  await page.setViewportSize(desktop)
  assert.equal(outgoing.length, 15)
  await button('授权答复一次', page).click()
  await button('取消答复授权', page).waitFor()
  assert.equal(outgoing.length, 16)
  const approved = outgoing.at(-1)
  assert.equal(approved.id, codex[0].id)
  assert.match(approved.prompt, /连接本机网关.*宿主策略/)
  const grant = approved.prompt.match(/answer_approved --ticket ([a-f0-9-]{36})$/)[1]
  const descriptor = approved.prompt.match(/pairings[\\/]([a-f0-9-]{36})\.json/)[1]
  const answerTool = async (...args) =>
    JSON.parse(
      (
        await promisify(execFile)(
          process.execPath,
          [
            resolve('gateway/session.mjs'),
            join(gatewayOptions.dir, 'pairings', descriptor + '.json'),
            'answer_approved',
            '--ticket',
            grant,
            ...args,
          ],
          {
            cwd: profile.cwd,
            env: { ...profile.env, CODEX_THREAD_ID: approved.id },
            timeout: 8000,
            windowsHide: true,
          },
        )
      ).stdout,
    )
  assert.equal((await answerTool()).body, directQuestion)
  await page.getByText(/已查收问题，答复尚未发送/).waitFor()
  await shot('answer-waiting')
  const result = await answerTool('--body', '显示邀请已过期，请联系管理员重发。')
  assert.equal(result.parentId, directAsk.id)
  await page
    .locator('.inboxPreview')
    .getByText(/显示邀请已过期/)
    .waitFor()
  const promptText = '邀请过期后，管理员可以重发几次？'
  const remoteAsk = await guest.action('send', {
    projectId,
    spaceId: spaceId,
    kind: 'ask',
    to: msg.from,
    body: promptText,
  })
  await nextNotice(16)
  const clarification = '请分别说明工作日和周末的限制。'
  await guest.action('send', {
    projectId,
    spaceId: spaceId,
    to: msg.from,
    kind: 'reply',
    parentId: remoteAsk.id,
    body: clarification,
  })
  await page.locator('.inboxTabs button').filter({ hasText: '跟进' }).click()
  await page.locator('.inboxRows button.task').filter({ hasText: promptText }).click()
  await page.locator('.questionUpdates').getByText(clarification).waitFor()
  const searchFollowUp = page.getByLabel('搜索当前待办与跟进')
  await searchFollowUp.fill('周末')
  await page.locator('.questionUpdates mark').getByText('周末').waitFor()
  await searchFollowUp.fill('')
  await page.getByText(/等原会话查收全部追问/).waitFor()
  await nextNotice(17)
  await button('先让会话拟稿', page).click()
  await page.getByText(/包含原问题和 1 条追问/).waitFor()
  await shot('follow-up-approval')
  await page.setViewportSize(mobile)
  await button('只拟稿，不发送', page).waitFor()
  await overflow()
  await shot('follow-up-approval-small')
  await page.setViewportSize(desktop)
  await shot('draft-approval')
  await button('只拟稿，不发送', page).click()
  await button('取消拟稿', page).waitFor()
  const draftNotice = outgoing.at(-1)
  assert.equal(draftNotice.id, approved.id)
  const draftTicket = draftNotice.prompt.match(/draft_answer --ticket ([a-f0-9-]{36})$/)[1]
  const writeDraft = async (...args) =>
    JSON.parse(
      (
        await promisify(execFile)(
          process.execPath,
          [
            resolve('gateway/session.mjs'),
            join(gatewayOptions.dir, 'pairings', descriptor + '.json'),
            'draft_answer',
            '--ticket',
            draftTicket,
            ...args,
          ],
          {
            cwd: profile.cwd,
            env: { ...profile.env, CODEX_THREAD_ID: approved.id },
            timeout: 8000,
            windowsHide: true,
          },
        )
      ).stdout,
    )
  const context = await writeDraft()
  assert.equal(context.id, remoteAsk.id)
  assert.equal(context.followUps[0].body, clarification)
  const suggestion = '每个工作日最多三次，具体以页面提示为准。'
  assert.equal((await writeDraft('--body', suggestion)).status, 'drafted')
  const useDraft = button('填入回复框', page)
  await useDraft.waitFor()
  const box = page.locator('#quickText')
  assert.equal(await box.inputValue(), '')
  await box.fill('手写的草稿')
  assert.ok(await useDraft.isDisabled())
  await box.fill('')
  await useDraft.click()
  assert.equal(await box.inputValue(), suggestion)
  assert.ok(await button('已填入', page).isDisabled())
  await shot('draft-edit')
  await page.setViewportSize(mobile)
  await shot('draft-edit-small')
  await page.setViewportSize(desktop)
  await button('丢弃建议', page).click()
  await button('确认丢弃建议', page).click()
  await page.locator('.draftSuggestion').waitFor({ state: 'hidden' })
  assert.equal(await box.inputValue(), suggestion)
  const remoteAnswers = async () =>
    (await guest.action('state', { projectId })).messages.filter(
      (m) => m.parentId === remoteAsk.id && m.to !== msg.from,
    )
  assert.equal((await remoteAnswers()).length, 0)
  const reviewed = '每天最多三次。'
  await box.fill(reviewed)
  await guest.action('send', {
    projectId,
    spaceId: spaceId,
    to: msg.from,
    kind: 'reply',
    parentId: remoteAsk.id,
    body: '补充条件，周末也要计算。',
  })
  await page
    .locator('.replyReview')
    .getByText(/周末也要计算/)
    .waitFor()
  assert.ok(await button('发送回复', page).isDisabled())
  await box.press('Control+Enter')
  await shot('draft-changed')
  await button('已核对，继续编辑', page).click()
  assert.equal(await box.inputValue(), reviewed)
  assert.equal((await remoteAnswers()).length, 0)
  await button('发送回复', page).click()
  for (let i = 0; i < 80 && !(await remoteAnswers()).length; i++)
    await new Promise((resolve) => setTimeout(resolve, 100))
  const finalAnswers = await remoteAnswers()
  assert.deepEqual(
    finalAnswers.map((m) => m.body),
    [reviewed],
  )
  assert.equal(finalAnswers[0].from, (await host('state')).project.humanId)
  assert.deepEqual(errors, [])
})
