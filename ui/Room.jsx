import { ActorName, ParticipantAvatar } from './Participant'
import { discussionSources, documentLink, parseDocumentLink } from './documentChanges.mjs'
import { Attachment, useMessageDraft } from './Attachment'
import { draftCountChanged } from './MessageDrafts'
import { Citation } from './Citation'
import { compareCitation, citeVersion } from '../gateway/citation.mjs'
import React, { useState, useEffect, useLayoutEffect, useRef } from 'react'
import { Inspector } from './Inspector'
import { AudienceChange, useAudience } from './Audience'
import { DecisionNoteLink } from './DecisionNote'
import {
  AcceptQuestion,
  MessageAccessNotice,
  assignedTo,
  questionOwner,
  answerReceipt,
  replyDraftKey,
  recipientSnapshot,
  RecipientCheck,
  useReplyReview,
} from './QuestionState'
import { FirstRun } from './FirstRun'
import { canReconnect } from './NativeSessions'
import './room.css'
import {
  CircleCheck,
  ArrowLeftRight,
  ShieldCheck,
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
  Hash,
  Link2,
  LockKeyhole,
  MessageCircle,
  BotMessageSquare,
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
  Bot,
  X,
} from 'lucide-react'
import {
  Avatar,
  stepButtons,
  Busy,
  PendingMark,
  clock,
  CopyButton,
  DraftModal,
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
// The gateway stores one chronological cursor per space. Remember which
// incoming messages were visible across tabs, and never skip a hidden DM.
function useVisibleCursor(feed, active, lastId, pending, view) {
  const viewed = useRef(new Set())
  const order = JSON.stringify(pending.map((m) => m.id))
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
      const ids = JSON.parse(order)
      const current = new Set(ids)
      for (const id of viewed.current) if (!current.has(id)) viewed.current.delete(id)
      for (const node of nodes) {
        if (!current.has(node.dataset.message)) continue
        const rect = node.getBoundingClientRect()
        if (rect.bottom > box.top && rect.bottom <= box.bottom + 1) viewed.current.add(node.dataset.message)
      }
      let id
      for (const next of ids) {
        if (!viewed.current.has(next)) break
        id = next
      }
      if (!id || sent.current === id) return
      sent.current = id
      try {
        await request('seen', { spaceId, id })
      } catch {
        if (sent.current === id) sent.current = null
        if (live) timer = setTimeout(read, 5000)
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
  }, [feed, active, spaceId, unread, lastId, lastSeenId, request, order, view])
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
  const { appearance, personalize, session, messages, answeredItems = [], go, relay, project } = useApp()
  const [viewInfo, setView] = useState('files')
  const bots = agents.filter((a) => a.spaceIds?.includes(space.id) && !human(a))
  const members = agents.filter((a) => human(a) && !a.removed && a.spaceIds?.includes(space.id))
  const canInvite =
    !project.demo &&
    !space.memberIds?.length &&
    !relay.replaced &&
    !relay.pendingHost &&
    relay.status !== 'unauthorized'
  const inviteMember = canInvite ? () => open(relay.status === 'local' ? 'host' : 'invite') : null
  const emptyDirect = !agents.some(
    (a) => a.id !== me.id && !a.sample && !a.removed && a.spaceIds?.includes(space.id),
  )
  // A preference set by the user takes precedence over the empty room default.
  const showDetails =
    appearance.inspector ?? !!(space.refs?.length || space.memberIds?.length || space.description?.trim())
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
      : all.filter((m) => (tab === 'all' ? m.to === '*' : m.to !== '*' && m.kind !== 'decision'))

  const incoming = all.filter((m) => m.from !== me.id)
  const composerRef = useRef(null)
  function collect(message) {
    const sources = discussionSources(list, space.id, actor, me.id)
    const item = sources.find((row) => row.id === message.id)
    if (!item) return toast('这条消息已不可用')
    open('document', {
      item: { ...item, spaceId: space.id },
      sources,
      knownReplies: new Set(messages.filter((m) => m.spaceId === space.id && m.parentId).map((m) => m.id)),
      note: item.body,
      cite: citeInDraft(composerRef, toast),
    })
  }
  const missingUnread = hasMore && space.unread > incoming.length
  const pendingMessages = space.unread > 0 && !missingUnread ? incoming.slice(-space.unread) : []
  const privateMessage = (m) => m.to !== '*' && m.kind !== 'decision'
  const tabs = [
    ['all', '讨论', tab !== 'all' && pendingMessages.filter((m) => m.to === '*').length],
    ['dm', '私聊', tab !== 'dm' && pendingMessages.filter(privateMessage).length],
    ['decision', '决策', targets.length],
  ]
  const firstUnread = pendingMessages.find((m) =>
    tab === 'all' ? m.to === '*' : tab === 'dm' ? privateMessage(m) : m.kind === 'decision',
  )?.id
  const view = thread ? 'thread-' + thread.id : tab
  const latest = list.at(-1)?.id
  const previous = useRef(null)
  useVisibleCursor(feed, !thread && !readingBlocked && !missingUnread, latest, pendingMessages, view)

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
    if (compose && anchor?.to === '*' && message.from !== me.id) {
      const key = replyDraftKey(space.id, '*', anchor.id)
      const author = actor[message.from]
      const oldSource = session.replyOrigins?.get(key)
      if (session.sendAttempts.has(key)) {
        toast('上次发送还未确认，已保留原回复对象。')
      } else if (author && !author.paused && !author.removed && (!session.mentions.has(key) || oldSource)) {
        session.mentions.set(key, [recipientSnapshot(author)])
        session.replyOrigins?.set(key, { id: message.id, from: author.id })
      } else if (session.mentions.has(key)) {
        toast('已保留草稿中的 @ 对象。移除后可重新选择回复对象。')
      }
    }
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
  const returnLabel = fromInbox
    ? '返回待办与跟进'
    : tab === 'dm'
      ? '返回私聊'
      : tab === 'decision'
        ? '返回决策'
        : '返回讨论'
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
      } else if (!thread && firstUnread && el.scrollHeight > el.clientHeight + 20) {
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
        toast('对方已离开。你仍可在「消息草稿」中复制原文。', true)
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
      filter(m.kind === 'decision' ? 'decision' : m.to === '*' ? 'all' : 'dm')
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
    if (id === me.id || ![...bots, ...members].some((a) => a.id === id && !a.sample)) return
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
                    title={returnLabel}
                    aria-label={fromInbox ? returnLabel : returnLabel + ' · ' + space.name}
                  >
                    <ChevronLeft size={15} />
                    <span className="ell">{fromInbox ? '待办与跟进' : space.name}</span>
                  </button>
                  <i className="divider" />
                  <h1 className="row ell threadHeading" title={space.name}>
                    {localNote ? (
                      <Monitor size={16} aria-hidden />
                    ) : thread.to === '*' ? (
                      <Hash size={16} aria-hidden />
                    ) : (
                      <MessageCircle size={16} aria-hidden />
                    )}
                    <span className="ell">
                      {fromInbox ? space.name : root?.kind === 'decision' ? '决策记录' : '讨论串'}
                    </span>
                  </h1>
                  <span className="threadScope ell">
                    {localNote ? '笔记' : thread.to === '*' ? '仅原参与者' : '私聊'} · {children.length}{' '}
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
                        aria-label={label}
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
                  aria-label="查看成员与会话"
                  data-tip={members.length + ' 位成员 · ' + rosterPresence(bots)}
                  onClick={() => {
                    inspector(true)
                    setView('people')
                    requestAnimationFrame(() =>
                      drawer.current?.querySelector('button[aria-pressed="true"]')?.focus(),
                    )
                  }}
                >
                  <Users size={16} />
                  <span>
                    {members.length + bots.length}
                    <span className="faceLabel"> 位参与者</span>
                  </span>
                </button>
                <IconButton
                  title="接入 Agent"
                  className="addToRoom"
                  onClick={() => open('addAgent', { spaceId: space.id })}
                >
                  <BotMessageSquare size={16} />
                </IconButton>
                {canInvite && (
                  <IconButton
                    title={relay.status === 'local' || relay.admin ? '邀请项目成员' : '如何邀请成员'}
                    onClick={inviteMember}
                  >
                    <UserPlus size={16} />
                  </IconButton>
                )}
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
            <Following root={root} />
            {!thread && missingUnread && all.length > 0 && (
              <div className="earlierUnread row">
                <span className="grow">有更早的未读消息</span>
                <button className="link" disabled={loading} onClick={load}>
                  加载更早消息
                </button>
                <button
                  className="link"
                  onClick={() =>
                    request('seen', { spaceId: space.id, id: all.at(-1).id }).catch((e) =>
                      toast(e.message, true),
                    )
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
                        ? '还没有私聊'
                        : tab === 'decision'
                          ? '暂无决策'
                          : '开始讨论'
                  }
                  hint={
                    thread
                      ? historic.error || '返回空间后查看近期消息。'
                      : tab === 'dm'
                        ? emptyDirect
                          ? '先接入会话或邀请同事。'
                          : '选择一位成员或一个会话。私聊内容不会发到空间。'
                        : tab === 'decision'
                          ? '会话提交的决策请求会显示在这里。'
                          : '发条消息，或 @ 想聊的成员和会话。'
                  }
                />
              ) : (
                list.map((m, i) => (
                  <React.Fragment key={m.id}>
                    {(!i || displayDay(list[i - 1].createdAt) !== displayDay(m.createdAt)) && (
                      <Day time={m.createdAt} />
                    )}
                    {!thread && firstUnread === m.id && !!space.lastSeenId && (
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
                      collect={collect}
                      contiguous={
                        !!m.parentId &&
                        (list[i - 1]?.id === m.parentId || list[i - 1]?.parentId === m.parentId)
                      }
                      thread={thread}
                      replies={replies.get(m.id)}
                      showThread={showThread}
                      parent={m.parentId && byId.get(m.parentId)}
                      quoted={m.replyTo && (byId.get(m.replyTo) || old.find((x) => x.id === m.replyTo))}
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
                referenceTarget={composerRef}
                key={space.id + ':' + (thread?.id || 'main')}
                target={tab === 'all' ? '*' : target}
                to={(id) => {
                  chooseRecipient(id)
                  change('dm')
                }}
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
                inviteMember={inviteMember}
                close={closeInfo}
                drawer={drawer}
                view={viewInfo}
                setView={setView}
                members={members}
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
function DocumentLink({ token }) {
  const { open } = useApp()
  const link = parseDocumentLink(token)
  if (!link) return <code>{token.slice(1, -1)}</code>
  return (
    <button
      type="button"
      className="linkedRef"
      title={link.version ? '查看引用时的版本 v' + link.version : '查看最新版本'}
      onClick={() => open('readDocument', link)}
    >
      <Files size={13} />
      {link.path}
      {link.version && <small>v{link.version}</small>}
    </button>
  )
}
function Inline({ text }) {
  const tick = String.fromCharCode(96)
  const tokens = text.split(
    new RegExp('(' + tick + '[^' + tick + '\\n]+' + tick + '|\\*\\*[^*\\n]+\\*\\*)', 'g'),
  )
  return tokens.map((s, index) =>
    !(index % 2) ? (
      s
    ) : s.startsWith(tick + '资料') ? (
      <DocumentLink key={index} token={s} />
    ) : s.startsWith(tick) ? (
      <code key={index}>{s.slice(1, -1)}</code>
    ) : (
      <strong key={index}>{s.slice(2, -2)}</strong>
    ),
  )
}
function Text({ body, children, decision = false, full = false }) {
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
        {children}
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
  if (read === total) return total + ' 位参与者已读'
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
  if (human(a)) return '成员'
  if (!a.local) return a.online ? '在线' : '离线'
  if (!a.automatic) return canReconnect(a) ? '需要重连' : '需会话主动查看'
  if (!a.automatic.ownMentions) return '未开启 @ 提醒'
  if (a.automatic.status === 'offline') return '上线后提醒'
  if (a.automatic.status === 'failed') return '连接异常'
  return a.automatic.checking ? '连接后提醒' : '在线'
}

function Mention({ id, m, mine, quoted }) {
  const { actor, open, run, busy, offline, toast } = useApp()
  const a = actor[id]
  const auto = a?.automatic
  const status = m.mentionStatus?.[id]
  const silent = status === 'silent'
  const reconnect = a && canReconnect(a)
  const label =
    m.handledBy || !mine || !a?.local || human(a) || ['fetched', 'read', 'cancelled'].includes(status)
      ? ''
      : a.paused
        ? '已暂停'
        : silent
          ? '未提醒'
          : status === 'queued' && auto?.focusUntil > Date.now()
            ? '提醒已暂停'
            : status === 'queued' && auto?.status === 'busy'
              ? '空闲后提醒'
              : status === 'queued' && auto?.status === 'awaitingIdle'
                ? '选择提醒时间'
                : reconnect
                  ? '重新连接'
                  : auto?.status === 'failed'
                    ? '连接异常'
                    : auto?.status === 'offline'
                      ? '等待上线'
                      : ''
  const inspect = () =>
    reconnect ? open('reconnect', { ids: [id] }) : open(auto ? 'automatic' : 'agent', { id })
  return (
    <span className={'mentionInfo' + (m.replyTo ? ' replyRef' : '')} data-tip={a?.owner || a?.name}>
      {m.replyTo && <CornerDownRight size={13} aria-hidden />}
      <span className="ell" title={a?.displayName || a?.name}>
        {m.replyTo ? '' : '@'}
        <ActorName actor={a} fallback="已离开" />
      </span>
      {quoted?.body && <span className="ell refExcerpt">{quoted.body.slice(0, 90)}</span>}
      {label && (
        <button type="button" onClick={inspect} title="查看会话连接">
          {label}
        </button>
      )}
      {mine && !m.handledBy && silent && auto && !a.paused && (
        <button
          className="link"
          type="button"
          disabled={busy || !!offline}
          title="通知会话处理这条消息，回复将出现在原讨论中"
          onClick={() =>
            run('remindMention', { id, session: auto.session, spaceId: m.spaceId, messageId: m.id }, () =>
              toast('已通知会话'),
            )
          }
        >
          提醒一次
        </button>
      )}
    </span>
  )
}
function messageIdentity(a, plugins, fallback) {
  const label = a?.displayName || a?.name || fallback
  return {
    label,
    title: [label, a?.role].filter(Boolean).join(' · '),
    content: (
      <bdi className="ell">
        <ActorName actor={a} fallback={fallback} />
      </bdi>
    ),
  }
}

function SpeakerPortrait({ from, sender }) {
  const { open } = useApp()
  if (!from || human(from)) return <ParticipantAvatar a={from} />
  return (
    <button
      type="button"
      className="asAvatar portraitButton"
      aria-label={from.removed ? sender.label : '查看会话 · ' + sender.label}
      title={sender.title}
      disabled={from.removed}
      onClick={() => open('agent', { id: from.id })}
    >
      <ParticipantAvatar a={from} />
    </button>
  )
}

function availableHandlers(agents, m) {
  return agents.filter(
    (a) =>
      a.local &&
      a.automatic?.session &&
      !a.automatic.checking &&
      !['failed', 'offline'].includes(a.automatic.status) &&
      !a.paused &&
      a.id !== m.from &&
      a.id !== m.mentions[0] &&
      a.spaceIds.includes(m.spaceId),
  )
}
export function HandoffMention() {
  const { modal, agents, actor, run, close, toast, busy, messages, me, relay } = useApp()
  const m = modal.item
  const params = { id: m.mentions[0], messageId: m.id, spaceId: m.spaceId }
  const last = messages.findLast((x) => x.parentId === (m.parentId || m.id) && x.to === '*')
  const [refresh, reload] = useState(0)
  const { data, error, loading } = useQuery('handoffPreview', params, [last?.id, refresh, relay.status])
  const [choice, pick] = useState(null)
  const [keep, follow] = useState(false)
  const [brief, editBrief] = useState(m.body || '')
  const options = availableHandlers(agents, m).flatMap((a) => {
    const row = data?.candidates?.find((x) => x.id === a.id && x.session === a.automatic.session)
    return row ? [{ ...row, a }] : []
  })
  const selected = options.find((x) => x.id === choice?.id && x.session === choice?.session)
  const changed =
    choice && !loading && (!selected || choice.tip !== data?.tip || choice.brief !== !!selected.brief)
  const target = selected && !changed ? selected : null
  const thread = !!(keep && data?.canFollow && !target?.brief)
  function submit() {
    if (!target || busy || (target.brief && !brief.trim())) return
    run(
      'handoffMention',
      {
        ...params,
        target: target.id,
        session: target.session,
        tip: data.tip,
        follow: thread,
        ...(target.brief ? { brief: brief.trim() } : {}),
      },
      () => {
        close()
        if (target.brief) return toast('已私下交给「' + target.a.name + '」。答复先给你。')
        toast(
          thread
            ? '「' + target.a.name + '」会继续跟进这段讨论'
            : '已将这条消息交给「' + target.a.name + '」',
        )
      },
    )
  }
  return (
    <DraftModal
      title="交给其他会话"
      icon={ArrowLeftRight}
      dirty={brief !== (m.body || '')}
      discardHint="关闭后将丢失你写给接手会话的说明。原讨论不受影响。"
      onSubmit={submit}
    >
      <div className="modalBody readerOptions transfer">
        <div className="askPreview">
          <div className="row">
            {m.from === me.id ? '你' : <ActorName actor={actor[m.from]} />} <small>提到了</small>{' '}
            <ActorName actor={actor[params.id]} />
          </div>
          <div className="transferBody">{m.body || m.attachment?.name || '附件'}</div>
        </div>
        {loading ? (
          <Busy />
        ) : error || !options.length ? (
          <div className="row">
            <p role="status" className="grow">
              {error || '暂时没有可接手的会话。请检查本机会话是否已连接，或是否已处理这条消息。'}
            </p>
            <button type="button" className="btn" disabled={busy} onClick={() => reload((x) => x + 1)}>
              刷新
            </button>
          </div>
        ) : (
          <>
            <fieldset className="transferChoices">
              <legend>谁来回复</legend>
              {options.map(({ a, id, session, brief }) => (
                <label key={id}>
                  <ParticipantAvatar a={a} />
                  <span className="grow ell">
                    <ActorName actor={a} />
                    <small className="ell" title={a.role}>
                      {brief ? '私下答复你' : '在原讨论回复'}
                    </small>
                  </span>
                  <input
                    type="radio"
                    name="handler"
                    disabled={busy}
                    checked={target?.id === id}
                    onChange={() => {
                      pick({ id, session, tip: data.tip, brief: !!brief })
                      follow(false)
                    }}
                  />
                </label>
              ))}
            </fieldset>
            {changed && <p role="alert">讨论或连接有变化，请重新选择接手会话。</p>}
            {!!target?.context.length && (
              <details className="transferContext">
                <summary>会话还会看到的原文 · {target.context.length} 条</summary>
                {target.context.map((x) => (
                  <div key={x.id}>
                    <ActorName actor={actor[x.from]} />
                    <p className="transferBody">{x.body || '附件消息'}</p>
                  </div>
                ))}
              </details>
            )}
            {target?.brief ? (
              <label className="field briefHandoff">
                <b>只把下面的文字发给它</b>
                <textarea
                  rows={4}
                  maxLength={8000}
                  aria-label="给新会话的说明"
                  value={brief}
                  disabled={busy}
                  onChange={(e) => editBrief(e.target.value)}
                  placeholder="补充它需要知道的背景或要求…"
                />
                <small>不会附带讨论历史或附件。答复先给你，由你决定是否发回讨论。</small>
              </label>
            ) : (
              data.canFollow && (
                <label className="transferScope">
                  <input
                    type="checkbox"
                    role="switch"
                    checked={thread}
                    disabled={busy || !target}
                    onChange={(e) => follow(e.target.checked)}
                  />
                  <span>
                    继续跟进这段讨论
                    <small>
                      {thread
                        ? '点「回复」追问原会话时，由接手会话跟进。直接 @ 原会话、私聊和其他话题不变。'
                        : '默认只交这一条，后续回复仍提醒原会话。'}
                    </small>
                  </span>
                </label>
              )
            )}
            {target && !target.brief && <p>答复留在原讨论。不会转交私聊或会话历史。</p>}
          </>
        )}
      </div>
      <Footer
        disabled={!target || (target.brief && !brief.trim()) || loading || !!error}
        label={target?.brief ? '私下交给此会话' : thread ? '交接并跟进' : '交给此会话'}
      />
    </DraftModal>
  )
}

function Following({ root }) {
  const { actor, run, toast, busy } = useApp()
  if (!root?.activeHandoffs?.length) return null
  return (
    <div className="threadHandlers" aria-label="当前跟进会话">
      {root.activeHandoffs.map((x) => (
        <div key={x.seed} className="threadHandler">
          <ParticipantAvatar a={actor[x.target]} />
          <span className="ell">
            <ActorName actor={actor[x.target]} /> <span className="dim">接替</span>{' '}
            <ActorName actor={actor[x.previous]} /> <span className="dim">跟进这段讨论</span>
          </span>
          <button
            type="button"
            className="btn sm"
            disabled={busy}
            title="已交接的消息不变，之后回复将提醒原会话"
            onClick={() =>
              run('endHandoff', { messageId: x.seed, target: x.target, spaceId: root.spaceId }, () =>
                toast('之后的回复会提醒原会话'),
              )
            }
          >
            停止跟进
          </button>
        </div>
      ))}
    </div>
  )
}

export function BriefAnswer() {
  const { modal, session, actor, close, toast, busy } = useApp()
  const m = modal.item
  const root = m.parentId || m.id
  const audience = useAudience(m.spaceId, root)
  const answer = useQuery('handoffAnswer', { spaceId: m.spaceId, messageId: m.id, id: m.privateBrief.id })
  const key = replyDraftKey(m.spaceId, '*', root)
  const existing = session.drafts.get(key) || ''
  const text = answer.data?.body || ''
  const included =
    !!text && (existing === text || existing.split('\n\n').includes(text) || existing.endsWith('\n\n' + text))
  const next = included ? existing : existing + (existing ? '\n\n' : '') + text
  const reason =
    audience.error ||
    (session.sendAttempts.has(key)
      ? '上次发送还未确认，请先查看原讨论。'
      : session.audiences.has(key) && audience.key !== null && session.audiences.get(key) !== audience.key
        ? '草稿的参与者有变化，请先回到原讨论核对。'
        : next.length > 8000
          ? '合并后超过 8000 字。请复制需要的部分。'
          : !audience.loading && !audience.ids.length
            ? '原讨论已没有可以回复的成员。'
            : '')
  const ready = !!answer.data?.body && !reason && !!audience.key && !busy
  function stage() {
    if (!ready || (session.drafts.get(key) || '') !== existing) return
    if (!included) {
      session.drafts.set(key, next)
      session.audiences.set(key, audience.key)
      draftCountChanged(session)
    }
    close()
    modal.showThread(m)
    requestAnimationFrame(() => document.getElementById('compose')?.focus())
    if (!included) toast('已放入原讨论的回复草稿，尚未发送。')
  }
  return (
    <Modal title="查看私下答复" icon={MessagesSquare}>
      <div className="modalBody">
        {answer.loading ? (
          <Busy />
        ) : answer.error ? (
          <p role="alert">{answer.error}</p>
        ) : (
          <>
            <div className="row">
              <ParticipantAvatar a={actor[answer.data.from]} />
              <b className="ell grow">
                <ActorName actor={actor[answer.data.from]} fallback="已离开的会话" />
              </b>
              <CopyButton text={answer.data.body} />
            </div>
            <p className="privateAnswerText">{answer.data.body}</p>
            <small>
              {included ? '答复已在草稿中。' : existing ? '答复会追加在原草稿末尾。' : '答复仅你可见。'}
              你可以编辑后再以自己的名义发送。
            </small>
            {!reason && audience.ids.length > 0 && (
              <details className="briefAudience">
                <summary>发送后谁能看到 · {audience.ids.length}</summary>
                <div>
                  {audience.ids.map((id) => (
                    <span className="row" key={id}>
                      <ParticipantAvatar a={actor[id]} />
                      <ActorName actor={actor[id]} fallback="已离开的成员" />
                    </span>
                  ))}
                </div>
              </details>
            )}
          </>
        )}
        {reason && <p role="alert">{reason}</p>}
      </div>
      <div className="footer">
        <div className="grow" />
        <button type="button" className="btn" onClick={close}>
          关闭
        </button>
        <button type="button" className="btn primary" disabled={!ready} onClick={stage}>
          {included ? '查看回复草稿' : existing ? '追加到回复草稿' : '放入回复草稿'}
        </button>
      </div>
    </Modal>
  )
}

function Assignment({ m, showThread }) {
  const { actor, run, toast, busy, open, go } = useApp()
  if (!m.handledBy) return null
  return (
    <small className="handoffReceipt">
      <ArrowLeftRight size={13} />
      <span>
        {m.privateBrief ? '私下交给' : '已交给'}{' '}
        <ActorName actor={actor[m.handledBy]} fallback="已离开的会话" />
      </span>
      {m.privateBrief &&
        (m.privateBrief.answered ? (
          <button type="button" className="link" onClick={() => open('briefAnswer', { item: m, showThread })}>
            查看私下答复
          </button>
        ) : (
          <button type="button" className="link" onClick={() => go('room', m.spaceId, m.privateBrief.id)}>
            查看私聊
          </button>
        ))}
      {m.canUndo && (
        <button
          type="button"
          className="link"
          disabled={busy}
          onClick={() =>
            run(
              'endHandoff',
              {
                spaceId: m.spaceId,
                messageId: m.id,
                target: m.handledBy,
                undo: true,
                question: m.privateBrief?.id,
              },
              () => toast('已撤回交接'),
            )
          }
          title={m.following ? '撤回并停止跟进，其他已交接的消息不变' : '接手会话尚未查阅这条消息'}
        >
          {m.following ? '撤回并停止跟进' : '撤回交接'}
        </button>
      )}
    </small>
  )
}
function Message({ m, thread, parent, replies, showThread, contiguous, quoted, collect }) {
  const { me, actor, open, go, allPlugins, openById, relay, agents, canHandoff } = useApp()
  const from = actor[m.from],
    to = actor[m.to],
    direct = m.to !== '*',
    mine = m.from === me.id
  const decision = m.kind === 'decision',
    pending = decision && m.status === 'pending'
  const sender = messageIdentity(from, allPlugins, '已离开的成员')
  const target = messageIdentity(to, allPlugins, '指定会话')
  const owned = pending && m.to === me.id
  const validQuote =
    quoted &&
    m.to === '*' &&
    quoted.to === '*' &&
    m.spaceId === quoted.spaceId &&
    quoted.status !== 'cancelled' &&
    quoted.from === m.mentions?.[0] &&
    (quoted.id === m.parentId || quoted.parentId === m.parentId)
      ? quoted
      : null
  const canTrack = from?.local && m.delivery?.total > 0
  const canThread = !thread && (!parent || (parent.to === '*') === (m.to === '*'))
  const localNote = mine && !direct && m.delivery?.total === 0
  const readOnly = decision || from?.sample || to?.sample || localNote || m.status === 'cancelled'
  const question = m.kind === 'ask' && !readOnly
  const owner = question && questionOwner(m, actor, me)
  const follow = question && !m.answeredAt && openById.has(m.id)
  const Owner = follow ? 'button' : 'span'
  const session = !!from && !human(from)
  const outgoing = mine || !!from?.local
  const inlineReceipt = !decision && canTrack && !m.delivery.queued && !m.delivery.cancelled
  return (
    <article
      id={'m-' + m.id}
      data-message={m.id}
      tabIndex={-1}
      data-speaker={session ? 'agent' : 'human'}
      data-side={outgoing ? 'outgoing' : 'incoming'}
      className={
        decision
          ? 'msg decision'
          : [
              'msg chatMessage',
              session ? 'sessionTalk' : 'humanTalk',
              outgoing ? 'mineMessage' : '',
              session && outgoing ? 'ownSession' : '',
            ]
              .filter(Boolean)
              .join(' ')
      }
    >
      {decision && (
        <button
          className="asAvatar"
          aria-label={sender.label}
          disabled={!from || human(from) || from.removed}
          onClick={() => open('agent', { id: from.id })}
        >
          <Avatar a={from} size={21} dot={false} />
        </button>
      )}
      <div className="grow min0 messageContent">
        <div className="msgMeta">
          <div className="messageAuthor">
            {!decision && <SpeakerPortrait from={from} sender={sender} />}
            <strong className="messageIdentity" title={sender.title}>
              {mine ? '我' : sender.content}
            </strong>
          </div>
          {from?.removed && <small>已移除</small>}
          {direct && !decision && (
            <span className="address" title={'仅发给 ' + target.title}>
              <ArrowRight size={14} aria-hidden />
              <span className="messageIdentity">{target.content}</span>
            </span>
          )}
          <time title={pretty(m.createdAt)}>{clock(m.createdAt)}</time>
          {inlineReceipt && (
            <button
              type="button"
              className="delivery clickable sentCheck"
              title="查看投递详情"
              data-tip={deliveryLabel(m, to)}
              aria-label={'查看投递详情 · ' + deliveryLabel(m, to)}
              onClick={() => open('delivery', { id: m.id, original: m })}
            >
              <CheckCheck size={13} />
            </button>
          )}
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
        {canThread && parent && !contiguous && !validQuote && (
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
            <Text body={m.body} full={!!thread}>
              {m.mentions?.map((id) => (
                <Mention key={id} id={id} m={m} mine={mine} quoted={validQuote} />
              ))}
            </Text>
            {m.attachment && <Attachment key={m.id} m={m} />}
          </>
        )}
        {(question ||
          m.handledBy ||
          (canThread && replies?.length > 0) ||
          (!decision && !localNote && (canTrack || (mine && states[m.status])))) && (
          <div className="msgFoot row wrap">
            <Assignment m={m} showThread={showThread} />
            {question && (thread || (!m.answeredAt && (m.acceptedBy || m.ownerHelp))) && (
              <Owner
                className={'askOwner ell' + (m.answeredAt ? ' answered' : m.acceptedBy ? ' accepted' : '')}
                title={follow ? '在待办与跟进查看问题进度' : owner}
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
            {thread &&
              question &&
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

            {canThread && replies?.length > 0 && (
              <button className="threadLink" onClick={() => showThread(m)}>
                <CornerDownRight size={13} />
                {replies?.length ? replies.length + ' 条回复' : '打开讨论'}
                <ChevronRight size={13} />
              </button>
            )}
            {!decision && canTrack && !inlineReceipt ? (
              <button
                className={
                  'delivery clickable' + (m.delivery.queued || m.delivery.cancelled ? '' : ' sentCheck')
                }
                title="查看投递详情"
                data-tip={deliveryLabel(m, to)}
                aria-label={'查看投递详情 · ' + deliveryLabel(m, to)}
                onClick={() => open('delivery', { id: m.id, original: m })}
              >
                {m.delivery.queued ? <Clock size={12} /> : <CheckCheck size={13} />}
                {!!(m.delivery.queued || m.delivery.cancelled) &&
                  deliveryLabel(m, relay.status === 'online' ? to : null)}
              </button>
            ) : (
              !decision &&
              !canTrack &&
              mine &&
              !localNote &&
              states[m.status] && <small className="delivery">{states[m.status]}</small>
            )}
            {thread && question && answerReceipt(m) && <small>{answerReceipt(m)}</small>}
            {thread && question && <AcceptQuestion row={m} />}
            {thread && question && <DecisionNoteLink item={m} />}
          </div>
        )}
      </div>
      <div className="tools">
        {canHandoff &&
          !direct &&
          !readOnly &&
          !m.handledBy &&
          m.mentions?.length === 1 &&
          actor[m.mentions[0]]?.local &&
          availableHandlers(agents, m).length > 0 && (
            <IconButton title="交给其他会话" onClick={() => open('handoffMention', { item: m })}>
              <ArrowLeftRight size={15} />
            </IconButton>
          )}
        {(canThread || (thread && !readOnly && !direct && !mine && canHandoff)) && (
          <IconButton
            title={readOnly ? '查看讨论串' : thread ? '回复此消息' : '打开讨论串并回复'}
            onClick={() => showThread(m, !readOnly)}
          >
            <MessagesSquare size={15} />
          </IconButton>
        )}
        {!direct && ['post', 'reply'].includes(m.kind) && m.body?.trim() && !readOnly && (
          <IconButton title="整理到资料库" onClick={() => collect(m)}>
            <NotebookPen size={15} />
          </IconButton>
        )}
        <CopyButton text={m.body} />
      </div>
    </article>
  )
}
function citeInDraft(target, toast) {
  const key = target.current?.key
  if (!key) return
  return (ref) => {
    if (target.current?.key !== key) return toast('讨论已切换，未改动草稿。可从输入框重新引用资料。')
    target.current.append(ref)
  }
}

function Compose({ people, reply, destination, sent, directOnly, target, to, share, referenceTarget }) {
  const { appearance, go, canHandoff, project } = useApp()
  const sendKeys = appearance.ctrlEnterSends ? 'Ctrl+Enter' : 'Enter'
  const { actor, space, run, busy, open, relay, session, agents, me, offline, knowledge, toast } = useApp()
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
  const words = query
    .trim()
    .replace(/^[@＠]/u, '')
    .toLowerCase()
    .split(/[\s,，、;；]+/u)
    .filter(Boolean)

  const teammates = agents.filter(
    (a) => a.id !== me.id && human(a) && !a.sample && !a.removed && a.spaceIds.includes(space.id),
  )

  const roomAudience = useAudience(space.id, reply && destination === '*' ? reply.id : null)
  const contacts = [...people, ...teammates].filter((a) => !reply || roomAudience.ids.includes(a.id))
  const suffix = (a) => ((human(a) && a.memberId) || a.id).slice(-8)
  const choices = !query.trim()
    ? contacts
    : contacts.filter((a) => {
        const fields = [
          actor[a.id]?.displayName,
          a.name,
          a.role,
          a.owner,
          human(a) ? '成员' : '会话',
          suffix(a),
        ].map((field) => (field || '').toLowerCase())
        return words.every((word) => fields.some((value) => value.includes(word)))
      })
  const searchTerm = picker === 'files' ? query.trim() : ''
  const projectFiles = useQuery(picker === 'files' && searchTerm.length <= 256 ? 'library' : null, {
    op: 'list',
    query: searchTerm,
  })
  const others = projectFiles.data?.items || []
  const recipient = reply ? destination : directOnly && target === '*' ? null : target
  const agent = actor[recipient],
    shared = recipient === '*'
  const restricted = !!space.memberIds?.length
  const preview = roomAudience
  const localOnly = !preview.ids.length
  const held = (shared ? preview.ids.map((id) => actor[id]) : [agent]).filter((a) => a?.deliveryHold)
  const heldDevices = new Set(held.map((a) => a.memberId))
  const verifyTarget = held.find((a) => a.deliveryHold === 'unverified')
  const [editingNote, editNote] = useState(false)
  const note = shared && !reply && localOnly
  const departed = !!recipient && !shared && (!agent?.spaceIds?.includes(space.id) || agent.removed)
  const sameName = (a) => !!actor[a?.id]?.tag
  const address = (a) => actor[a.id]?.displayName || a.name
  const recipientName = agent?.displayName || agent?.name || '已离开'
  const direct = !shared && !departed && agent ? recipientSnapshot(agent) : null
  const personalAsk = direct && !reply && !agent.sample

  // A private draft stays scoped to its recipient and thread across tab changes.
  const draftId = replyDraftKey(space.id, recipient, reply?.id)
  const [sending, setSending] = useState(null)
  const submitting = sending === draftId
  const hasDraft = (id) => session.drafts.has(replyDraftKey(space.id, id))
  const mentions = shared ? session.mentions.get(draftId) || [] : []
  const source = session.replyOrigins?.get(draftId)
  const replyTo =
    canHandoff && reply && mentions.length === 1 && source?.from === mentions[0].id ? source.id : undefined
  const handler = replyTo && reply.activeHandoffs?.find((x) => x.previous === source.from)
  const outdated = (m) =>
    ![...people, ...teammates].some(
      (a) => a.id === m.id && !a.paused && JSON.stringify(recipientSnapshot(a)) === JSON.stringify(m),
    )
  function mention(a) {
    session.replyOrigins?.delete(draftId)
    const next = mentions.some((m) => m.id === a.id)
      ? mentions.filter((m) => m.id !== a.id)
      : [...mentions, recipientSnapshot(a)]
    if (picker === 'mentions') dismiss()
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

  const retry =
    previousAttempt &&
    previousAttempt.body === draft.trim() &&
    previousAttempt.replyTo === replyTo &&
    previousAttempt.fileName === file?.fileName &&
    previousAttempt.fileText === file?.fileText &&
    previousAttempt.mentions ===
      (mentions.length ? JSON.stringify(mentions.map((m) => m.id).sort()) : undefined)
  // A public reply is scoped to the original participants, not today's roster.
  // Wait for the first snapshot before pinning a draft, including pasted files.
  // The Reply button preselects the author before the audience request
  // resolves. That chip alone is not a draft with a known audience.
  const awaitingAudience = shared && !!reply && !draft && !file && previewBlocked
  const canAttach = !!recipient && !departed && !awaitingAudience
  const changed = dirty && audience !== null && original !== undefined && original !== audience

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
    ? '请选择私聊对象'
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
            : '私聊 ' + recipientName
  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(154, Math.max(46, el.scrollHeight)) + 'px'
  }, [draft, draftId, compactNote])
  // Restore the caret at commit, before the user can type or select
  // another draft. A late frame callback can replace a newer selection.
  const caret = useRef(null)
  React.useImperativeHandle(referenceTarget, () => ({
    key: shared ? draftId : null,
    append(ref) {
      if (!shared || previewBlocked || busy || submitting || !input.current)
        return toast('暂时无法引用，草稿已保留。', true)
      if (text.includes(ref)) return input.current.focus()
      // Append rather than replace any text selected before the editor opened.
      input.current.setSelectionRange(text.length, text.length)
      insert((text && !/\s$/u.test(text) ? ' ' : '') + ref + ' ')
    },
  }))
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
        (!query.trim() || others.length !== 1 || (searchTerm && projectFiles.loading))
      ) {
        keys[1]?.focus()
        return
      }
      if (picker !== 'files' && (!words.length || choices.length !== 1)) {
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
        e.currentTarget.querySelector('button[aria-pressed]:not(:disabled)')?.click()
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
    if (shared && preview.loading) return toast('正在确认原讨论的参与者，请稍后再发送。')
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
        ...(replyTo ? { replyTo } : {}),
        ...file,
        ...(mentions.length
          ? { mentions: mentions.map((m) => m.id).sort(), expectedMentions: mentions }
          : {}),
        ...(direct ? { expectedRecipient: direct } : audience !== null ? { expectedAudience: audience } : {}),
        ...(reply ? { parentId: reply.parentId || reply.id } : {}),
      },
      () => {
        session.mentions.delete(draftId)
        session.replyOrigins?.delete(draftId)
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
  const sendLabel = note ? '保存笔记' : reply ? '回复' : '发送'
  const targetLabel = shared
    ? (restricted ? '仅限本空间' : '发到空间') + '，切换发送对象'
    : recipient
      ? '私聊 ' + recipientName + '，切换发送对象'
      : '选择私聊对象'
  const sendHint = submitting
    ? note
      ? '正在保存…'
      : '正在发送…'
    : !recipient
      ? '请先选择私聊对象'
      : offline
        ? '请先恢复连接'
        : busy || loading
          ? '请等待当前操作完成'
          : departed
            ? '对方已离开，请重新选择'
            : changed || identityChanged || mentions.some(outdated)
              ? '参与者有变化，请先确认'
              : previewBlocked || review.warning
                ? '请先确认回复范围'
                : !text.trim()
                  ? note
                    ? '先写下笔记内容'
                    : file
                      ? '请为附件添加说明'
                      : shared || reply
                        ? '先输入消息内容'
                        : '先输入消息内容'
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
          <span className="audienceChange">
            <AudienceChange original={original} ids={preview.ids} />
          </span>
          <button type="button" className="link" onClick={inspect}>
            查看谁能看到
          </button>
        </div>
      )}
      {previewBlocked && !preview.loading && (
        <p className="destNote caution" role="alert">
          {preview.error || '原讨论的其他参与者都已离开，无法继续回复。'}
          {preview.refresh && (
            <button type="button" className="link" onClick={preview.refresh}>
              重新核对
            </button>
          )}
        </p>
      )}
      {departed && (
        <p className="destNote caution" role="alert">
          对方已离开。你仍可在「消息草稿」中复制原文。
        </p>
      )}
      {held.length > 0 && !departed && !identityChanged && !changed && (
        <div className="destNote deliveryHold" role="status">
          <ShieldCheck size={16} />
          <span>
            {shared ? heldDevices.size + ' 台设备暂停收发。' : status(agent) + '。'}
            {held.some((a) => a.deliveryHold === 'changed')
              ? '请联系本人确认密钥变化后重新关联。'
              : held.some((a) => a.deliveryHold === 'unsupported')
                ? '请对方升级 Kude。'
                : '消息会保留在本机，核对设备后自动发送。'}
            {shared && preview.ids.length > held.length && '其他人仍能看到消息。'}
          </span>
          {verifyTarget && (
            <button
              className="btn sm"
              type="button"
              disabled={busy}
              onClick={() => open('verifyRecipient', { peer: verifyTarget.memberId })}
            >
              核对设备指纹
            </button>
          )}
          {shared && (!verifyTarget || heldDevices.size > 1) && (
            <button type="button" className="link" onClick={inspect}>
              查看参与者
            </button>
          )}
        </div>
      )}
      {agent?.deliveryHold ? null : agent &&
        !departed &&
        agent.local === false &&
        !agent.sample &&
        (offline || relay.status !== 'online' || !agent.gatewayOnline || !agent.online || agent.paused) ? (
        <p className="destNote" role="status">
          {offline || relay.status !== 'online'
            ? '团队连接中断，暂时无法确认对方状态。'
            : !agent.gatewayOnline
              ? '对方设备离线。双方上线后自动发送。'
              : human(agent)
                ? '只有这位成员会收到，不会通知其会话。'
                : agent.paused
                  ? '对方已暂停协作，恢复后才能看到消息。'
                  : !agent.online
                    ? '对方设备在线，会话下次连接时才能看到这条消息。'
                    : '对方会话在线。回复会显示在这里。'}
        </p>
      ) : (
        agent &&
        !departed &&
        !agent.online && (
          <p className="destNote" role="status">
            {agent.paused
              ? '协作已暂停，恢复后会看到消息。'
              : agent.automatic?.status === 'failed'
                ? '连接异常。消息会保留，请在「项目 Agent」中查看连接状态。'
                : agent.automatic?.status === 'offline'
                  ? '原会话离线，重新打开后可继续接收消息。发送消息不会唤醒它。'
                  : agent.automatic?.checking
                    ? '正在检查连接。可以先提问，如有授权提示，请在相应会话中确认。'
                    : '会话离线，下次连接时会看到消息。'}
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
          <span>
            <MessageCircle size={13} /> 与 {recipientName} 私聊
          </span>
          <button
            type="button"
            className="link returnToSpace"
            onClick={() => pick('*')}
            title="私聊草稿会保留，回到讨论时不会带入"
          >
            {hasDraft('*') ? '回到空间草稿' : '回到讨论'}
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
          awaitingAudience ? '正在确认谁能看到消息，请稍后再添加附件' : undefined,
        )}
        className={'compose ' + (shared ? '' : 'privateCompose')}
        ref={box}
      >
        {!!mentions.length && (
          <div className="mentionDraft">
            <div className="row wrap">
              {mentions.map((m) => (
                <button
                  type="button"
                  className="btn"
                  key={m.id}
                  disabled={busy}
                  title={
                    replyTo
                      ? '沿这段讨论回复。若作者已交接，由接手会话跟进。点此移除后可手动 @ 指定会话。'
                      : '移除 ' + (outdated(m) ? m.name : address(m))
                  }
                  onClick={() => mention(m)}
                >
                  <span className="ell">
                    {replyTo ? '回复 ' : '@'}
                    <ActorName actor={outdated(m) ? null : actor[m.id]} fallback={m.name} />
                  </span>
                  {handler ? (
                    <span className="ell">
                      由 <ActorName actor={actor[handler.target]} /> 跟进
                    </span>
                  ) : outdated(m) ? (
                    ' · 已变化，请移除'
                  ) : !['在线', '成员'].includes(mentionHint(actor[m.id])) ? (
                    ' · ' + mentionHint(actor[m.id])
                  ) : (
                    ''
                  )}{' '}
                  <X size={12} />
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
                ? '正在确认原讨论的参与者…'
                : '暂时无法确认谁能看到回复'
              : file
                ? note
                  ? '写下附件说明…'
                  : '请补充问题或说明，再发送附件…'
                : reply
                  ? shared
                    ? '回复讨论，输入 @ 提及参与者…'
                    : '回复 ' + recipientName + '…'
                  : shared
                    ? note
                      ? '写下想法或待办…'
                      : !contacts.length
                        ? restricted
                          ? '发给本空间的指定成员…'
                          : '发给这个空间的成员…'
                        : '发送消息，输入 @ 提及成员或会话…'
                    : !recipient
                      ? teammates.length
                        ? '点击下方选择成员或会话'
                        : '选择要私聊的成员或会话'
                      : '私聊 ' + recipientName + '…'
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
            if (e.key === '@' && !note && contacts.length && (shared || !recipient)) {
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
                aria-label={reply ? (shared ? '查看消息范围' : undefined) : targetLabel}
                data-tip={
                  reply
                    ? shared
                      ? '查看谁能看到回复'
                      : '只回复 ' + recipientName
                    : shared
                      ? '发到空间，或选择一个人或会话私聊'
                      : recipient
                        ? '私聊 ' + (agent ? address(agent) : '已离开的会话') + '，点击更换'
                        : '选择私聊对象'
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
                  <MessageCircle size={15} />
                )}
                <span className="ell">
                  {shared
                    ? reply
                      ? '原参与者'
                      : restricted
                        ? '仅限本空间'
                        : '发到空间'
                    : recipient
                      ? (reply ? '回复 ' : '私聊 ') + recipientName
                      : '选择私聊对象'}
                </span>
                {!reply && <ChevronDown size={13} />}
              </button>
              {shared && !reply && (
                <button
                  type="button"
                  className="audienceCount"
                  aria-label="查看消息范围"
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
              {shared && !note && contacts.length > 0 && (
                <IconButton
                  title="提及成员或会话"
                  data-tip="提及成员或会话"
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
                data-tip="引用项目资料，点击标题可打开原文"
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
                ? '提及成员或会话'
                : picker === 'agents'
                  ? '选择私聊对象或空间'
                  : '引用资料'
            }
            onKeyDown={navigate}
          >
            <div className="pickerSearch row">
              <Search size={15} />
              <input
                autoFocus
                value={query}
                onChange={(e) => search(e.target.value)}
                placeholder={picker !== 'files' ? '搜索成员、会话或职责' : '搜索资料库'}
              />
            </div>
            {picker === 'mentions' ? (
              <>
                <div className="tinyTitle">{reply ? '仅原讨论参与者可见' : '在空间里提及'}</div>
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
                      <ParticipantAvatar a={a} />
                      <span className="stack ell grow">
                        <span className="ell">
                          <ActorName actor={actor[a.id] || a} />
                        </span>
                        {!human(a) && a.role && <small className="ell">{a.role}</small>}
                      </span>
                      <small>{a.deliveryHold ? status(a) : mentionHint(a)}</small>
                      {selected ? <Check size={15} /> : <Plus size={15} />}
                    </button>
                  )
                })}
                {!choices.length && <p className="hint">没有匹配的成员或会话</p>}
              </>
            ) : picker === 'agents' ? (
              <>
                <div className="tinyTitle" role="status">
                  {query.trim() && choices.length > 1
                    ? `匹配 ${choices.length} 个${choices.some(human) ? '成员或会话' : '会话'}，请核对职责后选择`
                    : query.trim()
                      ? '选择私聊对象'
                      : '空间讨论或私聊'}
                </div>
                {!query.trim() && (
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
                      <div className="tinyTitle">{human(a) ? '项目成员' : '编程会话'}</div>
                    )}
                    <button
                      title={address(a)}
                      onClick={() => pick(a.id)}
                      data-recipient={a.id}
                      aria-current={a.id === recipient}
                    >
                      <ParticipantAvatar a={a} />
                      <span className="stack ell grow">
                        <span className="ell">
                          <ActorName actor={actor[a.id] || a} />
                        </span>
                        {human(a) && <small className="ell">项目成员</small>}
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
                {query.trim() && !choices.length && <p className="hint">没有匹配的成员或会话</p>}
                {!contacts.length && (
                  <>
                    <p className="hint">还没有会话加入这个空间。</p>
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
                {picker === 'files' ? (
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
                      <div className="tinyTitle">引用文档 · 保留所选版本</div>
                      {others.slice(0, 12).map(({ path, version }) => (
                        <button
                          key={path}
                          title={path}
                          onClick={() => insert(documentLink({ path, version }) + ' ')}
                        >
                          <FileIcon path={path} />
                          <span className="ell">{path}</span>
                          {version && <small>v{version}</small>}
                        </button>
                      ))}
                      {others.length > 12 && <p className="hint">已显示前 12 项，可继续输入缩小范围。</p>}
                    </>
                  ) : (
                    <>
                      <p className="hint">{query.trim() ? '未找到匹配的资料' : '暂无资料'}</p>
                      {shared && !note && !project.demo && ['local', 'online'].includes(relay.status) && (
                        <button
                          type="button"
                          onClick={() => {
                            dismiss()
                            open('document', {
                              copyTitle: searchTerm,
                              fromSearch: true,
                              cite: citeInDraft(referenceTarget, toast),
                            })
                          }}
                        >
                          <Plus size={15} />
                          <span className="ell">
                            {searchTerm ? '新建「' + searchTerm + '」' : '新建文档'}
                          </span>
                        </button>
                      )}
                    </>
                  )
                ) : null}
                <button
                  onClick={() => {
                    toggle(null)
                    go('library')
                  }}
                >
                  <Link2 size={15} />
                  打开资料库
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
