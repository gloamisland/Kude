// Optional browser acceptance test. Uses only a disposable local example repository.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { build } from 'vite'
import { chromium } from 'playwright-core'
import { openGateway } from '../gateway/index.mjs'

test('知识中心展示真实同步差异，重新应用过期提议前必须解决冲突', async (t) => {
  const tmp = realpathSync.native(tmpdir())
  const root = realpathSync.native(mkdtempSync(join(tmp, 'workspace-kb-ui-')))
  const g = await openGateway({ dir: root, demo: true })
  let browser
  t.after(async () => {
    await browser?.close()
    await g.close()
    assert.equal(dirname(realpathSync.native(root)), tmp)
    assert.ok(root.startsWith(join(tmp, 'workspace-kb-ui-')))
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const { project, knowledge, proposals, spaces } = await g.action('state')
  assert.ok(project.demo && knowledge.configured)
  const remote = realpathSync.native(knowledge.remote)
  const seed = dirname(remote)
  assert.equal(dirname(seed), join(root, 'example', project.id))
  assert.match(basename(seed), /^seed-[a-zA-Z0-9]{6,}$/)
  assert.equal(remote, join(seed, 'example.git'))
  const src = realpathSync.native(join(seed, 'source'))
  assert.equal(src, join(seed, 'source'))
  const path = proposals[0].path
  assert.equal(path, '接口/密钥轮换.md')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null'
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=QA',
        '-c',
        'user.email=qa@localhost',
        '-c',
        'core.hooksPath=' + join(root, 'no-hooks'),
        ...args,
      ],
      { cwd: src, env, windowsHide: true, stdio: 'pipe' },
    )
  writeFileSync(join(src, path), '# 新版接口\n确认切换后更新密钥状态。\n')
  const old = '调用量看板.md'
  const next = '调用量图表规范.md'
  const home = spaces.find((s) => s.refs.includes(old))
  assert.ok(home && home.id !== spaces[0].id)
  git('mv', '--', old, next)
  git('add', '--', path)
  git('commit', '-m', '调整看板文档路径，修订轮换接口')
  git('push', remote, 'main')
  const snapshot = () => git('--git-dir=' + remote, 'show-ref').toString()
  const initial = snapshot()
  // Build the current front end without replacing an existing packaged build.
  const bundle = await build({ build: { write: false }, logLevel: 'error' })
  const assets = new Map(bundle.output.map((item) => [item.fileName, item.code ?? item.source]))
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const desktop = { width: 1360, height: 886 }
  const page = await browser.newPage({ viewport: desktop, reducedMotion: 'reduce' })
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== g.origin) return route.abort()
    if (url.pathname === '/api') return route.continue()
    const key = url.pathname.slice(1) || 'index.html'
    const body = assets.get(key)
    if (!body) return route.fulfill({ status: 404 })
    return route.fulfill({
      body,
      contentType:
        (key.endsWith('.html') ? 'text/html' : key.endsWith('.css') ? 'text/css' : 'application/javascript') +
        '; charset=utf-8',
    })
  })
  await page.goto(g.url)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.getByText('项目知识', { exact: true }).first().click()
  await button('新增文件').click()
  const newFile = page.getByRole('dialog', { name: '新增文件提议' })
  await newFile.getByLabel('文件内容').fill('保留未提交的编辑内容')
  await page.keyboard.press('Escape')
  await button('继续编辑').click()
  assert.equal(await newFile.getByLabel('文件内容').inputValue(), '保留未提交的编辑内容')
  await button('取消').click()
  await button('放弃草稿').click()
  await newFile.waitFor({ state: 'detached' })
  const filter = page.getByLabel('搜索文件路径或文本内容')
  const dir = join('artifacts', 'knowledge-v6')
  mkdirSync(dir, { recursive: true })
  const snap = async (name) => {
    await page.mouse.move(1, 1)
    await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' })
  }
  await filter.waitFor()
  await page.keyboard.press('Control+f')
  assert.ok(await filter.evaluate((el) => el === document.activeElement))
  await filter.fill('接口/密钥轮换.md 新密钥')
  const reader = page.locator('.kb-reader')
  await reader.locator('mark[aria-current]').waitFor()
  assert.ok((await reader.locator('mark').count()) >= 2)
  assert.equal(await page.locator('.kb-hit-line').count(), 1)
  await snap('search')
  await page.keyboard.press('F3')
  await reader.locator('mark').nth(1).and(page.locator('[aria-current]')).waitFor()
  await button('上一处匹配').click()
  await reader.locator('mark').first().and(page.locator('[aria-current]')).waitFor()
  await button('完整短语').click()
  await button('拆成关键词查找').click()
  await reader.locator('mark[aria-current]').waitFor()
  await filter.fill('接口/密钥轮换.md')
  await reader.getByText('仅路径命中').waitFor()
  await filter.press('Escape')
  assert.equal(await filter.inputValue(), '')
  await button('同步').click()
  await page.locator('.kb-notice').click()
  const repair = page.locator('.kb-reference').filter({ hasText: old })
  const changed = page.locator('.kb-reference').filter({ hasText: path })
  await repair.getByText('路径缺失').waitFor()
  await changed.getByText('内容有变').waitFor()
  await page.locator('.kb-change').filter({ hasText: path }).waitFor()
  await page.locator('.toast').waitFor({ state: 'hidden' })
  await snap('overview')
  const refs = page.locator('.kb-reference')
  const countBefore = await refs.count()
  const refFilter = button('只看变动与异常')
  await refFilter.click()
  assert.equal(await refs.count(), 2)
  assert.ok((await repair.isVisible()) && (await changed.isVisible()))
  await refFilter.click()
  assert.equal(await refs.count(), countBefore)
  await button('查看旧版').click()
  await button('变更前').click()
  assert.match(await page.locator('dialog pre').innerText(), /请求总量/)
  await page.keyboard.press('Escape')
  await button(home.name).click()
  const inspector = page.locator('.info')
  await inspector.locator('.refLink').filter({ hasText: '需检查' }).waitFor()
  await snap('inspector')
  await button('1 份资料需检查').click()
  await button('替换路径').waitFor()
  assert.match(await page.locator('dialog .refChip').first().innerText(), /调用量看板.md/)
  await page.keyboard.press('Escape')
  await inspector.locator('.refLink').filter({ hasText: old }).click()
  await button('替换路径').waitFor()
  assert.match(await page.locator('dialog .refChip').first().innerText(), /调用量图表规范.md/)
  await page.keyboard.press('Escape')
  await page.locator('.nav').getByTitle(spaces[0].name, { exact: true }).click()
  await page.getByText('项目知识', { exact: true }).first().click()
  await page.locator('.kb-notice').click()
  await page.locator('.kb-change').filter({ hasText: path }).waitFor()
  const getSpace = async (id) => (await g.action('state')).spaces.find((s) => s.id === id)
  const startRepair = async () => {
    await repair.getByRole('button', { name: /修复关联/ }).click()
    await button('替换路径').waitFor()
  }
  await startRepair()
  await snap('repair')
  await button('替换路径').click()
  await button('撤销本次修改').click()
  await button('替换路径').click()
  await page.keyboard.press('Escape')
  assert.deepEqual((await getSpace(home.id)).refs, [old])
  // Another editor saves before this operator does. Preserve both the
  // uncommitted replacement and the other editor's new association.
  await startRepair()
  await button('替换路径').click()
  const update = (expectedRefs, refs) =>
    g.action('setRefs', { projectId: project.id, spaceId: home.id, expectedRefs, refs })
  await update([old], [old, path])
  const reapply = button('在最新列表上应用我的修改')
  await reapply.waitFor()
  assert.ok(await button('保存关联').isDisabled())
  await snap('ref-conflict')
  await reapply.click()
  await page.getByText(/已应用到最新列表/).waitFor()
  assert.deepEqual((await getSpace(home.id)).refs, [old, path])
  await button('保存关联').click()
  await repair.waitFor({ state: 'detached' })
  assert.deepEqual((await getSpace(home.id)).refs, [path, next])
  await update([path, next], [old])
  await repair.waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await snap('mobile')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await startRepair()
  await button('替换路径').click()
  await button('保存关联').click()
  await repair.waitFor({ state: 'detached' })
  assert.deepEqual((await getSpace(home.id)).refs, [next])
  assert.deepEqual((await getSpace(spaces[0].id)).refs, spaces[0].refs)
  assert.equal(snapshot(), initial)
  await page.setViewportSize(desktop)
  await button('对比变化').click()
  await page.getByText('查看资料变化', { exact: true }).waitFor()
  await button('变更前').click()
  assert.match(await page.locator('dialog pre').innerText(), /POST/)
  await button('变更后').click()
  assert.match(await page.locator('dialog pre').innerText(), /新版接口/)
  await page.keyboard.press('Escape')
  await page
    .getByRole('button', { name: /变更提议/ })
    .first()
    .click()
  await page.locator('.task').first().click()
  await button('重新应用提议').click()
  const editor = page.locator('dialog textarea')
  assert.match(await editor.inputValue(), /<<<<<<< CURRENT/)
  assert.equal(await button('生成新提议').isDisabled(), true)
  await editor.fill('新版接口从确认切换时开始记录过渡期。')
  await page.getByRole('checkbox').check()
  await button('生成新提议').click()
  await page.locator('dialog pre').filter({ hasText: '新版接口从确认切换时开始记录过渡期。' }).waitFor()
  const state = await g.action('state')
  assert.deepEqual(
    state.proposals.map((p) => p.status),
    ['pending', 'stale'],
  )
  await page.getByLabel('推送到个人 Fork').check()
  const fork = page.getByLabel('Fork 仓库地址')
  assert.ok(await button('通过并推送提议').isDisabled())
  await fork.fill('https://example.invalid/me/repo.git')
  await button('通过并推送提议').click()
  await page.getByRole('alert').filter({ hasText: 'example.invalid/me/repo.git' }).waitFor()
  assert.ok(await fork.isDisabled())
  await button('取消推送').click()
  assert.equal(snapshot(), initial)
  assert.deepEqual(errors, [])
})
