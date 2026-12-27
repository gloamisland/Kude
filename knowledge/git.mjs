import { execFile } from 'node:child_process'
import { dirname, isAbsolute } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { wordsFor } from './query.mjs'

export const MAX_TEXT = 512 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const invisible = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/

export function text(buffer) {
  if (buffer.length > MAX_TEXT) throw new Error('在线查看和编辑仅支持 512 KiB 以内的文件')
  if (!buffer.includes(0)) {
    try {
      return utf8.decode(buffer)
    } catch {
      /* Invalid UTF-8. */
    }
  }
  throw new Error('仅支持 UTF-8 文本，不能查看或替换此文件')
}

export function filePath(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 1024 ||
    !value.isWellFormed() ||
    invisible.test(value) ||
    /[\\:*?"<>|]/.test(value) ||
    value
      .split('/')
      .some(
        (part) =>
          !part ||
          /[. ]$/.test(part) ||
          /^(?:\.git|git~[0-9]+|aux|con|prn|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part),
      )
  ) {
    throw new Error('文件路径必须是仓库内的相对路径，请使用 / 分隔目录')
  }
  return value
}

export function branchName(value) {
  if (
    typeof value !== 'string' ||
    value.length > 240 ||
    !value ||
    !/^[\p{L}\p{N}_][\p{L}\p{N}_.\/-]*$/u.test(value) ||
    value.includes('..') ||
    value.endsWith('.') ||
    value.startsWith('team/proposal/') ||
    value.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))
  ) {
    throw new Error('发布分支名不合法，请输入短分支名，例如 main')
  }
  return value
}

// Only an interactive user may supply a repository location. Agents never receive
// the Git credentials or the local filesystem address through the knowledge tools.
export async function remoteName(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > 2048 || invisible.test(input)) {
    throw new Error('请输入仓库地址')
  }
  const remote = input.trim()
  if (isAbsolute(remote) && !/^[/\\]{2}/.test(remote) && !/^\\/.test(remote)) {
    try {
      const path = await realpath(remote)
      if (!/^[/\\]{2}/.test(path) && (await stat(path)).isDirectory()) return path
    } catch {
      /* Local paths stay out of error messages. */
    }
    throw new Error('本地仓库目录不存在或不可访问')
  }
  if (/^[A-Za-z0-9_][\w.-]*@[A-Za-z0-9][\w.-]*:[\w./-]+$/.test(remote)) return remote
  if (/^(?:https|ssh):\/\//.test(remote) && !/[?#\\\s]/.test(remote)) {
    let parsed
    try {
      parsed = new URL(remote)
    } catch {
      /* Report supported URL formats below. */
    }
    if (
      parsed?.hostname &&
      !parsed.hostname.startsWith('-') &&
      parsed.pathname.length > 1 &&
      !parsed.password &&
      (!parsed.username || (parsed.protocol === 'ssh:' && /^[\w][\w.-]*$/.test(parsed.username)))
    )
      return remote
  }
  throw new Error('使用本地绝对路径、HTTPS 或 SSH 仓库地址。请通过 Git 登录，地址中不要填写凭据')
}

function gitError(error, stderr) {
  if (error.code === 'ENOENT') return new Error('找不到 Git，请检查安装和 PATH 设置')
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return new Error('返回内容过多，请缩小资料范围')
  if (error.killed) return new Error('Git 操作超时，请检查连接后重试')
  const m = stderr.toString('utf8')
  if (
    /authentication failed|permission denied|publickey|terminal prompts disabled|could not read username|host key verification|403/i.test(
      m,
    )
  )
    return new Error('无法访问仓库，请在本机确认 Git 登录、SSH 主机信任和仓库权限')
  if (/rejected|remote ref does not exist|failed to push/i.test(m))
    return new Error('远端拒绝推送，请核对分支限制和写入权限')
  if (/couldn't find remote ref|unadvertised object/i.test(m))
    return new Error('找不到发布分支，请先向仓库提交初始版本或指定已有分支')
  return new Error('Git 操作失败，请检查仓库地址、分支、网络和本机 Git 配置')
}

// Never pass agent input through a shell or interpret ambient Git worktree state.
export function git(cwd, args, { remote, input, env = {}, noMatch = false, mergeResult = false } = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const options = {
    cwd,
    shell: false,
    encoding: 'buffer',
    windowsHide: true,
    timeout: 90_000,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...inherited,
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_ALLOW_PROTOCOL: remote && isAbsolute(remote) ? 'file' : 'https:ssh',
      GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oConnectTimeout=10 -oStrictHostKeyChecking=yes',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_CEILING_DIRECTORIES: dirname(cwd),
      ...env,
    },
  }
  const flags = [
    '-c',
    'credential.interactive=false',
    '-c',
    'core.quotepath=false',
    '-c',
    'core.ignorecase=false',
    '-c',
    'core.autocrlf=false',
    '-c',
    'commit.gpgSign=false',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'gc.auto=0',
    '-c',
    'fetch.fsckObjects=true',
    '-c',
    'fetch.recurseSubmodules=false',
    '-c',
    'push.followTags=false',
    '-c',
    'http.followRedirects=false',
    '-c',
    'init.templateDir=',
  ]
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...flags, ...args], options, (error, stdout, stderr) => {
      if (mergeResult && (!error || (Number.isInteger(error.code) && error.code > 0 && error.code <= 127))) {
        resolve({ content: text(stdout), conflicts: error?.code ?? 0 })
      } else if (!error || (noMatch && error.code === 1)) resolve(stdout)
      else reject(gitError(error, stderr))
    })
    child.stdin?.on('error', () => {}) // The callback reports a failed command or early exit.
    child.stdin?.end(input)
  })
}

export function sha(buffer) {
  const value = buffer.toString().trim()
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error('无法确认 Git 对象版本')
  return value
}

export async function filesAt(dir, version, path) {
  const selected = Array.isArray(path) ? path : path ? [path] : []
  const tree = await git(
    dir,
    selected.length
      ? ['--literal-pathspecs', 'ls-tree', '-zl', '--full-tree', version, '--', ...selected.map(filePath)]
      : ['ls-tree', '-rzl', '--full-tree', version],
  )
  const files = new Map()
  for (const entry of tree.toString().split('\0')) {
    const fields = /^(\d+) (blob|commit) ([a-f0-9]{40}) +(-|\d+)\t([\s\S]+)$/.exec(entry)
    if (!fields) continue
    const [, mode, , object, size, path] = fields
    const regular = ['100644', '100755'].includes(mode)
    files.set(path, { mode, object, size: Number(size), path, regular })
  }
  return files
}

export async function readBlob(dir, entry) {
  if (!entry) throw new Error('该版本中找不到文件')
  if (!entry.regular) throw new Error('不读取符号链接或子模块')
  if (entry.size > MAX_TEXT) throw new Error('在线查看和编辑仅支持 512 KiB 以内的文件')
  return text(await git(dir, ['cat-file', 'blob', entry.object]))
}

// Only send known object IDs to Git. Share one bounded read between search
// previews and reference checks without returning file contents to the latter.
export async function textBlobs(dir, entries) {
  const result = new Map()
  const queued = new Map()
  let bytes = 0
  for (const entry of entries) {
    if (!entry.regular || entry.size > MAX_TEXT || queued.has(entry.object)) continue
    if (bytes + entry.size > 6 * 1024 * 1024) continue
    bytes += entry.size
    queued.set(entry.object, entry.size)
  }
  if (!queued.size) return result
  const input = [...queued.keys()].join('\n') + '\n'
  const batch = await git(dir, ['cat-file', '--batch'], { input })
  let offset = 0
  for (const [object, size] of queued) {
    const start = batch.indexOf(10, offset) + 1
    if (
      !start ||
      batch.toString('ascii', offset, start - 1) !== object + ' blob ' + size ||
      batch[start + size] !== 10
    )
      throw new Error('无法确认 Git 文件内容，请重新同步')
    offset = start + size + 1
    try {
      result.set(object, text(batch.subarray(start, offset - 1)))
    } catch {
      result.set(object, null)
    }
  }
  return result
}

// A tree belongs to one source and commit. Cache only paths for repeated
// find_context pages and desktop searches. No snippets, no persistent index.
const grepCache = new WeakMap()
async function matchingPaths(dir, version, files, needle) {
  let cache = grepCache.get(files)
  if (!cache || cache.version !== version) {
    cache = { version, terms: new Map(), size: 0 }
    grepCache.set(files, cache)
  }
  if (cache.terms.has(needle)) return cache.terms.get(needle)
  const hits = new Set()
  const output = await git(
    dir,
    ['grep', '--no-textconv', '--no-color', '--full-name', '-z', '-I', '-ilF', '-e', needle, version, '--'],
    { noMatch: true },
  )
  for (const line of output.toString().split('\0')) {
    if (!line.startsWith(version + ':')) continue
    const entry = files.get(line.slice(version.length + 1))
    if (entry) hits.add(entry.path)
  }
  if (hits.size <= 12000) {
    while (cache.terms.size >= 24 || cache.size + hits.size > 24000) {
      const oldest = cache.terms.keys().next().value
      cache.size -= cache.terms.get(oldest).size
      cache.terms.delete(oldest)
    }
    cache.terms.set(needle, hits)
    cache.size += hits.size
  }
  return hits
}

export async function search(dir, version, files, query, excerpts = true, mode = 'exact') {
  if (typeof query !== 'string' || query.length > 256 || !query.isWellFormed() || invisible.test(query))
    throw new Error('搜索词过长或含特殊控制字符')
  const words = wordsFor(query, mode)
  const byWord = []
  for (const word of words) byWord.push(await matchingPaths(dir, version, files, word))
  const results = [],
    snippets = []
  let total = 0
  for (const entry of files.values()) {
    if (!entry.regular || entry.path.includes('\ufffd')) continue
    try {
      filePath(entry.path)
    } catch {
      continue
    }
    const path = entry.path.toLowerCase()
    if (!words.every((word, i) => path.includes(word) || byWord[i].has(entry.path))) continue
    const matched = byWord.some((hits) => hits.has(entry.path))
    const result = { path: entry.path, size: entry.size }
    results.push(result)
    if (
      excerpts &&
      matched &&
      entry.size <= MAX_TEXT &&
      snippets.length < 80 &&
      total + entry.size <= 6 * 1024 * 1024
    ) {
      snippets.push({ entry, result })
      total += entry.size
    }
  }
  if (snippets.length) {
    const blobs = await textBlobs(
      dir,
      snippets.map(({ entry }) => entry),
    )
    for (const { entry, result } of snippets) {
      const content = blobs.get(entry.object)
      if (content == null) continue
      const lower = content.toLowerCase()
      const i = Math.min(
        ...words.map((word) => lower.indexOf(word)).filter((pos) => pos >= 0),
        content.length,
      )
      if (i < content.length) {
        result.line = content.slice(0, i).split('\n').length
        result.excerpt = content
          .slice(Math.max(0, i - 50), i + query.length + 100)
          .toWellFormed()
          .replace(/\s+/g, ' ')
          .trim()
      }
    }
  }
  return results
}
