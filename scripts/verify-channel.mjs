import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, createReadStream, mkdtempSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { certificates } from './test-certificates.mjs'
import { folder, validate, editions } from './release-channel.mjs'

validate()
for (const { file: installer, feed } of editions) {
  const manifest = JSON.parse(readFileSync(join(folder, feed), 'utf8'))
  const scratch = mkdtempSync(join(tmpdir(), 'kude-test-feed-'))
  let server
  try {
    const file = join(folder, installer)
    const requests = []
    server = createServer(certificates(scratch), (req, res) => {
      requests.push(req.url)
      if (req.url === '/' + feed) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify(manifest))
      }
      if (req.url !== '/' + installer) return res.writeHead(404).end()
      res.writeHead(200, { 'Content-Length': statSync(file).size, 'Content-Type': 'application/octet-stream' })
      createReadStream(file).pipe(res)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = 'https://127.0.0.1:' + server.address().port
    // Replace only the download origin in memory. Keep the release installer and its signature intact.
    manifest.platforms['windows-x86_64'].url = base + '/' + installer
    const args = [
      '+1.90.0-x86_64-pc-windows-msvc',
      'test',
      '--release',
      '--locked',
      '--manifest-path',
      'src-tauri/Cargo.toml',
      '--features',
      'online-updates',
      '--',
      '--ignored',
      '--exact',
      'channel::signed_release_over_https',
    ]
    const result = await promisify(execFile)('cargo', args, {
      windowsHide: true,
      timeout: 1200000,
      maxBuffer: 4194304,
      env: { ...process.env, KUDE_TEST_FEED: base + '/' + feed, KUDE_TEST_CA: join(scratch, 'ca.pem') },
    })
    assert.match(result.stdout, /1 passed; 0 failed/)
    assert.deepEqual(requests, ['/' + feed, '/' + installer])
    console.log(
      'Tauri HTTPS OK · manifest, download, double verification, NSIS executable, rejected modified version and package',
    )
  } finally {
    server?.close()
    server?.closeAllConnections()
    rmSync(scratch, { recursive: true, force: true })
  }
}
