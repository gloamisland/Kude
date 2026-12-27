// Standalone MCP stdio process. No server-side prompts, no host launch or resume.
import { dirname } from 'node:path'
import { NoticeBridge, threadFrom } from './notice-bridge.mjs'
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'
import { createHmac, randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'

const grant = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const lease = randomUUID()
const notices = new NoticeBridge(gateway, dirname(grant.endpoint), process.argv[3] === '--claude-channel')
process.stdin.once('end', () => notices.stop())
process.stdout.on('error', () => {
  notices.stop()
  process.stdin.destroy()
})
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
const supported = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
let timer,
  metadata,
  attachedTo,
  codexClient = false,
  firstThread,
  threadConflict = false,
  closed = false
const waits = new Map()
const transient = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'UND_ERR_SOCKET', 'ETIMEDOUT'])
function endpoint() {
  try {
    return JSON.parse(readFileSync(grant.endpoint, 'utf8'))
  } catch {
    throw Error('本地网关未就绪，请打开 Kude 后再试')
  }
}
async function gateway(action, params = {}, signal, target = endpoint()) {
  const { port, instance } = target
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('本地网关未就绪')
  // A host session can outlive the desktop. Reattach before its first call to
  // a replacement gateway, even if that gateway bound the same TCP port.
  // Never retry a tool invocation: a lost response may follow a committed send.
  if (action === 'call' && attachedTo !== (instance ?? port))
    await gateway('attach', { heartbeat: true }, signal, target)
  const request = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + grant.key },
    body: JSON.stringify({
      action,
      params,
      lease,
      codexClient,
      projectId: grant.projectId,
      agentId: grant.agentId,
    }),
    redirect: 'error',
    signal: AbortSignal.any([
      ...(signal ? [signal] : []),
      AbortSignal.timeout(action === 'call' ? 60000 : action === 'noticeWatch' ? 22000 : 4500),
    ]),
  }
  // Registering the same lease is idempotent. One transport retry shares
  // the original deadline and must never follow a replaced endpoint.
  for (let attempt = 0; ; attempt++) {
    let res
    try {
      res = await fetch('http://127.0.0.1:' + port + '/mcp', request)
      const v = await res.json()
      if (!res.ok) throw Error(v.error)
      if (action === 'attach') attachedTo = instance ?? port
      return v
    } catch (error) {
      if (request.signal.aborted) throw error
      // Node may reject fetch with a TypeError and no socket code. Never
      // classify a gateway's JSON error as a retryable transport failure.
      const transport = !res && error instanceof TypeError
      const code = transient.has(error.cause?.code) ? error.cause.code : transport ? 'FETCH' : null
      if (!code) throw error
      if (action !== 'attach' || attempt !== 0 || closed || !instance)
        throw Error('本地网关连接中断（' + code + '）。若刚发过消息，请先核对投递记录。')
      await wait(80, undefined, { signal: request.signal })
      const current = endpoint()
      if (closed || current.port !== port || current.instance !== instance || current.pid !== target.pid)
        throw Error('本地网关已变化，请重新接入')
    }
  }
}
function response(id, result, error) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result, error }) + '\n')
}
// Host metadata never comes from tool arguments. Keep the native UUID in
// this process. A keyed digest is specific to this grant, even across projects.
// This guards against accidental thread reuse, not a forged local MCP host.
function threadForCall(meta) {
  if (!codexClient || metadata.noticeHost !== 'Codex') return
  if (threadConflict) return null
  const id = threadFrom(meta)
  if (!id || (firstThread && firstThread !== id)) {
    threadConflict = true
    notices.disable()
    return null
  }
  firstThread ??= id
  const fingerprint = createHmac('sha256', grant.key).update(id).digest('hex')
  return { fingerprint, hint: id.slice(-8) }
}
async function request(m) {
  if (!m || m.id === undefined) return
  const params = m.params || {}
  try {
    if (m.method === 'ping') return response(m.id, {})
    if (m.method === 'initialize') {
      if (metadata) throw Error('已初始化，请重新建立连接')
      codexClient = params.clientInfo?.name === 'codex-mcp-client'
      metadata = await gateway('attach')
      if (!timer && !closed)
        timer = setInterval(() => gateway('attach', { heartbeat: true }).catch(() => {}), 8000)
      return response(m.id, {
        protocolVersion: supported.includes(params.protocolVersion) ? params.protocolVersion : supported[0],
        capabilities: { tools: {}, ...notices.initialize(metadata.noticeHost, params.clientInfo?.name) },
        serverInfo: { name: 'kude', version },
        instructions: metadata.instructions,
      })
    }
    if (!metadata) throw Error('请先初始化 Kude')
    if (m.method === 'tools/list') return response(m.id, { tools: metadata.tools })
    if (m.method === 'tools/call') {
      const thread = threadForCall(params._meta)
      const controller = new AbortController()
      waits.set(m.id, controller)
      try {
        const value = await gateway(
          'call',
          { name: params.name, args: params.arguments || {}, thread },
          controller.signal,
        )
        if (controller.signal.aborted) return
        if (threadConflict) throw Error('Codex 线程无法核对，请退出当前连接后重新接入原线程')
        notices.tool(params._meta)
        return response(m.id, { content: [{ type: 'text', text: JSON.stringify(value) }] })
      } catch (e) {
        if (controller.signal.aborted) return
        return response(m.id, { isError: true, content: [{ type: 'text', text: e.message }] })
      } finally {
        waits.delete(m.id)
      }
    }
    return response(m.id, undefined, { code: -32601, message: 'Method not found' })
  } catch (e) {
    return response(m.id, undefined, { code: -32000, message: e.message })
  }
}
async function close() {
  if (closed) return
  closed = true
  notices.stop()
  clearInterval(timer)
  for (const pending of waits.values()) pending.abort()
  if (metadata) await gateway('detach').catch(() => {})
}
process.on('SIGTERM', () => close().finally(() => process.exit(0)))
process.on('SIGINT', () => close().finally(() => process.exit(0)))
for await (const line of lines) {
  try {
    const rpc = JSON.parse(line)
    if (rpc?.method === 'notifications/initialized' && metadata) {
      notices.initialized()
    } else if (rpc?.method === 'notifications/cancelled') {
      waits.get(rpc.params?.requestId)?.abort()
    } else if (
      rpc?.method === 'tools/call' &&
      (rpc.params?.name === 'wait_for_reply' ||
        (['ask', 'check_inbox'].includes(rpc.params?.name) && rpc.params?.arguments?.waitSeconds))
    ) {
      if (waits.size >= 4 || waits.has(rpc.id))
        response(rpc.id, undefined, { code: -32000, message: '当前等待过多，稍后重试' })
      else void request(rpc)
    } else await request(rpc)
  } catch {
    response(null, undefined, { code: -32700, message: 'Parse error' })
  }
}
await close()
