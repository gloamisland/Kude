import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { openGateway } from '../gateway/index.mjs'

test('桌面桥只在已配置在线渠道时查询，失败后可重试，准备好后仍须确认重启', async (t) => {
  const browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  t.after(() => browser.close())
  const bridge = await readFile('src-tauri/src/bridge.js', 'utf8')
  for (const online of [false, true]) {
    const page = await browser.newPage()
    page.setDefaultTimeout(10000)
    await page.route('**/*', (route) =>
      route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<button data-desktop-action="check-online">检查更新</button><button data-desktop-action="launch-installed">重启更新</button>',
      }),
    )
    const installHost = (online) => {
      const real = window.setTimeout
      window.setTimeout = (callback, ms, ...args) => {
        if (ms === 15000) {
          window.cleanup = callback
          return 0
        }
        if (ms === 5000) {
          window.autoCheck = callback
          return 0
        }
        return real(callback, ms, ...args)
      }
      window.calls = []
      let ready = false
      window.__TAURI_INTERNALS__ = {
        async invoke(cmd, { action, data }) {
          window.calls.push([action, data])
          if (action === 'state') return { version: '1.2.0', desktopPlugins: [] }
          if (action === 'installed-update')
            return { online, installed: online, version: ready ? '1.2.1' : '' }
          if (action === 'check-online') {
            if (window.calls.filter(([a]) => a === action).length === 1) throw '无法检查更新'
            window.dispatchEvent(new CustomEvent('workspace:download', { detail: 61 }))
            await new Promise((resolve) => (window.complete = resolve))
            ready = true
            return { online, version: '1.2.1' }
          }
        },
      }
    }
    // Install the host and the real bridge in a single, ordered document init.
    // The signal is an attribute, independent of the first visible frame.
    await page.addInitScript({ content: `(${installHost})(${online});\n${bridge}` })
    await page.goto('http://127.0.0.1:43101/', { timeout: 20000 })
    await page.locator('html[data-online-updates="' + online + '"]').waitFor({
      state: 'attached',
      timeout: 15000,
    })
    assert.equal(await page.evaluate(() => calls.some(([a]) => a === 'installed-update')), true)
    if (!online) {
      await page.getByText('检查更新').click()
      assert.equal(
        await page.evaluate(() => !!window.autoCheck || calls.some(([a]) => a === 'check-online')),
        false,
      )
    } else {
      await page.evaluate(() => {
        document.documentElement.dataset.workspaceUpdateReady = 'busy'
      })
      assert.equal(await page.evaluate(() => !!window.cleanup), false)
      await page.evaluate(() => (document.documentElement.dataset.workspaceUpdateReady = 'ready'))
      await page.waitForFunction(() => !!window.cleanup)
      await page.evaluate(() => {
        window.cleanup()
        document.documentElement.dataset.workspaceUpdateReady = 'busy'
      })
      assert.equal(await page.evaluate(() => calls.filter(([a]) => a === 'prune-versions').length), 1)
      await page.evaluate(() => window.autoCheck())
      await page.locator('html[data-update-error="无法检查更新"]').waitFor()
      await page.getByText('检查更新').click()
      await page.locator('html[data-update-phase="downloading"][data-update-percent="61"]').waitFor()
      await page.evaluate(() => window.complete())
      await page.locator('html[data-installed-version="1.2.1"]').waitFor()
      await page.getByText('重启更新').click()
      assert.equal(await page.evaluate(() => calls.some(([a]) => a === 'launch-installed')), false)
      await page.evaluate(() => (document.documentElement.dataset.workspaceUpdateReady = 'ready'))
      await page.getByText('重启更新').click()
      assert.deepEqual(await page.evaluate(() => calls.filter(([a]) => a === 'launch-installed')), [
        ['launch-installed', { version: '1.2.1' }],
      ])
    }
    await page.close()
  }
})

test('更新保护覆盖欢迎页、编辑框、跨项目草稿、附件、提及与未确认的请求', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-update-ui-'))
  let browser, g, resume
  t.after(async () => {
    resume?.()
    await browser?.close()
    await g?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const empty = { discover: async () => [] }
  g = await openGateway({ dir, demo: false, nativeAdapters: { Codex: empty, 'Claude Code': empty } })
  const bundle = await build({ build: { write: false }, logLevel: 'error' })
  const files = new Map(bundle.output.map((item) => [item.fileName, item.code ?? item.source]))
  browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1080, height: 700 } })
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  let block = 'state'
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== g.origin) return route.abort()
    if (url.pathname === '/api') {
      const { action } = route.request().postDataJSON()
      if (action === block) {
        block = null
        await new Promise((resolve) => {
          resume = resolve
        })
        if (action === 'send') return route.abort()
      }
      return route.continue()
    }
    const name = url.pathname.slice(1) || 'index.html'
    if (!files.has(name)) return route.fulfill({ status: 404 })
    return route.fulfill({
      body: files.get(name),
      contentType: name.endsWith('.html')
        ? 'text/html; charset=utf-8'
        : name.endsWith('.css')
          ? 'text/css'
          : 'application/javascript',
    })
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const pending = (version, reason) =>
    page.evaluate((detail) => window.dispatchEvent(new CustomEvent('workspace:update-pending', { detail })), {
      version,
      reason,
    })
  const notice = page.locator('.updateNotice')
  const trigger = notice.locator('.updateTrigger')
  const card = notice.locator('.updateCard')
  const expand = async () => {
    if (!(await card.isVisible())) await trigger.click()
    await card.waitFor()
  }
  const status = async (value) => {
    await expand()
    // A background refresh may start between two browser calls. Observe the
    // guard and both controls in the same frame, including during a blocked send.
    await page.waitForFunction(
      (v) => {
        const card = document.querySelector('.updateCard:popover-open')
        return (
          document.documentElement.dataset.workspaceUpdateReady === v &&
          card?.querySelectorAll('[data-desktop-action=apply-update]').length === (v === 'ready' ? 1 : 0) &&
          !!card?.querySelector('[data-desktop-action=cancel-update]:enabled')
        )
      },
      value,
      { timeout: 6000 },
    )
  }
  const snapshot = async (name) => {
    if (process.env.WORKSPACE_CAPTURE_UPDATE)
      await page.screenshot({ path: 'artifacts/update-' + name + '.png' })
  }
  await page.goto(g.url)
  await page.locator('.startup').waitFor()
  await pending('1.2.0')
  await status('busy')
  resume()
  await page.locator('.launchHome').waitFor()
  await status('ready')
  await page.keyboard.press('Escape')
  await card.waitFor({ state: 'hidden' })
  await snapshot('welcome')
  await button('创建项目').click()
  await page.getByLabel('项目名称', { exact: true }).fill('未提交项目')
  await page.locator('html[data-workspace-update-ready="draft"]').waitFor()
  await notice.waitFor({ state: 'detached' })
  assert.equal(await page.locator('dialog .updateNotice').count(), 0)
  await pending('1.2.1')
  assert.equal(await page.getByLabel('项目名称', { exact: true }).inputValue(), '未提交项目')
  await snapshot('dialog')
  await page.keyboard.press('Escape')
  await status('ready')
  await pending('')
  await notice.waitFor({ state: 'detached' })
  await page.goto('about:blank')
  await g.action('createProject', { name: '资料校对', owner: '小陈' })
  const { id: projectId } = await g.action('createProject', { name: '团队项目', owner: '小陈' })
  const state = await g.action('state', { projectId })
  await g.action('addAgent', { projectId, name: '接口', host: 'Codex', spaceIds: [state.spaces[0].id] })
  await page.goto(g.url)
  await page.locator('.projectHome .homeRoom').filter({ hasText: '综合讨论' }).click()
  const compose = page.locator('#compose')
  await compose.fill('私有草稿内容')
  await page.waitForFunction(() => document.documentElement.dataset.workspaceUpdateReady === 'draft')
  const before = await compose.boundingBox()
  await pending('1.2.1')
  await trigger.waitFor()
  assert.deepEqual(await compose.boundingBox(), before)
  assert.equal(await page.locator('.navFoot .updateTrigger').count(), 1)
  await snapshot('sidebar')
  await page.locator('.appBar .collapseNav').click()
  await page.locator('.compactNav .updateTrigger').waitFor()
  await expand()
  await snapshot('compact')
  await page.keyboard.press('Escape')
  await card.waitFor({ state: 'hidden' })
  await page.locator('.appBar .collapseNav').click()
  await page.locator('.shell:not(.compactNav) .updateTrigger').waitFor()
  await status('draft')
  await button('查看草稿').click()
  await page.getByRole('dialog', { name: '消息草稿' }).waitFor()
  assert.equal(await notice.count(), 0)
  await page.keyboard.press('Escape')
  await status('draft')
  assert.doesNotMatch(await notice.innerText(), /私有草稿内容/)
  const switchTo = async (name) => {
    await page.locator('.projectSwitch').click()
    await page.locator('.projectMenu').getByText(name, { exact: true }).click()
    await button('切换项目 · ' + name).waitFor()
  }
  await switchTo('资料校对')
  await page.locator('.projectHome .homeRoom').filter({ hasText: '综合讨论' }).click()
  await button('写笔记').click()
  await status('draft')
  assert.equal(await compose.inputValue(), '')
  assert.match(await notice.innerText(), /团队项目/)
  await page
    .locator('input[type=file][data-draft]')
    .setInputFiles({ name: '未发送.md', mimeType: 'text/plain', buffer: Buffer.from('不外发') })
  await button('移除附件').waitFor()
  await status('draft')
  assert.match(await notice.innerText(), /2 个项目/)
  assert.doesNotMatch(await notice.innerText(), /未发送.md|不外发/)
  await snapshot('drafts')
  await switchTo('团队项目')
  assert.equal(await compose.inputValue(), '私有草稿内容')
  await compose.clear()
  await status('draft')
  await switchTo('资料校对')
  await button('移除附件').click()
  await status('ready')
  await switchTo('团队项目')
  await button('提及成员或会话').click()
  await page.locator('.targets [aria-pressed=false]').click()
  await page.locator('.targets').waitFor({ state: 'hidden' })
  await status('draft')
  await page.locator('button[title^="移除 我的接口"]').click()
  await status('ready')
  block = 'send'
  await compose.fill('未确认的消息')
  await button('发送消息').click()
  await status('busy')
  resume()
  await status('draft')
  assert.equal(await compose.inputValue(), '未确认的消息')
  await page.locator('.toast.bad .iconBtn').click()
  await button('发送消息').click()
  await status('ready')
  await snapshot('ready')
  await pending('1.2.1', '正在写入 Git，完成后可重试。')
  await expand()
  await notice.getByText(/正在写入 Git/).waitFor()
  await status('ready')
  for (const width of [1080, 800, 360]) {
    await page.setViewportSize({ width, height: 620 })
    if (width <= 790) await button('导航').click()
    await expand()
    const bounds = await card.boundingBox()
    assert.ok(
      bounds.x >= 0 && bounds.x + bounds.width <= width && bounds.y >= 0 && bounds.y + bounds.height <= 620,
    )
    assert.equal(await notice.evaluate((n) => n.scrollWidth <= n.clientWidth + 1), true)
    assert.ok(
      await page.locator('.shell').evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight + 1),
    )
    await snapshot('ready-' + width)
  }
  await pending('')
  await notice.waitFor({ state: 'detached' })
  await page.setViewportSize({ width: 1120, height: 720 })
  await page.evaluate(() => {
    const d = document.documentElement.dataset
    d.workspaceVersion = '1.2.0'
    d.onlineUpdates = 'false'
    window.dispatchEvent(new CustomEvent('workspace:desktop'))
  })
  await button('应用设置').click()
  await button('版本与更新').click()
  await page.getByText(/当前运行的是便携版/).waitFor()
  assert.equal(await button('检查更新').count(), 0)
  assert.equal(await page.getByText('已是最新版本').count(), 0)
  const updateState = (values) =>
    page.evaluate((values) => {
      Object.assign(document.documentElement.dataset, values)
      window.dispatchEvent(new CustomEvent('workspace:desktop'))
    }, values)
  await updateState({ onlineUpdates: 'true', updateTrack: 'preview', appInstalled: 'true' })
  await button('切换到稳定版').waitFor()
  await updateState({ updateTrack: 'stable' })
  await button('切换到预览版').waitFor()
  await updateState({ updateTrack: 'preview' })
  await button('检查更新').waitFor()
  await snapshot('version')
  await updateState({ updatePhase: 'checking' })
  assert.ok(await button('正在检查…').isDisabled())
  await updateState({ updatePhase: 'current' })
  await page.getByText('已是最新版本').waitFor()
  await updateState({ updateError: '检查失败', updatePhase: '' })
  await button('重试').waitFor()
  await updateState({ updateError: '', updatePhase: 'downloading', updatePercent: '61' })
  await page.getByText('正在下载更新 · 61%').waitFor()
  await updateState({ updatePhase: '' })
  // An expired handoff must not discard the installer's discovery.
  await pending('1.2.1')
  await page.evaluate(() => {
    document.documentElement.dataset.installedVersion = '1.2.1'
    window.dispatchEvent(new CustomEvent('workspace:installed-update'))
  })
  await pending('')
  await page.locator('.versionPage [data-desktop-action=launch-installed]').waitFor()
  await button('重启更新').waitFor()
  await page.locator('html[data-workspace-update-ready="ready"]').waitFor()
  await snapshot('recover')
  await page.keyboard.press('Escape')
  await expand()
  await notice.getByText('暂不更新').click()
  await notice.waitFor({ state: 'detached' })
  await page.keyboard.press('Control+Shift+p')
  await page.getByRole('combobox', { name: '快捷操作' }).fill('更新')
  await page.getByRole('option').filter({ hasText: '版本与更新' }).click()
  await page.locator('.versionPage [data-desktop-action=launch-installed]').waitFor()
  await page.keyboard.press('Escape')
  await compose.fill('保留草稿')
  await page.keyboard.press('Control+,')
  await button('版本与更新').click()
  await button('查看草稿').waitFor()
  assert.equal(await page.locator('.versionPage [data-desktop-action=launch-installed]').count(), 0)
  await button('查看草稿').click()
  await page.getByRole('dialog', { name: '消息草稿' }).waitFor()
  assert.deepEqual(errors, [])
})
