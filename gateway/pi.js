// Load this file in place as a Pi extension. Never read an executable, command,
// environment override or path from a project or a pending connection request.
import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync } from 'node:fs'
import { join, basename, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const bridge = fileURLToPath(new URL('./bridge.mjs', import.meta.url))
const binary = fileURLToPath(new URL('../../../Kude.exe', import.meta.url))
const resources = fileURLToPath(new URL('../../', import.meta.url))
const installed = fileURLToPath(new URL('../', import.meta.url))
const safe = (s) =>
  typeof s === 'string' && s.length <= 256 && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(s)
function read(path, id) {
  const r = JSON.parse(readFileSync(path, 'utf8'))
  if (
    r.version !== 1 ||
    !uuid.test(id) ||
    r.token !== id ||
    !uuid.test(r.id) ||
    !(r.generation === 'initial' || uuid.test(r.generation)) ||
    !safe(r.label) ||
    !Number.isSafeInteger(r.until) ||
    r.until <= Date.now() ||
    r.until > Date.now() + 300000
  )
    return
  return r
}

function profileDirectory() {
  if (process.env.TANDEM_HOME) return process.env.TANDEM_HOME
  const local = process.env.LOCALAPPDATA
  if (process.platform === 'win32' && local) {
    const file = join(local, 'Kude', 'install-location.json')
    if (existsSync(file)) {
      const { data } = JSON.parse(readFileSync(file, 'utf8'))
      if (data != null) {
        if (typeof data !== 'string' || !isAbsolute(data) || !existsSync(data))
          throw Error('Kude 数据目录不可用')
        return data
      }
    }
  }
  return join(homedir(), '.tandem')
}

export default function workspace(pi) {
  const home = profileDirectory()
  const folder = join(home, 'host-links', 'pi')
  let active,
    selecting = false,
    epoch = 0
  const disconnect = () => {
    epoch++
    if (active) pi.unregisterMcpServer(active)
    active = undefined
  }
  pi.on('session_shutdown', disconnect)
  pi.registerCommand('workspace', {
    description: '为当前 Pi 会话连接项目工具，或断开连接',
    async handler(_args, ctx) {
      if (!ctx.hasUI || selecting) return
      const warn = (text) => ctx.ui.notify(text, 'warning')
      if (typeof pi.registerMcpServer !== 'function' || typeof pi.unregisterMcpServer !== 'function')
        return warn('当前版本不支持会话级 MCP。请检查 Pi 版本。')
      const current = epoch
      selecting = true
      try {
        if (active) {
          if (
            (await ctx.ui.confirm('当前会话已注册项目工具', '断开当前会话的协作连接？')) &&
            current === epoch
          )
            disconnect()
          return
        }
        const desktop =
          process.platform === 'win32' && basename(installed) === 'app' && basename(resources) === 'resources'
        if (
          desktop
            ? !existsSync(binary)
            : !/^node(?:\.exe)?$/i.test(basename(process.execPath)) || !existsSync(bridge)
        )
          return warn('请从 Kude 原安装位置加载扩展。')
        const command = desktop ? binary : process.execPath
        const choices = new Map()
        for (const file of existsSync(folder) ? readdirSync(folder) : []) {
          if (!file.endsWith('.json') || !uuid.test(file.slice(0, -5))) continue
          const path = join(folder, file)
          try {
            const offer = read(path, file.slice(0, -5))
            if (offer) choices.set(offer.label + ' · ' + offer.id.slice(-8), { offer, path })
          } catch {}
        }
        if (!choices.size) return warn('请先在 Kude 的接入配置中选择「允许 Pi 接入」。')
        const pick = await ctx.ui.select('仅为当前会话加载协作工具', [...choices.keys()])
        if (current !== epoch || !choices.has(pick)) return
        const { offer, path } = choices.get(pick)
        // Claim exactly the reviewed request. A cancellation, expiry or second
        // session winning the race must not bind an alternative identity.
        const taken = path + '.' + randomUUID()
        renameSync(path, taken)
        try {
          const fresh = read(taken, offer.token)
          if (
            !fresh ||
            fresh.id !== offer.id ||
            fresh.generation !== offer.generation ||
            fresh.label !== offer.label
          )
            return warn('接入请求已变化，请重新核对。')
          const grant = join(home, 'bindings', offer.id, offer.generation, 'grant.json')
          if (!existsSync(grant)) return warn('接入配置已失效，请重新生成。')
          const name = 'workspace_' + offer.token.slice(0, 8)
          pi.registerMcpServer(name, { command, args: [desktop ? '--mcp-stdio' : bridge, grant] })
          active = name
          ctx.ui.notify('已向当前会话注册工具。请用 /mcp 和 Kude 在线状态确认连接。', 'info')
        } finally {
          try {
            unlinkSync(taken)
          } catch {}
        }
      } catch {
        warn('接入请求不可用。请检查 Kude 和 Pi 的 MCP 设置后重试。')
      } finally {
        selecting = false
      }
    },
  })
}
