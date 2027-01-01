// Exercise the packaged Tauri window through a loopback debugging port belonging
// only to this temporary WebView2 profile. No external API or real agent calls.
import { attach } from './mcp-client.mjs'
const cleanup = []
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const version = JSON.parse(await readFile('package.json', 'utf8')).version
const executable = resolve(
  process.argv[2] || 'release/Kude-' + version + '-win-x64/Kude.exe',
)
const home = await mkdtemp(join(tmpdir(), 'workspace-tauri-island-'))
const reserve = createServer()
reserve.listen(0, '127.0.0.1')
await once(reserve, 'listening')
const port = reserve.address().port
await new Promise((done) => reserve.close(done))
const args = [
  '--remote-debugging-address=127.0.0.1',
  '--remote-debugging-port=' + port,
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
]
if (process.env.GITHUB_ACTIONS) args.push('--disable-gpu')
if (['1', '1.25', '1.5', '2'].includes(process.env.ISLAND_TEST_SCALE))
  args.push('--force-device-scale-factor=' + process.env.ISLAND_TEST_SCALE)
let browser,
  child,
  stage = '启动'
const until = async (fn, ms = 10000) => {
  const begin = Date.now()
  do {
    if (child.exitCode != null) throw Error('客户端已退出，退出码 ' + child.exitCode)
    const val = await fn()
    if (val) return val
    await delay(90)
  } while (Date.now() - begin < ms)
  throw Error('超时')
}
const pages = () =>
  browser
    .contexts()
    .flatMap((ctx) => ctx.pages())
    .filter((p) => !p.isClosed())
const openIslands = () => pages().filter((p) => new URL(p.url()).hostname === 'tauri.localhost')
// Exercise the actual hidden Win32 button in the test process. The Rust
// drawing test separately checks bitmap pixels without capturing the desktop.
const activateNativeButton = async () => {
  assert.ok(child.pid && child.exitCode == null)
  const probe = String.raw`
    $ErrorActionPreference='Stop'
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Text;
using System.Diagnostics;
using System.Drawing;

using System.Runtime.InteropServices;
public static class CompactProbe {
  delegate bool Visit(IntPtr hwnd,IntPtr unused);
  [DllImport("user32")] static extern bool EnumThreadWindows(int tid,Visit visit,IntPtr unused);
  [DllImport("user32",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd,StringBuilder cls,int max);
  [DllImport("user32",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd,StringBuilder title,int max);
  [DllImport("user32")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32")] static extern bool GetClientRect(IntPtr hwnd,out Rectangle rect);
  [DllImport("user32")] static extern int GetWindowRgn(IntPtr hwnd,IntPtr region);
  [DllImport("gdi32")] static extern IntPtr CreateRectRgn(int x,int y,int w,int h);
  [DllImport("gdi32")] static extern bool PtInRegion(IntPtr region,int x,int y);
  [DllImport("gdi32")] static extern bool DeleteObject(IntPtr obj);
  [DllImport("user32",CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr hwnd,int msg,IntPtr wp,IntPtr lp);
  public static void Activate(int pid) {
    IntPtr button = IntPtr.Zero;
    foreach(ProcessThread thread in Process.GetProcessById(pid).Threads) {
      EnumThreadWindows(thread.Id,delegate(IntPtr hwnd, IntPtr ignored) {
        var cls=new StringBuilder(256);
        var title=new StringBuilder(256);
        GetClassName(hwnd,cls,256);
        GetWindowText(hwnd,title,256);
        if(cls.ToString().Equals("Button",StringComparison.OrdinalIgnoreCase) &&
           title.ToString().StartsWith("展开协作待办") && title.ToString().Contains("待处理 3")) button=hwnd;
        return true;
      },IntPtr.Zero);
    }
    if(button==IntPtr.Zero || IsWindowVisible(button)) throw new Exception("Expected hidden reminder with 3 items");
    Rectangle rect;
    if(!GetClientRect(button,out rect) || rect.Width<80 || rect.Height<20 ||
       (double)rect.Width/rect.Height < 3.6 || (double)rect.Width/rect.Height > 5.5) throw new Exception("Unexpected compact geometry");
    var region = CreateRectRgn(0,0,1,1);
    try {
      if(GetWindowRgn(button,region)==0 || PtInRegion(region,0,rect.Height-1) ||
        !PtInRegion(region,rect.Width/2,rect.Height/2)) throw new Exception("Compact hit mask failed");
    } finally { DeleteObject(region); }
    SendMessage(button,0xf5,IntPtr.Zero,IntPtr.Zero);
  }
}
'@
    [CompactProbe]::Activate([int]$env:WORKSPACE_TEST_PID)
  `
  await promisify(execFile)(
    join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', probe],
    {
      windowsHide: true,
      timeout: 12000,
      env: {
        ...process.env,
        WORKSPACE_TEST_PID: String(child.pid),
      },
    },
  )
}
const capture = async (page, name) => {
  await delay(350)
  await page.screenshot({
    path: 'artifacts/tauri-island-' + name + '.png',
    omitBackground: true,
    timeout: 4000,
  })
}
try {
  await mkdir('artifacts', { recursive: true })
  await writeFile(join(home, 'island.json'), JSON.stringify({ enabled: true }))
  child = spawn(executable, [], {
    windowsHide: true,
    cwd: dirname(executable),
    stdio: 'ignore',
    env: {
      ...process.env,
      TANDEM_HOME: home,
      TANDEM_BENCHMARK: '1',
      TANDEM_SMOKE: '1',
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: args.join(' '),
      CODEX_HOME: join(home, 'codex'),
      CLAUDE_CONFIG_DIR: join(home, 'claude'),
    },
  })
  let launchFailure
  child.on('error', (e) => {
    launchFailure = e.code
  })
  const http = 'http://127.0.0.1:' + port
  const origin = await until(async () => {
    if (launchFailure) throw Error(launchFailure)
    try {
      const endpoint = JSON.parse(await readFile(join(home, 'endpoint.json'), 'utf8'))
      const expected = 'http://127.0.0.1:' + endpoint.port
      const list = await (await fetch(http + '/json/list', { signal: AbortSignal.timeout(900) })).json()
      return list.some((item) => new URL(item.url).origin === expected) && expected
    } catch {
      return false
    }
  }, 30000)
  stage = '连接临时 WebView2'
  browser = await chromium.connectOverCDP(http, { timeout: 12000 })
  const main = await until(() => pages().find((p) => new URL(p.url()).origin === origin))
  main.setDefaultTimeout(9000)
  const errors = []
  main.on('pageerror', (err) => errors.push(err.name))
  stage = '创建空白测试项目'
  await main.waitForSelector('html[data-tauri-desktop] .launchHome')
  await main.getByRole('button', { name: '创建项目', exact: true }).click()
  const dialog = main.getByRole('dialog', { name: '新建项目' })
  await dialog.getByLabel('项目名称', { exact: true }).fill('开发者平台')
  await dialog.getByLabel('你的名字').fill('本机测试')
  await dialog.getByRole('radio', { name: '打开工作台' }).check()
  await dialog.getByRole('button', { name: '创建项目', exact: true }).click()
  await main.locator('.projectSwitch').waitFor()
  await main.evaluate(() => {
    window.__testCategories = []
    window.addEventListener('workspace:inbox', (e) => window.__testCategories.push(e.detail))
  })
  const count = (values) =>
    main.evaluate((values) => {
      document.documentElement.dataset.breakdown = values.join(',')
      document.documentElement.dataset.attention = String(values.reduce((a, b) => a + b, 0))
    }, values)
  const button = main.getByRole('button', { name: '悬浮窗', exact: true })
  assert.equal(await main.locator('[data-desktop-action="locate-island"]').count(), 0)
  const setVisible = async (on) => {
    if ((await button.getAttribute('aria-pressed')) !== String(on)) await button.click()
    await until(async () => (await button.getAttribute('aria-pressed')) === String(on))
  }
  stage = '恢复原生收起态，首次展开才加载 WebView'
  await until(async () => (await button.getAttribute('aria-pressed')) === 'true')
  await count([1, 0, 2, 0])
  await delay(180)
  assert.equal(openIslands().length, 0)
  const webviewOnly = process.env.ISLAND_TEST_WEBVIEW_ONLY === '1'
  if (webviewOnly) await button.press('ArrowDown')
  else await activateNativeButton()
  const island = await until(() => openIslands()[0])
  island.setDefaultTimeout(8000)
  island.on('pageerror', (err) => errors.push(err.name))
  await island.emulateMedia({ reducedMotion: 'no-preference' })
  const shell = island.locator('main')
  await shell.waitFor()
  const leave = () => shell.dispatchEvent('mouseleave'),
    enter = async () => {
      // Move into the actual folded hit area. The last click may be far
      // outside it and a real pointer leave supersedes a synthetic hover.
      const box = await island.locator('.compact').boundingBox()
      await island.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await shell.dispatchEvent('mouseenter')
    }

  const checkSize = async (height) => {
    // Activity and review cards fit their contents. The native clip must match
    // the actual rendered panel, including after a reply or a layout change.
    await island.waitForFunction(
      (height) => {
        const root = document.querySelector('main')
        if (!root) return false
        if (height === 'content') {
          if (!root.classList.contains('expanded')) return false
          height = root.querySelector('.panel').offsetHeight
          if (height < 120 || height > 320) return false
        }
        const width = height === 30 ? root.querySelector('.compact').offsetWidth : 400
        const outline = getComputedStyle(root).clipPath.match(/^path\("(.+)"\)$/)
        if (!outline) return false
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
        const path = document.createElementNS(svg.namespaceURI, 'path')
        path.setAttribute('d', outline[1])
        svg.style.cssText='position:fixed;visibility:hidden'
        svg.append(path)
        document.body.append(svg)
        const area = path.getBBox()
        svg.remove()
        return (
          !document.querySelector('main.moving') &&
          Math.abs(area.width - width) < 2 &&
          Math.abs(area.height - height) < 2 &&
          Math.abs(innerWidth - 400) < 2 &&
          Math.abs(innerHeight - 320) < 2
        )
      },
      height,
      { timeout: 6000 },
    )
  }
  await checkSize('content')
  console.log(
    webviewOnly
      ? 'PASS · hidden renderer, cold locate'
      : 'PASS · native startup with no panel renderer, label, region and click',
  )
  await count([0, 0, 0, 0])
  stage = '定位并收起'
  await button.press('ArrowDown')
  await checkSize('content')
  await island.keyboard.press('Escape')
  await checkSize(30)
  stage = '数字和实际占用区域'
  let lastWidth = 0
  for (const n of [1, 10, 100, 1000]) {
    await count([n, 0, 0, 0])
    const name = '展开协作待办，待决策 ' + (n === 1000 ? '999+' : n)
    const strip = island.getByRole('button', { name, exact: true })
    await strip.waitFor()
    await checkSize(30)
    const box = await strip.boundingBox()
    assert.ok(box.width > lastWidth && Math.abs(box.x + box.width / 2 - 200) < 1)
    lastWidth = box.width
    if (n === 1000) await capture(island, 'large-counter')
  }
  await count([1, 0, 2, 0])
  await island.getByRole('button', { name: '展开协作待办，待处理 3' }).waitFor()
  await capture(island, 'closed')
  console.log('PASS · Tauri island on, locate, compact and count')
  stage = '悬停展开'
  await enter()
  await leave()
  await delay(255)
  await checkSize(30)
  await enter()
  await checkSize('content')
  assert.deepEqual(await island.locator('section strong:visible').allTextContents(), ['1', '2'])
  await count([1, 2, 3, 1])
  await checkSize(320)
  assert.deepEqual(await island.locator('section strong:visible').allTextContents(), ['1', '2', '3', '1'])
  await capture(island, 'full')
  stage = '拖动定位、恢复默认位置'
  const dragBox = await island.locator('header h1').boundingBox()
  await island.mouse.move(dragBox.x + 8, dragBox.y + 12)
  await island.mouse.down()
  await island.mouse.move(dragBox.x + 58, dragBox.y + 52, { steps: 6 })
  await island.mouse.up()
  const position = async () =>
    JSON.parse(await readFile(join(home, 'island-position.json'), 'utf8').catch(() => 'null'))
  await until(async () => (await position())?.y > 0)
  await island.locator('main.floating').waitFor()
  await capture(island, 'moved')
  assert.equal(await island.locator('.reset, [aria-label="恢复默认位置"]').count(), 0)
  assert.equal(await main.locator('[data-desktop-action="reset-island"]').count(), 0)
  await main.getByRole('button', { name: '应用设置', exact: true }).click()
  const preferences = main.getByRole('dialog')
  await preferences.getByRole('button', { name: '恢复默认位置' }).click()
  await preferences.getByText('已恢复到主屏顶部居中').waitFor()
  await main.keyboard.press('Escape')
  await button.press('ArrowDown')
  await until(async () => (await position()) === null)
  await island.locator('main:not(.floating)').waitFor()
  console.log('PASS · drag header, persist anchor, round floating corners and reset')
  stage = '连续计数、变更方向和无障碍说明'
  await count([3, 2, 3, 1])
  await island.waitForFunction(() => document.querySelector('output').textContent === '9')
  await count([1, 2, 3, 1])
  await island.waitForFunction(() => document.querySelector('output').textContent === '7')
  assert.match(await shell.locator('.reader').textContent(), /需要你决策 1 项/)
  stage = '固定与取消固定'
  await island.getByRole('button', { name: '固定展开' }).click()
  await leave()
  await delay(640)
  await checkSize(320)
  const pinned = island.getByRole('button', { name: '取消固定' })
  assert.equal(await pinned.getAttribute('aria-pressed'), 'true')
  await pinned.getByText('已固定').waitFor()
  await capture(island, 'pinned')
  await island.getByRole('button', { name: /等你回复/ }).click()
  await main.waitForFunction(() => window.__testCategories.includes(2))
  await leave()
  await delay(400)
  assert.equal(await pinned.getAttribute('aria-pressed'), 'true')
  await checkSize(320)
  await island.getByRole('button', { name: '取消固定' }).click()
  await leave()
  await delay(100)
  await enter()
  await delay(410)
  await checkSize(320)
  stage = '收起中途移回'
  // Locator.waitFor uses backoff. Its 500 ms retry gap can miss an entire
  // 230 ms animation. Observe live geometry on the panel's own frame clock.
  const widthAtReturn = await shell.evaluate(
    (node) =>
      new Promise((resolve, reject) => {
        const deadline = performance.now() + 2000
        function watch() {
          const d = getComputedStyle(node).clipPath.match(/M\s*([\d.-]+) [\d.-]+ H\s*([\d.-]+)/)
          const width = d ? Number(d[2]) - Number(d[1]) : NaN
          if (
            node.matches('.moving:not(.expanded)') &&
            width < 391 &&
            width > node.querySelector('.compact').offsetWidth + 1
          ) {
            node.dispatchEvent(new MouseEvent('mouseenter'))
            resolve(width)
          } else if (performance.now() > deadline) reject(Error('No intermediate fold frame'))
          else requestAnimationFrame(watch)
        }
        node.dispatchEvent(new MouseEvent('mouseleave'))
        requestAnimationFrame(watch)
      }),
  )
  assert.ok(
    widthAtReturn > (await island.locator('.compact').evaluate((el) => el.offsetWidth)) &&
      widthAtReturn < 391,
  )
  await checkSize(320)
  await leave()
  await checkSize(30)
  console.log('PASS · delayed hover, interrupted folding, pin, category geometry')
  stage = '分类跳转'
  await enter()
  await checkSize(320)
  stage = '知识变更按钮'
  await island.getByRole('button', { name: /知识变更/ }).click()
  stage = '知识变更主窗口回执'
  await main.waitForFunction(() => window.__testCategories.includes(3))
  stage = '分类跳转后收起'
  await checkSize(30)
  stage = '从主窗口用键盘定位、方向键切换、Esc 收起'
  await button.press('ArrowDown')
  await checkSize(320)
  await island.waitForFunction(() => document.activeElement === document.querySelector('section button'))
  await island.keyboard.press('ArrowDown')
  assert.match(await island.evaluate(() => document.activeElement.getAttribute('aria-label')), /待审阅/)
  await island.keyboard.press('End')
  assert.equal(
    await island.evaluate(
      () => document.activeElement === document.querySelector('footer button:last-child'),
    ),
    true,
  )
  // A queued pointer event while Escape is negotiating the layout with
  // the native window must not re-open it.
  stage = 'Esc 后收起'
  await shell.evaluate((root) =>
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') root.dispatchEvent(new MouseEvent('mouseenter'))
      },
      { once: true },
    ),
  )
  await island.keyboard.press('Escape')
  await checkSize(30)
  assert.equal(await island.locator('.compact').getAttribute('aria-expanded'), 'false')
  console.log('PASS · keyboard invocation, traversal, escape and accessibility states')
  stage = '减少动效与空状态'
  await island.emulateMedia({ reducedMotion: 'reduce' })
  await count([0, 0, 0, 0])
  await enter()
  await checkSize('content')
  await island.locator('main.instant.expanded').waitFor()
  await island.getByText('当前项目还没有接入会话').waitFor()
  assert.equal(await island.evaluate(() => document.getAnimations().length), 0)
  await capture(island, 'empty')
  await island.getByRole('button', { name: '接入会话' }).click()
  await main.getByRole('dialog').waitFor()
  await main.keyboard.press('Escape')
  await main.getByRole('dialog').waitFor({ state: 'detached' })
  await checkSize(30)
  stage = '本机决策卡片和原会话回执'
  const action = (action, data = {}) =>
    main.evaluate(
      async ({ action, data }) => {
        const r = await fetch('/api', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + sessionStorage.getItem('tandem'),
          },
          body: JSON.stringify({ action, data }),
        })
        const out = await r.json()
        if (!r.ok) throw Error(out.error)
        return out
      },
      { action, data },
    )
  const state = await action('state'),
    projectId = state.project.id,
    spaceId = state.spaces[0].id
  const { id } = await action('addAgent', { projectId, spaceIds: [spaceId], name: '邀请页面', host: 'Codex' })
  const { call } = await attach({ action }, projectId, id, cleanup)
  const countsAtStart = await main.evaluate(() => window.__testCategories.length)
  stage = '真实本机网关 · 定向消息、附件和原问题回执'
  const api = await action('addAgent', { projectId, spaceIds: [spaceId], name: '成员接口', host: 'Codex' })
  const peer = await attach({ action }, projectId, api.id, cleanup)
  const filename = '邀请页现状.md'
  const privateText = '只有这次联调可以查阅的内容'
  const ask = await call('ask', {
    spaceId,
    to: api.id,
    body: '重试后如何处理？',
    fileName: filename,
    fileText: privateText,
  })
  await main.locator('html[data-reminder-activity="1"]').waitFor()
  await enter()
  await checkSize('content')
  const feed = island.locator('.flow')
  await feed.locator('[data-tone="waiting"] [data-symbol="waiting"]').waitFor()
  await capture(island, 'waiting')
  assert.ok((await feed.innerText()).includes('成员接口'))
  assert.equal(await feed.getByText(filename).count(), 0)
  await peer.call('read_attachment', { spaceId, id: ask.id })
  await feed.getByText(filename).waitFor()
  await feed.locator('[data-symbol="attachment"]').waitFor()
  await checkSize('content')
  await capture(island, 'attachment')
  assert.ok(!(await feed.innerText()).includes(privateText))
  await peer.call('reply_if_open', { id: ask.id, body: '原邀请已生效。' })
  await feed.locator('[data-tone="waiting"]').waitFor({ state: 'detached' })
  await call('check_inbox', { spaceId })
  await feed.getByText(/已取回答复/).waitFor()
  await feed.locator('[data-symbol="fetched"]').waitFor()
  await checkSize('content')
  assert.equal(await feed.locator('button').count(), 2)
  assert.equal(await feed.evaluate((el) => el.scrollHeight > el.clientHeight + 1), false)
  await leave()
  await checkSize(30)
  assert.equal(await feed.locator('button').count(), 0)
  console.log('PASS · current participants, wait, attachment read and reply, no body or folded metadata')
  const question = '邀请链接已经过期。是否保留用户填写的姓名，方便申请新邀请时继续使用？'
  stage = '决策与附件预览'
  await call('request_decision', { spaceId, body: question })
  await main.locator('html[data-attention="1"]').waitFor()
  await enter()
  const row = feed.locator('button[data-tone="attention"]').filter({ hasText:'等你决定' })
  await row.waitFor()
  assert.equal(await island.getByText(question).count(), 0)
  await checkSize('content')
  await island.locator('section.inline.represented').waitFor({state:'attached'})
  assert.equal(await island.locator('section.inline').isVisible(),false)
  await feed.getByText(filename).waitFor()
  assert.equal(await row.evaluate((el) => getComputedStyle(el).opacity), '1')
  await island.locator('header .project-name').filter({ hasText: '开发者平台' }).waitFor()
  await capture(island, 'activity')
  await island.getByRole('button', { name: '显示问答预览' }).click()
  await feed.locator('.question').filter({ hasText: '重试后如何处理' }).waitFor()
  await feed.locator('.answer').filter({ hasText: '原邀请已生效' }).waitFor()
  assert.ok(!(await feed.innerText()).includes(privateText))
  await checkSize('content')
  assert.ok(await feed.evaluate((el) => el.scrollHeight <= el.clientHeight + 1))
  await capture(island, 'preview')
  await island.getByRole('button', { name: '隐藏问答预览' }).click()
  await feed.locator('.answer').waitFor({ state: 'detached' })
  await checkSize('content')
  await island.getByRole('button', { name: '查看原讨论' }).waitFor()
  const iconEffects = () =>
    feed.evaluate((list) =>
      ['decision', 'attachment', 'fetched'].map((kind) => {
        const svg = list.querySelector('[data-symbol="' + kind + '"]')
        svg.closest('button').dispatchEvent(new PointerEvent('pointerenter'))
        return svg.getAnimations({ subtree: true }).map((animation) => {
          const { duration, iterations } = animation.effect.getTiming()
          return [duration, iterations]
        })
      }),
    )
  assert.deepEqual(await iconEffects(), [[], [], []])
  await island.emulateMedia({ reducedMotion: 'no-preference' })
  await island.waitForFunction(() => !matchMedia('(prefers-reduced-motion: reduce)').matches)
  const hoverEffects = await iconEffects()
  assert.ok(hoverEffects.every((e) => e.length === 1 && e[0][0] <= 500 && e[0][1] === 1))
  await delay(650)
  assert.equal(
    await feed
      .locator('svg.eventGlyph')
      .evaluateAll((icons) => icons.some((g) => g.getAnimations({ subtree: true }).length)),
    false,
  )
  await island.emulateMedia({ reducedMotion: 'reduce' })
  console.log('PASS · distinct status symbols, one-shot hover, reduced motion, no idle loops')
  await island.locator('.flow [data-tone="attention"]').click()
  await island.locator('article').waitFor()
  await island.getByText(question).waitFor()
  await checkSize('content')
  await capture(island, 'review')
  stage = '从决策收起时反向悬停，保持原文'
  await island.emulateMedia({ reducedMotion: 'no-preference' })
  await leave()
  const reversal = await island.waitForFunction(() => {
    const el = document.querySelector('main.moving:not(.expanded)')
    if (!el) return false
    const before = el.querySelector('.document').hidden
    el.dispatchEvent(new MouseEvent('mouseenter'))
    return before ? 'lost' : 'retained'
  })
  assert.equal(await reversal.jsonValue(), 'retained')
  await checkSize('content')
  await island.getByText(question).waitFor()
  await island.emulateMedia({ reducedMotion: 'reduce' })
  console.log('PASS · reversed fold keeps decision content and focus')
  assert.equal(await island.locator('.rail').isVisible(), false)
  assert.equal(await island.locator('article').evaluate((el) => getComputedStyle(el).scrollbarWidth), 'none')
  assert.equal(
    await island.locator('.yes').evaluate((el) => getComputedStyle(el).backgroundColor),
    'rgb(237, 237, 238)',
  )
  const b = (name) => island.getByRole('button', { name, exact: true })
  await b('通过').click()
  await b('取消').click()
  assert.ok((await action('state')).openItems.some((m) => m.kind === 'decision'))
  await b('通过').click()
  await b('确认通过').click()
  await island.locator('.success').filter({ hasText: '已通过' }).waitFor()
  await main.locator('html[data-attention="0"]').waitFor()
  const inbox = await call('check_inbox', { spaceId })
  assert.equal(inbox.filter((m) => m.body === '已批准').length, 1)
  await island.locator('main.reviewing').waitFor({ state: 'detached' })
  await enter()
  await checkSize('content')
  await call('request_decision', { spaceId, body: '是否对所有成员同时开放？' })
  await row.click()
  await b('驳回').click()
  await b('确认驳回').click()
  await island.locator('.success').filter({ hasText: '已驳回' }).waitFor()
  assert.equal((await call('check_inbox', { spaceId })).filter((m) => m.body === '已驳回').length, 1)
  assert.equal(await main.evaluate(() => window.__testCategories.length), countsAtStart)
  await island.locator('main.reviewing').waitFor({ state: 'detached' })
  await enter()
  await call('request_decision', {
    spaceId,
    body: [
      '邀请重试成功时，是否应再发一次通知？',
      '首次邀请成功返回 201。用户在页面上超时后再次点击，接口返回 200，沿用原成员 ID。两次操作都进入成员列表。',
      '建议只在首次加入时发送。若通知未送达，允许成员在列表中单独补发。',
      '若每次重试都重新通知，已经收到邀请的成员可能被重复打扰。',
      '本次选择仅用于确认联调预期。',
    ].join('\n\n'),
  })
  await row.click()
  await b('继续阅读 ↓').waitFor()
  assert.equal(await b('通过').count(), 0)
  await capture(island, 'review-long')
  const rail = island.locator('.rail'),
    thumb = island.locator('.thumb')
  const thumbBox = await thumb.boundingBox(),
    track = await rail.boundingBox()
  assert.ok(thumbBox.width <= 5 && thumbBox.height < track.height)
  assert.ok(await island.locator('article').evaluate((el) => el.scrollWidth <= el.clientWidth))
  await island.mouse.move(thumbBox.x + 1, thumbBox.y + 3)
  await island.mouse.down()
  await island.mouse.move(thumbBox.x + 1, track.y + track.height - 1, { steps: 6 })
  await island.mouse.up()
  await b('通过').waitFor()
  await capture(island, 'review-bottom')
  await island.locator('article').evaluate((el) => (el.scrollTop = 0))
  await b('继续阅读 ↓').click()
  assert.ok(await island.locator('article').evaluate((el) => el.scrollTop > 0))
  await island.locator('article').evaluate((el) => (el.scrollTop = el.scrollHeight))
  await b('驳回').click()
  await b('确认驳回').click()
  await island.locator('.success').filter({ hasText: '已驳回' }).waitFor()
  await island.locator('main.reviewing').waitFor({ state: 'detached' })
  await enter()
  await call('request_decision', { spaceId, body: '需要复核。'.repeat(135) })
  await row.click()
  await island.getByText(/需要查看更多上下文/).waitFor()
  assert.equal(await b('通过').count(), 0)
  const longRequest = (await action('state')).openItems.find((m) => m.kind === 'decision')
  await b('在 Kude 查看 ↗').click()
  await main.waitForFunction((id) => window.__testCategories.at(-1)?.decision === id, longRequest.id)
  await main.locator('.inboxWorkspace').waitFor()
  await checkSize(30)
  await enter()
  await checkSize('content')
  stage = '定位附件'
  await feed.getByText(filename).click()
  await main.locator('[data-message="' + ask.id + '"]').getByText(filename).waitFor()
  await checkSize(30)
  console.log('PASS · activity deep link to original message and attachment')
  console.log('PASS · private review, cancel, approve, reject, MCP receipts, long content fallback')
  stage = '空闲后释放渲染器，仅键盘定位重新加载'
  await delay(4300)
  assert.equal(island.isClosed(), false, 'A brief pause must keep the same surface')
  await enter()
  await checkSize('content')
  await leave()
  await checkSize(30)
  await until(() => island.isClosed() && !openIslands().length, 25000)
  await button.press('ArrowDown')
  const located = await until(() => openIslands()[0])
  await located.locator('main.expanded').waitFor({ timeout: 6000 })
  await located.waitForFunction(
    () => document.activeElement?.matches('section:not(.represented) button, .flow button[data-tone="attention"]'),
    null,
    { timeout: 5000 },
  )
  await located.keyboard.press('Escape')
  await located.locator('main:not(.expanded):not(.moving)').waitFor({ timeout: 5000 })
  assert.ok(await button.evaluate((button) => button === document.activeElement))
  console.log('PASS · idle panel destroyed, keyboard-only cold open, decision focus and return')
  stage = '关闭、重新开启与销毁'
  await setVisible(false)
  await until(() => located.isClosed())
  await setVisible(true)
  const recreated = await until(() => openIslands()[0])
  await recreated.locator('main').waitFor()
  await setVisible(false)
  await until(() => recreated.isClosed() && !openIslands().length)
  assert.deepEqual(errors, [])
  console.log('PASS · original inbox category, reduced motion, empty state and toggle lifecycle')
} catch (e) {
  // A Playwright trace or full URL can include the ephemeral sign-in fragment.
  console.error(
    'Tauri island · ' +
      stage +
      ' · ' +
      String(e.stderr || e.message)
        .replace(/#session=[\w-]+/g, '')
        .slice(0, 340),
  )
  if (browser) {
    for (const p of openIslands()) {
      const info = await p
        .evaluate(() => ({
          w: innerWidth,
          h: innerHeight,
          dpr: devicePixelRatio,
          expanded: document.querySelector('main')?.className,
          clip: document.querySelector('main')?.style.clipPath,
          count: document.querySelector('main output')?.textContent,
        }))
        .catch(() => null)
      if (info) console.error(info)
    }
  }
  process.exitCode = 1
} finally {
  await Promise.allSettled(cleanup.map((fn) => fn()))
  await browser?.close().catch(() => {})
  if (child?.pid && child.exitCode == null) {
    await writeFile(join(home, 'benchmark-stop'), '1')
    for (let i = 0; i < 100 && child.exitCode == null; i++) await delay(110)
  }
  if (!child?.pid || child.exitCode != null)
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 400 })
  else {
    process.exitCode = 1
    console.error('临时 Kude 没有正常退出，数据目录已保留')
  }
}
