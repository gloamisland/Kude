import { test } from 'node:test'
import assert from 'node:assert/strict'
import { libraryPair } from './library-pair.mjs'

test('团队资料库连续两次并发修订，保留草稿、拒绝覆盖、支持版本对比和按原版本复用', async (t) => {
  const { page, agent, read, save, start, errors, button, shot } = await libraryPair(t)
  const { call } = await agent('导出')
  const path = '设计规范/图片导出'
  const original = '默认导出 JPG。'
  await save(path, original)
  const pinned = await call('read_file', { path })
  assert.ok(pinned.snapshotId)
  await start()
  await page.locator('.nav').getByTitle('资料库', { exact: true }).first().click()
  await page.locator('.docSheet').getByText(original).waitFor()
  await button('编辑').click()
  const draft = page.getByLabel('文档正文')
  const mine = '透明背景使用 PNG。'
  await draft.fill(mine)
  let failOnce = true
  await page.route('**/api', (route) => {
    const { action, data } = route.request().postDataJSON()
    if (failOnce && action === 'library' && data.op === 'read' && data.path === path && !data.version) {
      failOnce = false
      return route.abort('failed')
    }
    return route.continue()
  })
  const others = ['默认导出 WebP。', '默认导出 WebP，质量设为 85%。']
  for (const [index, text] of others.entries()) {
    await save(path, text, index + 1)
    await button('更新共享文档').click()
    if (!index) {
      await button('重新获取最新版本').waitFor()
      assert.equal(await draft.inputValue(), mine)
      assert.ok(await button('更新共享文档').isDisabled())
      await button('重新获取最新版本').click()
    }
    await page.locator('.docConflict .removed').getByText(text).waitFor()
    assert.ok(
      await page.locator('.docConflict').evaluate((el) => {
        const r = el.getBoundingClientRect(),
          box = el.closest('.modalBody').getBoundingClientRect()
        return r.top >= box.top - 1 && r.bottom <= box.bottom + 1
      }),
    )
    await page.locator('.docConflict .added').getByText(mine).waitFor()
    assert.equal(await draft.inputValue(), mine)
    assert.ok(await button('更新共享文档').isDisabled())
    assert.equal((await read(path)).content, text)
    assert.equal(await page.getByText('合并双方改动并预览').count(), 0)
    if (index) await shot('conflict')
    await button('保留我的内容，基于此版本继续编辑').click()
    await page.locator('.docConflict').waitFor({ state: 'detached' })
  }
  const merged = others[1] + '\n' + mine
  await draft.fill(merged)
  await button('更新共享文档').click()
  await page.locator('.docMeta').getByText(/v4/).waitFor()
  assert.equal((await read(path)).content, merged)
  assert.equal((await read(path, 1)).content, original)
  await assert.rejects(call('read_file', { path, expectedSnapshot: pinned.snapshotId }))
  assert.equal((await call('read_file', { path, version: 1 })).content, original)
  assert.equal((await call('read_file', { path })).content, merged)
  await button('历史版本').click()
  await page.locator('.docHistory button').last().click()
  await button('对比最新').click()
  await page.locator('.changeSummary .removed').filter({ hasText: original }).waitFor()
  await page.locator('.changeSummary .added').filter({ hasText: mine }).waitFor()
  await shot('compare')
  assert.deepEqual(errors, [])
})
