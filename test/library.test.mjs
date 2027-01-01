import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises'
import { isolatedProfile } from './host-fixture.mjs'
import { createRelay } from '../relay/server.mjs'
import { createProject, joinProject, revokeMember, teamLibrary } from '../relay/client.mjs'
test('资料库 · 双成员、独立目录、冲突保护、服务重启、项目隔离与成员移除', async (t) => {
  const { root, cleanup } = isolatedProfile()
  const libraryDir = join(root, '团队共享目录')
  const start = () => createRelay({ dbPath: join(root, 'directory.sqlite'), libraryDir, port: 0 })
  let relay = await start()
  t.after(async () => {
    await relay?.close()
    cleanup()
  })
  const url = relay.url
  const a = await createProject({ url, projectId: 'project-one', owner: '林溪', name: '应用' })
  const b = await joinProject({ url, invite: a.invite, owner: '苏禾' })
  const c = await createProject({ url, projectId: 'project-two', owner: '林溪', name: '另一个项目' })
  const path = '产品/试用规则'
  const lib = (who, op, data = {}) => teamLibrary({ ...who, url: relay.url }, { op, path, ...data })
  await assert.rejects(lib(a, 'save', { path: '../outside', base: 0, content: '不可写入' }))
  const v = await lib(a, 'save', {
    base: 0,
    content: '每个团队可以试用两周',
    owner: '冒名',
    project: 'project-two',
  })
  assert.equal(v.author, '林溪')
  assert.equal(v.version, 1)
  assert.equal((await lib(b, 'list', { query: '两周' })).items[0].path, path)
  assert.equal((await lib(b, 'list', { query: '两周' })).items[0].excerpt, undefined)
  assert.equal(
    (await lib(b, 'list', { query: '两周', excerpts: true })).items[0].excerpt,
    '每个团队可以试用两周',
  )
  assert.equal((await lib(b, 'list', { excerpts: true })).items[0].excerpt, undefined)
  assert.equal((await lib(c, 'list')).items.length, 0)
  await assert.rejects(lib(c, 'read'))
  const save = (who) => lib(who, 'save', { base: 1, content: '由' + who.owner + '更新' })
  const both = await Promise.allSettled([save(b), save(a)])
  assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1)
  assert.match(both.find((r) => r.status === 'rejected').reason.message, /新版本/)
  const live = await lib(b, 'read')
  assert.equal(live.version, 2)
  await relay.close()
  relay = null
  const files = (await readdir(libraryDir, { recursive: true })).filter((f) => f.endsWith('.md'))
  assert.equal(files.length, 2)
  assert.ok(
    (await Promise.all(files.map((f) => readFile(join(libraryDir, f), 'utf8')))).includes(live.content),
  )
  relay = await start()
  assert.deepEqual(await lib(a, 'read'), live)
  assert.equal((await lib(b, 'read', { version: 1 })).content, '每个团队可以试用两周')
  assert.deepEqual(
    (await lib(b, 'history')).items.map((r) => r.version),
    [2, 1],
  )
  await revokeMember({ ...a, url: relay.url }, b.memberId)
  await assert.rejects(lib(b, 'read'))
})

test('指定服务器目录 · 只公开列出的文档，源更新、不可用、只读和团队边界', async (t) => {
  const { root, cleanup } = isolatedProfile()
  const dir = join(root, '共享')
  await mkdir(dir)
  const source = join(dir, '交付.md')
  await writeFile(source, '初版约定')
  await writeFile(join(dir, '内部.md'), '不能读取')
  const relay = await createRelay({
    dbPath: join(root, 'relay.sqlite'),
    port: 0,
    librarySources: [{ project: 'public-docs', folder: '参考', root: dir, files: ['交付.md', '缺失.txt'] }],
  })
  t.after(async () => {
    await relay.close()
    cleanup()
  })
  const url = relay.url
  const a = await createProject({ url, projectId: 'public-docs', owner: '甲', name: '试验' })
  const b = await createProject({ url, projectId: 'private-docs', owner: '乙', name: '独立' })
  const path = '参考/交付.md'
  const call = (who, op, args = {}) => teamLibrary({ ...who, url }, { op, path, ...args })
  const first = await call(a, 'list', { query: '初版' })
  assert.equal(first.unavailable, 1)
  assert.equal(first.items[0].version, 1)
  assert.equal(first.items[0].readOnly, true)
  assert.equal(first.items[0].content, undefined)
  assert.equal(first.items[0].excerpt, undefined)
  assert.equal((await call(a, 'list', { query: '初版', excerpts: true })).items[0].excerpt, '初版约定')
  assert.equal((await call(a, 'read')).content, '初版约定')
  await writeFile(source, '二版约定')
  await assert.rejects(call(a, 'read', { version: 1 }), /新版本/)
  assert.equal((await call(a, 'read')).version, 2)
  assert.equal((await call(b, 'list')).items.length, 0)
  await assert.rejects(call(b, 'read'))
  await assert.rejects(call(a, 'read', { path: '参考/内部.md' }))
  await assert.rejects(call(a, 'save', { base: 0, content: '试图覆盖' }), /只读/)
  await call(a, 'save', { path: '独立', base: 0, content: '项目正文' })
  assert.equal((await call(a, 'list')).items.length, 2)
  assert.equal(await readFile(source, 'utf8'), '二版约定')
  const asset = Buffer.from('%PDF-content').toString('base64')
  await assert.rejects(call(a, 'save', { path: '报告', base: 0, content: '说明', asset: 'evil' }))
  await call(a, 'save', { path: '报告', base: 0, content: '说明', asset })
  await call(a, 'save', { path: '报告', base: 1, content: '修订说明' })
  const read = await call(a, 'read', { path: '报告' })
  assert.equal(read.asset, asset)
  assert.equal(read.version, 2)
  assert.equal((await call(a, 'read', { path: '报告', metadataOnly: true })).asset, undefined)
})
