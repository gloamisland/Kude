import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { openGateway } from '../gateway/index.mjs'
import { Store } from '../gateway/db.mjs'
import { Notices } from '../gateway/notices.mjs'
import { createRelay } from '../relay/server.mjs'
import { attach } from '../scripts/mcp-client.mjs'
import { isolatedProfile } from './host-fixture.mjs'

async function until(check, label) {
  const deadline = Date.now() + 6500
  while (!(await check())) {
    assert.ok(Date.now() < deadline, 'Timeout: ' + label)
    await delay(20)
  }
}

// Only the host is simulated. The channel prompt must cross the actual
// bridge, and its scoped arguments are obtained from the prompt alone.
async function channel(config, profile, cleanup) {
  const { args } = JSON.parse(config).mcpServers.kude
  const bridge = spawn(process.execPath, args, {
    cwd: profile.cwd,
    env: profile.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const done = once(bridge, 'close')
  cleanup.push(async () => {
    bridge.stdin.end()
    const timeout = setTimeout(() => bridge.kill(), 2000)
    try {
      await done
    } finally {
      clearTimeout(timeout)
    }
  })
  const responses = new Map(),
    notices = []
  let seq = 0,
    failure
  bridge.stdin.on('error', (error) => {
    failure = error
  })
  createInterface({ input: bridge.stdout }).on('line', (line) => {
    const frame = JSON.parse(line)
    if (frame.method === 'notifications/claude/channel') notices.push(frame.params.content)
    else responses.set(frame.id, frame)
  })
  const send = (method, params, id) =>
    bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n')
  const rpc = async (method, params) => {
    const id = ++seq
    send(method, params, id)
    await until(() => failure || responses.has(id), method)
    assert.ifError(failure)
    const frame = responses.get(id)
    responses.delete(id)
    assert.ifError(frame.error)
    return frame.result
  }
  const { capabilities } = await rpc('initialize', {
    protocolVersion: '2025-11-25',
    clientInfo: { name: 'KudeAnswerFixture', version: '1' },
    capabilities: {},
  })
  assert.deepEqual(capabilities.experimental, { 'claude/channel': {} })
  send('notifications/initialized', {})
  const { tools } = await rpc('tools/list', {})
  assert.equal(tools.find((tool) => tool.name === 'find_context').annotations.readOnlyHint, true)
  assert.deepEqual(tools.find((tool) => tool.name === 'answer_once').inputSchema.required, ['id', 'noticeId'])
  const call = async (name, args) => {
    const result = await rpc('tools/call', { name, arguments: args })
    if (result.isError) throw Error(result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  return { call, notices }
}

async function team(t) {
  const profile = isolatedProfile(t),
    g = [],
    cleanup = []
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  t.after(async () => {
    await Promise.all(cleanup.map((fn) => fn()))
    await Promise.all(g.map((gateway) => gateway.close()))
    await relay.close()
    profile.cleanup()
  })
  for (const name of ['A', 'B']) g.push(await openGateway({ dir: join(profile.root, name), demo: false }))
  const [A, B] = g
  const { id: projectId } = await A.action('createProject', { name: '商城', owner: '甲' })
  const act = (gateway) => (op, args) => gateway.action(op, { projectId, ...args })
  const a = act(A),
    b = act(B)
  const { invite } = await a('hostProject', { url: relay.url })
  await B.action('joinProject', { url: relay.url, invite, owner: '乙' })
  await until(
    async () => (await a('state')).relay.status === 'online' && (await b('state')).relay.status === 'online',
    'both gateways',
  )
  const spaceId = (await a('state')).spaces[0].id
  const { id: front } = await a('addAgent', {
    name: '前端',
    host: 'Other',
    role: '界面',
    spaceIds: [spaceId],
  })
  const { id: back } = await b('addAgent', {
    name: '支付',
    host: 'Claude Code',
    role: '退款金额与币种',
    spaceIds: [spaceId],
  })
  const sender = await attach(A, projectId, front, cleanup)
  const { call, notices } = await channel((await b('binding', { id: back })).liveConfig, profile, cleanup)
  const live = async () => (await b('state')).agents.find((row) => row.id === back).live
  await until(
    async () =>
      (await live())?.supportsAnswer &&
      (await a('state')).agents.some((row) => row.id === back && row.online) &&
      (await b('state')).agents.some((row) => row.id === front && row.online),
    'directory ready',
  )
  const { session } = await live()
  const grant = { session, id: back, spaceId, senderId: front, answerOnce: true }
  const arm = (options) => b('armNotice', { ...grant, ...options })
  const ask = async (body = '退款单位是什么？', to = back) =>
    (await sender.call('ask', { spaceId, to, body })).id
  const notice = async (count) => {
    await until(async () => notices.length >= count && (await live()).state === 'answering', 'answer prompt')
    assert.equal(notices.length, count)
    const prompt = notices[count - 1]
    assert.match(prompt, /answer_once/)
    assert.match(prompt, /needsOwner/)
    assert.doesNotMatch(prompt, /PRIVATE/)
    for (const value of [front, back, spaceId, projectId, (await live()).incomingId])
      assert.ok(!prompt.includes(value))
    const args = JSON.parse(prompt.match(/\{[^{}]*"noticeId"[^{}]*\}/)?.[0] || '{}')
    assert.match(args.noticeId, /^[0-9a-f-]{36}$/)
    assert.deepEqual(args, { triggeredOnly: true, noticeId: args.noticeId })
    return args
  }
  const read = (args) => call('check_inbox', args)
  const answer = (args) => call('answer_once', args)
  return { a, b, spaceId, front, back, sender, arm, ask, notice, notices, read, answer, live, grant, call }
}

test('两位成员的会话按归属列出，空间发言分别保留发送人', { timeout: 25000 }, async t => {
  const { a, b, sender, spaceId, front, back } = await team(t)
  const { team: roster, agents } = await sender.call('project_context', {})
  assert.equal(roster.memberCount, 2)
  assert.equal(roster.otherMemberCount, 1)
  assert.equal(roster.sessionCount, 2)
  assert.deepEqual(agents.filter(s => s.isSelf).map(s => s.id), [front])
  for (const [act, name, sessionId] of [[a,'甲',front],[b,'乙',back]]) {
    const member = roster.members.find(m => m.name === name)
    assert.equal(member.isSessionOwner, act === a)
    assert.deepEqual(member.sessionIds, [sessionId])
    assert.equal(member.id, (await act('state')).project.humanId)
    await act('send', {spaceId, kind:'post', to:'*', body:'同一条内容'})
  }
  const expected = roster.members.map(m => m.id).sort()
  await until(async () => {
    const inbox = await sender.call('check_inbox', {})
    const posts = inbox.filter(m => m.body === '同一条内容')
    if (posts.length !== 2) return false
    assert.deepEqual(posts.map(m => m.from).sort(), expected)
    assert.deepEqual(posts.map(m => m.sender.name).sort(), ['甲','乙'].sort())
    return true
  }, 'both authors')
})

test(
  '按职责提问在发送前复查。新增同职责会话后停止，职责变化不改投也不泄露查询',
  { timeout: 30000 },
  async (t) => {
    const { a, b, spaceId, back, sender } = await team(t)
    const query = '退款 币种'
    const found = await sender.call('find_context', { spaceId, query })
    assert.deepEqual(found.selection, { status: 'unique', count: 1, id: back })
    const ask = (matchQuery, to = back) =>
      sender.call('ask', { spaceId, to, body: '单位是什么？', matchQuery })
    const { id } = await a('addAgent', { host: 'Other', name: '结算', role: '退款币种', spaceIds: [spaceId] })
    await assert.rejects(ask(query), /未发送/)
    await assert.rejects(ask('退款 不存在'), /未发送/)
    await assert.rejects(ask(''), /必要信息/)
    await a('setAgent', { id, role: '账单' })
    await assert.rejects(ask(query, id), /未发送/)
    const guarded = (recipientVersion) =>
      sender.call('ask', { spaceId, to: back, body: '单位是什么？', matchQuery: query, recipientVersion })
    assert.match(found.recipientVersion, /^[a-f0-9]{64}$/)
    await b('setAgent', { id: back, role: '仅负责退款币种验收' })
    await until(
      async () => (await a('state')).agents.some((r) => r.id === back && r.role === '仅负责退款币种验收'),
      'role synchronized',
    )
    const revised = await sender.call('find_context', { spaceId, query })
    assert.deepEqual(revised.selection, found.selection)
    assert.notEqual(revised.recipientVersion, found.recipientVersion)
    await assert.rejects(guarded(found.recipientVersion), /职责已变化/)
    assert.equal((await a('state')).messages.length, 0)
    const sent = await guarded(revised.recipientVersion)
    const received = async () => (await b('state')).messages.find((m) => m.id === sent.id)
    await until(received, 'verified recipient')
    const message = await received()
    assert.equal(message.to, back)
    assert.equal(message.body, '单位是什么？')
    assert.ok(!Object.hasOwn(message, 'matchQuery'))
    assert.ok(!JSON.stringify(message).includes(revised.recipientVersion))
  },
)

test('跨网关按职责找到协作者，单次授权只答第一条，原线程拿到一份明确答复', { timeout: 30000 }, async (t) => {
  const { a, b, spaceId, front, back, sender, arm, ask, notice, notices, read, answer, live, call } =
    await team(t)
  const found = await sender.call('find_context', { spaceId, query: '退款 币种' })
  // The project library is available even with no linked documents. An
  // empty space search must still allow discovery of the right teammate.
  assert.deepEqual(found.knowledge, {
    configured: true,
    source: 'library',
    scope: 'linkedTitles',
    files: [],
    total: 0,
    truncated: false,
    search: 'search_files',
    read: 'read_file',
  })
  assert.deepEqual(
    found.collaborators.map((row) => row.id),
    [back],
  )
  assert.deepEqual(found.collaborators[0].matchedBy.role, ['退款', '币种'])
  const to = found.collaborators[0].id
  assert.equal((await a('state')).messages.length, 0)
  const old = await ask('PRIVATE 旧问题', to)
  await until(async () => (await b('state')).messages.some((m) => m.id === old), 'old message')
  await assert.rejects(arm({ window: { minutes: 30, limit: 2, gapMinutes: 1 } }))
  await assert.rejects(arm({ senderId: (await a('state')).project.humanId }))
  await arm()
  const id = await ask('PRIVATE 退款单位是什么？', to)
  const extra = await ask('PRIVATE 第二个问题', to)
  const args = await notice(1)
  const payload = { id, noticeId: args.noticeId, body: '金额按分存储。' }
  await assert.rejects(answer(payload))
  assert.deepEqual(await read({ triggeredOnly: true }), [])
  assert.deepEqual(
    (await read(args)).map((m) => m.id),
    [id],
  )
  await assert.rejects(call('reply_if_open', { id, body: '单次授权不可改用普通回复' }), /answer_once/)
  await assert.rejects(call('reply', { id, body: '普通回复也须核对单次授权' }), /answer_once/)
  await assert.rejects(call('refer_question', { id, note: '不能绕过单次授权' }), /answer_once/)
  for (const bad of [
    { id: old },
    { id: extra },
    { noticeId: 'wrong' },
    { to: front },
    { body: 'x'.repeat(801) },
    { needsOwner: true },
  ]) {
    await assert.rejects(answer({ ...payload, ...bad }))
  }
  assert.equal((await b('state')).messages.filter((m) => m.kind === 'reply').length, 0)
  const waiting = sender.call('wait_for_reply', { id })
  const [result, got] = await Promise.all([answer(payload), waiting])
  assert.equal(result.status, 'answered')
  assert.equal(got.status, 'answered')
  assert.equal(got.response.id, result.id)
  assert.equal(got.response.parentId, id)
  assert.equal(got.response.to, front)
  assert.equal(got.response.from, back)
  assert.equal(got.response.body, payload.body)
  assert.equal((await live()).state, 'answered')
  await assert.rejects(answer(payload))
  assert.deepEqual(await read(args), [])
  assert.equal(notices.length, 1)
  for (const side of [a, b]) {
    const state = await side('state')
    assert.equal(state.messages.filter((m) => m.kind === 'reply').length, 1)
    assert.equal(
      state.openItems.some((m) => m.id === id),
      false,
    )
    assert.ok(!JSON.stringify(state).includes(payload.noticeId))
  }
})

test('原会话查收后提问方追加说明，单次答复停用且保留未读，不自动答旧问题', { timeout: 22000 }, async (t) => {
  const { a, b, arm, ask, notice, read, answer, live, call, back, spaceId, notices } = await team(t)
  await arm()
  const id = await ask('退款计价单位是什么？')
  const args = await notice(1)
  assert.deepEqual(
    (await read(args)).map((m) => m.id),
    [id],
  )
  const follow = await a('send', {
    kind: 'reply',
    spaceId,
    to: back,
    parentId: id,
    body: '补充，指新版本的退款接口。',
  })
  await until(async () => (await b('state')).messages.some((m) => m.id === follow.id), 'follow-up')
  await assert.rejects(answer({ id, noticeId: args.noticeId, body: '旧版本答案' }), /单次答复/)
  assert.equal((await live()).stopReason, 'updated')
  assert.deepEqual(await read(args), [])
  await assert.rejects(call('reply', { id: follow.id, body: '旧版本答案' }), /answer_once/)
  const pending = await read({ spaceId })
  assert.deepEqual(
    pending.map((m) => m.id),
    [id, follow.id],
  )
  assert.ok(pending.every((m) => m.status === 'delivered'))
  for (const side of [a, b])
    assert.equal((await side('state')).openItems.find((m) => m.id === id)?.answerId, undefined)
  assert.equal(notices.length, 1)
})

test('单次答复写入回执失败时整笔回滚，不外发、不标读、不重复消费', { timeout: 22000 }, async (t) => {
  const { a, b, arm, ask, notice, read, answer, live } = await team(t)
  await arm()
  const id = await ask()
  const args = await notice(1)
  assert.equal((await read(args))[0].id, id)
  const original = Store.prototype.enqueueReceipt
  t.mock.method(Store.prototype, 'enqueueReceipt', function (...values) {
    if (values[1] === id && values[5] === true) throw Error('回执写入失败')
    return original.apply(this, values)
  })
  const payload = { id, noticeId: args.noticeId, body: '不应发出' }
  await assert.rejects(answer(payload), /回执写入失败/)
  assert.equal((await live()).state, 'failed')
  await assert.rejects(answer(payload), /单次答复/)
  assert.equal((await read({}))[0].status, 'delivered')
  for (const side of [a, b])
    assert.deepEqual(
      (await side('state')).messages.map((m) => m.id),
      [id],
    )
})

test('跨网关只等原问题，负责人代答需单独授权，接手、转交和补充不重复提醒', { timeout: 26000 }, async (t) => {
  const { a, b, front, back, sender, arm, call, read, live, notices, spaceId } = await team(t)
  const human = (await a('state')).project.humanId
  const ask = async () => {
    const { id } = await call('ask', { to: front, spaceId, body: 'PRIVATE 要保留成功项吗？' })
    await until(async () => (await a('state')).openItems.some((m) => m.id === id), 'ask delivered')
    return id
  }
  const respond = (parentId) =>
    a('send', { kind: 'reply', spaceId, to: back, parentId, body: 'PRIVATE 保留成功项。' })
  const first = await ask()
  await arm({ questionId: first, answerOnce: false })
  await respond(first)
  await until(async () => (await live()).state === 'stopped', 'no owner grant')
  assert.equal(notices.length, 0)
  const id = await ask()
  const consent = { questionId: id, answerOnce: false, replyOwnerId: human }
  await assert.rejects(arm({ ...consent, replyOwnerId: (await b('state')).project.humanId }), /负责人/)
  await assert.rejects(arm({ ...consent, questionId: undefined }), /负责人/)
  await assert.rejects(arm({ ...consent, answerOnce: true }))
  await arm(consent)
  assert.equal((await live()).replyOwnerId, human)
  await sender.call('accept_question', { id })
  await sender.call('refer_question', { id, note: 'PRIVATE 本机说明' })
  await respond(first)
  assert.equal((await live()).state, 'armed')
  const answer = await respond(id)
  await respond(id)
  await until(async () => notices.length > 0 && (await live()).state === 'sent', 'owner reply')
  assert.equal(notices.length, 1)
  assert.ok(!notices[0].includes(human) && !notices[0].includes('PRIVATE'))
  const args = JSON.parse(notices[0].match(/\{[^{}]*"noticeId"[^{}]*\}/)[0])
  assert.deepEqual(await read({ triggeredOnly: true }), [])
  const batch = await read(args)
  assert.deepEqual(
    batch.map((m) => m.id),
    [answer.id],
  )
  assert.equal(batch[0].from, human)
  assert.equal(batch[0].sender.host, 'Human')
  assert.equal(batch[0].sender.id, human)
  assert.equal(batch[0].status, 'delivered')
  assert.equal(batch[0].parentId, id)
  assert.ok(!JSON.stringify(batch).includes('本机说明'))
  assert.equal((await live()).used, 1)
})

test('需人判断时只留本机待处理，不对提问者外发答案或代为标读', { timeout: 22000 }, async (t) => {
  const { a, b, arm, ask, notice, read, answer, sender, live, call, front, spaceId } = await team(t)
  await arm()
  const id = await ask('PRIVATE 是否应调整退款政策？')
  const args = await notice(1)
  await read(args)
  const request = { id, noticeId: args.noticeId, needsOwner: true }
  assert.deepEqual(await answer(request), { id, status: 'referred' })
  assert.equal((await live()).state, 'referred')
  await assert.rejects(answer(request))
  await assert.rejects(answer({ id, noticeId: args.noticeId, body: '越权' }))
  await assert.rejects(call('reply', { id, body: '不能越过转交' }), /负责人/)
  await assert.rejects(call('reply_if_open', { id, body: '不能越过转交' }), /负责人/)
  await assert.rejects(call('accept_question', { id }), /负责人/)
  const local = await b('state')
  const pending = local.openItems.find((m) => m.id === id)
  assert.equal(pending.ownerHelp, local.project.humanId)
  assert.equal(pending.answerId, undefined)
  assert.equal(pending.canAccept, true)
  const review = (await b('overview')).spaces[0]
  assert.equal(review.mine, 1)
  assert.equal(review.items[0].ownerHelp, local.project.humanId)
  assert.equal((await call('space_brief', { spaceId })).incoming.items[0].ownerHelp, local.project.humanId)
  assert.equal(local.messages.length, 1)
  await until(async () => (await sender.call('delivery_status', { id })).status === 'delivered', 'delivery')
  const other = await a('state')
  assert.equal(other.messages.length, 1)
  assert.equal(other.openItems[0].id, id)
  assert.equal(other.messages[0].ownerHelp, undefined)
  assert.deepEqual(await sender.call('check_inbox'), [])
  const body = '负责人确认后再开放多次退款。'
  await b('send', { kind: 'reply', spaceId, to: front, parentId: id, body })
  const received = await sender.call('wait_for_reply', { id })
  assert.equal(received.response.from, local.project.humanId)
  assert.equal(received.response.parentId, id)
  assert.equal(received.response.body, body)
  assert.equal((await b('overview')).spaces[0].mine, 0)
})

test('单次答复编号不可跨批、过期或在撤销后外发，成员离开后失效', { timeout: 30000 }, async (t) => {
  let now = Date.now()
  t.mock.method(Notices.prototype, 'now', () => now)
  const { a, b, back, arm, ask, notice, read, answer, live, grant } = await team(t)
  const prepare = async (count) => {
    await arm()
    const id = await ask('PRIVATE ' + count)
    const args = await notice(count)
    assert.equal((await read(args))[0].id, id)
    return { id, noticeId: args.noticeId, body: '不应发出' }
  }
  const first = await prepare(1)
  await b('stopNotice', { id: back, session: grant.session, grantId: (await live()).grantId })
  await assert.rejects(answer(first))
  const next = await prepare(2)
  await assert.rejects(answer({ ...next, noticeId: first.noticeId }))
  now += 600001
  await assert.rejects(answer(next))
  assert.equal((await live()).state, 'expired')
  const third = await prepare(3)
  await b('acceptQuestion', { id: third.id })
  await assert.rejects(answer(third))
  assert.equal((await live()).state, 'stopped')
  const last = await prepare(4)
  const { memberId } = (await b('state')).relay
  await a('revoke', { memberId })
  await until(async () => (await b('state')).relay.status === 'unauthorized', 'revocation')
  await assert.rejects(answer(last))
  assert.equal((await a('state')).messages.filter((m) => m.kind === 'reply').length, 0)
})
