import { execFile } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { lstat, open, readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { findQueueExecutable, threadFrom } from '../../gateway/notice-bridge.mjs'
import { createCodexLive } from '../../gateway/codex-live.mjs'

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
export async function deliverCodex(entry, prompt, { env = process.env, signal, nativeIndex } = {}) {
  if (
    typeof prompt !== 'string' ||
    !prompt.startsWith('Kude 本机收信提醒。') ||
    prompt.length > 1600 ||
    /[\u0000-\u001f\u007f\u2028\u2029]/.test(prompt)
  )
    throw Error('无效的 Codex 提醒')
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
  const args = ['queue', '--thread', live.id, '--message', prompt]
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
    await run(current.program, args, {
      env: childEnv,
      cwd: current.home,
      windowsHide: true,
      timeout: 8500,
      maxBuffer: 65536,
      signal,
    })
  } catch {
    // Child-process errors would log the full command. Never retry an
    // ambiguous submission or fall back to another host.
    throw Object.assign(Error('Codex 提交结果未知，请核对原会话'), { code: 'UNKNOWN' })
  }
}

export default function activate({ defineDriver, plugin }) {
  return defineDriver({
    discover: discoverCodex,
    deliver: deliverCodex,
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
