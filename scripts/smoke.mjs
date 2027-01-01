import { binary, launchTauri } from './tauri-test.mjs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
const profile = await mkdtemp(join(tmpdir(), 'workspace-smoke-'))
await mkdir('artifacts', { recursive: true })
let app

try {
  const packaged = resolve(process.argv[2] || binary)
  const withoutNode = process.argv.includes('--without-node')
  if (withoutNode) {
    const system = process.env.SystemRoot
    process.env.PATH = [system, join(system,'System32'), join(system,'System32','Wbem')].join(';')
    delete process.env.KUDE_DRIVER_RUNTIME
  }
  const launch = () => launchTauri(profile, packaged)
  const errors = []
  app = await launch()
  const page = app.page
  page.on('pageerror', (e) => errors.push(e.message))
  const snap = async (name) => {
    await page.waitForTimeout(200)
    await page.screenshot({ path: 'artifacts/tauri-' + name + '.png' })
  }
  const guide = page.locator('.pathGuide')
  await guide.waitFor()
  await page.getByRole('button', { name: '悬浮窗', exact: true }).waitFor()
  await snap('welcome')
  assert.equal(await page.locator('.workspaceCaption button').count(), 3)
  for (let i = 1; i <= 3; i++) await guide.getByRole('button', { name: '下一步' }).click()
  await guide.getByRole('button', { name: '完成引导' }).click()
  await page.getByRole('button', { name: '加入项目', exact: true }).waitFor()
  await page.getByRole('button', { name: '创建项目', exact: true }).click()
  const create = page.getByRole('dialog', { name: '新建项目' })
  await create.getByLabel('项目名称').fill('Kude 验收')
  await create.getByLabel('你的名字').fill('小林')
  await create.getByRole('radio', { name: '接入本机会话' }).check()
  await create.getByRole('button', { name: '创建项目', exact: true }).click()
  const picker = page.getByRole('dialog', { name: '接入本机会话' })
  await picker.waitFor()
  if (process.platform === 'win32') {
    await picker.getByRole('button', { name: '新建会话', exact: true }).click()
    await picker.getByRole('button', { name: /在终端新建/ }).waitFor()

    const canOpen = await page.evaluate(() =>
      document.documentElement.dataset.desktopPlugins.split(',').includes('codex'),
    )
    assert.equal(await picker.locator('[data-desktop-action=plugin-new]').count(), Number(canOpen))
    await picker.getByRole('button', { name: '查找已打开的会话' }).click()
  }
  // The picker can contain real local session titles. Never archive them in a screenshot.
  await picker.getByRole('button', { name: '稍后接入', exact: true }).click()
  await picker.waitFor({ state: 'detached' })
  await page.getByText('综合讨论').first().waitFor()
  await page.locator('.nav').getByTitle('工作台', { exact: true }).click()
  await page.locator('.projectHome').waitFor()
  await snap('project')
  if (process.env.KUDE_TEST_EXTENSIONS === '1') {
    // The desktop test mode confines all plugin CLIs to this temporary profile.
    const dsh = join(profile, 'dsh', 'profiles', 'desktop')
    await mkdir(dsh, { recursive: true })
    await writeFile(join(dsh, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop', private: true, dsh: { profile: { bundles: [] } }, dependencies: {},
    }))
    for (const name of ['cordis.yml', 'cordis.patch.yml']) await writeFile(join(dsh, name), '[]\n')
    await page.getByRole('button', { name: 'Agent 插件', exact: true }).click()
    const directory = page.locator('.pluginDirectory')
    try {
      for (const [id,label] of [['deepseek','DeepSeek Harness'],['codex','Codex'],['claude','Claude Code']]) {
        const row = directory.locator('.hostExtension#plugin-' + id)
        await row.getByRole('button', { name: label, exact:true }).waitFor()
        const install = row.getByRole('button', { name:'安装', exact:true })
        await install.click({timeout:25000})
        await row.getByRole('button',{name:'取消',exact:true}).click()
        await install.click()
        await row.getByRole('button',{name:'确认安装',exact:true}).click()
        await row.getByText(/^已安装 · v/).waitFor({timeout:70000})
        console.log(label + ' extension installed and verified through Kude')
        await snap('extension-' + id)
      }
    } catch(error) {
      console.error(await directory.locator('.hostExtension').allInnerTexts())
      throw error
    }
    await page.keyboard.press('Escape')
    await directory.waitFor({state:'detached'})
  }
  await page.locator('.nav').getByText('综合讨论', { exact: true }).click()
  await page.locator('.firstRun .manualEntry summary').click()
  await page.locator('.firstRun').getByText('手动配置 MCP').click()
  await page.getByRole('dialog').getByRole('button', { name: 'Codex', exact: true }).click()
  await page.getByPlaceholder('例如，邀请页面').fill('测试会话')
  await page.getByPlaceholder('例如，处理加入团队时的页面提示').fill('Kude 联调')
  await page.getByRole('button', { name: '生成 MCP 配置' }).click()
  await page.getByRole('group', { name: '配置格式' }).waitFor()
  const command = await page.locator('dialog .codeBlock pre').first().innerText()
  assert.match(command, /codex\b/i)
  await page.getByRole('button', { name: 'JSON', exact: true }).click()
  const binding = JSON.parse(await page.locator('dialog .codeBlock pre').first().innerText()).mcpServers.kude
  const wire = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/call', params: { name: 'project_context' } },
  ]
  const raw = execFileSync(binding.command, binding.args, {
    input: wire.map((m) => JSON.stringify({ ...m, jsonrpc: '2.0' })).join('\n') + '\n',
    windowsHide: true,
    encoding: 'utf8',
    timeout: 10000,
  })
  const context = JSON.parse(raw.trim().split('\n').map(JSON.parse).at(-1).result.content[0].text)
  assert.equal(context.project, 'Kude 验收')
  console.log('MCP bridge from displayed config OK')
  await page.keyboard.press('Escape')
  await page.getByText('测试会话', { exact: true }).first().waitFor()
  const input = page.locator('#compose')
  await input.fill('邀请已接受但页面超时，重试会新增成员吗？')
  await input.press('Enter')
  const root = page
    .locator('.feed article')
    .filter({ hasText: '邀请已接受但页面超时，重试会新增成员吗？' })
    .first()
  await root.waitFor()
  const msg = (await root.getAttribute('id')).slice(2)
  const received = execFileSync(binding.command, binding.args, {
    input:
      [
        ...wire.slice(0, 2),
        { id: 3, method: 'tools/call', params: { name: 'check_inbox' } },
        {
          id: 4,
          method: 'tools/call',
          params: { name: 'reply', arguments: { id: msg, body: '同一账号重试只返回原成员记录。' } },
        },
      ]
        .map((m) => JSON.stringify({ ...m, jsonrpc: '2.0' }))
        .join('\n') + '\n',
    windowsHide: true,
    encoding: 'utf8',
    timeout: 10000,
  })
    .trim()
    .split('\n')
    .map(JSON.parse)
  assert.equal(JSON.parse(received[1].result.content[0].text)[0].id, msg)
  assert.ok(!received[2].result.isError)
  await root.locator('.threadLink').click()
  await page.locator('#backToRoom').waitFor()
  await page.locator('.feed .msgBody').filter({ hasText: '同一账号重试只返回原成员记录' }).first().waitFor()
  await input.fill('收到，我会补一条超时重试的验收用例。')
  await input.press('Enter')
  await page
    .locator('.feed .msgBody')
    .filter({ hasText: '收到，我会补一条超时重试的验收用例。' })
    .first()
    .waitFor()
    .catch(async (error) => {
      await snap('thread-stalled')
      console.error(await page.locator('.destNote').allTextContents(), errors)
      throw error
    })

  await snap('thread')
  assert.deepEqual(errors, [])
  await app.close()
  // Seed two previously approved drivers only in this disposable profile. One
  // exits during discovery. The other and the desktop must remain responsive.
  const drivers = join(profile, 'drivers')
  await mkdir(drivers, { recursive: true })
  const records = []
  for (const id of ['test-working', 'test-exit']) {
    const source = "export default ({defineDriver}) => defineDriver({async deliver(){},async discover(){" +
      (id === 'test-exit' ? "process.exit(1);return new Promise(()=>{})" :
        "return [{id:'isolated',title:'SDK test',available:true,secret:'private-route'}]") + "}})"
    const sha256 = createHash('sha256').update(source).digest('hex')
    await writeFile(join(drivers, sha256 + '.mjs'), source)
    records.push({ sha256, manifest: {
      schemaVersion: 1, id, version:'1.0.0', label:id, shell:'bash',
      sessionEnv: id === 'test-working' ? 'TEST_A_SESSION_ID' : 'TEST_B_SESSION_ID',
    } })
  }
  const db = new DatabaseSync(join(profile, 'workspace.sqlite'))
  try {
    assert.equal(db.prepare("UPDATE projects SET data=json_set(data,'$.driverPlugins',json(?))")
      .run(JSON.stringify(records)).changes, 1)
  } finally {
    db.close()
  }
  // Only the optional script-driver fixture uses a plugin runtime.
  if (!withoutNode) process.env.KUDE_DRIVER_RUNTIME = process.execPath
  app = await launch()
  delete process.env.KUDE_DRIVER_RUNTIME
  const second = app.page
  await second.getByText('Kude 验收', { exact: true }).first().waitFor()
  await second.getByText('测试会话', { exact: true }).first().waitFor()
  console.log('Restored Tauri profile with OS-protected credential OK')
  if (packaged) {
    const call = (action, data = {}) =>
      second.evaluate(
        async ({ action, data }) => {
          const res = await fetch('/api', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + sessionStorage.getItem('tandem'),
            },
            body: JSON.stringify({ action, data }),
          })
          const output = await res.json()
          if (!res.ok) throw Error(output.error)
          return output
        },
        { action, data },
      )
    const state = await call('state')
    const projectId = state.project.id
    const spaceId = state.spaces[0].id
    for (let attempt = 0; attempt < 2; attempt++) {
      const scan = await call('discoverSessions', {projectId, spaceId})
      const row = scan.sessions.find(s => s.pluginId === 'test-working')
      if (withoutNode) {
        assert.equal(row, undefined)
        assert.ok(scan.warnings.some(s => s.includes('test-working') && s.includes('Node.js')))
      } else {
        assert.ok(row, 'Healthy SDK driver must survive a peer exiting')
        assert.doesNotMatch(JSON.stringify(row), /private-route/)
      }
      assert.equal((await call('state')).project.id, projectId)
    }
    for (const { manifest } of records) await call('removePlugin', { projectId, pluginId: manifest.id })
    console.log(withoutNode ? 'Optional script drivers reported missing Node.js without stopping native discovery' : 'Desktop and healthy SDK driver survived a sibling driver exit and rediscovery OK')
    const { id } = await call('addAgent', {
      projectId,
      spaceIds: [spaceId],
      host: 'Codex',
      name: '原线程验收',
    })
    const { code, prompt } = await call('createPairing', { projectId, id })
    const file = join(profile, 'pairings', code + '.json')
    for (const path of [packaged, '--session', file]) assert.ok(prompt.includes(path))
    assert.doesNotMatch(prompt, /session\.mjs|node\.exe/i)
    const thread = randomUUID()
    const launchCommand = (...args) =>
      JSON.parse(
        execFileSync(packaged, ['--session', file, ...args], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 8000,
          env: { SystemRoot: process.env.SystemRoot, USERPROFILE: profile, CODEX_THREAD_ID: thread },
        }),
      )
    const { hint } = launchCommand('join')
    assert.equal(hint, thread.slice(-8))
    await call('approvePairing', { projectId, id, code, hint })
    assert.equal(launchCommand('project_context').self, id)
    const question = await call('send', { projectId, spaceId, to: id, kind: 'ask', body: '原会话试收' })
    assert.equal(launchCommand('check_inbox')[0].id, question.id)
    const reply = launchCommand('reply', '--id', question.id, '--body', '已查收')
    assert.equal((await call('deliveryDetails', { projectId, id: question.id })).answerId, reply.id)
    launchCommand('leave')
    console.log('Packaged current-session helper, identity confirmation, inbox, reply and disconnect OK')

    // Windows package, real renderer and gateway. Only this test's isolated
    // peer pipe is visible to discovery. No model or user registry is used.
    const sessions = join(profile, 'claude', 'sessions')
    await mkdir(sessions, { recursive: true })
    const received = []
    const pipe = '\\\\.\\pipe\\LOCAL\\cc-msg-' + randomUUID().replaceAll('-', '')
    const peer = createServer((socket) => {
      let data = ''
      socket.setEncoding('utf8')
      socket.on('error', () => {})
      socket.on('data', (chunk) => (data += chunk))
      socket.on('end', () => {
        if (data) received.push(data)
      })
    })
    peer.listen(pipe)
    await once(peer, 'listening')
    try {
      const sessionId = randomUUID(),
        peerToken = randomUUID(),
        pid = process.pid
      await writeFile(
        join(sessions, pid + '.json'),
        JSON.stringify({
          pid,
          name: '隔离收信测试',
          cwd: profile,
          sessionId,
          procStart: '123',
          peerProtocol: 1,
          messagingSocketPath: pipe,
        }),
      )
      await writeFile(
        join(sessions, pid + '.' + 'b'.repeat(64) + '.key'),
        JSON.stringify({ peerToken, procStartFt: '123' }),
      )
      await second.getByText('项目 Agent', { exact: true }).first().click()
      await second.getByRole('button', { name: '接入 Agent', exact: true }).first().click()
      const modal = second.locator('dialog')
      await modal.getByRole('checkbox', { name: /隔离收信测试/ }).check({ timeout: 8000 })
      assert.equal(await modal.getByRole('checkbox').count(), 1)
      await modal.getByRole('button', { name: '下一步' }).click()
      await modal.getByLabel('项目内名称 1').fill('收信测试')
      await modal.getByRole('button', { name: '确认接入' }).click()
      await modal.getByRole('button', { name: '进入空间' }).waitFor({ timeout: 8000 })
      async function collect(index) {
        for (let i = 0; i < 145 && received.length <= index; i++) await delay(100)
        assert.equal(received.length, index + 1)
        const [auth, message] = received[index].trim().split('\n').map(JSON.parse)
        assert.equal(auth.token, peerToken)
        const text = message.message.content
        assert.ok(!text.includes('次批验收') && !text.includes(peerToken) && !text.includes(sessionId))
        assert.ok(text.includes(packaged.replaceAll('\\', '/')))
        assert.ok(text.includes("'--session'"))
        assert.ok(!text.includes('session.mjs'))
        const proofFile = join(profile, 'pairings', text.match(/pairings\/([a-f0-9-]{36}\.json)/)[1])
        const batch = text.match(/receive --noticeId ([a-f0-9-]{36})$/)[1]
        return JSON.parse(
          execFileSync(packaged, ['--session', proofFile, 'receive', '--noticeId', batch], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 8000,
            env: {
              SystemRoot: process.env.SystemRoot,
              USERPROFILE: profile,
              CLAUDE_CODE_SESSION_ID: sessionId,
            },
          }),
        )
      }
      const hello = await collect(0)
      assert.equal(hello.connected, true)
      const later = await call('send', { projectId, spaceId, to: hello.self, kind: 'ask', body: '次批验收' })
      assert.equal((await collect(1))[0].id, later.id)
      const auto = (await call('state')).agents.find((a) => a.id === hello.self).automatic
      assert.equal(auto.received, 1)
      assert.equal(auto.ownMentions, true)
      assert.equal(auto.mentionsEnabled, true)
      await modal.getByRole('button', { name: '进入空间', exact: true }).click()
      async function mention(text) {
        await second.getByRole('button', { name: '提及成员或会话' }).click()
        const menu = second.getByRole('group', { name: '提及成员或会话' })
        await menu.locator('button[aria-pressed]').filter({ hasText: '收信测试' }).click()
        await menu.waitFor({ state: 'hidden' })
        const field = second.locator('#compose')
        await field.fill(text)
        await field.press('Enter')
        const post = second.locator('.feed article').filter({ hasText: text })
        await post.waitFor({ timeout: 8000 })
        return post
      }
      const mine = await mention('本机提及验收')
      const [post] = await collect(2)
      assert.equal(post.body, '本机提及验收')
      async function checkFetched(row) {
        const id = await row.getAttribute('data-message')
        const message = (await call('state')).messages.find((m) => m.id === id)
        assert.equal(message.mentionStatus[hello.self], 'fetched')
        await row.getByRole('button', { name: '提醒一次' }).waitFor({ state: 'hidden' })
      }
      await checkFetched(mine)
      await call('setMentions', {
        projectId,
        id: hello.self,
        session: auto.session,
        scope: 'own',
        enabled: false,
      })
      const old = await mention('仅一次提醒验收')
      await old.getByRole('button', { name: '提醒一次' }).click({ timeout: 8000 })
      assert.equal((await collect(3))[0].body, '仅一次提醒验收')
      await checkFetched(old)
      assert.equal(await old.count(), 1)
      console.log('Space mention: local owner, retrieved status, one-off reminder without repost OK')
      await call('stopAutomatic', { projectId, id: hello.self, session: auto.session })
      console.log('Packaged session picker, isolated pipe, handshake and continuous fetch OK')
    } finally {
      peer.close()
    }
  }
  console.log('Desktop smoke OK')
} finally {
  await app?.close().catch(() => {})
  await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 500 })
}
