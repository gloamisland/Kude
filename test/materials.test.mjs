import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { isolatedProfile } from './host-fixture.mjs'
import { offerMaterial, localOffers, materialGuidance, requestMaterial } from '../sdk/host.mjs'

function setup(t) {
  const { root, cleanup } = isolatedProfile()
  t.after(cleanup)
  const dir = join(root, 'sessions')
  return {
    dir,
    desktop: (op, args = {}) => localOffers({ op, ...args }, dir),
    tool: (args, session = 'one', host = 'claude') => requestMaterial(host, session, args, dir, 0),
  }
}
test('未接入 · 相同路径不同版本独立，指定版本不能换成其他路径或最新版', async (t) => {
  const { tool, desktop } = setup(t)
  const query = '设计/' + '文'.repeat(124)
  const args = { query, version: 2 }
  const { requestId: id } = await tool(args)
  assert.equal((await tool(args)).requestId, id)
  assert.notEqual((await tool({ query })).requestId, id)
  assert.notEqual((await tool({ query, version: 1 })).requestId, id)
  const snapshot = { project: '项目', path: query, version: 2, content: '讨论时的版本' }
  for (const version of [0, 1.5, null, '2', -1]) await assert.rejects(tool({ query, version }))
  await assert.rejects(tool({ query: '同事', question: '你好', version: 2 }))
  for (const other of [{ version: 3 }, { path: '另一份' }])
    await assert.rejects(desktop('grant', { id, snapshot: { ...snapshot, ...other } }))
  await desktop('grant', { id, snapshot })
  assert.deepEqual((await tool({ requestId: id })).document, snapshot)
})
test('未接入 · 仅原会话一次领取，重试合并，等待超时后可继续', async (t) => {
  const { tool, desktop } = setup(t)
  const query = { query: '接入指南', purpose: '安装扩展' }
  const { requestId: id } = await tool(query)
  assert.equal((await tool(query)).requestId, id)
  const rows = await desktop('lookups')
  assert.equal(rows.items.length, 1)
  assert.equal(rows.items[0].purpose, query.purpose)
  const snapshot = { path: '说明', project: '项目', version: 2, content: '已确认的正文' }
  await desktop('grant', { id, snapshot: { ...snapshot, asset: 'private' } })
  await assert.rejects(desktop('grant', { id, snapshot }))
  assert.equal((await desktop('list')).items.length, 0)
  await assert.rejects(tool({ requestId: id }, 'two'))
  await assert.rejects(tool({ requestId: id }, 'one', 'codex'))
  assert.deepEqual((await tool(query)).document, snapshot)
  await assert.rejects(tool({ requestId: id }))
})
test('拒绝、过期、任意文件参数与冒用请求均被拦截', async (t) => {
  const { dir, tool, desktop } = setup(t)
  await assert.rejects(tool({ requestId: '../old' }))
  await assert.rejects(tool({ query: '未授权', path: 'D:/private' }))
  const { requestId: id } = await tool({ query: '资料' })
  await desktop('dismiss', { id })
  await assert.rejects(tool({ requestId: id }))
  const qr = await tool({ query: '资料' })
  const file = join(dir, '.offers', qr.requestId + '.request')
  await writeFile(
    file,
    JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), at: Date.now() - 601000 }),
  )
  await assert.rejects(tool({ requestId: qr.requestId }))
  assert.equal((await desktop('lookups')).items.length, 0)
})
test('临时公开提问只返回给原会话，不能用资料授权替代发送确认', async (t) => {
  const { dir, tool, desktop } = setup(t)
  const req = { project: '项目', query: '小夏', question: '周五在哪个会议室？' }
  const { requestId: id } = await tool(req)
  assert.equal((await tool(req)).requestId, id)
  assert.equal((await desktop('lookups')).items[0].question, req.question)
  await assert.rejects(
    desktop('grant', { id, snapshot: { path: '私密', project: '项目', version: 1, content: '无关' } }),
  )
  const file = join(dir, '.offers', id + '.request')
  const row = JSON.parse(await readFile(file, 'utf8'))
  await writeFile(file, JSON.stringify({ ...row, sent: true }))
  assert.match((await tool({ requestId: id })).hint, /已发送/)
  const result = { scope: 'one_public_reply', reply: '三楼' }
  await writeFile(file, JSON.stringify({ ...row, sent: true, result }))
  await assert.rejects(tool({ requestId: id }, 'other'))
  await assert.rejects(tool({ requestId: id }, 'one', 'codex'))
  assert.deepEqual(await tool({ requestId: id }), result)
  await assert.rejects(tool({ requestId: id }))
})
test('本机偏好与连续改稿 · 不覆盖同名的另一会话或另一项目', async (t) => {
  const { dir, desktop } = setup(t)
  await desktop('preference', { manual: true })
  assert.match(await materialGuidance(dir), /仅在本人/)
  await desktop('preference', { manual: false })
  assert.equal((await desktop('preference')).manual, false)
  for (const [sid, project, content] of [
    ['a', '甲', '初版'],
    ['b', '甲', '补充'],
    ['a', '乙', '其他项目'],
    ['a', '甲', '修订'],
  ]) {
    await offerMaterial('codex', { project, title: '笔记', content, base: 2 }, dir, sid)
  }
  const rows = (await desktop('list')).items
  assert.equal(rows.length, 3)
  assert.ok(rows.every((r) => r.base === 2 && !r.content && !r.series))
  assert.deepEqual(
    (await Promise.all(rows.map((row) => desktop('read', { id: row.id })))).map((d) => d.content).sort(),
    ['修订', '其他项目', '补充'].sort(),
  )
})
