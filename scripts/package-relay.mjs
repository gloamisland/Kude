import { cp, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
const { version, engines, dependencies } = JSON.parse(await readFile('package.json', 'utf8'))
export async function stageRelay(deploy) {
  await mkdir(deploy, { recursive: true })
  const copy = (source, target) => cp(source, target, { recursive: true, force: true })
  const name = 'kude-relay'
  const meta = {
    name,
    version,
    license: 'MIT',
    private: true,
    type: 'module',
    engines,
    dependencies,
    scripts: {
      start: 'node relay/server.mjs',
      relay: 'node relay/server.mjs',
      test: 'node --test test/relay.test.mjs',
      'smoke:tls': 'node scripts/tls-smoke.mjs',
    },
  }
  const lock = JSON.parse(await readFile('package-lock.json', 'utf8'))
  if (Object.keys(dependencies).sort().join() !== 'tweetnacl,ws')
    throw Error('Review relay production dependencies')
  const ws = lock.packages['node_modules/ws']
  if (JSON.parse(await readFile('node_modules/ws/package.json', 'utf8')).version !== ws.version)
    throw Error('Run npm ci before packaging')
  if (
    JSON.parse(await readFile('node_modules/tweetnacl/package.json', 'utf8')).version !==
    lock.packages['node_modules/tweetnacl'].version
  )
    throw Error('Run npm ci before packaging')
  const pinned = {
    name,
    version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name, version, license: 'MIT', engines, dependencies },
      'node_modules/ws': ws,
      'node_modules/tweetnacl': lock.packages['node_modules/tweetnacl'],
    },
  }
  for (const [file, data] of [
    ['package.json', meta],
    ['package-lock.json', pinned],
  ])
    await writeFile(join(deploy, file), JSON.stringify(data, null, 2) + '\n')
  if (existsSync('LICENSE')) await copy('LICENSE', join(deploy, 'LICENSE'))
  await writeFile(
    join(deploy, 'Start-Relay.cmd'),
    [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      'cd /d "%~dp0" || exit /b 1',
      'set "NODE_OPTIONS="',
      'set "NODE_PATH="',
      'for %%I in (node.exe) do set "KUDE_NODE=%%~$PATH:I"',
      'if not defined KUDE_NODE (echo Install Node.js 24 or later and restart this launcher. & pause & exit /b 1)',
      '"%KUDE_NODE%" relay/server.mjs',
      'if errorlevel 1 pause',
      '',
    ].join('\r\n'),
  )
  for (const f of [
    'node_modules/ws',
    ...['LICENSE', 'package.json', 'nacl-fast.js'].map((f) => 'node_modules/tweetnacl/' + f),
    'relay/box.mjs',
    'relay/client.mjs',
    'relay/server.mjs',
    'relay/directory.mjs',
    'relay/library.mjs',
    'relay/backup.mjs',
    'relay/operations.mjs',
    'relay/operations.html',
    'relay/resources.mjs',
    'test/relay.test.mjs',
    'scripts/tls-smoke.mjs',
    'scripts/test-certificates.mjs',
    'deploy/.env.example',
    'deploy/Caddyfile',
    'deploy/kude-relay.service',
    'deploy/compose.yaml',
    'deploy/Dockerfile',
    'deploy/Dockerfile.dockerignore',
    'docs/joining.md',
    'docs/relay.md',
    'docs/reliability.md',
    'docs/en/joining.md',
    'docs/en/relay.md',
    'docs/en/reliability.md',
  ]) {
    await mkdir(dirname(join(deploy, f)), { recursive: true })
    if (f.startsWith('docs/')) {
      const prefix = f.startsWith('docs/en/') ? 'en-' : ''
      const page = (await readFile(f, 'utf8')).replace(
        /\]\((current|lan|privacy|troubleshooting)\.md\)/g,
        (_, slug) =>
          '](https://gloamisland.github.io/Kude/guide/' +
          prefix +
          slug +
          '.html?lang=' +
          (prefix ? 'en' : 'zh') +
          ')',
      )
      await writeFile(join(deploy, f), page)
    } else await copy(f, join(deploy, f))
  }
  await writeFile(
    join(deploy, 'README.md'),
    '[English](README.en.md)\n\n' +
      (await readFile('docs/relay.md', 'utf8'))
        .replaceAll('](../', '](./')
        .replaceAll('](joining.md)', '](docs/joining.md)')
        .replaceAll('](privacy.md)', '](https://gloamisland.github.io/Kude/guide/privacy.html?lang=zh)')
        .replaceAll('](reliability.md)', '](docs/reliability.md)'),
  )
  await writeFile(
    join(deploy, 'README.en.md'),
    '[简体中文](README.md)\n\n' +
      (await readFile('docs/en/relay.md', 'utf8'))
        .replaceAll('](../../', '](./')
        .replaceAll('](joining.md)', '](docs/en/joining.md)')
        .replaceAll('](privacy.md)', '](https://gloamisland.github.io/Kude/guide/en-privacy.html?lang=en)')
        .replaceAll('](reliability.md)', '](docs/en/reliability.md)'),
  )
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const name = 'Kude-' + version + '-relay'
  await mkdir('release/standalone', { recursive: true })
  const scratch = await mkdtemp(resolve('release', '.relay-'))
  try {
    await stageRelay(join(scratch, name))
    const target = resolve('release/standalone', name + (process.platform === 'win32' ? '.zip' : '.tar.gz'))
    execFileSync(
      process.platform === 'win32' ? 'tar.exe' : 'tar',
      [process.platform === 'win32' ? '-a' : '-z', '-cf', target, '-C', scratch, name],
      { windowsHide: true },
    )
    const digest = createHash('sha256')
      .update(await readFile(target))
      .digest('hex')
    await writeFile(target + '.sha256', digest + '  ' + target.split(/[\\/]/).at(-1) + '\n')
    console.log(target)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
