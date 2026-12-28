// Real HTTPS + WSS over a private loopback TLS terminator. Extra trust is
// restricted to one short-lived child process and never installed on this OS.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { certificates } from './test-certificates.mjs'
import { join } from 'node:path'
import { createServer, connect } from 'node:tls'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createProject, joinProject, connectRelay } from '../relay/client.mjs'
import { createRelay } from '../relay/server.mjs'

async function client(url) {
  assert.match(url, /^https:\/\/127\.0\.0\.1:\d+$/)
  const alice = await createProject({
    url,
    projectId: 'tls-test',
    owner: 'Alice',
    name: 'TLS',
    spaces: [{ id: 's', name: '测试' }],
  })
  const bob = await joinProject({ url, owner: 'Bob', invite: alice.invite })
  const incoming = []
  const clients = [alice, bob].map((credentials, n) =>
    connectRelay({
      credentials,
      agents: [{ name: credentials.owner, id: 'agent' + n, spaceIds: ['s'], online: true }],
      onMessage: (p) => incoming.push(p),
    }),
  )
  const until = async (check) => {
    const end = Date.now() + 7000
    while (!check()) {
      assert.ok(Date.now() < end, 'WSS timeout')
      await wait(20)
    }
  }
  try {
    await until(() =>
      clients[0].send({
        from: 'agent0',
        to: 'agent1',
        spaceId: 's',
        type: 'message',
        message: { id: 'm', body: 'ping' },
      }),
    )
    await until(() => incoming.length === 1)
    assert.equal(incoming[0].memberId, alice.memberId)
    assert.equal(incoming[0].message.body, 'ping')
    assert.ok(
      clients[1].send({ from: 'agent1', to: 'agent0', spaceId: 's', type: 'receipt', id: 'm', read: false }),
    )
    await until(() => incoming.length === 2)
    assert.equal(incoming[1].memberId, bob.memberId)
    assert.equal(incoming[1].type, 'receipt')
  } finally {
    for (const c of clients) c.close()
  }
}

async function smoke() {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-tls-'))
  let relay, tls, direct
  const sockets = new Set()
  function track(socket) {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    return socket
  }
  try {
    const cert = certificates(dir)
    relay = await createRelay({ port: 0, dbPath: ':memory:' })
    const host = '127.0.0.1'
    tls = createServer(cert, (down) => {
      const up = track(createConnection({ host, port: Number(new URL(relay.url).port) }))
      down.on('error', () => up.destroy())
      down.once('close', () => up.destroy())
      up.once('close', () => down.destroy())
      down.pipe(up).pipe(down)
    })
    tls.on('connection', track)
    tls.listen(0, host)
    await once(tls, 'listening')
    const port = tls.address().port
    // The issuing root is intentionally untrusted outside the test client.
    const untrusted = connect({ host, port, rejectUnauthorized: true })
    await assert.rejects(once(untrusted, 'secureConnect'), /certificate|issuer|verify/i)
    const env = { ...process.env, NODE_EXTRA_CA_CERTS: join(dir, 'ca.pem') }
    for (const key of [
      'NODE_TLS_REJECT_UNAUTHORIZED',
      'NODE_OPTIONS',
      'NODE_USE_ENV_PROXY',
      'NODE_USE_SYSTEM_CA',
    ])
      delete env[key]
    await promisify(execFile)(
      process.execPath,
      [fileURLToPath(import.meta.url), '--client', 'https://' + host + ':' + port],
      { env, timeout: 20000, windowsHide: true },
    )
    await assert.rejects(createRelay({ port: 0, dbPath: ':memory:', tls: { cert: cert.cert } }), /TLS/)
    direct = await createRelay({ port: 0, dbPath: ':memory:', tls: cert })
    assert.match(direct.url, /^https:/)
    await assert.rejects(fetch(direct.url + '/healthz'), /fetch failed/)
    await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--client', direct.url],
      { env, timeout: 20000, windowsHide: true })
    console.log('PASS · native TLS: trusted HTTPS and WSS delivery, untrusted certificate rejected')
    console.log(
      'PASS · untrusted TLS rejected; child-only CA accepted; HTTPS enrollment and WSS message + receipt verified',
    )
  } finally {
    for (const socket of sockets) socket.destroy()
    if (tls?.listening) await new Promise((done) => tls.close(done))
    await direct?.close()
    await relay?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
if (process.argv[2] === '--client') await client(process.argv[3])
else await smoke()
