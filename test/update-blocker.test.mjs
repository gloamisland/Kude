import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join, resolve } from 'node:path'
import { openGateway } from '../gateway/index.mjs'
import { attach } from '../scripts/mcp-client.mjs'
import { isolatedProfile } from './host-fixture.mjs'

async function setup(t, options = {}) {
  const profile = isolatedProfile(t)
  const gateway = await openGateway({ dir: profile.root, nativeAdapters: {}, ...options })
  const cleanup = []
  t.after(async () => {
    for (const stop of cleanup) await stop()
    await gateway.close()
    profile.cleanup()
  })
  const { id: projectId } = await gateway.action('createProject', { owner: '本人', name: '重启检查' })
  const action = (op, data, signal) => gateway.action(op, { projectId, ...data }, signal)
  const spaceId = (await action('state')).spaces[0].id
  return { profile, gateway, projectId, action, spaceId, cleanup }
}

test('更新检查只在本机进程可用，空闲 MCP 与订阅不阻止重启，安装和失败请求均正确收尾', async (t) => {
  const choose = Promise.withResolvers()
  const { gateway, projectId, action, spaceId, cleanup } = await setup(t, {
    driverInstaller: { choose: () => choose.promise },
  })
  const { id } = await action('addAgent', { host: 'Other', name: '文档', spaceIds: [spaceId] })
  const client = await attach(gateway, projectId, id, cleanup)
  await client.call('project_context')
  assert.equal(gateway.updateBlocker(), '')
  const { revision } = await action('watch', { revision: -1 })
  const controller = new AbortController()
  const watching = action('watch', { revision }, controller.signal)
  assert.equal(gateway.updateBlocker(), '')
  controller.abort()
  await watching
  const pending = action('installDriver')
  assert.match(gateway.updateBlocker(), /安装/)
  choose.resolve(null)
  await pending
  assert.equal(gateway.updateBlocker(), '')
  const failed = action('updateBlocker')
  assert.match(gateway.updateBlocker(), /请求/)
  await assert.rejects(failed)
  assert.equal(gateway.updateBlocker(), '')
  const response = await fetch(gateway.origin + '/api', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + gateway.url.split('#session=')[1],
    },
    body: JSON.stringify({ action: 'updateBlocker', data: { projectId } }),
  })
  assert.equal(response.status, 400)
  assert.equal(gateway.updateBlocker(), '')
})

test('资料库写入成功或发生版本冲突后解除重启限制，退役的 Git 操作不会启动同步', async (t) => {
  const { gateway, action } = await setup(t)
  const draft = { op: 'save', expectedTeam: false, path: '接口规范', content: '按成员编号去重', base: 0 }
  const pending = action('library', draft)
  assert.match(gateway.updateBlocker(), /项目资料/)
  await pending
  assert.equal(gateway.updateBlocker(), '')
  const conflict = action('library', { ...draft, content: '另一份草稿' })
  assert.match(gateway.updateBlocker(), /项目资料/)
  await assert.rejects(conflict, /新版本/)
  assert.equal(gateway.updateBlocker(), '')
  await assert.rejects(action('gitSync'), /已改用资料库/)
  assert.equal((await action('library', { op: 'read', path: draft.path })).content, draft.content)
  assert.equal(gateway.updateBlocker(), '')
})

test('收信提醒和单次委托完成或撤回后可重启，保持原会话在线不阻塞', async (t) => {
  const source = randomUUID()
  const messages = []
  const { profile, gateway, action, spaceId } = await setup(t, {
    nativeAdapters: {
      Codex: {
        discover: async () => [{ id: source, available: true, title: '独立测试会话' }],
        deliver: async (_, text) => messages.push(text),
      },
    },
  })
  const { id: peer } = await action('addAgent', { host: 'Other', name: '接口', spaceIds: [spaceId] })
  const {
    sessions: [item],
  } = await action('discoverSessions', { spaceId })
  const {
    ids: [front],
  } = await action('bindSessions', { spaceId, items: [{ key: item.key, name: '页面' }] })
  assert.match(gateway.updateBlocker(), /提醒/)
  const filename = messages[0].match(/pairings[\\/]([a-f0-9-]{36}\.json)/)[1]
  const batch = messages[0].match(/receive --noticeId ([a-f0-9-]{36})$/)[1]
  await promisify(execFile)(
    process.execPath,
    [
      resolve('gateway/session.mjs'),
      join(profile.root, 'pairings', filename),
      'receive',
      '--noticeId',
      batch,
    ],
    {
      env: { ...profile.env, CODEX_THREAD_ID: source },
      windowsHide: true,
      timeout: 8000,
    },
  )
  assert.equal(gateway.updateBlocker(), '')
  const { agents } = await action('state')
  const a = agents.find((a) => a.id === front)
  const { id, name, owner, role, host } = agents.find((a) => a.id === peer)
  const { ticket } = await action('requestQuestion', {
    id: front,
    session: a.automatic.session,
    version: a.participationVersion,
    spaceId,
    recipient: { id, name, owner, role, host },
    body: '可以重试吗？',
  })
  assert.match(gateway.updateBlocker(), /委托/)
  await action('clearQuestion', { id: front, ticket, status: 'waiting' })
  assert.equal(gateway.updateBlocker(), '')
})
