// Trusted, compiled policy bindings. Never exposed to the renderer or to third-party drivers.
function host(name, ...args) {
  const { result, error, code, dirty } = JSON.parse(__invoke(name, JSON.stringify(args)))
  if (dirty) for (const [project, id] of dirty) callbacks.get(args[0])?.(project, id)
  if (error) throw Object.assign(Error(error), { code })
  return result
}
globalThis.process = JSON.parse(__config)
process.kill = (pid, signal) => {
  if (signal !== 0 || !host('alive', pid)) throw Object.assign(Error('not running'), { code: 'ESRCH' })
}
globalThis.console = { log: () => {}, warn: () => {}, error: (...lines) => __trace(lines.join(' ')) }
globalThis.queueMicrotask = (fn) => Promise.resolve().then(fn)
const timers = new Map()
function timer(fn, time, repeat, values) {
  const handle = {
    unref() {
      return this
    },
  }
  const delay = Math.max(1, Number(time) || 1)
  timers.set(handle, { run: () => fn(...values), delay, repeat, due: __now() + delay })
  return handle
}
globalThis.setTimeout = (f, t, ...v) => timer(f, t, false, v)
globalThis.setInterval = (f, t, ...v) => timer(f, t, true, v)
globalThis.clearInterval = globalThis.clearTimeout = (h) => timers.delete(h)
globalThis.nextTick = () => {
  const now = __now()
  let next = now + 60000
  for (const [id, item] of timers) {
    if (item.due <= now) {
      if (item.repeat) item.due = now + item.delay
      else timers.delete(id)
      item.run()
    }
    if (timers.has(id)) next = Math.min(next, item.due)
  }
  return Math.max(0, next - now)
}
export const setTimeoutPromise = (ms, v, opts) =>
  new Promise((ok, no) => {
    const abort = () => {
      clearTimeout(id)
      no(Error('cancelled'))
    }
    const id = setTimeout(() => {
      opts?.signal?.removeEventListener('abort', abort)
      ok(v)
    }, ms)
    if (opts?.signal?.aborted) abort()
    else opts?.signal?.addEventListener('abort', abort, { once: true })
  })
export { setTimeoutPromise as setTimeout }
export class EventEmitter {
  events = new Map()
  on(k, f) {
    if (!this.events.has(k)) this.events.set(k, new Set())
    this.events.get(k).add(f)
    return this
  }
  off(k, f) {
    this.events.get(k)?.delete(f)
    return this
  }
  once(k, f) {
    const g = (...args) => {
      this.off(k, g)
      f(...args)
    }
    return this.on(k, g)
  }
  emit(k, ...args) {
    for (const f of [...(this.events.get(k) || [])]) f(...args)
  }
  removeAllListeners(k) {
    if (k) this.events.delete(k)
    else this.events.clear()
  }
  addEventListener(k, f, o) {
    o?.once ? this.once(k, f) : this.on(k, f)
  }
  removeEventListener(k, f) {
    this.off(k, f)
  }
}
export const once = (o, k) => new Promise((ok) => o.once(k, ok))
globalThis.AbortSignal = class extends EventEmitter {
  aborted = false
  throwIfAborted() {
    if (this.aborted) throw this.reason
  }
  static timeout(ms) {
    const c = new AbortController()
    setTimeout(() => c.abort(), ms)
    return c.signal
  }
  static any(signals) {
    const c = new AbortController(),
      cb = () => {
        for (const s of signals) s.off('abort', cb)
        c.abort()
      }
    if (signals.some((s) => s.aborted)) cb()
    else for (const s of signals) s.on('abort', cb)
    return c.signal
  }
}
globalThis.AbortController = class {
  signal = new AbortSignal()
  abort(reason = Error('cancelled')) {
    const s = this.signal
    if (!s.aborted) {
      s.aborted = true
      s.reason = reason
      s.emit('abort')
    }
  }
}
globalThis.structuredClone = (v) => JSON.parse(JSON.stringify(v))
globalThis.Headers = class {
  constructor(init) {
    this.map = new Map(Object.entries(init).map(([k, v]) => [k.toLowerCase(), v]))
  }
  get(k) {
    return this.map.get(k.toLowerCase()) ?? null
  }
}
globalThis.URL = class {
  constructor(input, base) {
    Object.assign(this, host('url', String(input), base))
  }
  get href() {
    return this.protocol + this.rest
  }
  toString() {
    return this.href
  }
}
export const fileURLToPath = (url) => (typeof url === 'string' ? new URL(url).pathname : url.pathname)
export const createRequire = () => () => {
  throw Error('当前操作需要原生桌面支持')
}
export const createServer = () => {
  throw Error('仅由桌面管理监听端口')
}
class Bytes extends Uint8Array {
  static alloc(n) {
    return new Bytes(n)
  }
  static from(v, encoding = 'utf8') {
    return typeof v === 'string' ? new Bytes(__bytes(v, encoding)) : new Bytes(v)
  }
  static byteLength(s) {
    return typeof s === 'string' ? __bytes(s, 'utf8').byteLength : s.byteLength
  }
  toString(enc = 'utf8', start = 0, end = this.length) {
    return __string(this.subarray(start, end), enc)
  }
}
globalThis.Buffer = Bytes
globalThis.TextEncoder = class {
  encode(s) {
    return Bytes.from(s)
  }
}
globalThis.TextDecoder = class {
  constructor(_, opt) {
    this.fatal = !!opt?.fatal
  }
  decode(b) {
    return __string(b, this.fatal ? 'strict' : 'utf8')
  }
}
const base64 = (v) => Bytes.from(v).toString('base64')
export const randomUUID = () => host('uuid')
export const randomBytes = (n) => Bytes.from(host('random', n), 'base64')
export function createHash(alg, key) {
  if (alg !== 'sha256') throw Error('unsupported digest')
  const parts = []
  return {
    update(x) {
      parts.push(base64(x))
      return this
    },
    digest(enc) {
      const raw = Bytes.from(host('digest', parts, key === undefined ? null : base64(key)), 'base64')
      return enc ? raw.toString(enc) : raw
    },
  }
}
export const createHmac = createHash
export const homedir = () => process.userHome
export const tmpdir = () => process.env.TEMP
export const delimiter = ';'
export const isAbsolute = (p) => typeof p === 'string' && /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(p)
export const join = (...p) => host('join', p)
export const resolve = (...p) => host('resolve', p)
export const dirname = (p) => host('dirname', p)
export const basename = (p) => host('basename', p)
export const extname = (p) => host('extname', p)
export const win32 = { join, resolve, dirname, basename, extname, isAbsolute }
export const posix = {
  join: (...a) => {
    const out = []
    for (const s of a.join('/').split('/'))
      if (s === '..' && out.length && out.at(-1) !== '..') out.pop()
      else if (s && s !== '.') out.push(s)
    return out.join('/')
  },
  dirname: (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '.'),
}
const callbacks = new Map()
export class DatabaseSync {
  constructor(path, opts) {
    this.id = host('database', path, !!opts?.readOnly)
  }
  function(name, ...a) {
    if (name === 'outbox_changed') callbacks.set(this.id, a.at(-1))
    else if (name !== 'fold_case') throw Error('unsupported function')
  }
  admit(request) {
    return host('admit', request)
  }
  route(request) {
    return host('route', this.id, request)
  }
  exec(sql) {
    host('sql', this.id, 'exec', sql, [])
  }
  prepare(sql) {
    const run = (op, args) => host('sql', this.id, op, sql, args)
    return {
      all: (...a) => run('all', a),
      get: (...a) => run('get', a) ?? undefined,
      run: (...a) => run('run', a),
      iterate: (...a) => run('all', a).values(),
    }
  }
  close() {
    callbacks.delete(this.id)
    host('close', this.id)
  }
}
function decorate(m) {
  return {
    ...m,
    isFile: () => m.kind === 'file',
    isDirectory: () => m.kind === 'directory',
    isSymbolicLink: () => m.kind === 'link',
  }
}
export const constants = { O_RDONLY: 0 }
export const statSync = (p) => decorate(host('stat', p))
export const existsSync = (p) => {
  try {
    statSync(p)
    return true
  } catch {
    return false
  }
}
export const lstat = async (p, opt) => {
  const s = statSync(p)
  if (opt?.bigint) s.size = BigInt(s.size)
  return s
}
export const stat = lstat
export const mkdirSync = (p, o) => host('mkdir', p, !!o?.recursive)
export const mkdir = async (...a) => mkdirSync(...a)
export const mkdtemp = async (p) => {
  const path = p + randomUUID()
  mkdirSync(path)
  return path
}
export const realpath = async (p) => host('realpath', p)
export const readFileSync = (path, opt) => {
  const b = Bytes.from(host('read', path), 'base64')
  return opt === 'utf8' || opt?.encoding === 'utf8' ? b.toString() : b
}
export const readFile = async (...a) => readFileSync(...a)
export const readdir = async (p, o) =>
  host('readdir', p).map((x) => (o?.withFileTypes ? decorate(x) : x.name))
export const writeFileSync = (p, v, opt) => host('write', p, base64(v), opt?.flag === 'wx')
export const writeFile = async (...a) => writeFileSync(...a)
export const rmSync = (p, o) => {
  try {
    host('unlink', p)
  } catch (e) {
    if (!o?.force || e.code !== 'ENOENT') throw e
  }
}
export const unlinkSync = (p) => rmSync(p)
export const unlink = async (p) => rmSync(p)
export const rmdir = async (p) => host('rmdir', p)
export const open = async (p) => {
  const { meta, data } = host('record', p),
    buf = Bytes.from(data, 'base64')
  return {
    stat: async () => decorate(meta),
    read: async (b, o, n, i) => {
      const part = buf.subarray(i, i + n)
      b.set(part, o)
      return { bytesRead: part.length }
    },
    close: async () => {},
  }
}
export function execFile(bin, args, opts, cb) {
  let input
  queueMicrotask(async () => {
    try {
      const { stdout, stderr, code } = await process.kudeNative('command', {
        bin,
        args,
        opts: { ...opts, signal: undefined },
        input: input == null ? null : base64(input),
      })
      const output = (x) =>
        opts?.encoding === 'buffer' ? Bytes.from(x, 'base64') : Bytes.from(x, 'base64').toString()
      cb(code === 0 ? null : Object.assign(Error('command failed'), { code }), output(stdout), output(stderr))
    } catch (e) {
      cb(e, Bytes.alloc(0), Bytes.alloc(0))
    }
  })
  return {
    stdin: {
      on() {},
      end(v) {
        input = v
      },
    },
  }
}
export const promisify =
  (f) =>
  (...args) =>
    new Promise((ok, no) => f(...args, (e, stdout, stderr) => (e ? no(e) : ok({ stdout, stderr }))))
export function createConnection({ path }) {
  const socket = new EventEmitter()
  socket.unref = () => {}
  socket.destroy = (err) =>
    queueMicrotask(() => {
      if (err) socket.emit('error', err)
      socket.emit('close')
    })
  socket.end = (body, cb) => process.kudeNative('pipe', { path, body }).then(() => cb(), cb)
  process.kudeNative('pipe', { path }).then(
    () => socket.emit('connect'),
    (err) => socket.destroy(err),
  )
  return socket
}
const drivers = new Map()
let serial = 0
globalThis.onDriver = ({ driverReply, payload }) => {
  const handle = drivers.get(driverReply)
  if (!handle) return
  if (payload) handle.emit('message', payload)
  else {
    handle.disconnect()
    handle.emit('exit')
  }
}
export function fork() {
  const id = ++serial,
    handle = new EventEmitter()
  const post = (payload) => __emit(JSON.stringify({ event: 'driver', id, payload }))
  drivers.set(id, handle)
  handle.connected = true
  handle.send = (payload, cb) => {
    if (handle.connected) {
      post(payload)
      cb?.()
    } else cb?.(Error('disconnected'))
  }
  handle.disconnect = handle.kill = () => {
    drivers.delete(id)
    handle.connected = false
    post(null)
  }
  return handle
}
export class WebSocket {
  constructor() {
    throw Error('请使用原生会话接入')
  }
}

export const connect = createConnection
export const timingSafeEqual = (a, b) => host('equal', base64(a), base64(b))
