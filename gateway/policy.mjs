import { EventEmitter } from './capabilities.mjs'
import { isAbsolute } from 'node:path'
import { createLauncher } from '../desktop/launcher.mjs'
import { useDesktopBridge } from './binding.mjs'
import { useDesktopRelay } from '../relay/client.mjs'
import { openGateway } from './index.mjs'
import { plugins } from './plugins.mjs'
const dir = process.env.TANDEM_HOME
const desktopPort = process.port
useDesktopBridge(process.execPath)
const active = new Map(),
  pending = new Map()
let serial = 0,
  stopping = false,
  gateway
const notify = (msg) => __emit(JSON.stringify(msg))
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
    this.write('connect', { url, auth: options.headers.Authorization })
  }
  write(op, fields) {
    notify({ event: 'relaySocket', socket: this.socket, op, ...fields })
  }
  send(text) {
    this.bufferedAmount += Buffer.byteLength(text)
    this.write('send', { text })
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
  if (stopping) throw Error('桌面已退出')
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
process.kudeNative = request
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
  migrate: (db) => Promise.reject(Error('旧版数据需要先通过旧版客户端转换')),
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
globalThis.dispatchEventFromRust = (data) => {
  if (data.driverReply) return globalThis.onDriver(data)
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
          if (process.env.TANDEM_SMOKE) console.error(error.message, error.stack)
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
        if (data.method === 'shutdown' && !result) globalThis.finished = true
      },
      () => {
        notify({ id, error: '本机 Kude 无法完成此操作' })
        if (stopping) globalThis.finished = true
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
}
async function start() {
  if (desktopPort) useDesktopRelay((params) => request('relayHttp', params), DesktopSocket)
  gateway = await openGateway({
    dir,
    tauri: true,
    desktopPort,
    sessionRegistry: desktopPort ? (params) => request('registeredHost', params) : undefined,
    desktopRevision: (revision) => notify({ event: 'revision', revision }),
    desktopStore: desktopPort ? request : undefined,
    desktopInstance: desktopPort ? process.instance : undefined,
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
}
start().catch((e) => {
  if (process.env.TANDEM_SMOKE) console.error('startup', e.message, e.stack)
  notify({ event: 'error', code: e.code, message: '无法初始化本地协作数据。请检查目录权限和凭据。' })
  globalThis.finished = true
})
