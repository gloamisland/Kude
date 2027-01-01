import { LibraryRecents } from './Documents'
import { activityDocumentVersion } from './documentChanges.mjs'
import { ActorName, ParticipantAvatar } from './Participant'
import { activitySymbol } from '../src-tauri/island/status.js'
import React, { useState, useEffect, useRef } from 'react'
import {
  Activity,
  Check,
  CircleHelp,
  CircleMinus,
  CircleX,
  Clock3,
  FileText,
  Hourglass,
  Reply,
  ArrowLeft,
  ArrowUpRight,
  ArrowRight,
  ChevronRight,
  CheckCircle2,
  CheckCheck,
  ClipboardList,
  FileQuestion,
  GitBranch,
  Hash,
  Info,
  LockKeyhole,
  MessageCircle,
  ListTree,
  MessageSquare,
  Paperclip,
  PanelsTopLeft,
  Pin,
  Plus,
  Search,
  UserRoundCheck,
  UserPlus,
  X,
} from 'lucide-react'
import {
  Avatar,
  Busy,
  Empty,
  FileIcon,
  IconButton,
  usePageSearch,
  stepButtons,
  human,
  nameOf,
  pretty,
  rosterPresence,
  short,
  status,
  useApp,
  useQuery,
} from './kit'
import { participants, sessionOptions } from './FirstRun'
import { MessageAccessNotice, questionName } from './QuestionState'
import './overview.css'
import { ProjectHome } from './ProjectHome'

const safeId = (id) => typeof id === 'string' && /^[\w-]{1,100}$/.test(id)

const activityKinds = {
  file: '查阅了项目文件',
  attachment: '读取了附件',
  ask: '提问',
  reply: '回复',
  decision: '请求决策',
  post: '发布了讨论',
}
const activityFilters = [
  ['all', '全部', () => true],
  ['mine', '需我参与', (row) => row.needsMe],
  ['waiting', '等待中', (row) => !row.needsMe && (row.waitingForId || row.status === 'queued')],
  ['reads', '查阅资料', (row) => row.kind === 'file' || row.kind === 'attachment'],
  ['contacts', '联系记录', (row) => !['file', 'attachment'].includes(row.kind)],
]

function activityExcerpt(text, query) {
  if (!text) return null
  const start = query ? Math.max(0, text.toLowerCase().indexOf(query) - 40) : 0
  const end = start + Math.max(280, query.length + 80)
  return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

// A shared participant or a close timestamp is not evidence of the same conversation.
const activityThread = (row) =>
  row.spaceId && row.messageId ? JSON.stringify([row.spaceId, row.parentId || row.messageId]) : null

const hasReceipt = (row) =>
  (row.kind === 'ask' || row.kind === 'reply') && row.peerId && Number.isFinite(row.fetchedAt)

function threadSteps(matches) {
  // Only a tool receipt is evidence a session fetched the message. The times
  // on different devices may differ, so do not derive a response duration.
  return matches
    .slice()
    .reverse()
    .flatMap((row) =>
      hasReceipt(row) ? [row, { key: 'receipt:' + row.key, at: row.fetchedAt, receipt: row }] : [row],
    )
    .sort((a, b) => a.at - b.at)
}

function latestStep(row) {
  if (!row) return ''
  if (row.receipt)
    return row.receipt.kind === 'ask'
      ? '收件方已查收问题'
      : row.receipt.followUp
        ? '对方已查收追问'
        : '提问方已查收答复'
  if (row.needsMe) return '等你处理'
  if (row.status === 'queued') return '等待投递'
  if (row.kind === 'reply') return row.followUp ? '已追问' : '已答复'
  if (row.kind === 'ask') return row.status === 'answered' ? '已答复' : '已提问'
  return activityKinds[row.kind] || ''
}
function ActivityStamp({ at, precise }) {
  const date = new Date(at)
  const today = date.toDateString() === new Date().toDateString()
  return (
    <time title={date.toLocaleString()}>
      {precise
        ? (today ? '' : date.toLocaleDateString('zh-CN') + ' ') +
          date.toLocaleTimeString('zh-CN', { hour12: false })
        : pretty(at)}
    </time>
  )
}

const activityIcons = {
  decision: GitBranch,
  question: CircleHelp,
  waiting: Clock3,
  queued: Hourglass,
  attachment: Paperclip,
  file: FileText,
  reply: Reply,
  fetched: CheckCheck,
  sent: Check,
  done: CheckCircle2,
  declined: CircleX,
  stopped: CircleMinus,
  message: MessageSquare,
}

function ActivityItem({ row, focused, related, inThread }) {
  const { actor, agents, me, go, open, allPlugins, visitCollaboration } = useApp()
  const label = activityKinds[row.kind]
  const glyph =
    inThread && !row.needsMe && ['ask', 'reply'].includes(row.kind)
      ? activitySymbol({ kind: row.kind })
      : activitySymbol(row)
  const EventIcon = activityIcons[glyph.name] || MessageSquare
  const sessionName = (id, name) => {
    if (!id || id === '*') return null
    const title = id === me.id ? '你' : actor[id] ? questionName(actor, id, me) : name
    if (!title) return null
    const entry = agents.find((a) => a.id === id)
    if (!entry || human(entry))
      return (
        <strong>
          <bdi>{title}</bdi>
        </strong>
      )
    return (
      <button
        type="button"
        className="activityPerson"
        title={[entry.owner, '查看会话'].filter(Boolean).join(' · ')}
        onClick={() => open('agent', { id })}
      >
        <Avatar a={entry} dot={false} size={18} />
        <bdi>{title}</bdi>
      </button>
    )
  }
  if (row.receipt) {
    const source = row.receipt
    return (
      <article className="activityItem activityReceipt">
        <span className="activityGlyph">
          <CheckCheck size={16} strokeWidth={2} aria-hidden="true" />
        </span>
        <div className="activityLine">
          {sessionName(source.peerId, source.peerName)}
          <span>{source.kind === 'ask' ? '已查收问题' : source.followUp ? '已查收追问' : '已查收答复'}</span>
          <ActivityStamp at={row.at} precise />
        </div>
      </article>
    )
  }
  const recipient = row.kind !== 'decision' && sessionName(row.peerId, row.peerName)
  const read = row.kind === 'file' || row.kind === 'attachment'
  const waiting = row.waitingForId && row.waitingForId !== me.id
  const receiver = actor[row.peerId]
  const reviewAnswer =
    row.kind === 'ask' && row.fetchedAt && row.waitingForId === row.peerId && receiver?.automatic
  const tone = row.needsMe
    ? 'mine'
    : waiting
      ? 'waiting'
      : read
        ? 'reading'
        : row.status === 'answered' || row.status === 'approved'
          ? 'resolved'
          : ''
  return (
    <article className="activityItem" data-tone={tone} data-focused={focused || undefined}>
      <span className="activityGlyph">
        <EventIcon size={16} data-symbol={glyph.name} strokeWidth={2} aria-hidden="true" />
      </span>
      <div className="activityLine">
        {sessionName(row.actorId, row.actorName)}
        {recipient && row.kind === 'ask' && <span>向</span>}
        {row.kind === 'reply' && <span>{row.followUp ? '追问' : label}</span>}
        {row.kind === 'attachment' && recipient && <span>读取了</span>}
        {recipient}
        {row.kind !== 'reply' && (
          <span>
            {row.kind === 'attachment' && recipient
              ? '发来的附件'
              : row.kind === 'decision' && row.needsMe
                ? '请你决定'
                : label}
          </span>
        )}
        {row.mentions?.map((member) => (
          <span key={member.id}>@{sessionName(member.id, member.name)}</span>
        ))}
        <ActivityStamp at={row.at} precise={inThread} />
      </div>
      {row.kind === 'attachment' && row.path ? (
        <button
          className="stepBody"
          title={'在原讨论中查看附件' + (row.version ? ' · 文件摘要 ' + row.version : '')}
          onClick={() => go('room', row.spaceId, row.messageId)}
        >
          <bdi>{row.path}</bdi>
          <ArrowUpRight size={13} />
        </button>
      ) : (
        row.path && (
          <div className="activityPath">
            <bdi>{row.path}</bdi>
            {row.version && <code title={row.version}>版本 {short(row.version)}</code>}
          </div>
        )
      )}
      {row.context && !inThread && (
        <button
          className="activityContext"
          title="查看原始讨论"
          onClick={() => go('room', row.spaceId, row.parentId)}
        >
          <span>{row.contextLabel}</span>
          <bdi className="ell">{row.context}</bdi>
        </button>
      )}
      {row.excerpt &&
        (inThread ? (
          <button
            className="stepBody"
            dir="auto"
            title="在原讨论中查看"
            onClick={() => go('room', row.spaceId, row.messageId)}
          >
            <bdi>{row.excerpt}</bdi>
            <ArrowUpRight size={13} />
          </button>
        ) : (
          <p dir="auto">{row.excerpt}</p>
        ))}
      {row.ownerNote && (
        <p className="activityNote">
          <strong>转交说明 · 仅本机</strong>
          <bdi>{row.ownerNote}</bdi>
        </p>
      )}
      <div className="activityFoot">
        {!read &&
          !(inThread && (row.status === 'answered' || (row.kind === 'reply' && hasReceipt(row)))) &&
          (row.reason || row.needsMe) && (
            <span className="activityReason">
              {row.needsMe && <strong>需要你参与</strong>}
              {row.needsMe && row.kind === 'decision' ? null : row.reason}
            </span>
          )}
        {row.spaceName && !inThread && (
          <button
            className="activityLocation"
            title="只看这个空间的协作动态"
            onClick={() => go('activity', undefined, { spaceId: row.spaceId })}
          >
            # <bdi>{row.spaceName}</bdi>
          </button>
        )}
        <div className="activityActions">
          {!inThread && related > 1 && (
            <button
              className="activityTrace"
              title={'按时间查看这次协作的 ' + related + ' 条记录'}
              onClick={() => go('activity', undefined, { chain: activityThread(row) })}
            >
              <ListTree size={13} />
              查看经过
            </button>
          )}
          {row.kind === 'file' ? (
            <button onClick={() => visitCollaboration(row)}>
              {activityDocumentVersion(row) ? '打开当时的版本' : '查看当前版本'}
              <ArrowUpRight size={13} />
            </button>
          ) : (
            row.kind !== 'attachment' &&
            (!inThread || !row.excerpt) &&
            row.messageId &&
            row.spaceId && (
              <button onClick={() => go('room', row.spaceId, row.messageId)}>
                查看原文
                <ArrowUpRight size={13} />
              </button>
            )
          )}
          {!inThread && row.answerId && row.spaceId && (
            <button onClick={() => go('room', row.spaceId, row.answerId)}>
              查看答复
              <ArrowUpRight size={13} />
            </button>
          )}
          {reviewAnswer && (
            <button
              className="link"
              onClick={() => go('inbox', row.spaceId, { tab: 'follow', id: row.messageId })}
            >
              {receiver.automatic.answer?.id === row.messageId &&
              receiver.automatic.answer.status === 'waiting'
                ? '查看答复授权'
                : '核对答复权限'}
              <ChevronRight size={13} />
            </button>
          )}
          {row.needsMe && row.messageId && (
            <button
              className="link"
              onClick={() => go('inbox', row.spaceId, { tab: 'todo', id: row.messageId })}
            >
              {row.kind === 'decision' ? '查看并决定' : row.kind === 'ask' ? '查看并回复' : '查看待办'}
              <ChevronRight size={13} />
            </button>
          )}
        </div>
      </div>
    </article>
  )
}

export function ProjectActivity({ target, entry }) {
  const {
    actor,
    me,
    messages,
    openById,
    go,
    travel,
    relay,
    revision,
    request,
    knowledge,
    session,
    spaces,
    agents,
  } = useApp()
  const restored = target?.restore && entry.activityView
  const chain = restored?.chain || target?.chain
  const incoming = target && !target.restore
  const [query, search] = useState(restored ? restored.query : incoming ? '' : session.activityQuery || '')
  const [filter, select] = useState(
    restored ? restored.filter : incoming ? 'all' : session.activityFilter || 'all',
  )
  const [focus, setFocus] = useState(restored ? restored.focus : target)
  const restoreScroll = useRef(restored ? entry.activityScroll : null)
  const [attempt, retry] = useState(0)
  const [result, set] = useState({})
  const list = useRef(null)
  const searchInput = usePageSearch()
  const blocked = relay.status === 'unauthorized'
  const visibility = JSON.stringify([spaces.map((s) => s.id), agents.map((a) => [a.id, a.spaceIds])])
  useEffect(() => {
    if (blocked) return
    // Keep the current list mounted during refresh, even if a session reads
    // several files in quick succession. Never retain it across projects.
    let alive = true
    request('collaboration')
      .then((data) => {
        if (alive) set({ visibility, items: data.items })
      })
      .catch((e) => {
        if (alive) set({ error: e.message })
      })
    return () => {
      alive = false
    }
  }, [request, revision, knowledge?.sourceId, knowledge?.readsVersion, blocked, attempt, visibility])
  React.useLayoutEffect(() => {
    entry.activityView = { query, filter, focus, chain }
    if (!chain) {
      session.activityQuery = query
      session.activityFilter = filter
    }
    if (list.current && restoreScroll.current == null) list.current.scrollTop = entry.activityScroll = 0
  }, [entry, session, filter, query, focus, chain])
  const bodies = new Map(messages.map((m) => [m.id, m.body]))
  const items = result.visibility === visibility ? result.items : null
  const contacts = new Map(items?.filter((row) => !row.path).map((row) => [row.messageId, row]))
  const related = new Map()
  for (const row of items || []) {
    const key = activityThread(row)
    if (key) related.set(key, (related.get(key) || 0) + (hasReceipt(row) ? 2 : 1))
  }
  const q = query.trim().toLowerCase()
  const locate = focus?.key || focus?.messageId
  const matches = (items || []).flatMap((row) => {
    if (chain && activityThread(row) !== chain) return []
    if (focus?.spaceId && focus.spaceId !== row.spaceId) return []
    if (
      focus?.actorId &&
      !locate &&
      ![row.actorId, row.peerId, row.waitingForId, ...(row.mentions || []).map((m) => m.id)].includes(
        focus.actorId,
      )
    )
      return []
    const pending = openById.get(row.messageId)
    const excerpt = row.path ? null : bodies.get(row.messageId) || pending?.body
    const ownerNote =
      row.needsMe && row.kind === 'ask' && pending?.ownerHelp === me.id ? pending.ownerNote : null
    const parent = row.kind === 'reply' && contacts.get(row.parentId)
    const context = parent && parent.spaceId === row.spaceId ? bodies.get(row.parentId) : null
    const text = [
      row.actorName,
      row.peerName,
      row.waitingForName,
      actor[row.actorId]?.owner,
      actor[row.peerId]?.owner,
      actor[row.actorId]?.displayName,
      actor[row.peerId]?.displayName,
      row.path,
      row.version,
      row.spaceName,
      excerpt,
      context,
      ownerNote,
      row.reason,
      ...(row.mentions || []).map((m) => m.name),
    ]
    if (q && !text.some((v) => v?.toLowerCase().includes(q))) return []
    return [
      {
        ...row,
        excerpt: activityExcerpt(excerpt, q),
        context: activityExcerpt(context, q),
        ownerNote: activityExcerpt(ownerNote, q),
        contextLabel: parent?.kind === 'ask' ? '原问题' : parent?.kind === 'decision' ? '原请求' : '原讨论',
        followUp: parent?.kind === 'ask' && parent.actorId === row.actorId,
      },
    ]
  })
  const groups = activityFilters.map(([key, title, accepts]) => [key, title, matches.filter(accepts)])
  const rows = chain ? threadSteps(matches) : groups.find(([key]) => key === filter)[2]
  const origin = chain && rows.find((r) => !r.receipt && !r.parentId && !r.path)
  const attentionRow = chain && rows.find((r) => r.needsMe && r.messageId)
  const reads = chain && rows.filter((r) => r.kind === 'file' || r.kind === 'attachment').length
  const activeKey =
    locate &&
    (rows.find((r) => r.key === focus.key)?.key ||
      (focus.messageId &&
        (contacts.get(focus.messageId)?.key || rows.find((r) => r.messageId === focus.messageId)?.key)))
  React.useLayoutEffect(() => {
    if (!items || !list.current) return
    if (restoreScroll.current != null) {
      list.current.scrollTop = restoreScroll.current
      restoreScroll.current = null
    } else if (activeKey) list.current.querySelector('[data-focused]')?.scrollIntoView({ block: 'nearest' })
  }, [activeKey, !!items])
  const clear = () => {
    setFocus(null)
    select('all')
    search('')
  }
  if (blocked) return <MessageAccessNotice />
  return (
    <>
      <section className="projectActivity" aria-label="项目协作动态">
        {chain ? (
          <div className="activityTrail">
            <button className="btn sm" onClick={() => travel(-1)}>
              <ArrowLeft size={14} />
              返回动态
            </button>
            <strong>协作经过</strong>
            {rows[0] && <span className="ell"># {(rows[0].receipt || rows[0]).spaceName}</span>}
            {items && (
              <small role="status">
                {rows.length} 条记录{rows.length > 0 && ' · ' + latestStep(rows.at(-1))}
              </small>
            )}
          </div>
        ) : (
          <div className="activityControls">
            <div className="agentModes wrap" role="group" aria-label="筛选动态" onKeyDown={stepButtons}>
              {groups.map(([key, title, items]) => (
                <button
                  key={key}
                  aria-pressed={filter === key}
                  onClick={() => {
                    select(key)
                    if (locate) setFocus(null)
                  }}
                >
                  {title} <small>{items.length}</small>
                </button>
              ))}
            </div>
            <label className="agentQuery">
              <Search size={14} />
              <input
                type="search"
                aria-label="搜索协作动态"
                ref={searchInput}
                aria-keyshortcuts="Control+f Meta+f /"
                placeholder="会话、空间、消息或路径"
                maxLength={256}
                value={query}
                onChange={(e) => {
                  search(e.target.value)
                  if (locate) setFocus(null)
                }}
              />
            </label>
            {focus?.spaceId && (
              <button className="btn sm" title="清除空间筛选" onClick={() => setFocus(null)}>
                <Hash size={13} />
                <bdi className="ell">{spaces.find((s) => s.id === focus.spaceId)?.name || '指定空间'}</bdi>
                <X size={13} />
              </button>
            )}
            {focus?.actorId && !locate && (
              <button className="btn sm" onClick={() => setFocus(null)}>
                {actor[focus.actorId]?.displayName || actor[focus.actorId]?.name || '指定会话'}{' '}
                <X size={13} />
              </button>
            )}
          </div>
        )}
        <div
          className="activityScroll"
          ref={list}
          onScroll={(e) => {
            if (items && restoreScroll.current == null) entry.activityScroll = e.currentTarget.scrollTop
          }}
        >
          {result.error ? (
            <Empty icon={Info} title="暂时无法读取协作动态" hint={result.error}>
              <button className="btn sm" onClick={() => retry(attempt + 1)}>
                重试
              </button>
            </Empty>
          ) : !items ? (
            <Busy />
          ) : chain && !rows.length ? (
            <Empty
              icon={ListTree}
              title="近期动态中已没有这次协作的记录"
              hint="请返回动态，或在原空间查看讨论。"
            />
          ) : !items.length ? (
            <Empty icon={Activity} title="还没有协作记录" hint="会话查阅的资料和往来消息会显示在这里。">
              <button className="btn sm" onClick={() => go('agents')}>
                查看项目 Agent
              </button>
            </Empty>
          ) : !rows.length ? (
            <Empty icon={Search} title="没有匹配的动态">
              <button className="btn sm" onClick={clear}>
                查看全部动态
              </button>
            </Empty>
          ) : (
            <div className="activityFeed" data-chain={chain ? true : undefined}>
              {chain && origin && (
                <div className="chainOverview">
                  <div>
                    <strong>
                      <bdi>{questionName(actor, origin.actorId, me)}</bdi>
                      {origin.peerId && origin.peerId !== '*' && origin.kind !== 'decision' ? (
                        <>
                          <ArrowRight size={14} />
                          <bdi>{questionName(actor, origin.peerId, me)}</bdi>
                        </>
                      ) : (
                        <span>{activityKinds[origin.kind]}</span>
                      )}
                    </strong>
                    <small>
                      {origin.needsMe ? '等你处理' : origin.reason || latestStep(rows.at(-1))}
                      {!!reads && <span> · 查阅资料 {reads} 次</span>}
                    </small>
                  </div>
                  {attentionRow ? (
                    <button
                      className="btn sm primary"
                      onClick={() =>
                        go('inbox', attentionRow.spaceId, { tab: 'todo', id: attentionRow.messageId })
                      }
                    >
                      {attentionRow.kind === 'decision' ? '查看并决定' : '查看并回复'}
                    </button>
                  ) : (
                    <button className="btn sm" onClick={() => go('room', origin.spaceId, origin.messageId)}>
                      打开讨论 <ArrowUpRight size={14} />
                    </button>
                  )}
                </div>
              )}
              {chain ? (
                !origin && <p className="hint">原消息不在近期动态中，这里只显示仍可见的关联记录。</p>
              ) : (
                <p className="hint">仅展示本机可见的协作和通过 Kude 查阅的资料，最多 100 条。</p>
              )}
              {locate && !activeKey && <p role="status">这条记录已不在近期动态中，已显示全部动态。</p>}
              {rows.map((row) => (
                <ActivityItem
                  key={row.key}
                  row={row}
                  focused={row.key === activeKey}
                  related={related.get(activityThread(row))}
                  inThread={!!chain}
                />
              ))}
            </div>
          )}
        </div>
      </section>
    </>
  )
}

function SpaceStart({ entry, manage }) {
  const { open, agents, canLaunch } = useApp()
  const spaceId = entry.id
  const options = sessionOptions(agents, spaceId, canLaunch, open)
  const option = (Icon, title, detail, onClick) => (
    <button key={title} type="button" onClick={onClick} aria-label={title}>
      <span className="startIcon">
        <Icon size={17} />
      </span>
      <span className="grow">
        <b>{title}</b>
        <small>{detail}</small>
      </span>
      <ChevronRight size={16} />
    </button>
  )
  return (
    <section className="spaceStart" aria-label="开始协作">
      <h3>开始协作</h3>
      {options.map(({ Icon, label, detail, action }) => option(Icon, label, detail, action))}
      {option(FileText, '打开资料库', '查阅文档，或把讨论结果整理成资料。', () => manage())}
    </section>
  )
}

function SpaceDetail({ entry, back }) {
  const { go, open, actor, openById, relay, me, project, allPlugins } = useApp()
  const { id, name, description, summary, roster, reviews } = entry
  const { mine, follow, items, last, answers = [] } = summary
  const who = (id) => questionName(actor, id, me)
  const starting =
    !project.demo && !roster.length && !items.length && !reviews.length && !last && !answers.length
  const manage = () => go('library')
  return (
    <article className="spaceBrief" aria-label="空间概况">
      {!project.demo && (
        <button className="link directoryHome" onClick={() => go('overview')}>
          <ArrowLeft size={14} />
          返回工作台
        </button>
      )}
      <button className="briefBack" onClick={back}>
        <ArrowLeft size={15} />
        全部空间
      </button>
      <div className={starting && !description ? 'briefHeader briefStartHeader' : 'briefHeader'}>
        <div className="row">
          <h2 className="detailHeading">
            {entry.memberIds?.length ? (
              <LockKeyhole size={16} aria-label="限指定成员" />
            ) : (
              <Hash size={16} aria-hidden />
            )}
            <bdi>{name}</bdi>
          </h2>
        </div>
        {description && <p>{description}</p>}
        <div className="row briefActions">
          <button className="btn primary" onClick={() => go('room', id)}>
            <MessageSquare size={14} />
            进入讨论{entry.unread > 0 ? ' · ' + entry.unread + ' 未读' : ''}
          </button>
          {!starting && (
            <button className="btn" onClick={() => open('taskTransfer', { spaceId: id })}>
              <ClipboardList size={15} />
              交接任务
            </button>
          )}
        </div>
      </div>
      {starting ? (
        <SpaceStart entry={entry} manage={manage} />
      ) : (
        <section>
          <h3>
            协作进展 <span>{mine + follow + reviews.length || ''}</span>
          </h3>
          {!items.length && !reviews.length && (
            <p className="briefQuiet">
              <CheckCircle2 size={14} />
              这个空间暂无需要你跟进的事项。
            </p>
          )}
          {items.map((row) => {
            const decision = row.kind === 'decision'
            const Label = decision ? UserRoundCheck : FileQuestion
            const target = actor[row.recipient]
            const pending =
              row.delivery === 'queued'
                ? '等待投递'
                : target?.local && !human(target) && !target.sample
                  ? row.questionFetchedAt
                    ? '原问题已查收，待答复'
                    : '待会话查收'
                  : '等回复'
            const label = decision
              ? '等我决策'
              : row.tab === 'todo'
                ? row.ownerHelp && row.acceptedBy !== row.ownerHelp
                  ? '待人判断'
                  : '等我回复'
                : row.acceptedBy
                  ? who(row.acceptedBy) + ' 已接手'
                  : pending
            const jump = () =>
              openById.has(row.id) ? go('inbox', id, { tab: row.tab, id: row.id }) : go('room', id, row.id)
            return (
              <button className="briefItem" key={row.id} onClick={jump}>
                <Label size={16} />
                <span className="grow">
                  <span className="briefMeta">
                    <b className={row.tab === 'todo' ? 'urgent' : ''}>{label}</b>
                    {who(row.sender)}
                    {!decision && ' → ' + who(row.recipient)}
                    <time>{pretty(row.at)}</time>
                  </span>
                  <span className="briefExcerpt">{row.excerpt}</span>
                </span>
                <ChevronRight size={15} />
              </button>
            )
          })}
          {reviews.slice(0, 3).map((p) => (
            <button className="briefItem" key={p.id} onClick={() => open('review', { id: p.id })}>
              <GitBranch size={16} />
              <span className="grow">
                <span className="briefMeta">
                  <b className="urgent">等我审核</b>
                  {p.author}
                  <time>{pretty(p.createdAt)}</time>
                </span>
                <span className="briefExcerpt">{p.path}</span>
              </span>
              <ChevronRight size={15} />
            </button>
          ))}
          <div className="row">
            {mine + follow > items.length && (
              <button
                className="briefMore"
                onClick={() =>
                  go('inbox', id, {
                    tab: mine > items.filter((i) => i.tab === 'todo').length ? 'todo' : 'follow',
                  })
                }
              >
                在待办与跟进查看 <ArrowRight size={13} />
              </button>
            )}
            {reviews.length > 3 && (
              <button className="briefMore" onClick={() => go('inbox', undefined, { tab: 'todo' })}>
                所有审核 <ArrowRight size={13} />
              </button>
            )}
          </div>
        </section>
      )}
      {answers.length > 0 && (
        <section aria-label="最近问答">
          <h3>
            最近问答 <span>打开原讨论</span>
          </h3>
          {answers.map((row) => (
            <button
              key={row.id}
              className="briefItem briefAnswer"
              onClick={() => go('room', id, row.answerId)}
            >
              <Avatar a={actor[row.author]} dot={false} size={20} />
              <span className="grow">
                <span className="briefMeta">
                  <b>{row.updated ? '最新补充' : '答复'}</b>
                  <span>
                    <bdi>{who(row.author)}</bdi> → <bdi>{who(row.sender)}</bdi>
                  </span>
                  {row.delivery === 'queued' ? (
                    <em>待投递</em>
                  ) : actor[row.sender]?.local && !human(actor[row.sender]) && !actor[row.sender].sample ? (
                    row.answerFetchedAt ? (
                      <span
                        className="briefReturned"
                        title={
                          '本机工具已向提问会话返回这条答复 · ' +
                          pretty(row.answerFetchedAt) +
                          '。不代表已采纳。'
                        }
                      >
                        <CheckCircle2 size={13} />
                        提问会话已查收
                      </span>
                    ) : (
                      <span title="本机尚未记录提问会话取回这条答复。">待提问会话查收</span>
                    )
                  ) : null}
                  <time>{pretty(row.answeredAt)}</time>
                </span>
                <span className="briefExcerpt briefSubject" dir="auto">
                  {row.question}
                </span>
                <span className="briefExcerpt" dir="auto">
                  {row.answer}
                </span>
                {row.file && (
                  <span className="briefAttachment">
                    <Paperclip size={12} />
                    <bdi>{row.file}</bdi>
                  </span>
                )}
              </span>
              <ChevronRight size={15} />
            </button>
          ))}
        </section>
      )}
      {!project.demo && <LibraryRecents key={entry.id} space={entry} />}
      {last && (
        <section>
          <h3>最近讨论</h3>
          <button className="briefItem" onClick={() => go('room', id, last.id)}>
            <Avatar a={actor[last.sender]} dot={false} size={19} />
            <span className="grow">
              <span className="briefMeta">
                {who(last.sender)} <time>{pretty(last.at)}</time>
              </span>
              <span className="briefExcerpt">{last.excerpt}</span>
            </span>
            <ChevronRight size={15} />
          </button>
        </section>
      )}
      {!starting && (
        <section>
          <h3>
            参与会话 <span>{roster.length}</span>
            <span className="grow" />
            <button onClick={() => open('addAgent', { spaceId: id })}>
              接入 Agent <Plus size={13} />
            </button>
          </h3>
          <div className="briefAgents">
            {roster.map((a) => {
              const label = actor[a.id]?.displayName || a.name
              return (
                <div key={a.id} className="briefParticipant">
                  <button
                    className="grow"
                    onClick={() => open('agent', { id: a.id })}
                    title={[a.owner, a.role, status(a)].filter(Boolean).join(' · ')}
                  >
                    <ParticipantAvatar a={a} compact />
                    <span className="grow">
                      <b className="ell">
                        <ActorName actor={actor[a.id] || a} />
                      </b>
                      <small className="ell">{a.role}</small>
                    </span>
                    {a.local && a.focusSpaceId === id && <Pin size={12} aria-label="优先空间" />}
                    <small className="ell">{status(a)}</small>
                  </button>
                  {!a.sample && !a.removed && !project.demo && (
                    <button
                      className="briefAsk"
                      title={'私聊 ' + label}
                      aria-label={'私聊 ' + label}
                      onClick={() => go('room', id, { askAgent: a.id })}
                    >
                      <MessageCircle size={13} /> 私聊
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        </section>
      )}
      {relay.status === 'offline' && <p className="hint">团队服务离线，当前只显示本机已有的讨论。</p>}
    </article>
  )
}

export function Overview({ directory }) {
  const { rotationDemo, relay } = useApp()
  return directory || rotationDemo || relay.status === 'unauthorized' ? <SpaceDirectory /> : <ProjectHome />
}

function SpaceDirectory() {
  const {
    actor,
    agents,
    spaces,
    session,
    setOverviewSpace,
    relay,
    pins,
    drafts,
    open,
    revision,
    request,
    go,
    rotationDemo,
    demoSetupPending,
    run,
    busy,
    toast,
  } = useApp()
  const [query, search] = useState(session.overviewQuery || '')
  const [scope, setScope] = useState(session.overviewScope || 'all')
  const [selected, select] = useState(session.overviewId)
  const [details, show] = useState(!!session.overviewDetail)
  const [result, set] = useState({})
  const [attempt, retry] = useState(0)
  const buttons = useRef(new Map())
  const blocked = relay.status === 'unauthorized'
  const ids = JSON.stringify(spaces.map((s) => s.id))
  useEffect(() => {
    if (blocked) {
      set({})
      return
    }
    let live = true
    request('overview')
      .then((data) => {
        if (live) set({ rows: new Map(data.spaces.map((s) => [s.id, s])) })
      })
      .catch((e) => {
        if (live) set({ error: e.message })
      })
    return () => {
      live = false
    }
  }, [request, revision, ids, blocked, attempt])
  const q = query.trim().toLowerCase()
  const list = spaces
    .flatMap((space) => {
      const summary = result.rows?.get(space.id)
      if (!summary) return []
      const roster = agents.filter((a) => !human(a) && a.spaceIds.includes(space.id))
      const reviews = drafts.filter((p) => space.refs?.includes(p.path))
      const actions = summary.mine + reviews.length
      return [{ ...space, roster, reviews, summary, actions, pin: pins.includes(space.id) }]
    })
    .sort(
      (a, b) =>
        Number(b.pin) - Number(a.pin) ||
        b.actions - a.actions ||
        b.summary.follow - a.summary.follow ||
        b.unread - a.unread,
    )
  const matches = list.filter(
    (s) =>
      !q ||
      [
        s.name,
        s.description,
        ...(s.refs || []),
        ...s.roster.flatMap((a) => [actor[a.id]?.displayName, a.name, a.owner, a.role]),
        ...(s.summary.answers || []).flatMap((a) => [a.question, a.answer, a.file]),
      ].some((v) => v?.toLowerCase().includes(q)),
  )
  const groups = [
    ['all', '全部', matches],
    ['mine', '需我处理', matches.filter((s) => s.actions)],
    ['unread', '未读', matches.filter((s) => s.unread)],
  ]
  const filtered = groups.find((g) => g[0] === scope)[2]
  const current = filtered.find((s) => s.id === selected) || filtered[0]
  React.useLayoutEffect(() => {
    if (current) setOverviewSpace(current.id)
  }, [current?.id, setOverviewSpace])
  useEffect(() => {
    if (current && !selected) select(current.id)
  }, [current?.id, selected])
  const focus = (id) => {
    session.overviewId = id
    select(id)
  }
  const view = (value) => {
    session.overviewDetail = value
    show(value)
  }
  const searchInput = usePageSearch(() => view(false))
  const back = () => {
    view(false)
    requestAnimationFrame(() => buttons.current.get(current?.id)?.focus())
  }
  useEffect(() => {
    if (!details) return
    function closeDetails(e) {
      if (
        e.key !== 'Escape' ||
        e.defaultPrevented ||
        e.isComposing ||
        document.querySelector('dialog[open]') ||
        e.target.closest?.('input, textarea, select, [contenteditable=true]')
      )
        return
      if (document.querySelector('.spaceBrief .briefBack')?.offsetWidth) {
        e.preventDefault()
        back()
      }
    }
    window.addEventListener('keydown', closeDetails)
    return () => window.removeEventListener('keydown', closeDetails)
  }, [details, current?.id])
  const key = (e) => {
    if (e.key === 'Enter' && e.target.closest('.indexRow') && current) {
      if (e.target.closest('.spaceIndex').parentElement.clientWidth <= 710) return
      e.preventDefault()
      go('room', current.id)
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const index = filtered.indexOf(current)
    const next =
      e.key === 'Home' ? 0 : e.key === 'End' ? filtered.length - 1 : index + (e.key === 'ArrowDown' ? 1 : -1)
    if (filtered[next]) {
      focus(filtered[next].id)
      buttons.current.get(filtered[next].id)?.focus()
    }
  }
  const find = (v) => {
    session.overviewQuery = v
    search(v)
  }
  const filter = (v) => {
    session.overviewScope = v
    setScope(v)
  }
  return (
    <>
      {blocked ? (
        <MessageAccessNotice />
      ) : result.error ? (
        <Empty icon={FileQuestion} title="无法读取总览" hint={result.error}>
          <button className="btn" onClick={() => retry((n) => n + 1)}>
            重试
          </button>
        </Empty>
      ) : (
        <div
          className={
            'overview ' +
            (details && current ? 'showDetail' : '') +
            (spaces.length === 1 && current && !q && scope === 'all' ? ' singleSpace' : '')
          }
        >
          <div className="spaceIndex">
            <div className="indexControls">
              {!rotationDemo && (
                <button className="link" onClick={() => go('overview')}>
                  <ArrowLeft size={14} />
                  返回工作台
                </button>
              )}
              <label>
                <Search size={14} />
                <input
                  type="search"
                  aria-label="筛选协作空间"
                  ref={searchInput}
                  aria-keyshortcuts="Control+f Meta+f /"
                  placeholder="空间、成员、文件或最近问答"
                  value={query}
                  onChange={(e) => find(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return
                    if (e.key === 'Escape' && query) {
                      e.preventDefault()
                      find('')
                    }
                    if (e.key === 'ArrowDown' && current) {
                      e.preventDefault()
                      buttons.current.get(current.id)?.focus()
                    }
                  }}
                />
                {query && (
                  <IconButton
                    title="清空筛选"
                    onClick={() => {
                      find('')
                      searchInput.current?.focus()
                    }}
                  >
                    <X size={13} />
                  </IconButton>
                )}
              </label>
              <div
                className="indexTabs pageTabs"
                role="group"
                aria-label="筛选空间状态"
                onKeyDown={stepButtons}
              >
                {groups.map(([id, label, rows]) => (
                  <button key={id} aria-pressed={scope === id} onClick={() => filter(id)}>
                    {label} <span>{result.rows ? rows.length : '–'}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="indexRows" onKeyDown={key}>
              {!result.rows && <Busy text="正在读取协作空间…" />}
              {filtered.map((s) => (
                <button
                  className="indexRow"
                  aria-pressed={s.id === current?.id}
                  key={s.id}
                  ref={(el) => {
                    if (el) buttons.current.set(s.id, el)
                    else buttons.current.delete(s.id)
                  }}
                  onClick={() => {
                    focus(s.id)
                    view(true)
                  }}
                  onFocus={(e) => {
                    if (e.currentTarget.matches(':focus-visible')) focus(s.id)
                  }}
                >
                  <span className="row">
                    {s.memberIds?.length ? <LockKeyhole size={14} /> : <Hash size={15} />}
                    <b className="ell">{s.name}</b>
                    {s.pin && <Pin size={12} />}
                    <span className="grow" />
                    {s.unread > 0 && <small>{s.unread} 未读</small>}
                  </span>
                  {(s.description || s.summary.last?.excerpt || s.refs?.length > 0) && (
                    <span className="ell">
                      {s.description || s.summary.last?.excerpt || s.refs.length + ' 份关联资料'}
                    </span>
                  )}
                  <span className="row">
                    <span className="agentStack">
                      {s.roster.slice(0, 4).map((a) => (
                        <Avatar a={a} key={a.id} size={18} dot={false} />
                      ))}
                    </span>
                    <small>{rosterPresence(s.roster)}</small>
                    <span className="grow" />
                    {s.actions > 0 ? (
                      <em>{s.actions} 项待处理</em>
                    ) : s.summary.follow > 0 ? (
                      <small>{s.summary.follow} 个待答</small>
                    ) : null}
                  </span>
                </button>
              ))}
              {result.rows && !current && (
                <div className="briefNoMatch">
                  <p>
                    {!list.length
                      ? '还没有协作空间'
                      : scope === 'mine' && !q
                        ? '没有需要你处理的空间'
                        : scope === 'unread' && !q
                          ? '没有未读消息'
                          : '没有匹配的空间'}
                  </p>
                  {list.length > 0 && (
                    <button
                      className="btn sm"
                      onClick={() => {
                        find('')
                        filter('all')
                      }}
                    >
                      查看全部空间
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
          {current ? (
            <SpaceDetail key={current.id} entry={current} back={back} />
          ) : result.rows ? (
            <Empty icon={PanelsTopLeft} title="项目总览" hint="选择一个协作空间，查看待办和资料。" />
          ) : null}
        </div>
      )}
    </>
  )
}
