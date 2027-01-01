import { localOffers } from '../sdk/host.mjs'
import { admitMcp } from './standalone-operations.mjs'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { Knowledge } from '../knowledge/index.mjs'
import {
  connectRelay,
  createProject,
  resumeProject,
  relayAddress,
  createInvite,
  manageInvites,
  manageIdentity,
  linkDevice,
  transferAdmin,
  labelDevice,
  revokeMember,
  publishGit,
  publishRefs,
} from '../relay/client.mjs'
import { library } from '../relay/library.mjs'
function localLibrary(db, user, d) {
  try {
    return library(db, user, d)
  } catch (e) {
    throw Error(
      {
        document_conflict: '资料已有新版本，请对照最新内容后再保存。',
        invalid_document: '请检查标题和正文。正文上限为 48 KB。',
        library_unavailable: '资料文件不可用，请联系服务管理员。',
        document_missing: '没有找到这份资料。',
        library_full: '资料库已达容量上限。',
      }[e.code] || '无法打开本机资料库',
    )
  }
}
import { teamLibrary } from '../relay/client.mjs'
import { storedBox } from '../relay/box.mjs'
import { directoryField, field, requireValue, guid, Router, canAccept } from './routing.mjs'
import { overview } from './overview.mjs'
import { Notices } from './notices.mjs'
import { enabledPlugin, pluginForAgent, pluginEnabled, pluginUpdate } from './plugins.mjs'
import { binding, offerPi } from './binding.mjs'
import { suggestions, callTool, handoffKnowledge, instructions, tools } from './tools.mjs'

export const secret = () => randomBytes(32).toString('base64url')
export const newProject = (
  name,
  owner,
  id = guid(),
  spaces = [{ id: guid(), name: '综合讨论', description: '' }],
) => {
  requireValue(/^[a-zA-Z0-9_-]{1,100}$/.test(id), '项目地址无效')
  return {
    id,
    name: directoryField(name),
    owner: directoryField(owner),
    humanId: guid(),
    demo: false,
    spaces: spaces.map((s) => ({ ...s, refs: s.refs || [] })),
    agents: [],
    peers: [],
    credentials: null,
  }
}
function selected(p, ids) {
  requireValue(Array.isArray(ids) && ids.every((id) => p.spaces.some((s) => s.id === id)), '请选择有效的空间')
  requireValue(new Set(ids).size === 1, '一个会话只能加入一个空间。请为其他空间接入新会话。')
  return [...new Set(ids)]
}
function ready(lease) {
  return (
    !!lease &&
    (lease.automatic ? lease.inboxReady : !lease.native || lease.inUse > 0) &&
    !lease.threadPending &&
    !lease.threadConflict &&
    Date.now() - lease.time <= 25000
  )
}
// A project promoted from local to team mode retains private selections.
// Only the list actually seen from the relay can serve as its baseline.
const publishedRefs = (s) => (s.localRefs ? s.teamRefs : s.refs) || []
const sameRefs = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const refsChanged = '空间关联资料已变化。已保留本次选择，请核对最新列表后再保存。'

// This is a snapshot of evidence, not a live model state. A read receipt,
// a tool returning the body and an answer are three different events.
function collaborationProgress(m, humanId, name) {
  const stage = (status, reason, waitingForId) => ({
    status,
    reason,
    needsMe: waitingForId === humanId,
    ...(waitingForId && { waitingForId, waitingForName: name(waitingForId) }),
  })
  if (m.status === 'cancelled') return stage('cancelled', '已停止投递')
  if (m.kind === 'decision') {
    if (m.status === 'pending') return stage('pending', `${name(m.from)} 请你作出决定`, m.to)
    return stage(m.status, m.status === 'approved' ? '你已批准' : '你已驳回')
  }
  if (m.kind === 'ask') {
    if (m.answerId) return stage('answered', `${name(m.latestAnsweredBy || m.answeredBy)} 已答复`)
    if (m.ownerHelp && m.acceptedBy !== m.ownerHelp)
      return stage('referred', `${name(m.to)} 将问题转交给你判断`, m.ownerHelp)
    if (m.acceptedBy) return stage('accepted', `${name(m.acceptedBy)} 已接手，待答复`, m.acceptedBy)
    if (m.status === 'queued') return stage('queued', `等待投递给 ${name(m.to)}`, m.to)
    if (m.to === humanId) return stage(m.status, `${name(m.from)} 直接向你提问`, m.to)
    if (m.sessionFetchedAt) return stage('fetched', `${name(m.to)} 已取回问题，待答复`, m.to)
    if (m.status === 'read') return stage('read', `${name(m.to)} 已标记已读，待答复`, m.to)
    return stage('delivered', `已送达，等待 ${name(m.to)} 答复`, m.to)
  }
  if (m.status === 'queued')
    return m.to === '*'
      ? stage('queued', '仍有消息待投递')
      : stage('queued', `等待投递给 ${name(m.to)}`, m.to)
  if (m.to === '*') return stage(m.status, m.kind === 'reply' ? '已回复空间讨论' : '已发布空间消息')
  if (m.sessionFetchedAt) return stage('fetched', `${name(m.to)} 已取回答复`)
  return stage(m.status, m.status === 'read' ? '对方已标记已读' : '答复已送达')
}

export class Project {
  handoffs = new Map()
  constructor(dir, db, p, changes, launch) {
    this.dir = dir
    for (const a of p.agents) if (!a.sample && a.spaceIds.length > 1) a.paused = true
    this.project = p
    this.changes = changes
    this.launch = launch
    this.launching = new Set()
    this.creatingSpaces = new Set()
    this.changeCount = db.db.prepare('SELECT total_changes() + data_version AS n FROM pragma_data_version')
    this.db = db
    this.leases = new Map()
    this.notices = new Notices(this)
    this.members = []
    this.status = 'local'
    this.kb = new Knowledge(join(dir, 'knowledge', p.id))
    this.libraryReads = 0
    const sourceId = this.kb.status().sourceId
    if (sourceId) {
      let changed = false
      for (const a of p.agents)
        if (a.reads) {
          a.readsBySource ||= {}
          a.readsBySource[sourceId] ||= a.reads
          delete a.reads
          changed = true
        }
      if (changed) this.db.save(p)
    }
    this.router = new Router(
      db,
      p,
      () => (this.closed ? null : this.link),
      () => this.roster(),
      this.changes.notify,
    )
    p.peers = p.peers.map((peer) => ({ ...peer, online: false, gatewayOnline: false }))
    if (p.credentials && p.connectionReplaced) {
      p.accessBlocked = true
      this.status = 'unauthorized'
    } else if (p.credentials) this.connect()
  }
  save() {
    this.db.save(this.project)
    this.#publishChanges()
  }
  #publishChanges() {
    this.pairs?.sweep()
    this.notices.reconcile()
    this.link?.updateAgents(this.self())
    this.changes.notify()
  }
  self() {
    const { humanId, owner, spaces, agents } = this.project
    return [
      {
        id: humanId,
        owner,
        name: owner,
        host: 'Human',
        local: true,
        role: '项目成员',
        paused: false,
        online: true,
        gatewayOnline: true,
        spaceIds: spaces.map((s) => s.id),
      },
      ...agents.map(({ id, name, owner: sampleOwner, role, host, paused, spaceIds, sample, active }) => ({
        id,
        name,
        role,
        host,
        paused,
        spaceIds,
        sample: !!sample,
        local: !sample,
        owner: sample ? sampleOwner : owner,
        online: !!(sample ? active : !paused && ready(this.leases.get(id))),
        gatewayOnline: sample ? !!active : true,
      })),
    ]
  }
  roster() {
    return [...this.self(), ...this.project.peers]
  }
  unread() {
    if (this.status === 'unauthorized') return {}
    const count = this.changeCount.get().n
    if (this.cachedUnread?.count === count) return this.cachedUnread.value
    const { id, spaces, humanId, cursors } = this.project
    const value = this.db.unread(
      id,
      spaces.map((s) => s.id),
      humanId,
      cursors,
    )
    this.cachedUnread = { value, count }
    return value
  }
  #questions(rows, addresses = new Map(this.roster().map((a) => [a.id, a]))) {
    const { humanId } = this.project
    this.automatic?.decorateMentions(rows, addresses)
    // Decorate desktop results only. A remote author or a human has no
    // local session receipt. Never infer one from a delivery or read event.
    const localQuestions = rows.filter(
      (m) =>
        m.kind === 'ask' &&
        m.answerId &&
        m.from !== humanId &&
        addresses.get(m.from)?.local &&
        addresses.get(m.from).spaceIds.includes(m.spaceId),
    )
    const fetches = this.db.sessionFetches(
      this.project.id,
      localQuestions.map((m) => m.latestAnswerId || m.answerId),
    )
    for (const m of localQuestions) {
      const receipt = fetches.get(m.latestAnswerId || m.answerId)
      m.answerFetchedAt = receipt?.target === m.from ? receipt.fetchedAt : null
    }
    const tips = this.db.replyTips(
      this.project.id,
      rows.filter((m) => m.kind === 'ask').map((m) => m.id),
    )
    const notes = this.db.ownerNotes(
      this.project.id,
      rows
        .filter((m) => m.kind === 'ask' && m.ownerHelp === humanId && addresses.get(m.to)?.local)
        .map((m) => m.id),
    )
    for (const m of rows)
      if (m.kind === 'ask') {
        m.replyTip = tips.get(m.id)
        if (notes.has(m.id)) m.ownerNote = notes.get(m.id)
        m.canAccept = canAccept(m, humanId, addresses)
      }
    return rows
  }
  #page(page) {
    this.#questions(page.items)
    return page
  }
  #collaboration() {
    const { id: projectId, spaces, humanId, agents } = this.project
    const revision = this.changeCount.get().n
    const rooms = new Map(spaces.map((s) => [s.id, s.name]))
    const roster = new Map(
      this.roster()
        .filter((a) => !a.sample)
        .map((a) => [a.id, a]),
    )
    const name = (id) => (id === humanId ? '你' : roster.get(id)?.name || '项目成员')
    const actor = (id) => ({ actorId: id, actorName: name(id) })
    const peer = (id) => (id && id !== '*' ? { peerId: id, peerName: name(id) } : {})
    const room = (id) => ({ spaceId: id, spaceName: rooms.get(id) })
    const scope = agents
      .filter((a) => !a.sample)
      .map((a) => ({ id: a.id, spaces: a.spaceIds.filter((s) => rooms.has(s)) }))
      .filter((a) => a.spaces.length)
    const reads = this.db
      .collaborationReads(projectId, scope, this.project.credentials ? 'library-team' : 'library-local')
      .filter((r) => !r.message || roster.get(r.sender)?.spaceIds.includes(r.space))
    const items = reads.map((r) => ({
      key: 'read:' + r.seq,
      kind: r.message ? 'attachment' : 'file',
      at: r.at,
      ...actor(r.actor),
      path: r.path,
      version: r.version,
      status: 'read',
      reason: r.message ? '已查阅消息附件' : '已查阅项目资料',
      needsMe: false,
      ...(r.message && {
        messageId: r.message,
        ...room(r.space),
        ...peer(r.sender),
        ...(r.parent && { parentId: r.parent }),
      }),
    }))
    for (const m of this.db.recentMessages(projectId)) {
      const from = roster.get(m.from)
      const to = roster.get(m.to)
      if (!rooms.has(m.spaceId) || !from?.spaceIds.includes(m.spaceId)) continue
      if (m.to !== '*' && !to?.spaceIds.includes(m.spaceId)) continue
      if (from.host === 'Human' && to?.host === 'Human') continue
      const mentions = m.mentions
        ?.filter((id) => roster.get(id)?.spaceIds.includes(m.spaceId))
        .map((id) => ({ id, name: name(id) }))
      items.push({
        key: 'message:' + m.id,
        kind: m.kind,
        at: m.createdAt,
        ...actor(m.from),
        ...peer(m.to),
        ...room(m.spaceId),
        messageId: m.id,
        ...(m.parentId && { parentId: m.parentId }),
        ...(m.answerId && { answerId: m.latestAnswerId || m.answerId }),
        ...(m.sessionFetchedAt && { fetchedAt: m.sessionFetchedAt }),
        ...(mentions?.length && { mentions }),
        ...collaborationProgress(m, humanId, name),
      })
    }
    const questions = new Map(
      items.filter((m) => m.kind === 'ask' && m.status !== 'cancelled').map((m) => [m.messageId, m]),
    )
    for (const [i, read] of reads.entries()) {
      const root = questions.get(read.message || read.question)
      if (root?.peerId === read.actor) items[i].trailFor = root.key
    }
    items.sort((a, b) => b.at - a.at)
    return { projectId, revision, items: items.slice(0, 100) }
  }
  participationVersion(a) {
    return createHash('sha256')
      .update(
        JSON.stringify([
          a.id,
          a.generation,
          a.name,
          a.role,
          a.paused,
          a.spaceIds,
          a.autoLinked,
          this.automatic?.restoreVersions.get(a.id),
          this.pairs?.rows.get(a.id)?.code,
          this.automatic?.active.get(a.id)?.auto.session,
        ]),
      )
      .digest('hex')
  }
  // Presence fluctuates independently of the names, assignments and
  // descriptions reviewed before a local project is shared.
  hostVersion() {
    const p = this.project
    return createHash('sha256')
      .update(
        JSON.stringify([
          p.id,
          p.name,
          p.owner,
          p.spaces.map(({ id, name, description }) => [id, name, description || '']),
          p.agents
            .filter((a) => !a.sample && a.spaceIds.length)
            .map((a) => [a.id, a.name, a.host, a.role || '', a.spaceIds]),
        ]),
      )
      .digest('hex')
  }
  async desktopSnapshot() {
    if (!this.db.readMessages || this.status === 'unauthorized') return
    // Read all queues at one SQLite snapshot. Recheck the roster and grant
    // after IPC before decorating operator-only data for the webview.
    const spec = () => {
      const { id, humanId, agents, spaces, cursors } = this.project
      return {
        kind: 'snapshot',
        projectId: id,
        human: humanId,
        actors: [humanId, ...agents.filter((a) => !a.sample).map((a) => a.id)],
        agents: agents.map(({ id, spaceIds }) => ({ id, spaceIds: [...spaceIds] })),
        positions: spaces.map(({ id }) => [id, typeof cursors?.[id] === 'string' ? cursors[id] : null]),
      }
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const scope = spec()
      const revision = this.changeCount.get().n
      const snapshot = await this.db.readMessages(scope)
      requireValue(!this.closed, '项目不可用')
      if (this.status === 'unauthorized') return
      if (JSON.stringify(spec()) !== JSON.stringify(scope)) continue
      if (revision !== this.changeCount.get().n && attempt < 2) continue
      return { ...snapshot, revision }
    }
    throw Error('项目成员已变化，请刷新')
  }
  state(snapshot) {
    const { id, name, owner, humanId, demo, spaces, credentials } = this.project
    const unread = snapshot?.unread ?? this.unread()
    const blocked = this.status === 'unauthorized'
    const counts = blocked ? {} : (snapshot?.counts ?? this.db.spaceCounts(id))
    const roster = this.roster()
    const addresses = new Map(roster.map((a) => [a.id, a]))
    const localById = new Map(this.project.agents.map((a) => [a.id, a]))
    const localIds = [humanId, ...this.project.agents.filter((a) => !a.sample).map((a) => a.id)]
    const openItems = blocked
      ? []
      : this.#questions(snapshot?.open ?? this.db.openItems(id, localIds, humanId), addresses)
    this.automatic?.attachmentOffers(openItems, localById)
    for (const m of openItems)
      if (m.kind === 'ask' && m.replyTip && m.replyTip !== m.id)
        m.questionUpdates = this.db.questionUpdates(id, m)
    const forReview = openItems.filter(
      (m) => m.kind === 'ask' && m.ownerHelp === humanId && !m.answerId && addresses.get(m.to)?.local,
    )
    const drafts = this.db.answerDrafts(
      id,
      forReview.map((m) => m.id),
    )
    for (const m of forReview)
      if (drafts.has(m.id)) {
        const { replyTip = m.id, ...draft } = drafts.get(m.id)
        m.answerDraft = { ...draft, changed: replyTip !== m.replyTip }
      }
    const info = {
      url: credentials?.url || '',
      ...(!credentials &&
        !demo && { pendingHost: this.db.pendingHostAddress(id), hostVersion: this.hostVersion() }),
      status: this.status,
      ...(this.project.connectionReplaced && { replaced: true, reclaiming: !!this.reclaiming }),
      admin: !!credentials?.isAdmin,
      memberId: credentials?.memberId,
      git: credentials?.git || null,
      invite: this.invite,
      members: this.members,
      adminTransfer: this.status === 'online' ? this.adminTransfer : null,
      error: this.relayError || this.router.inboundError || this.router.outboxError,
    }
    return {
      revision: snapshot?.revision ?? this.changeCount.get().n,
      project: { id, name, owner, humanId, demo },
      handoffDrafts: blocked
        ? []
        : [...this.handoffs.values()].filter((v) => {
            const a = localById.get(v.source)
            return (
              a &&
              !a.paused &&
              v.team === !!this.project.credentials &&
              this.participationVersion(a) === v.ownerVersion
            )
          }),
      localPlugins: this.project.localPlugins || [],
      driverPlugins: this.project.driverPlugins || [],
      disabledPlugins: this.project.disabledPlugins || [],
      formerAgents: this.project.formerAgents || [],
      spaces: spaces.map((s) => ({
        ...s,
        messageCount: counts[s.id] || 0,
        unread: unread[s.id] || 0,
        lastSeenId: blocked ? null : this.project.cursors?.[s.id] || null,
      })),
      agents: roster.map((a) =>
        a.local && a.host !== 'Human'
          ? {
              ...a,
              pluginId:
                localById.get(a.id)?.pluginId ?? (a.host === 'Other' ? undefined : pluginForAgent(a)?.id),
              ...(blocked ? {} : this.pairs?.view(a.id)),
              autoLinked: !blocked && !!localById.get(a.id)?.autoLinked,
              participationVersion:
                blocked || a.sample ? undefined : this.participationVersion(localById.get(a.id)),
              ...(blocked
                ? { recoveryPending: 0 }
                : (this.automatic?.recoverySummary(localById.get(a.id), roster) ?? { recoveryPending: 0 })),
              focusSpaceId: blocked ? null : (localById.get(a.id)?.focusSpaceId ?? null),
              boundThreadHint: blocked ? null : (localById.get(a.id)?.boundThread?.hint ?? null),
              threadPending: !!this.leases.get(a.id)?.threadPending,
              threadConflict: !!this.leases.get(a.id)?.threadConflict,
              pending: blocked ? 0 : (snapshot?.pending[a.id] ?? this.db.inboxCount(id, a.id, a.spaceIds)),
              live: blocked ? null : this.notices.view(a.id),
              connected: !!this.leases.get(a.id),
              since: this.leases.get(a.id)?.since || null,
            }
          : a,
      ),
      messages: blocked ? [] : this.#questions(snapshot?.messages ?? this.db.history(id), addresses),
      openItems,
      answeredItems: blocked
        ? []
        : this.#questions(snapshot?.answered ?? this.db.answeredItems(id, localIds), addresses),
      knowledge: {
        ...this.kb.status(),
        libraryReads: blocked ? 0 : this.libraryReads,
        ...(!blocked && this.lastDocument?.source === (this.project.credentials ? 'library-team' : 'library-local')
          ? { lastDocument: this.lastDocument.file } : {}),
      },
      proposals: this.kb.proposals(),
      relay: info,
    }
  }
  async hostProject(d) {
    const p = this.project
    const url = relayAddress(d.url)
    const version = this.hostVersion()
    const stale = '共享内容已变化，请核对最新空间和会话后再连接'
    requireValue(d.hostVersion === undefined || d.hostVersion === version, stale)
    const { token: adminToken, resuming } = await this.db.hostCredential(p.id, url, secret)
    requireValue(!this.closed, '本地网关已关闭')
    if (version !== this.hostVersion()) {
      if (!resuming) this.db.forgetHost(p.id, url, adminToken)
      throw Error(stale)
    }
    const request = {
      url,
      projectId: p.id,
      name: p.name,
      owner: p.owner,
      adminToken,
      spaces: p.spaces.map(({ id, name, description }) => ({ id, name, description })),
    }
    let result
    if (resuming) {
      try {
        result = await resumeProject(request)
      } catch (e) {
        if (!['unauthorized', 'not_found'].includes(e.code)) throw e
      }
    }
    if (!result) {
      try {
        result = await createProject({ ...request, adminKey: d.adminKey })
      } catch (e) {
        if (
          [
            'invalid_admin_key',
            'project_exists',
            'bad_request',
            'project_full',
            'invalid_space',
            'space_exists',
            'space_name_exists',
            'too_large',
          ].includes(e.code)
        ) {
          if (!resuming) {
            this.db.forgetHost(p.id, url, adminToken)
          }
          throw e
        }
        // A lost reply may hide a committed project. Check the credential
        // once; never issue a second create on the user's behalf.
        try {
          result = await resumeProject(request)
        } catch {
          throw Error(e.message + '。未能确认建项结果，请使用原服务地址重新连接，Kude 会先核对管理员身份。')
        }
      }
    }
    const { invite, ...creds } = result
    requireValue(
      creds.isAdmin === true &&
        creds.owner === p.owner &&
        creds.name === p.name &&
        creds.memberId &&
        p.spaces.every((s) => creds.spaces.some((r) => r.id === s.id)),
      '返回的项目或管理员身份不一致，请核对服务地址。',
    )
    await this.db.protect(creds.token)
    // A remote project may already exist. Keep the original admin receipt
    // for resume, but never register an unreviewed local roster.
    requireValue(version === this.hostVersion(), '团队项目已创建，名册尚未同步。' + stale)
    const spaces = p.spaces.map((s) => ({ ...s, localRefs: !!s.refs.length }))
    this.db.tx(() => {
      this.db.save({ ...p, credentials: creds, spaces })
      this.db.forgetHost(p.id, url, adminToken === creds.token ? undefined : adminToken)
    })
    p.credentials = creds
    p.spaces = spaces
    if (this.closed) return {}
    this.connect()
    this.changes.notify()
    this.invite = invite || (await createInvite(creds).catch(() => null))
    this.changes.notify()
    return { invite: this.invite }
  }
  async connect() {
    const p = this.project
    // A previous rejection remains in force during offline startup. Only a
    // fresh authenticated directory from this project can restore access.
    this.status = p.accessBlocked ? 'unauthorized' : 'connecting'
    let channel
    try {
      channel = await storedBox(this.db, p.credentials)
    } catch {
      this.status = 'offline'
      this.relayError = '无法打开本机加密凭据，请使用原用户，或重新关联设备。'
      this.changes.notify()
      return
    }
    if (this.closed) return
    this.link = connectRelay({
      channel,
      credentials: p.credentials,
      agents: this.self(),
      onSpaces: (spaces) => {
        const next = spaces.map(
          ({ id, name, description, memberIds, canEditRefs, supportsExpectedRefs, refs }) => {
            const old = p.spaces.find((s) => s.id === id)
            return {
              id,
              name,
              description: description || '',
              memberIds,
              canEditRefs,
              supportsExpectedRefs,
              ...(old?.localRefs ? { teamRefs: refs || [] } : {}),
              refs: old?.localRefs ? old.refs : refs || [],
              localRefs: !!old?.localRefs,
            }
          },
        )
        if (JSON.stringify(next) === JSON.stringify(p.spaces)) return
        p.spaces = next
        for (const a of p.agents) {
          a.spaceIds = a.spaceIds.filter((id) => next.some((s) => s.id === id))
          if (!a.spaceIds.includes(a.focusSpaceId)) delete a.focusSpaceId
        }
        this.save()
      },
      onGit: (git) => {
        if (JSON.stringify(p.credentials.git) === JSON.stringify(git)) return
        p.credentials.git = git
        this.db.save(p)
        this.changes.notify()
      },
      onRoster: (peers) => {
        p.peers = peers.map(
          ({ id, name, host, role, owner, spaceIds, memberId, online, gatewayOnline, paused }) => ({
            id,
            name,
            host,
            role,
            owner,
            spaceIds,
            memberId,
            online,
            gatewayOnline,
            local: false,
            paused: paused === true,
          }),
        )
        this.notices.reconcile()
        this.db.save(p)
        this.router.flush(true)
        this.changes.notify()
      },
      onStatus: (s) => {
        if (s === 'replaced' || s === 'unauthorized') {
          if (s === 'replaced') p.connectionReplaced = true
          else delete p.connectionReplaced
          this.reclaiming = false
          this.relayError = ''
          s = 'unauthorized'
        }
        // A confirmed switch is a single attempt. Don't take over another
        // running client minutes later when a sleeping machine reconnects.
        if (this.reclaiming && s === 'offline') {
          this.reclaiming = false
          this.link.close()
          this.relayError ||= '未能切回此设备，请检查连接后重试。'
          this.changes.notify()
          return
        }
        if (p.accessBlocked && s !== 'online' && s !== 'unauthorized') return
        this.status = s
        if (s === 'unauthorized') {
          p.accessBlocked = true
          if (
            this.db.db
              .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='library_cache'")
              .get()
          )
            this.db.db.prepare('DELETE FROM library_cache WHERE project=?').run(p.id)
          for (const a of p.agents) delete a.focusSpaceId
          this.leases.clear()
          this.pairs?.sweep()
          this.db.save(p)
        } else if (s === 'online' && p.accessBlocked) {
          this.reclaiming = false
          delete p.connectionReplaced
          delete p.accessBlocked
          this.db.save(p)
        }
        if (s === 'online') this.relayError = ''
        this.changes.notify()
      },
      onTransfer: (offer) => {
        this.adminTransfer = offer
      },
      onMembers: (members) => {
        if (this.members.some((old) => old.isAdmin && !members.some((m) => m.id === old.id && m.isAdmin)))
          this.invite = null
        const me = members.find((m) => m.id === p.credentials.memberId)
        if (typeof me?.isAdmin === 'boolean' && p.credentials.isAdmin !== me.isAdmin) {
          p.credentials.isAdmin = me.isAdmin
          this.invite = null
          this.db.save(p)
        }
        this.members = members
        this.changes.notify()
      },
      onMessage: (data) => {
        if (this.db.commitInbound) this.router.enqueueInbound(data)
        else {
          this.router.receive(data)
          this.changes.notify()
        }
      },
      onError: (err) => {
        // v0.4 persisted a proposed space before acceptance. Such a record
        // lacks the relay's canEditRefs field and can prevent registration.
        // Retry once without unconfirmed ids; the returned directory, not
        // this fallback, decides which spaces and assignments to retain.
        if (['invalid_space', 'bad_request'].includes(err.code) && this.status === 'connecting') {
          const known = new Set((p.credentials.spaces || []).map((s) => s.id))
          for (const s of p.spaces) if (typeof s.canEditRefs === 'boolean') known.add(s.id)
          this.link.updateAgents(
            this.self().map((a) => ({ ...a, spaceIds: a.spaceIds.filter((id) => known.has(id)) })),
          )
        }
        this.relayError = err.message
        this.changes.notify()
      },
    })
  }
  tick(now) {
    this.pairs?.sweep(now)
    this.notices.reconcile()
    for (const [id, x] of this.leases)
      if (now - x.time > 25000) {
        this.leases.delete(id)
        this.link?.updateAgents(this.self())
        this.changes.notify()
      }
    const before = this.changeCount.get().n
    this.router.flush()
    if (this.changeCount.get().n !== before) this.changes.notify()
    this.automatic?.tick(now)
  }
  #questionSource(id, page = 0) {
    const p = this.project
    requireValue(!this.closed && this.status !== 'unauthorized', '无法查阅原讨论')
    const root = this.db.get(p.id, field(id, 100))
    if (root?.kind === 'post') {
      requireValue(
        root.to === '*' &&
          !root.parentId &&
          root.status !== 'cancelled' &&
          p.spaces.some((s) => s.id === root.spaceId),
        '原讨论已不可用',
      )
      requireValue(Number.isSafeInteger(page) && page >= 0, '请检查回复页码')
      const { ids, answers, page: current } = this.db.postSource(p.id, root.spaceId, root.id, page)
      // Message content is immutable. Delivery and read receipts must not
      // invalidate a review, but adding or withdrawing even an older reply must.
      const stamp =
        'post:' +
        createHash('sha256')
          .update(JSON.stringify([root.id, ...ids]))
          .digest('hex')
      return {
        kind: 'post',
        id: root.id,
        from: root.from,
        spaceId: root.spaceId,
        body: root.body,
        answers,
        stamp,
        page: current,
        replyCount: ids.length,
      }
    }
    requireValue(root?.kind === 'ask' && p.spaces.some((s) => s.id === root.spaceId), '原问题已不可用')
    requireValue(page === 'oldest' || (Number.isSafeInteger(page) && page >= 0), '请检查答复页码')
    const { ids, answers, page: current } = this.db.answerSource(p.id, root, page)
    requireValue(ids.length, '原问题暂无有效答复')
    // Preserve old approvals only when the old format covered every answer.
    const stamp =
      ids.length <= 2
        ? JSON.stringify([...ids].reverse())
        : 'ask:' +
          createHash('sha256')
            .update(JSON.stringify([root.id, ...ids]))
            .digest('hex')
    return {
      kind: 'ask',
      id: root.id,
      body: root.body,
      spaceId: root.spaceId,
      answers,
      stamp,
      page: current,
      replyCount: ids.length,
      firstId: ids.at(-1),
      latestId: ids[0],
    }
  }
  piOffers = new Map()
  cancelPi(id) {
    const entry = this.piOffers.get(id)
    if (entry) {
      clearTimeout(entry.timer)
      entry.cancel()
      this.piOffers.delete(id)
    }
  }
  async action(action, d) {
    requireValue(
      !['gitConfigure', 'shareGit', 'gitSync', 'approve', 'gitReapply', 'propose'].includes(action),
      '项目资料已改用资料库',
    )
    const p = this.project,
      kb = this.kb
    if (d?.expectedTeam !== undefined)
      requireValue(d.expectedTeam === !!p.credentials, '项目共享范围已变化，请刷新后重新核对')
    if (
      this.status === 'unauthorized' &&
      [
        'send',
        'overview',
        'gitReferences',
        'publishedLinks',
        'linkPublished',
        'handoffKnowledge',
        'acceptQuestion',
        'setFocusSpace',
        'armNotice',
        'stopNotice',
        'stopNotices',
        'readAttachment',
        'searchMessages',
        'inboxAnswerMatches',
        'activity',
        'collaboration',
        'exchanges',
        'questionSource',
        'history',
        'thread',
        'seen',
        'deliveryDetails',
        'replyAudience',
        'decide',
        'cancelDelivery',
        'hostProject',
        'addPlugin',
        'removePlugin',
        'setPlugin',
        'piConnect',
        'addAgent',
        'linkAgents',
        'createSpace',
        'setRefs',
        'retryDelivery',
        'launchAgent',
        'binding',
        'createPairing',
        'approvePairing',
        'discoverSessions',
        'bindSessions',
        'requestQuestion',
        'requestAnswer',
        'requestAnswerDraft',
        'setMentions',
        'remindMention',
        'allowPeerAnswers',
        'discardAnswerDraft',
        'discoverReconnect',
        'previewRecovery',
        'reconnectSessions',
        'retryAutomatic',
      ].includes(action)
    ) {
      throw Error(
        p.connectionReplaced
          ? '其他客户端正在使用本机的连接凭据，请在项目设置中切回'
          : '该项目的团队访问权限已撤销',
      )
    }
    const agent = () =>
      requireValue(
        p.agents.find((a) => !a.sample && a.id === d.id),
        '未找到此设备的 Agent',
      )
    const checkedAgent = () => {
      const a = agent()
      requireValue(
        d.participationVersion === undefined || d.participationVersion === this.participationVersion(a),
        '会话参与范围已变化，请重新打开详情核对',
      )
      return a
    }
    switch (action) {
      case 'localOffers':
        if (d.op === 'readers') return { unsupported: true }
        if (d.op === 'setReader') throw Error('请在 Kude 桌面端管理查阅权限。')
        return localOffers(d, this.offerRoot)
      case 'libraryCache': {
        const db = this.db.db,
          member = p.credentials?.memberId
        requireValue(member && !p.accessBlocked && this.status !== 'unauthorized', '项目不可用')
        db.exec(
          'CREATE TABLE IF NOT EXISTS library_cache(project TEXT, member TEXT, path TEXT, version INTEGER, body TEXT, saved INTEGER, PRIMARY KEY(project,member,path)) STRICT',
        )
        if (d.op === 'list')
          return {
            items: db
              .prepare(
                'SELECT path,version,saved FROM library_cache WHERE project=? AND member=? ORDER BY saved DESC',
              )
              .all(p.id, member),
          }
        const path = field(d.path, 200)
        if (d.op === 'read')
          return requireValue(
            db
              .prepare(
                'SELECT path,version,body AS content,saved FROM library_cache WHERE project=? AND member=? AND path=?',
              )
              .get(p.id, member, path),
            '没有离线副本',
          )
        if (d.op === 'remove')
          db.prepare('DELETE FROM library_cache WHERE project=? AND member=? AND path=?').run(
            p.id,
            member,
            path,
          )
        else {
          requireValue(
            d.op === 'save' &&
              Number.isSafeInteger(d.version) &&
              d.version > 0 &&
              typeof d.content === 'string' &&
              d.content &&
              !d.content.includes('\0') &&
              Buffer.byteLength(d.content) <= 49152,
            '无效文档',
          )
          db.prepare(
            'INSERT INTO library_cache VALUES(?,?,?,?,?,?) ON CONFLICT(project,member,path) DO UPDATE SET version=excluded.version,body=excluded.body,saved=excluded.saved WHERE excluded.version>=version',
          ).run(p.id, member, path, d.version, d.content, Date.now())
        }
        return { ok: true }
      }
      case 'libraryDraft': {
        requireValue(
          !p.accessBlocked && this.status !== 'unauthorized' && d.expectedTeam === !!p.credentials,
          '当前项目不可访问',
        )
        if (d.op === 'readers')
          return {
            items: this.db.db
              .prepare(
                'SELECT actor,version,at FROM (SELECT actor,version,at,ROW_NUMBER() OVER (PARTITION BY actor ORDER BY at DESC,rowid DESC) n FROM tool_reads WHERE project=? AND source=? AND path=?) WHERE n=1 ORDER BY at DESC',
              )
              .all(p.id, p.credentials ? 'library-team' : 'library-local', d.path),
          }
        return suggestions(this.db.db, p, null, d.op, d)
      }
      case 'library': {
        requireValue(!p.accessBlocked && this.status !== 'unauthorized', '当前项目不可访问')
        const { op, path, base, content, version, query } = d
        if (op === 'save') requireValue(d.expectedTeam === !!p.credentials, '项目范围已变化，请重新确认')
        requireValue(!d.personal || op !== 'save', '本机存档仅供查阅')
        const result =
          p.credentials && !d.personal
            ? await teamLibrary(p.credentials, {
                op,
                path,
                base,
                content,
                version,
                query,
                excerpts: d.excerpts === true,
                asset: d.asset,
                metadataOnly: d.metadataOnly,
              })
            : localLibrary(this.db.db, { project: p.id, owner: p.owner, id: p.humanId }, d)
        requireValue(!p.accessBlocked, '当前项目不可访问')
        if (op === 'save') this.changes.notify()
        return result
      }
      case 'addPlugin':
      case 'removePlugin':
      case 'setPlugin': {
        const patch = pluginUpdate(p, action, d)
        this.db.save({ ...p, ...patch })
        Object.assign(p, patch)
        this.changes.notify()
        return { ok: true }
      }
      case 'reclaimConnection': {
        requireValue(
          p.credentials && p.connectionReplaced && p.accessBlocked && !this.reclaiming && d.confirm === true,
          '请先确认是否将团队连接切回此设备',
        )
        this.link?.close()
        this.relayError = ''
        this.reclaiming = true
        this.connect()
        this.changes.notify()
        return { ok: true }
      }
      case 'discoverSessions':
        return this.automatic.discover(d.spaceId)
      case 'bindSessions':
        return this.automatic.bind(d.spaceId, d.items, d.ownMentions, d.teamMentions)
      case 'requestQuestion':
        return this.automatic.requestQuestion(agent(), d)
      case 'requestAnswer':
        requireValue(d.draftOnly === undefined || d.draftOnly === false, '请使用专用拟稿入口')
        return this.automatic.requestAnswer(agent(), d)
      case 'requestAnswerDraft':
        return this.automatic.requestAnswer(agent(), { ...d, draftOnly: true })
      case 'remindMention':
        return this.automatic.remindMention(agent(), d)
      case 'setMentions':
        return this.automatic.setMentions(agent(), d)
      case 'allowPeerAnswers':
        return this.automatic.allowPeerAnswers(agent(), d)
      case 'stopPeerAnswers':
        return this.automatic.stopPeerAnswers(agent(), d)
      case 'discardAnswerDraft': {
        const id = field(d.id, 100)
        requireValue(
          this.db.get(p.id, id)?.ownerHelp === p.humanId && this.db.dropAnswerDraft(p.id, id),
          '草稿已变化，请刷新后核对',
        )
        this.changes.notify()
        return { ok: true }
      }
      case 'cancelAnswer':
        return this.automatic.cancelAnswer(agent(), d)
      case 'clearQuestion':
        return this.automatic.clearQuestion(agent(), d)
      case 'discoverReconnect':
        return this.automatic.discoverReconnect()
      case 'previewRecovery':
        return this.#page(this.automatic.previewRecovery(agent(), d.spaceId, d.offset, d.spaceIds))
      case 'reconnectSessions':
        return this.automatic.reconnect(d.items, d.ownMentions, d.teamMentions)
      case 'retryAutomatic':
      case 'stopAutomatic':
        return this.automatic.control(action, agent(), d)
      case 'createPairing':
      case 'approvePairing':
        requireValue(enabledPlugin(p, agent()).capabilities.includes('pair'), '此插件不支持手动配对')
        return this.pairs.action(action, agent(), d)
      case 'cancelPairing':
        return this.pairs.action(action, agent(), d)
      case 'overview':
        return overview(this)
      case 'handoffKnowledge': {
        const a = agent()
        const space = requireValue(
          p.spaces.find((s) => s.id === d.spaceId),
          '空间不存在',
        )
        const check = () =>
          requireValue(
            !this.closed &&
              this.status !== 'unauthorized' &&
              agent() === a &&
              !a.paused &&
              a.spaceIds.includes(space.id),
            '当前会话无法接手这个空间',
          )
        check()
        return handoffKnowledge(this, a, space, check, 0, true)
      }
      case 'publishedLinks':
      case 'linkPublished': {
        const save = action === 'linkPublished'
        const snapshot = kb.status()
        const versionChanged = '项目文件已更新，请同步后重新核对关联。'
        if (save)
          requireValue(
            d.confirm === true && d.snapshotId && d.snapshotId === snapshot.snapshotId,
            versionChanged,
          )
        const rows = await kb.publishedSources(save ? field(d.id, 100) : null)
        requireValue(!this.closed && this.status !== 'unauthorized' && !p.accessBlocked, '项目不可用')
        const current = kb.status()
        requireValue(current.snapshotId === snapshot.snapshotId && !current.error, versionChanged)
        const items = []
        for (const row of rows) {
          const root = this.db.get(p.id, row.question)
          const space = p.spaces.find((s) => s.id === root?.spaceId)
          if (!space || !['ask', 'post'].includes(root.kind) || root.status === 'cancelled') continue
          if (!save) {
            if (!space.localRefs && !publishedRefs(space).includes(row.path))
              items.push({ id: row.id, path: row.path, spaceId: space.id })
            continue
          }
          requireValue(
            space.id === d.spaceId && row.path === d.path && !space.localRefs,
            '请重新核对空间与文件',
          )
          const before = publishedRefs(space)
          requireValue(sameRefs(before, d.expectedRefs) && !before.includes(row.path), refsChanged)
          requireValue(d.shared === !!p.credentials, '项目共享范围已变化，请重新核对')
          requireValue(this.#questionSource(row.question).stamp === d.stamp, '原讨论已变化，请重新核对关联')
          return this.action('setRefs', {
            spaceId: space.id,
            // The first page of an agent's space brief contains 16 paths.
            // Keep the new rule visible without reordering existing paths.
            refs: [row.path, ...before],
            expectedRefs: before,
            sourceId: current.sourceId,
            head: current.head,
            shared: d.shared,
          })
        }
        requireValue(!save, versionChanged)
        return { items, snapshotId: current.snapshotId }
      }
      case 'gitReferences':
        return kb.references(
          p.spaces.filter((s) => !d.spaceId || s.id === d.spaceId).flatMap((s) => s.refs || []),
        )
      case 'acceptQuestion':
        return this.router.accept(p.humanId, d.id)
      case 'searchMessages':
      case 'inboxAnswerMatches':
      case 'activity':
      case 'exchanges': {
        const scope = () => {
          const spec = { projectId: p.id, kind: action }
          if (action === 'searchMessages') return { ...spec, query: field(d.query, 512) }
          if (action === 'inboxAnswerMatches') {
            return {
              ...spec,
              actors: [p.humanId, ...p.agents.filter((a) => !a.sample).map((a) => a.id)],
              query: field(d.query, 512),
              spaceId: d.spaceId == null ? null : field(d.spaceId, 100, true),
            }
          }
          const a = agent()
          spec.actor = a.id
          spec.spaces = p.spaces.filter((s) => a.spaceIds.includes(s.id)).map((s) => s.id)
          if (action === 'activity') return { ...spec, source: p.credentials ? 'library-team' : 'library-local' }
          const filter = d.filter ?? 'all'
          requireValue(['all', 'sent', 'received', 'decision', 'mine'].includes(filter), '未知的记录类型')
          return {
            ...spec,
            human: p.humanId,
            filter,
            before: d.before == null ? null : field(d.before, 100),
            query: field(d.query ?? '', 256, true),
          }
        }
        const spec = scope()
        if (action === 'activity' && !spec.spaces.length) return { items: [] }
        if (this.db.readMessages) {
          const result = await this.db.readMessages(spec)
          requireValue(!this.closed && this.status !== 'unauthorized' && !p.accessBlocked, '项目不可用')
          requireValue(JSON.stringify(scope()) === JSON.stringify(spec), '参与范围已变化，请重新查询')
          return action === 'searchMessages' ? this.#page(result) : result
        }
        const { actor, spaces, query } = spec
        if (action === 'searchMessages') return this.#page(this.db.search(p.id, query))
        if (action === 'inboxAnswerMatches')
          return this.db.inboxAnswerMatches(p.id, spec.actors, query, spec.spaceId)
        if (action === 'activity') return { items: this.db.activity(p.id, actor, spaces, spec.source) }
        return this.db.exchanges(p.id, actor, spaces, spec.human, spec.filter, spec.before, query)
      }
      case 'collaboration':
        return this.#collaboration()
      case 'history':
      case 'thread': {
        requireValue(
          p.spaces.some((s) => s.id === d.spaceId),
          '空间不存在',
        )
        if (this.db.readMessages) {
          const spec = { projectId: p.id, spaceId: d.spaceId, kind: action }
          if (action === 'thread') spec.id = field(d.id, 100)
          else {
            spec.before = d.before
            spec.limit = d.limit ?? 100
            requireValue(
              Number.isInteger(spec.limit) && spec.limit >= 1 && spec.limit <= 250,
              '每页限 1 至 250 条消息',
            )
          }
          const page = await this.db.readMessages(spec)
          requireValue(
            p.spaces.some((s) => s.id === d.spaceId),
            '空间不存在',
          )
          return this.#page(page)
        }
        if (action === 'thread') return this.#page(this.db.thread(p.id, d.spaceId, field(d.id, 100)))
        const limit = d.limit ?? 100
        requireValue(Number.isInteger(limit) && limit >= 1 && limit <= 250, '每页限 1 至 250 条消息')
        return this.#page(this.db.page(p.id, d.spaceId, d.before, limit))
      }
      case 'seen': {
        const s = requireValue(
          p.spaces.find((s) => s.id === d.spaceId),
          '空间不存在',
        )
        const last = p.cursors?.[s.id]
        if (!this.db.advance(p.id, s.id, last, d.id)) return { advanced: false }
        p.cursors = { ...p.cursors, [s.id]: d.id }
        this.db.save(p)
        return { advanced: true }
      }
      case 'deliveryDetails':
        return this.router.details(d.id)
      case 'replyAudience':
        return this.router.replyAudience(p.humanId, d.spaceId, d.id)
      case 'retryDelivery':
        return this.router.retry(d.id, d.target)
      case 'cancelDelivery':
        return this.router.cancel(d.id, d.target)
      case 'gitActivity':
        return kb.activity(p.agents)
      case 'gitChanges':
        return kb.changes(d.base, d.head, d.offset)
      case 'gitDiff':
        return kb.diff(d.path, d.base, d.head)
      case 'gitReapply':
        return kb.reapply(d.id)
      case 'renameLocalMember': {
        requireValue(!p.demo && !p.credentials && this.status === 'local', '只能修改本机项目中的名字')
        requireValue(!this.hosting && !this.db.pendingHostAddress(p.id), '请先核对团队连接，再修改名字')
        requireValue(d.expectedOwner === p.owner, '名字已发生变化，请重新打开个人资料')
        const owner = directoryField(d.name, 32)
        if (owner !== p.owner) {
          this.db.save({ ...p, owner })
          p.owner = owner
          this.#publishChanges()
        }
        return { ok: true }
      }
      case 'hostProject': {
        requireValue(!p.credentials && !p.demo && !this.hosting, '当前项目已接入或不可托管')
        requireValue(p.agents.length <= 47, '团队服务当前每个成员支持 47 个工作身份')
        this.hosting = this.hostProject(d)
        try {
          return await this.hosting
        } finally {
          this.hosting = false
          this.changes.notify()
        }
      }
      case 'invite':
        requireValue(p.credentials?.isAdmin, '请项目管理员生成邀请')
        this.invite = await createInvite(p.credentials)
        return { invite: this.invite }
      case 'transferAdmin':
        requireValue(p.credentials && d.memberId === p.credentials.memberId, '请重新确认当前成员身份')
        return transferAdmin(p.credentials, d)
      case 'deviceTrust':
        requireValue(p.credentials && this.link && d.memberId === p.credentials.memberId, '请先连接团队服务')
        return this.link.deviceTrust(d)
      case 'identity':
        requireValue(p.credentials && d.memberId === p.credentials.memberId, '请重新确认当前成员身份')
        return manageIdentity(p.credentials, d)
      case 'linkDevice':
        requireValue(p.credentials && d.memberId === p.credentials.memberId, '请重新确认当前成员身份')
        return linkDevice(p.credentials, d)
      case 'labelDevice':
        requireValue(p.credentials && d.memberId === p.credentials.memberId, '请重新确认当前成员身份')
        return labelDevice(p.credentials, d.label)
      case 'listInvites':
      case 'cancelInvite':
      case 'replaceInvite': {
        requireValue(p.credentials?.isAdmin, '需要项目管理员权限')
        const result = await manageInvites(p.credentials, action, d.id)
        if (action !== 'listInvites') {
          this.invite = result.invite || null
          this.changes.notify()
        }
        return result
      }
      case 'revoke':
        requireValue(p.credentials?.isAdmin, '需要项目管理员权限')
        await revokeMember(p.credentials, d.memberId)
        break
      case 'createSpace': {
        const space = {
          id: guid(),
          name: directoryField(d.name),
          description: directoryField(d.description || '', 2048, true),
          refs: [],
        }
        requireValue(!this.hosting, '正在连接团队服务，请稍后再创建空间')
        requireValue(
          !this.creatingSpaces.has(space.name) && !p.spaces.some((s) => s.name === space.name),
          '该空间名称已存在',
        )
        if (this.link) {
          requireValue(this.status === 'online', '请先连接团队服务再创建空间')
          if (d.memberIds != null) {
            requireValue(
              Array.isArray(d.memberIds) && d.memberIds.every((id) => this.members.some((m) => m.id === id)),
              '请选择项目内的成员',
            )
            space.memberIds = [...new Set([...d.memberIds, p.credentials.memberId])]
          }
          // Persist only the directory sent by the relay. Registering the
          // proposed id early could leave an unjoinable project after restart.
          this.creatingSpaces.add(space.name)
          try {
            await this.link.createSpaceConfirmed(space)
            requireValue(
              p.spaces.some((s) => s.id === space.id),
              '请重新连接团队服务后查看空间列表',
            )
            return { id: space.id }
          } finally {
            this.creatingSpaces.delete(space.name)
          }
        }
        p.spaces.push(space)
        this.save()
        return { id: space.id }
      }
      case 'setRefs': {
        const s = requireValue(
          p.spaces.find((s) => s.id === d.spaceId),
          '空间不存在',
        )
        requireValue(Array.isArray(d.refs) && d.refs.length <= 200, '请检查关联资料数量')
        const refs = [...new Set(d.refs.map((ref) => field(ref, 1024)))]
        requireValue(
          !this.hosting && (d.shared === undefined || d.shared === !!p.credentials),
          '项目共享范围已变化，请重新核对',
        )
        const before = publishedRefs(s)
        if (d.expectedRefs !== undefined) requireValue(sameRefs(before, d.expectedRefs), refsChanged)
        if (d.sourceId !== undefined || d.head !== undefined) {
          const status = kb.status()
          requireValue(
            (d.sourceId ?? null) === (status.sourceId ?? null) && (d.head ?? null) === (status.head ?? null),
            '仓库版本已变化，请核对后再保存。',
          )
        }
        if (p.credentials) {
          requireValue(s.canEditRefs && this.status === 'online', '请由在线的空间创建人或项目管理员编辑')
          requireValue(
            s.supportsExpectedRefs || d.allowLegacy === true,
            '当前中继无法检查并发修改，请重新确认共享范围。',
          )
          await publishRefs(p.credentials, s.id, refs, s.supportsExpectedRefs ? before : undefined)
        }
        const target = p.spaces.find((item) => item.id === d.spaceId)
        // HTTP confirmation can race a newer directory event. Do not
        // regress the local view if another save already superseded ours.
        requireValue(target && this.status !== 'unauthorized', '空间已不可用，请核对最新列表')
        const current = publishedRefs(target)
        requireValue(sameRefs(current, before) || sameRefs(current, refs), refsChanged)
        target.refs = refs
        target.localRefs = false
        delete target.teamRefs
        this.save()
        break
      }
      case 'addAgent': {
        const plugin = enabledPlugin(p, d)
        const wasLocal = !p.credentials
        const a = {
          id: guid(),
          name: directoryField(d.name),
          role: directoryField(d.role || '', 1024, true),
          host: plugin.host,
          ...(d.pluginId !== undefined || plugin.host !== 'Other' ? { pluginId: plugin.id } : {}),
          spaceIds: selected(p, d.spaceIds),
          key: await this.db.protect(secret()),
          paused: false,
        }
        requireValue(!wasLocal || !p.credentials, '已连接团队服务，请重新核对会话共享范围')
        requireValue(!this.closed && !p.accessBlocked, '项目不可用，请重新核对团队权限')
        requireValue(
          a.spaceIds.every((id) => p.spaces.some((s) => s.id === id)),
          '参与空间已变化，请重新选择',
        )
        const latest = enabledPlugin(p, a)
        requireValue(
          latest.id === plugin.id && latest.format === plugin.format && latest.label === plugin.label,
          '接入插件已变化，请重新核对',
        )
        requireValue(
          (!p.credentials && !this.hosting) || p.agents.length < 47,
          '团队服务当前每个成员支持 47 个工作身份',
        )
        const agents = [...p.agents, a]
        this.db.save({ ...p, agents })
        p.agents = agents
        this.#publishChanges()
        return { id: a.id }
      }
      case 'stopNotices':
        return this.notices.stopMany(d.items)
      case 'armNotice':
      case 'stopNotice':
        return this.notices.control(agent(), d, action === 'armNotice')
      case 'setFocusSpace': {
        const a = agent()
        requireValue(!a.paused, '此会话已暂停')
        requireValue((a.focusSpaceId ?? null) === d.previous, '优先空间已变更，请刷新后重试')
        if (d.spaceId !== null)
          requireValue(
            a.spaceIds.includes(d.spaceId) && p.spaces.some((s) => s.id === d.spaceId),
            '当前会话未加入此空间',
          )
        // A local hint for one identity, never part of the roster sent to the relay.
        const next = { ...a, focusSpaceId: d.spaceId }
        this.db.save({ ...p, agents: p.agents.map((item) => (item === a ? next : item)) })
        a.focusSpaceId = d.spaceId
        this.changes.notify()
        return { focusSpaceId: d.spaceId }
      }
      case 'linkAgents':
        throw new Error('一个会话只能加入一个空间。请为其他空间接入新会话。')
      case 'setAgent': {
        const a = checkedAgent()
        const patch = {
          name: d.name === undefined ? a.name : directoryField(d.name),
          role: d.role === undefined ? a.role : directoryField(d.role, 1024, true),
          spaceIds:
            Array.isArray(d.spaceIds) && !d.spaceIds.length
              ? []
              : d.spaceIds
                ? selected(p, d.spaceIds)
                : a.spaceIds,
          paused: typeof d.paused === 'boolean' ? d.paused : a.paused,
        }
        if (d.spaceIds && patch.spaceIds.length) {
          requireValue(
            a.spaceIds.includes(patch.spaceIds[0]) ||
              (!a.spaceIds.length && a.previousSpaceId === patch.spaceIds[0]),
            '不能把原会话移到另一个空间，请接入其他会话。',
          )
          patch.previousSpaceId = undefined
        } else if (d.spaceIds && a.spaceIds.length === 1) patch.previousSpaceId = a.spaceIds[0]
        requireValue(patch.paused || patch.spaceIds.length <= 1, '请先选择一个要保留的空间')
        if (d.rotate === true) {
          const before = this.participationVersion(a)
          const lease = this.leases.get(a.id)
          patch.key = await this.db.protect(secret())
          requireValue(
            !this.closed &&
              agent() === a &&
              before === this.participationVersion(a) &&
              lease === this.leases.get(a.id),
            '会话已变化，本次未重置。请重新核对后再试',
          )
          patch.generation = guid()
          patch.boundThread = patch.claudeFingerprint = patch.nativeFingerprint = patch.autoLinked = undefined
        }
        if (!patch.spaceIds.includes(a.focusSpaceId)) patch.focusSpaceId = undefined
        // Keep the live object used by the original session. Only retire the
        // lease and publish new permissions after the durable write succeeds.
        this.db.save({ ...p, agents: p.agents.map((item) => (item === a ? { ...a, ...patch } : item)) })
        if (patch.spaceIds.join(',') !== a.spaceIds.join(','))
          this.automatic.restoreVersions.set(a.id, guid())
        this.cancelPi(a.id)
        Object.assign(a, patch)
        if (d.rotate === true) this.leases.delete(a.id)
        this.#publishChanges()
        break
      }
      case 'removeAgent': {
        const a = checkedAgent()
        requireValue(!this.launching.has(a.id), '请先关闭启动对话框')
        requireValue(d.confirmName === a.name, '请先核对要移除的身份名称')
        const { id, name, host, role } = a
        const agents = p.agents.filter((item) => item.id !== id)
        const formerAgents = [
          ...(p.formerAgents || []),
          {
            id,
            name,
            host,
            role,
            owner: p.owner,
            online: false,
            local: false,
            spaceIds: [],
            removed: true,
          },
        ]
        this.db.save({ ...p, agents, formerAgents })
        Object.assign(p, { agents, formerAgents })
        this.cancelPi(id)
        this.leases.delete(id)
        this.#publishChanges()
        break
      }
      case 'piConnect': {
        const a = checkedAgent()
        this.cancelPi(a.id)
        if (d.cancel === true) return { until: 0 }
        requireValue(
          a.host === 'Other' &&
            (!a.pluginId || enabledPlugin(p, a).capabilities.includes('session')) &&
            pluginEnabled(p, 'pi') &&
            !a.paused &&
            a.spaceIds.length &&
            !this.leases.has(a.id) &&
            !this.pairs?.rows.has(a.id) &&
            !this.closed &&
            !p.accessBlocked &&
            this.status !== 'unauthorized',
          '此身份不可用，请核对连接与空间',
        )
        const { until, cancel } = offerPi(this.dir, p, a)
        const timer = setTimeout(() => this.cancelPi(a.id), 300000)
        timer.unref()
        this.piOffers.set(a.id, { timer, cancel, until })
        return { until }
      }
      case 'binding': {
        const a = agent()
        requireValue(enabledPlugin(p, a).capabilities.includes('mcp'), '插件不提供 MCP 接入')
        return { ...binding(this.dir, p, a), piUntil: this.piOffers.get(d.id)?.until }
      }
      case 'launchAgent': {
        const a = agent()
        const expected = d.expectedSession
        if (expected !== undefined)
          requireValue(
            expected &&
              a.name === expected.name &&
              a.role === expected.role &&
              a.host === expected.host &&
              a.spaceIds.length === 1 &&
              a.spaceIds[0] === expected.spaceId,
            '新会话的身份、职责或空间已变化，请重新核对后启动',
          )
        requireValue(!this.pairs?.rows.has(a.id), '请先取消当前会话配对')
        requireValue(!a.nativeFingerprint, '该身份已绑定原生插件会话，请从会话列表接入或重置身份')
        requireValue(!a.claudeFingerprint, '请从本机会话列表重新接入原 Claude Code 会话，或重置此身份')
        const resume = d.resume === true
        requireValue(
          !a.boundThread || resume,
          '此身份已绑定 Codex 线程，请选择「继续已有会话」恢复原线程。新会话请单独接入身份。',
        )
        requireValue(
          typeof this.launch === 'function' && enabledPlugin(p, a).capabilities.includes('terminal'),
          '此客户端只支持复制命令接入',
        )
        const key = a.key
        // Choosing a directory and confirming the launch can leave the
        // terminal request open while another window edits this identity.
        const version = this.participationVersion(a)
        const member = p.credentials?.memberId
        const team = !!p.credentials
        const terminal = enabledPlugin(p, a)
        const canStart = () =>
          pluginEnabled(p, terminal.id) &&
          terminal === pluginForAgent(a) &&
          p.agents.includes(a) &&
          !p.accessBlocked &&
          team === !!p.credentials &&
          member === p.credentials?.memberId &&
          version === this.participationVersion(a) &&
          !!a.spaceIds.length &&
          a.spaceIds.every((id) => p.spaces.some((s) => s.id === id)) &&
          a.key === key &&
          !a.claudeFingerprint &&
          !a.nativeFingerprint &&
          (!a.boundThread || resume) &&
          !a.paused &&
          !this.leases.has(a.id) &&
          !this.closed &&
          this.status !== 'unauthorized'
        requireValue(canStart() && !this.launching.has(a.id), '身份已连接、已暂停或未分配空间')
        this.launching.add(a.id)
        try {
          return await this.launch({
            agent: a,
            projectName: p.name,
            resume,
            canStart,
            binding: binding(this.dir, p, a),
          })
        } finally {
          this.launching.delete(a.id)
        }
      }
      case 'readAttachment': {
        if (this.db.readMessages) {
          const file = await this.db.readMessages({
            kind: 'attachment',
            projectId: p.id,
            id: field(d.id),
            spaceId: d.spaceId,
          })
          requireValue(file && p.spaces.some((s) => s.id === d.spaceId), '未找到消息附件')
          return file
        }
        const m = this.db.get(p.id, field(d.id))
        requireValue(
          m?.attachment && m.spaceId === d.spaceId && p.spaces.some((s) => s.id === m.spaceId),
          '未找到消息附件',
        )
        return { ...m.attachment, content: this.db.fileText(p.id, m.id) }
      }
      case 'dismissHandoff':
      case 'send': {
        if (action === 'send' && !('handoffId' in d)) return this.router.send(p.humanId, d)
        const v = this.handoffs.get(d.source)
        requireValue(v && v.id === d.handoffId, '交接草稿已变化，请返回工作台')
        let result = { ok: true }
        if (action === 'send') {
          const a = p.agents.find((x) => x.id === d.source)
          const b = p.agents.find((x) => x.id === d.to)
          requireValue(
            a &&
              b &&
              !b.paused &&
              !b.sample &&
              a !== b &&
              b.spaceIds.length === 1 &&
              b.spaceIds[0] === v.spaceId &&
              v.team === !!p.credentials &&
              this.participationVersion(a) === v.ownerVersion &&
              d.spaceId === v.spaceId &&
              d.kind === 'ask',
            '会话已变化，请重新选择',
          )
          const { to, body, kind, spaceId, expectedRecipient } = d
          result = await this.router.send(p.humanId, { to, body, kind, spaceId, expectedRecipient })
        }
        this.handoffs.delete(d.source)
        this.changes.notify()
        return result
      }
      case 'decide':
        return this.router.decide(d.id, d.approved, d.body)
      case 'shareGit': {
        requireValue(p.credentials?.isAdmin, '需要项目管理员权限')
        const { remote, branch, configured } = kb.status()
        requireValue(configured || d.clear, '请先在本机连接仓库')
        const result = await publishGit(p.credentials, d.clear ? null : { remote, branch })
        p.credentials.git = result.git
        this.save()
        return result
      }
      case 'gitConfigure': {
        const verify = () => {
          if (d.expectedSourceId !== undefined)
            requireValue(kb.status().sourceId === d.expectedSourceId, '本机仓库已切换，请重新核对后连接')
          if (d.expectedRecommendation !== undefined) {
            const actual = p.credentials?.git || null
            const expected = d.expectedRecommendation
            requireValue(
              !this.closed &&
                this.status !== 'unauthorized' &&
                (actual === null
                  ? expected === null
                  : actual.remote === expected?.remote && actual.branch === expected?.branch),
              '团队推荐已变化或不可用，请重新核对后连接',
            )
          }
        }
        verify()
        return kb.configure({ remote: d.remote, branch: d.branch }, verify)
      }
      case 'gitList':
        return kb.list(d.query ?? '', { mode: d.mode, expectedSnapshot: d.expectedSnapshot })
      case 'gitSync':
        return kb.sync()
      case 'gitRead':
        return kb.read(d.path, undefined, d.expectedSnapshot)
      case 'questionSource':
        return this.#questionSource(d.id, d.page)
      case 'propose': {
        const question = d.question && { id: field(d.question.id, 100), stamp: field(d.question.stamp, 256) }
        const checkQuestion = (origin) => {
          const live = this.#questionSource(origin.id)
          requireValue(
            live.stamp === origin.stamp,
            live.kind === 'post'
              ? '空间讨论已变化，请重新核对后再生成提议'
              : '原答复已变化，请重新核对后再生成提议',
          )
          if (!d.createOnly)
            requireValue(
              p.spaces.find((s) => s.id === live.spaceId)?.refs?.includes(d.path),
              '空间已取消关联该文件，请重新选择',
            )
        }
        if (question) checkQuestion(question)
        return kb.propose({
          question,
          checkQuestion,
          reapplyFrom: d.reapplyFrom,
          reviseFrom: d.reviseFrom,
          sourceId: d.sourceId,
          path: d.path,
          base: d.base,
          note: d.note,
          content: d.content,
          author: p.owner,
          createOnly: d.createOnly === true,
        })
      }
      case 'review':
        return kb.review(d.id)
      case 'approve':
        return kb.approve(d.id, d.base, d.revision, d.fork, (origin) => {
          const live = this.#questionSource(origin.id)
          requireValue(
            live.stamp === d.reviewedAnswers && (live.stamp === origin.stamp || d.confirmUpdate === true),
            live.kind === 'post' ? '空间讨论已变化，请重新核对后再推送' : '原答复已变化，请重新核对后再推送',
          )
        })
      case 'reject':
        return kb.reject(d.id)
      default:
        throw Error('未知操作')
    }
    return { ok: true }
  }
  #checkThread(a, current, params) {
    if (!current.codexClient && !a.boundThread) return
    const thread = params?.thread
    const valid =
      current.codexClient &&
      !current.threadConflict &&
      typeof thread?.fingerprint === 'string' &&
      /^[a-f0-9]{64}$/.test(thread.fingerprint) &&
      typeof thread.hint === 'string' &&
      /^[a-f0-9]{8}$/.test(thread.hint) &&
      (!a.boundThread ||
        (a.boundThread.fingerprint === thread.fingerprint && a.boundThread.hint === thread.hint))
    if (!valid) {
      // A conflicted connection may keep sending heartbeats. Block it for
      // this entire lease, including returning results of calls in flight.
      if (!current.threadConflict) {
        current.threadPending = false
        current.threadConflict = true
        delete current.notice
        this.link?.updateAgents(this.self())
        this.changes.notify()
      }
      throw Error('Codex 线程不匹配或缺少线程信息。请关闭当前连接，恢复原线程，或为新会话单独接入身份。')
    }
    if (!current.threadPending || a.paused || !a.spaceIds.length) return
    requireValue(
      tools.some((tool) => tool.name === params.name),
      '不能执行未知工具',
    )
    if (!a.boundThread) {
      const boundThread = { fingerprint: thread.fingerprint, hint: thread.hint }
      const p = this.project
      // Persist before allowing access. Only the local project record
      // stores this fingerprint. self() is the shared directory allowlist.
      this.db.save({ ...p, agents: p.agents.map((row) => (row === a ? { ...a, boundThread } : row)) })
      a.boundThread = boundThread
    }
    current.threadPending = false
    this.link?.updateAgents(this.self())
    this.changes.notify()
  }
  async mcp({ agentId, lease, action, params, codexClient }, key, signal) {
    const a = this.project.agents.find((a) => a.id === agentId && !a.sample)
    if (action === 'attach' && a && a.key === key && typeof lease === 'string' && lease.length >= 16) {
      requireValue(enabledPlugin(this.project, a).capabilities.includes('mcp'), '插件不提供 MCP 接入')
      this.pairs?.sweep()
    }
    const current = this.leases.get(agentId)
    const access = admitMcp(this.db, {
      expected: a?.key,
      key,
      lease,
      action,
      now: Date.now(),
      replaced: !!this.project.connectionReplaced,
      revoked: this.status === 'unauthorized',
      current: current && { lease: current.lease, time: current.time, codexClient: current.codexClient },
      codexHost: a?.host === 'Codex',
      codexClient: codexClient === true,
      paired: this.pairs?.rows.has(agentId),
      nativeBinding: !!a?.nativeFingerprint,
      legacyBinding: !!a?.claudeFingerprint,
    })
    if (action === 'attach') {
      const { same, native } = access
      if (same) {
        current.time = Date.now()
      } else {
        this.cancelPi(a.id)
        this.leases.set(a.id, {
          lease,
          time: Date.now(),
          since: Date.now(),
          codexClient: native,
          threadPending: native,
          threadConflict: !!a.boundThread && !native,
        })
        this.link?.updateAgents(this.self())
        this.changes.notify()
      }
      if (params?.heartbeat === true) return { ok: true }
      const pending =
        a.paused || !ready(this.leases.get(a.id)) ? 0 : this.db.inboxCount(this.project.id, a.id, a.spaceIds)
      return {
        instructions: pending
          ? instructions + ' 连接时本机收件箱有 ' + pending + ' 条待处理消息。请在当前任务中查收。'
          : instructions,
        noticeHost: a.host,
        tools,
      }
    }
    if (action === 'detach') {
      this.leases.delete(a.id)
      this.link?.updateAgents(this.self())
      this.changes.notify()
      return { ok: true }
    }
    if (action === 'noticeDisable') {
      current.notice = undefined
      this.changes.notify()
      return {}
    }
    if (['noticeWatch', 'noticeDispatch', 'noticeResult'].includes(action)) {
      if (a.host === 'Codex')
        requireValue(
          ready(current) &&
            current.codexClient &&
            a.boundThread &&
            (action !== 'noticeWatch' || params?.threadHint === a.boundThread.hint),
          '请先在当前 Codex 线程调用 Kude 工具核对身份',
        )
      if (action === 'noticeWatch') return this.notices.watch(a, current, params, signal)
      if (action === 'noticeDispatch') return this.notices.dispatch(a.id, params?.token)
      return this.notices.result(a.id, params)
    }
    this.#checkThread(a, current, params)
    requireValue(!a.paused && a.spaceIds.length > 0, '此身份已暂停或未分配空间')
    current.time = Date.now()
    const result = await callTool(this, a, params.name, params.args, signal)
    const verifyAccess = () =>
      requireValue(
        !this.closed &&
          !a.paused &&
          a.key === key &&
          this.status !== 'unauthorized' &&
          this.leases.get(a.id) === current &&
          !current.threadConflict,
        '接入权限已变化',
      )
    verifyAccess()
    const actor = { projectId: this.project.id, actor: a.id }
    // read_file already records the exact library revision inside callTool.
    if (!signal?.aborted && params.name === 'read_attachment') {
      const read = { space: params.args.spaceId, message: params.args.id, path: result.name, version: result.sha256 }
      if (this.db.agentView) {
        await this.db.agentView({ ...actor, kind: 'read', ...read })
        verifyAccess()
      } else this.db.noteRead(this.project.id, a.id, read)
    }
    // Only full messages returned through this authenticated session count.
    // Neither previews nor acceptance prove that the tool returned the body.
    if (current.automatic && !signal?.aborted) {
      if (params.name === 'read_update') this.automatic.track(a.id, [result.post])
      if (params.name === 'check_inbox' && !params.args?.triggeredOnly) this.automatic.track(a.id, result)
    }
    const fetched =
      params.name === 'check_inbox'
        ? result
        : (params.name === 'wait_for_reply' || params.name === 'ask') && result.response
          ? [result.response]
          : params.name === 'read_question'
            ? result.replies
            : []
    const post = params.name === 'read_update' ? result.post.id : null
    let changed = false
    if ((post || fetched.length) && !signal?.aborted) {
      if (this.db.agentView) {
        changed = await this.db.agentView({
          ...actor,
          kind: 'record',
          ids: post ? [post] : fetched.map((m) => m.id),
        })
        verifyAccess()
      } else {
        changed = post
          ? this.db.recordMentionFetch(this.project.id, a.id, post)
          : this.db.recordFetches(this.project.id, a.id, fetched)
      }
    }
    if (
      changed ||
      [
        'ask',
        'reply',
        'reply_if_open',
        'refer_question',
        'answer_once',
        'acknowledge',
        'accept_question',
        'request_decision',
        'post_update',
        'propose_change',
        'read_file',
        'read_attachment',
      ].includes(params.name)
    )
      this.changes.notify()
    return result
  }
  close() {
    for (const id of this.piOffers.keys()) this.cancelPi(id)
    this.closed = true
    this.pairs?.sweep()
    this.link?.close()
    return Promise.all([this.kb.close(), this.hosting?.catch?.(() => {})])
  }
}
