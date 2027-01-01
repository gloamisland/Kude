import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { buildSite, pages } from '../scripts/site.mjs'

test('双语官网、协作路径、主题、子目录、离线手册与键盘检索', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-site-'))
  let browser
  t.after(async () => {
    await browser?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  await mkdir('artifacts', { recursive: true })
  const home = join(dir, 'site', 'workspace')
  await buildSite(home)
  browser = await chromium.launch({
    channel: process.env.WORKSPACE_BROWSER || 'msedge',
    headless: true,
    args: ['--disable-lcd-text'],
  })
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(5000)
  page.setDefaultNavigationTimeout(20000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('requestfailed', (r) => {
    if (!r.failure()?.errorText.includes('ABORTED')) errors.push(r.url())
  })
  await page.route(/^https?:/, (r) => {
    errors.push(r.request().url())
    return r.abort()
  })
  const open = () => page.goto(pathToFileURL(join(home, 'index.html')).href)
  const width = async (width) => {
    await page.setViewportSize({ width, height: width < 490 ? 820 : 950 })
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      'overflow ' + page.url() + ' ' + width,
    )
  }
  const snap = async (name) => {
    await page.mouse.move(1, 1)
    await page.screenshot({ path: 'artifacts/' + name + '.png', animations: 'disabled' })
  }
  for (const en of [false, true]) {
    const prefix = en ? 'en-' : ''
    await page.goto(
      pathToFileURL(join(home, en ? 'en.html' : 'index.html')).href + '?lang=' + (en ? 'en' : 'zh-CN'),
    )
    const github = page.locator('header a.repository')
    assert.equal(await github.getAttribute('href'), 'https://github.com/gloamisland/Kude')
    assert.ok(await github.locator('svg').isVisible())
    const theme = page.locator('#theme')
    const toggle = page.locator('a.language')
    // The parser creates <html> before the blocking theme script runs.
    const mode = () => page.locator('html[data-theme]').getAttribute('data-theme')
    if ((await mode()) === 'light') await theme.click()
    assert.equal(await theme.innerText(), '')
    const shape = () =>
      theme.evaluate((b) => [b.offsetWidth, b.offsetHeight, getComputedStyle(b).borderRadius, b.innerHTML])
    const original = await shape()
    assert.deepEqual(original.slice(0, 2), [36, 36])
    await snap(en ? 'official-en' : 'official')
    assert.equal(await page.locator('[data-target=download]').isVisible(), false)
    assert.equal(await page.locator('#get-app').getAttribute('href'), '#start')
    for (const w of [320, 390, 770, 980, 1440]) await width(w)
    assert.equal(await page.locator('.wires path').count(), 4)
    assert.equal(await page.locator('.person').count(), 4)
    assert.equal(await page.locator('.transport').isVisible(), false)
    assert.equal(
      await page.locator('.fabric').evaluate((el) => el.getAnimations({ subtree: true }).length),
      0,
    )
    assert.equal(await page.locator('.m4').evaluate((el) => getComputedStyle(el).opacity), '1')
    for (const w of [320, 390, 620, 621, 790, 791, 980, 1440]) {
      await width(w)
      const fits = await page.locator('.fabric').evaluate((el) => {
        const nodes = [...el.querySelectorAll('.person,.sheet')]
        const rects = nodes.map((n) => n.getBoundingClientRect())
        return rects.every(
          (r, i) =>
            nodes[i].scrollWidth <= nodes[i].clientWidth + 1 &&
            rects.every(
              (b, j) =>
                j === i || r.right <= b.left || b.right <= r.left || b.bottom <= r.top || r.bottom <= b.top,
            ),
        )
      })
      assert.ok(fits, 'diagram overlaps at ' + w + ' ' + prefix)
    }
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.locator('.playing').click()
    assert.equal(
      await page
        .locator('.fabric')
        .evaluate((el) => el.getAnimations({ subtree: true }).some((a) => a.playState === 'running')),
      false,
    )
    await page.locator('.transport').click()
    await page
      .locator('.fabric')
      .evaluate((el) => el.getAnimations({ subtree: true }).forEach((a) => a.finish()))
    await page.locator('.transport:not(.playing)').waitFor()
    await page.locator('.transport').click()
    await page.locator('.playing').waitFor()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.locator('.transport').waitFor({ state: 'hidden' })
    const checkGuide = async (link, slug) => {
      const url = new URL(await link.getAttribute('href'), page.url())
      assert.ok(url.pathname.endsWith('/guide/' + prefix + slug + '.html'))
      assert.equal(url.searchParams.get('theme'), 'dark')
      assert.equal(url.searchParams.get('lang'), en ? 'en' : 'zh-CN')
    }
    const navigation = page.locator('nav a')
    assert.deepEqual(await navigation.allTextContents(), en ? ['Get started', 'Docs'] : ['快速开始', '文档'])
    assert.equal(await navigation.first().getAttribute('href'), '#start')
    assert.doesNotMatch(
      await page.locator('#tour').innerText(),
      /通讯录|联系人导入|contacts|\b(?:Alex|Sam|Max|Jo)\b/i,
    )
    const paths = ['quickstart', 'joining', 'relay']
    const cards = page.locator('#start .columns > div')
    assert.equal(await cards.count(), paths.length)
    for (const [i, slug] of paths.entries()) await checkGuide(cards.nth(i).locator('a').first(), slug)
    const topics = ['knowledge', 'inbox', 'desktop']
    for (const viewport of [1440, 360]) {
      await width(viewport)
      for (const [i, slug] of topics.entries()) {
        const feature = page.locator('.feature').nth(i)
        await checkGuide(feature.locator('a'), slug)
        assert.equal(await feature.locator('.scene-control').isVisible(), false)
        await feature.locator('.zoom').click()
        await page.locator('dialog[open] img').evaluate((img) => img.decode())
        await page.keyboard.press('Escape')
        assert.equal(await page.locator('dialog').isVisible(), false)
      }
    }
    // Fresh navigation with motion enabled exercises viewport-driven playback.
    await width(1440)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.reload()
    assert.equal(await page.locator('.pitch small').count(), 0)
    assert.doesNotMatch(await page.locator('#start').innerText(), /WebView2/i)
    for (const scene of await page.locator('#tour .scene').all()) {
      const awaitState = (state) =>
        scene
          .locator('..')
          .locator('.scene[data-state="' + state + '"]')
          .waitFor()
      const playback = scene.locator('.scene-control')
      await scene.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
      await awaitState('playing')
      await playback.click()
      await awaitState('paused')
      await scene.locator('.zoom').click()
      const pausedClip = page.locator('dialog[open] video')
      await pausedClip.waitFor()
      assert.equal(await pausedClip.evaluate((v) => v.paused), true)
      await page.keyboard.press('Escape')
      await awaitState('paused')
      await playback.click()
      await awaitState('playing')
      if (await scene.evaluate((el) => el.closest('article').classList.contains('f0'))) {
        // Open in the same turn as a new load, before the first frame can arrive.
        await scene.evaluate((el) => {
          el.querySelector('video').load()
          el.querySelector('.zoom').click()
        })
      } else await scene.locator('.zoom').click()
      await awaitState('away')
      await page.locator('dialog[open] video').waitFor()
      await page.waitForFunction(() => document.querySelector('dialog[open] video')?.currentTime > 0)
      assert.equal(await page.locator('#caption').isVisible(), false)
      await page.locator('dialog[open] video').dispatchEvent('error')
      await page.locator('dialog[open] img').waitFor()
      await page.keyboard.press('Escape')
      await awaitState('playing')
      await scene.locator('video').evaluate(async (v) => {
        if (v.readyState < 2)
          await new Promise((ok, fail) => {
            v.onloadeddata = ok
            v.onerror = fail
          })
        if (v.videoWidth < 900 || !(v.duration > 5)) throw Error('Missing product recording')
        v.currentTime = v.duration - 0.14
      })
      await awaitState('done')
      await playback.click()
      await awaitState('playing')
    }
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.locator('.scene-control').last().waitFor({ state: 'hidden' })
    await page.locator('.demo').click()
    await page.waitForFunction(() => document.querySelector('.viewer video').currentTime > 0)
    await page.locator('.viewer video').evaluate((v) => {
      v.currentTime = 22
    })
    await page
      .locator('#caption')
      .filter({ hasText: en ? 'original session' : '原对话' })
      .waitFor()
    await page.locator('.viewer button').click()
    await page.waitForFunction(() => !document.querySelector('.viewer video').hasAttribute('src'))
    await width(1440)
    await theme.click()
    assert.equal(await mode(), 'light')
    await page.locator('nav [data-target=guide]').click()
    await page.locator('.directory').first().waitFor()
    assert.equal(await mode(), 'light')
    assert.deepEqual(await shape(), original)
    await page.locator('#chapters a[href*="how-it-works"]').click()
    await page.locator('.routing button').first().click()
    assert.equal(await page.locator('.path span').count(), 3)
    await page.locator('.routing button').last().click()
    assert.equal(await page.locator('.path span').count(), 5)
    await toggle.click()
    await page.waitForURL((url) => url.pathname.endsWith('/' + (en ? '' : 'en-') + 'how-it-works.html'))
    assert.equal(await mode(), 'light')
    await toggle.click()
    await page.waitForURL((url) => url.pathname.endsWith('/' + prefix + 'how-it-works.html'))
    await snap(en ? 'handbook-en' : 'handbook-routes')
    await theme.click()
    await width(320)
    await page.locator('button.menu:visible').click()
    await page.locator('#chapters:visible').waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('#chapters').isVisible(), false)
    await width(1440)
    await page.keyboard.press('/')
    await page.keyboard.type('project_guide')
    const first = page.locator('#matches a').first()
    await first.waitFor()
    assert.equal((await first.getAttribute('href')).includes('/en-'), en)
    await page.keyboard.press('ArrowDown')
    assert.ok(await first.evaluate((a) => a === document.activeElement))
    await page.keyboard.press('Enter')
    await page.locator('main :target').first().waitFor()
    assert.equal(await mode(), 'dark')
    await page.locator('.brand').click()
    await page.waitForURL((url) => url.pathname.endsWith(en ? '/en.html' : '/index.html'))
    assert.equal(await page.locator('html').getAttribute('lang'), en ? 'en' : 'zh-CN')
    assert.equal(await mode(), 'dark')
  }
  await open()
  await page.waitForURL((url) => url.pathname.endsWith('/en.html'))
  await page.goto(pathToFileURL(join(home, 'guide', 'desktop.html')).href)
  await page.waitForURL((url) => url.pathname.endsWith('/en-desktop.html'))
  await page.locator('header a.language').click()
  await page.waitForURL((url) => url.pathname.endsWith('/desktop.html'))
  await open()
  assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN')
  for (const [, slug] of pages) {
    await page.goto(
      pathToFileURL(join(home, 'guide', slug + '.html')).href +
        '?lang=' +
        (slug.startsWith('en-') ? 'en' : 'zh-CN'),
    )
    await page.locator('main h1').first().waitFor()
    assert.equal(await page.locator('#chapters [aria-current]').count(), 1, slug)
    assert.ok(await page.locator('header a.repository svg').isVisible(), slug)
    await page.locator('main img[src]').evaluateAll(async (images) => {
      for (const img of images) {
        img.loading = 'eager'
        await img.decode()
      }
    })
    await width(320)
    await width(390)
    await width(1440)
  }
  await page.evaluate(() => localStorage.clear())
  await buildSite(home, {
    repo: 'example/workspace',
    release: true,
    baseURL: 'https://example.org/workspace',
  })
  await open()
  assert.equal(await page.locator('#source-hint').isVisible(), false)
  assert.equal(
    await page.locator('#get-app').getAttribute('href'),
    await page.locator('[data-target=download]').getAttribute('href'),
  )
  assert.equal(
    await page.locator('header a.repository').getAttribute('href'),
    'https://github.com/example/workspace',
  )
  assert.equal(
    await page.locator('meta[property="og:image"]').getAttribute('content'),
    'https://example.org/workspace/assets/social.png',
  )
  for (const k of ['repo', 'guide', 'source', 'download', 'relay', 'docs', 'releases']) {
    const target = page.locator('[data-target="' + k + '"]').first()
    assert.equal(await target.getAttribute('hidden'), null, k)
    if (['download', 'relay', 'source'].includes(k))
      assert.match(
        await target.getAttribute('href'),
        /^https:\/\/github.com\/example\/workspace\/releases\/download\//,
      )
  }
  for (const w of [320, 390, 780, 980, 1360]) await width(w)
  assert.deepEqual(errors, [])
})
