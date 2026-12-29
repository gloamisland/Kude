import { validateDriverManifest, definePlugin } from '../sdk/index.mjs'

// Vite resolves this inventory at build time. Node development tools only
// enumerate the matching in-tree files and never execute a driver on import.
function inventory() {
  if (import.meta.env?.MODE) {
    return import.meta.glob('./kude/*/{plugin,desktop}.json', { eager: true, import: 'default' })
  }
  const fs = process.getBuiltinModule('node:fs')
  const files = {}
  for (const dir of fs.readdirSync(new URL(/* @vite-ignore */ './kude/', import.meta.url), {
    withFileTypes: true,
  })) {
    if (!dir.isDirectory() || !/^[a-z][a-z0-9-]*$/.test(dir.name)) continue
    for (const file of ['plugin', 'desktop']) {
      const relative = './kude/' + dir.name + '/' + file + '.json'
      const path = new URL(relative, import.meta.url)
      if (fs.existsSync(path)) files[relative] = JSON.parse(fs.readFileSync(path, 'utf8'))
    }
  }
  return files
}

// Only packaged descriptors may declare trusted launcher capabilities.
// Local installations pass the same SDK validation without desktop overrides.
function packaged(manifest, policy = {}) {
  const driver = validateDriverManifest(manifest)
  // Source-mode JS connectors are retained for the web gateway and LAN kit.
  if (driver.transport === 'process') {
    if (policy.installer === 'harness-desktop') driver.transport = 'registered'
    else delete driver.transport
    delete driver.extension
  }
  if (!manifest.format) delete driver.format
  return definePlugin({
    host: 'Other',
    capabilities: ['discover', 'notify', 'mcp'],
    ...policy,
    ...driver,
    driver: driver.id,
    ...(driver.transport === 'registered' ? {} : { module: '../plugins/kude/' + driver.id + '/driver.mjs' }),
  })
}
const files = inventory()
export const packagedDrivers = Object.keys(files)
  .filter((key) => key.endsWith('/desktop.json'))
  .map((key) => {
    const manifest = files[key.replace(/desktop\.json$/, 'plugin.json')]
    return packaged(manifest, files[key])
  })
  .sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id))

// Only the packaged catalog supplies trusted installation copy and host icons.
// Project manifests cannot opt into desktop actions or override their prompts.
export const packagedByLabel = new Map(packagedDrivers.map((p) => [p.client || p.label, p]))
export const packagedById = new Map(packagedDrivers.map((p) => [p.id, p]))
