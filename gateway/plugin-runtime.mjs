import { defineDriver, activateModule, validateDriverManifest } from './driver-sdk.mjs'
import { invokeProcess, processLimit } from '../sdk/process.mjs'
import { plugins } from './plugins.mjs'
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lstat, readFile, mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'

// Bundled hosts use the same interface, retaining private OS handles in-process.
export function builtinDrivers(discoverHost, registry) {
  return new Map(
    plugins
      .filter((p) => p.driver)
      .map((p) => {
        if (p.transport === 'registered') return [p.id, registeredDriver(p, registry)]
        const companion = p.companion ? registeredDriver({ ...p, shell: 'tools' }, registry) : undefined
        const nativeIndex = discoverHost && p.nativeIndex ? (ids) => discoverHost(p.id, ids) : undefined
        let driver
        const load = () =>
          (driver ??= import(new URL(p.module, import.meta.url)).then((m) => activateModule(m, p)))
        return [
          p.id,
          defineDriver({
            async dispose() {
              const current = driver
              driver = undefined
              if (current) await (await current).dispose?.()
            },
            async discover(opts) {
              const rows = await (await load()).discover({ ...opts, nativeIndex, companion })
              if (!companion || opts?.ids) return rows
              // Metadata only. Do not probe additional live processes or
              // pass an extension-supplied route to a native driver.
              const known = new Set(rows.map((row) => row.id))
              const preview = await companion
                .discover({
                  ids: new Set(),
                  signal: opts?.signal,
                  includeCatalog: true,
                })
                .catch(() => {
                  opts?.signal?.throwIfAborted()
                  return []
                })
              return rows.concat(
                preview.filter(
                  (row) => row.history === true && row.available === false && !known.has(row.id),
                ),
              )
            },
            async deliver(entry, text, options) {
              return (await load()).deliver(entry, text, { ...options, nativeIndex, companion })
            },
            ...(p.openSession && {
              async openSession(options) {
                return (await load()).openSession(options)
              },
            }),
          }),
        ]
      }),
  )
}
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
async function bounded(path, size) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > size || stat.size < 1) throw Error('插件文件为空、过大或为链接')
  const data = await readFile(path)
  if (data.length > size) throw Error('插件超出大小限制')
  return data
}
export async function readPackage(path) {
  if (basename(path) !== 'plugin.json') throw Error('请选择插件目录里的 plugin.json')
  const manifest = validateDriverManifest(JSON.parse(await bounded(path, 16384)))
  // Registered hosts use only the shipped adapter. Never inspect or load neighboring code.
  if (manifest.transport === 'registered') return registeredPackage(manifest)
  const native = manifest.transport === 'process'
  const source = await bounded(
    join(dirname(path), native ? 'driver.exe' : 'driver.mjs'),
    native ? processLimit : 1024 * 1024,
  )
  return { manifest, source, sha256: hash(source) }
}
function registeredPackage(manifest) {
  return { manifest, sha256: hash(JSON.stringify(manifest)), path: 'Kude · ' + manifest.id }
}
const location = (dir, digest, native = false) => {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw Error('插件摘要无效')
  return join(dir, 'drivers', digest + (native ? '.exe' : '.mjs'))
}
export async function readInstalledDriver(dir, record) {
  if (record.manifest.transport === 'registered') {
    const item = registeredPackage(validateDriverManifest(record.manifest))
    if (item.sha256 !== record.sha256) throw Error('会话登记声明已改变')
    return item
  }
  const native = record.manifest.transport === 'process'
  const path = location(dir, record.sha256, native)
  const source = await bounded(path, native ? processLimit : 1024 * 1024)
  if (hash(source) !== record.sha256) throw Error('本机驱动已改变，请重新安装')
  return { path, source, sha256: record.sha256, manifest: validateDriverManifest(record.manifest) }
}
export async function storePackage(dir, { source, sha256, manifest }) {
  const native = manifest?.transport === 'process'
  const file = location(dir, sha256, native)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  try {
    await writeFile(file, source, { mode: native ? 0o700 : 0o600, flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  if (hash(await bounded(file, native ? processLimit : 1024 * 1024)) !== sha256)
    throw Error('本机驱动已改变，未加载')
}
const runner = fileURLToPath(new URL('./plugin-worker.mjs', import.meta.url))
function registeredDriver(plugin, registry) {
  if (typeof registry === 'function') {
    const handles = new WeakMap()
    return defineDriver({
      async discover({ ids, signal, includeCatalog = false } = {}) {
        signal?.throwIfAborted()
        const rows = await registry({
          plugin: plugin.id,
          op: 'discover',
          ids: ids ? [...ids] : null,
          ...(includeCatalog && { includeCatalog: true }),
        })
        signal?.throwIfAborted()
        return rows.map(({ generation, ...entry }) => {
          handles.set(entry, { id: entry.id, generation })
          return entry
        })
      },
      async deliver(entry, text, { signal, notice } = {}) {
        signal?.throwIfAborted()
        const prior = handles.get(entry)
        if (
          !prior ||
          prior.id !== entry.id ||
          typeof text !== 'string' ||
          !text ||
          text.length > 1600 ||
          /[\x00-\x1f\x7f]/.test(text)
        )
          throw Error('请选择当前会话并提供有效通知')
        if (plugin.shell === 'tools' && !notice) throw Error('缺少结构化通知')
        const packet = notice ? 'workspace-tools:' + JSON.stringify({ message: text, notice }) : text
        await registry({ plugin: plugin.id, op: 'deliver', ...prior, packet })
      },
    })
  }
  let driver
  const load = () =>
    (driver ??= import('../sdk/template/driver.mjs').then((m) =>
      m.default({ plugin, defineDriver, registry }),
    ))
  return defineDriver({
    async discover(options) {
      return (await load()).discover(options)
    },
    async deliver(...args) {
      return (await load()).deliver(...args)
    },
  })
}
export function externalDriver(dir, record, registry) {
  if (record.manifest.transport === 'process') {
    const call = async (method, params, signal) => {
      const { path, manifest } = await readInstalledDriver(dir, record)
      return invokeProcess(path, manifest, method, params, signal)
    }
    return defineDriver({
      discover: ({ ids, signal } = {}) => call('discover', { ids: ids ? [...ids] : null }, signal),
      async deliver(entry, text, { signal, notice } = {}) {
        if (
          !entry?.available ||
          entry.history ||
          (await call('deliver', { entry, text, notice: notice ?? null }, signal)) !== 'sent'
        )
          throw Error('未能确认投递')
      },
      ...(record.manifest.openSession && {
        async openSession({ signal } = {}) {
          if ((await call('openSession', {}, signal)) !== true)
            throw Error('插件未能打开会话，请在编程工具中手动新建')
        },
      }),
    })
  }
  if (record.manifest.transport === 'registered') {
    let adapter
    const load = () =>
      (adapter ??= readInstalledDriver(dir, record).then(async ({ manifest }) =>
        registeredDriver(manifest, registry),
      ))
    return defineDriver({
      async discover(options) {
        return (await load()).discover(options)
      },
      async deliver(...args) {
        return (await load()).deliver(...args)
      },
    })
  }
  let child,
    starting,
    epoch = 0,
    serial = 0,
    idle
  const pending = new Map()
  function reset(target = child) {
    if (!target || target !== child) return
    child = undefined
    epoch++
    clearTimeout(idle)
    for (const req of pending.values()) req.fail()
    pending.clear()
    if (target.connected) target.disconnect()
    const kill = setTimeout(() => {
      if (target.exitCode == null) target.kill()
    }, 500)
    kill.unref()
  }
  async function start() {
    const generation = epoch
    const source = await bounded(location(dir, record.sha256), 1024 * 1024)
    if (hash(source) !== record.sha256 || generation !== epoch) throw Error('插件已变更')
    const execPath = process.versions.electron
      ? process.defaultApp
        ? 'node'
        : join(process.resourcesPath, 'runtime', 'node.exe')
      : process.execPath
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(SystemRoot|windir|PATH|PATHEXT|USERPROFILE|HOMEDRIVE|HOMEPATH|HOME|LOCALAPPDATA|APPDATA|TEMP|TMP|TMPDIR|LANG|XDG_RUNTIME_DIR|XDG_CONFIG_HOME)$/i.test(
          key,
        ),
      ),
    )
    const proc = fork(runner, [], {
      execPath,
      execArgv: [],
      cwd: homedir(),
      env,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    child = proc
    for (const event of ['exit', 'error', 'disconnect']) proc.on(event, () => reset(proc))
    proc.on('message', (msg) => {
      if (child !== proc) return
      const task = pending.get(msg?.key)
      if (!task) return
      if (msg.ok === true) task.finish(msg.result)
      else task.fail()
    })
    proc.send({ method: 'init', source: source.toString('base64'), manifest: record.manifest }, (err) => {
      if (err) reset(proc)
    })
    return proc
  }
  async function run(method, params, signal) {
    if (signal?.aborted) throw Error('已取消')
    const proc =
      child ||
      (await (starting ??= start().finally(() => {
        starting = null
      })))
    if (!proc.connected || proc !== child || signal?.aborted) {
      if (!pending.size) reset(proc)
      throw Error('驱动不可用')
    }
    const key = ++serial
    clearTimeout(idle)
    return new Promise((resolve, reject) => {
      const done = (err, value) => {
        if (!pending.delete(key)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (!pending.size) {
          idle = setTimeout(() => reset(proc), 60000)
          idle.unref()
        }
        if (err) reject(err)
        else resolve(value)
      }
      const fail = () => done(Error('驱动无响应或操作未确认'))
      const abort = () => {
        fail()
        if (proc.connected) proc.send({ method: 'abort', key }, () => {})
      }
      const timer = setTimeout(
        () => {
          fail()
          reset(proc)
        },
        method === 'discover' ? 5500 : 15000,
      )
      pending.set(key, { fail, finish: (value) => done(null, value) })
      signal?.addEventListener('abort', abort, { once: true })
      proc.send({ key, method, params }, (err) => {
        if (err) reset(proc)
      })
    })
  }
  return defineDriver({
    async discover({ ids, signal } = {}) {
      return run('discover', { ids: ids ? [...ids] : null }, signal)
    },
    async deliver(entry, text, { signal, notice } = {}) {
      return run('deliver', { entry, text, notice }, signal)
    },
    ...(record.manifest.openSession && {
      async openSession({ signal } = {}) {
        return run('openSession', {}, signal)
      },
    }),
    dispose() {
      epoch++
      reset()
    },
  })
}
