import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { openGateway } from '../gateway/index.mjs'
import { compactHint } from '../src-tauri/island/status.js'

test('收起状态只传递可验证的计数，过滤已答复、暂停、演示和人类身份', () => {
  const roster = [
    { host: 'Human', online: true },
    { online: true, sample: true },
    { online: true, paused: true },
    { online: true, name: '不应发送的会话名称' },
  ]
  const ask = { kind: 'ask', body: '不应发送的内容' }
  const closed = [
    { ...ask, answeredAt: 123 },
    { ...ask, answerId: 'r' },
    { ...ask, status: 'cancelled' },
  ]
  assert.equal(compactHint(roster, closed, []), 'online:1')
  assert.equal(compactHint(roster, closed, [], false, 2), 'answered:2')
  assert.equal(compactHint(roster, [ask], [], false, 2), 'waiting:1')
  assert.equal(compactHint(roster, [ask], []), 'waiting:1')
  assert.equal(compactHint(roster, [ask], [ask]), 'queued:1')
  assert.equal(compactHint(roster, [ask], [ask], true), 'disconnected')
  assert.equal(compactHint([], [], []), 'empty')
  assert.equal(compactHint([{ online: false }], [], []), 'offline')
})

async function surface(t) {
  const browser = await chromium.launch({
    channel: process.env.WORKSPACE_BROWSER || 'msedge',
    headless: true,
  })
  const page = await browser.newPage({ reducedMotion: 'no-preference' })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  t.after(async () => {
    await browser.close()
    assert.deepEqual(errors, [])
  })
  page.setDefaultTimeout(6000)
  return page
}

test('品牌动效只跟随当前请求，减少动态效果时保留文字', async (t) => {
  const page = await surface(t)
  const dir = await mkdtemp(join(tmpdir(), 'motion-check-'))
  const g = await openGateway({ dir, nativeAdapters: {}, demo: false })
  t.after(async () => {
    await g.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const gates = new Map(['state', 'discoverSessions', 'send'].map((key) => [key, Promise.withResolvers()]))
  await page.route('**/api', async (route) => {
    const gate = gates.get(route.request().postDataJSON()?.action)
    if (gate) await gate.promise
    await route.continue()
  })
  await page.goto(g.url)
  const moving = page.locator('.loading .brand-motion > g')
  await moving.waitFor()
  const spins = (node) => node.evaluate((g) => g.getAnimations().map((a) => a.animationName))
  assert.deepEqual(await spins(moving), ['brand-turn'])
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.deepEqual(await spins(moving), [])
  assert.match(await page.locator('.loading').innerText(), /正在连接/)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  gates.get('state').resolve()
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('创建项目').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('项目名称').fill('动效测试')
  await dialog.getByLabel('你的名字').fill('林')
  await dialog.getByRole('button', { name: '创建项目' }).click()
  await dialog.locator('.loading').waitFor()
  assert.deepEqual(await spins(moving), ['brand-turn'])
  gates.get('discoverSessions').resolve()
  await dialog.locator('.loading').waitFor({ state: 'detached' })
  await page.keyboard.press('Escape')
  await page.locator('.roomLink').filter({ hasText: '综合讨论' }).click()
  await button('写笔记').click()
  await page.locator('#compose').fill('检查本机保存状态')
  await button('保存笔记').click()
  const send = page.locator('.send[aria-busy=true] .brand-motion > g')
  await send.waitFor()
  assert.deepEqual(await spins(send), ['brand-turn'])
  gates.get('send').resolve()
  await send.waitFor({ state: 'detached' })
  await button('写笔记').waitFor()
  assert.equal(await page.locator('.brand-motion').count(), 0)
})

test('Island 只在加载及新增动态时转动，折叠或关闭动效后停止', async (t) => {
  const page = await surface(t)
  await page.route('http://island.test/**', (route) => {
    const file = new URL(route.request().url()).pathname.slice(1)
    if (!['index.html', 'theme.css', 'island.js', 'status.js'].includes(file)) return route.abort()
    return route.fulfill({ path: join('src-tauri/island', file) })
  })
  await page.addInitScript(() => {
    const model = { width: 354, height: 226, radius: 20 }
    window.__TAURI_INTERNALS__ = {
      async invoke(cmd, { event, ticket, approved } = {}) {
        if (cmd === 'island_review') {
          if (ticket) {
            window.submitted = approved
            return { recorded: false }
          }
          return {
            index: 0,
            total: 1,
            target: 'decision',
            ticket: 'local',
            sender: '小林的审核会话',
            host: 'Other',
            createdAt: Date.now(),
            space: '规划',
            project: '团队',
            body: '确认安排？',
          }
        }
        if (cmd === 'island_activity') return new Promise((resolve) => (window.activity = resolve))
        if (event.kind === 'ready') return { count: 0, values: [0, 0, 0, 0], activityRows: 1 }
        if (event.kind === 'layout') {
          const compact = { width: document.querySelector('.compact').offsetWidth, height: 30, radius: 15 }
          return {
            target: event.expanded
              ? document.querySelector('.reviewing')
                ? { ...model, height: 318 }
                : model
              : compact,
            animate: event.animate,
          }
        }
        if (event.kind === 'presented') window.presented = true
      },
    }
  })
  await page.goto('http://island.test/index.html')
  await page.waitForFunction(() => window.presented)
  await page.locator('.compact').click()
  const active = () =>
    page.waitForFunction(() =>
      document
        .querySelector('.mark > g')
        .getAnimations()
        .some((a) => a.effect.getComputedTiming().progress !== null),
    )
  const idle = () => page.waitForFunction(() => !document.querySelector('.mark > g').getAnimations().length)
  const reply = async (key) => {
    await page.waitForFunction(() => !!window.activity)
    await page.evaluate((key) => {
      window.activity({
        projectId: 'local',
        items: [{ key, at: Date.now(), actorName: '接口', kind: 'ask', waiting: true }],
      })
      window.activity = null
    }, key)
  }
  const refresh = () =>
    page.evaluate(() =>
      window.dispatchEvent(new CustomEvent('island-refresh', { detail: { activityRows: 1 } })),
    )
  await active()
  await reply('a')
  await idle()
  await refresh()
  await reply('a')
  assert.equal(await page.locator('.mark > g').evaluate((g) => g.getAnimations().length), 0)
  await refresh()
  await reply('b')
  await active()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await idle()
  await refresh()
  await reply('c')
  await idle()
  await t.test('问答预览限本次展开，悬停显示答复，关闭立即隐藏', async () => {
    const eye = page.locator('.preview')
    const show = async () => {
      await page.waitForFunction(() => !!window.activity)
      await page.evaluate(() => {
        window.activity({
          projectId: 'local',
          items: [
            {
              key: 'result',
              questionKey: 'c',
              actorName: '小林的 Claude Code',
              peerName: 'Codex',
              kind: 'reply',
              questionPreview: '分享会几点开场？',
              answerPreview: '下午四点半，在云杉厅。',
              at: Date.now(),
              reason: '答复已送达',
              askedAt: Date.now() - 60000,
            },
          ],
        })
        window.activity = null
      })
    }
    await eye.click()
    await show()
    const row = page.locator('.flow button').first()
    await row.locator('.question').waitFor()
    assert.equal(await row.locator('.question').innerText(), '问 · 分享会几点开场？')
    await page.locator('.panel').screenshot({ path: 'artifacts/preview-island.png', animations: 'disabled' })
    await row.hover()
    await row.locator('.answer').waitFor()
    assert.match(await row.locator('.answer').innerText(), /云杉厅/)
    await eye.click()
    assert.doesNotMatch(await row.evaluate((el) => el.outerHTML), /分享会|云杉厅/)
    await reply('c')
  })
  await t.test('决策展示归属，取消不提交，缺少回执时提示核对记录', async () => {
    await refresh()
    await page.waitForFunction(() => !!window.activity)
    await page.evaluate(() => {
      window.activity({
        projectId: 'local',
        items: [
          {
            key: 'decision',
            kind: 'decision',
            needsMe: true,
            actorName: '小林的审核会话',
            messageId: 'decision',
            spaceName: '规划',
            at: Date.now(),
          },
        ],
      })
      window.activity = null
    })
    await page.locator('.flow button').filter({ hasText: '小林的审核会话' }).click()
    await page
      .locator('.sender')
      .filter({ hasText: /^小林的审核会话$/ })
      .waitFor()
    await page.locator('.yes').click()
    assert.equal(await page.locator('h1').innerText(), '确认通过请求？')
    await page.locator('.choice .back').click()
    assert.equal(await page.evaluate(() => window.submitted), undefined)
    await page.locator('.no').click()
    await page.getByRole('button', { name: '确认驳回' }).click()
    await page.getByText(/尚未收到确认/).waitFor()
    assert.equal(await page.evaluate(() => window.submitted), false)
    await page.locator('header .all').click()
  })
  await t.test('四类待办都超过 999 时，按实际剩余宽度切换布局', async () => {
    const sizes = await page.locator('.activity-mode section').evaluate((list) => {
      const panel = list.closest('.panel')
      const detail = { count: 1000, values: [1000, 1000, 1000, 1000], activityRows: 1 }
      return [354, 312, 280, 354].map((width) => {
        panel.style.width = width + 'px'
        window.dispatchEvent(new CustomEvent('island-count', { detail }))
        return {
          overflow: list.scrollWidth > list.clientWidth || list.scrollHeight > list.clientHeight,
          stacked: list.classList.contains('stacked'),
          visible: [...list.querySelectorAll('button')].filter((button) => button.offsetWidth > 0).length,
        }
      })
    })
    assert.ok(sizes.every((size) => !size.overflow && size.visible === 4))
    assert.ok(sizes[2].stacked && !sizes[3].stacked)
  })
  await page.locator('.fold').click()
  await page.locator('.compact[aria-expanded=false]').waitFor()
  await idle()
  await t.test('数字变长时保持左右留白、屏幕锚点并优先采用原生宽度', async () => {
    const measure = (count, compactWidth) =>
      page.evaluate(
        async ({ count, compactWidth }) => {
          const label = '待决策 ' + (count > 999 ? '999+' : count)
          const detail = { count, values: [count, 0, 0, 0], compactLabel: label, compactWidth }
          window.dispatchEvent(new CustomEvent('island-count', { detail }))
          await new Promise(requestAnimationFrame)
          const strip = document.querySelector('.compact')
          const box = strip.getBoundingClientRect()
          const left = strip.querySelector('.brand').getBoundingClientRect().left - box.left
          const right = box.right - strip.querySelector('.counter').getBoundingClientRect().right
          return { width: box.width, center: box.left + box.width / 2, left, right }
        },
        { count, compactWidth },
      )
    let previous = 0
    for (const n of [1, 10, 100, 1000]) {
      const { width, center, left, right } = await measure(n)
      assert.ok(width > previous)
      assert.ok(Math.min(left, right) >= 14 && Math.abs(left - right) < 1)
      assert.equal(center, 177)
      previous = width
    }
    assert.equal((await measure(1000, previous + 8)).width, previous + 8)
    for (const cx of [0, 354]) {
      await page.evaluate(
        (cx) => window.dispatchEvent(new CustomEvent('island-position', { detail: { cx, cy: 0 } })),
        cx,
      )
      for (const n of [1, 1000]) {
        const { width, center } = await measure(n)
        assert.equal(center + (cx ? width / 2 : -width / 2), cx)
      }
    }
  })
})
