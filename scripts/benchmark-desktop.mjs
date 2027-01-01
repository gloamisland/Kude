// Windows packaged-app comparison. Work only on temporary copies, never on
// installed profiles. No debugger, test runner, remote control port or model.
import { execFile, spawn } from 'node:child_process'
import { existsSync, createReadStream } from 'node:fs'
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify, parseArgs } from 'node:util'
import { strict as assert } from 'node:assert'
import { platform, release } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'

const current = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version
const { values: options } = parseArgs({
  options: {
    previous: { type: 'boolean', default: false },
    settle: { type: 'string', default: '4000' },
    retries: { type: 'string', default: '1' },
    runs: { type: 'string', default: '6' },
    fresh: { type: 'string', default: '3' },
    only: { type: 'string' },
    notch: { type: 'boolean', default: false },
    project: { type: 'boolean', default: false },
    out: { type: 'string' },
    electron: { type: 'string', default: 'release/AgentWorkspace-0.65.0-win-x64' },
    tauri: { type: 'string', default: 'release/Kude-' + current + '-win-x64' },
  },
})
assert.equal(platform(), 'win32')
assert.ok(!options.only || ['electron', 'previous', 'tauri'].includes(options.only))
const settle = Number(options.settle),
  retries = Number(options.retries)
assert.ok(Number.isInteger(settle) && settle >= 1000 && settle <= 60000)
assert.ok(Number.isInteger(retries) && retries >= 0 && retries <= 3)
const interval = settle < 4000 ? 400 : 1100
const output =
  options.out ?? 'desktop-benchmark' + (options.project ? '-project' : '') + (options.notch ? '-notch' : '')
assert.match(output, /^[a-zA-Z0-9_-]{1,64}$/)
const runs = Number(options.runs),
  fresh = Number(options.fresh)
assert.ok(Number.isInteger(runs) && runs >= 2 && runs <= 30)
assert.ok(Number.isInteger(fresh) && fresh >= 1 && fresh < runs)
const engines = options.only
  ? [options.only]
  : options.previous
    ? ['electron', 'previous', 'tauri']
    : ['electron', 'tauri']
const previous = 'release/AgentWorkspace-0.66.0-win-x64'
const exec = promisify(execFile)
const base = dirname(fileURLToPath(import.meta.url))
const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const probe = join(base, 'benchmark-processes.ps1')
const artifacts = resolve('artifacts')
await mkdir(artifacts, { recursive: true })
const scratch = await mkdtemp(join(artifacts, 'bench-'))
const out = join(artifacts, output + '.json')
const screen = options.project ? '#compose' : '.launchHome .startProject'
const nonce = randomUUID()
const fields = ['privateWorkingSet', 'workingSet', 'privateBytes']
function median(list) {
  const sorted = [...list].sort((a, b) => a - b)
  const i = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2
}
function summary(rows) {
  const group = (kind) => rows.filter((r) => r.kind === kind).map((r) => r.startupMs)
  const roles = [
    ...new Set(rows.flatMap((row) => row.samples.flatMap((s) => s.processes.map((p) => p.role)))),
  ]
  const roleMiB = Object.fromEntries(
    roles.map((role) => [
      role,
      Math.round(
        (10 *
          median(
            rows.map((row) =>
              median(
                row.samples.map((sample) =>
                  sample.processes
                    .filter((p) => p.role === role)
                    .reduce((total, p) => total + p.privateWorkingSet, 0),
                ),
              ),
            ),
          )) /
          1048576,
      ) / 10,
    ]),
  )
  const phases = (kind) =>
    Object.fromEntries(
      Object.keys(rows[0].phases).map((key) => {
        const values = rows
          .filter((r) => r.kind === kind)
          .map((r) => r.phases[key])
          .filter(Number.isFinite)
        return [key, values.length ? Math.round(median(values)) : null]
      }),
    )
  return {
    roleMiB,
    freshPhasesMs: phases('fresh'),
    warmPhasesMs: phases('warm'),
    freshMedianMs: group('fresh').length ? median(group('fresh')) : null,
    warmMedianMs: group('warm').length ? median(group('warm')) : null,
    ...Object.fromEntries(
      fields.map((field) => [
        field + 'MiB',
        Math.round((median(rows.map((r) => r[field])) / 1048576) * 10) / 10,
      ]),
    ),
  }
}
async function digest(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
function report(data) {
  const rows = engines.map((name) => data.results[name])
  const scenario = options.project ? '一个本机项目、两个离线身份、12 条空间消息' : '欢迎页'
  const lines = [
    '# Windows 桌面性能对比',
    '',
    scenario +
      '，悬浮窗' +
      (options.notch ? '开启，默认收起' : '关闭') +
      '。计划每版新配置 ' +
      fresh +
      ' 次、复用配置 ' +
      (runs - fresh) +
      ' 次。实际完成轮次见下表。',
    '',
  ]
  const round = (x) => Math.round(x * 10) / 10
  function table(title, metrics, compare = false) {
    lines.push(
      '## ' + title,
      '',
      '| 项目 | ' +
        engines
          .map((name) => (name === 'electron' ? 'Electron ' : 'Tauri ') + data.results[name].version)
          .join(' | ') +
        ' |' +
        (compare ? ' 新版对首列 |' : ''),
      '| --- |' + ' ---: |'.repeat(rows.length + Number(compare)),
    )
    for (const [label, read] of metrics) {
      const values = rows.map(read),
        a = values[0],
        b = values.at(-1)
      const diff =
        Number.isFinite(a) && Number.isFinite(b) && a !== 0
          ? (b > a ? '+' : '') + round(100 * (b / a - 1)) + '%'
          : '—'
      lines.push(
        '| ' +
          label +
          ' | ' +
          values.map((v) => (v == null ? '—' : typeof v === 'number' ? round(v) : v)).join(' | ') +
          ' |' +
          (compare ? ' ' + diff + ' |' : ''),
      )
    }
    lines.push('')
  }
  table(
    '首屏与进程树内存',
    [
      ['ZIP，MiB', (r) => (r.zipBytes ? r.zipBytes / 1048576 : null)],
      ['解压目录，MiB', (r) => r.folderBytes / 1048576],
      ['新配置首屏，ms', (r) => r.summary.freshMedianMs],
      ['复用配置首屏，ms', (r) => r.summary.warmMedianMs],
      ['私有工作集，MiB', (r) => r.summary.privateWorkingSetMiB],
      ['私有提交量，MiB', (r) => r.summary.privateBytesMiB],
      ['工作集合计，含重复共享页，MiB', (r) => r.summary.workingSetMiB],
      ['进程数', (r) => median(r.samples.map((s) => s.samples[1].processes.length))],
    ],
    rows.length > 1,
  )
  const marks = {
    main: '主进程创建',
    node: '独立网关进程创建',
    open: '开始打开网关',
    gateway: '网关就绪',
    browser: '独立浏览器进程创建',
    navigation: '主文档导航开始',
    document: '网关收到主文档请求',
    script: '入口脚本开始执行',
    api: '首次授权请求',
    react: '界面首帧可用',
    interactive: '两帧就绪回执',
    gatewayOpen: '其中网关初始化耗时',
    toDocument: '其中网关就绪至文档请求',
    render: '其中文档请求至界面首帧',
  }
  for (const kind of ['fresh', 'warm']) {
    table(
      (kind === 'fresh' ? '新配置' : '复用配置') + '启动时间线，ms',
      Object.entries(marks).map(([key, title]) => [title, (r) => r.summary[kind + 'PhasesMs'][key]]),
    )
  }
  const names = {
    main: '主进程（旧版含网关和浏览器）',
    gateway: '独立网关',
    browser: 'WebView2 浏览器',
    'gpu-process': '图形进程',
    renderer: '渲染进程合计',
    network: '网络',
    storage: '存储',
    audio: '音频',
    utility: '其他服务',
    'crashpad-handler': '崩溃报告',
    other: '其他进程',
    unknown: '未分类',
  }
  table(
    '各角色私有工作集，MiB',
    Object.entries(names)
      .filter(([key]) => rows.some((r) => key in r.summary.roleMiB))
      .map(([key, title]) => [title, (r) => r.summary.roleMiB[key]]),
  )
  const series = (kind) => (r) =>
    r.samples
      .filter((s) => s.kind === kind)
      .map((s) => s.startupMs)
      .join(' / ') || '—'
  table('逐次记录', [
    ['新配置，ms', series('fresh')],
    ['复用配置，ms', series('warm')],
    [
      '视口与缩放',
      (r) =>
        [
          ...new Set(r.samples.map((s) => s.width + ' × ' + s.height + '，' + Math.round(s.dpr * 100) + '%')),
        ].join('、'),
    ],
    ['程序 SHA-256 前 12 位', (r) => r.sha256.executable.slice(0, 12)],
  ])
  lines.push(
    '## 测量方法',
    '',
    '- 仅使用发行包临时副本，关闭托盘，交错串行启动，按轮替换先后顺序。新配置保留系统缓存，复用轮使用对应的新配置目录。' +
      (options.notch ? '悬浮窗只写启用偏好，旧版临时副本取消自动展开。' : ''),
    '- 从发起进程启动开始，等主窗口可见、界面控件可用、网关已授权，再经过两个绘制帧，以网关收到就绪通知为终点。时间线为相对启动的中位数。各阶段可能重叠，浏览器计时与进程时间存在取整偏差。',
    '- 就绪后约 ' +
      settle +
      ' ms 开始采集三次，间隔至少 ' +
      interval +
      ' ms。私有工作集覆盖全部后代进程，按每次启动的中位数再取各轮中位数。各角色分别计算，中位数相加不一定等于整棵树的中位数。系统 WebView2 运行时不计入下载包，其内存已计入。',
    '- 发生 ' +
      data.failures.length +
      ' 次首屏超时，未计入成功启动的中位数。失败时记录条件并最多重试 ' +
      retries +
      ' 次。' +
      (data.failures.length ? '详情见原始记录。' : ''),
    '',
    '[逐进程记录、失败详情和构建摘要](./' + output + '.json)',
    '',
  )
  return lines.join('\n')
}
async function totalSize(path) {
  let size = 0
  for (const item of await readdir(path, { withFileTypes: true })) {
    assert.ok(item.isDirectory() || item.isFile(), 'Unexpected link in release')
    const file = join(path, item.name)
    size += item.isDirectory() ? await totalSize(file) : (await stat(file)).size
  }
  return size
}
async function createFixture(tree, home) {
  const { openGateway } = await import(pathToFileURL(join(tree, 'resources', 'app', 'gateway', 'index.mjs')))
  const gateway = await openGateway({ dir: home, nativeAdapters: {} })
  try {
    const { id: projectId } = await gateway.action('createProject', { name: '临时项目', owner: '基准测试' })
    const act = (op, data = {}) => gateway.action(op, { projectId, ...data })
    const spaceId = (await act('state')).spaces[0].id
    for (const name of ['界面', '接口']) await act('addAgent', { name, host: 'Other', spaceIds: [spaceId] })
    for (let i = 1; i <= 12; i++)
      await act('send', { spaceId, kind: 'post', to: '*', body: '本机协作测试记录 ' + i })
  } finally {
    await gateway.close()
  }
}
async function addProbe(tree, engine) {
  const app = join(tree, 'resources', 'app')
  const html = await readFile(join(app, 'dist', 'index.html'), 'utf8')
  const entry = html.match(/src="\/(assets\/[\w.-]+\.js)"/)?.[1]
  assert.ok(entry, 'Missing production entry script')
  const js = join(app, 'dist', entry)
  const notice = JSON.stringify(nonce)
  // Match the same visible screen in both apps. Wait for React, the initial
  // authenticated state request, enabled controls and two browser frame ticks.
  const before = 'const __workspaceBenchScriptStart=Date.now();\n'
  const end = `
;(()=>{
const nonce=${notice}
const inspect=()=>{
  const el=document.querySelector('${screen}')
  return {visible:document.visibilityState==='visible',button:!!el,enabled:!!el&&!el.disabled&&el.getAttribute('aria-busy')!=='true',sized:!!el?.getClientRects().length,
    notch:!${options.notch}||(document.documentElement.dataset.notchEnabled??document.documentElement.dataset.islandEnabled)==='true',
    ready:document.documentElement.dataset.workspaceUpdateReady==='ready',signed:!!sessionStorage.getItem('tandem')}
}
const send=(extra)=>fetch('/api',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+sessionStorage.getItem('tandem')},
  body:JSON.stringify({action:nonce,width:innerWidth,height:innerHeight,dpr:devicePixelRatio,navigation:Math.round(performance.timeOrigin),script:__workspaceBenchScriptStart,...extra})})
const warning=setTimeout(()=>send({blocked:inspect()}).catch(()=>{}),8500)
function frame(){
  if (!Object.values(inspect()).every(Boolean)) return requestAnimationFrame(frame)
  const react=Date.now()
  requestAnimationFrame(()=>{
    if (!Object.values(inspect()).every(Boolean)) return requestAnimationFrame(frame)
    clearTimeout(warning)
    send({react}).catch(()=>{})
  })
}
requestAnimationFrame(frame)
})()
`
  await writeFile(js, before + (await readFile(js, 'utf8')) + end)
  const gw = join(app, 'gateway', 'index.mjs')
  let source = await readFile(gw, 'utf8')
  const inject = (mark, code) => {
    assert.equal(source.split(mark).length, 2, 'Unexpected gateway marker ' + mark)
    source = source.replace(mark, () => code + '\n' + mark)
  }
  inject("const endpoint = join(dir, 'endpoint.json')", 'const __profileTimes={open:Date.now()}')
  inject('return { origin, url: origin +', '__profileTimes.gateway=Date.now()')
  inject("const rel = path === '/' ?", "if (path==='/') __profileTimes.document ??=Date.now()")
  const mark = 'const body = JSON.parse(Buffer.concat(chunks).toString())'
  assert.equal(source.split(mark).length, 2, 'Missing gateway JSON handler')
  await writeFile(
    gw,
    source.replace(
      mark,
      mark +
        `
    if(path==='/api' && body.action===${notice}){
      writeFileSync(join(dir,body.blocked?'benchmark-blocked':'benchmark-ready'),
       JSON.stringify({unixMs: Date.now(),width:body.width,height:body.height,dpr:body.dpr,blocked:body.blocked,
        stamps:{...__profileTimes,navigation:body.navigation,script:body.script,react:body.react}}),{flag:'wx'})
      return json(200,{ok:true})
    }
    if(path==='/api')__profileTimes.api ??=Date.now()`,
    ),
  )
  if (engine === 'electron') {
    const file = join(app, 'desktop', 'main.mjs')
    const original = await readFile(file, 'utf8')
    const withoutTray = original.replace(
      'tray = new Tray(normal)',
      'tray = { on() {}, setImage() {}, setToolTip() {}, setContextMenu() {}, destroy() {}, isDestroyed() { return false } }',
    )
    assert.ok(original !== withoutTray && !/new\s+Tray\s*\(/.test(withoutTray), 'Test tray must be disabled')
    // 0.65.0 calls reveal even on preference restore. Keep the panel collapsed.
    const patched = withoutTray.replace(
      '|| loadIsland(home)) enableIsland()',
      '|| loadIsland(home)) toggleIsland(true,false)',
    )
    assert.notEqual(patched, withoutTray)
    await writeFile(
      file,
      patched +
        `
import {existsSync as benchmarkExists} from 'node:fs'
if(process.env.TANDEM_HOME&&process.env.TANDEM_BENCHMARK==='1'){
  const timer=setInterval(()=>{
    if(benchmarkExists(join(home,'benchmark-stop'))){clearInterval(timer);app.quit()}
  },200)
  timer.unref()
}
`,
    )
  }
}
async function runOne(engine, tree, home, kind) {
  await mkdir(home, { recursive: true })
  if (kind === 'fresh') {
    if (options.project) await createFixture(tree, home)
    // The Electron and previous Tauri baselines predate the Notch rename.
    if (options.notch)
      await writeFile(join(home, engine === 'tauri' ? 'notch.json' : 'island.json'), JSON.stringify({ enabled: true }))
  }
  const ready = join(home, 'benchmark-ready'),
    stop = join(home, 'benchmark-stop')
  for (const file of [ready, stop, join(home, 'benchmark-blocked')]) if (existsSync(file)) await unlink(file)
  const env = {
    ...process.env,
    TANDEM_HOME: home,
    TANDEM_BENCHMARK: '1',
    CODEX_HOME: join(home, 'codex'),
    CLAUDE_CONFIG_DIR: join(home, 'claude'),
  }
  for (const key of [
    'TANDEM_SMOKE',
    'ELECTRON_RUN_AS_NODE',
    'NODE_OPTIONS',
    'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS',
  ])
    delete env[key]
  const args = []
  const exe = clientExe(tree)
  const start = Date.now()
  const child = spawn(exe, args, { cwd: tree, env, stdio: 'ignore' })
  let failure
  child.once('error', (e) => (failure = e))
  try {
    while (!existsSync(ready)) {
      if (failure || child.exitCode !== null) throw Error(engine + ' exited before readiness')
      if (Date.now() - start > 18000) {
        const diagnostic = await readFile(join(home, 'benchmark-blocked'), 'utf8')
          .then(JSON.parse)
          .catch(() => null)
        throw Object.assign(Error('Interactive startup timed out'), {
          code: 'START_TIMEOUT',
          blocked: diagnostic?.blocked ?? null,
        })
      }
      await sleep(15)
    }
    await sleep(10)
    const { unixMs, width, height, dpr, stamps } = JSON.parse(await readFile(ready, 'utf8'))
    assert.ok(unixMs > start && width > 0 && height > 0 && dpr > 0)
    const { stdout } = await exec(
      powershell,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-File',
        probe,
        '-RootProcessId',
        String(child.pid),
        '-NotBefore',
        String(unixMs + settle),
        '-IntervalMs',
        String(interval),
      ],
      { windowsHide: true, timeout: settle + 45000 },
    )
    const samples = JSON.parse(stdout)
    assert.equal(samples.length, 3)
    for (const sample of samples) {
      sample.afterReadyMs = sample.unixMs - unixMs
      delete sample.unixMs
      const names = sample.processes.map((p) => p.image.toLowerCase())
      assert.ok(names.some((name) => name.startsWith('agentworkspace')))
      for (const p of sample.processes) {
        p.createdMs = p.createdMs == null ? null : p.createdMs - start
      }
      if (engine !== 'electron') {
        assert.ok(
          names.some((name) => name.startsWith('msedgewebview2')),
          'WebView2 missing from sample',
        )
        assert.ok(
          names.some((name) => name === 'node' || name === 'node.exe'),
          'Node sidecar missing from sample',
        )
      } else
        assert.ok(
          names.filter((name) => name.startsWith('agentworkspace')).length >= 3,
          'Electron children missing',
        )
      for (const field of fields) {
        sample[field] = sample.processes.reduce((n, p) => n + p[field], 0)
        assert.ok(sample[field] > 0)
      }
    }
    const created = (role) => samples[0].processes.find((p) => p.role === role)?.createdMs ?? null
    const phases = {
      main: created('main'),
      node: created('gateway'),
      browser: created('browser'),
      ...Object.fromEntries(Object.entries(stamps).map(([key, ms]) => [key, ms - start])),
      interactive: unixMs - start,
      gatewayOpen: stamps.gateway - stamps.open,
      toDocument: stamps.document - stamps.gateway,
      render: stamps.react - stamps.document,
    }
    const result = { kind, startupMs: unixMs - start, width, height, dpr, phases, samples }
    for (const field of fields) result[field] = median(samples.map((s) => s[field]))
    console.log(
      engine,
      kind,
      result.startupMs + ' ms',
      'private WS',
      (result.privateWorkingSet / 1048576).toFixed(1) + ' MiB',
      samples[0].processes.length + ' processes',
      width + 'x' + height + ' @' + dpr,
      'gateway/document/react',
      phases.gateway,
      phases.document,
      phases.react,
    )
    return result
  } finally {
    await writeFile(stop, 'stop')
    const deadline = Date.now() + 20000
    while (!failure && child.exitCode === null && Date.now() < deadline) await sleep(100)
    assert.equal(child.exitCode, 0, engine + ' failed to exit gracefully')
    await sleep(600)
  }
}
const data = {
  date: new Date().toISOString(),
  os: release(),
  screen: options.project ? 'one space, two offline identities and 12 posts' : 'welcome',
  notch: options.notch,
  runs,
  fresh,
  settle,
  interval,
  failures: [],
  method: `Visible authenticated interactive screen after two frame ticks. Fresh = new desktop profile, not a flushed OS cache. Warm = previously used profile. Three full descendant-tree samples starting ${settle} ms after readiness, median per run. Byte fields are bytes. Private working set excludes shared pages, private bytes measure commitments. Summed working sets can double-count shared pages.`,
  results: {},
}
try {
  for (const engine of engines) {
    const original = resolve(engine === 'previous' ? previous : options[engine])
    const folderBytes = await totalSize(original)
    // A folder-only rebuild can leave a stale ZIP next to the tested program.
    const zipInfo = existsSync(original + '.zip') ? await stat(original + '.zip') : null
    const zipBytes =
      zipInfo && zipInfo.mtimeMs >= (await stat(clientExe(original))).mtimeMs
        ? zipInfo.size
        : null
    const copy = join(scratch, engine)
    await cp(original, copy, { recursive: true, errorOnExist: true, force: false })
    await addProbe(copy, engine)
    const version = JSON.parse(
      await readFile(join(original, 'resources', 'app', 'package.json'), 'utf8'),
    ).version
    const sha256 = {
      executable: await digest(clientExe(original)),
      gateway: await digest(join(original, 'resources', 'app', 'gateway', 'index.mjs')),
      frontendManifest: await digest(join(original, 'resources', 'app', 'dist', 'index.html')),
      zip: zipBytes ? await digest(original + '.zip') : null,
    }
    data.results[engine] = { version, folderBytes, zipBytes, sha256, samples: [] }
  }
  const homes = {}
  for (let i = 0; i < runs; i++) {
    // Rotate first position for three-way comparisons and alternate it for two.
    const order = engines.slice(i % engines.length).concat(engines.slice(0, i % engines.length))
    for (const engine of order) {
      const row = data.results[engine]
      const slot = engine + '-home-' + (i < fresh ? i : (i - fresh) % fresh),
        kind = i < fresh ? 'fresh' : 'warm'
      for (let attempt = 0; ; attempt++) {
        if (kind === 'fresh') homes[slot] = join(scratch, slot + '-' + attempt)
        try {
          const sample = await runOne(engine, join(scratch, engine), homes[slot], kind)
          row.samples.push({ ...sample, attempt, round: i + 1 })
          row.summary = summary(row.samples)
          await writeFile(out, JSON.stringify(data, null, 2) + '\n')
          break
        } catch (e) {
          if (e.code !== 'START_TIMEOUT') throw e
          data.failures.push({ engine, kind, round: i + 1, attempt, timeoutMs: 18000, blocked: e.blocked })
          await writeFile(out, JSON.stringify(data, null, 2) + '\n')
          console.warn('Timeout', engine, kind, JSON.stringify(e.blocked))
          if (attempt >= retries) throw e
        }
      }
    }
    await writeFile(join(artifacts, output + '.md'), report(data))
  }
  for (const [name, row] of Object.entries(data.results)) console.log(name, JSON.stringify(row.summary))
  console.log(out)
} finally {
  assert.equal(dirname(await realpath(scratch)), await realpath(artifacts))
  await rm(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 })
}

function clientExe(dir) {
  return join(dir, existsSync(join(dir, 'Kude.exe')) ? 'Kude.exe' : 'AgentWorkspace.exe')
}
