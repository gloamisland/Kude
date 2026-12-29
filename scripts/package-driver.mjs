// Build one independently versioned package or stage the three distribution seeds.
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdir, mkdtemp, readFile, copyFile, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { validateDriverManifest } from '../sdk/index.mjs'
import { stageExtensions } from './stage-extensions.mjs'
const root = fileURLToPath(new URL('../', import.meta.url))
const crates = join(root, 'plugins/kude')
const hosts = { codex: 'codex', claude: 'claude', deepseek: 'deepseek-harness' }
const cargo = (args, env = process.env) =>
  execFileSync('cargo', ['+1.90.0-x86_64-pc-windows-msvc', 'build', '--locked', '--release', ...args], {
    cwd: root,
    env,
    stdio: 'inherit',
    windowsHide: true,
  })
export async function buildDrivers(out, ids = Object.keys(hosts), assets) {
  if (!ids.length || ids.some((id) => !Object.hasOwn(hosts, id)))
    throw Error('请选择 codex、claude 或 deepseek')
  const target = resolve(root, process.env.CARGO_TARGET_DIR || 'plugins/kude/target')
  const bridge = join(target, 'release/kude-host.exe')
  const scratch = assets ? null : await mkdtemp(join(tmpdir(), 'kude-drivers-'))
  try {
    if (!assets) {
      if (ids.some((id) => id !== 'deepseek'))
        cargo(['--manifest-path', join(crates, 'Cargo.toml'), '-p', 'kude-host'])
      assets = scratch
      await stageExtensions(
        assets,
        bridge,
        ids.map((id) => hosts[id]),
      )
    }
    cargo(['--manifest-path', join(crates, 'Cargo.toml'), ...ids.flatMap((id) => ['-p', 'kude-' + id])], {
      ...process.env,
      KUDE_DRIVER_ASSETS: resolve(assets),
    })
    for (const id of ids) {
      const source = join(crates, hosts[id]),
        manifest = join(source, 'plugin.json')
      const m = validateDriverManifest(JSON.parse(await readFile(manifest, 'utf8')))
      const toml = await readFile(join(source, 'Cargo.toml'), 'utf8')
      if (m.id !== id || m.transport !== 'process' || !toml.includes('version = "' + m.version + '"'))
        throw Error('插件身份或版本不一致 ' + id)
      const exe = join(target, 'release', 'kude-' + id + '.exe')
      if ((await stat(exe)).size > 64 * 1024 * 1024) throw Error('驱动超过大小限制')
      const folder = join(out, id)
      await mkdir(folder, { recursive: true })
      await copyFile(exe, join(folder, 'driver.exe'))
      await copyFile(manifest, join(folder, 'plugin.json'))
      console.log(id, m.version, folder)
    }
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true })
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [id, dest] = process.argv.slice(2)
  await buildDrivers(resolve(dest || 'artifacts/driver-packages'), id === '--all' ? undefined : [id])
}
