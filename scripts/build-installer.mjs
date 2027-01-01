import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

// The NSIS process is x86 even for a Windows x64 payload. Link the CRT
// statically so the visual layer never needs a runtime on users' machines.
function buildSurface(root, dir, testId) {
  const vswhere = join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio/Installer/vswhere.exe')
  const vs = execFileSync(
    vswhere,
    [
      '-latest',
      '-products',
      '*',
      '-requires',
      'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
      '-property',
      'installationPath',
    ],
    { windowsHide: true, encoding: 'utf8' },
  ).trim()
  if (!vs) throw Error('Install the Visual C++ x86/x64 build tools to build the NSIS surface.')
  copyFileSync('src-tauri/windows/surface.cpp', join(root, 'surface.cpp'))
  copyFileSync('src-tauri/windows/transaction.cpp', join(root, 'transaction.cpp'))
  // Embed the allowlist in the signed package, not in a writable install manifest.
  const files = ['Kude.exe']
  function collect(folder) {
    for (const entry of readdirSync(join(dir, folder), { withFileTypes: true })) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) collect(path)
      else {
        assert.ok(entry.isFile(), path)
        if (path !== 'Kude.exe') files.push(path)
      }
    }
  }
  collect('')
  files.push('uninstall.exe')
  writeFileSync(join(root, 'payload.inc'), files.map((file) => 'L' + JSON.stringify(file) + ',').join('\n'))
  const env = { ...process.env, KUDE_VC: join(vs, 'VC/Auxiliary/Build/vcvars32.bat') }
  execFileSync(
    'cmd.exe',
    [
      '/d',
      '/s',
      '/c',
      '"call "%KUDE_VC%" >nul && cl ' +
        (testId ? '/DKUDE_TEST_BUILD ' : '') +
        '/nologo /utf-8 /std:c++17 /O2 /EHsc /MT /LD surface.cpp transaction.cpp /link /OUT:surface.dll"',
    ],
    { cwd: root, env, windowsVerbatimArguments: true, windowsHide: true, stdio: 'inherit' },
  )
  return join(root, 'surface.dll')
}

export function buildInstaller(dir, version, { target, testId } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kude-bundle-'))
  try {
    mkdirSync(join(root, 'release'))
    copyFileSync(join(dir, 'Kude.exe'), join(root, 'release/kude.exe'))
    // Tauri enumerates all Cargo binaries. The template installs the host only inside its plugins.
    copyFileSync(
      join(dir, 'resources/extensions/codex/plugins/kude/kude-host.exe'),
      join(root, 'release/kude-host.exe'),
    )
    const resources = {}
    for (const name of readdirSync(dir)) {
      if (name === 'Kude.exe') continue
      assert.ok(
        [
          'help',
          'resources',
          'skills',
          'LICENSE',
          'README.en.md',
          'README.md',
          'RUST-NOTICES.txt',
          'UI-LICENSES.txt',
        ].includes(name),
        name,
      )
      resources[resolve(dir, name)] = name
    }
    const template = join(root, 'installer.nsi')
    let source = readFileSync('src-tauri/windows/installer.nsi', 'utf8')
    if (testId) {
      assert.match(testId, /^KudeTest-[a-f0-9-]{36}$/)
      source = '!define TEST_BUILD\n' + source.replace('!define APP "Kude"', '!define APP "' + testId + '"')
    }
    writeFileSync(template, source.replaceAll('@KUDE_SURFACE@', buildSurface(root, dir, testId)))
    const config = join(root, 'bundle.json')
    writeFileSync(
      config,
      JSON.stringify({
        version,
        bundle: {
          active: true,
          resources,
          windows: {
            nsis: {
              template,
              installerIcon: 'icons/icon.ico',
              installMode: 'currentUser',
              languages: ['SimpChinese'],
            },
          },
        },
      }),
    )
    execFileSync(
      process.execPath,
      [
        resolve('node_modules/@tauri-apps/cli/tauri.js'),
        'bundle',
        '--ci',
        '-b',
        'nsis',
        '--no-sign',
        '--no-binary-patching',
        '-c',
        config,
      ],
      { windowsHide: true, stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: root } },
    )
    const folder = join(root, 'release/bundle/nsis')
    const files = readdirSync(folder).filter((name) => name.endsWith('-setup.exe'))
    assert.equal(files.length, 1)
    copyFileSync(join(folder, files[0]), target)
    testStandalone(target)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  }
}

export function testStandalone(file) {
  const bytes = readFileSync(file)
  assert.equal(bytes.toString('ascii', 0, 2), 'MZ')
  assert.ok(bytes.includes(Buffer.from('NullsoftInst')), 'Missing NSIS payload')
}
