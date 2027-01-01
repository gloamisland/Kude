import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { sharedGit, sharedRefs } from './resources.mjs'
import { createBox } from './box.mjs'

// Local projects do not use the relay. Resolve ws from this package only
// when a team connection is opened, without changing the synchronous API.
const require = createRequire(import.meta.url)

export function teamLibrary({ url, token }, input) {
  return post(baseUrl(url), 'library', input, token)
}
const errors = {
  document_conflict: '资料已有新版本，请对照最新内容后再保存。',
  invalid_document: '请检查标题和正文。正文上限为 48 KB。',
  document_readonly: '这是外部只读资料，请在来源目录修改。',
  library_unavailable: '资料文件不可用，请联系服务管理员。',
  document_missing: '没有找到这份资料。',
  library_full: '资料库已达容量上限。',
  transfer_inactive: '移交请求已失效，请在项目设置中重新核对。',
  transfer_pending: '已有待确认的移交，请先撤回或等待对方处理。',
  invite_inactive: '邀请已失效或已使用，请刷新记录。如果对方已加入，请在成员列表中管理。',
  not_found: '当前团队服务不支持这项操作，请联系部署者更新 Kude Relay。',
  invalid_pairing: '配对码无效或已过期，请核对两台设备的编号后重试',
  already_linked: '该设备已有归属，请先在那台设备上解除关联',
  last_admin: '项目至少需要一位管理员。请先将另一名成员设为管理员。',
  last_device: '这是该成员的最后一台设备，请先添加新设备。',
  identity_changed: '成员权限已变化，请重新打开成员列表核对。',
  invalid_device_code: '配对码或恢复密钥已失效，请核对项目地址和凭据。',
  confirm_admin: '当前身份具有管理员权限，请重新确认。',
  invalid_invite: '邀请码无效、已使用或已过期',
  forbidden: '当前设备没有执行此操作的权限',
  invalid_admin_key: '服务端创建项目密钥错误',
  unauthorized: '设备凭据无效或已撤销',
  bad_request: '请检查项目、成员、空间与 Agent 配置',
  project_exists: '该项目已经注册到此服务',
  invalid_space: '未获得该协作空间的访问权限',
  not_routable: '双方未接入同一空间',
  identity_conflict: '该 Agent 地址已被另一位成员使用',
  space_exists: '协作空间标识冲突',
  space_name_exists: '同名空间已存在，请查看空间列表或更换名称',
  too_large: '消息超出大小限制',
  project_full: '项目已达到容量上限',
  offline: '对方设备离线',
  space_interrupted: '未收到团队空间的创建确认。请在重连后检查空间列表，再决定是否重试',
  rate_limit: '请求过于频繁，请稍后重试',
  too_many_invites: '待使用的邀请已达上限，请在邀请记录中撤销不再需要的邀请',
  unknown_member: '找不到该成员',
  invalid_git: '请检查共享仓库地址与分支',
  invalid_refs: '请检查共享文件路径',
  refs_forbidden: '需要空间创建者或项目管理员来共享关联资料',
  refs_changed: '空间关联资料已变化。已保留本次选择，请核对最新列表后再保存。',
}
function relayError(code) {
  return Object.assign(new Error(errors[code] || '协作服务请求失败'), { code })
}
function baseUrl(input) {
  let url
  try {
    url = new URL(input)
  } catch {
    throw new Error('请输入完整的协作服务地址')
  }
  if (url.username || url.password || url.search || url.hash)
    throw new Error('协作地址不能包含凭据、参数和片段')
  if (url.protocol === 'ws:') url.protocol = 'http:'
  if (url.protocol === 'wss:') url.protocol = 'https:'
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('远程协作服务请使用 HTTPS 或 WSS 地址')
  }
  return url.href.replace(/\/+$/, '')
}

// Only show known categories. Transport errors can contain URLs or credentials.
function transportError(err) {
  const code = err?.cause?.code || err?.code
  let hint = '请检查地址、证书和网络'
  if (code === 'ECONNREFUSED') hint = '连接被拒绝，请检查服务是否启动及端口是否正确'
  else if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) hint = '无法解析主机名，请检查域名和 DNS'
  else if (['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE'].includes(code))
    hint = '连接意外中断，请检查网络和反向代理'
  else if (err?.name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(code))
    hint = '连接超时，请检查网络和服务状态'
  else if (
    /^(CERT_|ERR_TLS_CERT_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_ISSUER_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_)/.test(
      code,
    )
  )
    hint = '证书验证失败，请核对域名、证书有效期和信任链'
  return new Error('无法连接协作服务，' + hint)
}

// The private desktop worker has one native transport for its lifetime.
// Standalone web gateways and relay tools run without the desktop process.
let desktopSocket, desktopPost
export function useDesktopRelay(send, Socket) {
  if (desktopPost || typeof send !== 'function') throw Error('无效的桌面中继配置')
  desktopPost = send
  desktopSocket = Socket
}

async function post(url, endpoint, input, token, inspect) {
  if (desktopPost) {
    const result = await desktopPost({ url, endpoint, input, token })
    if (result.transport === 'RESPONSE') throw new Error('服务响应异常，请核对协作服务地址')
    if (result.transport) throw transportError({ code: result.transport })
    if (!result.ok) throw relayError(result.value?.error)
    inspect?.(new Headers(result.recovery ? { 'X-Enrollment-Recovery': '1' } : {}))
    return result.value
  }
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = 'Bearer ' + token
  const res = await fetch(url + '/v1/' + endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
    redirect: 'error',
    signal: AbortSignal.timeout(12_000),
  }).catch((err) => {
    throw transportError(err)
  })
  let value
  try {
    value = await res.json()
  } catch {
    throw new Error('服务响应异常，请核对协作服务地址')
  }
  if (!res.ok) throw relayError(value?.error)
  inspect?.(res.headers)
  return value
}

function directoryData(value) {
  const spaces = value.spaces.map((s) => ({
    ...publicSpace(s),
    refs: sharedRefs(s.refs ?? []),
    canEditRefs: !!s.canEditRefs,
    supportsExpectedRefs: s.supportsExpectedRefs === true,
  }))
  return { spaces, git: sharedGit(value.git ?? null) }
}
export const relayAddress = baseUrl
export async function createProject({ url, projectId, name, owner, spaces = [], adminKey, adminToken }) {
  const base = baseUrl(url)
  const result = await post(base, 'projects', {
    projectId,
    name,
    owner,
    spaces: spaces.map(publicSpace),
    adminKey,
    adminTokenHash: adminToken && createHash('sha256').update(adminToken).digest('hex'),
  })
  if (adminToken && result?.clientCredential === true) result.token = adminToken
  if (result?.projectId !== projectId || !result.token || !Array.isArray(result.spaces)) throw relayError()
  return { ...result, ...directoryData(result), url: base }
}
export async function resumeProject({ url, projectId, name, owner, spaces, adminToken }) {
  const base = baseUrl(url)
  const result = await post(
    base,
    'projects/resume',
    { projectId, name, owner, spaces: spaces.map(publicSpace) },
    adminToken,
  )
  if (
    result?.projectId !== projectId ||
    result.owner !== owner ||
    result.name !== name ||
    result.isAdmin !== true ||
    !result.memberId ||
    !Array.isArray(result.spaces) ||
    spaces.some((s) => !result.spaces.some((r) => r.id === s.id))
  )
    throw relayError('forbidden')
  return { ...result, ...directoryData(result), token: adminToken, url: base }
}
export async function checkInvite({ url, invite, details = false }) {
  let recovery = false
  const result = await post(
    baseUrl(url),
    'invites/check',
    { invite: invite?.trim() },
    undefined,
    (headers) => {
      recovery = headers.get('X-Enrollment-Recovery') === '1'
    },
  )
  if (typeof result?.projectId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(result.projectId))
    throw relayError()
  return details
    ? { projectId: result.projectId, recovery, ...(result.kind ? { kind: result.kind } : {}) }
    : result.projectId
}
export async function joinProject({ url, invite, owner, projectId, memberToken, intent, deviceLabel }) {
  const base = baseUrl(url)
  const memberTokenHash = memberToken && createHash('sha256').update(memberToken).digest('hex')
  const result = await post(base, 'join', {
    invite: invite?.trim(),
    owner,
    projectId,
    memberTokenHash,
    intent,
    deviceLabel,
  })
  // Older relays issue their own token. Never replace it with the candidate.
  if (result && !result.token && memberToken) result.token = memberToken
  if (!result?.projectId || !result.token || !Array.isArray(result.spaces)) throw relayError()
  if (projectId !== undefined && projectId !== result.projectId) throw relayError('invalid_invite')
  return { ...result, ...directoryData(result), url: base }
}
export async function recoverMembership({ url, owner, projectId, memberToken, device }) {
  const base = baseUrl(url)
  const result = await post(base, 'membership', {}, memberToken)
  if (
    result?.projectId !== projectId ||
    (!device && (result.owner !== owner || result.isAdmin !== false)) ||
    (device && !result.identityId) ||
    !result.memberId ||
    !Array.isArray(result.spaces)
  )
    throw relayError('unauthorized')
  return { ...result, ...directoryData(result), url: base, token: memberToken }
}
export async function createInvite({ url, token }) {
  return (await post(baseUrl(url), 'invites', {}, token)).invite
}
export async function manageInvites({ url, token }, action, id) {
  const endpoint = { listInvites: 'list', cancelInvite: 'revoke', replaceInvite: 'replace' }[action]
  if (!endpoint || typeof endpoint !== 'string') throw relayError('bad_request')
  return post(baseUrl(url), 'invites/' + endpoint, { id }, token)
}
export async function transferAdmin({ url, token, memberId }, { mode, id, targetId }) {
  return post(baseUrl(url), 'admin/transfer', { memberId, mode, id, targetId }, token)
}
export async function manageIdentity({ url, token, memberId }, { mode, targetId, identityId, confirmAdmin }) {
  return post(baseUrl(url), 'identity', { memberId, mode, targetId, identityId, confirmAdmin }, token)
}
export async function linkDevice({ url, token, memberId }, { mode, targetId, code }) {
  return post(baseUrl(url), 'device/link', { memberId, mode, targetId, code }, token)
}
export async function labelDevice({ url, token, memberId }, label) {
  return post(baseUrl(url), 'device/label', { memberId, label }, token)
}
export async function revokeMember({ url, token }, memberId) {
  return post(baseUrl(url), 'revoke', { memberId }, token)
}
export async function listMembers({ url, token }) {
  return (await post(baseUrl(url), 'members', {}, token)).members
}
export async function publishGit({ url, token }, git) {
  return post(baseUrl(url), 'git', { git: sharedGit(git) }, token)
}
export async function publishRefs({ url, token }, spaceId, refs, expectedRefs) {
  const payload = { spaceId, refs: sharedRefs(refs) }
  if (expectedRefs === undefined) return post(baseUrl(url), 'refs', payload, token)
  // A 0.8 relay silently ignores unknown payload keys on /refs. Use a
  // distinct endpoint and never downgrade a failed conditional write.
  return post(baseUrl(url), 'refs/compare', { ...payload, expectedRefs: sharedRefs(expectedRefs) }, token)
}

// Explicit allowlist. Do not spread local session records into the shared directory.
function publicAgents(agents) {
  // Registration replaces this member's whole directory. Omitting an
  // unassigned profile withdraws its fields while retaining its reserved ID.
  return agents
    .filter((a) => a.host === 'Human' || a.spaceIds.length > 0)
    .map(({ id, name, online, paused, spaceIds, role, host }) => ({
      id,
      name,
      online: !!online && paused !== true,
      ...(paused === true && host !== 'Human' ? { paused: true } : {}),
      spaceIds,
      role,
      host: host === 'Human' ? 'Human' : 'Other',
    }))
}
function publicSpace({ id, name, description, memberIds }) {
  return { id, name, description, memberIds }
}

export function connectRelay({
  credentials,
  channel = createBox(credentials),
  agents = [],
  onRoster,
  onMembers,
  onTransfer,
  onSpaces,
  onGit,
  onMessage,
  onStatus,
  onError,
}) {
  const { projectId, memberId, token } = credentials
  const url = baseUrl(credentials.url).replace(/^http/, 'ws') + '/v1/connect'
  const WebSocket = desktopSocket ?? require('ws').WebSocket
  let local = publicAgents(agents)
  let announced = []
  let peers = [],
    members = []
  let closed = false,
    connected = false,
    state,
    ws,
    retry,
    directoryTimer,
    watchdog
  let attempts = 0
  // Leave headroom for joins and roster updates under the relay's 240/10s cap.
  // Never buffer app messages in this connection. A false return keeps them
  // in the gateway's durable queue, which can replay after reconnect.
  let tokens = 24,
    refill = performance.now(),
    registeredAt = [],
    registration
  const pending = new Map()
  function writeSpace(call) {
    call.sent = write({ op: 'space', space: call.space })
    return call.sent
  }
  // A desktop command waits for the relay's result. The lower-level createSpace
  // API can still queue unconfirmed registration metadata across reconnects.
  function settleSpace(id, error) {
    const call = pending.get(id)
    if (!call) return
    pending.delete(id)
    clearTimeout(call.timer)
    if (error) call.reject?.(error)
    else call.resolve?.()
  }
  function interruptCreates() {
    for (const [id, call] of pending) if (call.reject) settleSpace(id, relayError('space_interrupted'))
  }
  const report = (error) => {
    try {
      onError?.(error)
    } catch {}
  }
  function emit(fn, value) {
    try {
      Promise.resolve(fn?.(value)).catch(report)
    } catch (error) {
      report(error)
    }
  }
  function status(next) {
    if (state === next) return
    state = next
    emit(onStatus, next)
  }
  function touch() {
    clearTimeout(watchdog)
    watchdog = setTimeout(() => ws.terminate(), 55_000)
    watchdog.unref()
  }
  function write(frame) {
    if (closed || ws?.readyState !== WebSocket.OPEN || ws.bufferedAmount > 1024 * 1024) return false
    if (frame.op === 'route') {
      const now = performance.now()
      tokens = Math.min(24, tokens + (now - refill) * 0.016)
      refill = now
      if (tokens < 1) return false
      tokens--
    }
    const serialized = JSON.stringify(frame)
    const limit = frame.op === 'route' ? 96 * 1024 : 128 * 1024
    if (Buffer.byteLength(serialized) > limit) {
      report(relayError('too_large'))
      return false
    }
    ws.send(serialized)
    return true
  }
  function register() {
    clearTimeout(registration)
    if (closed || ws?.readyState !== WebSocket.OPEN) return
    const now = performance.now()
    registeredAt = registeredAt.filter((at) => now - at < 10050)
    if (registeredAt.length >= 22) {
      registration = setTimeout(register, Math.ceil(10051 - (now - registeredAt[0])))
      registration.unref()
      return
    }
    if (write({ op: 'register', agents: local, boxKey: channel.key })) registeredAt.push(now)
    else if (ws.bufferedAmount > 1024 * 1024) {
      registration = setTimeout(register, 300)
      registration.unref()
    }
  }
  function unauthorized(reason = 'unauthorized') {
    closed = true
    connected = false
    interruptCreates()
    clearTimeout(registration)
    peers = []
    members = []
    emit(onRoster, [])
    emit(onMembers, [])
    status(reason)
  }
  function offline() {
    // A failed handshake has no authoritative roster. The gateway can still
    // address a queued message to a peer it knew before this process started.
    if (connected) {
      connected = false
      peers = peers.map((a) => ({ ...a, online: false, gatewayOnline: false }))
      members = members.map((m) => ({ ...m, gatewayOnline: false }))
      emit(onRoster, structuredClone(peers))
      emit(onMembers, structuredClone(members))
    }
    status('offline')
  }

  function open() {
    let retryAfter = 0
    if (closed) return
    status('connecting')
    if (closed) return
    ws = new WebSocket(url, {
      headers: { Authorization: 'Bearer ' + token },
      handshakeTimeout: 10_000,
      maxPayload: 4 * 1024 * 1024,
      followRedirects: false,
      perMessageDeflate: false,
    })
    ws.on('open', () => {
      if (closed) return
      directoryTimer = setTimeout(() => {
        if (closed || connected) return
        report(new Error('等待项目成员列表超时，请检查协作服务和代理配置'))
        ws.terminate()
      }, 15000)
      directoryTimer.unref()
      touch()
      registeredAt = []
      tokens = 24
      refill = performance.now()
      for (const call of pending.values()) writeSpace(call)
      register()
    })
    ws.on('ping', touch)
    ws.on('error', (err) => {
      if (!closed && err.code) report(transportError(err))
    })
    ws.on('unexpected-response', (_req, res) => {
      if (closed) return res.destroy()
      if (res.statusCode === 429) {
        const seconds = Number(res.headers?.['retry-after'])
        retryAfter = (Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(seconds, 300) : 15) * 1000
        report(new Error('团队服务暂时限制连接，Kude 将稍后自动重连。'))
      } else if (res.statusCode === 401 || res.statusCode === 403) {
        unauthorized()
      } else {
        report(new Error('协作服务未建立实时连接，请检查服务地址和代理的 WebSocket 配置'))
      }
      res.resume()
      ws.terminate()
    })
    ws.on('message', (bytes) => {
      if (closed) return
      touch()
      let frame
      try {
        frame = JSON.parse(bytes)
      } catch {
        ws.terminate()
        return
      }
      switch (frame?.op) {
        case 'directory':
          if (
            frame.projectId !== projectId ||
            frame.memberId !== memberId ||
            ![frame.spaces, frame.members, frame.agents].every(Array.isArray)
          )
            return ws.terminate()
          if (frame.agents.some((a) => !a || typeof a !== 'object' || !Array.isArray(a.spaceIds)))
            return ws.terminate()
          peers = frame.agents.map((a) => ({
            ...a,
            host: a.host === 'Human' ? 'Human' : 'Other',
            paused: a.paused === true,
            online: a.paused !== true && a.online === true,
          }))
          try {
            announced = frame.members
            members = channel.update(announced)
          } catch (error) {
            connected = false
            report(error)
            return ws.terminate()
          }
          clearTimeout(directoryTimer)
          attempts = 0
          connected = true
          try {
            const { spaces, git } = directoryData(frame)
            emit(onSpaces, spaces)
            emit(onGit, git)
          } catch (error) {
            report(error)
            ws.terminate()
            return
          }
          emit(onTransfer, frame.adminTransfer || null)
          emit(onMembers, structuredClone(members))
          emit(onRoster, structuredClone(peers))
          status('online')
          break
        case 'route': {
          if (!connected || frame.data?.projectId !== projectId) return
          if (members.some((m) => m.id === frame.data.memberId && m.protection === 'unverified')) return
          const msg = channel.open(frame.data)
          if (!msg) return report(Error('未能验证消息，已拒收。请在项目设置中核对设备指纹。'))
          const target = local.find((a) => a.id === msg.to)
          const sender = peers.find((a) => a.id === msg.from && a.memberId === msg.memberId)
          if (target?.spaceIds.includes(msg.spaceId) && sender?.spaceIds.includes(msg.spaceId))
            emit(onMessage, msg)
          break
        }
        case 'created':
          settleSpace(frame.id)
          break
        case 'error':
          // v1 processes space requests synchronously in WebSocket order.
          // Successful responses carry an id; older failures carry only the action.
          if (frame.action === 'space') {
            for (const [id, call] of pending) {
              if (!call.sent) continue
              settleSpace(id, relayError(frame.code))
              // Confirmed creates surface their error in the requesting
              // dialog. Do not leave a stale connection warning in settings.
              if (call.reject) return
              break
            }
          }
          report(relayError(frame.code))
          if (frame.action === 'register') offline()
          break
      }
    })
    ws.on('close', (code) => {
      clearTimeout(directoryTimer)
      clearTimeout(watchdog)
      clearTimeout(registration)
      interruptCreates()
      if (closed) return
      if (code === 4003 || code === 4009) {
        unauthorized(code === 4009 ? 'replaced' : 'unauthorized')
        return
      }
      offline()
      if (closed) return
      const delay =
        Math.max(retryAfter, Math.min(15_000, 400 * 2 ** Math.min(attempts++, 6))) + Math.random() * 200
      retry = setTimeout(open, delay)
      retry.unref()
    })
  }
  // Callers can safely store the returned handle before the initial callbacks.
  queueMicrotask(open)
  return {
    get status() {
      return state
    },
    get directoryReady() {
      return connected && !closed
    },
    allows: (id) => channel.allows(id),
    protection: (id) => members.find((m) => m.id === id)?.protection,
    deviceTrust(d) {
      if (closed || !connected) throw Error('请先连接团队服务')
      channel.control(d, members)
      members = channel.update(announced)
      emit(onMembers, structuredClone(members))
      emit(onRoster, structuredClone(peers))
      return { ok: true }
    },
    send(data) {
      if (!connected) return false
      const source = local.find((a) => a.id === data.from)
      const peer = peers.find((a) => a.id === data.to)
      if (
        !source?.spaceIds.includes(data.spaceId) ||
        !peer?.gatewayOnline ||
        !peer.spaceIds.includes(data.spaceId)
      )
        return false
      const encrypted = channel.seal(peer.memberId, data)
      return !!encrypted && write({ op: 'route', data: encrypted })
    },
    updateAgents(next) {
      const fresh = publicAgents(next)
      if (JSON.stringify(fresh) === JSON.stringify(local)) return
      local = fresh
      register()
    },
    createSpace(value) {
      if (closed) return false
      const space = publicSpace(value)
      if (pending.has(space.id)) return false
      const call = { space }
      pending.set(space.id, call)
      return writeSpace(call)
    },
    async createSpaceConfirmed(value) {
      const space = publicSpace(value)
      if (pending.has(space.id)) throw relayError('space_exists')
      if (!connected || !write({ op: 'space', space })) throw relayError('space_interrupted')
      return new Promise((resolve, reject) => {
        // Drop the connection on timeout to avoid misattributing a late error
        // to another request. Reconnection restores the authoritative directory.
        const timer = setTimeout(() => ws.terminate(), 12000)
        timer.unref()
        pending.set(space.id, { space, resolve, reject, timer, sent: true })
      })
    },
    close() {
      closed = true
      connected = false
      interruptCreates()
      clearTimeout(retry)
      clearTimeout(directoryTimer)
      clearTimeout(watchdog)
      clearTimeout(registration)
      ws?.terminate()
    },
  }
}
