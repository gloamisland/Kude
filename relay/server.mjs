import { createHash, randomUUID, timingSafeEqual, X509Certificate } from 'node:crypto'
import { readFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WebSocketServer, WebSocket } from 'ws'
import { fail, openDirectory } from './directory.mjs'
import { openLibrary } from './library.mjs'
import { openOps, validateOps } from './operations.mjs'

const MAX_FRAME = 128 * 1024
const MEMBER_UPGRADES = 12
const ADDRESS_UPGRADES = 64 * MEMBER_UPGRADES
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
async function read(req, libraryRequest = false) {
  fail(req.headers['content-type']?.split(';')[0] === 'application/json', 415)
  // Both lists can be 64 KiB each, plus a bounded request envelope.
  const limit = libraryRequest ? 1536 * 1024 : req.url === '/v1/refs/compare' ? MAX_FRAME + 1024 : MAX_FRAME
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
  librarySources = [],
  libraryDir = dbPath === ':memory:' ? ':memory:' : dbPath + '.library',
  adminKey = '',
  tls,
  behindProxy = false,
  opsPort,
  opsKey,
  heartbeatMs = 20_000,
} = {}) {
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) && !adminKey) {
    throw new Error('非回环监听请设置 RELAY_ADMIN_KEY 创建项目密钥')
  }
  if (tls !== undefined && (!tls?.cert || !tls?.key)) throw Error('TLS 证书和私钥必须同时配置')
  if (!tls && !behindProxy && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw Error('非回环地址需要 TLS。仅在受保护的反向代理后设置 RELAY_BEHIND_PROXY=1')
  }
  validateOps(opsPort, opsKey, adminKey)
  const options = { requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 16384 }
  const http = tls
    ? createSecureServer({
        ...options,
        cert: tls.cert,
        key: tls.key,
        minVersion: 'TLSv1.2',
        handshakeTimeout: 10000,
      })
    : createServer(options)
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  const directory = openDirectory(dbPath)
  let library
  try {
    library = openLibrary(libraryDir, librarySources)
  } catch (error) {
    directory.close()
    throw error
  }
  const connections = new Map()
  const pending = new Map()
  const dirty = new Map()
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false })
  let stopping = false
  const startedAt = Date.now()
  const totals = {
    forwarded: 0,
    offline: 0,
    rejected: 0,
    limited: 0,
    registrations: 0,
    handoffs: 0,
    missedHeartbeats: 0,
    maintenanceErrors: 0,
  }
  let ops
  function snapshot() {
    const live = [...connections.values()].filter(routable)
    return {
      ready: !stopping && directory.ready(),
      startedAt,
      ...(tls ? { certificateExpiresAt: Date.parse(new X509Certificate(tls.cert).validTo) } : {}),
      transport: tls ? 'tls' : behindProxy ? 'proxy' : 'loopback',
      directory: directory.stats(),
      online: live.length,
      connecting: pending.size,
      ...totals,
    }
  }
  function recordError(error) {
    if (error.code === 'rate_limit') totals.limited++
    else if (error.code === 'offline') totals.offline++
    else totals.rejected++
  }
  const routable = (link) => link?.ready === true && link.ws.readyState === WebSocket.OPEN
  const isOnline = (id) => routable(connections.get(id))
  const members = (project) =>
    directory.members(project).map((m) => ({ ...m, gatewayOnline: isOnline(m.id) }))

  // HTTP and unsuccessful upgrades share the original ingress budget.
  // A team behind a proxy also has a bounded, per-member reconnect budget.
  const requests = new Map()
  function limited(budget) {
    throw Object.assign(new Error('rate_limit'), {
      code: 'rate_limit',
      status: 429,
      retryAfter: Math.max(1, Math.ceil((budget.reset - Date.now()) / 1000)),
    })
  }
  function checkRequest(req) {
    fail(!req.headers.origin, 403, 'native_only')
    const key = req.socket.remoteAddress
    const now = Date.now()
    let budget = requests.get(key)
    if (!budget || budget.reset <= now) {
      if (!budget && requests.size >= 4096) requests.delete(requests.keys().next().value)
      budget = { reset: now + 60_000, left: 300, upgrades: 0, members: new Map() }
      requests.set(key, budget)
    }
    if (!budget.left) limited(budget)
    budget.left--
    return budget
  }
  // Collapse a burst of registrations into one directory per project.
  // A route or a metadata change flushes it first, in WebSocket order.
  function schedule(project) {
    if (stopping || dirty.has(project)) return
    dirty.set(
      project,
      setTimeout(() => {
        try {
          broadcast(project)
        } catch {
          // No authoritative directory is available. Clients retain outbound
          // messages locally and will request a fresh directory on reconnect.
          for (const link of connections.values()) {
            if (link.project === project) link.ws.terminate()
          }
        }
      }, 12).unref(),
    )
  }
  function broadcast(project) {
    if (stopping) return
    clearTimeout(dirty.get(project))
    dirty.delete(project)
    const records = directory.spaceRecords(project)
    const git = directory.git(project)
    const people = members(project)
    const contacts = directory.contactList(project)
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
        handoffLease: connections.get(member.id).handoffLease,
        projectId: project,
        memberId: member.id,
        spaces: visible,
        agents,
        members: people.map((m) => ({
          ...m,
          ...(m.gatewayOnline && { boxKey: connections.get(m.id).boxKey }),
          ...(contacts.get(m.identityId) === member.identityId && member.isAdmin ? { canAssist: true } : {}),
          ...(m.id === member.id && contacts.has(member.identityId)
            ? { guardian: contacts.get(member.identityId) }
            : {}),
        })),
        adminTransfer: directory.pendingTransfer(project, member.id),
        git,
      })
    }
  }

  function disconnect(devices) {
    for (const id of devices ?? []) {
      for (const links of [connections, pending]) {
        const link = links.get(id)
        links.delete(id)
        link?.ws.close(4003, 'revoked')
      }
    }
  }
  http.on('request', async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/healthz') return write(res, 200, { ok: true, version: 1 })
      if (req.method === 'GET' && req.url === '/readyz') {
        const ok = !stopping && directory.ready()
        return write(res, ok ? 200 : 503, { ok })
      }
      fail(!stopping, 503, 'service_restart')
      checkRequest(req)
      fail(req.method === 'POST', 404, 'not_found')
      if (req.url === '/v1/library') directory.authenticate(bearer(req))
      const body = await read(req, req.url === '/v1/library')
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
        const { removed, ...user } = directory.join(body)
        disconnect(removed)
        broadcast(user.projectId)
        return write(res, 201, user)
      }
      const user = directory.authenticate(bearer(req))
      switch (req.url) {
        case '/v1/discussions/claim': {
          const link = connections.get(user.id)
          fail(
            routable(link) && body?.lease === link.handoffLease,
            409,
            'handoff_stale',
          )
          return write(res, 200, directory.claimHandoff(user, body))
        }
        case '/v1/projects/resume': {
          const result = directory.resumeProject(user, body)
          broadcast(user.project)
          return write(res, 200, result)
        }
        case '/v1/membership':
          return write(res, 200, directory.membership(user))
        case '/v1/invites':
          return write(res, 201, { invite: directory.invite(user) })
        case '/v1/invites/list':
          return write(res, 200, directory.listInvites(user))
        case '/v1/invites/revoke':
        case '/v1/invites/replace':
          return write(res, 200, directory.cancelInvite(user, body.id, req.url === '/v1/invites/replace'))
        case '/v1/admin/transfer': {
          const result = directory.transferAdmin(user, body)
          broadcast(user.project)
          return write(res, 200, result)
        }
        case '/v1/identity': {
          const { removed, roleChanged, contactsChanged, ...result } = directory.identity(user, body)
          disconnect(removed)
          if (removed || roleChanged || contactsChanged) broadcast(user.project)
          return write(res, 200, result)
        }
        case '/v1/device/link': {
          const result = directory.linkDevice(user, body)
          if (result.changed) broadcast(user.project)
          return write(res, 200, result)
        }
        case '/v1/device/label': {
          const result = directory.labelDevice(user, body)
          broadcast(user.project)
          return write(res, 200, result)
        }
        case '/v1/library': {
          const result = await library.call(user, body)
          directory.authenticate(bearer(req))
          return write(res, 200, result)
        }
        case '/v1/members':
          return write(res, 200, { members: members(user.project) })
        case '/v1/refs':
        case '/v1/refs/compare': {
          if (req.url === '/v1/refs/compare') fail(Array.isArray(body.expectedRefs), 400, 'invalid_refs')
          const refs = directory.publishRefs(user, body.spaceId, body.refs, body.expectedRefs)
          broadcast(user.project)
          return write(res, 200, { refs })
        }
        case '/v1/revoke': {
          directory.revoke(user, body.memberId)
          disconnect([body.memberId])
          broadcast(user.project)
          return write(res, 200, { ok: true })
        }
        default:
          fail(false, 404, 'not_found')
      }
    } catch (e) {
      recordError(e)
      if (e.retryAfter) res.setHeader('Retry-After', e.retryAfter)
      write(res, e.status ?? 500, { error: safeError(e) })
    }
  })

  function attach(ws, user) {
    const link = {
      ws,
      handoffLease: randomUUID(),
      project: user.project,
      ready: false,
      alive: true,
      online: new Set(),
      budget: 240,
      updates: 30,
      refill: Date.now() + 10_000,
    }
    // A successful upgrade authenticates the member, not their directory.
    // Keep routing to their working device until the new registration commits.
    pending.get(user.id)?.ws.close(4009, 'replaced')
    pending.set(user.id, link)
    const expire = () => ws.close(1008, 'registration_timeout')
    let deadline = setTimeout(expire, 15_000).unref()
    ws.on('pong', () => {
      link.alive = true
    })
    ws.on('error', () => ws.terminate())
    ws.on('close', () => {
      clearTimeout(deadline)
      if (pending.get(user.id) === link) pending.delete(user.id)
      if (connections.get(user.id) !== link) return
      connections.delete(user.id)
      if (link.ready) schedule(user.project)
    })
    ws.on('message', (bytes, binary) => {
      if (stopping || ws.readyState !== WebSocket.OPEN) return
      if (connections.get(user.id) !== link && pending.get(user.id) !== link) return
      if (link.refill <= Date.now()) {
        link.refill = Date.now() + 10_000
        link.budget = 240
        link.updates = 30
      }
      if (--link.budget < 0) {
        totals.limited++
        return ws.close(1008, 'rate_limit')
      }
      if (binary) return ws.close(1003, 'text_required')
      let frame
      try {
        frame = JSON.parse(bytes)
      } catch {
        return ws.close(1007, 'invalid_json')
      }
      try {
        fail(frame && typeof frame === 'object' && !Array.isArray(frame))
        if (frame.op !== 'route' && --link.updates < 0) {
          totals.limited++
          return ws.close(1008, 'rate_limit')
        }
        switch (frame.op) {
          case 'register': {
            fail(
              frame.boxKey === undefined ||
                (typeof frame.boxKey === 'string' && /^[A-Za-z0-9_-]{43}$/.test(frame.boxKey)),
            )
            fail(!link.boxKey || frame.boxKey === link.boxKey, 403, 'identity_conflict')
            const state = directory.register(user, frame.agents, link.profile)
            link.boxKey = frame.boxKey
            if (pending.get(user.id) === link) {
              totals.registrations++
              const old = connections.get(user.id)
              if (old) totals.handoffs++
              pending.delete(user.id)
              connections.set(user.id, link)
              old?.ws.close(4009, 'replaced')
            }
            clearTimeout(deadline)
            link.profile = state.profile
            link.online = state.online
            link.ready = true
            schedule(user.project)
            break
          }
          case 'space':
            if (directory.addSpace(user, frame.space) && link.ready) broadcast(user.project)
            send(ws, { op: 'created', id: frame.space.id })
            break
          case 'route': {
            fail(link.ready, 403, 'not_routable')
            fail(frame.data && typeof frame.data === 'object' && !Array.isArray(frame.data))
            fail(bytes.length <= 96 * 1024, 413, 'too_large')
            const target = directory.destination(user, frame.data)
            const { from, to, spaceId, type, v, box } = frame.data
            fail(
              link.boxKey &&
                v === 1 &&
                ['message', 'receipt', 'confirmed'].includes(type) &&
                typeof box === 'string' &&
                /^[a-zA-Z0-9_-]{55,126000}$/.test(box) &&
                Object.keys(frame.data).length === 6,
              403,
              'not_routable',
            )
            if (dirty.has(user.project)) broadcast(user.project)
            // The gateway acknowledges only after local commit. No relay-generated "delivered".
            fail(
              isOnline(target) &&
                connections.get(target).boxKey &&
                send(connections.get(target).ws, {
                  op: 'route',
                  data: { from, to, spaceId, type, v, box, projectId: user.project, memberId: user.id },
                }),
              409,
              'offline',
            )
            totals.forwarded++
            break
          }
          default:
            fail(false)
        }
      } catch (e) {
        recordError(e)
        if (frame?.op === 'register' && link.ready) {
          link.ready = false
          deadline = setTimeout(expire, 15_000).unref()
          schedule(user.project)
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
      fail(!stopping, 503, 'service_restart')
      const budget = checkRequest(req)
      fail(req.method === 'GET' && req.url === '/v1/connect', 404, 'not_found')
      const user = directory.authenticate(bearer(req))
      const count = budget.members.get(user.id) ?? 0
      if (count >= MEMBER_UPGRADES || budget.upgrades >= ADDRESS_UPGRADES) limited(budget)
      sockets.handleUpgrade(req, socket, head, (ws) => {
        // Only a completed, authenticated handshake earns the reservation back.
        budget.left++
        budget.upgrades++
        budget.members.set(user.id, count + 1)
        attach(ws, user)
      })
    } catch (e) {
      recordError(e)
      const retry = e.retryAfter ? 'Retry-After: ' + e.retryAfter + '\r\n' : ''
      socket.end('HTTP/1.1 ' + (e.status ?? 500) + ' Rejected\r\n' + retry + 'Connection: close\r\n\r\n')
    }
  })
  try {
    directory.maintain()
    if (opsPort !== undefined) ops = await openOps(opsPort, opsKey, snapshot)
    await new Promise((resolve, reject) => {
      http.once('error', reject)
      http.listen(port, host, resolve)
    })
  } catch (e) {
    await ops?.close()
    library.close()
    directory.close()
    throw e
  }
  const maintenance = setInterval(() => {
    try {
      directory.maintain()
    } catch {
      totals.maintenanceErrors++
    }
  }, 3600000).unref()
  const heartbeat = setInterval(() => {
    for (const link of connections.values()) {
      if (link.ws.readyState !== WebSocket.OPEN) continue
      if (!link.alive) {
        totals.missedHeartbeats++
        link.ws.terminate()
        continue
      }
      link.alive = false
      link.ws.ping()
    }
  }, heartbeatMs)
  heartbeat.unref()
  let shutdown
  async function drain() {
    stopping = true
    clearInterval(heartbeat)
    clearInterval(maintenance)
    for (const timer of dirty.values()) clearTimeout(timer)
    dirty.clear()
    // Let accepted requests finish and send a restart frame after buffered messages.
    // A stalled upload or an unresponsive peer must not block a deployment.
    const closing = new Promise((resolve) => http.close(resolve))
    const drained = new Promise((resolve) => sockets.close(resolve))
    for (const ws of sockets.clients) ws.close(1012, 'service_restart')
    const deadline = setTimeout(() => {
      for (const ws of sockets.clients) ws.terminate()
      http.closeAllConnections()
    }, 2000).unref()
    try {
      await Promise.all([closing, drained, ops?.close()])
    } finally {
      clearTimeout(deadline)
      library.close()
      directory.close()
    }
  }
  return {
    opsUrl: ops?.url,
    url:
      (tls ? 'https://' : 'http://') +
      (host.includes(':') ? '[' + host + ']' : host) +
      ':' +
      http.address().port,
    close() {
      return (shutdown ??= drain())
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
    librarySources: process.env.RELAY_LIBRARY_SOURCES
      ? JSON.parse(readFileSync(process.env.RELAY_LIBRARY_SOURCES, 'utf8').replace(/^\uFEFF/, ''))
      : [],
    libraryDir: process.env.RELAY_LIBRARY_DIR || undefined,
    adminKey: process.env.RELAY_ADMIN_KEY,
    opsPort: process.env.RELAY_OPS_PORT ? Number(process.env.RELAY_OPS_PORT) : undefined,
    opsKey: process.env.RELAY_OPS_KEY,
  })
  console.log('Kude relay ' + relay.url)
  if (relay.opsUrl) console.log('Kude Relay · 本机运维 ' + relay.opsUrl)
  process.once('SIGINT', () => void relay.close())
  process.once('SIGTERM', () => void relay.close())
}
