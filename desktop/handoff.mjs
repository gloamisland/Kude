import { readFileSync, writeFileSync, unlinkSync, lstatSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const validVersion = (s) =>
  typeof s === 'string' && /^(?:0|[1-9][0-9]{0,6})(?:\.(?:0|[1-9][0-9]{0,6})){2}$/.test(s)
export function newer(a, b) {
  if (!validVersion(a) || !validVersion(b)) return false
  const candidate = a.split('.').map(Number),
    running = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (candidate[i] !== running[i]) return candidate[i] > running[i]
  return false
}
function read(file) {
  try {
    const stat = lstatSync(file)
    if (stat.isFile() && stat.size < 1024) return JSON.parse(readFileSync(file, 'utf8'))
  } catch {}
}
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code !== 'ESRCH'
  }
}
function remove(file) {
  try {
    unlinkSync(file)
  } catch {}
}
const response = (home, id) => join(home, 'handoff-' + id + '.json')
const ownerFile = (home) => join(home, 'desktop-owner.json')
const ttl = 5 * 60_000
const write = (file, data) => writeFileSync(file, JSON.stringify(data), { mode: 0o600, flag: 'wx' })

// The contender only ever starts its own build. The incumbent never receives
// an executable path, a command, renderer credentials or arbitrary launch args.
export async function acquireDesktop(app, home, version) {
  const old = read(ownerFile(home))
  const request =
    old?.protocol === 1 && newer(version, old.version) && uuid.test(old.nonce) && alive(old.pid)
      ? { nonce: old.nonce, id: randomUUID(), version, pid: process.pid, expires: Date.now() + ttl }
      : null
  if (app.requestSingleInstanceLock(request || {})) return true
  if (!request) return false
  const file = response(home, request.id)
  let accepted = false
  try {
    let deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      const state = read(file)
      if (state?.nonce === request.nonce) {
        if (state.status === 'cancel') break
        if (state.status === 'pending' && !accepted) deadline = request.expires + 2000
        if (state.status === 'accept' && !accepted) {
          accepted = true
          deadline = Date.now() + 30000
        }
      }
      if (!alive(old.pid)) {
        if (!accepted && read(file)?.status !== 'accept') return false
        // The first process has exited after closing its gateway and profile.
        app.releaseSingleInstanceLock()
        return app.requestSingleInstanceLock()
      }
      await wait(160)
    }
    return false
  } finally {
    remove(file)
  }
}

export function desktopHandoff({ home, version, check, blocker, inform, stop }) {
  const nonce = randomUUID()
  const file = ownerFile(home)
  let pending,
    timer,
    checking = false,
    closing = false
  function respond(status) {
    const path = response(home, pending.id)
    try {
      if (read(path)?.nonce === nonce) remove(path)
      write(path, { nonce, status })
      return true
    } catch {
      return false
    }
  }
  function cancel() {
    if (!pending || closing) return
    respond('cancel')
    clearInterval(timer)
    pending = undefined
    inform({ version: '' })
  }
  function valid(req) {
    return (
      !!req &&
      req.nonce === nonce &&
      typeof req.id === 'string' &&
      uuid.test(req.id) &&
      newer(req.version, version) &&
      Number.isSafeInteger(req.expires) &&
      req.expires > Date.now() &&
      req.expires <= Date.now() + ttl + 1000 &&
      req.pid !== process.pid &&
      alive(req.pid)
    )
  }
  async function attempt() {
    if (checking || closing || !pending) return
    if (!valid(pending)) return cancel()
    const req = pending
    checking = true
    try {
      const state = await check().catch(() => '请先完成当前操作')
      if (pending !== req || closing) return
      const reason = state || blocker()
      if (reason) {
        inform({ version: req.version, reason: state ? '' : reason })
        return
      }
      if (!valid(req) || !respond('accept')) return cancel()
      closing = true
      clearInterval(timer)
      stop()
    } finally {
      checking = false
    }
  }
  return {
    publish() {
      try {
        remove(file)
        write(file, { protocol: 1, nonce, pid: process.pid, version })
      } catch {} // Single-instance focus still works on a read-only profile.
    },
    request(req) {
      if (closing || !valid(req)) return false
      if (pending && pending.id !== req.id) {
        try {
          write(response(home, req.id), { nonce, status: 'cancel' })
        } catch {}
        return false
      }
      if (pending) return true
      pending = req
      if (!respond('pending')) {
        pending = undefined
        return false
      }
      timer = setInterval(() => {
        if (!valid(req)) cancel()
      }, 1000)
      timer.unref()
      attempt()
      return true
    },
    attempt,
    cancel,
    close() {
      cancel()
      clearInterval(timer)
      if (read(file)?.nonce === nonce) remove(file)
    },
  }
}
