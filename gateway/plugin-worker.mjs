import { activateDriver } from './driver-sdk.mjs'

// One local process per installed driver. The driver is trusted, not sandboxed.
// Only public session metadata crosses discovery. Revalidate before every delivery.
let driver
const active = new Map()
process.on('disconnect', async () => {
  for (const controller of active.values()) controller.abort()
  const timer = setTimeout(() => process.exit(0), 300)
  try {
    await (await driver)?.dispose?.()
  } finally {
    clearTimeout(timer)
    process.exit(0)
  }
})
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id)
function metadata(entry) {
  if (!entry || !validId(entry.id)) throw Error('invalid id')
  const result = {
    id: entry.id,
    available: entry.available === true && entry.history !== true,
    busy: entry.busy === true,
  }
  if (entry.history === true) result.history = true
  for (const k of ['title', 'cwd', 'detail'])
    if (typeof entry[k] === 'string') result[k] = entry[k].slice(0, k === 'cwd' ? 1024 : 180)
  if (Number.isSafeInteger(entry.updatedAt)) result.updatedAt = entry.updatedAt
  return result
}
process.on('message', async ({ method, params, key, source, manifest }) => {
  if (method === 'init') {
    driver = activateDriver(source, manifest)
    driver.catch(() => {})
    return
  }
  if (method === 'abort') {
    active.get(key)?.abort()
    return
  }
  const token = new AbortController()
  active.set(key, token)
  try {
    const { signal } = token
    const api = await driver
    if (method === 'openSession') {
      signal.throwIfAborted()
      await api.openSession({ signal })
      if (process.connected) process.send({ key, ok: true, result: true })
      return
    }
    const ids =
      method === 'discover' ? (params.ids ? new Set(params.ids) : undefined) : new Set([params.entry.id])
    const rows = await api.discover({ ids, signal })
    if (!Array.isArray(rows) || rows.length > 512) throw Error('invalid result')
    signal.throwIfAborted()
    let result
    if (method === 'discover') {
      result = rows.map(metadata).filter((row) => !ids || ids.has(row.id))
    } else if (method === 'deliver') {
      const matches = rows.filter((row) => row.id === params.entry.id)
      if (matches.length !== 1 || matches[0].available !== true || matches[0].history === true)
        throw Error('session unavailable')
      await api.deliver(matches[0], params.text, { signal, notice: params.notice })
      result = true
    } else throw Error('invalid request')
    if (process.connected) process.send({ key, ok: true, result })
  } catch {
    if (process.connected) process.send({ key, ok: false })
  } finally {
    active.delete(key)
  }
})
