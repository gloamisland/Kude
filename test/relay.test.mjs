import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createRelay } from '../relay/server.mjs'
import {
  checkInvite,
  createProject,
  resumeProject,
  createInvite,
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
  const state = { peers: [], spaces: [], members: [], messages: [], errors: [], statuses: [] }
  const client = connectRelay({
    credentials,
    agents,
    onStatus: (s) => state.statuses.push(s),
    onRoster: (peers) => {
      state.peers = peers
    },
    onSpaces: (s) => {
      state.spaces = s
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
  return { state, client }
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
  await assert.rejects(publishGit(b, git), { code: 'forbidden' })
  await assert.rejects(publishRefs(b, 'ab', refs), { code: 'refs_forbidden' })
  await publishGit(a, { ...git, password: 'must-not-leak' })
  await publishRefs(a, 'ab', [...refs, refs[0]])
  await until(
    () => B.state.git?.remote === git.remote && B.state.spaces[0]?.refs.length === 2,
    'remote suggestions',
  )
  assert.deepEqual(B.state.git, git)
  assert.deepEqual(B.state.spaces[0].refs, refs)
  const c = await peer({ ...a, invite: await createInvite(a) }, 'Chen')
  assert.deepEqual(c.git, git)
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
    assert.equal(res.status, 400)
  }
  for (const remote of [
    'ssh://git@code.example.org:2222/team/repo.git',
    'git@code.example.org:team/repo.git',
  ]) {
    await publishGit(a, { ...git, remote })
    await until(() => B.state.git?.remote === remote, 'SSH repository alias')
  }
  await publishGit(a, null)
  await publishRefs(a, 'ab', [])
  await until(
    () => B.state.git === null && !B.state.spaces.find((s) => s.id === 'ab')?.refs.length,
    'withdrawal',
  )
})
