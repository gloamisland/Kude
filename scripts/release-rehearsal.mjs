import { testInstaller } from '../test/installer.mjs'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { channel, folder, version, zip, editions } from './release-channel.mjs'
import { stageSource } from './source.mjs'

if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Use Windows x64')
mkdirSync('artifacts', { recursive: true })
const work = mkdtempSync(resolve('artifacts', 'release-dry-'))
const env = { ...process.env, CARGO_TARGET_DIR: resolve('artifacts/online-target') }
for (const key of Object.keys(env)) {
  if (/^(TAURI_SIGNING_|WORKSPACE_UPDATE_|GH_TOKEN|GITHUB_TOKEN|GITHUB_ENV|GITHUB_OUTPUT)/i.test(key))
    delete env[key]
}
const npm = (...args) =>
  execFileSync(process.execPath, [process.env.npm_execpath, 'run', ...args], {
    cwd: work,
    env,
    windowsHide: true,
    stdio: 'inherit',
  })
const run = (...args) =>
  execFileSync(process.execPath, args, { cwd: work, env, windowsHide: true, stdio: 'inherit' })
const cli = 'node_modules/@tauri-apps/cli/tauri.js'
console.log('Isolated rehearsal · ' + work)
await stageSource(work)
cpSync('node_modules', join(work, 'node_modules'), { recursive: true })
const temp = mkdtempSync(join(tmpdir(), 'kude-test-key-'))
try {
  const key = join(temp, 'ephemeral.key')
  const password = randomBytes(32).toString('hex')
  execFileSync(process.execPath, [cli, 'signer', 'generate', '--ci', '-w', key, '-p', password], {
    cwd: work,
    env,
    windowsHide: true,
    stdio: 'ignore',
  })
  const config = channel('example/kude-rehearsal', readFileSync(key + '.pub', 'utf8'))
  Object.assign(env, {
    GITHUB_REF: 'refs/tags/v' + version,
    GITHUB_REPOSITORY: 'example/kude-rehearsal',
    WORKSPACE_UPDATE_URL: config.feed,
    WORKSPACE_UPDATE_PUBKEY: config.publicKey,
  })
  npm('package:online')
  if (process.argv.includes('--installer-only')) npm('verify:release')
  else npm('verify:release', '--', '--try')
  run('scripts/release-channel.mjs', 'stage')
  run('scripts/release-channel.mjs', 'unsigned')
  for (const { file: zip } of editions)
    execFileSync(process.execPath, [cli, 'signer', 'sign', '--app-version', version, join(folder, zip)], {
      cwd: work,
      windowsHide: true,
      stdio: 'inherit',
      env: {
        ...env,
        TAURI_SIGNING_PRIVATE_KEY: readFileSync(key, 'utf8').trim(),
        TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password,
      },
    })
} finally {
  rmSync(temp, { recursive: true, force: true })
}
run('scripts/release-channel.mjs', 'seal')
npm('verify:channel')
// Exercise the exact installer assembly, with isolated folders and no real shortcuts.
const sandbox = mkdtempSync(join(tmpdir(), 'kude-install-test-'))
try {
  execFileSync('tar.exe', ['-xf', join(work, folder, zip), '-C', sandbox], { windowsHide: true })
  testInstaller(join(sandbox, zip.slice(0, -4)), sandbox)
} finally {
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 })
}
if (process.argv.includes('--installer-only')) process.exit(0)
run('scripts/desktop-check.mjs')
npm('smoke')
// Stock integrations must also work without a script-driver runtime.
delete env.KUDE_TEST_EXTENSIONS
run('scripts/smoke.mjs', join(work, 'release', zip.slice(0, -4), 'Kude.exe'), '--without-node')
npm('smoke:handoff')
console.log(
  'Rehearsal only · ephemeral key discarded · no GitHub publication or changes to the user installation',
)
