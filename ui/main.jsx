import { catalog } from '../gateway/plugins.mjs'
import { PluginDirectory, ProjectConnections } from './PluginDirectory'
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Laptop,
  ArrowRight,
  Check,
  CheckCircle2,
  CircleAlert,
  LockKeyhole,
  X,
  FolderPlus,
  Hash,
  UserPlus,
} from 'lucide-react'
import './style.css'
import { api, subscribe, showWelcome } from './api.js'
import { Brand, Busy, Field, Footer, IconButton, Modal, Store, useApp, useActionHints } from './kit'
import { replyDraftKey, indexActors } from './QuestionState'
import { Overview, HandoffGuide, ProjectActivity } from './Overview'
import { Agents, AgentDialogs, SettingsPage, TeamAddress, teamAddress } from './Agents'
import { Room, DecisionDialog } from './Room'
import { AudienceDialog } from './Audience'
import { DeliveryDialog, InboxPage, todoGroups } from './Inbox'
import { compactHint } from '../src-tauri/island/status.js'
import { Library, KnowledgeDialogs } from './Library'
import { Sidebar, MemberProfile, Appearance, SearchDialog, WindowBar } from './Navigation'
import { LinkAgent, PairCheck } from './FirstRun'
import { Welcome, ProjectSteps } from './Welcome'
import { RecoveryNotice } from './NativeSessions'
import { MessageDrafts } from './MessageDrafts'
import { UpdateNotice } from './UpdateNotice'
import { updateWorkspace, beginUpdateTask } from './updateGuard.mjs'

function App() {
  useActionHints()
  const [data, set] = useState(null),
    [err, error] = useState('')
  // Keep drafts for each project in this window only, even when switching projects.
  const sessions = useRef(new Map())
  React.useLayoutEffect(() => {
    updateWorkspace(data ? sessions.current : null, data?.projects)
  }, [data])
  React.useLayoutEffect(() => () => updateWorkspace(null), [])
  const [home, setHome] = useState(showWelcome ? true : null)
  const opening = useRef(null)
  const target = useRef(null)
  const pending = useRef(null)
  const retry = useRef(null)
  const failures = useRef(0)
  const refresh = useCallback(function readState(id = target.current) {
    clearTimeout(retry.current)
    retry.current = null
    const previous = pending.current
    if (previous && previous.id === id) {
      // One trailing read covers every change that arrived during this read.
      // A caller awaiting a post-edit refresh must see a request started after its edit.
      previous.next ??= previous.done.then(() => {
        if (!previous.controller.signal.aborted && (target.current === id || !id)) return readState()
      })
      return previous.next
    }
    previous?.controller.abort()
    if (id !== target.current) failures.current = 0
    if (id) target.current = id
    const task = { id, controller: new AbortController() }
    pending.current = task
    task.done = load()
    return task.done
    async function load() {
      const timeout = AbortSignal.timeout(8000)
      try {
        const d = await api(
          'state',
          id ? { projectId: id } : {},
          AbortSignal.any([task.controller.signal, timeout]),
        )
        if (pending.current !== task) return
        failures.current = 0
        target.current = d.project?.id
        if (opening.current?.id && d.project?.id === opening.current.id) {
          if (opening.current.firstStep && d.spaces.length) {
            if (!sessions.current.has(d.project.id)) sessions.current.set(d.project.id, newSession())
            const session = sessions.current.get(d.project.id)
            session.firstStep = opening.current.firstStep
            session.guide = opening.current.guide && session.firstStep !== 'later'
            session.tourStep = 0
            session.teamFirst = session.firstStep === 'invite'
          }
          opening.current = null
          setHome(false)
        } else setHome((prev) => prev ?? d.startAtHome)
        set(d)
        error('')
        return d.watchRevision
      } catch (e) {
        if (pending.current !== task) return
        error(
          timeout.aborted ? '读取项目超时。' : e instanceof TypeError ? '暂时无法连接本地网关。' : e.message,
        )
        const delay = Math.min(12000, 800 * 2 ** Math.min(failures.current++, 4))
        retry.current = setTimeout(() => readState(), delay)
      } finally {
        if (pending.current === task) pending.current = null
      }
    }
  }, [])
  React.useLayoutEffect(() => {
    let wakeup,
      unsubscribe,
      disposed = false
    // Coalesce notifications. The profile revision is a hint, never the state itself.
    const schedule = () => {
      if (wakeup) return
      wakeup = setTimeout(() => {
        wakeup = undefined
        if (!retry.current) refresh()
      }, 100)
    }
    // Start watching from the exact snapshot shown on the first render.
    // On a failed read or older gateway, subscribe falls back to a full refresh.
    refresh().then((revision) => {
      if (!disposed) unsubscribe = subscribe(schedule, revision)
    })
    const fallback = setInterval(schedule, 30_000)
    document.addEventListener('visibilitychange', schedule)
    window.addEventListener('focus', schedule)
    window.addEventListener('online', schedule)
    return () => {
      clearTimeout(wakeup)
      clearInterval(fallback)
      clearTimeout(retry.current)
      pending.current?.controller.abort()
      pending.current = null
      disposed = true
      unsubscribe?.()
      document.removeEventListener('visibilitychange', schedule)
      window.removeEventListener('focus', schedule)
      window.removeEventListener('online', schedule)
    }
  }, [refresh])
  if (!data)
    return (
      <div className="startup">
        {err && <Brand />}
        <UpdateNotice floating />
        {err ? (
          <>
            <p role="alert" className="alert error">
              {err}
            </p>
            <span role="status">正在自动重试，你也可以立即重新连接。</span>
            <button className="btn" onClick={() => refresh()}>
              重新连接本地网关
            </button>
          </>
        ) : (
          <Busy size={44} text="正在连接本地网关…" />
        )}
      </div>
    )
  function enter(id, firstStep, guide = false) {
    opening.current = { id, firstStep, guide }
    return refresh(id)
  }
  if (!data.project || home)
    return (
      <>
        <Welcome data={data} refresh={refresh} enter={enter} offline={err} Create={Create} />
        <UpdateNotice floating />
      </>
    )
  function newSession() {
    return {
      drafts: new Map(),
      sendAttempts: new Map(),
      files: new Map(),
      mentions: new Map(),
      audiences: new Map(),
      replyTips: new Map(),
      checks: new Map(),
      recipients: new Map(),
      tabs: new Map(),
    }
  }
  const blocked = data.relay.status === 'unauthorized'
  // Keep unsent work isolated while another device holds the connection.
  // Remount at the access boundary so cached threads, searches, previews and
  // in-flight dialogs cannot render across it. Never persist these buffers.
  const sessionId = data.project.id
  const lockId = sessionId + ':blocked'
  if (blocked && !data.relay.replaced) sessions.current.delete(sessionId)
  if (!blocked && sessions.current.has(lockId)) {
    if (sessions.current.get(lockId).page === 'settings' && sessions.current.has(sessionId))
      sessions.current.get(sessionId).page = 'settings'
    sessions.current.delete(lockId)
  }
  const active = blocked ? lockId : sessionId
  if (!sessions.current.has(active)) sessions.current.set(active, newSession())
  return (
    <Workspace
      welcome={() => setHome(true)}
      enter={enter}
      session={sessions.current.get(active)}
      key={active}
      data={data}
      refresh={refresh}
      offline={err}
    />
  )
}

function Workspace({ session, data, refresh, offline, welcome, enter }) {
  const { project, spaces, agents, messages, proposals } = data
  const rotationDemo = project.demo && data.projects.some((p) => p.id === project.id && p.rotationDemo)
  const [page, change] = useState(
    session.page || (rotationDemo ? 'overview' : spaces.length ? 'room' : 'agents'),
  )
  const [spaceId, selectSpace] = useState(session.space || spaces[0]?.id)
  const [agentView, setAgentView] = useState({ filter: 'all' })
  const [overviewSpace, setOverviewSpace] = useState(session.overviewId)
  const [deferredInbox, deferInbox] = useState(null)
  const [inboxTarget, setInboxTarget] = useState(null)
  const [activityTarget, setActivityTarget] = useState(null)
  const [jump, seek] = useState(null)
  const [modal, show] = useState(() =>
      session.firstStep === 'invite' && data.relay.status === 'local'
        ? { type: 'host' }
        : session.firstStep === 'discover'
          ? { type: 'addAgent', spaceId: spaces[0]?.id, onboarding: true }
          : null,
    ),
    [mobile, setMobile] = useState(false)
  const [flash, setToast] = useState(null),
    [busy, setBusy] = useState(false),
    [err, setError] = useState(null)
  useEffect(() => {
    session.firstStep = null
  }, [session])
  const timer = useRef(),
    lock = useRef(false)
  const [appearance, setAppearance] = useState(data.appearance || {})
  const edits = useRef(Promise.resolve())
  const editing = useRef(0)
  useEffect(() => {
    if (!editing.current && data.appearance) setAppearance(data.appearance)
  }, [data.appearance])
  React.useLayoutEffect(() => {
    document.documentElement.dataset.theme = appearance.theme || 'dark'
  }, [appearance.theme])
  function personalize(key, value) {
    // Reflect the choice immediately, serialize writes so a rapid double-toggle
    // cannot restore an earlier theme, and recover the saved value on failure.
    editing.current++
    const finish = beginUpdateTask()
    setAppearance((prev) => ({ ...prev, [key]: value }))
    edits.current = edits.current.then(async () => {
      try {
        await request('appearance', { key, value })
      } catch (error) {
        toast(error.message, true)
      } finally {
        try {
          if (--editing.current === 0) await refresh()
        } finally {
          finish()
        }
      }
    })
  }
  const request = useCallback(
    (action, payload = {}) =>
      api(action, {
        ...payload,
        ...(['createProject', 'joinProject'].includes(action) ? {} : { projectId: project.id }),
      }),
    [project.id],
  )
  const activeSpace = page === 'overview' && overviewSpace ? overviewSpace : spaceId
  const space = spaces.find((s) => s.id === activeSpace) || spaces[0]
  const actor = useMemo(
    () => indexActors([...(data.formerAgents || []), ...agents]),
    [agents, data.formerAgents],
  )
  const me = actor[project.humanId] || {
    id: project.humanId,
    name: project.owner,
    owner: project.owner,
    host: 'Human',
    online: true,
    local: true,
  }
  actor[project.humanId] = me
  const pending = data.openItems ?? messages
  const openById = new Map(pending.map((m) => [m.id, m]))
  const decisions = pending.filter((m) => m.kind === 'decision' && m.status === 'pending' && m.to === me.id)
  const drafts = proposals.filter((p) => p.status === 'pending')
  const waits = pending.filter(
    (m) =>
      m.kind === 'ask' &&
      !m.answeredAt &&
      m.status !== 'cancelled' &&
      (m.to === me.id || m.acceptedBy === me.id || actor[m.to]?.local),
  )
  // The tray and inbox use the same buckets. No message content crosses this bridge.
  const categories = todoGroups(decisions, drafts, pending, me.id)
  const queued = pending.filter(
    (m) => (data.openItems != null || actor[m.from]?.local) && m.delivery?.queued > 0,
  )
  // Compare successive live snapshots. Never replay history when switching projects.
  const lastAnswers = useRef(null)
  const [burst, setBurst] = useState(null)
  useEffect(() => {
    const ids = new Set(
      messages
        .filter(
          (m) =>
            m.kind === 'reply' &&
            m.to !== '*' &&
            m.from !== project.humanId &&
            actor[m.to]?.local &&
            m.status !== 'cancelled',
        )
        .map((m) => m.id),
    )
    const last = lastAnswers.current
    lastAnswers.current = { projectId: project.id, ids }
    if (!last || last.projectId !== project.id || offline || project.demo) {
      setBurst(null)
      return
    }
    const added = [...ids].filter((id) => !last.ids.has(id)).length
    if (added)
      setBurst((old) => ({ projectId: project.id, count: Math.min(1000, (old?.count || 0) + added) }))
  }, [messages, project.id, offline, project.demo, actor, project.humanId])
  useEffect(() => {
    if (!burst) return
    const timer = setTimeout(() => setBurst(null), 4500)
    return () => clearTimeout(timer)
  }, [burst])
  const signal = project.demo
    ? ''
    : compactHint(
        agents,
        pending,
        queued,
        offline || data.relay.status === 'unauthorized',
        burst?.projectId === project.id ? burst.count : 0,
      )
  const counts = categories.map(([, items]) => items.length)
  const attention = counts.reduce((sum, n) => sum + n, 0)
  const breakdown = project.demo || offline ? '' : counts.map((n) => Math.min(n, 1000)).join(',')
  // Initial size hint only. The panel reads actual records from the gateway.
  let activityRows = 0
  if (breakdown && data.relay.status !== 'unauthorized') {
    activityRows = Math.min(4, data.knowledge?.readsVersion || 0)
    for (const m of messages) {
      if (activityRows >= 4) break
      if (m.kind === 'ask' && m.answerId) continue
      if ([actor[m.from], actor[m.to]].some((a) => a && a.host !== 'Human' && !a.sample)) activityRows++
    }
  }
  useEffect(() => {
    document.documentElement.dataset.reminderActivity = activityRows ? '1' : '0'
    document.documentElement.dataset.reminderRows = String(activityRows)
    document.documentElement.dataset.reminderRevision = String(data.revision || 0)
    return () => {
      delete document.documentElement.dataset.reminderActivity
      delete document.documentElement.dataset.reminderRows
      delete document.documentElement.dataset.reminderRevision
    }
  }, [data.revision, activityRows])
  useEffect(() => {
    document.documentElement.dataset.reminderProject = breakdown ? project.id : ''
    document.documentElement.dataset.reminderSignal = signal
    document.documentElement.dataset.breakdown = breakdown
    document.documentElement.dataset.attention = String(project.demo || offline ? 0 : attention)
    return () => {
      delete document.documentElement.dataset.reminderProject
      delete document.documentElement.dataset.reminderSignal
      delete document.documentElement.dataset.breakdown
      delete document.documentElement.dataset.attention
    }
  }, [project.id, project.demo, offline, attention, breakdown, signal])
  function dismissNotice() {
    clearTimeout(timer.current)
    setToast(null)
  }
  function toast(text, bad = false) {
    clearTimeout(timer.current)
    setToast({ text, bad })
    timer.current = setTimeout(() => setToast(null), bad ? 7200 : 3200)
  }
  function close() {
    if (!lock.current) {
      show(null)
      setError(null)
    }
  }
  function open(type, payload = {}) {
    dismissNotice()
    setMobile(false)
    setError(null)
    show({ type, ...(type === 'addAgent' && space ? { spaceId: space.id } : {}), ...payload })
  }
  const locations = useRef([{ page, id: page === 'room' ? space?.id : undefined }])
  const [cursor, move] = useState(0)
  const [backStack, setBackStack] = useState(0)
  function go(next, id, msgId) {
    const dest = {
      page: next,
      id:
        next === 'room'
          ? id || space?.id
          : next === 'inbox' || (next === 'agents' && id === 'local')
            ? id
            : undefined,
      msgId,
    }
    const now = locations.current[cursor]
    if (dest.page !== now.page || dest.id !== now.id || dest.msgId !== now.msgId) {
      locations.current = [...locations.current.slice(0, cursor + 1), dest].slice(-80)
      move(locations.current.length - 1)
      setBackStack(locations.current.length - 1)
    }
    visit(dest)
  }
  function travel(delta) {
    let i = cursor + delta
    while (locations.current[i]) {
      const dest = locations.current[i]
      if (dest.page !== 'room' || spaces.some((s) => s.id === dest.id)) {
        visit(dest, true)
        move(i)
        return
      }
      i += delta
    }
  }
  function visit({ page, id, msgId }, restore = false) {
    dismissNotice()
    close()
    setMobile(false)
    session.page = page
    if (id && page === 'room') {
      session.space = id
      selectSpace(id)
    }
    if (page === 'agents') setAgentView({ filter: id === 'local' ? 'local' : 'all', restore })
    if (page === 'inbox') setInboxTarget(msgId ? { ...msgId, spaceId: id, at: Date.now() } : null)
    if (page === 'activity')
      setActivityTarget(
        restore ? { restore: true, at: Date.now() } : msgId ? { ...msgId, at: Date.now() } : null,
      )
    seek(page === 'room' ? { id: msgId, at: Date.now() } : null)
    change(page)
  }
  async function run(action, payload = {}, done, silent = false, firstStep) {
    if (lock.current) return
    const finish = beginUpdateTask()
    setError(null)
    lock.current = true
    setBusy(true)
    try {
      if (['createSpace', 'addAgent', 'setAgent', 'linkAgents', 'bindSessions'].includes(action))
        payload = { ...payload, expectedTeam: !!data.relay.url }
      const draft = action === 'send' ? replyDraftKey(payload.spaceId, payload.to, payload.parentId) : null
      if (draft) {
        const last = session.sendAttempts.get(draft)
        if (
          !last ||
          last.fileName !== payload.fileName ||
          last.fileText !== payload.fileText ||
          last.body !== payload.body ||
          last.kind !== payload.kind ||
          last.mentions !== JSON.stringify(payload.mentions)
        )
          session.sendAttempts.set(draft, {
            body: payload.body,
            fileName: payload.fileName,
            fileText: payload.fileText,
            kind: payload.kind,
            mentions: JSON.stringify(payload.mentions),
            key: crypto.randomUUID(),
          })
        payload = { ...payload, requestKey: session.sendAttempts.get(draft).key }
      }
      const result = await request(action, payload)
      if (['createProject', 'joinProject'].includes(action)) {
        await enter(result.id, firstStep)
        return
      }
      if (!silent) await refresh()
      lock.current = false
      if (done) done(result)
      if (draft) {
        session.sendAttempts.delete(draft)
        if (result.replayed) toast('已找到上次提交的消息，没有重复发送。')
      }
    } catch (e) {
      const message = e.message || '操作未完成，请重试'
      if (action === 'send' && payload.expectedReplyTip && message.includes('原讨论有新消息')) {
        const id = replyDraftKey(payload.spaceId, payload.to, payload.parentId)
        const review = session.replyTips.get(id)
        if (review && review.tip === payload.expectedReplyTip) review.invalid = true
        await refresh()
      }
      if (modal) setError(message)
      else toast(message, true)
    } finally {
      lock.current = false
      setBusy(false)
      finish()
    }
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  useEffect(() => {
    const wide = window.matchMedia('(min-width:791px)')
    const closeDrawer = () => {
      if (wide.matches) setMobile(false)
    }
    wide.addEventListener('change', closeDrawer)
    return () => wide.removeEventListener('change', closeDrawer)
  }, [])
  useEffect(() => {
    if (mobile) document.querySelector('.nav .projectSwitch')?.focus()
  }, [mobile])
  // Read-only navigation and auto-saved preferences can yield immediately.
  // An editor owns its request. Closing it alone must never schedule a visit.
  const protectsInput = modal && !['appearance', 'search'].includes(modal.type)
  useEffect(() => {
    if (!deferredInbox) return
    if (deferredInbox.editor && !deferredInbox.accepted) {
      if (modal !== deferredInbox.editor) deferInbox(null)
      return
    }
    if (protectsInput || busy || lock.current) return
    deferInbox(null)
    if (data.relay.status === 'unauthorized') return
    if (deferredInbox.activity) {
      go('activity', undefined, deferredInbox.activity)
      return
    }
    const { category, decision } = deferredInbox
    if (decision && decisions.some((m) => m.id === decision))
      go('inbox', undefined, { tab: 'todo', id: decision })
    else if (category != null || attention) go('inbox', undefined, { tab: 'todo', category })
    else go('inbox')
  }, [deferredInbox, modal, busy])
  useEffect(() => {
    const request = (target) => {
      if (data.relay.status === 'unauthorized') return
      deferInbox(protectsInput ? { ...target, editor: modal } : target)
    }
    const activity = ({ detail }) => {
      if (detail?.projectId != null && detail.projectId !== project.id) return
      request({
        activity: {
          key: typeof detail?.key === 'string' ? detail.key : undefined,
          actorId: typeof detail?.actorId === 'string' ? detail.actorId : undefined,
          messageId: typeof detail?.messageId === 'string' ? detail.messageId : undefined,
        },
      })
    }
    const inbox = (event) => {
      const category = event?.detail
      if (typeof category?.decision === 'string') return request({ category: 0, decision: category.decision })
      request({ category: Number.isInteger(category) && categories[category] ? category : null })
    }
    const key = (e) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'i') {
        e.preventDefault()
        inbox()
      } else if (!modal && e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        go('overview')
      } else if (!modal && (e.ctrlKey || e.metaKey) && !e.altKey && e.key === ',') {
        e.preventDefault()
        open('appearance')
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (!modal) open('search')
      } else if (
        !modal &&
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'b' &&
        !e.target.closest?.('input, textarea, [contenteditable]') &&
        window.matchMedia('(min-width:791px)').matches
      ) {
        e.preventDefault()
        personalize('compactNav', !appearance.compactNav)
      } else if (!modal && e.altKey && ['ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault()
        travel(e.key === 'ArrowLeft' ? -1 : 1)
      } else if (e.key === 'Escape' && !modal) setMobile(false)
    }
    window.addEventListener('keydown', key)
    const connect = ({ detail }) => {
      if (detail !== project.id || data.relay.status === 'unauthorized' || project.demo) return
      if (!modal && !busy && !lock.current) open('addAgent')
    }
    const settings = () => {
      if (!modal && !busy && !lock.current) open('appearance')
    }
    const tray = document.documentElement.dataset
    tray.trayWorkspace = 'true'
    tray.traySettings = String(!modal && !busy)
    window.addEventListener('workspace:connect-session', connect)
    window.addEventListener('workspace:settings', settings)
    window.addEventListener('workspace:inbox', inbox)
    window.addEventListener('workspace:activity', activity)
    return () => {
      window.removeEventListener('keydown', key)
      delete tray.trayWorkspace
      delete tray.traySettings
      window.removeEventListener('workspace:connect-session', connect)
      window.removeEventListener('workspace:settings', settings)
      window.removeEventListener('workspace:inbox', inbox)
      window.removeEventListener('workspace:activity', activity)
    }
  }, [modal, busy, appearance.compactNav, cursor, space?.id, spaces, attention, project.id, data.relay.status])
  const allPlugins = useMemo(
    () =>
      catalog(data.localPlugins, data.driverPlugins).filter(
        (p) =>
          !data.unloadedAdapters?.includes(p.id) &&
          (!p.legacy || data.agents.some((a) => a.local && a.pluginId === p.id)),
      ),
    [data.localPlugins, data.driverPlugins, data.agents, data.unloadedAdapters],
  )
  const activePlugins = useMemo(
    () => allPlugins.filter((p) => !data.disabledPlugins?.includes(p.id)),
    [allPlugins, data.disabledPlugins],
  )
  const ctx = {
    clearError: () => setError(null),
    ...data,
    plugins: activePlugins,
    allPlugins,
    rotationDemo,
    welcome,
    page,
    space,
    me,
    actor,
    request,
    go,
    open,
    modal,
    close,
    run,
    startProject: (kind, payload, firstStep) => run(kind, payload, undefined, false, firstStep),
    refresh,
    busy,
    err,
    toast,
    dismissNotice,
    jump,
    inboxTarget,
    setOverviewSpace,
    pendingInboxLabel:
      protectsInput &&
      deferredInbox?.editor === modal &&
      (deferredInbox.activity ? '协作动态' : categories[deferredInbox.category]?.[0] || '收件箱'),
    inboxAccepted: !!deferredInbox?.accepted,
    acceptPendingInbox: () => deferInbox((target) => target && { ...target, accepted: true }),
    cancelPendingInbox: () => deferInbox(null),
    attention,
    decisions,
    drafts,
    waits,
    queued,
    openById,
    readingBlocked: !!modal || mobile || !!offline,
    unsent: session.drafts,
    session,
    travel,
    canBack: cursor > 0,
    canForward: cursor < backStack,
    appearance,
    personalize,
    offline,
  }
  return (
    <Store.Provider value={ctx}>
      <WindowBar mobile={mobile} toggle={() => setMobile(!mobile)} />
      <div className={'shell ' + (mobile ? 'mobileOpen ' : '') + (appearance.compactNav ? 'compactNav' : '')}>
        {mobile && <button aria-label="关闭菜单" className="scrim" onClick={() => setMobile(false)} />}
        <Sidebar />
        <main inert={mobile || undefined}>
          {!offline && <ProjectSteps />}
          {!offline && (page === 'room' || page === 'overview') && <RecoveryNotice />}
          {offline && (
            <div role="alert" className="alert error row">
              <span className="grow">本地网关连接中断，正在重试。{offline}</span>
              <button className="btn sm" onClick={() => refresh()}>
                重新连接
              </button>
            </div>
          )}
          {page === 'room' && space ? (
            <Room key={space.id} />
          ) : page === 'overview' ? (
            <Overview />
          ) : page === 'activity' ? (
            <ProjectActivity
              key={JSON.stringify([activityTarget?.at, data.knowledge?.sourceId])}
              target={activityTarget}
              entry={locations.current[cursor]}
            />
          ) : page === 'library' ? (
            <Library />
          ) : page === 'inbox' ? (
            <InboxPage />
          ) : page === 'settings' ? (
            <SettingsPage />
          ) : (
            <Agents view={agentView} entry={locations.current[cursor]} />
          )}
        </main>
        {modal && <Dialogs key={modal.type + (modal.id || '')} />}
        {flash && (
          <div
            role={flash.bad ? 'alert' : 'status'}
            className={'toast ' + (flash.bad ? 'bad' : '') + (page === 'room' ? ' roomToast' : '')}
          >
            {flash.bad ? <CircleAlert size={16} /> : <CheckCircle2 size={16} />}
            <span>{flash.text}</span>
            <IconButton title="关闭" onClick={() => setToast(null)}>
              <X size={14} />
            </IconButton>
          </div>
        )}
      </div>
    </Store.Provider>
  )
}

function Dialogs() {
  const { modal } = useApp()
  const type = modal.type
  if (type === 'messageDrafts') return <MessageDrafts />
  if (type === 'handoffGuide') return <HandoffGuide />
  if (type === 'projectConnections') return <ProjectConnections />
  if (type === 'plugins') return <PluginDirectory />
  if (type === 'profile') return <MemberProfile />
  if (type === 'appearance') return <Appearance />
  if (type === 'search') return <SearchDialog />
  if (type === 'pairCheck') return <PairCheck />
  if (type === 'linkAgent') return <LinkAgent />
  if (['createSpace', 'createProject', 'joinProject'].includes(type)) return <Create kind={type} />
  if (type === 'decision') return <DecisionDialog />
  if (type === 'audience') return <AudienceDialog />
  if (type === 'delivery') return <DeliveryDialog />
  if (
    [
      'agent',
      'automatic',
      'delegateAsk',
      'addAgent',
      'reconnect',
      'binding',
      'host',
      'invite',
      'revoke',
      'rotate',
      'launchAgent',
      'removeAgent',
      'stopNotices',
    ].includes(type)
  )
    return <AgentDialogs />
  return <KnowledgeDialogs />
}

function Create({ kind }) {
  const { run, startProject, go, project, relay, spaces, busy, err, clearError } = useApp()
  const [firstStep, setFirstStep] = useState('discover')
  const [name, N] = useState(''),
    [owner, O] = useState(project.demo ? '' : project.owner),
    [desc, D] = useState('')
  const [url, U] = useState(''),
    [invite, I] = useState('')
  const inviteField = useRef(null)
  const submission = useRef(null)
  const [pasteError, warn] = useState(false)
  const address = teamAddress(url)
  const [inviteAddress, pinAddress] = useState('')
  const destinationChanged = !!(
    inviteAddress &&
    invite.trim() &&
    address.url &&
    address.url !== inviteAddress
  )
  function changeCode(value) {
    clearError()
    warn(false)
    // Editing a pasted code must not silently approve a different endpoint.
    if (!value.trim() || !invite.trim()) pinAddress(value.trim() ? address.url || '' : '')
    I(value)
  }
  function pasteInvitation(e) {
    const text = e.clipboardData.getData('text/plain').trim()
    if (!text.includes('\n') && !/^(?:协作工作台|[A-Za-z]{2,24}) 项目邀请/.test(text)) return
    e.preventDefault()
    clearError()
    const match =
      /^(?:协作工作台|[A-Za-z]{2,24}) 项目邀请\r?\n协作服务地址 (\S{1,1024})\r?\n项目邀请码 ([a-zA-Z0-9_-]{1,100})$/.exec(
        text,
      )
    warn(!match)
    if (!match) {
      I('')
      pinAddress('')
      return
    }
    U(match[1])
    I(match[2])
    pinAddress(teamAddress(match[1]).url || '')
  }
  const room = kind === 'createSpace',
    join = kind === 'joinProject'
  const [restricted, limit] = useState(false),
    [members, choose] = useState([])
  const hosted = relay.status !== 'local'
  const others = (relay.members || []).filter((m) => m.id !== relay.memberId)
  const memberIds = [relay.memberId, ...members.filter((id) => others.some((m) => m.id === id))]
  const [filter, search] = useState('')
  const removed = restricted && memberIds.length !== members.length + 1
  const restrictedList = others.filter((m) =>
    [m.owner, m.id.slice(-8)].some((s) => s.toLowerCase().includes(filter.trim().toLowerCase())),
  )
  const steps = [
    ['discover', Laptop, '接入本机会话', '查找已有会话或新建会话，勾选确认后才会接入。'],
    ...(!join ? [['invite', UserPlus, '邀请同事', '先创建本机项目，再连接团队服务生成邀请码。']] : []),
    ['later', ArrowRight, '直接进入项目', '暂不查找会话。稍后可以从侧栏接入。'],
  ]
  const nameTaken = room && spaces.some((s) => s.name === name.trim())
  return (
    <Modal
      icon={room ? Hash : join ? UserPlus : FolderPlus}
      title={room ? '新建协作空间' : join ? '加入团队项目' : '新建项目'}
      onSubmit={() => {
        if (join && (!address.url || !invite.trim() || !owner.trim() || destinationChanged || pasteError))
          return
        if (join) pinAddress(address.url)
        if (room && (removed || nameTaken || !name.trim() || (hosted && relay.status !== 'online'))) return
        if (room)
          run(
            kind,
            { name: name.trim(), description: desc.trim(), ...(restricted ? { memberIds } : {}) },
            (r) => go('room', r.id),
          )
        else {
          const payload = join
            ? { url: address.url, invite: invite.trim(), owner: owner.trim() }
            : { name: name.trim(), owner: owner.trim() }
          const input = JSON.stringify([kind, payload])
          if (submission.current?.input !== input) submission.current = { input, key: crypto.randomUUID() }
          startProject(kind, { ...payload, requestKey: submission.current.key }, firstStep)
        }
      }}
    >
      <div className="modalBody">
        {join ? (
          <>
            <p>
              把同事发来的整份邀请粘贴到服务地址或邀请码栏，也可以分别填写。
              {project.id && '加入后，当前本机项目仍会保留。'}
            </p>
            <TeamAddress value={url} address={address} change={U} paste={pasteInvitation} purpose="join" />
            <Field label="项目邀请码">
              <input
                ref={inviteField}
                required
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                value={invite}
                placeholder="粘贴团队发给你的一次性邀请码"
                onPaste={pasteInvitation}
                onChange={(e) => changeCode(e.target.value)}
              />
            </Field>
            {pasteError && (
              <p role="alert" className="alert">
                入组信息格式不完整。请分别填写服务地址和邀请码。
              </p>
            )}
            {destinationChanged && (
              <div className="alert inviteTarget" role="alert">
                <b>服务地址已更改</b>
                <p>
                  邀请码原本用于 <bdi>{inviteAddress}</bdi>。请核对新地址是否仍指向同一团队服务。
                </p>
                <div className="row wrap">
                  <button type="button" className="btn sm" onClick={() => U(inviteAddress)}>
                    恢复原地址
                  </button>
                  <button type="button" className="link" onClick={() => pinAddress(address.url)}>
                    已核对新地址
                  </button>
                </div>
              </div>
            )}
            {err?.includes('邀请码无效') && (
              <div className="row wrap">
                <p className="hint grow">先核对服务地址。若邀请码已使用或过期，请向管理员索取新码。</p>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    clearError()
                    changeCode('')
                    inviteField.current.focus()
                  }}
                >
                  更换邀请码
                </button>
              </div>
            )}
          </>
        ) : (
          <Field label={room ? '空间名称' : '项目名称'}>
            <input
              required
              maxLength={50}
              value={name}
              placeholder={room ? '例如，成员邀请与重试' : '例如，团队管理后台'}
              onChange={(e) => N(e.target.value)}
            />
          </Field>
        )}
        {room ? (
          <Field label="协作目标（可选）">
            <textarea
              rows={2}
              maxLength={480}
              value={desc}
              placeholder="这个空间用来讨论什么？"
              onChange={(e) => D(e.target.value)}
            />
          </Field>
        ) : (
          <Field label="你的名字">
            <input
              required
              maxLength={32}
              placeholder="项目成员将看到这个名字"
              value={owner}
              onChange={(e) => O(e.target.value)}
            />
          </Field>
        )}
        {nameTaken && (
          <small className="alert" role="alert">
            项目里已有同名空间，请换一个名称。
          </small>
        )}
        {!room && (
          <fieldset className="startChoice" disabled={busy}>
            <legend>{join ? '加入后' : '创建后'}先做什么？</legend>
            <div className="startPaths">
              {steps.map(([key, Icon, label]) => (
                <label key={key}>
                  <input
                    type="radio"
                    aria-describedby="next-step-description"
                    name="firstStep"
                    aria-label={label}
                    checked={firstStep === key}
                    onChange={() => setFirstStep(key)}
                  />
                  <Icon size={18} aria-hidden />
                  {label}
                  {firstStep === key && <Check className="choiceCheck" size={13} aria-hidden />}
                </label>
              ))}
            </div>
            <small role="status" id="next-step-description">
              {steps.find(([key]) => key === firstStep)?.[3]}
            </small>
          </fieldset>
        )}
        {room && hosted && (
          <div className="field spaceScope">
            <label className="check">
              <input type="checkbox" checked={restricted} onChange={(e) => limit(e.target.checked)} />
              <LockKeyhole size={14} />
              仅限指定成员参与
            </label>
            {!restricted ? (
              <small>所有项目成员都能进入。新成员不会自动收到过去的消息。</small>
            ) : (
              <>
                <small>已选 {memberIds.length} 人 · 只有所选成员可参加讨论。Git 文件仍按仓库权限访问。</small>
                {(others.length > 5 || filter) && (
                  <input
                    type="search"
                    value={filter}
                    placeholder="按姓名或成员编号尾号查找"
                    aria-label="筛选参与成员"
                    onChange={(e) => search(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.preventDefault()
                    }}
                  />
                )}
                <div className="spaceMembers">
                  <div className="spaceSelf">
                    <Check size={14} />
                    {project.owner}（我）
                  </div>
                  {restrictedList.map((m) => (
                    <label className="check" key={m.id}>
                      <input
                        type="checkbox"
                        checked={members.includes(m.id)}
                        onChange={(e) =>
                          choose(e.target.checked ? [...members, m.id] : members.filter((id) => id !== m.id))
                        }
                      />
                      <span>{m.owner}</span>
                      {relay.members.filter((item) => item.owner === m.owner).length > 1 && (
                        <code title={m.id}>成员编号尾号 {m.id.slice(-8)}</code>
                      )}
                    </label>
                  ))}
                </div>
                {filter && (
                  <div className="row wrap">
                    <small>
                      {!restrictedList.length ? '没有匹配的成员' : '匹配 ' + restrictedList.length + ' 人'}
                      {members.some((id) => !restrictedList.some((m) => m.id === id))
                        ? ' · 另有已选成员未显示'
                        : ''}
                    </small>
                    <button type="button" className="link" onClick={() => search('')}>
                      清除筛选
                    </button>
                  </div>
                )}
                {!removed && memberIds.length === 1 && (
                  <small>当前只有你可以进入此空间。其他成员无法查看或加入。</small>
                )}
                {removed && (
                  <div className="alert" role="alert">
                    有选中的成员已离开项目。请重新核对参与范围。
                    <button type="button" className="link" onClick={() => choose(memberIds.slice(1))}>
                      移除失效选择
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}
        {room && hosted && relay.status !== 'online' && (
          <p className="alert">等待协作服务恢复连接后才能创建空间。</p>
        )}
        {room && !hosted && <p className="hint">创建后，你可以选择哪些会话加入。</p>}
      </div>
      <Footer
        label={room ? '创建空间' : join ? '加入项目' : '创建项目'}
        disabled={
          (join ? !address.url || !invite.trim() || destinationChanged || pasteError : !name.trim()) ||
          nameTaken ||
          removed ||
          (!room && !owner.trim()) ||
          (room && hosted && (relay.status !== 'online' || (restricted && !relay.memberId)))
        }
      />
    </Modal>
  )
}

createRoot(document.getElementById('root')).render(<App />)
