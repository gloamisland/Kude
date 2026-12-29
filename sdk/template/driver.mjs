import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

const root = join(homedir(), '.kude', 'sessions')
const filename = (id) => createHash('sha256').update(id).digest('hex') + '.json'

// Authenticate this exact session on a single loopback socket before any
// notice leaves the driver. Neither the credential nor the port is public.
function exchange(pluginId, record, text, signal, catalog = false) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const peer = randomBytes(32).toString('base64url')
    const socket = connect({ host: '127.0.0.1', port: record.port })
    let finished = false
    function finish(accepted, result) {
      if (finished) return
      finished = true
      signal?.removeEventListener('abort', fail)
      socket.destroy()
      if (accepted) resolve(result)
      else reject(Error('未能确认原会话'))
    }
    const fail = () => finish(false)
    signal?.addEventListener('abort', fail, { once: true })
    socket.on('close', fail)
    socket.on('error', fail)
    socket.setTimeout(text === undefined ? 500 : 5400, fail)
    socket.setEncoding('utf8')
    socket.write(peer + '\n')
    let sent = false,
      buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk
      if (buffer.length > (catalog && sent ? 4 * 1024 * 1024 + 1 : 128) || signal?.aborted) return fail()
      if (!buffer.includes('\n')) return
      if (sent && catalog) {
        try {
          const rows = JSON.parse(buffer)
          return finish(Array.isArray(rows) && rows.length <= 4096, rows)
        } catch {
          return fail()
        }
      }
      if (sent) return finish(buffer === 'ok\n')
      const match = /^([\w-]{43}) ([\w-]{43})\n$/.exec(buffer)
      if (!match) return fail()
      const mac = (kind, body = '') =>
        createHmac('sha256', record.token)
          .update(JSON.stringify([kind, pluginId, record.id, peer, match[1], body]))
          .digest('base64url')
      if (!timingSafeEqual(Buffer.from(match[2]), Buffer.from(mac('host')))) return fail()
      if (text === undefined) return finish(true)
      sent = true
      buffer = ''
      socket.write(JSON.stringify({ text, proof: mac('notice', text) }) + '\n')
    })
  })
}

export default function activate({ plugin, defineDriver, registry = root }) {
  if (!/^[a-z][a-z0-9-]{1,39}$/.test(plugin.id)) throw Error('无效的插件标识')
  const dir = join(registry, plugin.id)
  const records = new WeakMap()
  async function read(name, folder = dir) {
    const path = join(folder, name)
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > 16384) throw Error('无效的登记')
    const row = JSON.parse(await readFile(path, 'utf8'))
    if (
      typeof row.id !== 'string' ||
      !/^[A-Za-z0-9_.:-]{1,128}$/.test(row.id) ||
      filename(row.id) !== name ||
      !Number.isInteger(row.pid) ||
      row.pid < 1 ||
      !Number.isInteger(row.port) ||
      row.port < 1 ||
      row.port > 65535 ||
      typeof row.token !== 'string' ||
      !/^[\w-]{43}$/.test(row.token)
    )
      throw Error('登记已失效')
    process.kill(row.pid, 0)
    return row
  }
  return defineDriver({
    async discover({ ids, signal, includeCatalog = false } = {}) {
      signal?.throwIfAborted()
      let names
      try {
        if (!(await lstat(dir)).isDirectory()) return []
        names = ids
          ? [...ids].map(filename)
          : (await readdir(dir)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
      } catch (error) {
        if (error.code === 'ENOENT') return []
        throw error
      }
      const entries = []
      for (let i = 0; i < Math.min(names.length, 512); i += 16) {
        signal?.throwIfAborted()
        await Promise.all(
          names.slice(i, i + 16).map(async (name) => {
            try {
              const row = await read(name)
              await exchange(plugin.id, row, undefined, signal)
              const { id, title, cwd, updatedAt } = row
              const entry = { id, title, cwd, updatedAt, available: true }
              if (['silentHandshake', 'channel'].includes(row.notificationMode))
                entry.notificationMode = row.notificationMode
              records.set(entry, row)
              entries.push(entry)
            } catch {
              signal?.throwIfAborted()
            }
          }),
        )
      }
      if (!ids || includeCatalog) {
        const catalogDir = join(dir, '.catalog')
        let catalogs = []
        try {
          if ((await lstat(catalogDir)).isDirectory())
            catalogs = (await readdir(catalogDir)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
        } catch {
          /* Older extensions only expose running sessions. */
        }
        const byId = new Map(entries.map((e) => [e.id, e]))
        const sources = []
        for (const file of catalogs) {
          signal?.throwIfAborted()
          try {
            sources.push(await read(file, catalogDir))
          } catch {
            continue
          }
          if (sources.length >= 16) break
        }
        const pending = await Promise.all(
          sources.map(async (source) => {
            try {
              const rows = await exchange(
                plugin.id,
                source,
                'catalog-v1',
                AbortSignal.any([AbortSignal.timeout(3000), ...(signal ? [signal] : [])]),
                true,
              )
              return { source, rows }
            } catch {
              signal?.throwIfAborted()
            }
          }),
        )
        for (const catalog of pending) {
          if (!catalog) continue
          for (const item of catalog.rows) {
            if (typeof item?.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(item.id)) continue
            const live = byId.get(item.id)
            if (live?.available && records.get(live)?.pid !== catalog.source.pid) continue
            const title = typeof item.title === 'string' ? item.title.slice(0, 180) : ''
            const updatedAt = Number.isSafeInteger(item.updatedAt) ? item.updatedAt : 0
            if (live) {
              if (live.available || updatedAt >= live.updatedAt) {
                if (title) live.title = title
                if (updatedAt) live.updatedAt = updatedAt
              }
            } else if (byId.size < 4608) {
              const entry = {
                id: item.id,
                title,
                cwd: typeof item.cwd === 'string' ? item.cwd.slice(0, 1024) : '',
                updatedAt,
                available: false,
                history: true,
                detail: '在 ' + plugin.label + ' 打开此会话，切回 Kude 后即可选择。',
              }
              byId.set(item.id, entry)
              entries.push(entry)
            }
          }
        }
      }
      return entries
    },
    async deliver(entry, text, { signal, notice } = {}) {
      signal?.throwIfAborted()
      const prior = records.get(entry)
      if (
        !prior ||
        entry.id !== prior.id ||
        typeof text !== 'string' ||
        !text ||
        text.length > 1600 ||
        /[\x00-\x1f\x7f]/.test(text)
      )
        throw Error('请选择当前会话并提供有效通知')
      const row = await read(filename(prior.id))
      if (row.token !== prior.token || row.pid !== prior.pid || row.port !== prior.port)
        throw Error('会话已变化，请重新选择')
      if (plugin.shell === 'tools' && !notice) throw Error('缺少结构化通知')
      const packet = notice ? 'workspace-tools:' + JSON.stringify({ message: text, notice }) : text
      await exchange(plugin.id, row, packet, signal)
    },
  })
}
