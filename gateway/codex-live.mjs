import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { statSync } from 'node:fs'
import { isAbsolute, basename } from 'node:path'
import { WebSocket } from 'ws'
import { findQueueExecutable, threadFrom } from './notice-bridge.mjs'

const run = promisify(execFile)

// A separately configured loopback connection is optional. Never start an app
// server, discover endpoints, load a thread or request any conversation data.
function isLoaded(address, thread) {
  if (process.kudeNative) return process.kudeNative('loadedThread', {address, thread})
  return new Promise((resolve) => {
    const socket = new WebSocket(address, { maxPayload: 1024 * 1024, perMessageDeflate: false })
    const timer = setTimeout(() => finish(false), 3000)
    function finish(value) {
      clearTimeout(timer)
      resolve(value)
      socket.terminate()
    }
    let id = 0
    const request = (method, params) => socket.send(JSON.stringify({ id: ++id, method, params }))
    socket.on('error', () => finish(false))
    socket.on('close', () => {
      clearTimeout(timer)
      resolve(false)
    })
    socket.on('open', () => {
      request('initialize', { clientInfo: { name: 'workspace_live_probe', version: '1' } })
    })
    socket.on('message', (bytes) => {
      try {
        const response = JSON.parse(bytes)
        if (response.id !== id || response.method) return
        const { result } = response
        if (!result) return finish(false)
        if (id === 1) {
          socket.send(JSON.stringify({ method: 'initialized', params: {} }))
          request('thread/loaded/list', { limit: 100 })
          return
        }
        if (!Array.isArray(result.data)) return finish(false)
        if (result.data.includes(thread)) return finish(true)
        if (!result.nextCursor || id >= 17) return finish(false)
        request('thread/loaded/list', { limit: 100, cursor: result.nextCursor })
      } catch {
        finish(false)
      }
    })
  })
}

export function createCodexLive(env = process.env) {
  const thread = threadFrom({ threadId: env.CODEX_THREAD_ID })
  if (!thread) throw Error('请在要接入的 Codex 原会话内运行命令，无法核对线程')
  const address = env.TANDEM_CODEX_APP_SERVER || ''
  if (
    address &&
    (!/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(address) || Number(address.split(':')[2]) > 65535)
  )
    throw Error('仅支持明确指定的本机 Codex App Server，格式为 ws://127.0.0.1:端口')
  const native = env.CODEX_APP_RUNTIME_CLI_PATH
  const local =
    typeof native === 'string' &&
    isAbsolute(native) &&
    (process.platform === 'win32'
      ? /^[a-z]:[\\/]/i.test(native) && basename(native).toLowerCase() === 'codex.exe'
      : basename(native) === 'codex')
  const program = local ? native : findQueueExecutable(env.PATH ?? env.Path ?? '')
  const parent = env.CODEX_MCP_PARENT_PID
  // Desktop commands can inherit both fields without a control socket.
  // Queuing from such a command is opt-in. It is never a presence check.
  const canQueue = !address && local && /^[1-9]\d{0,9}$/.test(parent || '') && Number(parent) <= 0x7fffffff
  const childEnv = Object.fromEntries(
    Object.entries(env).filter(([k]) =>
      /^(PATH|PATHEXT|COMSPEC|SYSTEMROOT|WINDIR|SYSTEMDRIVE|OS|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|TMPDIR|TEMP|TMP|CODEX_HOME|LANG|LC_ALL|HTTP_PROXY|HTTPS_PROXY|NO_PROXY)$/i.test(
        k,
      ),
    ),
  )

  async function probe() {
    if (parent !== undefined) {
      if (!/^[1-9]\d{0,9}$/.test(parent) || Number(parent) > 0x7fffffff) return false
      try {
        process.kill(Number(parent), 0)
      } catch (error) {
        // A restricted Windows shell may not be allowed to query its parent.
        if (error.code !== 'EPERM') return false
      }
    }
    try {
      if (!program || !statSync(program, { throwIfNoEntry: false })?.isFile()) return false
    } catch {
      return false
    }
    // Without a verified server endpoint this only checks local capabilities.
    return address ? isLoaded(address, thread) : true
  }

  return {
    fingerprintSource: thread,
    hint: thread.slice(-8),
    canObserve: !!address,
    canQueue,
    probe,
    // Only a trusted local prompt template belongs here. Never supply peer
    // text, shell commands from a message, or a --resume argument.
    async send(text) {
      if (
        typeof text !== 'string' ||
        !text.startsWith('Kude 本机收信提醒。') ||
        text.length > 1600 ||
        /[\u0000-\u001f\u007f\u2028\u2029]/.test(text)
      )
        throw Error('无效的 Codex 提醒')
      if ((!address && !canQueue) || !(await probe())) throw Error('无法核对当前 Codex 会话')
      const args = ['queue', '--thread', thread, '--message', text]
      if (address) args.push('--remote', address)
      try {
        await run(program, args, {
          env: childEnv,
          timeout: 8500,
          maxBuffer: 65536,
          windowsHide: true,
        })
      } catch {
        // The CLI exception includes both the target UUID and the full prompt.
        throw Error('Codex 提交结果未知，请核对原会话，不要重复提交')
      }
    },
  }
}
