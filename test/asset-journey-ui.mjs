import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { isolatedProfile } from './host-fixture.mjs'
import { openGateway } from '../gateway/index.mjs'

test('项目搜索 → 定位原文 → 带版本引用到空间 → 返回阅读，保留草稿和私聊', async (t) => {
  const { root, cleanup } = isolatedProfile()
  const g = await openGateway({
    dir: join(root, 'project'),
    demo: false,
    sessionRegistry: join(root, 'sessions'),
  })
  let browser
  t.after(async () => {
    await browser?.close()
    await g.close()
    cleanup()
  })
  await g.action('createProject', { name: '其他项目', owner: 'Sam' })
  const { id: projectId } = await g.action('createProject', { name: '影像工作室', owner: 'Sam' })
  const act = (op, data = {}) => g.action(op, { ...data, projectId })
  const room = (await act('state')).spaces[0]
  await act('createSpace', { name: '客户端' })
  await act('addAgent', { host: 'Other', name: '图像处理', role: '相册导出', spaceIds: [room.id] })
  const save = (path, content, base = 0) =>
    act('library', { op: 'save', path, content, base, expectedTeam: false })
  const path = '设计/相册分享'
  const body = [
    '## 分享入口',
    '从相册或单张照片均可进入分享页。分享前允许调整顺序和显示范围。',
    ...Array.from(
      { length: 8 },
      (_, i) =>
        '## ' +
        ['选择照片', '预览', '封面', '排序', '标题', '简介', '邀请', '访问范围'][i] +
        '\n\n' +
        [
          '长按照片开始多选。再次点按取消选择。',
          '预览应和接收方看到的内容保持一致。',
          '默认使用首张照片，可手动更改。',
          '拖动缩略图调整顺序。',
          '相册名超过两行时折叠显示。',
          '支持换行。',
          '仅创建者可以撤回邀请。',
          '默认仅受邀成员可见。',
        ][i],
    ),
    '## 隐私',
    '分享时移除地理位置，不展示设备序列号。',
    '导出原图时，保留地理位置需要用户单独确认。',
  ].join('\n\n')
  await save(path, body)
  await save('开发/相册分享', '## 导出\n\n测试时确认缩略图里没有地理位置。')
  await save('测试/检查清单.csv', '场景,要求\n分享,清除地理位置')
  browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge', headless: true })
  const page = await browser.newPage({
    viewport: { width: 1310, height: 800 },
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  })
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  page.setDefaultTimeout(5200)
  const button = (name) => page.getByRole('button', { name, exact: true }).first()
  const shot = async (name) => {
    await page.mouse.move(1, 1)
    await page.screenshot({ path: 'artifacts/journey-' + name + '.png', animations: 'disabled' })
  }
  try {
    await page.goto(g.url)
    await page.locator('.nav .spaceEntry').filter({ hasText: room.name }).first().click()
    const compose = page.locator('#compose')
    await compose.fill('请核对这一条')
    await button('发到空间，切换发送对象').click()
    await page.locator('[data-recipient]').first().click()
    await compose.fill('个人草稿')
    await page.keyboard.press('Control+k')
    await page.getByRole('combobox', { name: '搜索项目' }).fill('地理位置')
    const result = page.getByRole('option').filter({ hasText: '设计' }).filter({ hasText: '相册分享' })
    await result.waitFor()
    await shot('search')
    await result.click()
    const sheet = page.locator('.readingPage .docSheet')
    const find = page.locator('.docFind')
    await find.getByText('1 / 2').waitFor()
    await page.waitForFunction(() => document.querySelector('.docSheet')?.scrollTop > 30)
    await page.keyboard.press('F3')
    await find.getByText('2 / 2').waitFor()
    await page.keyboard.press('Shift+F3')
    await find.getByText('1 / 2').waitFor()
    await button('下一处').click()
    await find.getByText('2 / 2').waitFor()
    const before = await sheet.evaluate((s) => s.scrollTop)
    await button('引用到讨论').click()
    await shot('choose-space')
    await page.locator('.discussDoc button').filter({ hasText: room.name }).click()
    await compose.waitFor()
    const draft = await compose.inputValue()
    assert.match(draft, /^请核对这一条\n.资料 v1：设计\/相册分享./)
    assert.doesNotMatch(draft, /个人草稿|序列号/)
    assert.equal((await act('state')).messages.length, 0)
    await shot('reference')
    await page.keyboard.press('Alt+ArrowLeft')
    await sheet.waitFor()
    await find.getByText('2 / 2').waitFor()
    await page.waitForFunction(
      (top) => Math.abs(document.querySelector('.docSheet').scrollTop - top) < 2,
      before,
    )
    await page.keyboard.press('Alt+ArrowRight')
    assert.equal(await compose.inputValue(), draft)
    await button('发到空间，切换发送对象').click()
    await page.locator('[data-recipient]').first().click()
    assert.equal(await compose.inputValue(), '个人草稿')
    await page.keyboard.press('Alt+ArrowLeft')
    await sheet.waitFor()
    const query = page.getByLabel('搜索标题和正文')
    await query.fill('地理位置')
    const hits = page.locator('.docExcerpt')
    await hits.first().waitFor()
    assert.equal(await hits.count(), 3)
    await page.getByTitle(path, { exact: true }).first().click()
    await find.getByText('2 / 2').waitFor()
    await sheet.locator('p').filter({ hasText: '导出原图' }).locator('mark[aria-current]').waitFor()
    await shot('matches')
    await page.locator('.docLeaf').filter({ hasText: '检查清单' }).click()
    await sheet.locator('td mark[aria-current]').waitFor()
    await button('关闭查找').click()
    await button('查找本文').click()
    await page.getByRole('textbox', { name: '查找本文' }).fill('清除')
    await sheet.locator('td mark[aria-current]').filter({ hasText: '清除' }).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await find.count(), 0)
    assert.equal(await query.inputValue(), '地理位置')
    // If discussion results arrive second they must not steal Enter from the
    // file selected with the keyboard, even if two files share a name.
    await act('send', { to: '*', spaceId: room.id, kind: 'post', body: '什么时候删除地理位置？' })
    let releaseSearch
    const delayed = new Promise((resolve) => {
      releaseSearch = resolve
    })
    await page.route('**/api', async (route) => {
      if (route.request().postDataJSON().action === 'searchMessages') await delayed
      await route.continue()
    })
    await page.keyboard.press('Control+k')
    const field = page.getByRole('combobox', { name: '搜索项目' })
    await field.fill('地理位置')
    try {
      await result.waitFor()
      const index = await result.evaluate((el) =>
        [...document.querySelectorAll('.omniResults [role="option"]')].indexOf(el),
      )
      for (let i = 0; i < index; i++) await field.press('ArrowDown')
      assert.equal(await result.getAttribute('aria-selected'), 'true')
    } finally {
      releaseSearch()
    }
    await page.getByRole('option').filter({ hasText: '什么时候删除地理位置' }).waitFor()
    assert.equal(await result.getAttribute('aria-selected'), 'true')
    await field.press('Enter')
    await sheet.getByText('隐私', { exact: true }).waitFor()
    await find.getByText('1 / 2').waitFor()
    await button('下一处').click()
    await find.getByText('2 / 2').waitFor()
    const switchTo = async (name) => {
      await page.locator('.projectSwitch').click()
      await page.locator('.projectMenu').getByText(name, { exact: true }).click()
      await page.locator('.projectSwitch').filter({ hasText: name }).waitFor()
    }
    await switchTo('其他项目')
    assert.equal(await sheet.count(), 0)
    assert.doesNotMatch(await page.locator('body').innerText(), /地理位置|个人草稿/)
    await switchTo('影像工作室')
    await find.getByText('2 / 2').waitFor()
    await sheet.locator('mark[aria-current]').filter({ hasText: '地理位置' }).waitFor()
    assert.deepEqual(errors, [])
  } catch (e) {
    await shot('failure')
    console.log(errors)
    throw e
  }
})
