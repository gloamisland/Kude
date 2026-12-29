// Generate a deployable tree, never write to an installed agent or push a Git ref.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { stageExtensions } from './stage-extensions.mjs'

const read = async (file) => JSON.parse(await readFile(file, 'utf8'))
export async function marketplace(output) {
  await mkdir(output, { recursive: true })
  const temp = await mkdtemp(join(output, 'marketplace-'))
  const input = join(temp, 'input')
  const dest = join(temp, 'catalog')
  await stageExtensions(input)
  await mkdir(join(dest, 'plugins'), { recursive: true })
  for (const host of ['codex', 'claude']) {
    const local = join(input, host)
    const prefix = host === 'codex' ? '.agents/plugins' : '.claude-plugin'
    const catalog = await read(join(local, prefix, 'marketplace.json'))
    const path = './plugins/' + host
    catalog.name = 'kude-local'
    if (host === 'codex') catalog.plugins[0].source.path = path
    else catalog.plugins[0].source = path
    await mkdir(join(dest, prefix), { recursive: true })
    await writeFile(join(dest, prefix, 'marketplace.json'), JSON.stringify(catalog, null, 2) + '\n')
    await rename(join(local, 'plugins/kude'), join(dest, path))
  }
  await rename(join(input, 'deepseek-harness'), join(dest, 'plugins/deepseek-harness'))
  await copyFile('LICENSE', join(dest, 'LICENSE'))
  await copyFile('LICENSE', join(dest, 'plugins/deepseek-harness/LICENSE'))
  await rm(input, { recursive: true, force: true })
  return dest
}

// Generate a static DSH index from committed bytes, never the working tree or a mutable branch.
export function harnessIndex(repo, url) {
  assert.match(url, /^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/)
  const git = (...args) =>
    execFileSync('git', ['-C', repo, ...args], { windowsHide: true, encoding: 'utf8' }).trim()
  const commit = git('rev-parse', '--verify', 'HEAD^{commit}')
  assert.match(commit, /^[a-f0-9]{40}$/)
  const path = 'plugins/deepseek-harness'
  const info = JSON.parse(git('show', commit + ':' + path + '/package.json'))
  assert.equal(info.name, 'kude-deepseek-harness')
  assert.equal(info.dsh.bundle.patch, './cordis.patch.yml')
  for (const name of ['index.mjs', 'sdk/host.mjs', 'sdk/client.mjs', 'cordis.patch.yml'])
    git('cat-file', '-e', commit + ':' + path + '/' + name)
  const publishTimestamp = Number(git('show', '-s', '--format=%ct', commit))
  return {
    format: 1,
    title: 'Kude',
    plugins: [
      {
        name: info.name,
        title: 'Kude',
        description: info.description,
        versions: [{ version: info.version, publishTimestamp, source: { type: 'git', url, commit, path } }],
      },
    ],
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , action, repo, url] = process.argv
  if (action === 'index') console.log(JSON.stringify(harnessIndex(repo, url), null, 2))
  else console.log(await marketplace(resolve('artifacts')))
}
