import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../gateway/db.mjs'
import { overview } from '../gateway/overview.mjs'

test('空间总览按可见范围统计全部未答，按需返回有限摘要，不移动游标', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-overview-'))
  const db = new Store(dir)
  t.after(async () => {
    db.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  const p = {
    id: 'a',
    humanId: 'me',
    agents: [{ id: 'bot' }, { id: 'sample', sample: true }],
    spaces: [{ id: 's' }, { id: 'empty' }],
  }
  const r = { project: p, db }
  const insert = (id, patch = {}, project = 'a') =>
    db.put(project, {
      id,
      spaceId: 's',
      from: 'b',
      to: 'bot',
      kind: 'ask',
      body: '普通事项',
      createdAt: 1,
      ...patch,
    })
  db.tx(() => {
    insert('old', { to: 'me', body: '旧问题' })
    insert('decision', { kind: 'decision', to: 'me', status: 'pending', body: '需确认' })
    insert('private', { spaceId: 'removed', body: '不得泄露', to: 'me' })
    insert('hidden', { body: '不得泄露', to: 'me' }, 'another')
    insert('outside', { body: '不得泄露', to: 'sample' })
    insert('answer')
    insert('re', { from: 'bot', to: 'b', kind: 'reply', parentId: 'answer' })
    db.db.prepare("INSERT INTO deliveries VALUES('a','re','b','read')").run()
    insert('cancelled')
    db.db.prepare("INSERT INTO deliveries VALUES('a','cancelled','bot','cancelled')").run()
    insert('outbound', { from: 'me', to: 'elsewhere' })
    for (let i = 0; i < 12; i++) insert('agent' + i, { acceptedBy: i === 0 ? 'me' : 'bot' })
    for (let i = 0; i < 1200; i++) insert('p' + i, { kind: 'post', to: '*', body: '公'.repeat(300) })
  })
  const before = db.db.prepare('SELECT total_changes() AS n').get().n
  const snapshot = overview(r)
  const [s, e] = snapshot.spaces
  assert.deepEqual([s.mine, s.follow, s.items.length], [3, 12, 6])
  assert.deepEqual(
    s.items.slice(0, 3).map((a) => a.id),
    ['decision', 'agent0', 'old'],
  )
  assert.equal(s.last.id, 'p1199')
  assert.equal(s.last.excerpt.length, 140)
  assert.equal(e.last, null)
  assert.equal(e.items.length, 0)
  assert.equal(s.answers.length, 1)
  assert.equal(s.answers[0].answerId, 're')
  assert.equal(s.answers[0].updated, false)
  assert.deepEqual(e.answers, [])
  assert.ok(!JSON.stringify(snapshot).includes('不得泄露'))
  assert.equal(db.db.prepare('SELECT total_changes() AS n').get().n, before)
  assert.throws(() => overview({ ...r, status: 'unauthorized' }), /撤销/)
})

test('最近问答按本机到达时间去重，过滤已取消和越界内容，附件只返回文件名', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-results-'))
  const db = new Store(dir)
  t.after(async () => {
    db.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  const project = { id: 'p', humanId: 'me', agents: [], spaces: [{ id: 's' }] }
  const question = (id, from = 'me') =>
    db.put('p', {
      id,
      from,
      to: 'peer',
      kind: 'ask',
      spaceId: 's',
      body: '问题' + id,
      createdAt: 100,
    })
  function answer(id, parentId, state, to = 'me', spaceId = 's') {
    db.put(
      'p',
      {
        id,
        parentId,
        spaceId,
        to,
        from: 'peer',
        kind: 'reply',
        body: id.repeat(200),
        createdAt: id === 'fixed' ? 1 : 200,
        attachment: { name: '规则.md' },
      },
      '不应出现在概览',
    )
    db.db.prepare('INSERT INTO deliveries VALUES(?,?,?,?)').run('p', id, to, state)
  }
  for (const id of ['a', 'b', 'c', 'd']) {
    question(id)
    answer(id + '1', id, 'read')
  }
  answer('fixed', 'a', 'queued')
  answer('retracted', 'a', 'cancelled')
  answer('outside', 'b', 'read', 'me', 'hidden')
  question('other', 'stranger')
  answer('private', 'other', 'read', 'stranger')
  const [s] = overview({ project, db }).spaces
  assert.deepEqual(
    s.answers.map((a) => a.answerId),
    ['fixed', 'd1', 'c1'],
  )
  assert.equal(s.answers[0].updated, true)
  assert.equal(s.answers[0].delivery, 'queued')
  assert.equal(s.answers[0].file, '规则.md')
  assert.equal(s.answers[0].answer.length, 180)
  assert.equal(s.mine + s.follow, 0)
  assert.doesNotMatch(JSON.stringify(s), /不应出现在概览|private|outside|retracted/)
})
