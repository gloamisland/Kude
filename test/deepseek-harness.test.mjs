import { localOffers } from '../sdk/host.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { isolatedProfile } from './host-fixture.mjs'
import { openGateway } from '../gateway/index.mjs'
import driver from '../sdk/template/driver.mjs'
import { defineDriver } from '../sdk/index.mjs'
import { pluginById } from '../gateway/plugins.mjs'
import { connect, start, listSessions, registerShortcuts } from '../plugins/agents/deepseek-harness/index.mjs'

test('Harness exposes native skills before pairing and a model-free help command', async () => {
  const entries = new Map()
  const registry = {
    register(item) {
      assert.ok(!entries.has(item.name))
      entries.set(item.name, item)
      return () => entries.delete(item.name)
    },
  }
  const dispose = registerShortcuts({
    get: (key) => (['skills', 'commands'].includes(key) ? registry : undefined),
  })
  assert.deepEqual([...entries.keys()], ['kude-find', 'kude-dig', 'kude-update', 'kude-handoff', 'kude'])
  const guide = entries.get('kude').handler({})
  assert.equal(guide.kind, 'success')
  for (const item of [...entries.values()].slice(0, 4)) {
    assert.ok(guide.text.includes('/' + item.name))
    assert.ok(item.invocation.userInvocable && item.invocation.modelInvocable)
    assert.match(item.content, /本人在 Kude 最终确认/)
  }
  await dispose()
  assert.equal(entries.size, 0)
  await registerShortcuts({ get: () => undefined })()
})
test('Harness 只登记活动主会话，勾选后按会话隔离通知、项目工具与回复', async (t) => {
  const { root, cleanup } = isolatedProfile()
  const registry = join(root, 'registry')
  const plugin = pluginById('deepseek')
  const adapter = driver({ defineDriver, plugin, registry })
  const gateway = await openGateway({ dir: join(root, 'workspace'), nativeAdapters: { deepseek: adapter } })
  t.after(() => gateway.close())
  const { id: projectId } = await gateway.action('createProject', { name: '私有项目', owner: '开发' })
  const act = (action, data) => gateway.action(action, { projectId, ...data })
  const spaceId = (await act('state')).spaces[0].id
  const tools = new Map(),
    inbox = []
  const agent = {
    session: { id: 'session-12345678', header: { cwd: root } },
    ctx: {
      tools: {
        register(def) {
          assert.ok(!tools.has(def.name))
          tools.set(def.name, def)
          return () => tools.delete(def.name)
        },
      },
    },
    followup(message) {
      inbox.push(message)
    },
  }
  assert.equal(
    await connect(
      { ...agent, session: { id: 'child', header: { parentSession: agent.session.id } } },
      registry,
    ),
    undefined,
  )
  const close = await connect(agent, registry)
  t.after(close)
  t.after(cleanup)
  const scan = () => act('discoverSessions', { spaceId })
  const rows = (await scan()).sessions
  assert.equal(rows.length, 1)
  assert.equal(rows[0].pluginId, 'deepseek')
  assert.deepEqual([...tools.keys()], ['kude_offer_material', 'kude_request_material', 'kude_ask_team_once'])
  const offer = tools.get('kude_offer_material')
  const args = { title: '技术调研', content: '本地保留' }
  await assert.rejects(offer.execute(args, { agent: {} }))
  assert.equal(JSON.parse(await offer.execute(args, { agent })).shared, false)
  assert.equal((await localOffers({ op: 'list' }, registry)).items.length, 1)
  const borrow = tools.get('kude_request_material')
  const askOnce = tools.get('kude_ask_team_once')
  await assert.rejects(askOnce.execute({ query: '同事', question: '请确认' }, { agent: {} }))
  await assert.rejects(askOnce.execute({ query: '同事' }, { agent }))
  await assert.rejects(borrow.execute({ query: '同事', question: '错误参数' }, { agent }))
  await assert.rejects(borrow.execute({ query: '日程' }, { agent: {} }))
  const reading = borrow.execute({ query: '日程' }, { agent })
  let lookup
  for (let i = 0; i < 50 && !lookup; i++) {
    await wait(30)
    lookup = (await localOffers({ op: 'list' }, registry)).items.find((r) => r.kind === 'lookup')
  }
  assert.ok(lookup)
  await localOffers(
    { op: 'grant', id: lookup.id, snapshot: { project: '团队', path: '开会', version: 3, content: '16:30' } },
    registry,
  )
  assert.equal(JSON.parse(await reading).document.content, '16:30')
  const proposed = askOnce.execute({ query: '同事', question: '可以开始了吗？' }, { agent })
  let question
  for (let i = 0; i < 50 && !question; i++) {
    await wait(30)
    question = (await localOffers({ op: 'lookups' }, registry)).items.find((r) => r.question)
  }
  assert.equal(question.question, '可以开始了吗？')
  await localOffers({ op: 'dismiss', id: question.id }, registry)
  await assert.rejects(proposed)
  assert.equal(inbox.length, 0)
  const {
    ids: [id],
  } = await act('bindSessions', { spaceId, items: [{ key: rows[0].key, name: 'Harness' }] })
  async function notice(n) {
    for (let i = 0; i < 100 && inbox.length < n; i++) await wait(100)
    assert.equal(inbox.length, n)
    const history = JSON.parse(JSON.stringify(inbox))
    assert.equal(new Set(history.map((message) => message.id)).size, n)
    for (const message of history) {
      assert.match(message.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      assert.equal(message.role, 'user')
      assert.equal(message.source.kind, 'kude')
    }
    assert.doesNotMatch(JSON.stringify(inbox), /pairings|\.json|noticeId|ticket|PRIVATE_BODY/)
  }
  const call = async (name, params = {}, who = agent) =>
    JSON.parse(await tools.get(name).execute(params, { agent: who }))
  await notice(1)
  await assert.rejects(call('kude_receive', {}, {}))
  assert.equal((await call('kude_receive')).connected, true)
  assert.equal((await call('kude_call', { operation: 'project_context' })).project, '私有项目')
  const q = await act('send', { spaceId, to: id, kind: 'ask', body: 'PRIVATE_BODY' })
  await notice(2)
  const [message] = await call('kude_receive')
  assert.equal(message.id, q.id)
  assert.match(message.localGuide, /reply_if_open/)
  assert.deepEqual(message.replyRoute, { id: q.id, expectedSpaceId: spaceId, expectedReplyTip: q.id })
  assert.deepEqual(await call('kude_receive'), [])
  await call('kude_call', {
    operation: 'reply_if_open',
    argumentsJson: JSON.stringify({ id: q.id, body: 'OK' }),
  })
  assert.equal((await act('thread', { spaceId, id: q.id })).items.at(-1).body, 'OK')
  const next = await act('send', { spaceId, to: id, kind: 'ask', body: 'SECOND' })
  await notice(3)
  await call('kude_receive')
  const { agents } = await act('state')
  const target = agents.find((a) => a.id === id)
  const peer = agents.find((a) => a.id === next.from)
  const sender = Object.fromEntries(['id', 'name', 'owner', 'host', 'role'].map((k) => [k, peer[k] ?? '']))
  await act('requestAnswer', {
    id,
    questionId: next.id,
    replyTip: next.id,
    sender,
    spaceId,
    version: target.participationVersion,
    session: target.automatic.session,
    draftOnly: false,
  })
  await notice(4)
  const operation = 'answer_approved'
  assert.equal((await call('kude_call', { operation })).body, 'SECOND')
  const submit = () =>
    call('kude_call', { operation, argumentsJson: JSON.stringify({ body: 'SECOND_REPLY' }) })
  await submit()
  assert.equal((await act('thread', { spaceId, id: next.id })).items.at(-1).body, 'SECOND_REPLY')
  await assert.rejects(submit())
  const third = await act('send', { spaceId, to: id, kind: 'ask', body: 'TIME' })
  await notice(5)
  const [initial] = await call('kude_receive')
  const change = await act('send', { spaceId, to: id, kind: 'reply', parentId: third.id, body: 'LATER' })
  await notice(6)
  const respond = (route) =>
    call('kude_call', {
      operation: 'reply_if_open',
      argumentsJson: JSON.stringify({ ...route, body: 'NEW_TIME' }),
    })
  await assert.rejects(respond(initial.replyRoute), /新追问/)
  await assert.rejects(respond({ id: third.id }), /新追问/)
  const [update] = await call('kude_receive')
  assert.equal(update.originalQuestion, 'TIME')
  assert.deepEqual(update.replyRoute, { id: third.id, expectedSpaceId: spaceId, expectedReplyTip: change.id })
  await assert.rejects(respond({ ...update.replyRoute, expectedSpaceId: 'other' }))
  await assert.rejects(respond({ ...update.replyRoute, to: 'someone' }))
  await respond(update.replyRoute)
  await assert.rejects(respond(update.replyRoute))
  assert.equal((await act('thread', { spaceId, id: third.id })).items.at(-1).body, 'NEW_TIME')
  await close()
  assert.equal(tools.size, 0)
  assert.deepEqual((await scan()).sessions, [])
})

test('Harness 显示历史标题，隔离子会话、未唤醒会话和对话正文，恢复后更新改名', async (t) => {
  const { root, cleanup } = isolatedProfile()
  const dir = join(root, 'registry')
  const listeners = new Map(),
    running = []
  const adapter = driver({ defineDriver, plugin: pluginById('deepseek'), registry: dir })
  const headers = ['old', 'legacy', 'child', 'delegated', 'untitled', 'missing'].map((id) => ({
    id,
    cwd: 'work',
    createdAt: 1700000000000,
    ...(id === 'child' && { parentSession: 'old' }),
    ...(id === 'delegated' && { origin: 'subagent' }),
  }))
  let name = '新名称'
  let calls = 0
  const ctx = {
    get(key) {
      return this[key]
    },
    agents: { list: () => running, create: () => assert.fail('禁止激活历史会话') },
    on: (event, fn) => listeners.set(event, fn),
    sessionQuery: {
      async listSessions() {
        calls++
        return headers.map((header) => ({ header }))
      },
      async readTitleSnapshots(ids) {
        return ids.map((id) =>
          id === 'legacy'
            ? { status: 'fulfilled', value: { session: { id }, title: { title: '早期标题' } } }
            : { status: 'rejected' },
        )
      },
    },
    sessionProjections: {
      getProjectionsFromCache(h) {
        if (h.id === 'old')
          return {
            values: {
              title: '历史标题\n排版',
              sessionListMetadata: { lastPromptAt: 1700000009090 },
              private: '秘密正文',
            },
          }
      },
    },
    sessionTitle: {
      get() {
        return { title: name }
      },
    },
  }
  await start(ctx, dir)
  t.after(async () => {
    await listeners.get('dispose')()
    cleanup()
  })
  let rows = await adapter.discover()
  assert.equal(rows.length, 4)
  assert.ok(rows.every((r) => !r.available && r.history))
  assert.doesNotMatch(JSON.stringify(rows), /秘密正文|child|delegated/)
  assert.equal(rows.find((r) => r.id === 'old').title, '历史标题 排版')
  assert.equal(rows.find((r) => r.id === 'legacy').title, '早期标题')
  assert.equal(rows.find((r) => r.id === 'old').updatedAt, 1700000009090)
  await assert.rejects(adapter.deliver(rows[0], 'hello'))
  assert.deepEqual(await adapter.discover({ ids: new Set(['old']) }), [])
  assert.equal(calls, 1)
  const agent = { ctx, session: { id: 'old', header: headers[0] } }
  running.push(agent)
  await listeners.get('agent/created')({ agent })
  rows = await adapter.discover()
  assert.equal(rows.filter((r) => r.id === 'old').length, 1)
  assert.equal(rows.find((r) => r.available).title, name)
  name = '核对上线时间'
  assert.equal((await adapter.discover()).find((r) => r.available).title, name)
  running.pop()
  await listeners.get('agent/disposed')({ agent })
  assert.ok((await adapter.discover()).every((r) => r.history))
})

test('旧会话不因缺少标题缓存而消失，过期或失败记录不堵塞后续批次', async () => {
  const headers = Array.from({ length: 137 }, (_, i) => ({
    header: { id: 'legacy-' + i, createdAt: 10000 - i },
  }))
  const lookups = new Map()
  const ctx = {
    agents: { list: () => [] },
    sessionQuery: {
      listSessions: async () => headers,
      readTitleSnapshots: async (ids) =>
        ids.map((id) => ({
          status: 'fulfilled',
          value: { session: { id }, title: { title: '旧会话 ' + id } },
        })),
    },
  }
  const scan = () => listSessions(ctx, new AbortController().signal, lookups)
  const first = await scan()
  assert.equal(first.length, 137)
  assert.equal(first[70].title, '旧会话 legacy-70')
  assert.equal((await scan()).at(-1).title, '旧会话 legacy-136')
  headers[0].header.title = '手动改名'
  assert.equal((await scan())[0].title, '手动改名')
})
