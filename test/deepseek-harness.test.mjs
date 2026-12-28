import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { isolatedProfile } from './host-fixture.mjs'
import { openGateway } from '../gateway/index.mjs'
import driver from '../sdk/template/driver.mjs'
import { defineDriver } from '../sdk/index.mjs'
import { pluginById } from '../gateway/plugins.mjs'
import { connect } from '../plugins/deepseek-harness/index.mjs'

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
  assert.equal(tools.size, 0)
  assert.equal(inbox.length, 0)
  const {
    ids: [id],
  } = await act('bindSessions', { spaceId, items: [{ key: rows[0].key, name: 'Harness' }] })
  async function notice(n) {
    for (let i = 0; i < 100 && inbox.length < n; i++) await wait(100)
    assert.equal(inbox.length, n)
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
  assert.equal((await call('kude_receive'))[0].id, q.id)
  assert.deepEqual(await call('kude_receive'), [])
  await call('kude_call', {
    operation: 'reply_if_open',
    argumentsJson: JSON.stringify({ id: q.id, body: 'OK' }),
  })
  assert.equal((await act('thread', { spaceId, id: q.id })).items.at(-1).body, 'OK')
  await close()
  assert.equal(tools.size, 0)
  assert.deepEqual((await scan()).sessions, [])
})
