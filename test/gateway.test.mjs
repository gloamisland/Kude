import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openGateway } from '../gateway/index.mjs'
import { Store } from '../gateway/db.mjs'
import { Knowledge } from '../knowledge/index.mjs'

test('启动中途建表失败会整体回滚并释放文件，保留旧数据且可原地重试', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-schema-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  for (const [filename, Type, table] of [
    ['workspace.sqlite', Store, 'deliveries'],
    ['knowledge.sqlite', Knowledge, 'proposals'],
  ]) {
    const file = join(dir, filename)
    const before = new DatabaseSync(file)
    before.exec(`CREATE TABLE ${table}(note TEXT); INSERT INTO ${table} VALUES ('original')`)
    before.close()
    assert.throws(() => new Type(dir), /no such column/)
    const check = new DatabaseSync(file)
    try {
      const names = check.prepare('SELECT name FROM sqlite_schema WHERE type=?').all('table')
      assert.deepEqual(
        names.map((r) => r.name),
        [table],
      )
      assert.equal(check.prepare(`SELECT note FROM ${table}`).get().note, 'original')
      check.exec(`ALTER TABLE ${table} RENAME TO legacy`)
    } finally {
      check.close()
    }
    await new Type(dir).close()
  }
})

test('默认首次启动没有项目，遗留演示不列入项目，真实项目正常恢复', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-welcome-'))
  let g = await openGateway({ dir })
  t.after(async () => {
    await g.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const clean = await g.action('state')
  assert.equal(clean.startAtHome, true)
  assert.equal(clean.project, null)
  assert.ok(Number.isSafeInteger(clean.watchRevision))
  assert.deepEqual(clean.projects, [])
  const { id: projectId } = await g.action('prepareDemo')
  await g.action('selectProject', { projectId })
  const notice = await g.action('watch', { revision: clean.watchRevision }, AbortSignal.timeout(1500))
  assert.ok(notice.revision > clean.watchRevision)
  assert.equal((await g.action('state', { projectId })).startAtHome, false)
  await g.close()
  g = await openGateway({ dir })
  const previous = await g.action('state')
  assert.equal(previous.startAtHome, true)
  assert.equal(previous.project.id, projectId)
  const mine = await g.action('createProject', { name: '我的工作区', owner: '小林' })
  await g.close()
  g = await openGateway({ dir })
  const restored = await g.action('state')
  assert.equal(restored.startAtHome, false)
  assert.equal(restored.project.id, mine.id)
  assert.deepEqual(
    restored.projects.map((p) => p.id),
    [mine.id],
  )
})

test('已有项目按需打开新版示例，不覆盖同名项目，重复请求与重启均复用示例', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-example-'))
  let g = await openGateway({ dir, demo: false })
  t.after(async () => {
    await g.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const original = await g.action('createProject', { name: '开发者平台', owner: '原有项目' })
  const [demo, second] = await Promise.all([g.action('prepareDemo'), g.action('prepareDemo')])
  assert.notEqual(demo.id, original.id)
  assert.equal(second.id, demo.id)
  await g.close()
  g = await openGateway({ dir, demo: true })
  assert.equal((await g.action('prepareDemo')).id, demo.id)
  const { projects, project } = await g.action('state')
  assert.equal(project.id, original.id)
  assert.equal(projects.length, 2)
  assert.deepEqual(
    projects.filter((p) => p.rotationDemo).map((p) => p.id),
    [demo.id],
  )
})

test('示例目录被占用时仍能做决定，重启后并发重试只补资料并保留旧文件', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-example-retry-'))
  const blocked = join(dir, 'example')
  await writeFile(blocked, '保留文件')
  let g = await openGateway({ dir, demo: true })
  t.after(async () => {
    await g.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const initial = await g.action('state')
  const projectId = initial.project.id
  assert.equal(initial.demoSetupPending, true)
  assert.equal(initial.knowledge.configured, false)
  const id = initial.messages.find((m) => m.kind === 'decision').id
  await g.action('decide', { projectId, id, approved: true, body: '保留 24 小时' })
  assert.equal((await g.action('prepareDemo')).demoSetupPending, true)
  assert.equal(await readFile(blocked, 'utf8'), '保留文件')
  await g.close()
  await rm(blocked)
  const previous = join(blocked, projectId, 'source')
  await mkdir(previous, { recursive: true })
  const note = join(previous, '密钥轮换需求.md')
  await writeFile(note, '手动修改')
  g = await openGateway({ dir, demo: true })
  assert.equal((await g.action('state')).demoSetupPending, true)
  const first = g.action('prepareDemo')
  const second = g.action('prepareDemo')
  await assert.rejects(g.action('gitConfigure', { projectId, remote: previous }), /正在准备示例资料/)
  assert.deepEqual(await Promise.all([first, second]), [{ id: projectId }, { id: projectId }])
  const ready = await g.action('state')
  assert.equal(ready.demoSetupPending, false)
  assert.equal(ready.projects.length, 1)
  assert.equal(ready.knowledge.configured, true)
  assert.equal(ready.proposals.length, 1)
  assert.equal(ready.messages.find((m) => m.id === id).status, 'approved')
  assert.equal(ready.messages.filter((m) => m.parentId === id).length, 1)
  assert.equal(await readFile(note, 'utf8'), '手动修改')
  await g.action('prepareDemo')
  assert.deepEqual((await g.action('state')).proposals, ready.proposals)
})

test('旧示例不能绕过资料库重新接入 Git', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-example-proposal-'))
  const fail = t.mock.method(Knowledge.prototype, 'propose', async () => {
    throw Error('模拟写提议失败')
  })
  const g = await openGateway({ dir, demo: true })
  t.after(async () => {
    await g.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const initial = await g.action('state')
  const projectId = initial.project.id
  assert.equal(initial.demoSetupPending, true)
  assert.equal(initial.knowledge.configured, true)
  assert.equal(initial.proposals.length, 0)
  fail.mock.restore()
  const remote = join(dir, '团队资料.git')
  await cp(initial.knowledge.remote, remote, { recursive: true })
  await assert.rejects(g.action('gitConfigure', { projectId, remote, branch: 'main' }), /资料库/)
  await g.action('prepareDemo')
  const state = await g.action('state')
  assert.equal(state.demoSetupPending, false)
  assert.equal(state.knowledge.sourceId, initial.knowledge.sourceId)
  assert.equal(state.proposals.length, 1)
})

async function fixture(t, launch) {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-local-test-'))
  let g = await openGateway({ dir, demo: false, launch })
  t.after(async () => {
    await g.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const { id: projectId } = await g.action('createProject', { name: '测试', owner: '小林' })
  const act = (op, data = {}) => g.action(op, { projectId, ...data })
  const state = () => act('state')
  const spaceId = (await state()).spaces[0].id
  async function add(name, spaces = [spaceId], host = 'Other') {
    const { id } = await act('addAgent', { name, role: '开发', host, spaceIds: spaces })
    const cfg = await act('binding', { id })
    const grantPath = JSON.parse(cfg.config).mcpServers.kude.args.at(-1)
    const { key } = JSON.parse(await readFile(grantPath, 'utf8'))
    const lease = randomUUID()
    const mcp = async (action, params = {}, session = lease) => {
      const res = await fetch(g.origin + '/mcp', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, lease: session, params, agentId: id, projectId }),
      })
      const output = await res.json()
      if (!res.ok) throw Error(output.error)
      return output
    }
    return { id, key, grantPath, mcp, call: (name, args = {}) => mcp('call', { name, args }) }
  }
  return {
    dir,
    act,
    state,
    add,
    spaceId,
    projectId,
    get g() {
      return g
    },
    restart: async () => {
      await g.close()
      g = await openGateway({ dir, demo: false })
    },
  }
}

test(
  'space_brief respects original recipients, current scope, ownership, and never acknowledges messages',
  { timeout: 12000 },
  async (t) => {
    const { act, add, spaceId, state } = await fixture(t)
    const { id: other } = await act('createSpace', { name: 'PRIVATE_SPACE' })
    const { id: shared } = await act('createSpace', { name: 'refund', description: '审核退款单位' })
    const author = await add('author', [shared]),
      peer = await add('peer', [shared]),
      outsider = await add('PRIVATE_MEMBER', [other])
    await author.mcp('attach')
    await author.call('post_update', { spaceId: shared, body: 'PRIVATE_BEFORE_JOIN' })
    const reader = await add('reader', [shared])
    const init = await reader.mcp('attach')
    assert.equal(init.tools.find((t) => t.name === 'space_brief').annotations.readOnlyHint, true)
    const brief = () => reader.call('space_brief', { spaceId: shared })
    await assert.rejects(reader.call('space_brief', { spaceId: other }), /当前空间/)
    await assert.rejects(reader.call('space_brief', {}))
    await act('setRefs', {
      spaceId: shared,
      refs: ['C:/PRIVATE_LOCAL', '../PRIVATE_PARENT', 'docs/refund.md'],
    })
    await author.call('ask', { to: peer.id, spaceId: shared, body: 'PRIVATE_QUESTION' })
    await author.call('request_decision', { spaceId: shared, body: 'PRIVATE_DECISION' })
    await outsider.mcp('attach')
    await outsider.call('post_update', { spaceId: other, body: 'PRIVATE_ELSEWHERE' })
    await assert.rejects(act('send', { to: reader.id, spaceId, kind: 'ask', body: 'PRIVATE_OTHER_SPACE' }))
    const received = await author.call('ask', { to: reader.id, spaceId: shared, body: '收到的问题' })
    const mine = await reader.call('ask', { to: author.id, spaceId: shared, body: '等待答复' })
    await author.call('post_update', { spaceId: shared, body: '公开动态' })
    const before = await state()
    const first = await brief()
    assert.equal(first.space.description, '审核退款单位')
    assert.equal(first.pending, 2)
    assert.equal(first.collaboratorCount, 3)
    assert.equal(first.collaborators.find((c) => c.id === peer.id).online, false)
    assert.equal(first.collaborators.find((c) => c.id === author.id).online, true)
    assert.deepEqual(
      first.incoming.items.map((m) => m.id),
      [received.id],
    )
    assert.deepEqual(
      first.awaitingReply.items.map((m) => m.id),
      [mine.id],
    )
    assert.deepEqual(
      first.recentPosts.map((m) => m.excerpt),
      ['公开动态'],
    )
    assert.deepEqual(first.knowledge.paths, ['docs/refund.md'])
    const guide = await reader.call('project_guide')
    assert.deepEqual(guide.spaces.find((s) => s.id === shared).paths, first.knowledge.paths)
    assert.equal(guide.self.id, reader.id)
    for (const hidden of ['PRIVATE_', outsider.id, reader.key, 'memberIds', 'sourceId', 'remote'])
      assert.ok(!JSON.stringify(guide).includes(hidden), hidden)
    assert.deepEqual(
      (await reader.call('project_context')).spaces.find((s) => s.id === shared).refs,
      first.knowledge.paths,
    )
    assert.equal(first.knowledge.source, 'library')
    assert.equal(first.knowledge.referenceCount, 1)
    const raw = JSON.stringify(first)
    for (const hidden of ['PRIVATE_', outsider.id, reader.key, 'memberIds', 'spaceIds', 'sourceId', 'remote'])
      assert.ok(!raw.includes(hidden), hidden)
    assert.deepEqual((await state()).messages, before.messages)
    await reader.call('reply', { id: received.id, body: '答案' })
    await author.call('reply', { id: mine.id, body: '新回复' })
    const later = await brief()
    assert.equal(later.awaitingReply.count, 0)
    assert.equal(later.incoming.count, 0)
    assert.equal(later.pending, 2)
    // Library references now come from an atomic local snapshot, without Git I/O.
    await act('setAgent', { id: reader.id, spaceIds: [] })
    await assert.rejects(brief(), /未分配空间/)
    await assert.rejects(reader.call('project_guide'), /未分配空间/)
  },
)

test('one gateway owns a profile through concurrent startup, failed bind and simultaneous shutdown', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-lock-'))
  const dir = join(root, 'session')
  const open = (opts = {}) => openGateway({ demo: false, dir, ...opts })
  const opened = []
  t.after(async () => {
    await Promise.all(opened.map((g) => g.close()))
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const attempts = await Promise.allSettled([open(), open()])
  for (const item of attempts) if (item.status === 'fulfilled') opened.push(item.value)
  assert.equal(opened.length, 1)
  assert.equal(attempts.find((a) => a.status === 'rejected').reason.code, 'WORKSPACE_IN_USE')
  assert.match(attempts.find((a) => a.status === 'rejected').reason.message, /正在运行/)
  const g = opened[0]
  const port = Number(new URL(g.origin).port)
  const other = join(root, 'another')
  await assert.rejects(open({ dir: other, port }), { code: 'EADDRINUSE' })
  opened.push(await open({ dir: other }))
  const close = g.close()
  assert.equal(g.close(), close)
  await close
  await assert.rejects(g.action('state'), /已关闭/)
  // A crash leaves the endpoint behind. PID reuse must not lock us out.
  await writeFile(
    join(dir, 'endpoint.json'),
    JSON.stringify({ pid: process.pid, port, instance: randomUUID() }),
  )
  opened.push(await open({ port }))
})

test('身份变更写入失败不影响原会话，重置途中变更职责后旧确认不能解绑或移除', async (t) => {
  const { add, act, state, spaceId, restart } = await fixture(t)
  const a = await add('邀请流程')
  await a.mcp('attach')
  const id = a.id
  const identity = async () => (await state()).agents.find((row) => row.id === id)
  const initial = await identity()
  const participationVersion = initial.participationVersion
  const confirm = { id, participationVersion }
  const remove = () => act('removeAgent', { ...confirm, confirmName: initial.name })
  const rotate = () =>
    act('setAgent', { ...confirm, rotate: true, name: '新职责', spaceIds: [], paused: true })
  const context = () => a.call('project_context')
  const failure = t.mock.method(Store.prototype, 'save', () => {
    throw Error('本地存储写入失败')
  })
  try {
    await assert.rejects(rotate(), /写入失败/)
    await assert.rejects(remove(), /写入失败/)
    await assert.rejects(
      act('addAgent', { host: 'Other', name: '无效身份', spaceIds: [spaceId] }),
      /写入失败/,
    )
  } finally {
    failure.mock.restore()
  }
  assert.deepEqual(await identity(), initial)
  assert.equal((await state()).agents.length, 2)
  assert.equal((await context()).self, id)

  const started = Promise.withResolvers()
  const unlock = Promise.withResolvers()
  t.mock.method(
    Store.prototype,
    'protect',
    async (key) => {
      started.resolve()
      await unlock.promise
      return key
    },
    { times: 1 },
  )
  const pending = rotate()
  await started.promise
  try {
    assert.deepEqual(await identity(), initial)
    await act('setAgent', { ...confirm, role: '新版本邀请' })
  } finally {
    unlock.resolve()
  }
  await assert.rejects(pending, /未重置/)
  await assert.rejects(remove(), /参与范围已变化/)
  await assert.rejects(rotate(), /参与范围已变化/)
  assert.equal((await context()).self, id)
  await restart()
  await a.mcp('attach')
  const current = await identity()
  assert.equal(current.name, initial.name)
  assert.equal(current.role, '新版本邀请')
  assert.deepEqual(current.spaceIds, [spaceId])
  assert.equal((await context()).self, id)
})

test('local theme and per-project pins survive restarts without leaking into agent context', async (t) => {
  const f = await fixture(t)
  const { act, state, spaceId } = f
  await act('appearance', { key: 'theme', value: 'system' })
  await act('appearance', { key: 'compactNav', value: true })
  await act('appearance', { key: 'landscape', value: false })
  await act('appearance', { key: 'infoWidth', value: 400 })
  await act('appearance', { key: 'navWidth', value: 250 })
  await act('appearance', { key: 'inspector', value: true })
  await act('appearance', { key: 'showAgents', value: false })
  await assert.rejects(act('appearance', { key: 'navWidth', value: 1500 }))
  await assert.rejects(act('appearance', { key: 'infoWidth', value: -1 }))
  await assert.rejects(act('appearance', { key: 'theme', value: 'unknown' }))
  await assert.rejects(act('appearance', { key: 'compactNav', value: 'false' }))
  await assert.rejects(act('appearance', { key: 'pins', value: true }))
  await act('pinSpace', { spaceId, pinned: true })
  await act('pinSpace', { spaceId, pinned: true })
  const other = await act('createProject', { name: '另一个项目', owner: '夏' })
  await assert.rejects(act('pinSpace', { projectId: other.id, spaceId, pinned: true }))
  await f.restart()
  const now = await state()
  assert.deepEqual(now.appearance, {
    theme: 'system',
    compactNav: true,
    landscape: false,
    infoWidth: 400,
    navWidth: 250,
    inspector: true,
    showAgents: false,
  })
  assert.deepEqual(now.pins, [spaceId])
  const next = await act('state', { projectId: other.id })
  assert.deepEqual(next.pins, [])
  assert.deepEqual(next.appearance, now.appearance)
  const bot = await f.add('local')
  await bot.mcp('attach')
  const ctx = await bot.call('project_context')
  assert.equal('appearance' in ctx || 'pins' in ctx, false)
  await act('pinSpace', { spaceId, pinned: false })
  assert.deepEqual((await state()).pins, [])
})

test('UI reads and MCP acknowledgements use independent durable cursors', async (t) => {
  const f = await fixture(t)
  const { add, act, state, spaceId } = f
  const a = await add('A'),
    b = await add('B')
  await a.mcp('attach')
  await b.mcp('attach')
  const { revision } = await act('watch', { revision: -1 })
  const watched = act('watch', { revision })
  const waiting = b.call('check_inbox', { waitSeconds: 4, spaceId })
  const q = await a.call('ask', { spaceId, to: b.id, body: '金额用什么单位？' })
  assert.ok((await watched).revision > revision)
  assert.equal((await waiting)[0].id, q.id)
  assert.equal((await state()).spaces[0].unread, 1)
  assert.equal((await b.call('project_context')).pending, 1)
  assert.equal((await act('seen', { spaceId, id: q.id })).advanced, true)
  assert.equal((await state()).spaces[0].unread, 0)
  assert.equal((await a.call('delivery_status', { id: q.id })).summary.delivered, 1)
  await assert.rejects(b.call('delivery_status', { id: q.id }), /本人/)
  await b.call('reply', { id: q.id, body: '整数分' })
  assert.equal((await a.call('delivery_status', { id: q.id })).summary.read, 1)
  const { items } = await act('thread', { spaceId, id: q.id })
  assert.deepEqual(
    items.map((m) => m.body),
    ['金额用什么单位？', '整数分'],
  )
  assert.equal((await act('history', { spaceId, limit: 1 })).hasMore, true)
  const before = await act('history', { spaceId, before: items[1].id })
  assert.equal(before.items[0].id, q.id)
  await act('seen', { spaceId, id: items[1].id })
  assert.equal((await act('seen', { spaceId, id: q.id })).advanced, false)
  await f.restart()
  assert.equal((await state()).spaces[0].unread, 0)
  await a.mcp('attach')
  assert.equal((await a.call('check_inbox'))[0].body, '整数分')
})

test('MCP wait is bounded, scoped, cancellable; pause and removal invalidate outstanding reads', async (t) => {
  const { add, act, state, spaceId } = await fixture(t)
  const a = await add('A')
  await a.mcp('attach')
  await assert.rejects(a.call('check_inbox', { waitSeconds: 21 }), /20/)
  const waiting = assert.rejects(a.call('check_inbox', { waitSeconds: 10 }), /暂停|断开|权限/)
  await new Promise((resolve) => setTimeout(resolve, 60))
  await act('setAgent', { id: a.id, paused: true })
  await waiting
  await act('setAgent', { id: a.id, paused: false, name: 'Beta', role: '调试' })
  const first = await act('send', { to: a.id, kind: 'ask', spaceId, body: '1' })
  const second = await act('send', { to: a.id, kind: 'ask', spaceId, body: '2' })
  assert.deepEqual(
    (await a.call('check_inbox', { after: first.id })).map((m) => m.id),
    [second.id],
  )
  await assert.rejects(act('removeAgent', { id: a.id, confirmName: 'A' }), /名称/)
  await act('removeAgent', { id: a.id, confirmName: 'Beta' })
  await assert.rejects(a.call('check_inbox'), /无效/)
  const s = await state()
  assert.equal(
    s.agents.find((x) => x.id === a.id),
    undefined,
  )
  assert.equal(s.formerAgents[0].name, 'Beta')
  assert.equal(s.messages.length, 2)
  assert.equal(JSON.stringify(s).includes(a.key), false)
})

test('only the local human UI can request an interactive terminal; incoming messages never do', async (t) => {
  const launches = []
  const { spaceId, add, act } = await fixture(t, async (opts) => {
    assert.ok(opts.canStart())
    launches.push(opts.resume)
    return { started: true }
  })
  const a = await add('A', [spaceId], 'Codex')
  await act('send', { to: a.id, spaceId, kind: 'ask', body: '等待查收' })
  assert.deepEqual(launches, [])
  await act('launchAgent', { id: a.id, resume: true })
  await a.mcp('attach')
  await assert.rejects(a.call('launchAgent', { id: a.id }), /不能执行/)
  await assert.rejects(act('launchAgent', { id: a.id }), /已连接/)
  assert.deepEqual(launches, [true])
})

test('启动原身份前复核新会话及项目范围，目录选择期间改动空间、职责或移除身份均阻止启动', async (t) => {
  let calls = 0
  let edit
  const { spaceId, add, act } = await fixture(t, async ({ canStart }) => {
    calls++
    assert.ok(canStart())
    await edit?.()
    return { started: canStart() }
  })
  const { id } = await add('邀请页面', [spaceId], 'Codex')
  const { id: other } = await act('createSpace', { name: '成员导入' })
  const expectedSession = { name: '邀请页面', role: '开发', host: 'Codex', spaceId }
  const launch = (patch = {}) => act('launchAgent', { id, expectedSession, expectedTeam: false, ...patch })
  for (const patch of [{ name: '同名任务' }, { role: '' }, { host: 'Claude Code' }, { spaceId: other }])
    await assert.rejects(launch({ expectedSession: { ...expectedSession, ...patch } }), /新会话/)
  await assert.rejects(launch({ expectedTeam: true }), /共享范围/)
  assert.equal(calls, 0)
  assert.equal((await launch()).started, true)
  edit = () => act('setAgent', { id, role: '新任务' })
  assert.equal((await launch()).started, false)
  await assert.rejects(launch(), /新会话/)
  edit = () => act('setAgent', { id, role: '验收' })
  assert.equal((await act('launchAgent', { id })).started, false)
  edit = () => act('removeAgent', { id, confirmName: '邀请页面' })
  await assert.rejects(act('launchAgent', { id }), /请先关闭启动对话框/)
})

test('session boundary, no privileged UI calls through MCP, lease, pause, privacy, rotation', async (t) => {
  const { add, state, g, act, spaceId, dir } = await fixture(t)
  await assert.rejects(openGateway({ dir, demo: false }), /正在运行/)
  const a = await add('A')
  assert.equal((await state()).agents.find((agent) => agent.id === a.id).online, false)
  assert.equal(JSON.stringify(await state()).includes(a.key), false)
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + a.key }
  const res = await fetch(g.origin + '/api', { method: 'POST', headers, body: '{"action":"state"}' })
  assert.equal(res.status, 403)
  const foreign = await fetch(g.origin + '/api', {
    method: 'POST',
    headers: { ...headers, Origin: 'https://example.org', Authorization: 'Bearer ' + g.url.split('=')[1] },
    body: '{"action":"state"}',
  })
  assert.equal(foreign.status, 403)
  await a.mcp('attach')
  await assert.rejects(a.mcp('attach', {}, randomUUID()), /占用/)
  await assert.rejects(a.call('approve', { id: '123' }), /不能执行/)
  await act('setAgent', { id: a.id, paused: true })
  await assert.rejects(a.call('check_inbox'), /暂停/)
  await act('setAgent', { id: a.id, paused: false })
  const { id: other } = await act('createSpace', { name: '其他空间' })
  const b = await add('B', [other])
  await assert.rejects(a.call('ask', { to: b.id, spaceId, body: '私信' }), /没有加入/)
  await assert.rejects(a.call('post_update', { spaceId: other, body: '私信' }), /未加入/)
  await act('setAgent', { id: a.id, rotate: true })
  const config = await act('binding', { id: a.id })
  assert.notEqual(JSON.parse(config.config).mcpServers.kude.args.at(-1), a.grantPath)
  await assert.rejects(a.mcp('attach'), /无效/)
})

test('handoff · project_context groups only own unanswered questions with current peer and space access', async (t) => {
  const { act, add, spaceId } = await fixture(t)
  const { id: other } = await act('createSpace', { name: '其他空间' })
  const { id: secret } = await act('createSpace', { name: 'PRIVATE_SCOPE' })
  const reader = await add('reader')
  const author = await add('author')
  const third = await add('third')
  const secondAuthor = await add('secondAuthor', [other])
  const secondReader = await add('secondReader', [other])
  const outsider = await add('PRIVATE_ACTOR', [secret])
  for (const x of [reader, author, third, secondReader, secondAuthor]) await x.mcp('attach')
  const ask = (agent, recipient, space = spaceId) =>
    agent.call('ask', { to: recipient.id, spaceId: space, body: 'PRIVATE_BODY' })
  const invisible = await ask(author, third)
  await third.call('accept_question', { id: invisible.id })
  await assert.rejects(ask(author, outsider, secret))
  const mine = await ask(author, reader)
  await reader.call('acknowledge', { id: mine.id })
  await reader.call('accept_question', { id: mine.id })
  const delegated = await ask(author, reader)
  await act('acceptQuestion', { id: delegated.id })
  const sent = await ask(reader, third)
  await third.call('accept_question', { id: sent.id })
  for (let i = 0; i < 7; i++) await ask(secondAuthor, secondReader, other)
  const context = async () => {
    const ctx = await reader.call('project_context')
    const data = JSON.stringify(ctx)
    for (const key of ['PRIVATE_', secret, outsider.id, invisible.id, mine.id, delegated.id, sent.id])
      assert.ok(!data.includes(key), key)
    return Object.fromEntries(ctx.spaces.map((s) => [s.id, s.questions]))
  }
  assert.deepEqual(await context(), {
    [spaceId]: { incoming: 2, accepted: 2, awaitingReply: 1 },
  })
  await assert.rejects(reader.call('space_brief', { spaceId: other }))
  const brief = await secondReader.call('space_brief', { spaceId: other })
  assert.equal(brief.incoming.count, 7)
  assert.equal(brief.incoming.items.length, 5)
  await reader.call('reply', { id: mine.id, body: '答复' })
  await act('setAgent', { id: third.id, spaceIds: [] })
  assert.deepEqual((await context())[spaceId], { incoming: 1, accepted: 1, awaitingReply: 0 })
  assert.equal((await reader.call('space_brief', { spaceId })).awaitingReply.count, 0)
  await act('setAgent', { id: reader.id, spaceIds: [spaceId] })
  await act('removeAgent', { id: author.id, confirmName: 'author' })
  assert.deepEqual(await context(), { [spaceId]: { incoming: 0, accepted: 0, awaitingReply: 0 } })
})

test('handoff · explicit acceptance survives read and restart without authorizing other identities', async (t) => {
  const { add, act, state, spaceId, restart } = await fixture(t)
  const a = await add('A'),
    b = await add('B'),
    c = await add('C')
  const { humanId } = (await state()).project
  for (const x of [a, b, c]) {
    const init = await x.mcp('attach')
    assert.ok(init.tools.some((tool) => tool.name === 'accept_question'))
  }
  const { id } = await a.call('ask', { spaceId, to: b.id, body: '按分还是元？' })
  const status = () => a.call('delivery_status', { id })
  await b.call('acknowledge', { id })
  assert.equal((await status()).acceptedBy, undefined)
  assert.equal((await status()).status, 'read')
  assert.equal((await state()).openItems[0].canAccept, true)
  assert.equal((await b.call('space_brief', { spaceId })).incoming.count, 1)
  await assert.rejects(c.call('accept_question', { id }), /没有收到/)
  await assert.rejects(a.call('accept_question', { id }), /没有收到/)
  for (const name of ['acceptQuestion', 'overview', 'gitReferences']) {
    await assert.rejects(b.call(name, { id }), /不能执行/)
  }
  await act('setAgent', { id: b.id, paused: true })
  await assert.rejects(b.call('accept_question', { id }), /暂停/)
  await act('setAgent', { id: b.id, paused: false })
  const result = await b.call('accept_question', { id, acceptedBy: c.id })
  assert.equal(result.acceptedBy, b.id)
  assert.ok(Number.isSafeInteger(result.acceptedAt))
  assert.deepEqual(await b.call('accept_question', { id }), result)
  await assert.rejects(act('acceptQuestion', { id }), /其他人/)
  assert.equal((await act('thread', { spaceId, id })).items[0].canAccept, false)
  assert.equal((await act('searchMessages', { query: '按分' })).items[0].acceptedBy, b.id)
  assert.equal((await status()).status, 'read')
  assert.equal((await a.call('space_brief', { spaceId })).awaitingReply.items[0].acceptedBy, b.id)
  assert.equal((await b.call('space_brief', { spaceId })).incoming.items[0].acceptedAt, result.acceptedAt)
  assert.deepEqual(await c.call('check_inbox', { includeRead: true }), [])
  assert.deepEqual(await b.call('check_inbox'), [])
  assert.equal((await b.call('check_inbox', { includeRead: true }))[0].acceptedBy, b.id)
  assert.equal((await state()).messages.length, 1)
  await restart()
  await a.mcp('attach')
  await b.mcp('attach')
  assert.equal((await act('deliveryDetails', { id })).acceptedAt, result.acceptedAt)
  assert.equal((await state()).openItems[0].acceptedBy, b.id)
  const answer = await act('send', { kind: 'reply', spaceId, parentId: id, to: a.id, body: '按分' })
  const details = await status()
  assert.equal(details.answeredBy, humanId)
  assert.equal(details.answeredAt, answer.createdAt)
  assert.equal(details.answerId, answer.id)
  assert.equal(details.acceptedBy, b.id)
  assert.equal(details.recipients, undefined)
  assert.equal((await state()).openItems.length, 0)
  assert.equal((await state()).answeredItems[0].answerId, answer.id)
  assert.equal((await b.call('check_inbox', { includeRead: true }))[0].answerId, answer.id)
  await assert.rejects(b.call('accept_question', { id }), /已有回复/)
  await assert.rejects(act('acceptQuestion', { id }), /已有回复/)
  await assert.rejects(a.call('accept_question', { id: answer.id }), /定向提问/)
})

test('reply_if_open 在写入时复核个人接手、代答、空间权限与消息类型，失败不标读', async (t) => {
  const { add, act, state, spaceId } = await fixture(t)
  const a = await add('控制台')
  const b = await add('密钥服务')
  const c = await add('回归测试')
  for (const session of [a, b, c]) await session.mcp('attach')
  const ask = async () => (await a.call('ask', { to: b.id, spaceId, body: '创建后旧密钥还有效吗？' })).id
  const first = await ask()
  const answered = await ask()
  const revoked = await ask()
  const post = await a.call('post_update', { spaceId, body: '进度' })
  const answer = (id) => b.call('reply_if_open', { id, body: '旧密钥仍有效。' })
  await b.call('check_inbox')
  await assert.rejects(c.call('reply_if_open', { id: first, body: '不属于自己' }), /直接发给/)
  await assert.rejects(answer(post.id), /直接发给/)
  await act('acceptQuestion', { id: first })
  await assert.rejects(answer(first), /其他人接手/)
  const other = await act('send', { to: a.id, spaceId, kind: 'reply', parentId: answered, body: '本人代答' })
  await assert.rejects(answer(answered), /已有答复/)
  await assert.rejects(answer(other.id), /直接发给/)
  await act('setAgent', { id: a.id, paused: true })
  await assert.rejects(answer(revoked), /权限已变化/)
  await act('setAgent', { id: a.id, paused: false, spaceIds: [] })
  await assert.rejects(answer(revoked), /权限已变化/)
  const messages = (await state()).messages
  assert.deepEqual(
    messages.filter((m) => m.kind === 'reply').map((m) => m.id),
    [other.id],
  )
  for (const id of [first, answered, revoked])
    assert.equal(messages.find((m) => m.id === id).status, 'delivered')
})

test('原会话接手后可转交本人，说明仅本机展示，答复沿原问题返回', async (t) => {
  const { add, act, spaceId, state, restart } = await fixture(t)
  const a = await add('前端'),
    b = await add('后端'),
    c = await add('测试')
  for (const x of [a, b, c]) await x.mcp('attach')
  const { humanId } = (await state()).project
  const { id } = await a.call('ask', { spaceId, to: b.id, body: '重试后直接进入团队吗？' })
  const note = '本机讨论，请核对灰度计划'
  const refer = (x, args = {}) => x.call('refer_question', { id, note, ...args })
  await assert.rejects(refer(c), /直接发给/)
  await assert.rejects(refer(b, { to: c.id }), /仅可/)
  await assert.rejects(refer(b, { note: 'x'.repeat(501) }), /500/)
  const own = await act('send', { spaceId, to: b.id, body: '自己提问', kind: 'ask' })
  await assert.rejects(refer(b, { id: own.id }), /本人/)
  await b.call('accept_question', { id })
  assert.deepEqual(await refer(b), { status: 'referred', id })
  await assert.rejects(refer(b), /负责人/)
  await assert.rejects(b.call('reply_if_open', { id, body: '抢答' }), /负责人/)
  await assert.rejects(b.call('reply', { id, body: '抢答' }), /负责人/)
  const pending = (await state()).openItems.find((q) => q.id === id)
  assert.equal(pending.ownerNote, note)
  assert.equal(pending.status, 'delivered')
  assert.equal(pending.acceptedBy, b.id)
  assert.equal(pending.ownerHelp, humanId)
  assert.equal((await act('exchanges', { id: b.id, filter: 'mine' })).items[0].id, id)
  for (const result of [
    await b.call('check_inbox'),
    await b.call('space_brief', { spaceId }),
    await a.call('delivery_status', { id }),
    await a.call('find_context', { spaceId, query: '重试' }),
  ])
    assert.ok(!JSON.stringify(result).includes(note))
  await restart()
  assert.equal((await state()).openItems.find((q) => q.id === id).ownerNote, note)
  await a.mcp('attach')
  await act('send', { kind: 'reply', spaceId, to: a.id, parentId: id, body: '直接进入' })
  const answer = await a.call('wait_for_reply', { id })
  assert.equal(answer.response.from, humanId)
  assert.equal(answer.response.body, '直接进入')
  assert.equal(answer.response.parentId, id)
  assert.ok(!JSON.stringify(answer).includes(note))
  assert.ok(!(await state()).openItems.some((q) => q.id === id))
})
test('查收时间仅由本机会话取回正文时记录，独立于已读、接手和对外回执', async (t) => {
  const { add, act, spaceId, state, restart } = await fixture(t)
  const a = await add('询问方'),
    b = await add('维护方')
  await a.mcp('attach')
  await b.mcp('attach')
  const { id } = await a.call('ask', { spaceId, to: b.id, body: '重试会重复加入吗？' })
  const message = async (mid) => (await state()).messages.find((m) => m.id === mid)
  await b.call('space_brief', { spaceId })
  await act('thread', { id, spaceId })
  assert.equal((await message(id)).sessionFetchedAt, undefined)
  const [received] = await b.call('check_inbox')
  assert.equal(received.sessionFetchedAt, undefined)
  const fetched = await message(id)
  assert.ok(fetched.sessionFetchedAt)
  assert.equal(fetched.acceptedBy, undefined)
  assert.equal(fetched.status, 'delivered')
  assert.equal((await a.call('delivery_status', { id })).sessionFetchedAt, undefined)
  await b.call('check_inbox')
  assert.equal((await message(id)).sessionFetchedAt, fetched.sessionFetchedAt)
  const reply = await b.call('reply_if_open', { id, body: '不会。' })
  assert.equal((await message(reply.id)).sessionFetchedAt, undefined)
  await a.call('wait_for_reply', { id })
  assert.ok((await message(reply.id)).sessionFetchedAt)
  await restart()
  const page = await act('exchanges', { id: a.id, filter: 'sent' })
  assert.equal(page.items[0].sessionFetchedAt, fetched.sessionFetchedAt)
  assert.ok(page.items[0].answer.sessionFetchedAt)
})
test('handoff · local human may help the original recipient, never claim their own ask or a decision', async (t) => {
  const { add, act, spaceId, state } = await fixture(t)
  const { humanId } = (await state()).project
  const a = await add('A'),
    b = await add('B')
  for (const x of [a, b]) await x.mcp('attach')
  const ask = await a.call('ask', { to: b.id, spaceId, body: '检查字段' })
  const human = await act('acceptQuestion', { id: ask.id, acceptedBy: b.id })
  assert.equal(human.acceptedBy, humanId)
  assert.equal((await b.call('check_inbox'))[0].status, 'delivered')
  await assert.rejects(b.call('accept_question', { id: ask.id }), /其他人/)
  await b.call('reply', { id: ask.id, body: '已核实' })
  assert.equal((await state()).answeredItems[0].answeredBy, b.id)
  const own = await act('send', { to: b.id, kind: 'ask', spaceId, body: '我来问' })
  await assert.rejects(act('acceptQuestion', { id: own.id }), /原收件人/)
  await act('send', { kind: 'reply', to: b.id, spaceId, parentId: own.id, body: '补充信息' })
  assert.equal((await state()).openItems[0].id, own.id)
  assert.equal((await state()).openItems[0].canAccept, false)
  await b.call('accept_question', { id: own.id })
  const direct = await a.call('ask', { to: humanId, spaceId, body: '负责人请确认' })
  assert.equal((await act('acceptQuestion', { id: direct.id })).acceptedBy, humanId)
  const race = await a.call('ask', { to: b.id, spaceId, body: '请确认负责人' })
  const outcomes = await Promise.allSettled([
    b.call('accept_question', { id: race.id }),
    act('acceptQuestion', { id: race.id }),
  ])
  assert.equal(outcomes.filter((r) => r.status === 'fulfilled').length, 1)
  assert.match(outcomes.find((r) => r.status === 'rejected').reason.message, /其他人/)
  assert.equal(
    (await a.call('delivery_status', { id: race.id })).acceptedBy,
    outcomes.find((r) => r.status === 'fulfilled').value.acceptedBy,
  )
  const decision = await a.call('request_decision', { spaceId, body: '是否发版？' })
  await assert.rejects(act('acceptQuestion', { id: decision.id }), /定向提问/)
  const post = await a.call('post_update', { spaceId, body: '进度' })
  await assert.rejects(b.call('accept_question', { id: post.id }), /定向提问/)
  const changed = await a.call('ask', { spaceId, to: b.id, body: '授权已变' })
  const other = await act('createSpace', { name: '其他空间' })
  await act('setAgent', { id: b.id, spaceIds: [] })
  await assert.rejects(b.call('accept_question', { id: changed.id }), /未分配空间/)
  await assert.rejects(act('acceptQuestion', { id: changed.id }), /原收件人/)
})

test('local ask, decision and directed reply stay in original threads and survive restart', async (t) => {
  const f = await fixture(t)
  const { add, state, act, spaceId } = f
  const a = await add('A'),
    b = await add('B'),
    c = await add('C')
  await a.mcp('attach')
  const ask = await a.call('ask', { spaceId, to: b.id, body: '请确认金额单位' })
  const second = await f.g.action('createProject', { name: '另一个项目', owner: '小林' })
  assert.equal((await f.g.action('state', { projectId: second.id })).messages.length, 0)
  await act('selectProject')
  await f.restart()
  assert.equal((await f.g.action('state')).project.id, f.projectId)
  assert.equal((await state()).agents.filter((a) => a.online).length, 1)
  for (const x of [a, b, c]) await x.mcp('attach')
  assert.deepEqual(await c.call('check_inbox'), [])
  await assert.rejects(c.call('reply', { id: ask.id, body: '假的回复' }), /没有收到/)
  const mail = await b.call('check_inbox')
  assert.equal(mail[0].id, ask.id)
  const waiting = a.call('wait_for_reply', { id: ask.id })
  await b.call('reply', { id: ask.id, body: '分' })
  assert.equal((await waiting).response.body, '分')
  assert.equal((await b.call('check_inbox')).length, 0)
  const request = await a.call('request_decision', { spaceId, body: '是否允许多次退款？' })
  await act('decide', { id: request.id, approved: true, body: '不超过原金额' })
  await assert.rejects(act('decide', { id: request.id, approved: false }), /待决策/)
  assert.match((await a.call('wait_for_reply', { id: request.id })).response.body, /已批准/)
  assert.equal((await c.call('check_inbox')).length, 0)
  assert.equal((await state()).messages.length, 4)
  await a.mcp('detach')
  assert.equal((await state()).agents.find((x) => x.id === a.id).online, false)
})
test('优先空间仅对指定本机身份提示，持久化但不接手、不启动、不越权', async (t) => {
  const { act, add, state, spaceId, restart } = await fixture(t)
  const other = (await act('createSpace', { name: '未加入的空间' })).id
  const a = await add('本机会话'),
    b = await add('同项目会话')
  const set = (id, previous = null) => act('setFocusSpace', { id: a.id, spaceId: id, previous })
  await assert.rejects(set(other), /未加入/)
  await set(spaceId)
  await assert.rejects(set(null), /已变更/)
  assert.equal((await state()).agents.find((x) => x.id === a.id).online, false)
  await restart()
  await b.mcp('attach')
  await b.call('ask', { spaceId, to: a.id, body: '要核对吗' })
  assert.ok(!JSON.stringify(await b.call('project_context')).includes('focusSpaceId'))
  await a.mcp('attach')
  const brief = await a.call('project_context')
  assert.equal(brief.focusSpaceId, spaceId)
  assert.equal(brief.pending, 1)
  assert.equal(brief.spaces[0].questions.accepted, 0)
  await set(null, spaceId)
  assert.equal((await a.call('project_context')).focusSpaceId, undefined)
  await set(spaceId)
  await assert.rejects(act('setAgent', { id: a.id, spaceIds: [other] }))
  await assert.rejects(act('setAgent', { id: a.id, spaceIds: [other, spaceId] }))
  await act('setAgent', { id: a.id, spaceIds: [] })
  await act('setAgent', { id: a.id, spaceIds: [spaceId] })
  assert.ok(!(await a.call('project_context')).focusSpaceId)
  await act('setAgent', { id: a.id, paused: true })
  await assert.rejects(set(spaceId), /暂停/)
})
test('广播预览覆盖全部实际收件人，翻页和提交核对版本，重试不扩展名单', async (t) => {
  const { spaceId, act, add, state } = await fixture(t)
  const sender = await add('页面')
  const init = await sender.mcp('attach')
  assert.equal(init.tools.find((x) => x.name === 'preview_post').annotations.readOnlyHint, true)
  const { id: other } = await act('createSpace', { name: '其他需求' })
  await assert.rejects(sender.call('preview_post', { spaceId: other }), /当前空间/)
  const preview = (args = {}) => sender.call('preview_post', { spaceId, ...args })
  const first = await preview()
  assert.equal(first.count, 1)
  assert.deepEqual(
    first.recipients.map((r) => r.id),
    [(await state()).project.humanId],
  )
  const peer = await add('接口')
  await act('setAgent', { id: peer.id, paused: true })
  for (let n = 0; n < 23; n++) await add('接口' + n)
  const page = await preview()
  const { audienceVersion, nextOffset: offset } = page
  assert.equal(page.count, 25)
  assert.equal(offset, 24)
  await assert.rejects(preview({ offset }), /版本/)
  const last = await preview({ offset, audienceVersion })
  const all = [...page.recipients, ...last.recipients]
  assert.equal(last.nextOffset, null)
  assert.equal(new Set(all.map((r) => r.id)).size, 25)
  assert.ok(all.find((r) => r.id === peer.id).paused)
  const post = (version) =>
    sender.call('post_update', { spaceId, body: '进展', requestKey: 'only-once', audienceVersion: version })
  await assert.rejects(post(first.audienceVersion), /未发送/)
  await act('setAgent', { id: peer.id, paused: false })
  await assert.rejects(preview({ offset, audienceVersion }), /范围已变化/)
  await assert.rejects(post(audienceVersion), /未发送/)
  const current = await preview()
  await peer.mcp('attach')
  assert.equal((await preview()).audienceVersion, current.audienceVersion)
  await assert.rejects(
    peer.call('post_update', { spaceId, body: '误用', audienceVersion: current.audienceVersion }),
    /未发送/,
  )
  assert.equal((await state()).messages.length, 0)
  const posted = await post(current.audienceVersion)
  const late = await add('后来加入')
  await late.mcp('attach')
  assert.deepEqual(await post(current.audienceVersion), { id: posted.id, kind: 'post', replayed: true })
  assert.equal((await late.call('check_inbox')).length, 0)
  const received = await peer.call('check_inbox')
  assert.equal(received.length, 1)
  assert.ok(!JSON.stringify(received).includes(current.audienceVersion))
})

test('同一问题两份草稿只能先发一份，允许原请求重试和核对后再回复', async (t) => {
  const { spaceId, act, add, state } = await fixture(t)
  const a = await add('接口')
  await a.mcp('attach')
  const q = await act('send', { spaceId, to: a.id, kind: 'ask', body: '能撤回邀请吗？' })
  const tip = async () => (await state()).messages.find((m) => m.id === q.id).replyTip
  assert.equal(await tip(), q.id)
  await a.call('check_inbox')
  assert.equal(await tip(), q.id)
  const drafts = ['补充一', '补充二'].map((body, i) => ({
    spaceId,
    to: a.id,
    kind: 'reply',
    body,
    parentId: q.id,
    expectedReplyTip: q.id,
    requestKey: 'try-' + i,
  }))
  const results = await Promise.allSettled(drafts.map((d) => act('send', d)))
  const i = results.findIndex((r) => r.status === 'fulfilled')
  assert.ok(i >= 0)
  assert.match(results[1 - i].reason.message, /原讨论有新消息/)
  const id = results[i].value.id
  assert.equal(await tip(), id)
  assert.equal((await act('send', drafts[i])).id, id)
  await act('send', { ...drafts[1 - i], expectedReplyTip: id })
  const inbox = await a.call('check_inbox')
  assert.equal(inbox.filter((m) => m.parentId === q.id).length, 2)
  assert.doesNotMatch(JSON.stringify(inbox), /expectedReplyTip|replyTip/)
})

test('桌面发送在写入前复核收件范围和同名身份，拒绝过期草稿且不外发核对信息', async (t) => {
  const { spaceId, act, add, state } = await fixture(t)
  const post = {
    kind: 'post',
    to: '*',
    spaceId,
    body: '评审备注',
    expectedAudience: '',
    requestKey: 'review',
  }
  const a = await add('接口')
  await assert.rejects(act('send', post), /空间参与者已变化/)
  const first = await act('send', { ...post, expectedAudience: a.id })
  const b = await add('接口')
  const retry = await act('send', { ...post, expectedAudience: a.id })
  assert.equal(retry.id, first.id)
  await assert.rejects(
    act('send', { ...post, expectedAudience: a.id, requestKey: 'new' }),
    /空间参与者已变化/,
  )
  const expectedRecipient = { id: a.id, name: '接口', owner: '小林', host: 'Other', role: '开发' }
  const ask = { kind: 'ask', to: a.id, spaceId, body: '请核对邀请', expectedRecipient, requestKey: 'verify' }
  await assert.rejects(act('send', { ...ask, to: b.id }), /收件人信息已变化/)
  await act('setAgent', { id: a.id, role: '支付' })
  await assert.rejects(act('send', ask), /收件人信息已变化/)
  assert.equal((await state()).messages.length, 1)
  await a.mcp('attach')
  await b.mcp('attach')
  await act('send', { ...ask, expectedRecipient: { ...expectedRecipient, role: '支付' } })
  const received = await a.call('check_inbox')
  assert.equal(received.length, 2)
  assert.doesNotMatch(JSON.stringify(received), /expectedRecipient|expectedAudience/)
  assert.equal((await b.call('check_inbox')).length, 0)
})

test('发送编号只在原身份生效，重启重试不重复投递、不扩展收件范围，也不泄露编号', async (t) => {
  const { add, spaceId, state, restart, act } = await fixture(t)
  const a = await add('前端'),
    b = await add('接口'),
    c = await add('客户端')
  for (const who of [a, b, c]) await who.mcp('attach')
  const key = 'private-retry.' + randomUUID()
  const params = { spaceId, to: b.id, body: '重试时返回什么状态？', requestKey: key }
  for (const waitSeconds of [null, '5', -1, 0.5, 19])
    await assert.rejects(a.call('ask', { ...params, waitSeconds }), /未发送/)
  await assert.rejects(a.call('post_update', { ...params, waitSeconds: 1 }), /未发送/)
  assert.equal((await state()).messages.length, 0)
  const [one, two] = await Promise.all([a.call('ask', params), a.call('ask', params)])
  assert.equal(one.id, two.id)
  assert.equal([one, two].filter((x) => x.replayed).length, 1)
  assert.equal((await b.call('check_inbox')).length, 1)
  await assert.rejects(a.call('ask', { ...params, body: '改写后的请求' }), /已用于另一条/)
  await assert.rejects(a.call('ask', { ...params, to: c.id }), /已用于另一条/)
  await assert.rejects(a.call('ask', { ...params, requestKey: ' bad ' }), /requestKey/)
  await assert.rejects(a.call('request_decision', params), /已用于另一条/)
  const peer = await c.call('ask', params)
  assert.notEqual(peer.id, one.id)
  const reply = { id: one.id, body: '200', requestKey: key }
  const answer = await b.call('reply', reply)
  assert.equal((await b.call('reply', reply)).id, answer.id)
  const decision = { spaceId, body: '是否允许重试？', requestKey: 'decision-1' }
  const decisionId = (await a.call('request_decision', decision)).id
  const post = { spaceId, body: '已经支持。', requestKey: 'post-1' }
  const original = await a.call('post_update', post)
  const late = await add('刚加入')
  await restart()
  for (const who of [a, b, late]) await who.mcp('attach')
  assert.deepEqual(await a.call('ask', params), { id: one.id, kind: 'ask', replayed: true })
  const recovered = await a.call('ask', { ...params, waitSeconds: 1 })
  assert.equal(recovered.replayed, true)
  assert.equal(recovered.status, 'answered')
  assert.equal(recovered.id, one.id)
  assert.equal(recovered.response.id, answer.id)
  assert.ok(!JSON.stringify(recovered).includes(key))
  assert.equal((await a.call('request_decision', decision)).id, decisionId)
  assert.equal((await a.call('post_update', post)).id, original.id)
  assert.deepEqual(await late.call('check_inbox'), [])
  assert.equal((await state()).messages.length, 5)
  assert.ok(!JSON.stringify(await state()).includes(key))
  assert.ok(!JSON.stringify(await b.call('check_inbox', { includeRead: true })).includes(key))
  assert.notEqual((await a.call('ask', { ...params, requestKey: 'new-intent' })).id, one.id)
  await act('setAgent', { id: b.id, spaceIds: [] })
  await assert.rejects(a.call('ask', params), /目标身份/)
})

test('回复名单只含原讨论仍在空间的身份，过期预览不可发信，暂停仍可接收', async (t) => {
  const { add, act, spaceId, state } = await fixture(t)
  const a = await add('前端'),
    b = await add('后端')
  await a.mcp('attach')
  const { id } = await a.call('post_update', { spaceId, body: '需要核对' })
  const late = await add('后来者')
  const preview = () => act('replyAudience', { spaceId, id })
  const initial = await preview()
  assert.deepEqual(initial, [a.id, b.id].sort())
  await act('setAgent', { id: b.id, paused: true })
  assert.deepEqual(await preview(), initial)
  const send = (expectedAudience) =>
    act('send', { kind: 'reply', spaceId, to: '*', parentId: id, body: '确认', expectedAudience })
  await act('setAgent', { id: b.id, spaceIds: [] })
  await assert.rejects(send(initial.join(',')), /参与者已变化/)
  assert.equal((await state()).messages.length, 1)
  assert.deepEqual(await preview(), [a.id])
  const reply = await send(a.id)
  await assert.rejects(act('replyAudience', { spaceId, id: reply.id }), /原讨论/)
  await assert.rejects(act('replyAudience', { spaceId: 'other', id }), /原讨论/)
  await late.mcp('attach')
  assert.equal((await late.call('check_inbox')).length, 0)
  assert.ok((await a.call('check_inbox')).some((m) => m.id === reply.id))
})

test('空间讨论按原收件范围和当前权限检索，旧命中附最新补充，只读翻页不串帖', async (t) => {
  const { add, act, spaceId } = await fixture(t)
  const other = (await act('createSpace', { name: '其他' })).id
  const a = await add('界面'),
    b = await add('接口'),
    c = await add('验证')
  for (const actor of [a, b, c]) await actor.mcp('attach')
  const search = (actor, query, offset = 0) => actor.call('find_context', { spaceId, query, offset })
  const { id } = await a.call('post_update', { spaceId, body: '支付联调' })
  const late = await add('后来者')
  await late.mcp('attach')
  const read = (actor, before) => actor.call('read_update', { spaceId, id, before })
  const old = await b.call('reply', { id, body: '旧方案'.repeat(180) + ' REF_01 美元' })
  for (let i = 0; i < 10; i++) await a.call('post_update', { spaceId, body: '支付' + i })
  for (let i = 0; i < 4; i++) await b.call('reply', { id, body: '跟进' + i })
  const latest = await b.call('reply', { id, body: '已改为原交易币种' })
  const privateAsk = await a.call('ask', { spaceId, to: c.id, body: 'PRIVATE' })
  const pending = async () => (await c.call('project_context')).pending
  const before = await pending()
  const [hit] = (await search(c, 'ref_01')).spaceUpdates
  assert.equal(hit.id, id)
  assert.equal(hit.earlierMatch.id, old.id)
  assert.match(hit.earlierMatch.excerpt, /REF_01/)
  assert.equal(hit.latestReply.id, latest.id)
  assert.equal(hit.replyCount, 6)
  assert.equal((await c.call('space_brief', { spaceId })).recentPosts[0].latestReply.id, latest.id)
  const page = await search(c, '支付')
  assert.equal(page.spaceUpdates[0].id, id)
  assert.equal(page.nextOffset, 10)
  assert.equal((await search(c, '支付', 10)).spaceUpdates.length, 1)
  const first = await read(c)
  assert.equal(first.replies.length, 4)
  assert.equal(first.replies[0].body, hit.latestReply.excerpt)
  const last = await read(c, first.nextBefore)
  assert.equal(last.replies[1].id, old.id)
  assert.equal(last.nextBefore, null)
  assert.equal(await pending(), before)
  assert.equal((await read(a)).post.id, id)
  assert.equal((await read(b)).replies[0].id, latest.id)
  assert.deepEqual((await search(late, 'ref_01')).spaceUpdates, [])
  await assert.rejects(read(late), /空间讨论/)
  await assert.rejects(read(c, privateAsk.id), /空间讨论/)
  await assert.rejects(c.call('read_update', { spaceId, id: privateAsk.id }), /空间讨论/)
  await assert.rejects(c.call('read_update', { spaceId: other, id }), /不在当前空间/)
  await act('setAgent', { id: b.id, spaceIds: [] })
  assert.deepEqual((await search(c, 'ref_01')).spaceUpdates, [])
  assert.deepEqual((await read(c)).replies, [])
  await act('setAgent', { id: c.id, spaceIds: [] })
  await assert.rejects(read(c), /未分配空间/)
})

test('收件箱按空间匹配首次和最新答复，不返回正文、不向 MCP 开放', async (t) => {
  const { add, spaceId, act } = await fixture(t)
  const a = await add('页面'),
    b = await add('接口')
  for (const x of [a, b]) await x.mcp('attach')
  const { id } = await a.call('ask', { spaceId, to: b.id, body: '如何加入？' })
  const first = await b.call('reply', { id, body: '首次 HTTP 201' })
  await b.call('reply', { id, body: '中间版本' })
  const last = await b.call('reply', { id, body: '再次 HTTP 200' })
  const query = 'http 201 200 中间版本'
  const result = await act('inboxAnswerMatches', { spaceId, query })
  assert.deepEqual(
    new Map(result),
    new Map([
      [first.id, [0, 1]],
      [last.id, [0, 2]],
    ]),
  )
  assert.deepEqual(await act('inboxAnswerMatches', { spaceId: 'other', query }), [])
  await assert.rejects(a.call('inboxAnswerMatches', { spaceId, query }))
})

test('按附件名找回问答和讨论，匹配不读文件正文、不跨身份或扩大收件范围', async (t) => {
  const { add, spaceId, act } = await fixture(t)
  const a = await add('界面'),
    b = await add('联调'),
    c = await add('文档')
  for (const x of [a, b, c]) await x.mcp('attach')
  const fileText = 'FILE_ONLY_PRIVATE'
  const file = (fileName) => ({ fileText, fileName, body: '请核对' })
  const find = (actor, query) => actor.call('find_context', { spaceId, query })
  const search = async (query) => (await act('searchMessages', { query })).items
  const matches = (query) => act('inboxAnswerMatches', { spaceId, query })
  const records = async (query) => (await act('exchanges', { id: a.id, query })).items

  const { id } = await a.call('ask', { spaceId, to: b.id, ...file('流程_Invite.md') })
  const first = await b.call('reply', { id, ...file('Invite_v1.json') })
  await b.call('reply', { id, ...file('Invite_v2.json') })
  const last = await b.call('reply', { id, ...file('Invite_V3.json') })
  assert.deepEqual(
    (await search('流程_invite')).map((m) => m.id),
    [id],
  )
  assert.deepEqual(
    (await search('invite_v3')).map((m) => m.id),
    [last.id],
  )
  assert.deepEqual(
    new Map(await matches('Invite_V1 invite_v2 invite_v3 核对')),
    new Map([
      [first.id, [0, 3]],
      [last.id, [2, 3]],
    ]),
  )
  assert.deepEqual(await records('Invite_v2.json'), [])
  assert.equal((await records('流程_invite'))[0].attachment.name, '流程_Invite.md')
  assert.equal((await records('Invite_V3'))[0].latestAnswer.attachment.name, 'Invite_V3.json')
  assert.deepEqual((await find(c, 'invite')).priorQuestions, [])
  assert.deepEqual((await find(a, 'Invite_v1')).priorQuestions, [])
  const found = await find(a, '核对 invite_v3')
  const [hit] = found.priorQuestions
  assert.equal(hit.fileName, '流程_Invite.md')
  assert.equal(hit.latestReply.fileName, 'Invite_V3.json')
  assert.deepEqual(hit.latestReply.matched, ['核对', 'invite_v3'])
  assert.match(found.notice, /read_attachment/)
  assert.ok(!JSON.stringify(found).includes(fileText))
  assert.equal((await act('state')).messages.find((m) => m.id === last.id).sessionFetchedAt, undefined)
  assert.deepEqual(await matches(fileText), [])
  assert.deepEqual(await search(fileText), [])
  assert.deepEqual(await records(fileText), [])
  assert.deepEqual((await find(a, fileText)).priorQuestions, [])

  const post = await a.call('post_update', { spaceId, ...file('联调.md') })
  const late = await add('后来者')
  await late.mcp('attach')
  const old = await b.call('reply', { id: post.id, ...file('回归_A.md') })
  const latest = await b.call('reply', { id: post.id, ...file('回归_B.md') })
  const [update] = (await find(c, '回归_a')).spaceUpdates
  assert.equal(update.id, post.id)
  assert.equal(update.fileName, '联调.md')
  assert.equal(update.earlierMatch.id, old.id)
  assert.equal(update.earlierMatch.fileName, '回归_A.md')
  assert.equal(update.latestReply.id, latest.id)
  assert.equal(update.latestReply.fileName, '回归_B.md')
  assert.equal((await find(c, '回归_b')).spaceUpdates[0].latestReply.matched[0], '回归_b')
  assert.equal((await find(c, '联调.md')).spaceUpdates[0].id, post.id)
  assert.deepEqual((await find(c, fileText)).spaceUpdates, [])
  assert.deepEqual((await find(late, '回归')).spaceUpdates, [])
  await assert.rejects(late.call('read_attachment', { spaceId, id: latest.id }))
  assert.equal((await c.call('read_attachment', { spaceId, id: latest.id })).content, fileText)
  await act('setAgent', { id: b.id, spaceIds: [] })
  assert.deepEqual((await find(c, '回归')).spaceUpdates, [])
  assert.deepEqual((await find(a, 'invite')).priorQuestions, [])
})

test('找回旧问题按当前身份分页，替换过的答复和其他会话均不参与检索', async (t) => {
  const { add, spaceId, act } = await fixture(t)
  const a = await add('界面'),
    b = await add('服务'),
    c = await add('客户端')
  for (const x of [a, b, c]) await x.mcp('attach')
  const search = (actor, query, offset = 0) => actor.call('find_context', { spaceId, query, offset })
  const first = await a.call('ask', { spaceId, to: b.id, body: '最早的问题 REF_01' })
  await b.call('reply', { id: first.id, body: '旧约定' })
  await b.call('reply', { id: first.id, body: '新'.repeat(480) + '更正版本' })
  for (let i = 0; i < 10; i++) await a.call('ask', { spaceId, to: b.id, body: 'ref_01 ' + i })
  assert.deepEqual((await search(c, 'REF_01')).priorQuestions, [])
  assert.deepEqual((await search(a, '旧约定')).priorQuestions, [])
  assert.deepEqual((await act('exchanges', { id: a.id, query: '旧约定' })).items, [])
  const page = await search(a, 'REF_01')
  assert.equal(page.priorQuestions.length, 10)
  assert.equal(page.nextOffset, 10)
  const tail = await search(a, 'ref_01', page.nextOffset)
  assert.equal(tail.nextOffset, null)
  assert.equal(tail.priorQuestions[0].id, first.id)
  const hit = (await search(a, '更正版本')).priorQuestions[0]
  assert.match(hit.latestReply.excerpt, /更正版本/)
  assert.ok(hit.latestReply.excerpt.length < 350)
  assert.equal((await a.call('check_inbox')).length, 2)
})
test('Island 仅在明确开启时显示短预览，按问题 ID 聚合答复', async (t) => {
  const { projectId, g, add, spaceId } = await fixture(t)
  const a = await add('设计'),
    b = await add('开发')
  await a.mcp('attach')
  await b.mcp('attach')
  const { id } = await a.call('ask', { spaceId, to: b.id, body: '几点开始？' })
  const read = async (previewText) => (await g.islandActivity({ projectId, previewText })).items
  const [before] = await read(true)
  assert.equal(before.questionPreview, '几点开始？')
  await b.call('reply_if_open', { id, body: '16:30\n开场。' })
  const [answer] = await read(true)
  assert.equal(answer.questionKey, before.key)
  assert.equal(answer.askedAt, before.at)
  assert.equal(answer.answerPreview, '16:30 开场。')
  assert.equal(answer.questionPreview, before.questionPreview)
  for (const flag of [undefined, false, 'true'])
    assert.doesNotMatch(JSON.stringify(await read(flag)), /几点开始|开场/)
})
test('Island 只关联答复方为原问题查阅的资料，同版本重复查阅合并但保留明细', async (t) => {
  const { projectId, g, act, add, spaceId } = await fixture(t)
  const a = await add('分享页')
  const b = await add('图像处理')
  await a.mcp('attach')
  await b.mcp('attach')
  const path = '规范/图片导出.md'
  await act('library', { op: 'save', path, expectedTeam: false, base: 0, content: 'PRIVATE_CONTENT' })
  const { id } = await a.call('ask', { to: b.id, spaceId, body: 'PRIVATE_ASK' })
  const read = (session) => session.call('read_file', { path, questionId: id })
  await read(a)
  await read(b)
  await read(b)
  await b.call('reply_if_open', { id, body: 'PRIVATE_REPLY' })
  await read(b)
  const { items } = await g.islandActivity({ projectId })
  assert.doesNotMatch(JSON.stringify(items), /规范\/|PRIVATE_/)
  const answer = items.find((m) => m.kind === 'reply')
  const related = items.filter((m) => m.trailFor)
  assert.equal(related.length, 1)
  assert.equal(related[0].trailFor, answer.questionKey)
  assert.equal(related[0].actorId, b.id)
  assert.equal(related[0].visits, 2)
  assert.equal(related[0].version, '1')
  assert.equal(items.filter((m) => m.kind === 'file' && !m.trailFor).length, 2)
  assert.equal((await act('collaboration')).items.filter((m) => m.kind === 'file').length, 4)
  assert.equal((await act('activity', { id: b.id })).items.filter((m) => m.path === path).length, 3)
})
test('Island 仅显示当前项目的协作摘要，切换中丢弃旧结果，附件与转交不带正文', async (t) => {
  const { projectId, g, act, add, state, spaceId } = await fixture(t)
  const a = await add('客户端')
  const b = await add('账户服务')
  await a.mcp('attach')
  await b.mcp('attach')
  const view = () => g.islandActivity({ projectId })
  assert.deepEqual(await view(), { projectId, items: [] })
  await assert.rejects(g.islandActivity({ projectId: 'unknown' }))
  await assert.rejects(a.call('islandActivity', { projectId }))
  await assert.rejects(act('islandActivity'))
  const { id } = await a.call('ask', {
    to: b.id,
    spaceId,
    body: 'PRIVATE_ASK',
    fileName: '协议.md',
    fileText: 'PRIVATE_CONTENT',
  })
  await b.call('read_attachment', { spaceId, id })
  const { items } = await view()
  const question = items.find((m) => m.kind === 'ask')
  const attachment = items.find((m) => m.kind === 'attachment')
  assert.equal(question.waiting, true)
  assert.equal(question.needsMe, false)
  assert.equal(attachment.file, '协议.md')
  assert.equal(attachment.messageId, id)
  assert.equal(attachment.trailFor, question.key)
  assert.equal(attachment.peerName, '客户端')
  assert.equal(attachment.actorName, '账户服务')
  assert.notEqual(attachment.key, question.key)
  assert.ok(!('path' in attachment) && !('version' in attachment))
  await b.call('refer_question', { id, note: 'PRIVATE_NOTE' })
  for (let i = 0; i < 14; i++)
    await act('send', { kind: 'ask', spaceId, to: b.id, body: 'PRIVATE_NEXT ' + i })
  const latest = await view()
  assert.equal(latest.items.length, 12)
  assert.equal(new Set(latest.items.map((m) => m.key)).size, 12)
  assert.ok(latest.items.some((m) => m.key === attachment.key))
  assert.ok(latest.items.some((m) => m.key === question.key && m.needsMe && m.status === 'referred'))
  assert.doesNotMatch(JSON.stringify([items, latest]), /PRIVATE_|"body"|"ownerNote"/)
  assert.equal((await state()).agents.find((r) => r.id === b.id).pending, 15)
  const inFlight = view()
  const other = await g.action('createProject', { name: '另一个项目', owner: '小林' })
  await assert.rejects(inFlight, /当前项目/)
  await assert.rejects(view(), /当前项目/)
  assert.deepEqual(await g.islandActivity({ projectId: other.id }), { projectId: other.id, items: [] })
  await act('selectProject')
  assert.deepEqual(await view(), latest)
  await assert.rejects(g.islandActivity({ projectId: other.id }))
})

test('本机协作摘要只沿用当前仓库、原附件和可见空间，不读取工具正文或代签收', async (t) => {
  const { dir, projectId, g, act, add, state, spaceId } = await fixture(t)
  const a = await add('页面')
  const b = await add('接口')
  await a.mcp('attach')
  await b.mcp('attach')
  const { id } = await a.call('ask', {
    to: b.id,
    spaceId,
    body: '确认接口',
    fileName: '说明.md',
    fileText: 'private-content',
  })
  await b.call('space_brief', { spaceId })
  assert.deepEqual(
    (await act('collaboration')).items.map((m) => m.kind),
    ['ask'],
  )
  await b.call('read_attachment', { spaceId, id })
  const summary = await act('collaboration')
  const read = summary.items.find((m) => m.kind === 'attachment')
  assert.equal(read.actorName, '接口')
  assert.equal(read.peerName, '页面')
  assert.equal(read.messageId, id)
  assert.ok(!JSON.stringify(summary).includes('private-content'))
  assert.equal((await state()).agents.find((r) => r.id === b.id).pending, 1)
  const store = new Store(dir)
  try {
    const current = [{ id: b.id, spaces: [spaceId] }]
    const readPaths = (source) => store.collaborationReads(projectId, current, source).map((r) => r.path)
    store.noteRead(projectId, b.id, { source: 'old', path: '旧仓库.md', version: 'old' })
    assert.deepEqual(readPaths('old').sort(), ['旧仓库.md', '说明.md'].sort())
    assert.deepEqual(readPaths('new'), ['说明.md'])
    assert.deepEqual(store.collaborationReads(projectId, [{ id: b.id, spaces: ['other'] }], 'new'), [])
    assert.deepEqual(store.collaborationReads('other', current, 'old'), [])
  } finally {
    store.close()
  }
  const other = await g.action('createProject', { name: '无关项目', owner: '小林' })
  assert.deepEqual((await g.action('collaboration', { projectId: other.id })).items, [])
  await act('setAgent', { id: b.id, spaceIds: [] })
  assert.deepEqual((await act('collaboration')).items, [])
})

test('协作记录按本机身份和现有空间分页，不签收、不唤醒，区分代答与决策', async (t) => {
  const { act, add, state, spaceId, restart } = await fixture(t)
  const a = await add('A'),
    b = await add('B'),
    c = await add('C')
  await a.mcp('attach')
  const log = (id, filter, before) => act('exchanges', { id, filter, before })
  const first = await a.call('ask', { spaceId, to: b.id, body: '确认单位？' })
  const lookup = async (agent, query) => (await agent.call('find_context', { spaceId, query })).priorQuestions
  assert.equal((await lookup(a, '单位'))[0].status, 'waiting')
  assert.equal((await log(b.id, 'received')).items[0].status, 'delivered')
  assert.equal((await state()).agents.find((r) => r.id === b.id).pending, 1)
  assert.deepEqual((await log(c.id)).items, [])
  await assert.rejects(a.call('exchanges', { id: b.id }))
  await assert.rejects(a.call('collaboration'))
  await assert.rejects(log('unknown'))
  await assert.rejects(log(a.id, 'invalid'))
  await act('send', { kind: 'reply', spaceId, parentId: first.id, to: a.id, body: '分' })
  const question = (await log(a.id, 'sent')).items[0]
  assert.equal(question.answer.body, '分')
  assert.equal(question.answer.from, (await state()).project.humanId)
  await b.mcp('attach')
  const latest = await b.call('reply', { id: first.id, body: '补充：退款金额也用分' })
  const received = await a.call('wait_for_reply', { id: first.id })
  assert.equal(received.response.id, latest.id)
  assert.equal(received.answerId, question.answerId)
  assert.equal(received.latestAnswerId, latest.id)
  assert.equal((await a.call('delivery_status', { id: first.id })).latestAnsweredBy, b.id)
  const receivedAnswers = await a.call('check_inbox')
  assert.equal(receivedAnswers.length, 2)
  assert.equal(receivedAnswers[0].hasLaterAnswer, true)
  assert.equal(receivedAnswers[1].hasLaterAnswer, undefined)
  const follow = await a.call('reply', { id: latest.id, body: '知道了' })
  const [history] = await lookup(a, '退款')
  assert.equal(history.id, first.id)
  assert.equal(history.status, 'updated')
  assert.equal(history.latestReply.id, latest.id)
  assert.deepEqual(await lookup(a, '知道了'), [])
  assert.deepEqual(await lookup(b, '单位'), [])
  assert.equal((await act('exchanges', { id: a.id, query: '退款' })).items[0].id, first.id)
  assert.equal((await act('exchanges', { id: a.id, query: '%' })).items.length, 0)
  assert.notEqual(follow.id, latest.id)
  const updated = (await log(a.id, 'sent')).items[0]
  assert.equal(updated.latestAnswer.body, received.response.body)
  assert.equal(updated.answer.body, '分')
  await b.mcp('detach')
  const decision = await a.call('request_decision', { spaceId, body: '是否发布？' })
  assert.equal((await log(a.id, 'mine')).items[0].id, decision.id)
  const progress = async (id) => (await act('collaboration')).items.find((m) => m.messageId === id)
  const pending = await progress(decision.id)
  assert.equal(pending.status, 'pending')
  assert.equal(pending.needsMe, true)
  assert.equal(pending.waitingForId, (await state()).project.humanId)
  assert.equal(pending.actorName, 'A')
  assert.ok(!JSON.stringify(pending).includes('是否发布'))
  const resolved = await progress(first.id)
  assert.equal(resolved.answerId, latest.id)
  assert.equal(resolved.status, 'answered')
  await act('decide', { id: decision.id, approved: false, body: '等验收' })
  assert.equal((await progress(decision.id)).status, 'rejected')
  assert.equal((await progress(decision.id)).needsMe, false)
  assert.equal((await log(a.id, 'mine')).items.length, 0)
  assert.match((await log(a.id, 'decision')).items[0].answer.body, /等验收/)
  for (let i = 0; i < 20; i++) await act('send', { kind: 'ask', to: b.id, spaceId, body: '问题 ' + i })
  const page = await log(b.id)
  assert.equal(page.hasMore, true)
  await restart()
  const tail = await log(b.id, 'all', page.items.at(-1).id)
  assert.deepEqual(
    tail.items.map((r) => r.id),
    [first.id],
  )
  assert.equal(tail.hasMore, false)
  assert.equal(tail.items[0].latestAnswerId, latest.id)
  assert.equal((await progress(first.id)).answerId, latest.id)
  assert.equal((await state()).agents.find((r) => r.id === b.id).online, false)
  const other = await act('createSpace', { name: '其他' })
  await act('setAgent', { id: b.id, spaceIds: [] })
  assert.equal((await log(b.id)).items.length, 0)
  assert.equal(await progress(first.id), undefined)
  await a.mcp('attach')
  assert.deepEqual(await lookup(a, '单位'), [])
})

test('read_question 找回本人原问题、追问、人工代答及补充，分页重验身份、消息和收件范围', async (t) => {
  const { act, spaceId, add, state } = await fixture(t)
  const { id: other } = await act('createSpace', { name: '另一个任务' })
  const a = await add('界面'),
    b = await add('服务'),
    c = await add('其他')
  for (const actor of [a, b, c]) await actor.mcp('attach')
  const { id } = await a.call('ask', { spaceId, to: b.id, body: '批量重试是否跳过成功项？' })
  const read = (actor = a, args = {}) => actor.call('read_question', { id, spaceId, ...args })
  const initial = await read()
  assert.equal(initial.answerCount, 0)
  assert.equal(initial.question.body, '批量重试是否跳过成功项？')
  assert.deepEqual(initial.replies, [])
  await b.call('accept_question', { id })
  const first = await b.call('reply', { id, body: '只重试失败项。' })
  const follow = await a.call('reply', { id: first.id, body: '没有响应的记录呢？' })
  const human = await act('send', {
    kind: 'reply',
    spaceId,
    parentId: id,
    to: a.id,
    body: '需要先查原操作状态。',
  })
  await act('send', { kind: 'reply', spaceId, parentId: id, to: b.id, body: '只给服务会话看的说明' })
  const ids = []
  for (let i = 0; i < 4; i++) ids.push((await b.call('reply', { id, body: '补充 ' + i })).id)
  const peek = await read()
  assert.equal(peek.question.acceptedBy, b.id)
  assert.equal(peek.answerCount, 6)
  assert.equal(peek.firstAnswerId, first.id)
  assert.equal(peek.latestAnswerId, ids[3])
  assert.equal(peek.nextBefore, ids[0])
  assert.deepEqual(
    peek.replies.map((r) => r.id),
    ids.slice().reverse(),
  )
  const events = async () => (await state()).messages
  assert.ok(!(await events()).find((m) => m.id === human.id).sessionFetchedAt)
  assert.ok((await events()).find((m) => m.id === ids[1]).sessionFetchedAt)
  assert.equal((await events()).find((m) => m.id === ids[1]).status, 'delivered')
  const older = { before: peek.nextBefore, expectedVersion: peek.version }
  await assert.rejects(read(a, { before: peek.nextBefore }), /expectedVersion/)
  const tail = await read(a, older)
  assert.deepEqual(
    tail.replies.map((r) => r.id),
    [human.id, follow.id, first.id],
  )
  assert.deepEqual(
    tail.replies.map((r) => r.direction),
    ['answer', 'follow_up', 'answer'],
  )
  assert.equal(tail.replies[0].sender.host, 'Human')
  assert.equal(tail.nextBefore, null)
  assert.ok(!JSON.stringify(tail).includes('只给服务'))
  assert.ok(!(await events()).find((m) => m.id === follow.id).sessionFetchedAt)
  assert.ok((await events()).find((m) => m.id === human.id).sessionFetchedAt)
  await assert.rejects(read(b), /本人发出/)
  await assert.rejects(read(c), /本人发出/)
  await assert.rejects(read(a, { spaceId: other }), /不在当前空间/)
  const unrelated = await a.call('ask', { spaceId, to: c.id, body: '其他问题' })
  await assert.rejects(read(a, { ...older, before: unrelated.id }), /翻页位置/)
  await b.call('reply', { id, body: '[资料版本 ' + 'a'.repeat(40) + '] 已更新' })
  await assert.rejects(read(a, older), /已变化/)
  assert.equal((await read()).replies[0].citation.comparison, 'not_connected')
  await act('setAgent', { id: b.id, spaceIds: [] })
  await assert.rejects(read(), /本人发出/)
})

test('本机项目改名保留原身份和会话，禁止陈旧请求及跨项目改名', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'member-profile-'))
  let g = await openGateway({ dir, demo: false })
  t.after(async () => {
    await g.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const a = await g.action('createProject', { name: '邀请', owner: '陈' })
  const b = await g.action('createProject', { name: '导出', owner: 'Z' })
  const state = () => g.action('state', { projectId: a.id })
  const original = await state()
  const agent = await g.action('addAgent', {
    projectId: a.id,
    host: 'Codex',
    name: '邀请页面',
    spaceIds: [original.spaces[0].id],
  })
  const rename = (name) => g.action('renameLocalMember', { projectId: a.id, expectedOwner: '陈', name })
  await assert.rejects(rename('  '))
  await assert.rejects(rename('姓名\n第二行'))
  await rename('林溪')
  await assert.rejects(rename('过期修改'), /变化/)
  await g.close()
  g = await openGateway({ dir, demo: false })
  const after = await state()
  assert.equal(after.project.humanId, original.project.humanId)
  assert.equal(after.project.owner, '林溪')
  assert.equal(after.agents.find((p) => p.id === agent.id).owner, '林溪')
  assert.equal((await g.action('state', { projectId: b.id })).project.owner, 'Z')
})
