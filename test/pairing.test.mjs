import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openGateway } from '../gateway/index.mjs'
import { isolatedProfile } from './host-fixture.mjs'
import { attach } from '../scripts/mcp-client.mjs'

const binary = process.env.KUDE_TEST_BRIDGE
if (binary) (await import('../gateway/binding.mjs')).useDesktopBridge(binary)
const entry = binary ? '--session' : fileURLToPath(new URL('../gateway/session.mjs', import.meta.url))
const run = promisify(execFile)
async function fixture(t) {
  const profile = isolatedProfile(t)
  const dir = join(profile.root, "Kude 工作目录 'demo'")
  const gateway = await openGateway({ dir, demo: false })
  const cleanup = []
  t.after(async () => {
    for (const close of cleanup) await close()
    await gateway.close()
    profile.cleanup()
  })
  const { id: projectId } = await gateway.action('createProject', { name: '临时验收', owner: '本人' })
  const act = (op, args = {}) => gateway.action(op, { projectId, ...args })
  const spaceId = (await act('state')).spaces[0].id
  const state = async (id) => (await act('state')).agents.find((a) => a.id === id)
  const add = async (name, host) => (await act('addAgent', { spaceIds: [spaceId], name, host })).id
  const id = await add('后端', 'Codex')
  const other = await add('前端', 'Claude Code')
  const connect = async (target, source = randomUUID()) => {
    const { code, prompt } = await act('createPairing', { id: target })
    if (binary) assert.ok(prompt.includes('--session') && !prompt.includes('session.mjs'))
    const file = join(dir, 'pairings', code + '.json')
    const descriptor = JSON.parse(readFileSync(file, 'utf8'))
    assert.ok(!prompt.includes(descriptor.token) && !prompt.includes(source) && !prompt.includes('--resume'))
    const execute = async (env, args, signal) => {
      const { stdout } = await run(binary || process.execPath, [entry, file, ...args], {
        env: { ...profile.env, ...env },
        cwd: profile.cwd,
        windowsHide: true,
        timeout: 15000,
        signal,
      })
      return JSON.parse(stdout)
    }
    const key = target === id ? 'CODEX_THREAD_ID' : 'CLAUDE_CODE_SESSION_ID'
    const call = (...params) => execute({ [key]: source }, params)
    const approve = () => act('approvePairing', { id: target, code, hint: source.slice(-8) })
    const cancel = () => act('cancelPairing', { id: target, code })
    return { source, call, approve, cancel, code, prompt, file, execute }
  }
  return { profile, dir, gateway, projectId, act, spaceId, state, add, id, other, connect, cleanup }
}

async function until(test) {
  const end = performance.now() + 6500
  while (!(await test())) {
    assert.ok(performance.now() < end, '等待原会话响应超时')
    await delay(30)
  }
}
test('原会话配对前无信箱访问，批准后按线程校验，取消、换绑、暂停和重启收回权限', async (t) => {
  const { dir, act, state, id, connect, projectId, gateway, cleanup } = await fixture(t)
  const pair = await connect(id)
  const { call, source, execute, approve, file } = pair
  await assert.rejects(approve())
  await assert.rejects(execute({}, ['join']), /工作会话/)
  await assert.rejects(call('check_inbox'), /失效/)
  const result = await call('join')
  assert.equal(result.hint, source.slice(-8))
  await assert.rejects(call('join'), /已申请/)
  await assert.rejects(act('approvePairing', { id, code: pair.code, hint: 'abc' }))
  await assert.rejects(call('project_context'), /失效/)
  await approve()
  assert.equal((await call('project_context')).self, id)
  assert.equal((await state(id)).online, false)
  assert.ok(!(await state(id)).nativeSession.pushPrompt)
  await assert.rejects(execute({ CODEX_THREAD_ID: randomUUID() }, ['project_context']), /失效/)
  await assert.rejects(call('push'), /原生提醒/)
  await assert.rejects(attach(gateway, projectId, id, cleanup), /配对/)
  assert.ok(!JSON.stringify(await act('state')).includes(source))
  for (const f of readdirSync(dir).filter((x) => /\.db|\.sqlite/.test(x)))
    assert.ok(!readFileSync(join(dir, f)).includes(source))
  await pair.cancel()
  assert.ok(!existsSync(file))
  await assert.rejects(call('project_context'))
  const conflict = await connect(id)
  await assert.rejects(conflict.call('join'), /原先绑定/)
  await conflict.cancel()
  const again = await connect(id, source)
  await again.call('join')
  await again.approve()
  await act('setAgent', { id, paused: true })
  assert.ok(!existsSync(again.file))
  await act('setAgent', { id, paused: false, rotate: true })
  const fresh = await connect(id)
  await fresh.call('join')
  await fresh.approve()
  await gateway.close()
  assert.ok(!existsSync(fresh.file))
})

test('两条原会话免重启完成查找、等候、一次答复，原提问者收到答案且其他问题不被读取', async (t) => {
  const { act, id, other, state, connect, spaceId } = await fixture(t)
  const back = await connect(id)
  const front = await connect(other)
  for (const pair of [back, front]) {
    await pair.call('join')
    await pair.approve()
  }
  const found = await front.call('find_context', '--spaceId', spaceId, '--query', '后端')
  const target = found.collaborators[0].id
  const audience = await front.call('preview_post', '--spaceId', spaceId)
  assert.ok(audience.recipients.some((x) => x.id === id))
  assert.equal(target, id)
  const ask = (text) =>
    front.call(
      'ask',
      '--spaceId',
      spaceId,
      '--to',
      id,
      '--body',
      text,
      '--matchQuery',
      '后端',
      '--recipientVersion',
      found.recipientVersion,
    )
  await ask('既有问题')
  const waiting = back.call('listen')
  await until(async () => !!(await state(id)).live)
  const { live, online } = await state(id)
  assert.ok(online && live.supportsAnswer && !live.supportsWindow)
  await act('armNotice', { id, spaceId, senderId: other, session: live.session, answerOnce: true })
  const first = await ask('单位是什么？')
  const batch = await waiting
  assert.deepEqual(
    batch.items.map((x) => x.id),
    [first.id],
  )
  assert.ok(batch.answerOnce && batch.noticeId)
  const answer = () =>
    back.call('answer_once', '--id', first.id, '--noticeId', batch.noticeId, '--body', '金额以分存储。')
  await answer()
  await assert.rejects(answer(), /没有匹配/)
  const response = await front.call('wait_for_reply', '--id', first.id)
  assert.equal(response.response.from, id)
  assert.equal(response.response.body, '金额以分存储。')
  assert.equal((await state(id)).online, false)
  assert.equal((await back.call('check_inbox')).length, 1)
  await back.call('leave')
  assert.ok(!(await state(id)).nativeSession)
})
test('普通原会话查收也按批核验，旧提醒不能读到新一批', async (t) => {
  const { act, connect, id, spaceId, state } = await fixture(t)
  const self = await connect(id)
  await self.call('join')
  await self.approve()
  const senderId = (await act('state')).project.humanId
  async function batch(body) {
    const result = self.call('listen')
    await until(async () => (await state(id)).live?.state === 'idle')
    const { live } = await state(id)
    await act('armNotice', { id, session: live.session, senderId, spaceId })
    const question = await act('send', { spaceId, kind: 'ask', to: id, body })
    const delivery = await result
    assert.ok(!delivery.answerOnce && delivery.noticeId)
    assert.equal(delivery.items[0].id, question.id)
    return delivery.noticeId
  }
  const old = await batch('先到的问题')
  const current = await batch('后到的问题')
  assert.notEqual(current, old)
  assert.deepEqual(await self.call('receive', '--noticeId', old), [])
  assert.deepEqual(await self.call('receive'), [])
  assert.equal((await self.call('receive', '--noticeId', current))[0].body, '后到的问题')
})
test('中止前台监听、撤销、空间变化与超时不会占用身份或沿用授权', async (t) => {
  const { act, id, other, state, connect } = await fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const pending = await connect(other)
  now += 301000
  await assert.rejects(pending.call('join'))
  const pair = await connect(id)
  await pair.call('join')
  await pair.approve()
  const ctrl = new AbortController()
  const wait = pair.execute({ CODEX_THREAD_ID: pair.source }, ['listen'], ctrl.signal)
  const aborted = assert.rejects(wait)
  await until(async () => !!(await state(id)).live)
  ctrl.abort()
  await aborted
  // The gateway must observe the broken pipe and release the receiving state.
  for (let i = 0; i < 100 && (await state(id)).live; i++) await delay(30)
  assert.ok(!(await state(id)).live)
  await act('setAgent', { id, spaceIds: [] })
  await assert.rejects(pair.call('project_context'))
  const next = await connect(other)
  await next.call('join')
  await next.approve()
  now += 8 * 3600_000 + 1
  await assert.rejects(next.call('check_inbox'))
  assert.ok(!existsSync(next.file))
})
