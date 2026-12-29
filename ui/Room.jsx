import { hostLabel } from './hostConfigs.mjs'
import { Attachment, useMessageDraft } from './Attachment'
import { Citation } from './Citation'
import { compareCitation, citeVersion } from '../gateway/citation.mjs'
import React, { useState, useEffect, useLayoutEffect, useRef } from 'react'
import { Inspector } from './Inspector'
import { useAudience } from './Audience'
import { DecisionNoteLink } from './DecisionNote'
import {
  AcceptQuestion,
  MessageAccessNotice,
  assignedTo,
  answerReceipt,
  questionOwner,
  replyDraftKey,
  recipientSnapshot,
  RecipientCheck,
  useReplyReview,
} from './QuestionState'
import { FirstRun } from './FirstRun'
import { canReconnect, delegationIssue } from './NativeSessions'
import './room.css'
import {
  CircleCheck,
  CircleX,
  ArrowDown,
  ArrowRight,
  AtSign,
  Bold,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Clock,
  CodeXml,
  CornerDownRight,
  Files,
  NotebookPen,
  MessageCircleQuestion,
  Hash,
  Link2,
  LockKeyhole,
  MessagesSquare,
  Monitor,
  MessageSquareText,
  PanelRight,
  Paperclip,
  Plus,
  Search,
  ArrowUp,
  Users,
  UserPlus,
  X,
} from 'lucide-react'
import {
  Avatar,
  stepButtons,
  Busy,
  PendingMark,
  clock,
  CopyButton,
  Empty,
  FileIcon,
  Footer,
  human,
  IconButton,
  Modal,
  pretty,
  rosterPresence,
  status,
  useOutside,
  useQuery,
  useApp,
} from './kit'

const states = {
  queued: '等待投递',
  read: '已读取',
  delivered: '已送达',
  approved: '已通过',
  rejected: '已驳回',
  pending: '待决策',
  cancelled: '已取消',
}
const displayDay = (n) => new Date(n).toLocaleDateString('zh-CN')
function Day({ time }) {
  const d = new Date(time),
    now = new Date()
  const today = displayDay(d) === displayDay(now)
  const label = d.toLocaleDateString('zh-CN', {
    year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric',
    month: 'long',
    day: 'numeric',
  })
  return (
    <div className="day">
      <span>
        {today ? '今天' : d.toLocaleDateString('zh-CN', { weekday: 'long' })} · {label}
      </span>
    </div>
  )
}
// The desktop cursor tracks the visible chronological timeline. A filtered list or
// thread can skip unrelated messages, so neither view advances this cursor.
function useVisibleCursor(feed, active, lastId) {
  const { space, request } = useApp()
  const { id: spaceId, lastSeenId, unread } = space
  const sent = useRef(null)
  useEffect(() => {
    const el = feed.current
    if (!el || !active || !unread || !lastId) return
    let timer,
      live = true
    const canSee = () => !document.hidden && document.hasFocus() && live
    async function read() {
      if (!canSee()) return
      const box = el.getBoundingClientRect()
      // Mobile drawers cover the feed without changing its dimensions.
      if (!el.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2)))
        return
      const nodes = Array.from(el.querySelectorAll('[data-message]'))
      const seen = lastSeenId ? nodes.findIndex((n) => n.dataset.message === lastSeenId) : -1
      for (let i = nodes.length - 1; i > seen; i--) {
        const rect = nodes[i].getBoundingClientRect()
        if (rect.bottom <= box.top) break
        if (rect.bottom > box.bottom + 1) continue
        const id = nodes[i].dataset.message
        if (sent.current === id) break
        sent.current = id
        try {
          await request('seen', { spaceId, id })
        } catch {
          if (sent.current === id) sent.current = null
          if (live) timer = setTimeout(read, 5000)
        }
        break
      }
    }
    const schedule = () => {
      clearTimeout(timer)
      if (canSee()) timer = setTimeout(read, 550)
    }
    const resize = new ResizeObserver(schedule)
    resize.observe(el)
    el.addEventListener('scroll', schedule, { passive: true })
    document.addEventListener('visibilitychange', schedule)
    window.addEventListener('focus', schedule)
    schedule()
    return () => {
      live = false
      clearTimeout(timer)
      resize.disconnect()
      el.removeEventListener('scroll', schedule)
      document.removeEventListener('visibilitychange', schedule)
      window.removeEventListener('focus', schedule)
    }
  }, [feed, active, spaceId, unread, lastId, lastSeenId, request])
}

// Compute the audience once, from the root of the original conversation. The
// most recent author can be a human assisting an agent, not the destination.
function recipientFor(root, selected, me, actor) {
  if (root.to === '*') return '*'
  if (root.from === me.id) return root.to
  if (root.to === me.id || root.acceptedBy === me.id || root.ownerHelp === me.id) return root.from
  if (actor[root.from]?.local && !actor[root.to]?.local) return root.to
  if (actor[root.to]?.local && !actor[root.from]?.local) return root.from
  return selected.from === root.to ? root.to : root.from
}

function combine(first, second) {
  const map = new Map(first.map((m) => [m.id, m]))
  for (const m of second) map.set(m.id, m)
  return Array.from(map.values())
}

function useRoomHistory(feed) {
  const { space, messages, request, modal } = useApp()
  const live = messages.filter((m) => m.spaceId === space.id)
  const [older, stash] = useState([])
  const [loading, setLoading] = useState(false),
    [error, setError] = useState('')
  const previous = useRef(live),
    anchor = useRef(),
    lock = useRef(false)
  const all = combine(older, live)
  const hasMore = space.messageCount > all.length
  const openDialog = useRef()
  // Older actions fall outside the rolling state window, so refresh their exact thread.
  useEffect(() => {
    const selected = openDialog.current
    openDialog.current = modal?.original
    if (modal || !selected || selected.spaceId !== space.id || live.some((m) => m.id === selected.id)) return
    let active = true
    request('thread', { spaceId: space.id, id: selected.id })
      .then(({ items }) => {
        if (!active) return
        const revised = new Map(items.map((m) => [m.id, m]))
        stash((rows) => rows.map((m) => revised.get(m.id) || m))
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [modal, request, space.id])
  // Keep this room's data intact when new project events move the 1000-row window.
  useLayoutEffect(() => {
    const old = previous.current
    previous.current = live
    if (!old.length || old[0]?.id === live[0]?.id) return
    const cut = live.length ? old.findIndex((m) => m.id === live[0].id) : old.length
    if (cut < 0 && space.messageCount > older.length + old.length + live.length) stash([])
    else stash((prev) => combine(prev, cut < 0 ? old : old.slice(0, cut)))
  }, [messages])
  async function load() {
    if (lock.current || !hasMore) return
    lock.current = true
    setLoading(true)
    setError('')
    try {
      const data = await request('history', { spaceId: space.id, before: all[0]?.id, limit: 100 })
      const node = feed.current?.querySelector('[data-message]')
      if (node) anchor.current = { node, top: node.getBoundingClientRect().top }
      stash((prev) => combine(data.items, prev))
    } catch (e) {
      setError(e.message)
    } finally {
      lock.current = false
      setLoading(false)
    }
  }
  useLayoutEffect(() => {
    const saved = anchor.current
    if (saved?.node.isConnected) feed.current.scrollTop += saved.node.getBoundingClientRect().top - saved.top
    anchor.current = null
  }, [older])
  useEffect(() => {
    if (!all.length && hasMore) load()
  }, [hasMore, all.length])
  return { all, hasMore, load, loading, error }
}

const OpenInPane = React.createContext(null)
export function Room() {
  const { relay } = useApp()
  // Unmount the live transcript, including cached pages, when access changes.
  // An empty list here must not be interpreted as an older history page.
  return relay.status === 'unauthorized' ? <MessageAccessNotice /> : <RoomContent />
}

function RoomContent() {
  const { space, agents, open, jump, me, actor, readingBlocked, modal, request, toast, openById, decisions } =
    useApp()
  const { appearance, personalize, session, answeredItems = [], go } = useApp()
  const [viewInfo, setView] = useState('files')
  const bots = agents.filter((a) => a.spaceIds?.includes(space.id) && !human(a))
  const emptyDirect = !agents.some(
    (a) => a.id !== me.id && !a.sample && !a.removed && a.spaceIds?.includes(space.id),
  )
  // A preference set by the user takes precedence over the empty room default.
  const showDetails =
    appearance.inspector ??
    !!(bots.length || space.refs?.length || space.memberIds?.length || space.description?.trim())
  function inspector(next) {
    details(next)
    if (window.innerWidth >= 1080) personalize('inspector', next)
  }
  const [tab, filter] = useState(() => session.tabs.get(space.id) || 'all'),
    [context, details] = useState(() => window.innerWidth >= 1080 && showDetails)
  const [thread, selectThread] = useState(null)
  const [target, setTarget] = useState(() => session.recipients.get(space.id) || '*')
  function chooseRecipient(id) {
    session.recipients.set(space.id, id)
    setTarget(id)
  }
  const [down, setDown] = useState(false)
  const feed = useRef(),
    end = useRef(true),
    highlight = useRef(null),
    restore = useRef(null)
  const drawer = useRef(null)
  const toggleDetails = useRef(null)
  useEffect(() => {
    const wide = window.matchMedia('(min-width:1080px)')
    const resize = () => details(wide.matches && showDetails)
    wide.addEventListener('change', resize)
    return () => wide.removeEventListener('change', resize)
  }, [showDetails])
  const closeInfo = () => {
    inspector(false)
    requestAnimationFrame(() => toggleDetails.current?.focus())
  }
  useEffect(() => {
    if (!context || modal || window.innerWidth >= 1080) return
    const el = drawer.current
    el?.querySelector('button')?.focus()
    const escape = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        closeInfo()
      }
      if (e.key === 'Tab' && el) {
        const items = el.querySelectorAll('button:not(:disabled)')
        const first = items[0],
          last = items[items.length - 1]
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last?.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first?.focus()
        }
      }
    }
    document.addEventListener('keydown', escape, true)
    return () => document.removeEventListener('keydown', escape, true)
  }, [context, modal])
  const { all, hasMore, load, loading, error } = useRoomHistory(feed)
  // The open/answered queues can update even when an old question is no
  // longer in the live message window.
  const answeredById = new Map(answeredItems.map((m) => [m.id, m]))
  const fresh = (m) => (m?.kind === 'ask' ? openById.get(m.id) || answeredById.get(m.id) || m : m)
  const byId = new Map(all.map((m) => [m.id, fresh(m)]))
  const replies = new Map()
  for (const m of all) {
    if (!m.parentId) continue
    const root = byId.get(m.parentId)
    if (!root || root.parentId || (root.to === '*') !== (m.to === '*')) continue
    if (!replies.has(root.id)) replies.set(root.id, [])
    replies.get(root.id).push(m)
  }
  const targets = decisions.filter((m) => m.spaceId === space.id)
  const active = openById.get(thread?.id) || answeredById.get(thread?.id)
  const historic = useQuery(thread?.archive ? 'thread' : null, { spaceId: space.id, id: thread?.id }, [
    active?.status,
    active?.delivery,
    active?.acceptedBy,
    active?.answerId,
    active?.replyTip,
  ])
  const old = historic.data?.items?.filter((m) => m.spaceId === space.id) || []
  const selected = byId.get(thread?.id)
  const root =
    thread &&
    (byId.get(selected?.parentId || thread.id) ||
      fresh(old.find((m) => !m.parentId)) ||
      (!active?.parentId && active))
  const children = root
    ? combine(
        old.filter((m) => m.parentId === root.id && (root.to === '*') === (m.to === '*')),
        replies.get(root.id) ||
          (thread.archive
            ? all.filter((m) => m.parentId === root.id && (m.to === '*') === (root.to === '*'))
            : []),
      )
    : []
  const list = thread
    ? root
      ? [root, ...children]
      : []
    : tab === 'decision'
      ? combine(
          targets,
          all.filter((m) => m.kind === 'decision'),
        ).sort((a, b) => a.createdAt - b.createdAt)
      : all.filter((m) => tab === 'all' || (m.to !== '*' && m.kind !== 'decision'))
  const tabs = [
    ['all', '讨论'],
    ['dm', '定向消息'],
    ['decision', '决策', targets.length],
  ]
  const incoming = all.filter((m) => m.from !== me.id)
  const missingUnread = hasMore && space.unread > incoming.length
  const firstUnread = space.unread > 0 && !missingUnread ? incoming.at(-space.unread)?.id : null
  const view = thread ? 'thread-' + thread.id : tab
  const latest = list.at(-1)?.id
  const previous = useRef(null)
  useVisibleCursor(feed, view === 'all' && !readingBlocked && !missingUnread, latest)

  function bottom() {
    const el = feed.current
    if (el) el.scrollTop = el.scrollHeight
    end.current = true
    setDown(false)
  }
  useLayoutEffect(() => {
    const el = feed.current
    // Keep the latest reply visible when resizing the window or expanding the
    // composer, without taking someone away from older messages being read.
    const resize = new ResizeObserver(() => {
      if (end.current) el.scrollTop = el.scrollHeight
    })
    resize.observe(el)
    return () => resize.disconnect()
  }, [])
  function focus(id) {
    const node = document.getElementById('m-' + id)
    if (node) {
      node.scrollIntoView({ block: 'center' })
      highlight.current?.classList.remove('highlight')
      highlight.current = node
      node.classList.add('highlight')
      setTimeout(() => node.classList.remove('highlight'), 2400)
    }
  }
  function showThread(message, compose = false) {
    const anchor = byId.get(message.parentId || message.id)
    if (anchor && (anchor.parentId || (anchor.to === '*') !== (message.to === '*'))) return
    if (!thread) restore.current = { offset: feed.current?.scrollTop || 0, anchor: message.id }
    end.current = false
    setDown(false)
    selectThread({
      id: message.parentId || message.id,
      to: anchor ? recipientFor(anchor, message, me, actor) : null,
      focus: message.id,
      archive: !anchor,
    })
    requestAnimationFrame(() => {
      if (compose) document.getElementById('compose')?.focus({ preventScroll: true })
      else document.getElementById('backToRoom')?.focus({ preventScroll: true })
    })
  }
  useLayoutEffect(() => {
    if (!thread?.archive || thread.to || !root) return
    const selected = byId.get(thread.focus) || old.find((m) => m.id === thread.focus) || root
    if ((selected.to === '*') !== (root.to === '*')) return
    selectThread((t) => ({ ...t, to: recipientFor(root, selected, me, actor) }))
    requestAnimationFrame(() => focus(thread.focus))
  }, [thread, root])
  const fromInbox = thread && jump?.id?.fromInbox === thread.id
  function back() {
    if (fromInbox) return go('inbox')
    selectThread(null)
    requestAnimationFrame(() => {
      const el = feed.current
      const saved = restore.current
      if (!el || !saved) return
      el.scrollTop = saved.offset
      document.getElementById('m-' + saved.anchor)?.focus({ preventScroll: true })
      restore.current = null
    })
  }
  useLayoutEffect(() => {
    const changed = previous.current !== view
    previous.current = view
    if (changed) {
      setDown(false)
      const el = feed.current
      if (thread) {
        el.scrollTop = 0
        if (thread.focus !== thread.id) focus(thread.focus)
      } else if (restore.current) {
        el.scrollTop = restore.current.offset
      } else if (tab === 'all' && firstUnread && el.scrollHeight > el.clientHeight + 20) {
        document.getElementById('m-' + firstUnread)?.scrollIntoView({ block: 'start' })
      } else bottom()
      end.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
    } else if (end.current) bottom()
    else setDown(true)
  }, [view, latest])
  // A same-space navigation can switch the recipient or leave a thread.
  // Apply the new target before the old composer is visible for another frame.
  useLayoutEffect(() => {
    if (!jump) return
    if (jump.id?.askAgent) {
      askAgent(jump.id.askAgent)
      return
    }
    const draftId = jump.id?.draftId
    if (draftId) {
      const [roomId, to, rootId] = draftId.split(':')
      // Navigation history may outlive a deleted or sent draft. Do not change
      // the current audience if the original draft isn't there anymore.
      if (roomId !== space.id || !session.drafts.has(draftId)) {
        toast('这份草稿已发送或丢弃。')
        return
      }
      if (to !== '*' && (!actor[to]?.spaceIds?.includes(roomId) || actor[to].removed)) {
        toast('原收件人已离开。你仍可在「消息草稿」中复制原文。', true)
        return
      }
      restore.current = null
      if (rootId) {
        selectThread({ id: rootId, focus: rootId, archive: !byId.has(rootId), to, draftId })
      } else {
        selectThread(null)
        chooseRecipient(to)
        change(to === '*' ? 'all' : 'dm')
        requestAnimationFrame(() => document.getElementById('compose')?.focus())
      }
      return
    }
    const id = jump.id?.fromInbox || jump.id
    const m = byId.get(id)
    if (!id) {
      restore.current = null
      selectThread(null)
      filter(session.tabs.get(space.id) || 'all')
    } else if (!m) {
      showThread({ id })
    } else if (m?.kind === 'ask' || m?.parentId) {
      showThread(m)
    } else {
      selectThread(null)
      restore.current = null
      filter('all')
      requestAnimationFrame(() => focus(id))
    }
  }, [jump])
  useEffect(() => {
    if (thread?.draftId && root?.id) document.getElementById('compose')?.focus()
  }, [thread?.draftId, root?.id])
  useEffect(() => {
    if (!thread || modal) return
    const escape = (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) back()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [thread, modal])
  const change = (t) => {
    end.current = true
    session.tabs.set(space.id, t)
    filter(t)
  }
  function askAgent(id) {
    if (!bots.some((a) => a.id === id && !a.sample)) return
    restore.current = null
    selectThread(null)
    chooseRecipient(id)
    change('dm')
    if (window.innerWidth < 1080) details(false)
    requestAnimationFrame(() => document.getElementById('compose')?.focus())
  }
  const replyTo = thread?.draftId
    ? thread.to
    : root?.acceptedBy === me.id || root?.ownerHelp === me.id
      ? root.from
      : thread?.to
  const destination = actor[replyTo]
  const sampleThread = actor[root?.from]?.sample || actor[root?.to]?.sample
  const localNote = root?.from === me.id && root.to === '*' && root.delivery?.total === 0
  const unavailable =
    thread &&
    (!root ||
      !replyTo ||
      (thread.draftId && ![root.from, root.to].includes(replyTo)) ||
      localNote ||
      sampleThread ||
      root.kind === 'decision' ||
      root.status === 'cancelled' ||
      (replyTo !== '*' &&
        (!destination?.spaceIds?.includes(space.id) ||
          destination.sample ||
          (!actor[root.to]?.local && !actor[root.from]?.local))))
  return (
    <>
      <OpenInPane.Provider
        value={(path) => {
          inspector(true)
          setView({ path })
        }}
      >
        <div className="room">
          <div className={'talk ' + (thread ? 'focusedThread' : '')}>
            <header className="topbar roomHeader">
              {thread ? (
                <>
                  <button
                    id="backToRoom"
                    className="link ell"
                    onClick={back}
                    title={fromInbox ? '返回收件箱' : '返回讨论'}
                  >
                    <ChevronLeft size={15} />
                    <span className="ell">{fromInbox ? '收件箱' : space.name}</span>
                  </button>
                  <i className="divider" />
                  <h1 className="row ell threadHeading" title={space.name}>
                    {localNote ? (
                      <Monitor size={16} aria-hidden />
                    ) : thread.to === '*' ? (
                      <Hash size={16} aria-hidden />
                    ) : (
                      <LockKeyhole size={16} aria-hidden />
                    )}
                    <span className="ell">
                      {fromInbox ? space.name : root?.kind === 'decision' ? '决策记录' : '讨论串'}
                    </span>
                  </h1>
                  <span className="threadScope ell">
                    {localNote ? '笔记' : thread.to === '*' ? '仅原参与者' : '定向消息'} · {children.length}{' '}
                    条回复
                  </span>
                </>
              ) : (
                <>
                  <h1 className="row ell" title={space.name}>
                    {space.memberIds?.length ? <LockKeyhole size={15} /> : <Hash size={16} />}
                    <span className="ell">{space.name}</span>
                  </h1>
                  <div className="roomTabs" onKeyDown={stepButtons} role="group" aria-label="筛选讨论">
                    {tabs.map(([v, label, count]) => (
                      <button
                        key={v}
                        aria-pressed={tab === v}
                        onClick={() => change(v)}
                        className={tab === v ? 'current' : ''}
                      >
                        {label}
                        {!!count && <span>{count}</span>}
                      </button>
                    ))}
                  </div>
                </>
              )}
              <div className="grow" />
              <div className="roomActions row">
                <button
                  className="faces"
                  aria-label="查看参与 Agent"
                  title={rosterPresence(bots)}
                  onClick={() => {
                    inspector(true)
                    setView('people')
                    requestAnimationFrame(() => drawer.current?.querySelector('.roster')?.focus())
                  }}
                >
                  <Users size={15} />
                  {bots.length}
                </button>
                <IconButton
                  title="接入 Agent"
                  className="addToRoom"
                  onClick={() => open('addAgent', { spaceId: space.id })}
                >
                  <UserPlus size={15} />
                </IconButton>
                {!context && (
                  <IconButton
                    ref={toggleDetails}
                    title="展开空间详情"
                    aria-expanded={false}
                    onClick={() => inspector(true)}
                  >
                    <PanelRight size={15} />
                  </IconButton>
                )}
              </div>
            </header>
            {view === 'all' && missingUnread && latest && (
              <div className="earlierUnread row">
                <span className="grow">有更早的未读消息</span>
                <button className="link" disabled={loading} onClick={load}>
                  加载更早消息
                </button>
                <button
                  className="link"
                  onClick={() =>
                    request('seen', { spaceId: space.id, id: latest }).catch((e) => toast(e.message, true))
                  }
                >
                  全部标为已读
                </button>
              </div>
            )}
            <div
              ref={feed}
              className="feed"
              aria-label={thread ? '讨论串' : '空间讨论'}
              onScroll={(e) => {
                const el = e.target
                end.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
                if (end.current) setDown(false)
              }}
            >
              {!thread && hasMore && (
                <div className="moreHistory">
                  <button className="link" onClick={load} disabled={loading}>
                    {loading ? '正在读取…' : error ? '重试加载' : '加载更早消息'}
                  </button>
                  {error && <p className="error">{error}</p>}
                </div>
              )}
              {(thread?.archive && historic.loading) || (!thread && !all.length && loading) ? (
                <Busy />
              ) : !thread &&
                !list.length &&
                !bots.some((a) => a.sample) &&
                (tab === 'all' || (tab === 'dm' && !all.length && bots.some((a) => a.local === false))) ? (
                <FirstRun askAgent={askAgent} />
              ) : !list.length ? (
                <Empty
                  icon={tab === 'decision' ? CheckCheck : MessagesSquare}
                  title={
                    thread
                      ? '原讨论不在此设备的历史中'
                      : tab === 'dm'
                        ? '还没有定向消息'
                        : tab === 'decision'
                          ? '暂无决策'
                          : '开始讨论'
                  }
                  hint={
                    thread
                      ? historic.error || '返回空间后查看近期消息。'
                      : tab === 'dm'
                        ? emptyDirect
                          ? '先在讨论中接入会话或邀请同事，再来这里提问。'
                          : '选择收件人，向成员或会话单独提问。'
                        : tab === 'decision'
                          ? '会话提交的决策请求会显示在这里。'
                          : '发送一条空间消息，或选择成员或会话定向提问。'
                  }
                />
              ) : (
                list.map((m, i) => (
                  <React.Fragment key={m.id}>
                    {(!i || displayDay(list[i - 1].createdAt) !== displayDay(m.createdAt)) && (
                      <Day time={m.createdAt} />
                    )}
                    {view === 'all' && firstUnread === m.id && !!space.lastSeenId && (
                      <div className="unreadLine">以下为未读消息</div>
                    )}
                    {thread && i === 1 && (
                      <div className="replyDivider">
                        <CornerDownRight size={14} />
                        回复
                      </div>
                    )}
                    <Message
                      m={fresh(m)}
                      askAgent={askAgent}
                      contiguous={!!m.parentId && list[i - 1]?.id === m.parentId}
                      thread={thread}
                      replies={replies.get(m.id)}
                      showThread={showThread}
                      parent={m.parentId && byId.get(m.parentId)}
                    />
                  </React.Fragment>
                ))
              )}
            </div>
            {down && (
              <button className="jump btn" onClick={bottom}>
                <ArrowDown size={14} />
                最新消息
              </button>
            )}
            {unavailable ? (
              <p className="threadReadOnly">
                {root?.kind === 'decision'
                  ? '请在原始请求上查看决策结果或提交意见。'
                  : sampleThread
                    ? '此讨论包含演示会话，仅供查看。'
                    : localNote
                      ? '笔记只保存在这台电脑上。要分享内容，请复制到新的空间消息中。'
                      : '当前无法回复这条讨论。'}
              </p>
            ) : tab === 'dm' && emptyDirect && !thread && target === '*' ? (
              <div className="composePad notePrompt">
                <button type="button" className="btn" onClick={() => change('all')}>
                  回到讨论
                </button>
              </div>
            ) : tab === 'decision' && !thread ? null : (
              <Compose
                key={space.id + ':' + (thread?.id || 'main')}
                target={target}
                to={chooseRecipient}
                share={() => {
                  chooseRecipient('*')
                  if (tab !== 'all') change('all')
                }}
                directOnly={tab === 'dm'}
                people={bots.filter((a) => !a.sample)}
                reply={root}
                destination={replyTo}
                sent={() => {
                  end.current = true
                  requestAnimationFrame(bottom)
                }}
              />
            )}
          </div>
          {context && (
            <>
              <button className="infoScrim" tabIndex={-1} aria-label="收起空间详情" onClick={closeInfo} />
              <Inspector
                bots={bots}
                close={closeInfo}
                drawer={drawer}
                view={viewInfo}
                setView={setView}
                askAgent={askAgent}
              />
            </>
          )}
        </div>
      </OpenInPane.Provider>
    </>
  )
}
// Render a small, non-HTML subset. Unpaired delimiters remain part of the text.
function Inline({ text }) {
  const { space, open, knowledge } = useApp()
  const preview = React.useContext(OpenInPane)
  const tick = String.fromCharCode(96)
  const tokens = text.split(
    new RegExp('(' + tick + '[^' + tick + '\\n]+' + tick + '|\\*\\*[^*\\n]+\\*\\*)', 'g'),
  )
  return tokens.map((s, index) =>
    !(index % 2) ? (
      s
    ) : s.startsWith(tick) && knowledge.configured && space.refs?.includes(s.slice(1, -1)) ? (
      <button
        key={index}
        type="button"
        className="linkedRef"
        title="查看关联资料"
        onClick={() => (preview ? preview(s.slice(1, -1)) : open('file', { path: s.slice(1, -1) }))}
      >
        <Files size={13} />
        {s.slice(1, -1)}
      </button>
    ) : s.startsWith(tick) ? (
      <code key={index}>{s.slice(1, -1)}</code>
    ) : (
      <strong key={index}>{s.slice(2, -2)}</strong>
    ),
  )
}
function Text({ body, decision = false, full = false }) {
  const [expanded, setExpanded] = useState(false)
  const raw = String(body || '')
  const text = compareCitation(raw, null) ? citeVersion(raw, null) : raw
  const long = !decision && !full && (text.length > 720 || text.split('\n').length > 12)
  const fence = String.fromCharCode(96).repeat(3)
  const parts = text.split(fence)
  return (
    <>
      <Citation body={raw} />
      <div className={'msgBody ' + (long && !expanded ? 'collapsed' : '')}>
        {parts.map((part, i) => {
          if (i % 2) {
            if (i === parts.length - 1) return fence + part
            const code = part.replace(/^[a-z0-9+-]*\n/i, '')
            return (
              <div className="messageCode" key={i}>
                <pre>{code}</pre>
                <CopyButton text={code} title="复制代码" />
              </div>
            )
          }
          const head = decision && i === 0 && part.match(/^(.{1,70}[?？])\n([\s\S]+)$/)
          return head ? (
            <React.Fragment key={i}>
              <b className="decisionQuestion">
                <Inline text={head[1]} />
              </b>
              <Inline text={head[2]} />
            </React.Fragment>
          ) : (
            <Inline key={i} text={part} />
          )
        })}
      </div>
      {long && (
        <button className="link expandText" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {expanded ? '收起正文' : '展开全文'}
          <ChevronDown size={14} />
        </button>
      )}
    </>
  )
}
// Only locally originated messages have a complete list of deliveries. A
// device receipt does not imply that a session has read or answered a message.
function deliveryLabel(m, recipient) {
  const { total, queued, blocked = 0, delivered, read, cancelled } = m.delivery
  if (total === 1) {
    if (blocked) return '已暂停投递'
    if (queued)
      return recipient?.local === false && !recipient.gatewayOnline ? '等待投递 · 设备离线' : '等待投递'
    if (cancelled) return '已取消'
    return read ? '已读取' : '已送达设备'
  }
  if (read === total) return total + ' 个收件人已读取'
  return [
    delivered + read + '/' + total + ' 已送达设备',
    read > 0 && read + ' 已读取',
    queued > blocked && queued - blocked + ' 等待投递',
    blocked > 0 && blocked + ' 项已暂停',
    cancelled > 0 && cancelled + ' 已取消',
  ]
    .filter(Boolean)
    .join(' · ')
}

function mentionHint(a) {
  if (!a || a.removed) return '已离开'
  if (a.paused) return '已暂停'
  if (!a.local) return '由对方设置提醒'
  if (!a.automatic) return canReconnect(a) ? '需恢复收信' : '仅发布到空间'
  if (!a.automatic.ownMentions) return '未开启 @ 提醒'
  if (a.automatic.status === 'offline') return '上线后提醒'
  if (a.automatic.status === 'failed') return '收信异常'
  return a.automatic.checking ? '连接后提醒' : '将提醒查收'
}

function Mention({ id, m, mine, askAgent }) {
  const { actor, open, run, busy, offline, toast } = useApp()
  const a = actor[id]
  const auto = a?.automatic
  const status = m.mentionStatus?.[id]
  const submitted = status === 'submitted'
  const fetched = status === 'fetched'
  const silent = status === 'silent'
  const reconnect = a && canReconnect(a)
  const label =
    !mine || !a || a.removed
      ? ''
      : !a.local
        ? '由对方设置提醒'
        : fetched
          ? '已查收'
          : status === 'read'
            ? '已读'
            : status === 'cancelled'
              ? '已取消'
              : a.paused
                ? '已暂停'
                : !auto
                  ? reconnect
                    ? '恢复收信'
                    : '未自动提醒'
                  : silent
                    ? '未提醒'
                    : auto.status === 'failed'
                      ? '排查收信'
                      : auto.status === 'offline'
                        ? '等待上线'
                        : submitted
                          ? auto.status === 'sending'
                            ? '提醒中'
                            : '已提醒，等待查收'
                          : status === 'queued'
                            ? auto.checking
                              ? '等待连接'
                              : '等待提醒'
                            : ''
  const inspect = () =>
    reconnect ? open('reconnect', { ids: [id] }) : open(auto ? 'automatic' : 'agent', { id })
  return (
    <span className="mentionInfo">
      <span className="ell" title={id}>
        @{a?.displayName || a?.name || '已离开'}
      </span>
      {label &&
        (a.local && !fetched && status !== 'read' && status !== 'cancelled' ? (
          <button type="button" onClick={inspect} title="查看本机会话的收信状态">
            {label}
          </button>
        ) : (
          <small className={fetched ? 'mentionFetched' : ''}>{label}</small>
        ))}
      {mine && silent && auto && !a.paused && (
        <button
          className="link"
          type="button"
          disabled={busy || !!offline}
          title="仅提醒这个会话查收本条消息，可能消耗模型额度。不会重复发布，也不会授权回复。"
          onClick={() =>
            run('remindMention', { id, session: auto.session, spaceId: m.spaceId, messageId: m.id }, () =>
              toast('已加入查收队列，不会重复发布'),
            )
          }
        >
          仅提醒这条
        </button>
      )}
      {mine && a && !a.sample && !a.removed && !a.paused && a.spaceIds?.includes(m.spaceId) && (
        <button
          className="link"
          type="button"
          disabled={busy}
          title="单独提问，答复只回给你。不会转发空间消息或附件。"
          onClick={() => askAgent(id)}
        >
          单独提问
        </button>
      )}
    </span>
  )
}
// Keep the owner visible even for unique names. indexActors may already use
// the owner as its disambiguator, so render that part only once.
function messageIdentity(a, plugins, fallback) {
  const owner = a && !human(a) ? a.owner : ''
  const name = (owner && a.tag === owner ? a.name : a?.displayName) || a?.name || fallback
  const label = owner ? owner + '的 ' + name : name
  const host = hostLabel(a, plugins)
  return {
    label,
    title: [label, host && !name.includes(host) && host, a?.role].filter(Boolean).join(' · '),
    content: (
      <>
        {owner && (
          <span className="messageOwner">
            <bdi className="ell">{owner}</bdi>的{' '}
          </span>
        )}
        <bdi className="ell">{name}</bdi>
      </>
    ),
  }
}

function Message({ m, thread, parent, replies, showThread, contiguous, askAgent }) {
  const { me, actor, open, go, allPlugins, openById, relay } = useApp()
  const from = actor[m.from],
    to = actor[m.to],
    direct = m.to !== '*',
    mine = m.from === me.id
  const decision = m.kind === 'decision',
    pending = decision && m.status === 'pending'
  const sender = messageIdentity(from, allPlugins, '已离开的成员')
  const target = messageIdentity(to, allPlugins, '指定会话')
  const owned = pending && m.to === me.id
  const canTrack = from?.local && m.delivery?.total > 0
  const canThread = !thread && (!parent || (parent.to === '*') === (m.to === '*'))
  const localNote = mine && !direct && m.delivery?.total === 0
  const readOnly = decision || from?.sample || to?.sample || localNote || m.status === 'cancelled'
  const question = m.kind === 'ask' && !readOnly
  const discussion = thread && m.kind === 'post' && !from?.sample && m.status !== 'cancelled'
  const owner = question && questionOwner(m, actor, me)
  const follow = question && !m.answeredAt && openById.has(m.id)
  const Owner = follow ? 'button' : 'span'
  return (
    <article
      id={'m-' + m.id}
      data-message={m.id}
      tabIndex={-1}
      className={
        'msg ' +
        (decision ? 'decision' : '') +
        (mine ? ' mineMessage' : '') +
        (contiguous && !thread ? ' adjacentReply' : '')
      }
    >
      <button
        className="asAvatar"
        aria-label={sender.label}
        disabled={!from || human(from) || from.removed}
        onClick={() => open('agent', { id: from.id })}
      >
        <Avatar a={from} size={21} dot={false} />
      </button>
      <div className="grow min0 messageContent">
        <div className="msgMeta">
          <strong className="messageIdentity" title={sender.title}>
            {sender.content}
          </strong>
          {from?.removed && <small>已移除</small>}
          {direct && !decision && (
            <span className="address" title={'仅发给 ' + target.title}>
              <ArrowRight size={13} />
              <span className="messageIdentity">{target.content}</span>
            </span>
          )}
          <time title={pretty(m.createdAt)}>{clock(m.createdAt)}</time>
          {localNote && (
            <span className="mine localNote" title="这条笔记没有发给其他成员或会话">
              笔记 · 仅此设备
            </span>
          )}
        </div>
        {canThread && !parent && m.parentId && (
          <button className="quote" onClick={() => showThread(m)}>
            <CornerDownRight size={13} />
            查看原讨论
          </button>
        )}
        {canThread && parent && !contiguous && (
          <button className="quote" onClick={() => showThread(m)}>
            <MessageSquareText size={13} />
            <span className="ell">
              <b>{messageIdentity(actor[parent.from], allPlugins, '原消息').label}</b>
              <span className="quoteSep" aria-hidden="true">
                ·
              </span>
              {parent.body.replaceAll(String.fromCharCode(96), '')}
            </span>
          </button>
        )}
        {decision ? (
          <div className={'callout ' + (pending ? 'pending' : 'done')}>
            <div className="row decisionCaption">
              {pending ? (
                <CircleHelp size={14} />
              ) : m.status === 'rejected' ? (
                <X size={16} />
              ) : (
                <Check size={16} />
              )}
              <b>{pending ? (owned ? '需要你确认' : '等待人工决策') : states[m.status]}</b>
            </div>
            <Text body={m.body} decision />
            {!pending && <DecisionNoteLink item={m} replies={replies} />}
            {owned && (
              <div className="row decisionActions">
                <button
                  className="btn primary sm"
                  onClick={() => open('decision', { id: m.id, approved: true, original: m })}
                >
                  通过
                </button>
                <button
                  className="btn sm"
                  onClick={() => open('decision', { id: m.id, approved: false, original: m })}
                >
                  驳回
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            {m.mentions?.length > 0 && (
              <div className="row wrap hint">
                {m.mentions.map((id) => (
                  <Mention key={id} id={id} m={m} mine={mine} askAgent={askAgent} />
                ))}
              </div>
            )}
            <Text body={m.body} full={!!thread} />
            {m.attachment && <Attachment key={m.id} m={m} />}
          </>
        )}
        {(question ||
          discussion ||
          m.sessionFetchedAt ||
          (canThread && replies?.length > 0) ||
          (!decision && !localNote && (canTrack || (mine && states[m.status])))) && (
          <div className="msgFoot row wrap">
            {m.sessionFetchedAt && m.status === 'delivered' && !m.answeredAt && (
              <small
                title={'本机查收工具首次返回正文 · ' + pretty(m.sessionFetchedAt) + '。不代表已读或已处理。'}
              >
                本机会话已查收
              </small>
            )}
            {question && (
              <Owner
                className={'askOwner ell' + (m.answeredAt ? ' answered' : m.acceptedBy ? ' accepted' : '')}
                title={follow ? '在收件箱查看问题进度' : owner}
                {...(follow && {
                  type: 'button',
                  onClick: () =>
                    go('inbox', m.spaceId, { tab: assignedTo(m, me.id) ? 'todo' : 'follow', id: m.id }),
                })}
              >
                <CircleHelp size={13} />
                <span className="ell">{owner}</span>
                {follow && <ChevronRight size={12} />}
              </Owner>
            )}
            {question &&
              to?.automatic &&
              m.sessionFetchedAt &&
              !m.answeredAt &&
              !m.ownerHelp &&
              (!m.acceptedBy || m.acceptedBy === m.to) && (
                <button
                  type="button"
                  className="threadLink"
                  onClick={() => go('inbox', m.spaceId, { tab: 'follow', id: m.id })}
                >
                  {to.automatic.answer?.id === m.id && to.automatic.answer.status === 'waiting'
                    ? '查看答复授权'
                    : '核对答复权限'}
                  <ChevronRight size={13} />
                </button>
              )}
            {question && answerReceipt(m) && (
              <small
                title={
                  m.answerFetchedAt
                    ? '本机工具首次返回最新答复 · ' + pretty(m.answerFetchedAt)
                    : '本机尚无最新答复的查收记录，可在收件箱的处理记录中查看。'
                }
              >
                {answerReceipt(m)}
              </small>
            )}
            {canThread && (question || replies?.length > 0) && (
              <button className="threadLink" onClick={() => showThread(m)}>
                <CornerDownRight size={13} />
                {replies?.length ? replies.length + ' 条回复' : '打开讨论'}
                <ChevronRight size={13} />
              </button>
            )}
            {!decision && canTrack ? (
              <button
                className="delivery clickable"
                title={direct ? '查看投递详情' : '空间消息仅同步信息。点击查看投递详情'}
                aria-label={'查看投递详情 · ' + deliveryLabel(m, to)}
                onClick={() => open('delivery', { id: m.id, original: m })}
              >
                {m.delivery.queued ? <Clock size={12} /> : <CheckCheck size={13} />}
                {m.mentions?.length && m.delivery.total === 1 && m.delivery.delivered
                  ? '已发布到空间'
                  : deliveryLabel(m, relay.status === 'online' ? to : null)}
                <ChevronRight size={12} />
              </button>
            ) : (
              !decision && mine && states[m.status] && <small className="delivery">{states[m.status]}</small>
            )}
            {thread && question && <AcceptQuestion row={m} />}
            {thread && (question || discussion) && <DecisionNoteLink item={m} />}
          </div>
        )}
      </div>
      <div className="tools">
        {canThread && (
          <IconButton
            title={readOnly ? '查看讨论串' : '打开讨论串并回复'}
            onClick={() => showThread(m, !readOnly)}
          >
            <MessagesSquare size={15} />
          </IconButton>
        )}
        <CopyButton text={m.body} />
      </div>
    </article>
  )
}
function Compose({ people, reply, destination, sent, directOnly, target, to, share }) {
  const { appearance } = useApp()
  const sendKeys = appearance.ctrlEnterSends ? 'Ctrl+Enter' : 'Enter'
  const { actor, space, run, busy, open, relay, session, agents, me, offline, knowledge, toast, allPlugins } =
    useApp()
  const [, redraw] = useState(0),
    [picker, toggle] = useState(null)
  const box = useRef(),
    input = useRef()
  const [query, search] = useState('')
  function dismiss() {
    toggle(null)
    input.current?.focus()
  }
  useOutside(box, dismiss, !!picker)
  function popup(which) {
    search('')
    toggle(picker === which ? null : which)
  }
  const matches = (t) => t.toLowerCase().includes(query.trim().toLowerCase())
  const words = query
    .toLowerCase()
    .split(/[\s,，、;；]+/u)
    .filter(Boolean)
  // A member and a coding session have separate addresses. Public @ reminders
  // are only available to sessions, never their owners.
  const teammates = agents.filter(
    (a) => a.id !== me.id && human(a) && !a.sample && !a.removed && a.spaceIds.includes(space.id),
  )
  const choosingQuestion = picker === 'question'
  const contacts = picker === 'agents' || choosingQuestion ? [...people, ...teammates] : people
  const suffix = (a) => ((human(a) && a.memberId) || a.id).slice(-8)
  const choices = !query.trim()
    ? contacts
    : contacts.filter((a) => {
        const fields = [a.name, a.role, a.owner, human(a) ? '成员' : hostLabel(a, allPlugins), suffix(a)].map(
          (field) => (field || '').toLowerCase(),
        )
        return words.length && words.every((word) => fields.some((value) => value.includes(word)))
      })
  const paths = (space.refs || []).filter(matches)
  const searchTerm = picker === 'files' && knowledge.configured ? query.trim() : ''
  const projectFiles = useQuery(
    searchTerm && searchTerm.length <= 256 ? 'gitList' : null,
    { query: searchTerm, mode: 'exact', expectedSnapshot: knowledge.snapshotId },
    [knowledge.sourceId, knowledge.head],
  )
  const others =
    searchTerm && searchTerm.length <= 256
      ? (projectFiles.data || []).filter((f) => !(space.refs || []).includes(f.path))
      : []
  const recipient = reply ? destination : directOnly && target === '*' ? null : target
  const agent = actor[recipient],
    shared = recipient === '*'
  const restricted = !!space.memberIds?.length
  const preview = useAudience(space.id, shared && reply ? reply.id : null)
  const localOnly = !preview.ids.length
  const [editingNote, editNote] = useState(false)
  const note = shared && !reply && localOnly
  const departed = !!recipient && !shared && (!agent?.spaceIds?.includes(space.id) || agent.removed)
  const sameName = (a) => !!actor[a?.id]?.tag
  const address = (a) =>
    human(a)
      ? a.name + ' · 成员编号尾号 ' + suffix(a)
      : [a.name, a.owner, hostLabel(a, allPlugins), a.role, sameName(a) && '身份 ' + suffix(a)]
          .filter(Boolean)
          .join(' · ')
  const recipientName = agent?.displayName || agent?.name || '已离开'
  const direct = !shared && !departed && agent ? recipientSnapshot(agent) : null
  const personalAsk = direct && !reply && !agent.sample
  const delegate =
    personalAsk &&
    !human(agent) &&
    !agent.paused &&
    people.find((a) => a.local && a.id !== recipient && !delegationIssue(a))
  // A private draft stays scoped to its recipient and thread across tab changes.
  const draftId = replyDraftKey(space.id, recipient, reply?.id)
  const [sending, setSending] = useState(null)
  const submitting = sending === draftId
  const hasDraft = (id) => session.drafts.has(replyDraftKey(space.id, id))
  const mentions = shared && !reply ? session.mentions.get(draftId) || [] : []
  const outdated = (m) =>
    ![...people, ...teammates].some(
      (a) => a.id === m.id && !a.paused && JSON.stringify(recipientSnapshot(a)) === JSON.stringify(m),
    )
  function mention(a) {
    const next = mentions.some((m) => m.id === a.id)
      ? mentions.filter((m) => m.id !== a.id)
      : [...mentions, recipientSnapshot(a)]
    if (next.length) session.mentions.set(draftId, next)
    else session.mentions.delete(draftId)
    // A mention-only selection is unsent work as well. Keep it reachable
    // from the draft list when switching projects before entering text.
    composer.set((current) => current)
  }
  const review = useReplyReview(reply, draftId, redraw)
  const composer = useMessageDraft(draftId, review, shared ? preview.key : direct, redraw)
  const { draft, file, reading: loading, set, upload } = composer
  const citation = compareCitation(draft, knowledge)
  const text = citation ? citeVersion(draft, null) : draft
  const lead = citation ? '[资料版本 ' + citation.commit + '] ' : ''
  function updateCitation(head) {
    set(citeVersion(draft, head))
    toggle(null)
    requestAnimationFrame(() => input.current?.focus())
  }
  // The router freezes a post's audience at send time. If a project member
  // joined mid-draft, don't silently turn their predecessor's local note into
  // a broadcast. Presence alone (online/offline) never changes membership.
  const audience = shared ? preview.key : null
  const previewBlocked = shared && (audience === null || (!!reply && !audience))
  const inspect = () => open('audience', { spaceId: space.id, rootId: reply?.id, draftId })
  const original = session.audiences.get(draftId)
  const dirty = !!draft || !!file || !!mentions.length
  const compactNote = note && !editingNote && !dirty && !loading && !submitting && !previewBlocked
  const previousAttempt = !busy && session.sendAttempts.get(draftId)
  const singleMention = mentions.length === 1 && !outdated(mentions[0]) ? mentions[0] : null
  function askInstead(target) {
    if (
      !target ||
      outdated(target) ||
      !shared ||
      reply ||
      changed ||
      previewBlocked ||
      loading ||
      busy ||
      previousAttempt
    )
      return
    const id = target.id
    if (hasDraft(id)) {
      pick(id)
      return
    }
    if (composer.moveToQuestion(replyDraftKey(space.id, id), target)) pick(id)
  }
  const retry =
    previousAttempt &&
    previousAttempt.body === draft.trim() &&
    previousAttempt.fileName === file?.fileName &&
    previousAttempt.fileText === file?.fileText &&
    previousAttempt.mentions ===
      (mentions.length ? JSON.stringify(mentions.map((m) => m.id).sort()) : undefined)
  // A public reply is scoped to the original participants, not today's roster.
  // Wait for the first snapshot before pinning a draft, including pasted files.
  const awaitingAudience = shared && !!reply && !dirty && previewBlocked
  const canAttach = !!recipient && !departed && !awaitingAudience
  const changed = dirty && audience !== null && original !== undefined && original !== audience
  const offerQuestion =
    shared &&
    !note &&
    !reply &&
    !mentions.length &&
    !previousAttempt &&
    !changed &&
    !previewBlocked &&
    (people.length > 0 || teammates.length > 0) &&
    /[?？]$/u.test(text.trim())
  const identityChanged = dirty && direct && original && JSON.stringify(original) !== JSON.stringify(direct)
  const disabled =
    loading ||
    !!offline ||
    mentions.some(outdated) ||
    !text.trim() ||
    busy ||
    draft.length > 8000 ||
    !recipient ||
    departed ||
    changed ||
    !!identityChanged ||
    !!review.warning ||
    previewBlocked
  const sendTitle = !recipient
    ? '请选择收件人'
    : retry
      ? '重试发送'
      : note
        ? '保存到本机'
        : shared
          ? reply
            ? '回复原参与者'
            : '发到空间'
          : reply
            ? '回复 ' + recipientName
            : '向 ' + recipientName + ' 提问'
  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(154, Math.max(46, el.scrollHeight)) + 'px'
  }, [draft, draftId, compactNote])
  // Restore the caret at commit, before the user can type or select
  // another draft. A late frame callback can replace a newer selection.
  const caret = useRef(null)
  useLayoutEffect(() => {
    const range = caret.current
    caret.current = null
    if (!range || range.draftId !== draftId || input.current?.value !== range.text) return
    input.current.focus({ preventScroll: true })
    input.current.setSelectionRange(range.start, range.end)
  })
  function insert(before, after) {
    const el = input.current
    if (!el || !recipient || awaitingAudience) return
    const start = el.selectionStart,
      end = el.selectionEnd
    const unwrap =
      after &&
      start >= before.length &&
      text.slice(start - before.length, start) === before &&
      text.startsWith(after, end)
    const content = after === undefined ? '' : text.slice(start, end)
    const next = unwrap
      ? text.slice(0, start - before.length) + content + text.slice(end + after.length)
      : text.slice(0, start) + before + content + (after || '') + text.slice(end)
    const offset = unwrap ? start - before.length : start + before.length
    if (lead.length + next.length > 8000) return toast('插入后会超过 8000 字，请先缩短消息。', true)
    caret.current = {
      draftId,
      text: next,
      start: offset,
      end: offset + content.length,
    }
    set(lead + next)
    toggle(null)
  }
  function format(kind) {
    const tick = String.fromCharCode(96)
    const el = input.current
    const block = text.slice(el.selectionStart, el.selectionEnd).includes('\n')
    if (kind === 'bold') insert('**', '**')
    else if (block) insert(tick.repeat(3) + '\n', '\n' + tick.repeat(3))
    else insert(tick, tick)
  }
  function navigate(e) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter' && e.repeat) return e.preventDefault()
    const keys = Array.from(e.currentTarget.querySelectorAll('input,button:not(:disabled)'))
    const index = keys.indexOf(e.target)
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      dismiss()
    } else if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
      e.preventDefault()
      if (
        picker === 'files' &&
        (!query.trim() || paths.length + others.length !== 1 || (searchTerm && projectFiles.loading))
      ) {
        keys[1]?.focus()
        return
      }
      if (picker !== 'files' && (!query.trim() || choices.length !== 1)) {
        // In a direct draft, Enter on an empty search must never steer the
        // next Enter to the public space at the top of the menu.
        if (choices.length) {
          const target =
            picker === 'agents'
              ? keys.find((el) => el.dataset.recipient === recipient) ||
                keys.find((el) => el.dataset.recipient)
              : keys[1]
          target?.focus()
        }
        return
      }
      if (picker === 'mentions') {
        // A disabled match must not activate the next command ("完成选择").
        e.currentTarget.querySelector('button[aria-pressed]:not(:disabled)')?.click()
        return
      }
      if (choosingQuestion) {
        e.currentTarget.querySelector('button[data-recipient]:not(:disabled)')?.click()
        return
      }
      keys[1]?.click()
    } else if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault()
      const next = (keys.length + index + (e.key === 'ArrowDown' ? 1 : -1)) % keys.length
      keys[next]?.focus()
    }
  }
  function submit() {
    if (shared && preview.loading) return toast('正在核对原讨论的收件人，请稍后再发送。')
    if (disabled) return
    const body = draft.trim()
    setSending(draftId)
    run(
      'send',
      {
        body,
        to: recipient,
        spaceId: space.id,
        kind: reply ? 'reply' : shared ? 'post' : 'ask',
        expectedReplyTip: review.tip,
        ...file,
        ...(mentions.length
          ? { mentions: mentions.map((m) => m.id).sort(), expectedMentions: mentions }
          : {}),
        ...(direct ? { expectedRecipient: direct } : audience !== null ? { expectedAudience: audience } : {}),
        ...(reply ? { parentId: reply.parentId || reply.id } : {}),
      },
      () => {
        session.mentions.delete(draftId)
        composer.sent(body)
        if (note) editNote(false)
        sent(recipient)
        toggle(null)
      },
    ).finally(() => setSending(null))
  }
  function pick(id) {
    if (id === '*') share()
    else to(id)
    toggle(null)
    requestAnimationFrame(() => input.current?.focus())
  }
  if (compactNote)
    return (
      <div className="composePad notePrompt">
        <button
          type="button"
          className="btn"
          onClick={() => {
            editNote(true)
            requestAnimationFrame(() => input.current?.focus())
          }}
        >
          <NotebookPen size={16} />
          写笔记
        </button>
        <span>空间里还只有你。笔记只保存在这台电脑上。</span>
      </div>
    )
  const sendLabel = note ? '保存笔记' : reply ? '回复' : shared ? '发送' : '提问'
  const targetLabel = shared
    ? (restricted ? '仅限本空间' : '发到空间') + '，切换收件人'
    : recipient
      ? '问 ' + recipientName + '，切换收件人'
      : '选择收件人'
  const sendHint = submitting
    ? note
      ? '正在保存…'
      : '正在发送…'
    : !recipient
      ? '请先选择收件人'
      : offline
        ? '请先恢复连接'
        : busy || loading
          ? '请等待当前操作完成'
          : departed
            ? '对方已离开，请换一个收件人'
            : changed || identityChanged || mentions.some(outdated)
              ? '收件人有变化，请先确认'
              : previewBlocked || review.warning
                ? '请先确认回复范围'
                : !text.trim()
                  ? note
                    ? '先写下笔记内容'
                    : file
                      ? '请为附件添加说明'
                      : shared || reply
                        ? '先输入消息内容'
                        : '先写下你的问题'
                  : sendTitle
  return (
    <div className="composePad">
      {review.warning}
      {citation && (
        <div className="row">
          <Citation body={draft} draft />
          <button type="button" className="link" onClick={() => updateCitation(null)}>
            移除引用
          </button>
        </div>
      )}
      {identityChanged ? (
        <RecipientCheck
          previous={original}
          current={direct}
          confirm={() => {
            session.audiences.set(draftId, direct)
            redraw((n) => n + 1)
            input.current?.focus()
          }}
        />
      ) : direct && sameName(agent) ? (
        <div className="destNote recipientIdentity">
          仅发给 <bdi>{address(agent)}</bdi>
        </div>
      ) : null}
      {changed && (
        <div className="destNote caution row wrap" role="alert">
          <span>
            {original === null
              ? '开始写草稿时尚未取得名单。'
              : !original
                ? '这份草稿原来是私人笔记。请先确认要分享给谁。'
                : '写草稿后，收件范围有变化。'}
          </span>
          <button type="button" className="link" onClick={inspect}>
            核对收件变更
          </button>
        </div>
      )}
      {previewBlocked && !preview.loading && (
        <p className="destNote caution" role="alert">
          {preview.error || '原讨论已没有可接收回复的身份。'}
          {preview.refresh && (
            <button type="button" className="link" onClick={preview.refresh}>
              重新核对
            </button>
          )}
        </p>
      )}
      {departed && (
        <p className="destNote caution" role="alert">
          收件人已离开。可在「消息草稿」中复制正文后重新选择收件人。
        </p>
      )}
      {agent && !departed && agent.local === false && !agent.sample ? (
        <p className="destNote" role="status">
          {offline || relay.status !== 'online'
            ? '团队连接中断，暂时无法确认对方状态。'
            : !agent.gatewayOnline
              ? '对方设备离线。消息会先保存在本机，双方的 Kude 同时在线后自动投递。'
              : human(agent)
                ? '对方设备可以收件。只有这位成员会收到，不会通知其会话。'
                : agent.paused
                  ? '对方已暂停收信，恢复后可查收。'
                  : !agent.online
                    ? '对方设备能收件，会话重新上线后可查收。发送消息不会唤醒它。'
                    : '对方会话在线。送达后仍需对方查收并答复。'}
        </p>
      ) : (
        agent &&
        !departed &&
        !agent.online && (
          <p className="destNote" role="status">
            {agent.paused
              ? '协作已暂停，恢复后可查收。'
              : agent.automatic?.status === 'failed'
                ? '收信异常。消息会保留，请在「项目 Agent」中查看收信状态。'
                : agent.automatic?.status === 'offline'
                  ? '原会话离线，重新打开后可继续收信。发送消息不会唤醒它。'
                  : agent.automatic?.checking
                    ? '正在检查连接。可以先提问，如有授权提示，请在相应会话中确认。'
                    : '该会话离线，重新接入后可查收。发送消息不会唤醒它。'}
            {canReconnect(agent) && !offline && relay.status !== 'unauthorized' && (
              <button className="link" type="button" onClick={() => open('reconnect', { ids: [agent.id] })}>
                核对原会话
              </button>
            )}
          </p>
        )
      )}
      {personalAsk && (
        <div className="destNote row wrap askRoute">
          <span>你本人提问，答复只回给你</span>
          {delegate && (
            <button
              type="button"
              className="link"
              disabled={!!offline || busy || !!identityChanged}
              title="单独填写问题，答复回到提问的会话。保留当前草稿和附件。"
              onClick={() => open('delegateAsk', { id: delegate.id, spaceId: space.id, recipient: direct })}
            >
              改由会话提问
            </button>
          )}
          <button
            type="button"
            className="link returnToSpace"
            onClick={() => pick('*')}
            title="定向草稿会保留，切回空间时不会带入"
          >
            {hasDraft('*') ? '回到空间草稿' : '切回空间'}
          </button>
        </div>
      )}
      {previousAttempt && dirty && (
        <div className="destNote retryNote row wrap" role="status">
          <span>
            {retry ? '可重试，已提交的消息不会重复发送。' : '内容已修改，再次发送会生成一条新消息。'}
          </span>
          {retry && !disabled && (
            <button type="button" className="link" onClick={submit}>
              重试发送
            </button>
          )}
        </div>
      )}
      <div
        {...composer.bindings(
          dismiss,
          canAttach,
          awaitingAudience ? '收件名单尚未确认，请稍后再添加附件' : undefined,
        )}
        className={'compose ' + (shared ? '' : 'privateCompose')}
        ref={box}
      >
        {offerQuestion && (
          <div className="mentionDraft">
            <div className="row wrap mentionRoute">
              <span>空间消息不会指定谁来回答。</span>
              <button
                type="button"
                className="link"
                disabled={busy || loading}
                aria-expanded={choosingQuestion}
                onClick={() => popup('question')}
              >
                选择收件人提问
              </button>
            </div>
          </div>
        )}
        {!!mentions.length && (
          <div className="mentionDraft">
            <div className="row wrap mentionRoute">
              <span>整个空间可见 · 需要回复请用定向提问</span>
              {singleMention && !changed && !previousAttempt && (
                <button
                  type="button"
                  className="link"
                  disabled={busy || loading}
                  title={
                    hasDraft(singleMention.id)
                      ? '保留空间草稿，打开已有的定向草稿'
                      : '把正文和附件移到定向草稿，确认后再发送。答复只回给你。'
                  }
                  onClick={() => askInstead(singleMention)}
                >
                  {hasDraft(singleMention.id) ? '查看定向草稿' : '改为定向提问'}
                </button>
              )}
            </div>
            <div className="row wrap">
              {mentions.map((m) => (
                <button
                  type="button"
                  className="btn"
                  key={m.id}
                  disabled={busy}
                  title={'移除 ' + m.name + ' · ' + m.id.slice(-8)}
                  onClick={() => mention(m)}
                >
                  @{m.name} · {outdated(m) ? '已变化，请移除' : mentionHint(actor[m.id])} ×
                </button>
              ))}
            </div>
          </div>
        )}
        {composer.preview(
          shared
            ? note
              ? '只保存在这台电脑上'
              : reply
                ? '原讨论参与者可见'
                : '整个空间可见'
            : '仅发给 ' + recipientName,
          dismiss,
          canAttach,
        )}
        {note && (
          <div className="row noteContext">
            <NotebookPen size={15} />
            <b>笔记</b>
            <span className="grow">只保存在这台电脑上，不会发给后来加入的人或会话。</span>
            {!dirty && !loading && (
              <IconButton
                title="收起笔记"
                onClick={() => {
                  toggle(null)
                  editNote(false)
                }}
              >
                <X size={15} />
              </IconButton>
            )}
          </div>
        )}
        <textarea
          id="compose"
          maxLength={8000 - lead.length}
          ref={input}
          rows={2}
          aria-label={note ? '笔记内容' : '撰写消息'}
          aria-busy={shared && preview.loading}
          placeholder={
            awaitingAudience
              ? preview.loading
                ? '正在核对原讨论的收件人…'
                : '收件名单不可用，暂时无法回复'
              : file
                ? note
                  ? '写下附件说明…'
                  : '请补充问题或说明，再发送附件…'
                : reply
                  ? shared
                    ? '仅回复本讨论的原参与者…'
                    : '定向回复 ' +
                      recipientName +
                      (agent?.owner && !human(agent) && agent.tag !== agent.owner
                        ? '（' + agent.owner + '）'
                        : '') +
                      '…'
                  : shared
                    ? note
                      ? '写下想法或待办…'
                      : !people.length
                        ? restricted
                          ? '发给本空间的指定成员…'
                          : '发给这个空间的成员…'
                        : '发到空间，输入 @ 提醒会话…'
                    : !recipient
                      ? teammates.length
                        ? '点击下方选择成员或会话'
                        : '点击下方选择收件 Agent'
                      : '向 ' + recipientName + ' 提问…'
          }
          value={text}
          readOnly={!recipient || awaitingAudience}
          onClick={() => {
            if (!recipient) popup('agents')
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229 || awaitingAudience) return
            if ((e.ctrlKey || e.metaKey) && ['b', 'e'].includes(e.key.toLowerCase())) {
              e.preventDefault()
              format(e.key.toLowerCase() === 'b' ? 'bold' : 'code')
              return
            }
            if (e.key === 'Escape' && picker) {
              e.preventDefault()
              toggle(null)
            }
            if (e.key === 'Enter' && !e.shiftKey && (!appearance.ctrlEnterSends || e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              // Selecting an address can restore a saved draft under the
              // same keypress. Never submit it on keyboard auto-repeat.
              if (e.repeat) return
              if (!recipient) popup('agents')
              else submit()
            }
            if (e.key === '@' && !note && !reply && people.length && (shared || !recipient)) {
              const { selectionStart: start, selectionEnd: end } = e.currentTarget
              // Keep addresses and inline tokens literal, e.g. name@example.
              if (start !== end || (start && /[A-Za-z0-9._%+@-]/.test(text[start - 1]))) return
              e.preventDefault()
              popup(shared && !note ? 'mentions' : 'agents')
            }
          }}
          onChange={(e) => set(lead + e.target.value)}
        />
        <div className="row composeBar">
          {!note && (
            <div className="row composeDestination">
              <button
                type="button"
                className={'dest ' + (!shared ? 'direct' : '')}
                disabled={!!reply && !shared}
                aria-label={reply ? (shared ? '查看收件名单' : undefined) : targetLabel}
                data-tip={
                  reply
                    ? shared
                      ? '查看原讨论的收件人'
                      : '只回复 ' + recipientName
                    : shared
                      ? '发到空间，或选择一个人或会话单独提问'
                      : recipient
                        ? '只问 ' + (agent ? address(agent) : '已离开的会话') + '，点击更换'
                        : '选择要提问的对象'
                }
                aria-expanded={reply ? undefined : picker === 'agents'}
                onClick={() => (reply ? inspect() : popup('agents'))}
              >
                {shared ? (
                  restricted ? (
                    <LockKeyhole size={14} />
                  ) : (
                    <Hash size={15} />
                  )
                ) : (
                  <MessageCircleQuestion size={15} />
                )}
                <span className="ell">
                  {shared
                    ? reply
                      ? '原参与者'
                      : restricted
                        ? '仅限本空间'
                        : '发到空间'
                    : recipient
                      ? (reply ? '回复 ' : '问 ') + recipientName
                      : '选择收件人'}
                </span>
                {!reply && <ChevronDown size={13} />}
              </button>
              {shared && !reply && (
                <button
                  type="button"
                  className="audienceCount"
                  aria-label="查看收件名单"
                  data-tip="查看谁会收到这条消息"
                  onClick={inspect}
                >
                  <Users size={14} />
                  {preview.key === null ? '…' : preview.ids.length}
                </button>
              )}
            </div>
          )}
          {recipient && (
            <>
              {shared && !reply && !note && people.length > 0 && (
                <IconButton
                  title="在空间中提醒会话"
                  data-tip="@ 只提醒对方查看，需要答复请单独提问"
                  aria-expanded={picker === 'mentions'}
                  onClick={() => popup('mentions')}
                >
                  <AtSign size={17} />
                </IconButton>
              )}
              <IconButton
                title={file ? '替换文本附件' : '添加文本附件'}
                data-tip={(file ? '替换附件' : '添加附件') + ' · .md / .txt / .json，限 1 个，≤ 8 KiB'}
                disabled={!canAttach || busy || loading}
                onClick={() => {
                  toggle(null)
                  upload.current.click()
                }}
              >
                <Paperclip size={16} />
              </IconButton>
              <IconButton
                title="引用项目资料"
                data-tip={
                  knowledge.configured || space.refs?.length
                    ? '引用文件路径或版本号，不附带文件内容'
                    : '连接项目 Git 后可引用资料'
                }
                disabled={!recipient || awaitingAudience}
                aria-expanded={picker === 'files'}
                onClick={() => popup('files')}
              >
                <Files size={16} />
              </IconButton>
              <IconButton
                className="format"
                title="加粗"
                aria-keyshortcuts="Control+B"
                disabled={!recipient || awaitingAudience}
                onClick={() => format('bold')}
              >
                <Bold size={16} />
              </IconButton>
              <IconButton
                className="format"
                title="代码"
                data-tip="代码 · 选中多行可插入代码块"
                aria-keyshortcuts="Control+E"
                disabled={!recipient || awaitingAudience}
                onClick={() => format('code')}
              >
                <CodeXml size={17} />
              </IconButton>
            </>
          )}
          <div className="grow" />
          {appearance.ctrlEnterSends && draft.length <= 7400 && (
            <small className="composeShortcut">{sendKeys}</small>
          )}
          {draft.length > 7400 ? <small className="charCount">{draft.length}/8000</small> : null}
          <button
            aria-label={note ? '保存笔记' : '发送消息'}
            aria-busy={submitting}
            aria-keyshortcuts={appearance.ctrlEnterSends ? 'Control+Enter' : 'Enter'}
            data-tip={sendHint}
            disabled={disabled}
            className="send"
            onClick={submit}
          >
            <PendingMark active={submitting} size={18}>
              {note ? <Check size={16} /> : <ArrowUp size={16} />}
            </PendingMark>
            <span>{sendLabel}</span>
          </button>
        </div>
        {picker && (
          <div
            className="pop targets"
            role="group"
            aria-label={
              picker === 'mentions'
                ? '提醒会话'
                : choosingQuestion
                  ? '选择提问对象'
                  : picker === 'agents'
                    ? '选择收件范围'
                    : '插入文件路径'
            }
            onKeyDown={navigate}
          >
            <div className="pickerSearch row">
              <Search size={15} />
              <input
                autoFocus
                value={query}
                onChange={(e) => search(e.target.value)}
                placeholder={
                  picker !== 'files'
                    ? '查找参与会话、成员或职责'
                    : knowledge.configured
                      ? '搜索空间与项目资料'
                      : '查找关联文件'
                }
              />
            </div>
            {picker === 'mentions' ? (
              <>
                <div className="tinyTitle">@ 用于同步信息，定向提问用于收取答复</div>
                {choices.map((a) => {
                  const selected = mentions.some((m) => m.id === a.id)
                  return (
                    <button
                      key={a.id}
                      title={address(a)}
                      aria-pressed={selected}
                      disabled={busy || (!selected && (a.paused || mentions.length >= 8))}
                      onClick={() => mention(a)}
                    >
                      <Avatar a={a} size={25} />
                      <span className="ell grow">{address(a)}</span>
                      <small>{mentionHint(a)}</small>
                      {selected ? '✓' : '＋'}
                    </button>
                  )
                })}
                {!choices.length && <p className="hint">没有匹配的会话</p>}
                <button onClick={dismiss}>完成选择 · {mentions.length}/8</button>
              </>
            ) : picker === 'agents' || choosingQuestion ? (
              <>
                <div className="tinyTitle" role="status">
                  {choosingQuestion
                    ? '选择后移入定向草稿，确认后再发送。已有草稿时会保留两份。'
                    : !query.trim()
                      ? teammates.length
                        ? '定向提问只发给选中的成员或会话'
                        : '收件范围'
                      : choices.length > 1
                        ? choices.some(human)
                          ? `匹配 ${choices.length} 个收件人，请核对成员编号和职责`
                          : `匹配 ${choices.length} 个会话，请核对职责后选择`
                        : '收件范围'}
                </div>
                {!directOnly && !choosingQuestion && !query.trim() && (
                  <button aria-current={shared} onClick={() => pick('*')}>
                    {restricted || localOnly ? <LockKeyhole size={16} /> : <Hash size={16} />}
                    <span className="grow">
                      {localOnly ? '只保存在这台电脑上' : restricted ? '仅限本空间' : '整个空间'}
                    </span>
                    {hasDraft('*') && <small className="scopeDraft">草稿</small>}
                    {shared && <Check size={14} />}
                  </button>
                )}
                {choices.map((a, i) => (
                  <React.Fragment key={a.id}>
                    {teammates.length > 0 && (!i || human(a) !== human(choices[i - 1])) && (
                      <div className="tinyTitle">{human(a) ? '项目成员 · 本人收件' : '编程会话'}</div>
                    )}
                    <button
                      title={address(a)}
                      onClick={() => (choosingQuestion ? askInstead(recipientSnapshot(a)) : pick(a.id))}
                      disabled={choosingQuestion && (!offerQuestion || a.paused || busy || loading)}
                      data-recipient={a.id}
                      aria-current={a.id === recipient}
                    >
                      <Avatar a={a} size={25} />
                      <span className="stack ell grow">
                        <span className="ell">{a.name}</span>
                        <small className="ell">
                          {human(a)
                            ? '成员编号尾号 ' + suffix(a)
                            : [a.owner, hostLabel(a, allPlugins)].filter(Boolean).join(' · ')}
                          {!human(a) && sameName(a) && ' · 身份 ' + suffix(a)}
                        </small>
                        {!human(a) && a.role && (
                          <small className="ell" title={a.role}>
                            {a.role}
                          </small>
                        )}
                      </span>
                      <span className="recipientFlags">
                        <small>{status(a)}</small>
                        {hasDraft(a.id) && <small className="scopeDraft">草稿</small>}
                      </span>
                      {a.id === recipient && <Check size={14} />}
                    </button>
                  </React.Fragment>
                ))}
                {query.trim() && !choices.length && <p className="hint">未找到匹配的收件人</p>}
                {!contacts.length && (
                  <>
                    <p className="hint">此空间暂无可收信的 Agent。</p>
                    <button
                      onClick={() => {
                        toggle(null)
                        open('addAgent', { spaceId: space.id })
                      }}
                    >
                      <Plus size={15} />
                      接入 Agent
                    </button>
                  </>
                )}
              </>
            ) : (
              <>
                {!query.trim() && (knowledge.head || citation) && (
                  <>
                    <div className="tinyTitle">资料版本 · 仅在正文中附上完整提交号</div>
                    {knowledge.head && citation?.comparison !== 'same' && (
                      <button
                        disabled={citeVersion(draft, knowledge.head).length > 8000}
                        onClick={() => updateCitation(knowledge.head)}
                      >
                        <Paperclip size={15} />
                        <span className="ell">
                          {citation ? '改用本机版本' : '引用本机版本'} {knowledge.head.slice(0, 8)}
                          {knowledge.error ? ' · 上次同步失败' : ''}
                        </span>
                      </button>
                    )}
                    {citation && <button onClick={() => updateCitation(null)}>移除版本引用</button>}
                  </>
                )}
                {paths.length > 0 && <div className="tinyTitle">空间关联 · 插入路径</div>}
                {paths.map((path) => (
                  <button
                    key={path}
                    onClick={() => {
                      insert(String.fromCharCode(96) + path + String.fromCharCode(96) + ' ')
                    }}
                  >
                    <FileIcon path={path} />
                    <span className="ell">{path}</span>
                  </button>
                ))}
                {searchTerm ? (
                  searchTerm.length > 256 ? (
                    <p className="hint">关键词最多 256 字</p>
                  ) : projectFiles.loading ? (
                    <p className="hint" role="status">
                      正在查找项目资料…
                    </p>
                  ) : projectFiles.error ? (
                    <p className="hint" role="alert">
                      {projectFiles.error}
                    </p>
                  ) : others.length ? (
                    <>
                      <div className="tinyTitle">项目知识 · 只插入路径，不发送正文</div>
                      {others.slice(0, 12).map(({ path }) => (
                        <button
                          key={path}
                          title={path}
                          onClick={() =>
                            insert(String.fromCharCode(96) + path + String.fromCharCode(96) + ' ')
                          }
                        >
                          <FileIcon path={path} />
                          <span className="ell">{path}</span>
                        </button>
                      ))}
                      {others.length > 12 && <p className="hint">已显示前 12 项，可继续输入缩小范围。</p>}
                    </>
                  ) : (
                    !paths.length && <p className="hint">未找到匹配的文件</p>
                  )
                ) : (
                  !paths.length && (
                    <p className="hint">
                      {query.trim()
                        ? '未找到匹配的文件'
                        : knowledge.configured
                          ? '输入关键词可查找整个项目中的资料。'
                          : '此空间暂未关联文件。'}
                    </p>
                  )
                )}
                <button
                  onClick={() => {
                    toggle(null)
                    open(knowledge.configured ? 'refs' : 'configure')
                  }}
                >
                  <Link2 size={15} />
                  {knowledge.configured ? '管理关联资料' : '连接项目 Git'}
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export function DecisionDialog() {
  const { messages, openById, modal, run, toast, close } = useApp()
  const [body, set] = useState('')
  const m = openById.get(modal.id) || messages.find((m) => m.id === modal.id) || modal.original
  const approved = modal.approved
  return (
    <Modal
      icon={approved ? CircleCheck : CircleX}
      title={approved ? '通过这项决策？' : '驳回这项决策？'}
      onSubmit={() =>
        run('decide', { id: modal.id, approved, body: body.trim() }, () => {
          close()
          toast('决策已记录')
        })
      }
    >
      <div className="modalBody">
        {m && <Text body={m.body} decision />}
        <label className="field">
          反馈（可选）
          <textarea
            value={body}
            rows={3}
            placeholder="补充原因或下一步建议"
            onChange={(e) => set(e.target.value)}
          />
        </label>
        <p className="hint">决策只记录本次意见，不会改变 Agent 的本地执行权限。</p>
      </div>
      <Footer
        label={approved ? '确认通过' : '确认驳回'}
        danger={!approved}
        disabled={!m || m.status !== 'pending'}
      />
    </Modal>
  )
}
