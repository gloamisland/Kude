import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { openGateway } from '../gateway/index.mjs'
import { attach } from '../scripts/mcp-client.mjs'
import { build } from 'vite'
import { createRelay } from '../relay/server.mjs'

test('Kude 导航与总览邀请，搜索在切换顶部提醒和侧栏后保持居中', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-navigation-'))
  let browser, g, relay
  const clients = []
  t.after(async () => {
    await browser?.close()
    await Promise.all(clients.map((close) => close()))
    await g?.close()
    await relay?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const empty = { discover: async () => [] }
  g = await openGateway({ dir, demo: false, nativeAdapters: { Codex: empty, 'Claude Code': empty } })
  const bundle = await build({ build: { write: false }, logLevel: 'error' })
  const files = new Map(bundle.output.map((item) => [item.fileName, item.code ?? item.source]))
  browser = await chromium.launch({
    headless: true,
    channel: process.env.WORKSPACE_BROWSER || 'msedge',
    args: ['--disable-lcd-text'],
  })
  const page = await browser.newPage({
    viewport: { width: 1280, height: 790 },
    deviceScaleFactor: 1.25,
    reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(7000)
  const calls = [],
    errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== g.origin) return route.abort()
    if (url.pathname === '/api') {
      calls.push(route.request().postDataJSON().action)
      return route.continue()
    }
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
  await page.goto(g.url)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const snap = async (name) => {
    if (!process.env.WORKSPACE_CAPTURE_NAV) return
    await page.mouse.move(2, 2)
    await page.screenshot({ path: 'artifacts/nav-' + name + '.png', scale: 'css', animations: 'disabled' })
  }
  // Simulate the Windows preload's state only. Opening and positioning the
  // actual floating window is covered by the desktop smoke suite.
  const desktop = async (enabled, active = false) => {
    await page.evaluate(
      ([enabled, active]) => {
        const root = document.documentElement
        root.toggleAttribute('data-window-controls-overlay', enabled)
        if (enabled) root.dataset.workspaceVersion = '0.0.0-test'
        else delete root.dataset.workspaceVersion
        root.dataset.islandEnabled = String(active)
        window.dispatchEvent(new Event('workspace:desktop'))
      },
      [enabled, active],
    )
    if (enabled) await page.locator('.topReminder [aria-pressed=' + active + ']').waitFor()
    else await page.locator('.topReminder').waitFor({ state: 'detached' })
  }

  await page.locator('.pathGuide').waitFor()
  assert.equal((await g.action('state')).project, null)
  for (const [width, height] of [
    [760, 560],
    [800, 560],
    [912, 560],
    [1093, 615],
    [1280, 720],
  ]) {
    await page.setViewportSize({ width, height })
    await desktop(true, true)
    const result = await page.evaluate(() => {
      const reminder = document.querySelector('.topReminder').getBoundingClientRect()
      const brand = document.querySelector('.appBar .brand').getBoundingClientRect()
      return {
        overlap: reminder.left < brand.right || reminder.right > innerWidth - 140,
        hidden: [...document.querySelectorAll('.launchActions .startProject,.pathGuide footer')].some(
          (node) => node.getBoundingClientRect().bottom > innerHeight,
        ),
        overflow: [...document.querySelectorAll('.appBar,.launchHome,.launchInner,.pathGuide')]
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((n) => n.className),
      }
    })
    assert.deepEqual(
      result,
      { overlap: false, hidden: false, overflow: [] },
      width + ' px ' + JSON.stringify(result),
    )
    if (width === 800 || width === 1093) await snap('welcome-' + width)
    if (width === 800) {
      const progress = page.locator('.pathProgress button')
      assert.equal(await progress.count(), 4)
      for (const step of [1, 2, 3, 0]) {
        await progress.nth(step).click()
        assert.ok(
          await page
            .locator('.pathGuide footer')
            .evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight),
          'Step ' + (step + 1),
        )
        assert.ok(
          await page.locator('.launchHome').evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
          'Overflow in step ' + (step + 1),
        )
      }
    }
  }
  await page.goto('about:blank')
  const { id: projectId } = await g.action('createProject', { name: '团队工作区', owner: '林珂' })
  await g.action('createSpace', { projectId, name: '离线同步' })
  await page.goto(g.url)
  await button('项目总览').click()
  await page.locator('.overview').waitFor()
  await page.getByText('连接团队服务后即可邀请同事').waitFor()
  await page.locator('.indexRow').filter({ hasText: '离线同步' }).click()
  await page.getByRole('heading', { name: '离线同步' }).waitFor()
  await page.locator('.spaceStart').getByRole('button', { name: '接入本机会话' }).click()
  await page.locator('.sessionTarget').getByText('离线同步').first().waitFor()
  await page.keyboard.press('Escape')
  const filter = page.getByLabel('筛选协作空间')
  const repo = join(dir, 'local-repo')
  await mkdir(repo)
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=QA',
        '-c',
        'user.email=qa@localhost',
        '-c',
        'core.hooksPath=' + join(dir, 'empty-hooks'),
        ...args,
      ],
      {
        cwd: repo,
        windowsHide: true,
        stdio: 'pipe',
        encoding: 'utf8',
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        },
      },
    )
  git('init', '-b', 'main')
  await writeFile(join(repo, 'rules.md'), '# 重试策略')
  git('add', 'rules.md')
  git('commit', '-m', 'initial')
  const before = git('show-ref')
  await page.locator('.spaceStart').getByRole('button', { name: '连接项目 Git' }).click()
  await page.getByPlaceholder('https://git.example.com/team/project.git').fill(repo)
  await button('连接并同步').click()
  const refs = page.getByRole('dialog')
  await refs.getByText(/关联到 #离线同步/).waitFor({ timeout: 15000 })
  await refs.getByText('rules.md').first().click()
  await refs.getByText('待关联').waitFor()
  assert.equal(
    (await g.action('state')).spaces.some((s) => s.refs?.includes('rules.md')),
    false,
  )
  await button('保存关联').click()
  await page.locator('.briefFile').getByText('rules.md').waitFor()
  assert.deepEqual(
    (await g.action('state')).spaces.filter((s) => s.refs?.includes('rules.md')).map((s) => s.name),
    ['离线同步'],
  )
  assert.equal(git('show-ref'), before)
  await filter.fill('离线')
  await page.keyboard.press('Escape')
  assert.equal(await filter.inputValue(), '')
  await page.locator('.overviewHeader').getByRole('button', { name: '新建空间' }).click()
  const field = page.getByRole('dialog').getByRole('textbox').first()
  await field.fill('仍在编辑')
  const requestInbox = (detail) =>
    page.evaluate((detail) => window.dispatchEvent(new CustomEvent('workspace:inbox', { detail })), detail)
  await requestInbox(1)
  await page
    .locator('.pendingInbox')
    .getByText(/待审阅的答复/)
    .waitFor()
  await button('忽略').click()
  assert.equal(await field.inputValue(), '仍在编辑')
  const requestActivity = (detail) =>
    page.evaluate((detail) => window.dispatchEvent(new CustomEvent('workspace:activity', { detail })), detail)
  await requestActivity({ projectId: 'different' })
  assert.equal(await page.locator('.pendingInbox').count(), 0)
  await requestActivity({ projectId })
  await page
    .locator('.pendingInbox')
    .getByText(/协作动态/)
    .waitFor()
  assert.equal(await field.inputValue(), '仍在编辑')
  await page.keyboard.press('Escape')
  await page.locator('.overview').waitFor()
  await page.keyboard.press('Control+,')
  await page.getByRole('dialog', { name: '应用设置' }).waitFor()
  await requestActivity({ projectId })
  await page.getByText('还没有协作记录').waitFor()
  assert.equal(await page.locator('dialog[open],.pendingInbox').count(), 0)
  await button('项目总览').click()
  await page.locator('.overview').waitFor()
  await page.locator('.overviewHeader').getByRole('button', { name: '新建空间' }).click()
  await field.fill('下次仍可取消跳转')
  await page.keyboard.press('Alt+i')
  await page
    .locator('.pendingInbox')
    .getByText(/收件箱/)
    .waitFor()
  await requestInbox(2)
  await page
    .locator('.pendingInbox')
    .getByText(/等你回复/)
    .waitFor()
  assert.equal(await field.inputValue(), '下次仍可取消跳转')
  await snap('pending')
  await button('关闭后打开').click()
  await page.keyboard.press('Escape')
  await page.locator('.inboxWorkspace').waitFor()
  await page.keyboard.press('Control+,')
  await page.getByRole('dialog', { name: '应用设置' }).waitFor()
  await page.keyboard.press('Alt+i')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  assert.equal(calls.includes('createSpace'), false)
  await button('项目总览').click()
  await page.locator('.overview').waitFor()
  await button('邀请成员').click()
  await page.getByRole('dialog', { name: '连接团队服务' }).waitFor()
  assert.ok(!calls.some((action) => ['hostProject', 'invite'].includes(action)))
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.nav .links').getByRole('button', { name: 'Agent 插件' }).count(), 0)
  await page.getByRole('group', { name: '本机工具' }).getByRole('button', { name: 'Agent 插件' }).click()
  await page.getByRole('dialog', { name: 'Agent 插件' }).waitFor()
  await snap('plugins')
  await page.keyboard.press('Escape')
  await page.locator('.profileRow').click()
  const member = page.getByRole('dialog', { name: '个人资料' })
  await member.getByText('我的会话').click()
  await page.locator('.agentFilters .active').filter({ hasText: '我的会话' }).waitFor()
  await button('选择已有会话').click()
  await page.getByRole('dialog', { name: '接入本机会话' }).waitFor()
  await page.keyboard.press('Escape')
  await page.getByLabel('搜索 Agent', { exact: true }).fill('接口')
  await button('项目总览').click()
  await page.keyboard.press('Alt+ArrowLeft')
  await page.locator('.agentFilters .active').filter({ hasText: '我的会话' }).waitFor()
  assert.equal(await page.getByLabel('搜索 Agent', { exact: true }).inputValue(), '接口')
  await page.getByLabel('搜索 Agent', { exact: true }).press('Escape')
  assert.equal(await page.getByLabel('搜索 Agent', { exact: true }).inputValue(), '')
  await button('项目总览').click()
  await button('应用设置').click()
  await page.getByRole('dialog').getByText('本地网关', { exact: true }).waitFor()
  await button('浅色').click()
  await page.keyboard.press('Escape')
  await page.locator('html[data-theme=light]').waitFor()
  assert.equal(await page.getByRole('dialog').count(), 0)
  await snap('light')
  await page.keyboard.press('Control+,')
  await button('深色').click()
  await page.keyboard.press('Escape')
  await page.locator('html[data-theme=dark]').waitFor()
  const fit = async (width, height = 750) => {
    await page.setViewportSize({ width, height })
    const metrics = await page.evaluate(() => {
      const search = document.querySelector('.searchLauncher').getBoundingClientRect()
      const bar = document.querySelector('.appBar')
      const overlay = document.documentElement.hasAttribute('data-window-controls-overlay')
      return {
        center: Math.abs(search.x + search.width / 2 - innerWidth / 2) < 1,
        overlap: [...bar.children]
          .filter((node) => {
            const r = node.getBoundingClientRect()
            return (
              r.width && !node.matches('.searchLauncher') && r.left < search.right && r.right > search.left
            )
          })
          .map((n) => n.className),
        caption: overlay && [...bar.children].some((n) => n.getBoundingClientRect().right > innerWidth - 140),
        overflow: [...document.querySelectorAll('.appBar,.overviewHeader,.nav,.navFoot,.profileRow,main')]
          .filter((n) => n.clientWidth && n.scrollWidth > n.clientWidth + 1)
          .map((n) => n.className),
      }
    })
    assert.deepEqual(
      metrics,
      { center: true, overlap: [], caption: false, overflow: [] },
      width + ' px ' + JSON.stringify(metrics),
    )
  }
  for (const active of [false, true]) {
    await desktop(true, active)
    for (const width of [1360, 1100, 945, 800]) {
      await fit(width, width === 800 ? 560 : 790)
      if (active && width !== 945) await snap('desktop-' + width)
    }
  }
  assert.equal(await button('应用设置').locator('kbd').count(), 0)
  assert.equal(await button('应用设置').getAttribute('aria-keyshortcuts'), 'Control+,')
  assert.equal(await page.locator('.profileRow small').count(), 0)
  await button('应用设置').click()
  await page.getByRole('dialog').getByText('屏幕顶部提醒').waitFor()
  await snap('app-settings')
  await page.keyboard.press('Escape')
  await button('收起侧栏 (Ctrl+B)').click()
  await page.locator('.compactNav').waitFor()
  await fit(800, 560)
  await snap('rail')
  await button('展开侧栏 (Ctrl+B)').click()
  await desktop(false)
  for (const width of [791, 790, 630, 501, 500, 390, 320]) await fit(width)
  await snap('mobile')
  await button('导航').click()
  await button('Agent 插件').waitFor()
  await snap('drawer')
  await button('项目总览').click()
  await fit(1220)
  const state = await g.action('state')
  const spaceId = state.spaces.find((s) => s.name === '离线同步').id
  const add = async (name) => {
    const { id } = await g.action('addAgent', { projectId, host: 'Other', name, spaceIds: [spaceId] })
    const { call } = await attach(g, projectId, id, clients)
    return { id, call }
  }
  const front = await add('同步页面')
  const api = await add('同步接口')
  await button('协作动态').click()
  const feed = page.locator('.activityFeed')
  await api.call('read_file', { path: 'rules.md', expectedSnapshot: state.knowledge.snapshotId })
  await feed.getByText('rules.md').waitFor()
  await page.locator('html[data-reminder-activity="1"][data-reminder-revision]').waitFor()
  const question = await front.call('ask', { spaceId, to: api.id, body: '是否自动重试？' })
  await feed.getByText('是否自动重试？').waitFor()
  await api.call('request_decision', { spaceId, body: '开启自动重试会增加流量，仍要开启吗？' })
  await feed.getByText('需要你参与').waitFor()
  await page.locator('.toast').waitFor({ state: 'detached' })
  await snap('activity')
  await page.setViewportSize({ width: 320, height: 700 })
  assert.equal(await feed.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false)
  await snap('activity-mobile')
  await fit(1220)
  await page.getByRole('button', { name: /^查阅资料/ }).click()
  assert.equal(await feed.locator('article').count(), 1)
  await feed.getByText('rules.md').waitFor()
  await feed.getByRole('button', { name: '查看当前版本' }).click()
  await page.getByRole('dialog').waitFor()
  await page.keyboard.press('Escape')
  await requestActivity({ projectId, messageId: question.id })
  await feed.locator('[data-focused]').getByText('是否自动重试？').waitFor()
  await page.getByLabel('搜索协作动态').fill('同步页面')
  assert.equal(await feed.locator('article').count(), 1)
  await api.call('reply', { id: question.id, body: '默认不重试。' })
  await feed.getByText('默认不重试。').waitFor()
  await feed.getByText(/已答复/).waitFor()
  await feed.locator('.activityContext').getByText('是否自动重试？').waitFor()
  await feed
    .getByRole('button', { name: /查看经过/ })
    .first()
    .click()
  await page.getByText('协作经过', { exact: true }).waitFor()
  await feed.getByText('默认不重试。').waitFor()
  const chain = feed.locator('article')
  assert.equal(await chain.count(), 2)
  assert.match(await chain.first().innerText(), /是否自动重试/)
  assert.match(await chain.last().innerText(), /默认不重试/)
  assert.doesNotMatch(await feed.innerText(), /开启自动重试会增加流量|rules.md/)
  await feed.getByText('默认不重试。').click()
  await page.locator('main').getByText('默认不重试。').first().waitFor()
  await page.keyboard.press('Alt+ArrowLeft')
  await feed.getByText('默认不重试。').waitFor()
  await button('返回动态').click()
  assert.equal(await page.getByLabel('搜索协作动态').inputValue(), '同步页面')
  await feed.getByRole('button', { name: '查看答复' }).click()
  await page.locator('main').getByText('默认不重试。').first().waitFor()
  await page.keyboard.press('Alt+ArrowLeft')
  assert.equal(await page.getByLabel('搜索协作动态').inputValue(), '同步页面')
  await page.getByLabel('搜索协作动态').fill('')
  await snap('activity-reply')
  await feed.locator('.activityLocation').first().click()
  await page.getByTitle('清除空间筛选').waitFor()
  await feed.getByText('默认不重试。').waitFor()
  assert.equal(await feed.getByText('rules.md').count(), 0)
  await page.getByTitle('清除空间筛选').click()
  await feed.getByText('rules.md').waitFor()
  const post = await front.call('post_update', {
    spaceId,
    body: '日志'.repeat(210) + '网络异常',
    fileName: '断网场景.md',
    fileText: '附件正文不进入动态',
  })
  await api.call('read_attachment', { spaceId, id: post.id })
  await feed.getByText('断网场景.md').waitFor()
  const record = (await g.action('collaboration', { projectId })).items.find((i) => i.kind === 'attachment')
  await requestActivity({ projectId, key: record.key, messageId: post.id })
  await feed.locator('[data-focused]').getByText('断网场景.md').waitFor()
  assert.doesNotMatch(await feed.innerText(), /附件正文不进入动态/)
  await feed
    .locator('[data-focused]')
    .getByRole('button', { name: /查看经过/ })
    .click()
  await feed.getByText('断网场景.md').waitFor()
  assert.equal(await chain.count(), 2)
  assert.doesNotMatch(await feed.innerText(), /附件正文不进入动态|默认不重试/)
  await page.setViewportSize({ width: 320, height: 630 })
  assert.equal(await feed.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false)
  await fit(1220)
  await button('返回动态').click()
  await feed.locator('[data-focused]').getByText('断网场景.md').waitFor()
  await page.getByLabel('搜索协作动态').fill('网络异常')
  await feed
    .locator('article')
    .getByText(/网络异常/)
    .waitFor()
  const pace = () =>
    process.env.WORKSPACE_CAPTURE_NAV
      ? new Promise((resolve) => setTimeout(resolve, 1020))
      : Promise.resolve()
  const demo = await front.call('ask', {
    spaceId,
    to: api.id,
    body: '网络恢复后，已经同步的内容还要再传一次吗？',
    fileName: '同步策略.md',
    fileText: '文件正文仅在查阅时出现',
  })
  await pace()
  await api.call('check_inbox', { spaceId })
  await pace()
  await api.call('read_attachment', { spaceId, id: demo.id })
  await pace()
  await api.call('reply_if_open', { id: demo.id, body: '只补传缺失的内容，服务端按版本号去重。' })
  await pace()
  await front.call('check_inbox', { spaceId })
  await requestActivity({ projectId, messageId: demo.id })
  await feed.locator('[data-focused]').getByRole('button', { name: '查看经过' }).click()
  await feed.locator('.activityReceipt').getByText('已取回答复').waitFor()
  assert.equal(await chain.count(), 5)
  const glyphs = await feed.locator('.activityGlyph > svg').evaluateAll((nodes) =>
    nodes.map((svg) => {
      const frame = svg.parentElement.getBoundingClientRect(),
        icon = svg.getBoundingClientRect()
      return {
        size: icon.width,
        inset: Math.min(
          icon.left - frame.left,
          icon.top - frame.top,
          frame.right - icon.right,
          frame.bottom - icon.bottom,
        ),
        fill: getComputedStyle(svg).fill,
      }
    }),
  )
  assert.equal(glyphs.length, 5)
  assert.ok(
    glyphs.every((g) => g.size === 16 && g.inset >= 6 && g.fill === 'none'),
    JSON.stringify(glyphs),
  )
  assert.match(await chain.nth(1).innerText(), /已取回问题/)
  assert.match(await chain.nth(2).innerText(), /同步策略.md/)
  assert.doesNotMatch(await feed.innerText(), /断网场景|文件正文仅在查阅时出现/)
  assert.match(await page.locator('.activityTrail').innerText(), /提问方已查收答复/)
  await snap('chain')
  await page.setViewportSize({ width: 360, height: 740 })
  assert.equal(await feed.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false)
  await snap('chain-phone')
  await fit(1220)
  await button('返回动态').click()
  const help = await front.call('ask', { spaceId, to: api.id, body: '断网场景允许自动重试几次？' })
  await api.call('refer_question', { id: help.id, note: '产品还未确认上限，请决定重试次数。' })
  await requestActivity({ projectId, actorId: api.id })
  await feed
    .locator('.activityNote')
    .getByText(/产品还未确认上限/)
    .waitFor()
  assert.doesNotMatch(JSON.stringify(await g.action('collaboration', { projectId })), /产品还未确认上限/)
  await feed
    .locator('article')
    .filter({ hasText: '开启自动重试会增加流量' })
    .getByRole('button', { name: '去处理' })
    .click()
  await page
    .locator('.inboxWorkspace')
    .getByText(/开启自动重试会增加流量/)
    .first()
    .waitFor()
  await button('项目总览').click()
  relay = await createRelay({ port: 0, dbPath: ':memory:' })
  await g.action('hostProject', { projectId, url: relay.url })
  await button('项目设置').click()
  await page
    .locator('.projectPreferences .connState')
    .filter({ hasText: /^在线$/ })
    .waitFor()
  await page.locator('.profileRow').click()
  await member.getByText('名字和角色来自当前团队的成员名册。').waitFor()
  assert.equal(await button('改名').count(), 0)
  await page.keyboard.press('Escape')
  await assert.rejects(
    g.action('renameLocalMember', { projectId, expectedOwner: '林珂', name: '未授权更名' }),
    /本机项目/,
  )
  assert.equal(await page.locator('.gatewayStatus').count(), 0)
  await button('项目总览').click()
  await button('邀请成员').click()
  await page.getByRole('dialog', { name: '邀请成员' }).waitFor()
  assert.ok(!calls.includes('invite'))
  assert.deepEqual(errors, [])
})

test('空间总览跨页定位、窄屏返回与最小交接指引', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-brief-'))
  let browser, g
  const clients = []
  t.after(async () => {
    await browser?.close()
    await Promise.all(clients.map((close) => close()))
    await g?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 300 })
  })
  await mkdir('artifacts', { recursive: true })
  await writeFile(join(dir, 'example'), '模拟本地目录暂时不可用')
  g = await openGateway({ dir, demo: true })
  const state = await g.action('state')
  const projectId = state.project.id
  const space = state.spaces[0]
  browser = await chromium.launch({
    headless: true,
    channel: process.env.WORKSPACE_BROWSER || 'msedge',
    args: ['--disable-lcd-text'],
  })
  const page = await browser.newPage({ viewport: { width: 1360, height: 844 }, reducedMotion: 'reduce' })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(5500)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const snap = async (name) => {
    await page.mouse.move(1, 1)
    await page.screenshot({ path: 'artifacts/' + name + '.png', animations: 'disabled' })
    assert.deepEqual(
      await page.evaluate(() =>
        [
          ...document.querySelectorAll(
            'main,.topbar,.demoOverviewHint,.overview,.spaceIndex,.spaceBrief,.modalBody',
          ),
        ]
          .filter((n) => n.clientWidth && n.scrollWidth > n.clientWidth + 1)
          .map((n) => n.className),
      ),
      [],
    )
  }
  await page.goto(g.url)
  await page.getByRole('heading', { name: '项目总览' }).waitFor()
  await page.getByText(/示例成员不会回复/).waitFor()
  await page.locator('.briefItem').filter({ hasText: '等我决策' }).waitFor()
  await page.getByText(/示例资料未就绪/).waitFor()
  await rm(join(dir, 'example'))
  await button('重试加载示例资料').click()
  await page.locator('.briefItem').filter({ hasText: '等我审核' }).waitFor({ timeout: 20000 })
  await page
    .locator('.toast')
    .filter({ hasText: '示例资料已就绪' })
    .getByRole('button', { name: '关闭' })
    .click()
  assert.equal(await page.locator('.demoSetupWarning').count(), 0)
  assert.equal((await g.action('state')).project.id, projectId)
  assert.equal(await page.locator('.briefFile').count(), 3)
  assert.equal(await page.locator('#compose').count(), 0)
  await snap('overview')
  await button('创建我的项目').click()
  await page.getByLabel('项目名称', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.briefItem').filter({ hasText: '等我审核' }).click()
  await page.getByText('知识变更审核').waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.indexRow').count(), 3)
  await page.locator('.indexRow').first().focus()
  await page.keyboard.press('ArrowDown')
  await page.getByRole('heading', { name: '调用量看板' }).waitFor()
  const search = page.getByLabel('筛选协作空间')
  await search.fill('验收清单')
  assert.equal(await page.locator('.indexRow').count(), 1)
  await page.locator('.briefItem').filter({ hasText: '等我决策' }).click()
  await page.locator('main').getByText('需要你决策', { exact: false }).first().waitFor()
  await page.keyboard.press('Alt+ArrowLeft')
  await page.locator('.briefHeader').waitFor()
  assert.equal(await search.inputValue(), '验收清单')
  await button('生成交接指引').click()
  assert.equal(await page.getByRole('dialog').getByText('复制指引').count(), 0)
  await page.keyboard.press('Escape')
  const { id } = await g.action('addAgent', {
    projectId,
    host: 'Codex',
    name: '联调复核',
    role: '开发',
    spaceIds: [space.id],
  })
  // Simulate a short Git write that finishes between UI refreshes. No state
  // change will arrive to make the handoff recheck these paths.
  let deferred = false
  await page.route('**/api', (route) => {
    if (!deferred && route.request().postDataJSON()?.action === 'handoffKnowledge') {
      deferred = true
      return route.fulfill({ json: { busy: true, changes: null } })
    }
    return route.continue()
  })
  await page.reload()
  await button('生成交接指引').click()
  await button('设为优先空间').click()
  await button('取消优先').waitFor()
  const readings = page.getByRole('region', { name: '交接资料核对' })
  await readings.getByText('本会话未读').first().waitFor()
  assert.ok(deferred)
  assert.equal(await readings.getByText('本会话未读').count(), 3)
  const focused = (await g.action('state', { projectId })).agents.find((a) => a.id === id)
  assert.equal(focused.focusSpaceId, space.id)
  assert.equal(focused.online, false)
  await snap('handover')
  await button('取消优先').click()
  await button('设为优先空间').waitFor()
  await page.getByText('手动交给会话').click()
  const guide = await page.getByLabel('交接指引', { exact: true }).inputValue()
  assert.ok(guide.includes(space.id) && guide.includes(id))
  assert.match(guide, /space_brief/)
  assert.match(guide, /expectedSnapshot/)
  assert.doesNotMatch(guide, /联调复核|轮换|林溪|开发者平台|token|grant|localhost/)
  await snap('handover-manual')
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 375, height: 780 })
  await page.locator('.indexRow').first().click()
  await snap('overview-mobile')
  await button('全部空间').click()
  await page.locator('.indexRow').first().waitFor()
  await button('创建我的项目').click()
  await page.getByLabel('项目名称', { exact: true }).fill('我的工作区')
  await page.getByPlaceholder('项目成员将看到这个名字').fill('余桐')
  await button('创建项目').click()
  const picker = page.getByRole('dialog', { name: '接入本机会话' })
  await picker.getByRole('button', { name: '关闭', exact: true }).click()
  await picker.waitFor({ state: 'detached' })
  await page.locator('.firstRun').waitFor()
  assert.equal(await page.locator('.demoOverviewHint').count(), 0)
  await page.setViewportSize({ width: 1360, height: 844 })
  await button('项目总览').click()
  await page.locator('.topbar').getByRole('button', { name: '新建空间' }).waitFor()
  assert.equal(await button('创建我的项目').count(), 0)
  const local = await g.action('state')
  const pid = local.project.id
  const sid = local.spaces[0].id
  const add = async (name) => {
    const entry = await g.action('addAgent', { projectId: pid, name, host: 'Other', spaceIds: [sid] })
    return (await attach(g, pid, entry.id, clients)).call
  }
  const front = await add('邀请页面')
  const api = await add('成员接口')
  const peer = (await g.action('state')).agents.find((a) => a.name === '成员接口')
  await page.locator('.spaceBrief').getByRole('button', { name: '向 成员接口 定向提问' }).click()
  await page.locator('.askRoute').getByText('你本人提问，答复只回给你').waitFor()
  assert.equal((await g.action('state')).messages.length, 0)
  await button('项目总览').click()
  const ask = await front('ask', { spaceId: sid, to: peer.id, body: '重试会重复创建成员吗？' })
  await page.locator('.spaceBrief').getByText('待会话查收', { exact: true }).waitFor()
  await api('check_inbox')
  await page.locator('.spaceBrief').getByText('原问题已查收，待答复').waitFor()
  await api('reply', { id: ask.id, body: '第一次返回 201。' })
  const recent = page.getByRole('region', { name: '最近问答' })
  await recent.getByText('第一次返回 201。').waitFor()
  await recent.getByText('待提问会话查收').waitFor()
  await front('check_inbox')
  await recent.getByText('提问会话已查收').waitFor()
  await api('reply', { id: ask.id, body: '同一账号重试返回 200，沿用原成员。' })
  await recent.getByText('最新补充').waitFor()
  await recent.getByText('待提问会话查收').waitFor()
  assert.equal(await recent.getByText('提问会话已查收').count(), 0)
  await front('check_inbox')
  await recent.getByText('提问会话已查收').waitFor()
  await search.fill('重试返回')
  assert.equal(await recent.getByRole('button').count(), 1)
  assert.doesNotMatch(await recent.innerText(), /201/)
  await snap('overview-latest')
  await recent.getByRole('button').click()
  await page.locator('#backToRoom').waitFor()
  await page.getByText('同一账号重试返回 200，沿用原成员。').first().waitFor()
  await page.keyboard.press('Alt+ArrowLeft')
  await recent.waitFor()
  assert.equal(await search.inputValue(), '重试返回')
  assert.deepEqual(errors, [])
})
