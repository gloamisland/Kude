// Exercise the desktop against local MCP clients and an isolated gateway.
// No model, browser profile, existing project or Git remote is required.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { build } from 'vite'
import { chromium } from 'playwright-core'
import { openGateway } from '../gateway/index.mjs'
import { attach } from '../scripts/mcp-client.mjs'

test('收件箱区分待办和跟进，保留投递回执并以本人身份回复', async (t) => {
  const tmp = await realpath(tmpdir())
  const dir = await mkdtemp(join(tmp, 'workspace-inbox-'))
  const clients = []
  let g, browser
  t.after(async () => {
    await browser?.close()
    await Promise.all(clients.map((close) => close()))
    await g?.close()
    assert.equal(dirname(await realpath(dir)), tmp)
    assert.ok(basename(dir).startsWith('workspace-inbox-'))
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 400 })
  })
  const out = 'artifacts/inbox-v6'
  await mkdir(out, { recursive: true })
  const bundle = await build({ build: { write: false }, logLevel: 'error' })
  const assets = new Map(bundle.output.map((item) => [item.fileName, item.code ?? item.source]))
  g = await openGateway({ dir, demo: false })
  const { id: projectId } = await g.action('createProject', { name: '开发者平台', owner: '小林' })
  const act = (name, data = {}) => g.action(name, { projectId, ...data })
  const { project, spaces } = await act('state')
  const shared = spaces[0].id
  const { id: spaceId } = await act('createSpace', { name: 'API 密钥轮换' })
  const add = async (name, host) => (await act('addAgent', { name, host, spaceIds: [spaceId, shared] })).id
  const ui = await add('控制台', 'Codex')
  const api = await add('密钥服务', 'Claude Code')
  const offline = await add('上线验证', 'Codex')
  const a = (await attach(g, projectId, ui, clients)).call
  const b = (await attach(g, projectId, api, clients)).call
  const ask = (to, body, space = spaceId) => a('ask', { to, body, spaceId: space })
  const personal = await ask(project.humanId, '完成切换后需要通知管理员吗？')
  await ask(api, '开发文档的示例代码放在哪里？', shared)
  const idle = await ask(offline, '灰度环境可以开始验收了吗？')
  const owner = await ask(api, '确认切换后，旧密钥是否保留 24 小时？\n控制台要向开发者说明旧密钥何时失效。')
  const read = await ask(api, '切换失败时，接口会返回重试时间吗？')
  const claimed = await ask(
    api,
    '创建新密钥后，旧密钥还有效吗？\n控制台要区分「已创建」和「已切换」两种状态。',
  )
  await b('acknowledge', { id: read.id })
  await b('accept_question', { id: claimed.id })
  const outgoing = await act('send', { to: api, kind: 'ask', spaceId, body: '切换记录会显示操作人吗？' })

  browser = await chromium.launch({
    headless: true,
    channel: process.env.WORKSPACE_BROWSER || 'msedge',
    args: ['--disable-lcd-text'],
  })
  const viewport = { width: 1360, height: 840 }
  const page = await browser.newPage({ viewport, reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', (e) => {
    errors.push(e.message)
    t.diagnostic(e.message)
  })
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== g.origin) return route.abort()
    if (url.pathname === '/api') return route.continue()
    const file = url.pathname.slice(1) || 'index.html'
    const body = assets.get(file)
    if (!body) return route.fulfill({ status: 404 })
    const type = file.endsWith('.html')
      ? 'text/html'
      : file.endsWith('.css')
        ? 'text/css'
        : 'application/javascript'
    return route.fulfill({ body, contentType: type + '; charset=utf-8' })
  })
  const snap = async (name) => {
    await page.mouse.move(1, 1)
    await page.screenshot({ path: out + '/' + name + '.png', animations: 'disabled' })
  }
  const btn = (name, parent = page) => parent.getByRole('button', { name, exact: true })
  const inbox = () => page.locator('.nav').getByTitle('收件箱', { exact: true }).click()
  const tab = (label) => page.locator('.inboxTabs button').filter({ hasText: label })
  const row = (label) => page.locator('.inboxRows button.task').filter({ hasText: label })
  const preview = page.locator('.inboxPreview')
  const text = (part) => preview.getByText(part, { exact: false }).first()
  const state = () => act('state')
  const find = async (id) => (await state()).messages.find((m) => m.id === id)
  await page.goto(g.url)
  await inbox()
  await text('需要通知管理员').waitFor()
  assert.equal(await page.locator('html').getAttribute('data-breakdown'), '0,0,1,0')
  await preview
    .locator('.inboxReason')
    .getByText(/直接向你提问/)
    .waitFor()
  assert.equal(await row('通知管理员').count(), 1)
  assert.equal(await row('旧密钥是否保留').count(), 0)
  assert.match(await tab('待处理').innerText(), /1/)
  assert.equal(await page.locator('#quickText').count(), 1)
  assert.equal((await find(personal.id)).acceptedBy, undefined)
  await tab('跟进').click()
  await row('切换记录').click()
  assert.equal(await btn('我来接手', preview).count(), 0)
  assert.equal((await find(outgoing.id)).canAccept, false)
  await b('reply', { id: outgoing.id, body: '切换记录会显示操作人的姓名。' })
  await text('切换记录会显示操作人的姓名。').waitFor()
  assert.equal(await tab('处理记录').getAttribute('aria-pressed'), 'true')
  assert.equal(await row('切换记录').getAttribute('aria-pressed'), 'true')
  await tab('跟进').click()
  await row('验收').click()
  await text('会话离线').waitFor()
  // The recovery shortcut belongs to the recipient and has no delivery side effects.
  const recovery = preview.locator('.followRecovery')
  await row('验收').getByText('待会话查收').waitFor()
  await recovery.getByText(/问题已保留/).waitFor()
  await snap('follow-recovery')
  await btn('查看收件会话', recovery).click()
  const details = page.getByRole('dialog', { name: '会话详情' })
  assert.equal(await details.getByLabel('会话名称').inputValue(), '上线验证')
  await page.keyboard.press('Escape')
  assert.equal((await find(idle.id)).status, 'delivered')
  assert.equal((await find(idle.id)).sessionFetchedAt, undefined)
  assert.equal((await find(idle.id)).acceptedBy, undefined)
  await page.getByLabel('搜索当前收件箱').fill('待会话查收 灰度')
  await row('验收').waitFor()
  assert.equal(await page.locator('.inboxRows button.task').count(), 1)
  await page.getByLabel('搜索当前收件箱').clear()
  await row('重试时间').click()
  await text('已读取').waitFor()
  assert.equal(await recovery.count(), 0)
  await text('暂无接手记录').waitFor()
  await row('创建新密钥').click()
  await text('已接手').waitFor()
  assert.equal(await recovery.count(), 0)
  assert.equal(await btn('我来接手', preview).count(), 0)
  assert.equal((await find(claimed.id)).status, 'delivered')
  const picker = page.getByLabel('按空间筛选')
  await picker.click()
  assert.ok(await picker.evaluate((node) => node.matches(':open')))
  assert.equal(await picker.evaluate((node) => getComputedStyle(node).appearance), 'base-select')
  assert.equal(await picker.locator('option[value="' + spaceId + '"]').getAttribute('data-count'), '4')
  await snap('space-filter')
  await page.keyboard.press('Escape')
  await picker.selectOption(shared)
  assert.match(await tab('跟进').innerText(), /1/)
  assert.match(await tab('待处理').innerText(), /0/)
  await tab('待处理').click()
  await page.getByText('全项目还有 1 项「待处理」。').waitFor()
  await btn('查看全部空间').click()
  await row('通知管理员').waitFor()
  await tab('跟进').click()
  await picker.selectOption(shared)
  await page.getByLabel('搜索当前收件箱').fill('灰度环境')
  await btn('在全部空间搜索').click()
  assert.equal(await page.getByLabel('搜索当前收件箱').inputValue(), '灰度环境')
  await row('灰度环境').waitFor()
  await page.getByLabel('搜索当前收件箱').fill('')
  await picker.selectOption(spaceId)
  assert.match(await tab('跟进').innerText(), /4/)
  assert.equal(await row('开发文档').count(), 0)
  await row('创建新密钥').click()
  await snap('follow')
  await page.keyboard.press('/')
  const search = page.getByLabel('搜索当前收件箱')
  await search.fill('密钥服务 保留')
  assert.equal(await row('确认切换').count(), 1)
  await btn('打开原讨论', preview).click()
  const original = page.locator('[data-message="' + owner.id + '"]')
  await original.getByText('等 密钥服务 回复').waitFor()
  await btn('我来接手', original).waitFor()
  await page.getByTitle('返回收件箱', { exact: true }).click()
  assert.equal(await row('确认切换').getAttribute('aria-pressed'), 'true')
  assert.equal(await search.inputValue(), '密钥服务 保留')
  assert.equal(await page.getByLabel('按空间筛选').inputValue(), spaceId)
  await recovery.getByText(/本机已收到消息/).waitFor()
  await b('check_inbox')
  await text('已查收待答').waitFor()
  assert.equal(await recovery.count(), 0)
  await btn('我来接手', preview).click()
  await btn('取消', preview).click()
  assert.equal((await find(owner.id)).acceptedBy, undefined)
  await btn('我来接手', preview).click()
  await btn('确认接手', preview).click()
  const quick = page.locator('#quickText')
  await quick.waitFor()
  await text('旧密钥是否保留').waitFor()
  assert.equal((await find(owner.id)).acceptedBy, project.humanId)
  assert.equal((await find(owner.id)).status, 'delivered')
  assert.equal((await find(owner.id)).answerId, undefined)
  assert.equal(await tab('待处理').getAttribute('aria-pressed'), 'true')
  assert.match(await tab('待处理').innerText(), /2/)
  const reply = '确认切换起保留 24 小时，控制台显示具体的失效时间。'
  const attachment = { name: '验收规则.md', mimeType: 'text/markdown', buffer: Buffer.from('保持原成员记录') }
  const upload = preview.locator('input[type=file]')
  await upload.setInputFiles(attachment)
  await preview.locator('.sendPreview summary').filter({ hasText: attachment.name }).waitFor()
  assert.ok(await btn('发送回复', preview).isDisabled())
  await upload.setInputFiles({ ...attachment, name: 'NUL.md' })
  await page.getByText(/已保留原附件/).waitFor()
  await quick.fill('改写前的草稿')
  await quick.clear()
  assert.equal(await preview.locator('.sendPreview summary').count(), 1)
  const draftLink = page.locator('.nav').getByTitle('消息草稿', { exact: true })
  const drafts = page.getByRole('dialog', { name: '消息草稿' })
  await draftLink.click()
  await drafts.getByText('验收规则.md').click()
  await drafts.getByText('保持原成员记录').waitFor()
  assert.equal(await drafts.locator('.draftEntry').count(), 1)
  await page.keyboard.press('Escape')
  await quick.fill(reply)
  await page.locator('.toast').waitFor({ state: 'hidden' })
  await snap('reply')
  await act('setAgent', { id: ui, role: '邀请页面' })
  await btn('确认当前收件人', preview).waitFor()
  assert.ok(await btn('发送回复', preview).isDisabled())
  await quick.press('Control+Enter')
  assert.equal((await find(owner.id)).answerId, undefined)
  await draftLink.click()
  await btn('继续编辑', drafts).click()
  await page.locator('#backToRoom').waitFor()
  const originalSize = page.viewportSize()
  await page.setViewportSize({ width: 360, height: 720 })
  await page.locator('.threadHeading svg').waitFor()
  await page.locator('.threadScope').filter({ hasText: '定向消息' }).waitFor()
  assert.equal(
    await page.locator('.focusedThread .roomHeader').evaluate((el) => el.scrollWidth > el.clientWidth + 1),
    false,
  )
  await snap('narrow-scope')
  await page.setViewportSize(originalSize)
  await btn('确认当前收件人').click()
  await original.getByText('我 已接手').waitFor()
  assert.equal(await page.locator('#compose').inputValue(), reply)
  await page.locator('.compose .sendPreview summary').filter({ hasText: attachment.name }).waitFor()
  await btn('移除附件').click()
  await page.locator('#compose').evaluate((el) => {
    const files = new DataTransfer()
    files.items.add(new File(['原会话确认的规则'], '接口.md', { type: 'text/markdown' }))
    el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: files }))
  })
  await page.locator('.sendPreview summary').filter({ hasText: '接口.md' }).waitFor()
  await inbox()
  await text('旧密钥是否保留').waitFor()
  assert.equal(await quick.inputValue(), reply)
  await preview.locator('.sendPreview summary').filter({ hasText: '接口.md' }).click()
  assert.equal(await preview.locator('.sendPreview pre').innerText(), '原会话确认的规则')
  await snap('attachment-inbox')
  await quick.press('Control+Enter')
  await page.getByText('已发出回复，可在处理记录中查看。', { exact: true }).waitFor()
  await draftLink.waitFor({ state: 'detached' })
  const answered = await find(owner.id)
  assert.equal(answered.answeredBy, project.humanId)
  const response = await find(answered.answerId)
  assert.equal(response.from, project.humanId)
  assert.equal(response.to, ui)
  assert.equal(response.parentId, owner.id)
  assert.equal(response.body, reply)
  assert.equal(response.attachment.name, '接口.md')
  assert.ok(!JSON.stringify(response).includes('原会话确认的规则'))
  assert.equal(await row('旧密钥是否保留').count(), 0)
  const duplicate = (await b('check_inbox')).filter((m) => m.parentId === owner.id)
  assert.equal(duplicate.length, 0)
  await b('reply', { id: claimed.id, body: '旧密钥仍有效，确认切换后才开始停用流程。' })
  await tab('处理记录').click()
  await row('创建新密钥').waitFor()
  await row('旧密钥是否保留').click()
  await text(reply).waitFor()
  await text('最新答复待提问会话查收').waitFor()
  await preview.locator('.messageFile button').filter({ hasText: '接口.md' }).click()
  assert.equal(await preview.locator('.messageFile pre').innerText(), '原会话确认的规则')
  assert.equal((await a('read_attachment', { spaceId, id: response.id })).content, '原会话确认的规则')
  await assert.rejects(b('read_attachment', { spaceId, id: response.id }))
  await btn('查看提问会话', preview).waitFor()
  assert.equal((await find(owner.id)).answerFetchedAt, null)
  await a('read_question', { id: owner.id, spaceId })
  await text('提问会话已查收最新答复').waitFor()
  assert.ok((await find(owner.id)).answerFetchedAt > 0)
  await page.locator('.toast').waitFor({ state: 'hidden' })
  await snap('history')
  const addition = '补充说明，管理员可以提前停用，因此页面以接口返回的失效时间为准。'
  const middle = '过渡期从新密钥首次使用时开始计算。'
  await b('reply', { id: owner.id, body: middle })
  await b('reply', { id: owner.id, body: addition })
  await text(addition).waitFor()
  await text('最新补充 · 密钥服务').waitFor()
  await text('最新答复待提问会话查收').waitFor()
  await page.getByText('待会话查收的答复').first().waitFor()
  await snap('history-update')
  const earlier = preview.locator('.earlierAnswers')
  await earlier.locator('summary').click()
  await earlier.getByText(middle).waitFor()
  await earlier.getByText(reply).waitFor()
  await snap('earlier-answers')
  await earlier.locator('summary').click()
  await btn('打开原讨论', preview).click()
  await page.locator('#backToRoom').waitFor()
  await original.getByText('我 已回复').waitFor()
  await original.getByText('最新答复待提问会话查收').waitFor()
  assert.equal(await page.locator('#compose').inputValue(), '')
  await snap('thread')
  await inbox()
  await page.setViewportSize({ width: 390, height: 810 })
  await tab('跟进').click()
  await row('重试时间').click()
  await text('已读取').waitFor()
  await snap('narrow')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  await btn('打开原讨论', preview).click()
  await page.getByTitle('返回收件箱', { exact: true }).click()
  await text('已读取').waitFor()
  await page.keyboard.press('Escape')
  await row('重试时间').waitFor()
  await picker.click()
  await snap('narrow-filter')
  const bounds = await picker.locator('option:checked').boundingBox()
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390)
  await page.keyboard.press('Escape')
  await page.setViewportSize(viewport)
  await row('重试时间').click()
  await btn('打开原讨论', preview).click()
  const thread = page.locator('[data-message="' + read.id + '"]')
  await btn('我来接手', thread).click()
  await btn('确认接手', thread).click()
  await thread.getByText('我 已接手').waitFor()
  assert.equal((await find(read.id)).status, 'read')
  // The overview's explicit destination overrides the previous follow filter.
  await page.locator('.nav').getByTitle('项目总览', { exact: true }).click()
  await page.locator('.indexRow').filter({ hasText: 'API 密钥轮换' }).click()
  await page.locator('.briefItem').filter({ hasText: '重试时间' }).click()
  await text('重试时间').waitFor()
  assert.equal(await tab('待处理').getAttribute('aria-pressed'), 'true')
  assert.equal(await page.getByLabel('按空间筛选').inputValue(), spaceId)
  const privateDraft = '待核对前端倒计时，还没有确认。'
  await quick.fill(privateDraft)
  await b('reply', { id: read.id, body: '已按秒返回，超时可重新请求。' })
  await text('原讨论里还保留着').waitFor()
  assert.equal(await tab('处理记录').getAttribute('aria-pressed'), 'true')
  assert.equal((await find(read.id)).answeredBy, api)
  assert.equal((await find(read.id)).acceptedBy, project.humanId)
  await text('已按秒返回').waitFor()
  assert.ok(!(await state()).messages.some((m) => m.body === privateDraft))
  await btn('打开原讨论', preview).click()
  await page.locator('#backToRoom').waitFor()
  assert.equal(await page.locator('#compose').inputValue(), privateDraft)
  await page
    .locator('.replyReview')
    .getByText(/已按秒返回/)
    .waitFor()
  await page.locator('#compose').press('Enter')
  await snap('draft-changed')
  await btn('已核对，继续编辑').click()
  assert.equal(await page.locator('#compose').inputValue(), privateDraft)
  assert.ok(!(await state()).messages.some((m) => m.body === privateDraft))
  await thread.getByTitle('查看投递详情').click()
  await page.getByRole('dialog').getByText('问题进度 · 密钥服务 已回复').waitFor()
  await page.keyboard.press('Escape')
  // Switching between a public post, a private question and a thread must
  // never mix their text, target, selected mentions or local attachment.
  await page.locator('.nav').getByTitle('API 密钥轮换', { exact: true }).click()
  await page.locator('.roomTabs').waitFor()
  const compose = page.locator('#compose')
  await compose.fill('发布说明已更新，请')
  await compose.press('Shift+Digit2')
  const mentions = page.getByRole('group', { name: '提醒会话' })
  await mentions.locator('button').filter({ hasText: '密钥服务' }).click()
  await mentions.getByText(/完成选择/).click()
  await btn('选择 Agent 定向提问').click()
  await page
    .getByRole('group', { name: '选择收件范围' })
    .locator('button')
    .filter({ hasText: '上线验证' })
    .click()
  assert.equal(await compose.inputValue(), '')
  const privateText = '这份验收清单还需要核对'
  await compose.fill(privateText)
  await page.locator('.compose input[type=file]').setInputFiles(attachment)
  await page.locator('.compose .sendPreview summary').waitFor()
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox', { name: '搜索项目' }).fill('消息草稿')
  await page.getByRole('option').filter({ hasText: '消息草稿' }).click()
  await drafts.getByText(privateText).waitFor()
  await snap('message-drafts')
  assert.equal(await drafts.locator('.draftEntry').count(), 3)
  const draftSearch = drafts.getByRole('searchbox')
  await draftSearch.fill('上线验证 验收规则.md')
  assert.equal(await drafts.locator('.draftEntry').count(), 1)
  await draftSearch.fill('发布说明')
  await btn('继续编辑', drafts).click()
  await page.waitForFunction(() => document.getElementById('compose')?.value === '发布说明已更新，请')
  await page
    .locator('.compose')
    .getByText(/@密钥服务/)
    .waitFor()
  assert.equal(await page.locator('.compose .sendPreview').count(), 0)
  await draftLink.click()
  await draftSearch.fill('定向提问')
  await btn('继续编辑', drafts).click()
  await page.waitForFunction((s) => document.getElementById('compose')?.value === s, privateText)
  await page.locator('.compose .sendPreview summary').waitFor()
  assert.equal(
    await page
      .locator('.compose')
      .getByText(/@密钥服务/)
      .count(),
    0,
  )
  await draftLink.click()
  await page.setViewportSize({ width: 390, height: 740 })
  await draftSearch.fill('验收规则.md')
  await btn('丢弃草稿', drafts).click()
  await btn('保留', drafts).click()
  await btn('丢弃草稿', drafts).click()
  await snap('message-drafts-narrow')
  assert.ok(
    await drafts.evaluate((d) =>
      [...d.querySelectorAll('.modalBody, article')].every((e) => e.scrollWidth <= e.clientWidth),
    ),
  )
  await btn('确认丢弃', drafts).click()
  await drafts.getByText('没有匹配的草稿。').waitFor()
  await draftSearch.clear()
  assert.equal(await drafts.locator('.draftEntry').count(), 2)
  await page.keyboard.press('Escape')
  await page.setViewportSize(viewport)
  assert.equal(await compose.inputValue(), '')
  assert.equal(await page.locator('.compose .sendPreview').count(), 0)
  assert.ok(
    !(await state()).messages.some((m) => [privateText, privateDraft, '发布说明已更新，请'].includes(m.body)),
  )
  assert.ok(
    await page.evaluate(
      (body) =>
        ![location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage)].some((s) =>
          s.includes(body),
        ),
      privateDraft,
    ),
  )
  // A confirmation can become stale between viewing it and acting on it.
  await page.locator('.shortcutAgent').filter({ hasText: '上线验证' }).click()
  for (const [trigger, action, role] of [
    ['重置凭据', '断开并重置', '验收进度'],
    ['移除身份', '移除工作身份', '验收范围'],
  ]) {
    await btn(trigger).click()
    await btn(action).waitFor()
    await act('setAgent', { id: offline, role })
    await page.getByRole('dialog', { name: '会话已变化' }).waitFor()
    assert.equal(await btn(action).count(), 0)
    await btn('重新核对会话').click()
    assert.equal((await state()).agents.find((a) => a.id === offline).role, role)
  }
  await page.keyboard.press('Escape')
  // Roll the live window forward while the browser is closed. Both queues and
  // the exact answer should still work from the gateway's independent indexes.
  await page.goto('about:blank')
  await act('appearance', { key: 'theme', value: 'light' })
  const { id: journal } = await act('createSpace', { name: '历史日志' })
  for (let i = 0; i < 1001; i++)
    await act('send', { to: '*', kind: 'post', spaceId: journal, body: '同步记录 ' + i })
  assert.equal(await find(owner.id), undefined)
  assert.equal(await find(answered.answerId), undefined)
  await page.goto(g.url)
  await inbox()
  await text('需要通知管理员').waitFor()
  assert.equal(await draftLink.count(), 0)
  await tab('处理记录').click()
  await search.fill('接口.md')
  await row('旧密钥是否保留').click()
  await preview.locator('.messageFile button').filter({ hasText: '接口.md' }).waitFor()
  await btn('打开原讨论', preview).click()
  await page.getByTitle('返回收件箱', { exact: true }).click()
  await preview.locator('.messageFile button').filter({ hasText: '接口.md' }).waitFor()
  assert.equal(await search.inputValue(), '接口.md')
  await page.keyboard.press('Control+k')
  const command = page.getByRole('combobox', { name: '搜索项目' })
  await command.fill('原会话确认的规则')
  await page.getByText('没有找到匹配的内容').waitFor()
  await command.fill('接口.md')
  await page.getByRole('option').filter({ hasText: '附件 接口.md' }).waitFor()
  await snap('attachment-search')
  await page.keyboard.press('Escape')
  await search.fill('保留 具体的失效时间 管理员可以提前停用')
  await row('旧密钥是否保留').click()
  await text('首次答复匹配搜索').waitFor()
  assert.deepEqual(await preview.locator('mark').allTextContents(), [
    '保留',
    '管理员可以提前停用',
    '保留',
    '具体的失效时间',
  ])
  await text(reply).waitFor()
  await text(addition).waitFor()
  assert.equal(await page.locator('.inboxRows button.task').count(), 1)
  await snap('history-answer-search')
  await search.fill('管理员可以提前停用')
  await row('旧密钥是否保留').click()
  await text(addition).waitFor()
  assert.equal(await text('首次答复匹配搜索').count(), 0)
  await search.fill('')
  await row('旧密钥是否保留').click()
  await text(addition).waitFor()
  await snap('history-light')
  await btn('打开原讨论', preview).click()
  await page.locator('#backToRoom').waitFor()
  await original.getByText('我 已回复').waitFor()
  await page
    .locator('[data-message="' + response.id + '"]')
    .getByText(reply)
    .waitFor()
  await page.locator('.nav').getByTitle('项目 Agent', { exact: true }).click()
  await page.locator('.profileBtn').getByText('控制台', { exact: true }).first().click()
  await btn('协作记录').click()
  const log = page.getByRole('dialog', { name: '协作记录' })
  await log.getByText(addition).waitFor()
  await log.locator('summary').filter({ hasText: '首次答复' }).click()
  await log.getByText(reply).waitFor()
  await log.locator('.messageFile button').filter({ hasText: '接口.md' }).click()
  await log.getByText('原会话确认的规则').waitFor()
  await snap('exchanges')
  await btn('查阅与联系', log).click()
  await log.getByText(/本机网关最近返回/).waitFor()
  await log.locator('article').first().waitFor()
  await snap('agent-activity')
  const activitySearch = log.getByRole('searchbox')
  await activitySearch.fill('灰度环境')
  await log.getByText('灰度环境可以开始验收了吗？').waitFor()
  assert.equal(await log.locator('article').count(), 1)
  await btn('全部', log).click()
  await log.getByText(addition).waitFor()
  await page.setViewportSize({ width: 390, height: 740 })
  assert.ok(await log.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await snap('exchanges-narrow')
  const searchLog = log.getByRole('searchbox', { name: '搜索问题和最新答复' })
  await searchLog.fill('完全不存在的答复')
  await log.getByText(/当前筛选下没有匹配/).waitFor()
  await searchLog.fill('管理员可以提前停用')
  await log.getByText(addition).waitFor()
  assert.equal(await log.locator('article').count(), 1)
  await searchLog.fill('')
  await page.setViewportSize(viewport)
  await btn('待我处理', log).click()
  await log.getByText(/需要通知管理员/).waitFor()
  assert.equal(await log.getByText(reply).count(), 0)
  await btn('去处理', log).first().click()
  await text('需要通知管理员').waitFor()

  // A private question may inform a public rule, but its text and identifiers stay local.
  const repo = join(dir, 'repo')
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
        encoding: 'utf8',
        windowsHide: true,
        stdio: 'pipe',
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        },
      },
    ).trim()
  git('init', '-b', 'main')
  await writeFile(join(repo, 'rules.md'), '# 接口约定\n')
  git('add', 'rules.md')
  git('commit', '-m', 'initial')
  const originalRefs = git('show-ref')
  await tab('处理记录').click()
  await row('旧密钥是否保留').click()
  await btn('整理为项目知识', preview).click()
  const editor = page.getByRole('dialog', { name: '整理为项目知识' })
  const conclusion = editor.getByRole('textbox', { name: '共享结论' })
  await btn('引用补充', editor).waitFor()
  assert.equal(await conclusion.inputValue(), '')
  await editor.getByText(middle).waitFor()
  await btn('引用此条', editor).click()
  assert.equal(await conclusion.inputValue(), middle)
  await conclusion.fill('')
  await btn('引用补充', editor).click()
  assert.equal(await conclusion.inputValue(), addition)
  const rule = '旧密钥的有效期以接口返回的失效时间为准。'
  await conclusion.fill(rule)
  await editor.getByText(/尚无项目资料快照/).waitFor()
  await act('gitConfigure', { remote: repo, branch: 'main' })
  await act('setRefs', { spaceId, refs: ['rules.md'] })
  await editor.getByLabel('保存位置').selectOption('rules.md')
  assert.equal(await conclusion.inputValue(), rule)
  const save = btn('生成本地提议', editor)
  const initialSource = await act('questionSource', { id: owner.id })
  await b('reply', { id: owner.id, body: '内部回归记录 QA-42，请勿公开。' })
  await editor.getByText(/原答复已变化/).waitFor()
  assert.ok(await save.isDisabled())
  assert.equal(await conclusion.inputValue(), rule)
  await assert.rejects(
    act('propose', {
      path: 'rules.md',
      base: (await state()).knowledge.head,
      content: rule,
      question: initialSource,
    }),
    /原答复已变化/,
  )
  await editor.getByRole('checkbox', { name: /原答复已变化/ }).check()
  await snap('quote')
  await save.click()
  const review = page.getByRole('dialog', { name: '知识变更审核' })
  await review.getByText(/QA-42/).waitFor()
  const [draft] = (await state()).proposals
  const change = await act('review', { id: draft.id })
  assert.equal(change.after, '# 接口约定\n\n' + rule + '\n')
  assert.equal(change.question.id, owner.id)
  assert.ok(!JSON.stringify(draft).includes(owner.id))
  await page.keyboard.press('Escape')
  await review.waitFor({ state: 'hidden' })
  await tab('待处理').click()
  await picker.selectOption(spaceId)
  await page.getByLabel('搜索当前收件箱').fill('不会匹配的内容')
  await page.locator('html[data-breakdown="0,0,1,1"]').waitFor()
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('workspace:inbox', { detail: 3 })))
  await btn('审核文件变更', preview).waitFor()
  assert.equal(await picker.inputValue(), '')
  assert.equal(await page.getByLabel('搜索当前收件箱').inputValue(), '')
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('workspace:inbox', { detail: 2 })))
  await text('需要通知管理员').waitFor()
  await picker.selectOption(spaceId)
  await btn('查看 1 份项目知识提议').click()
  assert.equal(await picker.inputValue(), '')
  await btn('审核文件变更', preview).click()
  await review.getByText(/QA-42/).waitFor()
  await btn('通过并推送提议', review).click()
  await btn('确认推送', review).waitFor()
  await b('reply', { id: owner.id, body: '补充验证，管理员提前停用会更新失效时间。' })
  await review.getByText(/原答复已变化/).waitFor()
  assert.equal(await btn('确认推送', review).count(), 0)
  await btn('更早回复', review).click()
  await review.getByText(reply).waitFor()
  assert.equal(await review.getByRole('checkbox', { name: /原答复已变化/ }).count(), 0)
  await btn('较新回复', review).click()
  await review.getByText(middle).waitFor()
  await snap('answer-pages')
  assert.ok(await btn('通过并推送提议', review).isDisabled())
  const approval = { id: draft.id, base: draft.base, revision: draft.revision }
  await assert.rejects(
    act('approve', { ...approval, reviewedAnswers: change.question.stamp, confirmUpdate: true }),
    /原答复已变化/,
  )
  await assert.rejects(
    act('approve', { ...approval, reviewedAnswers: (await act('questionSource', { id: owner.id })).stamp }),
    /原答复已变化/,
  )
  assert.equal(git('show-ref'), originalRefs)
  await snap('review-update')
  await review.getByRole('checkbox', { name: /原答复已变化/ }).check()
  await btn('通过并推送提议', review).click()
  await btn('取消推送', review).click()
  await btn('修订结论', review).click()
  const revisionEditor = page.getByRole('dialog', { name: '修订结论' })
  const revisedText = revisionEditor.getByRole('textbox', { name: '共享结论' })
  const saveEdit = btn('保存修订并审核', revisionEditor)
  assert.equal(await revisedText.inputValue(), rule)
  assert.ok(await saveEdit.isDisabled())
  const corrected = rule + '管理员提前停用时，页面刷新失效时间。'
  await revisedText.fill(corrected)
  await page.keyboard.press('Escape')
  await btn('继续编辑').click()
  assert.equal(await revisedText.inputValue(), corrected)
  await b('reply', { id: owner.id, body: '再次确认，页面刷新后显示服务端时间。' })
  await revisionEditor.getByText(/原答复已变化/).waitFor()
  assert.ok(await saveEdit.isDisabled())
  await revisionEditor.getByRole('checkbox', { name: /原答复已变化/ }).check()
  await snap('revise')
  await saveEdit.click()
  await btn('查看上一版', review).waitFor()
  const all = (await state()).proposals
  assert.equal(all.filter((p) => p.status === 'pending').length, 1)
  const updated = all.find((p) => p.status === 'pending')
  assert.equal(all.find((p) => p.id === draft.id).status, 'superseded')
  assert.equal((await act('review', { id: updated.id })).question.id, owner.id)
  assert.equal(git('show-ref'), originalRefs)
  await btn('查看上一版', review).click()
  await review.getByText('已被修订', { exact: true }).waitFor()
  assert.equal(await btn('通过并推送提议', review).count(), 0)
  await btn('查看修订版', review).click()
  await review.locator('.kb-review-diff pre').filter({ hasText: corrected }).first().waitFor()
  await review.locator('summary').filter({ hasText: '与上一版草稿对比' }).click()
  await review.locator('.kb-compare pre').filter({ hasText: corrected }).waitFor()
  await snap('revised')
  await btn('通过并推送提议', review).click()
  await btn('确认推送', review).click()
  await review.waitFor({ state: 'detached' })
  assert.equal(git('show', updated.branch + ':rules.md'), '# 接口约定\n\n' + corrected)
  assert.equal(git('branch', '--list', draft.branch), '')
  assert.equal(git('show', 'main:rules.md'), '# 接口约定')
  assert.ok(!git('log', '-1', '--format=%B', updated.branch).includes(owner.id))
  const handoff = await ask(api, '批量切换失败时，要回滚已完成的操作吗？')
  const note = '接口支持单独重试。请确认是否保留已成功的切换。'
  assert.ok((await b('check_inbox')).some((m) => m.id === handoff.id))
  await b('accept_question', { id: handoff.id })
  await b('refer_question', { id: handoff.id, note })
  await inbox()
  await tab('待处理').click()
  await row('批量切换失败').click()
  await preview.getByText(note).waitFor()
  await preview.getByText('本机会话查收').waitFor()
  assert.equal(await quick.inputValue(), '')
  await page.locator('.toast').first().waitFor({ state: 'hidden' })
  await snap('owner-note')
  await quick.fill('保留成功项，仅重试失败项。')
  await quick.press('Control+Enter')
  const result = await a('wait_for_reply', { id: handoff.id })
  assert.equal(result.response.from, project.humanId)
  assert.equal(result.response.body, '保留成功项，仅重试失败项。')
  assert.ok(!JSON.stringify(result).includes(note))
  const topic = await a('post_update', { spaceId, body: '重试同一批请求时如何跳过已完成的项目？' })
  const firstReply = '已成功的项沿用上次结果。'
  for (const body of [
    firstReply,
    '需要重试的项单独列出。',
    '只对失败项开放重试。',
    'QA-918 仅内部核对。',
    '批次结束后刷新列表。',
  ]) {
    await b('reply', { id: topic.id, body })
  }
  await page.locator('.nav .roomLink').filter({ hasText: 'API 密钥轮换' }).click()
  // Hold the first audience snapshot. A fast edit must never pin an unknown
  // roster or force the writer to confirm a change that didn't happen.
  const rosterGate = Promise.withResolvers()
  const holdRoster = async (route) => {
    if (route.request().postDataJSON().action === 'replyAudience') await rosterGate.promise
    return route.fallback()
  }
  await page.route('**/api', holdRoster)
  const replyInput = page.locator('#compose')
  try {
    await page.locator('[data-message="' + topic.id + '"] .threadLink').click()
    await page.getByPlaceholder('正在核对原讨论的收件人…').waitFor()
    assert.equal(await replyInput.isEditable(), false)
    assert.ok(await btn('引用项目资料').isDisabled())
    await replyInput.press('Control+b')
    assert.equal(await replyInput.inputValue(), '')
  } finally {
    rosterGate.resolve()
    await page.unroute('**/api', holdRoster)
  }
  await replyInput.fill('现在可以直接回复原讨论')
  assert.ok(await btn('发送消息').isEnabled())
  assert.equal(await btn('核对收件变更').count(), 0)
  await replyInput.clear()
  const late = await add('后来加入的测试会话', 'Codex')
  await act('setAgent', { id: offline, paused: true })
  await btn('查看收件名单').click()
  const list = page.getByRole('dialog', { name: '收件名单' })
  await list.getByText('0 位成员 · 3 个会话').waitFor()
  await list.getByText('已暂停', { exact: true }).waitFor()
  assert.ok(!(await list.innerText()).includes('后来加入的测试会话'))
  await page.setViewportSize({ width: 340, height: 720 })
  assert.ok(await list.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await snap('reply-audience')
  await btn('返回草稿', list).click()
  await page.setViewportSize(viewport)
  await page.locator('#compose').fill('留在原讨论的草稿')
  await act('setAgent', { id: offline, spaceIds: [shared] })
  await btn('核对收件变更').click()
  await list.getByText('不再收到 · 1').waitFor()
  assert.ok(await btn('确认回复范围', list).isEnabled())
  await btn('确认回复范围', list).click()
  assert.equal(await page.locator('#compose').inputValue(), '留在原讨论的草稿')
  await page.locator('#compose').clear()
  await act('setAgent', { id: late, spaceIds: [shared] })
  await btn('整理为项目知识', page.locator('.focusedThread')).click()
  await editor.getByText('5 条回复').waitFor()
  assert.equal(await conclusion.inputValue(), '')
  await btn('更早回复', editor).click()
  await editor.getByText(firstReply).waitFor()
  await btn('引用回复', editor).click()
  assert.equal(await conclusion.inputValue(), firstReply)
  await editor.getByLabel('保存位置').selectOption('rules.md')
  await b('reply', { id: topic.id, body: '更正，只有批次编号相同时才能复用。' })
  await editor.getByText(/空间讨论已变化/).waitFor()
  await editor.getByText(/更正，只有批次/).waitFor()
  assert.ok(await save.isDisabled())
  const selected = '同一批次重试时仅处理失败项。'
  await conclusion.fill(selected)
  await editor.getByRole('checkbox', { name: /空间讨论已变化/ }).check()
  await snap('post-source')
  await save.click()
  await review.locator('.kb-review-diff pre').filter({ hasText: selected }).first().waitFor()
  await btn('通过并推送提议', review).click()
  await btn('确认推送', review).waitFor()
  await b('reply', { id: topic.id, body: '另一个批次应重新处理。' })
  await review.getByText(/空间讨论已变化/).waitFor()
  assert.equal(await btn('确认推送', review).count(), 0)
  assert.ok(await btn('通过并推送提议', review).isDisabled())
  await review.getByRole('checkbox', { name: /空间讨论已变化/ }).check()
  await btn('通过并推送提议', review).click()
  await btn('确认推送', review).click()
  await review.waitFor({ state: 'detached' })
  const posted = (await state()).proposals.find((p) => p.note === '整理空间讨论')
  assert.equal(git('show', posted.branch + ':rules.md'), '# 接口约定\n\n' + selected)
  assert.ok(!git('show', posted.branch).includes(topic.id))
  const postSource = await act('questionSource', { id: topic.id })
  const snapshot = (await state()).knowledge
  const newPath = 'batch-retry.md'
  const publication = await act('propose', {
    path: newPath,
    createOnly: true,
    base: snapshot.head,
    sourceId: snapshot.sourceId,
    question: { id: topic.id, stamp: postSource.stamp },
    content: selected + '\n',
  })
  await act('approve', {
    id: publication.id,
    revision: publication.revision,
    base: publication.base,
    reviewedAnswers: postSource.stamp,
  })
  assert.deepEqual((await act('publishedLinks')).items, [])
  git('merge', '--ff-only', publication.branch)
  await act('gitSync')
  await page.locator('.nav').getByTitle('项目知识', { exact: true }).click()
  await page.locator('.kb-linkNotice').click()
  await page.locator('.kb-task').filter({ hasText: newPath }).click()
  await btn('关联到原空间', review).click()
  await btn('确认关联', review).waitFor()
  await snap('link-published')
  const currentRefs = async () => (await state()).spaces.find((s) => s.id === spaceId).refs
  assert.deepEqual(await currentRefs(), ['rules.md'])
  await btn('取消', review.locator('.kb-publishedLink')).click()
  await btn('关联到原空间', review).click()
  await b('reply', { id: topic.id, body: '批次必须属于同一项目。' })
  await review
    .locator('.kb-publishedLink')
    .getByText(/原讨论有新回复/)
    .waitFor()
  assert.equal(await btn('确认关联', review).count(), 0)
  await btn('关联到原空间', review).click()
  await btn('确认关联', review).click()
  await review.getByText(/已关联到 #/).waitFor()
  assert.deepEqual(await currentRefs(), [newPath, 'rules.md'])
  assert.deepEqual((await act('publishedLinks')).items, [])
  const brief = await a('space_brief', { spaceId })
  assert.deepEqual(
    brief.knowledge.references.find((r) => r.path === newPath),
    { path: newPath, state: 'unread' },
  )
  await page.keyboard.press('Escape')
  const extra = await act('send', { to: api, kind: 'ask', spaceId, body: '导出记录包含哪些字段？' })
  await b('check_inbox')
  await act('send', {
    to: api,
    kind: 'reply',
    parentId: extra.id,
    spaceId,
    body: '尤其是提交时间和批次编号。',
  })
  await inbox()
  await tab('跟进').click()
  await row('导出记录').click()
  await text('追问待查收').waitFor()
  await recovery.waitFor()
  await b('check_inbox')
  await text('追问已查收').waitFor()
  assert.equal(await recovery.count(), 0)
  assert.equal((await find(extra.id)).answeredAt, undefined)
  assert.deepEqual(errors, [])
})
