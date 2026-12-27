import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { Store, answerSQL } from '../gateway/db.mjs'
import { Router } from '../gateway/routing.mjs'

const person = (id, local = false, extra = {}) => ({
  id,
  local,
  owner: id,
  name: id,
  host: 'Codex',
  spaceIds: ['s'],
  gatewayOnline: true,
  memberId: local ? undefined : 'member-' + id,
  ...extra,
})
const project = { id: 'p', humanId: 'me', spaces: [{ id: 's' }, { id: 'second' }] }
const send = (router, extra = {}) =>
  router.send('me', { kind: 'ask', spaceId: 's', body: '金额单位？', to: 'B', ...extra })
const wire = (type, id, extra = {}) => ({
  type,
  id,
  from: 'B',
  memberId: 'member-B',
  to: 'me',
  spaceId: 's',
  read: false,
  ...extra,
})
function fixture(t, legacy = false) {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-queue-'))
  if (legacy) {
    const v1 = new DatabaseSync(join(dir, 'workspace.sqlite'))
    v1.exec(`CREATE TABLE messages(project TEXT,id TEXT,data TEXT,PRIMARY KEY(project,id));
      CREATE TABLE deliveries(project TEXT,id TEXT,target TEXT,state TEXT,PRIMARY KEY(project,id,target));`)
    v1.prepare('INSERT INTO messages VALUES(?,?,?)').run(
      'p',
      'legacy',
      JSON.stringify({
        id: 'legacy',
        from: 'me',
        to: 'B',
        body: 'v1',
        kind: 'ask',
        spaceId: 's',
        createdAt: 1,
      }),
    )
    v1.prepare('INSERT INTO deliveries VALUES(?,?,?,?)').run('p', 'legacy', 'B', 'queued')
    v1.close()
  }
  const f = {
    packets: [],
    roster: [person('me', true, { host: 'Human' }), person('local', true), person('B'), person('C')],
  }
  const link = {
    status: 'online',
    send(frame) {
      f.packets.push(frame)
      return true
    },
  }
  f.reopen = () => {
    f.db?.close()
    f.db = new Store(dir)
    f.router = new Router(
      f.db,
      project,
      () => link,
      () => f.roster,
    )
  }
  f.reopen()
  t.after(() => {
    f.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return f
}

test('delivery · v0.1 migration, persists attempts, retries exact address, cancel does not unsend', (t) => {
  const f = fixture(t, true)
  f.router.flush()
  assert.equal(f.packets[0].message.id, 'legacy')
  f.reopen()
  assert.equal(f.router.details('legacy').recipients[0].attempts, 1)
  f.router.retry('legacy', 'B')
  assert.equal(f.packets.length, 2)
  assert.equal(f.router.cancel('legacy', 'B').status, 'cancelled')
  assert.throws(() => f.router.retry('legacy'))
  // A valid late receipt reflects a packet that was already in flight.
  f.router.receive(wire('receipt', 'legacy'))
  assert.equal(f.router.details('legacy').status, 'delivered')
  const peer = f.roster.find((a) => a.id === 'B')
  peer.gatewayOnline = false
  const msg = send(f.router)
  f.router.receive(wire('receipt', msg.id, { read: true }))
  const details = f.router.details(msg.id)
  assert.equal(details.status, 'queued')
  assert.equal(details.recipients[0].canCancel, true)
  assert.equal(details.recipients[0].canRetry, false)
  f.roster = f.roster.filter((a) => a.id !== 'B')
  assert.match(f.router.details(msg.id).recipients[0].reason, /已退出|撤销/)
  f.router.cancel(msg.id)
  f.roster.push({ ...peer, gatewayOnline: true })
  f.reopen()
  f.router.flush(true)
  assert.equal(f.db.history('p').at(-1).delivery.cancelled, 1)
  assert.equal(f.packets.length, 2)
})

test('delivery · 旧版停投遗留的补充不会阻塞队列，迟到的原消息回执可以解除暂停', (t) => {
  const f = fixture(t)
  const parent = send(f.router)
  const peer = f.roster.find((a) => a.id === 'B')
  peer.gatewayOnline = false
  const replies = Array.from({ length: 25 }, () =>
    send(f.router, { kind: 'reply', parentId: parent.id, body: '补充说明' }),
  )
  // An older client cancelled just the parent after the first attempt.
  f.db.mark('p', parent.id, peer.id, 'cancelled')
  const next = send(f.router, { body: '另一件事' })
  f.reopen()
  f.packets = []
  peer.gatewayOnline = true
  f.router.flush(true)
  assert.deepEqual(
    f.packets.map((p) => p.message.id),
    [next.id],
  )
  const id = replies[0].id
  const blocked = f.router.details(id).recipients[0]
  assert.equal(blocked.attempts, 0)
  assert.equal(blocked.canRetry, false)
  assert.equal(blocked.canCancel, true)
  assert.match(blocked.reason, /原消息已停止/)
  assert.equal(f.db.openItems('p', ['me'], 'me').find((m) => m.id === id).delivery.blocked, 1)
  assert.throws(() => f.router.retry(id))
  f.router.cancel(replies[1].id)
  f.router.receive(wire('receipt', parent.id))
  assert.equal(f.router.details(parent.id).status, 'delivered')
  f.router.flush()
  assert.equal(f.packets[1].message.id, id)
  assert.equal(f.router.details(id).recipients[0].blocked, undefined)
  assert.equal(f.router.details(replies[1].id).status, 'cancelled')
  assert.ok(!f.packets.some((p) => p.message.id === replies[1].id))
})

test('reply_if_open · 远端身份变化时拒答，回执写入失败时整笔回滚，重启后投递一次', (t) => {
  const f = fixture(t)
  const id = 'remote-ask'
  f.router.receive(
    wire('message', id, {
      to: 'local',
      wantConfirm: true,
      message: { id, from: 'B', to: 'local', spaceId: 's', kind: 'ask', body: '请核实' },
    }),
  )
  f.packets = []
  const sender = f.roster.find((a) => a.id === 'B')
  const reply = () => f.router.replyIfOpen('local', id, '已确认')
  sender.memberId = 'another-member'
  assert.throws(reply, /权限已变化/)
  sender.memberId = 'member-B'
  const fail = t.mock.method(f.db, 'enqueueReceipt', () => {
    throw Error('模拟无法写入回执')
  })
  assert.throws(reply, /模拟无法写入回执/)
  fail.mock.restore()
  assert.equal(f.db.delivery('p', id, 'local'), 'delivered')
  assert.equal(f.db.answer('p', id), null)
  assert.equal(f.db.history('p').length, 1)
  assert.deepEqual(f.packets, [])
  sender.gatewayOnline = false
  const result = reply()
  assert.equal(f.router.details(result.id).status, 'queued')
  f.reopen()
  assert.throws(reply, /已有答复/)
  sender.gatewayOnline = true
  f.router.flush(true)
  assert.equal(f.packets.length, 2)
  assert.equal(f.packets[0].type, 'receipt')
  assert.equal(f.packets[0].read, true)
  assert.equal(f.packets[1].message.id, result.id)
  assert.equal(f.packets[1].message.parentId, id)
  assert.equal(f.packets[1].to, 'B')
})

test('delivery · older or duplicate receipts cannot regress; read receipt survives sender outage', (t) => {
  const f = fixture(t)
  const { router: r } = f
  const msg = send(r)
  r.receive(wire('receipt', msg.id, { memberId: 'member-C', read: true }))
  assert.equal(r.details(msg.id).status, 'queued')
  r.receive(wire('receipt', msg.id, { read: true }))
  r.receive(wire('receipt', msg.id))
  assert.equal(r.details(msg.id).status, 'read')
  const incoming = wire('message', 'a', {
    wantConfirm: true,
    message: { id: 'a', kind: 'ask', spaceId: 's', from: 'B', to: 'me', body: '问' },
  })
  r.receive(incoming)
  r.receive(incoming)
  r.receive({ ...incoming, message: { ...incoming.message, body: 'changed' } })
  assert.deepEqual(
    f.db.inbox('p', 'me').map((m) => m.body),
    ['问'],
  )
  f.roster.find((a) => a.id === 'B').gatewayOnline = false
  r.markRead(f.roster[0], 'a')
  r.receive(wire('confirmed', 'a', { read: false }))
  f.packets = []
  f.reopen()
  f.roster.find((a) => a.id === 'B').gatewayOnline = true
  f.router.flush(true)
  assert.equal(f.packets.length, 1)
  assert.deepEqual(f.packets[0], {
    type: 'receipt',
    from: 'me',
    to: 'B',
    id: 'a',
    spaceId: 's',
    read: true,
    wantConfirm: true,
  })
  f.router.receive(wire('confirmed', 'a', { read: true }))
  assert.equal(f.db.due('p', Date.now() + 500000), false)
})

test('handoff · only the addressed peer or its human can claim, and older receipts cannot override it', (t) => {
  const f = fixture(t)
  const { router: r } = f
  f.roster.push(
    person('humanB', false, { host: 'Human', memberId: 'member-B' }),
    person('agentB', false, { memberId: 'member-B' }),
    person('humanC', false, { host: 'Human', memberId: 'member-C' }),
  )
  const { id } = send(r)
  for (const acceptedBy of ['humanC', 'agentB', 'me', 'absent', true]) {
    r.receive(wire('receipt', id, { acceptedBy, read: true }))
  }
  r.receive(wire('receipt', id, { acceptedBy: 'B', memberId: 'member-C', read: true }))
  assert.equal(r.details(id).status, 'queued')
  assert.equal(r.details(id).acceptedBy, undefined)
  r.receive(wire('receipt', id, { acceptedBy: 'humanB', acceptedAt: 1, wantConfirm: true }))
  const { acceptedAt } = r.details(id)
  assert.ok(acceptedAt > 1)
  assert.equal(r.details(id).status, 'delivered')
  assert.equal(f.packets.at(-1).acceptedBy, 'humanB')
  r.receive(wire('receipt', id, { acceptedBy: 'B' }))
  r.receive(wire('receipt', id, { acceptedBy: 'humanB', read: true }))
  r.receive(wire('receipt', id))
  assert.equal(r.details(id).status, 'read')
  assert.equal(r.details(id).acceptedBy, 'humanB')
  assert.equal(r.details(id).acceptedAt, acceptedAt)
  const post = send(r, { kind: 'post', to: '*' })
  r.receive(wire('receipt', post.id, { acceptedBy: 'B' }))
  assert.equal(f.db.get('p', post.id).acceptedBy, undefined)
})

test('handoff · stale confirmations never clear a new acceptance, cancelling the only answer reopens the ask', (t) => {
  const f = fixture(t)
  const id = 'remote-question'
  const incoming = wire('message', id, {
    to: 'local',
    wantConfirm: true,
    message: {
      id,
      kind: 'ask',
      spaceId: 's',
      from: 'B',
      to: 'local',
      body: '确认一下',
      acceptedBy: 'B',
      acceptedAt: 1,
    },
  })
  f.router.receive(incoming)
  assert.equal(f.db.get('p', id).acceptedBy, undefined)
  const peer = f.roster.find((a) => a.id === 'B')
  peer.gatewayOnline = false
  const accepted = f.router.accept('me', id)
  f.router.receive(wire('confirmed', id, { to: 'local' }))
  f.router.receive(wire('confirmed', id, { to: 'local', acceptedBy: 'local' }))
  f.reopen()
  peer.gatewayOnline = true
  f.router.flush(true)
  assert.equal(f.packets.at(-1).acceptedBy, 'me')
  assert.equal(f.packets.at(-1).from, 'local')
  assert.equal(f.packets.at(-1).read, false)
  f.router.receive(wire('confirmed', id, { to: 'local', acceptedBy: 'me' }))
  assert.equal(f.db.due('p', Date.now() + 500000), false)
  peer.gatewayOnline = false
  const reply = send(f.router, { kind: 'reply', parentId: id })
  assert.equal(f.router.details(id).answerId, reply.id)
  const update = send(f.router, { kind: 'reply', parentId: id, body: '更正未发出' })
  assert.equal(f.router.details(id).latestAnswerId, update.id)
  assert.equal(
    f.db.exchanges('p', 'local', ['s'], 'me', 'received', null).items[0].latestAnswer.status,
    'queued',
  )
  f.router.cancel(update.id)
  assert.equal(f.router.details(id).latestAnswerId, undefined)
  assert.equal(f.router.details(id).answerId, reply.id)
  assert.equal(f.db.answeredItems('p', ['local']).length, 1)
  f.router.cancel(reply.id)
  assert.equal(f.router.details(id).answerId, undefined)
  assert.equal(f.db.answeredItems('p', ['local']).length, 0)
  assert.equal(f.db.openItems('p', ['local'], 'me')[0].acceptedAt, accepted.acceptedAt)
})

test('delivery · 移除对端会话后只接受原成员本人发来的补充或答复，不能凭同名身份接管', (t) => {
  const f = fixture(t)
  const outbound = send(f.router)
  const incoming = (id) =>
    wire('message', id, {
      to: 'me',
      message: { id, kind: 'ask', from: 'B', to: 'me', spaceId: 's', body: '请核实' },
    })
  f.router.receive(incoming('incoming'))
  // Simulate a pre-binding incoming record. Without a current participant
  // or an original member id, do not infer ownership from the person's name.
  f.db.put('p', incoming('legacy').message)
  f.db.deliver('p', 'legacy', 'me', 'delivered')
  f.roster.splice(
    f.roster.findIndex((r) => r.id === 'B'),
    1,
  )
  const sameName = { name: '小陈', owner: '小陈' }
  f.roster.push(
    person('original-owner', false, { ...sameName, host: 'Human', memberId: 'member-B' }),
    person('other-owner', false, { ...sameName, host: 'Human', memberId: 'member-C' }),
    person('new-agent', false, { ...sameName, memberId: 'member-B' }),
  )
  f.reopen()
  function sendReply(from, parentId) {
    const id = from + '-' + parentId
    const memberId = f.roster.find((r) => r.id === from).memberId
    f.router.receive(
      wire('message', id, {
        from,
        memberId,
        message: { id, from, to: 'me', kind: 'reply', parentId, spaceId: 's', body: '已核实' },
      }),
    )
    return f.db.get('p', id)
  }
  for (const parentId of [outbound.id, 'incoming']) {
    assert.equal(sendReply('other-owner', parentId), undefined)
    assert.equal(sendReply('new-agent', parentId), undefined)
    assert.equal(sendReply('original-owner', parentId).from, 'original-owner')
  }
  assert.equal(sendReply('original-owner', 'legacy'), undefined)
  f.roster.find((r) => r.id === 'original-owner').spaceIds = []
  const before = f.packets.length
  sendReply('original-owner', outbound.id)
  assert.equal(f.packets.length, before, '不再属于空间时不确认重复消息')
})

test('delivery · 回执到达前补充保持零次投递，首个回执立即放行且重复确认不会重发', (t) => {
  const f = fixture(t)
  const parent = send(f.router)
  const follow = send(f.router, { kind: 'reply', parentId: parent.id, body: '补充说明' })
  const other = send(f.router, { body: '不同讨论' })
  const before = f.router.details(follow.id).recipients[0]
  assert.equal(before.attempts, 0)
  assert.equal(before.canRetry, false)
  assert.match(before.reason, /等待原消息送达/)
  assert.deepEqual(
    f.packets.map((p) => p.message.id),
    [parent.id, other.id],
  )
  f.router.receive(wire('receipt', parent.id, { memberId: 'member-C' }))
  assert.equal(f.packets.length, 2)
  f.router.receive(wire('receipt', parent.id, { read: true }))
  assert.equal(f.packets[2].message.id, follow.id)
  f.router.receive(wire('receipt', parent.id))
  assert.equal(f.packets.length, 3)
  assert.equal(f.router.details(follow.id).recipients[0].attempts, 1)
})

test('delivery · 接手人更正按原讨论等待前一条，不能通过重试插队，停投后立即放行', (t) => {
  const f = fixture(t)
  const parentId = 'request-from-B'
  f.router.receive(
    wire('message', parentId, {
      to: 'local',
      message: { id: parentId, kind: 'ask', from: 'B', to: 'local', spaceId: 's', body: '重试返回什么？' },
    }),
  )
  const first = f.router.replyIfOpen('local', parentId, '201')
  const follow = (body) => send(f.router, { kind: 'reply', parentId, body })
  f.packets = []
  const second = follow('更正为 200')
  const third = follow('重试不新增记录')
  const waiting = () => f.router.details(second.id).recipients[0]
  assert.equal(waiting().attempts, 0)
  assert.equal(waiting().canRetry, false)
  assert.match(waiting().reason, /较早的回复/)
  assert.throws(() => f.router.retry(second.id), /尚未就绪/)
  const independent = send(f.router)
  assert.deepEqual(
    f.packets.map((p) => p.message.id),
    [independent.id],
  )
  f.reopen()
  f.router.flush(true)
  assert.deepEqual(
    f.packets.slice(1).map((p) => p.message.id),
    [first.id, independent.id],
  )
  f.router.cancel(first.id)
  assert.equal(f.packets.at(-1).message.id, second.id)
  assert.equal(waiting().attempts, 1)
  const n = f.packets.length
  f.router.receive(wire('receipt', first.id, { to: 'local' }))
  assert.equal(f.packets.length, n)
  f.router.receive(wire('receipt', second.id))
  assert.equal(f.packets.at(-1).message.id, third.id)
})

test('delivery · 群聊内只有同一发件人给同一收件人的连续回复等待前一条', (t) => {
  const f = fixture(t)
  const post = send(f.router, { kind: 'post', to: '*' })
  const confirm = (id, from) => f.router.receive(wire('receipt', id, { from, memberId: 'member-' + from }))
  confirm(post.id, 'B')
  confirm(post.id, 'C')
  const reply = (from) =>
    f.router.send(from, { kind: 'reply', parentId: post.id, spaceId: 's', to: '*', body: '回复' })
  const first = reply('me')
  confirm(first.id, 'C')
  f.packets = []
  const second = reply('me')
  const independent = reply('local')
  const sentTo = (id) => f.packets.filter((p) => p.message.id === id).map((p) => p.to)
  assert.deepEqual(sentTo(second.id), ['C'])
  assert.deepEqual(sentTo(independent.id), ['B', 'C'])
  const queued = f.router.details(second.id).recipients.find((r) => r.target === 'B')
  assert.equal(queued.canRetry, false)
  assert.equal(queued.canCancel, true)
  confirm(first.id, 'B')
  assert.deepEqual(sentTo(second.id), ['C', 'B'])
})

test('delivery · private replies require original participants or their own human; posts freeze audience', (t) => {
  const f = fixture(t)
  const { router: r } = f
  const msg = send(r)
  f.roster.push(
    person('humanB', false, { host: 'Human', memberId: 'member-B' }),
    person('agentB', false, { memberId: 'member-B' }),
    person('humanC', false, { host: 'Human', memberId: 'member-C' }),
  )
  for (const from of ['humanC', 'agentB', 'humanB']) {
    const id = 'answer-' + from
    r.receive(
      wire('message', id, {
        from,
        memberId: f.roster.find((a) => a.id === from).memberId,
        message: { id, from, to: 'me', kind: 'reply', body: '分', spaceId: 's', parentId: msg.id },
      }),
    )
  }
  assert.deepEqual(
    f.db.inbox('p', 'me').map((m) => m.from),
    ['humanB'],
  )
  const post = send(r, { kind: 'post', to: '*' })
  f.roster.push(person('late'), person('late-local', true))
  f.roster.find((a) => a.id === 'C').spaceIds = []
  f.packets = []
  const reply = send(r, { kind: 'reply', to: '*', parentId: post.id })
  const ids = r.details(reply.id).recipients.map((row) => row.target)
  assert.ok(ids.includes('B') && ids.includes('local'))
  for (const id of ['late', 'late-local', 'C']) assert.ok(!ids.includes(id))
  const forged = {
    id: 'no',
    from: 'late',
    to: '*',
    parentId: post.id,
    spaceId: 's',
    body: 'x',
    kind: 'reply',
  }
  r.receive(wire('message', 'no', { from: 'late', memberId: 'member-late', message: forged }))
  assert.equal(f.db.get('p', 'no'), undefined)
  // B's post was addressed only to B and me. A local Agent wasn't a recipient.
  const fromB = { id: 'bpost', spaceId: 's', from: 'B', to: '*', kind: 'post', body: 'example' }
  r.receive(wire('message', 'bpost', { audience: ['B', 'me'], message: fromB }))
  r.receive(wire('message', 'bpost', { to: 'late-local', message: fromB }))
  assert.equal(f.db.delivery('p', 'bpost', 'late-local'), undefined)
  const response = send(r, { kind: 'reply', to: '*', parentId: 'bpost' })
  assert.deepEqual(
    r.details(response.id).recipients.map((row) => row.target),
    ['B'],
  )
  assert.throws(() =>
    r.send('local', { kind: 'reply', to: '*', parentId: 'bpost', spaceId: 's', body: 'outsider' }),
  )
})

test('delivery · 连续新消息不饿死超时项，手动重试在限流和重启后仍优先且不绕过排序', (t) => {
  const f = fixture(t)
  const link = f.router.relay()
  const initial = send(f.router)
  const manual = send(f.router)
  const throttled = t.mock.method(link, 'send', () => false)
  const newer = Array.from({ length: 25 }, () => send(f.router))
  const blocked = send(f.router, { kind: 'reply', parentId: manual.id })
  assert.throws(() => f.router.retry(blocked.id), /尚未就绪/)
  const waiting = f.router.retry(manual.id).recipients[0]
  assert.equal(waiting.attempts, 1)
  assert.equal(waiting.nextAttemptAt, null)
  throttled.mock.restore()
  f.reopen()
  f.packets = []
  f.router.flush(true)
  const sent = () => f.packets.map((p) => p.message.id)
  assert.deepEqual(sent(), [manual.id, initial.id, ...newer.slice(0, 18).map((m) => m.id)])
  assert.equal(f.router.details(manual.id).recipients[0].attempts, 2)
  assert.equal(f.router.details(blocked.id).recipients[0].attempts, 0)
  f.router.receive(wire('receipt', manual.id))
  assert.equal(sent().at(-1), blocked.id)
  assert.equal(f.packets.filter((p) => p.message.id === manual.id).length, 1)
})

test('delivery · offline backlogs cannot starve a live target or bind to a different member', (t) => {
  const f = fixture(t)
  const b = f.roster.find((a) => a.id === 'B')
  b.gatewayOnline = false
  for (let i = 0; i < 48; i++) send(f.router)
  const id = send(f.router, { to: 'C' }).id
  assert.deepEqual(
    f.packets.map((x) => x.message.id),
    [id],
  )
  f.router.receive(wire('receipt', id, { from: 'C', memberId: 'member-C' }))
  b.gatewayOnline = true
  b.memberId = 'not-the-owner'
  f.router.flush(true)
  assert.equal(f.packets.length, 1)
  b.memberId = 'member-B'
  f.router.flush()
  assert.equal(f.packets.length, 21)
  f.router.flush()
  f.router.flush()
  assert.equal(new Set(f.packets.map((x) => x.message.id)).size, 49)
  const now = Date.now()
  assert.equal(f.db.due('p', now), false)
  f.db.enqueueReceipt('p', 'ack', 'me', 'B', 's', true, true)
  f.db.pruneReceipts('p', f.roster)
  assert.ok(f.db.due('p', now))
  f.db.pruneReceipts(
    'p',
    f.roster.filter((a) => a.id !== 'B'),
  )
  assert.equal(f.db.due('p', now), false)
})

test('delivery · SQL pages, space cursors, filtered inbox and old threads beyond the newest 1000', (t) => {
  const { db } = fixture(t)
  db.tx(() => {
    for (let i = 1; i <= 1210; i++) {
      const id = 'm' + i,
        spaceId = i % 2 ? 's' : 'second'
      db.put('p', {
        id,
        from: i === 3 ? 'me' : 'B',
        to: 'local',
        spaceId,
        kind: i === 5 ? 'reply' : 'ask',
        parentId: i === 5 ? 'm1' : null,
        createdAt: 1211 - i,
        body: id,
      })
      db.deliver('p', id, 'local', i === 3 ? 'read' : 'delivered')
    }
  })
  assert.deepEqual(db.spaceCounts('p'), { s: 605, second: 605 })
  const recent = db.history('p')
  assert.equal(recent.length, 1000)
  assert.equal(recent[0].id, 'm211')
  assert.equal(recent.at(-1).id, 'm1210')
  assert.equal(recent.at(-1).delivery.total, 1)
  const page = db.page('p', 's', 'm211', 100)
  assert.equal(page.items.length, 100)
  assert.equal(page.items[0].id, 'm11')
  assert.equal(page.items.at(-1).id, 'm209')
  assert.equal(page.hasMore, true)
  assert.equal(db.page('p', 's', 'm11').hasMore, false)
  assert.deepEqual(db.page('p', 'second', 'm11').items, [])
  assert.deepEqual(
    db.thread('p', 's', 'm5').items.map((m) => m.id),
    ['m1', 'm5'],
  )
  assert.deepEqual(db.thread('p', 'second', 'm1').items, [])
  assert.ok(db.advance('p', 's', 'm1', 'm5'))
  assert.ok(!db.advance('p', 's', 'm5', 'm3'))
  assert.ok(!db.advance('p', 's', 'm5', 'm6'))
  assert.deepEqual(db.unread('p', ['s', 'second'], 'me', { s: 'm1', second: 'm1208' }), { s: 603, second: 1 })
  assert.equal(db.inboxCount('p', 'local', ['s']), 604)
  assert.deepEqual(
    db.inbox('p', 'local', false, { spaceIds: ['s'], after: 'm1', limit: 3 }).map((x) => x.id),
    ['m5', 'm7', 'm9'],
  )
  assert.deepEqual(
    db.inbox('p', 'local', true, { spaceIds: ['s'], after: 'm1', before: 'm7' }).map((x) => x.id),
    ['m3', 'm5'],
  )
  assert.deepEqual(db.inbox('p', 'local', true, { spaceIds: [] }), [])
})

test('delivery · later receipt wins despite clock skew and excludes unrelated or cancelled replies', (t) => {
  const { db } = fixture(t)
  const put = (id, createdAt, to, spaceId, state = 'delivered') => {
    db.put('p', { id, kind: 'reply', from: 'B', to, spaceId, parentId: 'root', createdAt, body: id })
    db.deliver('p', id, to, state)
  }
  db.put('p', { id: 'root', from: 'local', to: 'B', spaceId: 's', kind: 'ask', body: 'unit?' })
  db.deliver('p', 'root', 'B', 'read')
  put('first', 800, 'local', 's')
  put('second', 700, 'local', 's')
  put('late', 600, 'local', 's')
  put('other', 900, 'me', 's')
  put('wrong', 901, 'local', 'other')
  put('cancel', 902, 'local', 's', 'cancelled')
  assert.equal(db.reply('p', 'root', 'local').id, 'late')
  assert.equal(db.reply('p', 'root', 'me'), undefined)
  const [q] = db.answeredItems('p', ['local'])
  assert.equal(q.answerId, 'first')
  assert.equal(q.latestAnswerId, 'late')
  assert.equal(q.latestAnsweredAt, 600)
})

test('delivery · older open items and Unicode literal search survive 1200 newer messages', (t) => {
  const { db, roster } = fixture(t)
  const plan = db.db.prepare(`EXPLAIN QUERY PLAN SELECT ${answerSQL('q')} FROM messages q`).all()
  assert.ok(
    plan.some((row) => /message_thread .*project=\? AND /.test(row.detail)),
    'each question must probe its own thread, not scan the entire project',
  )
  const put = (id, kind = 'ask', to = 'local', state = 'delivered', extra = {}) => {
    db.put('p', { id, kind, spaceId: 's', body: '退款 ÉCOLE 100%_' + id, from: 'B', to, ...extra })
    db.deliver('p', id, to, state)
  }
  db.tx(() => {
    put('unanswered')
    put('cancelled', 'ask', 'local', 'cancelled')
    put('answered')
    put('reply', 'reply', 'B', 'read', { from: 'local', parentId: 'answered' })
    put('needsReply')
    put('cancelledReply', 'reply', 'B', 'cancelled', { from: 'me', parentId: 'needsReply' })
    put('decision', 'decision', 'me', 'delivered', { status: 'pending' })
    put('closed', 'decision', 'me', 'read', { status: 'approved' })
    put('pendingSend', 'ask', 'C', 'queued', { from: 'local' })
    put('outbound', 'ask', 'B', 'read', { from: 'me' })
    put('followup', 'reply', 'B', 'read', { from: 'me', parentId: 'outbound' })
    put('other', 'ask', 'C')
    for (let i = 0; i < 1200; i++) put('new' + i, 'post', '*')
  })
  const open = db.openItems('p', ['me', 'local'], 'me')
  assert.deepEqual(
    open.map((m) => m.id),
    ['unanswered', 'needsReply', 'decision', 'pendingSend', 'outbound'],
  )
  assert.deepEqual(
    db.answeredItems('p', ['local', 'me']).map((q) => q.answerId),
    ['reply'],
  )
  assert.deepEqual(db.questionCounts('p', 'local', ['s'], roster).get('s'), {
    incoming: 2,
    accepted: 0,
    awaitingReply: 1,
  })
  assert.equal(db.questionCounts('p', 'local', [], roster).size, 0)
  assert.equal(open[3].delivery.queued, 1)
  assert.equal(open[2].status, 'pending')
  assert.equal(db.search('p', '%_UNANSWERED').items[0].id, 'unanswered')
  const { items, hasMore } = db.search('p', '退款 école')
  assert.equal(hasMore, true)
  assert.equal(items.length, 80)
  assert.equal(items[0].id, 'new1199')
  assert.deepEqual(db.search('p', '%_unknown'), { items: [], hasMore: false })
  const brief = db.spaceBrief('p', 's', 'local')
  assert.equal(brief.incoming.count, 2)
  assert.deepEqual(
    brief.incoming.items.map((m) => m.id),
    ['needsReply', 'unanswered'],
  )
  assert.equal(brief.recentPosts.length, 0)
  assert.equal(brief.awaitingReply.count, 1)
  assert.equal(brief.awaitingReply.items[0].state, 'queued')
  assert.equal(db.spaceBrief('p', 's', 'me').awaitingReply.count, 1)
  db.tx(() => {
    for (let i = 0; i < 9; i++) {
      put('incoming' + i, 'ask', 'local', 'delivered', { body: '字'.repeat(300) })
      put('published' + i, 'post', '*')
      db.deliver('p', 'published' + i, 'local', 'read')
    }
  })
  const limited = db.spaceBrief('p', 's', 'local')
  assert.equal(limited.incoming.count, 11)
  assert.equal(limited.incoming.items.length, 5)
  assert.equal(limited.incoming.items[0].excerpt.length, 220)
  assert.deepEqual(
    limited.recentPosts.map((m) => m.id),
    ['published8', 'published7', 'published6', 'published5', 'published4'],
  )
})
