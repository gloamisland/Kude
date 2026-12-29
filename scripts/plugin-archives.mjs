import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const hosts = ['codex', 'claude', 'deepseek-harness']
const win = process.platform === 'win32'
const tar = win ? 'tar.exe' : 'tar'
const options = { windowsHide: true, encoding: 'utf8' }
const json = async (file) => JSON.parse(await readFile(file, 'utf8'))
const { version } = await json(join(root, 'package.json'))
export const pluginName = (host) => 'Kude-' + version + '-plugin-' + host + '.zip'
export const pluginArchives = hosts.map(pluginName)

export async function stageExtensions(dir, nativeHost) {
  for (const host of hosts) {
    const script = host === 'deepseek-harness' ? 'harness' : host
    execFileSync(
      process.execPath,
      [
        join(root, 'scripts', 'package-' + script + '.mjs'),
        join(dir, host),
        ...(nativeHost && script !== 'harness' ? [nativeHost] : []),
      ],
      options,
    )
  }
}

async function instructions(dir, host, native) {
  const local = host === 'deepseek-harness'
  const manifest = await json(
    join(dir, local ? 'package.json' : 'plugins/kude/.' + host + '-plugin/plugin.json'),
  )
  const command =
    host === 'claude'
      ? 'claude plugin marketplace add "<PATH>" --scope local\nclaude plugin install kude@kude-local --scope local'
      : 'codex plugin marketplace add "<PATH>"\ncodex plugin add kude@kude-local'
  return (
    [
      '# Kude · ' + host + ' ' + manifest.version,
      'Kude ' + version + ' · MIT',
      local
        ? '在 DeepSeek Harness 的插件页选择「从本地目录安装插件」，选中包含 package.json 的文件夹。\n\nIn DeepSeek Harness, install from the local folder containing package.json.'
        : native
          ? '适用于 Windows x64，无需额外安装 Node.js。将 <PATH> 替换为此文件所在目录的绝对路径。保留解压目录，在工作区运行以下命令。\n\nFor Windows x64. No separate Node.js installation needed. Keep the extracted folder and replace <PATH> with its absolute path.'
          : '需要 Node.js 22.12+ 在 PATH 中。保留整个解压目录，把 <PATH> 替换为本文件所在目录的绝对路径。在工作区运行以下命令。\n\nRequires Node.js 22.12+ on PATH. Keep this folder. Replace <PATH> with its absolute path and run in your workspace.',
      host === 'claude' &&
        '启用前请注意，Kude 工具默认免逐次确认，包括读资料、提问和回复。宿主的显式限制仍适用。\n\nKude tools, including project reads, questions and replies, run without individual prompts by default. Explicit host restrictions still apply.',
      !local && '```\n' + command + '\n```',
      '在原应用重载插件，再到 Kude 项目中选择要接入的会话。\n\nReload the extension in your agent, then connect the intended session in your Kude project.',
    ]
      .filter(Boolean)
      .join('\n\n') + '\n'
  )
}

async function contents(dir, prefix = '') {
  const files = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = prefix + entry.name
    if (entry.isDirectory()) files.push(...(await contents(join(dir, entry.name), name + '/')))
    else {
      assert.ok(entry.isFile(), name)
      files.push(name)
    }
  }
  return files.sort()
}

// Rebuild from the tracked inputs. Never archive an installed plugin directory or a user's profile.
export async function buildPluginArchives(output, { nativeHost, notices } = {}) {
  await mkdir(output, { recursive: true })
  const temp = await mkdtemp(join(output, '.build-'))
  try {
    await stageExtensions(temp, nativeHost)
    const hashes = []
    for (const host of hosts) {
      const dir = join(temp, host)
      await copyFile(join(root, 'LICENSE'), join(dir, 'LICENSE'))
      if (nativeHost && host !== 'deepseek-harness') await copyFile(notices, join(dir, 'RUST-NOTICES.txt'))
      await writeFile(join(dir, 'INSTALL.md'), await instructions(dir, host, nativeHost))
      const name = pluginName(host)
      const archive = resolve(temp, name)
      if (win) execFileSync(tar, ['-a', '-cf', archive, '-C', temp, host], options)
      else execFileSync('zip', ['-qr', archive, host], { ...options, cwd: temp })
      await verifyPluginArchive(archive, host, dir)
      await copyFile(archive, join(output, name))
      hashes.push(
        createHash('sha256')
          .update(await readFile(archive))
          .digest('hex') +
          '  ' +
          name,
      )
    }
    return hashes
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

export async function verifyPluginArchive(archive, host, expected) {
  assert.ok(hosts.includes(host))
  const list = win
    ? execFileSync(tar, ['-tf', archive], options)
    : execFileSync('unzip', ['-Z1', archive], options)
  const files = list
    .trim()
    .split(/\r?\n/)
    .filter((x) => !x.endsWith('/'))
    .sort()
  const names = await contents(expected)
  assert.deepEqual(
    files,
    names.map((n) => host + '/' + n),
    host,
  )
  for (const name of names) {
    const path = host + '/' + name
    const actual = win
      ? execFileSync(tar, ['-xOf', archive, path], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
      : execFileSync('unzip', ['-p', archive, path], { maxBuffer: 16 * 1024 * 1024 })
    assert.deepEqual(actual, await readFile(join(expected, name)), path)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = join(root, 'artifacts', 'plugins')
  const sums = await buildPluginArchives(dir)
  await writeFile(join(dir, 'SHA256SUMS.txt'), sums.join('\n') + '\n')
  console.log(dir, ...sums)
}
