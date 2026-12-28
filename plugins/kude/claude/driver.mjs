// Claude Code's process registry is local to the current user. Only the
// sessions/ directory is involved. No transcript, account or cloud access.
// Peer protocol 1: https://code.claude.com/docs/en/cross-session-messaging
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { createClaudeLive } from '../../../gateway/claude-live.mjs'

const win = process.platform === 'win32'
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const registryName = /^([1-9]\d{0,9})\.json$/
const keyName = /^([1-9]\d{0,9})\.[\da-f]{8,128}\.key$/i
const maxKeysPerProcess = 16
const route = Symbol('Claude Code local registry')
const offline = () => Object.assign(Error('Claude Code 原会话已断开或收信通道已变化'), { code: 'OFFLINE' })

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 2147483647) return false
  try {
    process.kill(pid, 0) // existence check only
    return true
  } catch {
    return false
  }
}

function owned(stat, secret = false) {
  return win || (stat.uid === process.getuid() && !(stat.mode & (secret ? 0o077 : 0o022)))
}

async function registry(dir, selectedPid) {
  if (!dir || !isAbsolute(dir) || (win && !/^[a-z]:[\\/]/i.test(dir))) return
  const folder = join(dir, 'sessions')
  for (const path of [dir, folder]) {
    const stat = await lstat(path)
    if (!stat.isDirectory() || !owned(stat)) return
  }
  const files = await readdir(folder, { withFileTypes: true })
  const keys = new Map()
  // Index only live session records. A notification rechecks one process,
  // without probing every other session each time an inbox receives work.
  for (const item of files) {
    if (!item.isFile()) continue
    const name = registryName.exec(item.name)
    if (!name) continue
    const pid = Number(name[1])
    if (selectedPid !== undefined && selectedPid !== pid) continue
    if (alive(pid)) keys.set(pid, [])
  }
  for (const item of files) {
    if (!item.isFile()) continue
    const key = keyName.exec(item.name)
    if (!key) continue
    const list = keys.get(Number(key[1]))
    // Keep one overflow entry so discovery and delivery agree on availability.
    if (list && list.length <= maxKeysPerProcess) list.push(item.name)
  }
  return { folder, pids: [...keys.keys()], keys }
}

async function readRecord(folder, name, secret = false) {
  const file = join(folder, name)
  const stat = await lstat(file)
  if (!stat.isFile() || !owned(stat, secret) || stat.nlink !== 1 || stat.size > (secret ? 4096 : 65536))
    throw offline()
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try {
    const actual = await handle.stat()
    if (actual.dev !== stat.dev || actual.ino !== stat.ino || !owned(actual, secret)) throw offline()
    const data = Buffer.alloc(stat.size)
    const { bytesRead } = await handle.read(data, 0, data.length, 0)
    if (bytesRead !== stat.size || !bytesRead) throw offline()
    return { data: JSON.parse(data.toString('utf8')), mtime: Math.trunc(stat.mtimeMs) }
  } finally {
    await handle.close()
  }
}

function label(value, length) {
  return typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, '')
        .trim()
        .slice(0, length)
        .toWellFormed()
    : ''
}

// Validate and probe through the same constrained, local-only transport as
// an in-session helper. probe() writes no bytes and needs no peer key.
function host(record, token = 'probe-only') {
  return createClaudeLive({
    CLAUDE_CODE_SESSION_ID: record.sessionId,
    CLAUDE_CODE_MESSAGING_SOCKET: record.messagingSocketPath,
    CLAUDE_CODE_MESSAGING_TOKEN: token,
  })
}

function instance(record) {
  const { pid, sessionId, procStart, pidDomain, messagingSocketPath, peerProtocol } = record
  return JSON.stringify([pid, sessionId, procStart, pidDomain, messagingSocketPath, peerProtocol])
}

async function inspect(dir, reg, pid, ids) {
  const { data, mtime } = await readRecord(reg.folder, pid + '.json')
  if (data.pid !== pid || typeof data.sessionId !== 'string' || !uuid.test(data.sessionId)) return
  const id = data.sessionId.toLowerCase()
  if (ids && !ids.has(id)) return
  const cwd = label(data.cwd, 1024)
  const title = label(data.name, 128) || basename(cwd) || 'Claude Code · ' + id.slice(-8)
  const detail = !data.messagingSocketPath
    ? '当前会话未启用本机收信'
    : data.peerProtocol !== 1
      ? '当前版本的收信协议不受支持'
      : !reg.keys.get(pid)?.length
        ? '未找到本机收信授权'
        : reg.keys.get(pid).length > maxKeysPerProcess
          ? '本机收信授权记录过多，请在原客户端重新打开会话后再试'
          : !(await host(data).probe())
            ? '本机收信通道已断开'
            : ''
  return {
    id,
    title,
    cwd,
    updatedAt: Number.isSafeInteger(data.updatedAt) && data.updatedAt > 0 ? data.updatedAt : mtime,
    available: !detail,
    ...(data.status === 'busy' && { busy: true }),
    // Expose a state, never the text or arguments of a pending host request.
    ...(data.status === 'waiting' && data.waitingFor === 'permission prompt' && { awaitingPermission: true }),
    detail:
      detail || (data.status === 'busy' ? '忙碌中，提醒将排队' : '本机收信可用，遵循 Claude Code 审批设置'),
    [route]: { dir, pid, id, instance: instance(data) },
  }
}

export async function discoverClaude({
  dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  ids,
} = {}) {
  const reg = await registry(dir).catch(() => null)
  if (!reg) return []
  const found = new Map()
  for (let i = 0; i < reg.pids.length; i += 12) {
    const entries = await Promise.all(
      reg.pids.slice(i, i + 12).map((pid) => inspect(dir, reg, pid, ids).catch(() => null)),
    )
    for (const entry of entries) {
      if (!entry) continue
      // Two active processes claiming one UUID make its recipient ambiguous.
      const previous = found.get(entry.id)
      if (previous && previous.available && entry.available) {
        previous.available = false
        previous.detail = '同一会话已在多个进程打开，请保留一个'
        delete previous[route]
      } else if (!previous || (!previous.available && previous[route] && entry.available)) {
        found.set(entry.id, entry)
      }
    }
  }
  return [...found.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

async function selectedHost(entry) {
  const selected = entry?.[route]
  if (!entry?.available || !selected || selected.id !== entry.id) throw offline()
  const { dir, pid } = selected
  const reg = await registry(dir, pid)
  const keys = reg?.keys.get(pid)
  if (!keys?.length || keys.length > maxKeysPerProcess) throw offline()
  const current = async () => {
    const { data } = await readRecord(reg.folder, pid + '.json')
    if (data.peerProtocol !== 1 || instance(data) !== selected.instance || !alive(pid)) throw offline()
    return data
  }
  const data = await current()
  if (!(await host(data).probe())) throw offline()
  // Read only this explicitly selected recipient's peer key at send time.
  // Match its process lifetime (FILETIME on Windows, procStart elsewhere).
  // Never fall back to another PID or guess among ambiguous credentials.
  const matches = []
  for (const name of keys) {
    const { data: key } = await readRecord(reg.folder, name, true)
    const start = key.procStartFt ?? key.procStart
    if (key.pidDomain != null && key.pidDomain !== data.pidDomain) continue
    if (start != null && data.procStart != null) {
      if (String(start) !== String(data.procStart)) continue
    } else if (keys.length !== 1) continue
    if (typeof key.peerToken === 'string' && key.peerToken) matches.push(key.peerToken)
  }
  if (matches.length !== 1) throw offline()
  return host(await current(), matches[0])
}

export async function deliverClaude(entry, prompt, { signal } = {}) {
  if (signal?.aborted) throw offline()
  const recipient = await selectedHost(entry).catch(() => {
    throw offline()
  })
  if (signal?.aborted) throw offline()
  // A write can race a disconnect. Do not mark an ambiguous write OFFLINE
  // and do not retry. A completed write still is not a Claude read receipt.
  await recipient.send(prompt)
}

export default function activate({ defineDriver }) {
  const sessions=new WeakMap()
  return defineDriver({
    async discover(options={}){
      const rows=await discoverClaude(options)
      if(!options.companion || !rows.length)return rows
      const extensions=await options.companion.discover({ids:new Set(rows.map(r=>r.id)),signal:options.signal})
      const byId=new Map(extensions.map(e=>[e.id,e]))
      for(const row of rows){
        if(!row.available)continue
        const extension=byId.get(row.id)
        if(extension){
          sessions.set(row,extension)
          row.companion=true
          row.detail=extension.notificationMode==='channel'?'已连接 Kude 扩展 · Channels 模式':'已连接 Kude 扩展 · 通过 MCP 查收'
        }else row.detail='终端命令收信 · 可能逐次询问权限'
      }
      return rows
    },
    async deliver(entry,text,options={}){
      const extension=sessions.get(entry)
      if(Boolean(options.notice)!==Boolean(extension))throw offline()
      if(!extension)return deliverClaude(entry,text,options)
      const recipient=await selectedHost(entry).catch(()=>{throw offline()})
      const action=options.notice.action
      const tool={receive:'receive',ask_approved:'ask_approved',answer_approved:'answer_approved',draft_answer:'draft_answer'}[action]
      if(!tool)throw offline()
      await options.companion.deliver(extension,text,options)
      options.signal?.throwIfAborted()
      if(extension.notificationMode==='channel'||(extension.notificationMode==='silentHandshake'&&options.notice.handshake))return
      // Keep the private notice in the paired MCP process. The host receives
      // no project content, shell instructions, credentials or local paths.
      await recipient.send('Kude 本机收信提醒。'+tool)
    }
  })
}
