import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { discoveryTool, findContext } from '../gateway/discovery.mjs'
import { openGateway } from '../gateway/index.mjs'
import { attach } from '../scripts/mcp-client.mjs'
import { isolatedProfile } from './host-fixture.mjs'

test(
  '真实 MCP 按页发现关联标题，正文按需搜索，旧引用仍可核实，不泄露本机仓库内容',
  { timeout: 40000 },
  async (t) => {
    const profile = isolatedProfile(t)
    const cleanup = []
    const g = await openGateway({ dir: join(profile.root, 'gateway'), demo: false })
    t.after(async () => {
      await Promise.all(cleanup.map((fn) => fn()))
      await g.close()
      profile.cleanup()
    })
    const path = '退款/契约.md'
    const head = 'b'.repeat(40)
    const { id: projectId } = await g.action('createProject', { name: '项目', owner: '甲' })
    const act = (op, data = {}) => g.action(op, { projectId, ...data })
    const spaceId = (await act('state')).spaces[0].id
    const { id } = await act('addAgent', { host: 'Other', name: '请求方', spaceIds: [spaceId] })
    const peer = await act('addAgent', { host: 'Codex', name: '退款', role: 'AMOUNT', spaceIds: [spaceId] })
    const host = await attach(g, projectId, id, cleanup)
    const find = (options = {}) =>
      host.call('find_context', { spaceId, query: 'amount 退款，AMOUNT', ...options })
    const empty = await find()
    assert.equal(empty.knowledge.source, 'library')
    assert.equal(empty.knowledge.total, 0)
    assert.deepEqual(await host.call('check_updates'), { configured: true, changes: [] })
    assert.equal(empty.collaborators[0].id, peer.id)
    const reference = '[资料版本 ' + head + '] 请核对本次验收结果。'
    const post = await act('send', { spaceId, kind: 'post', to: '*', body: reference })
    const thread = () => host.call('read_update', { spaceId, id: post.id })
    assert.deepEqual((await thread()).post.citation, {
      commit: head,
      comparison: 'not_connected',
      stale: false,
    })
    await assert.rejects(act('gitConfigure', { remote: profile.cwd }), /项目资料已改用资料库/)
    const viaInbox = (await host.call('check_inbox')).find((item) => item.id === post.id)
    assert.equal(viaInbox.body, reference)
    assert.equal(viaInbox.citation.comparison, 'not_connected')
    const messagesBefore = (await act('state')).messages
    assert.deepEqual(
      messagesBefore.map((m) => m.id),
      [post.id],
    )
    const refs = [path, ...Array.from({ length: 64 }, (_, i) => '资料/amount-' + i)]
    for (const title of refs)
      await act('library', {
        op: 'save',
        path: title,
        base: 0,
        content: 'amount PRIVATE_EXCERPT',
        expectedTeam: false,
      })
    await act('setRefs', { spaceId, refs: [...refs, '../PRIVATE_LOCAL', '../退款_PRIVATE'] })
    const brief = await host.call('space_brief', { spaceId })
    assert.deepEqual(brief.knowledge.paths, refs.slice(0, 16))
    assert.equal(brief.knowledge.nextRefOffset, 16)
    assert.equal(brief.knowledge.referenceCount, 65)
    const last = await host.call('space_brief', { spaceId, refOffset: 64 })
    assert.deepEqual(last.knowledge.paths, refs.slice(64))
    assert.equal(last.knowledge.nextRefOffset, null)
    const available = await host.call('search_files', { query: 'PRIVATE_EXCERPT' })
    assert.equal(available.length, 60)
    assert.ok(!JSON.stringify(available).includes('PRIVATE_EXCERPT'))
    const before = (await act('state')).knowledge.readsVersion
    const result = await find()
    assert.deepEqual(result.keywords, ['amount', '退款'])
    assert.equal(result.knowledge.total, 65)
    assert.equal(result.knowledge.truncated, true)
    assert.equal(result.knowledge.scope, 'linkedTitles')
    assert.equal(result.knowledge.head, undefined)
    assert.ok(result.knowledge.files.every((row) => row.linked))
    assert.deepEqual(result.collaborators[0].matchedBy, { name: ['退款'], role: ['amount'] })
    assert.equal(result.nextOffset, 10)
    const paths = new Set()
    let page = result
    for (;;) {
      assert.equal(page.knowledge.source, 'library')
      assert.ok(!JSON.stringify(page).includes(head))
      assert.ok(!JSON.stringify(page).includes('PRIVATE'))
      assert.ok(!JSON.stringify(page).includes('workspace-cli-'))
      for (const row of page.knowledge.files) {
        assert.ok(!paths.has(row.path))
        paths.add(row.path)
      }
      if (page.nextOffset === null) break
      page = await find({ offset: page.nextOffset })
    }
    assert.equal(paths.size, 65)
    assert.deepEqual(paths, new Set(refs))
    assert.equal(page.knowledge.truncated, false)
    assert.equal((await act('state')).knowledge.readsVersion, before)
    assert.deepEqual((await act('state')).messages, messagesBefore)
    await assert.rejects(act('gitSync'), /项目资料已改用资料库/)
    await assert.rejects(find({ expectedHead: head, offset: 10 }), /重新查询/)
    await assert.rejects(find({ expectedSnapshot: head, offset: 10 }), /重新查询/)
    assert.deepEqual((await host.call('check_updates')).changes, [])
  },
)

function fixture() {
  const space = { id: 's', refs: ['x'] }
  const self = { id: 'self', name: '退款', spaceIds: ['s', 'other'] }
  const status = {
    configured: true,
    head: 'v1',
    sourceId: 'PRIVATE_ID',
    branch: 'main',
    remote: 'PRIVATE_REMOTE',
    lastSync: 10,
  }
  const members = [self]
  const runtime = {
    project: { spaces: [space, { id: 'other' }] },
    roster: () => members,
    db: {
      priorQuestions: () => ({ rows: [], hasMore: false }),
      spaceUpdates: () => ({ rows: [], hasMore: false }),
    },
    kb: {
      status: () => ({ ...status }),
      list: async () => [{ path: 'x', size: 2, excerpt: 'PRIVATE_EXCERPT' }],
    },
  }
  const search = (args = {}, check = () => {}) =>
    findContext(runtime, self, { spaceId: 's', query: '退款', ...args }, check)
  return { search, self, status, runtime, space, members }
}

test('候选按明确的姓名和职责给出依据，只列本空间内有效成员，无匹配不扩大范围', async () => {
  const { members, search, status } = fixture()
  status.configured = false
  assert.ok(discoveryTool.annotations.readOnlyHint)
  const peer = {
    name: '退款专家',
    owner: '甲',
    role: '金额接口',
    host: 'Codex',
    spaceIds: ['s', 'PRIVATE_SPACE'],
    gatewayOnline: true,
    online: false,
    key: 'PRIVATE_GRANT',
    memberId: 'PRIVATE_ID',
    live: { threadHint: 'PRIVATE_THREAD' },
  }
  for (let i = 0; i < 13; i++) members.push({ ...peer, id: 'id' + i })
  members.push(
    { ...peer, id: 'PRIVATE_PAUSED', paused: true },
    { ...peer, id: 'PRIVATE_SAMPLE', sample: true },
    { ...peer, id: 'PRIVATE_OTHER', spaceIds: ['other'] },
    { ...peer, id: 'PRIVATE_REMOVED', removed: true },
    { ...peer, id: 'h', name: '甲', role: '项目成员', host: 'Human', online: true },
  )
  const first = await search({ query: '退款 金额' })
  assert.equal(first.matchedCount, 13)
  assert.deepEqual(first.selection, { status: 'ambiguous', count: 13 })
  assert.equal(first.collaboratorCount, 14)
  assert.equal(first.collaborators.length, 10)
  assert.equal(first.collaborators[0].online, false)
  assert.equal(first.collaborators[0].gatewayOnline, true)
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE|self/)
  const second = await search({ query: '退款 金额', offset: first.nextOffset })
  assert.equal(second.collaborators.length, 3)
  assert.deepEqual(second.selection, first.selection)
  assert.equal(second.nextOffset, null)
  const none = await search({ query: 'delivery' })
  assert.equal(none.collaborators.length, 0)
  assert.deepEqual(none.selection, { status: 'none', count: 0 })
  assert.match(none.notice, /allMembers=true/)
  const all = await search({ query: 'delivery', allMembers: true })
  assert.equal(all.collaborators.length, 10)
  assert.equal(all.matchedCount, 0)
  assert.equal(all.nextOffset, 10)
  assert.doesNotMatch(JSON.stringify(all), /PRIVATE|self/)
})

test('人、截断职责、分散的关键词都不能被视为唯一会话，在线状态不替代职责', async () => {
  const { members, search } = fixture()
  const peer = { id: 'api', host: 'Codex', spaceIds: ['s'], name: '支付', role: '退款', online: false }
  members.push(peer, { ...peer, id: 'ui', name: '币种选择', role: '下拉框', online: true })
  const find = async () => (await search({ query: '退款 币种' })).selection
  assert.deepEqual(await find(), { status: 'partial', count: 0 })
  peer.role = '退款币种'
  assert.deepEqual(await find(), { status: 'unique', count: 1, id: 'api' })
  peer.host = 'Human'
  assert.deepEqual(await find(), { status: 'review', count: 1 })
  peer.host = 'Other'
  peer.role = 'x'.repeat(250) + '退款币种'
  assert.deepEqual(await find(), { status: 'review', count: 1 })
})

test('资料检索期间重新核对连接、空间与版本，检索失败不误报零条或返回部分内容', async () => {
  for (const change of [
    (f) => {
      f.self.spaceIds = ['other']
    },
    (f) => {
      f.runtime.project.spaces = []
    },
    (f) => {
      f.space.refs = []
    },
    (f) => {
      f.status.sourceId = 'PRIVATE_NEW'
    },
    (f) => {
      f.status.head = 'v2'
    },
  ]) {
    const f = fixture()
    f.runtime.kb.list = async () => {
      change(f)
      return []
    }
    await assert.rejects(f.search(), /重新查询/)
  }
  const { runtime, search, status } = fixture()
  let valid = true
  runtime.kb.list = async () => {
    valid = false
    throw Error('PRIVATE_ERROR')
  }
  await assert.rejects(
    search({}, () => {
      if (!valid) throw Error('lease lost')
    }),
    /lease lost/,
  )
  runtime.kb.list = async (word) => {
    if (word === 'b') throw Error('PRIVATE_ERROR')
    return [{ path: 'a', size: 10 }]
  }
  runtime.project.credentials = { git: { remote: 'PRIVATE_TEAM', branch: 'other' } }
  status.error = 'PRIVATE_SYNC'
  const partial = await search({ query: 'a b' })
  assert.equal(partial.knowledge.status, 'unavailable')
  assert.equal(partial.knowledge.total, null)
  assert.equal(partial.knowledge.matchesTeamSource, false)
  assert.equal(partial.knowledge.teamSource, 'different')
  runtime.project.credentials.git = { remote: status.remote, branch: status.branch }
  assert.equal((await search({ query: 'a' })).knowledge.teamSource, 'aligned')
  assert.equal(partial.knowledge.stale, true)
  assert.deepEqual(partial.knowledge.files, [])
  assert.doesNotMatch(JSON.stringify(partial), /PRIVATE/)
  status.busy = true
  assert.equal((await search()).knowledge.status, 'busy')
  for (const args of [
    { spaceId: 'hidden' },
    { query: '' },
    { query: ',' },
    { query: 'a b c d e f g' },
    { query: 'x\u202ay' },
    { to: 'unknown' },
    { offset: -1 },
    { allMembers: 1 },
  ])
    await assert.rejects(search(args))
})

test('版本引用只认行首完整提交号，移除不破坏缩进，提交号相同仍提示同步失败', async () => {
  const { citeVersion, compareCitation } = await import('../gateway/citation.mjs')
  const head = 'a'.repeat(40),
    other = head.slice(0, 39) + 'b'
  const text = '    code\n  more'
  const body = citeVersion(text, head)
  assert.equal(citeVersion(body, null), text)
  assert.equal(citeVersion(body, other), citeVersion(text, other))
  assert.equal(compareCitation(body, { head: other }).comparison, 'different')
  assert.deepEqual(compareCitation(body, { head, error: 'PRIVATE' }), {
    commit: head,
    comparison: 'same',
    stale: true,
  })
  for (const raw of [
    '文字' + body,
    body.replace(head, head.slice(0, 8)),
    body.replace(head, head + '0'),
    body.replace('] ', ']x'),
  ])
    assert.equal(compareCitation(raw, { head }), null)
})
