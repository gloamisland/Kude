// Run two actual desktop processes and a self-hosted relay in isolated profiles.
// Only the agent decisions are scripted. No real sessions or model APIs are involved.
import {launchTauri} from './tauri-test.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { attachBinding } from './mcp-client.mjs'

const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const packaged = process.argv.includes('--packaged')
const base = resolve('release', 'Kude-' + version)
const lite = process.argv.includes('--lite')
const appDir = base + (lite ? '-win-x64-lite' : '-win-x64')
const runtime = packaged && !lite ? join(appDir, 'resources/runtime/node.exe') : process.execPath
const server = resolve(packaged ? base + '-relay' : '.', 'relay/server.mjs')
const temp = await realpath(tmpdir())
const root = await mkdtemp(join(temp, 'workspace-team-'))
const running = new Set()
const bridges = []
const question = '用户首次加入成功但页面超时，再次接受邀请会新增成员吗？'
const answer = '只返回已有成员记录，成员数不变。'
const path = '团队邀请.md'
let relay
let url
async function until(label, check) {
  const stop = Date.now() + 25000
  do {
    const value = await check()
    if (value) return value
    await delay(120)
  } while (Date.now() < stop)
  throw Error('未能验证' + label)
}
async function startRelay() {
  const port = url ? new URL(url).port : '0'
  const hook=join(root,'fixture.mjs')
  await writeFile(hook,`import {ServerResponse} from 'node:http'
    import {appendFileSync,existsSync} from 'node:fs'
    const end=ServerResponse.prototype.end
    ServerResponse.prototype.end=function(...args){
      if(this.req.url==='/v1/projects'&&this.statusCode===201&&!existsSync('receipt.log')){
        appendFileSync('receipt.log','create ')
        this.destroy()
        return this
      }
      if(this.req.url==='/v1/projects/resume'&&this.statusCode===200)appendFileSync('receipt.log','resume ')
      return end.apply(this,args)
    }`)
  relay = spawn(process.execPath, ['--import','./fixture.mjs',server], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
    env: {
      ...process.env,
      RELAY_HOST: '127.0.0.1',
      RELAY_PORT: port,
      RELAY_DB: join(root, 'team.sqlite'),
      RELAY_ADMIN_KEY: '',
    },
  })
  let output = ''
  relay.stdout.on('data', (chunk) => {
    output += String(chunk)
  })
  relay.once('error', () => {
    output = 'error\n'
  })
  const line = await until('中继启动', () => {
    if (relay.exitCode !== null) throw Error('中继进程退出')
    return output.includes('\n') && output.trim()
  })
  const address = line.match(/^Kude relay (http:\/\/127\.0\.0\.1:\d+)$/)?.[1]
  assert.ok(address && (!url || url === address))
  url = address
}
async function stopRelay() {
  if (!relay || !relay.pid || relay.exitCode !== null || relay.signalCode) return
  const exited = once(relay, 'exit')
  relay.kill()
  await exited
}
async function launch(name) {
  const home = join(root, name)
  await mkdir(home, { recursive: true })
  const env = {
    ...process.env,
    TANDEM_HOME: home,
    TANDEM_SMOKE: '1',
    CODEX_HOME: join(home, 'codex'),
    CLAUDE_CONFIG_DIR: join(home, 'claude'),
  }
  delete env.TANDEM_NODE
  const clientDir=process.argv.includes('--mixed') && name==='client-b' ? base+'-win-x64-lite' : appDir
  const app=await launchTauri(home,join(clientDir,'Kude.exe'),env)
  running.add(app)
  const page=app.page
  page.setDefaultTimeout(14000)
  await page.locator('.projectSwitch, .launchHome').first().waitFor({ timeout: 20000 })
  const action = (action, data = {}) =>
    page.evaluate(
      async ({ action, data }) => {
        const res = await fetch('/api', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + sessionStorage.getItem('tandem'),
          },
          body: JSON.stringify({ action, data }),
        })
        const result = await res.json()
        if (!res.ok) throw Error(result.error)
        return result
      },
      { action, data },
    )
  return {
    app,
    page,
    action,
    async close() {
      await app.close()
      running.delete(app)
    },
  }
}

// Keep the one-time invitation between the two test windows, away from the OS clipboard.
async function enroll(admin, member) {
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  await button(admin, '创建项目').click()
  await admin.getByLabel('项目名称', { exact: true }).fill('项目交接验收')
  await admin.getByPlaceholder('项目成员将看到这个名字').fill('前端开发')
  await button(admin.getByRole('dialog'), '创建项目').click()
  await button(admin, '稍后接入').click()
  await admin.locator('.projectSwitch').click()
  await admin.locator('.projectMenu .projectInvite').click()
  await admin.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text) => {
          window.testInvite = text
        },
      },
    })
  })
  await admin.getByLabel('协作服务地址').fill(url)
  await button(admin, '连接并共享项目').click()
  await admin.getByText(/首个邀请码已生成/).waitFor()
  await button(admin, '使用本机地址').click()
  await button(admin, '复制入组信息').click()
  const invitation = await admin.evaluate(() => {
    const text = window.testInvite
    delete window.testInvite
    return text
  })
  assert.ok(invitation?.includes(url))
  await button(admin, '完成').click()
  await button(member, '加入项目').click()
  const form = member.getByRole('dialog', { name: '加入团队项目' })
  await form.getByLabel('项目邀请码').evaluate((el, text) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', text)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, invitation)
  assert.equal(await form.getByLabel('协作服务地址').inputValue(), url)
  await form.getByLabel('你的名字').fill('后端开发')
  // Drop only the successful HTTP response to this isolated window. The
  // gateway must already have saved the real relay membership and OS credential.
  const requests = []
  const loseResponse = async (route) => {
    const { action } = route.request().postDataJSON()
    if (action === 'joinProject' || action === 'projectResult') requests.push(action)
    if (action !== 'joinProject') return route.continue()
    const joined = await route.fetch()
    assert.equal(joined.status(), 200)
    await route.abort()
  }
  await member.route('**/api', loseResponse)
  await button(form, '加入项目').click()
  await form.waitFor({ state: 'detached' })
  await member.unroute('**/api', loseResponse)
  assert.deepEqual(requests, ['joinProject', 'projectResult'])
  console.log('PASS · lost join response recovered by local receipt without redeeming twice')
  await button(member, '稍后接入').click()
}

function git(cwd, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Kude Test',
      '-c',
      'user.email=qa@localhost',
      '-c',
      'core.autocrlf=false',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'core.hooksPath=' + join(root, 'no-hooks'),
      '-c',
      'init.templateDir=',
      ...args,
    ],
    {
      cwd,
      env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'no-global') },
      encoding: 'utf8',
      timeout: 12000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim()
}
async function run() {
  await startRelay()
  let a = await launch('client-a')
  let b = await launch('client-b')
  assert.notEqual(a.app.process().pid, b.app.process().pid)
  // The fixture discards only the first acknowledgement after a successful commit.
  await enroll(a.page,b.page)
  assert.equal((await readFile(join(root,'receipt.log'),'utf8')).trim(),'create resume')
  console.log('PASS · original administrator recovered after lost relay acknowledgement, no duplicate create')
  const {
    project: { id: projectId },
  } = await a.action('state')
  assert.equal((await b.action('state')).project.id, projectId)
  const act = (client, op, data = {}) => client.action(op, { projectId, ...data })
  const state = (client) => act(client, 'state')
  const online = async () =>
    (await state(a)).relay.status === 'online' && (await state(b)).relay.status === 'online'
  await until('两端连接', online)
  const { id: spaceId } = await act(a, 'createSpace', { name: '团队邀请' })
  await until('参与者同步需求空间', async () => (await state(b)).spaces.some((space) => space.id === spaceId))
  const add = async (client, name, host, role) =>
    (await act(client, 'addAgent', { host, name, role, spaceIds: [spaceId] })).id
  const front = await add(a, '邀请页面', 'Codex', '加入流程和重试提示')
  const back = await add(b, '成员服务', 'Claude Code', '团队邀请接口与重试行为')
  const bind = async (client, id, live = false) => {
    const grant = await act(client, 'binding', { id })
    const binding = JSON.parse(live ? grant.liveConfig : grant.config).mcpServers.kude
    const expectedNode = process.argv.includes('--mixed') && client===b ? process.execPath : runtime
    if (packaged) assert.equal(resolve(binding.command), expectedNode)
    return attachBinding(binding, bridges, expectedNode)
  }
  let sender = await bind(a, front)
  let receiver = await bind(b, back)
  const target = async () => (await state(a)).agents.find((agent) => agent.id === back)
  await until('跨端协作者在线', async () => (await target())?.online)
  const query = '邀请 接口'
  const find = () => sender.call('find_context', { spaceId, query })
  const matches = await find()
  assert.deepEqual(matches.selection, { status: 'unique', count: 1, id: back })
  assert.deepEqual(
    matches.collaborators.map((item) => item.id),
    [back],
  )
  const requestKey = 'test-invite-retry-01'
  const ask = () =>
    sender.call('ask', {
      spaceId,
      to: back,
      body: question,
      matchQuery: query,
      requestKey,
      recipientVersion: matches.recipientVersion,
    })
  const preview = () => sender.call('preview_post', { spaceId })
  const reviewed = await preview()
  assert.ok(reviewed.recipients.some((x) => x.id === back))
  const prior = await state(a)
  const expectedAudience = prior.agents
    .filter((x) => x.id !== prior.project.humanId && !x.sample && x.spaceIds.includes(spaceId))
    .map((x) => x.id)
    .sort()
    .join(',')
  const other = await add(b, '接口测试', 'Other', '邀请接口验收')
  await until('另一位同事也负责邀请接口', async () => (await find()).selection.status === 'ambiguous')
  await assert.rejects(
    sender.call('post_update', {
      spaceId,
      body: '此广播不应发出',
      audienceVersion: reviewed.audienceVersion,
    }),
    /范围或分工已变化/,
  )
  const expanded = await preview()
  assert.equal(expanded.count, reviewed.count + 1)
  await assert.rejects(
    act(a, 'send', { spaceId, to: '*', kind: 'post', body: '过期的讨论范围', expectedAudience }),
    /空间参与者已变化/,
  )
  const { id: oldId, name, owner, host, role } = (await state(a)).agents.find((x) => x.id === other)
  await assert.rejects(ask(), /未发送/)
  assert.equal((await state(a)).messages.length, 0)
  await act(b, 'setAgent', { id: other, role: '权限回归测试' })
  await until('分工已明确', async () => (await find()).selection.id === back)
  await assert.rejects(
    sender.call('post_update', {
      spaceId,
      body: '此广播也不应发出',
      audienceVersion: expanded.audienceVersion,
    }),
    /范围或分工已变化/,
  )
  await assert.rejects(
    act(a, 'send', {
      spaceId,
      to: other,
      kind: 'ask',
      body: '过期的收件人职责',
      expectedRecipient: { id: oldId, name, owner, host, role },
    }),
    /收件人信息已变化/,
  )
  assert.equal((await state(a)).messages.length, 0)
  assert.equal((await state(b)).messages.length, 0)
  console.log('PASS · roster and role changes blocked stale desktop drafts before delivery')
  console.log('PASS · MCP preview caught the newly joined recipient and subsequent role change')
  console.log('PASS · independent clients, invitation, MCP, ambiguous recipient blocked before enqueue')

  await receiver.close()
  await b.close()
  await until('接收端退出', async () => (await target())?.gatewayOnline === false)
  const { id } = await ask()
  const stage = async () => (await sender.call('delivery_status', { id })).status
  assert.equal(await stage(), 'queued')
  await sender.close()
  await a.close()
  await stopRelay()
  await startRelay()
  a = await launch('client-a')
  assert.equal((await a.action('state')).project.id, projectId)
  sender = await bind(a, front)
  await until('发送端恢复', async () => (await state(a)).relay.status === 'online')
  assert.equal(await stage(), 'queued')
  assert.deepEqual(await ask(), { id, kind: 'ask', replayed: true })
  assert.equal((await state(a)).messages.length, 1)
  const sent = async () => (await act(a, 'exchanges', { id: front, filter: 'sent' })).items
  assert.equal((await sent())[0].status, 'queued')
  await assert.rejects(act(a, 'exchanges', { id: back }), /未找到此设备/)
  b = await launch('client-b')
  await until('设备投递', async () => (await stage()) === 'delivered')
  assert.equal((await target()).online, false)
  const received = async () => (await act(b, 'exchanges', { id: back, filter: 'received' })).items
  assert.equal((await received())[0].body, question)
  assert.equal((await received())[0].sessionFetchedAt, undefined)
  assert.equal(await stage(), 'delivered')
  receiver = await bind(b, back)
  const pending = await receiver.call('check_inbox')
  assert.equal(pending.length, 1)
  assert.equal(pending[0].id, id)
  assert.equal(pending[0].body, question)
  assert.equal(pending[0].spaceName, '团队邀请')
  assert.equal(pending[0].spaceId, spaceId)
  const otherSpace = (await state(b)).spaces.find((s) => s.id !== spaceId)
  assert.ok(otherSpace)
  await assert.rejects(
    receiver.call('reply', { id, body: '错误空间', expectedSpaceId: otherSpace.id }),
    /空间与原消息不符/,
  )
  assert.equal((await receiver.call('check_inbox'))[0].id, id)
  assert.equal(await stage(), 'delivered')
  console.log(
    'PASS · cross-client inbox labels the space and rejects a mismatched reply without marking read',
  )
  assert.ok(!JSON.stringify(pending).includes(requestKey))
  assert.deepEqual(await ask(), { id, kind: 'ask', replayed: true })
  assert.equal((await received()).length, 1)
  console.log('PASS · same sender request survives client and relay restart with a single delivery')
  assert.ok((await received())[0].sessionFetchedAt)
  assert.equal((await sent())[0].sessionFetchedAt, undefined)
  assert.equal(pending[0].sessionFetchedAt, undefined)
  assert.equal(await stage(), 'delivered')
  console.log(
    'PASS · local session fetch recorded separately from delivery and read, metadata stayed on recipient device',
  )
  await receiver.call('accept_question', { id })
  await until('接手回执', async () => (await sender.call('delivery_status', { id })).acceptedBy === back)
  const recall = (actor, query) =>
    actor.call('find_context', { spaceId, query }).then((r) => r.priorQuestions)
  assert.equal((await recall(sender, '超时'))[0].status, 'accepted')
  assert.deepEqual(await recall(receiver, '超时'), [])
  const reply = await receiver.call('reply', { id, body: answer, expectedSpaceId: pending[0].spaceId })
  const [incoming] = await sender.call('check_inbox', { waitSeconds: 4 })
  assert.equal(incoming?.id, reply.id)
  assert.equal(incoming.parentId, id)
  assert.equal(incoming.spaceName, '团队邀请')
  assert.equal(incoming.spaceId, spaceId)
  assert.equal(incoming.body, answer)
  assert.ok((await sent())[0].answer.sessionFetchedAt)
  assert.equal((await received())[0].answer.sessionFetchedAt, undefined)
  for (const records of [await sent(), await received()]) {
    assert.equal(records.length, 1)
    assert.equal(records[0].answer.body, answer)
    assert.equal(records[0].answer.from, back)
  }
  console.log('PASS · both local exchange logs agree, no remote inspection or implicit acknowledgement')
  await sender.call('acknowledge', { id: reply.id })
  await until('已读回执', async () => (await stage()) === 'read')
  console.log('PASS · client and relay restart, offline outbox, one delivery, reply and receipts')
  const update = '补充，重试会返回 200 而不是首次加入的 201，成员 ID 沿用原值。'
  const more = await receiver.call('reply', { id, body: update })
  await until(
    '补充到达原提问会话',
    async () => (await sender.call('delivery_status', { id })).latestAnswerId === more.id,
  )
  const latest = await sender.call('wait_for_reply', { id })
  assert.equal(latest.answerId, reply.id)
  assert.equal(latest.response.body, update)
  const [previous] = await recall(sender, '200')
  assert.equal(previous.id, id)
  assert.equal(previous.latestReply.id, more.id)
  assert.equal(previous.status, 'updated')
  const recovered = await sender.call('read_question', { spaceId, id })
  assert.deepEqual(
    recovered.replies.map((r) => r.body),
    [update, answer],
  )
  assert.equal(recovered.firstAnswerId, reply.id)
  assert.equal(recovered.latestAnswerId, more.id)
  await assert.rejects(receiver.call('read_question', { spaceId, id }), /本人发出/)
  console.log('PASS · original question author recovered the first answer and correction across clients')
  console.log('PASS · only the asking session can rediscover an accepted question and latest correction')
  for (const [row] of [await sent(), await received()]) {
    assert.equal(row.answer.body, answer)
    assert.equal(row.latestAnswer.body, update)
  }
  await sender.call('acknowledge', { id: more.id })
  console.log('PASS · original attribution retained, follow-up visible in both logs and the asking session')

  const remote = join(root, 'shared.git')
  const author = join(root, 'review')
  git(root, 'init', '--bare', '-b', 'main', remote)
  git(root, 'init', '-b', 'main', author)
  const handler = 'invitation.ts'
  const before = '# 团队邀请\n[实现](./invitation.ts)\n',
    after = before + '已有成员重试时进入项目，成员数不变。\n'
  await writeFile(join(author, path), before)
  await writeFile(join(author, handler), 'export const retryStatus = 200\n')
  git(author, 'add', '--', path, handler)
  git(author, 'commit', '-m', 'Initial rules')
  git(author, 'push', remote, 'main')
  for (const client of [a, b]) await act(client, 'gitConfigure', { remote, branch: 'main' })
  await act(a, 'setRefs', { spaceId, refs: [path], shared: true, expectedRefs: [] })
  await until('空间关联同步', async () =>
    (await state(b)).spaces.find((s) => s.id === spaceId)?.refs.includes(path),
  )
  const brief = async (client) => (await client.call('space_brief', { spaceId })).knowledge
  const { version: base, snapshotId } = await sender.call('read_file', { path })
  const source = await act(a, 'questionSource', { id })
  assert.deepEqual(
    source.answers.map((a) => a.body),
    [update, answer],
  )
  const localDraft = await act(a, 'propose', {
    sourceId: (await state(a)).knowledge.sourceId,
    path,
    base,
    content: after,
    question: { id, stamp: source.stamp },
  })
  assert.equal((await state(b)).proposals.length, 0)
  const extra = await receiver.call('reply', { id, body: '内部验收工单 QA-42 请留在讨论里。' })
  await until(
    '审核期间收到跨端补充',
    async () => (await sender.call('delivery_status', { id })).latestAnswerId === extra.id,
  )
  await assert.rejects(
    act(a, 'approve', {
      id: localDraft.id,
      base,
      revision: localDraft.revision,
      reviewedAnswers: source.stamp,
    }),
    /原答复已变化/,
  )
  assert.equal(git(remote, 'branch', '--list', localDraft.branch), '')
  const replacement = await act(a, 'propose', {
    sourceId: (await state(a)).knowledge.sourceId,
    path,
    base,
    content: after + '重试返回 200。\n',
    question: { id, stamp: (await act(a, 'questionSource', { id })).stamp },
    reviseFrom: { id: localDraft.id, revision: localDraft.revision },
  })
  const revised = await act(a, 'review', { id: replacement.id })
  assert.equal(revised.previous, localDraft.id)
  assert.match(revised.revisionDiff, /重试返回 200/)
  await assert.rejects(
    act(a, 'approve', {
      id: localDraft.id,
      base,
      revision: localDraft.revision,
      reviewedAnswers: revised.question.stamp,
      confirmUpdate: true,
    }),
    /已经处理/,
  )
  await act(a, 'approve', {
    id: replacement.id,
    base,
    revision: replacement.revision,
    reviewedAnswers: revised.question.stamp,
  })
  assert.equal(git(remote, 'branch', '--list', localDraft.branch), '')
  assert.doesNotMatch(git(remote, 'show', replacement.branch), /QA-42/)
  console.log('PASS · revised draft pushed separately, superseded branch stayed absent')
  console.log('PASS · cross-client update blocked outdated Git approval, private discussion stayed local')
  const proposal = await sender.call('propose_change', {
    path,
    base,
    expectedSnapshot: snapshotId,
    content: after,
    note: '已确认重试规则',
  })
  const review = await act(a, 'review', { id: proposal.id })
  assert.match(review.diff, /成员数不变/)
  assert.equal(git(remote, 'branch', '--list', proposal.branch), '')
  assert.equal((await state(b)).proposals.length, 0)
  await act(a, 'approve', { id: proposal.id, base: review.base, revision: review.revision })
  const old = await receiver.call('read_file', { path })
  assert.equal(old.content, before)
  assert.equal((await brief(receiver)).references[0].state, 'current')
  git(author, 'fetch', remote, proposal.branch)
  git(author, 'merge', '--ff-only', 'FETCH_HEAD')
  git(author, 'push', remote, 'main')
  await act(b, 'gitSync')
  await assert.rejects(receiver.call('read_file', { path, expectedSnapshot: old.snapshotId }), /快照已变化/)
  assert.equal((await brief(receiver)).references[0].state, 'changed')
  const qa = await bind(b, await add(b, '验收会话', 'Codex', '验证页面和接口规则'))
  const assigned = await brief(qa)
  assert.equal(assigned.references[0].state, 'unread')
  assert.equal((await qa.call('read_file', { path, expectedSnapshot: assigned.snapshotId })).content, after)
  assert.equal((await brief(qa)).references[0].state, 'current')
  assert.equal((await brief(receiver)).references[0].state, 'changed')
  const history = (await state(b)).messages.filter((m) => m.id === id)
  assert.equal(history.length, 1)
  console.log('PASS · old snapshot refused, unread and changed isolated, fresh session verified merged rule')
  await writeFile(join(author, handler), 'export const retryStatus = 204\n')
  git(author, 'add', '--', handler)
  git(author, 'commit', '-m', 'Change handler only')
  git(author, 'push', remote, 'main')
  await act(b, 'gitSync')
  const recheck = await brief(qa)
  assert.deepEqual(recheck.references, [{ path, state: 'review', linkedPaths: [handler] }])
  const alerts = await qa.call('check_updates')
  assert.deepEqual(alerts.changes[0].linkedPaths, [handler])
  assert.equal(JSON.stringify(alerts).includes('retryStatus'), false)
  await b.page.locator('.nav').getByTitle('项目知识', { exact: true }).click()
  await b.page
    .locator('.kb-tabs')
    .getByText(/同步记录/)
    .click()
  const affected = b.page.locator('.kb-refs .linkedReview').filter({ hasText: handler })
  await affected.first().waitFor()
  const clip = await b.page.locator('.kb-refs').boundingBox()
  assert.ok(clip?.height > 0)
  assert.ok(clip.width > 0)
  await affected.first().getByRole('button', { name: handler }).press('Enter')
  await b.page
    .locator('dialog')
    .getByText(/retryStatus = 204/)
    .first()
    .waitFor()
  assert.equal((await brief(receiver)).references[0].state, 'changed')
  assert.match(
    (await qa.call('read_file', { path: handler, expectedSnapshot: recheck.snapshotId })).content,
    /204/,
  )
  assert.equal((await brief(qa)).references[0].state, 'review')
  await qa.call('read_file', { path, expectedSnapshot: recheck.snapshotId })
  assert.equal((await brief(qa)).references[0].state, 'current')
  console.log(
    'PASS · implementation-only change surfaced for the unchanged guide and verified against the same snapshot',
  )
  // A is still on the original commit. A visible citation must compare
  // against the reader's own HEAD, including when the same mail is reopened.
  const refAsk = await sender.call('ask', {
    spaceId,
    to: back,
    body: '[资料版本 ' + base + '] 这版的重试状态码是多少？',
  })
  const citedMail = async () =>
    (await receiver.call('check_inbox', { includeRead: true })).find((m) => m.id === refAsk.id)
  await until('收到版本引用', async () => !!(await citedMail()))
  assert.deepEqual((await citedMail()).citation, { commit: base, comparison: 'different', stale: false })
  const versionReply = await receiver.call('reply', {
    id: refAsk.id,
    body: '[资料版本 ' + recheck.head + '] 当前验收版本返回 204。',
  })
  const responseWithVersion = async () => (await sender.call('wait_for_reply', { id: refAsk.id })).response
  assert.equal((await responseWithVersion()).id, versionReply.id)
  assert.equal((await responseWithVersion()).citation.comparison, 'different')
  assert.equal((await brief(sender)).head, base)
  console.log('PASS · both directions detect cited commits diverging without fetching')
  const delegated = await sender.call('ask', { spaceId, to: back, body: '重试成功后直接进入项目吗？' })
  const referId = delegated.id
  await until('收到待判断的问题', async () =>
    (await receiver.call('check_inbox')).some((m) => m.id === referId),
  )
  await receiver.call('accept_question', { id: referId })
  const privateNote = '本机核对灰度计划，不要对外转发。'
  await receiver.call('refer_question', { id: referId, note: privateNote })
  const local = await state(b)
  assert.equal(local.openItems.find((m) => m.id === referId).ownerNote, privateNote)
  await until(
    '提问端只保留接手回执',
    async () => (await sender.call('delivery_status', { id: referId })).acceptedBy === back,
  )
  assert.equal((await state(a)).messages.find((m) => m.id === referId).ownerHelp, undefined)
  assert.equal((await sender.call('delivery_status', { id: referId })).answerId, undefined)
  await act(b, 'send', { kind: 'reply', to: front, spaceId, parentId: referId, body: '直接进入已有项目。' })
  const personal = await sender.call('wait_for_reply', { id: referId })
  assert.equal(personal.response.from, local.project.humanId)
  assert.equal(personal.response.parentId, referId)
  assert.equal(personal.response.body, '直接进入已有项目。')
  const personalThread = await sender.call('read_question', { spaceId, id: referId })
  assert.equal(personalThread.question.acceptedBy, back)
  assert.equal(personalThread.replies[0].sender.host, 'Human')
  assert.equal(personalThread.replies[0].from, local.project.humanId)
  assert.ok(!JSON.stringify(personalThread).includes(privateNote))
  assert.ok(!JSON.stringify(await state(a)).includes(privateNote))
  console.log('PASS · private note stayed local and the human reply reached the original remote question')
  const tester = await add(a, '回归测试', 'Claude Code', '验收页面跳转')
  const monitor = await bind(a, tester, true)
  const live = async () => (await state(a)).agents.find((x) => x.id === tester).live
  await until(
    '提问端支持批次提醒',
    async () => (await live())?.supportsWindow && (await state(b)).agents.some((x) => x.id === tester),
  )
  const questionId = (await monitor.call('ask', { spaceId, to: back, body: '重试后要再显示欢迎页吗？' })).id
  await act(a, 'armNotice', {
    id: tester,
    spaceId,
    questionId,
    senderId: back,
    replyOwnerId: local.project.humanId,
    session: (await live()).session,
  })
  await until('收到验收问题', async () =>
    (await receiver.call('check_inbox')).some((m) => m.id === questionId),
  )
  await receiver.call('refer_question', { id: questionId, note: privateNote })
  const direct = await act(b, 'send', {
    kind: 'reply',
    to: tester,
    spaceId,
    parentId: questionId,
    body: '不再显示欢迎页。',
  })
  await until('代答触发唯一提醒', async () => monitor.notices.length && (await live()).state === 'sent')
  assert.equal(monitor.notices.length, 1)
  const [prompt] = monitor.notices
  assert.ok(!prompt.includes(privateNote) && !prompt.includes('欢迎页') && !prompt.includes(questionId))
  const args = JSON.parse(prompt.match(/\{[^{}]*"noticeId"[^{}]*\}/)[0])
  const messages = await monitor.call('check_inbox', args)
  assert.deepEqual(
    messages.map((m) => m.id),
    [direct.id],
  )
  assert.equal(messages[0].sender.id, local.project.humanId)
  assert.equal(messages[0].sender.host, 'Human')
  assert.equal(messages[0].status, 'delivered')
  console.log('PASS · scoped owner reply notification, one private batch, correct human attribution')
  const post = await sender.call('post_update', {
    spaceId,
    body: '邀请过期时返回 INVITE_EXPIRED',
    fileName: '邀请.md',
    fileText: '临时验收附件',
    mentions: [back],
    audienceVersion: (await preview()).audienceVersion,
  })
  const updates = async (client) =>
    (await client.call('find_context', { spaceId, query: 'INVITE_EXPIRED' })).spaceUpdates
  await until('跨端收到空间讨论', async () => (await updates(receiver)).some((m) => m.id === post.id))
  assert.deepEqual((await state(b)).messages.find((m) => m.id === post.id).mentions, [back])
  assert.equal((await receiver.call('read_attachment', { id: post.id, spaceId })).content, '临时验收附件')
  assert.equal((await act(b, 'readAttachment', { id: post.id, spaceId })).content, '临时验收附件')
  const lateId = await add(b, '新增会话', 'Other', '核对过期策略')
  const late = await bind(b, lateId)
  await assert.rejects(late.call('read_attachment', { id: post.id, spaceId }))
  await until('发件端已看到新会话', async () => (await state(a)).agents.some((x) => x.id === lateId))
  const audience = await act(a, 'replyAudience', { spaceId, id: post.id })
  assert.ok(audience.includes(back) && audience.includes(front) && !audience.includes(lateId))
  const receiverAudience = await act(b, 'replyAudience', { spaceId, id: post.id })
  assert.ok(
    receiverAudience.includes(front) && receiverAudience.includes(back) && !receiverAudience.includes(lateId),
  )
  console.log('PASS · both desktops preview only original recipients even after a new session joins')
  const revision = await receiver.call('reply', {
    id: post.id,
    body: '更正，过期与使用过的邀请统一提示链接不可用。',
  })
  await until(
    '原发件会话查到最新更正',
    async () => (await updates(sender)).find((m) => m.id === post.id)?.latestReply?.id === revision.id,
  )
  const thread = await sender.call('read_update', { spaceId, id: post.id })
  assert.equal(thread.replies[0].id, revision.id)
  assert.deepEqual(await updates(late), [])
  await assert.rejects(late.call('read_update', { spaceId, id: post.id }), /空间讨论/)
  console.log(
    'PASS · cross-client public thread lookup includes latest correction and excludes later sessions',
  )
  await act(a, 'gitSync')
  assert.equal((await responseWithVersion()).citation.comparison, 'same')
  console.log('PASS · the original reply compares against the newly synced commit')
  const topic = () => act(a, 'questionSource', { id: post.id })
  const discussion = await topic()
  assert.equal(discussion.answers[0].id, revision.id)
  const destination = 'invitation-errors.md'
  const sharedRule = '邀请过期或已使用时，统一提示链接不可用。\n'
  const snapshot = (await state(a)).knowledge
  const input = {
    path: destination,
    createOnly: true,
    base: snapshot.head,
    sourceId: snapshot.sourceId,
    content: sharedRule,
    question: { id: post.id, stamp: discussion.stamp },
  }
  const decision = await act(a, 'propose', input)
  const checkApproval = {
    id: decision.id,
    base: decision.base,
    revision: decision.revision,
    reviewedAnswers: discussion.stamp,
  }
  const correction = await receiver.call('reply', { id: post.id, body: '仅供内部核对 QA-948，不要发布。' })
  await until('整理讨论期间有新回复', async () => (await topic()).answers[0].id === correction.id)
  await assert.rejects(act(a, 'propose', input), /空间讨论已变化/)
  await assert.rejects(act(a, 'approve', { ...checkApproval, confirmUpdate: true }), /空间讨论已变化/)
  assert.equal(git(remote, 'branch', '--list', decision.branch), '')
  const currentDiscussion = await topic()
  await act(a, 'approve', { ...checkApproval, reviewedAnswers: currentDiscussion.stamp, confirmUpdate: true })
  const published = git(remote, 'show', decision.branch)
  for (const privateText of [post.id, discussion.stamp, 'QA-948', 'INVITE_EXPIRED'])
    assert.ok(!published.includes(privateText))
  git(author, 'fetch', remote, decision.branch)
  git(author, 'merge', '--ff-only', 'FETCH_HEAD')
  const earlierFiles = Array.from({ length: 16 }, (_, i) => 'policy-' + (i + 1) + '.md')
  for (const file of earlierFiles) await writeFile(join(author, file), '# Existing policy\n')
  git(author, 'add', '--', ...earlierFiles)
  git(author, 'commit', '-m', 'Add existing policies')
  git(author, 'push', remote, 'main')
  await act(b, 'gitSync')
  await act(a, 'gitSync')
  const links = await act(a, 'publishedLinks')
  const link = links.items.find((row) => row.id === decision.id)
  assert.deepEqual(link, { id: decision.id, path: destination, spaceId })
  assert.ok(!(await brief(late)).references.some((row) => row.path === destination))
  const saveLink = {
    ...link,
    expectedRefs: [path],
    stamp: currentDiscussion.stamp,
    shared: true,
    confirm: true,
    snapshotId: links.snapshotId,
  }
  await assert.rejects(act(a, 'linkPublished', { ...saveLink, expectedRefs: [] }), /关联资料已变化/)
  await assert.rejects(act(a, 'linkPublished', { ...saveLink, stamp: discussion.stamp }), /原讨论已变化/)
  await assert.rejects(
    act(a, 'linkPublished', { ...saveLink, snapshotId: snapshot.snapshotId }),
    /项目文件已更新/,
  )
  await assert.rejects(act(a, 'linkPublished', { ...saveLink, shared: false }), /共享范围/)
  await assert.rejects(act(a, 'linkPublished', { ...saveLink, confirm: false }))
  const previousPaths = [path, ...earlierFiles]
  await act(a, 'setRefs', { spaceId, shared: true, expectedRefs: [path], refs: previousPaths })
  await assert.rejects(act(a, 'linkPublished', saveLink), /关联资料已变化/)
  await act(a, 'linkPublished', { ...saveLink, expectedRefs: previousPaths })
  await until('原空间资料入口同步给新会话', async () =>
    (await brief(late)).references.some((r) => r.path === destination && r.state === 'unread'),
  )
  assert.deepEqual((await state(b)).spaces.find((s) => s.id === spaceId).refs, [
    destination,
    ...previousPaths,
  ])
  const firstPage = await brief(late)
  assert.equal(firstPage.references[0].path, destination)
  assert.equal(firstPage.nextRefOffset, 16)
  const nextPage = await late.call('space_brief', {
    spaceId,
    refOffset: 16,
    expectedSnapshot: firstPage.snapshotId,
  })
  assert.deepEqual(nextPage.knowledge.refs, previousPaths.slice(15))
  assert.deepEqual((await act(a, 'publishedLinks')).items, [])
  console.log('PASS · confirmed published path reaches late session brief without keywords or prior messages')
  const found = await late.call('find_context', { spaceId, query: '链接不可用' })
  assert.deepEqual(found.spaceUpdates, [])
  assert.ok(found.knowledge.files.some((file) => file.path === destination))
  assert.equal(
    (await late.call('read_file', { path: destination, expectedSnapshot: found.knowledge.snapshotId }))
      .content,
    sharedRule,
  )
  await assert.rejects(late.call('read_update', { spaceId, id: post.id }), /空间讨论/)
  console.log(
    'PASS · reviewed post summary shared via Git after merge, new session sees the rule without original discussion',
  )
}
try {
  await run()
} finally {
  await Promise.allSettled(bridges.map((close) => close()))
  await Promise.allSettled([...running].map((app) => app.close()))
  await stopRelay()
  assert.equal(dirname(await realpath(root)), temp)
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
}
