// The listener is optional, loopback only and cannot perform mutations.
// It receives a fixed set of aggregate counters, never a gateway or database.
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'

const digest = (value) => createHash('sha256').update(value).digest()

export function validateOps(port, key, adminKey) {
  if (port === undefined && !key) return
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw Error('请设置有效的 RELAY_OPS_PORT，或同时取消运维端口和运维密钥')
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(key) || key === adminKey)
    throw Error(
      'RELAY_OPS_KEY 需要独立的随机密钥，使用 32 至 256 位字母、数字、连字符或下划线，不能复用建项密钥',
    )
}

export async function openOps(port, key, snapshot) {
  const expected = digest(key)
  const page = readFileSync(new URL('./operations.html', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  const hash = (tag) => digest(page.split('<' + tag + '>')[1].split('</' + tag + '>')[0]).toString('base64')
  const csp =
    "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self'; script-src 'sha256-" +
    hash('script') +
    "'; style-src 'sha256-" +
    hash('style') +
    "'"
  let failures = 0,
    reset = 0
  const app = createServer(
    { requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 8192 },
    (req, res) => {
      const addr = '127.0.0.1:' + req.socket.localPort
      const reply = (status, body = '', type = 'application/json; charset=utf-8') => {
        res.writeHead(status, {
          'Content-Security-Policy': csp,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Frame-Options': 'DENY',
          'Content-Type': type,
        })
        res.end(body)
      }
      if (
        req.headers.host !== addr ||
        (req.headers.origin && req.headers.origin !== 'http://' + addr) ||
        (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))
      )
        return reply(403)
      if (req.method !== 'GET') return reply(405)
      if (req.url === '/') return reply(200, page, 'text/html; charset=utf-8')
      if (req.url !== '/status') return reply(404)
      const now = Date.now()
      if (now >= reset) {
        reset = now + 60000
        failures = 0
      }
      if (failures >= 20) {
        res.setHeader('Retry-After', Math.max(1, Math.ceil((reset - now) / 1000)))
        return reply(429)
      }
      const value = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(req.headers.authorization || '')?.[1]
      if (!value || !timingSafeEqual(expected, digest(value))) {
        failures++
        return reply(401)
      }
      try {
        return reply(200, JSON.stringify(snapshot()))
      } catch {
        return reply(503, JSON.stringify({ ready: false }))
      }
    },
  )
  app.listen(port, '127.0.0.1')
  await once(app, 'listening')
  return {
    url: 'http://127.0.0.1:' + app.address().port,
    close() {
      const ended = new Promise((resolve) => app.close(resolve))
      app.closeAllConnections()
      return ended
    },
  }
}
