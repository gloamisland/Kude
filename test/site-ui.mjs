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
    assert.deepEqual(
      (await page.locator('.sessions .endpoint').allInnerTexts()).map((label) => label.trim()),
      Array(4).fill(en ? 'Local agent' : '本地 Agent'),
    )
    assert.equal(await page.locator('.participant use[href="#local-agent"]').count(), 4)
    const labels = await page.locator('.participant .source-label').allInnerTexts()
    assert.equal(new Set(labels.map((label) => label.trim())).size, 4)
    assert.equal(await page.locator('.sessions').count(), 2)
    assert.equal(await page.locator('.local .participant').count(), 2)
    assert.equal(await page.locator('.peers .participant').count(), 2)
    assert.equal(await page.locator('.network button').count(), 0)
    const resources = page.locator('.network .project-node')
    assert.deepEqual(await resources.allInnerTexts(), en ? ['Project knowledge', 'Human decisions'] : ['项目知识', '人工决策'])
    for (const [index, name] of ['knowledge', 'desktop'].entries()) {
      const link = resources.nth(index)
      const target = new URL(await link.getAttribute('href'), page.url())
      assert.ok(target.pathname.endsWith('/guide/' + (en ? 'en-' : '') + name + '.html'))
    }
    await resources.first().focus()
    await page.keyboard.press('Tab')
    assert.equal(await resources.last().evaluate((el) => document.activeElement === el), true)
    await resources.last().blur()
    for (const w of [320, 390, 620, 621, 720, 900, 901, 1440]) {
      await width(w)
      await page.waitForFunction(() => {
        const boxes = (selector) => Array.from(document.querySelectorAll(selector), (el) => el.getBoundingClientRect())
        const [hub] = boxes('.hub-icon')
        const [top, bottom] = boxes('.project-node')
        const [upper, lower] = boxes('.wires .branch')
        const lines = boxes('.wires .rail')
        const cards = boxes('.participant')
        const near = (a, b) => Math.abs(a - b) < 2
        return lines.length === 4 && upper && lower &&
          near(upper.top, top.bottom) && near(upper.bottom, hub.top) &&
          near(lower.top, hub.bottom) && near(lower.bottom, bottom.top) &&
          near(upper.left, hub.left + hub.width / 2) && near(lower.left, upper.left) &&
          near(upper.height, lower.height) &&
          cards.every((card, i) => i < 2
            ? near(lines[i].left, card.right) && near(lines[i].right, hub.left)
            : near(lines[i].right, card.left) && near(lines[i].left, hub.right))
      })
      assert.equal(await page.locator('.branch').first().evaluate((el) => getComputedStyle(el).strokeDasharray !== 'none'), true)
      for (const side of ['local', 'peers']) {
        const [upper, lower] = await page.locator('.' + side + ' .participant').evaluateAll((nodes) =>
          nodes.map((node) => node.getBoundingClientRect().toJSON()),
        )
        assert.ok(lower.top - upper.bottom >= 50)
      }
      if (w === 320) await snap(en ? 'flow-small-en' : 'flow-small')
    }
    assert.equal(
      await page.locator('.fabric').evaluate((el) => el.getAnimations({ subtree: true }).length),
      0,
    )
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.waitForFunction(
      () => document.querySelector('.wires').getAnimations({ subtree: true }).length > 0,
    )
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const checkGuide = async (link, slug) => {
      const url = new URL(await link.getAttribute('href'), page.url())
      assert.ok(url.pathname.endsWith('/guide/' + prefix + slug + '.html'))
      assert.equal(url.searchParams.get('theme'), 'dark')
      assert.equal(url.searchParams.get('lang'), en ? 'en' : 'zh-CN')
    }
    const paths = ['quickstart', 'joining', 'relay']
    const cards = page.locator('#start .columns > div')
    assert.equal(await cards.count(), paths.length)
    for (const [i, slug] of paths.entries())
      await checkGuide(cards.nth(i).locator('a').first(), slug)
    const topics = ['knowledge', 'knowledge', 'inbox', 'desktop']
    const tabs = await page.locator('.steps button').all()
    assert.equal(tabs.length, topics.length)
    for (const viewport of [1440, 360]) {
      await width(viewport)
      for (const [i, tab] of tabs.entries()) {
        await tab.click()
        await checkGuide(page.locator('#tour figcaption a'), topics[i])
        const description = page.locator('#tour .step-description')
        assert.equal(await description.isVisible(), true)
        assert.equal(await description.textContent(), await tab.locator('.step-summary').textContent())
        const preview = page.locator('.zoom img')
        await preview.evaluate((el) => el.decode())
        assert.equal(await preview.getAttribute('src'), 'assets/' + await tab.getAttribute('data-image') + '.png')
        assert.equal(await tab.getAttribute('aria-pressed'), 'true')
        await page.locator('.zoom').click()
        await page.locator('dialog[open]').waitFor()
        await page.keyboard.press('Escape')
      }
    }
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
    await page.waitForURL(url => url.pathname.endsWith(en ? '/en.html' : '/index.html'))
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
  assert.equal(await page.locator('#get-app').getAttribute('href'), await page.locator('[data-target=download]').getAttribute('href'))
  assert.equal(await page.locator('header a.repository').getAttribute('href'), 'https://github.com/example/workspace')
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
