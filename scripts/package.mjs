import { buildDrivers } from './package-driver.mjs'
import { stageExtensions } from './stage-extensions.mjs'
import { existsSync } from 'node:fs'
import { cp, copyFile, readdir, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

// Metadata also needs locked dev dependencies that cargo build skips on a fresh runner.
// Let Cargo populate its cache while --locked prevents dependency drift.
async function rustNotices() {
  const packages = new Map()
  for (const manifest of ['src-tauri/Cargo.toml', 'plugins/kude/Cargo.toml']) {
    const metadata = JSON.parse(
      execFileSync(
        'cargo',
        [
          '+1.90.0-x86_64-pc-windows-msvc',
          'metadata',
          '--manifest-path',
          manifest,
          '--format-version',
          '1',
          '--locked',
          ...(manifest.startsWith('src-tauri/') && process.argv.includes('--online')
            ? ['--features', 'online-updates']
            : []),
          '--filter-platform',
          'x86_64-pc-windows-msvc',
        ],
        { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      ),
    )
    for (const pkg of metadata.packages) if (pkg.source) packages.set(pkg.id, pkg)
  }
  const notices = new Map()
  const lines = ['Windows desktop · Rust dependencies (including build tools)', '']
  for (const pkg of packages.values()) {
    const folder = dirname(pkg.manifest_path)
    const refs = []
    for (const entry of (await readdir(folder, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isFile() || !/^(licen[cs]es?|copying|notice)(?:[._-]|$)/i.test(entry.name)) continue
      const body = (await readFile(join(folder, entry.name), 'utf8')).trim()
      if (!body) continue
      if (!notices.has(body)) notices.set(body, notices.size + 1)
      refs.push('[' + notices.get(body) + ']')
    }
    lines.push(
      pkg.name + ' ' + pkg.version + ' · ' + (pkg.license || 'see license') + ' ' + refs.join(' '),
      'https://crates.io/crates/' + pkg.name + '/' + pkg.version,
    )
    if (!refs.length) lines.push(pkg.authors.join(', '))
  }
  for (const [body, id] of notices) lines.push('', '[' + id + ']', body)
  return lines.join('\n') + '\n'
}

import { stageRelay } from './package-relay.mjs'
import { buildInstaller } from './build-installer.mjs'
import { buildSite } from './site.mjs'
import { copyPublic, sources, stageSource, label, deliver } from './source.mjs'

if (process.platform !== 'win32' || process.arch !== 'x64')
  throw Error('此脚本用于 Windows x64。其他平台可从源码启动。')
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
if (process.argv.includes('--online')) {
  const url = new URL(process.env.WORKSPACE_UPDATE_URL)
  const publicKey = Buffer.from(process.env.WORKSPACE_UPDATE_PUBKEY || '', 'base64').toString()
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !/^untrusted comment: [^\n]+\nRW/.test(publicKey)
  )
    throw Error('在线更新包需要 HTTPS 发布地址和 Tauri 更新公钥。')
}
const name = 'Kude-' + version + '-win-x64'
const site = 'Kude-' + version + '-site'
const relay = 'Kude-' + version + '-relay'
await mkdir('release', { recursive: true })
const work = await mkdtemp(resolve('release', '.candidate-'))
const out = join(work, name)
const app = join(out, 'resources', 'app')
const deploy = join(work, relay)
const archiveOnly = process.argv.includes('--archive-only')
try {
  if (!archiveOnly) {
    await mkdir(app, { recursive: true })
    await mkdir(deploy, { recursive: true })
    const copy = (source, target) => cp(source, target, { recursive: true, force: true })
    await copyFile(
      join(process.env.CARGO_TARGET_DIR || 'src-tauri/target', 'release/kude.exe'),
      join(out, 'Kude.exe'),
    )
    await writeFile(
      join(app, 'package.json'),
      JSON.stringify({ name: 'kude', version, type: 'module', license: 'MIT' }) + '\n',
    )
    await copy('dist', join(app, 'dist'))
    await stageExtensions(
      join(out, 'resources', 'extensions'),
      resolve(process.env.CARGO_TARGET_DIR || 'src-tauri/target', 'release/kude-host.exe'),
    )
    await buildDrivers(join(out, 'resources', 'drivers'), undefined, join(out, 'resources', 'extensions'))
    await buildSite(join(work, site))
    await copy(join(work, site), join(out, 'help'))
    await copyPublic('skills/project-collaboration/SKILL.md', out)
    await writeFile(
      join(out, 'README.md'),
      '# Kude ' +
        version +
        '\n\n各自的 Agent，团队级协作\n\n[English](README.en.md) · [文档](help/guide/index.html)\n\n解压后运行 Kude.exe。电脑需要 WebView2，无需安装 Node.js。要选择安装目录并使用在线更新，请下载 Windows 安装包。\n',
    )
    await stageSource(join(work, label))
    let licenses = await readFile('plugins/kude/ICON-LICENSE.txt', 'utf8')
    for (const dependency of ['react', 'react-dom', 'lucide-react', 'scheduler']) {
      const path = ['LICENSE', 'LICENSE.md', 'LICENSE.txt']
        .map((f) => 'node_modules/' + dependency + '/' + f)
        .find(existsSync)
      if (!path) throw Error('缺少第三方许可 ' + dependency)
      licenses += '\n\n# ' + dependency + '\n\n' + (await readFile(path, 'utf8'))
    }
    await writeFile(
      join(out, 'README.en.md'),
      [
        '# Kude ' + version,
        '[简体中文](README.md) · [User guide](help/guide/en-index.html?lang=en)',
        'Your agents and theirs, working as a team.',
        'Verify the source of this Windows x64 build (no Authenticode signature) and extract the entire ZIP. Open Kude.exe for portable use. For automatic updates, download the Windows installer. The app uses WebView2. No Node.js installation is needed for Kude. Download [Kude Relay](help/guide/en-relay.html?lang=en) separately for self-hosting. Keep your old installation until [migration](help/guide/en-upgrade.html?lang=en) is complete.',
        'Create or join a project, select the conversations you want to connect and check their roles in a shared space. The desktop UI uses Chinese labels. The English guide includes the labels to look for.',
        '[First collaboration](help/guide/en-quickstart.html?lang=en) · [Invite a teammate](help/guide/en-joining.html?lang=en) · [MCP tools](help/guide/en-tools.html?lang=en) · [Troubleshooting](help/guide/en-troubleshooting.html?lang=en) · [LAN trial](help/guide/en-lan.html?lang=en)',
      ].join('\n\n') + '\n',
    )
    if (existsSync('LICENSE')) {
      for (const dir of [out, deploy, join(work, site)]) await copyPublic('LICENSE', dir)
    }
    await writeFile(join(out, 'UI-LICENSES.txt'), licenses)
    await writeFile(join(out, 'RUST-NOTICES.txt'), await rustNotices())
    await stageRelay(deploy)
    for (const folder of [name, relay, label, site]) await deliver(join(work, folder), folder)
  }
} finally {
  await rm(work, { force: true, recursive: true, maxRetries: 3 })
}
console.log(resolve('release', name, 'Kude.exe'))
if (!process.argv.includes('--folder')) {
  const hashes = []
  for (const folder of [name, relay, label, site]) {
    const dest = resolve('release', folder + '.zip')
    const base = folder === site ? [join('release', site), '.'] : ['release', folder]
    execFileSync('tar.exe', ['-a', '-cf', dest, '-C', ...base], { windowsHide: true })
    const sum = createHash('sha256')
    for await (const chunk of createReadStream(dest)) sum.update(chunk)
    hashes.push(sum.digest('hex') + '  ' + folder + '.zip')
  }
  {
    const installer = name + '-setup.exe'
    const target = resolve('release', installer)
    buildInstaller(resolve('release', name), version, { target })
    const sum = createHash('sha256')
    for await (const chunk of createReadStream(target)) sum.update(chunk)
    hashes.push(sum.digest('hex') + '  ' + installer)
  }
  const prior = existsSync('release/SHA256SUMS.txt')
    ? (await readFile('release/SHA256SUMS.txt', 'utf8'))
        .split(/\r?\n/)
        .filter(
          (line) =>
            line &&
            !line.includes('Kude-' + version + '-') &&
            /^\w{64}  [A-Za-z][A-Za-z0-9]*-[\w.-]+\.(zip|exe)$/.test(line),
        )
    : []
  await writeFile('release/SHA256SUMS.txt', [...hashes, ...prior].join('\n') + '\n')
  await writeFile('release/Kude-' + version + '-SHA256SUMS.txt', hashes.join('\n') + '\n')
  console.log(hashes.join('\n'))
}
