import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, isIPv4 } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer as createTlsServer } from 'node:tls'

const loopback = '127.0.0.1'

function privateAddress(ip) {
  return typeof ip === 'string' && isIPv4(ip) && /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip)
}

function openssl() {
  if (process.env.OPENSSL_BIN) return process.env.OPENSSL_BIN
  if (process.platform === 'win32') {
    const git = execFileSync('git', ['--exec-path'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    }).trim()
    const native = resolve(git, '../../bin/openssl.exe')
    if (existsSync(native)) return native
  }
  return 'openssl'
}

// No trust-store changes. Only the public root leaves this process.
function certificates(host) {
  const bin = openssl()
  const dir = mkdtempSync(join(tmpdir(), 'workspace-lan-'))
  try {
    const config = join(dir, 'lan.cnf')
    writeFileSync(
      config,
      `[req]
distinguished_name=subject
prompt=no
[subject]
CN=${host}
[root]
basicConstraints=critical,CA:true,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
[server]
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=IP:${host}
`,
    )
    const run = (...args) =>
      execFileSync(bin, args, {
        cwd: dir,
        env: { ...process.env, OPENSSL_CONF: config },
        stdio: 'pipe',
        timeout: 15000,
        windowsHide: true,
      })
    const req = [
      'req',
      '-new',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-sha256',
      '-config',
      config,
    ]
    run(
      ...req,
      '-x509',
      '-subj',
      '/CN=Kude LAN CA',
      '-days',
      '1',
      '-extensions',
      'root',
      '-keyout',
      'ca.key',
      '-out',
      'ca.pem',
    )
    run(...req, '-keyout', 'server.key', '-out', 'server.csr')
    run(
      'x509',
      '-req',
      '-in',
      'server.csr',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-days',
      '1',
      '-sha256',
      '-extfile',
      config,
      '-extensions',
      'server',
      '-out',
      'server.pem',
    )
    return {
      ca: readFileSync(join(dir, 'ca.pem'), 'utf8'),
      cert: readFileSync(join(dir, 'server.pem')),
      key: readFileSync(join(dir, 'server.key')),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

export async function openLanLink({ host, peer, port = 0, upstream }) {
  const localTest = host === loopback && (peer === loopback || peer === '127.0.0.2')
  if (!localTest && !(privateAddress(host) && privateAddress(peer))) {
    throw new Error('host 和 peer 必须是明确的内网 IPv4 地址')
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('无效的监听端口')
  const match = typeof upstream === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(upstream)
  if (!match || +match[1] > 65535) throw new Error('中继必须使用 http://127.0.0.1:端口')
  const upstreamPort = Number(match[1])
  const { key, cert, ca } = certificates(host)
  const sockets = new Set()
  let closing
  function track(socket) {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    return socket
  }
  const tls = createTlsServer({ key, cert, minVersion: 'TLSv1.2', handshakeTimeout: 5000 }, (down) => {
    if (closing) return down.destroy()
    const up = track(createConnection({ host: loopback, port: upstreamPort }))
    down.setTimeout(90000, () => down.destroy())
    up.setTimeout(5000, () => up.destroy())
    up.once('connect', () => up.setTimeout(0))
    down.on('error', () => down.destroy())
    down.once('close', () => up.destroy())
    up.once('close', () => down.destroy())
    down.pipe(up).pipe(down)
  })
  key.fill(0)
  tls.on('tlsClientError', (_, socket) => socket.destroy())
  // Reject other hosts before a TLS handshake, including connections with no bytes yet.
  const server = createServer((raw) => {
    if (closing || raw.remoteAddress !== peer) return raw.destroy()
    tls.emit('connection', track(raw))
  })
  server.maxConnections = 32
  server.listen({ host, port, backlog: 32, exclusive: true })
  await once(server, 'listening')
  return {
    url: `https://${host}:${server.address().port}`,
    ca,
    close() {
      return (closing ??= new Promise((done) => {
        server.close(() => done())
        for (const socket of sockets) socket.destroy()
      }))
    },
  }
}
