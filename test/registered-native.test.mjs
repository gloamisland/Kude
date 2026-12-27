import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { Store } from '../gateway/db.mjs'
import { Changes } from '../gateway/changes.mjs'
import { newProject, Project } from '../gateway/project.mjs'
import { Pairings } from '../gateway/pairing.mjs'
import { AutomaticInbox, NativeDirectory } from '../gateway/native.mjs'
import { driverDescriptor } from '../gateway/plugins.mjs'
import { defineDriver } from '../gateway/driver-sdk.mjs'
import { isolatedProfile } from './host-fixture.mjs'

function fixture(id, shell = 'bash') {
  const manifest = {
    schemaVersion: 1,
    id,
    label: id.toUpperCase(),
    version: '1.0.0',
    shell,
    sessionEnv: id.toUpperCase() + '_SESSION_ID',
  }
  const record = { manifest, sha256: '1'.repeat(64) }
  const plugin = driverDescriptor(record)
  const sent = []
  let disposed = false
  const entry = { id: 'Xy.2:A_b', available: true, title: 'Private' }
  const adapter = defineDriver({
    async discover() {
      return [entry]
    },
    async deliver(target, text) {
      assert.equal(target.id, entry.id)
      sent.push(text)
    },
    dispose() {
      disposed = true
    },
  })
  return { plugin, adapter, record, entry, sent, disposed: () => disposed }
}

test('同名驱动重装后丢弃旧扫描，外部标识保持大小写且禁止无效值', async () => {
  const { plugin, record, entry } = fixture('alpha')
  const gate = Promise.withResolvers()
  let signal
  const project = { driverPlugins: [record] }
  const directory = new NativeDirectory(
    undefined,
    [plugin],
    new Map([
      [
        plugin.id,
        defineDriver({
          discover(options) {
            signal = options.signal
            return gate.promise
          },
          deliver() {
            assert.fail('过期驱动不能投递')
          },
        }),
      ],
    ]),
  )
  assert.deepEqual((await directory.all({})).entries, [])
  assert.equal(signal, undefined)
  const stale = directory.all(project)
  assert.equal(signal.aborted, false)
  assert.equal(directory.unregister(plugin.id), true)
  assert.equal(signal.aborted, true)
  directory.register(
    plugin,
    defineDriver({
      async discover() {
        return [
          entry,
          ...['Xy.2:A_B', '', null, 42, 'a'.repeat(129), 'a/b', 'bad value', 'x\n'].map((id) => ({ id })),
        ]
      },
      deliver() {
        assert.fail('未绑定不可投递')
      },
    }),
  )
  const visible = await directory.all(project)
  assert.deepEqual(
    visible.entries.map((r) => r.entry.id),
    [entry.id, 'Xy.2:A_B'],
  )
  gate.resolve([entry])
  assert.deepEqual((await stale).entries, [])
})

test('不同插件可拥有相同本机会话编号，原身份查收、卸载撤销、恢复前重新授权', async (t) => {
  const profile = isolatedProfile(t)
  const db = new Store(profile.root)
  const changes = new Changes()
  const p = newProject('联调', '本人')
  const one = fixture('alpha')
  const two = fixture('beta', 'powershell')
  p.driverPlugins = [one.record, two.record]
  const dir = new NativeDirectory(
    undefined,
    [one.plugin, two.plugin],
    new Map([
      [one.plugin.id, one.adapter],
      [two.plugin.id, two.adapter],
    ]),
  )
  const runtime = new Project(profile.root, db, p, changes)
  runtime.pairs = new Pairings(runtime, () => ({ port: 12345, instance: randomUUID() }))
  const inbox = (runtime.automatic = new AutomaticInbox(runtime, dir))
  t.after(async () => {
    await runtime.close()
    changes.close()
    db.close()
    profile.cleanup()
  })
  const space = p.spaces[0].id
  const discover = async () => (await inbox.discover(space)).sessions
  const pick = (item) => ({ key: item.key, name: item.name })
  const before = await discover()
  assert.equal(before.length, 2)
  assert.ok(!JSON.stringify(before).includes(one.entry.id))
  assert.equal(before[0].host, before[1].host)
  assert.notEqual(before[0].pluginLabel, before[1].pluginLabel)
  dir.unregister('alpha')
  assert.ok(one.disposed())
  const fresh = fixture('alpha')
  dir.register(fresh.plugin, fresh.adapter)
  await assert.rejects(inbox.bind(space, before.map(pick)), /接入范围已变化/)
  assert.equal(two.sent.length, 0)
  const ready = await discover()
  await inbox.bind(space, ready.map(pick))
  const alpha = p.agents.find((a) => a.pluginId === 'alpha')
  const beta = p.agents.find((a) => a.pluginId === 'beta')
  assert.match(alpha.nativeFingerprint, /^[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(p).includes(one.entry.id))
  assert.equal(alpha.claudeFingerprint, undefined)
  assert.equal(alpha.boundThread, undefined)
  assert.match(fresh.sent[0], / Bash.*本次命令：'/)
  assert.match(two.sent[0], / PowerShell.*本次命令：& '/)
  const row = runtime.pairs.rows.get(alpha.id)
  const descriptor = JSON.parse(readFileSync(row.file, 'utf8'))
  assert.equal(descriptor.sessionEnv, 'ALPHA_SESSION_ID')
  const check = (source) =>
    runtime.pairs.request(
      {
        op: 'check_inbox',
        agentId: alpha.id,
        code: row.code,
        proof: createHmac('sha256', row.token).update(source).digest('hex'),
        args: { triggeredOnly: true, noticeId: row.auto.batch?.id },
      },
      row.token,
      new AbortController().signal,
    )
  await assert.rejects(check(one.entry.id.toLowerCase()), /失效/)
  assert.equal((await check(one.entry.id)).self, alpha.id)
  assert.equal(runtime.leases.get(alpha.id).inboxReady, true)
  dir.unregister('alpha')
  assert.equal(existsSync(row.file), false)
  assert.equal(runtime.leases.has(alpha.id), false)
  assert.equal(runtime.leases.has(beta.id), true)
  await assert.rejects(check(one.entry.id), /失效/)
  assert.deepEqual((await inbox.discoverReconnect()).sessions, [])
  const reinstalled = fixture('alpha')
  dir.register(reinstalled.plugin, reinstalled.adapter)
  const [old] = (await inbox.discoverReconnect()).sessions
  assert.equal(old.pluginId, 'alpha')
  assert.equal(old.id, alpha.id)
  assert.equal(reinstalled.sent.length, 0)
  const restore = () => inbox.reconnect([{ id: old.id, key: old.key }])
  p.disabledPlugins = ['alpha']
  await assert.rejects(restore(), /接入范围已变化/)
  p.disabledPlugins = []
  assert.deepEqual((await restore()).ids, [alpha.id])
  assert.equal(reinstalled.sent.length, 1)
})
