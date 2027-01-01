import { execFile } from 'node:child_process'
import { randomBytes, X509Certificate } from 'node:crypto'
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { openGateway } from '../gateway/index.mjs'
import { createRelay } from '../relay/server.mjs'
import { lifetime, projectName, trialConsole, TrialError, validatePair } from './lan-guest.mjs'
import { openLanLink } from './lan-link.mjs'

// Windows %TEMP% and a portable app can be reached through 8.3 names.
// Normalize both roots before comparing files, keeping the per-entry check
// against unexpected links under the app directory.
const root = await realpath(resolve(import.meta.dirname, '..'))
const runtime = await realpath(dirname(process.execPath))
const packaged = runtime.toLowerCase() === resolve(root, '../runtime').toLowerCase()
const usage = 'node scripts/lan-trial.mjs --host 本机私有IPv4 --peer 笔记本私有IPv4 [--port 4861]'
const loopback = '127.0.0.1'

export function trialOptions(args, interfaces) {
  const values = new Map()
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]
    if (!['--host', '--peer', '--port'].includes(key) || values.has(key) || !args[i + 1])
      throw new TrialError(usage)
    values.set(key, args[i + 1])
  }
  const host = values.get('--host')
  const peer = values.get('--peer')
  const port = values.get('--port') ?? '4861'
  if (!host || !peer) throw new TrialError(usage)
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new TrialError('端口须为 1–65535。')
  validatePair(host, peer, interfaces)
  return { host, peer, port: Number(port) }
}

export async function interactiveOptions(ask, interfaces = networkInterfaces()) {
  const peer = (await ask('请输入笔记本的私有 IPv4 地址，直接回车取消。\n> ')).trim()
  if (!peer) return null
  const matches = new Set()
  for (const nic of Object.values(interfaces).flat()) {
    try {
      validatePair(nic?.address, peer, { adapter: [nic] })
      matches.add(nic.address)
    } catch (error) {
      if (!(error instanceof TrialError)) throw error
    }
  }
  if (!matches.size) throw new TrialError('未找到与笔记本同网段的本机地址，请核对私有 IPv4 和子网掩码。')
  let [host] = matches
  if (matches.size > 1) {
    host = (
      await ask('有多块匹配网卡，请输入本机 IPv4，候选地址为 ' + [...matches].join('、') + '\n> ')
    ).trim()
    if (!host) return null
    if (!matches.has(host)) throw new TrialError('请选择上面列出的本机 IPv4 地址。')
  }
  return trialOptions(['--host', host, '--peer', peer], interfaces)
}

// Never archive a directory tree. Only browser assets referenced by the
// Vite entry page and the explicit runtime files below can enter the ZIP.
const modules = (dir, names) => names.split(' ').map((name) => dir + '/' + name + '.mjs')
const files = [
  'scripts/lan-guest.mjs',
  'gateway/schema.sql',
  'gateway/message-rows.sql',
  'gateway/operator.sql',
  'gateway/pending.sql',
  'gateway/receipts.sql',
  'sdk/index.mjs',
  'sdk/host.mjs',
  'sdk/client.mjs',
  'sdk/process.mjs',
  'sdk/template/driver.mjs',
  'plugins/catalog.mjs',
  'plugins/kude/codex/plugin.json',
  'plugins/kude/codex/desktop.json',
  'plugins/kude/codex/driver.mjs',
  'plugins/kude/claude/plugin.json',
  'plugins/kude/claude/desktop.json',
  'plugins/kude/claude/driver.mjs',
  'plugins/kude/deepseek-harness/plugin.json',
  'plugins/kude/deepseek-harness/desktop.json',
  ...modules(
    'gateway',
    'attachment binding bridge changes citation claude-live codex-live db demo discovery driver-sdk index native notice-bridge notices overview pairing plugin-runtime plugin-worker plugins project routing standalone-operations session tools',
  ),
  ...modules('knowledge', 'changes git index query'),
  ...modules('relay', 'client resources box library'),
  ...['LICENSE', 'package.json', 'nacl-fast.js'].map((file) => 'node_modules/tweetnacl/' + file),
  ...['LICENSE', 'package.json', 'wrapper.mjs', 'index.js'].map((file) => 'node_modules/ws/' + file),
  ...'buffer-util constants event-target extension limiter permessage-deflate receiver sender stream subprotocol validation websocket websocket-server'
    .split(' ')
    .map((name) => 'node_modules/ws/lib/' + name + '.js'),
]

const command = [
  '@echo off',
  'setlocal DisableDelayedExpansion',
  'set "NODE_OPTIONS="',
  'set "NODE_USE_ENV_PROXY="',
  'pushd "%~dp0" || exit /b 1',
  'set "NODE_EXTRA_CA_CERTS=trial-ca.pem"',
  '"%~dp0node.exe" "%~dp0scripts\\lan-guest.mjs"',
  'if errorlevel 1 pause',
  'popd',
  'endlocal',
  '',
].join('\r\n')

async function makeZip(dir, ticket, ca) {
  const stage = join(dir, 'laptop')
  const zip = join(dir, 'Kude-laptop.zip')
  const entries = []
  await mkdir(stage)
  async function include(file, source = join(root, file)) {
    if (
      !(await lstat(source)).isFile() ||
      (source === join(root, file) && (await realpath(source)).toLowerCase() !== source.toLowerCase())
    )
      throw new TrialError('试用包只接受普通文件，请检查是否有链接目录。')
    const target = join(stage, file)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(source, target)
    entries.push(file)
  }
  async function generate(file, content) {
    await writeFile(join(stage, file), content, { mode: 0o600 })
    entries.push(file)
  }
  try {
    await include('dist/index.html')
    const html = await readFile(join(stage, 'dist/index.html'), 'utf8')
    const assets = Array.from(html.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g), (m) => m[1])
    const allowed = /^assets\/(?:(?:index|runtime|rolldown-runtime)-[\w-]+\.js|index-[\w-]+\.css)$/
    if (
      assets.some((file) => !allowed.test(file)) ||
      !assets.some((f) => /^assets\/index-.*\.js$/.test(f)) ||
      !assets.some((f) => f.endsWith('.css')) ||
      assets.length > 4 ||
      new Set(assets).size !== assets.length
    )
      throw new TrialError('未找到预期的前端文件，请在源码目录执行 npm run build。')
    for (const asset of assets) await include('dist/' + asset)
    for (const file of files) await include(file)
    await include('node.exe', process.execPath)
    await include('NODE-LICENSE.txt', join(runtime, packaged ? 'NODE-LICENSE.txt' : 'LICENSE'))
    if (packaged) await include('UI-LICENSES.txt', resolve(root, '../../UI-LICENSES.txt'))
    else
      for (const dep of ['react', 'react-dom', 'scheduler', 'lucide-react'])
        await include('node_modules/' + dep + '/LICENSE')
    // The standalone MCP bridge reads this version during initialization.
    const { name, version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    await generate('package.json', JSON.stringify({ name, version, type: 'module' }))
    await generate('Start-Kude.cmd', command)
    await generate('trial-ca.pem', ca)
    await generate('invitation.json', JSON.stringify(ticket))
    await promisify(execFile)(
      join(process.env.SystemRoot, 'System32', 'tar.exe'),
      ['-a', '-cf', '../Kude-laptop.zip', ...entries],
      { cwd: stage, windowsHide: true, timeout: 120000 },
    )
    return zip
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 })
  }
}

export async function openTrial({ host, peer, port = 4861, expiresAt = Date.now() + lifetime }) {
  // The CLI always requires two private LAN addresses. Tests exercise the
  // same packaging and transport code on an ephemeral loopback port only.
  const localTest = host === loopback && peer === loopback
  if (!localTest) validatePair(host, peer)
  if (!Number.isInteger(port) || port < (localTest ? 0 : 1) || port > 65535)
    throw new TrialError('端口须为 1–65535。')
  const dir = await mkdtemp(join(tmpdir(), 'workspace-trial-'))
  let gateway, relay, link, closing
  async function cleanup() {
    try {
      await Promise.all([link?.close(), gateway?.close()])
    } finally {
      try {
        await relay?.close()
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 3 })
      }
    }
  }
  const close = () => (closing ??= cleanup())
  try {
    const adminKey = randomBytes(32).toString('base64url')
    relay = await createRelay({ host: loopback, port: 0, dbPath: ':memory:', adminKey })
    gateway = await openGateway({ dir: join(dir, 'host'), demo: false })
    const { id: projectId } = await gateway.action('createProject', { name: projectName, owner: '主机' })
    const { invite } = await gateway.action('hostProject', { projectId, url: relay.url, adminKey })
    link = await openLanLink({ host, peer, port, upstream: relay.url })
    const zip = await makeZip(
      dir,
      {
        host,
        peer,
        port: Number(new URL(link.url).port),
        projectId,
        invite,
        expiresAt,
        fingerprint: new X509Certificate(link.ca).fingerprint256,
      },
      link.ca,
    )
    return { gateway, zip, url: link.url, close }
  } catch (error) {
    await close()
    throw error
  }
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64')
    throw new TrialError('请用 Windows x64 的 Node.js 24 或更新版本运行。')
  const args = process.argv.slice(2)
  const interactive = args.length === 1 && args[0] === '--interactive'
  let options
  if (interactive) {
    console.log('Kude 双机试用 · 主机需要 Git for Windows 提供 OpenSSL。仅在可信局域网使用。')
    const ui = createInterface({ input: process.stdin, output: process.stdout })
    try {
      options = await interactiveOptions((prompt) => ui.question(prompt))
      if (!options) return
    } finally {
      ui.close()
    }
  } else options = trialOptions(args)
  const expiresAt = Date.now() + lifetime
  await trialConsole({
    expiresAt,
    confirm:
      interactive &&
      [
        '仅允许笔记本 ' + options.peer + ' 连接本机 https://' + options.host + ':' + options.port,
        '不会修改网络、防火墙或系统证书。请确认网络与两台设备的地址，输入 Y 回车启动，其他输入取消。',
      ].join('\n'),
    start: async () => {
      console.log('正在生成单次试用包。请保持本窗口开启。')
      const session = await openTrial({ ...options, expiresAt })
      console.log('仅允许笔记本 ' + options.peer + ' 连接 ' + session.url)
      console.log('仅私发以下 ZIP。主机退出后立即失效，请勿分享整个临时目录。')
      console.log(session.zip)
      console.log('笔记本解压后双击 Start-Kude.cmd，核对项目和地址，输入 Y 回车。')
      return session
    },
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(
      error instanceof TrialError
        ? error.message
        : error.code === 'EADDRINUSE'
          ? '该端口已占用，请用 --port 指定其他端口。'
          : '试用失败。请检查网卡和端口、Git for Windows、Node 许可和系统 tar.exe，并先执行 npm run build。',
    )
    process.exitCode = 1
  })
}
