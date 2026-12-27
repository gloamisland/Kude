// Prepare a fresh local tree. Never use the working directory as a Git publishing root.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { label, sources, stageSource } from './source.mjs'

const base = resolve('artifacts', 'github')
await mkdir(base, { recursive: true })
const cwd = await mkdtemp(resolve(base, label + '-'))
await stageSource(cwd)
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
const git = (...args) =>
  execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    env,
    windowsHide: true,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
git('init', '-q', '-b', 'main', '--template=')
git('add', '--', '.')
git('diff', '--cached', '--check')
const names = git('ls-files', '-z').split('\0').filter(Boolean)
assert.deepEqual(names.sort(), [...sources].sort(), 'Staged paths must exactly match the release manifest')
assert.equal(git('remote').trim(), '')
for (const file of names) {
  const staged = await readFile(resolve(cwd, file))
  assert.ok(staged.equals(await readFile(file)), 'File changed during staging: ' + file)
}
console.log('Local candidate · ' + cwd)
console.log(names.length + ' files staged · no commit, no remote, no publication')
console.log(
  names.includes('LICENSE')
    ? 'Review license and third-party notices before publication.'
    : 'Preview only · no project license selected.',
)
