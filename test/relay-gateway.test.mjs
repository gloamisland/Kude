import assert from 'node:assert/strict'
import { attach } from '../scripts/mcp-client.mjs'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { DatabaseSync } from 'node:sqlite'
import { openGateway } from '../gateway/index.mjs'
import { Router } from '../gateway/routing.mjs'
import { Store } from '../gateway/db.mjs'
import { createRelay } from '../relay/server.mjs'
import { createBox } from '../relay/box.mjs'
import {
  createProject,
  createInvite,
  listMembers,
  revokeMember,
  checkInvite,
  publishGit,
  teamLibrary,
} from '../relay/client.mjs'

async function until(fn, description) {
  const deadline = Date.now() + 9000
  while (!(await fn())) {
    if (Date.now() > deadline) assert.fail('Timeout: ' + description)
    await wait(25)
  }
}

test('未分配空间的会话不登记，退出最后一个空间后中继保留编号但清空资料', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-roster-'))
  const dbPath = join(dir, 'relay.db')
  const relay = await createRelay({ port: 0, dbPath })
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const gateway = await openGateway({ dir: join(dir, 'client') })
  t.after(async () => {
    db.close()
    await gateway.close()
    await relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id: projectId } = await gateway.action('createProject', { name: '邀请', owner: '成员' })
  const act = (op, data) => gateway.action(op, { projectId, ...data })
  const space = (await act('state')).spaces[0].id
  const { id } = await act('addAgent', { host: 'Codex', name: '接口', role: '仅本机代号', spaceIds: [space] })
  await act('setAgent', { id, spaceIds: [] })
  const lookup = db.prepare('SELECT info FROM agents WHERE project=? AND id=?')
  const registration = () => lookup.get(projectId, id)
  await act('hostProject', { url: relay.url })
  await until(
    () => db.prepare('SELECT 1 FROM agents WHERE project=? AND info IS NOT NULL').get(projectId),
    '成员登记',
  )
  assert.equal(registration(), undefined)
  await act('setAgent', { id, role: '核对邀请', spaceIds: [space] })
  await until(() => registration()?.info, '加入空间')
  assert.equal(JSON.parse(registration().info).role, '核对邀请')
  await act('setAgent', { id, spaceIds: [] })
  await until(() => registration()?.info === null, '退出所有空间')
  await act('setAgent', { id, role: '新内部代号' })
  await act('setAgent', { id, spaceIds: [space], role: '验收邀请' })
  await until(() => registration()?.info, '原身份重新参与')
  assert.equal(JSON.parse(registration().info).role, '验收邀请')
})

test('预先拦截会导致整个名册被拒的控制字符，保留原有身份和多行职责，重启后仍在线', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-labels-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  let gateway = await openGateway({ dir, demo: false })
  t.after(async () => {
    await gateway.close()
    await relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const create = (name, owner) => gateway.action('createProject', { name, owner })
  await assert.rejects(create('邀请\n验收', '小李'), /换行/)
  await assert.rejects(create('邀请验收', '小\t李'), /制表符/)
  const { id: projectId } = await create('邀请验收', '小李')
  const act = (op, data) => gateway.action(op, { projectId, ...data })
  const spaceIds = [(await act('state')).spaces[0].id]
  const role = '回归\n验收\t接口'
  const valid = { name: '联调', role, host: 'Other', spaceIds }
  await assert.rejects(act('createSpace', { name: '内部\n讨论' }), /换行/)
  await assert.rejects(act('addAgent', { ...valid, role: '验收\x1b[0m' }), /控制字符/)
  const { id } = await act('addAgent', valid)
  await act('hostProject', { url: relay.url })
  const online = async () => (await act('state')).relay.status === 'online'
  await until(online, '首次登记')
  await assert.rejects(act('setAgent', { id, name: '线上\x7f测试', spaceIds: [] }), /控制字符/)
  await assert.rejects(act('setAgent', { id, role: '验收\x1b[0m', paused: true }), /控制字符/)
  const check = async () => {
    const state = await act('state')
    assert.equal(state.relay.status, 'online')
    const a = state.agents.find((a) => a.id === id)
    assert.equal(a.name, valid.name)
    assert.equal(a.role, role)
    assert.equal(a.paused, false)
    assert.deepEqual(a.spaceIds, spaceIds)
  }
  await check()
  await gateway.close()
  gateway = await openGateway({ dir, demo: false })
  await until(online, '重启后登记')
  await check()
})

test('同一身份只在确认后切回，重启不争抢连接，原设备仍需重新验证', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-switch-'))
  const dbPath = join(dir, 'relay.db')
  let relay = await createRelay({ port: 0, dbPath })
  const open = (name) => openGateway({ dir: join(dir, name), demo: false })
  let A = await open('A'),
    B
  t.after(async () => {
    await Promise.all([A.close(), B?.close()])
    await relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id: projectId } = await A.action('createProject', { name: 'Switch', owner: 'A' })
  const state = async (g) => (await g.action('state', { projectId })).relay
  const { invite } = await A.action('hostProject', { projectId, url: relay.url })
  await until(async () => (await state(A)).status === 'online', 'initial')
  await A.close()
  cpSync(join(dir, 'A'), join(dir, 'B'), { recursive: true })
  A = await open('A')
  await until(async () => (await state(A)).status === 'online', 'restart')
  B = await open('B')
  await until(async () => (await state(A)).replaced && (await state(B)).status === 'online', 'replaced')
  await A.close()
  A = await open('A')
  await wait(650)
  assert.equal((await state(A)).replaced, true)
  assert.equal((await state(B)).status, 'online')
  await assert.rejects(A.action('history', { projectId }), /其他客户端/)
  await assert.rejects(A.action('joinProject', { url: relay.url, owner: 'A', invite }), /项目设置切回/)
  assert.equal(await checkInvite({ url: relay.url, invite }), projectId)
  await assert.rejects(A.action('reclaimConnection', { projectId }), /请先确认/)
  await A.action('reclaimConnection', { projectId, confirm: true })
  await assert.rejects(A.action('reclaimConnection', { projectId, confirm: true }), /请先确认/)
  await until(async () => (await state(A)).status === 'online' && (await state(B)).replaced, 'confirmed')
  assert.equal((await state(A)).replaced, undefined)
  assert.equal((await state(A)).memberId, (await state(B)).memberId)
  const port = Number(new URL(relay.url).port)
  await relay.close()
  await B.action('reclaimConnection', { projectId, confirm: true })
  await until(async () => !(await state(B)).reclaiming, 'failed attempt')
  assert.equal((await state(B)).replaced, true)
  assert.match((await state(B)).error, /端口|连接/)
  relay = await createRelay({ port, dbPath })
  await until(async () => (await state(A)).status === 'online', 'ordinary restart')
  await wait(1000)
  assert.equal((await state(B)).replaced, true)
  assert.equal((await state(A)).status, 'online')
})

test('gateway · duplicate and revoked enrollments preserve the invitation and local profile', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'workspace-enrollment-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const B = await openGateway({ dir: join(temp, 'B'), demo: false })
  const C = await openGateway({ dir: join(temp, 'C'), demo: false })
  t.after(async () => {
    await Promise.all([B.close(), C.close()])
    await relay.close()
    rmSync(temp, { recursive: true, force: true })
  })
  const projectId = 'refund'
  const create = (id) =>
    createProject({
      url: relay.url,
      owner: 'A',
      name: 'Project',
      projectId: id,
      spaces: [{ id: 's', name: 'Space' }],
    })
  const admin = await create(projectId)
  const reserve = await createInvite(admin)
  const joinAs = (g, invite) => g.action('joinProject', { url: relay.url, owner: 'B', invite })
  const outcomes = await Promise.allSettled([joinAs(B, admin.invite), joinAs(B, reserve)])
  assert.equal(outcomes[0].status, 'fulfilled')
  assert.equal(outcomes[1].status, 'rejected')
  const state = () => B.action('state', { projectId })
  await until(async () => (await state()).relay.status === 'online', 'directory')
  const memberId = (await state()).relay.memberId
  const oldHuman = (await state()).project.humanId
  await assert.rejects(joinAs(B, reserve), /本机已有此项目/)
  assert.equal((await listMembers(admin)).length, 2)
  assert.equal(await checkInvite({ url: relay.url, invite: reserve }), projectId)
  assert.equal((await state()).relay.memberId, memberId)
  const other = await create('second')
  assert.equal((await joinAs(B, other.invite)).id, 'second')
  await revokeMember(admin, memberId)
  await until(async () => (await state()).relay.status === 'unauthorized', 'revoked')
  assert.equal((await state()).relay.replaced, undefined)
  await assert.rejects(B.action('reclaimConnection', { projectId, confirm: true }), /请先确认/)
  await assert.rejects(joinAs(B, reserve), /失效记录/)
  assert.equal((await state()).relay.status, 'unauthorized')
  assert.equal((await state()).project.humanId, oldHuman)
  assert.equal((await listMembers(admin)).length, 1)
  await joinAs(C, reserve)
  const fresh = await C.action('state', { projectId })
  assert.notEqual(fresh.relay.memberId, memberId)
  assert.notEqual(fresh.project.humanId, oldHuman)
  assert.equal((await listMembers(admin)).length, 2)
})

test('gateway · older relay supports first enrollment, no local roster or second redemption', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-old-relay-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const team = await createProject({ url: relay.url, owner: 'A', name: 'Old team', projectId: 'original' })
  const reserve = await createInvite(team)
  const gateway = await openGateway({ dir, demo: false })
  t.after(async () => {
    await gateway.close()
    await relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await gateway.action('createProject', { name: 'private', owner: 'private-owner' })
  const realFetch = globalThis.fetch
  const checks = []
  const redemptions = []
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url === relay.url + '/v1/invites/check') {
      checks.push(JSON.parse(opts.body))
      // v0.8.0 authenticates unknown POST endpoints before reporting 404.
      return Response.json({ error: 'unauthorized' }, { status: 401 })
    }
    if (url === relay.url + '/v1/join') redemptions.push(JSON.parse(opts.body))
    return realFetch(url, opts)
  })
  const joinAs = (invite) => gateway.action('joinProject', { url: relay.url, invite, owner: 'B' })
  assert.equal((await joinAs(team.invite)).id, team.projectId)
  await assert.rejects(joinAs(reserve), /升级中继/)
  assert.deepEqual(checks, [{ invite: team.invite }, { invite: reserve }])
  assert.deepEqual(redemptions, [{ invite: team.invite, owner: 'B' }])
  assert.equal((await listMembers(team)).length, 2)
})

test('gateway · legacy path overwrite needs explicit consent and conditional saves never downgrade', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-old-paths-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const g = await openGateway({ dir, demo: false })
  t.after(async () => {
    await g.close()
    await relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let legacy = true
  const send = WebSocket.prototype.send
  t.mock.method(WebSocket.prototype, 'send', function (data, ...args) {
    // Strip only the new directory capability to match a v0.8.0 relay.
    if (legacy && typeof data === 'string' && data.includes('"supportsExpectedRefs"')) {
      const frame = JSON.parse(data)
      for (const space of frame.spaces) delete space.supportsExpectedRefs
      data = JSON.stringify(frame)
    }
    return send.call(this, data, ...args)
  })
  const realFetch = globalThis.fetch
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url.startsWith(relay.url + '/v1/refs')) {
      requests.push({ path: new URL(url).pathname, body: JSON.parse(opts.body) })
      if (url.endsWith('/compare')) return Response.json({ error: 'not_found' }, { status: 404 })
    }
    return realFetch(url, opts)
  })
  const { id: projectId } = await g.action('createProject', { name: 'Shared paths', owner: 'A' })
  await g.action('hostProject', { projectId, url: relay.url })
  const state = () => g.action('state', { projectId })
  await until(async () => (await state()).relay.status === 'online', 'legacy directory')
  const space = (await state()).spaces[0]
  assert.equal(space.supportsExpectedRefs, false)
  const draft = { projectId, spaceId: space.id, shared: true, expectedRefs: [], refs: ['one.md'] }
  await assert.rejects(g.action('setRefs', draft), /无法检查并发修改/)
  assert.deepEqual(requests, [])
  legacy = false
  await g.action('setRefs', { ...draft, allowLegacy: true })
  assert.deepEqual(requests, [{ path: '/v1/refs', body: { spaceId: space.id, refs: ['one.md'] } }])
  await until(async () => (await state()).spaces[0].supportsExpectedRefs, 'upgraded directory')
  await assert.rejects(
    g.action('setRefs', { ...draft, expectedRefs: ['one.md'], refs: ['two.md'], allowLegacy: true }),
    { code: 'not_found' },
  )
  assert.deepEqual(
    requests.map((r) => r.path),
    ['/v1/refs', '/v1/refs/compare'],
  )
  assert.deepEqual((await state()).spaces[0].refs, ['one.md'])
})

test('gateway · remote pause hides a collaborator while preserving gateway delivery and receipts', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'workspace-pause-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const A = await openGateway({ dir: join(temp, 'A'), demo: false })
  const B = await openGateway({ dir: join(temp, 'B'), demo: false })
  const cleanup = []
  t.after(async () => {
    await Promise.all(cleanup.map((close) => close()))
    await Promise.all([A.close(), B.close()])
    await relay.close()
    rmSync(temp, { recursive: true, force: true })
  })
  const { id: projectId } = await A.action('createProject', { name: '退款', owner: 'A' })
  const { invite } = await A.action('hostProject', { projectId, url: relay.url })
  await B.action('joinProject', { url: relay.url, invite, owner: 'B' })
  const spaceId = (await A.action('state')).spaces[0].id
  const add = (g, name) => g.action('addAgent', { projectId, name, host: 'Other', spaceIds: [spaceId] })
  const { id: alice } = await add(A, '前端')
  const { id: bob } = await add(B, '支付后端')
  const a = await attach(A, projectId, alice, cleanup)
  const b = await attach(B, projectId, bob, cleanup)
  const peer = async () => (await A.action('state')).agents.find((person) => person.id === bob)
  const candidates = async () =>
    (await a.call('find_context', { spaceId, query: '支付' })).collaborators.map((c) => c.id)
  await until(async () => (await peer())?.online, 'peer online')
  assert.deepEqual(await candidates(), [bob])
  await B.action('setAgent', { projectId, id: bob, paused: true })
  await until(async () => (await peer())?.paused, 'peer paused')
  assert.equal((await peer()).online, false)
  assert.equal((await peer()).gatewayOnline, true)
  assert.deepEqual(await candidates(), [])
  assert.ok(!(await a.call('space_brief', { spaceId })).collaborators.some((c) => c.id === bob))
  const { id } = await a.call('ask', { spaceId, to: bob, body: '暂停时给网关留言' })
  await until(
    async () => (await a.call('delivery_status', { id })).status === 'delivered',
    'receipt during pause',
  )
  await assert.rejects(b.call('check_inbox'), /暂停/)
  assert.equal((await a.call('space_brief', { spaceId })).awaitingReply.items[0].id, id)
  await assert.rejects(b.call('ask', { spaceId, to: alice, body: 'blocked' }), /暂停/)
  await B.action('setAgent', { projectId, id: bob, paused: false })
  await until(async () => (await peer())?.online, 'peer resumed')
  assert.deepEqual(await candidates(), [bob])
  assert.deepEqual(
    (await b.call('check_inbox')).map((m) => m.id),
    [id],
  )
  await b.call('reply', { id, body: '恢复后回复' })
  await until(async () => (await a.call('delivery_status', { id })).status === 'read', 'reply after resume')
})

test(
  'two gateway profiles and two MCP bridges · shared spaces, cross-device Q&A, offline resend, ACL removal',
  { timeout: 45000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'workspace-profiles-'))
    const relay = await createRelay({ port: 0, dbPath: ':memory:' })
    const open = (id) => openGateway({ dir: join(temp, id), demo: false })
    let A = await open('A'),
      B = await open('B')
    const cleanup = []
    t.after(async () => {
      await Promise.all(cleanup.map((close) => close()))
      await Promise.all([A.close(), B.close()])
      await relay.close()
      rmSync(temp, { recursive: true, force: true })
    })
    const { id: projectId } = await A.action('createProject', { name: '支付中心', owner: '小林' })
    const state = (g) => g.action('state', { projectId })
    const localId = (await state(A)).spaces[0].id
    const localList = { projectId, spaceId: localId, expectedRefs: [], shared: false }
    await A.action('setRefs', { ...localList, refs: ['local-only.md'] })
    await assert.rejects(A.action('setRefs', { ...localList, refs: ['outdated.md'] }), /关联资料已变化/)
    await assert.rejects(
      A.action('setRefs', { projectId, spaceId: localId, refs: [], sourceId: 'stale', head: 'old' }),
      /仓库版本已变化/,
    )
    const { invite } = await A.action('hostProject', { projectId, url: relay.url })
    const joined = await B.action('joinProject', { url: relay.url, invite, owner: '陈工' })
    assert.equal(joined.id, projectId)
    await until(
      async () => (await state(A)).relay.status === 'online' && (await state(B)).relay.status === 'online',
      'shared directory',
    )
    assert.deepEqual((await state(A)).spaces[0].refs, ['local-only.md'])
    assert.deepEqual((await state(B)).spaces[0].refs, [])
    assert.equal((await state(A)).spaces[0].supportsExpectedRefs, true)
    await assert.rejects(A.action('setRefs', { ...localList, refs: ['private.md'] }), /共享范围已变化/)
    const teamList = { ...localList, shared: true }
    await A.action('setRefs', { ...teamList, refs: ['public.md'] })
    await until(async () => (await state(B)).spaces[0].refs[0] === 'public.md', 'explicit refs publishing')
    await assert.rejects(A.action('setRefs', { ...teamList, refs: ['outdated.md'] }), /关联资料已变化/)
    assert.deepEqual((await state(A)).spaces[0].refs, ['public.md'])
    await assert.rejects(B.action('setRefs', { projectId, spaceId: localId, refs: ['no.md'] }))
    await assert.rejects(A.action('shareGit', { projectId }))
    await assert.rejects(A.action('shareGit', { projectId, clear: true }), /已改用资料库/)
    const { id: spaceId } = await A.action('createSpace', { projectId, name: '退款', description: '前后端' })
    await until(
      async () => (await state(B)).spaces.some((s) => s.id === spaceId && s.description === '前后端'),
      'new space replicated',
    )
    const alice = await A.action('addAgent', { projectId, name: '前端', host: 'Codex', spaceIds: [spaceId] })
    const bob = await B.action('addAgent', {
      projectId,
      name: '后端',
      host: 'Claude Code',
      spaceIds: [spaceId],
    })
    const getBob = async () => (await state(A)).agents.find((a) => a.id === bob.id)
    await until(async () => (await getBob())?.gatewayOnline, 'offline Agent discoverable')
    assert.equal((await getBob()).online, false)
    assert.equal((await getBob()).host, 'Other')
    assert.equal((await state(B)).agents.find((a) => a.id === bob.id).host, 'Claude Code')
    const ac = await attach(A, projectId, alice.id, cleanup)
    const ask = await ac.call('ask', { spaceId, to: bob.id, body: '退款金额单位？' })
    const stage = async (id) => (await state(A)).messages.find((m) => m.id === id)?.status
    await until(async () => (await stage(ask.id)) === 'delivered', 'received while host closed')
    assert.equal((await getBob()).online, false)
    const bc = await attach(B, projectId, bob.id, cleanup)
    assert.deepEqual(
      (await bc.call('check_inbox')).map((m) => m.id),
      [ask.id],
    )
    const status = () => ac.call('delivery_status', { id: ask.id })
    assert.equal((await status()).acceptedBy, undefined)
    const accepted = await bc.call('accept_question', { id: ask.id })
    assert.equal(accepted.acceptedBy, bob.id)
    await until(async () => (await status()).acceptedBy === bob.id, 'explicit acceptance over relay')
    assert.equal((await status()).status, 'delivered')
    assert.equal((await status()).answerId, undefined)
    assert.equal((await state(A)).openItems[0].acceptedBy, bob.id)
    assert.equal((await state(A)).openItems[0].canAccept, false)
    await assert.rejects(A.action('acceptQuestion', { projectId, id: ask.id }), /原收件人/)
    assert.deepEqual(await ac.call('check_inbox'), [])
    assert.equal((await bc.call('check_inbox'))[0].acceptedAt, accepted.acceptedAt)
    const response = await bc.call('reply_if_open', { id: ask.id, body: '整数分' })
    await assert.rejects(bc.call('reply_if_open', { id: ask.id, body: '重复答复' }), /已有答复/)
    await until(async () => (await stage(ask.id)) === 'read', 'agent receipt')
    await until(async () => (await status()).answerId === response.id, 'author receives the actual reply')
    assert.equal((await status()).answeredBy, bob.id)
    assert.equal((await state(A)).answeredItems[0].acceptedBy, bob.id)
    const replies = await ac.call('check_inbox')
    assert.equal(replies.length, 1)
    assert.equal(replies[0].id, response.id)
    assert.equal(replies[0].parentId, ask.id)
    assert.equal(replies[0].body, '整数分')
    await ac.call('acknowledge', { id: response.id })
    const delegated = await B.action('send', {
      projectId,
      spaceId,
      to: alice.id,
      kind: 'reply',
      parentId: ask.id,
      body: '负责人确认按分计。',
    })
    await until(
      async () => (await ac.call('check_inbox')).some((m) => m.id === delegated.id),
      'human on behalf of B',
    )
    const next = await ac.call('reply', { id: delegated.id, body: '谢谢，我会按此处理。' })
    await until(
      async () => (await bc.call('check_inbox')).some((m) => m.id === next.id),
      'return to original endpoint',
    )
    await bc.call('acknowledge', { id: next.id })
    const otherSpace = (await state(A)).spaces.find((s) => s.id !== spaceId)
    await assert.rejects(ac.call('post_update', { spaceId: otherSpace.id, body: 'outside assigned space' }))
    const post = await ac.call('post_update', { spaceId, body: '已确认，单位为整数分。' })
    await until(async () => (await stage(post.id)) === 'delivered', 'all target devices acknowledged')
    assert.equal((await state(B)).messages.filter((m) => m.id === post.id).length, 1)
    assert.deepEqual(
      (await bc.call('check_inbox')).map((m) => m.id),
      [post.id],
    )
    await bc.call('acknowledge', { id: post.id })
    await bc.close()
    await B.close()
    await until(async () => (await getBob())?.gatewayOnline === false, 'recipient device offline')
    const queued = await A.action('send', {
      projectId,
      kind: 'ask',
      spaceId,
      to: bob.id,
      body: '可以二次退款吗？',
    })
    assert.equal(await stage(queued.id), 'queued')
    const stopped = await A.action('send', {
      projectId,
      kind: 'ask',
      spaceId,
      to: bob.id,
      body: '取消这次投递',
    })
    const pending = await A.action('deliveryDetails', { projectId, id: stopped.id })
    assert.equal(pending.summary.queued, 1)
    assert.equal(pending.recipients[0].canCancel, true)
    assert.equal(pending.recipients[0].target, bob.id)
    await assert.rejects(A.action('retryDelivery', { projectId, id: stopped.id, target: bob.id }))
    const cancelled = await A.action('cancelDelivery', { projectId, id: stopped.id, target: bob.id })
    assert.equal(cancelled.summary.cancelled, 1)
    await ac.close()
    await A.close()
    A = await open('A')
    assert.equal(await stage(queued.id), 'queued')
    B = await open('B')
    await until(async () => (await stage(queued.id)) === 'delivered', 'persistent sender queue replayed')
    assert.equal(await stage(stopped.id), 'cancelled')
    // An owner can explicitly accept without waking the recipient. Persist
    // the marker and its pending receipt through both devices restarting.
    await A.close()
    await until(
      async () => (await state(B)).agents.find((a) => a.id === alice.id)?.gatewayOnline === false,
      'sender offline',
    )
    const owner = (await state(B)).project.humanId
    assert.equal((await B.action('acceptQuestion', { projectId, id: queued.id })).acceptedBy, owner)
    await B.close()
    B = await open('B')
    assert.equal((await state(B)).openItems.find((m) => m.id === queued.id).acceptedBy, owner)
    A = await open('A')
    const checkOwner = () => A.action('deliveryDetails', { projectId, id: queued.id })
    await until(async () => (await checkOwner()).acceptedBy === owner, 'offline human acceptance replayed')
    assert.equal((await checkOwner()).status, 'delivered')
    assert.equal((await getBob()).online, false)
    const restarted = await attach(B, projectId, bob.id, cleanup)
    assert.deepEqual(
      (await restarted.call('check_inbox')).map((m) => m.id),
      [queued.id],
    )
    const memberId = (await getBob()).memberId
    await A.action('revoke', { projectId, memberId })
    await until(async () => (await state(B)).relay.status === 'unauthorized' && !(await getBob()), 'revoked')
    await assert.rejects(restarted.call('check_inbox'))
    await assert.rejects(restarted.call('accept_question', { id: queued.id }))
    for (const op of [
      'overview',
      'history',
      'thread',
      'searchMessages',
      'exchanges',
      'questionSource',
      'discoverReconnect',
      'linkAgents',
      'reconnectSessions',
      'deliveryDetails',
      'replyAudience',
      'acceptQuestion',
      'gitReferences',
    ]) {
      await assert.rejects(B.action(op, { projectId, id: queued.id, spaceId, query: '退款' }), /撤销/)
    }
    const closed = await state(B)
    for (const key of ['messages', 'openItems', 'answeredItems']) assert.deepEqual(closed[key], [])
    assert.ok(closed.spaces.every((s) => s.unread === 0 && s.messageCount === 0))
    assert.equal(closed.agents.find((a) => a.id === bob.id).pending, 0)
    await assert.rejects(A.action('send', { projectId, spaceId, to: bob.id, kind: 'ask', body: 'blocked' }))
    // Losing the network or restarting the desktop must not re-enable a
    // credential whose revocation this device already received.
    await restarted.close()
    await B.close()
    await relay.close()
    B = await open('B')
    assert.equal((await state(B)).relay.status, 'unauthorized')
    assert.deepEqual((await state(B)).messages, [])
    await assert.rejects(B.action('acceptQuestion', { projectId, id: queued.id }), /撤销/)
    await assert.rejects(B.action('binding', { projectId, id: bob.id }), /撤销/)
    await assert.rejects(
      B.action('send', { projectId, spaceId, to: bob.id, kind: 'ask', body: 'blocked' }),
      /撤销/,
    )
  },
)

test(
  'gateways · restricted Spaces protect metadata while approved project documents remain discoverable',
  { timeout: 30000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'workspace-resources-'))
    const relay = await createRelay({ port: 0, dbPath: ':memory:' })
    const open = (id) => openGateway({ dir: join(temp, id), demo: false })
    const B = await open('B'),
      C = await open('C'),
      D = await open('D')
    t.after(async () => {
      await Promise.all([B.close(), C.close(), D.close()])
      await relay.close()
      rmSync(temp, { recursive: true, force: true })
    })
    const projectId = 'knowledge-sharing'
    const admin = await createProject({
      url: relay.url,
      owner: 'A',
      name: 'Project',
      projectId,
      spaces: [{ id: 'all', name: 'General' }],
    })
    const joinAs = (g, owner, invite) => g.action('joinProject', { url: relay.url, owner, invite })
    const state = (g) => g.action('state', { projectId })
    await joinAs(B, 'B', admin.invite)
    await joinAs(C, 'C', await createInvite(admin))
    await until(
      async () => (await state(B)).relay.members.length === 3 && (await state(C)).relay.status === 'online',
      'available members',
    )
    const bId = (await state(B)).relay.memberId
    const { id: restricted } = await B.action('createSpace', {
      projectId,
      name: 'Restricted',
      memberIds: [admin.memberId],
    })
    const getRestricted = async (g) => (await state(g)).spaces.find((s) => s.id === restricted)
    await until(async () => (await getRestricted(B))?.canEditRefs, 'creator permission')
    assert.deepEqual(new Set((await getRestricted(B)).memberIds), new Set([bId, admin.memberId]))
    const refs = ['文档/退款.md']
    await B.action('setRefs', { projectId, spaceId: restricted, refs })
    await assert.rejects(B.action('setRefs', { projectId, spaceId: restricted, refs: ['../local'] }))
    await assert.rejects(B.action('shareGit', { projectId, clear: true }))
    const { id: agentId } = await B.action('addAgent', {
      projectId,
      host: 'Codex',
      name: '私有',
      spaceIds: [restricted],
    })
    const source = { remote: 'https://git.example.invalid/org/public.git', branch: 'main' }
    await assert.rejects(publishGit(admin, source), { code: 'not_found' })
    const published = await teamLibrary(admin, {
      op: 'save',
      path: '说明/导出.md',
      base: 0,
      content: '导出保留原分辨率',
    })
    assert.equal(published.version, 1)
    await joinAs(D, 'D', await createInvite(admin))
    await until(async () => (await state(D)).relay.status === 'online', 'new joiner')
    for (const g of [B, C, D]) {
      const s = await state(g)
      assert.equal(s.relay.git, null)
      const doc = await g.action('library', { projectId, op: 'read', path: '说明/导出.md' })
      assert.equal(doc.content, '导出保留原分辨率')
      assert.equal(s.knowledge.configured, false)
      if (g === B) {
        assert.deepEqual((await getRestricted(g)).refs, refs)
      } else {
        assert.equal(await getRestricted(g), undefined)
        assert.ok(!s.agents.some((a) => a.id === agentId))
        await assert.rejects(g.action('setRefs', { projectId, spaceId: restricted, refs: [] }))
        await assert.rejects(
          g.action('send', { projectId, spaceId: restricted, kind: 'ask', to: agentId, body: 'blocked' }),
        )
      }
    }
    const cleanup = []
    const reader = await attach(B, projectId, agentId, cleanup)
    try {
      for (const [name, args] of [
        ['project_context', {}],
        ['space_brief', { spaceId: restricted }],
        ['find_context', { spaceId: restricted, query: '退款' }],
      ]) {
        const info = await reader.call(name, args)
        assert.ok(!JSON.stringify(info).includes(source.remote))
      }
      const [doc] = await reader.call('search_files', { query: '导出保留原分辨率' })
      assert.equal(doc.path, '说明/导出.md')
      assert.equal(
        (await reader.call('read_file', { path: doc.path, expectedSnapshot: doc.snapshotId })).content,
        '导出保留原分辨率',
      )
      await teamLibrary(admin, { op: 'save', path: doc.path, base: 1, content: '导出优先保留原图' })
      await assert.rejects(reader.call('read_file', { path: doc.path, expectedSnapshot: doc.snapshotId }))
      await assert.rejects(
        B.action('gitConfigure', { projectId, expectedRecommendation: source, remote: 'invalid' }),
        /已改用资料库/,
      )
    } finally {
      await Promise.all(cleanup.map((fn) => fn()))
    }
    assert.equal((await state(D)).relay.git, null)
  },
)

async function teamPair(t) {
  const temp = mkdtempSync(join(tmpdir(), 'workspace-pair-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const open = (name) => openGateway({ dir: join(temp, name), demo: false })
  const gateways = { A: await open('A'), B: await open('B') }
  t.after(async () => {
    await Promise.all(Object.values(gateways).map((g) => g.close()))
    await relay.close()
    rmSync(temp, { recursive: true, force: true })
  })
  const { id: projectId } = await gateways.A.action('createProject', { name: '开发者平台', owner: '甲' })
  const { invite } = await gateways.A.action('hostProject', { projectId, url: relay.url })
  await gateways.B.action('joinProject', { url: relay.url, owner: '乙', invite })
  const act =
    (key) =>
    (op, args = {}) =>
      gateways[key].action(op, { projectId, ...args })
  const a = act('A')
  const b = act('B')
  const alice = (await a('state')).project.humanId
  const bob = (await b('state')).project.humanId
  const spaceId = (await a('state')).spaces[0].id
  const online = async (action, id) => (await action('state')).agents.find((r) => r.id === id)?.gatewayOnline
  const stop = async (key) => {
    await gateways[key].close()
    await until(
      async () => (key === 'A' ? await online(b, alice) : await online(a, bob)) === false,
      'peer offline',
    )
  }
  const start = async (key) => {
    gateways[key] = await open(key)
  }
  await until(async () => (await online(b, alice)) && (await online(a, bob)), 'both gateways ready')
  // Only the destination's disposable key can inspect messages for fault injection.
  function receiver(name) {
    const db = new DatabaseSync(join(temp, name, 'workspace.sqlite'), { readOnly: true })
    try {
      const { secret, device } = db.prepare('SELECT secret,device FROM relay_box_keys').get()
      const { peer, public_key } = db.prepare('SELECT peer,public_key FROM relay_box_pins').get()
      const ch = createBox({ projectId, memberId: device }, Buffer.from(JSON.parse(secret), 'base64url'))
      ch.update([
        { id: device, boxKey: ch.key },
        { id: peer, boxKey: public_key, gatewayOnline: true },
      ])
      return (data) => ch.open({ ...data, projectId, memberId: peer })
    } finally {
      db.close()
    }
  }
  return { a, b, alice, bob, spaceId, start, stop, receiver }
}

test('gateways · 离线期间成员代答后移除原会话，重连仍可核实回复归属并回传回执', async (t) => {
  const { a, b, alice, bob, spaceId, start, stop } = await teamPair(t)
  const create = () => b('addAgent', { name: '密钥服务', host: 'Codex', spaceIds: [spaceId] })
  const target = await create()
  await until(async () => (await a('state')).agents.some((x) => x.id === target.id), 'recipient listed')
  const q = await a('send', { spaceId, kind: 'ask', to: target.id, body: '创建后旧密钥仍有效吗？' })
  const status = () => a('deliveryDetails', { id: q.id })
  await until(async () => (await status()).status === 'delivered', 'original received')
  await stop('A')
  const answer = await b('send', {
    spaceId,
    kind: 'reply',
    to: alice,
    parentId: q.id,
    body: '已确认，仍有效。',
  })
  await b('removeAgent', { id: target.id, confirmName: '密钥服务' })
  const replacement = await create()
  await start('A')
  await until(async () => (await a('state')).agents.some((x) => x.id === replacement.id), 'roster refreshed')
  await until(async () => (await status()).answerId === answer.id, 'owner answer after removing agent')
  assert.equal((await status()).answeredBy, bob)
  const rows = (await a('state')).messages.filter((m) => m.parentId === q.id)
  assert.deepEqual(
    rows.map(({ from, to }) => [from, to]),
    [[bob, alice]],
  )
  await until(async () => (await b('deliveryDetails', { id: answer.id })).status === 'delivered', 'confirmed')
})

test('gateways · 换网前丢失原问题，恢复后应先重投原消息再发补充', async (t) => {
  const { a, bob, spaceId, start, stop, receiver } = await teamPair(t)
  const decode = receiver('B')
  const sent = []
  const write = WebSocket.prototype.send
  t.mock.method(WebSocket.prototype, 'send', function (payload, ...args) {
    if (typeof payload === 'string') {
      const frame = JSON.parse(payload)
      if (frame.op === 'route' && frame.data?.type === 'message' && !frame.data.memberId) {
        assert.equal(frame.data.message, undefined)
        sent.push(decode(frame.data).message.id)
        if (sent.length === 1) return
      }
    }
    return write.call(this, payload, ...args)
  })
  const root = await a('send', { spaceId, kind: 'ask', to: bob, body: '创建后旧密钥仍有效吗？' })
  assert.deepEqual(sent, [root.id])
  await stop('B')
  const follow = await a('send', {
    spaceId,
    kind: 'reply',
    to: bob,
    parentId: root.id,
    body: '请核实切换前的行为。',
  })
  await start('B')
  await until(() => sent.length >= 3, 'first two frames after reconnect')
  assert.deepEqual(sent.slice(1, 3), [root.id, follow.id])
  const check = () => a('deliveryDetails', { id: follow.id })
  await until(async () => (await check()).status === 'delivered', 'follow-up delivered')
  assert.equal((await check()).recipients[0].attempts, 1)
})

test('gateways · 首答丢包后断线，重连不能让旧答复覆盖离线时的更正', async (t) => {
  const { a, b, alice, bob, spaceId, start, stop, receiver } = await teamPair(t)
  const decode = receiver('A')
  const ask = await a('send', { spaceId, kind: 'ask', to: bob, body: '重试返回什么状态？' })
  const status = () => a('deliveryDetails', { id: ask.id })
  await until(async () => (await status()).status === 'delivered', 'question delivered')
  const answer = (body) => b('send', { spaceId, kind: 'reply', to: alice, parentId: ask.id, body })
  const attempts = []
  const write = WebSocket.prototype.send
  t.mock.method(WebSocket.prototype, 'send', function (payload, ...args) {
    if (typeof payload === 'string') {
      const { data } = JSON.parse(payload)
      if (
        data?.type === 'message' &&
        data.from === bob &&
        !data.memberId &&
        decode(data)?.message?.parentId === ask.id
      ) {
        attempts.push(decode(data).message.id)
        if (attempts.length === 1) return
      }
    }
    return write.call(this, payload, ...args)
  })
  const initial = await answer('201')
  assert.deepEqual(attempts, [initial.id])
  await stop('A')
  const correction = await answer('更正，重试返回 200。')
  await start('A')
  await until(async () => (await status()).latestAnswerId, 'both answers received')
  assert.deepEqual(attempts, [initial.id, initial.id, correction.id])
  const result = await status()
  assert.equal(result.answerId, initial.id)
  assert.equal(result.latestAnswerId, correction.id)
  const history = (await a('state')).messages.filter((m) => m.parentId === ask.id)
  assert.deepEqual(
    history.map((m) => m.id),
    [initial.id, correction.id],
  )
})

test('gateways · 离线补充依赖原消息，按收件人停投不影响其他成员的补投与回执', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'workspace-followup-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const open = (name) => openGateway({ dir: join(temp, name), demo: false })
  let A = await open('A')
  let B = await open('B')
  t.after(async () => {
    await Promise.all([A.close(), B.close()])
    await relay.close()
    rmSync(temp, { recursive: true, force: true })
  })
  const { id: projectId } = await A.action('createProject', { name: '开发者平台', owner: 'A' })
  const { invite } = await A.action('hostProject', { projectId, url: relay.url })
  await B.action('joinProject', { url: relay.url, owner: 'B', invite })
  const state = (g) => g.action('state', { projectId })
  const spaceId = (await state(A)).spaces[0].id
  const member = (await state(B)).project.humanId
  const { id: to } = await B.action('addAgent', {
    projectId,
    name: '密钥服务',
    host: 'Codex',
    spaceIds: [spaceId],
  })
  const peer = async () => (await state(A)).agents.find((a) => a.id === to)
  await until(async () => (await peer())?.gatewayOnline, 'recipient online')
  await B.close()
  await until(async () => (await peer())?.gatewayOnline === false, 'recipient offline')
  const send = (body, parentId, address = to) =>
    A.action('send', {
      projectId,
      spaceId,
      to: address,
      body,
      parentId,
      kind: parentId ? 'reply' : address === '*' ? 'post' : 'ask',
    })
  const cancel = (id, target = to) => A.action('cancelDelivery', { projectId, id, target })
  const details = (id) => A.action('deliveryDetails', { projectId, id })
  const { id } = await send('创建新密钥后，旧密钥还有效吗？')
  const first = await send('请看接口文档。', id)
  const second = await send('只需核对确认切换前的行为。', id)
  await A.close()
  A = await open('A')
  await until(async () => (await state(A)).relay.status === 'online', 'sender restarted')
  await assert.rejects(cancel(id), /先停止.*补充/)
  const row = (await details(id)).recipients[0]
  assert.equal(row.canCancel, false)
  assert.deepEqual(row.followUp, { id: first.id, count: 2 })
  await cancel(first.id)
  assert.deepEqual((await details(id)).recipients[0].followUp, { id: second.id, count: 1 })
  await cancel(second.id)
  await cancel(id)
  await assert.rejects(send('停投后不能继续追加', id), /原消息已停止/)

  const post = await send('接口说明', null, '*')
  const update = await send('同步验收规则', post.id, '*')
  await cancel(update.id)
  await cancel(post.id)
  await assert.rejects(cancel(post.id, member), /先停止.*补充/)
  const fresh = await send('请核实下一项需求')
  B = await open('B')
  await until(async () => (await details(fresh.id)).status === 'delivered', 'unrelated work delivered')
  await until(async () => (await details(update.id)).summary.delivered === 1, 'member receives the follow-up')
  // Independent work can arrive while the original post is being confirmed.
  const inbox = (await state(B)).messages.map((m) => m.id)
  assert.equal(inbox.length, 3)
  assert.deepEqual(new Set(inbox), new Set([post.id, update.id, fresh.id]))
  assert.ok(inbox.indexOf(post.id) < inbox.indexOf(update.id))
  assert.equal((await details(update.id)).summary.cancelled, 1)
  assert.equal((await details(id)).status, 'cancelled')

  const author = (await state(A)).project.humanId
  const question = await send('确认最终约定', null, member)
  await until(async () => (await details(question.id)).status === 'delivered', 'question delivered')
  await A.close()
  const answer = (body) =>
    B.action('send', { projectId, spaceId, to: author, kind: 'reply', parentId: question.id, body })
  const source = (page) => B.action('questionSource', { projectId, id: question.id, page })
  const initial = await answer('首答')
  const withdrawn = await answer('未核对的中间说明')
  const latest = await answer('最新补充')
  const prior = await source(0)
  assert.deepEqual(
    prior.answers.map((a) => a.id),
    [latest.id, withdrawn.id, initial.id],
  )
  await B.action('cancelDelivery', { projectId, id: withdrawn.id, target: author })
  const current = await source(0)
  assert.notEqual(current.stamp, prior.stamp)
  assert.equal(current.stamp, JSON.stringify([initial.id, latest.id]))
  assert.deepEqual(
    current.answers.map((a) => a.id),
    [latest.id, initial.id],
  )
  await assert.rejects(B.action('propose', { projectId, question: prior, createOnly: true }), /已改用资料库/)
  assert.equal((await source(0)).stamp, current.stamp)
  await assert.rejects(source(-1), /页码/)
  A = await open('A')
})

test('gateways · rejected space creation cannot poison a project, even after a restart', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'workspace-create-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const open = () => openGateway({ dir: temp, demo: false })
  let member = await open()
  t.after(async () => {
    await member.close()
    await relay.close()
    rmSync(temp, { recursive: true, force: true })
  })
  const projectId = 'at-capacity'
  const owner = await createProject({
    url: relay.url,
    name: 'Capacity',
    owner: 'A',
    projectId,
    spaces: Array.from({ length: 95 }, (_, i) => ({ id: 's' + i, name: 'Space ' + i })),
  })
  await member.action('joinProject', { url: relay.url, invite: owner.invite, owner: 'B' })
  const state = () => member.action('state', { projectId })
  const create = (name) => member.action('createSpace', { projectId, name })
  await until(async () => (await state()).relay.status === 'online', 'joined')
  const result = create('最后一个空间')
  await assert.rejects(create('最后一个空间'), /已存在/)
  const { id } = await result
  assert.ok((await state()).spaces.find((s) => s.id === id)?.canEditRefs)
  await assert.rejects(create('超过配额'), /容量上限/)
  assert.equal((await state()).spaces.length, 96)
  assert.equal((await state()).relay.status, 'online')
  assert.ok(!(await state()).relay.error)
  await member.close()
  const old = new Store(temp)
  try {
    const [record] = await old.projects()
    assert.equal(record.spaces.length, 96)
    // Simulate v0.4 exiting between its eager local write and relay refusal.
    record.spaces.push({ id: 'unconfirmed', name: '超过配额', refs: [] })
    old.save(record)
  } finally {
    old.close()
  }
  member = await open()
  await until(async () => (await state()).relay.status === 'online', 'can register again')
  assert.equal((await state()).spaces.length, 96)
  assert.ok(!(await state()).spaces.some((s) => s.name === '超过配额'))
})

test(
  'gateways · a sender starting offline retains exact peer addresses until a fresh directory arrives',
  { timeout: 25000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'workspace-cold-start-'))
    const dbPath = join(temp, 'directory.sqlite')
    let relay = await createRelay({ port: 0, dbPath })
    const port = Number(new URL(relay.url).port)
    const open = (name) => openGateway({ dir: join(temp, name), demo: false })
    let A = await open('A')
    const B = await open('B')
    t.after(async () => {
      await Promise.all([A.close(), B.close()])
      await relay.close()
      rmSync(temp, { recursive: true, force: true })
    })
    const { id: projectId } = await A.action('createProject', { name: '离线', owner: 'A' })
    const { invite } = await A.action('hostProject', { projectId, url: relay.url })
    await B.action('joinProject', { url: relay.url, owner: 'B', invite })
    const state = (g) => g.action('state', { projectId })
    const spaceId = (await state(A)).spaces[0].id
    const { id: to } = await B.action('addAgent', {
      projectId,
      name: 'B-session',
      host: 'Codex',
      spaceIds: [spaceId],
    })
    const peer = async () => (await state(A)).agents.find((a) => a.id === to)
    await until(async () => (await peer())?.gatewayOnline, 'remote directory saved')
    await A.close()
    await relay.close()
    A = await open('A')
    await until(async () => (await state(A)).relay.status === 'offline', 'failed initial handshake')
    assert.equal((await peer())?.gatewayOnline, false)
    const { id } = await A.action('send', { projectId, spaceId, to, kind: 'ask', body: '恢复网络后请确认' })
    const details = () => A.action('deliveryDetails', { id, projectId })
    assert.equal((await details()).recipients[0].attempts, 0)
    await A.close()
    A = await open('A')
    await until(async () => (await state(A)).relay.status === 'offline', 'second failed initial handshake')
    assert.equal((await details()).status, 'queued')
    assert.equal((await peer())?.gatewayOnline, false)
    relay = await createRelay({ port, dbPath })
    await until(async () => (await details()).status === 'delivered', 'queue replay after relay recovery')
    assert.equal((await state(B)).messages.filter((m) => m.id === id).length, 1)
    assert.equal((await peer()).online, false)
  },
)

test('项目回执与本机项目一起保存，重启后同一操作不重复创建，允许主动创建同名项目', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-request-'))
  const open = () => openGateway({ dir, demo: false })
  let g = await open()
  t.after(async () => {
    await g.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const input = { owner: 'A', name: '项目', requestKey: 'local-request-001' }
  const original = await g.action('createProject', input)
  await g.close()
  g = await open()
  assert.deepEqual(await g.action('createProject', input), { ...original, replayed: true })
  await assert.rejects(g.action('createProject', { ...input, name: '另一个项目' }), /内容已变化/)
  const second = await g.action('createProject', { ...input, requestKey: 'local-request-002' })
  assert.notEqual(second.id, original.id)
  const state = await g.action('state')
  assert.equal(state.projects.length, 2)
  assert.ok(!JSON.stringify(state).includes('registration'))
})

test('入组响应丢失后凭本机预存身份恢复，重启不再兑换，其他设备不能复用邀请码', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-join-retry-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const open = () => openGateway({ dir, demo: false })
  let g = await open()
  t.after(async () => {
    await g.close()
    await relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const admin = await createProject({ url: relay.url, name: '跨端', owner: 'A', projectId: 'lost-join' })
  const input = { url: relay.url, owner: 'B', invite: admin.invite, requestKey: 'join-request-0001' }
  const realFetch = globalThis.fetch
  let joins = 0,
    offline = true
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url === relay.url + '/v1/join') {
      joins++
      const response = await realFetch(url, opts)
      assert.equal(response.status, 201)
      assert.equal((await response.json()).token, undefined)
      throw Error('lost')
    }
    if (offline && url === relay.url + '/v1/membership') throw Error('offline')
    return realFetch(url, opts)
  })
  await assert.rejects(g.action('joinProject', input), /核对原身份/)
  const members = await listMembers(admin)
  assert.equal(members.length, 2)
  assert.equal((await g.action('state')).project, null)
  await g.close()
  offline = false
  const stranger = await openGateway({ dir: join(dir, 'other'), demo: false })
  try {
    await assert.rejects(stranger.action('joinProject', input), /邀请码无效/)
  } finally {
    await stranger.close()
  }
  g = await open()
  const [result, duplicate] = await Promise.all([
    g.action('joinProject', input),
    g.action('joinProject', input),
  ])
  assert.equal(result.id, admin.projectId)
  assert.equal(duplicate.id, result.id)
  assert.equal((await g.action('state')).relay.memberId, members.find((m) => m.owner === 'B').id)
  assert.deepEqual(await g.action('projectResult', { ...input, operation: 'joinProject' }), {
    id: result.id,
    replayed: true,
  })
  assert.equal(joins, 1)
  assert.equal((await listMembers(admin)).length, 2)
})

test('旧中继未声明恢复能力时不发送新字段，继续采用中继签发的成员身份', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-legacy-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const g = await openGateway({ dir, demo: false })
  t.after(async () => {
    await g.close()
    await relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const admin = await createProject({ url: relay.url, name: '兼容', owner: 'A', projectId: 'classic-join' })
  const realFetch = globalThis.fetch
  let keys
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const res = await realFetch(url, opts)
    if (url.endsWith('/invites/check')) return Response.json(await res.json())
    if (url.endsWith('/join')) keys = Object.keys(JSON.parse(opts.body)).sort()
    return res
  })
  await g.action('joinProject', { url: relay.url, invite: admin.invite, owner: 'B' })
  assert.deepEqual(keys, ['invite', 'owner', 'projectId'])
  await until(async () => (await g.action('state')).relay.status === 'online', 'legacy session')
})

test('未能保护本机凭据时不兑换邀请码，已撤销的成员不能恢复入组', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-protected-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const vault = {
    seal: async () => {
      throw Error('本机保护不可用')
    },
  }
  const g = await openGateway({ dir, demo: false, vault })
  t.after(async () => {
    await g.close()
    await relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const admin = await createProject({ url: relay.url, name: '保护', owner: 'A', projectId: 'vault-join' })
  const input = { url: relay.url, invite: admin.invite, owner: 'B' }
  await assert.rejects(g.action('joinProject', input), /本机保护不可用/)
  assert.equal(await checkInvite(admin), admin.projectId)
  const protectedValues = new Map()
  vault.seal = async (value) => {
    const key = crypto.randomUUID()
    protectedValues.set(key, value)
    return key
  }
  vault.open = async (key) => protectedValues.get(key)
  const realFetch = globalThis.fetch
  let online = false
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (!online && url.endsWith('/membership')) throw Error('offline')
    const response = await realFetch(url, opts)
    if (url.endsWith('/join')) {
      await response.json()
      throw Error('lost')
    }
    return response
  })
  await assert.rejects(g.action('joinProject', input), /核对原身份/)
  const member = (await listMembers(admin)).find((m) => m.owner === 'B')
  await revokeMember(admin, member.id)
  online = true
  await assert.rejects(g.action('joinProject', input), /邀请码无效/)
  assert.equal((await g.action('state')).project, null)
})

test('建项成功后断线，原管理员重启可恢复，保留本机会话与断线期间新空间', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-admin-resume-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:', adminKey: 'test-key' })
  const keys = new Map()
  const vault = {
    seal: async (v) => {
      const k = crypto.randomUUID()
      keys.set(k, v)
      return k
    },
    open: async (k) => keys.get(k),
  }
  const open = () => openGateway({ dir: join(dir, 'a'), demo: false, vault })
  let g = await open()
  const guest = await openGateway({ dir: join(dir, 'b'), demo: false })
  t.after(async () => {
    await Promise.all([g.close(), guest.close()])
    await relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id: projectId } = await g.action('createProject', { name: '联调', owner: 'A' })
  const act = (op, data = {}) => g.action(op, { projectId, ...data })
  const state = await act('state')
  const { id: agent } = await act('addAgent', { name: '开发', host: 'Codex', spaceIds: [state.spaces[0].id] })
  const realFetch = globalThis.fetch
  let created,
    offline = true,
    creates = 0,
    invites = 0
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url.endsWith('/projects/resume') && offline) throw Error('offline')
    if (url.endsWith('/invites')) invites++
    const response = await realFetch(url, opts)
    if (url.endsWith('/projects')) {
      creates++
      created = await response.json()
      assert.equal(created.token, undefined)
      assert.equal(created.invite, undefined)
      throw Error('lost')
    }
    return response
  })
  await assert.rejects(act('hostProject', { url: relay.url, adminKey: 'test-key' }), /核对管理员身份/)
  assert.equal((await act('state')).relay.pendingHost, relay.url)
  assert.equal(invites, 0)
  const more = await act('createSpace', { name: '新需求' })
  await g.close()
  g = await open()
  offline = false
  const { invite } = await act('hostProject', { url: relay.url + '/' })
  assert.ok(invite)
  assert.equal(creates, 1)
  assert.equal(invites, 1)
  await until(async () => (await act('state')).relay.status === 'online', '恢复在线')
  const recovered = await act('state')
  assert.equal(recovered.project.humanId, state.project.humanId)
  assert.equal(recovered.relay.memberId, created.memberId)
  assert.equal(recovered.relay.admin, true)
  assert.ok(recovered.agents.some((a) => a.id === agent))
  assert.equal(recovered.relay.pendingHost, undefined)
  await guest.action('joinProject', { url: relay.url, invite, owner: 'B' })
  assert.ok((await guest.action('state', { projectId })).spaces.some((s) => s.id === more.id))
  assert.equal(creates, 1)
  await g.close()
  g = await open()
  assert.equal((await act('state')).relay.memberId, created.memberId)
})

test('首次共享复核名册版本，建项途中变更职责时停止登记，重新核对后恢复原项目', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-review-'))
  const dbPath = join(dir, 'relay.db')
  const relay = await createRelay({ port: 0, dbPath })
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const gateway = await openGateway({ dir: join(dir, 'client') })
  t.after(async () => {
    db.close()
    await gateway.close()
    await relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id: projectId } = await gateway.action('createProject', { name: '联调', owner: '前端' })
  const act = (op, data) => gateway.action(op, { projectId, ...data })
  const state = await act('state')
  const host = (hostVersion) => act('hostProject', { url: relay.url, hostVersion })
  const { id } = await act('addAgent', {
    name: '页面',
    role: '邀请',
    host: 'Codex',
    spaceIds: [state.spaces[0].id],
  })
  const raw = globalThis.fetch
  let creates = 0,
    invites = 0
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const response = await raw(url, opts)
    if (url.endsWith('/projects')) {
      creates++
      await act('setAgent', { id, role: '待核对的新职责' })
    }
    if (url.endsWith('/invites')) invites++
    return response
  })
  await assert.rejects(host(state.relay.hostVersion), /共享内容已变化/)
  assert.equal(creates, 0)
  const preview = (await act('state')).relay.hostVersion
  await act('setAgent', { id, paused: true })
  assert.equal((await act('state')).relay.hostVersion, preview)
  await assert.rejects(host(preview), /名册尚未同步/)
  const pending = await act('state')
  assert.equal(pending.relay.pendingHost, relay.url)
  assert.equal(pending.relay.status, 'local')
  assert.equal(creates, 1)
  assert.equal(invites, 0)
  const lookup = db.prepare('SELECT info FROM agents WHERE project=? AND id=?')
  assert.equal(lookup.get(projectId, id), undefined)
  await assert.rejects(host(preview), /共享内容已变化/)
  assert.ok((await host(pending.relay.hostVersion)).invite)
  await until(() => lookup.get(projectId, id)?.info, '复核后登记')
  assert.equal(JSON.parse(lookup.get(projectId, id).info).role, '待核对的新职责')
  assert.equal(creates, 1)
  assert.equal(invites, 1)
  await assert.rejects(act('setAgent', { id, role: '本地私有', expectedTeam: false }), /共享范围已变化/)
  assert.equal((await act('state')).agents.find((a) => a.id === id).role, '待核对的新职责')
})

test('管理员凭据保护失败不在中继建项，首次邀请失败保留管理员身份', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-host-protect-'))
  const relay = await createRelay({ port: 0, dbPath: ':memory:' })
  const vault = {
    seal: async () => {
      throw Error('系统保管失败')
    },
  }
  const g = await openGateway({ dir, demo: false, vault })
  t.after(async () => {
    await g.close()
    await relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id: projectId } = await g.action('createProject', { name: '联调', owner: 'A' })
  const host = () => g.action('hostProject', { projectId, url: relay.url })
  const realFetch = globalThis.fetch
  let creates = 0,
    drop = true
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url.endsWith('/projects')) creates++
    if (url.endsWith('/invites') && drop) throw Error('lost')
    return realFetch(url, opts)
  })
  await assert.rejects(host(), /系统保管失败/)
  assert.equal(creates, 0)
  vault.seal = async () => crypto.randomUUID()
  assert.equal((await host()).invite, null)
  assert.equal((await g.action('state')).relay.admin, true)
  drop = false
  assert.ok((await g.action('invite', { projectId })).invite)
  assert.equal(creates, 1)
})

test('三人同名会话经真实中继并行问答，第三人不可见私信，离线重连只取一次', { timeout: 45000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kude-trio-'))
  const relay = await createRelay({ host: '127.0.0.1', port: 0, dbPath: join(dir, 'relay.db') })
  const open = (owner) => openGateway({ dir: join(dir, owner), demo: false })
  const A = await open('A'),
    B = await open('B')
  let C = await open('C')
  const cleanup = [],
    old = []
  t.after(async () => {
    await Promise.all([...old, ...cleanup].map((close) => close()))
    await Promise.all([A.close(), B.close(), C.close()])
    await relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id: projectId } = await A.action('createProject', { name: '三人协作', owner: '甲' })
  const state = (g) => g.action('state', { projectId })
  const { invite } = await A.action('hostProject', { projectId, url: relay.url })
  await B.action('joinProject', { url: relay.url, invite, owner: '乙' })
  await C.action('joinProject', {
    url: relay.url,
    invite: (await A.action('invite', { projectId })).invite,
    owner: '丙',
  })
  const spaceId = (await state(A)).spaces[0].id
  const add = async (g) =>
    (await g.action('addAgent', { projectId, spaceIds: [spaceId], name: '开发', host: 'Codex' })).id
  const [a, b, c] = await Promise.all([A, B, C].map(add))
  const alice = await attach(A, projectId, a, cleanup),
    bob = await attach(B, projectId, b, cleanup)
  const carol = await attach(C, projectId, c, old)
  const context = () => alice.call('project_context')
  await until(
    async () => (await context()).agents.filter((x) => x.online).length === 6,
    '3 humans + 3 sessions',
  )
  assert.equal((await context()).team.otherMemberCount, 2)
  const ask = (to, body) => alice.call('ask', { spaceId, to, body })
  const inbox = (agent) => agent.call('check_inbox', { includeRead: true })
  const [q1, q2] = await Promise.all([ask(b, '会场？'), ask(c, '开始时间？')])
  await until(async () => (await inbox(bob)).length && (await inbox(carol)).length, 'each inbox')
  assert.deepEqual(
    (await inbox(bob)).map((m) => m.id),
    [q1.id],
  )
  assert.deepEqual(
    (await inbox(carol)).map((m) => m.id),
    [q2.id],
  )
  await Promise.all([
    bob.call('reply_if_open', { id: q1.id, body: '云杉厅' }),
    carol.call('reply_if_open', { id: q2.id, body: '16:30' }),
  ])
  await until(async () => (await inbox(alice)).length === 2, 'both replies')
  assert.deepEqual(Object.fromEntries((await inbox(alice)).map((m) => [m.from, m.body])), {
    [b]: '云杉厅',
    [c]: '16:30',
  })
  await Promise.all(old.splice(0).map((close) => close()))
  await C.close()
  await until(
    async () => (await context()).agents.find((x) => x.id === c)?.gatewayOnline === false,
    'C offline',
  )
  const q3 = await ask(c, '签到时间？')
  C = await open('C')
  const returned = await attach(C, projectId, c, cleanup)
  await until(async () => (await inbox(returned)).some((m) => m.id === q3.id), 'C replay')
  await until(
    async () => (await alice.call('delivery_status', { id: q3.id })).status === 'delivered',
    'receipt',
  )
  assert.equal((await inbox(returned)).filter((m) => m.id === q3.id).length, 1)
  assert.deepEqual(
    (await inbox(bob)).map((m) => m.id),
    [q1.id],
  )
})

test('desktop outbox · pending reads respect cancellation, member changes and unrelated writes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kude-outbox-'))
  const db = new Store(dir)
  let active = true
  t.after(() => {
    active = false
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const sent = []
  const c = { directoryReady: true, send: (packet) => !!sent.push(packet.message.id) }
  const sender = { local: true, id: 'sender', spaceIds: ['s'] }
  const peer = { id: 'target', gatewayOnline: true, spaceIds: ['s'], memberId: 'member' }
  const second = { ...peer, id: 'other' }
  const router = new Router(
    db,
    { id: 'p' },
    () => active && c,
    () => [sender, peer, second],
  )
  const messages = ['cancel', 'send', 'reassign'].map((id) => {
    const data = { id, from: sender.id, spaceId: 's' }
    db.put('p', data)
    db.deliver('p', id, peer.id, 'queued')
    return { data: JSON.stringify(data), packet: { to: peer.id }, attempts: 0, delay: 2000 }
  })
  const recorded = []
  db.commitOutbox = async ({ entries }) => recorded.push(...entries)
  let release
  db.useDesktopOutbox(
    () =>
      new Promise((resolve) => {
        release = resolve
      }),
  )
  router.flush()
  db.db.prepare("UPDATE deliveries SET state='cancelled' WHERE id='cancel'").run()
  db.put('another-project', { id: 'send' })
  release({
    messages: [...messages.slice(0, 2), { ...messages[1], packet: { to: second.id } }],
    receipts: [],
  })
  await router.batchDone
  assert.deepEqual(sent, ['send', 'send'])
  assert.deepEqual(
    recorded.map((r) => r.to),
    ['target', 'other'],
  )
  router.flush()
  peer.memberId = 'replacement'
  release({ messages: messages.slice(2), receipts: [] })
  await Promise.resolve()
  assert.deepEqual(sent, ['send', 'send'])
  // An edit committed through Rust is invisible to the temporary SQLite
  // triggers on this connection. Reject the whole stale batch in that case.
  router.flush()
  let finishEdit
  db.editOutbox = ({ action, targets }) => {
    assert.equal(action, 'cancel')
    assert.deepEqual(targets, [peer.id])
    return new Promise((resolve) => {
      finishEdit = resolve
    })
  }
  const edit = router.cancel('reassign')
  release({ messages: messages.slice(2), receipts: [] })
  await router.batchDone
  assert.deepEqual(sent, ['send', 'send'])
  finishEdit()
  await edit
  router.flush()
  c.directoryReady = false
  release({ messages: messages.slice(2), receipts: [] })
  await Promise.resolve()
  assert.deepEqual(sent, ['send', 'send'])
})

test('desktop inbound · wait for commit before confirming, suppress stale routes and failures', async () => {
  const sent = []
  const connect = () => ({ directoryReady: true, send: (packet) => sent.push(packet) })
  let link = connect()
  const sender = { id: 'b', memberId: 'm', local: false, spaceIds: ['s'] }
  const packet = { type: 'receipt', from: 'b', to: 'a', memberId: 'm', spaceId: 's', id: 'q' }
  const confirm = { type: 'confirmed', from: 'a', to: 'b', spaceId: 's', id: 'q' }
  const db = {}
  const router = new Router(
    db,
    { id: 'p' },
    () => link,
    () => [sender],
  )
  for (const mutate of [
    () => {
      sender.memberId = 'changed'
    },
    () => {
      link = connect()
    },
    () => {
      throw Error('rollback')
    },
  ]) {
    sender.memberId = 'm'
    db.commitInbound = async () => {
      mutate()
      return { type: 'receipt', confirm }
    }
    await router.enqueueInbound(packet)
    assert.deepEqual(sent, [])
  }
  assert.ok(router.inboundError)
  let release
  router.preparing = true
  router.batchDone = new Promise((resolve) => {
    release = resolve
  })
  let commits = 0
  db.commitInbound = async () => {
    commits++
    return { type: 'receipt', confirm }
  }
  const pending = router.enqueueInbound(packet)
  await Promise.resolve()
  assert.equal(commits, 0)
  router.preparing = false
  release()
  await pending
  assert.equal(commits, 1)
  assert.equal(router.inboundError, undefined)
  assert.deepEqual(sent, [confirm])
})

test('加密 · 转发帧不含正文、附件、消息编号和回执内容，严格模式在重启后仍保留', async (t) => {
  const { a, b, alice, bob, spaceId, stop, start } = await teamPair(t)
  const me = (await a('state')).relay.memberId
  const peer = (await b('state')).relay.memberId
  const status = async () => (await a('state')).relay.members.find((m) => m.id === peer)
  const control = (d) => a('deviceTrust', { memberId: me, ...d })
  const key = (await status()).fingerprint
  const other = (await b('state')).relay.members.find((m) => m.id === peer)
  assert.equal(key, other.fingerprint)
  assert.match(key, /^[a-f0-9]{64}$/)
  await control({ mode: 'policy', strict: true })
  await assert.rejects(control({ mode: 'verify', peer, fingerprint: 'f'.repeat(64) }))
  const frames = []
  const write = WebSocket.prototype.send
  t.mock.method(WebSocket.prototype, 'send', function (payload, ...args) {
    if (typeof payload === 'string' && JSON.parse(payload).op === 'route')
      frames.push(JSON.parse(payload).data)
    return write.call(this, payload, ...args)
  })
  const q = {
    spaceId,
    kind: 'ask',
    to: bob,
    body: 'PRIVATE_TEST_BODY_72',
    fileName: 'NOT_PUBLIC_517.md',
    fileText: 'CONFIDENTIAL_TEXT_101',
  }
  const { id } = await a('send', q)
  assert.equal((await status()).protection, 'unverified')
  const details = () => a('deliveryDetails', { id })
  assert.match((await details()).recipients[0].reason, /指纹/)
  await stop('A')
  await start('A')
  await until(async () => (await status())?.gatewayOnline, 'restart before verification')
  assert.equal((await status()).protection, 'unverified')
  assert.equal(frames.length, 0)
  await control({ mode: 'verify', peer, fingerprint: key })
  await until(async () => (await details()).status === 'delivered', 'delivered after trust')
  const attachment = await b('readAttachment', { id, spaceId })
  assert.ok(JSON.stringify(attachment).includes(q.fileText))
  const reply = await b('send', { kind: 'reply', to: alice, spaceId, parentId: id, body: 'REPLY_SECRET_54' })
  await until(async () => (await b('deliveryDetails', { id: reply.id })).status === 'delivered', 'reply')
  for (const type of ['message', 'receipt', 'confirmed'])
    assert.ok(
      frames.some((f) => f.type === type),
      type,
    )
  for (const f of frames) {
    assert.ok(f.v === 1 && f.box.length > 54)
    for (const field of [id, q.body, q.fileText, q.fileName, reply.id, 'REPLY_SECRET_54'])
      assert.equal(JSON.stringify(f).includes(field), false)
  }
  await stop('A')
  await start('A')
  await until(async () => (await status())?.gatewayOnline, 'restart after verification')
  assert.equal((await status()).protection, 'verified')
  await control({ mode: 'unverify', peer, fingerprint: key })
  assert.equal((await status()).protection, 'unverified')
  assert.equal((await status()).fingerprint, key)
})

test('加密 · 设备指纹变化不自动替换，拒绝明文、错误收件人和修改后的密文', () => {
  const a = createBox({ projectId: 'p', memberId: 'a' }),
    b = createBox({ projectId: 'p', memberId: 'b' }),
    c = createBox({ projectId: 'p', memberId: 'c' })
  const roster = [a, b, c].map((x, i) => ({ id: 'abc'[i], gatewayOnline: true, boxKey: x.key }))
  for (const ch of [a, b, c]) ch.update(roster)
  const m = { type: 'message', from: 's', to: 't', spaceId: 'ab', message: { id: 'm', body: 'private' } }
  const data = { ...a.seal('b', m), projectId: 'p', memberId: 'a' }
  assert.equal(b.open(data).message.body, 'private')
  assert.notEqual(a.seal('b', m).box, data.box)
  for (const change of [
    { v: 0 },
    { spaceId: 'other' },
    { from: 'x' },
    { to: 'z' },
    { type: 'receipt' },
    { memberId: 'c' },
    { projectId: 'q' },
    { box: data.box.slice(1) },
    { box: '?' },
  ])
    assert.equal(b.open({ ...data, ...change }), undefined)
  assert.equal(c.open(data), undefined)
  assert.equal(b.open({ ...m, memberId: 'a', projectId: 'p' }), undefined)
  assert.equal(b.update([{ ...roster[0], boxKey: c.key }, roster[1]])[0].protection, 'changed')
  assert.equal(b.seal('a', m), undefined)
  assert.equal(b.open(data), undefined)
})
