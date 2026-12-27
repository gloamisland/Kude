import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { Knowledge } from '../knowledge/index.mjs'
import { branchName, filePath, remoteName } from '../knowledge/git.mjs'
import { openGateway } from '../gateway/index.mjs'

function setup(t) {
  const tmp = realpathSync(tmpdir())
  const root = realpathSync(mkdtempSync(join(tmp, 'workspace-knowledge-')))
  const devices = []
  t.after(async () => {
    for (const device of devices) await device.close()
    assert.equal(dirname(realpathSync(root)), tmp)
    assert.ok(root.startsWith(join(tmp, 'workspace-knowledge-')))
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const remote = join(root, '本地 项目.git')
  const work = join(root, 'author')
  const data = join(root, 'device')
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))),
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@localhost',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@localhost',
  }
  const run = (cwd, ...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.autocrlf=false',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.quotepath=false',
        '-c',
        'core.hooksPath=' + join(root, 'no-hooks'),
        '-c',
        'init.templateDir=',
        ...args,
      ],
      { cwd, env, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim()
  run(root, 'init', '--bare', '-b', 'main', remote)
  run(root, 'init', '-b', 'main', work)
  const author = (...args) => run(work, ...args)
  const repo = (...args) => run(remote, ...args)
  const commit = (name, content) => {
    writeFileSync(join(work, name), content)
    author('add', '--', name)
    author('commit', '-m', 'seed')
    author('push', remote, 'main')
  }
  mkdirSync(join(work, 'docs'))
  commit('docs/退款.md', '# 退款\n金额字段 amount。\n')
  const open = () => {
    const kb = new Knowledge(data)
    devices.push(kb)
    return kb
  }
  return { remote, work, repo, author, commit, open, data }
}

test('问答来源只在本机保留，重启及重新应用后推送前仍要核对', async (t) => {
  const { open, remote, repo, commit } = setup(t)
  const kb = open()
  const { head: base } = await kb.configure({ remote })
  const question = { id: 'local-question-42', stamp: '["private-answer"]' }
  const input = { path: 'new.md', content: 'reviewed rule', base, question }
  await assert.rejects(
    kb.propose({
      ...input,
      checkQuestion: () => {
        throw Error('答复变化')
      },
    }),
    /答复变化/,
  )
  assert.equal(kb.proposals().length, 0)
  const created = await kb.propose({ ...input, checkQuestion: (q) => assert.deepEqual(q, question) })
  await kb.close()
  const resumed = open()
  assert.deepEqual((await resumed.review(created.id)).question, question)
  commit('else.md', 'unrelated')
  await resumed.sync()
  const item = await resumed.propose({
    base: resumed.status().head,
    path: input.path,
    content: input.content,
    reapplyFrom: created.id,
  })
  assert.deepEqual((await resumed.review(item.id)).question, question)
  let checks = 0
  await assert.rejects(
    resumed.approve(item.id, item.base, item.revision, undefined, (q) => {
      assert.deepEqual(q, question)
      if (++checks === 2) throw Error('审核期间有补充')
    }),
    /审核期间有补充/,
  )
  assert.equal(checks, 2)
  assert.equal(repo('branch', '--list', item.branch), '')
  assert.equal((await resumed.review(item.id)).status, 'pending')
  await resumed.approve(item.id, item.base, item.revision, undefined, (q) => assert.deepEqual(q, question))
  assert.equal(repo('show', item.branch + ':new.md'), input.content)
  assert.doesNotMatch(repo('show', item.branch), /private-answer|local-question/)
  assert.deepEqual(await resumed.publishedSources(), [])
  commit('new.md', input.content)
  await resumed.sync()
  assert.deepEqual(await resumed.publishedSources(), [
    { id: item.id, path: input.path, question: question.id },
  ])
  commit('new.md', 'changed since merge')
  await resumed.sync()
  assert.equal((await resumed.review(item.id)).status, 'published')
  assert.deepEqual(await resumed.publishedSources(item.id), [])
})

test('修订只替换已核对的本机问答提议，失败不撤稿，并发只产生一份新版', async (t) => {
  const { open, remote, repo } = setup(t)
  const kb = open()
  const { head: base, sourceId } = await kb.configure({ remote })
  const initial = {
    base,
    sourceId,
    path: 'docs/retry.md',
    content: 'private old draft',
    question: { id: 'question', stamp: 'first' },
    checkQuestion: () => {},
  }
  const old = await kb.propose(initial)
  const reviseFrom = { id: old.id, revision: old.revision }
  const edit = { ...initial, reviseFrom, content: 'corrected', question: { id: 'question', stamp: 'second' } }
  await assert.rejects(kb.propose({ ...edit, question: { id: 'different', stamp: 'second' } }), /原问题/)
  await assert.rejects(kb.propose({ ...edit, reviseFrom: { id: old.id, revision: 'other' } }), /已变化/)
  await assert.rejects(kb.propose({ ...edit, path: 'else.md' }), /已变化/)
  await assert.rejects(kb.propose({ ...edit, content: initial.content }), /没有变化/)
  await assert.rejects(
    kb.propose({
      ...edit,
      checkQuestion: () => {
        throw Error('核对失败')
      },
    }),
    /核对失败/,
  )
  assert.equal((await kb.review(old.id)).status, 'pending')
  assert.equal(kb.proposals().length, 1)
  const [winner, loser] = await Promise.allSettled([
    kb.propose(edit),
    kb.propose({ ...edit, content: 'concurrent' }),
  ])
  assert.equal(winner.status, 'fulfilled')
  assert.match(loser.reason.message, /已变化/)
  const latest = winner.value
  assert.equal(kb.proposals().length, 2)
  await kb.close()
  const reopened = open()
  const earlier = await reopened.review(old.id)
  assert.equal(earlier.next, latest.id)
  assert.equal(earlier.after, initial.content)
  assert.deepEqual(earlier.question, initial.question)
  const current = await reopened.review(latest.id)
  assert.equal(current.previous, old.id)
  assert.match(current.revisionDiff, /-private old draft/)
  assert.match(current.revisionDiff, /\+corrected/)
  assert.doesNotMatch(current.diff, /private old draft/)
  assert.deepEqual(current.question, edit.question)
  assert.equal(current.after, edit.content)
  await assert.rejects(
    reopened.approve(old.id, base, old.revision, undefined, () => {}),
    /已经处理/,
  )
  await assert.rejects(reopened.reject(old.id), /已经处理/)
  assert.equal(repo('branch', '--list', old.branch), '')
  await reopened.approve(latest.id, base, latest.revision, undefined, (q) =>
    assert.deepEqual(q, edit.question),
  )
  assert.equal(repo('rev-parse', latest.branch + '^'), base)
  assert.equal(repo('show', latest.branch + ':docs/retry.md'), edit.content)
  assert.doesNotMatch(repo('log', '-p', latest.branch), /private old draft|concurrent/)
})

test('不读工作目录。仅在审核确切版本后推一份差异，合并后自动识别', async (t) => {
  const { remote, work, repo, author, open } = setup(t)
  writeFileSync(join(work, 'docs/退款.md'), '本地私有改动')
  author('add', 'docs/退款.md')
  const staged = author('diff', '--cached')
  const kb = open()
  assert.equal(kb.status().configured, false)
  await assert.rejects(kb.list(), /连接/)
  const state = await kb.configure({ remote })
  assert.equal(state.branch, 'main')
  assert.equal(state.busy, false)
  const base = repo('rev-parse', 'main')
  assert.equal(state.head, base)
  const [item] = await kb.list('AMOUNT')
  assert.equal(item.path, 'docs/退款.md')
  assert.match(item.excerpt, /金额字段 amount/)
  assert.equal(item.line, 2)
  const mixed = await kb.list('docs/退款 AMOUNT amount', { mode: 'all', expectedSnapshot: state.snapshotId })
  assert.deepEqual(mixed, [item])
  assert.deepEqual(await kb.list('docs/退款 AMOUNT'), [])
  assert.deepEqual(await kb.list('docs/退款 单位', { mode: 'all' }), [])
  await assert.rejects(kb.list('一 二 三 四 五 六 七', { mode: 'all' }), /6 个关键词/)
  await assert.rejects(kb.list('金额', { mode: 'regex' }), /完整短语/)
  await assert.rejects(kb.list('amount', { expectedSnapshot: 'wrong' }), /快照/)
  assert.deepEqual(await kb.list('不存在的词'), [])
  assert.equal((await kb.list('退款.md'))[0].path, item.path)
  const first = await kb.read(item.path)
  assert.equal(first.content, '# 退款\n金额字段 amount。\n')
  const content = first.content + '单位为分。\n'
  const proposal = await kb.propose({
    path: item.path,
    content,
    base,
    author: 'agent A',
    note: '本地审核依据',
  })
  assert.equal(proposal.status, 'pending')
  assert.equal(repo('branch', '--list', proposal.branch), '')
  await assert.rejects(kb.read(item.path, proposal.revision), /已同步/)
  const review = await kb.review(proposal.id)
  assert.equal(review.before, first.content)
  assert.equal(review.after, content)
  assert.match(review.diff, /\+单位为分/)
  await assert.rejects(kb.approve(proposal.id, base, 'different'), /版本不匹配/)
  await assert.rejects(kb.approve(proposal.id, base), /版本不匹配/)
  await assert.rejects(kb.approve(proposal.id, 'wrongbase', proposal.revision), /版本不匹配/)
  await kb.close()

  const resumed = open()
  assert.equal(resumed.proposals()[0].revision, proposal.revision)
  const pushed = await resumed.approve(proposal.id, base, proposal.revision)
  assert.equal(pushed.status, 'pushed')
  assert.equal(repo('rev-parse', 'main'), base)
  assert.equal(repo('rev-parse', proposal.branch), proposal.revision)
  assert.equal(repo('show', proposal.branch + ':' + item.path), content.trim())
  assert.doesNotMatch(repo('log', '-1', '--format=%B', proposal.branch), /本地审核依据/)
  assert.equal((await resumed.read(item.path)).content, first.content)
  await assert.rejects(resumed.approve(proposal.id, base, proposal.revision), /已经处理/)
  // Simulate the repository maintainer accepting this PR by fast-forward.
  repo('update-ref', 'refs/heads/main', proposal.revision, base)
  const a = resumed.sync()
  assert.equal(resumed.sync(), a)
  await a
  assert.equal(resumed.proposals()[0].status, 'published')
  assert.deepEqual((await resumed.checkUpdates({ [item.path]: base })).changes, [
    { path: item.path, base, head: proposal.revision },
  ])
  assert.equal((await resumed.read(item.path)).content, content)
  assert.equal((await resumed.read(item.path, base)).content, first.content)
  assert.equal(author('diff', '--cached'), staged)
})

test('发布分支有变化时停止推送。拒绝提议和失败的重新配置保留旧资料', async (t) => {
  const { remote, repo, commit, open } = setup(t)
  const kb = open()
  const { head: base } = await kb.configure({ remote, branch: 'main' })
  const draft = { path: '资料/退款 规则.md', content: '测试\r\n', base }
  const p = await kb.propose(draft)
  assert.equal((await kb.review(p.id)).after, draft.content)
  commit('docs/退款.md', '# 退款\n单位更新\n')
  await assert.rejects(kb.approve(p.id, base, p.revision), /发布分支已有/)
  assert.equal(repo('branch', '--list', p.branch), '')
  assert.equal(kb.proposals()[0].status, 'stale')
  await assert.rejects(kb.propose(draft), /发布分支已有/)
  const q = await kb.propose({ ...draft, base: kb.status().head })
  assert.equal((await kb.reject(q.id)).status, 'rejected')
  await assert.rejects(kb.approve(q.id, q.base, q.revision), /已经处理/)
  await assert.rejects(kb.configure({ remote, branch: 'missing' }))
  assert.equal(kb.status().head, repo('rev-parse', 'main'))
  assert.equal((await kb.read('docs/退款.md')).content, '# 退款\n单位更新\n')
})

test('不接受未发布的任意 Git 表达式、二进制内容、越界或有覆盖风险的路径', async (t) => {
  const { remote, commit, open } = setup(t)
  commit('logo.png', Buffer.from([0, 1, 2]))
  const kb = open()
  const { head: base } = await kb.configure({ remote, branch: 'main' })
  for (const path of ['docs/退款.md/child', 'docs', 'logo.png', 'DOCS/退款.md']) {
    await assert.rejects(kb.propose({ path, base, content: 'hello' }))
  }
  for (const content of ['bad\0file', 'x'.repeat(512 * 1024 + 1)]) {
    await assert.rejects(kb.propose({ path: 'new', base, content }))
  }
  await assert.rejects(kb.read('logo.png'), /UTF-8/)
  await assert.rejects(kb.read('docs/退款.md', 'HEAD~1'), /发布版本/)
  await assert.rejects(kb.list('a\nb'), /控制字符/)
  assert.equal(kb.proposals().length, 0)
})

test('成员初次核对空间资料可定位失效关联、查看旧内容，仅展示唯一同内容的建议路径', async (t) => {
  const { remote, work, author, repo, commit, open } = setup(t)
  const kb = open()
  const old = 'docs/退款.md'
  const next = '接口说明 [新].md'
  const changed = 'docs/金额说明.md'
  commit(changed, '以元为单位')
  const { head: base } = await kb.configure({ remote })
  author('mv', '--', old, next)
  writeFileSync(join(work, '非文本'), Buffer.from([0, 0xff]))
  writeFileSync(join(work, '过大'), 'x'.repeat(512 * 1024 + 1))
  writeFileSync(join(work, '空文件'), '')
  author('add', '--', '非文本', '过大', '空文件')
  author('update-index', '--add', '--cacheinfo', '120000,' + author('rev-parse', 'HEAD:' + old) + ',链接')
  commit(changed, '以分为单位')
  const { head } = await kb.sync()
  const before = repo('show-ref')
  const { refs, truncated } = await kb.references([
    old,
    changed,
    '非文本',
    '过大',
    '空文件',
    '链接',
    '../越界',
    '未关联',
    old,
  ])
  assert.equal(truncated, false)
  assert.deepEqual(refs, [
    { path: old, state: 'missing', base, suggestedPath: next },
    { path: changed, state: 'present', base },
    { path: '非文本', state: 'binary' },
    { path: '过大', state: 'oversize' },
    { path: '空文件', state: 'present' },
    { path: '链接', state: 'unsupported' },
    { path: '../越界', state: 'invalid' },
    { path: '未关联', state: 'missing' },
  ])
  assert.match((await kb.diff(old, base, head)).before, /amount/)
  assert.equal((await kb.diff(changed, base, head)).after, '以分为单位')
  assert.equal(kb.status().readsVersion, 0)
  assert.equal(repo('show-ref'), before)
  author('update-index', '--force-remove', '--', '链接', '非文本', '过大')
  commit('副本.md', '# 退款\n金额字段 amount。\n')
  await kb.sync()
  assert.deepEqual((await kb.references([old, changed])).refs, [
    { path: old, state: 'missing', base },
    { path: changed, state: 'present' },
  ])
  assert.deepEqual((await kb.references(['链接', '非文本', '过大'])).refs, [
    { path: '链接', state: 'missing' },
    { path: '非文本', state: 'missing' },
    { path: '过大', state: 'missing' },
  ])
  const large = await kb.references(Array.from({ length: 270 }, (_, i) => 'id-' + i))
  assert.equal(large.truncated, true)
  assert.equal(large.refs.length, 256)
  repo('branch', 'other')
  await kb.configure({ remote, branch: 'other' })
  assert.deepEqual((await kb.references([old])).refs, [{ path: old, state: 'missing' }])
})

test('不允许危险路径、refspec、带凭据 URL 或外部传输命令', async () => {
  for (const s of ['/file', 'a/../../x', '.git/config', 'b\\x', 'foo:bar', 'nul', 'f\u202ex', 'a//b']) {
    assert.throws(() => filePath(s))
  }
  for (const s of ['-options', 'topic:refs/heads/a', 'test..a', 'team/proposal/fake', '.invalid']) {
    assert.throws(() => branchName(s))
  }
  for (const s of [
    'http://host/path',
    'https://user:pass@host/repo',
    'ext::cmd',
    '--flag',
    'ssh://-options/path',
    'https://host/repo?token=private',
    'file:///tmp/repo',
    'user@-host:repo',
  ]) {
    await assert.rejects(remoteName(s))
  }
  for (const s of ['https://host/repo', 'ssh://git@host:2222/path', 'git@host:org/project.git']) {
    assert.equal(await remoteName(s), s)
  }
})

test('断开后保留最新快照并标记过期，不相关提交无需通知，重新连接不会混用其他发布分支', async (t) => {
  const { remote, repo, commit, open } = setup(t)
  let kb = open()
  const { head: base } = await kb.configure({ remote })
  const path = 'docs/退款.md'
  const note = await kb.propose({ path, base, content: '待确认' })
  repo('branch', '-m', 'main', 'paused')
  await assert.rejects(kb.sync())
  assert.equal((await kb.checkUpdates({ [path]: base })).stale, true)
  await kb.close()
  kb = open()
  assert.match(kb.status().error, /上次同步失败/)
  assert.equal((await kb.checkUpdates()).stale, true)
  assert.match((await kb.read(path)).content, /amount/)
  await assert.rejects(kb.approve(note.id, base, note.revision))
  assert.equal(repo('branch', '--list', note.branch), '')
  repo('branch', '-m', 'paused', 'main')
  commit('docs/other.md', '不相关改动\n')
  const { head } = await kb.sync()
  assert.notEqual(head, base)
  const report = await kb.checkUpdates({ [path]: base })
  assert.equal(report.stale, false)
  assert.deepEqual(report.changes, [])
  repo('branch', 'release', base)
  await kb.configure({ remote, branch: 'release' })
  assert.deepEqual(kb.proposals(), [])
  await assert.rejects(kb.read('docs/other.md', head), /只能读取/)
  await kb.configure({ remote, branch: 'main' })
  assert.equal(kb.proposals()[0].id, note.id)
})

test('文档没变时核对仓库内链接，忽略外部路径、示例、图片与无关改动，区分删除和未读', async (t) => {
  const { remote, author, commit, open, work } = setup(t)
  const doc = 'docs/guide.md',
    target = 'handler v2.ts',
    other = 'lib.ts'
  writeFileSync(join(work, target), 'private-v1')
  writeFileSync(join(work, other), 'v1')
  writeFileSync(join(work, 'old.ts'), 'old')
  author('add', '--', target, other, 'old.ts')
  commit(
    doc,
    [
      '[实现](../handler%20v2.ts#L20) [重复](../handler%20v2.ts)',
      '[删除](../old.ts) [外部](https://example.org/lib.ts) [越界](../../lib.ts)',
      '[绝对](/lib.ts) ![图片](../lib.ts) [非法](../lib.ts%0a)',
      '~~~',
      '[示例](../lib.ts)',
      '~~~',
      '`[行内](../lib.ts)`',
      '[非法](%FA)',
    ].join('\n'),
  )
  const kb = open()
  const { head: base } = await kb.configure({ remote })
  const reads = { [doc]: base }
  commit(other, 'v2')
  await kb.sync()
  assert.deepEqual((await kb.checkUpdates(reads)).changes, [])
  author('rm', 'old.ts')
  commit(target, 'private-v2')
  const { head, snapshotId } = await kb.sync()
  const linkedPaths = [target, 'old.ts']
  const change = { path: doc, base, head, linkedPaths }
  const comparing = kb.diff(target, base, head)
  assert.equal(kb.status().onlyLocalScans, true)
  const checking = kb.handoff([doc], reads, snapshotId)
  assert.equal((await comparing).after, 'private-v2')
  assert.equal((await checking).references[0].state, 'review')
  assert.deepEqual((await kb.checkUpdates(reads)).changes, [change])
  assert.deepEqual((await kb.activity([{ id: 'x', name: 'UI', reads }])).outdated, [
    { ...change, id: 'x', name: 'UI' },
  ])
  const report = await kb.handoff([doc], reads, snapshotId)
  assert.deepEqual(report.references, [{ path: doc, state: 'review', linkedPaths }])
  assert.ok(!JSON.stringify(report).includes('private'))
  assert.equal((await kb.handoff([doc], {}, snapshotId)).references[0].state, 'unread')
  assert.equal((await kb.handoff([doc], { [doc]: head }, snapshotId)).references[0].state, 'current')
})

test('交接区分未读、改动、内容相同和路径失效。同一提交切换分支时拒绝排队中的旧请求', async (t) => {
  const { remote, repo, author, commit, open } = setup(t)
  const kb = open()
  const path = 'docs/退款.md'
  commit('计费.md', '按月')
  commit('旧版.md', '撤销')
  const { head: base, snapshotId: original } = await kb.configure({ remote })
  await kb.sync()
  assert.equal(kb.status().snapshotId, original)
  assert.equal((await kb.list('docs AMOUNT', { mode: 'all' })).length, 1)
  assert.deepEqual(await kb.list('新的计费单位'), [])
  author('rm', '旧版.md')
  commit(path, '新的计费单位')
  const { head, snapshotId } = await kb.sync()
  assert.notEqual(snapshotId, original)
  assert.deepEqual(await kb.list('docs AMOUNT', { mode: 'all' }), [])
  assert.equal((await kb.list('新的计费单位'))[0].path, path)
  const reads = { [path]: base, '计费.md': base, '旧版.md': base }
  const paths = Object.keys(reads)
  const overview = kb.references(paths)
  assert.equal(kb.status().onlyLocalScans, true)
  const refresh = kb.sync()
  assert.equal(kb.status().onlyLocalScans, false)
  await Promise.all([overview, refresh])
  assert.equal(kb.status().busy, false)
  assert.equal(kb.status().onlyLocalScans, false)
  const report = await kb.handoff(paths, reads, snapshotId)
  assert.deepEqual(
    report.references.map((r) => r.state),
    ['changed', 'current', 'missing'],
  )
  assert.deepEqual(
    (await kb.handoff(paths, {}, snapshotId)).references.map((r) => r.state),
    ['unread', 'unread', 'missing'],
  )
  assert.doesNotMatch(JSON.stringify(report), /新的计费单位|按月|撤销/)
  repo('branch', 'release', head)
  const switchBranch = kb.configure({ remote, branch: 'release' })
  await Promise.all([
    assert.rejects(kb.list('新的计费单位', { expectedSnapshot: snapshotId }), /快照已变化/),
    switchBranch,
    assert.rejects(kb.read(path, undefined, snapshotId), /快照已变化/),
    assert.rejects(
      kb.propose({ path, base: head, content: '覆盖', expectedSnapshot: snapshotId }),
      /快照已变化/,
    ),
    assert.rejects(kb.handoff(paths, reads, snapshotId), /快照已变化/),
  ])
  assert.equal(kb.status().head, head)
  assert.notEqual(kb.status().snapshotId, snapshotId)
  assert.equal(kb.status().readsVersion, 0)
  assert.deepEqual(kb.proposals(), [])
})

test('MCP 提议只在本机可见，人工确认后推送，发布后另一个身份检测到引用版本变化', async (t) => {
  const { remote, repo, data } = setup(t)
  const g = await openGateway({ dir: data, demo: false })
  try {
    const { id: projectId } = await g.action('createProject', { name: '退款', owner: '审核人' })
    const act = (name, d = {}) => g.action(name, { projectId, ...d })
    const spaceId = (await act('state')).spaces[0].id
    async function agent(name) {
      const { id } = await act('addAgent', { name, host: 'Other', spaceIds: [spaceId] })
      const binding = await act('binding', { id })
      const { command, args } = JSON.parse(binding.config).mcpServers.kude
      return async (tool, params = {}) => {
        const job = promisify(execFile)(command, args, { windowsHide: true, timeout: 15000 })
        job.child.stdin.end(
          [
            { id: 1, jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-06-18' } },
            { id: 2, jsonrpc: '2.0', method: 'tools/call', params: { name: tool, arguments: params } },
          ]
            .map((v) => JSON.stringify(v))
            .join('\n') + '\n',
        )
        const { stdout } = await job
        const { error, result } = JSON.parse(stdout.trim().split('\n').at(-1))
        if (error || result.isError) throw Error(error?.message || result.content[0].text)
        return JSON.parse(result.content[0].text)
      }
    }
    await act('gitConfigure', { remote })
    const back = await agent('后端'),
      front = await agent('前端')
    const [{ path, line, snapshotId, stale }] = await front('search_files', {
      query: 'docs AMOUNT',
      mode: 'all',
    })
    assert.equal(line, 2)
    assert.ok(snapshotId)
    assert.equal(stale, false)
    await assert.rejects(front('search_files', { query: 'amount', expectedSnapshot: 'stale' }), /快照/)
    const { version, content } = await front('read_file', { path, expectedSnapshot: snapshotId })
    const identity = (await act('state')).agents.find((a) => a.name === '前端')
    const { items } = await act('activity', { id: identity.id })
    assert.equal(items[0].path, path)
    assert.equal(items[0].version, version)
    assert.ok(!('content' in items[0]))
    const [read] = (await act('collaboration')).items
    assert.equal(read.actorId, identity.id)
    assert.equal(read.kind, 'file')
    assert.equal(read.path, path)
    assert.equal(read.version, version)
    assert.ok(!('content' in read) && !('messageId' in read) && !('spaceId' in read))
    const [island] = (await g.islandActivity({ projectId })).items
    assert.equal(island.file, path.split('/').at(-1))
    assert.equal(island.actorName, '前端')
    assert.ok(!('path' in island) && !('content' in island) && !('version' in island))
    assert.ok(!JSON.stringify(island).includes(path))
    const expected = content + '单位为分。\n'
    const draft = { base: version, path, content: expected, note: '新文件', createOnly: true }
    await assert.rejects(act('propose', draft), /已有文件/)
    assert.equal((await act('state')).proposals.length, 0)
    const created = await act('propose', { ...draft, path: 'docs/新增.md' })
    assert.equal((await act('review', { id: created.id })).before, '')
    await act('reject', { id: created.id })
    const { id, branch } = await back('propose_change', {
      path,
      base: version,
      content: expected,
      note: '接口测试已验证',
    })
    const { base, revision, diff } = await act('review', { id })
    assert.match(diff, /\+单位为分/)
    await act('setRefs', { spaceId, refs: [path, '../private', 'C:/local'] })
    const initialBrief = await front('space_brief', { spaceId })
    assert.equal(initialBrief.knowledge.head, base)
    assert.deepEqual(initialBrief.knowledge.refs, [path])
    assert.deepEqual(initialBrief.knowledge.references, [{ path, state: 'current' }])
    const expectedSnapshot = initialBrief.knowledge.snapshotId
    assert.ok(expectedSnapshot)
    assert.deepEqual(initialBrief.knowledge.changes, [])
    for (const hidden of [revision, id, remote, '接口测试已验证', 'C:/local', '../private', 'team/proposal'])
      assert.ok(!JSON.stringify(initialBrief).includes(hidden))
    await assert.rejects(back('approve', { id, base, revision }), /不能执行/)
    await assert.rejects(front('change_status', { id }), /本人提议/)
    assert.equal(repo('branch', '--list', branch), '')
    await act('approve', { id, base, revision })
    assert.equal((await back('change_status', { id })).status, 'pushed')
    assert.deepEqual((await front('check_updates')).changes, [])
    repo('update-ref', 'refs/heads/main', revision, base)
    await act('gitSync')
    assert.equal((await back('change_status', { id })).status, 'published')
    assert.equal((await act('gitActivity')).outdated[0].name, '前端')
    assert.equal((await act('gitChanges', { base, head: revision })).files[0].path, path)
    assert.equal((await act('gitDiff', { base, head: revision, path })).after, expected)
    const updated = (await front('space_brief', { spaceId })).knowledge
    assert.deepEqual(updated.references, [{ path, state: 'changed' }])
    assert.deepEqual(updated.changes, [{ path, base, head: revision }])
    const newcomer = (await back('space_brief', { spaceId })).knowledge
    assert.deepEqual(newcomer.changes, [])
    assert.deepEqual(newcomer.references, [{ path, state: 'unread' }])
    await assert.rejects(front('read_file', { path, expectedSnapshot }), /快照已变化/)
    await assert.rejects(front('space_brief', { spaceId, expectedSnapshot }), /快照已变化/)
    await assert.rejects(
      back('propose_change', { path, expectedSnapshot, content: '不应保存', base: revision, note: '切换前' }),
      /快照已变化/,
    )
    assert.equal((await act('state')).proposals.length, 2)
    const frontId = (await act('state')).agents.find((a) => a.name === '前端').id
    const local = await act('handoffKnowledge', { id: frontId, spaceId })
    assert.deepEqual(local.references, updated.references)
    await assert.rejects(act('handoffKnowledge', { id: frontId, spaceId: 'unknown' }))
    const many = Array.from({ length: 16 }, (_, i) => '不存在' + i + '.md')
    await act('setRefs', { spaceId, refs: [...many, path] })
    const first = (await front('space_brief', { spaceId })).knowledge
    assert.equal(first.nextRefOffset, 16)
    assert.ok(first.references.every((r) => r.state === 'missing'))
    const next = (
      await front('space_brief', {
        spaceId,
        refOffset: first.nextRefOffset,
        expectedSnapshot: first.snapshotId,
      })
    ).knowledge
    assert.deepEqual(next.references, updated.references)
    assert.equal(next.nextRefOffset, null)
    await assert.rejects(front('space_brief', { spaceId, refOffset: -1 }), /起始位置/)
    await act('setRefs', { spaceId, refs: ['docs/unrelated.md'] })
    assert.deepEqual((await front('space_brief', { spaceId })).knowledge.changes, [])
    assert.deepEqual((await front('project_context')).knowledge.updates.changes, [
      { path, base, head: revision },
    ])
    assert.deepEqual((await front('check_updates')).changes, [{ path, base, head: revision }])
    assert.equal((await front('read_file', { path, expectedSnapshot: updated.snapshotId })).content, expected)
    assert.deepEqual((await front('check_updates')).changes, [])
    const getStatus = Knowledge.prototype.status
    t.mock.method(Knowledge.prototype, 'status', function () {
      return { ...getStatus.call(this), busy: true, lastSync: 1, error: 'PRIVATE_REMOTE_ERROR' }
    })
    const sync = t.mock.method(Knowledge.prototype, 'sync')
    const compare = t.mock.method(Knowledge.prototype, 'handoff')
    const offline = await front('space_brief', { spaceId })
    assert.equal(sync.mock.callCount(), 0)
    assert.equal(compare.mock.callCount(), 0)
    assert.equal(offline.knowledge.stale, true)
    assert.equal(offline.knowledge.changes, null)
    assert.equal(offline.knowledge.references[0].state, 'unchecked')
    assert.equal(offline.knowledge.lastSync, 1)
    assert.ok(!JSON.stringify(offline).includes('PRIVATE_REMOTE_ERROR'))
  } finally {
    await g.close()
  }
})

test('同步历史按设备观察时间记录，保留回退、重启与旧版资料。只允许比较已同步版本', async (t) => {
  const { remote, work, author, repo, open, data } = setup(t)
  const original = open()
  const { head: base } = await original.configure({ remote })
  await original.close()
  // Simulate a v0.1 database lacking observation times. Existing snapshots remain intact.
  const old = new DatabaseSync(join(data, 'knowledge.sqlite'))
  old.exec('DROP TABLE sync_history')
  old.close()
  const kb = open()
  assert.equal(kb.status().historyCount, 1)
  await kb.sync()
  assert.equal(kb.status().historyCount, 1)
  author('rm', '--', 'docs/退款.md')
  writeFileSync(join(work, '新[1].md'), '新增\n')
  author('add', '--', '新[1].md')
  author('commit', '-m', '更新退款字段')
  author('push', remote, 'main')
  const { head } = await kb.sync()
  assert.equal(kb.status().historyCount, 2)
  const [current, first] = (await kb.activity()).history
  assert.equal(current.base, base)
  assert.equal(current.head, head)
  assert.equal(current.summary, '更新退款字段')
  assert.equal(first.head, base)
  assert.equal(first.base, null)
  const files = (await kb.changes(base, head)).files
  assert.deepEqual(files, [
    { status: 'D', path: 'docs/退款.md' },
    { status: 'A', path: '新[1].md' },
  ])
  const created = await kb.diff('新[1].md', base, head)
  assert.equal(created.before, null)
  assert.equal(created.after, '新增\n')
  assert.match(created.diff, /\+新增/)
  const removed = await kb.diff('docs/退款.md', base, head)
  assert.equal(removed.after, null)
  assert.match(removed.before, /amount/)
  await assert.rejects(kb.diff('../outside', base, head), /路径/)
  await assert.rejects(kb.changes('HEAD~1', head), /已同步/)
  await assert.rejects(kb.changes(base, head, -1), /分页/)
  const privateDraft = await kb.propose({ path: 'local.md', content: 'private', base: head })
  await assert.rejects(kb.diff('local.md', head, privateDraft.revision), /已同步/)
  repo('update-ref', 'refs/heads/main', base, head)
  await kb.sync()
  assert.equal(kb.status().historyCount, 3)
  await kb.close()
  const history = (await open().activity()).history
  assert.deepEqual(
    history.map((e) => e.head),
    [base, head, base],
  )
})

test('同一文件可三方合并独立改动，冲突必须人工处理，保留旧提议且不推送', async (t) => {
  const { remote, commit, repo, open } = setup(t)
  const path = 'docs/退款.md'
  const original = '原摘要\n第一条\n第二条\n第三条\n计量单位\n'
  commit(path, original)
  const kb = open()
  const { head: base } = await kb.configure({ remote })
  const change = await kb.propose({ path, base, content: original.replace('计量单位', '单位为分') })
  const conflict = await kb.propose({ path, base, content: original.replace('原摘要', '我的摘要') })
  const same = await kb.propose({ path, base, content: original.replace('原摘要', '新摘要') })
  const added = await kb.propose({ path: '新建.txt', base, content: '新文件内容' })
  await assert.rejects(kb.reapply(change.id), /基线已变/)
  commit(path, original.replace('原摘要', '新摘要'))
  const { head } = await kb.sync()
  const merged = await kb.reapply(change.id)
  assert.equal(merged.mode, 'merged')
  assert.equal(merged.base, head)
  assert.equal(merged.originalBase, base)
  assert.equal(merged.content, '新摘要\n第一条\n第二条\n第三条\n单位为分\n')
  const candidate = await kb.propose(merged)
  assert.equal(candidate.status, 'pending')
  assert.notEqual(candidate.revision, change.revision)
  assert.equal((await kb.review(change.id)).status, 'stale')
  assert.equal(repo('branch', '--list', candidate.branch), '')
  const result = await kb.reapply(conflict.id)
  assert.equal(result.mode, 'conflict')
  assert.match(result.content, /<<<<<<< CURRENT/)
  assert.match(result.content, /我的摘要/)
  assert.match(result.content, /新摘要/)
  assert.equal((await kb.reapply(same.id)).mode, 'identical')
  assert.equal((await kb.reapply(added.id)).mode, 'clean')
  commit('新建.txt', '正式文件')
  await kb.sync()
  const existing = await kb.reapply(added.id)
  assert.equal(existing.mode, 'added')
  assert.equal(existing.content, '正式文件')
  assert.equal(existing.proposal, '新文件内容')
})

test('批量检查大量旧引用，按版本精确定位受影响的身份与路径，不跨仓库显示', async (t) => {
  const { remote, work, author, repo, open } = setup(t)
  const seed = () => {
    author('add', '--', 'docs')
    author('commit', '-m', '资料更新')
    author('push', remote, 'main')
  }
  const paths = Array.from({ length: 240 }, (_, i) => 'docs/资料 ' + i + '.md')
  for (const path of paths) writeFileSync(join(work, path), 'original')
  seed()
  const kb = open()
  const { head: base, sourceId } = await kb.configure({ remote })
  const reads = Object.fromEntries(paths.map((path) => [path, base]))
  repo('branch', 'old', base)
  const path = paths[232]
  writeFileSync(join(work, path), 'updated')
  seed()
  const { head } = await kb.sync()
  const agents = [
    { id: 'a', name: '前端', readsBySource: { [sourceId]: reads } },
    { id: 'b', name: '后端', reads: { [path]: head } },
    { id: 'c', name: '测试', sample: true, reads },
  ]
  assert.deepEqual((await kb.checkUpdates(reads)).changes, [{ path, base, head }])
  assert.deepEqual((await kb.activity(agents)).outdated, [{ path, base, head, id: 'a', name: '前端' }])
  await kb.configure({ remote, branch: 'old' })
  assert.deepEqual((await kb.activity(agents)).outdated, [])
  assert.equal(kb.status().historyCount, 1)
  for (const file of paths.slice(0, 111)) writeFileSync(join(work, file), 'changed')
  seed()
  const latest = await kb.configure({ remote, branch: 'main' })
  assert.equal(latest.sourceId, sourceId)
  const report = await kb.checkUpdates(reads)
  assert.equal(report.truncated, true)
  assert.equal(report.changes.length, 80)
  const page = await kb.changes(head, latest.head)
  assert.equal(page.total, 111)
  const rest = await kb.changes(head, latest.head, page.pageSize)
  assert.equal(rest.files.length + page.files.length, 111)
})
test('Fork 只接收已审核的提议分支；项目持续从上游同步，未同步的目标不允许推送', async (t) => {
  const { remote, repo, author, open, work, commit } = setup(t)
  const fork = join(dirname(work), 'personal.git')
  author('clone', '--bare', remote, fork)
  const kb = open()
  await kb.configure({ remote })
  commit('docs/latest.md', '最新版本')
  const { head: base } = await kb.sync()
  const proposal = await kb.propose({
    path: 'docs/退款.md',
    base,
    content: '退款金额精确到分。',
    author: '测试人员',
  })
  const push = (url) => kb.approve(proposal.id, base, proposal.revision, url)
  await assert.rejects(push(remote), /相同/)
  await assert.rejects(push(''), /仓库地址/)
  await assert.rejects(push(fork), /先将上游分支同步/)
  assert.equal(author('--git-dir=' + fork, 'branch', '--list', proposal.branch), '')
  author('push', fork, 'main')
  await push(fork)
  assert.equal(repo('branch', '--list', proposal.branch), '')
  assert.equal(author('--git-dir=' + fork, 'rev-parse', proposal.branch), proposal.revision)
  assert.equal(author('--git-dir=' + fork, 'rev-parse', 'main'), base)
  assert.equal(repo('rev-parse', 'main'), base)
  await kb.close()
  const next = open()
  assert.equal(next.status().remote, await remoteName(remote))
  assert.equal((await next.review(proposal.id)).fork, await remoteName(fork))
  assert.equal(next.proposals()[0].status, 'pushed')
  repo('fetch', fork, proposal.branch)
  repo('update-ref', 'refs/heads/main', proposal.revision, base)
  await next.sync()
  assert.equal(next.proposals()[0].status, 'published')
})

test('团队推荐在 Git 拉取时变更，已确认的快照仍可用', async (t) => {
  const { open, remote, repo } = setup(t)
  repo('branch', 'candidate', 'main')
  const kb = open()
  await kb.configure({ remote, branch: 'main' })
  const before = kb.status()
  await assert.rejects(
    kb.configure({ remote, branch: 'candidate' }, () => {
      if (kb.status().syncing) throw Error('团队推荐已变化')
    }),
    /团队推荐已变化/,
  )
  for (const key of ['sourceId', 'snapshotId', 'branch', 'error'])
    assert.equal(kb.status()[key], before[key], key)
  await kb.close()
  assert.equal(open().status().branch, 'main')
})
test('团队推荐核对后排队的连接不能覆盖另一窗口刚切换的来源', async (t) => {
  const { data, remote, repo } = setup(t)
  repo('branch', 'candidate', 'main')
  const g = await openGateway({ dir: data, demo: false })
  try {
    const { id: projectId } = await g.action('createProject', { name: '文档', owner: 'A' })
    const configure = (branch, expectedSourceId = '') =>
      g.action('gitConfigure', { projectId, remote, branch, expectedSourceId, expectedRecommendation: null })
    const [first, next] = await Promise.allSettled([configure('main'), configure('candidate')])
    if (first.status === 'rejected') throw first.reason
    assert.match(next.reason.message, /本机仓库已切换/)
    const current = async () => (await g.action('state', { projectId })).knowledge
    assert.equal((await current()).branch, 'main')
    await configure('candidate', (await current()).sourceId)
    assert.equal((await current()).branch, 'candidate')
  } finally {
    await g.close()
  }
})
