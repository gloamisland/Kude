import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFile, writeFile, readdir } from 'node:fs/promises'
import { connect } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { activateDriver } from '../gateway/driver-sdk.mjs'
import { exposeSession } from '../sdk/host.mjs'
import { isolatedProfile } from './host-fixture.mjs'

async function fixture(t) {
  const { root, cleanup } = isolatedProfile(t)
  const pluginId = 'sdk-host'
  const source = await readFile(new URL('../sdk/template/driver.mjs', import.meta.url), 'utf8')
  const isolated = source.replace(
    "const root = join(homedir(), '.kude', 'sessions')",
    () => 'const root = ' + JSON.stringify(root),
  )
  assert.notEqual(isolated, source)
  const driver = await activateDriver(Buffer.from(isolated).toString('base64'), { id: pluginId })
  const seen = [],
    handles = []
  const register = async (sessionId, options = {}) => {
    const session = await exposeSession({
      root,
      sessionId,
      pluginId,
      title: '项目 · 任务',
      cwd: root,
      onNotice: (text) => seen.push({ sessionId, text }),
      ...options,
    })
    handles.push(session)
    return session
  }
  t.after(async () => {
    await Promise.all(handles.map((s) => s.close()))
    cleanup()
  })
  return { seen, register, driver, dir: join(root, pluginId) }
}

test('SDK 宿主仅投递给选中会话，不公开凭据，重复登记和重用旧选择均失败', async (t) => {
  const { seen, register, driver } = await fixture(t)
  const id = 'Qa:case-01'
  const first = await register(id)
  await assert.rejects(register(id), /已登记/)
  await register('other')
  assert.equal((await driver.discover()).length, 2)
  const list = await driver.discover({ ids: new Set([id]) })
  assert.equal(list.length, 1)
  const [entry] = list
  assert.deepEqual(Object.keys(entry).sort(), ['available', 'cwd', 'id', 'title', 'updatedAt'])
  assert.equal(entry.id, id)
  assert.deepEqual(seen, [])
  await assert.rejects(driver.deliver({ ...entry }, '复制的选择'))
  await assert.rejects(driver.deliver(entry, '已取消', { signal: AbortSignal.abort() }))
  await assert.rejects(driver.deliver(entry, '错误\n格式'))
  const text = '仅显示文本。请核对已有的项目消息。'
  await driver.deliver(entry, text)
  assert.deepEqual(seen, [{ sessionId: id, text }])
  await first.close()
  assert.deepEqual(await driver.discover({ ids: new Set([id]) }), [])
  await register(id, { onNotice: () => false })
  await assert.rejects(driver.deliver(entry, '过期选择'))
  const [fresh] = await driver.discover({ ids: new Set([id]) })
  await assert.rejects(driver.deliver(fresh, '拒收'))
  assert.equal(seen.length, 1)
})

test('SDK 宿主拒绝身份校验失败的消息，损坏凭据和过期进程不可见', async (t) => {
  const { seen, register, driver, dir } = await fixture(t)
  const id = 'host-B'
  await register(id)
  const path = join(dir, (await readdir(dir))[0])
  const record = JSON.parse(await readFile(path, 'utf8'))
  const client = connect({ host: '127.0.0.1', port: record.port })
  const done = once(client, 'close')
  client.write(randomBytes(32).toString('base64url') + '\n')
  await once(client, 'data')
  client.write(JSON.stringify({ text: '未经许可', proof: randomBytes(32).toString('base64url') }) + '\n')
  await done
  assert.deepEqual(seen, [])
  await writeFile(path, JSON.stringify({ ...record, token: randomBytes(32).toString('base64url') }))
  assert.deepEqual(await driver.discover(), [])
  await writeFile(path, JSON.stringify({ ...record, pid: 2147483647 }))
  assert.deepEqual(await driver.discover(), [])
  await register(id)
  assert.equal((await driver.discover()).length, 1)
})
