import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attach } from '../scripts/mcp-client.mjs'
import { openGateway } from '../gateway/index.mjs'
import { libraryPair } from './library-pair.mjs'

test('决策经本人整理才会共享，编辑期间出现同名文档可另存且不泄露原请求', async (t) => {
  const { page, agent, read, save, library, start, errors, button, shot, spaceId } = await libraryPair(t)
  const { call } = await agent('成员接口')
  await start()
  const request = '是否保留邀请页面中的姓名？内部讨论编号 A735，仅供核对。'
  await call('request_decision', { spaceId, body: request })
  await page.locator('.nav .spaceEntry').filter({ hasText: '综合讨论' }).first().click()
  await page.getByRole('button', { name: /^决策/ }).first().click()
  const decision = page.locator('[data-message]').filter({ hasText: request }).first()
  await decision.getByRole('button', { name: '通过', exact: true }).click()
  await button('确认通过').click()
  await decision.getByRole('button', { name: '整理到资料库' }).click()
  await page.getByText('查看决策原文').click()
  await page.locator('.noteOriginContent').getByText(request).waitFor()
  const draft = page.getByLabel('文档正文')
  assert.equal(await draft.inputValue(), '')
  const path = '邀请流程/填写姓名',
    body = '返回邀请页面时，保留刚才填写的姓名。'
  await page.getByLabel('文档标题').fill(path)
  await draft.fill(body)
  await shot('decision')
  assert.equal((await library('list')).items.length, 0)
  const other = '姓名最多 24 个字。'
  await save(path, other)
  await button('保存并共享').click()
  await page.locator('.docConflict').waitFor()
  assert.ok(await button('保存并共享').isDisabled())
  await button('换个标题另存').click()
  assert.equal(await draft.inputValue(), body)
  const copy = await page.getByLabel('文档标题').inputValue()
  assert.notEqual(copy, path)
  assert.equal((await library('list')).items.length, 1)
  await button('保存并共享').click()
  await button('打开文档').click()
  await page.locator('.docSheet').getByText(body).waitFor()
  assert.equal((await read(path)).content, other)
  assert.equal((await read(path)).version, 1)
  assert.equal((await read(copy)).content, body)
  const result = await call('read_file', { path: copy, version: 1 })
  assert.equal(result.content, body)
  assert.doesNotMatch(JSON.stringify(result), /A735/)
  assert.deepEqual(errors, [])
})

test('顶部决策只处理当前项目、完整展示的原请求，拒绝旧卡片和重复提交', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-island-'))
  const cleanup = []
  const g = await openGateway({ dir, demo: false })
  t.after(async () => {
    await Promise.allSettled(cleanup.map((f) => f()))
    await g.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  const { id: projectId } = await g.action('createProject', { name: '协作验收', owner: '周然' })
  const spaceId = (await g.action('state')).spaces[0].id
  const { id } = await g.action('addAgent', {
    projectId,
    spaceIds: [spaceId],
    name: '邀请页面',
    host: 'Codex',
  })
  const { call } = await attach(g, projectId, id, cleanup)
  const ask = async (body) => call('request_decision', { spaceId, body })
  const fetch = () => g.islandDecision({ projectId, index: 0 })
  const approve = ({ ticket }) => g.islandDecision({ projectId, ticket, approved: true })
  const original = await ask('允许保留邀请页面中的姓名吗？')
  const another = await ask('另一项决定')
  assert.equal((await g.islandDecision({ projectId, messageId: original.id })).target, original.id)
  assert.equal((await g.islandDecision({ projectId, messageId: another.id })).target, another.id)
  await g.action('decide', { projectId, id: another.id, approved: false })
  await assert.rejects(g.islandDecision({ projectId, messageId: another.id }))
  const a = await fetch()
  assert.equal(a.sender, '邀请页面')
  assert.equal(a.body, '允许保留邀请页面中的姓名吗？')
  assert.ok(a.ticket)
  assert.equal('id' in a, false)
  const b = await fetch()
  await assert.rejects(approve(a))
  const other = await g.action('createProject', { name: '其他项目', owner: '周然' })
  await assert.rejects(approve(b))
  await g.action('selectProject', { projectId })
  await assert.rejects(approve(b))
  const duringSwitch = await fetch()
  await g.action('selectProject', { projectId: other.id })
  await g.action('selectProject', { projectId })
  await assert.rejects(approve(duringSwitch))
  const recheck = await fetch()
  assert.deepEqual(await approve(recheck), { recorded: true })
  await assert.rejects(approve(recheck))
  const closed = await ask('允许上传吗？')
  const snapshot = await fetch()
  await g.action('decide', { projectId, id: closed.id, approved: false })
  await assert.rejects(approve(snapshot))
  await ask('内容'.repeat(350))
  const long = await fetch()
  assert.ok(long.full && !long.ticket && !long.body)
  await assert.rejects(approve(long))
  assert.ok(other.id !== projectId)
})
