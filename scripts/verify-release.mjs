// Run from a trusted checkout. --try also verifies the packaged source using only npm's cache.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { testStandalone } from './build-installer.mjs'
import { sources } from './source.mjs'
import { tools, instructions } from '../gateway/tools.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/)
assert.deepEqual(
  JSON.parse(await readFile(join(root, 'gateway/mcp-tools.json'), 'utf8')),
  JSON.parse(JSON.stringify({ instructions, tools })),
  'MCP tool descriptions in the native and standalone gateways must match',
)
const base = 'Kude-' + version + '-'
const release = join(root, 'release')
const tar = process.platform === 'win32' ? 'tar.exe' : 'tar'
const required = {
  'win-x64': [
    'Kude.exe',
    ...['codex', 'claude', 'deepseek'].flatMap((id) =>
      ['plugin.json', 'driver.exe'].map((file) => 'resources/drivers/' + id + '/' + file),
    ),
    'LICENSE',
    'UI-LICENSES.txt',
    'RUST-NOTICES.txt',
    'resources/app/dist/index.html',
    'resources/extensions/codex/.agents/plugins/marketplace.json',
    'resources/extensions/codex/plugins/kude/.codex-plugin/plugin.json',
    'resources/extensions/codex/plugins/kude/.mcp.json',
    'resources/extensions/codex/plugins/kude/skills/dig/SKILL.md',
    'resources/extensions/codex/plugins/kude/skills/find/SKILL.md',
    'resources/extensions/codex/plugins/kude/skills/update/SKILL.md',
    'resources/extensions/codex/plugins/kude/skills/handoff/SKILL.md',
    'resources/extensions/claude/plugins/kude/skills/dig/SKILL.md',
    'resources/extensions/claude/plugins/kude/skills/find/SKILL.md',
    'resources/extensions/claude/plugins/kude/skills/update/SKILL.md',
    'resources/extensions/claude/plugins/kude/skills/handoff/SKILL.md',
    'resources/extensions/codex/plugins/kude/kude-host.exe',
    'resources/extensions/claude/plugins/kude/kude-host.exe',
    'resources/extensions/codex/plugins/kude/tools.json',
    'resources/extensions/claude/.claude-plugin/marketplace.json',
    'resources/extensions/claude/plugins/kude/.claude-plugin/plugin.json',
    'resources/extensions/claude/plugins/kude/.mcp.json',
    'resources/extensions/claude/plugins/kude/hooks/hooks.json',
    'resources/extensions/claude/plugins/kude/tools.json',
    'resources/extensions/codex/plugins/kude/assets/icon.png',
    'resources/extensions/codex/plugins/kude/README.md',
    'resources/extensions/claude/plugins/kude/.claude-plugin/icon.png',
    'resources/extensions/claude/plugins/kude/README.md',
    'resources/extensions/deepseek-harness/icon.svg',
    'resources/extensions/deepseek-harness/README.md',
    'resources/extensions/deepseek-harness/index.mjs',
    'resources/extensions/deepseek-harness/cordis.patch.yml',
    'resources/extensions/deepseek-harness/package.json',
    'resources/extensions/deepseek-harness/sdk/host.mjs',
    'resources/extensions/deepseek-harness/sdk/client.mjs',
    'README.en.md',
    'help/guide/en-current.html',
    'help/guide/current.html',
    'help/guide/how-it-works.html',
    'help/guide/tools.html',
    'skills/project-collaboration/SKILL.md',
    'help/guide/quickstart.html',
    'help/guide/lan.html',
    'help/guide/troubleshooting.html',
    'help/guide/live.html',
    'resources/app/package.json',
  ],
  relay: [
    'LICENSE',
    'Start-Relay.cmd',
    'deploy/kude-relay.service',
    'package.json',
    'package-lock.json',
    'relay/server.mjs',
    'relay/directory.mjs',
    'relay/backup.mjs',
    'relay/operations.mjs',
    'relay/operations.html',
    'node_modules/ws/index.js',
    'node_modules/tweetnacl/nacl-fast.js',
    'relay/box.mjs',
    'test/relay.test.mjs',
    'docs/en/relay.md',
    'README.en.md',
    'deploy/compose.yaml',
    'deploy/.env.example',
    'docs/relay.md',
    'docs/reliability.md',
    'README.md',
  ],
  source: [
    'LICENSE',
    'sdk/LICENSE',
    'README.en.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'scripts/prepare-repo.mjs',
    'website/assets/flow.png',
    'website/assets/flow-en.png',
    'website/assets/social.png',
    'website/assets/island.png',
    'website/assets/activity-steps.png',
    'skills/project-collaboration/SKILL.md',
    'package.json',
    'package-lock.json',
    'README.md',
    'gateway/bridge.mjs',
    'gateway/attachment.mjs',
    'gateway/citation.mjs',
    'ui/Citation.jsx',
    'ui/MessageDrafts.jsx',
    'ui/messageDrafts.css',
    'test/journey-ui.mjs',
    'gateway/discovery.mjs',
    'gateway/pairing.mjs',
    'gateway/session.mjs',
    'gateway/claude-live.mjs',
    'gateway/codex-live.mjs',
    'test/claude-live.test.mjs',
    'test/codex-live.test.mjs',
    'test/pairing.test.mjs',
    'docs/current.md',
    'docs/index.md',
    'docs/quickstart.md',
    'docs/troubleshooting.md',
    'CONTRIBUTING.md',
    'docs/lan.md',
    'test/answer-flow.test.mjs',
    'test/discovery.test.mjs',
    'test/thread-binding.test.mjs',
    'gateway/overview.mjs',
    'gateway/notices.mjs',
    'gateway/notice-bridge.mjs',
    'test/notices.test.mjs',
    'test/notice-window.test.mjs',
    'test/codex-queue.test.mjs',
    'test/live-ui.mjs',
    'docs/live.md',
    'ui/Overview.jsx',
    'ui/QuestionState.jsx',
    'relay/server.mjs',
    'knowledge/index.mjs',
    'knowledge/query.mjs',
    'ui/main.jsx',
    'src-tauri/Cargo.lock',
    'src-tauri/src/main.rs',
    'src-tauri/src/mcp.rs',
    'src-tauri/src/gateway.rs',
    'src-tauri/src/agent.rs',
    'src-tauri/src/session.rs',
    'src-tauri/src/session_live.rs',
    'src-tauri/src/host.rs',
    'src-tauri/src/extensions.rs',
    'src-tauri/src/store.rs',
    'src-tauri/src/messages.rs',
    'src-tauri/src/mcp_notice.rs',
    'src-tauri/src/update.rs',
    'src-tauri/tauri.conf.json',
    'docs/desktop.md',
    'sdk/host.mjs',
    'sdk/cli.mjs',
    'sdk/client.mjs',
    'sdk/index.d.ts',
    'sdk/host.d.ts',
    'sdk/template/driver.mjs',
    'scripts/try.mjs',
    'scripts/team-smoke.mjs',
    'scripts/lan-link.mjs',
    'scripts/lan-trial.mjs',
    'scripts/lan-guest.mjs',
    'test/lan-link.test.mjs',
    'test/lan-trial.test.mjs',
    'scripts/mcp-client.mjs',
    'test/relay-gateway.test.mjs',
  ],
  site: [
    'LICENSE',
    'LICENSE.txt',
    'en.html',
    'theme.js',
    'theme.css',
    'guide/en-index.html',
    'guide/search-en.js',
    'index.html',
    'config.js',
    'main.js',
    'site.css',
    'assets/flow.png',
    'assets/flow-en.png',
    'assets/mark.svg',
    'assets/workspace.png',
    'assets/overview.png',
    'assets/recent-answers.png',
    'assets/activity-steps.png',
    'guide/desktop.html',
    'guide/how-it-works.html',
    'guide/tools.html',
    'guide/troubleshooting.html',
    'guide/current.html',
    'guide/quickstart.html',
    'guide/lan.html',
    'guide/codex-live.html',
    'guide/claude-live.html',
    'assets/current-session.png',
    'assets/native-ready.png',
    'guide/driver-sdk.html',
    'assets/decision-recover.png',
    'assets/pair-confirm.png',
    'assets/owner-review.png',
    'assets/answer-once.png',
    'guide/live.html',
    'assets/one-reply.png',
    'assets/notice-window.png',
  ],
}
const installers = ['win-x64-setup.exe']
async function digest(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
function safeName(name, kind) {
  const parts = name.split('/')
  for (const part of parts) {
    assert.ok(
      part && !/[\\:*?"<>|\x00-\x1f]|[ .]$/.test(part) && !/^(con|aux|prn|nul|com\d|lpt\d)(\.|$)/i.test(part),
      'Unsafe path: ' + name,
    )
    const privateName =
      /^(\.git|\.svn|\.ssh|\.aws|\.config|\.npmrc|\.netrc|\.tandem(?:-relay)?|\.codex|\.claude|\.agents|\.env.*|bindings|pairings|grant\.json|endpoint\.json|mcp\.json|gateway\.lock|selected-project|id_rsa|id_ed25519|credentials(?:\.json)?|.*\.(?:db|sqlite3?)(?:-.*)?|.*\.(?:pem|key|pfx|p12|log|bak|tgz|zip))$/i
    assert.ok(
      name === 'deploy/.env.example' ||
        !privateName.test(part) ||
        (part === '.agents' &&
          kind.startsWith('win-x64') &&
          /^resources\/extensions\/codex\/\.agents(?:\/plugins(?:\/marketplace\.json)?)?$/.test(name)),
      'Private or unexpected file: ' + name,
    )
  }
  if (kind === 'source' || kind === 'site')
    assert.doesNotMatch(name, /^(node_modules|release|artifacts|dist)(\/|$)/i)
  if (kind.startsWith('win-x64') && name.startsWith('resources/app/'))
    assert.match(name, /^resources\/app\/(?:dist(?:\/.*)?|package\.json)$/)
  if (name.includes('node_modules/')) {
    if (
      kind === 'relay' &&
      /^node_modules\/tweetnacl(?:\/(?:LICENSE|nacl-fast\.js|package\.json))?$/.test(name)
    )
      return
    assert.match(name, /^(resources\/app\/)?node_modules\/ws(\/|$)/)
  }
}
function entries(archive, kind) {
  const list = (flag) =>
    execFileSync(tar, [flag, archive], { windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
      .trimEnd()
      .split(/\r?\n/)
  const paths = list('-tf'),
    metadata = list('-tvf')
  assert.equal(paths.length, metadata.length)
  const seen = new Set(),
    files = new Set()
  for (const [i, path] of paths.entries()) {
    const isDir = path.endsWith('/')
    assert.equal(metadata[i][0], isDir ? 'd' : '-', 'Non-regular entry: ' + path)
    const name = path.replace(/^\.\//, '').replace(/\/$/, '')
    if (!name && path === './') continue
    const prefix = kind === 'site' ? '' : base + kind + '/'
    if (isDir && name === base + kind && prefix) continue
    assert.ok(name.startsWith(prefix), 'Wrong archive root: ' + path)
    const rel = name.slice(prefix.length)
    safeName(rel, kind)
    if (kind.startsWith('win-x64'))
      assert.doesNotMatch(rel, /(^|\/)(node\.exe|system-node|tauri-service\.mjs|node_modules)(\/|$)/i)
    const key = rel.normalize('NFC').toLowerCase()
    assert.ok(!seen.has(key), 'Duplicate entry: ' + rel)
    seen.add(key)
    if (!isDir) files.add(rel)
  }
  for (const file of required[kind]) assert.ok(files.has(file), kind + ' missing ' + file)
  if (kind.startsWith('win-x64')) {
    for (const old of [
      'start-lan.cmd',
      'resources/app/relay/server.mjs',
      'resources/app/relay/directory.mjs',
      'resources/runtime/node.exe',
      'resources/runtime/node-license.txt',
      'resources/runtime/system-node',
      'resources/app/gateway/tauri-service.mjs',
      'electron.exe',
      'electron_wer.dll',
      'resources/app/desktop/main.mjs',
      'resources/app/desktop/titlebar.cjs',
      'resources/app.asar',
      'chrome_100_percent.pak',
    ])
      assert.ok(!seen.has(old), 'Legacy desktop component: ' + old)
  }
  return files
}
async function verifyDirectory(folder, files, unpacked, kind) {
  const found = []
  async function visit(dir) {
    for (const item of await readdir(join(folder, dir), { withFileTypes: true })) {
      const rel = dir ? dir + '/' + item.name : item.name
      safeName(rel, kind)
      if (item.isDirectory()) await visit(rel)
      else {
        assert.ok(item.isFile() && files.has(rel), 'Unexpected ' + kind + ' file: ' + rel)
        assert.equal(
          await digest(join(folder, rel)),
          await digest(join(unpacked, rel)),
          kind + ' file differs: ' + rel,
        )
        found.push(rel)
      }
    }
  }
  await visit('')
  assert.equal(found.length, files.size)
  if (kind.startsWith('win-x64')) {
    const drivers = join(folder, 'resources/drivers')
    const hashes = new Set()
    for (const id of ['claude', 'codex', 'deepseek']) {
      const pkg = join(drivers, id)
      assert.deepEqual((await readdir(pkg)).sort(), ['driver.exe', 'plugin.json'])
      const manifest = JSON.parse(await readFile(join(pkg, 'plugin.json'), 'utf8'))
      assert.equal(manifest.id, id)
      assert.equal(manifest.transport, 'process')
      hashes.add(await digest(join(pkg, 'driver.exe')))
    }
    assert.equal(hashes.size, 3, 'Each driver must be independently built')
    if (process.platform === 'win32' && process.argv.includes('--try')) {
      execFileSync(process.execPath, [join(root, 'scripts/test-driver-packages.mjs'), drivers], {
        windowsHide: true,
        stdio: 'inherit',
      })
    }
    const extensions = join(folder, 'resources/extensions')
    assert.deepEqual((await readdir(extensions)).sort(), ['claude', 'codex', 'deepseek-harness'])
    const codex = join(extensions, 'codex/plugins/kude')
    const manifest = JSON.parse(await readFile(join(codex, '.codex-plugin/plugin.json'), 'utf8'))
    assert.equal(manifest.interface.logo, './assets/icon.png')
    assert.equal(manifest.interface.composerIcon, './assets/icon.png')
    const claude = join(extensions, 'claude/plugins/kude')
    const inbox = async (dir) => JSON.parse(await readFile(join(dir, '.mcp.json'), 'utf8'))
    assert.equal((await inbox(codex)).mcpServers.inbox.command, './kude-host.exe')
    assert.equal((await inbox(claude)).inbox.command, '${CLAUDE_PLUGIN_ROOT}/kude-host.exe')
    const hash = await digest(join(codex, 'kude-host.exe'))
    assert.equal(hash, await digest(join(claude, 'kude-host.exe')))
    const harness = join(extensions, 'deepseek-harness')
    assert.equal(JSON.parse(await readFile(join(harness, 'package.json'), 'utf8')).icon, './icon.svg')
    for (const [dir, icon, artwork] of [
      [codex, './assets/icon.png', 'desktop/icon.png'],
      [join(extensions, 'claude/plugins/kude'), './.claude-plugin/icon.png', 'desktop/icon.png'],
      [harness, './icon.svg', 'website/assets/mark.svg'],
    ]) {
      assert.equal(await digest(join(dir, icon)), await digest(join(root, artwork)))
      assert.ok((await readFile(join(dir, 'README.md'), 'utf8')).includes('src="' + icon + '"'))
    }
  }
}
async function trySource(cwd, scratch) {
  const npm = process.env.npm_execpath || join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(path|pathext|comspec|systemroot|windir|processor_architecture|lang)$/i.test(k),
    ),
  )
  Object.assign(env, {
    HOME: scratch,
    USERPROFILE: scratch,
    TMP: scratch,
    TEMP: scratch,
    TMPDIR: scratch,
    npm_config_cache:
      process.env.npm_config_cache ||
      join(process.env.LOCALAPPDATA || process.env.HOME, process.platform === 'win32' ? 'npm-cache' : '.npm'),
    npm_config_userconfig: join(scratch, 'empty-user.npmrc'),
    npm_config_globalconfig: join(scratch, 'empty-global.npmrc'),
    npm_config_ignore_scripts: 'true',
    npm_config_offline: 'true',
    npm_config_logs_max: '0',
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost',
  })
  const run = (args) =>
    execFileSync(process.execPath, [npm, ...args], {
      windowsHide: true,
      cwd,
      env,
      stdio: 'inherit',
      timeout: 60000,
    })
  run(['ci', '--omit=dev', '--ignore-scripts', '--offline', '--no-audit', '--no-fund'])
  run(['run', 'try'])
}
async function verify(scratch) {
  const manifest = await readFile(join(release, base + 'SHA256SUMS.txt'), 'utf8')
  const sums = new Map()
  for (const line of manifest.trim().split(/\r?\n/)) {
    const match = /^([a-f\d]{64})\s+([\w.-]+\.(?:zip|exe))$/i.exec(line)
    assert.ok(match && !sums.has(match[2]), 'Invalid or duplicate checksum')
    sums.set(match[2], match[1].toLowerCase())
  }
  assert.equal(sums.size, Object.keys(required).length + installers.length)
  for (const name of installers.map((suffix) => base + suffix)) {
    assert.equal(await digest(join(release, name)), sums.get(name), name)
  }
  for (const kind of Object.keys(required)) {
    const name = base + kind + '.zip'
    assert.equal(await digest(join(release, name)), sums.get(name), 'Checksum mismatch: ' + name)
  }
  console.log('SHA-256 OK · ' + sums.size + ' files')
  for (const kind of Object.keys(required)) {
    const name = base + kind
    const path = join(release, name + '.zip')
    const files = entries(path, kind)
    for (const file of files) {
      assert.doesNotMatch(
        file,
        /^(?:maintainers\/|(?:docs|(?:help\/)?guide)\/(?:field-test|alignment|testing|publishing|contribute)\.(?:md|html)$)/,
      )
    }
    if (kind.startsWith('win-x64') || process.argv.includes('--try')) {
      const extracted = join(scratch, name)
      // Static site files are archived at the root. Give them their own destination.
      if (kind === 'site') await mkdir(extracted)
      execFileSync(tar, ['-xf', path, '-C', kind === 'site' ? extracted : scratch], { windowsHide: true })
      await verifyDirectory(join(release, name), files, extracted, kind)
      if (kind === 'source') {
        assert.deepEqual(files, new Set(sources), 'Source archive differs from the release allowlist')
        for (const rel of files) {
          assert.equal(
            await digest(join(extracted, rel)),
            await digest(join(root, rel)),
            'Source mismatch: ' + rel,
          )
        }
      }
    }
    console.log(name + ' OK · ' + files.size + ' files')
  }
  if (process.argv.includes('--try')) {
    if (process.platform === 'win32')
      for (const suffix of installers) testStandalone(join(release, base + suffix))
    const source = join(scratch, base + 'source')
    const relayDir = join(scratch, base + 'relay')
    execFileSync(process.execPath, ['--test', 'test/relay.test.mjs'], {
      cwd: relayDir,
      stdio: 'inherit',
      windowsHide: true,
      timeout: 90000,
    })
    execFileSync(process.execPath, ['scripts/tls-smoke.mjs'], {
      cwd: relayDir,
      stdio: 'inherit',
      windowsHide: true,
      timeout: 90000,
    })
    await trySource(source, scratch)
  }
}
const temp = await mkdtemp(join(tmpdir(), 'workspace-verify-'))
try {
  if (process.argv.includes('--try-source')) {
    const copy = join(temp, 'source')
    await mkdir(join(copy, 'scripts'), { recursive: true })
    for (const rel of [
      'package.json',
      'package-lock.json',
      'gateway',
      'sdk/index.mjs',
      'plugins',
      'sdk/template/driver.mjs',
      'knowledge',
      'relay',
      'scripts/mcp-client.mjs',
      'scripts/try.mjs',
    ])
      await cp(resolve(root, rel), join(copy, rel), { recursive: true })
    await trySource(copy, temp)
  } else await verify(temp)
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 })
}
