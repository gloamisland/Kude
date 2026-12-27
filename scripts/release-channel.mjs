import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const read = (file) => readFileSync(file, 'utf8').trim()
const json = (file) => JSON.parse(read(file))
export const version = json('package.json').version
export const preview = process.env.GITHUB_REF === 'refs/tags/preview-v' + version
export const tag = (preview ? 'preview-v' : 'v') + version
export const folder = 'artifacts/channel'
const base = 'Kude-' + version + '-'
const archives = [
  'win-x64.zip',
  'win-x64-lite.zip',
  'relay.zip',
  'source.zip',
  'site.zip',
  'win-x64-setup.exe',
  'win-x64-lite-setup.exe',
].map((x) => base + x)
export const zip = archives[0]
export const editions = [
  { file: zip, feed: 'latest.json' },
  { file: archives[1], feed: 'latest-lite.json' },
]
const sums = base + 'SHA256SUMS.txt'
const unsigned = [...archives, sums]
export const assets = preview ? unsigned : [...unsigned, ...editions.flatMap(({ file, feed }) => [file + '.sig', feed])]
export const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

export function channel(repo, key) {
  assert.match(repo, /^[\w-]+\/[\w-][\w.-]*$/)
  const root = 'https://github.com/' + repo + '/releases'
  const publicKey = key.trim()
  assert.match(publicKey, /^[a-zA-Z0-9+/]+=*$/)
  const decoded = Buffer.from(publicKey, 'base64').toString()
  assert.match(decoded, /^untrusted comment: [^\n]+\r?\nRW[A-Za-z0-9+/]{54}\s*$/)
  return {
    publicKey,
    keyId: createHash('sha256').update(decoded.trim().split('\n').at(-1)).digest('hex'),
    feed: root + '/latest/download/latest.json',
    url: root + '/download/' + tag + '/' + zip,
  }
}

export function settings() {
  const repo = process.env.GITHUB_REPOSITORY
  assert.match(repo, /^[\w-]+\/[\w-][\w.-]*$/)
  const config = preview
    ? { feed: 'https://github.com/' + repo + '/releases/latest/download/latest.json' }
    : channel(repo, process.env.WORKSPACE_UPDATE_PUBKEY)
  assert.equal(process.env.WORKSPACE_UPDATE_URL, config.feed, 'Unexpected feed')
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
  assert.ok(version !== '0.0.0' && version.split('.').every((v) => Number(v) <= 0xffffffff))
  assert.equal(json('src-tauri/tauri.conf.json').version, version)
  assert.equal(read('src-tauri/Cargo.toml').match(/^version = "([^"]+)"/m)?.[1], version)
  assert.equal(json('package-lock.json').version, version)
  return config
}

export function requirePublication() {
  assert.equal(process.env.GITHUB_EVENT_NAME, 'push')
  assert.equal(process.env.GITHUB_REF, 'refs/tags/' + tag)
  const event = json(process.env.GITHUB_EVENT_PATH)
  assert.equal(event.repository.full_name, process.env.GITHUB_REPOSITORY)
  assert.equal(event.repository.private, false, 'The desktop feed must be public')
  assert.ok(!event.deleted && !event.forced, 'Use a new release tag')
  assert.ok(lstatSync('LICENSE').isFile() && read('LICENSE'), 'Choose a project license before publishing')
  settings()
}

function checkFiles(dir, files) {
  assert.deepEqual(readdirSync(dir).sort(), [...files].sort(), 'Unexpected release payload')
  for (const name of files) {
    const stat = lstatSync(join(dir, name))
    assert.ok(stat.isFile() && stat.size, name)
  }
  const expected = archives.map((name) => digest(join(dir, name)) + '  ' + name)
  assert.deepEqual(read(join(dir, sums)).split(/\r?\n/), expected, 'Release checksums changed')
}

function stage() {
  const config = settings()
  const binary = readFileSync(join('release', zip.slice(0, -4), 'Kude.exe'))
  assert.ok(
    preview
      ? !binary.includes(config.feed)
      : binary.includes(config.feed) && binary.includes(config.publicKey),
    'No matching channel in Kude.exe',
  )
  mkdirSync('artifacts', { recursive: true })
  mkdirSync(folder)
  for (const name of unsigned) copyFileSync(join('release', name), join(folder, name))
  checkFiles(folder, unsigned)
}

export function manifest(config, signature, file = zip) {
  assert.ok(editions.some((e) => e.file === file))
  assert.match(signature, /^[a-zA-Z0-9+/]+=*$/)
  const comment = Buffer.from(signature, 'base64').toString().split(/\r?\n/)[2]
  assert.ok(
    comment?.startsWith('trusted comment: ') && comment.split('\t').includes('version:' + version),
    'Signature must bind the release version',
  )
  return {
    version,
    kude_key_id: config.keyId,
    platforms: { 'windows-x86_64': { url: new URL(file, config.url).href, signature } },
  }
}

export function validate(dir = folder, config = settings()) {
  checkFiles(dir, assets)
  if (preview) return
  const manifests = editions.map(({ file, feed }) => {
    const expected = manifest(config, read(join(dir, file + '.sig')), file)
    assert.deepEqual(json(join(dir, feed)), expected, 'Unexpected update metadata for ' + file)
    return expected
  })
  return manifests[0]
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  switch (process.argv[2]) {
    case 'preflight':
      requirePublication()
      break
    case 'stage':
      stage()
      break
    case 'unsigned':
      checkFiles(folder, unsigned)
      break
    case 'seal': {
      assert.ok(!preview, 'Manual previews never publish update feeds')
      for (const { file, feed } of editions) {
        const data = manifest(settings(), read(join(folder, file + '.sig')), file)
        writeFileSync(join(folder, feed), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
      }
      validate()
      break
    }
    default:
      throw Error('Unknown release operation')
  }
}
