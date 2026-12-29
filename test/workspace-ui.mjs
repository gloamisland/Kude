// Actual built app, local demo repository and isolated browser profile. Run via npm run smoke:ui.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { openGateway } from '../gateway/index.mjs'
import { createRelay } from '../relay/server.mjs'
import { attachBinding } from '../scripts/mcp-client.mjs'

async function dismissDiscovery(page) {
  const picker = page.getByRole('dialog', { name: '接入本机会话' })
  await picker.getByRole('button', { name: '关闭', exact: true }).click()
  await picker.waitFor({ state: 'detached' })
}

test('桌面与小屏的外观、搜索、置顶与项目草稿隔离', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-ui-'))
  let g, browser
  t.after(async () => {
    await browser?.close()
    await g?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 400 })
  })
  await mkdir('artifacts', { recursive: true })
  g = await openGateway({ dir, demo: true })
  browser = await chromium.launch({
    headless: true,
    channel: process.env.WORKSPACE_BROWSER || 'msedge',
    args: ['--disable-lcd-text'],
  })
  const page = await browser.newPage({
    colorScheme: 'light',
    viewport: { width: 1360, height: 844 },
    reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(6500)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const button = (name) => page.getByRole('button', { name, exact: true })
  const snap = async (name) => {
    await page.mouse.move(1, 1)
    await page.screenshot({ path: 'artifacts/' + name + '.png', animations: 'disabled' })
  }
  const check = async () => {
    const bad = await page.evaluate(() =>
      [
        ...document.querySelectorAll(
          'main, .topbar, .nav, .navItem, .tabs, .shell, .room, .feed, .compose, .modalBody, .pagePad, .info, .omniResults, .omniScope',
        ),
      ]
        .filter((el) => el.offsetWidth && el.scrollWidth > el.clientWidth + 2)
        .map((el) => [el.className, el.scrollWidth - el.clientWidth]),
    )
    assert.deepEqual(bad, [])
  }
  const waitTheme = (value) => page.locator('html[data-theme="' + value + '"]').waitFor()
  const compose = page.locator('#compose')
  await page.goto(g.url)
  await page.getByRole('button', { name: /^进入讨论/ }).click()
  await page.locator('.miniPatch .plus').first().waitFor()
  if (await button('写笔记').isVisible()) await button('写笔记').click()
  await compose.waitFor()
  await snap('workspace')
  await check()
  await waitTheme('dark')
  await page.keyboard.press('Control+,')
  const sendKeys = page.getByRole('group', { name: '发送快捷键' })
  await sendKeys.getByRole('button', { name: 'Ctrl + Enter' }).click()
  await page.keyboard.press('Escape')
  await compose.fill('先写一行')
  await compose.press('Enter')
  assert.equal(await compose.inputValue(), '先写一行\n')
  assert.equal(await page.locator('.composeBar .send').getAttribute('aria-keyshortcuts'), 'Control+Enter')
  await page.keyboard.press('Control+,')
  await sendKeys.getByRole('button', { name: 'Enter', exact: true }).click()
  await page.keyboard.press('Escape')
  await compose.clear()
  const snapshot = await g.action('state')
  const list = await g.action('gitList', {
    projectId: snapshot.project.id,
    query: '',
    expectedSnapshot: snapshot.knowledge.snapshotId,
  })
  const unlinked = list.find(
    (f) => !snapshot.spaces.find((space) => space.name === 'API 密钥轮换')?.refs?.includes(f.path),
  )
  assert.ok(unlinked)
  await button('引用项目资料').click()
  await page.getByPlaceholder('搜索空间与项目资料').fill(unlinked.path)
  const matching = page.locator('.targets').getByText(unlinked.path, { exact: true })
  await matching.waitFor()
  await page
    .locator('.targets')
    .getByText(/只插入路径/)
    .waitFor()
  await matching.click()
  assert.equal(
    await compose.inputValue(),
    String.fromCharCode(96) + unlinked.path + String.fromCharCode(96) + ' ',
  )
  assert.equal(
    await compose.evaluate((el) => el === document.activeElement && el.selectionStart === el.value.length),
    true,
  )
  await compose.fill('确认切换后，旧密钥何时停用？')
  const head = (await g.action('state')).knowledge.head
  await button('引用项目资料').click()
  await page.getByRole('button', { name: /引用本机版本/ }).click()
  const chip = page.locator('.composePad .versionCitation')
  await chip.getByText(/与本机提交一致/).waitFor()
  assert.equal(await compose.inputValue(), '确认切换后，旧密钥何时停用？')
  assert.ok((await chip.getAttribute('title')).includes(head))
  await button('移除引用').click()
  await compose.fill('[资料版本 ' + '1'.repeat(40) + '] ' + (await compose.inputValue()))
  await chip.getByText(/不同/).waitFor()
  await check()
  await snap('version-review')
  await button('引用项目资料').click()
  await page.getByRole('button', { name: /改用本机版本/ }).click()
  await chip.getByText(/与本机提交一致/).waitFor()
  await button('引用项目资料').click()
  await button('移除版本引用').click()
  assert.equal(await chip.count(), 0)
  await page.locator('.refLink').filter({ hasText: '密钥轮换.md' }).click()
  await page.locator('.info .kb-markdown').getByText('创建新密钥', { exact: true }).waitFor()
  assert.equal(await compose.inputValue(), '确认切换后，旧密钥何时停用？')
  await snap('workspace-file')
  await button('返回关联文件').click()
  await page.locator('.feed .linkedRef').click()
  await page.locator('.info .kb-markdown').getByText('轮换验收清单', { exact: true }).waitFor()
  await button('返回关联文件').click()
  await compose.clear()
  await button('引用项目资料').click()
  await page.getByRole('button', { name: /引用本机版本/ }).click()
  assert.ok(await page.locator('.composeBar .send').isDisabled())
  await compose.fill('请按这版核对接口。')
  await compose.press('Enter')
  await page.locator('.feed .versionCitation.same').first().waitFor()
  assert.ok(
    (await g.action('state')).messages.some((m) => m.body === '[资料版本 ' + head + '] 请按这版核对接口。'),
  )
  await button('审核变更').click()
  await page.getByText('知识变更审核').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.miniPatch').waitFor()
  await button('查看参与 Agent').click()
  assert.equal(await page.locator('.roster').count(), 3)
  await page.locator('.peopleList').getByText('3 个演示会话', { exact: true }).waitFor()
  assert.equal(await page.locator('.roster .live').count(), 0)
  assert.equal(await page.locator('.roster').getByText('演示会话', { exact: true }).count(), 3)
  await button('空间资料').click()
  const sizer = page.getByRole('separator', { name: '调整资料宽度' })
  const before = await page.locator('.info').boundingBox()
  await sizer.press('ArrowLeft')
  await page.waitForFunction((w) => document.querySelector('.info').offsetWidth === w + 12, before.width)
  await sizer.press('Enter')
  await page.waitForFunction((w) => document.querySelector('.info').offsetWidth === w, before.width)
  const nav = page.locator('.nav')
  const left = await page.locator('.nav .splitHandle').boundingBox()
  const originalWidth = (await nav.boundingBox()).width
  await page.mouse.move(left.x + 3, left.y + 100)
  await page.mouse.down()
  await page.mouse.move(left.x + 28, left.y + 100, { steps: 4 })
  await page.mouse.up()
  await page.waitForFunction((w) => document.querySelector('.nav').offsetWidth === w + 25, originalWidth)
  await page.locator('.nav .splitHandle').dblclick()
  await page.waitForFunction((w) => document.querySelector('.nav').offsetWidth === w, originalWidth)
  await button('收起空间详情').click()
  await page.locator('.info').waitFor({ state: 'detached' })
  await button('展开空间详情').click()
  await page.locator('.info .miniPatch').waitFor()
  await button('应用设置').click()
  await button('浅色').click()
  await waitTheme('light')
  await page.keyboard.press('Escape')
  await page.locator('.miniPatch').waitFor()
  await snap('light')
  await button('应用设置').click()
  await button('深色').click()
  await waitTheme('dark')
  const tone = () => page.locator('main').evaluate((el) => getComputedStyle(el).backgroundColor)
  const dark = await tone()
  assert.notEqual(dark, 'rgb(255, 255, 255)')
  await page.keyboard.press('Escape')
  await snap('dark')
  for (const [title, name] of [
    ['项目 Agent', 'dark-agents'],
    ['收件箱', 'dark-inbox'],
    ['项目知识', 'dark-knowledge'],
    ['项目设置', 'dark-settings'],
  ]) {
    await page.locator('.nav').getByTitle(title, { exact: true }).first().click()
    if (name === 'dark-knowledge') {
      await page.locator('.kb-list').getByText('密钥轮换.md', { exact: true }).click()
      await page.locator('.kb-markdown').getByText('创建新密钥', { exact: true }).waitFor()
    }
    await check()
    await snap(name)
  }
  await button('后退 (Alt+←)').click()
  await page.locator('.kb-markdown').first().waitFor()
  await page.keyboard.press('Alt+ArrowRight')
  await page.getByRole('heading', { name: '项目设置' }).waitFor()
  await page.locator('.nav .spaceEntry').first().locator('.roomLink').click()
  await page.keyboard.press('Control+k')
  const search = page.getByRole('combobox', { name: '搜索项目' })
  await search.waitFor()
  await search.press('ArrowDown')
  await search.press('ArrowUp')
  await page.getByRole('option', { name: '新建空间', exact: true, selected: true }).waitFor()
  await search.press('Enter')
  await page.getByText('新建协作空间', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+k')
  await search.fill('切换页面')
  await page.locator('.omniLater').filter({ hasText: '确认切换后才开始停用流程' }).waitFor()
  await snap('search-followup')
  await search.fill('key_id')
  await page.locator('.omniResults .fileIcon').first().waitFor()
  await page.locator('.omniResults mark').first().waitFor()
  await snap('search-dark')
  await button('文件').click()
  await page.locator('.omniResults .fileIcon').first().waitFor()
  await search.press('Enter')
  await page.locator('dialog:not(.searchDialog)').waitFor()
  assert.match(await page.locator('dialog').innerText(), /密钥轮换/)
  await page.keyboard.press('Escape')
  await button('应用设置').click()
  await button('跟随系统').click()
  await waitTheme('system')
  await page.emulateMedia({ colorScheme: 'dark' })
  assert.equal(await tone(), dark)
  await page.emulateMedia({ colorScheme: 'light' })
  assert.equal(await tone(), 'rgb(255, 255, 255)')
  await page.getByRole('switch', { name: '在侧栏显示项目会话' }).uncheck()
  await page.locator('.quickAgents').waitFor({ state: 'detached' })
  await page.getByRole('switch', { name: '在侧栏显示项目会话' }).check()
  await page.locator('.quickAgents').waitFor()
  await snap('appearance')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+k')
  await search.fill('密钥')
  await page.locator('.omniResults .fileIcon').first().waitFor()
  await snap('search')
  await page.getByRole('dialog').getByRole('button', { name: '讨论', exact: true }).click()
  await page.locator('.omniResults [role=option]').filter({ hasText: '旧密钥还有效吗' }).click()
  await page.locator('#backToRoom').waitFor()
  await page.locator('#backToRoom').click()
  await page.getByTitle('调用量看板', { exact: true }).hover()
  await button('置顶 · 调用量看板').click()
  await page.locator('.spaceEntry.isPinned').waitFor()
  assert.match(await page.locator('.roomLink').first().innerText(), /调用量看板/)
  await button('收起侧栏 (Ctrl+B)').click()
  await page.locator('.compactNav').waitFor()
  await check()
  await snap('compact')
  await page.reload()
  await page.locator('.compactNav .isPinned').waitFor()
  await waitTheme('system')
  await page.keyboard.press('Control+b')
  await page.locator('.compactNav').waitFor({ state: 'detached' })
  await page.getByRole('heading', { name: '项目总览' }).waitFor()
  await page.getByTitle('API 密钥轮换', { exact: true }).click()
  await button('写笔记').click()
  await compose.fill('演示项目的草稿')
  await page.locator('.projectSwitch').click()
  await button('新建项目').click()
  await page.getByLabel('项目名称', { exact: true }).fill('一个新项目')
  await page.getByPlaceholder('项目成员将看到这个名字').fill('阿夏')
  await button('创建项目').click()
  await dismissDiscovery(page)
  await button('综合讨论').waitFor()
  await button('写笔记').click()
  assert.equal(await compose.inputValue(), '')
  assert.equal(await page.locator('.isPinned').count(), 0)
  await snap('first-space')
  await compose.fill('另一项目的草稿')
  await page.locator('.projectSwitch').click()
  await page.locator('.projectMenu').getByText('开发者平台', { exact: true }).click()
  await page.locator('.spaceEntry.isPinned').waitFor()
  assert.equal(await compose.inputValue(), '演示项目的草稿')
  await compose.clear()
  for (const width of [1110, 900, 800, 630, 390]) {
    await page.setViewportSize({ width, height: width < 790 ? 810 : 640 })
    await check()
    if (width === 800 || width === 390) await snap('workspace-' + width)
  }
  await button('导航').click()
  await page.locator('.mobileOpen .nav').waitFor()
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.locator('main:not([inert])').waitFor()
  await page.setViewportSize({ width: 390, height: 790 })
  for (const label of ['收件箱', '项目 Agent', '项目知识', '项目设置']) {
    await button('导航').click()
    await page.locator('.mobileOpen .nav').getByTitle(label, { exact: true }).click()
    await check()
  }
  await page.keyboard.press('Control+k')
  await search.fill('密钥')
  await page.locator('.omniResults .fileIcon').first().waitFor()
  await check()
  assert.deepEqual(errors, [])
})

// Exercise the host-side of the exact JSON shown in the dialog. A local stdio
// client supplies the test question and answer; no model or login is required.
test('从空空间接入两个身份并验证定向问答，切换空间后保留私有草稿与身份', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-journey-'))
  const clients = []
  let g, browser
  t.after(async () => {
    await Promise.all(clients.map((close) => close()))
    await browser?.close()
    await g?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 400 })
  })
  await mkdir('artifacts/journey', { recursive: true })
  g = await openGateway({ dir, demo: false })
  const { id: projectId } = await g.action('createProject', { name: '桌面客户端', owner: '阿夏' })
  browser = await chromium.launch({
    headless: true,
    channel: process.env.WORKSPACE_BROWSER || 'msedge',
    args: ['--disable-lcd-text'],
  })
  const page = await browser.newPage({ viewport: { width: 1310, height: 810 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(6500)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const snap = async (name) => {
    await page.mouse.move(1, 1)
    await page.screenshot({ path: 'artifacts/journey/' + name + '.png', animations: 'disabled' })
  }
  const button = (name) => page.getByRole('button', { name, exact: true })
  const modal = page.getByRole('dialog')
  const composer = page.locator('#compose')
  const add = async (name, role, host) => {
    await modal.getByRole('button', { name: host, exact: true }).click()
    await page.getByPlaceholder('例如，邀请页面').fill(name)
    await page.getByPlaceholder('例如，处理加入团队时的页面提示').fill(role)
    await button('生成 MCP 配置').click()
    await button('JSON').click()
    const client = await attachBinding(
      JSON.parse(await modal.locator('.codeBlock pre').first().innerText()).mcpServers.kude,
      clients,
    )
    await modal.getByText('MCP 已连接', { exact: true }).waitFor()
    return client.call
  }
  await page.goto(g.url)
  await page.locator('.firstRun').waitFor()
  await button('写笔记').waitFor()
  assert.equal(await composer.count(), 0)
  await snap('start')
  await button('写笔记').click()
  await page.locator('#compose:focus').waitFor()
  assert.equal(await page.locator('.composeBar .dest').count(), 0)
  assert.ok(await button('保存笔记').isDisabled())
  await button('保存笔记').hover()
  const tip = page.getByRole('tooltip')
  await tip.getByText('先写下笔记内容').waitFor()
  await composer.fill('分享会待办')
  await composer.selectText()
  await button('加粗').click()
  assert.equal(await composer.inputValue(), '**分享会待办**')
  await composer.press('Control+b')
  assert.equal(await composer.inputValue(), '分享会待办')
  await composer.press('Control+e')
  assert.equal(await composer.inputValue(), '`分享会待办`')
  await composer.press('Control+e')
  assert.equal(await composer.inputValue(), '分享会待办')
  await button('添加文本附件').hover()
  await tip.filter({ hasText: '8 KiB' }).waitFor()
  await page.screenshot({ path: 'artifacts/journey/note-tools.png' })
  await page.keyboard.press('Escape')
  assert.equal(await tip.count(), 0)
  await composer.press('Tab')
  await tip.filter({ hasText: '8 KiB' }).waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await tip.count(), 0)
  await composer.clear()
  await button('收起笔记').click()
  await button('写笔记').waitFor()
  await button('展开空间详情').waitFor()
  await page.keyboard.press('Control+k')
  const finder = page.getByRole('combobox', { name: '搜索项目' })
  await finder.fill('Codex')
  await button('空间').click()
  await button('搜索全部').click()
  assert.equal(await finder.inputValue(), 'Codex')
  await page.getByRole('option', { name: /Agent 插件/ }).waitFor()
  await button('文件').click()
  await modal.getByRole('button', { name: '连接项目 Git', exact: true }).click()
  await modal.getByText('仓库地址').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.firstRun').getByText('连接项目 Git').click()
  await modal.getByText('仓库地址').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.firstRun .manualEntry summary').click()
  await page.locator('.firstRun').getByText('手动配置 MCP').click()
  const a = await add('界面开发', '用户操作与状态', 'Codex')
  await button('再接入一个会话').click()
  const b = await add('服务开发', '接口与数据', 'Claude Code')
  await modal.getByText('验证会话互通').click()
  await modal.locator('.checkInstruction').waitFor()
  const prompt = () => modal.locator('.codeBlock pre').textContent()
  const stateA = await a('project_context')
  const stateB = await b('project_context')
  const args = JSON.parse((await prompt()).match(/\{.*\}/)[0])
  const code = args.body.match(/[a-f0-9]{8}/)[0]
  assert.equal(args.to, stateB.self)
  assert.equal(args.spaceId, stateA.spaces[0].id)
  assert.ok((await prompt()).includes(stateA.self))
  assert.ok(!(await prompt()).includes('grant.json'))
  await snap('pair')
  // Stand in for the browser clipboard, leaving the user's clipboard untouched.
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value) => {
          window.testClipboard = value
        },
      },
    }),
  )
  await button('复制验证指令').click()
  await button('已复制').waitFor()
  assert.equal(await page.evaluate(() => window.testClipboard), await prompt())
  await modal.getByText('查看完整指令').click()
  await modal.locator('.codeBlock pre').waitFor()
  await modal.getByText('查看完整指令').click()
  await page.evaluate(() => window.dispatchEvent(new Event('workspace:inbox')))
  assert.ok(await modal.isVisible())
  await a('ask', { ...args, body: '不相关的定向问题' })
  const ask = await a('ask', args)
  await modal.getByText(/问题已发出/).waitFor()
  await snap('reply')
  assert.ok((await prompt()).includes(ask.id))
  const received = await b('check_inbox', { spaceId: args.spaceId })
  assert.equal(received.length, 2)
  assert.ok(received.some((m) => m.id === ask.id))
  await page.keyboard.press('Escape')
  await page.reload()
  await composer.waitFor()
  await page.locator('.contextHelp summary').click()
  await page.locator('.contextHelp').getByText('find_context').waitFor()
  await page.locator('.sessionActivity').filter({ hasText: '界面开发' }).click()
  await modal.getByText('本机网关最近返回的资料', { exact: false }).waitFor()
  await modal.getByText('向 服务开发 提问').first().waitFor()
  await snap('activity')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox', { name: '搜索项目' }).fill('互通')
  await page.locator('.omniResults [role=option]').filter({ hasText: '验证会话互通' }).click()
  await modal.getByText(/问题已发出/).waitFor()
  assert.ok((await prompt()).includes(ask.id))
  const reply = await b('reply', { id: ask.id, body: '收到 ' + code })
  await modal.getByText(/最后让提问方/).waitFor()
  await snap('acknowledge')
  assert.ok((await prompt()).includes(reply.id))
  const returned = await a('check_inbox', { spaceId: args.spaceId })
  assert.ok(returned.some((m) => m.id === reply.id && m.parentId === ask.id))
  assert.equal((await b('check_inbox')).length, 1)
  await a('acknowledge', { id: reply.id })
  await modal.getByText('验证通过').waitFor()
  await snap('pass')
  await modal.getByRole('button', { name: '连接项目 Git' }).waitFor()
  assert.ok((await prompt()).includes('request_decision') && (await prompt()).includes('propose_change'))
  await page.setViewportSize({ width: 340, height: 695 })
  await button('重新验证').click()
  await modal.locator('.checkInstruction').waitFor()
  assert.ok(!(await prompt()).includes(code))
  assert.ok(
    await modal.evaluate(
      (d) => d.querySelector('.modalBody').scrollWidth <= d.querySelector('.modalBody').clientWidth + 1,
    ),
  )
  assert.equal(await modal.locator('.pairChoice small').count(), 2)
  assert.ok(
    await modal
      .locator('.pairChoice small')
      .evaluateAll((labels) =>
        labels.every((label) => label.scrollWidth <= label.clientWidth && / · .{6}$/.test(label.textContent)),
      ),
  )
  await snap('mobile')
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {
          throw Error('unavailable')
        },
      },
    }),
  )
  await button('复制验证指令').click()
  await modal.getByText('复制失败，请手动选择并复制').waitFor()
  await modal.locator('.codeBlock pre').waitFor()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 1310, height: 810 })
  await button('定向消息').click()
  await composer.press('Enter')
  await page.getByPlaceholder('查找参与会话、成员或职责').fill('界面开发')
  await page.keyboard.press('Enter')
  await composer.fill('仅界面开发可见的草稿')
  await button('切回空间').click()
  assert.equal(await composer.inputValue(), '')
  await composer.fill('空间草稿不会带进定向提问')
  await snap('space-compose')
  await page.setViewportSize({ width: 360, height: 720 })
  const narrow = page.locator('.composeBar')
  assert.ok(await narrow.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await button('代码').hover()
  await tip.filter({ hasText: '代码块' }).waitFor()
  const bounds = await tip.boundingBox()
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 360)
  await page.screenshot({ path: 'artifacts/journey/compose-phone.png' })
  await page.setViewportSize({ width: 1310, height: 810 })
  const pickRecipient = page.getByRole('group', { name: '选择收件范围' })
  const targetA = pickRecipient.locator('button[data-recipient="' + stateA.self + '"]')
  await page.locator('.composeBar .dest').click()
  await targetA.getByText('草稿', { exact: true }).waitFor()
  await targetA.click()
  assert.equal(await composer.inputValue(), '仅界面开发可见的草稿')
  await composer.dispatchEvent('keydown', { key: 'Enter', repeat: true })
  assert.equal(await composer.inputValue(), '仅界面开发可见的草稿')
  await page.locator('.composeBar .dest').click()
  await pickRecipient.getByRole('textbox').press('Enter')
  assert.equal(await targetA.getAttribute('aria-current'), 'true')
  assert.ok(await targetA.evaluate((el) => document.activeElement === el))
  await page.keyboard.press('Escape')
  await button('回到空间草稿').click()
  assert.equal(await composer.inputValue(), '空间草稿不会带进定向提问')
  await composer.clear()
  await button('定向消息').click()
  await composer.press('Enter')
  await targetA.click()
  assert.equal(await composer.inputValue(), '仅界面开发可见的草稿')
  await button('新建空间').click()
  await page.getByLabel('空间名称', { exact: true }).fill('回归测试')
  await button('创建空间').click()
  await button('从项目添加').waitFor()
  await snap('add-from-project')
  await button('写笔记').click()
  await composer.fill('仅本机的草稿')
  await button('从项目添加').click()
  await button('将 界面开发 加入当前空间').click()
  await button('确认加入（1）').click()
  await page.locator('.firstRun .firstRoster').getByText('界面开发', { exact: true }).waitFor()
  await button('核对收件变更').waitFor()
  assert.ok(await button('发送消息').isDisabled())
  await composer.press('Enter')
  assert.equal(await composer.inputValue(), '仅本机的草稿')
  await button('核对收件变更').click()
  await modal.getByText('新增收件人 · 1').waitFor()
  await modal.getByText('界面开发', { exact: true }).waitFor()
  await modal.getByLabel('筛选收件名单').fill('不存在的会话')
  await modal.getByText('没有符合条件的收件人。').waitFor()
  assert.equal(await button('改为当前空间草稿').count(), 0)
  await button('查看完整名单').click()
  await snap('audience-change')
  await button('改为当前空间草稿').click()
  assert.ok(await button('发送消息').isEnabled())
  assert.equal(await composer.inputValue(), '仅本机的草稿')
  await button('查看收件名单').click()
  await modal.getByText('0 位成员 · 1 个会话').waitFor()
  await button('返回草稿').click()
  await composer.clear()
  await snap('reuse')
  assert.equal((await a('project_context')).spaces.length, 2)
  assert.equal((await b('project_context')).spaces.length, 1)
  assert.equal(await composer.inputValue(), '')
  await page.locator('.firstRun .manualEntry:not([open]) summary').click()
  await button('手动配置 MCP').first().click()
  await modal.getByLabel('回归测试').waitFor()
  assert.ok(await modal.getByLabel('回归测试').isChecked())
  assert.ok(!(await modal.getByLabel('综合讨论').isChecked()))
  await page.keyboard.press('Escape')
  await page.locator('.roomLink').filter({ hasText: '综合讨论' }).click()
  await page.locator('.dest.direct').waitFor()
  assert.equal(await composer.inputValue(), '仅界面开发可见的草稿')
  assert.equal(await button('定向消息').getAttribute('aria-pressed'), 'true')
  await page.setViewportSize({ width: 368, height: 740 })
  await button('查看参与 Agent').click()
  await button('向 服务开发 定向提问').click()
  await page.locator('.info').waitFor({ state: 'detached' })
  await page.locator('#compose:focus').waitFor()
  assert.equal(await composer.inputValue(), '')
  await composer.fill('另一份草稿')
  await button('查看参与 Agent').click()
  await button('向 界面开发 定向提问').click()
  await page.locator('#compose:focus').waitFor()
  assert.equal(await composer.inputValue(), '仅界面开发可见的草稿')
  await page.setViewportSize({ width: 1310, height: 810 })
  await page.locator('.projectSwitch').click()
  await button('新建项目').click()
  await page.getByLabel('项目名称', { exact: true }).fill('开发者平台')
  await button('创建项目').click()
  await dismissDiscovery(page)
  await page.locator('.firstRun').waitFor()
  await button('写笔记').click()
  assert.equal(await composer.inputValue(), '')
  await composer.fill('我的开发者平台草稿')
  await page.locator('.projectSwitch').click()
  const menu = page.locator('.projectMenu')
  assert.equal(await menu.locator('.demo').count(), 0)
  assert.doesNotMatch(await menu.innerText(), /体验 API|演示/)
  await button('返回欢迎页').click()
  await page.locator('.resumeProjects').getByText('开发者平台', { exact: true }).click()
  await page.locator('.firstRun').waitFor()
  assert.equal(await composer.inputValue(), '我的开发者平台草稿')
  await page.locator('.projectSwitch').click()
  await page.locator('.projectMenu').getByText('桌面客户端', { exact: true }).click()
  await page.locator('.dest.direct').waitFor()
  assert.equal(await composer.inputValue(), '仅界面开发可见的草稿')
  await page.keyboard.press('Alt+i')
  await page.getByRole('heading', { name: '收件箱', exact: true }).first().waitFor()
  await page.keyboard.press('Alt+ArrowLeft')
  await page.locator('.dest.direct').waitFor()
  assert.equal(await composer.inputValue(), '仅界面开发可见的草稿')
  await g.action('setAgent', { projectId, id: stateB.self, name: '界面开发' })
  await page
    .locator('.recipientIdentity')
    .getByText(new RegExp(stateA.self.slice(-8)))
    .waitFor()
  const directHeader = page.locator('[data-message="' + ask.id + '"] .msgMeta')
  await directHeader.getByText('界面开发 · Codex', { exact: true }).waitFor()
  await directHeader.getByText('界面开发 · Claude Code', { exact: true }).waitFor()
  assert.deepEqual(await directHeader.locator('.messageOwner bdi').allTextContents(), ['阿夏', '阿夏'])
  await page.locator('[data-message="' + ask.id + '"]').screenshot({
    path: 'artifacts/journey/session-owners.png',
    animations: 'disabled',
  })
  for (const width of [360, 1310]) {
    await page.setViewportSize({ width, height: 810 })
    await directHeader.waitFor()
    assert.ok(await directHeader.evaluate((el) => el.scrollWidth <= el.clientWidth))
  }
  await g.action('addAgent', {
    projectId,
    name: '界面开发',
    host: 'Codex',
    role: '另一个前端',
    spaceIds: [args.spaceId],
  })
  await directHeader.getByText('界面开发 · ' + stateA.self.slice(-8), { exact: true }).waitFor()
  assert.ok(await button('发送消息').isEnabled())
  await g.action('setAgent', { projectId, id: stateA.self, role: '仅负责移动端邀请页' })
  await page
    .locator('.recipientCheck')
    .getByText(/仅负责移动端邀请页/)
    .waitFor()
  assert.ok(await button('发送消息').isDisabled())
  await composer.press('Enter')
  assert.equal(await composer.inputValue(), '仅界面开发可见的草稿')
  await snap('recipient-changed')
  await page.setViewportSize({ width: 360, height: 740 })
  assert.ok(await page.locator('.recipientCheck').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await button('确认当前收件人').click()
  await page.setViewportSize({ width: 1310, height: 810 })
  assert.ok(await button('发送消息').isEnabled())
  const attempts = []
  await page.route('**/api', async (route) => {
    const payload = route.request().postDataJSON()
    if (payload.action !== 'send') return route.continue()
    assert.equal(payload.data.expectedRecipient.id, stateA.self)
    assert.equal(payload.data.expectedRecipient.role, '仅负责移动端邀请页')
    attempts.push(payload.data.requestKey)
    if (attempts.length === 1) {
      const committed = await route.fetch()
      assert.ok(committed.ok())
      return route.abort('failed')
    }
    return route.continue()
  })
  const body = '同一笔重试仍沿用原编号吗？'
  await composer.fill(body)
  await button('发送消息').click()
  await page.getByText(/未收到发送结果/).waitFor()
  assert.equal(await composer.inputValue(), body)
  await composer.fill(body + '？')
  await page
    .locator('.retryNote')
    .getByText(/会生成一条新消息/)
    .waitFor()
  assert.equal(await button('重试发送').count(), 0)
  await composer.fill(body)
  await button('重试发送').click()
  await page.getByText(/已找到上次提交的消息/).waitFor()
  assert.equal(await composer.inputValue(), '')
  assert.equal(await page.locator('.retryNote').count(), 0)
  await page.locator('[data-message]').filter({ hasText: body }).getByTitle('在收件箱查看问题进度').waitFor()
  const receivedCount = async () =>
    (await a('check_inbox', { includeRead: true })).filter((m) => m.body === body).length
  assert.equal(await receivedCount(), 1)
  await composer.fill(body)
  await button('发送消息').click()
  await page.waitForFunction(() => document.querySelector('#compose').value === '')
  assert.equal(await receivedCount(), 2)
  assert.ok(attempts[0] && attempts[0] === attempts[1] && attempts[2] !== attempts[0])
  await page.unroute('**/api')
  await b('request_decision', { spaceId: args.spaceId, body: '请确认是否发布。' })
  await page.locator('html[data-attention="1"]').waitFor()
  await page.evaluate(() => window.dispatchEvent(new Event('workspace:inbox')))
  await page.getByRole('heading', { name: '收件箱', exact: true }).first().waitFor()
  assert.deepEqual(errors, [])
})

let teamAssets
async function teamUI(page, gateway, actions) {
  if (!teamAssets) {
    const { build } = await import('vite')
    const bundle = await build({ build: { write: false }, logLevel: 'error' })
    teamAssets = new Map(bundle.output.map((item) => [item.fileName, item.code ?? item.source]))
  }
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== gateway.origin) return route.abort()
    if (url.pathname === '/api') {
      if (!actions) return route.continue()
      actions.push(route.request().postDataJSON().action)
      const current = actions.at(-1)
      if (
        ['hostProject', 'joinProject'].includes(current) &&
        actions.filter((a) => a === current).length === 2
      ) {
        return route.fetch().then((result) => {
          assert.ok(result.ok())
          return route.abort()
        })
      }
      return route.continue()
    }
    const key = url.pathname.slice(1) || 'index.html'
    const body = teamAssets.get(key)
    if (!body) return route.fulfill({ status: 404 })
    const contentType = key.endsWith('.html')
      ? 'text/html'
      : key.endsWith('.css')
        ? 'text/css'
        : 'application/javascript'
    return route.fulfill({ body, contentType: contentType + '; charset=utf-8' })
  })
  await page.goto(gateway.url)
}

test('首次连接直接交付邀请，成员核对地址并手动加入，失败后可更换邀请码', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-invite-ui-'))
  const adminKey = 'isolated-test-setup'
  let relay, host, member, browser, other
  t.after(async () => {
    await browser?.close()
    await Promise.all([host?.close(), member?.close(), other?.close()])
    await relay?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 400 })
  })
  relay = await createRelay({ port: 0, dbPath: ':memory:', adminKey })
  host = await openGateway({ dir: join(dir, 'host'), demo: false })
  member = await openGateway({ dir: join(dir, 'member'), demo: false })
  const team = await host.action('createProject', { name: '开发者平台', owner: '开发' })
  const mine = await member.action('createProject', { name: '本地测试', owner: '测试' })
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const errors = []
  const actions = []
  async function open(gateway) {
    const page = await browser.newPage({ reducedMotion: 'reduce' })
    page.setDefaultTimeout(8000)
    page.on('pageerror', (error) => errors.push(error.message))
    await teamUI(page, gateway, actions)
    await page.locator('.nav').getByTitle('项目设置', { exact: true }).first().click()
    return page
  }
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const admin = await open(host)
  const guest = await open(member)
  // No access to the system clipboard, no real sessions or network services.
  await admin.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text) => {
          if (window.failCopy) throw new Error('clipboard unavailable')
          window.mockClipboard = text
        },
      },
    }),
  )
  await admin.locator('.projectSwitch').click()
  await admin.locator('.projectMenu .projectInvite').click()
  await admin.getByRole('dialog', { name: '连接团队服务' }).waitFor()
  assert.ok(!actions.includes('hostProject') && !actions.includes('invite'))
  await admin.keyboard.press('Escape')
  await admin.keyboard.press('Control+k')
  const search = admin.getByRole('combobox', { name: '搜索项目' })
  await search.fill('邀请码')
  await admin.getByRole('option', { name: /邀请成员/ }).click()
  await admin.getByRole('dialog', { name: '连接团队服务' }).waitFor()
  await admin.keyboard.press('Escape')
  await button(admin, '连接团队服务').click()
  const shareSummary = admin.locator('.profileAudience summary')
  await shareSummary.click()
  assert.match(await shareSummary.innerText(), /1 个空间和 0 个会话/)
  await admin.locator('.profileAudience li').filter({ hasText: '综合讨论' }).waitFor()
  await shareSummary.click()
  const connect = button(admin, '连接并共享项目')
  const address = admin.getByLabel('协作服务地址')
  await admin.getByText('在这台电脑上部署了服务？').click()
  await button(admin, '使用本机测试地址').click()
  await admin.getByText(/先启动本机中继/).waitFor()
  await address.fill('http://0.0.0.0:4860')
  assert.ok(await connect.isDisabled())
  await admin.getByText(/这是监听地址/).waitFor()
  await address.fill('http://relay.invalid')
  assert.ok(await connect.isDisabled())
  const keyField = admin.getByLabel('创建团队项目的密钥')
  assert.equal(await keyField.count(), 0)
  await address.fill('https://relay.invalid')
  assert.equal(await keyField.count(), 0)
  await button(admin, '团队要求创建密钥？').click()
  await keyField.fill('never-forward-this-key')
  await address.fill(relay.url)
  assert.equal(await keyField.inputValue(), '')
  await admin.getByText(/已清除原地址的创建密钥/).waitFor()
  await admin.getByText(/这是本机地址/).waitFor()
  const privateAgent = await host.action('addAgent', {
    projectId: team.id,
    name: '邀请页面',
    role: '处理重试',
    host: 'Codex',
    spaceIds: [(await host.action('state')).spaces[0].id],
  })
  const confirmReview = button(admin, '已核对最新内容')
  await confirmReview.waitFor()
  assert.ok(await connect.isDisabled())
  await admin.getByText(/新增 · 邀请页面.*处理重试/).waitFor()
  await confirmReview.click()
  await host.action('setAgent', { projectId: team.id, id: privateAgent.id, role: '核对邀请状态' })
  await admin.getByText(/已修改 · 邀请页面.*核对邀请状态/).waitFor()
  await admin.getByText(/之前 · 邀请页面.*处理重试/).waitFor()
  assert.ok(await connect.isDisabled())
  assert.equal(await address.inputValue(), relay.url)
  await admin.locator('.profileAudience').screenshot({ path: 'artifacts/host-changes.png' })
  await confirmReview.click()
  assert.ok(!actions.includes('hostProject'))
  await connect.click()
  await admin.getByText(/请向部署者确认创建密钥/).waitFor()
  assert.equal((await host.action('state')).relay.status, 'local')
  await admin.getByLabel('创建团队项目的密钥').fill(adminKey)
  await connect.click()
  await admin.getByText(/首个邀请码已生成/).waitFor()
  await admin.getByText(/只有项目管理员能生成邀请码/).waitFor()
  const destination = admin.getByLabel('成员使用的服务地址')
  const token = (await host.action('state')).relay.invite
  const copy = button(admin, '复制入组信息')
  assert.equal(await destination.inputValue(), '')
  assert.ok(await copy.isDisabled())
  await admin.getByText(/同一中继对外提供/).waitFor()
  await admin.setViewportSize({ width: 320, height: 720 })
  const fits = (page) =>
    page
      .locator('dialog .modalBody,dialog .footer')
      .evaluateAll((elements) => elements.every((el) => el.scrollWidth <= el.clientWidth + 1))
  assert.ok(await fits(admin))
  // No real requests to the displayed addresses. Only the joining member
  // should ever contact the chosen endpoint, after reviewing it.
  for (const invalid of [
    'http://relay.invalid',
    'https://id@relay.invalid',
    'https://relay.invalid/?a',
    'https://0.0.0.0',
    'wss://[::]',
    'https://relay.invalid:0',
  ]) {
    await destination.fill(invalid)
    assert.ok(await copy.isDisabled())
    assert.equal(await button(admin, '复制服务地址').count(), 0)
  }
  for (const local of ['https://127.0.0.2', 'wss://[::1]', 'http://localhost:5000']) {
    await destination.fill(local)
    await admin.getByText(/成员会连接到自己的电脑/).waitFor()
    assert.ok(await copy.isEnabled())
  }
  const alias = 'https://team.invalid/proxy/relay'
  await destination.fill(alias + '/')
  assert.ok(await fits(admin))
  await admin.getByRole('dialog').screenshot({ path: 'artifacts/team-invite.png' })
  await copy.click()
  await button(admin, '已复制').waitFor()
  const external = await admin.evaluate(() => window.mockClipboard)
  assert.ok(external === 'Kude 项目邀请\n协作服务地址 ' + alias + '\n项目邀请码 ' + token)
  assert.equal((await host.action('state')).relay.url, relay.url)
  assert.equal(actions.filter((a) => a === 'hostProject').length, 2)
  await button(admin, '使用本机地址').click()
  assert.equal(await destination.inputValue(), relay.url)
  assert.ok(await fits(admin))
  await button(admin, '复制入组信息').click()
  await button(admin, '已复制').waitFor()
  const invitation = await admin.evaluate(() => window.mockClipboard)
  assert.ok(invitation.includes(relay.url) && invitation.includes(token))
  assert.ok(!invitation.includes(adminKey))
  assert.ok(!actions.includes('invite'), 'Host must use the initial invitation')
  assert.ok(!(await admin.getByRole('dialog').innerText()).includes(token))
  await button(admin, '为下一位生成新码').click()
  await admin.getByText(/新邀请码已生成/).waitFor()
  const nextToken = (await host.action('state')).relay.invite
  assert.ok(nextToken && nextToken !== token)
  assert.equal(await destination.inputValue(), relay.url)
  await admin.evaluate(() => {
    window.failCopy = true
  })
  await button(admin, '复制入组信息').click()
  const manual = admin.locator('.manualInvite textarea')
  await manual.waitFor()
  assert.ok(await fits(admin))
  assert.equal(await manual.inputValue(), invitation.replace(token, nextToken))
  assert.ok(await manual.evaluate((el) => el.selectionEnd === el.value.length && el.selectionStart === 0))
  await destination.fill(alias)
  assert.equal(await manual.count(), 0)
  assert.equal(actions.filter((a) => a === 'invite').length, 1)
  await button(admin, '完成').click()
  await admin.locator('.inviteLine').click()
  await button(admin, '查看上次生成的邀请码').click()
  await button(admin, '复制邀请码').waitFor()
  assert.equal(actions.filter((a) => a === 'invite').length, 1)
  await button(admin, '完成').click()

  await guest.locator('.projectSwitch').click()
  await button(guest, '加入团队项目').click()
  const form = guest.getByRole('dialog', { name: '加入团队项目' })
  const url = form.getByLabel('协作服务地址')
  const code = form.getByLabel('项目邀请码')
  const joinButton = button(form, '加入项目')
  const paste = (input, text) =>
    input.evaluate((el, value) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', value)
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    }, text)
  assert.equal(await url.inputValue(), '')
  await paste(url, external)
  assert.equal(await url.inputValue(), alias)
  assert.ok((await code.inputValue()) === token)
  assert.equal(await form.getByText(/连接到你自己的电脑/).count(), 0)
  await paste(url, invitation.replace(/^Kude /, 'Legacy '))
  assert.equal(await url.inputValue(), relay.url)
  assert.ok((await code.inputValue()) === token)
  await url.fill(alias)
  await paste(url, invitation.replace(/^Kude /, 'Workspace ').replace(/\n/g, '\r\n'))
  assert.equal(await url.inputValue(), relay.url)
  assert.ok((await code.inputValue()) === token)
  await form.getByText(/只改地址即可保留邀请码/).waitFor()
  await url.fill(alias)
  assert.ok((await code.inputValue()) === token)
  assert.ok(await joinButton.isDisabled())
  await button(form, '恢复原地址').click()
  assert.equal(await url.inputValue(), relay.url)
  await url.fill(alias)
  await button(form, '已核对新地址').click()
  assert.ok(await joinButton.isEnabled())
  assert.equal(await form.getByText(/连接到你自己的电脑/).count(), 0)
  await url.fill(relay.url)
  assert.ok(await joinButton.isDisabled())
  await paste(code, invitation + '\nextra')
  assert.ok(await joinButton.isDisabled())
  assert.equal(await code.inputValue(), '')
  await code.fill('wrong-invite')
  assert.ok(!actions.includes('joinProject'))
  await joinButton.click()
  await form.getByText(/先核对服务地址/).waitFor()
  await button(form, '更换邀请码').click()
  assert.equal(await url.inputValue(), relay.url)
  assert.equal(await form.getByLabel('你的名字').inputValue(), '测试')
  assert.equal(await code.inputValue(), '')
  assert.ok(await code.evaluate((el) => document.activeElement === el))
  await guest.setViewportSize({ width: 320, height: 780 })
  await paste(code, invitation)
  assert.ok(await form.locator('.modalBody').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  assert.equal((await member.action('state')).project.id, mine.id)
  assert.equal(actions.filter((a) => a === 'joinProject').length, 1)
  await joinButton.click()
  await form.waitFor({ state: 'detached' })
  await dismissDiscovery(guest)
  assert.equal(actions.filter((a) => a === 'projectResult').length, 1)
  assert.equal(actions.filter((a) => a === 'joinProject').length, 2)
  const joined = await member.action('state')
  assert.equal(joined.project.id, team.id)
  assert.equal(joined.project.owner, '测试')
  await guest.setViewportSize({ width: 1100, height: 740 })
  await guest.locator('.projectSwitch').click()
  await guest.locator('.projectMenu .projectInvite').click()
  await button(guest, '知道了').waitFor()
  assert.equal(await button(guest, '生成邀请码').count(), 0)
  await button(guest, '知道了').click()
  assert.ok(joined.projects.some((p) => p.id === mine.id))
  const create = (op, data) => member.action(op, { projectId: team.id, ...data })
  const room = await create('createSpace', { name: '内部验收', memberIds: [] })
  const limited = await create('addAgent', {
    host: 'Codex',
    name: '验收端',
    role: '核对邀请状态',
    spaceIds: [room.id],
  })
  await guest.locator('.nav').getByTitle('项目 Agent', { exact: true }).first().click()
  const profile = guest.locator('.profileBtn[title="查看 验收端 详情"]')
  await profile.click()
  const audience = guest.getByRole('group', { name: '会话资料可见范围' })
  await audience.getByText('当前范围内只有你。').waitFor()
  assert.ok(!(await host.action('state')).agents.some((a) => a.id === limited.id))
  const publicRoom = joined.spaces.find((s) => !s.memberIds)
  const include = guest.getByRole('checkbox', { name: publicRoom.name, exact: true })
  await include.check()
  await audience.getByText(/全项目可见/).waitFor()
  await audience.getByRole('status').waitFor()
  await audience.locator('summary').click()
  await audience.getByText(/开发 · /).waitFor()
  await guest.setViewportSize({ width: 340, height: 740 })
  assert.ok(await audience.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await audience.screenshot({ path: 'artifacts/roster-visibility.png' })
  await include.uncheck()
  assert.equal(await audience.getByRole('status').count(), 0)
  await include.check()
  await button(guest, '保存修改').click()
  await audience.waitFor({ state: 'detached' })
  await admin.setViewportSize({ width: 1100, height: 740 })
  await admin.locator('.nav').getByTitle('项目 Agent', { exact: true }).first().click()
  await admin.locator('.profileBtn[title="查看 验收端 详情"]').waitFor()
  const peer = (await host.action('state')).agents.find((a) => a.id === limited.id)
  assert.equal(peer.role, '核对邀请状态')
  assert.deepEqual(peer.spaceIds, [publicRoom.id])
  other = await openGateway({ dir: join(dir, 'other'), demo: false })
  await other.action('joinProject', { url: relay.url, owner: '测试', invite: nextToken })
  await admin.locator('.nav').getByTitle('项目设置', { exact: true }).first().click()
  const members = admin.locator('.prefMembers')
  await members.locator('summary').click()
  await members.getByText('3 台设备在线').waitFor()
  assert.equal(await members.getByText(/成员编号尾号/).count(), 2)
  const row = members.locator('.prefMember').filter({ hasText: '验收端' })
  await row.getByText('1 个可见会话').waitFor()
  await admin.setViewportSize({ width: 360, height: 740 })
  assert.ok(await members.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await members.screenshot({ path: 'artifacts/team-settings.png' })
  await button(row, '移除成员').click()
  const revoke = admin.getByRole('dialog', { name: '移除团队成员？' })
  await revoke.getByText(/可见会话 · 验收端/).waitFor()
  assert.equal(await revoke.locator('code').innerText(), joined.relay.memberId.slice(-8))
  await button(revoke, '取消').click()
  assert.ok(!actions.includes('revoke'))
  const duplicate = admin.locator('.prefMember').filter({ hasText: '暂无可见会话' })
  await button(duplicate, '移除成员').click()
  await host.action('revoke', { projectId: team.id, memberId: (await other.action('state')).relay.memberId })
  await revoke.getByText(/成员信息已变化/).waitFor()
  assert.ok(await button(revoke, '移除成员').isDisabled())
  await button(revoke, '取消').click()
  await row.getByText('1 个可见会话').waitFor()
  for (const page of [admin, guest]) {
    assert.ok(
      await page.evaluate(
        (value) =>
          ![location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage)].some((s) =>
            s.includes(value),
          ),
        token,
      ),
    )
  }
  assert.deepEqual(errors, [])
})

import { createProject, createInvite, publishGit } from '../relay/client.mjs'
test('团队推荐变更时保留输入，确认前不连接', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-recommend-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const g = await openGateway({ dir, demo: false })
  let browser
  t.after(async () => {
    await browser?.close()
    await g.close()
    await relay.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 400 })
  })
  const admin = await createProject({
    url: relay.url,
    owner: 'A',
    name: '结算服务',
    projectId: 'git-recommend-test',
    spaces: [{ id: 'all', name: 'General' }],
  })
  const first = { remote: 'https://git.example.invalid/org/public.git', branch: 'main' }
  await publishGit(admin, first)
  await g.action('joinProject', { url: relay.url, owner: 'B', invite: await createInvite(admin) })
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  await teamUI(page, g)
  await page.locator('.nav').getByTitle('项目设置', { exact: true }).first().click()
  await page.getByRole('button', { name: /核对团队推荐/ }).click()
  const modal = page.getByRole('dialog', { name: '连接项目 Git' })
  const branch = modal.getByPlaceholder('例如，main')
  const submit = modal.getByRole('button', { name: '连接并同步' })
  assert.equal(await branch.inputValue(), 'main')
  await branch.fill('feature/refund')
  await publishGit(admin, { ...first, branch: 'release' })
  await modal.getByText(/团队推荐已更新/).waitFor()
  assert.equal(await branch.inputValue(), 'feature/refund')
  assert.ok(await submit.isDisabled())
  await mkdir('artifacts/journey', { recursive: true })
  await modal.screenshot({ path: 'artifacts/journey/git-source-review.png' })
  await page.setViewportSize({ width: 340, height: 690 })
  assert.ok(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await modal.getByText('填入团队推荐').click()
  assert.equal(await branch.inputValue(), 'release')
  assert.ok(await submit.isEnabled())
  await publishGit(admin, null)
  await modal.getByText(/团队已取消推荐/).waitFor()
  assert.ok(await submit.isDisabled())
  await modal.getByText('保留当前输入').click()
  assert.ok(await submit.isEnabled())
  assert.equal(await branch.inputValue(), 'release')
  assert.equal((await g.action('state')).knowledge.configured, false)
})

test('Kude 主导航、详情和窄屏下的页面标题保持一致', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-headers-'))
  let g, browser
  t.after(async () => {
    await browser?.close()
    await g?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 400 })
  })
  g = await openGateway({ dir, demo: true })
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1220, height: 750 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const snap = async (label, el = page) => {
    if (process.env.WORKSPACE_CAPTURE_NAV)
      await el.screenshot({ path: 'artifacts/audit-' + label + '.png', animations: 'disabled', scale: 'css' })
  }
  const full = () => page.setViewportSize({ width: 1220, height: 750 })
  const module = async (name) => {
    await full()
    await page.locator('.nav').getByTitle(name, { exact: true }).first().click()
    await page.locator('.pageHeader h1').filter({ hasText: name }).waitFor()
  }
  const testHeader = async (name, width) => {
    const result = await page.evaluate(() => {
      const header = document.querySelector('.pageHeader')
      const current = document.querySelector('.nav [aria-current=page]')
      const title = header.querySelector('h1')
      const icon = title.querySelector('svg')
      const clipped = [
        ...document.querySelectorAll(
          'main,.topbar,.pageTabs,.agentBar,.agentFilters,.agentTools,.kb-doc-head,.inboxPreviewHeader,.activityControls,.agentModes,.modalHead,.infoHead,.infoHead .tabs',
        ),
      ]
        .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
        .map((el) => [el.className, el.scrollWidth - el.clientWidth])
      const box = icon?.getBoundingClientRect()
      const match = !!icon && icon.innerHTML === current?.querySelector('svg')?.innerHTML
      const visible =
        box?.width === 16 &&
        box?.height === 16 &&
        title.clientWidth > 48 &&
        title.scrollWidth <= title.clientWidth + 1 &&
        title.getBoundingClientRect().height <= 46
      const buttons = [...header.querySelectorAll('button')].filter(
        (el) =>
          el.offsetWidth && !(el.innerText.trim() || el.querySelector('svg')?.getBoundingClientRect().width),
      )
      const unnamed = [...document.querySelectorAll('button')]
        .filter(
          (el) =>
            el.offsetWidth &&
            el.querySelector('svg') &&
            !el.innerText.trim() &&
            !el.getAttribute('aria-label') &&
            !el.title &&
            !el.getAttribute('aria-labelledby'),
        )
        .map((el) => el.className)
      return { match, visible, clipped, blank: buttons.length, unnamed }
    })
    if (!result.match || !result.visible || result.clipped.length || result.blank || result.unnamed.length)
      errors.push([name, width, result])
  }
  await page.goto(g.url)
  const root = page.locator('.pageHeader')
  for (const [name, key] of [
    ['收件箱', 'inbox'],
    ['项目 Agent', 'agents'],
    ['项目知识', 'library'],
    ['项目设置', 'settings'],
    ['协作动态', 'activity'],
    ['项目总览', 'overview'],
  ]) {
    await module(name)
    if (key === 'library') await page.locator('.kb-doc-head .kb-breadcrumb svg').first().waitFor()
    if (key === 'inbox') await page.locator('.inboxPreviewBody h2 svg').first().waitFor()
    await snap(key + '-top', root)
    if (key !== 'settings') {
      await page.keyboard.press('Control+f')
      await page.locator('main input[aria-keyshortcuts]:focus').first().waitFor()
      await page.keyboard.press('Tab')
    }
    for (const width of [1220, 1024, 940, 865, 800, 791, 790, 648, 560, 520, 430, 390, 360, 320]) {
      await page.setViewportSize({ width, height: 718 })
      await testHeader(name, width)
      if ([320, 800].includes(width)) await snap(key + '-' + width)
    }
    await full()
    if (key === 'agents') {
      const agentSearch = page.getByLabel('搜索 Agent', { exact: true })
      await agentSearch.focus()
      await agentSearch.press('ArrowDown')
      assert.equal(await page.locator('.profileBtn:focus').count(), 1)
      await page.keyboard.press('End')
      await page.keyboard.press('Enter')
      await page.getByRole('dialog').locator('.modalHead .dialogIcon').waitFor()
      await snap('agent-dialog', page.getByRole('dialog'))
      await page.keyboard.press('Escape')
    }
    if (key === 'inbox') {
      await page.setViewportSize({ width: 390, height: 760 })
      const task = page.locator('.task').first()
      await task.press('Enter')
      await page.locator('.inboxPreview .backToInbox:focus').waitFor()
      await page.locator('.inboxPreview h2 svg').waitFor()
      await snap('inbox-detail')
      await page.keyboard.press('Escape')
      await page.locator('.task:focus').waitFor()
      await page.keyboard.press('/')
      await page.locator('[aria-label="搜索当前收件箱"]:focus').waitFor()
      await full()
    }
    if (key === 'library') {
      const search = page.getByLabel('搜索文件路径或文本内容', { exact: true })
      await search.fill('密钥轮换')
      await page.locator('.kb-list').getByText('密钥轮换.md', { exact: true }).click()
      await page.locator('.kb-breadcrumb').getByText('密钥轮换.md', { exact: true }).waitFor()
      const tabs = page.locator('.kb-tabs button')
      await tabs.first().press('ArrowRight')
      assert.equal(await tabs.nth(1).evaluate((n) => n === document.activeElement), true)
      await page.keyboard.press('Enter')
      await search.waitFor({ state: 'detached' })
      await tabs.first().click()
      assert.equal(await search.inputValue(), '密钥轮换')
      await page.locator('.kb-breadcrumb').getByText('密钥轮换.md', { exact: true }).waitFor()
      await page.getByTitle('展开阅读', { exact: true }).click()
      await page.locator('dialog .kb-breadcrumb svg').first().waitFor()
      await page.keyboard.press('Escape')
    }
  }
  await page.keyboard.press('Control+b')
  await page.locator('.compactNav').waitFor()
  await testHeader('收起侧栏', 1220)
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox', { name: '搜索项目' }).fill('项目 Agent')
  await page.getByRole('option').filter({ hasText: '打开项目 Agent' }).click()
  await root.locator('h1').filter({ hasText: '项目 Agent' }).waitFor()
  await testHeader('搜索跳转', 1220)
  await page.keyboard.press('Control+,')
  const choices = page.locator('.themeChoices button')
  await choices.first().press('End')
  await page.locator('.themeChoices button:last-child:focus').waitFor()
  await page.getByRole('button', { name: '浅色', exact: true }).click()
  await page.locator('html[data-theme=light]').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.agentRow .agentState').first().click()
  await page.getByRole('dialog').locator('.dialogIcon').waitFor()
  await snap('light-agent')
  await page.keyboard.press('Escape')
  await page.locator('.agentRow .profileBtn:focus').waitFor()
  for (const name of ['收件箱', '项目知识', '项目总览', '协作动态', '项目设置', '项目 Agent']) {
    await module(name)
    await testHeader('浅色 · ' + name, 1220)
  }
  assert.deepEqual(errors, [])
})
