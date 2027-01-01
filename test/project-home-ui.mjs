import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'
import { isolatedProfile } from './host-fixture.mjs'
import { openGateway } from '../gateway/index.mjs'
import { attach } from '../scripts/mcp-client.mjs'
test('工作台 · 本机收藏、阅读定位、交接摘要审核与暂停原会话', async (t) => {
  const { root, cleanup } = isolatedProfile()
  const receiver = { id: randomUUID(), title: '接手续查', cwd: root, updatedAt: Date.now(), available: true }
  const g = await openGateway({
    dir: join(root, 'project'),
    demo: false,
    sessionRegistry: join(root, 'sessions'),
    nativeAdapters: {
      Codex: { discover: async () => [receiver], deliver: async () => {} },
      'Claude Code': { discover: async () => [] },
      deepseek: { discover: async () => [] },
    },
  })
  const clients = []
  let browser
  t.after(async () => {
    await browser?.close()
    await Promise.all(clients.map((stop) => stop()))
    await g.close()
    cleanup()
  })
  const { id: projectId } = await g.action('createProject', { name: '桌面编辑器', owner: 'Sam' })
  const act = (op, data = {}) => g.action(op, { ...data, projectId })
  const spaceId = (await act('state')).spaces[0].id
  const extra = await act('createSpace', { name: '导出与分享' })
  const add = async (name, s = spaceId) =>
    (
      await act('addAgent', {
        host: 'Other',
        name,
        role: { 排版: '文字样式与快捷键', 编辑器: '选择、输入与撤销', 导出: '文件格式与分享' }[name],
        spaceIds: [s],
      })
    ).id
  const from = await add('排版'),
    to = await add('编辑器'),
    outside = await add('导出', extra.id)
  const a = await attach(g, projectId, from, clients)
  const b = await attach(g, projectId, to, clients)
  for (const path of ['设计/文本样式', '交互/离线编辑', '研发/发布说明', '研发/增量同步', '设计/键盘导航'])
    await act('library', {
      op: 'save',
      path,
      base: 0,
      expectedTeam: false,
      content: [
        '在编辑器中使用键盘时，焦点跟随当前工作区。打开搜索、切换分栏和返回正文时都要保留光标位置。',
        '## 搜索与定位',
        '按 **Ctrl + K** 搜索整个项目。按 **Ctrl + F** 查找当前文档中的内容。',
        '输入关键词后，用上下方向键浏览结果。按 Enter 打开选中项，按空格预览。',
        '## 在分栏之间移动',
        '使用 F6 依次切换目录、正文与大纲。使用 Shift + F6 反向切换。切换时保留每栏的滚动位置。',
        '## 编辑与保存',
        '按 **Ctrl + S** 保存当前文档。如果同事已经更新了文档，先对比两个版本，再决定保留哪些改动。',
        '## 选择文本',
        '按住 Shift 配合方向键扩展选区。选择跨越多个段落时，当前段落标题始终可见。',
        '## 快捷键冲突',
        '输入法选词时，Enter 只用于确认候选词。浮层开启后，方向键优先操作浮层。',
        '## 返回原位',
        '关闭浮层时回到原来的条目。原条目已移除时，焦点移动到同一列表的下一项。',
      ].join('\n\n'),
    })
  browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge', headless: true })
  const page = await browser.newPage({
    viewport: { width: 1320, height: 850 },
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(6500)
  const button = (name) => page.getByRole('button', { name, exact: true }).first()
  const shot = async (n) => {
    await page.mouse.move(1, 1)
    await page.screenshot({ path: 'artifacts/desk-' + n + '.png', animations: 'disabled' })
  }
  try {
    await page.goto(g.url)
    await page.locator('.homeAsset').first().waitFor()
    await shot('project')
    await button('1 位成员').click()
    await page.locator('.agentGroup').first().waitFor()
    assert.equal(await page.locator('.agentGroup .agentHost').count(), 0)
    assert.doesNotMatch(
      await page.locator('.agentGroup').first().innerText(),
      /其他 Agent|Codex|Claude Code|DeepSeek Harness/,
    )
    await shot('agents')
    await page.locator('.nav .navItem').filter({ hasText: '工作台' }).first().click()
    await page.locator('.homeAsset').first().waitFor()
    const asset = page.locator('.homeAsset').first().locator('button').first()
    await asset.focus()
    await page.keyboard.press('Space')
    await page.locator('.docPeek').waitFor()
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text) => { window.copied = text } },
      })
    })
    await button('复制查阅指令').click()
    await button('已复制').waitFor()
    assert.match(await page.evaluate(() => window.copied), / · v1$/)
    await page.keyboard.press('Escape')
    await page.locator('.docPeek').waitFor({ state: 'hidden' })
    await act('appearance', { key: 'theme', value: 'light' })
    await page.reload()
    await page.locator('html[data-theme="light"] .homeAsset').first().waitFor()
    await shot('light')
    await act('appearance', { key: 'theme', value: 'dark' })
    await page.reload()
    await page.locator('html[data-theme="dark"] .homeAsset').first().waitFor()
    await button('交接任务').click()
    await page.locator('.transferTask select').selectOption(outside)
    await page
      .locator('.transferTask')
      .getByText(/原会话 · 导出与分享/)
      .waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.homeAsset').filter({ hasText: '键盘导航' }).locator('button').first().click()
    await button('收藏到工作台').click()
    await button('取消收藏').waitFor()
    await button('文件操作').click()
    await page.locator('.docMenu').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.docMenu').waitFor({ state: 'hidden' })
    await button('文档大纲').click()
    await button('专注阅读').click()
    await page.setViewportSize({ width: 1190, height: 680 })
    await shot('reading')
    await page.locator('.docOutline button').last().click()
    assert.ok(await page.locator('.docSheet').evaluate((s) => s.scrollTop > 0))
    await page.locator('.docOutline [aria-current]').waitFor()
    await shot('focus')
    await page.setViewportSize({ width: 1320, height: 850 })
    await page.keyboard.press('Escape')
    await page.locator('.docIndex').waitFor()
    const leaf = (title) => page.locator('.docIndex .docLeaf').filter({ hasText: title })
    await leaf('文本样式').click()
    await page.locator('.docSheet .kb-markdown').waitFor()
    assert.equal(await page.locator('.docSheet').evaluate((s) => s.scrollTop), 0)
    await leaf('键盘导航').click()
    await page.locator('.docOutline [aria-current]').waitFor()
    assert.ok(await page.locator('.docSheet').evaluate((s) => s.scrollTop > 0))
    await shot('resume')
    await page.reload()
    await page.locator('.homeFilter button').last().click()
    await page.locator('.homeAsset').first().waitFor()
    assert.equal(await page.locator('.homeAsset').count(), 1)
    await button('从会话整理资料').click()
    await button('更新资料').click()
    await page.locator('blockquote').getByText(/修订/).waitFor()
    await page.keyboard.press('Escape')
    const prepare = (text) => a.call('prepare_handoff', { text })
    assert.equal((await prepare('只在本机核对')).status, 'pending_review')
    await prepare('只在本机核对')
    await assert.rejects(prepare('不应覆盖'))
    await assert.rejects(a.call('prepare_handoff', { text: '不应转交', to: to }))
    const staged = (await act('state')).handoffDrafts
    assert.equal(staged.length, 1)
    assert.doesNotMatch(JSON.stringify(await b.call('project_context', {})), /只在本机核对/)
    assert.deepEqual(await b.call('check_inbox', { spaceId }), [])
    await assert.rejects(
      act('send', { source: from, handoffId: staged[0].id, to: outside, spaceId, body: '越界', kind: 'ask' }),
    )
    const card = page.locator('.homeFollow button').filter({ hasText: '确认交接' })
    await card.waitFor()
    await page.waitForFunction(() => document.documentElement.dataset.reminderSignal === 'handoff:1')
    const notch = (projectId, action) =>
      page.evaluate((detail) => window.dispatchEvent(new CustomEvent('workspace:offers', { detail })), {
        projectId,
        action,
      })
    await notch('other', 'handoff')
    assert.equal(await page.locator('.transferTask').count(), 0)
    await notch(projectId, 'handoff')
    assert.equal(await page.locator('.transferTask textarea').inputValue(), '只在本机核对')
    await button('结束本次交接').click()
    await card.waitFor({ state: 'hidden' })
    await prepare('交接前需删除的内容')
    await card.click()
    await page.locator('.transferTask textarea').fill('已确认焦点顺序。')
    await page.locator('.transferTask select').last().selectOption(to)
    await page.keyboard.press('Escape')
    await page.locator('.homeFollow button').filter({ hasText: '继续交接' }).click()
    await button('发送交接摘要').click()
    await button('完成').click()
    const [reviewed] = await b.call('check_inbox', { spaceId })
    assert.match(reviewed.body, /已确认焦点顺序/)
    assert.doesNotMatch(reviewed.body, /交接前需删除/)
    await b.call('reply', { id: reviewed.id, body: '已接手。' })
    assert.deepEqual((await act('state')).handoffDrafts, [])
    await page.locator('.nav .navItem').filter({ hasText: '排版' }).first().click()
    await page.getByRole('dialog').getByRole('button', { name: '交接任务' }).click()
    await button('请原会话总结').click()
    await page
      .locator('.transferTask')
      .getByText(/等待.*整理摘要/)
      .waitFor()
    await page.keyboard.press('Escape')
    const [ask] = await a.call('check_inbox', { spaceId })
    assert.equal(ask.kind, 'ask')
    assert.equal(ask.to, from)
    await a.call('reply', { id: ask.id, body: '已完成键盘导航。未确认内容需要删掉。' })
    await page.locator('.homeFollow button').filter({ hasText: '继续交接' }).click()
    const summary = page.locator('.transferTask textarea')
    await summary.waitFor()
    assert.match(await summary.inputValue(), /未确认/)
    assert.deepEqual(await b.call('check_inbox', { spaceId }), [])
    await summary.fill('已完成键盘导航。请核对焦点顺序。')
    await button('结束本次交接').click()
    await button('放弃交接').waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await summary.inputValue(), '已完成键盘导航。请核对焦点顺序。')
    await page.keyboard.press('Escape')
    await page.locator('dialog').waitFor({ state: 'detached' })
    await page.locator('html[data-workspace-update-ready="draft"]').waitFor()
    await page.locator('.homeFollow button').filter({ hasText: '继续交接' }).click()
    assert.equal(await summary.inputValue(), '已完成键盘导航。请核对焦点顺序。')
    await button('接入其他会话').click()
    await button('返回交接').waitFor()
    await page.keyboard.press('Escape')
    await summary.waitFor()
    assert.equal(await summary.inputValue(), '已完成键盘导航。请核对焦点顺序。')
    assert.deepEqual(await b.call('check_inbox', { spaceId }), [])
    const countBefore = (await act('state')).messages.length
    await button('接入其他会话').click()
    const picker = page.getByRole('dialog')
    await picker.getByRole('checkbox', { name: /接手续查/ }).check()
    await button('下一步').click()
    await picker.getByLabel('项目内名称 1').fill('键盘导航')
    await picker.getByLabel('负责内容 1').fill('验证焦点顺序')
    await button('确认接入').click()
    await button('继续交接').click()
    await summary.waitFor()
    assert.equal(await summary.inputValue(), '已完成键盘导航。请核对焦点顺序。')
    assert.equal((await act('state')).messages.length, countBefore)
    const target = page.locator('.transferTask select').last()
    assert.match(await target.locator('option:checked').innerText(), /键盘导航/)
    assert.equal(await target.locator('option[value="' + outside + '"]').count(), 0)
    await target.selectOption(to)
    assert.doesNotMatch(
      await page.locator('.transferTask').innerText(),
      /其他 Agent|Codex|Claude Code|DeepSeek Harness/,
    )
    await shot('transfer')
    await button('发送交接摘要').click()
    await button('暂停原会话').waitFor()
    const [assigned] = await b.call('check_inbox', { spaceId })
    assert.match(assigned.body, /核对焦点顺序/)
    assert.doesNotMatch(assigned.body, /未确认/)
    assert.equal(assigned.to, to)
    await button('暂停原会话').click()
    await page.locator('.transferTask').waitFor({ state: 'hidden' })
    await page.locator('html[data-workspace-update-ready="ready"]').waitFor()
    assert.equal((await act('state')).agents.find((x) => x.id === from).paused, true)
    await page.locator('.homeRecent .homeRoom').first().waitFor()
    await shot('recent')
    const entry = (await act('collaboration')).items.find((x) => x.messageId === assigned.id)
    assert.ok(entry)
    const visit = (projectId, row = entry) =>
      page.evaluate((detail) => window.dispatchEvent(new CustomEvent('workspace:activity', { detail })), {
        origin: true,
        projectId,
        key: row.key,
        actorId: row.actorId,
        messageId: row.messageId,
      })
    const path = '设计/文本样式'
    const first = await b.call('read_file', { path, version: 1 })
    const content = first.content.replace('按空格预览。', '按 F3 跳到下一处匹配，Shift + F3 返回上一处。')
    await act('library', { op: 'save', path, expectedTeam: false, base: 1, content })
    const activity = (await act('collaboration')).items.find((x) => x.kind === 'file' && x.path === path)
    assert.ok(activity)
    await visit(projectId, activity)
    await button('查阅时 v1').waitFor()
    assert.match(await page.locator('.docPeek').innerText(), /搜索与定位/)
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async () => { throw new Error('offline') } },
      })
    })
    await button('复制查阅指令').click()
    const manual = page.locator('.docManualCopy textarea')
    assert.match(await manual.inputValue(), /设计\/文本样式 · v1$/)
    await button('看改动').click()
    assert.equal(await manual.count(), 0)
    assert.equal(await button('复制查阅指令').count(), 0)
    await page
      .locator('.docPeek')
      .getByText(/跳到下一处匹配/)
      .first()
      .waitFor()
    await shot('revisions')
    await button('最新 v2').click()
    assert.doesNotMatch(await page.locator('.docPeek').innerText(), /按空格预览/)
    await button('复制查阅指令').click()
    assert.match(await manual.inputValue(), /设计\/文本样式 · v2$/)
    await shot('manual-copy')
    await page.keyboard.press('Escape')
    await page.locator('.nav [title="新建空间"]').first().click()
    const field = page.getByRole('dialog').getByRole('textbox').first()
    await field.fill('保留输入')
    await visit('other')
    assert.equal(await page.locator('.pendingInbox').count(), 0)
    await visit(projectId)
    await button('忽略').click()
    assert.equal(await field.inputValue(), '保留输入')
    await visit(projectId)
    await button('关闭后打开').click()
    assert.equal(await field.inputValue(), '保留输入')
    await page.keyboard.press('Escape')
    await page.locator('#compose').waitFor()
    await page
      .getByText(/已完成键盘导航。请核对焦点顺序/)
      .first()
      .waitFor()
    // A second draft can arrive while Notch is open. The deep link should
    // keep the draft the person chose and never silently open the newer one.
    const propose = (path, content) =>
      b.call('propose_change', {
        path,
        content,
        base: '0',
        note: '补充使用说明',
      })
    const selected = await propose('指南/选区', '保留选区')
    await propose('指南/工具栏', '折叠工具栏')
    await page.waitForFunction(() => document.documentElement.dataset.reminderSignal === 'draft:2')
    const openDraft = (draftId) =>
      page.evaluate((detail) => window.dispatchEvent(new CustomEvent('workspace:offers', { detail })), {
        projectId,
        action: 'draft',
        draftId,
      })
    await openDraft('already-removed')
    await page.getByText('这项提醒已处理或已过期', { exact: true }).first().waitFor()
    assert.equal(await page.getByLabel('文档正文').count(), 0)
    await openDraft(selected.id)
    assert.equal(await page.getByLabel('文档正文').inputValue(), '保留选区')
    await shot('notch-draft')
    await page.keyboard.press('Escape')
    // A decision can be approved without a comment. Keep the request visible
    // while writing up the conclusion, without including it in the saved version.
    const request = '关闭搜索后是否恢复编辑器原选区？内部讨论编号仅供核对。'
    await b.call('request_decision', { spaceId, body: request })
    await page.locator('.nav .spaceEntry').filter({ hasText: '综合讨论' }).first().click()
    await page.getByRole('button', { name: /^决策/ }).first().click()
    const decision = page.locator('[data-message]').filter({ hasText: request }).first()
    await decision.getByRole('button', { name: '通过', exact: true }).click()
    await button('确认通过').click()
    await decision.getByRole('button', { name: '整理到资料库' }).click()
    await page.getByText('查看决策原文').click()
    await page.locator('.noteOriginContent').getByText(request).waitFor()
    assert.equal(await page.getByLabel('文档正文').inputValue(), '')
    const conclusion = '关闭搜索时恢复编辑器原选区，并把焦点交还编辑器。'
    const decisionPath = '交互/搜索选区'
    await page.getByLabel('文档标题').fill(decisionPath)
    await page.getByLabel('文档正文').fill(conclusion)
    await shot('decision')
    await button('保存到本机').click()
    await button('打开文档').click()
    await page.locator('.docSheet').getByText(conclusion).waitFor()
    const result = await b.call('read_file', { path: decisionPath, version: 1 })
    assert.equal(result.content, conclusion)
    assert.deepEqual(errors, [])
  } catch (e) {
    await shot('error')
    console.log(errors)
    throw e
  }
})
