import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  copyFileSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
} from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const framework = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319')
function compile(target, input, options) {
  const references = [
    'System.Web.Extensions.dll',
    'System.IO.Compression.dll',
    'System.Xaml.dll',
    'System.Windows.Forms.dll',
    'Microsoft.CSharp.dll',
    'WPF/WindowsBase.dll',
    'WPF/PresentationCore.dll',
    'WPF/PresentationFramework.dll',
  ]
  execFileSync(
    join(framework, 'csc.exe'),
    [
      '/nologo',
      '/platform:x64',
      '/optimize+',
      '/codepage:65001',
      '/out:' + resolve(target),
      ...references.map((f) => '/reference:' + join(framework, f)),
      ...options,
      resolve(input),
    ],
    { windowsHide: true, stdio: 'inherit' },
  )
}

export function buildInstaller(dir, version, standalone) {
  const temp = mkdtempSync(join(tmpdir(), 'kude-setup-build-'))
  try {
    const inventory = {}
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) continue
      const file = join(entry.parentPath, entry.name)
      const name = relative(dir, file)
      if (name === 'KudeSetup.exe' && !standalone) continue
      if (!entry.isFile() || name.includes('..\\')) throw Error('Invalid package entry: ' + name)
      inventory[name] = createHash('sha256').update(readFileSync(file)).digest('base64')
    }
    const manifest = join(temp, 'files.json')
    writeFileSync(manifest, JSON.stringify(inventory))
    const info = join(temp, 'version.cs')
    writeFileSync(info, '[assembly:System.Reflection.AssemblyVersion("' + version + '.0")]')
    compile(standalone?.target || join(dir, 'KudeSetup.exe'), 'scripts/Setup.cs', [
      '/target:winexe',
      ...(process.env.GITHUB_REF === 'refs/tags/preview-v' + version ? ['/define:KUDE_PREVIEW'] : []),
      ...(process.env.GITHUB_REF === 'refs/tags/v' + version ? ['/define:KUDE_STABLE'] : []),
      '/win32icon:' + resolve('src-tauri/icons/icon.ico'),
      '/resource:' + resolve('scripts/Setup.xaml') + ',setup.xaml',
      '/resource:' + resolve('src-tauri/icons/icon.png') + ',setup.png',
      '/resource:' + manifest + ',files.json',
      ...(standalone ? ['/resource:' + resolve(standalone.zip) + ',payload.zip'] : []),
      info,
    ])
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

export function testInstaller(dir, profile, preview, assembly = 'KudeSetup.exe') {
  const exe = resolve(dir, 'KudeSetupTests.exe')
  compile(exe, 'test/SetupTests.cs', ['/target:exe', '/reference:' + resolve(dir, assembly)])
  execFileSync(exe, [resolve(profile), ...(preview ? [resolve(preview)] : [])], {
    cwd: dir,
    stdio: 'inherit',
    windowsHide: true,
    timeout: 60000,
  })
}

export function testStandalone(file) {
  const root = mkdtempSync(join(tmpdir(), 'kude-standalone-'))
  try {
    const dir = join(root, 'download')
    mkdirSync(dir)
    copyFileSync(file, join(dir, basename(file)))
    testInstaller(dir, root, null, basename(file))
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}
