import { lstat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { dirname } from 'node:path'

// The caller runs inside the *receiving* Claude session. Never discover other
// people's pipes, fetch credentials, or accept an address via a gateway call.
const windows = process.platform === 'win32'
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const localPipe = /^\\\\\.\\pipe\\LOCAL\\cc-msg-[a-f0-9]{32}$/i
const localSocket = /^\/(?:[^/]+\/)*cc-socks(?:-\d+)?\/[a-zA-Z0-9_-]+\.sock$/
const unavailable = 'Claude Code 会话收信通道不可用，请在原会话用 /status 核对 Peer address'

function validPath(path) {
  if (typeof path !== 'string' || /[\u0000-\u001f\u007f]/.test(path)) return false
  if (windows) return localPipe.test(path)
  return (
    Buffer.byteLength(path) < 104 &&
    localSocket.test(path) &&
    !path.split('/').some((part) => part === '..' || part === '.')
  )
}

async function writePipe(path, payload) {
  if (process.kudeNative) return process.kudeNative('pipe', { path, body: payload })
  // Use only local IPC. No URI parser, shell, address fallback or retries.
  if (!windows) {
    const [folder, endpoint] = await Promise.all([lstat(dirname(path)), lstat(path)])
    const uid = process.getuid()
    if (
      !folder.isDirectory() ||
      folder.uid !== uid ||
      folder.mode & 0o022 ||
      !endpoint.isSocket() ||
      endpoint.uid !== uid
    )
      throw Error(unavailable)
  }
  await new Promise((resolve, reject) => {
    const socket = createConnection({ path })
    const timer = setTimeout(() => socket.destroy(Error(unavailable)), 1800)
    socket.once('close', () => {
      clearTimeout(timer)
      // Settle even if the peer closed before connect/write completion.
      reject(Error(unavailable))
    })
    socket.once('error', reject)
    socket.once('connect', () => {
      if (!payload) {
        // A probe must not send even an auth line. Reachable does not imply
        // that Claude Code will allow this message, read it or reply.
        socket.destroy()
        resolve()
        return
      }
      socket.end(payload, (error) => {
        if (error) reject(error)
        else resolve()
        socket.unref()
        timer.unref()
      })
    })
  })
}

export function createClaudeLive(env = process.env) {
  const id = env.CLAUDE_CODE_SESSION_ID
  const path = env.CLAUDE_CODE_MESSAGING_SOCKET
  const token = env.CLAUDE_CODE_MESSAGING_TOKEN
  if (typeof id !== 'string' || !uuid.test(id) || !validPath(path)) throw Error(unavailable)
  if (typeof token !== 'string' || !token || token.length > 1024 || /[\s\u0000-\u001f\u007f]/.test(token))
    throw Error('当前会话没有可用的 Claude Code 收信授权，请在原会话中重新配对')
  return {
    hint: id.slice(-8).toLowerCase(),
    fingerprintSource: id.toLowerCase(),
    canObserve: true,
    async probe() {
      try {
        await writePipe(path)
        return true
      } catch {
        return false
      }
    },
    async send(text) {
      // The notice builder supplies the fixed template and optional local
      // batch ID. No sender name, cross-session envelope or message body.
      if (
        typeof text !== 'string' ||
        !text.startsWith('Kude 本机收信提醒。') ||
        text.length > 1600 ||
        /[\u0000-\u001f\u007f\u2028\u2029]/.test(text)
      )
        throw Error('无效的本机会话提醒')
      const auth = JSON.stringify({ type: 'auth', token })
      const message = JSON.stringify({ type: 'user', message: { role: 'user', content: text } })
      try {
        await writePipe(path, auth + '\n' + message + '\n')
      } catch {
        throw Error(unavailable)
      }
    },
  }
}
