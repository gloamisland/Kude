// Real room UI, loopback relay and Harness extension. Only the host and model responses are fixtures.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { isolatedProfile } from './host-fixture.mjs'
import { openGateway } from '../gateway/index.mjs'
import { createRelay } from '../relay/server.mjs'
import driver from '../sdk/template/driver.mjs'
import { defineDriver } from '../sdk/index.mjs'
import { pluginById } from '../gateway/plugins.mjs'
import { connect } from '../plugins/agents/deepseek-harness/index.mjs'
import { localOffers } from '../sdk/host.mjs'

async function verifyBubbles(page, all = false) {
  const actual = await page.locator('.msg.chatMessage:has(.msgBody)').evaluateAll((rows) =>
    rows.map((row) => {
      const body = row.querySelector('.msgBody'),
        byline = row.querySelector('.messageAuthor'),
        portrait = byline.querySelector('.avatar.user'),
        plugin = byline.querySelector('.avatar.session'),
        owner = byline.querySelector('.messageOwner')
      const css = getComputedStyle(body),
        box = body.getBoundingClientRect(),
        head = byline.getBoundingClientRect(),
        face = (portrait || plugin).getBoundingClientRect(),
        glyph = plugin?.querySelector('svg')?.getBoundingClientRect()
      return {
        kind: row.dataset.speaker,
        side: row.dataset.side,
        initial: portrait?.textContent,
        owner: owner?.textContent,
        single: byline.querySelectorAll('.avatar').length,
        nameWeight: Number(getComputedStyle(byline.querySelector('strong')).fontWeight),
        ownerWeight: owner && Number(getComputedStyle(owner).fontWeight),
        fill: css.backgroundColor,
        outline: css.boxShadow,
        shape: [css.padding, css.borderRadius, css.fontSize, css.lineHeight, css.borderWidth].join('/'),
        alignment: css.textAlign,
        edge: row.dataset.side === 'outgoing' ? box.right - head.right : box.left - head.left,
        contour: getComputedStyle(portrait || plugin).clipPath,
        inside:
          glyph &&
          glyph.left >= face.left &&
          glyph.right <= face.right &&
          glyph.top >= face.top &&
          glyph.bottom <= face.bottom,
        fits: row.scrollWidth <= row.clientWidth + 1,
      }
    }),
  )
  assert.ok(actual.length)
  if (all) {
    assert.equal(new Set(actual.map((v) => v.kind + v.side)).size, 4)
    assert.equal(new Set(actual.map((v) => v.fill)).size, 4)
    for (const side of ['incoming', 'outgoing']) {
      const pair = actual.filter((v) => v.side === side)
      for (const row of pair) {
        if (row.kind === 'agent') assert.equal(row.owner, side === 'incoming' ? 'Alex的' : '我的')
        else assert.equal(row.initial, side === 'incoming' ? 'A' : 'S')
      }
    }
  }
  assert.equal(new Set(actual.map((v) => v.shape)).size, 1)
  assert.equal(new Set(actual.map((v) => v.nameWeight)).size, 1)
  for (const row of actual) {
    assert.notEqual(row.fill, 'rgba(0, 0, 0, 0)')
    assert.ok(row.nameWeight >= 600)
    if (row.kind === 'agent') {
      assert.ok(row.ownerWeight > 0 && row.ownerWeight < row.nameWeight)
      assert.equal(row.single, 1)
      assert.equal(row.contour, 'none')
      assert.ok(row.inside, JSON.stringify(row))
      assert.ok(row.outline.includes('inset'))
    } else {
      assert.equal(row.single, 1)
      assert.equal(row.outline, 'none')
    }
    assert.ok(row.fits && Math.abs(row.edge) < 2, JSON.stringify(row))
    assert.equal(row.alignment, row.side === 'outgoing' ? 'right' : 'start')
  }
}

test('空间对话 · 跨成员 @、原讨论追问、私聊与普通消息隔离', async (t) => {
  const { root, cleanup } = isolatedProfile()
  const registry = join(root, 'registry')
  const adapter = driver({ defineDriver, plugin: pluginById('deepseek'), registry })
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const rooms = []
  let browser, close
  t.after(async () => {
    await browser?.close()
    await close?.()
    await Promise.all(rooms.map((r) => r.close()))
    await relay.close()
    cleanup()
  })
  const profile = async (name, adapters = {}) => {
    const g = await openGateway({ dir: join(root, name), demo: false, nativeAdapters: adapters })
    rooms.push(g)
    return g
  }
  const a = await profile('sender')
  const b = await profile('receiver', { deepseek: adapter })

  const { id: projectId } = await a.action('createProject', { name: '协作工作台', owner: 'Alex' })
  const host = (action, data = {}) => a.action(action, { projectId, ...data })
  const { invite } = await host('hostProject', { url: relay.url })
  await b.action('joinProject', { url: relay.url, owner: 'Sam', invite })
  const { spaces } = await host('state')
  const spaceId = spaces[0].id
  const act = (action, data = {}) => b.action(action, { projectId, ...data })
  const tools = new Map(),
    inbox = []
  let guidance = ''
  const agent = {
    session: { id: 'session-12345678', header: { cwd: root } },
    ctx: {
      systemPrompt: {
        section(s) {
          guidance = s.text
        },
      },
      tools: {
        register(def) {
          tools.set(def.name, def)
          return () => tools.delete(def.name)
        },
      },
    },
    followup(m) {
      inbox.push(m)
    },
  }
  close = await connect(agent, registry)
  for (const command of ['kude-dig', 'kude-update', 'kude-find', 'kude-handoff'])
    assert.ok(guidance.includes(command))
  for (const key of ['kude_request_material', 'kude_offer_material', 'kude_ask_team_once'])
    assert.ok(tools.has(key))
  assert.equal(tools.has('kude_call'), false)
  assert.match(guidance, /建议一次/)
  const beforeBind = await tools
    .get('kude_offer_material')
    .execute({ title: '初次查阅', project: '协作工作台', content: '不要自动共享。' }, { agent })
  assert.equal(JSON.parse(beforeBind).shared, false)
  const [onlyHere] = (await localOffers({ op: 'list' }, registry)).items
  assert.equal(onlyHere.host, 'deepseek')
  await localOffers({ op: 'dismiss', id: onlyHere.id }, registry)
  await close()
  await localOffers({ op: 'preference', manual: true }, registry)
  close = await connect(agent, registry)
  assert.match(guidance, /不主动建议/)
  assert.doesNotMatch(guidance, /建议一次/)
  const { sessions } = await act('discoverSessions', { spaceId })
  const {
    ids: [id],
  } = await act('bindSessions', {
    spaceId,
    items: [{ key: sessions[0].key, name: '发布助手' }],
    ownMentions: true,
    teamMentions: true,
  })
  const call = async (name, params = {}) => JSON.parse(await tools.get(name).execute(params, { agent }))
  let next = 0
  const receive = async () => {
    for (let i = 0; i < 120 && inbox.length <= next; i++) await wait(100)
    assert.equal(inbox.length, ++next)
    return call('kude_receive')
  }
  const respond = (operation, route, body) =>
    call('kude_call', { operation, argumentsJson: JSON.stringify({ ...route, body }) })
  assert.equal((await receive()).connected, true)
  assert.match(JSON.stringify(await call('kude_tools')), /prepare_handoff/)
  assert.equal((await respond('prepare_handoff', { text: '仅原会话本人查看' })).status, 'pending_review')
  const [privateNote] = (await act('state')).handoffDrafts
  assert.equal(privateNote.text, '仅原会话本人查看')
  assert.doesNotMatch(JSON.stringify(await host('state')), /仅原会话本人查看/)
  await act('dismissHandoff', { source: id, handoffId: privateNote.id })
  await mkdir('artifacts', { recursive: true })
  browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge', headless: true })
  const page = await browser.newPage({
    viewport: { width: 1260, height: 790 },
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  })
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  page.setDefaultTimeout(6000)
  await page.goto(a.url)
  await page.locator('.homeRoom').first().click()
  const btn = (name) => page.getByRole('button', { name, exact: true })
  const input = page.locator('#compose')
  const send = async (text) => {
    await input.fill(text)
    await btn('发送消息').click()
    await page.waitForFunction(() => document.querySelector('#compose')?.value === '')
  }
  const shot = async (name) => {
    await page.mouse.move(1, 1)
    await page.screenshot({ path: 'artifacts/chat-' + name + '.png', animations: 'disabled' })
  }
  await input.waitFor()
  await send('这周的发布说明在这里一起过一下。')
  await input.press('Shift+Digit2')
  await page.locator('.targets input').fill('@Sam的发布助手')
  await page.locator('.targets button[aria-pressed]').waitFor()
  await shot('picker')
  await page.locator('.targets input').press('Enter')
  await input.fill('这版有哪些变化？')
  assert.equal(await btn('改为定向提问').count(), 0)
  await shot('compose')
  await send('这版有哪些变化？')
  const [m] = await receive()
  assert.equal(m.body, '这版有哪些变化？')
  assert.equal(m.replyRoute, undefined)
  assert.equal(m.spaceReply.id, m.id)
  const reply = '现在可以直接在讨论里 @ 会话。回复留在这里，其他参与者也能接着聊。'
  const first = await respond('reply', m.spaceReply, reply)
  const answer = page.locator('[data-message="' + first.id + '"]')
  await answer.getByText(reply).waitFor()
  assert.equal((await respond('reply', m.spaceReply, reply)).replayed, true)
  await answer.hover()
  await answer.getByTitle('打开讨论串并回复').click()
  await page
    .locator('.mentionDraft')
    .getByText(/发布助手/)
    .waitFor()
  await input.fill('那私聊呢？')
  await page.waitForFunction(() => !document.querySelector('.send').disabled)
  await shot('follow')
  await verifyBubbles(page)
  await send('那私聊呢？')
  const [follow] = await receive()
  assert.equal(follow.parentId, m.id)
  assert.equal(follow.spaceReply.id, follow.id)
  const nextText = '私聊单独显示。在「讨论」和「私聊」之间切换时，草稿和附件也会分开保留。'
  await respond('reply', follow.spaceReply, nextText)
  await page.getByText(nextText, { exact: true }).waitFor()
  await page.locator('#backToRoom').click()
  await page.locator('.roomTabs').waitFor()
  await send('好，这两条都放进发布说明。')
  await page.getByText('好，这两条都放进发布说明。').waitFor()
  await page.locator('.mineMessage').last().locator('.sentCheck').waitFor()
  const unread = page.locator('.nav [aria-label*="条未读"]')
  await unread.waitFor({ state: 'hidden' })
  await shot('discussion')
  assert.match(await answer.locator('.msgMeta strong').innerText(), /Sam的发布助手/)
  const other = await browser.newPage({
    viewport: { width: 1260, height: 790 },
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  })
  other.setDefaultTimeout(5500)
  await other.goto(b.url)
  await other.locator('.homeRoom').first().click()
  await other.locator('.ownSession .msgMeta strong').first().waitFor()
  assert.match(await other.locator('.ownSession .msgMeta strong').first().innerText(), /我的发布助手/)
  await other.locator('#compose').fill('我再确认下手机版的效果。')
  await other.getByRole('button', { name: '发送消息', exact: true }).click()
  await other.locator('.mineMessage:not(.ownSession)').getByText('我再确认下手机版的效果。').waitFor()
  await other.screenshot({ path: 'artifacts/atlas-mine.png', animations: 'disabled' })
  await page.setViewportSize({ width: 375, height: 760 })
  await shot('narrow')
  await page.setViewportSize({ width: 1260, height: 790 })
  await input.fill('这是尚未发送的群聊草稿')
  await page.locator('.composeBar .dest').click()
  await page.locator('.targets [data-recipient="' + id + '"]').click()
  assert.equal(await input.inputValue(), '')
  await send('发我一份简短的检查清单。')
  const [dm] = await receive()
  assert.equal(dm.spaceReply, undefined)
  await btn('讨论').click()
  assert.equal(await input.inputValue(), '这是尚未发送的群聊草稿')
  await respond('reply_if_open', dm.replyRoute, '检查桌面和窄屏的布局，再试一下切换对话时草稿是否保留。')
  await unread.waitFor()
  // Stay longer than the visible-message read delay. A hidden DM must stay unread.
  await wait(850)
  assert.equal(await unread.count(), 1)
  assert.match(await btn('私聊').innerText(), /1/)
  assert.equal(await page.locator('.msgBody').filter({ hasText: '检查桌面' }).count(), 0)
  await btn('私聊').click()
  await page.locator('.msgBody').filter({ hasText: '检查桌面' }).waitFor()
  assert.equal(await page.getByText(nextText).count(), 0)
  await unread.waitFor({ state: 'hidden' })
  await shot('private')
  await verifyBubbles(page)
  const privateQuestion = page
    .locator('[data-message]')
    .filter({ hasText: '发我一份简短的检查清单。' })
    .first()
  await privateQuestion.hover()
  await privateQuestion.getByTitle('打开讨论串并回复').click()
  await page.locator('.decisionNoteLink').filter({ hasText: '整理到资料库' }).first().click()
  const origin = page.locator('.noteOrigin')
  const privateDraft = page.getByLabel('文档正文')
  assert.equal(await privateDraft.inputValue(), '')
  assert.equal(await origin.locator('.noteOriginContent').count(), 0)
  await origin.locator('summary').click()
  await origin.getByText(/检查桌面和窄屏/).waitFor()
  assert.equal(await privateDraft.inputValue(), '')
  await shot('private-review')
  await origin.locator('summary').click()
  await origin.locator('.noteOriginContent').waitFor({ state: 'detached' })
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /^返回私聊 · / }).click()
  assert.equal(await btn('私聊').getAttribute('aria-pressed'), 'true')
  await btn('讨论').click()
  assert.equal(await input.inputValue(), '这是尚未发送的群聊草稿')
  assert.equal(await page.locator('.msgBody').filter({ hasText: '检查桌面' }).count(), 0)
  const path = '设计/排版'
  await host('library', { op: 'save', expectedTeam: true, path, content: '默认字号为 15', base: 0 })
  await host('setRefs', { spaceId, expectedRefs: [], shared: true, refs: [path] })
  for (let i = 0; i < 50; i++) {
    if ((await act('state')).spaces[0].refs?.includes(path)) break
    await wait(100)
  }
  const brief = await respond('space_brief', { spaceId })
  assert.deepEqual(brief.knowledge.paths, [path])
  const context = await respond('find_context', { spaceId, query: '排版' })
  assert.equal(context.knowledge.files[0].path, path)
  assert.equal(context.knowledge.source, 'library')
  const results = await respond('search_files', { query: '字号' })
  assert.equal(results[0]?.path, path, JSON.stringify(results))
  const doc = await respond('read_file', { path, expectedSnapshot: results[0].snapshotId })
  assert.equal(doc.content, '默认字号为 15')
  await host('library', { op: 'save', expectedTeam: true, path, content: '默认字号为 16', base: 1 })
  assert.equal((await respond('read_file', { path, version: 1 })).content, '默认字号为 15')
  await assert.rejects(respond('read_file', { path, version: 3 }))
  await assert.rejects(respond('read_file', { path, version: 1, expectedSnapshot: '2' }))
  const changes = await respond('check_updates', {})
  assert.equal(changes.changes[0]?.path, path)
  const { id: peer } = await host('addAgent', {
    name: '移动端',
    role: '界面',
    host: 'Claude Code',
    spaceIds: [spaceId],
  })
  const cfg = await host('binding', { id: peer })
  const { key } = JSON.parse(await readFile(JSON.parse(cfg.config).mcpServers.kude.args.at(-1), 'utf8'))
  const lease = randomUUID()
  async function mcp(action, name, args) {
    const r = await fetch(a.origin + '/mcp', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, lease, agentId: peer, projectId, params: { name, args } }),
    })
    const result = await r.json()
    if (!r.ok) throw Error(result.error)
    return result
  }
  await mcp('attach')
  const { audienceVersion } = await mcp('call', 'preview_post', { spaceId })
  const news = '窄屏下的私聊草稿也会保留。'
  await mcp('call', 'post_update', { spaceId, audienceVersion, body: news })
  await other.locator('.sessionTalk:not(.ownSession) .msgBody').getByText(news).waitFor()
  await other.waitForTimeout(850)
  await other.setViewportSize({ width: 1250, height: 1050 })
  await other.mouse.move(1, 1)
  await other.locator('.sessionTalk:not(.ownSession) .msgBody').getByText(news).scrollIntoViewIfNeeded()
  await other.screenshot({ path: 'artifacts/Kude-H-chat.png', animations: 'disabled' })
  await other.setViewportSize({ width: 1260, height: 790 })
  await other.screenshot({ path: 'artifacts/atlas-four.png', animations: 'disabled' })
  await verifyBubbles(other, true)
  await other.evaluate(() => (document.documentElement.dataset.theme = 'light'))
  await other.screenshot({ path: 'artifacts/atlas-four-light.png', animations: 'disabled' })
  await verifyBubbles(other, true)
  await other.evaluate(() => (document.documentElement.dataset.theme = 'dark'))
  await other.setViewportSize({ width: 390, height: 760 })
  await other.waitForTimeout(200)
  assert.equal(
    await other
      .locator('.sessionTalk')
      .evaluateAll((rows) => rows.every((r) => r.scrollWidth <= r.clientWidth + 1)),
    true,
  )
  await other.screenshot({ path: 'artifacts/atlas-mobile.png', animations: 'disabled' })
  const draft = await respond('propose_change', {
    path,
    base: '2',
    note: '补充窄屏说明',
    content: '窄屏也使用 16 号字体。',
  })
  assert.equal(draft.status, 'pending', JSON.stringify(draft))
  assert.equal((await host('library', { op: 'read', path })).version, 2)
  await verifyBubbles(other, true)
  const peerAvatar = other.getByRole('button', { name: '查看会话 · Alex的移动端', exact: true })
  await peerAvatar.click()
  await other.locator('.agentIdentity b').getByText('移动端', { exact: true }).waitFor()
  await other.keyboard.press('Escape')
  await other.locator('.agentIdentity').waitFor({ state: 'hidden' })
  const longName = '移动端界面与无障碍检查助手'.repeat(3)
  await host('setAgent', { id: peer, name: longName })
  const longSpeaker = other.locator('.sessionTalk:not(.ownSession)').filter({ hasText: longName })
  await longSpeaker.locator('.sessionPortrait').waitFor()
  await longSpeaker.scrollIntoViewIfNeeded()
  await longSpeaker.locator('.portraitButton').focus()
  await longSpeaker.hover()
  await verifyBubbles(other, true)
  assert.ok(
    await longSpeaker.evaluate((row) => {
      const meta = row.querySelector('.msgMeta').getBoundingClientRect()
      const tools = row.querySelector('.tools').getBoundingClientRect()
      return tools.left >= meta.right || tools.top >= meta.bottom
    }),
    '会话署名与操作按钮不应重叠',
  )
  assert.equal(
    await longSpeaker
      .locator('.messageAuthor .messageIdentity > bdi')
      .evaluate((name) => name.scrollWidth > name.clientWidth),
    true,
  )
  await other.screenshot({ path: 'artifacts/Kude-H-long.png', animations: 'disabled' })
  await other.setViewportSize({ width: 1260, height: 790 })
  await other.locator('.nav').getByTitle('资料库', { exact: true }).click()
  const stale = (await act('libraryDraft', { op: 'readers', path, expectedTeam: true })).items
  assert.equal(stale[0].version, '1')
  assert.deepEqual((await host('libraryDraft', { op: 'readers', path, expectedTeam: true })).items, [])
  await other.locator('.docImpact summary').click()
  await other.locator('.docImpact button').click()
  await other.locator('.changeSummary').waitFor()
  await other.locator('.docDrafts button').click()
  await other.locator('.changeSummary .removed').getByText('默认字号为 16').waitFor()
  await other.screenshot({ path: 'artifacts/atlas-review.png', animations: 'disabled' })
  await other.locator('.docModes').getByRole('button', { name: '编辑', exact: true }).click()
  await other.getByLabel('文档正文').fill('窄屏也使用 16 号字体。')
  await other.getByRole('button', { name: '更新共享文档' }).click()
  await other.locator('.docMeta').getByText(/v3/).waitFor()
  await other.locator('.docDrafts button').waitFor({ state: 'hidden' })
  assert.equal((await host('library', { op: 'read', path })).version, 3)
  await other.locator('.docEditor').waitFor({ state: 'hidden' })
  assert.equal((await respond('change_status', { id: draft.id })).status, 'published')
  await page.setViewportSize({ width: 1260, height: 790 })
  const message = page.locator('article').filter({ hasText: '好，这两条都放进发布说明。' }).last()
  await message.hover()
  await message.getByRole('button', { name: '整理到资料库' }).click()
  await btn('选择消息').click()
  const picker = page.locator('.sourcePicker')
  const selectRow = (text) => picker.locator('.sourceRow').filter({ hasText: text }).getByRole('checkbox')
  assert.equal(await picker.getByText('检查桌面和窄屏的布局，再试一下切换对话时草稿是否保留。').count(), 0)
  await selectRow('好，这两条都放进发布说明。').uncheck()
  await selectRow(nextText).check()
  await selectRow(reply).check()
  await btn('只看已选').click()
  await shot('collect')
  await btn('放入草稿').click()
  const text = page.getByLabel('文档正文')
  assert.equal(await text.inputValue(), reply + '\n\n' + nextText)
  const edited = '## 发布说明\n\n' + reply + '\n\n' + nextText
  await text.fill(edited)
  await btn('追加消息').click()
  await picker.getByRole('searchbox').fill('发布说明')
  await selectRow('好，这两条都放进发布说明。').check()
  await page.keyboard.press('Escape')
  assert.equal(await text.inputValue(), edited)
  await page.getByLabel('文档标题').fill('待整理的发布说明')
  await btn('补充到已有文档').click()
  await page.getByLabel('选择已有文档').selectOption(path)
  await btn('补充到文末').click()
  await btn('重选文档').click()
  await btn('返回草稿').click()
  assert.equal(await text.inputValue(), edited)
  assert.equal(await page.getByLabel('文档标题').inputValue(), '待整理的发布说明')
  await btn('补充到已有文档').click()
  await btn('补充到文末').click()
  await page.locator('.docModes').getByRole('button', { name: '编辑', exact: true }).click()
  const joined = '窄屏也使用 16 号字体。\n\n' + edited
  assert.equal(await page.getByLabel('文档正文').inputValue(), joined)
  await page.locator('.docModes').getByRole('button', { name: '改动', exact: true }).click()
  await page.locator('.changeSummary .added').waitFor()
  await shot('append')
  await btn('更新共享文档').click()
  await page.locator('.docEditor').waitFor({ state: 'hidden' })
  assert.equal((await host('library', { op: 'read', path })).content, joined)
  assert.equal(await input.inputValue(), '这是尚未发送的群聊草稿')
  await btn('引用到草稿').click()
  const ref = String.fromCharCode(96) + '资料 v4：' + path + String.fromCharCode(96)
  assert.equal((await input.inputValue()).trim(), '这是尚未发送的群聊草稿 ' + ref)
  await btn('查看谁能看到').click()
  await btn('确认分享范围').click()
  assert.equal((await input.inputValue()).trim(), '这是尚未发送的群聊草稿 ' + ref)
  await send('按这个版本 ' + ref)
  await host('library', {
    op: 'save',
    expectedTeam: true,
    path,
    content: joined + '\n\n切换空间时也会保留各自的草稿。',
    base: 4,
  })
  await input.fill('看改动时保留')
  await page.locator('.linkedRef').filter({ hasText: 'v4' }).first().click()
  const peek = page.locator('.docPeek')
  await peek.getByText(/窄屏也使用/).waitFor()
  assert.equal(await peek.getByText('切换空间时也会保留各自的草稿。').count(), 0)
  await btn('最新 v5').click()
  await peek.getByText('切换空间时也会保留各自的草稿。').waitFor()
  await btn('看改动').click()
  await peek.locator('.changeSummary .added').filter({ hasText: '切换空间时也会保留各自的草稿。' }).waitFor()
  assert.equal(await peek.locator('.changeSummary .addedCount').innerText(), '新增 2 行')
  const startLine = joined.split('\n').length + 1
  assert.equal(
    await peek.locator('.changeSummary .added span').innerText(),
    `新增 · 第 ${startLine}–${startLine + 1} 行`,
  )
  await shot('diff')
  await btn('返回讨论').click()
  assert.equal(await input.inputValue(), '看改动时保留')
  await send(String.fromCharCode(96) + '资料：' + path + String.fromCharCode(96))
  await input.fill('边查边讨论')
  await page.locator('.linkedRef[title="查看最新版本"]').last().click()
  await peek.getByText('切换空间时也会保留各自的草稿。').waitFor()
  await page
    .locator('.docPeek')
    .getByText(/窄屏也使用/)
    .waitFor()
  await shot('peek')
  await btn('返回讨论').click()
  assert.equal(await input.inputValue(), '边查边讨论')
  await btn('引用项目资料').click()
  await page.getByPlaceholder('搜索资料库', { exact: true }).fill('发布/版本说明')
  await btn('新建「发布/版本说明」').click()
  assert.equal(await page.getByLabel('文档标题').inputValue(), '发布/版本说明')
  await page.getByLabel('文档正文').fill('讨论和私聊的草稿会分别保存。')
  await btn('保存并共享').click()
  await btn('引用到草稿').waitFor()
  assert.equal(await input.inputValue(), '边查边讨论')
  await btn('引用到草稿').click()
  assert.equal((await input.inputValue()).trim(), '边查边讨论 `资料 v1：发布/版本说明`')
  assert.equal((await host('library', { op: 'read', path: '发布/版本说明' })).version, 1)
  await other.close()
  assert.deepEqual(errors, [])
})
