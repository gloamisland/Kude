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
  await page.locator('.info').waitFor()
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
  // Select a shared document in the composer. The reference must keep its
  // revision even if a teammate edits it while the message is still a draft.
  const snapshot = await g.action('state')
  const path = '规则/密钥轮换'
  const save = (base, content) =>
    g.action('library', {
      op: 'save',
      projectId: snapshot.project.id,
      expectedTeam: false,
      path,
      base,
      content,
    })
  await save(0, '创建新密钥后记录 key_id。')
  await button('引用项目资料').click()
  await page.getByPlaceholder('搜索资料库').fill(path)
  const matching = page.locator('.targets').getByText(path, { exact: true })
  await matching.click()
  const reference = '`资料 v1：' + path + '`'
  assert.equal(await compose.inputValue(), reference + ' ')
  assert.equal(
    await compose.evaluate((el) => el === document.activeElement && el.selectionStart === el.value.length),
    true,
  )
  await save(1, '创建新密钥后记录 key_id 和有效期。')
  assert.equal((await compose.inputValue()).trim(), reference)
  await check()
  await snap('version-review')
  await compose.fill(reference + ' 确认切换后，旧密钥何时停用？')
  await compose.press('Enter')
  await page.locator('.feed .linkedRef').filter({ hasText: 'v1' }).first().click()
  await page.locator('.docPeek').getByText('创建新密钥后记录 key_id。').waitFor()
  await button('看改动').click()
  await page
    .locator('.changeSummary .added')
    .getByText(/有效期/)
    .waitFor()
  await snap('workspace-file')
  await button('返回讨论').click()
  await button('写笔记').click()
  assert.equal(await compose.inputValue(), '')
  await button('查看成员与会话').click()
  assert.equal(await page.locator('button.roster').count(), 3)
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
  await page.locator('.info .inspectScroll').waitFor()
  await button('应用设置').click()
  await button('浅色').click()
  await waitTheme('light')
  await page.keyboard.press('Escape')
  await page.locator('.info').waitFor()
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
    ['待办与跟进', 'dark-inbox'],
    ['资料库', 'dark-knowledge'],
    ['项目设置', 'dark-settings'],
  ]) {
    await page
      .locator('.nav')
      .getByTitle(title === '待办与跟进' ? '工作台' : title, { exact: true })
      .first()
      .click()
    if (title === '待办与跟进') await page.locator('.hubBar').getByTitle(title).click()
    if (name === 'dark-knowledge') {
      await page.locator('.docList').getByText('密钥轮换', { exact: true }).click()
      await page
        .locator('.docSheet')
        .getByText(/创建新密钥后记录/)
        .waitFor()
    }
    await check()
    await snap(name)
  }
  await button('后退 (Alt+←)').click()
  await page.locator('.docSheet').first().waitFor()
  await page.keyboard.press('Alt+ArrowRight')
  await page.getByRole('heading', { name: '项目设置' }).waitFor()
  await page.locator('.nav .spaceEntry').first().locator('.roomLink').click()
  await page.keyboard.press('Control+k')
  const search = page.getByRole('combobox', { name: '搜索项目' })
  await search.waitFor()
  assert.equal(await page.getByRole('option', { name: '新建空间' }).count(), 0)
  await search.fill('新建空间')
  await page.getByText('没有找到匹配的内容').waitFor()
  await search.press('Enter')
  assert.ok(await search.isVisible())
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+Shift+p')
  const operations = page.getByRole('combobox', {name: '快捷操作'})
  await operations.fill('新建空间')
  await operations.press('ArrowDown')
  await operations.press('ArrowUp')
  await page.getByRole('option', { name: '新建空间', exact: true, selected: true }).waitFor()
  await operations.press('Enter')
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
  await page
    .locator('.docSheet')
    .getByText(/有效期/)
    .waitFor()
  assert.match(await page.locator('.docSheet').innerText(), /密钥轮换/)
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
  await page.locator('.hubBar [aria-current=page][title="项目总览"]').waitFor()
  await page.getByTitle('API 密钥轮换', { exact: true }).click()
  await button('写笔记').click()
  await compose.fill('演示项目的草稿')
  await page.locator('.projectSwitch').click()
  await button('新建项目').click()
  await page.getByLabel('项目名称', { exact: true }).fill('一个新项目')
  await page.getByPlaceholder('项目成员将看到这个名字').fill('阿夏')
  await page.getByRole('radio', { name: '接入本机会话' }).check()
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
  for (const label of ['工作台', '项目 Agent', '资料库', '项目设置']) {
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
  await page.locator('.projectHome .homeRoom').filter({ has: page.locator('strong', { hasText: /^综合讨论$/ }) }).click()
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
  await modal.getByText('没有找到匹配的内容').waitFor()
  assert.equal(await page.getByRole('option', { name: /Agent 插件/ }).count(), 0)
  await button('文件').click()
  await modal.getByRole('button', { name: '新建文档', exact: true }).click()
  assert.equal(await modal.getByLabel('文档标题').inputValue(), 'Codex')
  await page.keyboard.press('Escape')
  await page.locator('.firstRun').getByText('打开资料库').click()
  await page.getByRole('button', { name: '新建文档', exact: true }).waitFor()
  await page.keyboard.press('Alt+ArrowLeft')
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
  await page.locator('.projectHome .homeRoom').filter({ has: page.locator('strong', { hasText: /^综合讨论$/ }) }).click()
  await composer.waitFor()
  if (!(await page.locator('.info').isVisible())) await page.getByTitle('展开空间详情').click()
  assert.equal(await page.locator('.contextHelp').count(), 0)
  await page.locator('.sessionActivity').filter({ hasText: '界面开发' }).click()
  await modal.getByRole('button', { name: '查阅与联系', pressed: true }).waitFor()
  await modal.getByText('向 我的服务开发 提问').first().waitFor()
  await snap('activity')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+Shift+p')
  await page.getByRole('combobox', { name: '快捷操作' }).fill('互通')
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
  await modal.getByRole('button', { name: '打开资料库' }).waitFor()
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
  await button('私聊').click()
  await composer.press('Enter')
  await page.getByPlaceholder('搜索成员、会话或职责').fill('界面开发')
  await page.keyboard.press('Enter')
  await composer.fill('仅界面开发可见的草稿')
  await button('回到讨论').click()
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
  const pickRecipient = page.getByRole('group', { name: '选择私聊对象或空间' })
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
  await button('私聊').click()
  await composer.press('Enter')
  await targetA.click()
  assert.equal(await composer.inputValue(), '仅界面开发可见的草稿')
  await button('新建空间').click()
  await page.getByLabel('空间名称', { exact: true }).fill('回归测试')
  await button('创建空间').click()
  await page.locator('.firstRun').waitFor()
  assert.equal(await button('从项目添加').count(), 0)
  await snap('add-from-project')
  await button('写笔记').click()
  await composer.fill('仅本机的草稿')
  const regressionRoom = (await g.action('state')).spaces.find((s) => s.name === '回归测试')
  await assert.rejects(
    g.action('setAgent', { projectId, id: stateA.self, spaceIds: [regressionRoom.id] }),
    /不能把原会话移到另一个空间/,
  )
  await page.locator('.firstRun .manualEntry summary').click()
  await page.locator('.firstRun').getByText('手动配置 MCP').click()
  const verify = await add('界面回归', '验证桌面交互', 'Codex')
  await modal.getByRole('button', { name: '完成', exact: true }).click()
  await page.locator('.firstRun .firstRoster').getByText('我的界面回归', { exact: true }).waitFor()
  await button('查看谁能看到').waitFor()
  assert.ok(await button('发送消息').isDisabled())
  await composer.press('Enter')
  assert.equal(await composer.inputValue(), '仅本机的草稿')
  await button('查看谁能看到').click()
  await modal.getByText('将分享给 · 1').waitFor()
  await modal.getByText('界面回归', { exact: true }).waitFor()
  await modal.getByLabel('筛选参与者').fill('不存在的会话')
  await modal.getByText('没有匹配的成员或会话。').waitFor()
  assert.equal(await button('改为消息草稿').count(), 0)
  await button('查看完整名单').click()
  await snap('audience-change')
  await button('改为消息草稿').click()
  assert.ok(await button('发送消息').isEnabled())
  assert.equal(await composer.inputValue(), '仅本机的草稿')
  await button('查看消息范围').click()
  await modal.getByText('0 位成员 · 1 个会话').waitFor()
  await button('返回草稿').click()
  await composer.clear()
  await snap('reuse')
  assert.deepEqual(
    (await a('project_context')).spaces.map((s) => s.id),
    [args.spaceId],
  )
  assert.deepEqual(
    (await verify('project_context')).spaces.map((s) => s.id),
    [regressionRoom.id],
  )
  assert.equal((await b('project_context')).spaces.length, 1)
  assert.equal(await composer.inputValue(), '')
  if (!(await page.locator('.firstRun .manualEntry').evaluate((el) => el.open)))
    await page.locator('.firstRun .manualEntry summary').click()
  await button('手动配置 MCP').first().click()
  await modal.getByLabel('回归测试').waitFor()
  assert.ok(await modal.getByLabel('回归测试').isChecked())
  assert.ok(!(await modal.getByLabel('综合讨论').isChecked()))
  await page.keyboard.press('Escape')
  await page.locator('.roomLink').filter({ hasText: '综合讨论' }).click()
  await page.locator('.dest.direct').waitFor()
  assert.equal(await composer.inputValue(), '仅界面开发可见的草稿')
  assert.equal(await button('私聊').getAttribute('aria-pressed'), 'true')
  await page.setViewportSize({ width: 368, height: 740 })
  await button('查看成员与会话').click()
  await button('私聊 我的服务开发').click()
  await page.locator('.info').waitFor({ state: 'detached' })
  await page.locator('#compose:focus').waitFor()
  assert.equal(await composer.inputValue(), '')
  await composer.fill('另一份草稿')
  await button('查看成员与会话').click()
  await button('私聊 我的界面开发').click()
  await page.locator('#compose:focus').waitFor()
  assert.equal(await composer.inputValue(), '仅界面开发可见的草稿')
  await page.setViewportSize({ width: 1310, height: 810 })
  await page.locator('.projectSwitch').click()
  await button('新建项目').click()
  await page.getByLabel('项目名称', { exact: true }).fill('开发者平台')
  await page.getByRole('radio', { name: '接入本机会话' }).check()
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
  assert.doesNotMatch(await menu.innerText(), /快捷操作|邀请成员|关联已有设备|返回欢迎页/)
  await page.locator('.projectSwitch').click()
  await page.locator('.profileRow').click()
  await button('返回欢迎页').click()
  await page.locator('.resumeProjects').getByText('开发者平台', { exact: true }).click()
  await page.locator('.firstRun').waitFor()
  assert.equal(await composer.inputValue(), '我的开发者平台草稿')
  await page.locator('.projectSwitch').click()
  await page.locator('.projectMenu').getByText('桌面客户端', { exact: true }).click()
  await page.locator('.dest.direct').waitFor()
  assert.equal(await composer.inputValue(), '仅界面开发可见的草稿')
  await page.keyboard.press('Alt+i')
  await page.locator('.hubBar [aria-current=page][title="待办与跟进"]').waitFor()
  await page.keyboard.press('Alt+ArrowLeft')
  await page.locator('.dest.direct').waitFor()
  assert.equal(await composer.inputValue(), '仅界面开发可见的草稿')
  await g.action('setAgent', { projectId, id: stateB.self, name: '界面开发' })
  await page
    .locator('.recipientIdentity')
    .getByText('我的界面开发（' + stateA.self.slice(-8) + '）')
    .waitFor()
  const directHeader = page.locator('[data-message="' + ask.id + '"] .msgMeta')
  for (const state of [stateA, stateB])
    await directHeader.getByText('界面开发（' + state.self.slice(-8) + '）', { exact: true }).waitFor()
  assert.doesNotMatch(await directHeader.innerText(), /Codex|Claude Code/)
  assert.deepEqual(await directHeader.locator('.messageOwner bdi').allTextContents(), ['我', '我'])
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
  await directHeader.getByText('界面开发（' + stateA.self.slice(-8) + '）', { exact: true }).waitFor()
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
  await page.locator('[data-message]').filter({ hasText: body }).getByTitle('查看投递详情').waitFor()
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
  await page.locator('.hubBar [aria-current=page][title="待办与跟进"]').waitFor()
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
  await button(admin, '连接团队服务').click()
  await admin.getByRole('dialog', { name: '连接团队服务' }).waitFor()
  assert.ok(!actions.includes('hostProject') && !actions.includes('invite'))
  await admin.keyboard.press('Escape')
  await admin.keyboard.press('Control+Shift+p')
  const search = admin.getByRole('combobox', { name: '快捷操作' })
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
  await form.getByRole('radio', { name: '接入本机会话' }).check()
  await joinButton.click()
  await form.waitFor({ state: 'detached' })
  await dismissDiscovery(guest)
  assert.equal(actions.filter((a) => a === 'projectResult').length, 1)
  assert.equal(actions.filter((a) => a === 'joinProject').length, 2)
  const joined = await member.action('state')
  assert.equal(joined.project.id, team.id)
  assert.equal(joined.project.owner, '测试')
  await guest.setViewportSize({ width: 1100, height: 740 })
  await guest.locator('.nav').getByTitle('项目设置', { exact: true }).first().click()
  await button(guest, '邀请成员').click()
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
  const profile = guest.locator('.profileBtn[title*="验收端"][title$="详情"]')
  await profile.click()
  const audience = guest.getByRole('group', { name: '会话资料可见范围' })
  await audience.getByText('当前范围内只有你。').waitFor()
  assert.ok(!(await host.action('state')).agents.some((a) => a.id === limited.id))
  const publicRoom = joined.spaces.find((s) => !s.memberIds)
  await assert.rejects(
    create('setAgent', { id: limited.id, spaceIds: [publicRoom.id] }),
    /不能把原会话移到另一个空间/,
  )
  await guest.keyboard.press('Escape')
  await button(guest, '接入 Agent').click()
  await button(guest, '手动配置 MCP').click()
  const form2 = guest.getByRole('dialog')
  await form2.getByPlaceholder('例如，邀请页面').fill('公开验收端')
  await form2.getByPlaceholder('例如，处理加入团队时的页面提示').fill('核对邀请状态')
  const include = guest.getByRole('radio', { name: publicRoom.name, exact: true })
  await include.check()
  await audience.getByText(/全项目可见/).waitFor()
  await audience.locator('summary').click()
  await audience.getByText(/开发 · /).waitFor()
  await guest.setViewportSize({ width: 340, height: 740 })
  assert.ok(await audience.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await audience.screenshot({ path: 'artifacts/roster-visibility.png' })
  await guest.getByRole('radio', { name: '内部验收', exact: true }).check()
  await audience.getByText('当前范围内只有你。').waitFor()
  await include.check()
  await button(guest, '生成 MCP 配置').click()
  await audience.waitFor({ state: 'detached' })
  await guest.keyboard.press('Escape')
  await admin.setViewportSize({ width: 1100, height: 740 })
  await admin.locator('.nav').getByTitle('项目 Agent', { exact: true }).first().click()
  await admin.locator('.profileBtn[title*="验收端"][title$="详情"]').waitFor()
  const visible = (await host.action('state')).agents
  assert.ok(!visible.some((a) => a.id === limited.id))
  const peer = visible.find((a) => a.name === '公开验收端')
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
  await revoke.getByText(/可见会话 · 公开验收端/).waitFor()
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

import { createProject, createInvite, teamLibrary } from '../relay/client.mjs'
test('从文件搜索新建共享文档，队友同时写入时保留草稿并显示差异', async (t) => {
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
    projectId: 'workspace-library-overlap',
    spaces: [{ id: 'all', name: 'General' }],
  })
  await g.action('joinProject', { url: relay.url, owner: 'B', invite: await createInvite(admin) })
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  await teamUI(page, g)
  const path = '产品/退款'
  await page.locator('.nav .projectSwitch').waitFor()
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox', { name: '搜索项目' }).fill(path)
  await page.getByRole('dialog').getByRole('button', { name: '文件', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: '新建文档', exact: true }).click()
  const modal = page.getByRole('dialog', { name: '新建文档' })
  assert.equal(await modal.getByLabel('文档标题').inputValue(), path)
  const body = modal.getByLabel('文档正文')
  const own = '原路退回，到账时间以银行为准。'
  await body.fill(own)
  const other = '每笔退款都要记录流水号。'
  await teamLibrary(admin, { op: 'save', path, base: 0, content: other })
  await modal.getByRole('button', { name: '保存并共享' }).click()
  await modal.locator('.docConflict').waitFor()
  assert.equal(await body.inputValue(), own)
  assert.equal((await teamLibrary(admin, { op: 'read', path })).content, other)
  await page.setViewportSize({ width: 340, height: 690 })
  assert.ok(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await modal.getByRole('button', { name: '换个标题另存' }).click()
  await modal.getByLabel('文档标题').fill('产品/到账时间')
  await modal.getByRole('button', { name: '保存并共享' }).click()
  await modal.waitFor({ state: 'hidden' })
  assert.equal((await teamLibrary(admin, { op: 'read', path: '产品/到账时间' })).content, own)
  assert.equal((await teamLibrary(admin, { op: 'read', path })).content, other)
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
  const state = await g.action('state')
  await g.action('library', {
    projectId: state.project.id,
    op: 'save',
    expectedTeam: false,
    base: 0,
    path: '密钥轮换',
    content: '测试文档的正文',
  })
  const module = async (name) => {
    await full()
    const inWorkspace = ['待办与跟进', '项目总览', '协作动态'].includes(name)
    await page
      .locator('.nav')
      .getByTitle(inWorkspace ? '工作台' : name, { exact: true })
      .first()
      .click()
    if (inWorkspace) {
      await page.locator('.hubBar').getByTitle(name, { exact: true }).click()
      await page
        .locator('.hubBar [aria-current=page]')
        .filter({ hasText: name === '项目总览' ? '总览' : name === '待办与跟进' ? '待办' : '动态' })
        .waitFor()
    } else await page.locator('.pageHeader h1').filter({ hasText: name }).waitFor()
  }
  const testHeader = async (name, width) => {
    const result = await page.evaluate(() => {
      const hub = document.querySelector('.workspaceHeader')
      const header = hub || document.querySelector('.pageHeader')
      const current = document.querySelector('.nav [aria-current=page]')
      const title = hub ? hub.querySelector('[aria-current=page]') : header.querySelector('h1')
      const icon = title.querySelector('svg')
      const clipped = [
        ...document.querySelectorAll(
          'main,.topbar,.pageTabs,.agentBar,.agentFilters,.agentTools,.kb-doc-head,.inboxPreviewHeader,.activityControls,.agentModes,.modalHead,.infoHead,.infoHead .tabs',
        ),
      ]
        .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
        .map((el) => [el.className, el.scrollWidth - el.clientWidth])
      const box = icon?.getBoundingClientRect()
      const match = hub
        ? current?.title === '工作台' && !!title.getAttribute('aria-label')
        : !!icon &&
          (current
            ? icon.innerHTML === current.querySelector('svg')?.innerHTML
            : header.dataset.page === 'settings')
      const visible =
        (hub || (box?.width === 16 && box?.height === 16)) &&
        title.clientWidth > (hub ? 24 : 48) &&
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
  const root = page.locator('.workspaceHeader, .pageHeader:not([data-page="inbox"])').first()
  for (const [name, key] of [
    ['待办与跟进', 'inbox'],
    ['项目 Agent', 'agents'],
    ['资料库', 'library'],
    ['项目设置', 'settings'],
    ['协作动态', 'activity'],
    ['项目总览', 'overview'],
  ]) {
    await module(name)
    if (key === 'library') await page.locator('.docControls svg').first().waitFor()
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
      await page.locator('[aria-label="搜索当前待办与跟进"]:focus').waitFor()
      await full()
    }
    if (key === 'library') {
      const search = page.getByLabel('搜索标题和正文', { exact: true })
      await search.fill('密钥轮换')
      await page.locator('.docList').getByText('密钥轮换', { exact: true }).click()
      await page
        .locator('.docSheet')
        .getByText(/测试文档的正文/)
        .waitFor()
      assert.equal(await search.inputValue(), '密钥轮换')
      await search.clear()
      const sort = page.getByRole('group', { name: '浏览方式' })
      await sort.getByRole('button', { name: '最近更新' }).click()
      assert.equal(await sort.getByRole('button', { name: '最近更新' }).getAttribute('aria-pressed'), 'true')
      await sort.getByRole('button', { name: '目录' }).click()
      await search.fill('密钥轮换')
      await page.locator('.docList').getByText('密钥轮换', { exact: true }).waitFor()
      await page.setViewportSize({ width: 390, height: 740 })
      await page.locator('.docList').getByText('密钥轮换', { exact: true }).click()
      await page.locator('.docSheet').waitFor()
      await page.keyboard.press('Control+f')
      await page.locator('.docIndex input:focus').waitFor()
    }
  }
  await page.keyboard.press('Control+b')
  await page.locator('.compactNav').waitFor()
  await testHeader('收起侧栏', 1220)
  await page.keyboard.press('Control+Shift+p')
  await page.getByRole('combobox', { name: '快捷操作' }).fill('项目 Agent')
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
  for (const name of ['待办与跟进', '资料库', '项目总览', '协作动态', '项目设置', '项目 Agent']) {
    await module(name)
    await testHeader('浅色 · ' + name, 1220)
  }
  assert.deepEqual(errors, [])
})

test('项目身份 · 备注只改本机，管理员可在窄屏撤销和更换邀请', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kude-identity-ui-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const host = await openGateway({ dir, demo: false })
  let browser
  t.after(async () => {
    await browser?.close()
    await host.close()
    await relay.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const p = await host.action('createProject', { name: '项目', owner: '周' })
  const { invite } = await host.action('hostProject', { projectId: p.id, url: relay.url })
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage({ reducedMotion: 'reduce' })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(8000)
  await teamUI(page, host)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.locator('.profileRow').click()
  const name = (await host.action('state')).relay.memberId
  const dialog = page.getByRole('dialog')
  await dialog.getByText('…' + name.slice(-8)).waitFor()
  await button('添加备注').click()
  await dialog.getByLabel('本机备注', { exact: true }).fill('测试电脑')
  await button('保存备注').click()
  await dialog.getByText('测试电脑', { exact: true }).waitFor()
  assert.equal((await host.action('state')).relay.memberId, name)
  await page.keyboard.press('Escape')
  await page.locator('.nav').getByTitle('项目设置', { exact: true }).first().click()
  await button('邀请记录').click()
  await page.setViewportSize({ width: 360, height: 740 })
  await dialog.getByText('尾号 ' + invite.slice(-4)).waitFor()
  assert(!(await dialog.innerText()).includes(invite))
  await button('撤销并换新').click()
  await button('确认换新').click()
  await dialog.getByText(/新邀请码已生成/).waitFor()
  const second = (await host.action('state')).relay.invite
  assert.ok(second && second !== invite)
  await dialog.getByRole('button', { name: '邀请记录' }).click()
  await dialog.getByText('尾号 ' + second.slice(-4)).waitFor()
  await button('撤销').click()
  await button('确认撤销').click()
  await dialog.getByText('已撤销', { exact: true }).nth(1).waitFor()
  assert.equal(await button('撤销').count(), 0)
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  assert.ok(!(await host.action('state')).relay.invite)
  assert.deepEqual(errors, [])
})

test('Kude Relay · 独立只读运维页启动、刷新和锁定，不保存密钥', async (t) => {
  const opsKey = 'local-test-'.repeat(4)
  const relay = await createRelay({ port: 0, dbPath: ':memory:', opsKey, opsPort: 0 })
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.WORKSPACE_BROWSER || 'msedge',
  })
  t.after(async () => {
    await browser.close()
    await relay.close()
  })
  const dir = await mkdtemp(join(tmpdir(), 'kude-ops-ui-'))
  const a = await openGateway({ dir: join(dir, 'a'), demo: false })
  const b = await openGateway({ dir: join(dir, 'b'), demo: false })
  t.after(async () => {
    await b.close()
    await a.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const project = await a.action('createProject', { name: '隐私测试项目', owner: '隐私成员一' })
  const { invite } = await a.action('hostProject', { projectId: project.id, url: relay.url })
  await b.action('joinProject', { owner: '隐私成员二', url: relay.url, invite })
  await a.action('invite', { projectId: project.id })
  const page = await browser.newPage({ viewport: { width: 920, height: 740 } })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(relay.opsUrl)
  const login = async (v) => {
    await page.getByLabel('运维密钥').fill(v)
    await page.getByRole('button', { name: '查看状态' }).click()
  }
  await login('wrong')
  await page.getByText(/运维密钥无效/).waitFor()
  await login(opsKey)
  await page.getByText('名册可读').waitFor()
  assert.equal(await page.locator('.strip small').first().innerText(), '在线网关')
  assert.equal(await page.locator('#online').textContent(), '2')
  assert.equal(await page.locator('#members').textContent(), '2')
  assert.equal(await page.locator('#projects').textContent(), '1')
  assert.ok(!(await page.locator('body').innerText()).includes('隐私'))
  await page.getByRole('button', { name: '刷新' }).click()
  await page.waitForFunction(() => !document.getElementById('refresh').disabled)
  await page.screenshot({ path: 'artifacts/kude-relay-ops.png', fullPage: true })
  await page.setViewportSize({ width: 320, height: 740 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.getByRole('button', { name: '锁定' }).click()
  assert.equal(await page.getByLabel('运维密钥').inputValue(), '')
  assert.equal(await page.locator('#panel').isVisible(), false)
  assert.equal(await page.evaluate(() => sessionStorage.length + localStorage.length), 0)
  assert.deepEqual(errors, [])
})

test('项目身份 · 同名成员独立、添加设备、任命与撤销、移交和密钥恢复', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kude-devices-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  let browser, a, b, extra, replacement, rescued
  t.after(async () => {
    await browser?.close()
    await a?.close()
    await b?.close()
    await extra?.close()
    await replacement?.close()
    await rescued?.close()
    await relay.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const native = process.env.KUDE_IDENTITY_FIXTURE === 'stdin'
  const urls = native ? JSON.parse((await import('node:fs')).readFileSync(0, 'utf8')) : []
  async function profile(name) {
    if (!native) return openGateway({ dir: join(dir, name), demo: false })
    const url = urls.shift()
    const { origin, hash } = new URL(url)
    assert.ok(origin.startsWith('http://127.0.0.1:'))
    return {
      url,
      origin,
      close: async () => {},
      async action(action, data = {}) {
        const response = await fetch(origin + '/api', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + hash.slice(9) },
          body: JSON.stringify({ action, data }),
        })
        const result = await response.json()
        if (!response.ok) throw Error(result.error)
        return result
      },
    }
  }
  a = await profile('one')
  b = await profile('two')
  const p = await a.action('createProject', { name: '移动端工作组', owner: '周然' })
  const { invite } = await a.action('hostProject', { projectId: p.id, url: relay.url })
  await b.action('joinProject', { url: relay.url, owner: '周然', invite })
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const errors = []
  const open = async (gateway) => {
    const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 360, height: 700 } })
    page.setDefaultTimeout(8000)
    page.on('pageerror', (e) => errors.push(e.message))
    await teamUI(page, gateway)
    await page.getByRole('button', { name: '导航', exact: true }).click()
    await page.locator('.profileRow').click()
    await page.getByRole('button', { name: /我的设备/ }).click()
    return page
  }
  const one = await open(a),
    two = await open(b)
  if (native && process.env.KUDE_TEST_REQUEST_DIR) {
    const path = '交付/预览范围.md'
    await a.action('library', {
      projectId: p.id,
      op: 'save',
      path,
      base: 0,
      content: '本次预览只开放给项目成员。',
      expectedTeam: true,
    })
    const main = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1240, height: 800 } })
    main.setDefaultTimeout(10000)
    main.on('pageerror', (e) => errors.push(e.message))
    await teamUI(main, a)
    await main.locator('.nav').getByTitle('资料库', { exact: true }).click()
    await main.getByText('本次预览只开放给项目成员。').first().waitFor()
    await main.getByRole('button', { name: '查阅权限', exact: true }).click()
    const panel = main.getByRole('dialog')
    await panel.getByRole('switch', { name: 'Codex' }).waitFor()
    assert.equal(await panel.getByRole('switch').count(), 3)
    const grant = panel.getByRole('switch', { name: 'Codex' })
    await grant.focus()
    await grant.press('Space')
    await panel.getByRole('switch', { name: 'Codex', checked: true }).waitFor()
    assert.ok(await grant.evaluate((el) => el === document.activeElement))
    await panel.locator('.readerExample').filter({ hasText: path }).waitFor()
    await main.screenshot({ path: 'artifacts/flow-readers.png' })
    await main.setViewportSize({ width: 380, height: 760 })
    assert.ok(await panel.locator('.modalBody').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    await main.setViewportSize({ width: 1240, height: 800 })
    await grant.click()
    await panel.getByRole('switch', { name: 'Codex', checked: false }).waitFor()
    assert.equal(await panel.locator('.readerExample').count(), 0)
    await main.keyboard.press('Escape')
    const { requestMaterial } = await import('../sdk/host.mjs')
    const ask = (args) => requestMaterial('codex', 'unpaired', args, process.env.KUDE_TEST_REQUEST_DIR, 0)
    const ticket = await ask({ query: '周然', question: '预览是否开放？' })
    await main.locator('.reviewOffers').click()
    await panel.getByText('预览是否开放？').waitFor()
    const room = panel.locator('.askTargets select').nth(1)
    if (!(await room.inputValue())) await room.selectOption({ index: 1 })
    await panel.locator('.askTargets select').last().selectOption({ index: 1 })
    await main.screenshot({ path: 'artifacts/flow-question.png' })
    await panel.getByRole('button', { name: '以我的名义发送一次' }).click()
    await panel.waitFor({ state: 'hidden' })
    const pending = await ask({ requestId: ticket.requestId })
    assert.match(pending.hint, /已发送/)
    await main.close()
  }
  extra = await profile('third')
  replacement = await profile('new')

  const click = (page, name) => page.getByRole('button', { name, exact: true }).click()
  const connect = async (gateway, text, reset = false) => {
    const page = await browser.newPage({ viewport: { width: 360, height: 720 }, reducedMotion: 'reduce' })
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(8000)
    await teamUI(page, gateway)
    await click(page, '关联已有设备')
    await page.getByPlaceholder('粘贴完整信息').fill(text)
    await page.getByPlaceholder('例如，办公笔记本').fill('笔记本')
    if (reset) {
      assert.ok(await page.getByRole('button', { name: '恢复身份' }).isDisabled())
      await page.getByRole('checkbox').check()
    }
    await click(page, reset ? '恢复身份' : '关联此设备')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    return page
  }
  if (native) await one.getByRole('dialog').screenshot({ path: 'artifacts/identity-devices.png' })
  await one.getByRole('button', { name: /添加设备/ }).click()
  await click(one, '生成配对码')
  const packet = await one.locator('.idPacket').innerText()
  assert.equal(packet.split('\n').length, 4)
  assert.ok(await one.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  assert.ok(!JSON.stringify(await a.action('state')).includes(packet.split('\n').at(-1)))
  await connect(extra, packet)
  await one.getByText(/设备已关联/).waitFor()
  await click(one, '返回设备列表')
  await one.getByText('笔记本', { exact: true }).waitFor()
  await one.getByRole('button', { name: /身份恢复/ }).click()
  await click(one, '生成恢复密钥')
  const recovery = await one.locator('.idPacket').innerText()
  await one.keyboard.press('Escape')
  await one.setViewportSize({ width: 1200, height: 760 })
  await one.locator('.nav').getByTitle('项目设置', { exact: true }).first().click()
  await one.locator('.prefMembers summary').filter({ hasText: '2 人 · 3 台设备' }).click()
  await one.locator('.prefMember').filter({ hasText: '笔记本' }).waitFor()
  if (native) await one.locator('.prefMembers').screenshot({ path: 'artifacts/identity-people.png' })
  assert.equal(await one.locator('.prefMember').count(), 2)
  const protection = one.locator('.deviceSecurity')
  await protection.locator('summary').click()
  await protection.getByRole('switch').click()
  const [policyResponse] = await Promise.all([
    one.waitForResponse(
      (r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'deviceTrust',
    ),
    click(protection, '确认开启'),
  ])
  assert.ok(policyResponse.ok(), await policyResponse.text())
  await protection.getByText('2 台设备暂停收发').waitFor()
  const peerState = await b.action('state', { projectId: p.id })
  const account = peerState.relay.members.find((m) => m.id === peerState.relay.memberId)
  const device = protection.locator('.trustRow').filter({ hasText: account.id.slice(-8) })
  await click(device, '核对指纹')
  await device.getByRole('textbox').fill('0'.repeat(64))
  assert.ok(await device.getByRole('button', { name: '确认一致' }).isDisabled())
  await device.getByRole('textbox').fill(account.fingerprint)
  await click(device, '确认一致')
  await device.getByText(/已核对/).waitFor()
  await protection.getByText('1 台设备暂停收发').waitFor()
  if (native) {
    await one.locator('.toast').first().waitFor({ state: 'hidden' })
    await protection.evaluate((el) => el.scrollIntoView({ block: 'center' }))
    await one.screenshot({ path: 'artifacts/identity-settings-full.png', animations: 'disabled' })
    await protection.screenshot({ path: 'artifacts/identity-protection.png' })
  }
  await one.setViewportSize({ width: 360, height: 700 })
  assert.ok(await protection.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  if (native) {
    await protection.evaluate((el) => el.scrollIntoView({ block: 'center' }))
    await one.screenshot({ path: 'artifacts/identity-settings-phone.png', animations: 'disabled' })
  }
  await one.setViewportSize({ width: 1200, height: 760 })
  // Same group post, two independently protected devices. One is verified,
  // the laptop remains queued until its owner confirms its fingerprint.
  const body = '设备核对后再投递给笔记本'
  await one.locator('.roomLink').filter({ hasText: '综合讨论' }).click()
  const draft = one.locator('#compose')
  await draft.fill(body)
  const held = one.locator('.deliveryHold')
  await held.getByText(/其他人仍能看到消息/).waitFor()
  if (native) await one.screenshot({ path: 'artifacts/identity-before-send.png', animations: 'disabled' })
  await click(held, '核对设备指纹')
  const preflight = one.getByRole('dialog', { name: '核对设备指纹' })
  await preflight.getByText(/笔记本/).waitFor()
  await click(preflight, '返回编辑')
  assert.equal(await draft.inputValue(), body)
  const [post] = await Promise.all([
    one.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'send'),
    click(one, '发送消息'),
  ])
  const sent = await post.json()
  assert.ok(sent.id, JSON.stringify(sent))
  const details = () => a.action('deliveryDetails', { projectId: p.id, id: sent.id })
  const laptop = await extra.action('state', { projectId: p.id })
  const print = laptop.relay.members.find((m) => m.id === laptop.relay.memberId).fingerprint
  await one.locator('.nav').getByTitle('工作台', { exact: true }).click()
  await one.locator('.hubBar').getByTitle('待办与跟进', { exact: true }).click()
  await one.locator('.inboxTabs button').filter({ hasText: '投递队列' }).click()
  await one.locator('.inboxRows button.task').filter({ hasText: body }).click()
  await one
    .locator('.inboxPreview')
    .getByRole('button', { name: /投递详情/ })
    .first()
    .click()
  const receipt = one.getByRole('dialog', { name: '投递详情', exact: true })
  await receipt.getByRole('button', { name: '核对设备指纹' }).waitFor()
  // The blocked recipient is known locally, before the verified device's
  // receipt can travel back over the relay. Wait for that receipt only.
  let partial = await details()
  for (let i = 0; i < 80 && partial.summary.queued === 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 60))
    partial = await details()
  }
  assert.equal(partial.summary.delivered + partial.summary.read, 1)
  assert.equal(partial.summary.queued, 1)
  assert.equal(partial.recipients.find((r) => r.state === 'queued').verifyDevice, laptop.relay.memberId)
  await click(receipt, '核对设备指纹')
  const confirm = one.getByRole('dialog', { name: '核对设备指纹' })
  await confirm.waitFor()
  await one.keyboard.press('Escape')
  await receipt.waitFor()
  await click(receipt, '核对设备指纹')
  await confirm.waitFor()
  const bounds = await confirm.boundingBox()
  assert.ok(Math.abs(bounds.x + bounds.width / 2 - one.viewportSize().width / 2) < 2)
  const localPrint = await confirm.locator('.idSummary code').innerText()
  const field = confirm.getByRole('textbox')
  for (const [wrong, reason] of [
    [localPrint, '这是本机指纹'],
    [account.fingerprint, '另一台设备的指纹'],
    [print.slice(0, 16), '指纹不完整'],
  ]) {
    await field.fill(wrong)
    await confirm.getByText(reason).waitFor()
    assert.ok(await confirm.getByRole('button', { name: '确认一致' }).isDisabled())
  }
  assert.equal((await details()).summary.queued, 1)
  await field.fill(print.toUpperCase().match(/.{8}/g).join(' '))
  await confirm.getByText(/确认后会自动发送/).waitFor()
  await one.setViewportSize({ width: 360, height: 700 })
  assert.ok(await confirm.locator('.modalBody').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await one.setViewportSize({ width: 1200, height: 760 })
  if (native) await confirm.screenshot({ path: 'artifacts/identity-confirm.png' })
  await click(confirm, '确认一致')
  await receipt.waitFor()
  for (let i = 0; i < 80 && (await details()).summary.queued; i++) await new Promise((r) => setTimeout(r, 60))
  assert.equal((await details()).summary.queued, 0)
  await one.keyboard.press('Escape')
  await one.locator('.nav').getByTitle('项目设置', { exact: true }).first().click()
  await one.locator('.prefMembers:not([open]) summary').click()
  await protection.locator('summary').click()
  await click(device, '查看指纹')
  await click(device, '撤销核对')
  await device.getByText(/待核对/).waitFor()
  await protection.getByRole('switch').click()
  await click(protection, '确认关闭')
  await protection.getByText('端到端加密', { exact: true }).waitFor()
  await protection.locator('summary').click()
  await click(one, '设为管理员')
  await click(one.getByRole('dialog'), '设为管理员')
  await one.getByRole('dialog').waitFor({ state: 'hidden' })
  const peerRow = one.locator('.prefMember').filter({ hasNotText: '笔记本' })
  await click(peerRow, '取消管理员权限')
  await click(one.getByRole('dialog'), '取消管理员权限')
  await peerRow.getByRole('button', { name: '设为管理员' }).waitFor()
  await two.keyboard.press('Escape')
  await two.setViewportSize({ width: 1150, height: 730 })
  await two.locator('.nav').getByTitle('工作台', { exact: true }).click()
  await two.locator('.hubBar').getByTitle('项目总览', { exact: true }).click()
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const offer = async (viaNotice = false) => {
    await button(one, '移交管理权').click()
    const send = button(one, '发起移交')
    assert.ok(await send.isDisabled())
    await one.getByRole('radiogroup', { name: '接任设备' }).getByRole('radio').check()
    await send.click()
    if (viaNotice) await button(two, '查看管理员移交请求').click()
    await button(two, '确认接任管理员').waitFor()
    assert.equal(await button(two, '邀请记录').count(), 0)
  }
  await offer(true)
  await button(one, '撤回移交').click()
  await button(two, '确认接任管理员').waitFor({ state: 'hidden' })
  await offer()
  await two.setViewportSize({ width: 360, height: 700 })
  assert.ok(await two.locator('.transferPanel').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await button(two, '确认接任管理员').click()
  await button(one, '邀请记录').waitFor({ state: 'hidden' })
  await button(two, '邀请记录').click()
  await two.getByRole('dialog', { name: '邀请记录' }).waitFor()
  assert.equal((await b.action('state')).relay.admin, true)
  assert.equal((await a.action('state')).relay.admin, false)
  await assert.rejects(a.action('invite', { projectId: p.id }), /管理员/)
  assert.ok((await b.action('invite', { projectId: p.id })).invite)
  const returned = await connect(replacement, recovery, true)
  const restored = await replacement.action('state')
  assert.equal(restored.project.owner, '周然')
  assert.equal(restored.relay.admin, false)
  await two.keyboard.press('Escape')
  await two.locator('.prefMembers summary').filter({ hasText: '2 人' }).waitFor()
  assert.equal((await a.action('state')).relay.status, 'unauthorized')
  assert.equal((await extra.action('state')).relay.status, 'unauthorized')
  await returned.getByRole('button', { name: '导航', exact: true }).click()
  await returned.locator('.profileRow').click()
  await returned.getByRole('button', { name: /我的设备/ }).click()
  await returned.locator('.idContact summary').click()
  await returned.getByRole('radio').check()
  await click(returned, '确认委托')
  await returned.getByRole('button', { name: '取消委托' }).waitFor()
  if (native) await returned.getByRole('dialog').screenshot({ path: 'artifacts/identity-contact.png' })
  await two.locator('.prefMembers summary').click()
  await click(two, '协助恢复')
  const assist = two.getByRole('dialog')
  assert.ok(await button(assist, '生成一次性恢复信息').isDisabled())
  await assist.getByRole('checkbox').check()
  await click(assist, '生成一次性恢复信息')
  const assisted = await assist.locator('.idPacket').innerText()
  rescued = await profile('recovered')
  await connect(rescued, assisted, true)
  assert.equal((await rescued.action('state')).project.owner, '周然')
  assert.equal((await replacement.action('state')).relay.status, 'unauthorized')
  assert.deepEqual(errors, [])
})
