import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WebSocketServer, WebSocket } from 'ws'
import { fail, openDirectory } from './directory.mjs'

const MAX_FRAME = 128 * 1024
const KEY_HASH = (key) => createHash('sha256').update(key).digest()
const bearer = (req) => /^Bearer ([a-zA-Z0-9_-]+)$/.exec(req.headers.authorization ?? '')?.[1]
function write(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}
function safeError(e) {
  return e.status ? e.code : 'internal_error'
}
async function read(req) {
  fail(req.headers['content-type']?.split(';')[0] === 'application/json', 415)
  // Both lists can be 64 KiB each, plus a bounded request envelope.
  const limit = req.url === '/v1/refs/compare' ? MAX_FRAME + 1024 : MAX_FRAME
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    fail(bytes <= limit, 413, 'too_large')
    chunks.push(chunk)
  }
  let value
  try {
    value = JSON.parse(Buffer.concat(chunks))
  } catch {
    fail(false)
  }
  fail(value && typeof value === 'object' && !Array.isArray(value))
  return value
}
function send(ws, payload) {
  if (ws?.readyState !== WebSocket.OPEN) return false
  if (ws.bufferedAmount > 4 * 1024 * 1024) {
    ws.terminate()
    return false
  }
  ws.send(JSON.stringify(payload))
  return true
}

export async function createRelay({
  host = '127.0.0.1',
  port = 4860,
  dbPath = join(homedir(), '.tandem-relay', 'directory.sqlite'),
  adminKey = '',
  tls,
  behindProxy = false,
  heartbeatMs = 20_000,
} = {}) {
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) && !adminKey) {
    throw new Error('非回环监听请设置 RELAY_ADMIN_KEY 创建项目密钥')
  }
  if (tls !== undefined && (!tls?.cert || !tls?.key)) throw Error('TLS 证书和私钥必须同时配置')
  if (!tls && !behindProxy && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw Error('非回环地址需要 TLS。仅在受保护的反向代理后设置 RELAY_BEHIND_PROXY=1')
  }
  const options = { requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 16384 }
  const http = tls
    ? createSecureServer({ ...options, cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2', handshakeTimeout: 10000 })
    : createServer(options)
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  const directory = openDirectory(dbPath)
  const connections = new Map()
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false })
  let stopping = false
  const isOnline = (id) => connections.get(id)?.ready === true
  const members = (project) =>
    directory.members(project).map((m) => ({ ...m, gatewayOnline: isOnline(m.id) }))

  // Limit unauthenticated requests separately from the per-connection traffic budget.
  const requests = new Map()
  function checkRequest(req) {
    fail(!req.headers.origin, 403, 'native_only')
    const key = req.socket.remoteAddress
    const now = Date.now()
    let budget = requests.get(key)
    if (!budget || budget.reset <= now) {
      if (requests.size > 4096) requests.delete(requests.keys().next().value)
      requests.set(key, (budget = { reset: now + 60_000, left: 300 }))
    }
    fail(--budget.left >= 0, 429, 'rate_limit')
  }
  function broadcast(project) {
    if (stopping) return
    const records = directory.spaceRecords(project)
    const git = directory.git(project)
    const people = members(project)
    const owners = new Map(people.map((p) => [p.id, p]))
    const roster = directory.agents(project).map((a) => {
      const member = owners.get(a.memberId)
      return {
        ...a,
        owner: member.owner,
        gatewayOnline: member.gatewayOnline,
        paused: a.paused === true,
        online: !a.paused && member.gatewayOnline && connections.get(member.id).online.has(a.id),
      }
    })
    for (const member of people) {
      if (!member.gatewayOnline) continue
      const visible = directory.visibleSpaces(records, { id: member.id, admin: member.isAdmin })
      const visibleIds = new Set(visible.map((s) => s.id))
      const agents = []
      for (const a of roster) {
        if (a.memberId === member.id) continue
        const spaceIds = a.spaceIds.filter((id) => visibleIds.has(id))
        if (spaceIds.length) agents.push({ ...a, spaceIds })
      }
      send(connections.get(member.id).ws, {
        op: 'directory',
        projectId: project,
        memberId: member.id,
        spaces: visible,
        agents,
        members: people,
        git,
      })
    }
  }

  http.on('request', async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/healthz') return write(res, 200, { ok: true, version: 1 })
      checkRequest(req)
      fail(req.method === 'POST', 404, 'not_found')
      const body = await read(req)
      if (req.url === '/v1/projects') {
        const provided = typeof body.adminKey === 'string' ? body.adminKey : ''
        fail(!adminKey || timingSafeEqual(KEY_HASH(provided), KEY_HASH(adminKey)), 403, 'invalid_admin_key')
        return write(res, 201, directory.create(body))
      }
      if (req.url === '/v1/invites/check') {
        const checked = directory.checkInvite(body)
        res.setHeader('X-Enrollment-Recovery', '1')
        return write(res, 200, checked)
      }
      if (req.url === '/v1/join') {
        const user = directory.join(body)
        broadcast(user.projectId)
        return write(res, 201, user)
      }
      const user = directory.authenticate(bearer(req))
      switch (req.url) {
        case '/v1/projects/resume': {
          const result = directory.resumeProject(user, body)
          broadcast(user.project)
          return write(res, 200, result)
        }
        case '/v1/membership':
          return write(res, 200, directory.membership(user))
        case '/v1/invites':
          return write(res, 201, { invite: directory.invite(user) })
        case '/v1/members':
          return write(res, 200, { members: members(user.project) })
        case '/v1/git': {
          const git = directory.publishGit(user, body.git)
          broadcast(user.project)
          return write(res, 200, { git })
        }
        case '/v1/refs':
        case '/v1/refs/compare': {
          if (req.url === '/v1/refs/compare') fail(Array.isArray(body.expectedRefs), 400, 'invalid_refs')
          const refs = directory.publishRefs(user, body.spaceId, body.refs, body.expectedRefs)
          broadcast(user.project)
          return write(res, 200, { refs })
        }
        case '/v1/revoke': {
          directory.revoke(user, body.memberId)
          const link = connections.get(body.memberId)
          connections.delete(body.memberId)
          link?.ws.close(4003, 'revoked')
          broadcast(user.project)
          return write(res, 200, { ok: true })
        }
        default:
          fail(false, 404, 'not_found')
      }
    } catch (e) {
      write(res, e.status ?? 500, { error: safeError(e) })
    }
  })

  function attach(ws, user) {
    const link = {
      ws,
      ready: false,
      alive: true,
      online: new Set(),
      budget: 240,
      updates: 30,
      refill: Date.now() + 10_000,
    }
    const old = connections.get(user.id)
    connections.set(user.id, link)
    old?.ws.close(4009, 'replaced')
    if (old?.ready) broadcast(user.project)
    ws.on('pong', () => {
      link.alive = true
    })
    ws.on('error', () => ws.terminate())
    ws.on('close', () => {
      if (connections.get(user.id) !== link) return
      connections.delete(user.id)
      if (link.ready) broadcast(user.project)
    })
    ws.on('message', (bytes, binary) => {
      if (connections.get(user.id) !== link || stopping) return
      if (link.refill <= Date.now()) {
        link.refill = Date.now() + 10_000
        link.budget = 240
        link.updates = 30
      }
      if (--link.budget < 0) return ws.close(1008, 'rate_limit')
      if (binary) return ws.close(1003, 'text_required')
      let frame
      try {
        frame = JSON.parse(bytes)
      } catch {
        return ws.close(1007, 'invalid_json')
      }
      try {
        fail(frame && typeof frame === 'object' && !Array.isArray(frame))
        if (frame.op !== 'route' && --link.updates < 0) return ws.close(1008, 'rate_limit')
        switch (frame.op) {
          case 'register':
            link.online = directory.register(user, frame.agents)
            link.ready = true
            broadcast(user.project)
            break
          case 'space':
            if (directory.addSpace(user, frame.space) && link.ready) broadcast(user.project)
            send(ws, { op: 'created', id: frame.space.id })
            break
          case 'route': {
            fail(link.ready, 403, 'not_routable')
            fail(frame.data && typeof frame.data === 'object' && !Array.isArray(frame.data))
            fail(bytes.length <= 64 * 1024, 413, 'too_large')
            const target = directory.destination(user, frame.data)
            // Directory identities come solely from the authenticated registration.
            for (const field of ['owner', 'host', 'role', 'isAdmin', 'local', '__proto__', 'constructor']) {
              delete frame.data[field]
            }
            // The gateway acknowledges only after local commit. No relay-generated "delivered".
            fail(
              isOnline(target) &&
                send(connections.get(target).ws, {
                  op: 'route',
                  data: { ...frame.data, projectId: user.project, memberId: user.id },
                }),
              409,
              'offline',
            )
            break
          }
          default:
            fail(false)
        }
      } catch (e) {
        if (frame?.op === 'register' && link.ready) {
          link.ready = false
          broadcast(user.project)
        }
        // No payload, URL, token or exception text in logs or responses.
        send(ws, {
          op: 'error',
          code: safeError(e),
          action: ['route', 'register', 'space'].includes(frame?.op) ? frame.op : '',
        })
      }
    })
  }
  http.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    try {
      checkRequest(req)
      fail(req.method === 'GET' && req.url === '/v1/connect', 404, 'not_found')
      const user = directory.authenticate(bearer(req))
      sockets.handleUpgrade(req, socket, head, (ws) => attach(ws, user))
    } catch (e) {
      socket.end('HTTP/1.1 ' + (e.status ?? 500) + ' Rejected\r\nConnection: close\r\n\r\n')
    }
  })
  await new Promise((resolve, reject) => {
    http.once('error', reject)
    http.listen(port, host, resolve)
  }).catch((e) => {
    directory.close()
    throw e
  })
  const heartbeat = setInterval(() => {
    for (const link of connections.values()) {
      if (!link.alive) {
        link.ws.terminate()
        continue
      }
      link.alive = false
      link.ws.ping()
    }
  }, heartbeatMs)
  heartbeat.unref()
  return {
    url: (tls ? 'https://' : 'http://') + (host.includes(':') ? '[' + host + ']' : host) + ':' + http.address().port,
    async close() {
      if (stopping) return
      stopping = true
      clearInterval(heartbeat)
      for (const ws of sockets.clients) ws.terminate()
      sockets.close()
      const closing = new Promise((resolve) => http.close(resolve))
      http.closeAllConnections()
      await closing
      directory.close()
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { RELAY_TLS_CERT: cert, RELAY_TLS_KEY: key } = process.env
  if (Boolean(cert) !== Boolean(key)) throw Error('同时设置 RELAY_TLS_CERT 和 RELAY_TLS_KEY，或使用反向代理')
  const relay = await createRelay({
    behindProxy: process.env.RELAY_BEHIND_PROXY === '1',
    tls: cert ? { cert: readFileSync(cert), key: readFileSync(key) } : undefined,
    host: process.env.RELAY_HOST,
    port: Number(process.env.RELAY_PORT || 4860),
    dbPath: process.env.RELAY_DB,
    adminKey: process.env.RELAY_ADMIN_KEY,
  })
  console.log('Kude relay ' + relay.url)
  process.once('SIGINT', () => void relay.close())
  process.once('SIGTERM', () => void relay.close())
}
