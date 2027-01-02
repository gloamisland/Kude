// Run via the ignored Rust sessions::tests::notch_renderer test. Only the
// windowing IPC is mocked. Never talk to an installed client or default profile.
import { compactHint } from '../src-tauri/notch/status.js'
import { chromium } from 'playwright-core'
import { createInterface } from 'node:readline'
import { writeFile, mkdir } from 'node:fs/promises'
import assert from 'node:assert/strict'
const replies = createInterface({ input: process.stdin })
const queue = []
replies.on('line', (line) => queue.shift()(JSON.parse(line)))
function call(action, params = {}) {
  return new Promise((resolve) => {
    queue.push(resolve)
    process.stdout.write(JSON.stringify({ action, data: { ...params, projectId: 'p' } }) + '\n')
  })
}
const out = 'artifacts/notch-flow'
await mkdir(out, { recursive: true })
const website = process.env.KUDE_SITE_NOTCH === '1'
const record = website || process.env.KUDE_RECORD_NOTCH === '1'
const recordMaterial = !record && process.env.KUDE_RECORD_MATERIAL === '1'
const browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge', headless: true })
const page = await browser.newPage({
  viewport: { width: 640, height: 392 },
  deviceScaleFactor: 2,
  colorScheme: 'dark',
})
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
page.setDefaultTimeout(4000)
const wait = (ms) => page.waitForTimeout(ms)
const pause = (ms) => wait(record ? ms : Math.min(ms, 420))
const snap = async (name) => page.screenshot({ path: out + '/' + name + '.png' })
async function startRecording() {
  const encoder = await browser.newPage()
  const cdp = await page.context().newCDPSession(page)
  await encoder.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 1280
    canvas.height = 784
    const ctx = canvas.getContext('2d')
    const stream = canvas.captureStream(60)
    const mimeType = 'video/mp4;codecs=avc1.4d4020'
    const rec = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 7000000 })
    // CDP only emits changes. Repeat the last captured frame during holds
    // so seeking to a still point doesn't jump straight to the next action.
    let current
    const heartbeat = setInterval(() => {
      if (current) ctx.drawImage(current, 0, 0, 1280, 784)
    }, 66)
    const parts = []
    rec.ondataavailable = (e) => parts.push(e.data)
    window.finishVideo = () =>
      new Promise((resolve) => {
        rec.onstop = () => {
          const f = new FileReader()
          f.onload = () => resolve(f.result.split(',')[1])
          f.readAsDataURL(new Blob(parts, { type: mimeType }))
        }
        clearInterval(heartbeat)
        rec.stop()
      })
    let i = 0,
      last = 0
    window.draw = (data) => {
      const n = ++i,
        img = new Image()
      img.onload = () => {
        if (n <= last) return
        last = n
        current = img
        ctx.drawImage(img, 0, 0, 1280, 784)
        if (rec.state === 'inactive') rec.start()
      }
      img.src = 'data:image/jpeg;base64,' + data
    }
  })
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    encoder.evaluate((data) => window.draw(data), data).catch(() => {})
  })
  await cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: 90,
    maxWidth: 1280,
    maxHeight: 784,
    everyNthFrame: 1,
  })
  return async () => {
    await cdp.send('Page.stopScreencast')
    await wait(80)
    const data = await encoder.evaluate(() => window.finishVideo())
    await writeFile(out + (recordMaterial ? '/material.mp4' : '/Kude-Notch.mp4'), Buffer.from(data, 'base64'))
  }
}

async function publish(label, values = [0, 0, 0, 0], compactAction = '') {
  const cards = await call('notchActivity')
  const count = values.reduce((a, b) => a + b, 0)
  await page.evaluate(
    (detail) => {
      window.draftActive = detail.compactAction === 'draft'
      for (const type of ['notch-count', 'notch-refresh'])
        window.dispatchEvent(new CustomEvent(type, { detail }))
    },
    {
      scope: 'p',
      hasProject: true,
      count,
      values,
      activityRows: cards.items.length,
      compactLabel: label,
      compactAction,
      compactTone: count
        ? 'attention'
        : label.startsWith('等')
          ? 'waiting'
          : label.startsWith('新答复')
            ? 'reply'
            : label === '图片导出规范'
              ? 'read'
              : 'online',
    },
  )
  return cards.items
}
async function click(selector) {
  const target = page.locator(selector).first()
  await target.waitFor()
  const box = await target.boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: record ? 9 : 3 })
  await pause(140)
  await page.mouse.down()
  await wait(76)
  await page.mouse.up()
}
async function bridge() {
  await page.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname.slice(1)
    return ['index.html', 'theme.css', 'notch.js', 'status.js'].includes(path)
      ? route.fulfill({ path: 'src-tauri/notch/' + path })
      : route.abort()
  })
  await page.exposeFunction('projectCall', call)
  await page.addInitScript((site) => {
    let seq = 0
    window.focusRequests = 0
    window.__TAURI_INTERNALS__ = {
      invoke: async (cmd, { event: e, ...data } = {}) => {
        if (cmd === 'notch_activity') {
          if (window.slowRead) await new Promise((resolve) => setTimeout(resolve, 112))
          return window.projectCall('notchActivity', {
            reading: data.reading,
            draft: data.draft,
            previewText: data.preview,
            draftHint: window.draftActive === true,
          })
        }
        if (e?.kind === 'frame' && e.done) window.settled?.push(e.frame.height)
        if (cmd === 'notch_reply') return window.projectCall('notchReply', data)
        if (cmd === 'notch_review') return window.projectCall('notchDecision', data)
        if (site && e.kind === 'ready') return window.projectCall('summary', { signal: 'online:2' })
        if (e.kind === 'ready')
          return {
            scope: 'p',
            hasProject: true,
            count: 0,
            values: [0, 0, 0, 0],
            compactLabel: '图片导出规范',
            compactTone: 'read',
            activityRows: 1,
          }
        if (e.kind === 'offers' && e.action === 'draft') {
          window.openedDraft = e.draftId
          return window.projectCall('openDraft', { draftId: e.draftId })
        }
        if (e.kind === 'presented') window.ready = true
        if (e.kind === 'copyInstruction') {
          if (window.denyCopy || e.scope !== 'p') return false
          window.copied = e.text
          return true
        }
        if (e.kind === 'compose') {
          window.focusRequests++
          return true
        }
        if (e.kind === 'layout')
          return {
            generation: ++seq,
            canvas: { width: 400, height: 320 },
            cx: 200,
            cy: 0,
            floating: false,
            target: e.expanded
              ? { width: 400, height: e.height, radius: 23 }
              : { width: document.querySelector('.compact').offsetWidth, height: 30, radius: 15 },
            animate: e.animate,
          }
      },
    }
  }, website)
  await page.goto('http://notch.test/index.html')
  await page.waitForFunction(() => window.ready)
  // The neutral backdrop and pointer are outside the real Notch document's main surface.
  await page.addStyleTag({
    content: `
    body{min-height:100vh;background:radial-gradient(ellipse at 0% 90%,#36476a,transparent 78%),radial-gradient(ellipse at 100% 12%,#a8b0bc,transparent 74%),linear-gradient(130deg,#46516a,#8796ac)}
    main{left:120px}
    #pointer{position:fixed;top:0;left:0;width:16px;height:22px;pointer-events:none;z-index:120;filter:drop-shadow(0 1px 2px #0008);transform:translate(-30px,-30px)}
  `,
  })
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      '<svg id="pointer" viewBox="0 0 16 22"><path d="M1 1L14 13H8.8L12 19L9 20.5L5.8 14L1.5 18Z" fill="#111" stroke="white" stroke-width="1.35"/></svg>',
    )
    addEventListener(
      'pointermove',
      (e) =>
        (document.getElementById('pointer').style.transform =
          'translate(' + e.clientX + 'px,' + e.clientY + 'px)'),
    )
  })
}

try {
  await bridge()
  const stop = record ? await startRecording() : null
  const move = (x, y) => page.mouse.move(x, y, { steps: record ? 10 : 3 })
  const folded = () => page.waitForSelector('main:not(.expanded,.moving)')
  const opened = () => page.waitForSelector('main.expanded:not(.moving)')
  // Sample the real compositor timeline. Every layer must already be laid
  // out during the reveal, including the last action and the second row.
  const reveal = async (rows) => {
    await page.evaluate(() => {
      const main = document.querySelector('main')
      const footer = main.querySelector('footer')
      const panel = main.querySelector('.panel')
      window.framesSeen = []
      function sample() {
        if (main.matches('.moving.expanded')) {
          window.framesSeen.push({
            h: panel.offsetHeight,
            footer: footer.offsetHeight,
            opacity: Number(getComputedStyle(panel).opacity),
            rows: [...main.querySelectorAll('.flow button')].filter((b) => b.offsetHeight).length,
          })
        }
        if (!main.matches('.expanded:not(.moving)')) requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
    })
    await move(320, 12)
    await opened()
    const frames = await page.evaluate(() => window.framesSeen)
    assert.ok(frames.length, 'the reveal ran')
    const visible = frames.filter((f) => f.opacity > 0.25)
    assert.ok(
      visible.length && visible.every((f) => f.rows >= rows && f.footer && f.h === visible[0].h),
      JSON.stringify(frames),
    )
    return visible[0].h
  }
  if (website) {
    // Observe the actual composited mark throughout both directions and
    // the reply view, including frames in which the content is cross-fading.
    await page.evaluate(() => {
      window.markStats = { frames: 0, missing: 0 }
      const mark = document.querySelector('.mark')
      function sample() {
        const style = getComputedStyle(mark)
        const box = mark.getBoundingClientRect()
        window.markStats.frames++
        if (style.visibility !== 'visible' || +style.opacity < .99 || box.width < 15 ||
            box.left < 0 || box.top < 0 || document.querySelector('.brand-motion')) window.markStats.missing++
        requestAnimationFrame(sample)
      }
      sample()
    })
    async function push(signal, count = 0) {
      const detail = await call('summary', { signal, count })
      await page.evaluate((detail) => {
        for (const type of ['notch-count', 'notch-refresh'])
          window.dispatchEvent(new CustomEvent(type, { detail }))
      }, detail)
      return detail
    }
    await wait(460)
    await snap('site-start')
    await wait(460)
    // Model a slow relay response in this isolated fixture. Local reads
    // normally skip this state. The document and reply use the real gateway.
    await push(compactHint([], [], [], false, 0, 0, 0, 0, { progress: 'reading' }))
    await wait(480)
    await folded()
    const busyAnimations = () => page.evaluate(() =>
      [...document.querySelectorAll('.mark > g,.compact b')].flatMap(n => n.getAnimations().map(a => a.animationName)))
    assert.deepEqual((await busyAnimations()).sort(), ['brand-turn', 'ink-sweep'])
    assert.equal(await page.locator('.mark').evaluate(n => getComputedStyle(n).opacity), '1')
    await snap('site-loading')
    await wait(1610)
    const file = await call('readDocument')
    const read = await push(compactHint([], [], [], false, 0, 0, 0, 0, { pulse: 'read', document: file }))
    await wait(850)
    await folded()
    assert.equal(read.compactLabel, '查阅《优惠计算规则》')
    assert.equal(await page.locator('.compact .signal').isVisible(), false)
    assert.equal(await page.locator('.compact .eventGlyph').count(), 0)
    assert.equal(await page.locator('.mark').evaluate(n => getComputedStyle(n).opacity), '1')
    assert.equal(await page.locator('.compact b').textContent(), read.compactLabel)
    await snap('site-read')
    await wait(3650)
    assert.deepEqual(await busyAnimations(), [])
    await push('online:2')
    await wait(950)
    await call('question')
    await push('online:2', 1)
    await wait(1560)
    await folded()
    assert.deepEqual(await busyAnimations(), [])
    assert.equal(await page.locator('.compact .signal').isVisible(), false)
    await snap('site-question')
    await page.mouse.move(555, 236)
    await page.mouse.move(320, 12, { steps: 27 })
    await opened()
    await wait(1320)
    assert.equal(
      await page
        .locator('.flow button')
        .filter({ hasText: file })
        .locator('.eventGlyph')
        .getAttribute('data-symbol'),
      read.compactGlyph,
    )
    assert.equal(await page.locator('.flow button[data-quick=true] .eventGlyph').first().getAttribute('data-symbol'), 'question')
    await snap('site-both')
    await click('.flow button[data-quick=true] .quick')
    await page.locator('textarea').waitFor()
    await opened()
    await click('.reference button')
    await page.waitForSelector('#reference-text:visible')
    await opened()
    await move(554, 189)
    await wait(1400)
    await snap('site-reference')
    await page.keyboard.press('Escape')
    await opened()
    await wait(950)
    for (const ch of '可以，补上未达到用券门槛的情况。') {
      await page.keyboard.insertText(ch)
      await wait(87)
    }
    await wait(790)
    await snap('site-reply')
    await click('.sendReply')
    await page.locator('.success').waitFor()
    await push('online:2')
    await wait(1250)
    await move(590, 345)
    await folded()
    await wait(970)
    await stop()
    const stats = await page.evaluate(() => window.markStats)
    assert.ok(stats.frames > 30 && !stats.missing, JSON.stringify(stats))
    assert.deepEqual(errors, [])
  } else {
    await move(478, 179)
    await pause(780)
    await reveal(1)
    await snap('reading')
    if (!record) {
      await click('.flow button')
      await page.getByText('仅显示开头部分，打开资料查看全文。').waitFor()
      const article = page.locator('article')
      await wait(380)
      assert.equal(await article.locator('.body').textContent(), '预览图使用长边缩放。\n'.repeat(160).slice(0, 1400).trim())
      const top = await article.evaluate((el) => (el.scrollTop = 90))
      await click('.reuse')
      await page.getByText('已复制', { exact: true }).waitFor()
      assert.equal(await article.evaluate((el) => el.scrollTop), top)
      assert.equal(await page.evaluate(() => window.focusRequests), 0)
      await page.evaluate(() => { window.denyCopy = true })
      await click('.reuse')
      await page.getByText('重试复制').waitFor()
      assert.match(await page.evaluate(() => window.getSelection().toString()), /相册缩略图.md · v1/)
      await page.evaluate(() => {
        window.denyCopy = false
        window.dispatchEvent(new CustomEvent('notch-refresh', { detail: { scope: 'other', hasProject: true } }))
      })
      assert.equal(await article.locator('.body').textContent(), '')
      assert.equal(await article.locator('.context').textContent(), '')
      await publish('相册缩略图')
      await page.locator('.flow button').first().waitFor()
    }
    await pause(1220)
    await move(535, 233)
    await folded()
    await pause(520)
    await call('pair')
    const stopMaterial = recordMaterial ? await startRecording() : null
    await publish('等答复 1')
    if (stopMaterial) await wait(800)
    await pause(1120)
    const height = await reveal(1)
    await pause(980)
    assert.equal(await page.locator('.panel').evaluate((n) => n.offsetHeight), height)
    await snap('waiting')
    assert.equal(await page.locator('[data-linked]').count(), 0)
    await call('consult')
    await publish('图片导出规范')
    await page.locator('.flow button[data-linked]').waitFor()
    assert.match(await page.locator('[data-linked]').innerText(), /图片导出规范.md · v1 · 2 次/)
    assert.match(await page.locator('.flow button').first().innerText(), /等待回复/)
    await pause(1400)
    await snap('consult')
    if (!record) {
      if (stopMaterial) await wait(1450)
      await click('.flow button[data-linked]')
      await page.locator('article .body').filter({ hasText: '对外分享时移除地理位置' }).waitFor()
      await move(333, 21)
      await wait(400)
      await snap('material')
      if (stopMaterial) await wait(1750)
      await click('.choice .reuse')
      await page.getByText('已复制', { exact: true }).waitFor()
      const prompt = await page.evaluate(() => window.copied)
      assert.match(prompt, /设计\/图片导出规范\.md · v1/)
      assert.doesNotMatch(prompt, /移除地理位置/)
      if (stopMaterial) await wait(1100)
      await click('.all')
      await page.locator('.flow button[data-linked]').waitFor()
      assert.equal(await page.locator('article .body').textContent(), '')
      if (stopMaterial) {
        await move(540, 252)
        await folded()
        await wait(700)
        await stopMaterial()
        await move(320, 12)
        await opened()
      }
    }
    await click('.preview')
    await pause(1250)
    await call('answer')
    await publish('新答复 1')
    await page
      .getByText(/会移除定位/)
      .first()
      .waitFor()
    await move(502, 120)
    await pause(1700)
    await snap('answer')
    assert.equal(await page.locator('.flow [data-row-key] + button[data-linked]').count(), 1)
    await move(548, 305)
    await folded()
    await pause(730)
    const id = await call('question')
    await publish('等你回复 1', [0, 0, 1, 0])
    await pause(1250)
    await snap('compact')
    await reveal(1)
    assert.equal(await page.locator('.flow button:visible').count(), 1)
    await click('.recent')
    await opened()
    assert.ok(await page.locator('.flow button:visible').count() >= 3)
    await click('.recent')
    await opened()
    assert.doesNotMatch(await page.locator('main').innerText(), /具体的拍摄时间/)
    await pause(800)
    const origin = page.locator('footer button:last-child')
    assert.equal((await origin.innerText()).trim(), '查看讨论')
    await snap('overview')
    await click('.flow button[data-quick=true] .quick')
    await page.locator('textarea').waitFor()
    await move(456, 180)
    await pause(1000)
    const reply = '只显示日期，具体时间也隐藏吧。'
    for (const ch of reply) {
      await page.keyboard.insertText(ch)
      await wait(record ? 100 : 6)
    }
    await pause(560)
    await snap('reply')
    await click('.reference button')
    await page.waitForSelector('#reference-text:visible')
    await opened()
    await wait(500)
    assert.match(await page.locator('#reference-text').textContent(), /地理位置|缩略图/)
    await snap('reply-reference')
    await page.keyboard.press('Escape')
    await opened()
    assert.equal(await page.locator('#reference-text').textContent(), '')
    assert.equal(await page.locator('textarea').inputValue(), reply)
    await click('header .all')
    await page.locator('.quick').filter({ hasText: '继续回复' }).waitFor()
    await opened()
    await pause(860)
    assert.equal((await origin.innerText()).trim(), '查看讨论')
    await snap('resume')
    await click('.flow button[data-draft=true] .quick')
    await page.locator('textarea').waitFor()
    assert.equal(await page.locator('textarea').inputValue(), reply)
    await pause(650)
    await click('.sendReply')
    await page.locator('.success').waitFor()
    const result = await publish('在线 2')
    assert.equal(result.find((m) => m.questionKey === 'message:' + id)?.actorId, 'me')
    await wait(435)
    const fits = () => page.locator('article').evaluate((node) => node.scrollHeight <= node.clientHeight + 1)
    await snap('sent')
    assert.ok(await fits(), 'A short confirmation should fit without a scrollbar')
    await move(305, 60)
    await page.waitForSelector('main:not(.reviewing,.moving)')
    await pause(610)
    await move(567, 320)
    await folded()
    await pause(770)
    await call('decision')
    await publish('待决策 1', [1, 0, 0, 0])
    await pause(1020)
    await move(320, 15)
    await page.mouse.click(320, 15)
    await opened()
    await pause(600)
    assert.equal(await page.locator('.activity-mode section').isVisible(), false)
    await click('[data-decide=true] .quick')
    await page.locator('button.yes').waitFor()
    await move(461, 195)
    await pause(1860)
    await snap('decision')
    await click('button.yes')
    await pause(900)
    await click('button.yes')
    await page.locator('.result.success').filter({ hasText: '已通过' }).waitFor()
    await publish('在线 2')
    await pause(910)
    await snap('approved')
    assert.ok(await fits(), 'A short decision should fit without a scrollbar')
    await move(554, 329)
    await folded()
    await pause(1020)
    await move(471, 271)
    await pause(400)
    await snap('rest')
    const draftId = await call('draft')
    await publish('资料草稿 1', undefined, 'draft')
    await pause(1150)
    await move(320, 12)
    await opened()
    await page.locator('.task').filter({ hasText: '图片导出规范.md' }).waitFor()
    assert.doesNotMatch(await page.locator('.task').innerText(), /调整分享设置|隐藏拍摄位置|设计\//)
    await pause(1550)
    await snap('draft')
    assert.equal(await page.locator('.flow button[data-event-key]').count(), 5)
    assert.equal(await page.locator('.flow button').filter({ hasText: '你已通过' }).count(), 1)
    assert.equal(await page.locator('footer button:last-child').isVisible(), false)
    await click('.task .quick')
    await page.getByRole('article', { name: '草稿说明' }).filter({ hasText: '调整分享设置' }).waitFor()
    await opened()
    assert.match(await page.locator('.source').innerText(), /基于 v1/)
    assert.doesNotMatch(await page.locator('article').innerText(), /隐藏拍摄位置|设计\//)
    assert.equal(await page.evaluate(() => window.openedDraft), undefined)
    await snap('draft-summary')
    await pause(1100)
    await click('.choice .full')
    await folded()
    assert.equal(await page.evaluate(() => window.openedDraft), draftId)
    await move(543, 260)
    await pause(750)
    if (stop) await stop()
    // A brief pass should stay quiet. Stale folded hints and slower gateway
    // data should settle once, with no second expansion after the first.
    await page.mouse.move(320, 12)
    await page.mouse.move(555, 360)
    await wait(200)
    assert.equal(await page.locator('main.expanded').count(), 0)
    await page.evaluate(() => {
      window.settled = []
      window.slowRead = true
      window.dispatchEvent(new CustomEvent('notch-refresh', { detail: { activityRows: 1 } }))
    })
    await page.mouse.move(320, 12)
    await opened()
    await page.locator('.task').filter({hasText:'图片导出规范.md'}).waitFor()
    assert.equal(await page.locator('.flow button:visible').count(), 1)
    assert.equal(await page.locator('button[data-linked]').count(), 1)
    await wait(480)
    const settled = await page.evaluate(() => {
      window.slowRead = false
      return window.settled
    })
    assert.equal(settled.length, 1, 'delayed IPC should retarget the in-flight reveal')
    assert.equal(settled[0], 152, 'only the current draft is revealed')
    await page.mouse.move(560, 350)
    await folded()
    // Re-enter halfway through an automatic fold. An interrupted fold should
    // restore the live view, not reset it or close again on a stale timer.
    await page.mouse.move(320, 12)
    await opened()
    await page.mouse.move(560, 350)
    // Selector polling backs off and can miss the entire 320 ms transition.
    await page.waitForFunction(() => !!document.querySelector('main.moving:not(.expanded)'), null, {
      polling: 'raf',
    })
    await wait(75)
    await page.mouse.move(320, 12)
    await opened()
    await wait(440)
    assert.equal(await page.locator('main.expanded').count(), 1)
    await page.mouse.move(560, 350)
    await folded()
    assert.deepEqual(errors, [])
  }
} catch (e) {
  console.error(e, errors, await page.locator('main').innerText())
  await snap('error')
  process.exitCode = 1
} finally {
  await browser.close()
  replies.close()
  process.stdin.unref?.()
}
