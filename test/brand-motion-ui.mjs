import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { openGateway } from '../gateway/index.mjs'
import { activityTrail, compactHint, documentLabel } from '../src-tauri/notch/status.js'

test('只有明确关联的资料才跟随原问题，答复后保留，其他活动不串到同一组', () => {
  const question = { kind: 'ask', key: 'q', at: 1 }
  const reply = { kind: 'reply', key: 'r', questionKey: 'q', at: 5 }
  const file = { kind: 'file', key: 'f', at: 3, trailFor: 'q' }
  const other = { kind: 'file', key: 'o', at: 4 }
  const priority = { kind: 'decision', key: 'd', needsMe: true, at: 2 }
  const related = { ...file, linked: true }
  assert.deepEqual(activityTrail([file, question, other]), [question, related, other])
  assert.deepEqual(activityTrail([priority, other, reply, file]), [priority, reply, related, other])
  assert.deepEqual(activityTrail([file, other]), [file, other])
  assert.equal(file.linked, undefined)
})

test('收起状态只显示实际查阅的文档名和有效计数，过滤路径与正文', () => {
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
  assert.equal(compactHint(roster, [ask], [], false, 0, 0, 0, 0, { pulse: 'read' }), 'read:1')
  const file = {pulse:'read', document:'导入与导出/导入失败怎么办.md'}
  assert.equal(compactHint(roster, [], [], false, 0,0,0,0,file),'read:1:导入失败怎么办')
  assert.equal(compactHint(roster, [], [], false, 0,1,1,0,file),'lookup:1')
  const busy = {progress:'reading'}
  assert.equal(compactHint(roster, [], [], false, 0,0,0,0,busy),'reading')
  assert.equal(compactHint(roster, [], [], false, 0,0,0,0,{progress:'searching'}),'searching')
  assert.equal(compactHint(roster, [], [], false, 0,0,0,0,{progress:'guessed'}),'online:1')
  assert.equal(compactHint(roster, [], [], false, 0,1,1,0,busy),'lookup:1')
  assert.equal(compactHint(roster, [], [], false, 1,0,0,0,{...busy,pulse:'answered'}),'answered:1')
  assert.equal(compactHint(roster, [], [], true, 0,0,0,0,file),'disconnected')
  assert.equal(documentLabel('C:\\客户\\演示\u202e.md'),'演示')
  assert.equal(documentLabel('通讯录批量导入失败时如何处理重复联系人（终稿）.md'),'通讯录批量导入失败…人（终稿）')
  assert.equal(compactHint(roster, [ask], [], false, 2, 0, 0, 0, { pulse: 'answered' }), 'answered:2')
  assert.equal(compactHint(roster, [ask], [ask]), 'queued:1')
  const offline = { relayOffline: true }
  assert.equal(compactHint(roster, [], [], false, 0, 0, 0, 0, offline), 'relay')
  assert.equal(compactHint(roster, [ask], [ask], false, 0, 0, 0, 0, offline), 'backlog:1')
  assert.equal(compactHint(roster, [ask], [ask], false, 0, 1, 1, 0, offline), 'lookup:1')
  assert.equal(compactHint(roster, [ask], [ask], true), 'disconnected')
  assert.equal(compactHint([], [], []), 'empty')
  assert.equal(compactHint([], [], [], false, 0, 3), 'offers:3')
  assert.equal(compactHint([], [ask], [], false, 0, 0, 0, 0, { handoffs: 1, drafts: 2 }), 'handoff:1')
  assert.equal(compactHint([], [ask], [], false, 0, 0, 0, 0, { drafts: 2 }), 'draft:2')
  assert.equal(compactHint([], [ask], [], false, 0, 3, 1), 'lookup:1')
  assert.equal(compactHint([], [], [], false, 0, 3, 1, 1), 'review:1')
  assert.equal(
    compactHint([{ local: true, automatic: { status: 'awaitingIdle', pending: 1 } }], [], []),
    'hold:1',
  )
  assert.equal(compactHint([], [], [], false, 1, 3), 'answered:1')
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
  await dialog.getByText('接入本机会话', { exact: true }).click()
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

async function notchSurface(t) {
  const page = await surface(t)
  await page.route('http://notch.test/**', (route) => {
    const file = new URL(route.request().url()).pathname.slice(1)
    if (!['index.html', 'theme.css', 'notch.js', 'status.js'].includes(file)) return route.abort()
    return route.fulfill({ path: join('src-tauri/notch', file) })
  })
  return page
}

test('Notch 开合时保持标题和标志间距，更新不劫持已按下的操作，项目切换清除预览', async (t) => {
  const page = await notchSurface(t)
  await page.addInitScript(() => {
    const summary = { hasProject: true, scope: 'a', count: 0, values: [0,0,0,0], activityRows: 2 }
    window.items = [
      { key: 'q', messageId: 'one', kind: 'ask', actorName: '订单助手', needsMe: true, at: Date.now() },
      { key: 'ref', kind: 'file', file: '退款规则.md', version: '1', actorName: '订单助手', at: Date.now() },
    ]
    window.calls = []
    window.__TAURI_INTERNALS__ = {
      async invoke(cmd, { event: e, reading }) {
        if (cmd === 'notch_activity' && reading) {
          window.lookup = reading
          return new Promise(resolve => { window.finishLookup = resolve })
        }
        if (cmd === 'notch_activity') return {projectId: 'a', projectName: '订单系统项目', items: window.items}
        if (cmd === 'notch_reply') {
          window.calls.push(cmd)
          return {ticket:'a', sender:'订单助手', space:'部分退款需求', body:'保留这条规则吗？'}
        }
        if (e.kind === 'ready') return summary
        if (e.kind === 'layout') return {
          animate:e.animate, cx:200, cy:0, canvas:{width:400,height:320},
          target:e.expanded ? { width:400,height:e.height,radius:23 } :
            { width:document.querySelector('.compact').offsetWidth,height:30,radius:15 },
        }
        if (e.kind === 'activity') window.calls.push(e.key)
        if (e.kind === 'presented') window.ready = true
      },
    }
    window.switchProject = () => dispatchEvent(new CustomEvent('notch-count', {
      detail:{ ...summary, scope:'b', activityRows:0 },
    }))
  })
  await page.goto('http://notch.test/index.html')
  await page.waitForFunction(() => window.ready)
  await page.evaluate(() => {
    const root = document.querySelector('main')
    const observer = new MutationObserver(() => {
      if (!root.matches('.moving.expanded')) return
      observer.disconnect()
      window.tracks = root.getAnimations({subtree:true}).filter(a=>a.effect.getTiming().fill==='both')
      window.tracks.forEach(a=>a.pause())
    })
    observer.observe(root,{attributes:true,attributeFilter:['class']})
    document.querySelector('.compact').click()
  })
  await page.waitForFunction(() => window.tracks?.length)
  for (const progress of [.26,.36,.48,.62,.8,1]) {
    const frame = await page.evaluate(p => {
      for (const a of window.tracks) a.currentTime = p * a.effect.getTiming().duration
      const rect = s => document.querySelector(s).getBoundingClientRect()
      return {gap:rect('h1').left-rect('.mark').right, scale:rect('.panel').width/400,
        clearance:rect('footer button:last-child').top - rect('.flow .quick').bottom,
        clip:getComputedStyle(document.querySelector('.flow')).clipPath,
        opacity:Number(getComputedStyle(document.querySelector('.panel')).opacity)}
    },progress)
    assert.ok(frame.gap > 3 && frame.gap < 18, JSON.stringify(frame))
    assert.ok(frame.scale > .975 && frame.scale <= 1.001)
    if (progress >= .36) {
      assert.ok(frame.clearance >= 2, JSON.stringify(frame))
      assert.equal(frame.clip, 'inset(0px)')
    }
    if (progress > .48) assert.ok(frame.opacity > .95)
  }
  await page.evaluate(() => window.tracks.forEach(a=>a.finish()))
  await page.locator('main.expanded:not(.moving)').waitFor()
  const row = page.locator('[data-row-key=q]')
  await row.hover()
  await page.mouse.down()
  await page.evaluate(() => {
    window.items[0] = {key:'answer',questionKey:'q',messageId:'two',kind:'reply',actorName:'订单助手',at:Date.now()}
    dispatchEvent(new CustomEvent('notch-refresh',{detail:{activityRows:2}}))
  })
  await page.locator('[data-event-key=answer]').waitFor()
  await page.mouse.up()
  assert.deepEqual(await page.evaluate(()=>window.calls),[])
  await page.evaluate(() => {
    window.items[0] = {key:'q',messageId:'three',kind:'ask',actorName:'订单助手',spaceName:'部分退款需求',needsMe:true,at:Date.now()}
    dispatchEvent(new CustomEvent('notch-refresh',{detail:{activityRows:2}}))
  })
  const request = page.locator('[data-event-key=q]')
  await request.waitFor()
  assert.equal(await request.locator('.subject').innerText(), '部分退款需求')
  assert.equal(await request.locator('.detail').isVisible(), false)
  assert.equal(await page.locator('[data-event-key=ref] .subject').isVisible(), false)
  await request.click()
  await page.locator('textarea').fill('仅属于项目 A')
  assert.equal(await page.locator('.identity .source').innerText(), '部分退款需求')
  assert.equal(await page.evaluate(() => window.lookup), undefined)
  await page.locator('.reference button').click()
  assert.deepEqual(await page.evaluate(() => window.lookup), {scope:'a',key:'ref',version:'1'})
  await page.evaluate(() => {
    window.switchProject()
    window.finishLookup({path:'退款规则.md',version:'1',excerpt:'旧项目资料'})
  })
  assert.equal(await page.locator('#reference-text').textContent(), '')
  assert.equal(await page.locator('.reference').isVisible(), false)
  await page.locator('textarea').waitFor({state:'hidden'})
  assert.equal(await page.locator('textarea').inputValue(),'')
  assert.doesNotMatch(await page.locator('main').textContent(),/保留这条规则|订单系统项目/)
  assert.deepEqual(await page.evaluate(()=>window.calls),['notch_reply'])
})

test('Notch 只在加载及新增动态时转动，折叠或关闭动效后停止', async (t) => {
  const page = await notchSurface(t)
  await page.addInitScript(() => {
    const model = { width: 354, radius: 23 }
    window.panelSize = model
    window.__TAURI_INTERNALS__ = {
      async invoke(cmd, { event, ticket, approved, messageId, text } = {}) {
        if (event?.kind === 'activity') window.lastVisit = event
        if (cmd === 'notch_reply') {
          if (window.wasAnswered) throw Error('已由工作台处理')
          if (ticket) {
            window.lastSent = { messageId, text }
            return { recorded: true }
          }
          return {
            ticket: 'private',
            project: '桌面编辑器',
            space: '交互设计',
            sender: 'Alex的移动端',
            body: '设计稿已更新，窄屏下也沿用相同的键盘快捷键吗？',
          }
        }
        if (event?.kind === 'compose') {
          window.composeCount = (window.composeCount || 0) + 1
          return true
        }
        if (cmd === 'notch_review') {
          if (ticket) {
            window.submitted = approved
            return { recorded: false }
          }
          return {
            index: 0,
            total: 1,
            target: 'decision',
            ticket: 'local',
            sender: 'Jo的审核会话',
            host: 'Other',
            createdAt: Date.now(),
            space: '规划',
            project: '团队',
            body: '确认安排？',
          }
        }
        if (cmd === 'notch_activity') return new Promise((resolve) => (window.activity = resolve))
        if (event.kind === 'ready') return { count: 0, values: [0, 0, 0, 0], activityRows: 1 }
        if (event.kind === 'layout') {
          const compact = { width: document.querySelector('.compact').offsetWidth, height: 30, radius: 15 }
          return {
            target: event.expanded
              ? event.review
                ? { ...model, height: 320 }
                : {
                    ...model,
                    height: Math.min(320, 96 + 56 * Math.max(1, event.rows) + 16 * (event.answers || 0)),
                  }
              : compact,
            animate: event.animate,
          }
        }
        if (event.kind === 'offers') window.requestedOffers = event
        if (event.kind === 'presented') window.presented = true
      },
    }
  })
  await page.goto('http://notch.test/index.html')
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
      window.dispatchEvent(new CustomEvent('notch-refresh', { detail: { activityRows: 1 } })),
    )
  await active()
  await page.locator('.placeholder .skeleton').first().waitFor()
  assert.equal(await page.locator('.skeleton').first().evaluate(el=>el.offsetHeight), 70)
  await reply('a')
  await page.locator('.placeholder').waitFor({ state: 'hidden' })
  await idle()
  await refresh()
  await reply('a')
  assert.equal(await page.locator('.mark > g').evaluate((g) => g.getAnimations().length), 0)
  await refresh()
  await reply('b')
  await active()
  await idle()
  // The question and its answer share one row. The first answer animates once,
  // repeated refreshes of that same answer must not replay the entrance.
  const resolved = async () => {
    await refresh()
    await page.waitForFunction(() => !!window.activity)
    await page.evaluate(() => {
      window.activity({
        projectId: 'local',
        items: [
          {
            key: 'answered-b',
            questionKey: 'b',
            at: Date.now(),
            actorName: '接口',
            peerName: '页面',
            kind: 'reply',
            reason: '已答复',
          },
        ],
      })
      window.activity = null
    })
    await page.locator('.flow button[data-event-key="answered-b"]').waitFor()
  }
  await resolved()
  await active()
  await idle()
  await resolved()
  assert.equal(await page.locator('.mark > g').evaluate((g) => g.getAnimations().length), 0)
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
          projectName: '桌面编辑器',
          items: [
            {
              key: 'result',
              messageId: 'z',
              questionKey: 'c',
              actorName: 'Alex的移动端',
              peerName: '我的排版',
              spaceName: '交互设计',
              status: 'fetched',
              kind: 'reply',
              questionPreview: '窄屏也支持键盘快捷键吗？',
              answerPreview: '支持，触屏另保留长按菜单。',
              at: Date.now(),
              reason: '答复已送达',
              askedAt: Date.now() - 60000,
            },
            {
              key: 'read:1',
              file: '键盘与焦点.md',
              version: '3',
              kind: 'file',
              actorName: '我的排版',
              at: Date.now() - 85000,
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
    assert.equal(await page.locator('.flow button:visible').count(), 1)
    assert.equal(await row.locator('.question').innerText(), '问 · 窄屏也支持键盘快捷键吗？')
    await page.waitForFunction(() => document.querySelector('.panel').offsetHeight === 224)
    await page.getByRole('button', { name: '查看回复' }).waitFor()
    await page.locator('.panel').screenshot({ path: 'artifacts/preview-notch.png', animations: 'disabled' })
    await row.hover()
    await row.locator('.answer').waitFor()
    assert.match(await row.locator('.answer').innerText(), /长按菜单/)
    await eye.click()
    assert.doesNotMatch(await row.evaluate((el) => el.outerHTML), /窄屏|长按菜单/)
    await reply('c')
  })
  await t.test('仅直接问本人时可在 Notch 输入，收起保留，发送回到原问题', async () => {
    const ask = async (quickReply = true) => {
      await refresh()
      await page.waitForFunction(() => !!window.activity)
      await page.evaluate((quickReply) => {
        window.activity({
          projectId: 'local',
          projectName: '桌面编辑器',
          items: [
            {
              key: 'message:x',
              quickReply,
              messageId: 'x',
              kind: 'ask',
              needsMe: true,
              actorName: 'Alex的移动端',
              peerName: '我',
              at: Date.now(),
              spaceName: '交互设计',
            },
            {
              key: 'message:y',
              messageId: 'y',
              kind: 'ask',
              waiting: true,
              status: 'delivered',
              actorName: '我的排版',
              peerName: 'Alex的移动端',
              at: Date.now(),
              spaceName: '交互设计',
            },
            {
              key: 'read:1',
              file: '键盘与焦点.md',
              version: '3',
              kind: 'file',
              actorName: '我的排版',
              at: Date.now(),
              spaceName: '交互设计',
            },
          ],
        })
        window.activity = null
      }, quickReply)
      await page.locator('[data-event-key="message:x"][data-quick="' + quickReply + '"]').waitFor()
    }
    const row = page.locator('[data-event-key="message:x"]')
    await ask(false)
    assert.doesNotMatch(await row.getAttribute('title'), /在这里回复/)
    await ask()
    const replyCount = (count) =>
      page.evaluate((count) => {
        window.dispatchEvent(
          new CustomEvent('notch-count', { detail: { count, values: [0, 0, count, 0], activityRows: 3 } }),
        )
      }, count)
    await replyCount(1)
    assert.equal(await page.locator('section').isVisible(), false)
    assert.equal(await page.locator('.quick:visible').count(), 1)
    assert.equal(await page.locator('header h1').innerText(), '桌面编辑器')
    await replyCount(2)
    assert.equal(await page.locator('section').isVisible(), true)
    await replyCount(0)
    await row.hover()
    await page.locator('.recent').click()
    assert.equal(await page.locator('.flow button:visible').count(), 3)
    await page.waitForFunction(() => document.querySelector('.panel').offsetHeight === 264)
    assert.ok(await page.locator('.flow').evaluate((n) => n.scrollHeight <= n.clientHeight + 1))
    await page.locator('.panel').screenshot({ path: 'artifacts/notch-flow.png', animations: 'disabled' })
    assert.equal(await page.evaluate(() => window.composeCount), undefined)
    await row.click()
    const box = page.locator('.replyBox textarea')
    await box.waitFor()
    const inside = await page.locator('.panel').evaluate((node) => {
      const rect = (sel) => node.querySelector(sel).getBoundingClientRect()
      const send = rect('.sendReply'),
        input = rect('.replyBox'),
        full = rect('.identity .full'),
        owner = rect('.identity .who')
      const mid = box => (box.top + box.bottom) / 2
      return (
        send.right < input.right &&
        send.bottom < input.bottom &&
        send.top > rect('textarea').bottom &&
        full.top >= rect('header').bottom &&
        full.left > owner.right &&
        Math.abs(mid(owner) - mid(full)) < 1 &&
        Math.abs(mid(rect('.pin')) - mid(rect('.fold'))) < 1 &&
        Math.abs(mid(rect('.pin')) - mid(rect('header .all'))) < 1
      )
    })
    assert.ok(inside)
    for (const floating of [true, false]) {
      const edges = await page.locator('.panel').evaluate((panel, floating) => {
        window.dispatchEvent(new CustomEvent('notch-position', { detail: { cx:177, cy:0, floating } }))
        const rect = sel => panel.querySelector(sel).getBoundingClientRect()
        const frame = panel.getBoundingClientRect()
        const field = rect('.replyBox')
        const wing = floating ? 0 : 11
        const left = frame.left + wing
        const right = frame.right - wing
        const send = rect('.sendReply')
        return {
          outside: [field.left-left, right-field.right, frame.bottom-field.bottom,
            rect('.body').left-left, rect('.identity .symbol').left-left, rect('header .brand').left-left,
            right-rect('.body').right],
          inside: [rect('textarea').left-field.left, field.right-send.right, field.bottom-send.bottom],
        }
      }, floating)
      assert.ok(edges.outside.every(n => Math.abs(n-16) < 1), JSON.stringify(edges))
      assert.ok(edges.inside.every(n => Math.abs(n-12) < 1), JSON.stringify(edges))
    }
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await box.click()
    await page.waitForFunction(() => window.composeCount === 2)
    await box.fill('沿用同一套快捷键，触屏另保留长按菜单。')
    await page.locator('.panel').screenshot({ path: 'artifacts/notch-reply.png', animations: 'disabled' })
    await page.locator('.fold').click()
    await page.locator('.compact[aria-expanded=false]').click()
    await ask()
    await row.locator('.quick').filter({ hasText: '继续回复' }).waitFor()
    await row.click()
    assert.match(await box.inputValue(), /快捷键/)
    assert.equal(await page.locator('article [data-symbol]').getAttribute('data-symbol'), 'question')
    await box.press('Escape')
    assert.ok(await row.isVisible())
    await row.click()
    assert.match(await box.inputValue(), /快捷键/)
    assert.equal(await page.evaluate(() => window.lastSent), undefined)
    await box.press('Control+Enter')
    await page.getByText('已回复', { exact: true }).waitFor()
    await page.waitForFunction(() => document.querySelector('.panel').offsetHeight === 152)
    assert.equal((await page.evaluate(() => window.lastSent)).messageId, 'x')
    await page.locator('button.all').click()
    await page.evaluate(() => {
      window.wasAnswered = true
    })
    await page.locator('.pin').click()
    await ask()
    await row.click()
    await page.getByText(/回到原讨论查看最新消息/).waitFor()
    await page.getByRole('button', { name: '查看原讨论', exact: true }).click()
    assert.equal((await page.evaluate(() => window.lastVisit)).messageId, 'x')
    await page.locator('.pin').click()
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
            actorName: 'Jo的审核会话',
            messageId: 'decision',
            spaceName: '规划',
            at: Date.now(),
          },
        ],
      })
      window.activity = null
    })
    await page.locator('.flow button').filter({ hasText: 'Jo的审核会话' }).click()
    await page
      .locator('.sender')
      .filter({ hasText: /^Jo的审核会话$/ })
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
  await t.test('预览长问答时正文换行，隐藏后立即清除内容', async () => {
    const display = async () => {
      await page.waitForFunction(() => !!window.activity)
      await page.evaluate(() => {
        window.activity({
          projectId: 'local',
          items: [
            {
              key: 'long',
              questionKey: 'paired',
              kind: 'reply',
              at: Date.now(),
              actorName: '排版',
              peerName: '编辑器',
              questionPreview: '这份导出规则适用哪些图片？',
              answerPreview:
                '相册分享默认移除位置信息和拍摄时刻，原始文件不受影响。单独保存原图时会保留完整信息，导出前可以再确认。',
            },
          ],
        })
        window.activity = null
      })
    }
    await refresh()
    await display()
    const row = page.locator('[data-event-key="long"]')
    await row.waitFor()
    await page.locator('.preview').click()
    await display()
    const answer = row.locator('.answer')
    assert.ok(await answer.evaluate((el) => el.clientHeight > 35 && el.scrollWidth <= el.clientWidth + 1))
    await page.locator('.preview').click()
    assert.doesNotMatch(await row.evaluate((el) => el.outerHTML), /拍摄时刻|导出前/)
    await reply('c')
  })
  await t.test('资料从首条退到历史区图形不变，翻看记录时新动态不抢位置', async () => {
    const files = Array.from({ length: 9 }, (_, i) => ({
      key: 'file:' + i,
      kind: 'file',
      file: '手册' + i + '.md',
      actorName: '我的排版',
      at: Date.now() - i * 1000,
    }))
    const show = async (items) => {
      await refresh()
      await page.waitForFunction(() => !!window.activity)
      await page.evaluate((items) => {
        window.activity({ projectId: 'local', projectName: '桌面编辑器', items })
        window.activity = null
      }, items)
      await page.locator('.flow button').first().filter({ hasText: items[0].file }).waitFor()
    }
    const read = page.locator('[data-event-key="file:0"]')
    await show(files)
    const shape = () => read.locator('svg.eventGlyph:visible .shape').getAttribute('d')
    const path = await shape()
    assert.equal(await page.locator('.preview').isVisible(), false)
    assert.equal(await page.locator('.flow button:visible').count(), 1)
    await page.locator('.flow').hover()
    await page.mouse.wheel(0, 80)
    await page.locator('.recent[aria-expanded="true"]').waitFor()
    await page.locator('.flow').evaluate((el) => (el.scrollTop = 175))
    const anchor = page.locator('[data-event-key="file:4"]')
    const before = (await anchor.boundingBox()).y
    await show([{ ...files[0], key: 'file:new', file: '分享规范.md', at: Date.now() }, ...files])
    assert.equal(await page.locator('footer .latest').innerText(), '有新动态')
    assert.equal(await shape(), path)
    assert.equal(await read.locator('.symbol svg').count(), 1)
    assert.ok(Math.abs((await anchor.boundingBox()).y - before) < 1)
    await page.getByRole('button', { name: '回到顶部' }).click()
    assert.equal(await page.locator('.flow').evaluate((el) => el.scrollTop), 0)
  })
  await t.test('四类待办都超过 999 时，按实际剩余宽度切换布局', async () => {
    const sizes = await page.locator('.activity-mode section').evaluate((list) => {
      const panel = list.closest('.panel')
      const detail = { count: 1000, values: [1000, 1000, 1000, 1000], activityRows: 1 }
      return [354, 312, 280, 354].map((width) => {
        panel.style.width = width + 'px'
        window.dispatchEvent(new CustomEvent('notch-count', { detail }))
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
  await t.test('减少动效时保留动作文字，关闭标志旋转和扫光', async () => {
    await page.mouse.move(1, 480)
    await page.evaluate(() => {
      const detail = {count:0, values:[0,0,0,0], compactLabel:'正在查阅资料', compactTone:'working', compactGlyph:'file'}
      window.dispatchEvent(new CustomEvent('notch-count',{detail}))
    })
    await page.locator('main.busy .compact b').filter({hasText:'正在查阅资料'}).waitFor()
    assert.equal(await page.locator('.mark > g,.compact b').evaluateAll(nodes=>nodes.flatMap(n=>n.getAnimations()).length),0)
  })
  await t.test('查阅资料只更新收起提示，不自动展开或显示文档详情', async () => {
    await page.mouse.move(1, 480)
    const strip = page.locator('.compact')
    for (const compactLabel of ['查阅《导入失败怎么办》', '查阅《通讯录批量导入失败…（终稿版）》', '在线 1']) {
      await page.evaluate((label) => {
        const detail = {
          count: 0,
          values: [0, 0, 0, 0],
          activityRows: 1,
          compactLabel: label,
          compactTone: label === '在线 1' ? 'online' : 'read',
        }
        window.dispatchEvent(new CustomEvent('notch-count', { detail }))
        window.dispatchEvent(new CustomEvent('notch-refresh', { detail }))
      }, compactLabel)
      await idle()
      assert.equal(await strip.getAttribute('aria-expanded'), 'false')
      assert.equal((await strip.innerText()).trim(), compactLabel)
      assert.equal(await strip.locator('.signal').isVisible(), compactLabel === '在线 1')
      assert.equal(await page.locator('.mark').evaluate(n=>getComputedStyle(n).opacity), '1')
      assert.equal(await strip.locator('b').evaluate(n=>n.scrollWidth<=n.clientWidth+1),true)
    }
  })
  await t.test('数字变长时保持左右留白、屏幕锚点并优先采用原生宽度', async () => {
    const measure = (count, compactWidth) =>
      page.evaluate(
        async ({ count, compactWidth }) => {
          const label = '待决策 ' + (count > 999 ? '999+' : count)
          const detail = { count, values: [count, 0, 0, 0], compactLabel: label, compactWidth }
          window.dispatchEvent(new CustomEvent('notch-count', { detail }))
          await new Promise(requestAnimationFrame)
          const strip = document.querySelector('.compact')
          const box = strip.getBoundingClientRect()
          const left = strip.querySelector('.brand').getBoundingClientRect().left - box.left
          const pill = strip.querySelector('.counter')
          const right = box.right - pill.getBoundingClientRect().right
          return { width: box.width, center: box.left + box.width / 2, left, right, height: pill.offsetHeight,
            digits: pill.textContent, fits: pill.scrollWidth <= pill.clientWidth }
        },
        { count, compactWidth },
      )
    let previous = 0
    for (const n of [1, 10, 100, 1000]) {
      const { width, center, left, right, height, digits, fits } = await measure(n)
      assert.equal(height, 15)
      assert.equal(digits, n > 999 ? '999+' : String(n))
      assert.ok(fits)
      assert.ok(width > previous)
      assert.ok(Math.min(left, right) >= 17 && Math.max(left, right) <= 18.5 && Math.abs(left - right) < 1)
      assert.equal(center, 177)
      previous = width
    }
    assert.equal((await measure(1000, previous + 8)).width, previous + 8)
    for (const cx of [0, 354]) {
      await page.evaluate(
        (cx) => window.dispatchEvent(new CustomEvent('notch-position', { detail: { cx, cy: 0 } })),
        cx,
      )
      for (const n of [1, 1000]) {
        const { width, center } = await measure(n)
        assert.equal(center + (cx ? width / 2 : -width / 2), cx)
      }
    }
  })
  await t.test('长标题与面板同宽时仍能展开，连续变化后仍能收起', async () => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.evaluate(() => {
      window.panelSize.width = 284
      window.dispatchEvent(new CustomEvent('notch-position', { detail: { cx: 177, cy: 0 } }))
      for (const [compactLabel, compactTone, compactWidth] of [
        ['在线 2', 'online', 106],
        ['正在查阅资料', 'working', 130],
        ['查阅《通讯录批量导入失败…（终稿版）》', 'read', 284],
      ]) {
        const detail = { count: 0, values: [0,0,0,0], compactLabel, compactTone, compactWidth, activityRows: 1 }
        window.dispatchEvent(new CustomEvent('notch-count', { detail }))
      }
    })
    await page.locator('main:not(.moving) .compact').waitFor()
    await page.locator('.compact').click()
    await reply('equal-width')
    await page.locator('main.expanded:not(.moving)').waitFor()
    assert.equal(await page.locator('.panel').evaluate(el => getComputedStyle(el).opacity), '1')
    assert.equal(await page.locator('.panel').evaluate(el => el.offsetWidth), 284)
    await page.locator('button.fold').click()
    await page.locator('main:not(.moving) .compact[aria-expanded=false]').waitFor()
    assert.equal(await page.locator('.compact').evaluate(el => getComputedStyle(el).opacity), '1')
    await page.evaluate(() => { window.panelSize.width = 354 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
  })
  await t.test('已有协作动态时，仍能从 Notch 打开本机待整理成果', async () => {
    await page.evaluate(() => {
      const detail = {
        hasProject: true,
        count: 0,
        values: [0, 0, 0, 0],
        activityRows: 1,
        compactLabel: '待整理 2',
        compactAction: 'offers',
        scope: 'local',
        compactTone: 'online',
      }
      window.dispatchEvent(new CustomEvent('notch-position', { detail: { cx: 177, cy: 0 } }))
      window.dispatchEvent(new CustomEvent('notch-count', { detail }))
    })
    await page.locator('.compact').click()
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('notch-count', {
          detail: {
            count: 0,
            scope: 'local',
            values: [0, 0, 0, 0],
            compactAction: 'handoff',
            compactLabel: '待交接 1',
            compactTone: 'waiting',
          },
        }),
      )
    })
    await reply('trailing')
    await page.getByRole('button', { name: '查看交接' }).waitFor()
    assert.equal(await page.locator('.flow button').first().getAttribute('data-action'), 'handoff')
    for (const [action, label, title] of [
      ['relay', '团队服务离线', '检查连接'],
      ['backlog', '离线待投递 12', '查看队列'],
      ['queued', '待投递 2', '查看队列'],
    ]) {
      await page.evaluate(({ action, label }) => {
        const detail = {
          count: 0, scope: 'local', values: [0, 0, 0, 0],
          compactAction: action, compactLabel: label, compactTone: 'waiting',
        }
        window.dispatchEvent(new CustomEvent('notch-count', { detail }))
      }, { action, label })
      const row = page.locator('.flow button[data-action="' + action + '"]')
      await row.getByText(title, { exact: true }).waitFor()
      assert.ok(await row.locator('.detail').evaluate((e) => e.scrollWidth <= e.clientWidth), action)
      if (action === 'backlog')
        await page.locator('.panel').screenshot({ path: 'artifacts/notch-backlog.png', animations: 'disabled' })
    }
    await page.locator('.recent').click()
    await page.locator('[data-event-key="trailing"]').waitFor()
    await page.locator('.recent').click()
    await page.evaluate(() =>
      window.dispatchEvent(
        new CustomEvent('notch-count', {
          detail: {
            count: 0,
            scope: 'local',
            values: [0, 0, 0, 0],
            compactAction: 'offers',
            compactLabel: '待整理 2',
            compactTone: 'online',
          },
        }),
      ),
    )
    await page.getByRole('button', { name: '整理成果' }).waitFor()
    await page.locator('.panel').screenshot({ path: 'artifacts/notch-assets.png', animations: 'disabled' })
    await page.getByRole('button', { name: '整理成果' }).click({ timeout: 3500 })
    assert.deepEqual(await page.evaluate(() => window.requestedOffers), {
      kind: 'offers',
      scope: 'local',
      action: 'offers',
    })
  })
})
