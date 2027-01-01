import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join, resolve, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkInvite, joinProject, recoverMembership } from '../relay/client.mjs'
import { Store } from './db.mjs'
import { Project, newProject, secret } from './project.mjs'
import { directoryField, requireValue, field } from './routing.mjs'
import { Changes } from './changes.mjs'
import { Pairings } from './pairing.mjs'
import { catalog, pluginEnabled, driverDescriptor } from './plugins.mjs'
import { readPackage, readInstalledDriver, storePackage, externalDriver } from './plugin-runtime.mjs'
import { NativeDirectory, AutomaticInbox } from './native.mjs'

const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const fingerprint = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
function registration(op, d) {
  if (d.requestKey === undefined) return
  requireValue(
    typeof d.requestKey === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(d.requestKey),
    '项目请求编号无效',
  )
  return {
    key: fingerprint(d.requestKey),
    input: fingerprint(
      op,
      field(d.owner),
      ...(op === 'joinProject' ? [field(d.url, 1024), field(d.invite, 256)] : [field(d.name)]),
    ),
  }
}
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
}
const maxPayload = 4 * 1024 * 1024

// https://fetch.spec.whatwg.org/#port-blocking
// Some Windows ephemeral ranges include SIP and IRC ports.
const browserBlocked = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104,
  109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515,
  526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])
export async function listenLocal(server, port) {
  requireValue(!browserBlocked.has(port), '浏览器不允许访问此端口，请改用其他端口或设为 0 自动分配')
  for (let attempt = 0; attempt < 16; attempt++) {
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    const bound = server.address().port
    if (!browserBlocked.has(bound)) return bound
    await new Promise((done) => server.close(done))
  }
  throw Error('未能自动分配浏览器可用的本机端口，请设置 TANDEM_PORT')
}

export async function openGateway({
  dir,
  demo = false,
  port = 0,
  vault,
  launch,
  nativeAdapters,
  discoverHost,
  sessionRegistry,
  driverInstaller,
  openProtocol,
  tauri = false,
  desktopPort,
  desktopInstance,
  desktopStore,
  desktopRevision,
}) {
  dir = resolve(dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const endpoint = join(dir, 'endpoint.json')
  const occupied = () =>
    Object.assign(Error('另一个 Kude 实例或本地网关正在运行，暂时无法使用同一个数据目录。'), {
      code: 'WORKSPACE_IN_USE',
    })
  // Older releases relied solely on the pid. For newer profiles, the lock
  // below also tolerates a stale endpoint whose pid has already been reused.
  let existing
  try {
    existing = JSON.parse(readFileSync(endpoint, 'utf8'))
  } catch {}
  if (Number.isSafeInteger(existing?.pid) && !existing.instance) {
    let alive = true
    try {
      process.kill(existing.pid, 0)
    } catch (e) {
      alive = e.code !== 'ESRCH'
    }
    if (alive) throw occupied()
  }
  // The endpoint is only published after async initialization. Hold a separate,
  // empty SQLite lock for the lifetime of the profile so two simultaneous
  // launches cannot both pass the pid check and open duplicate relay sessions.
  // The OS drops the lock on process exit, including unexpected termination.
  const worker = tauri && Number.isInteger(desktopPort) && desktopPort > 1023 && desktopPort <= 65535
  // The native desktop holds the same exclusive database lock before spawning
  // this worker. Standalone web clients still own their own listener and lock.
  const lock = worker ? null : new DatabaseSync(join(dir, 'gateway.lock'))
  try {
    lock?.exec('BEGIN EXCLUSIVE')
  } catch (error) {
    lock.close()
    if (error.errcode === 5) throw occupied()
    throw error
  }
  let db, server, origin, ticker, closing, joining, preparingDemo
  let closed = false,
    published = false
  const changes = new Changes()
  if (worker && desktopRevision) changes.listeners.add(() => desktopRevision(changes.revision))
  const profiles = new Map()
  const directory = new NativeDirectory(nativeAdapters, undefined, undefined, discoverHost, sessionRegistry)
  let installing = false
  let operations = 0
  let libraryWrites = 0
  // Watches, lease heartbeats and passive discovery are safe to reconnect.
  // Never treat the mere presence of a session or durable outbox as activity.
  const passive = new Set([
    'watch',
    'state',
    'collaboration',
    'discoverSessions',
    'discoverReconnect',
    'projectResult',
  ])
  async function track(task, writingLibrary = false) {
    operations++
    if (writingLibrary) libraryWrites++
    try {
      return await task()
    } finally {
      if (writingLibrary) libraryWrites--
      operations--
    }
  }
  // Desktop-only snapshot. Call again immediately before closing the gateway,
  // without awaiting another dialog between this check and shutdown.
  function updateBlocker() {
    if (closed) return '本机网关正在关闭'
    if (joining || preparingDemo) return '正在准备项目，请稍后重试'
    if (installing) return '请先完成或取消插件安装'
    if (libraryWrites) return '正在保存项目资料，请稍后重试'
    const now = Date.now()
    for (const entry of profiles.values()) {
      const git = entry.kb.status()
      if (git.busy && !git.onlyLocalScans) return '正在同步或写入项目资料，请稍后重试'
      if (entry.hosting || entry.creatingSpaces.size || entry.reclaiming)
        return '正在更新团队连接或空间，请稍后重试'
      if (entry.launching.size) return '请先完成或取消会话启动'
      for (const { auto } of entry.automatic.active.values()) {
        if (
          [auto.question, auto.answer].some((grant) => grant?.status === 'waiting' && grant.expiresAt > now)
        )
          return '会话正在处理提问或答复委托，请稍后重试'
        if (auto.sending || (auto.status === 'submitted' && auto.batch && now - auto.batch.time < 120000))
          return '正在投递会话提醒或等待查收，请稍后重试'
      }
      for (const { notice } of entry.leases.values()) {
        if (notice?.state === 'sending' || notice?.state === 'answering')
          return '会话正在接收提醒或答复问题，请稍后重试'
      }
    }
    return operations ? '本机网关正在处理请求，请稍后重试' : ''
  }
  const sameDriver = (a, b) =>
    a.sha256 === b.sha256 && JSON.stringify(a.manifest) === JSON.stringify(b.manifest)
  function syncDrivers() {
    if (closed) return
    const next = new Map()
    for (const { project: p } of profiles.values()) {
      for (const entry of p.driverPlugins || []) {
        const id = entry.manifest.id
        if (pluginEnabled(p, id)) next.set(id, entry)
      }
    }
    for (const [id, { plugin }] of directory.registrations)
      if (!plugin.builtin && !next.has(id)) directory.unregister(id)
    for (const [id, entry] of next)
      if (!directory.registrations.has(id))
        directory.register(driverDescriptor(entry), externalDriver(dir, entry, sessionRegistry))
  }
  // Reuse only verified local package bytes. Never copy another project's
  // identities, connection state or grants, or take a path from the UI.
  function reusableDrivers(entry) {
    const candidates = new Map()
    if (
      !driverInstaller ||
      entry.project.demo ||
      entry.project.accessBlocked ||
      entry.status === 'unauthorized'
    )
      return candidates
    for (const other of profiles.values()) {
      if (
        other === entry ||
        other.project.demo ||
        other.project.accessBlocked ||
        other.status === 'unauthorized'
      )
        continue
      for (const record of other.project.driverPlugins || []) {
        const id = record.manifest.id
        if (
          entry.project.driverPlugins?.some((d) => d.manifest.id === id) ||
          entry.project.localPlugins?.some((p) => p.id === id)
        )
          continue
        const key = fingerprint(record.manifest, record.sha256)
        candidates.set(key, record)
      }
    }
    return candidates
  }
  async function installDriver(entry, reuseKey) {
    requireValue(
      driverInstaller && !installing && !entry.project.accessBlocked && entry.status !== 'unauthorized',
      '当前无法安装驱动',
    )
    installing = true
    try {
      const reuse = reuseKey != null
      const check = () => {
        requireValue(current === entry.project.id && typeof reuseKey === 'string', '请重新选择当前项目')
        return requireValue(reusableDrivers(entry).get(reuseKey), '可用驱动已变化，请重新核对')
      }
      const installed = reuse ? await readInstalledDriver(dir, check()) : null
      const path = installed?.path ?? (await driverInstaller.choose())
      if (!path) return { cancelled: true }
      const { manifest, sha256, source } = installed || (await readPackage(path))
      const record = { manifest, sha256 }
      const validate = () => {
        const p = entry.project
        requireValue(
          !closed && profiles.get(p.id) === entry && !p.accessBlocked && entry.status !== 'unauthorized',
          '项目不可用',
        )
        if (reuse) requireValue(sameDriver(check(), record), '本机驱动已更新')
        const proposed = [...(p.driverPlugins || []), record]
        catalog(p.localPlugins, proposed)
        for (const peer of profiles.values()) {
          const other = peer.project.driverPlugins?.find((d) => d.manifest.id === manifest.id)
          requireValue(
            !other || sameDriver(other, record),
            '本机其他项目使用此标识的不同版本。请先在对应项目中移除旧版。',
          )
        }
        return proposed
      }
      validate()
      if (!(await driverInstaller.confirm({ path, manifest, sha256, projectName: entry.project.name })))
        return { cancelled: true }
      if (manifest.transport !== 'registered') await storePackage(dir, { sha256, source, manifest })
      const next = validate()
      db.save({ ...entry.project, driverPlugins: next })
      entry.project.driverPlugins = next
      syncDrivers()
      changes.notify()
      return { id: manifest.id, label: manifest.label }
    } finally {
      installing = false
    }
  }
  const instanceId = worker ? desktopInstance : randomUUID()
  const close = () => (closing ??= shutdown())
  async function shutdown() {
    closed = true
    changes.close()
    clearInterval(ticker)
    for (const id of directory.registrations.keys()) directory.unregister(id)
    try {
      const stopped = server?.listening ? new Promise((done) => server.close(done)) : null
      server?.closeAllConnections()
      await preparingDemo?.catch(() => {})
      const tasks = Array.from(profiles.values(), (instance) => instance.close())
      // Finish saving an enrollment that may already have redeemed an
      // invitation before releasing the profile lock and closing SQLite.
      await Promise.all([stopped, ...tasks, joining?.catch(() => {})])
    } finally {
      try {
        db?.close()
        if (published) rmSync(endpoint, { force: true })
      } finally {
        lock?.close()
      }
    }
  }
  function attach(p) {
    const instance = new Project(dir, db, p, changes, launch)
    instance.offerRoot =
      sessionRegistry ?? (process.env.NODE_TEST_CONTEXT ? join(dir, 'test-sessions') : undefined)
    instance.pairs = new Pairings(instance, () => ({
      port: worker ? desktopPort : server.address().port,
      instance: instanceId,
    }))
    instance.automatic = new AutomaticInbox(instance, directory)
    profiles.set(p.id, instance)
    return instance
  }
  async function prepareDemo() {
    // A previous installation may have a different, edited example or a real
    // project of the same name. Never migrate or overwrite either one.
    let instance = [...profiles.values()].find(
      ({ project }) => project.demo && project.demoScenario === 'api-key-rotation',
    )
    if (instance && !instance.project.demoSetup) return { id: instance.project.id }
    const { makeDemo, initializeDemo } = await import('./demo.mjs')
    requireValue(!closed, '本地网关已关闭')
    instance ??= attach(makeDemo(db))
    try {
      await initializeDemo(instance)
    } catch {
      // Keep the project, its decisions and the resumable marker. Git errors
      // can contain local paths, so report only an actionable status.
      console.warn('示例资料未就绪，请检查 Git 和本地目录写入权限后重试。')
    }
    if (!closed) changes.notify()
    return { id: instance.project.id, ...(instance.project.demoSetup && { demoSetupPending: true }) }
  }
  try {
    let restored = worker && (await desktopStore('initializeStore'))
    db = new Store(dir, vault, worker)
    if (worker) {
      db.commitInbound = (params) => desktopStore('commitInbound', params)
      db.editOutbox = (params) => desktopStore('editOutbox', params)
      db.commitOutbox = (params) => desktopStore('commitOutbox', params)
      db.useDesktopOutbox((params) => desktopStore('prepareOutbox', params))
      db.agentView = (params) => desktopStore('agentView', params)
      db.readMessages = (params) => desktopStore('readMessages', params)
      db.enrollment = (params) => desktopStore('enrollment', params)
      if (restored.needsMigration) {
        await vault.migrate(db)
        restored = await desktopStore('restoreProjects')
      }
      if (restored.needsMigration) throw Error('无法恢复旧版项目凭据')
      db.protectedValues = new Map(restored.protected)
      for (const p of restored.projects) attach(p)
    } else {
      if (vault?.migrate) await vault.migrate(db)
      for (const p of await db.projects()) attach(p)
    }
    syncDrivers()
    if (!profiles.size && demo) await prepareDemo()
  } catch (error) {
    await close()
    throw error
  }
  const project = (id) => requireValue(profiles.get(id), '未找到该项目')
  const preference = join(dir, 'selected-project')
  let review = null
  let current = [...profiles.keys()].at(-1)
  try {
    const saved = readFileSync(preference, 'utf8')
    if (profiles.has(saved)) current = saved
  } catch {}
  function addProject(p, receipt, pending) {
    if (receipt) p.registration = receipt
    db.tx(() => {
      db.save(p)
      if (pending) db.finishEnrollment(pending)
    })
    return activate(p)
  }
  function activate(p) {
    if (!closed) {
      attach(p)
      review = null
      current = p.id
      writeFileSync(preference, current)
      changes.notify()
    }
    return { id: p.id }
  }
  async function enroll(d, receipt) {
    const url = field(d.url, 1024)
    const invite = field(d.invite, 256)
    const owner = directoryField(d.owner)
    const device = ['pair', 'recover'].includes(d.intent)
    const key = fingerprint(url, invite, owner)
    const pending = await db.pendingEnrollment(key)
    async function install(creds) {
      requireValue(!profiles.has(creds.projectId), '已经加入此项目')
      const p = newProject(creds.name, creds.owner, creds.projectId, creds.spaces)
      await db.protect(creds.token)
      p.credentials = creds
      return addProject(p, receipt, key)
    }
    if (pending && !profiles.has(pending.projectId)) {
      try {
        const creds = await recoverMembership({ url, owner, device, ...pending })
        return install(creds)
      } catch (error) {
        if (!['unauthorized', 'not_found'].includes(error.code)) throw error
      }
    }
    let projectId,
      recovery = false
    try {
      const check = await checkInvite({ url, invite, details: true })
      ;({ projectId, recovery } = check)
      requireValue(device ? recovery && check.kind === d.intent : !check.kind, '请核对配对码或恢复密钥的用途')
    } catch (error) {
      if (device) throw error
      // Older relays reject unknown unauthenticated endpoints. They can
      // still enroll a first team, but cannot rule out a duplicate for an
      // existing team profile, including one reached through a URL alias.
      if (!['unauthorized', 'not_found'].includes(error.code)) throw error
      requireValue(
        ![...profiles.values()].some((entry) => entry.project.credentials || entry.hosting),
        '中继暂不支持预先核对项目。此设备已有团队记录，请升级中继后再加入。邀请码未使用。',
      )
    }
    const previous = profiles.get(projectId)
    requireValue(
      !previous?.project.connectionReplaced,
      '此项目已在本机暂停，请从项目设置切回此设备。邀请码未使用。',
    )
    requireValue(
      !previous,
      previous?.project.accessBlocked || previous?.status === 'unauthorized'
        ? '本机已有该项目的失效记录。请在独立的本机资料目录中重新加入，原身份和历史不会恢复。邀请码未使用。'
        : '本机已有此项目，请从项目列表打开。邀请码未使用。',
    )
    requireValue(!closed, '本地网关已关闭')
    let memberToken
    if (recovery) {
      if (db.enrollment) {
        const receipt = await db.enrollment({ kind: 'join', fingerprint: key, project: projectId })
        memberToken = receipt.memberToken
        requireValue(memberToken, '无法准备成员凭据')
      } else {
        memberToken = pending?.projectId === projectId ? pending.memberToken : secret()
        await db.prepareEnrollment(key, projectId, memberToken)
      }
    }
    requireValue(!closed, '本地网关已关闭')
    let creds
    try {
      creds = await joinProject({
        url,
        invite,
        owner,
        projectId,
        memberToken,
        intent: d.intent,
        deviceLabel: d.deviceLabel,
      })
    } catch (error) {
      if (!memberToken || error.code) throw error
      try {
        creds = await recoverMembership({ url, owner, projectId, memberToken, device })
      } catch {
        throw Error(
          '没有收到加入结果。请保留原服务地址、邀请码和名字，恢复连接后再次点击加入，先核对原身份。',
        )
      }
    }
    return install(creds)
  }
  const creating = new Map()
  const dispatch = async (op, d = {}, signal) => {
    requireValue(!closed, '本地网关已关闭')
    if (op === 'watch') {
      requireValue(Number.isSafeInteger(d.revision), '无效的订阅版本')
      return { revision: await changes.wait(d.revision, 22000, signal) }
    }
    if (op === 'createProject' || op === 'joinProject' || op === 'projectResult') {
      const receipt = registration(op === 'projectResult' ? d.operation : op, d)
      if (receipt) {
        const creatingLocal = creating.get(receipt.key)
        if (creatingLocal) {
          requireValue(creatingLocal.input === receipt.input, '项目请求内容已变化，请重新核对')
          const { id } = await creatingLocal.promise
          return { id, replayed: true }
        }
        const existing = [...profiles.values()].find((e) => e.project.registration?.key === receipt.key)
        if (existing) {
          requireValue(
            existing.project.registration.input === receipt.input,
            '项目请求内容已变化，请重新核对',
          )
          return { id: existing.project.id, replayed: true }
        }
        if (joining?.receipt?.key === receipt.key) {
          requireValue(joining.receipt.input === receipt.input, '项目请求内容已变化，请重新核对')
          return joining
        }
      }
      if (op === 'projectResult') return { id: null }
      if (worker && op === 'createProject') {
        const promise = desktopStore('createLocal', {
          name: directoryField(d.name),
          owner: directoryField(d.owner),
          receipt,
        }).then((p) => (p.replayed ? p : activate(p)))
        if (receipt) creating.set(receipt.key, { input: receipt.input, promise })
        try {
          return await promise
        } finally {
          if (receipt) creating.delete(receipt.key)
        }
      }
      if (op === 'createProject') return addProject(newProject(d.name, d.owner), receipt)
      requireValue(!joining, '另一项入组请求正在处理，请稍后再试')
      joining = enroll(d, receipt)
      joining.receipt = receipt
      try {
        return await joining
      } finally {
        joining = undefined
      }
    }
    if (op === 'prepareDemo') {
      preparingDemo ??= prepareDemo().finally(() => {
        preparingDemo = undefined
      })
      return preparingDemo
    }
    if (op === 'selectProject') {
      const next = project(d.projectId).project.id
      if (next !== current) review = null
      current = next
      writeFileSync(preference, current)
      return { ok: true }
    }
    if (op === 'appearance') {
      const { key, value } = d
      requireValue(
        (key === 'theme' && ['light', 'dark', 'system'].includes(value)) ||
          (['compactNav', 'landscape', 'showAgents', 'inspector', 'ctrlEnterSends'].includes(key) &&
            typeof value === 'boolean') ||
          (key === 'navWidth' && Number.isInteger(value) && value >= 196 && value <= 340) ||
          (key === 'infoWidth' && Number.isInteger(value) && value >= 260 && value <= 560),
        '无效的外观选项',
      )
      const prefs = worker
        ? await desktopStore('preferences', { kind: op, key, value })
        : db.updateUI('device', { [key]: value })
      changes.notify()
      return prefs
    }
    if (op === 'starDocument') {
      const entry = project(d.projectId)
      const { id, credentials } = entry.project
      requireValue(
        d.team === !!credentials &&
          entry.status !== 'unauthorized' &&
          typeof d.starred === 'boolean' &&
          typeof d.path === 'string' &&
          d.path.length &&
          d.path.length <= 1024,
        '请重新打开资料',
      )
      const scope = 'library:' + id
      const key = d.team ? 'team' : 'local'
      let prefs
      if (worker)
        prefs = await desktopStore('preferences', {
          kind: op,
          projectId: id,
          team: d.team,
          path: d.path,
          starred: d.starred,
        })
      else {
        const next = (db.ui(scope)[key] || []).filter((path) => path !== d.path)
        if (d.starred) next.unshift(d.path)
        requireValue(next.length <= 200, '最多可收藏 200 份资料')
        prefs = db.updateUI(scope, { [key]: next })
      }
      changes.notify()
      return prefs
    }
    if (op === 'pinSpace') {
      const { id, spaces } = project(d.projectId).project
      requireValue(typeof d.pinned === 'boolean' && spaces.some((s) => s.id === d.spaceId), '无效的空间')
      if (worker) {
        const prefs = await desktopStore('preferences', {
          kind: op,
          projectId: id,
          spaceId: d.spaceId,
          pinned: d.pinned,
        })
        changes.notify()
        return prefs
      }
      const scope = 'spaces:' + id
      const pins = new Set(db.ui(scope).pins)
      if (d.pinned) pins.add(d.spaceId)
      else pins.delete(d.spaceId)
      const prefs = db.updateUI(scope, { pins: [...pins].filter((key) => spaces.some((s) => s.id === key)) })
      changes.notify()
      return prefs
    }
    if (op === 'state') {
      // Capture before building the snapshot. A change during or after
      // assembly must wake the first watch even if registration happens later.
      const watchRevision = changes.revision
      if (!d.projectId && !current) {
        const appearance = worker
          ? (await desktopStore('preferences', { kind: 'read' })).appearance
          : db.ui('device')
        return { watchRevision, project: null, projects: [], appearance, startAtHome: true }
      }
      const entry = project(d.projectId || current)
      const snapshot = db.readMessages ? await entry.desktopSnapshot() : undefined
      const settings =
        snapshot?.settings ??
        (worker && (await desktopStore('preferences', { kind: 'read', projectId: entry.project.id })))
      const state = entry.state(snapshot)
      return {
        watchRevision,
        startAtHome: !demo && !d.projectId && !!entry.project.demo,
        appearance: settings?.appearance ?? db.ui('device'),
        pins: settings?.pins ?? db.ui('spaces:' + entry.project.id).pins ?? [],
        stars:
          state.relay?.status === 'unauthorized'
            ? {}
            : (settings?.stars ?? db.ui('library:' + entry.project.id)),
        projects: [...profiles.values()]
          .filter((p) => demo || !p.project.demo)
          .map((entry) => ({
            id: entry.project.id,
            name: entry.project.name,
            demo: !!entry.project.demo,
            rotationDemo: !!entry.project.demo && entry.project.demoScenario === 'api-key-rotation',
            unread:
              entry.project.id === state.project.id
                ? state.spaces.reduce((n, s) => n + s.unread, 0)
                : Object.values(entry.unread()).reduce((n, v) => n + v, 0),
          })),
        canLaunch: !!launch,
        canInstallDrivers: !!driverInstaller,
        reusableDrivers: [...reusableDrivers(entry)].map(
          ([
            key,
            {
              manifest: { id, label, version },
            },
          ]) => ({ key, id, label, version }),
        ),
        demoSetupPending: !!entry.project.demoSetup,
        ...state,
      }
    }
    const entry = project(d.projectId)
    if (op === 'gitConfigure' && entry.project.demoSetup)
      requireValue(!preparingDemo, '正在准备示例资料，请稍后再连接仓库')
    if (op === 'installDriver') return installDriver(entry, d.reuseKey)
    if (op === 'openPluginSession') {
      const target = directory.registrations.get(d.pluginId)
      const allowed = () =>
        !closed &&
        !entry.project.accessBlocked &&
        entry.status !== 'unauthorized' &&
        directory.registrations.get(d.pluginId) === target &&
        pluginEnabled(entry.project, d.pluginId, directory.available)
      requireValue(
        driverInstaller?.confirmOpen && !target?.plugin.builtin && target?.plugin.openSession && allowed(),
        '此插件不能新建会话',
      )
      if (!(await driverInstaller.confirmOpen(target.plugin.label))) return { cancelled: true }
      requireValue(allowed(), '插件已变更')
      await target.adapter.openSession({ signal: target.controller.signal })
      return { opened: true }
    }
    const result = await entry.action(op, d)
    if (op === 'removePlugin' || op === 'setPlugin') syncDrivers()
    if (op === 'gitConfigure' && entry.project.demoSetup && !closed) {
      // User-selected repositories are never candidates for example setup.
      db.save({ ...entry.project, demoSetup: undefined })
      delete entry.project.demoSetup
    }
    if (
      result?.advanced ||
      [
        'send',
        'acceptQuestion',
        'decide',
        'gitConfigure',
        'propose',
        'approve',
        'reject',
        'gitSync',
        'retryDelivery',
        'cancelDelivery',
      ].includes(op)
    )
      changes.notify()
    return result
  }
  const action = (op, data, signal) =>
    passive.has(op)
      ? dispatch(op, data, signal)
      : track(() => dispatch(op, data, signal), op === 'library' && data?.op === 'save')
  const admin = worker ? null : secret()
  async function privateRequest(method, { raw, token }, signal) {
    requireValue(worker && !closed, '本机网关未就绪')
    const body = JSON.parse(raw)
    if (method === 'workspace') {
      requireValue(body.action !== 'prepareDemo', '请创建或加入项目')
      return action(body.action, body.data, signal)
    }
    if (method === 'session') {
      const run = () => project(body.projectId).pairs.request(body, token, signal)
      return ['listen', 'push'].includes(body.op) ? run() : track(run)
    }
    requireValue(method === 'agent', '未知请求')
    const run = () => project(body.projectId).mcp(body, token, signal)
    return body.action === 'noticeWatch' || (body.action === 'attach' && body.params?.heartbeat)
      ? run()
      : track(run)
  }
  if (!worker)
    server = createServer(async (req, res) => {
      const json = (status, value) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(value))
      }
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'" +
          (tauri ? ' ipc: http://ipc.localhost' : '') +
          "; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      )
      if (
        closed ||
        'http://' + req.headers.host !== origin ||
        (req.headers.origin && req.headers.origin !== origin)
      )
        return json(403, { error: '仅允许本机应用访问' })
      const path = req.url.split('?')[0]
      if (req.method === 'GET') {
        const rel = path === '/' ? 'index.html' : path.slice(1)
        if (!/^(?:index\.html|assets\/[\w.-]+)$/.test(rel) || !types[extname(rel)])
          return json(404, { error: '文件不存在' })
        try {
          const data = await readFile(join(dist, rel))
          res.writeHead(200, { 'Content-Type': types[extname(rel)] })
          return res.end(data)
        } catch {
          return json(404, { error: '请先执行 npm run build' })
        }
      }
      if (req.method !== 'POST' || !['/api', '/mcp', '/current'].includes(path))
        return json(404, { error: '请求无效' })
      if (path === '/current' && (req.headers.origin || req.headers['sec-fetch-site']))
        return json(403, { error: '仅限本机会话命令' })
      const token = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || '')?.[1]
      if (!token || (path === '/api' && token !== admin))
        return json(403, { error: '网关凭据失效，请重新打开客户端' })
      if (req.headers['content-type'] !== 'application/json') return json(415, { error: '需要 JSON 请求' })
      let counted = true
      operations++
      const release = () => {
        if (!counted) return
        counted = false
        operations--
      }
      try {
        const chunks = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > maxPayload) return json(413, { error: '内容过长' })
          chunks.push(chunk)
        }
        const body = JSON.parse(Buffer.concat(chunks).toString())
        if (
          (path === '/api' && passive.has(body.action)) ||
          (path === '/mcp' &&
            (body.action === 'noticeWatch' || (body.action === 'attach' && body.params?.heartbeat))) ||
          (path === '/current' && ['listen', 'push'].includes(body.op))
        )
          release()
        if (!demo && path === '/api' && body.action === 'prepareDemo')
          return json(400, { error: '请创建或加入项目' })
        const aborted = new AbortController()
        res.once('close', () => aborted.abort())
        const result =
          path === '/api'
            ? await dispatch(body.action, body.data, aborted.signal)
            : path === '/current'
              ? await project(body.projectId).pairs.request(body, token, aborted.signal)
              : await project(body.projectId).mcp(body, token, aborted.signal)
        if (!res.destroyed) json(200, result ?? { ok: true })
      } catch (e) {
        json(400, { error: e.message || '操作失败' })
      } finally {
        // Also wait for the response to leave the process, even for a completed
        // write, so a client is not left guessing whether to repeat a request.
        if (res.destroyed || res.writableFinished) release()
        else {
          res.once('finish', release)
          res.once('close', release)
        }
      }
    })
  try {
    const bound = worker ? desktopPort : await listenLocal(server, port)
    origin = 'http://127.0.0.1:' + bound
    if (!worker) {
      writeFileSync(endpoint, JSON.stringify({ port: bound, pid: process.pid, instance: instanceId }), {
        mode: 0o600,
      })
      published = true
    }
  } catch (error) {
    await close()
    throw error
  }
  ticker = setInterval(() => {
    for (const entry of profiles.values()) entry.tick(Date.now())
  }, 2000)
  // Only the desktop process can open a registered application protocol after a trusted click.
  async function openDesktop(projectId, pluginId) {
    const entry = project(projectId)
    const target = directory.registrations.get(pluginId)
    requireValue(
      !closed &&
        target?.plugin.builtin &&
        target.plugin.desktopUrl &&
        target.plugin.openSession &&
        !entry.project.accessBlocked &&
        entry.status !== 'unauthorized' &&
        pluginEnabled(entry.project, pluginId, directory.available),
      '无法打开所选工具，请检查安装状态和项目接入设置。',
    )
    await track(() => target.adapter.openSession({ signal: target.controller.signal, openProtocol }))
  }
  // Only return the current project's recent metadata, never message bodies or local session paths.
  async function islandActivity({ projectId, previewText = false }) {
    const entry = profiles.get(current)
    const available = () =>
      !closed &&
      current === projectId &&
      entry &&
      profiles.get(current) === entry &&
      !entry.project.demo &&
      !entry.project.accessBlocked &&
      entry.status !== 'unauthorized'
    requireValue(available(), '请重新核对当前项目')
    const { items } = await entry.action('collaboration', { projectId })
    requireValue(available(), '请重新核对当前项目')
    // A reply and its original question are a single completed handoff.
    // Collapse only a confirmed pair in this preview, never in the activity log.
    const replies = new Set(items.filter((x) => x.kind === 'reply').map((x) => x.messageId))
    const latestRead = new Map()
    const preview = items.filter((x) => {
      if (x.kind === 'ask' && x.answerId && replies.has(x.answerId)) return false
      if (x.kind !== 'file' && x.kind !== 'attachment') return true
      const signature = JSON.stringify([x.actorId, x.path, x.version, x.messageId, x.trailFor])
      const previous = latestRead.get(signature)
      if (previous && previous.at - x.at < 120_000) {
        previous.visits = (previous.visits || 1) + 1
        return false
      }
      latestRead.set(signature, x)
      return true
    })
    const highlights = [
      preview.find((x) => x.needsMe),
      preview.find((x) => x.waitingForId && !x.needsMe),
      preview.find((x) => x.path),
      preview.find((x) => x.peerId && !x.path && !x.waitingForId),
    ]
    const recent = [...new Set([...highlights.filter(Boolean), ...preview])].slice(0, 12)
    const endpoint = new Map(entry.roster().map((a) => [a.id, a]))
    const label = (id, name) => {
      const a = endpoint.get(id)
      return a && !a.local && a.host !== 'Human' && a.owner ? a.owner + '的 ' + name : name
    }
    // Only link replies to visible, verified question/answer pairs. No guessing by time.
    const roots = new Map(items.filter((x) => x.kind === 'ask' && x.answerId).map((x) => [x.answerId, x]))
    const snippet = (id) => {
      if (previewText !== true || !id) return undefined
      const m = entry.db.get(projectId, id)
      if (!m || m.status === 'cancelled' || !['ask', 'reply'].includes(m.kind)) return undefined
      const text = Array.from(m.body.replace(/[\s\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim())
      return text.slice(0, 76).join('') + (text.length > 76 ? '…' : '')
    }
    const summary = (kind, id) => {
      const root = kind === 'reply' && roots.get(id)
      if (!root && kind !== 'ask') return {}
      return {
        ...(root && { questionKey: root.key, askedAt: root.at }),
        ...(previewText === true && {
          questionPreview: snippet(root ? root.messageId : id),
          answerPreview: root ? snippet(id) : undefined,
        }),
      }
    }
    return {
      projectId,
      items: recent.map(
        ({
          key,
          kind,
          at,
          actorId,
          actorName,
          peerId,
          peerName,
          spaceName,
          path,
          trailFor,
          visits,
          version,
          messageId,
          status,
          reason,
          needsMe,
          waitingForId,
          mentions,
        }) => ({
          key,
          kind,
          at,
          actorId,
          actorName: label(actorId, actorName),
          peerName: label(peerId || mentions?.[0]?.id, peerName || mentions?.[0]?.name),
          ...summary(kind, messageId),
          spaceName,
          file: path?.split('/').pop(),
          ...(trailFor && { trailFor }),
          ...(visits && { visits }),
          ...(kind === 'file' && /^\d{1,9}$/.test(version) && { version }),
          messageId,
          status,
          reason,
          needsMe,
          waiting: !!waitingForId,
        }),
      ),
    }
  }
  // Private desktop pipe only. A read creates one short-lived receipt bound to
  // the exact pending request. The panel can submit only the receipt, never an arbitrary message ID.
  async function islandDecision({ projectId, ticket, approved, index = 0, messageId }) {
    const entry = profiles.get(current)
    const p = entry?.project
    requireValue(
      !closed && p && p.id === projectId && !p.demo && !p.accessBlocked && entry.status !== 'unauthorized',
      '请重新核对当前项目',
    )
    const describe = (m) => {
      const source = p.agents.find((a) => a.id === m?.from && !a.sample && a.spaceIds.includes(m.spaceId))
      const space = p.spaces.find((s) => s.id === m?.spaceId)
      if (
        !source ||
        !space ||
        m.kind !== 'decision' ||
        m.to !== p.humanId ||
        m.status !== 'pending' ||
        m.attachment ||
        m.fileName ||
        !m.body ||
        m.body.length > 600 ||
        /[\u202a-\u202e\u2066-\u2069]/u.test(m.body)
      )
        return null
      return {
        project: p.name,
        space: space.name,
        sender:
          source.local === false && source.host !== 'Human' && source.owner
            ? source.owner + '的 ' + source.name
            : source.name,
        host: source.host,
        body: m.body,
        createdAt: m.createdAt,
      }
    }
    if (ticket != null || approved != null) {
      const seen = review
      requireValue(seen && seen.ticket === ticket && typeof approved === 'boolean', '请重新查看决策')
      review = null
      requireValue(
        seen.projectId === projectId &&
          seen.until > Date.now() &&
          fingerprint(describe(db.get(projectId, seen.id))) === seen.snapshot,
        '决策已变化，请重新查看',
      )
      await action('decide', { projectId, id: seen.id, approved, body: '' })
      return { recorded: true }
    }
    review = null
    const rows = db
      .openItems(projectId, [], p.humanId)
      .filter((m) => m.kind === 'decision' && m.to === p.humanId && m.status === 'pending')
    if (messageId != null) index = rows.findIndex((row) => row.id === messageId)
    requireValue(Number.isInteger(index) && index >= 0 && index < rows.length, '没有对应的待决策请求')
    const m = rows[index],
      card = describe(m)
    if (!card) return { index, total: rows.length, full: true, target: m.id }
    review = {
      ticket: randomUUID(),
      projectId,
      id: m.id,
      until: Date.now() + 90000,
      snapshot: fingerprint(card),
    }
    return { index, total: rows.length, target: m.id, ticket: review.ticket, ...card }
  }
  return {
    origin,
    url: worker ? undefined : origin + '/#session=' + admin,
    ...(worker && { privateRequest }),
    action,
    close,
    openDesktop,
    updateBlocker,
    islandActivity,
    islandDecision,
  }
}
