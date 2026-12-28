import { execFile } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { lstat, open, readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { findQueueExecutable, threadFrom } from '../../../gateway/notice-bridge.mjs'
import { createCodexLive } from '../../../gateway/codex-live.mjs'

const run = promisify(execFile)
const route = Symbol('Codex session')
const windows = process.platform === 'win32'
const self = (s) => !process.getuid || s.uid === process.getuid()
const localPath = (s) => typeof s === 'string' && isAbsolute(s) && (!windows || /^[a-z]:[\\/]/i.test(s))
const clean = (s) =>
  String(s || '')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .trim()
const uuid = (value) => threadFrom({ threadId: value })

// A reader at offset 0 gets ERROR_LOCK_VIOLATION (UV_EBUSY) only while
// the Windows byte range is locked. Existence, mtime and an error at open
// are all insufficient. Never acquire, modify or remove the host's lock.
async function lockedWindows(file) {
  const handle = await open(file, 'r')
  try {
    await handle.read(Buffer.alloc(1), 0, 1, 0)
    return false
  } catch (err) {
    return err.code === 'EBUSY' && err.syscall === 'read'
  } finally {
    await handle.close()
  }
}

// Read the kernel's lock table once, not a process tree or command line.
// Require the device + inode pair and a Codex process under this account.
async function linuxLocks() {
  const data = await readFile('/proc/locks', 'utf8')
  const locks = new Map()
  for (const row of data.split('\n')) {
    const match = row.match(
      /^\d+:\s+(?:FLOCK|POSIX)\s+ADVISORY\s+WRITE\s+(\d+)\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s+0\s+EOF$/i,
    )
    if (match) locks.set([parseInt(match[2], 16), parseInt(match[3], 16), match[4]].join(':'), match[1])
  }
  return async (_, s) => {
    const major = ((s.dev >> 8n) & 0xfffn) | ((s.dev >> 32n) & 0xfffff000n)
    const minor = (s.dev & 0xffn) | ((s.dev >> 12n) & 0xffffff00n)
    const pid = locks.get([major, minor, s.ino].join(':'))
    if (!pid || !self(await stat('/proc/' + pid))) return false
    return (await readFile('/proc/' + pid + '/comm', 'utf8')).trim() === 'codex'
  }
}

async function macLocks(dir) {
  const { stdout } = await run(
    '/usr/sbin/lsof',
    ['-nP', '-a', '-u', String(process.getuid()), '-c', '/^codex$/i', '-Ffln', '+d', dir],
    { timeout: 1800, maxBuffer: 1024 * 1024 },
  )
  let locked = false
  const files = new Set()
  for (const line of stdout.split('\n')) {
    if (line.startsWith('f')) locked = false
    if (line === 'lW') locked = true
    if (locked && line.startsWith('n')) files.add(line.substring(1))
  }
  return (file) => files.has(file)
}

async function writingThreads(home, only) {
  const dir = join(home, 'thread-writer-locks')
  const directory = await lstat(dir)
  if (!directory.isDirectory() || !self(directory)) return []
  const files = only
    ? [...only].filter((id) => uuid(id) === id && !!id).map((id) => id + '.lock')
    : (await readdir(dir)).filter((n) => n.endsWith('.lock') && uuid(n.slice(0, -5)))
  if (!files.length) return []
  const held = windows
    ? lockedWindows
    : process.platform === 'darwin'
      ? await macLocks(dir)
      : await linuxLocks()
  const result = []
  for (let i = 0; i < files.length; i += 24) {
    await Promise.all(
      files.slice(i, i + 24).map(async (name) => {
        const file = join(dir, name)
        try {
          const info = await lstat(file, { bigint: true })
          if (!info.isFile() || info.size !== 0n || (process.getuid && Number(info.uid) !== process.getuid()))
            return
          if (await held(file, info)) result.push(name.slice(0, -5))
        } catch {
          // A thread may close between readdir, stat and the lock check.
        }
      }),
    )
  }
  return result
}

// "title" can contain the first prompt. The separate "name" column is
// the display label. Restrict reads to live IDs and interactive roots.
async function metadata(home, ids) {
  if (!ids.length) return []
  const path = join(home, 'state_5.sqlite')
  const info = await lstat(path)
  if (!info.isFile() || !self(info)) return []
  const db = new DatabaseSync(path, { readOnly: true, timeout: 75 })
  try {
    db.exec('PRAGMA trusted_schema = OFF')
    const columns = new Set(
      db
        .prepare('PRAGMA table_info(threads)')
        .all()
        .map((c) => c.name),
    )
    if (!['id', 'source', 'archived', 'cwd'].every((c) => columns.has(c)))
      throw Error('未知的 Codex 会话索引')
    const name = columns.has('name') ? 'substr(name, 1, 128)' : "''"
    const seconds = columns.has('updated_at') ? 'updated_at * 1000' : '0'
    const time = columns.has('updated_at_ms') ? 'coalesce(updated_at_ms, ' + seconds + ')' : seconds
    const roots = columns.has('attached_thread_parent_id') ? 'AND attached_thread_parent_id IS NULL' : ''
    // Unary plus on low-selectivity columns keeps the ID lookups on the
    // primary key even if the host adds an index of all unarchived threads.
    return db
      .prepare(
        'SELECT id, ' +
          name +
          ' AS label, substr(cwd,1,2048) AS cwd, ' +
          time +
          ' AS stamp FROM threads ' +
          "WHERE id IN (SELECT value FROM json_each(?)) AND +archived=0 AND +source IN ('cli','vscode','appServer') " +
          roots +
          ' ORDER BY stamp DESC LIMIT 128',
      )
      .all(JSON.stringify(ids))
      .map((row) => ({
        id: row.id,
        title: clean(row.label) || 'Codex · ' + row.id.slice(-8),
        cwd: clean(row.cwd).replace(/^\\\\\?\\([a-z]:\\)/i, '$1'),
        updatedAt: Number.isSafeInteger(row.stamp) ? row.stamp : 0,
      }))
  } finally {
    db.close()
  }
}

const runtime = async (file) => {
  if (!localPath(file) || basename(file).toLowerCase() !== (windows ? 'codex.exe' : 'codex')) return
  try {
    if ((await stat(file)).isFile()) return file
  } catch {}
}
let bundle
async function desktop(env) {
  if (process.platform === 'darwin') return runtime('/Applications/Codex.app/Contents/Resources/codex')
  if (!windows || !localPath(env.SystemRoot)) return
  if (bundle && bundle.expires > Date.now() && bundle.root === env.SystemRoot) return runtime(bundle.file)
  // Windows desktop installations don't put the bundled CLI on the user's
  // PATH. Look up only this package's running resource, never process args.
  const ps = join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { stdout } = await run(
    ps,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Process -Name codex -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -Unique',
    ],
    { windowsHide: true, timeout: 2500, maxBuffer: 32768 },
  )
  const file = stdout
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .find((s) =>
      /^[a-z]:\\Program Files\\WindowsApps\\OpenAI\.Codex_[\w.]+__2p2nqsd0c76g0\\app\\resources\\codex\.exe$/i.test(
        s,
      ),
    )
  bundle = { root: env.SystemRoot, file, expires: Date.now() + (file ? 60000 : 5000) }
  return runtime(file)
}
async function executable(env) {
  return (
    (await runtime(env.CODEX_APP_RUNTIME_CLI_PATH)) ??
    findQueueExecutable(env.PATH ?? env.Path ?? '') ??
    (await desktop(env).catch(() => undefined))
  )
}

function offline() {
  return Object.assign(Error('Codex 原会话已离线或无法核对，请刷新本机会话'), { code: 'OFFLINE' })
}

async function scan(env, only, nativeIndex) {
  const home = env.CODEX_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.codex')
  if (!localPath(home)) return []
  const rows = nativeIndex ? await nativeIndex(only) : await metadata(home, await writingThreads(home, only))
  if (!rows.length) return []
  const program = await executable(env)
  const address = env.TANDEM_CODEX_APP_SERVER || ''
  return Promise.all(
    rows.map(async (row) => {
      const available =
        Boolean(program) &&
        (!address ||
          (await createCodexLive({
            CODEX_THREAD_ID: row.id,
            CODEX_APP_RUNTIME_CLI_PATH: program,
            TANDEM_CODEX_APP_SERVER: address,
          }).probe()))
      const detail = !program
        ? '未找到 Codex 命令行'
        : !available
          ? '指定的 Codex 实例未加载此会话'
          : '原线程队列'
      return { ...row, available, detail, [route]: { id: row.id, home, program, address } }
    }),
  )
}

export async function discoverCodex({ env = process.env, ids, nativeIndex } = {}) {
  try {
    return await scan(env, ids, nativeIndex)
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw Error('无法读取 Codex 的本机会话索引，请检查访问权限和版本')
  }
}

// Only the local concrete notice template may be passed here. All native
// routing fields come from a fresh probe, never a renderer-supplied object.
export async function deliverCodex(entry, prompt, options = {}) {
  return enqueue(entry, prompt, options, run)
}

async function verifyThread(entry, { env = process.env, signal, nativeIndex }) {
  const selected = entry?.[route]
  if (!entry?.available || !uuid(entry.id) || entry.id !== selected?.id || signal?.aborted) throw offline()
  const [live] = await scan(env, [entry.id], nativeIndex).catch(() => [])
  const current = live?.[route]
  if (
    !live?.available ||
    current.id !== selected.id ||
    current.home !== selected.home ||
    current.program !== selected.program ||
    current.address !== selected.address ||
    signal?.aborted
  )
    throw offline()
  return current
}

function uncertain() {
  return Object.assign(Error('Codex 提交结果未知，请核对原会话'), { code: 'UNKNOWN' })
}

async function enqueue(entry, prompt, options, execute) {
  const { env = process.env, signal } = options
  if (
    typeof prompt !== 'string' ||
    !prompt.startsWith('Kude 本机收信提醒。') ||
    prompt.length > 1600 ||
    /[\u0000-\u001f\u007f\u2028\u2029]/.test(prompt)
  )
    throw Error('无效的 Codex 提醒')
  const current = await verifyThread(entry, options)
  const args = ['queue', '--thread', current.id, '--message', prompt]
  if (current.address) args.push('--remote', current.address)
  const childEnv = Object.fromEntries(
    Object.entries(env).filter(([k]) =>
      /^(PATH|PATHEXT|COMSPEC|SYSTEMROOT|WINDIR|SYSTEMDRIVE|OS|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|TMPDIR|TEMP|TMP|LANG|LC_ALL|HTTP_PROXY|HTTPS_PROXY|NO_PROXY)$/i.test(
        k,
      ),
    ),
  )
  childEnv.CODEX_HOME = current.home
  try {
    const { stdout } = await execute(current.program, args, {
      env: childEnv,
      cwd: current.home,
      windowsHide: true,
      timeout: 8500,
      maxBuffer: 65536,
      signal,
    })
    if (options.notice) {
      const result = /^Queued message ([\w-]+) for thread ([\da-f-]+)\.?\r?\n?$/i.exec(stdout)
      if (uuid(result?.[2]) !== current.id) throw uncertain()
    }
  } catch {
    // Child-process errors would log the full command. Never retry an
    // ambiguous submission or fall back to another host.
    throw uncertain()
  }
}

// A running plugin is a hint, never a thread identity. A shared MCP process
// learns the targeted thread only when Codex calls a tool with its metadata.
async function pluginRunning(env, home) {
  const dir = join(env.USERPROFILE || env.HOME || homedir(), '.kude', 'codex-active')
  try {
    const folder = await lstat(dir)
    if (!folder.isDirectory() || !self(folder)) return false
    for (const name of await readdir(dir)) {
      if (!/^[1-9]\d{0,9}\.json$/.test(name)) continue
      try {
        const path = join(dir, name)
        const info = await lstat(path)
        if (!info.isFile() || !self(info) || info.size > 8192) continue
        const data = JSON.parse(await readFile(path, 'utf8'))
        if (data.pid !== Number(name.slice(0, -5)) || data.home !== home) continue
        process.kill(data.pid, 0)
        return true
      } catch {
        // Process exited or registration is stale.
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  return false
}

function exactExtension(extensions, id) {
  const matches = extensions.filter((item) => item.id === id)
  if (matches.length > 1 || matches[0]?.available === false) throw offline()
  return matches[0]
}

export default function activate({ defineDriver, plugin, executeQueue = run }) {
  const connections = new WeakMap()
  return defineDriver({
    async discover(options = {}) {
      const rows = await discoverCodex(options)
      const { companion, signal, env = process.env } = options
      if (!companion || !rows.length) return rows
      const extensions = await companion.discover({ ids: new Set(rows.map((row) => row.id)), signal })
      const running = await pluginRunning(env, rows[0][route].home)
      for (const row of rows) {
        if (!row.available) continue
        try {
          const extension = exactExtension(extensions, row.id)
          if (extension || running) {
            connections.set(row, { extension, companion })
            row.companion = true
            row.detail = extension ? '已连接 Kude 扩展 · 通过 MCP 查收' : '接入后核验 Kude 扩展'
          } else row.detail = '终端命令收信 · 可能逐次询问权限'
        } catch {
          row.available = false
          row.detail = '无法核对 Kude 扩展，请重新连接'
        }
      }
      return rows
    },
    async deliver(entry, text, options = {}) {
      const connection = connections.get(entry)
      const { notice, companion, signal } = options
      if (Boolean(notice) !== Boolean(connection) || Boolean(entry?.companion) !== Boolean(connection))
        throw offline()
      if (!connection) return enqueue(entry, text, options, executeQueue)
      if (
        connection.companion !== companion ||
        !['receive', 'ask_approved', 'answer_approved', 'draft_answer'].includes(notice.action)
      )
        throw offline()
      const reminder = 'Kude 本机收信提醒。请用 Kude 插件的 ' + notice.action + ' 工具处理本次通知。'
      if (connection.extension) {
        await verifyThread(entry, options)
        await companion.deliver(connection.extension, text, options)
        return enqueue(entry, reminder, options, executeQueue)
      }
      // Bootstrap only a read. Never queue a credential, local path, user
      // content or approved action to a thread without an exact registration.
      if (
        notice.action !== 'receive' ||
        !(await pluginRunning(options.env ?? process.env, entry[route].home))
      )
        throw offline()
      await enqueue(entry, reminder, options, executeQueue)
      const deadline = Date.now() + 90000
      try {
        while (Date.now() < deadline) {
          signal?.throwIfAborted()
          const rows = await companion.discover({ ids: new Set([entry.id]), signal })
          const extension = exactExtension(rows, entry.id)
          if (extension) {
            await verifyThread(entry, options)
            await companion.deliver(extension, text, options)
            connection.extension = extension
            return
          }
          await delay(500, undefined, { signal })
        }
      } catch {
        // The fixed reminder already entered the queue. Never submit it again.
      }
      throw uncertain()
    },
    async openSession({ signal, openProtocol }) {
      if (openProtocol) {
        signal.throwIfAborted()
        if (!(await openProtocol(plugin.id))) throw Error('无法打开原应用')
        return
      }
      const { shell } = await import('electron')
      signal.throwIfAborted()
      await shell.openExternal(plugin.desktopUrl)
    },
  })
}
