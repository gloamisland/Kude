import { attach } from '../scripts/mcp-client.mjs'
import { requestMaterial, offerMaterial } from '../sdk/host.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { isolatedProfile } from './host-fixture.mjs'
import { openGateway } from '../gateway/index.mjs'
import { createRelay } from '../relay/server.mjs'
test('团队资料库 · 创建、编辑冲突、历史恢复与窄窗口阅读', async (t) => {
  const { root, cleanup } = isolatedProfile()
  const relay = await createRelay({ port: 0, dbPath: join(root, 'team.sqlite') })
  const users = []
  const clients = []
  let browser
  t.after(async () => {
    await browser?.close()
    await Promise.all(clients.map((stop) => stop()))
    await Promise.all(users.map((g) => g.close()))
    await relay.close()
    cleanup()
  })
  for (const name of ['alice', 'bob'])
    users.push(
      await openGateway({
        dir: join(root, name),
        demo: false,
        sessionRegistry: join(root, name, 'sessions'),
      }),
    )
  const [a, b] = users
  const { id: projectId } = await a.action('createProject', { name: '创作空间', owner: 'Alex' })
  const path = '设计规范/编辑器快捷键'
  const act = (g, op, data = {}) => g.action('library', { projectId, path, op, ...data })
  await act(a, 'save', { expectedTeam: false, base: 0, content: '本机笔记' })
  const { invite } = await a.action('hostProject', { projectId, url: relay.url })
  await b.action('joinProject', { url: relay.url, owner: 'Sam', invite })
  assert.equal((await act(b, 'list')).items.length, 0)
  browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge', headless: true })
  const page = await browser.newPage({
    viewport: { width: 1240, height: 800 },
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  })
  page.on('pageerror', (e) => console.log('pageerror', e.message))
  // Exercise the offer poll landing immediately after a user-triggered refresh.
  await page.addInitScript(() => {
    const interval = window.setInterval.bind(window)
    const clear = window.clearInterval.bind(window)
    const polls = new Map()
    window.setInterval = (callback, delay, ...args) => {
      const id = interval(callback, delay, ...args)
      if (delay === 3000) polls.set(id, () => callback(...args))
      return id
    }
    window.clearInterval = (id) => {
      polls.delete(id)
      clear(id)
    }
    window.tickOfferPoll = () => {
      if (!polls.size) throw new Error('Missing offer poll')
      for (const poll of polls.values()) poll()
    }
  })
  page.setDefaultTimeout(4500)
  const shot = (name) => page.screenshot({ path: 'artifacts/atlas-' + name + '.png', animations: 'disabled' })
  try {
    await offerMaterial(
      'deepseek',
      {
        title: '快捷键排查指南',
        reason: '给维护桌面端的同事',
        folder: '设计规范',
        project: '创作空间',
        content:
          '## 键盘导航\n\n- 切换分栏时保留焦点。\n- 关闭对话框后，焦点回到打开它的控件。\n\n内部草稿，不应共享',
      },
      join(root, 'alice', 'sessions'),
    )
    await page.goto(a.url)
    const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
    const nav = (title) => page.locator('.nav').getByTitle(title, { exact: true }).click()
    await click('应用设置')
    const suggestion = page.getByRole('switch', { name: /建议保存可复用成果/ })
    await suggestion.waitFor()
    assert.equal(await suggestion.isChecked(), true)
    await suggestion.click()
    await page.getByRole('switch', { name: /建议保存可复用成果/, checked: false }).waitFor()
    assert.equal((await a.action('localOffers', { projectId, op: 'preference' })).manual, true)
    await suggestion.click()
    await page.getByRole('switch', { name: /建议保存可复用成果/, checked: true }).waitFor()
    await page.keyboard.press('Escape')
    await nav('工作台')
    await page.locator('.hubBar').getByTitle('协作动态').click()
    await page.locator('.hubBar').getByTitle('待办与跟进').click()
    await page.locator('.hubBar').getByTitle('项目总览').click()
    await shot('hub')
    await nav('资料库')
    await click('本机存档')
    await page.locator('.docSheet').getByText('本机笔记').waitFor()
    assert.equal(await page.getByRole('button', { name: '新建文档' }).count(), 0)
    assert.equal(await page.locator('.docImport').count(), 0)
    await click('项目共享')
    await click('新建文档')
    await page.getByLabel('文档标题').fill(path)
    const content =
      '编辑器和预览界面共用同一组快捷键。\n\n## 搜索与导航\n\n- **Ctrl + K** 打开项目搜索\n- **Ctrl + F** 查找当前文档中的内容\n\n## 保存\n\n按 **Ctrl + S** 保存修改。'
    await page.getByLabel('文档正文').fill(content)
    await click('保存并共享')
    await page.locator('.docSheet').waitFor()
    assert.equal((await act(b, 'read')).content, content)
    await page.getByRole('button', { name: '文件操作' }).click()
    await click('在会话中使用')
    assert.ok((await page.locator('.materialHelp blockquote').innerText()).includes(path + ' · v1'))
    await page.locator('.commandHelp summary').click()
    await page.getByText('$kude:find', { exact: true }).waitFor()
    await page.getByText('/kude:find', { exact: true }).waitFor()
    await page.getByText('/kude-find', { exact: true }).waitFor()
    await shot('reuse')
    await click('修订最新版')
    await page.getByText('/kude:update', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '文件操作' }).click()
    await page.getByTitle('离线保存', { exact: true }).click()
    await page.locator('.docPins summary').click()
    await page.locator('.docPins button').click()
    await page.getByText('离线副本 · 只读').waitFor()
    assert.deepEqual((await b.action('libraryCache', { projectId, op: 'list' })).items, [])
    await click('查看项目版本')
    await click('编辑')
    assert.ok(await page.getByRole('button', { name: '更新共享文档' }).isDisabled())
    await page.getByLabel('文档正文').fill(content + '\n我的改动')
    await act(b, 'save', { expectedTeam: true, base: 1, content: content + '\n其他成员的修改' })
    await click('更新共享文档')
    await page.locator('.docConflict .removed').getByText('其他成员的修改').waitFor()
    await page.locator('.docConflict .added').getByText('我的改动').waitFor()
    assert.equal(await page.getByText('合并双方改动并预览').count(), 0)
    await shot('conflict')
    assert.equal(await page.getByLabel('文档正文').inputValue(), content + '\n我的改动')
    await click('保留我的内容，基于此版本继续编辑')
    await page.getByLabel('文档正文').fill(content + '\n其他成员的修改\n我的改动')
    await click('更新共享文档')
    await page.locator('.docMeta').getByText(/v3/).waitFor()
    await click('历史版本')
    await page.locator('.docHistory button').last().click()
    await click('对比最新')
    await page.locator('.changeSummary .added').filter({ hasText: '其他成员的修改' }).waitFor()
    await shot('compare')
    await click('查看原文')
    await click('恢复此版本')
    await click('更新共享文档')
    await page.locator('.docMeta').getByText(/v4/).waitFor()
    assert.equal((await act(b, 'read')).content, content)
    await act(b, 'save', { path: '设计规范/文本排版', expectedTeam: true, base: 0, content: '新文档' })
    for (const name of [
      '产品/发布流程',
      '研发/桌面端/更新策略',
      '研发/桌面端/窗口布局',
      '设计规范/交互反馈',
      '团队/入职指南',
    ]) {
      await act(b, 'save', { path: name, expectedTeam: true, base: 0, content: name })
    }
    await page.getByTitle('刷新资料库').click()
    const leaf = page.locator('.docLeaf').filter({ hasText: '文本排版' })
    await leaf.waitFor()
    await click('设计规范')
    await leaf.waitFor({ state: 'hidden' })
    await click('设计规范')
    await leaf.waitFor()
    await click('最近更新')
    await page.locator('.docLeaf small').first().waitFor()
    await click('目录')
    await page.locator('.docLeaf').filter({ hasText: '编辑器快捷键' }).click()
    await page
      .locator('.docSheet')
      .getByText(/搜索与导航/)
      .waitFor()
    await shot('docs')
    await click('导入本机文档')
    await page
      .getByLabel('选择文档', { exact: true })
      .setInputFiles({ name: '导航.md', mimeType: 'text/markdown', buffer: Buffer.from('导入正文') })
    await page.getByLabel('保存目录').selectOption('产品/')
    assert.equal(await page.getByLabel('文档标题').inputValue(), '产品/导航.md')
    await page.getByLabel('文档正文').fill('未保存的修改')
    await page
      .getByLabel('选择文档', { exact: true })
      .setInputFiles({ name: '重选.md', mimeType: 'text/markdown', buffer: Buffer.from('其他资料') })
    await click('保留编辑')
    assert.equal(await page.getByLabel('文档正文').inputValue(), '未保存的修改')
    await click('保存并共享')
    await page.locator('.docSheet').getByText('未保存的修改').waitFor()
    assert.equal((await act(b, 'read', { path: '产品/导航.md' })).content, '未保存的修改')
    await nav('工作台')
    await page.locator('.homeAsset').first().waitFor()
    await shot('populated')
    await page.locator('.projectSide button.homeTitle').click()
    await click('关联资料')
    await page.getByRole('checkbox', { name: path }).check()
    await page.getByRole('checkbox', { name: '设计规范/文本排版' }).check()
    await shot('link')
    await click('保存关联')
    await page.locator('.docLinks').waitFor({ state: 'hidden' })
    await page.locator('.recentEntry').filter({ hasText: '编辑器快捷键' }).waitFor()
    await shot('space')
    assert.equal(await page.locator('.spaceIndex').isVisible(), false)
    assert.deepEqual((await b.action('state', { projectId })).spaces[0].refs, [path, '设计规范/文本排版'])
    await page.locator('.recentEntry').filter({ hasText: '编辑器快捷键' }).click()
    await page
      .locator('.docPeek')
      .getByText(/搜索与导航/)
      .waitFor()
    await click('在资料库打开')
    await page.locator('.docSheet').waitFor()
    await page.setViewportSize({ width: 800, height: 650 })
    await page.locator('.docBack').waitFor()
    await shot('narrow')
    await click('全部资料')
    await page.getByPlaceholder('搜索标题和正文').fill('快捷键')
    await page.locator('.docList .docLeaf').first().click()
    await page.locator('.docSheet').waitFor()
    await page.setViewportSize({ width: 1070, height: 760 })
    await page.waitForFunction(() => document.documentElement.dataset.reminderSignal === 'offers:1')
    await page.evaluate(
      (id) => window.dispatchEvent(new CustomEvent('workspace:offers', { detail: id })),
      projectId,
    )
    await page.locator('.offerText').getByText('内部草稿，不应共享').waitFor()
    await shot('offer')
    assert.deepEqual(await b.action('localOffers', { projectId, op: 'list' }), { items: [] })
    assert.equal((await act(b, 'list', { query: '内部草稿' })).items.length, 0)
    assert.equal(await page.getByRole('button', { name: '共享到项目', exact: true }).count(), 0)
    await click('检查并编辑')
    assert.equal(await page.getByLabel('文档标题').inputValue(), '设计规范/快捷键排查指南')
    await page.getByLabel('文档正文').fill('仅保留脱敏后的正文')
    await click('补充到已有文档')
    await page.getByLabel('选择已有文档').selectOption(path)
    await click('补充到文末')
    await click('更新共享文档')
    await page.getByTitle('查看尚未共享的会话成果').waitFor({ state: 'hidden' })
    assert.match((await act(b, 'read')).content, /仅保留脱敏后的正文/)
    assert.doesNotMatch((await act(b, 'read')).content, /内部草稿/)
    const client = async (g, name) => {
      const spaceIds = [(await g.action('state', { projectId })).spaces[0].id]
      const { id } = await g.action('addAgent', { projectId, host: 'Other', name, spaceIds })
      return attach(g, projectId, id, clients)
    }
    const reviewer = await client(b, '设计审阅')
    const author = await client(a, '桌面维护')
    const hit = (await reviewer.call('search_files', { query: '仅保留脱敏后的正文' })).find(
      (doc) => doc.path === path,
    )
    assert.ok(hit)
    const registry = join(root, 'alice', 'sessions')
    const borrow = requestMaterial(
      'codex',
      'clean-thread',
      { query: '编辑器快捷键', project: '创作空间' },
      registry,
    )
    await page.getByTitle('选择要给会话的资料').click({ timeout: 6500 })
    await page.locator('.lookupRead .kb-markdown').waitFor()
    await shot('borrow')
    await click('换一份')
    await page.getByLabel('在资料库中选择').fill('快捷键')
    await page.locator('.lookupFiles button').filter({ hasText: path }).click()
    await page.locator('.lookupToolbar').getByText('原文').click()
    await page.locator('.lookupRead pre').waitFor()
    await click('允许查阅一次')
    const result = await borrow
    assert.equal(result.document.content, (await act(b, 'read')).content)
    assert.equal(result.document.path, path)
    await page.getByTitle('选择要给会话的资料').waitFor({ state: 'hidden' })
    await offerMaterial(
      'codex',
      { title: '桌面端验收记录', content: '多窗口切换时保留焦点', project: '创作空间', folder: '体验' },
      registry,
      'clean-thread',
    )
    await page.evaluate(() => window.dispatchEvent(new Event('kude-offers')))
    await page.locator('.reviewOffers').click()
    await page.getByRole('button', { name: '共享到项目', exact: true }).waitFor()
    await shot('quick')
    await click('共享到项目')
    await page.locator('.reviewOffers').waitFor({ state: 'hidden' })
    assert.equal((await act(b, 'read', { path: '体验/桌面端验收记录' })).content, '多窗口切换时保留焦点')
    const beforeRevision = await reviewer.call('read_file', { path, expectedSnapshot: hit.snapshotId })
    assert.equal(beforeRevision.content, (await act(b, 'read')).content)
    assert.deepEqual((await reviewer.call('check_updates')).changes, [])
    const revised = beforeRevision.content
      .replace('仅保留脱敏后的正文', '关闭对话框后，焦点回到打开它的控件。')
      .replace('打开项目搜索', '在当前项目中搜索')
    await offerMaterial(
      'claude',
      { title: '编辑器快捷键', folder: '设计规范', content: revised },
      join(root, 'alice', 'sessions'),
    )
    await page.evaluate(() => window.dispatchEvent(new Event('kude-offers')))
    await page.locator('.reviewOffers').click()
    await click('核对已有文档')
    await page.getByLabel('补充位置').selectOption('revise')
    await click('对比修订')
    await page.getByText('改动', { exact: true }).waitFor()
    assert.equal((await act(b, 'read')).version, beforeRevision.version)
    await page.getByText('更新已有文档', { exact: true }).waitFor()
    await page.locator('.docEditor .changeSummary .addedCount').waitFor()
    await shot('revise')
    await click('更新共享文档')
    await page.locator('.reviewOffers').waitFor({ state: 'hidden' })
    assert.equal((await act(b, 'read')).content, revised)
    assert.equal((await act(b, 'read', { version: beforeRevision.version })).content, beforeRevision.content)
    const [update] = (await reviewer.call('check_updates')).changes
    assert.equal(update.path, path)
    await assert.rejects(reviewer.call('read_file', { path, expectedSnapshot: hit.snapshotId }))
    assert.equal(
      (await reviewer.call('read_file', { path, expectedSnapshot: update.snapshotId })).content,
      revised,
    )
    assert.deepEqual((await reviewer.call('check_updates')).changes, [])
    const current = await author.call('read_file', { path, expectedSnapshot: update.snapshotId })
    const corrected = current.content + '\n\n按 Esc 关闭对话框。'
    const proposal = await author.call('propose_change', {
      path,
      content: corrected,
      base: String(current.version),
      note: '补上退出方式',
      expectedSnapshot: update.snapshotId,
    })
    assert.equal((await author.call('change_status', { id: proposal.id })).status, 'pending')
    await assert.rejects(reviewer.call('change_status', { id: proposal.id }))
    assert.equal((await act(b, 'read')).content, revised)
    await page.getByTitle('刷新资料库', { exact: true }).click()
    await page.locator('.docDrafts button').filter({ hasText: path }).click()
    await page.locator('.changeSummary .added').filter({ hasText: '按 Esc' }).waitFor()
    await click('更新共享文档')
    await page.locator('.docDrafts button').waitFor({ state: 'hidden' })
    assert.equal((await author.call('change_status', { id: proposal.id })).status, 'published')
    assert.equal((await reviewer.call('read_file', { path })).content, corrected)
    const shared = await act(b, 'read')
    const fresh = '团队最新约定。\n' + shared.content
    await act(b, 'save', { expectedTeam: true, base: shared.version, content: fresh })
    await offerMaterial(
      'codex',
      {
        project: '创作空间',
        title: '编辑器快捷键',
        folder: '设计规范',
        base: shared.version,
        content: shared.content + '\n保留焦点。',
      },
      join(root, 'alice', 'sessions'),
    )
    await page.evaluate(() => window.dispatchEvent(new Event('kude-offers')))
    await page.locator('.reviewOffers').click()
    await click('核对已有文档')
    await click('对比修订')
    await page.getByText('合并双方改动并预览').waitFor()
    assert.ok(await page.getByRole('button', { name: '更新共享文档' }).isDisabled())
    await click('合并双方改动并预览')
    assert.equal((await act(b, 'read')).content, fresh)
    await shot('merge')
    await page.evaluate(() => window.addEventListener('kude-offers', window.tickOfferPoll, { once: true }))
    await click('更新共享文档')
    await page.locator('.reviewOffers').waitFor({ state: 'hidden' })
    assert.equal((await act(b, 'read')).content, fresh + '\n保留焦点。')
    await click('导入本机文档')
    const pdf = Buffer.from('%PDF-1.4\n' + 'sample'.repeat(44000))
    await page
      .getByLabel('选择文档', { exact: true })
      .setInputFiles({ name: '设计说明.pdf', mimeType: 'application/pdf', buffer: pdf })
    await page.getByLabel('文档标题').fill('设计规范/设计说明.pdf')
    await page.locator('.assetPreview').waitFor()
    await page.getByLabel('文档正文').fill('首屏与空状态')
    await click('保存并共享')
    await page.locator('.docSheet .assetPreview').waitFor()
    const document = await act(b, 'read', { path: '设计规范/设计说明.pdf' })
    assert.equal(document.mediaType, 'application/pdf')
    assert.equal(document.asset, pdf.toString('base64'))
    await click('导入本机文档')
    await page.getByLabel('选择文档', { exact: true }).setInputFiles({
      name: '机型.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('名称,版本\n"平板, 电脑",3'),
    })
    await page.getByLabel('文档正文').waitFor()
    await click('保存并共享')
    await page.getByRole('cell', { name: '平板, 电脑' }).waitFor()
    const alt = await a.action('createProject', { name: '用户研究', owner: 'Alex' })
    await offerMaterial(
      'codex',
      {
        title: '访谈要点',
        content: '筛选按最近更新排序',
        reason: '供下次调研复用',
        folder: '调研',
        project: '用户研究',
      },
      join(root, 'alice', 'sessions'),
    )
    await page.evaluate(() => window.dispatchEvent(new Event('kude-offers')))
    await page.getByTitle('查看尚未共享的会话成果').click()
    const sel = page.getByLabel('选择项目', { exact: true })
    await sel.locator('option[value="' + alt.id + '"]').waitFor({ state: 'attached' })
    assert.equal(await sel.inputValue(), alt.id)
    if (await page.getByText('切换到所选项目', { exact: true }).count()) await click('切换到所选项目')
    await page.locator('.offerText').getByText('筛选按最近更新排序').waitFor()
    await click('编辑')
    const attachOriginal = () =>
      page
        .getByLabel('选择成果原件')
        .setInputFiles({ name: '访谈.pdf', mimeType: 'application/pdf', buffer: pdf })
    await attachOriginal()
    await click('移除原件')
    await attachOriginal()
    await page.getByText('移除原件').waitFor()
    assert.equal(await page.getByLabel('文档正文').inputValue(), '筛选按最近更新排序')
    await click('保存到本机')
    await page.locator('.docSheet').getByText('筛选按最近更新排序').waitFor()
    assert.equal((await act(b, 'list', { query: '访谈' })).items.length, 0)
    assert.equal(
      (await a.action('library', { projectId: alt.id, op: 'read', path: '调研/访谈要点' })).asset,
      pdf.toString('base64'),
    )
  } catch (e) {
    await shot('failure')
    throw e
  }
})
