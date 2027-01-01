// Two clean profiles, no seed data. Use the shipped UI for all project actions.
// Requires npm run build. No host credentials, Git remotes or model calls.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { openGateway } from '../gateway/index.mjs'
import { createRelay } from '../relay/server.mjs'

test('两位同名成员从欢迎页加入项目，选择需求范围，收取资料并在重启后继续工作', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-journey-'))
  const output = join('artifacts', 'journey')
  await mkdir(output, { recursive: true })
  const profiles = new Set()
  let relay, browser
  t.after(async () => {
    await browser?.close()
    await Promise.all([...profiles].map((g) => g.close()))
    await relay?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
  })
  const errors = []
  relay = await createRelay({ port: 0, dbPath: ':memory:' })
  browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  async function launch(name) {
    const dir = join(root, name)
    const g = await openGateway({ dir, nativeAdapters: {}, demo: false })
    profiles.add(g)
    const page = await browser.newPage({ viewport: { width: 1200, height: 820 }, reducedMotion: 'reduce' })
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(12500)
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (text) => {
            window.inviteText = text
          },
        },
      })
    })
    await page.goto(g.url)
    return { page, g }
  }
  const btn = (page, name) => page.getByRole('button', { name, exact: true })
  const dialog = (page) => page.getByRole('dialog')
  const shot = async (page, name) => {
    await page.mouse.move(1, 1)
    await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' })
    assert.deepEqual(
      await page
        .locator('main, .composePad, dialog .modalBody, dialog .footer')
        .evaluateAll((list) =>
          list.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className),
        ),
      [],
    )
  }
  const skip = async (page) => {
    await page.getByRole('dialog', { name: '接入本机会话' }).waitFor()
    await page.keyboard.press('Escape')
    await dialog(page).waitFor({ state: 'detached' })
  }
  const { page: a } = await launch('owner')
  const guest = await launch('guest')
  const b = guest.page
  await btn(a, '创建项目').click()
  await dialog(a).getByLabel('项目名称').fill('团队工作区')
  await dialog(a).getByLabel('你的名字').fill('小林')
  await dialog(a).getByRole('radio', { name: '邀请同事' }).check()
  await shot(a, 'created')
  await btn(dialog(a), '创建项目').click()
  await a.getByRole('dialog', { name: '连接团队服务' }).waitFor()
  await dialog(a).getByLabel('协作服务地址').fill(relay.url)
  await btn(a, '连接并共享项目').click()
  await btn(a, '使用本机地址').click()
  await btn(a, '复制入组信息').click()
  await btn(a, '已复制').waitFor()
  const invite = await a.evaluate(() => window.inviteText)
  assert.ok(invite?.includes(relay.url))
  await btn(a, '完成').click()
  await btn(b, '加入项目').click()
  await dialog(b)
    .getByLabel('项目邀请码')
    .evaluate((el, value) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', value)
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    }, invite)
  await dialog(b).getByLabel('你的名字').fill('小林')
  await dialog(b).getByRole('radio', { name: '接入本机会话' }).check()
  await btn(dialog(b), '加入项目').click()
  await skip(b)
  const topic = '成员邀请与重试'
  await btn(a, '新建空间').click()
  const name = dialog(a).getByLabel('空间名称')
  await name.fill('综合讨论')
  await dialog(a)
    .getByText(/已有同名空间/)
    .waitFor()
  assert.ok(await btn(a, '创建空间').isDisabled())
  await name.fill(topic)
  await dialog(a).getByLabel('仅限指定成员参与').check()
  await dialog(a)
    .getByText(/当前只有你可以进入/)
    .waitFor()
  await dialog(a)
    .getByText(/成员编号尾号/)
    .click()
  await dialog(a)
    .getByText(/已选 2 人/)
    .waitFor()
  await a.locator('.workSteps').getByText('团队已有 2 名成员').waitFor()
  await shot(a, 'scope')
  await btn(a, '创建空间').click()
  await dialog(a).waitFor({ state: 'detached' })
  const room = (page) => page.locator('.spaceList').getByText(topic, { exact: true })
  await room(b).click()
  await btn(a, '查看消息范围').waitFor()
  await btn(a, '提及成员或会话').click()
  await a.locator('.targets button[aria-pressed]').click()
  const msg = '已经加入的成员再次接受邀请时，页面应该跳转到哪里？'
  const content = '已加入的成员直接进入成员列表，不重复添加。'
  await a
    .locator('.compose input[type=file]')
    .setInputFiles({ name: '邀请规则.md', mimeType: 'text/markdown', buffer: Buffer.from(content) })
  await a.locator('.sendPreview').waitFor()
  assert.ok(await btn(a, '发送消息').isDisabled())
  await a.locator('#compose').fill(msg)
  await btn(a, '发送消息').click()
  await b.locator('article').getByText(msg).first().waitFor()
  const ownerSuffix = (await b.locator('.spaceNote').filter({ hasText: '仅限' }).innerText()).match(
    /（([a-f0-9]{8})）/,
  )?.[1]
  assert.ok(ownerSuffix)
  await b
    .locator('article')
    .getByText('小林 · ' + ownerSuffix)
    .first()
    .waitFor()
  await b.locator('.messageFile button').click()
  assert.equal(await b.locator('.messageFile pre').innerText(), content)
  await shot(b, 'received')
  await b.close()
  await guest.g.close()
  profiles.delete(guest.g)
  const pending = '补充验收规则，刷新页面后仍保留原来的身份。'
  await a.locator('#compose').fill(pending)
  await btn(a, '发送消息').click()
  await a.locator('article').getByText(pending).first().waitFor()
  const { page: back } = await launch('guest')
  await room(back).click()
  await back.locator('article').getByText(pending).first().waitFor()
  assert.equal(await back.locator('article').getByText(msg).count(), 1)
  assert.equal(await back.locator('article').getByText(pending).count(), 1)
  // No coding sessions are connected. A targeted question still reaches
  // the other member's inbox, not the whole space or that member's sessions.
  await back.locator('.composeBar .dest').click()
  const recipients = back.getByRole('group', { name: '选择私聊对象或空间' })
  await recipients.getByRole('textbox').fill(ownerSuffix)
  await recipients.getByText('小林 · ' + ownerSuffix, { exact: true }).waitFor()
  await shot(back, 'member-picker')
  await recipients.getByRole('textbox').press('Enter')
  await back
    .locator('.recipientIdentity')
    .getByText('小林 · ' + ownerSuffix, { exact: true })
    .waitFor()
  await back.locator('.askRoute').getByText(/私聊/).waitFor()
  const question = '需要我把重复邀请的验收结果发给你吗？'
  await back.locator('#compose').fill(question)
  await btn(back, '发送消息').click()
  await a.locator('.nav').getByTitle('工作台', { exact: true }).click()
  await a.locator('.hubBar').getByTitle('待办与跟进', { exact: true }).click()
  await a.locator('.inboxPreview').getByText(question).waitFor()
  const answer = '请附上验收编号即可。'
  await a.locator('#quickText').fill(answer)
  await btn(a, '发送回复').click()
  await back.locator('article').getByText(answer).first().waitFor()
  await shot(back, 'member-answer')
  assert.deepEqual(errors, [])
})
