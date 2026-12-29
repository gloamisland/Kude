import { EventEmitter } from 'node:events'
// Only the Rust application owns this process's anonymous pipes. The browser
// receives a single local gateway URL. It has no access to this protocol.
import { createInterface } from 'node:readline'
import { isAbsolute } from 'node:path'
import { createLauncher } from '../desktop/launcher.mjs'
import { useDesktopBridge } from './binding.mjs'
import { useDesktopRelay } from '../relay/client.mjs'
import { openGateway } from './index.mjs'
import { plugins } from './plugins.mjs'
import { migrateLegacy } from './legacy-vault.mjs'

const desktopPort = process.argv[2] === '--private-worker' ? Number(process.argv[3]) : undefined
if (desktopPort !== undefined && !/^[a-f0-9-]{36}$/.test(process.argv[4] || '')) process.exit(1)
if (
  desktopPort !== undefined &&
  !(Number.isInteger(desktopPort) && desktopPort > 1023 && desktopPort <= 65535)
)
  process.exit(1)
const active = new Map()
const dir = process.env.TANDEM_HOME
if (!dir || !isAbsolute(dir) || process.stdin.isTTY || process.stdout.isTTY) process.exit(1)
delete process.env.TANDEM_NODE
if (isAbsolute(process.env.KUDE_MCP_BINARY || '')) useDesktopBridge(process.env.KUDE_MCP_BINARY)
delete process.env.KUDE_MCP_BINARY
const local = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false })
const pending = new Map()
let serial = 0,
  stopping = false,
  orphaned = false,
  gateway
const encode = (data) => JSON.stringify(data) + '\n'
const notify = (data) => {
  if (!orphaned) process.stdout.write(encode(data))
}
// Mirror only the events and flow control used by the relay protocol.
const sockets = new Map()
let nextSocket = 0
class DesktopSocket extends EventEmitter {
  static OPEN = 1
  readyState = 0
  bufferedAmount = 0
  socket = ++nextSocket
  constructor(url, options) {
    super()
    sockets.set(this.socket, this)
    this.write('connect', {url, auth: options.headers.Authorization})
  }
  write(op, fields) {
    notify({event:'relaySocket', socket:this.socket, op, ...fields})
  }
  send(text) {
    this.bufferedAmount += Buffer.byteLength(text)
    this.write('send', {text})
  }
  dispatch(event, data) {
    if (event === 'close') return this.terminate(data)
    if (event === 'sent') {
      this.bufferedAmount = Math.max(0, this.bufferedAmount - data)
      return
    }
    if (event === 'open') this.readyState = DesktopSocket.OPEN
    this.emit(event, data)
  }
  terminate(code = 1006) {
    if (!sockets.delete(this.socket)) return
    this.readyState = 3
    this.write('close')
    queueMicrotask(() => this.emit('close', code))
  }
}
function request(method, params = {}) {
  if (stopping || orphaned) throw Error('桌面已退出')
  const id = ++serial
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => {
        pending.delete(id)
        reject(Error('桌面响应超时'))
      },
      method === 'seal' || method === 'open' ? 30000 : 300000,
    )
    pending.set(id, { resolve, reject, timer })
    notify({ id, method, params })
  })
}
const failedVault = () =>
  Object.assign(Error('无法使用 Windows 凭据保护，请用原登录账号打开 Kude。'), {
    code: 'CREDENTIAL_UNAVAILABLE',
  })
async function credential(method, value) {
  if (typeof value !== 'string' || !value || (method === 'open' && !value.startsWith('dpapi:')))
    throw failedVault()
  let reply
  try {
    reply = await request(method, { value })
  } catch {
    throw failedVault()
  }
  if (typeof reply !== 'string' || !reply || (method === 'seal' && !reply.startsWith('dpapi:')))
    throw failedVault()
  return reply
}
const vault = {
  seal: (value) => credential('seal', value),
  open: (value) => credential('open', value),
  migrate: (db) => migrateLegacy(db, dir, vault),
}
const pick = async (method) => {
  const result = await request(method)
  return typeof result === 'string' && isAbsolute(result) ? result : null
}
const yes = async (method, params) => (await request(method, params)) === true
const launch = createLauncher({
  choose: () => pick('chooseDirectory'),
  confirm: (details) => yes('confirmLaunch', details),
})
const driverInstaller = {
  choose: () => pick('chooseDriver'),
  confirm: ({ path, manifest: { label, version, transport }, sha256, projectName }) =>
    yes('confirmDriver', { path, label, version, sha256, projectName, transport }),
  confirmOpen: (label) => yes('confirmOpen', { label }),
}
function stopRequests() {
  for (const token of active.values()) token.abort()
  active.clear()
  for (const { timer, reject } of pending.values()) {
    clearTimeout(timer)
    reject(Error('Kude 正在关闭'))
  }
  pending.clear()
}
function closeInput() {
  local.close()
  process.stdin.destroy()
}
async function command({ method, params = {} }) {
  if (!gateway || stopping) throw Error('网关暂不可用')
  if (method === 'islandActivity') return gateway.islandActivity(params)
  if (method === 'islandDecision') return gateway.islandDecision(params)
  if (method === 'blocker') return gateway.updateBlocker()
  if (method === 'openDesktop') {
    await gateway.openDesktop(params.projectId, params.pluginId)
    return true
  }
  if (method === 'shutdown') {
    const reason = params.update === true ? gateway.updateBlocker() : ''
    if (reason) return reason
    stopping = true
    const done = gateway.close()
    stopRequests()
    await done
    return ''
  }
  throw Error('操作不受支持')
}
function disconnected() {
  if (orphaned) return
  orphaned = true
  if (stopping) return
  stopping = true
  stopRequests()
  closeInput()
  gateway?.close().catch(() => {
    process.exitCode = 1
  })
}
local.on('close', disconnected)
local.on('error', disconnected)
// A closed anonymous Windows pipe can report only "close" without "end".
// readline only observes the latter. Handle both sides of the actual pipe so
// an abruptly terminated parent follows the same cleanup path as a clean EOF.
process.stdin.on('close', disconnected)
process.stdin.on('error', disconnected)
process.stdout.on('close', disconnected)
process.stdout.on('error', disconnected)
process.on('SIGINT', disconnected)
process.on('SIGTERM', disconnected)
local.on('line', (line) => {
  let data
  try {
    // Rust bounds browser requests before writing the private pipe. A local
    // SQLite result (for example a full discussion) can exceed that limit.
    if (!desktopPort && line.length > 65536) return
    data = JSON.parse(line)
  } catch {
    return
  }
  if (desktopPort && Number.isSafeInteger(data?.relaySocket)) {
    sockets.get(data.relaySocket)?.dispatch(data.event, data.data)
    return
  }
  const id = data?.id
  if (!Number.isSafeInteger(id) || id < 0) return
  if (desktopPort && data.method === 'cancel') {
    active.get(id)?.abort()
    return
  }
  if (desktopPort && ['agent', 'session', 'workspace'].includes(data.method)) {
    if (stopping || !gateway) return notify({ id, error: '本机网关正在关闭' })
    const token = new AbortController()
    active.set(id, token)
    gateway
      .privateRequest(data.method, data.params, token.signal)
      .then(
        (result) => {
          if (!token.signal.aborted) notify({ id, result: result ?? { ok: true } })
        },
        (error) => {
          if (!token.signal.aborted) notify({ id, error: error.message || '操作失败' })
        },
      )
      .finally(() => active.delete(id))
    return
  }
  if (typeof data.method === 'string') {
    command(data).then(
      (result) => {
        notify({ id, result })
        if (data.method === 'shutdown' && !result) closeInput()
      },
      () => {
        notify({ id, error: '本机 Kude 无法完成此操作' })
        if (stopping) closeInput()
      },
    )
    return
  }
  const item = pending.get(id)
  if (!item) return
  pending.delete(id)
  clearTimeout(item.timer)
  if (data.error === 'CREDENTIAL_UNAVAILABLE') item.reject(failedVault())
  else if (data.error != null) item.reject(Error('桌面拒绝本次操作'))
  else item.resolve(data.result)
})
try {
  if (desktopPort) useDesktopRelay(params => request('relayHttp', params), DesktopSocket)
  gateway = await openGateway({
    dir,
    tauri: true,
    desktopPort,
    sessionRegistry: desktopPort ? (params) => request('registeredHost', params) : undefined,
    desktopRevision: (revision) => notify({event:'revision',revision}),
    desktopStore: desktopPort ? request : undefined,
    desktopInstance: desktopPort ? process.argv[4] : undefined,
    discoverHost: desktopPort
      ? (driver, ids) => request('discoverHost', { driver, ids: ids ? [...ids] : null })
      : undefined,
    vault,
    launch,
    driverInstaller,
    openProtocol: (pluginId) => yes('openProtocol', { pluginId }),
  })
  if (stopping) await gateway.close()
  else
    notify({
      event: 'ready',
      origin: gateway.origin,
      url: gateway.url,
      desktopPlugins: plugins
        .filter((p) => p.builtin && p.openSession && p.desktopUrl)
        .map((p) => ({ id: p.id, url: p.desktopUrl })),
    })
} catch (e) {
  const known = ['WORKSPACE_IN_USE', 'CREDENTIAL_UNAVAILABLE', 'LEGACY_UNAVAILABLE'].includes(e.code)
  notify({
    event: 'error',
    code: known ? e.code : 'START_FAILED',
    message: known ? e.message : '无法启动本地网关，请检查数据目录及系统权限。',
  })
  stopRequests()
  closeInput()
  process.exitCode = 1
}
