import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { get } from 'node:https'
import { createConnection } from 'node:net'
import test from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { openLanLink } from '../scripts/lan-link.mjs'

const host = '127.0.0.1'
const local = { host, peer: host }

test('LAN link refuses public, wildcard, mixed, ambiguous or non-local relay endpoints', async () => {
  const options = { ...local, upstream: 'http://127.0.0.1:8080' }
  for (const invalid of [
    { host: '0.0.0.0' },
    { host: '::' },
    { host: 'localhost' },
    { peer: '0.0.0.0' },
    { peer: '8.8.8.8' },
    { peer: '10.1.1.1' },
    { peer: '127.0.0.3' },
    { port: -1 },
    { port: 65536 },
    { port: '5000' },
    { upstream: 'http://127.0.0.1:8080@localhost' },
    { upstream: 'http://192.168.1.1:8080' },
    { upstream: 'http://127.0.0.1:65536' },
    { upstream: 'http://127.0.0.1:0' },
  ])
    await assert.rejects(openLanLink({ ...options, ...invalid }), /IPv4|端口/)
})

async function fixture(t, peer = host) {
  const relay = createServer((req, res) => res.end(req.url))
  const ws = new WebSocketServer({ server: relay })
  ws.on('connection', (client) => client.on('message', (msg) => client.send(msg)))
  relay.listen(0, host)
  await once(relay, 'listening')
  t.after(() => {
    for (const client of ws.clients) client.terminate()
    ws.close()
    relay.closeAllConnections()
    relay.close()
  })
  const link = await openLanLink({ host, peer, upstream: `http://${host}:${relay.address().port}` })
  t.after(() => link.close())
  return { relay, ...link }
}

test(
  'LAN link trusts only its short-lived root, proxies HTTPS and WSS, drains open connections',
  { timeout: 20000 },
  async (t) => {
    const { url, ca, close } = await fixture(t)
    assert.match(url, /^https:\/\/127\.0\.0\.1:\d+$/)
    assert.doesNotMatch(ca, /PRIVATE/)
    const root = new X509Certificate(ca)
    assert.equal(root.ca, true)
    assert.ok(root.validToDate - root.validFromDate <= 86400000)
    const opts = { agent: false, rejectUnauthorized: true }
    await assert.rejects(once(get(url, opts), 'response'), /issuer|certificate|verify/i)
    const [response] = await once(get(url + '/health?probe=1', { ...opts, ca }), 'response')
    const leaf = response.socket.getPeerX509Certificate()
    assert.equal(leaf.subjectAltName, 'IP Address:127.0.0.1')
    assert.equal(leaf.ca, false)
    assert.equal(leaf.verify(root.publicKey), true)
    let body = ''
    for await (const chunk of response) body += chunk
    assert.equal(body, '/health?probe=1')
    const client = new WebSocket(url.replace('https:', 'wss:'), { ca })
    await once(client, 'open')
    client.send('ping')
    const [msg] = await once(client, 'message')
    assert.equal(msg.toString(), 'ping')
    const raw = createConnection({ host, port: Number(new URL(url).port) })
    await once(raw, 'connect')
    const ended = Promise.all([once(client, 'close'), once(raw, 'close')])
    await Promise.all([close(), close(), ended])
    await assert.rejects(once(get(url, { ...opts, ca }), 'response'), /ECONNREFUSED/)
  },
)

test(
  'LAN link rejects an unlisted peer before TLS or an upstream connection',
  { timeout: 20000 },
  async (t) => {
    const { relay, url } = await fixture(t, '127.0.0.2')
    let connections = 0
    relay.on('connection', () => connections++)
    const socket = createConnection({ host, localAddress: host, port: Number(new URL(url).port) })
    socket.on('error', (err) => assert.equal(err.code, 'ECONNRESET'))
    await new Promise((done) => socket.once('close', done))
    assert.equal(socket.bytesRead, 0)
    assert.equal(connections, 0)
  },
)
