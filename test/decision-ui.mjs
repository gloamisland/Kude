// Browser acceptance test against a private, disposable example repository.
// Run with node --test test/decision-ui.mjs. No model, login or live remote.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { build } from 'vite'
import { chromium } from 'playwright-core'
import { attach } from '../scripts/mcp-client.mjs'
import { openGateway } from '../gateway/index.mjs'

test('轮换决策经本人整理后生成本地知识提议，保留已有文件且不自动推送', async (t) => {
  const tmp = await realpath(tmpdir())
  const dir = await mkdtemp(join(tmp, 'workspace-decision-'))
  let browser, g
  t.after(async () => {
    await browser?.close()
    await g?.close()
    assert.equal(dirname(await realpath(dir)), tmp)
    assert.ok(basename(dir).startsWith('workspace-decision-'))
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 400 })
  })
  await mkdir('artifacts', { recursive: true })
  g = await openGateway({ dir, demo: true })
  const initial = await g.action('state')
  const { project, knowledge } = initial
  assert.ok(project.demo && knowledge.configured)
  const call = (name, data = {}) => g.action(name, { projectId: project.id, ...data })
  const remote = await realpath(knowledge.remote)
  const seed = dirname(remote)
  assert.equal(dirname(seed), join(dir, 'example', project.id))
  assert.match(basename(seed), /^seed-[a-zA-Z0-9]{6,}$/)
  assert.equal(remote, join(seed, 'example.git'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null'
  const refs = () =>
    execFileSync('git', ['for-each-ref', '--format=%(refname) %(objectname)'], {
      cwd: remote,
      env,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 9000,
    })
  const originalRefs = refs()
  assert.ok(originalRefs.includes('refs/heads/main ' + knowledge.head))
  const question = initial.messages.find((m) => m.kind === 'decision' && m.status === 'pending')
  const room = initial.spaces.find((s) => s.id === question.spaceId)
  const [title, reason] = question.body.split('\n')
  const note = '确认切换后，旧密钥继续有效 24 小时。'
  const edited = '从用户确认切换起，旧密钥继续有效 24 小时。过渡期结束后，使用旧密钥的请求返回 401。'
  const path = '产品规则/轮换过渡期.md'
  const existing = '密钥轮换需求.md'
  const prior = await call('gitRead', { path: existing })
  assert.equal(room.refs.length, 3)
  assert.ok(room.refs.includes(existing))
  const noPublish = async (count) => {
    const state = await call('state')
    assert.equal(state.proposals.length, initial.proposals.length + count)
    assert.ok(state.proposals.every((p) => p.status === 'pending'))
    assert.equal(state.knowledge.head, knowledge.head)
    assert.equal(refs(), originalRefs, 'No proposal branch may be pushed before explicit approval')
    assert.equal((await call('gitRead', { path: existing })).content, prior.content)
    assert.ok(!(await call('gitList', { query: path })).some((row) => row.path === path))
    return state
  }

  // Use the latest UI in memory without replacing dist during other builds.
  const bundle = await build({ build: { write: false }, logLevel: 'error' })
  const assets = new Map(bundle.output.map((item) => [item.fileName, item.code ?? item.source]))
  browser = await chromium.launch({
    headless: true,
    channel: process.env.WORKSPACE_BROWSER || 'msedge',
    args: ['--disable-lcd-text'],
  })
  const desktop = { width: 1360, height: 844 }
  const page = await browser.newPage({ viewport: desktop, reducedMotion: 'reduce' })
  page.setDefaultTimeout(9000)
  const errors = []
  const submissions = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('request', (req) => {
    if (req.url() !== g.origin + '/api') return
    const payload = req.postDataJSON()
    if (payload?.action === 'propose') submissions.push(payload.data)
  })
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== g.origin) return route.abort()
    if (url.pathname === '/api') return route.continue()
    const file = url.pathname.slice(1) || 'index.html'
    const body = assets.get(file)
    if (!body) return route.fulfill({ status: 404 })
    const type = file.endsWith('.html')
      ? 'text/html'
      : file.endsWith('.css')
        ? 'text/css'
        : 'application/javascript'
    return route.fulfill({ body, contentType: type + '; charset=utf-8' })
  })
  const snap = async (key) => {
    await page.mouse.move(1, 1)
    await page.screenshot({ path: 'artifacts/decision-' + key + '.png', animations: 'disabled' })
  }
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const dialog = (name) => page.getByRole('dialog', { name, exact: true })
  const entry = '整理为项目知识'
  const editor = dialog(entry)
  const review = dialog('知识变更审核')
  const save = button('生成本地提议', editor)
  const location = editor.getByRole('combobox', { name: /保存位置/ })
  const filename = editor.getByRole('textbox', { name: /文件路径/ })
  const text = editor.getByRole('textbox', { name: /共享结论/ })
  const checkDraft = async (file, count, content) => {
    await review.locator('pre').filter({ hasText: content }).first().waitFor()
    const state = await noPublish(count)
    const item = state.proposals.find((p) => p.path === file)
    assert.ok(item)
    assert.equal(item.author, project.owner)
    const change = await call('review', { id: item.id })
    assert.ok(change.after.includes(content))
    assert.ok(change.diff.includes('+' + content))
    for (const privateText of [title, reason]) {
      assert.ok(
        !change.after.includes(privateText),
        'The original message is context, not shared file content',
      )
      assert.ok(!change.note.includes(privateText))
    }
    return change
  }
  await page.goto(g.url)
  await page.getByRole('button', { name: /^进入讨论/ }).click()
  await page.locator('.miniPatch').waitFor()
  const card = page.locator('.feed article').filter({ hasText: title })
  await button('通过', card).click()
  const approve = dialog('通过这项决策？')
  await approve.getByPlaceholder('补充原因或下一步建议').fill(note)
  await button('确认通过', approve).click()
  await button(entry, card).waitFor()
  const decided = await noPublish(0)
  assert.equal(decided.messages.find((m) => m.id === question.id).status, 'approved')
  assert.ok(
    decided.messages.some(
      (m) => m.parentId === question.id && m.from === project.humanId && m.body.includes(note),
    ),
  )
  await snap('approved')
  await page.locator('.toast').waitFor({ state: 'hidden' })
  await button(entry, card).click()
  await filename.waitFor()
  assert.equal(await text.inputValue(), note)
  assert.ok((await editor.innerText()).includes(title))
  assert.ok((await editor.innerText()).includes(reason))
  assert.ok((await editor.innerText()).includes('已批准'))
  const options = await location
    .locator('option')
    .evaluateAll((items) => items.map((o) => ({ text: o.textContent, value: o.value })))
  assert.equal(options.length, room.refs.length + 1)
  const fresh = await location.inputValue()
  assert.match(options.find((o) => o.value === fresh).text, /新建/)
  for (const ref of room.refs)
    assert.ok(options.some((o) => o.value === ref || o.text.includes(basename(ref))))
  const append = options.find((o) => o.value === existing || o.text.includes(existing)).value
  // Unmodified and reverted drafts close directly. Each exit path on
  // a dirty draft must allow a safe return without touching the repository.
  const discard = dialog('放弃这份草稿？')
  await page.keyboard.press('Escape')
  await editor.waitFor({ state: 'detached' })
  await button(entry, card).click()
  await filename.fill(path)
  await button('取消', editor).click()
  await button('继续编辑', discard).click()
  assert.equal(await filename.inputValue(), path)
  await filename.fill('')
  await text.fill(edited)
  await button('关闭', editor).click()
  await discard.waitFor()
  await page.keyboard.press('Escape')
  await discard.waitFor({ state: 'hidden' })
  assert.equal(await text.inputValue(), edited)
  await page.mouse.click(2, 2)
  await button('继续编辑', discard).click()
  assert.equal(await text.inputValue(), edited)
  await text.fill(note)
  await button('取消', editor).click()
  await editor.waitFor({ state: 'detached' })
  await button(entry, card).click()
  await text.fill(edited)
  await filename.fill(path)
  await page.keyboard.press('Escape')
  await button('放弃草稿', discard).click()
  await editor.waitFor({ state: 'detached' })
  assert.equal(submissions.length, 0)
  await noPublish(0)
  await button(entry, card).click()
  assert.equal(await text.inputValue(), note)
  assert.equal(await filename.inputValue(), '')
  await filename.fill(path)
  await text.fill(edited)
  await snap('draft')
  await page.setViewportSize({ width: 390, height: 810 })
  assert.ok(
    await editor.evaluate((el) => {
      const body = el.querySelector('.modalBody')
      return el.scrollWidth <= el.clientWidth + 1 && body.scrollWidth <= body.clientWidth + 1
    }),
  )
  await snap('mobile')
  await page.setViewportSize(desktop)
  await save.click()
  const created = await checkDraft(path, 1, edited)
  assert.equal(created.before, '')
  assert.equal(created.after, edited + '\n')
  await snap('review')
  await page.keyboard.press('Escape')
  await page.locator('.nav').getByTitle('收件箱', { exact: true }).click()
  await button('处理记录').click()
  const history = page.locator('.inboxPreview')
  await button(entry, history).waitFor()
  assert.ok((await history.innerText()).includes(note))
  await snap('history')
  await button(entry, history).click()
  await filename.waitFor()
  assert.equal(await text.inputValue(), note)
  assert.equal(await location.inputValue(), fresh)
  const switchToAppend = button('改为追加到此文件', editor)
  // Existing but outside the current space's references: no append shortcut.
  await filename.fill('调用量看板.md')
  await save.click()
  await editor
    .getByText(/该路径已有文件/)
    .first()
    .waitFor()
  assert.equal(await switchToAppend.count(), 0)
  await filename.fill(existing)
  await editor.getByRole('alert').waitFor({ state: 'detached' })
  await save.click()
  await editor
    .getByText(/该路径已有文件/)
    .first()
    .waitFor()
  await noPublish(1)
  assert.equal(await text.inputValue(), note)
  await snap('protected')
  await switchToAppend.click()
  await editor.getByRole('alert').waitFor({ state: 'detached' })
  assert.equal(await location.inputValue(), append)
  await filename.waitFor({ state: 'hidden' })
  assert.equal(await text.inputValue(), note)
  await save.click()
  const extension = await checkDraft(existing, 2, note)
  assert.equal(extension.before, prior.content)
  assert.ok(extension.after.startsWith(prior.content))
  assert.equal(extension.after.split(note).length, 2)
  await snap('append')
  // Missing and then unlinked targets must both keep submission blocked.
  await page.keyboard.press('Escape')
  await button(entry, history).click()
  await filename.waitFor()
  const missing = '本机缺失.md'
  await call('setRefs', { spaceId: room.id, refs: [...room.refs, missing] })
  await location.selectOption(missing)
  await editor.getByRole('alert').waitFor()
  assert.ok(await save.isDisabled())
  await location.selectOption(append)
  await editor.getByRole('alert').waitFor({ state: 'detached' })
  await editor.getByText(/保留原文件内容/).waitFor()
  assert.ok(await save.isEnabled())
  await call('setRefs', { spaceId: room.id, refs: room.refs.filter((p) => p !== existing) })
  await editor.getByText(/空间或仓库版本已变化/).waitFor()
  assert.ok(await save.isDisabled())
  assert.equal(await text.inputValue(), note)
  await noPublish(2)
  // Losing a reference must not silently turn the old path into a new file.
  const reselect = button('重新选择保存位置', editor)
  await reselect.click()
  await filename.waitFor()
  assert.equal(await filename.inputValue(), '')
  assert.equal(await text.inputValue(), note)
  assert.ok(await save.isDisabled())
  assert.ok(!(await location.locator('option').allTextContents()).some((option) => option.includes(existing)))
  await call('setRefs', { spaceId: room.id, refs: room.refs })
  await location.locator('option').filter({ hasText: existing }).waitFor({ state: 'attached' })
  await location.selectOption(append)
  await editor.getByText(/保留原文件内容/).waitFor()
  await text.fill(edited)

  // Emulate two teammate updates during one edit, including a second sync
  // while the first diff is visible. Only use the disposable demo checkout.
  const src = await realpath(join(dirname(remote), 'source'))
  assert.equal(dirname(src), dirname(remote))
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=QA',
        '-c',
        'user.email=qa@localhost',
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.hooksPath=' + join(dir, 'no-hooks'),
        ...args,
      ],
      { cwd: src, env, windowsHide: true, stdio: 'pipe', timeout: 9000 },
    )
  const syncChange = async (message) => {
    git('commit', '-qm', message)
    git('push', remote, 'main')
    return call('gitSync')
  }
  let latestText = prior.content
  const teammate = async (line) => {
    latestText += '\n' + line + '\n'
    await writeFile(join(src, existing), latestText)
    git('add', '--', existing)
    return syncChange(line)
  }
  const first = '控制台显示确认切换的本地时间。'
  const second = '审计记录统一使用 UTC。'
  const resume = button('保留结论，使用新版', editor)
  await teammate(first)
  await editor.locator('pre').filter({ hasText: first }).waitFor()
  assert.ok(await save.isDisabled())
  const latest = await teammate(second)
  const latestRefs = refs()
  await editor.locator('pre').filter({ hasText: second }).waitFor()
  assert.ok((await editor.innerText()).includes(first))
  assert.equal(await text.inputValue(), edited)
  assert.ok(await save.isDisabled())
  await snap('recover')
  await page.setViewportSize({ width: 320, height: 740 })
  assert.ok(await editor.locator('.modalBody').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await resume.click()
  await editor.getByText(/保留原文件内容/).waitFor()
  assert.equal(await location.inputValue(), append)
  assert.equal(await text.inputValue(), edited)
  assert.equal((await call('state')).proposals.length, initial.proposals.length + 2)
  await save.click()
  await review.locator('pre').filter({ hasText: edited }).first().waitFor()
  assert.equal(submissions.at(-1).sourceId, latest.sourceId)
  const recovered = (await call('state')).proposals.find((p) => p.path === existing && p.base === latest.head)
  assert.equal(recovered.status, 'pending')
  const recoveredChange = await call('review', { id: recovered.id })
  assert.equal(recoveredChange.before, latestText)
  assert.equal(recoveredChange.after, latestText + '\n' + edited + '\n')
  assert.equal(refs(), latestRefs)

  await page.keyboard.press('Escape')
  await page.setViewportSize(desktop)
  await button(entry, history).click()
  await location.selectOption(append)
  await editor.getByText(/保留原文件内容/).waitFor()
  await text.fill(edited)
  git('mv', '--', existing, '新版需求.md')
  await syncChange('项目资料更名')
  await editor.getByText(/最新版本已删除/).waitFor()
  assert.ok(await save.isDisabled())
  await reselect.click()
  await filename.waitFor()
  assert.equal(await filename.inputValue(), '')
  assert.equal(await text.inputValue(), edited)
  assert.ok(await save.isDisabled())

  // A new-file draft also survives a sync. Retrying it cannot overwrite a
  // file that another teammate created at the same path in the meantime.
  await filename.fill(path)
  const sharedRule = '过渡期开始前，旧密钥仍然有效。\n'
  await mkdir(dirname(join(src, path)), { recursive: true })
  await writeFile(join(src, path), sharedRule)
  git('add', '--', path)
  const collision = await syncChange('其他成员先创建了同名规则文件')
  await resume.click()
  await filename.waitFor()
  assert.equal(await filename.inputValue(), path)
  assert.equal(await text.inputValue(), edited)
  await save.click()
  await editor
    .getByText(/该路径已有文件/)
    .first()
    .waitFor()
  assert.equal(await switchToAppend.count(), 0)
  assert.equal((await call('gitRead', { path })).content, sharedRule)
  assert.equal((await call('state')).proposals.length, initial.proposals.length + 3)

  // Another window can switch the project to a different branch that
  // points at exactly the same commit. The queued request must still fail.
  git('push', remote, 'HEAD:refs/heads/alternate')
  const branchRefs = refs()
  const alternate = await call('gitConfigure', { remote, branch: 'alternate' })
  assert.equal(alternate.head, collision.head)
  assert.notEqual(alternate.sourceId, collision.sourceId)
  await editor.getByText(/仓库来源已切换/).waitFor()
  assert.ok(await save.isDisabled())
  assert.equal(await resume.count(), 0)
  assert.equal(await text.inputValue(), edited)
  await assert.rejects(
    call('propose', { sourceId: collision.sourceId, base: collision.head, path, content: edited }),
    /仓库或发布分支已切换/,
  )
  assert.equal((await call('state')).proposals.length, 0)
  assert.equal(refs(), branchRefs)
  assert.deepEqual(errors, [])
})

test('顶部决策只处理当前项目、完整展示的原请求，拒绝旧卡片和重复提交', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-island-'))
  const cleanup = []
  const g = await openGateway({ dir, demo: false })
  t.after(async () => {
    await Promise.allSettled(cleanup.map((f) => f()))
    await g.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  const { id: projectId } = await g.action('createProject', { name: '协作验收', owner: '周然' })
  const spaceId = (await g.action('state')).spaces[0].id
  const { id } = await g.action('addAgent', {
    projectId,
    spaceIds: [spaceId],
    name: '邀请页面',
    host: 'Codex',
  })
  const { call } = await attach(g, projectId, id, cleanup)
  const ask = async (body) => call('request_decision', { spaceId, body })
  const fetch = () => g.islandDecision({ projectId, index: 0 })
  const approve = ({ ticket }) => g.islandDecision({ projectId, ticket, approved: true })
  const original = await ask('允许保留邀请页面中的姓名吗？')
  const another = await ask('另一项决定')
  assert.equal((await g.islandDecision({ projectId, messageId: original.id })).target, original.id)
  assert.equal((await g.islandDecision({ projectId, messageId: another.id })).target, another.id)
  await g.action('decide', { projectId, id: another.id, approved: false })
  await assert.rejects(g.islandDecision({ projectId, messageId: another.id }))
  const a = await fetch()
  assert.equal(a.sender, '邀请页面')
  assert.equal(a.body, '允许保留邀请页面中的姓名吗？')
  assert.ok(a.ticket)
  assert.equal('id' in a, false)
  const b = await fetch()
  await assert.rejects(approve(a))
  const other = await g.action('createProject', { name: '其他项目', owner: '周然' })
  await assert.rejects(approve(b))
  await g.action('selectProject', { projectId })
  await assert.rejects(approve(b))
  const duringSwitch = await fetch()
  await g.action('selectProject', { projectId: other.id })
  await g.action('selectProject', { projectId })
  await assert.rejects(approve(duringSwitch))
  const recheck = await fetch()
  assert.deepEqual(await approve(recheck), { recorded: true })
  await assert.rejects(approve(recheck))
  const closed = await ask('允许上传吗？')
  const snapshot = await fetch()
  await g.action('decide', { projectId, id: closed.id, approved: false })
  await assert.rejects(approve(snapshot))
  await ask('内容'.repeat(350))
  const long = await fetch()
  assert.ok(long.full && !long.ticket && !long.body)
  await assert.rejects(approve(long))
  assert.ok(other.id !== projectId)
})
