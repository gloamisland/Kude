import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { openDirectory } from '../relay/directory.mjs'
import { runBackup } from '../relay/backup.mjs'
import { createBox } from '../relay/box.mjs'
import { createRelay } from '../relay/server.mjs'
import {
  checkInvite,
  createProject,
  resumeProject,
  createInvite,
  manageIdentity,
  manageInvites,
  linkDevice,
  transferAdmin,
  labelDevice,
  joinProject,
  connectRelay,
  revokeMember,
  listMembers,
  publishGit,
  publishRefs,
} from '../relay/client.mjs'

async function until(check, label) {
  const end = Date.now() + 6000
  while (!check()) {
    if (Date.now() >= end) assert.fail('Timeout: ' + label)
    await wait(20)
  }
}
const opts = { port: 0, dbPath: ':memory:' }
test('relay · restart notifies peers and all shutdown callers wait for the port', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const creds = await make(relay.url)
  const ws = new WebSocket(relay.url.replace('http', 'ws') + '/v1/connect', {
    headers: { Authorization: 'Bearer ' + creds.token },
  })
  t.after(() => ws.terminate())
  await once(ws, 'open')
  const closed = once(ws, 'close', { signal: AbortSignal.timeout(4000) })
  const port = Number(new URL(relay.url).port)
  await assert.rejects(createRelay({ ...opts, port }), { code: 'EADDRINUSE' })
  const done = relay.close()
  assert.equal(relay.close(), done)
  const [code, reason] = await closed
  assert.equal(code, 1012)
  assert.equal(String(reason), 'service_restart')
  await done
  const next = await createRelay({ ...opts, port })
  t.after(() => next.close())
  assert.equal((await fetch(next.url + '/readyz')).status, 200)
})

test('relay · wide listeners fail closed without TLS or explicit proxy isolation', async () => {
  const wide = { ...opts, host: '0.0.0.0', adminKey: 'test-only' }
  await assert.rejects(createRelay(wide), /TLS/)
  await assert.rejects(createRelay({ ...wide, tls: { key: 'incomplete' }, behindProxy: true }), /TLS/)
  await assert.rejects(createRelay({ ...wide, adminKey: '', behindProxy: true }), /RELAY_ADMIN_KEY/)
})
test('relay · 连接失败按类型提示，不透出原始异常、令牌或重试创建请求', async (t) => {
  let calls = 0
  const cases = [
    ['ECONNREFUSED', '端口'],
    ['ENOTFOUND', '域名'],
    ['ECONNRESET', '中断'],
    ['CERT_HAS_EXPIRED', '证书验证'],
    ['ETIMEDOUT', '超时'],
    ['OTHER', '地址'],
  ]
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('secret', { cause: { code: cases[calls++][0], message: 'secret' } })
  })
  for (const [, hint] of cases) {
    await assert.rejects(
      make('https://example.test'),
      (e) => e.message.includes(hint) && !e.message.includes('secret'),
    )
  }
  assert.equal(calls, cases.length)
})
test('relay · immutable human address and verified sender envelope', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url),
    b = await peer(a)
  const A = connect(t, a, [agent('alice')])
  await until(() => A.client.status === 'online', 'ready')
  const route = await raw(t, b)
  const human = agent('bob-human', { host: 'Human', owner: 'Alice', role: 'admin', name: 'Alice' })
  const registration = { op: 'register', agents: [human, agent('bob')] }
  await route(registration)
  await until(() => A.state.peers.some((p) => p.id === human.id), 'human registration')
  const received = A.state.peers.find((p) => p.id === human.id)
  assert.equal(A.state.peers.find((p) => p.id === 'bob').host, 'Other')
  assert.equal(received.host, 'Human')
  assert.equal(received.name, 'Bob')
  assert.equal(received.role, '项目成员')
  assert.equal(received.memberId, b.memberId)
  const conflicting = {
    ...request,
    from: 'bob',
    to: 'alice',
    message: { id: 'm', from: 'bob-human', to: 'alice' },
  }
  assert.equal((await route({ op: 'route', data: conflicting })).code, 'not_routable')
  for (const agents of [
    [agent('bob-human')],
    [agent('bob', { host: 'Human' })],
    [human, agent('second', { host: 'Human' })],
  ]) {
    assert.equal((await route({ op: 'register', agents })).code, 'identity_conflict')
  }
  assert.equal((await route(registration)).op, 'directory')
  assert.equal(A.state.messages.length, 0)
})
const make = (url, more) =>
  createProject({
    url,
    projectId: 'prj',
    name: '项目 A',
    owner: 'Alice',
    spaces: [{ id: 'ab', name: '退款', description: '前后端接口' }],
    ...more,
  })
const peer = ({ url, invite }, owner = 'Bob') => joinProject({ url, owner, invite })
test('管理员恢复只允许原项目管理员，空间冲突全部回滚', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url)
  const b = await peer(a)
  const other = await make(relay.url, { projectId: 'other' })
  const resume = (token, spaces) =>
    resumeProject({
      url: relay.url,
      projectId: a.projectId,
      name: a.name,
      owner: a.owner,
      adminToken: token,
      spaces,
    })
  const fresh = { id: 'new', name: '新需求', description: '' }
  for (const user of [b, other]) await assert.rejects(resume(user.token, [fresh]), { code: 'forbidden' })
  await assert.rejects(resume(a.token, [fresh, { id: 'ab', name: '同 ID 不同定义' }]), {
    code: 'space_exists',
  })
  const current = await resume(a.token, [])
  assert.deepEqual(
    current.spaces.map((s) => s.id),
    ['ab'],
  )
  assert.equal(current.memberId, a.memberId)
  assert.equal((await listMembers(a)).length, 2)
})
const agent = (id, more) => ({ id, name: id, spaceIds: ['ab'], online: true, host: 'Codex', ...more })
const request = {
  type: 'message',
  from: 'alice',
  to: 'bob',
  spaceId: 'ab',
  message: { id: 'm1', body: 'localhost-specific-test-payload-319752' },
}

function connect(t, credentials, agents) {
  const channel = createBox(credentials)
  const state = { peers: [], spaces: [], members: [], messages: [], errors: [], statuses: [] }
  const client = connectRelay({
    channel,
    credentials,
    agents,
    onStatus: (s) => state.statuses.push(s),
    onRoster: (peers) => {
      state.peers = peers
    },
    onSpaces: (s) => {
      state.spaces = s
    },
    onTransfer: (offer) => {
      state.transfer = offer
    },
    onMembers: (m) => {
      state.members = m
    },
    onGit: (g) => {
      state.git = g
    },
    onMessage: (m) => state.messages.push(m),
    onError: (err) => state.errors.push(err.code),
  })
  t.after(() => client.close())
  return { state, client, channel }
}
async function raw(t, creds) {
  const socket = new WebSocket(creds.url.replace('http', 'ws') + '/v1/connect', {
    headers: { Authorization: 'Bearer ' + creds.token },
  })
  await once(socket, 'open')
  t.after(() => socket.terminate())
  return async (data) => {
    const next = once(socket, 'message', { signal: AbortSignal.timeout(3000) })
    socket.send(JSON.stringify(data))
    return JSON.parse((await next)[0])
  }
}

test('relay · enrollment requires creator key, invites expire after one use, native credentials only', async (t) => {
  const relay = await createRelay({ ...opts, adminKey: 'example-key' })
  t.after(() => relay.close())
  assert.equal((await fetch(relay.url + '/healthz')).status, 200)
  await assert.rejects(make(relay.url), { code: 'invalid_admin_key' })
  await assert.rejects(make('http://192.0.2.1:1234'), /HTTPS/)
  await assert.rejects(make('https://demo:unsafe@example.com'), /凭据/)
  const a = await make(relay.url, { adminKey: 'example-key' })
  const b = await peer(a)
  assert.equal(b.isAdmin, false)
  assert.equal(b.spaces[0].description, '前后端接口')
  await assert.rejects(peer(a), { code: 'invalid_invite' })
  await assert.rejects(createInvite(b), { code: 'forbidden' })
  await assert.rejects(revokeMember(b, a.memberId), { code: 'forbidden' })
  assert.equal((await listMembers(a)).length, 2)
  const link = connect(t, { ...a, token: 'unknown' }, [])
  await until(() => link.client.status === 'unauthorized', 'invalid WebSocket credential')
  assert.deepEqual(link.state.peers, [])
})

test('relay · invite check only returns the project ID, never redeems or switches projects', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url)
  const response = await fetch(relay.url + '/v1/invites/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invite: a.invite }),
  })
  assert.deepEqual(await response.json(), { projectId: a.projectId })
  assert.equal(response.headers.get('cache-control'), 'no-store')
  await assert.rejects(checkInvite({ url: relay.url, invite: 'invalid' }), { code: 'invalid_invite' })
  await assert.rejects(joinProject({ ...a, owner: 'B', projectId: 'unrelated' }), { code: 'invalid_invite' })
  assert.equal((await listMembers(a)).length, 1)
  assert.equal(await checkInvite(a), a.projectId)
  await peer(a) // Legacy clients may still redeem the unspent code.
  await assert.rejects(checkInvite(a), { code: 'invalid_invite' })
})

test('relay · a paused endpoint can receive and acknowledge, never send as active', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url),
    b = await peer(a)
  const A = connect(t, a, [agent('alice')])
  await until(() => A.client.status === 'online', 'online')
  const route = await raw(t, b)
  const sender = agent('bob', { paused: true, online: true, live: { grantId: 'local' } })
  await route({ op: 'register', agents: [sender] })
  await until(() => A.state.peers[0]?.paused === true, 'paused')
  const [remote] = A.state.peers
  assert.equal(remote.gatewayOnline, true)
  assert.equal(remote.online, false)
  assert.equal(remote.live, undefined)
  const refused = await route({ op: 'route', data: { ...request, from: 'bob', to: 'alice' } })
  assert.equal(refused.code, 'not_routable')
  assert.equal(A.state.messages.length, 0)
  await route({ op: 'register', agents: [agent('bob')] })
  await until(() => A.state.peers[0]?.online, 'resumed')
  assert.equal(A.state.peers[0].paused, false)
})

test('relay · metadata, presence, no wake delivery, end-to-end receipts, withdrawal and revocation', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url),
    b = await peer(a)
  const A = connect(t, a, [agent('alice', { host: 'Human', thread: 'secret', private: 'no' })])
  const B = connect(t, b, [agent('bob', { online: false })])
  await until(() => A.state.peers[0]?.gatewayOnline && B.state.peers[0]?.online, 'initial directory')
  assert.equal(A.state.peers[0].online, false)
  assert.equal(B.state.peers[0].host, 'Human')
  assert.equal(B.state.peers[0].thread, undefined)
  assert.equal(B.state.peers[0].owner, 'Alice')
  assert.equal(A.client.send(request), true)
  await until(() => B.state.messages.length, 'question')
  assert.deepEqual(B.state.messages[0], { ...request, projectId: a.projectId, memberId: a.memberId })
  assert.deepEqual(A.state.messages, []) // server cannot confirm local persistence
  assert.equal(
    B.client.send({ type: 'receipt', id: 'm1', from: 'bob', to: 'alice', spaceId: 'ab', read: false }),
    true,
  )
  await until(() => A.state.messages[0]?.type === 'receipt', 'device receipt')
  assert.equal(A.state.messages[0].memberId, b.memberId)
  A.client.createSpace({ id: 'second', name: 'Space 2', description: 'another task' })
  await until(() => B.state.spaces.length === 2, 'sync new space')
  assert.equal(B.client.send({ from: 'bob', to: 'alice', spaceId: 'second' }), false)
  B.client.updateAgents([agent('bob', { spaceIds: ['ab', 'second'] })])
  await until(() => A.state.peers[0]?.online, 'presence change')
  B.client.close()
  await until(() => A.state.peers[0]?.gatewayOnline === false, 'retained offline peer')
  assert.equal(A.client.send(request), false)
  const B2 = connect(t, b, [agent('bob')])
  await until(() => A.state.peers[0]?.gatewayOnline, 'peer reconnected')
  assert.deepEqual(B2.state.messages, [])
  await revokeMember(a, b.memberId)
  await until(() => B2.client.status === 'unauthorized' && !A.state.peers.length, 'revocation')
  assert.equal(A.client.send(request), false)
  await assert.rejects(listMembers(b), { code: 'unauthorized' })
})

test('relay · confirmed space requests match v1 failures and settle on disconnect', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url)
  const A = connect(t, a, [agent('alice')])
  await until(() => A.client.status === 'online', 'ready')
  const create = (id, name) => A.client.createSpaceConfirmed({ id, name })
  const [failed, created, invalid] = await Promise.allSettled([
    create('ab', 'Already assigned'),
    create('new', 'Created'),
    create('missing', ''),
  ])
  assert.equal(failed.reason.code, 'space_exists')
  assert.equal(created.status, 'fulfilled')
  assert.equal(invalid.reason.code, 'bad_request')
  assert.ok(A.state.spaces.find((s) => s.id === 'new')?.canEditRefs)
  await create('missing', 'Retried with a valid name')
  const inFlight = create('closing', 'Close during creation')
  A.client.close()
  await assert.rejects(inFlight, { code: 'space_interrupted' })
  await assert.rejects(create('late', 'Offline'), { code: 'space_interrupted' })
})

test('两位成员同时创建同名空间只登记一次，原操作可重放，私有空间互不泄露', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url)
  const b = await peer(a)
  const A = connect(t, a, [agent('alice')])
  const B = connect(t, b, [agent('bob')])
  await until(() => A.client.directoryReady && B.client.directoryReady, '两个网关上线')
  const same = [A, B].map(
    (side, index) => () =>
      side.client.createSpaceConfirmed({ id: 'team-' + index, name: index ? ' 邀请验收 ' : '邀请验收' }),
  )
  const result = await Promise.allSettled(same.map((create) => create()))
  assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1)
  const failure = result.find((r) => r.status === 'rejected')
  assert.equal(failure.reason.code, 'space_name_exists')
  assert.match(failure.reason.message, /同名空间已存在/)
  const winner = result.findIndex((r) => r.status === 'fulfilled')
  await same[winner]()
  await until(() => [A, B].every(({ state }) => state.spaces.length === 2), '空间同步')
  for (const { state } of [A, B]) {
    assert.deepEqual(state.errors, [])
    assert.deepEqual(
      state.spaces.filter((s) => s.name === '邀请验收').map((s) => s.id),
      ['team-' + winner],
    )
  }
  await A.client.createSpaceConfirmed({ id: 'secret-a', name: '内部讨论', memberIds: [a.memberId] })
  await B.client.createSpaceConfirmed({ id: 'secret-b', name: '内部讨论', memberIds: [b.memberId] })
  for (const [side, id] of [
    [A, 'secret-a'],
    [B, 'secret-b'],
  ]) {
    assert.deepEqual(
      side.state.spaces.filter((s) => s.name === '内部讨论').map((s) => s.id),
      [id],
    )
    assert.equal(side.client.status, 'online')
  }
})

test('relay · verifies sender, project, space access and retained address ownership on server', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url),
    b = await peer(a)
  const A = connect(t, a, [agent('alice')])
  await until(() => A.client.status === 'online', 'registered owner')
  A.client.createSpace({ id: 'hidden', name: 'private', memberIds: [a.memberId] })
  await until(() => A.state.spaces.length === 2, 'restricted metadata')
  const route = await raw(t, b)
  const init = await route({ op: 'register', agents: [agent('bob')] })
  assert.equal(init.spaces.length, 1)
  assert.equal((await route({ op: 'register', agents: [agent('alice')] })).code, 'identity_conflict')
  assert.equal(
    (await route({ op: 'register', agents: [agent('bob', { spaceIds: ['hidden'] })] })).code,
    'invalid_space',
  )
  assert.equal((await route({ op: 'route', data: request })).code, 'not_routable')
  const reverse = { ...request, from: 'bob', to: 'alice' }
  assert.equal((await route({ op: 'route', data: { ...reverse, spaceId: 'hidden' } })).code, 'not_routable')
  const other = await make(relay.url, { projectId: 'separate', owner: 'Carol' })
  const routeOther = await raw(t, other)
  const own = await routeOther({ op: 'register', agents: [agent('bob')] })
  assert.deepEqual(own.agents, [])
  assert.equal((await routeOther({ op: 'route', data: reverse })).code, 'not_routable')
  assert.equal(A.state.messages.length, 0)
  await revokeMember(a, b.memberId)
  const c = await peer({ ...a, invite: await createInvite(a) }, 'Chris')
  const C = connect(t, c, [agent('bob')])
  await until(() => C.state.errors.includes('identity_conflict'), 'retired address reserved')
})

test('relay · persisted directory, no payloads or bearer tokens on disk, automatic reconnect', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'workspace-relay-test-'))
  const dbPath = join(temp, 'test.sqlite')
  let relay = await createRelay({ port: 0, dbPath })
  t.after(async () => {
    await relay.close()
    rmSync(temp, { recursive: true, force: true })
  })
  const a = await make(relay.url),
    b = await peer(a)
  const A = connect(t, a, [agent('alice')]),
    B = connect(t, b, [agent('bob')])
  await until(() => A.state.peers[0]?.online, 'initial link')
  assert.equal(A.client.send(request), true)
  await until(() => B.state.messages.length, 'initial send')
  for (const name of readdirSync(temp)) {
    const contents = readFileSync(join(temp, name))
    for (const sensitive of [request.message.body, a.invite, a.token, b.token])
      assert.ok(!contents.includes(sensitive))
  }
  await relay.close()
  await until(() => A.client.status === 'offline' && B.client.status === 'offline', 'stopped')
  A.client.createSpace({ id: 'while_offline', name: 'Reconnect' })
  A.client.updateAgents([agent('alice', { spaceIds: ['ab', 'while_offline'] })])
  relay = await createRelay({ dbPath, port: Number(new URL(a.url).port) })
  await until(() => A.state.peers[0]?.online && B.state.spaces.length === 2, 'restore membership')
  assert.equal(A.client.send(request), true)
  await until(() => B.state.messages.length === 2, 'after restart')
  assert.deepEqual(A.state.errors, [])
})

test('relay · conditional path requests fit two complete 64 KiB lists', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url)
  const refs = Array.from({ length: 64 }, (_, i) => String(i).padStart(2, '0') + 'a'.repeat(i ? 1019 : 1018))
  assert.equal(Buffer.byteLength(JSON.stringify(refs)), 64 * 1024)
  await publishRefs(a, 'ab', refs, [])
  const next = refs.map((path) => path.replace('a', 'b'))
  assert.deepEqual((await publishRefs(a, 'ab', next, refs)).refs, next)
})

test('relay · opt-in resource metadata, no private paths, credentials or implicit publishing', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url, { spaces: [{ id: 'ab', name: '退款', refs: ['local-only.md'] }] })
  const b = await peer(a)
  assert.equal(b.git, null)
  assert.deepEqual(b.spaces[0].refs, [])
  assert.equal(b.spaces[0].canEditRefs, false)
  assert.equal(b.spaces[0].supportsExpectedRefs, true)
  const A = connect(t, a, [agent('alice')])
  const B = connect(t, b, [agent('bob')])
  await until(() => A.client.status === 'online' && B.client.status === 'online', 'initial sync')
  const git = { remote: 'https://code.example.org/team/refund.git', branch: 'release/2026.12' }
  const refs = ['docs/退款 接口.md', 'guides/contract.json']
  await assert.rejects(publishGit(b, git), { code: 'not_found' })
  await assert.rejects(publishRefs(b, 'ab', refs), { code: 'refs_forbidden' })
  await assert.rejects(publishGit(a, { ...git, password: 'must-not-leak' }), { code: 'not_found' })
  await publishRefs(a, 'ab', [...refs, refs[0]])
  await until(() => B.state.spaces[0]?.refs.length === 2, 'explicit resource links')
  assert.equal(B.state.git, null)
  assert.deepEqual(B.state.spaces[0].refs, refs)
  const c = await peer({ ...a, invite: await createInvite(a) }, 'Chen')
  assert.equal(c.git, null)
  assert.deepEqual(c.spaces[0].refs, refs)
  B.client.createSpace({ id: 'test', name: '验证', refs: ['private.md'] })
  await until(() => B.state.spaces.some((s) => s.id === 'test'), 'creator scope sync')
  assert.deepEqual(B.state.spaces.find((s) => s.id === 'test').refs, [])
  assert.equal(B.state.spaces.find((s) => s.id === 'test').canEditRefs, true)
  await publishRefs(b, 'test', ['acceptance.txt'])
  await until(() => A.state.spaces.find((s) => s.id === 'test')?.refs.length, 'space creator publishes')
  // A creator and an admin edit the same snapshot. Even if neither has
  // received the other's directory event, only one save can succeed.
  const base = ['acceptance.txt']
  const drafts = [
    [...base, 'admin.md'],
    [...base, 'creator.md'],
  ]
  const saves = await Promise.allSettled([
    publishRefs(a, 'test', drafts[0], base),
    publishRefs(b, 'test', drafts[1], base),
  ])
  const winner = saves.findIndex((s) => s.status === 'fulfilled')
  assert.notEqual(winner, -1)
  assert.equal(saves[1 - winner].reason?.code, 'refs_changed')
  const visible = () => B.state.spaces.find((s) => s.id === 'test').refs
  await until(() => visible().length === 2, 'winning update')
  assert.deepEqual(visible(), drafts[winner])
  await assert.rejects(publishRefs(b, 'test', [], []), { code: 'refs_changed' })
  await assert.rejects(publishRefs(b, 'ab', [], []), { code: 'refs_forbidden' })
  const merged = [...base, 'admin.md', 'creator.md']
  await publishRefs(b, 'test', merged, drafts[winner])
  await until(() => visible().length === 3, 'reviewed update')
  assert.deepEqual(visible(), merged)
  const unsafe = [
    'file:///private/foo',
    'D:\\private\\project',
    '/home/repo',
    'https://a:b@code.example.org/team',
    'http://code.example.org/team',
    'https://code.example.org/repo?token=x',
    'https://code.example.org/repo#secret',
    'ssh://alice:secret@code.example.org/team',
    'https://code.example.org/group/../repo',
    'git@code.example.org:/absolute',
    'git@code.example.org:../repo',
  ]
  for (const remote of unsafe)
    await assert.rejects(publishGit(a, { ...git, remote }), { code: 'invalid_git' })
  for (const ref of [
    '../x',
    '.git/config',
    '/repo/doc',
    'C:\\home\\x',
    'https://host/path',
    'dir\u0000/file',
  ]) {
    await assert.rejects(publishRefs(a, 'ab', [ref]), { code: 'invalid_refs' })
  }
  await assert.rejects(publishRefs(a, 'ab', Array(201).fill('a')), { code: 'invalid_refs' })
  await assert.rejects(publishGit(a, { ...git, branch: '--upload' }), { code: 'invalid_git' })
  // Direct API calls still go through server-side validation.
  for (const [action, body] of [
    ['git', { git: { ...git, remote: unsafe[3] } }],
    ['refs', { spaceId: 'ab', refs: ['../x'] }],
    ['refs/compare', { spaceId: 'ab', refs: [] }],
    ['refs/compare', { spaceId: 'ab', refs: [], expectedRefs: ['../x'] }],
  ]) {
    const res = await fetch(relay.url + '/v1/' + action, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + a.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(res.status, action === 'git' ? 404 : 400)
  }
  for (const remote of [
    'ssh://git@code.example.org:2222/team/repo.git',
    'git@code.example.org:team/repo.git',
  ]) {
    await assert.rejects(publishGit(a, { ...git, remote }), { code: 'not_found' })
    assert.equal(B.state.git, null)
  }
  await assert.rejects(publishGit(a, null), { code: 'not_found' })
  await publishRefs(a, 'ab', [])
  await until(
    () => B.state.git === null && !B.state.spaces.find((s) => s.id === 'ab')?.refs.length,
    'withdrawal',
  )
})

async function openSocket(t, credentials) {
  const socket = new WebSocket(credentials.url.replace('http', 'ws') + '/v1/connect', {
    headers: { Authorization: 'Bearer ' + credentials.token },
  })
  t.after(() => socket.terminate())
  const frames = []
  socket.on('message', (bytes) => frames.push(JSON.parse(bytes)))
  await once(socket, 'open')
  return { socket, frames, send: (value) => socket.send(JSON.stringify(value)) }
}

test('relay · 同一讨论只有一台设备能接手，断线重试、切换连接和异主登记不会重复接手', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url)
  const b = await peer(a)
  async function register(creds, id) {
    const link = await openSocket(t, creds)
    link.send({ op: 'register', agents: [agent(id)] })
    await until(() => link.frames.some((f) => f.op === 'directory'), 'registered')
    const lease = link.frames.find((f) => f.op === 'directory').handoffLease
    assert.ok(lease)
    return lease
  }
  const lease = await register(a, 'a')
  const other = await register(b, 'b')
  const slot = 'e'.repeat(64)
  const claim = async (creds, lease, holder, endpoint = 'a') => {
    const response = await fetch(relay.url + '/v1/discussions/claim', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + creds.token, 'content-type': 'application/json' },
      body: JSON.stringify({ lease, endpoint, slot, holder }),
    })
    return response.json()
  }
  const contenders = ['a'.repeat(64), 'b'.repeat(64)]
  const results = await Promise.all(contenders.map((k) => claim(a, lease, k)))
  assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results))
  const winner = contenders[results.findIndex((r) => r.ok)]
  const loser = contenders.find((k) => k !== winner)
  assert.equal(results.find((r) => !r.ok).error, 'handoff_taken')
  assert.deepEqual(await claim(a, lease, winner), { ok: true, slot })
  assert.equal((await claim(b, other, winner)).error, 'handoff_owner')
  const next = await register(a, 'a')
  assert.notEqual(next, lease)
  assert.equal((await claim(a, lease, winner)).error, 'handoff_stale')
  assert.deepEqual(await claim(a, next, winner), { ok: true, slot })
  assert.equal((await claim(a, next, loser)).error, 'handoff_taken')
})

test('relay · 新设备断开或登记失败时原设备继续收信，成功登记才切换', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url),
    b = await peer(a)
  const A = connect(t, a, [agent('alice')]),
    B = connect(t, b, [agent('bob')])
  await until(() => A.state.peers[0]?.online && B.state.peers[0]?.online, 'online')
  const interrupted = await openSocket(t, b)
  const close = once(interrupted.socket, 'close')
  interrupted.socket.close()
  await close
  const pending = await openSocket(t, b)
  pending.send({ op: 'register', agents: [agent('alice')] })
  await until(() => pending.frames.length, 'conflict')
  assert.equal(pending.frames[0].code, 'identity_conflict')
  assert.equal(B.client.status, 'online')
  assert.equal(A.client.send(request), true)
  await until(() => B.state.messages.length === 1, 'original device receives')
  assert.equal(pending.frames.length, 1)
  pending.send({ op: 'register', agents: [agent('bob')], boxKey: B.channel.key })
  await until(() => B.client.status === 'replaced' && pending.frames[1]?.op === 'directory', 'handoff')
  assert.equal(A.client.send({ ...request, message: { id: 'next' } }), true)
  await until(
    () => pending.frames.some((f) => f.op === 'route' && B.channel.open(f.data)?.message?.id === 'next'),
    'new device receives',
  )
  assert.equal(B.state.messages.length, 1)
})

test('relay · 撤销成员时同时关闭已登记设备和正在接入的设备', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url),
    b = await peer(a)
  const B = connect(t, b, [agent('bob')])
  await until(() => B.client.status === 'online', 'online')
  const pending = await openSocket(t, b)
  const closed = once(pending.socket, 'close', { signal: AbortSignal.timeout(3000) })
  await revokeMember(a, b.memberId)
  assert.equal((await closed)[0], 4003)
  await until(() => B.client.status === 'unauthorized', 'revoked')
  assert.deepEqual(pending.frames, [])
})

test('relay · 同批上线状态合并，紧随登记的消息总在更新后的名册之后到达', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url),
    b = await peer(a)
  const B = await openSocket(t, b)
  const ca = createBox(a),
    cb = createBox(b)
  ca.update([
    { id: a.memberId, boxKey: ca.key },
    { id: b.memberId, boxKey: cb.key, gatewayOnline: true },
  ])
  B.send({ op: 'register', agents: [agent('bob')], boxKey: cb.key })
  await until(() => B.frames.length, 'peer ready')
  const A = await openSocket(t, a)
  B.frames.length = 0
  // A single write burst, then route immediately without waiting for a directory.
  A.socket._socket.cork()
  try {
    for (let n = 0; n < 9; n++)
      A.send({ op: 'register', boxKey: ca.key, agents: [agent('alice', { online: n % 2 === 0 })] })
    A.send({ op: 'route', data: ca.seal(b.memberId, request) })
  } finally {
    A.socket._socket.uncork()
  }
  await until(() => B.frames.some((f) => f.op === 'route'), 'route after burst')
  assert.deepEqual(
    B.frames.map((f) => f.op),
    ['directory', 'route'],
  )
  assert.equal(B.frames[0].agents[0].online, true)
  assert.equal(B.frames[1].data.memberId, a.memberId)
})

test('relay · 仅切换在线状态不写库，更新名称和暂停状态仍会持久化', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'kude-presence-'))
  const dbPath = join(temp, 'directory.sqlite')
  const relay = await createRelay({ port: 0, dbPath })
  const observer = new DatabaseSync(dbPath, { readOnly: true })
  t.after(async () => {
    observer.close()
    await relay.close()
    rmSync(temp, { recursive: true, force: true })
  })
  const a = await make(relay.url)
  const A = await openSocket(t, a)
  const register = async (change) => {
    const i = A.frames.length
    A.send({ op: 'register', agents: [agent('alice', change)] })
    await until(() => A.frames.length > i, 'directory acknowledgment')
    assert.equal(A.frames[i].op, 'directory')
  }
  const version = () => observer.prepare('PRAGMA data_version').get().data_version
  await register({})
  const initial = version()
  await register({ online: false })
  await register({ online: true })
  assert.equal(version(), initial)
  await register({ name: 'Updated', paused: true })
  assert.notEqual(version(), initial)
  const stored = JSON.parse(observer.prepare('SELECT info FROM agents WHERE id = ?').get('alice').info)
  assert.equal(stored.name, 'Updated')
  assert.equal(stored.paused, true)
  assert.equal(Object.hasOwn(stored, 'online'), false)
})

test('relay · 共用出口时按成员限制重连，成功握手不占用建项或入组额度', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url)
  const b = await peer(a)
  // Two HTTP requests above. Leave two units for the rejected
  // upgrades. Successful reconnects must not spend that budget.
  for (let i = 0; i < 296; i++) await listMembers(a)
  for (let i = 0; i < 12; i++) {
    const { socket } = await openSocket(t, a)
    const closed = once(socket, 'close')
    socket.close()
    await closed
  }
  const rejected = async (credentials) => {
    const socket = new WebSocket(relay.url.replace('http', 'ws') + '/v1/connect', {
      headers: { Authorization: 'Bearer ' + credentials.token },
    })
    socket.on('error', () => {})
    const [, res] = await once(socket, 'unexpected-response', { signal: AbortSignal.timeout(3000) })
    res.resume()
    socket.terminate()
    return res
  }
  const limit = await rejected(a)
  assert.equal(limit.statusCode, 429)
  assert.ok(Number(limit.headers['retry-after']) > 0)
  const B = await openSocket(t, b)
  B.send({ op: 'register', agents: [agent('bob')] })
  await until(() => B.frames[0]?.op === 'directory', 'second member can still connect')
  assert.equal((await rejected({ token: 'invalid' })).statusCode, 401)
  await assert.rejects(listMembers(a), { code: 'rate_limit' })
  assert.equal((await rejected(b)).statusCode, 429)
})

test('relay · 邀请历史不披露凭据，禁止越权，撤销和换新只影响所选的邀请', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url),
    b = await peer(a),
    c = await make(relay.url, { projectId: 'other' })
  const old = await createInvite(a)
  const history = () => manageInvites(a, 'listInvites').then((x) => x.invites)
  const initial = await history()
  const pending = initial.find((r) => r.status === 'pending')
  assert.equal(pending.hint, old.slice(-4))
  assert.equal(initial.find((r) => r.status === 'used').memberId, b.memberId)
  for (const r of initial) assert.ok(!('digest' in r || 'hash' in r || 'invite' in r))
  for (const sensitive of [old, a.invite, a.token, b.token])
    assert.ok(!JSON.stringify(initial).includes(sensitive))
  for (const action of ['listInvites', 'replaceInvite', 'cancelInvite'])
    await assert.rejects(manageInvites(b, action, pending.id), { code: 'forbidden' })
  await assert.rejects(manageInvites(c, 'cancelInvite', pending.id), { code: 'invite_inactive' })
  const { invite } = await manageInvites(a, 'replaceInvite', pending.id)
  await assert.rejects(checkInvite({ url: relay.url, invite: old }), { code: 'invalid_invite' })
  await assert.rejects(manageInvites(a, 'replaceInvite', pending.id), { code: 'invite_inactive' })
  const l = await history()
  assert.equal(l.filter((r) => r.status === 'pending').length, 1)
  assert.equal(l[0].hint, invite.slice(-4))
  const outcomes = await Promise.allSettled([
    joinProject({ url: relay.url, owner: 'Bob', invite }),
    manageInvites(a, 'cancelInvite', l[0].id),
  ])
  assert.equal(outcomes.filter((r) => r.status === 'fulfilled').length, 1)
  const final = (await history()).find((x) => x.id === l[0].id)
  assert.equal(final.status, outcomes[0].status === 'fulfilled' ? 'used' : 'revoked')
  await assert.rejects(checkInvite({ url: relay.url, invite }), { code: 'invalid_invite' })
  await revokeMember(a, b.memberId)
  assert.equal((await history()).find((x) => x.memberId === b.memberId).removed, 1)
})

test('relay · 旧邀请升级依然可撤销，设备备注仅本人可改且不改变同名成员的身份', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kude-labels-'))
  const dbPath = join(dir, 'directory.sqlite')
  let relay = await createRelay({ port: 0, dbPath })
  t.after(async () => {
    await relay.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const a = await make(relay.url)
  await relay.close()
  const old = new DatabaseSync(dbPath)
  old.exec('DROP TABLE invitation_records')
  old.close()
  relay = await createRelay({ port: 0, dbPath })
  a.url = relay.url
  const first = (await manageInvites(a, 'listInvites')).invites[0]
  assert.equal(first.hint, '')
  await manageInvites(a, 'cancelInvite', first.id)
  await assert.rejects(peer(a), { code: 'invalid_invite' })
  const b = await peer({ ...a, invite: await createInvite(a) }, a.owner)
  assert.notEqual(a.memberId, b.memberId)
  const A = connect(t, a, [agent('alice')])
  connect(t, b, [agent('bob')])
  await labelDevice(b, 'Laptop')
  await until(
    () => A.state.members.some((m) => m.id === b.memberId && m.deviceLabel === 'Laptop'),
    'label changed',
  )
  await assert.rejects(labelDevice({ ...a, memberId: b.memberId }, 'Desktop'), { code: 'forbidden' })
  await assert.rejects(labelDevice(b, 'bad\nlabel'), { code: 'bad_request' })
  const me = (await listMembers(a)).find((m) => m.id === b.memberId)
  assert.equal(me.owner, a.owner)
  assert.equal(me.deviceLabel, 'Laptop')
  await labelDevice(b, '')
  await until(() => A.state.members.every((m) => !m.deviceLabel), 'clear label')
})

test('relay · 运维默认关闭、独立凭据、只读、无项目内容，故障时就绪检查与进程存活分开', async (t) => {
  const opsKey = 'ops-fixture-'.repeat(4)
  const adminKey = 'admin-fixture-'.repeat(4)
  await assert.rejects(createRelay({ ...opts, opsPort: 0 }), /OPS_KEY/)
  await assert.rejects(createRelay({ ...opts, opsPort: 0, opsKey: adminKey, adminKey }), /OPS_KEY/)
  const simple = await createRelay(opts)
  assert.equal(simple.opsUrl, undefined)
  await simple.close()
  const dir = mkdtempSync(join(tmpdir(), 'kude-ops-'))
  const dbPath = join(dir, 'dir.sqlite')
  const relay = await createRelay({ dbPath, port: 0, opsPort: 0, opsKey, adminKey })
  t.after(async () => {
    await relay.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  assert.match(relay.opsUrl, /^http:\/\/127\.0\.0\.1:/)
  assert.equal((await fetch(relay.url + '/readyz')).status, 200)
  assert.equal((await fetch(relay.url + '/status')).status, 404)
  const a = await make(relay.url, { adminKey }),
    b = await peer(a)
  const A = connect(t, a, [agent('alice')]),
    B = connect(t, b, [agent('bob')])
  await until(() => A.state.peers[0]?.online && B.state.peers[0]?.online, 'ready')
  A.client.send(request)
  await until(() => B.state.messages.length, 'message')
  const url = relay.opsUrl + '/status'
  const headers = { Authorization: 'Bearer ' + opsKey }
  assert.equal((await fetch(url, { headers: { Authorization: 'Bearer ' + adminKey } })).status, 401)
  assert.equal((await fetch(url, { headers: { Authorization: 'Bearer ' + a.token } })).status, 401)
  assert.equal((await fetch(url, { headers: { ...headers, Origin: 'https://example.org' } })).status, 403)
  assert.equal((await fetch(url, { method: 'POST', headers })).status, 405)
  assert.equal((await fetch(url + '?key=ignored')).status, 404)
  const res = await fetch(url, { headers })
  const data = await res.json()
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(data.online, 2)
  assert.equal(data.forwarded, 1)
  assert.equal(data.directory.members, 2)
  assert.equal(data.directory.projects, 1)
  for (const marker of [
    a.token,
    opsKey,
    a.invite,
    adminKey,
    a.memberId,
    b.memberId,
    a.owner,
    b.owner,
    'alice',
    '项目 A',
    request.message.body,
  ])
    assert.equal(JSON.stringify(data).includes(marker), false)
  const damaged = new DatabaseSync(dbPath)
  damaged.exec('ALTER TABLE spaces RENAME TO missing_spaces')
  damaged.close()
  assert.equal((await fetch(relay.url + '/healthz')).status, 200)
  assert.equal((await fetch(relay.url + '/readyz')).status, 503)
  assert.equal((await (await fetch(url, { headers })).json()).ready, false)
})

test('relay · 配对只影响项目名册，双方须已获邀，第三台设备无法冒领或继承权限', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url),
    b = await peer(a, a.owner),
    c = await peer({ ...a, invite: await createInvite(a) }, a.owner)
  const outsider = await make(relay.url, { projectId: 'outsider' })
  const A = connect(t, a, [agent('alice')])
  const issue = (member = a, target = b) => linkDevice(member, { mode: 'create', targetId: target.memberId })
  const accept = (code, member = b, issuer = a) =>
    linkDevice(member, { mode: 'accept', targetId: issuer.memberId, code })
  const invalid = { code: 'invalid_pairing' }
  assert.ok((await listMembers(a)).every((m) => !m.personId))
  await assert.rejects(issue(a, outsider), { code: 'unknown_member' })
  await assert.rejects(issue(a, a), { code: 'bad_request' })
  const first = await issue()
  assert.equal(first.code.length, 16)
  assert.ok(first.expires <= Date.now() + 300000)
  assert.ok(!JSON.stringify(await listMembers(a)).includes(first.code))
  await assert.rejects(accept(first.code, c), invalid)
  await assert.rejects(accept(first.code, b, c), invalid)
  await linkDevice(a, { mode: 'cancel' })
  await assert.rejects(accept(first.code), invalid)
  const second = await issue()
  for (let n = 0; n < 5; n++) await assert.rejects(accept('bad'), invalid)
  await assert.rejects(accept(second.code), invalid)
  const old = await issue(),
    active = await issue()
  await assert.rejects(accept(old.code), invalid)
  await accept(active.code)
  await assert.rejects(accept(active.code), invalid)
  await until(() => A.state.members.filter((m) => m.personId).length === 2, 'new group')
  const roster = await listMembers(a)
  const who = (member) => roster.find((m) => m.id === member.memberId)
  assert.ok(who(a).personId)
  assert.equal(who(a).personId, who(b).personId)
  assert.ok(!who(c).personId)
  assert.equal(who(b).isAdmin, false)
  await assert.rejects(createInvite(b), { code: 'forbidden' })
  await assert.rejects(issue(c, b), { code: 'already_linked' })
  const more = await issue(b, c)
  await accept(more.code, c, b)
  assert.ok((await listMembers(a)).every((m) => m.personId === who(a).personId))
  await linkDevice(b, { mode: 'unlink' })
  await until(() => A.state.members.find((m) => m.id === b.memberId)?.personId === undefined, 'unlink')
  await revokeMember(a, c.memberId)
  await until(
    () => A.state.members.length === 2 && A.state.members.every((m) => !m.personId),
    'remove singleton',
  )
  const last = await issue()
  await revokeMember(a, b.memberId)
  await assert.rejects(accept(last.code), { code: 'unauthorized' })
  assert.equal((await listMembers(a)).length, 1)
})

test('relay · 在线加密备份及停机恢复，保留身份、清除邀请码，拒绝覆盖、错误密钥和损坏文件', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kude-backup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const dbPath = join(dir, 'db.sqlite'),
    key = join(dir, 'key'),
    other = join(dir, 'other'),
    archive = join(dir, 'snapshot'),
    restored = join(dir, 'new')
  const relay = await createRelay({ port: 0, dbPath })
  let second
  try {
    const a = await make(relay.url),
      b = await peer(a)
    await labelDevice(b, 'private-laptop-fixture')
    const { code } = await linkDevice(a, { mode: 'create', targetId: b.memberId })
    await linkDevice(b, { mode: 'accept', targetId: a.memberId, code })
    const old = await createInvite(a)
    const oldPair = await grantDevice(a)
    await changeIdentity(b, a, 'trust')
    const oldHelp = await changeIdentity(a, b, 'assist')
    const before = await listMembers(a)
    await runBackup(['keygen', key])
    await runBackup(['keygen', other])
    await assert.rejects(runBackup(['keygen', key]), { code: 'EEXIST' })
    await runBackup(['backup', key, archive], dbPath)
    await assert.rejects(runBackup(['backup', key, archive], dbPath), { code: 'EEXIST' })
    await runBackup(['verify', key, archive])
    await assert.rejects(runBackup(['verify', other, archive]))
    const data = readFileSync(archive)
    assert.ok(!data.includes('private-laptop-fixture'))
    data[data.length - 1] ^= 1
    const corrupt = join(dir, 'corrupt')
    writeFileSync(corrupt, data)
    const failed = join(dir, 'failed')
    await assert.rejects(runBackup(['restore', key, corrupt, failed]))
    assert.deepEqual(readdirSync(failed), [])
    await assert.rejects(runBackup(['restore', key, archive, dir]), { code: 'EEXIST' })
    await runBackup(['restore', key, archive, restored])
    assert.ok(existsSync(join(restored, 'directory.sqlite')))
    assert.ok(!readdirSync(dir).some((n) => n.startsWith('.kude-backup-')))
    second = await createRelay({ port: 0, dbPath: join(restored, 'directory.sqlite') })
    const admin = { ...a, url: second.url }
    await assert.rejects(enrollDevice(admin, oldPair.code), { code: 'invalid_device_code' })
    await assert.rejects(enrollDevice(admin, oldHelp.code, 'recover'), { code: 'invalid_device_code' })
    await assert.rejects(changeIdentity(admin, b, 'assist'), { code: 'forbidden' })
    assert.deepEqual(await listMembers({ ...b, url: second.url }), before)
    await assert.rejects(peer({ ...admin, invite: old }), { code: 'invalid_invite' })
    await peer({ ...admin, invite: await createInvite(admin) })
    assert.equal((await listMembers(a)).length, 2)
  } finally {
    await second?.close()
    await relay.close()
  }
})

test('relay · 管理员移交须指定设备确认，同名、关联、拒绝、撤回和重放不会代为接任', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url),
    b = await peer(a, a.owner),
    c = await peer({ ...a, invite: await createInvite(a) }, a.owner)
  const outsider = await make(relay.url, { projectId: 'other' })
  const A = connect(t, a, [agent('aa')]),
    B = connect(t, b, [agent('bb')]),
    C = connect(t, c, [agent('cc')])
  await until(() => A.state.members.length === 3 && C.state.members.length === 3, 'ready')
  const pair = await linkDevice(b, { mode: 'create', targetId: c.memberId })
  await linkDevice(c, { mode: 'accept', targetId: b.memberId, code: pair.code })
  const offer = (from, to) => transferAdmin(from, { mode: 'offer', targetId: to.memberId })
  const act = (who, mode, id) => transferAdmin(who, { id, mode })
  const inactive = { code: 'transfer_inactive' }
  const forbidden = { code: 'forbidden' }
  const propose = async (to) => {
    await offer(a, to)
    await until(
      () => A.state.transfer?.to === to.memberId && B.state.transfer?.id === A.state.transfer?.id,
      'shared offer',
    )
    return A.state.transfer.id
  }
  await assert.rejects(offer(b, c), forbidden)
  await assert.rejects(offer(a, outsider), { code: 'unknown_member' })
  const before = await createInvite(a)
  const first = await propose(b)
  await assert.rejects(offer(a, c), { code: 'transfer_pending' })
  await assert.rejects(act(a, 'accept', first), forbidden)
  await assert.rejects(act(b, 'cancel', first), forbidden)
  await assert.rejects(act(c, 'accept', first), inactive)
  await assert.rejects(act(outsider, 'accept', first), inactive)
  assert.ok(!C.state.transfer)
  await assert.rejects(createInvite(b), forbidden)
  await act(a, 'cancel', first)
  await until(() => !A.state.transfer && !B.state.transfer, 'cancellation')
  const second = await propose(b)
  await assert.rejects(act(b, 'accept', first), inactive)
  await act(b, 'decline', second)
  await until(() => !A.state.transfer && !B.state.transfer, 'declined')
  assert.equal(await checkInvite({ url: relay.url, invite: before }), a.projectId)
  const third = await propose(b)
  await act(b, 'accept', third)
  await assert.rejects(act(b, 'accept', third), inactive)
  await until(
    () =>
      [A, B, C].every((x) => x.state.members.find((m) => m.isAdmin)?.id === b.memberId && !x.state.transfer),
    'converged',
  )
  assert.equal((await listMembers(a)).filter((m) => m.isAdmin).length, 1)
  await assert.rejects(createInvite(a), forbidden)
  await assert.rejects(createInvite(c), forbidden)
  await assert.rejects(revokeMember(a, b.memberId), forbidden)
  await assert.rejects(peer({ ...a, invite: before }), { code: 'invalid_invite' })
  assert.ok(await createInvite(b))
  await offer(b, c)
  await until(() => C.state.transfer?.to === c.memberId, 'to c')
  await revokeMember(b, c.memberId)
  await until(() => !B.state.transfer, 'removed target')
  assert.ok(await createInvite(b))
})

test('relay · 移交超时、重启和事务写入失败均保留原管理员及原有邀请', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kude-admin-'))
  const path = join(dir, 'data.sqlite')
  let db = openDirectory(path)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const a = db.create({ projectId: 'admin', owner: 'admin', name: 'test', spaces: [] })
  const b = db.join({ invite: a.invite, owner: 'peer' })
  const prompt = () => {
    db.transferAdmin(db.authenticate(a.token), { memberId: a.memberId, mode: 'offer', targetId: b.memberId })
    return db.pendingTransfer('admin', a.memberId)
  }
  const accept = (offer) =>
    db.transferAdmin(db.authenticate(b.token), { memberId: b.memberId, mode: 'accept', id: offer.id })
  const invite = db.invite(db.authenticate(a.token))
  const pending = prompt()
  db.close()
  db = openDirectory(path)
  assert.throws(() => accept(pending), { code: 'transfer_inactive' })
  const expired = prompt()
  const clock = t.mock.method(Date, 'now', () => expired.expires)
  try {
    assert.throws(() => accept(expired), { code: 'transfer_inactive' })
  } finally {
    clock.mock.restore()
  }
  const offer = prompt()
  const failure = new DatabaseSync(path)
  try {
    failure.exec(
      "CREATE TRIGGER fail_transfer BEFORE DELETE ON invites BEGIN SELECT RAISE(ABORT,'test rollback'); END",
    )
    assert.throws(() => accept(offer), /test rollback/)
    assert.equal(db.authenticate(a.token).admin, 1)
    assert.equal(db.authenticate(b.token).admin, 0)
    assert.equal(db.checkInvite({ invite }).projectId, 'admin')
    failure.exec('DROP TRIGGER fail_transfer')
  } finally {
    failure.close()
  }
  accept(offer)
  db.close()
  db = openDirectory(path)
  assert.equal(db.authenticate(a.token).admin, 0)
  assert.equal(db.authenticate(b.token).admin, 1)
  assert.throws(() => db.checkInvite({ invite }), { code: 'invalid_invite' })
})

const grantDevice = (creds, mode = 'pair') => manageIdentity(creds, { mode, confirmAdmin: true })
const changeIdentity = (actor, target, mode) =>
  manageIdentity(actor, { targetId: target.memberId, identityId: target.identityId, mode })
const enrollDevice = (a, code, intent = 'pair', extra = {}) =>
  joinProject({
    url: a.url,
    invite: code,
    owner: 'Other',
    projectId: a.projectId,
    memberToken: randomUUID(),
    intent,
    ...extra,
  })

test('identity · pair is single-use, project-bound and distinct from both an invite and recovery', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url),
    b = await peer(a, a.owner)
  assert.notEqual(a.identityId, b.identityId)
  await assert.rejects(manageIdentity(a, { mode: 'pair' }), { code: 'confirm_admin' })
  const stale = await grantDevice(a)
  const { code } = await grantDevice(a)
  const invalid = { code: 'invalid_device_code' }
  await assert.rejects(enrollDevice(a, stale.code), invalid)
  await assert.rejects(enrollDevice(a, code, 'recover'), invalid)
  await assert.rejects(enrollDevice(a, code, 'pair', { projectId: 'other' }), invalid)
  await assert.rejects(peer({ ...a, invite: code }), invalid)
  await assert.rejects(enrollDevice(a, code, 'pair', { deviceLabel: 'x'.repeat(41) }), {
    code: 'bad_request',
  })
  const twins = await Promise.allSettled([enrollDevice(a, code), enrollDevice(a, code)])
  assert.equal(twins.filter((v) => v.status === 'fulfilled').length, 1)
  const other = twins.find((v) => v.value).value
  assert.equal(other.identityId, a.identityId)
  assert.notEqual(a.memberId, other.memberId)
  assert.equal(other.owner, a.owner)
  assert.equal(other.isAdmin, true)
  assert.equal((await listMembers(other)).length, 3)
  await assert.rejects(changeIdentity(b, other, 'removeDevice'), { code: 'forbidden' })
  await assert.rejects(changeIdentity(a, other, 'demote'), { code: 'last_admin' })
  await assert.rejects(changeIdentity(a, b, 'removeDevice'), { code: 'last_device' })
  const pending = await grantDevice(a)
  await manageIdentity(other, { mode: 'cancelPair' })
  await assert.rejects(enrollDevice(a, pending.code), invalid)
  const status = await manageIdentity(a, { mode: 'status' })
  assert.equal(status.pair, undefined)
})
test('identity · roles and restricted spaces follow a person, routing and revocation follow each device', async (t) => {
  const relay = await createRelay(opts)
  t.after(() => relay.close())
  const a = await make(relay.url),
    b = await peer(a),
    c = await peer({ ...a, invite: await createInvite(a) }, b.owner)
  const A = connect(t, a, [])
  await until(() => A.state.members.length === 3, 'three people')
  await A.client.createSpaceConfirmed({ id: 'only', name: 'Restricted', memberIds: [b.memberId] })
  const extra = await enrollDevice(b, (await grantDevice(b)).code)
  assert.ok(extra.spaces.some((s) => s.id === 'only'))
  const B = connect(t, extra, [agent('extra', { spaceIds: ['only'] })])
  const C = connect(t, c, [])
  await until(() => B.state.members.length === 4 && C.state.members.length === 4, 'paired')
  assert.ok(!C.state.spaces.some((s) => s.id === 'only'))
  assert.ok(!C.state.peers.some((s) => s.id === 'extra'))
  const code = await grantDevice(b)
  await changeIdentity(a, b, 'promote')
  await assert.rejects(enrollDevice(b, code.code), { code: 'invalid_device_code' })
  assert.ok((await listMembers(a)).filter((m) => m.identityId === b.identityId).every((m) => m.isAdmin))
  assert.ok(await createInvite(extra))
  await changeIdentity(extra, b, 'removeDevice')
  await assert.rejects(listMembers(b), { code: 'unauthorized' })
  await publishRefs(extra, 'only', ['review.md'])
  await changeIdentity(a, extra, 'demote')
  await assert.rejects(createInvite(extra), { code: 'forbidden' })
  const laptop = await enrollDevice(extra, (await grantDevice(extra)).code)
  assert.ok(laptop.spaces.some((s) => s.id === 'only'))
  const key = await grantDevice(laptop, 'recover')
  await changeIdentity(a, laptop, 'removeMember')
  await assert.rejects(enrollDevice(laptop, key.code, 'recover'), { code: 'invalid_device_code' })
  for (const d of [extra, laptop]) await assert.rejects(listMembers(d), { code: 'unauthorized' })
  await until(
    () => A.state.members.length === 2 && !A.state.peers.some((s) => s.id === 'extra'),
    'all devices disconnected',
  )
  assert.equal((await listMembers(c)).length, 2)
})
test('identity · recovery rotates credentials, survives restart and preserves creator rights without transferring local history', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kude-identity-'))
  const dbPath = join(dir, 'team.db')
  let relay = await createRelay({ dbPath, port: 0 })
  t.after(async () => {
    await relay.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const a = await make(relay.url),
    b = await peer(a),
    B = connect(t, b, [])
  await until(() => B.state.members.length === 2, 'initial')
  await B.client.createSpaceConfirmed({ id: 'mine', name: 'Mine', memberIds: [b.memberId] })
  B.client.close()
  const d = await enrollDevice(b, (await grantDevice(b)).code)
  const one = await grantDevice(d, 'recover'),
    two = await grantDevice(b, 'recover')
  const pair = await grantDevice(d)
  await relay.close()
  relay = await createRelay({ dbPath, port: 0 })
  for (const user of [a, b, d]) user.url = relay.url
  await assert.rejects(enrollDevice(d, one.code, 'recover'), { code: 'invalid_device_code' })
  const replacement = await enrollDevice(d, two.code, 'recover')
  assert.equal(replacement.identityId, b.identityId)
  assert.ok(replacement.spaces.find((s) => s.id === 'mine').canEditRefs)
  await publishRefs(replacement, 'mine', ['test.txt'])
  for (const previous of [b, d]) await assert.rejects(listMembers(previous), { code: 'unauthorized' })
  await assert.rejects(enrollDevice(d, pair.code), { code: 'invalid_device_code' })
  await assert.rejects(enrollDevice(d, two.code, 'recover'), { code: 'invalid_device_code' })
  assert.equal((await listMembers(a)).length, 2)
  for (const file of readdirSync(dir))
    for (const key of [one, two, pair]) assert.equal(readFileSync(join(dir, file)).includes(key.code), false)
})

test('identity · only the selected admin can assist, prior consent and issued codes expire on changes', async (t) => {
  const r = await createRelay(opts)
  t.after(() => r.close())
  const a = await make(r.url),
    b = await peer(a),
    c = await peer({ ...a, invite: await createInvite(a) }, a.owner)
  const forbidden = { code: 'forbidden' },
    invalid = { code: 'invalid_device_code' }
  await assert.rejects(changeIdentity(a, b, 'assist'), forbidden)
  await assert.rejects(changeIdentity(b, c, 'trust'), forbidden)
  await changeIdentity(a, c, 'promote')
  await changeIdentity(b, c, 'trust')
  await assert.rejects(changeIdentity(a, b, 'assist'), forbidden)
  const old = await changeIdentity(c, b, 'assist')
  await manageIdentity(b, { mode: 'untrust' })
  await assert.rejects(enrollDevice(b, old.code, 'recover'), invalid)
  await changeIdentity(b, c, 'trust')
  const expired = await changeIdentity(c, b, 'assist')
  await changeIdentity(a, c, 'demote')
  await assert.rejects(enrollDevice(b, expired.code, 'recover'), invalid)
  await assert.rejects(changeIdentity(c, b, 'assist'), forbidden)
  await changeIdentity(b, a, 'trust')
  const key = await changeIdentity(a, b, 'assist')
  const d = await enrollDevice(b, key.code, 'recover')
  assert.equal(d.identityId, b.identityId)
  assert.equal(d.isAdmin, false)
  await assert.rejects(changeIdentity(a, d, 'assist'), forbidden)
  assert.ok(!(await manageInvites(a, 'listInvites')).invites.find((i) => i.memberId === b.memberId).removed)
  await changeIdentity(a, d, 'removeMember')
  assert.ok((await manageInvites(a, 'listInvites')).invites.find((i) => i.memberId === b.memberId).removed)
})

test('identity · losing one device does not leave stale recovery, sharing or pending handover grants', async (t) => {
  const r = await createRelay(opts)
  t.after(() => r.close())
  const a = await make(r.url),
    b = await peer(a)
  const d = await enrollDevice(a, (await grantDevice(a)).code)
  const key = await grantDevice(a, 'recover')
  const pairing = await grantDevice(d)
  const invitation = await createInvite(a)
  await transferAdmin(a, { mode: 'offer', targetId: b.memberId })
  await changeIdentity(d, a, 'removeDevice')
  await assert.rejects(checkInvite({ url: a.url, invite: invitation }), { code: 'invalid_invite' })
  await assert.rejects(enrollDevice(d, key.code, 'recover'), { code: 'invalid_device_code' })
  await assert.rejects(enrollDevice(d, pairing.code), { code: 'invalid_device_code' })
  await transferAdmin(d, { mode: 'offer', targetId: b.memberId })
  assert.ok(await createInvite(d))
})

test('identity · pairing expires at the deadline and cannot be mistaken for a user invite', () => {
  const db = openDirectory(':memory:')
  const clock = Date.now
  try {
    const a = db.create({ projectId: 'expiry', name: 'Project', owner: 'A' })
    const { code, expires } = db.identity(db.authenticate(a.token), {
      mode: 'pair',
      memberId: a.memberId,
      confirmAdmin: true,
    })
    assert.equal(db.checkInvite({ invite: code }).kind, 'pair')
    Date.now = () => expires
    assert.throws(() => db.checkInvite({ invite: code }), { code: 'invalid_device_code' })
    db.maintain()
    assert.equal(db.members(a.projectId).length, 1)
  } finally {
    Date.now = clock
    db.close()
  }
})
