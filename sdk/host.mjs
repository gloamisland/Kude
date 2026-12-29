import { sessionTools } from './client.mjs'
export { sessionTools }
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'

const nonce = () => randomBytes(32).toString('base64url')
const safe = (s, max) => typeof s === 'string' && s.length <= max && !/[\x00-\x1f\x7f]/.test(s)

// Exclusive creation also works on filesystems without hard links. Readers
// skip an incomplete descriptor. Only reclaim a demonstrably dead PID.
async function publish(path, record) {
  const create = () => writeFile(path, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
  try {
    await create()
    return
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
  }
  const lock = path + '.reclaim'
  await writeFile(lock, '', { flag: 'wx', mode: 0o600 })
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.size > 16384) throw Error('会话登记不可用')
    const { pid } = JSON.parse(await readFile(path, 'utf8'))
    if (!Number.isInteger(pid) || pid < 1) throw Error('无效的会话进程')
    try {
      process.kill(pid, 0)
      throw Error('该会话已登记')
    } catch (e) {
      if (e.code !== 'ESRCH') throw e
    }
    await unlink(path)
    await create()
  } finally {
    await unlink(lock)
  }
}

// A host owns one registration for the lifetime of one live session. Only the
// host decides how to present a notice. Never execute text received here.
export function exposeSession(options) {
  return expose(options)
}

// Separate discovery endpoint. Its descriptor contains no history, and cannot
// be used as a live registration or receive notices. Only return display fields.
export function exposeSessionCatalog({ pluginId, root, list }) {
  if (typeof list !== 'function') throw Error('缺少会话列表')
  return expose({ pluginId, root, sessionId: 'catalog-' + nonce(), cwd: '', onNotice: () => false }, list)
}

async function expose(
  {
    pluginId,
    host = 'Other',
    sessionId,
    sessionEnv = typeof pluginId === 'string'
      ? pluginId.toUpperCase().replaceAll('-', '_') + '_SESSION_ID'
      : '',
    title = '',
    notificationMode,
    cwd = process.cwd(),
    onNotice,
    root = join(homedir(), '.kude', 'sessions'),
  },
  list,
) {
  if (
    typeof pluginId !== 'string' ||
    !/^[a-z][a-z0-9-]{1,39}$/.test(pluginId) ||
    typeof sessionEnv !== 'string' ||
    !/^[A-Z][A-Z0-9_]{0,59}_ID$/.test(sessionEnv) ||
    typeof sessionId !== 'string' ||
    !/^[A-Za-z0-9_.:-]{1,128}$/.test(sessionId) ||
    !safe(title, 180) ||
    !safe(cwd, 1024) ||
    typeof onNotice !== 'function'
  )
    throw Error('无效的宿主会话参数')
  // Scope identity to this session’s tool subprocess, never process.env.
  const toolEnv = Object.freeze({ [sessionEnv]: sessionId })
  const context = Object.freeze({ sessionId, toolEnv })
  let dir = join(root, pluginId)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory()) throw Error('无效的会话目录')
  if (list) {
    dir = join(dir, '.catalog')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (!(await lstat(dir)).isDirectory()) throw Error('无效的会话目录')
  }
  const path = join(dir, createHash('sha256').update(sessionId).digest('hex') + '.json')
  const token = nonce()
  const lifetime = new AbortController()
  const sockets = new Set()
  let closing
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(5000, () => socket.destroy())
    socket.setEncoding('utf8')
    const challenge = nonce()
    let peer,
      buffer = ''
    const mac = (kind, text = '') =>
      createHmac('sha256', token)
        .update(JSON.stringify([kind, pluginId, sessionId, peer, challenge, text]))
        .digest('base64url')
    function read(chunk) {
      buffer += chunk
      if (buffer.length > 12000 || closing) return socket.destroy()
      if (!buffer.includes('\n')) return
      if (buffer.indexOf('\n') !== buffer.length - 1) return socket.destroy()
      const line = buffer.slice(0, -1)
      buffer = ''
      if (!peer) {
        if (!/^[\w-]{43}$/.test(line)) return socket.destroy()
        peer = line
        socket.write(challenge + ' ' + mac('host') + '\n')
        return
      }
      socket.off('data', read)
      socket.pause()
      try {
        const { text, proof } = JSON.parse(line)
        if (
          !safe(text, 4608) ||
          !text ||
          typeof proof !== 'string' ||
          !/^[\w-]{43}$/.test(proof) ||
          !timingSafeEqual(Buffer.from(proof), Buffer.from(mac('notice', text)))
        )
          return socket.destroy()
        if (list) {
          if (text !== 'catalog-v1') return socket.destroy()
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(2500)])
          Promise.resolve(list(signal))
            .then((rows) => {
              const out = []
              let bytes = 2
              for (const { id, title, cwd, updatedAt } of rows) {
                if (typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) continue
                const entry = JSON.stringify({
                  id,
                  title: safe(title, 180) ? title : '',
                  cwd: safe(cwd, 1024) ? cwd : '',
                  updatedAt: Number.isSafeInteger(updatedAt) && updatedAt > 0 ? updatedAt : 0,
                })
                bytes += Buffer.byteLength(entry) + 1
                if (out.length >= 4096 || bytes > 4 * 1024 * 1024) break
                out.push(entry)
              }
              if (!signal.aborted && !socket.destroyed) socket.end('[' + out.join(',') + ']\n')
              else socket.destroy()
            })
            .catch(() => socket.destroy())
          return
        }
        let message = text,
          tools
        if (text.startsWith('workspace-tools:')) {
          const packet = JSON.parse(text.slice(16))
          if (!safe(packet.message, 1600) || !packet.message) return socket.destroy()
          message = packet.message
          tools = sessionTools({ pluginId, host, sessionId, notice: packet.notice, signal: lifetime.signal })
        }
        Promise.resolve(onNotice(message, tools ? Object.freeze({ ...context, tools }) : context)).then(
          (accepted) => (accepted === false ? socket.destroy() : socket.end('ok\n')),
          () => socket.destroy(),
        )
      } catch {
        socket.destroy()
      }
    }
    socket.on('data', read)
  })
  server.maxConnections = 32
  server.listen({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const stop = () => {
    lifetime.abort()
    for (const socket of sockets) socket.destroy()
    return new Promise((resolve) => server.close(resolve))
  }
  try {
    await publish(path, {
      id: sessionId,
      title,
      ...(['silentHandshake', 'channel'].includes(notificationMode) ? { notificationMode } : {}),
      cwd,
      pid: process.pid,
      port: server.address().port,
      token,
      updatedAt: Date.now(),
    })
  } catch (error) {
    await stop()
    throw error
  }
  return {
    toolEnv,
    close: () =>
      (closing ??= (async () => {
        await stop()
        try {
          if (JSON.parse(await readFile(path, 'utf8')).token === token) await unlink(path)
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
      })()),
  }
}
