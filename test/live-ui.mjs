// Browser + disposable project + actual stdio bridge. The simulated hosts
// never open a model or queue anything in an installed CLI.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { openGateway } from '../gateway/index.mjs'
import { isolatedProfile } from './host-fixture.mjs'

async function simulate(config, profile, cleanup, name = 'KudeFixture') {
  const { args } = JSON.parse(config).mcpServers.kude
  const child = spawn(process.execPath, args, {
    windowsHide: true,
    cwd: profile.cwd,
    env: profile.env,
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const lines = createInterface({ input: child.stdout })
  const notices = []
  const calls = new Map()
  let seq = 0
  const close = async () => {
    if (child.exitCode !== null || child.signalCode) return
    const done = once(child, 'exit')
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 2500)
    await done
    clearTimeout(timer)
  }
  cleanup.push(close)
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    if (message.method === 'notifications/claude/channel') notices.push(message)
    else calls.get(message.id)?.(message)
  })
  const send = (method, params, id) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n')
  const rpc = async (method, params) => {
    const id = ++seq
    const reply = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('Bridge timed out on ' + method)), 8000)
      calls.set(id, (value) => {
        clearTimeout(timeout)
        calls.delete(id)
        resolve(value)
      })
      send(method, params, id)
    })
    assert.ifError(reply.error)
    return reply.result
  }
  const { capabilities } = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name, version: '1' },
  })
  send('notifications/initialized', {})
  return { close, rpc, notices, capabilities }
}

test('消息提醒要求明确确认并限定一个来源，宿主投递和实际处理分别呈现', async (t) => {
  const profile = isolatedProfile(t)
  // Candidate discovery only checks for a file. Give the bridge a private
  // search path with a non-executable placeholder, never an installed CLI.
  for (const k of Object.keys(profile.env)) if (k.toUpperCase() === 'PATH') delete profile.env[k]
  profile.env.PATH = profile.cwd
  const shutdown = []
  let g, browser
  t.after(async () => {
    await browser?.close()
    await Promise.all(shutdown.map((close) => close()))
    await g?.close()
    profile.cleanup()
  })
  const folder = 'artifacts/live-v9'
  await writeFile(join(profile.cwd, process.platform === 'win32' ? 'codex.exe' : 'codex'), '', {
    mode: 0o600,
    flag: 'wx',
  })
  await mkdir(folder, { recursive: true })
  const bundle = await build({ build: { write: false }, logLevel: 'error' })
  const files = new Map(bundle.output.map((item) => [item.fileName, item.code ?? item.source]))
  g = await openGateway({ dir: join(profile.root, 'gateway'), demo: false })
  const { id: projectId } = await g.action('createProject', { name: '开发者平台', owner: '小林' })
  const act = (op, data = {}) => g.action(op, { ...data, projectId })
  const { project, spaces } = await act('state')
  const general = spaces[0].id
  const { id: room } = await act('createSpace', { name: 'API 密钥轮换' })
  const add = async (name, host, spaceIds = [room]) => (await act('addAgent', { name, host, spaceIds })).id
  const claude = await add('控制台', 'Claude Code')
  const codex = await add('密钥服务', 'Codex')
  const paused = await add('验收', 'Other')
  await act('setAgent', { id: paused, paused: true })
  const curator = await add('目录维护', 'Other', [general])
  const binding = await act('binding', { id: claude })
  const state = async (id) => (await act('state')).agents.find((a) => a.id === id)
  browser = await chromium.launch({
    headless: true,
    channel: process.env.WORKSPACE_BROWSER || 'msedge',
    args: ['--disable-lcd-text'],
  })
  const desktop = { width: 1360, height: 840 }
  const page = await browser.newPage({ viewport: desktop, reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', (error) => {
    errors.push(error.message)
    t.diagnostic(error.message)
  })
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== g.origin) return route.abort()
    if (url.pathname === '/api') return route.continue()
    const file = url.pathname.slice(1) || 'index.html'
    const body = files.get(file)
    if (!body) return route.fulfill({ status: 404 })
    const type = file.endsWith('.html')
      ? 'text/html'
      : file.endsWith('.css')
        ? 'text/css'
        : 'application/javascript'
    return route.fulfill({ body, contentType: type + '; charset=utf-8' })
  })
  // Inspect the value that would be copied without touching the user's clipboard.
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (value) => {
          window.copied = value
        },
      },
    }),
  )
  const snap = async (name, target = page) => {
    await page.mouse.move(1, 1)
    await target.screenshot({ path: folder + '/' + name + '.png', animations: 'disabled' })
  }
  const modal = page.getByRole('dialog')
  const btn = (name, scope = modal) => scope.getByRole('button', { name, exact: true })
  const row = (label) => page.locator('.agentRow').filter({ hasText: label })
  const recipient = row('控制台')
  const bell = recipient.locator('.agentBell')
  const close = async () => {
    await page.keyboard.press('Escape')
    await modal.waitFor({ state: 'hidden' })
  }
  await page.goto(g.url)
  await page.locator('.nav').getByTitle('项目 Agent', { exact: true }).click()
  await btn('接入配置', recipient).click()
  const options = modal.locator('.channelOptions')
  const disclosure = options.locator('button[aria-expanded]')
  const check = modal.getByLabel('我了解上述影响，显示实验命令')
  const code = modal.locator('.codeBlock pre').first()
  await disclosure.waitFor()
  assert.equal(await code.innerText(), binding.claude)
  assert.ok(!(await modal.textContent()).includes('--dangerously-load-development-channels'))
  await disclosure.click()
  assert.equal(await check.isChecked(), false)
  assert.equal(await btn('复制实验命令').count(), 0)
  await snap('preview', options)
  await check.check()
  await btn('复制实验命令').click()
  assert.equal(await page.evaluate(() => window.copied), binding.claudeLive)
  assert.match(binding.claudeLive, /--dangerously-load-development-channels server:kude$/)
  assert.ok(!binding.claudeLive.includes('--resume'))
  const resume = modal.getByLabel('继续使用已有会话')
  await resume.check()
  assert.equal(await options.count(), 0)
  assert.match(await code.innerText(), /claude --resume --mcp-config/)
  await resume.uncheck()
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'false')
  await btn('JSON').click()
  assert.deepEqual(JSON.parse(await code.innerText()), JSON.parse(binding.config))
  assert.equal(await options.count(), 0)
  await close()

  const normal = await simulate(binding.config, profile, shutdown)
  assert.equal(normal.capabilities.experimental?.['claude/channel'], undefined)
  await recipient.getByText('在线', { exact: true }).waitFor()
  assert.equal(await bell.count(), 0)
  await normal.close()
  await recipient.getByText('离线', { exact: true }).waitFor()
  const host = await simulate(binding.liveConfig, profile, shutdown)
  assert.deepEqual(host.capabilities.experimental, { 'claude/channel': {} })
  await bell.click()
  const roomField = modal.locator('.noticeRoom bdi')
  const sender = modal.getByRole('combobox', { name: '提醒来源' })
  const confirm = modal.getByLabel('我信任所选发件人，同意仅提醒下一批')
  const arm = btn('仅提醒下一批')
  const stop = btn('停止提醒')
  const select = async (id) => {
    assert.equal(await roomField.innerText(), 'API 密钥轮换')
    await sender.selectOption(id)
    await confirm.check()
  }
  assert.ok(await arm.isDisabled())
  assert.equal(await sender.inputValue(), '')
  assert.equal(await modal.getByRole('combobox', { name: '协作空间' }).count(), 0)
  await select(codex)
  const optionsInScope = await sender.locator('option').evaluateAll((rows) => rows.map((row) => row.value))
  assert.deepEqual(new Set(optionsInScope), new Set(['', project.humanId, codex]))
  await sender.selectOption(project.humanId)
  assert.equal(await confirm.isChecked(), false)
  assert.ok(await arm.isDisabled())
  await confirm.check()
  await sender.selectOption('')
  assert.equal(await sender.inputValue(), '')
  assert.equal(await confirm.isChecked(), false)
  await select(codex)
  await snap('confirm')
  await btn('限时多次').click()
  await modal.getByLabel(/我信任所选发件人，同意在/).check()
  await snap('window')
  await btn('单次提醒').click()
  assert.ok(await arm.isDisabled())
  await confirm.check()
  await arm.click()
  await stop.waitFor()
  const first = (await state(claude)).live
  assert.equal(first.armed, true)
  assert.equal(first.senderId, codex)
  assert.equal(first.spaceId, room)
  assert.ok(first.expiresAt > Date.now() + 540000 && first.expiresAt <= Date.now() + 600000)
  await snap('armed')
  await stop.click()
  await modal.getByText(/已停止提醒/).waitFor()
  assert.equal((await state(claude)).live.armed, false)
  await select(project.humanId)
  await arm.click()
  await stop.waitFor()
  const ask = (spaceId, body) => act('send', { kind: 'ask', to: claude, spaceId, body })
  await assert.rejects(ask(general, '这周控制台有哪些变更要写进更新日志？'), /空间/)
  await act('send', { kind: 'ask', to: curator, spaceId: general, body: '这周有哪些变更要写进更新日志？' })
  await delay(180)
  assert.equal(host.notices.length, 0)
  assert.equal((await state(claude)).live.armed, true)
  const body = '轮换进度显示在哪里？'
  const m = await ask(room, body)
  await modal.getByText(/已尝试发出一次提示/).waitFor()
  await ask(room, '什么时候显示「确认切换」按钮？')
  await delay(150)
  assert.equal(host.notices.length, 1)
  const payload = JSON.stringify(host.notices[0])
  for (const secret of [m.id, claude, room, projectId, project.humanId, body, '控制台', '小林'])
    assert.ok(!payload.includes(secret))
  const original = (await act('state')).messages.find((r) => r.id === m.id)
  assert.equal(original.status, 'delivered')
  assert.ok(!original.acceptedBy && !original.answerId)
  assert.equal((await state(claude)).live.state, 'sent')
  await snap('sent')
  await close()
  await recipient.locator('.profileBtn').click()
  await btn('消息提醒').click()
  await select(project.humanId)
  await host.close()
  await modal.getByText(/连接已断开/).waitFor()
  const host2 = await simulate(binding.liveConfig, profile, shutdown)
  await arm.waitFor()
  assert.ok(await arm.isDisabled())
  assert.notEqual((await state(claude)).live.session, first.session)
  assert.equal(await sender.inputValue(), '')
  await btn('返回').click()
  await btn('查看接入配置').click()
  await btn('消息提醒').click()
  await select(project.humanId)
  await page.setViewportSize({ width: 390, height: 810 })
  assert.ok(await modal.evaluate((d) => d.scrollWidth <= d.clientWidth))
  await snap('narrow')
  await close()
  await page.setViewportSize(desktop)

  // An authenticated peer, without a Codex thread or a permit. Only the
  // simulated Claude receiver is allowed to get this question's notification.
  const codexConfig = await act('binding', { id: codex })
  const peer = await simulate(codexConfig.config, profile, shutdown)
  const tool = async (client, name, args) => {
    const result = await client.rpc('tools/call', { name, arguments: args })
    assert.ok(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  const firstAsk = await tool(host2, 'ask', {
    spaceId: room,
    to: codex,
    body: '创建新密钥后，旧密钥还有效吗？',
  })
  const otherAsk = await tool(host2, 'ask', { spaceId: room, to: codex, body: '异步通知的重试间隔是多久？' })
  await page.locator('.nav').getByTitle('工作台', { exact: true }).click()
  await page.locator('.hubBar').getByTitle('待办与跟进', { exact: true }).click()
  await page.locator('.inboxTabs button').filter({ hasText: '跟进' }).click()
  await page.locator('.inboxRows button.task').filter({ hasText: '创建新密钥后' }).click()
  const preview = page.locator('.inboxPreview')
  await btn('只等这条回复', preview).click()
  await modal.getByText('创建新密钥后，旧密钥还有效吗？').waitFor()
  assert.equal(await modal.getByRole('combobox').count(), 0)
  assert.equal(await btn('限时多次').count(), 0)
  assert.ok(await btn('只等这条回复').isDisabled())
  await modal.getByLabel('我信任该发件人，同意只提醒这条回复').check()
  await snap('question')
  await btn('只等这条回复').click()
  await stop.waitFor()
  assert.equal((await state(claude)).live.questionId, firstAsk.id)
  await close()
  await btn('查看消息提醒', preview).click()
  await modal.getByText('仅等待此问题的下一条直接回复').waitFor()
  await tool(peer, 'reply', { id: otherAsk.id, body: '每五分钟重试一次。' })
  await delay(480)
  assert.equal(host2.notices.length, 0)
  assert.equal((await state(claude)).live.armed, true)
  const correct = await tool(peer, 'reply', {
    id: firstAsk.id,
    body: '旧密钥仍有效，确认切换后才开始停用流程。',
  })
  await modal.getByText(/已尝试发出一次提示/).waitFor()
  assert.equal(host2.notices.length, 1)
  assert.deepEqual(host2.notices[0], host.notices[0])
  const batch = await tool(host2, 'check_inbox', { triggeredOnly: true })
  await modal.getByText(/本次查收返回了 1 条消息/).waitFor()
  assert.deepEqual(
    batch.map((row) => row.id),
    [correct.id],
  )
  await modal.getByText(/此问题已经收到回复/).waitFor()
  assert.equal(await btn('只等这条回复').count(), 0)
  assert.equal(await arm.count(), 0)
  await close()
  await preview.getByText('旧密钥仍有效，确认切换后才开始停用流程。', { exact: false }).waitFor()
  assert.equal(await page.locator('.inboxTabs button.current').innerText(), '处理记录')
  await page.locator('.inboxTabs button').filter({ hasText: '跟进' }).click()
  const ownerQuestion = await tool(host2, 'ask', {
    spaceId: room,
    to: codex,
    body: '批量切换失败时，要回滚已完成的操作吗？',
  })
  await page.locator('.inboxRows button.task').filter({ hasText: '批量切换失败' }).click()
  await btn('只等这条回复', preview).click()
  const alsoOwner = modal.getByLabel(/我代答时，也提醒提问会话/)
  assert.equal(await alsoOwner.isChecked(), false)
  await modal.getByLabel('我信任该发件人，同意只提醒这条回复').check()
  await alsoOwner.check()
  assert.ok(await btn('只等这条回复').isDisabled())
  await modal.getByLabel(/我同意两者中先收到/).check()
  await page.setViewportSize({ width: 320, height: 640 })
  await fits()
  await page.setViewportSize(desktop)
  await snap('owner-reply')
  await btn('只等这条回复').click()
  await stop.waitFor()
  assert.equal((await state(claude)).live.replyOwnerId, project.humanId)
  await tool(peer, 'refer_question', { id: ownerQuestion.id, note: '接口允许局部重试' })
  const personal = await act('send', {
    kind: 'reply',
    spaceId: room,
    to: claude,
    parentId: ownerQuestion.id,
    body: '保留成功项。',
  })
  await modal.getByText(/已尝试发出一次提示/).waitFor()
  const replyArgs = JSON.parse(host2.notices.at(-1).params.content.match(/\{[^{}]*"noticeId"[^{}]*\}/)[0])
  assert.deepEqual(
    (await tool(host2, 'check_inbox', replyArgs)).map((m) => m.id),
    [personal.id],
  )
  await close()
  await page.locator('.nav').getByTitle('API 密钥轮换', { exact: true }).click()
  await page.getByRole('button', { name: '查看成员与会话' }).first().click()
  await page.locator('.peopleList').getByTitle('消息提醒 · 我的控制台', { exact: true }).click()
  await roomField.waitFor()
  assert.equal(await roomField.innerText(), 'API 密钥轮换')
  assert.equal(await sender.inputValue(), '')
  assert.ok(await arm.isDisabled())
  // Only sender-based grants may repeat. Changing any parameter or the
  // sender invalidates the previous confirmation, even after switching back.
  const repeat = btn('限时多次')
  const enable = btn('开启限时提醒')
  const allow = modal.getByLabel(/我信任所选发件人，同意在/)
  const minutes = modal.getByLabel('有效时长')
  const limit = modal.getByLabel('次数上限')
  const gap = modal.getByLabel('最短间隔')
  assert.equal(await btn('单次提醒').getAttribute('aria-pressed'), 'true')
  await sender.selectOption(codex)
  await confirm.check()
  await repeat.click()
  assert.ok(await enable.isDisabled())
  assert.equal(await minutes.inputValue(), '120')
  assert.equal(await limit.inputValue(), '3')
  assert.equal(await gap.inputValue(), '5')
  for (const [field, value] of [
    [minutes, '30'],
    [limit, '5'],
    [gap, '15'],
    [sender, project.humanId],
  ]) {
    await allow.check()
    await field.selectOption(value)
    assert.equal(await allow.isChecked(), false)
    assert.ok(await enable.isDisabled())
  }
  await modal.getByText(/有效期内最多可提醒 2 次/).waitFor()
  await sender.selectOption(codex)
  await allow.check()
  await btn('单次提醒').click()
  assert.ok(await arm.isDisabled())
  await repeat.click()
  assert.equal(await allow.isChecked(), false)
  await allow.check()
  await act('setAgent', { id: codex, name: '轮换接口' })
  await sender.locator('option').filter({ hasText: '轮换接口' }).waitFor({ state: 'attached' })
  assert.equal(await allow.isChecked(), false)
  await act('setAgent', { id: codex, name: '密钥服务' })
  await sender.locator('option').filter({ hasText: '密钥服务' }).waitFor({ state: 'attached' })
  assert.equal(await allow.isChecked(), false)
  await allow.check()
  await page.setViewportSize({ width: 390, height: 810 })
  async function fits() {
    assert.ok(
      await modal.evaluate((d) =>
        [d, d.querySelector('.noticeBody')].every((el) => el.scrollWidth <= el.clientWidth),
      ),
    )
  }
  await fits()
  await snap('window-narrow')
  await page.setViewportSize({ width: 320, height: 640 })
  await fits()
  await page.setViewportSize(desktop)
  await limit.selectOption('5')
  await gap.selectOption('1')
  await minutes.selectOption('30')
  await allow.check()
  await enable.click()
  await modal.getByText('等待新问题或首次答复').waitFor()
  const active = (await state(claude)).live
  assert.deepEqual(active.window, { minutes: 30, limit: 5, gapMinutes: 1 })
  assert.equal(active.used, 0)
  assert.equal(active.senderId, codex)
  assert.equal(active.spaceId, room)
  await close()
  await page.locator('.nav').getByTitle('项目 Agent', { exact: true }).click()
  const filter = page.locator('.agentFilters button').filter({ hasText: '提醒中' })
  await filter.click()
  assert.equal(await page.locator('.agentRow').count(), 1)
  await bell.click()
  await stop.waitFor()
  assert.equal(await modal.getByRole('combobox').count(), 0)
  const newAsk = await tool(peer, 'ask', { spaceId: room, to: claude, body: '切换失败时显示哪个入口？' })
  await modal.getByText('等待本批查收').waitFor()
  await modal.getByText('已用 1 / 5 次').waitFor()
  assert.equal(host2.notices.length, 3)
  const hint = host2.notices.at(-1).params.content
  assert.ok(!hint.includes(newAsk.id) && !hint.includes('切换失败'))
  const args = JSON.parse(hint.match(/\{"triggeredOnly":true,"noticeId":"[^"]+"\}/)[0])
  assert.deepEqual(await tool(host2, 'check_inbox', { triggeredOnly: true }), [])
  assert.equal((await state(claude)).live.fetchedAt, null)
  await snap('watching')
  const rows = await tool(host2, 'check_inbox', args)
  assert.deepEqual(
    rows.map((row) => row.id),
    [newAsk.id],
  )
  await modal.getByText('提醒间隔中').waitFor()
  await modal.getByText(/上次查收返回了 1 条消息/).waitFor()
  const current = (await state(claude)).live
  assert.equal(current.nextAt, current.lastAt + 60_000)
  await snap('cooldown')
  await page.setViewportSize({ width: 320, height: 640 })
  await fits()
  await page.setViewportSize(desktop)
  await stop.click()
  await modal.getByText(/已停止提醒/).waitFor()
  assert.equal((await state(claude)).live.stopReason, 'manual')
  assert.deepEqual(await tool(host2, 'check_inbox', args), [])
  assert.ok(await arm.isDisabled())
  assert.equal(await btn('单次提醒').getAttribute('aria-pressed'), 'true')
  await close()
  await page.getByText('当前范围内没有生效的提醒').waitFor()
  // Three active grants, two matching the selected room. Replacing one
  // grant while confirmation is open must invalidate the whole dialog.
  const connectExtra = async (name, sid = room) => {
    const id = await add(name, 'Claude Code', [sid])
    const config = await act('binding', { id })
    const extra = await simulate(config.liveConfig, profile, shutdown)
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await state(id)).live) return { id, extra }
      await delay(30)
    }
    assert.fail('missing MCP connection')
  }
  const review = await connectExtra('接口验收')
  const outside = await connectExtra('平台文档', general)
  const start = async (id, spaceId, window) =>
    act('armNotice', {
      id,
      spaceId,
      window,
      senderId: spaceId === general ? curator : codex,
      session: (await state(id)).live.session,
    })
  await start(claude, room, { minutes: 120, limit: 3, gapMinutes: 5 })
  const earlier = await start(review.id, room)
  await start(outside.id, general)
  await btn('停止这 3 项提醒', page).waitFor()
  await page.getByLabel('筛选协作空间').selectOption(room)
  const two = btn('停止这 2 项提醒', page)
  await two.click()
  await modal.getByText(/以下提醒/).waitFor()
  assert.equal(await modal.locator('li').count(), 2)
  assert.ok(!(await modal.innerText()).includes('平台文档'))
  await btn('取消').click()
  assert.equal((await state(claude)).live.armed, true)
  await two.click()
  await btn('确认停止').waitFor()
  await act('stopNotice', { id: review.id, session: earlier.session, grantId: earlier.grantId })
  await start(review.id, room)
  await modal.getByText(/提醒范围已变更/).waitFor()
  assert.ok(await btn('确认停止').isDisabled())
  await close()
  await two.click()
  await btn('确认停止').waitFor()
  await snap('stop-many')
  await btn('确认停止').click()
  await page.getByText('已停止 2 项提醒').waitFor()
  assert.equal((await state(claude)).live.state, 'stopped')
  assert.equal((await state(review.id)).live.state, 'stopped')
  assert.equal((await state(outside.id)).live.armed, true)
  await page.getByLabel('筛选协作空间').selectOption('')
  await row('平台文档').locator('.agentBell').click()
  await stop.waitFor()
  await act('setAgent', { id: curator, paused: true })
  await modal.getByText(/原问题或协作范围已变化/).waitFor()
  assert.equal((await state(outside.id)).live.stopReason, 'access')
  await act('setAgent', { id: curator, paused: false })
  await close()
  await review.extra.close()
  await outside.extra.close()
  await page.locator('.agentFilters button').filter({ hasText: '全部' }).click()
  // One new ask, one approved reply. Revoke the grant or hand off the
  // original question without sending a placeholder answer.
  const startAnswer = async () => {
    await bell.click()
    await select(codex)
    await btn('答复一次').click()
    const submit = btn('授权答复一次')
    assert.ok(await submit.isDisabled())
    await modal.getByLabel(/我允许向/).check()
    await page.locator('.toast').first().waitFor({ state: 'hidden' })
    await snap('answer')
    await page.setViewportSize({ width: 320, height: 640 })
    await fits()
    await page.setViewportSize(desktop)
    await submit.click()
    await modal.getByText('已授权答复下一个新问题').waitFor()
  }
  const arrive = async (body) => {
    const { id } = await tool(peer, 'ask', { spaceId: room, to: claude, body })
    await modal.getByText('已发出提示，等待会话查收').waitFor()
    const content = host2.notices.at(-1).params.content
    assert.ok(content.includes('answer_once') && !content.includes(body))
    const args = JSON.parse(content.match(/\{[^}]+\}/)[0])
    const list = await tool(host2, 'check_inbox', args)
    assert.deepEqual(
      list.map((m) => m.id),
      [id],
    )
    await modal.getByText(/等待会话选择答复或交给你/).waitFor()
    return { id, noticeId: args.noticeId }
  }
  await startAnswer()
  await btn('撤销答复授权').click()
  await modal.getByText(/已停止提醒/).waitFor()
  await close()
  await startAnswer()
  const firstResponse = await arrive('控制台用哪个时区显示失效时间？')
  await tool(host2, 'answer_once', { ...firstResponse, body: '按浏览器本地时区显示。' })
  await modal.getByText(/已提交一条答复/).waitFor()
  await snap('answered')
  await close()
  await startAnswer()
  const business = await arrive('确认切换后，旧密钥是否保留 24 小时？')
  await tool(host2, 'answer_once', { ...business, needsOwner: true })
  await btn('去待办与跟进处理').click()
  await preview.getByText(/收件会话已请你判断/).waitFor()
  await preview.locator('textarea').waitFor()
  await snap('handoff')
  await page.locator('.nav').getByTitle('工作台', { exact: true }).click()
  await page.locator('.projectHome .homeTitle').filter({ hasText: '协作空间' }).click()
  await page.locator('.indexRow').filter({ hasText: 'API 密钥轮换' }).click()
  const pending = page.locator('.briefItem').filter({ hasText: '确认切换后，旧密钥是否保留 24 小时？' })
  await pending.getByText('待人判断', { exact: true }).waitFor()
  await pending.click()
  await preview.getByText(/收件会话已请你判断/).waitFor()
  await host2.close()
  await peer.close()
  await page.locator('.nav').getByTitle('项目 Agent', { exact: true }).click()
  await row('密钥服务').getByText('离线', { exact: true }).waitFor()

  // Fake Codex handshake and thread metadata only. No new inbound message
  // follows this connection. Stop the permit before closing the client.
  const cx = await simulate(codexConfig.config, profile, shutdown, 'codex-mcp-client')
  await row('密钥服务').getByText('待核对线程', { exact: true }).waitFor()
  const threadId = randomUUID()
  const result = await cx.rpc('tools/call', {
    name: 'project_context',
    arguments: {},
    _meta: { threadId, 'x-codex-turn-metadata': { thread_id: threadId } },
  })
  assert.ok(!result.isError)
  await row('密钥服务').locator('.agentBell').click()
  await modal.getByText(threadId.slice(-8), { exact: true }).waitFor()
  assert.ok(!(await modal.textContent()).includes(threadId))
  await select(project.humanId)
  await arm.click()
  await stop.waitFor()
  await snap('codex')
  await stop.click()
  await modal.getByText(/已停止提醒/).waitFor()
  assert.equal((await state(codex)).live.state, 'stopped')
  await close()
  const conflict = await cx.rpc('tools/call', {
    name: 'check_inbox',
    arguments: {},
    _meta: { threadId: randomUUID() },
  })
  assert.ok(conflict.isError)
  await row('密钥服务').getByText('线程不符', { exact: true }).waitFor()
  await btn('接入配置', row('密钥服务')).click()
  await modal.getByText('线程核对失败').waitFor()
  assert.ok((await resume.isChecked()) && (await resume.isDisabled()))
  assert.match(await code.innerText(), / resume$/)
  assert.equal(await btn('Claude Code').count(), 0)
  await snap('binding')
  await close()

  // Two fresh identities. No CLI, editor, real thread or real clipboard is used.
  // Only the bundled helper runs, with a synthetic thread ID and an isolated home.
  const pairingFits = async () => {
    assert.ok(
      await modal.evaluate((d) =>
        [d, d.querySelector('.agentBinding'), d.querySelector('.pairCurrent')].every(
          (el) => el.scrollWidth <= el.clientWidth + 1,
        ),
      ),
    )
  }
  const disposable = await add('轮换审批', 'Claude Code')
  const cancelRow = row('轮换审批')
  await btn('接入配置', cancelRow).click()
  await btn('生成接入指令').click()
  await btn('复制接入指令').waitFor()
  const temporary = (await state(disposable)).pairing
  assert.ok(temporary.code && temporary.expiresAt > Date.now())
  assert.equal(await btn('确认接入').count(), 0)
  await close()
  await btn('继续配对', cancelRow).click()
  await btn('复制接入指令').click()
  assert.equal(await page.evaluate(() => window.copied), temporary.prompt)
  await btn('取消配对').click()
  await btn('生成接入指令').waitFor()
  assert.ok(!(await state(disposable)).pairing)
  await close()

  const nativeId = await add('密钥状态', 'Codex')
  const nativeRow = row('密钥状态')
  await btn('接入配置', nativeRow).click()
  await btn('生成接入指令').click()
  await btn('复制接入指令').waitFor()
  assert.equal(await btn('JSON').count(), 0)
  await page.locator('.toast').first().waitFor({ state: 'hidden' })
  await snap('native-setup')
  const ticket = (await state(nativeId)).pairing
  await btn('复制接入指令').click()
  assert.equal(await page.evaluate(() => window.copied), ticket.prompt)
  assert.doesNotMatch(ticket.prompt, /grant\.json|--resume|Bearer |mcp\.json/)
  await page.setViewportSize({ width: 320, height: 640 })
  await modal.locator('.pairPrompt summary').click()
  await pairingFits()
  await modal.locator('.pairPrompt summary').click()
  await page.setViewportSize(desktop)
  const originalId = randomUUID()
  const entry = [
    resolve('gateway/session.mjs'),
    join(profile.root, 'gateway', 'pairings', ticket.code + '.json'),
  ]
  const optionsNative = {
    env: { ...profile.env, CODEX_THREAD_ID: originalId },
    cwd: profile.cwd,
    windowsHide: true,
  }
  await promisify(execFile)(process.execPath, [...entry, 'join'], { ...optionsNative, timeout: 8000 })
  await btn('确认接入').waitFor()
  await modal.getByText(originalId.slice(-8), { exact: true }).waitFor()
  assert.ok(!(await modal.textContent()).includes(originalId))
  assert.equal(await btn('复制协作指令').count(), 0)
  await snap('native-confirm')
  await btn('确认接入').click()
  await btn('复制协作指令').waitFor()
  await snap('native-active')
  await btn('复制协作指令').click()
  const paired = (await state(nativeId)).nativeSession
  assert.equal(await page.evaluate(() => window.copied), paired.prompt)
  assert.doesNotMatch(paired.prompt, /grant\.json|--resume|Bearer |mcp\.json/)
  await modal.locator('.pairListen > summary').click()
  await btn('复制监听指令').click()
  assert.equal(await page.evaluate(() => window.copied), paired.listenPrompt)
  assert.equal(await btn('复制推送指令').count(), 0)
  await page.setViewportSize({ width: 320, height: 640 })
  await pairingFits()
  await snap('native-narrow')
  await page.setViewportSize(desktop)
  await close()
  await btn('管理配对', nativeRow).click()
  const watch = spawn(process.execPath, [...entry, 'listen'], {
    ...optionsNative,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  let delivery = ''
  watch.stdout.on('data', (bytes) => (delivery += bytes.toString()))
  const done = once(watch, 'exit')
  shutdown.push(async () => {
    if (watch.exitCode === null && !watch.signalCode) watch.kill()
    await done
  })
  await btn('消息提醒').click()
  await select(claude)
  assert.equal(await btn('限时多次').count(), 0)
  await btn('答复一次').click()
  assert.ok(await btn('授权答复一次').isDisabled())
  await modal.getByLabel(/我允许向/).check()
  await snap('native-alert')
  await btn('授权答复一次').click()
  await btn('撤销答复授权').waitFor()
  const asking = await simulate(binding.config, profile, shutdown)
  const incoming = await tool(asking, 'ask', {
    spaceId: room,
    to: nativeId,
    body: '是否返回旧密钥的失效时间？',
  })
  await modal.getByText(/等待会话选择答复或交给你/).waitFor()
  await btn('撤销答复授权').waitFor()
  await done
  const nativeBatch = JSON.parse(delivery)
  assert.equal(nativeBatch.items[0].id, incoming.id)
  assert.equal(nativeBatch.answerOnce, true)
  await promisify(execFile)(
    process.execPath,
    [
      ...entry,
      'answer_once',
      '--id',
      incoming.id,
      '--noticeId',
      nativeBatch.noticeId,
      '--body',
      '会返回失效时间。',
    ],
    { ...optionsNative, timeout: 8000 },
  )
  await modal.getByText(/已提交一条答复/).waitFor()
  assert.equal((await tool(asking, 'wait_for_reply', { id: incoming.id })).response.body, '会返回失效时间。')
  await btn('返回').click()
  await btn('断开配对').click()
  await btn('确认断开').click()
  await btn('生成接入指令').waitFor()
  assert.ok(!(await state(nativeId)).nativeSession)
  await close()
  await act('createSpace', { name: '审计日志' })
  await page.locator('.nav').getByTitle('审计日志', { exact: true }).click()
  await page.locator('.firstRun .manualEntry summary').click()
  await btn('手动配对', page.locator('.firstRun')).click()
  await btn('Claude Code').click()
  await modal.getByPlaceholder('例如，邀请页面').fill('审计服务')
  await modal.getByPlaceholder('例如，处理加入团队时的页面提示').fill('记录轮换操作')
  await btn('创建身份并生成指令').click()
  await btn('复制接入指令').waitFor()
  assert.equal(await btn('JSON').count(), 0)
  await btn('取消配对').click()
  await btn('生成接入指令').waitFor()
  assert.deepEqual(errors, [])
})
