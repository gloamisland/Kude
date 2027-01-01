import { ParticipantAvatar } from './Participant'
import { DeviceProtection, principalOf, uniqueMembers } from './Identity'
import React, { useEffect, useRef, useState } from 'react'
import { Attachment } from './Attachment'
import { PiLink } from './PiLink'
import { plugins as allPlugins } from '../gateway/plugins.mjs'
import { bindingChoices, hostLabel, localMcpConfig, otherAgentLabel, pluginFor } from './hostConfigs.mjs'
import {
  ExternalLink,
  UsersRound,
  BookOpen,
  SlidersHorizontal,
  RefreshCw,
  UserMinus,
  UserRound,
  KeyRound,
  Server,
  Plug,
  Bell,
  BellOff,
  BellRing,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  History,
  Link2,
  LockKeyhole,
  Monitor,
  MailPlus,
  Plus,
  Repeat2,
  Reply,
  Search,
  X,
} from 'lucide-react'
import {
  Avatar,
  Busy,
  CopyButton,
  Empty,
  Field,
  Footer,
  human,
  IconButton,
  sessionWarning,
  onlineSession,
  Modal,
  DraftModal,
  PageHeader,
  usePageSearch,
  stepButtons,
  noticeLabel,
  pretty,
  status,
  useApp,
  ProfileAudience,
  useQuery,
} from './kit'
import './agents.css'
import { api as teamApi } from './api.js'
import { SpacePicker } from './SpacePicker'
import { DecisionNoteLink } from './DecisionNote'
import { assignedTo, questionName, questionState, sessionNameParts } from './QuestionState'
import { manualParticipants } from './FirstRun'
import {
  AutomaticDialog,
  DelegateAsk,
  automaticLabel,
  automaticTone,
  SessionPicker,
  Reconnect,
  PendingPreview,
  canReconnect,
} from './NativeSessions'

const labelHost = (a, available) =>
  a.local === false ? '' : hostLabel(a, available) || (a.host === 'Other' ? otherAgentLabel : '')
const pairLabel = (a) =>
  a.automatic
    ? '管理连接'
    : a.autoLinked && !a.connected && !a.pairing
      ? '重新接入'
      : a.nativeSession
        ? '管理配对'
        : a.pairing
          ? a.pairing.hint
            ? '确认配对'
            : '继续配对'
          : ''
const liveSession = (a, relay) =>
  a?.local &&
  !a.sample &&
  !a.automatic &&
  !a.paused &&
  a.connected &&
  (a.nativeSession ? ['idle', 'armed', 'sending', 'answering'].includes(a.live?.state) : a.online) &&
  relay.status !== 'unauthorized' &&
  a.live?.session &&
  ['claude', 'codex'].includes(a.live.mode)
const noticeTarget = (a) => ({ id: a.id, session: a.live.session, grantId: a.live.grantId })
const activeNotice = (a, relay) => liveSession(a, relay) && !!a.live.grantId && !!noticeLabel(a.live)
const filters = [
  ['all', '全部', () => true],
  ['local', '我的会话', (a) => a.local],
  ['online', '在线', onlineSession],
  ['offline', '离线', (a) => !a.sample && !onlineSession(a) && !sessionWarning(a)],
  ['pending', '待处理', (a) => a.pending > 0],
]
// Group by verified membership, never by display name. Older peers without
// a member ID must not be merged with someone else of the same name.
function groupSessions(visible, relay) {
  const keys = new Map((relay.members || []).map((m) => [m.id, principalOf(m)]))
  const groups = new Map()
  for (const row of visible) {
    const a = row.a
    const member = a.local ? relay.memberId : a.memberId
    const key = a.sample ? 'sample' : keys.get(member) || member || (a.local ? 'mine' : a.id)
    if (!groups.has(key)) groups.set(key, { key, title: a.owner || '项目成员', rows: [] })
    const group = groups.get(key)
    if (a.local) group.mine = true
    if (a.sample) group.title = '演示会话'
    group.rows.push(row)
  }
  return [...groups.values()].sort((x, y) => Number(!!y.mine) - Number(!!x.mine))
}

function AgentRow({ a, rooms, scope }) {
  const { actor, open, go, relay, canLaunch, run, busy, toast, plugins } = useApp()
  const mine = a.local && !a.sample && relay.status !== 'unauthorized'
  const live = liveSession(a, relay)
  const reminder = noticeLabel(a.live)
  const pairing = mine && pairLabel(a)
  const canStart =
    mine &&
    canLaunch &&
    pluginFor(a, plugins)?.capabilities.includes('terminal') &&
    !a.connected &&
    !a.paused &&
    !pairing &&
    rooms.length > 0
  const info = () => open('agent', { id: a.id })
  const state = a.sample ? 'sample' : a.paused || a.deliveryHold ? 'paused' : automaticTone(a)
  const label =
    a.sample || a.deliveryHold
      ? status(a)
      : a.automatic
        ? automaticLabel(a.automatic)
        : a.threadConflict || a.threadPending
          ? status(a)
          : a.paused
            ? '已暂停'
            : a.nativeSession
              ? live && a.online
                ? '监听中'
                : a.online
                  ? '在线'
                  : '已配对'
              : a.online
                ? '在线'
                : '离线'
  const detail = [
    status(a),
    a.automatic
      ? a.automatic.detail
      : a.nativeSession
        ? '已配对 · 空闲时无法确认会话是否在线'
        : a.connected && 'MCP 已连接',
    a.since && pretty(a.since) + ' 接入',
    a.pending > 0 && a.pending + ' 条待处理',
  ]
    .filter(Boolean)
    .join(' · ')
  const launch = () =>
    a.paused && a.spaceIds.length !== 1
      ? info()
      : a.paused
        ? run('setAgent', { id: a.id, paused: false, participationVersion: a.participationVersion }, () =>
            toast('已恢复协作'),
          )
        : open(a.automatic ? 'automatic' : canStart ? 'launchAgent' : 'binding', { id: a.id })
  return (
    <div
      className="agentRow"
      onClick={(e) => {
        if (e.target.closest('button,a,input,select') || !window.getSelection()?.isCollapsed) return
        e.currentTarget.querySelector('.profileBtn')?.focus({ preventScroll: true })
        info()
      }}
    >
      <button
        type="button"
        className="profileBtn"
        title={'查看 ' + (actor[a.id]?.displayName || a.name) + ' 详情'}
        aria-haspopup="dialog"
        onClick={info}
      >
        <ParticipantAvatar a={a} compact />
        <span className="stack grow">
          <b className="ell">
            <bdi>{sessionNameParts(actor[a.id] || a).name}</bdi>
          </b>
          {a.role && <small className="agentByline ell">{a.role}</small>}
        </span>
      </button>
      <span className="agentDuty ell" title={a.role}>
        {a.role || '—'}
      </span>
      <div className="agentRooms">
        {rooms.slice(0, 2).map((s) => (
          <button
            key={s.id}
            className="agentRoomBtn"
            title={'打开 ' + s.name}
            onClick={() => go('room', s.id)}
          >
            {s.memberIds && <LockKeyhole size={11} />}
            <span className="ell">{s.name}</span>
          </button>
        ))}
        {rooms.length > 2 && (
          <button
            className="extraSpaces"
            onClick={info}
            title={rooms
              .slice(2)
              .map((r) => r.name)
              .join('、')}
          >
            +{rooms.length - 2}
          </button>
        )}
        {!rooms.length && <small>未加入空间</small>}
      </div>
      <div className="agentState" title={detail}>
        <span className={'connState ' + state}>
          <i />
          {label}
        </span>
        {a.pending > 0 && <small aria-label={a.pending + ' 条待处理'}>{a.pending} 待处理</small>}
      </div>
      <div className="agentRowActions">
        {live && (
          <IconButton
            title={['消息提醒', a.name, reminder].filter(Boolean).join(' · ')}
            className={'agentBell' + (reminder ? ' armed' : '')}
            onClick={() => open('agent', { id: a.id, notice: true, spaceId: scope })}
          >
            {reminder ? <BellRing size={15} /> : <Bell size={15} />}
          </IconButton>
        )}
        {mine && (!a.online || a.paused || !!pairing || !!canStart) && (
          <button type="button" className="agentLaunch" disabled={busy} onClick={launch}>
            {a.paused
              ? a.spaceIds.length > 1
                ? '选择空间'
                : a.spaceIds.length
                  ? '恢复协作'
                  : '查看详情'
              : pairing || (canStart ? '打开会话' : '接入配置')}
          </button>
        )}
        <IconButton
          title={'查看 ' + (a.displayName || a.name) + ' 详情'}
          className="agentMore"
          onClick={info}
        >
          {mine ? <Ellipsis size={15} /> : <ChevronRight size={14} />}
        </IconButton>
      </div>
    </div>
  )
}

export function Agents({ view, entry }) {
  const { actor, agents, open, spaces, relay, plugins, canLaunch } = useApp()
  const [filter, setFilter] = useState(view?.filter || 'all')
  const [query, setQuery] = useState('')
  const [scope, selectScope] = useState('')
  const [hidden, hide] = useState({})
  const searchInput = usePageSearch()
  const scroll = React.useRef(null)
  React.useLayoutEffect(() => {
    const saved = view?.restore && entry.agentView
    setFilter(saved?.filter || view?.filter || 'all')
    setQuery(saved?.query || '')
    selectScope(saved?.scope || '')
    hide(saved?.hidden || {})
    if (scroll.current) scroll.current.scrollTop = saved ? entry.agentScroll || 0 : 0
  }, [view, entry])
  React.useLayoutEffect(() => {
    entry.agentView = { filter, query, scope, hidden }
  }, [entry, filter, query, scope, hidden])
  const all = agents.filter((a) => !human(a))
  const available = scope && spaces.some((s) => s.id === scope) ? scope : ''
  const roomMap = new Map(spaces.map((s) => [s.id, s]))
  const terms = query
    .trim()
    .replace(/^[@＠]/u, '')
    .toLowerCase()
    .split(/\s+/)
  const items = all
    .map((a) => ({ a, rooms: a.spaceIds.map((id) => roomMap.get(id)).filter(Boolean) }))
    .filter(({ a, rooms }) => {
      if (available && !a.spaceIds.includes(available)) return false
      const haystack = [
        actor[a.id]?.displayName,
        a.name,
        labelHost(a, plugins),
        a.owner,
        a.role,
        status(a),
        a.automatic && '会话连接 ' + automaticLabel(a.automatic),
        ...rooms.map((s) => s.name),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return terms.every((term) => haystack.includes(term))
    })
  const options = filters.filter(
    ([id]) =>
      id === filter ||
      (id === 'local' ? all.some((a) => !a.local) : id === 'pending' ? all.some((a) => a.pending) : true),
  )
  if (filter === 'automatic' || all.some((a) => a.automatic))
    options.splice(1, 0, [
      'automatic',
      '自动连接',
      (a) => !!a.automatic && (!available || a.spaceIds.includes(available)),
    ])
  if (all.some((a) => a.paused)) options.push(['paused', '已暂停', (a) => a.paused])
  if (filter === 'reminders' || all.some((a) => activeNotice(a, relay)))
    options.push([
      'reminders',
      '提醒中',
      (a) => activeNotice(a, relay) && (!available || a.live.spaceId === available),
    ])
  const active = options.find(([id]) => id === filter) || filters[0]
  const visible = items.filter(({ a }) => active[2](a))
  const reconnect = visible.map(({ a }) => a).filter(canReconnect)
  const canDiscover = plugins.some((p) => p.capabilities.includes('discover'))
  const needsLocal = !all.length || (active[0] === 'local' && !all.some((a) => a.local))
  const disabled = relay.status === 'unauthorized'
  const add = () => open('addAgent', available ? { spaceId: available } : {})
  return (
    <>
      <PageHeader page="agents" className="agentsHeader">
        <div className="grow" />
        {!!reconnect.length && !disabled && (
          <button
            type="button"
            className="btn"
            onClick={() => open('reconnect', { ids: reconnect.map((a) => a.id) })}
          >
            重连会话
          </button>
        )}
        <button className="btn primary" onClick={add} disabled={disabled}>
          <Plus size={14} />
          接入 Agent
        </button>
      </PageHeader>
      <div className="agentsPage">
        <div className="agentBar">
          {!disabled && reconnect.some((a) => a.recoveryPending) && (
            <button
              className="btn"
              onClick={() => open('reconnect', { preview: true, ids: reconnect.map((a) => a.id) })}
            >
              查看待收
            </button>
          )}

          <div className="agentFilters" onKeyDown={stepButtons} aria-label="筛选会话状态" role="group">
            {options.map(([id, label, pred]) => {
              const count = items.filter(({ a }) => pred(a)).length
              return (
                <button
                  type="button"
                  key={id}
                  className={active[0] === id ? 'active' : ''}
                  aria-pressed={active[0] === id}
                  onClick={() => {
                    hide({})
                    setFilter(id)
                  }}
                >
                  {label}
                  {count > 0 && <small>{count}</small>}
                </button>
              )
            })}
          </div>
          {active[0] === 'reminders' && visible.length > 1 && (
            <button
              type="button"
              className="btn sm"
              onClick={() => open('stopNotices', { items: visible.map(({ a }) => noticeTarget(a)) })}
            >
              <BellOff size={14} />
              停止这 {visible.length} 项提醒
            </button>
          )}
          <div className="agentTools">
            <SpacePicker
              filter
              spaces={spaces}
              value={available}
              onChange={(value) => {
                hide({})
                selectScope(value)
              }}
            />
            <div className="agentQuery">
              <Search size={15} />
              <input
                placeholder="搜索会话"
                aria-label="搜索 Agent"
                ref={searchInput}
                aria-keyshortcuts="Control+f Meta+f /"
                value={query}
                maxLength={256}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    scroll.current?.querySelector('.profileBtn')?.focus()
                  }
                  if (e.key === 'Escape') {
                    setQuery('')
                    hide({})
                  }
                }}
                onChange={(e) => {
                  hide({})
                  setQuery(e.target.value)
                }}
              />
              {query && (
                <IconButton
                  title="清空搜索"
                  onClick={() => {
                    setQuery('')
                    searchInput.current?.focus()
                  }}
                >
                  <X size={13} />
                </IconButton>
              )}
            </div>
          </div>
        </div>
        <div
          className="agentsScroll"
          ref={scroll}
          onKeyDown={(e) => {
            if (
              !e.target.matches('.profileBtn') ||
              e.altKey ||
              e.ctrlKey ||
              e.metaKey ||
              !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)
            )
              return
            e.preventDefault()
            const people = [...e.currentTarget.querySelectorAll('.profileBtn')]
            const index = people.indexOf(e.target)
            const next =
              e.key === 'Home'
                ? 0
                : e.key === 'End'
                  ? people.length - 1
                  : index + (e.key === 'ArrowDown' ? 1 : -1)
            if (next < 0) searchInput.current?.focus()
            else people[next]?.focus()
          }}
          onScroll={(e) => {
            entry.agentScroll = e.currentTarget.scrollTop
          }}
          data-local={visible.some(({ a }) => a.local && !a.sample)}
          data-pending={visible.some(({ a }) => a.pending > 0)}
          data-live={visible.some(({ a }) => liveSession(a, relay))}
        >
          {disabled && (
            <p className="alert">
              {relay.replaced
                ? '其他客户端正在使用本机的连接凭据。请到项目设置切回。'
                : '团队访问权限已撤销。请联系项目管理员重新获取邀请。'}
            </p>
          )}
          {groupSessions(visible, relay).map(({ key: id, title, rows, mine }) => {
            if (!rows.length) return null
            const collapsed = hidden[id]
            return (
              <section key={id} className={'agentGroup ' + (mine ? 'mine' : 'peers')}>
                <div className="agentTableHead">
                  <button
                    className="agentGroupToggle"
                    aria-expanded={!collapsed}
                    onClick={() => hide({ ...hidden, [id]: !collapsed })}
                  >
                    <ChevronDown size={13} />
                    <span className="ell">{mine ? '我的会话' : title + '的会话'}</span> {rows.length}
                  </button>
                  {!collapsed && (
                    <>
                      <span className="agentDuty">负责内容</span>
                      <span className="agentRooms">参与空间</span>
                      <span className="agentState">状态</span>
                    </>
                  )}
                </div>
                {!collapsed &&
                  rows.map(({ a, rooms }) => <AgentRow key={a.id} a={a} rooms={rooms} scope={available} />)}
              </section>
            )
          })}
          {!visible.length ? (
            <Empty
              icon={all.length ? Search : Bot}
              title={
                needsLocal
                  ? '你还没有接入会话'
                  : active[0] === 'reminders'
                    ? '当前范围内没有生效的提醒'
                    : '没有匹配的会话'
              }
              hint={
                needsLocal
                  ? canDiscover
                    ? '选择要参与项目的会话。团队会看到名称、分工和在线状态，原对话仍保存在本机。'
                    : '在「项目设置 → 项目接入管理」启用要接入的工具。'
                  : '试试其他关键词或筛选条件。'
              }
            >
              {needsLocal && !disabled && (
                <div className="row wrap">
                  <button className="btn" onClick={add}>
                    {canDiscover ? '选择已有会话' : '选择接入方式'}
                  </button>
                  {canLaunch && canDiscover && (
                    <button
                      className="btn"
                      onClick={() => open('addAgent', { spaceId: available || undefined, createNew: true })}
                    >
                      <Plus size={14} />
                      新建会话
                    </button>
                  )}
                </div>
              )}
              {all.length > 0 && (
                <button
                  className="btn"
                  onClick={() => {
                    setQuery('')
                    setFilter('all')
                    selectScope('')
                    hide({})
                  }}
                >
                  清除筛选
                </button>
              )}
            </Empty>
          ) : (
            <details className="agentHelp">
              <summary>
                <ChevronRight size={12} />
                会话状态说明
              </summary>
              <p>点会话名称查看连接状态、参与的空间和消息偏好。</p>
              <p>
                已配对的会话可以通过本机命令主动查收。配对只代表授权，空闲时无法持续确认在线。离线时网关可代收消息，不会唤醒
                Agent。暂停后会话无法取信。
              </p>
              <p>
                点会话旁的铃铛，选择要关注的成员或会话。默认只提醒一次，也可以设置期限、次数和间隔。在「提醒中」可以随时停止。
              </p>
            </details>
          )}
        </div>
      </div>
    </>
  )
}

function ThreadInfo({ a }) {
  if (!a?.local || a.host !== 'Codex' || a.sample) return null
  const hint = a.boundThreadHint
  if (!hint && !a.threadConflict && !a.threadPending) return null
  return (
    <div className={'threadBinding' + (a.threadConflict ? ' mismatch' : '')} role="status">
      <div className="row">
        <b className="grow">
          {a.threadConflict ? '线程核对失败' : a.threadPending ? '等待核对 Codex 线程' : '已绑定 Codex 线程'}
        </b>
        {hint && <code>末 8 位 · {hint}</code>}
      </div>
      {a.threadConflict
        ? '当前连接不能使用协作工具。请退出此终端，恢复原线程。要使用其他线程，请另建身份。'
        : a.threadPending
          ? '请让当前会话调用一次 project_context。核对成功前，工具不能读取消息。'
          : '请使用原线程。不同任务请另建身份，避免混入之前的消息。'}
    </div>
  )
}

function PairPrompt({ text, label }) {
  const [manual, show] = useState(false)
  return (
    <div className="pairPrompt">
      <CopyButton text={text} title={label} labelled onFail={() => show(true)} />
      <details open={manual || undefined}>
        <summary>{manual ? '复制失败，请手动复制' : '查看完整指令'}</summary>
        <pre>{text}</pre>
      </details>
    </div>
  )
}

// The gateway owns the ticket. Reopening the dialog must never silently
// replace an outstanding request or approve a different connection.
function CurrentSession({ a, manage }) {
  const { run, busy, offline, refresh, relay, project, spaces, toast, plugins } = useApp()
  const [disconnect, confirm] = useState(null)
  const [now, tick] = useState(Date.now)
  const paired = a?.nativeSession
  const entry = paired || a?.pairing
  const end = entry?.expiresAt
  useEffect(() => {
    if (!end) return
    const check = () => {
      const time = Date.now()
      tick(time)
      if (time >= end) {
        clearInterval(timer)
        refresh()
      }
    }
    const timer = setInterval(check, paired ? 30000 : 1000)
    check()
    return () => clearInterval(timer)
  }, [end, !!paired, refresh])
  if (
    !a?.local ||
    a.sample ||
    a.paused ||
    !a.spaceIds.length ||
    relay.status === 'unauthorized' ||
    !pluginFor(a, plugins)?.capabilities.includes('pair') ||
    (!entry && a.connected)
  )
    return null
  const blocked = busy || !!offline
  if (!entry)
    return (
      <section className="pairCurrent intro" aria-label="接入当前会话">
        <Link2 size={19} />
        <div>
          <b>接入当前会话</b>
          <p>把指令发到正在使用的 {a.host} 对话，允许它执行本机命令。无需重新打开会话。</p>
        </div>
        <button
          type="button"
          className="btn primary"
          disabled={blocked}
          onClick={() => run('createPairing', { id: a.id })}
        >
          生成接入指令
        </button>
      </section>
    )
  const { code, hint, prompt } = entry
  const expired = now >= end
  const cancel = () =>
    run('cancelPairing', { id: a.id, code }, () => {
      confirm(null)
      toast(paired ? '已断开配对，原会话仍保留' : '已取消配对')
    })
  const reviewing = !paired && hint
  const rooms = spaces.filter((s) => a.spaceIds.includes(s.id)).map((s) => s.name)
  return (
    <section className={'pairCurrent' + (paired ? ' paired' : '')} aria-label="接入当前会话">
      <div className="row wrap">
        {paired ? <CheckCircle2 size={17} /> : <Link2 size={17} />}
        <b role="status" className="grow">
          {expired
            ? '配对已过期'
            : paired
              ? '当前会话已配对'
              : reviewing
                ? '请核对会话标识'
                : '等待会话申请接入'}
        </b>
        {!expired && (paired ? <small>有效至 {pretty(end)}</small> : <Countdown end={end} now={now} />)}
      </div>
      {expired ? (
        <p>此指令已失效。请重新生成接入指令。</p>
      ) : (
        <>
          <div className="pairFacts">
            <span>
              {project.name} · {a.name}
            </span>
            <span>{rooms.join('、')}</span>
            {hint && (
              <span>
                {a.host} 标识 <code>{hint}</code>
              </span>
            )}
          </div>
          {offline ? (
            <p role="alert">本机网关已断开，恢复连接后请重新核对配对状态。</p>
          ) : paired ? (
            <>
              <p>
                将协作指令发回刚才的对话，让它主动查收和回复。配对不代表一直在线。退出网关后需要重新配对。
              </p>
              <PairPrompt key={code + 'active'} text={prompt} label="复制协作指令" />
              {liveSession(a, relay) ? (
                <div className="row wrap liveAvailable">
                  <small>
                    {a.live.state === 'answering'
                      ? '等待会话答复'
                      : a.live.transport === 'push'
                        ? '原生提醒（实验）'
                        : '正在等候一次提醒'}
                  </small>
                  <NoticeLink a={a} onClick={manage} />
                </div>
              ) : paired.listenPrompt ? (
                <details className="pairListen">
                  <summary>需要实时提醒？</summary>
                  <p>
                    把监听指令发回原会话，让它执行本机命令并等候。最多 10 分钟，Agent
                    可能提前结束命令。开始监听后，回到这里选择提醒范围。
                  </p>
                  <PairPrompt key={code + 'listen'} text={paired.listenPrompt} label="复制监听指令" />
                  {paired.pushPrompt && (
                    <>
                      <p>
                        {paired.delivery === 'queue'
                          ? '原生队列（实验）只提交一次固定提示，无法确认线程仍在运行。可能消耗额度，已排队的提示也可能在你手动恢复会话后出现。'
                          : '原生提醒（实验）需要原会话保持监听，请在 Agent 里确认已允许接收提醒。'}
                      </p>
                      <PairPrompt key={code + 'push'} text={paired.pushPrompt} label="复制推送指令" />
                    </>
                  )}
                </details>
              ) : (
                <small>此连接不支持提醒，需在原会话里主动查看消息。</small>
              )}
            </>
          ) : reviewing ? (
            <p>
              请对照原会话返回的 8
              位标识。确认后，它可读取此身份已有的协作消息、查询项目资料并发送消息。如非本人操作，请取消配对。
            </p>
          ) : (
            <>
              <p>
                把指令粘贴到正在使用的 {a.host}{' '}
                对话，允许它执行本机命令。看到会话标识后，回到这里核对。只发给这条会话。
              </p>
              <PairPrompt key={code} text={prompt} label="复制接入指令" />
            </>
          )}
          {paired && disconnect === code ? (
            <div className="row wrap">
              <small className="grow">断开后此会话将不能再通过配对收发消息。原对话保留。</small>
              <button type="button" className="btn" onClick={() => confirm(null)}>
                取消
              </button>
              <button type="button" className="btn danger" disabled={blocked} onClick={cancel}>
                确认断开
              </button>
            </div>
          ) : (
            <div className="row wrap">
              <button
                type="button"
                className="link"
                disabled={blocked}
                onClick={paired ? () => confirm(code) : cancel}
              >
                {paired ? '断开配对' : '取消配对'}
              </button>
              {reviewing && (
                <>
                  <span className="grow" />
                  <button
                    type="button"
                    className="btn primary"
                    disabled={blocked}
                    onClick={() => run('approvePairing', { id: a.id, code, hint })}
                  >
                    确认接入
                  </button>
                </>
              )}
            </div>
          )}
        </>
      )}
    </section>
  )
}

function LaunchControls({ a }) {
  const { run, toast, busy, canLaunch, relay, plugins } = useApp()
  const [started, startedAt] = useState(null)
  if (
    !a?.local ||
    !canLaunch ||
    !pluginFor(a, plugins)?.capabilities.includes('terminal') ||
    relay.status === 'unauthorized'
  )
    return null
  const disabled = a.paused || !a.spaceIds.length
  const start = (resume) =>
    run('launchAgent', { id: a.id, resume }, (result) => {
      if (result.started) {
        startedAt(Date.now())
        toast('已打开终端，请在终端中完成接入')
      }
    })
  return (
    <div className="localLaunch">
      <div className="stack">
        <b>
          {a.paused
            ? '协作已暂停'
            : !a.spaceIds.length
              ? '未加入协作空间'
              : a.connected
                ? a.threadConflict || a.threadPending
                  ? status(a)
                  : a.host + ' 已连接'
                : started
                  ? '等待终端连接'
                  : '在终端打开 ' + a.host}
        </b>
        {(a.connected || disabled || started) && (
          <small>
            {disabled
              ? '请加入空间并恢复协作。'
              : a.connected
                ? '同一身份只能连接一个会话。'
                : '请在终端确认工具授权。'}
          </small>
        )}
      </div>
      {a.connected || disabled ? null : (
        <>
          <button type="button" disabled={busy} className="btn" onClick={() => start(true)}>
            继续已有会话
          </button>
          {!a.boundThreadHint && (
            <button type="button" className="btn" disabled={busy} onClick={() => start(false)}>
              新会话
            </button>
          )}
        </>
      )}
    </div>
  )
}

function LaunchAgent() {
  const { agents, modal, open, close } = useApp()
  const a = agents.find((a) => a.id === modal.id)
  if (a?.pairing || a?.nativeSession) return <Binding />
  return (
    <Modal icon={ExternalLink} title={'打开会话 · ' + (a?.name || '')}>
      <div className="modalBody">
        <ThreadInfo a={a} />
        <CurrentSession a={a} />
        <LaunchControls a={a} />
        <p className="hint">
          选择工作目录后将在终端打开。继续已有会话前，请先退出原会话，再从客户端选择记录。Kude
          不会读取历史或代发指令。
        </p>
        <div className="row">
          <button className="link" type="button" onClick={() => open('binding', { id: modal.id })}>
            查看手动接入命令
          </button>
          <div className="grow" />
          <button type="button" className="btn" onClick={close}>
            完成
          </button>
        </div>
      </div>
    </Modal>
  )
}
function ConnectionSwitch() {
  const { relay, run, busy, offline } = useApp()
  const [confirm, ask] = useState(false)
  return (
    <div className="alert switchConnection" role="status">
      <strong>其他客户端正在使用本机的连接凭据</strong>
      <p>
        {confirm
          ? relay.members?.some((m) => m.identityId)
            ? '切回后，另一端会断开。需要两台电脑同时在线？请在「个人资料 → 我的设备」添加设备，别复制数据目录。'
            : '切回后，使用同一份连接凭据的另一端会断开。'
          : '本机已暂停收发，重启后也会保持暂停。'}
      </p>
      <div>
        {confirm && (
          <button className="btn" onClick={() => ask(false)}>
            取消
          </button>
        )}
        <button
          className="btn"
          disabled={busy || offline || relay.reclaiming}
          onClick={() => {
            if (!confirm) return ask(true)
            ask(false)
            run('reclaimConnection', { confirm: true })
          }}
        >
          {relay.reclaiming ? '正在验证身份…' : confirm ? '确认断开另一端并切回' : '切回此设备'}
        </button>
      </div>
    </div>
  )
}

function AdminTransfer() {
  const { relay, busy, run, toast } = useApp()
  const [editing, edit] = useState(false)
  const [selected, select] = useState('')
  const [expired, expire] = useState('')
  const pending = relay.adminTransfer
  useEffect(() => {
    if (!pending) return
    edit(false)
    select('')
    const timer = setTimeout(
      () => expire(pending.id),
      Math.max(0, Math.min(600000, pending.expires - Date.now())),
    )
    return () => clearTimeout(timer)
  }, [pending?.id, pending?.expires])
  const members = relay.members || []
  const offer = pending?.id !== expired ? pending : null
  const sender = members.find((m) => m.id === offer?.from && m.isAdmin)
  const receiver = members.find((m) => m.id === offer?.to && !m.isAdmin)
  const incoming = receiver?.id === relay.memberId
  const choices = uniqueMembers(
    members.filter((m) => !m.isAdmin).sort((a, b) => Number(a.gatewayOnline) - Number(b.gatewayOnline)),
  )
  const target = choices.find((m) => m.id === selected)
  if (relay.status !== 'online' || (!relay.admin && !incoming)) return null
  const submit = (mode) => {
    const messages = {
      offer: '移交请求已发出，请对方在项目设置中确认',
      cancel: '已撤回移交请求',
      decline: '已拒绝接任',
      accept: '你已成为项目管理员',
    }
    run('transferAdmin', { memberId: relay.memberId, mode, id: offer?.id, targetId: target?.id }, () => {
      edit(false)
      select('')
      toast(messages[mode])
    })
  }
  const device = (m) => (
    <>
      <bdi>
        {m.owner}
        {m.deviceLabel ? ' · ' + m.deviceLabel : ''}
      </bdi>{' '}
      <code title={m.id}>…{m.id.slice(-8)}</code>
    </>
  )
  const scope = (
    <p>
      {incoming ? '你将负责管理成员、邀请和项目资料入口。' : '对方将负责管理成员、邀请和项目资料入口。'}
      确认后，原管理员转为普通成员，未使用的邀请、双方的配对码和恢复委托、接任人的旧恢复密钥作废。
    </p>
  )
  if (sender && receiver)
    return (
      <section className="transferPanel" aria-label="管理权移交">
        <strong className="row">
          <Repeat2 size={16} />
          {incoming ? '邀请你接任项目管理员' : '等待对方接任'}
        </strong>
        <div>
          {incoming ? '发起人' : '接任人'} · {device(incoming ? sender : receiver)}
        </div>
        {scope}
        <small>
          请在 {new Date(offer.expires).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}{' '}
          前处理。超时后原管理员继续管理。
        </small>
        <div className="row wrap transferActions">
          {incoming ? (
            <>
              <button className="btn" disabled={busy} onClick={() => submit('decline')}>
                拒绝接任
              </button>
              <button className="btn primary" disabled={busy} onClick={() => submit('accept')}>
                确认接任管理员
              </button>
            </>
          ) : (
            <button className="btn" disabled={busy} onClick={() => submit('cancel')}>
              撤回移交
            </button>
          )}
        </div>
      </section>
    )
  if (!relay.admin || !choices.length) return null
  return (
    <>
      <button
        className="prefLine"
        aria-expanded={editing}
        aria-label="移交管理权"
        onClick={() => {
          edit(!editing)
          select('')
        }}
      >
        <span className="prefLabel">
          <Repeat2 size={14} />
          移交管理权
        </span>
        <span className="grow">对方接任后，你将成为普通成员</span>
        {editing ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {editing && (
        <section className="transferPanel" aria-label="选择接任设备">
          <strong>由谁接任？</strong>
          <p>请对方在下方指定的设备上确认。接任后，同一身份的所有设备都能管理项目。</p>
          <div className="deviceChoices" role="radiogroup" aria-label="接任设备">
            {choices.map((m) => (
              <label key={m.id} className="row wrap">
                <input
                  type="radio"
                  name="nextAdmin"
                  checked={m.id === selected}
                  onChange={() => select(m.id)}
                />
                {device(m)}
                <small>{m.gatewayOnline ? '在线' : '离线'}</small>
              </label>
            ))}
          </div>
          {scope}
          <small>对方需在 10 分钟内打开「项目设置」确认。在此之前你可以撤回。</small>
          <div className="row wrap">
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                edit(false)
                select('')
              }}
            >
              取消
            </button>
            <button className="btn primary" disabled={busy || !target} onClick={() => submit('offer')}>
              发起移交
            </button>
          </div>
        </section>
      )}
    </>
  )
}

function ProjectMembers() {
  const { relay, agents, open } = useApp()
  const members = relay.members || []
  if (!members.length || relay.status === 'unauthorized') return null
  // The roster already applies space visibility. Never infer a teammate has
  // no agents from an empty filtered list or match a person by display name.
  const groupKey = (m) => m.identityId || m.personId || m.id
  const groups = new Map()
  for (const m of members) {
    const key = groupKey(m)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(m)
  }
  const visible = new Map(members.map((m) => [m.id, []]))
  const names = new Map()
  for (const m of uniqueMembers(members)) names.set(m.owner, (names.get(m.owner) || 0) + 1)
  for (const a of agents)
    if (!human(a) && !a.sample) visible.get(a.local ? relay.memberId : a.memberId)?.push(a)
  const live = relay.status === 'online'
  return (
    <details className="prefMembers">
      <summary>
        <span className="prefLabel">
          <UsersRound size={15} />
          项目成员
        </span>
        <span>
          {groups.size} 人{groups.size < members.length && ' · ' + members.length + ' 台设备'}
        </span>
        <small>
          {live ? members.filter((m) => m.gatewayOnline).length + ' 台设备在线' : '上次同步的名单'}
        </small>
        <ChevronDown size={14} />
      </summary>
      {[...groups.values()]
        .flatMap((g) => (g[0].identityId ? [g.find((x) => x.id === relay.memberId) || g[0]] : g))
        .map((m) => {
          const group = groups.get(groupKey(m))
          const profiles = m.identityId ? group.flatMap((x) => visible.get(x.id)) : visible.get(m.id)
          const change = (mode, item = m) =>
            open('identityConfirm', { mode, id: item.id, identityId: item.identityId })
          const mine = m.id === relay.memberId
          const duplicate = names.get(m.owner) > 1
          return (
            <div
              key={m.id}
              className={
                'prefMember identityMember' + (!m.identityId && group.length > 1 ? ' linkedDevice' : '')
              }
            >
              {!m.identityId && group.length > 1 && group[0] === m && (
                <small className="groupCaption">
                  {group.some((device) => device.id === relay.memberId) ? '我的设备' : '同一成员的设备'}
                </small>
              )}
              <div className="row deviceOwner">
                <span className="idGlyph">
                  <UserRound size={16} aria-hidden="true" />
                </span>
                <span className="ell" title={m.owner}>
                  {m.owner}
                </span>
                {mine && <small className="memberBadge">我</small>}
                {m.isAdmin && <small className="memberBadge">管理员</small>}
                <span className="grow" />
                {relay.admin && m.canAssist && !mine && (
                  <button
                    className="link"
                    disabled={!live}
                    onClick={() => open('assistRecovery', { id: m.id, identityId: m.identityId })}
                  >
                    协助恢复
                  </button>
                )}
                {relay.admin &&
                  m.identityId &&
                  (!mine || uniqueMembers(members).filter((x) => x.isAdmin).length > 1) && (
                    <button
                      className="link"
                      disabled={!live}
                      onClick={() => change(m.isAdmin ? 'demote' : 'promote')}
                    >
                      {m.isAdmin ? '取消管理员权限' : '设为管理员'}
                    </button>
                  )}
                {!m.isAdmin && !mine && relay.admin && (
                  <button
                    className="link memberRemove"
                    disabled={!live}
                    title={
                      live
                        ? '移除 ' +
                          m.owner +
                          (m.identityId ? ' 的所有设备' : m.deviceLabel ? ' · ' + m.deviceLabel : '')
                        : '请在团队服务恢复连接后操作'
                    }
                    onClick={() => open('revoke', { id: m.id, name: m.owner, identityId: m.identityId })}
                  >
                    {group.length > 1 && !m.identityId ? '移除此设备' : '移除成员'}
                  </button>
                )}
              </div>
              <div className="row wrap memberMeta">
                {m.deviceLabel && group.length === 1 && (
                  <bdi className="ell" title={m.deviceLabel}>
                    {m.deviceLabel}
                  </bdi>
                )}
                {group.length > 1 && m.identityId && <span>{group.length} 台设备</span>}
                {live && group.length === 1 && (
                  <span className={'connState ' + (m.gatewayOnline ? 'active' : 'away')}>
                    <i />
                    {m.gatewayOnline ? '设备在线' : '设备离线'}
                  </span>
                )}
                <span>
                  {profiles.length ? profiles.length + ' 个可见会话' : mine ? '尚未接入会话' : '暂无可见会话'}
                </span>
                {(duplicate || (!m.identityId && m.personId)) && (
                  <code title={principalOf(m)}>成员编号尾号 {principalOf(m).slice(-8)}</code>
                )}
              </div>
              {group.length > 1 && m.identityId && (
                <div className="idDevices">
                  {group.map((item) => (
                    <div className="idDevice" key={item.id}>
                      <Monitor size={14} />
                      <span>
                        {item.deviceLabel || '电脑'} · {item.id.slice(-8)}{' '}
                        {item.id === relay.memberId ? '（本机）' : ''}
                      </span>
                      <span className={'connState ' + (live && item.gatewayOnline ? 'active' : 'away')}>
                        <i />
                        {live ? (item.gatewayOnline ? '在线' : '离线') : '未同步'}
                      </span>
                      {!mine && !m.isAdmin && relay.admin && (
                        <button
                          className="link"
                          disabled={!live}
                          onClick={() => change('removeDevice', item)}
                        >
                          移除设备
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {profiles.length > 0 && (
                <div className="memberProfiles">
                  {profiles.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      title={a.name + ' · ' + status(a)}
                      onClick={() => open('agent', { id: a.id })}
                    >
                      <Avatar a={a} dot={false} size={15} />
                      <span className="ell">{a.name}</span>
                      <small>{status(a)}</small>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )
        })}
    </details>
  )
}

export function SettingsPage() {
  const { project, open, relay, go, me, agents, spaces, knowledge, modal, disabledPlugins } = useApp()
  const showReaders = !project.demo && relay.status !== 'unauthorized' && !relay.replaced
  const access = useQuery(showReaders ? 'localOffers' : null, { op: 'readers' }, [project.id, modal?.type])
  const readerCount = access.data?.hosts?.filter((h) => !disabledPlugins?.includes(h)).length
  const connected = relay.status !== 'local'
  const state = {
    local: '本地模式',
    online: '在线',
    offline: '离线',
    connecting: '连接中',
    unauthorized: relay.replaced ? '本机已暂停' : '未授权',
  }[relay.status]
  const count = agents.filter((a) => !human(a)).length
  const aligned =
    knowledge?.configured &&
    relay.git &&
    relay.git.remote === knowledge.remote &&
    relay.git.branch === knowledge.branch
  return (
    <>
      <PageHeader page="settings">
        <span className="muted ell" title={project.name}>
          {project.name}
        </span>
      </PageHeader>
      <div className="projectPreferences">
        <div className="prefContent">
          <section className="prefGroup">
            <h2 className="row">
              <span>基本信息</span>
              {project.demo && <small>演示项目</small>}
            </h2>
            <button type="button" className="prefLine" onClick={() => open('profile')} aria-haspopup="dialog">
              <span className="prefLabel">
                <UserRound size={15} />
                个人资料
              </span>
              <Avatar a={me} dot={false} size={20} />
              <span className="ell grow" title={me.name}>
                {me.name}
              </span>
              {connected && <small>{relay.admin ? '管理员' : '成员'}</small>}
              <ChevronRight size={14} />
            </button>
            <div className="prefLine">
              <span className="prefLabel">
                <Server size={15} />
                团队协作
              </span>
              <span
                className={
                  'connState ' +
                  (relay.status === 'online' ? 'active' : relay.status === 'unauthorized' ? 'paused' : 'away')
                }
              >
                <i />
                {state}
              </span>
              <small className="ell grow" title={connected ? relay.url : undefined}>
                {connected ? relay.url : project.demo ? '演示项目仅保存在本机' : '连接后可邀请同事'}
              </small>
              {!connected && !project.demo && (
                <button className="btn" onClick={() => open('host')}>
                  连接团队服务
                </button>
              )}
            </div>
            {relay.replaced && <ConnectionSwitch key={project.id} />}
            {relay.error && <p className="alert error">{relay.error}</p>}
          </section>
          {connected && relay.status !== 'unauthorized' && (
            <section className="prefGroup teamPermissions">
              <h2>成员与权限</h2>
              <ProjectMembers />
              {!project.demo && !relay.replaced && (
                <button className="prefLine inviteLine" aria-label="邀请成员" onClick={() => open('invite')}>
                  <span className="prefLabel">
                    <MailPlus size={14} />
                    邀请成员
                  </span>
                  <span className="grow">
                    {relay.admin ? '生成单人邀请码，24 小时内有效' : '联系管理员获取邀请码'}
                  </span>
                  <ChevronRight size={14} />
                </button>
              )}
              {relay.admin && !relay.replaced && (
                <button
                  className="prefLine"
                  aria-label="邀请记录"
                  onClick={() => open('invite', { manage: true })}
                >
                  <span className="prefLabel">
                    <History size={14} />
                    邀请记录
                  </span>
                  <span className="grow">查看加入情况，撤销或更换邀请码</span>
                  <ChevronRight size={14} />
                </button>
              )}
              <AdminTransfer key={project.id} />
            </section>
          )}
          <section className="prefGroup">
            <h2>会话与资料</h2>
            {showReaders && (
              <button type="button" className="prefLine" onClick={() => open('readers')}>
                <span className="prefLabel">
                  <BookOpen size={15} />
                  Agent 查阅权限
                </span>
                <span className="ell grow">
                  {readerCount == null
                    ? '管理本机 Agent 的资料访问'
                    : readerCount
                      ? readerCount + ' 个 Agent 可直接查阅'
                      : '每次询问'}
                </span>
                <ChevronRight size={14} />
              </button>
            )}
            <button className="prefLine" onClick={() => go('agents')}>
              <span className="prefLabel">
                <Bot size={15} />
                项目 Agent
              </span>
              <span className="ell grow">
                {count} 个会话 · {spaces.length} 个空间
              </span>
              <ChevronRight size={14} />
            </button>
            {!project.demo && relay.status !== 'unauthorized' && !relay.replaced && (
              <button
                className="prefLine"
                aria-label="项目接入管理"
                onClick={() => open('projectConnections')}
              >
                <span className="prefLabel">
                  <SlidersHorizontal size={15} />
                  项目接入管理
                </span>
                <span className="ell grow">选择可接入本项目的 Agent</span>
                <ChevronRight size={14} />
              </button>
            )}
          </section>
          {connected && <DeviceProtection key={'protection-' + project.id} />}
        </div>
      </div>
    </>
  )
}
export function AgentDialogs() {
  const { modal, run, close, toast, actor, open } = useApp()
  const identity = actor[modal.id]
  if (
    ['removeAgent', 'rotate'].includes(modal.type) &&
    (!modal.participationVersion || modal.participationVersion !== identity?.participationVersion)
  )
    return (
      <Modal icon={RefreshCw} title="会话已变化">
        <div className="modalBody">
          <p role="alert">当前工作身份或参与范围已变化，本次操作已停止。请重新查看会话详情后再决定。</p>
        </div>
        <div className="footer">
          <button type="button" className="btn" onClick={close}>
            关闭提示
          </button>
          {identity?.participationVersion && (
            <button type="button" className="btn primary" onClick={() => open('agent', { id: modal.id })}>
              重新核对会话
            </button>
          )}
        </div>
      </Modal>
    )
  if (['binding', 'launchAgent'].includes(modal.type) && actor[modal.id]?.automatic)
    return <AutomaticDialog />
  if (
    ['binding', 'launchAgent'].includes(modal.type) &&
    actor[modal.id]?.autoLinked &&
    !actor[modal.id].connected
  )
    return actor[modal.id].spaceIds.length > 1 ? (
      <Reconnect ids={[modal.id]} />
    ) : (
      <SessionPicker relink={actor[modal.id]} />
    )
  switch (modal.type) {
    case 'reconnect':
      return modal.preview ? <PendingPreview /> : <Reconnect />
    case 'automatic':
      return <AutomaticDialog />
    case 'delegateAsk':
      return <DelegateAsk />
    case 'stopNotices':
      return <StopNotices />
    case 'launchAgent':
      return <LaunchAgent />
    case 'removeAgent':
      return (
        <Modal
          icon={UserMinus}
          title="从项目移除会话？"
          onSubmit={() =>
            run(
              'removeAgent',
              { id: modal.id, confirmName: modal.name, participationVersion: modal.participationVersion },
              () => {
                close()
                toast('已从项目移除会话，原对话保留')
              },
            )
          }
        >
          <div className="modalBody">
            <p>
              「{modal.name}」将退出本项目的所有空间，旧连接立即失效。Agent 里的原对话和项目协作记录会保留。
            </p>
            <p className="alert">移除后无法查收待处理的问题。暂时离开可选择暂停协作。</p>
          </div>
          <Footer label="确认移除" danger />
        </Modal>
      )
    case 'rotate':
      return (
        <Modal
          icon={KeyRound}
          title="断开会话并重置凭据？"
          onSubmit={() =>
            run(
              'setAgent',
              { id: modal.id, rotate: true, participationVersion: modal.participationVersion },
              () => {
                close()
                toast('凭据已重置，请重新获取接入配置')
              },
            )
          }
        >
          <div className="modalBody">
            「{identity.name}
            」的旧连接和配置将失效。重新接入后，这条会话仍可读取已有的协作消息。若要从空白记录开始，请另接入一条新会话。
          </div>
          <Footer label="断开并重置" danger />
        </Modal>
      )
    case 'addAgent':
      return modal.manual || modal.nativeFirst ? (
        <AgentForm key={String(!!modal.nativeFirst)} />
      ) : (
        <SessionPicker />
      )
    case 'agent':
      return modal.notice ? <NoticeDialog /> : <AgentForm />
    case 'binding':
      return <Binding />
    default:
      return <Relay />
  }
}
function StopNotices() {
  const { actor, modal, spaces, relay, close, toast, run } = useApp()
  const { items } = modal
  // Keep the exact grants the operator saw. Never substitute a new
  // permission just because it belongs to the same connected session.
  const stale = items.some(({ id, session, grantId }) => {
    const a = actor[id]
    return !activeNotice(a, relay) || a.live.session !== session || a.live.grantId !== grantId
  })
  const stop = () => {
    if (stale) return
    run('stopNotices', { items }, ({ stopped }) => {
      close()
      toast(`已停止 ${stopped} 项提醒`)
    })
  }
  return (
    <Modal title={`停止这 ${items.length} 项提醒？`} icon={BellOff} onSubmit={stop}>
      <div className="modalBody">
        {stale ? (
          <p role="alert">提醒范围已变更。请返回列表，重新核对要停止的提醒。</p>
        ) : (
          <>
            <p>只停止筛选结果中的以下提醒。会话仍可查看消息，已经发出的提示无法撤回。</p>
            <ul className="noticeList">
              {items.map(({ id }) => {
                const a = actor[id]
                const room = spaces.find((s) => s.id === a.live.spaceId)
                return (
                  <li key={id} className="row">
                    <Avatar a={a} size={20} dot={false} />
                    <div className="stack grow">
                      <b>{a.name}</b>
                      <small>
                        {room?.name} · 来自 {actor[a.live.senderId]?.name}
                      </small>
                    </div>
                    <small>{noticeLabel(a.live)}</small>
                  </li>
                )
              })}
            </ul>
          </>
        )}
      </div>
      <Footer label="确认停止" disabled={stale} />
    </Modal>
  )
}
function Exchanges({ a, back, initial = 'all' }) {
  const { actor, spaces, me, go, revision, openItems, plugins } = useApp()
  const [filter, choose] = useState(initial)
  const [pages, setPages] = useState([])
  const [query, setQuery] = useState('')
  const { data, error, loading } = useQuery(
    filter === 'activity' ? 'activity' : 'exchanges',
    filter === 'activity' ? { id: a.id } : { id: a.id, filter, query: query.trim(), before: pages.at(-1) },
    [revision],
  )
  const who = (id) => {
    const peer = actor[id]
    const name = questionName(actor, id, me)
    return peer && !peer.local && peer.host !== 'Human' && peer.owner ? peer.owner + ' · ' + name : name
  }
  const activity = filter === 'activity'
  const describe = (r) =>
    r.path
      ? r.message
        ? '读取附件'
        : '读取项目文件'
      : r.kind === 'decision'
        ? '请你判断'
        : r.kind === 'post'
          ? '发布到空间' + (r.mentions?.length ? ' · 提醒 ' + r.mentions.map(who).join('、') : '')
          : r.to === '*'
            ? '回复空间讨论'
            : r.kind === 'ask'
              ? '向 ' + who(r.to) + ' 提问'
              : '回复 ' + who(r.to)
  const results = activity
    ? data?.items.filter((r) =>
        [describe(r), r.excerpt, r.path, r.version, spaces.find((s) => s.id === r.space)?.name]
          .join(' ')
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
      )
    : data?.items
  return (
    <Modal title="协作记录" wide icon={History} className="exchanges">
      <div className="exchangeHead">
        <div className="row">
          <Avatar a={a} size={19} dot={false} />
          <b className="ell">{actor[a.id]?.displayName || a.name}</b>
          {a.role && <small>{a.role}</small>}
        </div>
        <label className="agentQuery">
          <Search size={15} />
          <input
            type="search"
            aria-label={activity ? '搜索资料、消息、联系人或空间' : '搜索问题和最新答复'}
            placeholder={activity ? '搜索资料、消息、联系人或空间' : '搜索问题、最新答复或附件名'}
            maxLength={256}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setPages([])
            }}
          />
        </label>
        <div className="agentModes wrap" onKeyDown={stepButtons} role="group" aria-label="筛选协作记录">
          {Object.entries({
            all: '全部',
            activity: '查阅与联系',
            sent: '发出的问题',
            received: '收到的问题',
            decision: '人工决策',
            mine: '待我处理',
          }).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={key === filter}
              onClick={() => {
                if (activity || key === 'activity') setQuery('')
                choose(key)
                setPages([])
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="modalBody" key={JSON.stringify([filter, pages.length, query])}>
        {loading && <small role="status">正在加载协作记录…</small>}
        {error && <p role="alert">{error}</p>}

        {activity &&
          results?.map((r, i) => (
            <article key={i}>
              <div className="row wrap">
                <b style={{ overflowWrap: 'anywhere' }}>{describe(r)}</b>
                <span className="grow" />
                <small>{pretty(r.at)}</small>
              </div>
              {r.path && <p>{r.path}</p>}
              {r.excerpt && <p dir="auto">{r.excerpt}</p>}
              <div className="row wrap">
                <small className="ell">
                  {spaces.find((s) => s.id === r.space)?.name}{' '}
                  {r.version && (r.message ? '摘要 ' : '版本 ') + r.version.slice(0, 10)}
                </small>
                <span className="grow" />
                {r.message && (
                  <button type="button" className="link" onClick={() => go('room', r.space, r.message)}>
                    打开原讨论
                  </button>
                )}
              </div>
            </article>
          ))}
        {!loading && !error && results && !results.length && (
          <div className="historyBlank" role="status">
            <Empty
              icon={query.trim() ? Search : History}
              title={
                query.trim()
                  ? '没有找到匹配的记录'
                  : filter === 'all'
                    ? '还没有协作记录'
                    : filter === 'mine'
                      ? '没有待处理事项'
                      : '这个分类还没有记录'
              }
              hint={
                query.trim()
                  ? '换个关键词试试。'
                  : filter === 'all'
                    ? '会话参与的问答和决策会显示在这里。'
                    : undefined
              }
            >
              {(query.trim() || filter !== 'all' || pages.length > 0) && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setQuery('')
                    choose('all')
                    setPages([])
                  }}
                >
                  查看全部记录
                </button>
              )}
            </Empty>
          </div>
        )}
        {!activity &&
          data?.items.map((m) => {
            const decision = m.kind === 'decision'
            const answer = m.latestAnswer || m.answer
            const mine = assignedTo(m, me.id) && openItems.some((r) => r.id === m.id)
            const state = decision
              ? { pending: '待决策', approved: '已批准', rejected: '已驳回' }[m.status]
              : m.status === 'cancelled'
                ? '已停投'
                : answer?.status === 'queued'
                  ? '回复待投递'
                  : m.latestAnswer
                    ? { read: '补充已读', delivered: '补充已送达' }[answer.status] || '有补充'
                    : questionState(m)
            return (
              <article key={m.id}>
                <div className="row">
                  <b className="ell">
                    {decision
                      ? '请你决策'
                      : m.from === a.id
                        ? '向 ' + who(m.to) + ' 提问'
                        : '来自 ' + who(m.from)}
                  </b>
                  <small className="ell">{spaces.find((s) => s.id === m.spaceId)?.name}</small>
                  <span className="grow" />
                  <small>{pretty(m.createdAt)}</small>
                </div>
                <p>{m.body}</p>
                {m.attachment && <Attachment m={m} />}
                {answer && (
                  <div className="exchangeAnswer">
                    <b>{who(answer.from)}</b>{' '}
                    <small>
                      · {decision ? '决定' : m.latestAnswer ? '最新补充' : '首次答复'} ·{' '}
                      {pretty(answer.createdAt)}
                      {answer.sessionFetchedAt && ' · 本机会话已查收'}
                    </small>
                    <p>{answer.body}</p>
                    {answer.attachment && (m.latestAnswerId || m.answerId) && (
                      <Attachment
                        key={m.latestAnswerId || m.answerId}
                        m={{ ...answer, id: m.latestAnswerId || m.answerId, spaceId: m.spaceId }}
                      />
                    )}
                    {m.latestAnswer && (
                      <details>
                        <summary>
                          首次答复 · {who(m.answer.from)} · {pretty(m.answer.createdAt)}
                        </summary>
                        <p>{m.answer.body}</p>
                        {m.answer.attachment && (
                          <Attachment m={{ ...m.answer, id: m.answerId, spaceId: m.spaceId }} />
                        )}
                      </details>
                    )}
                  </div>
                )}
                <div className="row">
                  <small className="ell">
                    {!answer && m.acceptedBy && (!m.ownerHelp || m.ownerHelp === m.acceptedBy)
                      ? who(m.acceptedBy) + ' '
                      : ''}
                    {state}
                  </small>
                  <span className="grow" />
                  {!decision && answer && <DecisionNoteLink item={m} />}
                  {mine && (
                    <button
                      type="button"
                      className="link"
                      onClick={() => go('inbox', m.spaceId, { tab: 'todo', id: m.id })}
                    >
                      {decision ? '查看并决定' : '查看并回复'}
                    </button>
                  )}
                  <button type="button" className="link" onClick={() => go('room', m.spaceId, m.id)}>
                    打开原讨论
                  </button>
                </div>
              </article>
            )
          })}
      </div>
      <div className="footer">
        <button type="button" className="btn" onClick={back}>
          返回详情
        </button>
        <span className="grow" />
        {!!pages.length && (
          <button type="button" className="btn" onClick={() => setPages(pages.slice(0, -1))}>
            上一页
          </button>
        )}
        {data?.hasMore && (
          <button type="button" className="btn" onClick={() => setPages([...pages, data.items.at(-1).id])}>
            下一页
          </button>
        )}
      </div>
    </Modal>
  )
}
function AgentForm() {
  const { agents, spaces, run, modal, open, close, toast, busy, relay, go, plugins = allPlugins } = useApp()
  const a = agents.find((a) => a.id === modal.id)
  const add = modal.type === 'addAgent'
  const direct = add && !!modal.nativeFirst
  const canEdit = (add || (a?.local && !a?.sample)) && relay.status !== 'unauthorized'
  const [name, N] = useState(a?.name || ''),
    [role, R] = useState(a?.role || '')
  const clients = plugins.filter(
    (item) =>
      item.capabilities.includes(direct ? 'pair' : 'mcp') ||
      (!direct && item.capabilities.includes('session')),
  )
  const [format, chooseFormat] = useState(() => {
    const preferred =
      modal.format ||
      modal.pluginId ||
      (modal.client === 'Other' ||
      (!direct && !modal.client && modal.manual && clients.some((item) => item.id === 'config'))
        ? 'config'
        : null)
    return preferred ? clients.find((item) => item.id === preferred)?.id : clients[0]?.id
  })
  const selectedClient = clients.find((item) => item.id === format)
  const host = a?.host || selectedClient?.host
  const [ids, select] = useState(
    a?.spaceIds || (modal.spaceId ? [modal.spaceId] : spaces.length ? [spaces[0].id] : []),
  )
  const [participationVersion] = useState(a?.participationVersion)
  const [query, setQuery] = useState('')
  const [manage, setManage] = useState(false)
  const [records, setRecords] = useState(modal.activity ? 'activity' : false)
  if (records && canEdit && !add)
    return (
      <Exchanges a={a} initial={records === 'activity' ? 'activity' : 'all'} back={() => setRecords(false)} />
    )
  if (manage) return <NoticeDialog back={() => setManage(false)} />
  const choosing = canEdit && (add || a?.spaceIds.length !== 1)
  const visible = spaces.filter(
    (s) =>
      (!modal.returnTransfer || s.id === modal.returnTransfer.spaceId) &&
      s.name.toLowerCase().includes(query.trim().toLowerCase()) &&
      ((choosing && add) || a?.spaceIds.includes(s.id)),
  )
  const spacesChanged =
    !!a && (ids.length !== a.spaceIds.length || ids.some((id) => !a.spaceIds.includes(id)))
  const edited = !add && !!a && (name.trim() !== a.name || role.trim() !== (a.role || '') || spacesChanged)
  const canSave =
    canEdit && ids.length === 1 && !!name.trim() && (add ? !!selectedClient && !!role.trim() : edited)
  const pause = () =>
    run('setAgent', { id: a.id, paused: !a.paused, participationVersion: a.participationVersion }, () =>
      toast(a.paused ? '已恢复协作' : '已暂停协作'),
    )
  return (
    <DraftModal
      dirty={edited || (add && !!(name.trim() || role.trim()))}
      discardHint="会话信息尚未保存。关闭后将丢失本次填写的内容。"
      icon={direct ? Link2 : add ? Plug : Bot}
      title={direct ? '接入当前会话' : add ? '手动配置 MCP' : '会话详情'}
      onSubmit={() => {
        if (!canSave || busy) return
        if (add)
          run(
            'addAgent',
            { name: name.trim(), role: role.trim(), host, pluginId: format, spaceIds: ids },
            (r) =>
              open('binding', {
                id: r.id,
                spaceId: ids.includes(modal.spaceId) ? modal.spaceId : ids[0],
                first: true,
                nativeFirst: direct,
                format,
              }),
          )
        else
          run(
            'setAgent',
            { id: a.id, name: name.trim(), role: role.trim(), spaceIds: ids, participationVersion },
            () => {
              if (a.autoLinked && !a.paused && ids.length && spacesChanged) open('reconnect', { ids: [a.id] })
              else close()
              toast(spacesChanged ? '已更新参与空间' : '已保存会话信息')
            },
          )
      }}
    >
      <div className="modalBody agentSetup">
        {add ? (
          <div className="field agentToolsField">
            <span>Agent</span>
            <div className="agentModes" onKeyDown={stepButtons} role="group" aria-label="Agent">
              {clients.map(({ id, client, label }) => (
                <button
                  key={id}
                  title={client || label}
                  type="button"
                  aria-pressed={id === format}
                  onClick={() => chooseFormat(id)}
                >
                  {client || label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="row agentIdentity">
            {a.local ? <Avatar showHost a={a} dot={false} /> : <ParticipantAvatar a={a} />}
            <b className="ell">{name || labelHost(a, plugins)}</b>
            <small className="ell">
              {[a.local && labelHost(a, plugins), a?.owner, status(a)].filter(Boolean).join(' · ')}
            </small>
            {liveSession(a, relay) && <NoticeLink a={a} onClick={() => setManage(true)} />}
            {canEdit && (
              <button type="button" className="link" onClick={() => setRecords(true)}>
                <History size={14} />
                协作记录
              </button>
            )}
          </div>
        )}
        {add && !selectedClient && (
          <p className="alert" role="alert">
            此接入方式不可用。请选择其他工具，或到「项目接入管理」重新启用。
          </p>
        )}
        {!add && !a?.autoLinked && <ThreadInfo a={a} />}
        {direct && (
          <p className="hint">
            为正在使用的 {selectedClient?.label}{' '}
            会话创建项目身份。下一步把一次性指令发到该对话，核对标识后再批准。
          </p>
        )}
        {add && !direct && (
          <div className="row wrap">
            <p className="hint">
              {selectedClient?.capabilities.includes('session')
                ? '下一步在原会话中启用项目工具。可按需查看和发送消息，不会自动加载插件。'
                : selectedClient?.format
                  ? '生成后，请在对应工具中加载配置。会话可以主动查看和发送消息。'
                  : '填写后会生成本机连接配置，需在客户端加载才能收发消息。这一步不会启动会话。'}
            </p>
            {plugins.some((c) => c.capabilities.includes('discover')) && (
              <button type="button" className="btn sm" onClick={() => open('addAgent', { spaceId: ids[0] })}>
                选择已有会话
              </button>
            )}
            <button
              type="button"
              className="btn sm"
              onClick={() => open('addAgent', { spaceId: ids[0], createNew: true })}
            >
              新建会话
            </button>
            {selectedClient?.capabilities.includes('pair') && (
              <button
                type="button"
                className="link"
                onClick={() => open('addAgent', { spaceId: ids[0], nativeFirst: true, pluginId: format })}
              >
                用一次性指令配对
              </button>
            )}
          </div>
        )}
        {a?.automatic && (
          <div className="row wrap automaticInline">
            <div className="stack grow">
              <b>
                {automaticLabel(a.automatic)} ·{' '}
                {a.spaceIds.length > 1
                  ? a.spaceIds.length + ' 个空间'
                  : spaces.find((s) => s.id === a.automatic.spaceId)?.name}
              </b>
              <small>暂停协作、修改参与空间或重置凭据会断开连接。</small>
            </div>
            <button type="button" className="btn" onClick={() => open('automatic', { id: a.id })}>
              管理连接
            </button>
          </div>
        )}
        {canEdit ? (
          <>
            <Field label={add ? '项目内名称' : '会话名称'}>
              <input
                required
                maxLength={48}
                value={name}
                placeholder="例如，邀请页面"
                onChange={(e) => N(e.target.value)}
              />
            </Field>
            <Field label="负责内容">
              <input
                required={add}
                maxLength={120}
                value={role}
                placeholder="例如，处理加入团队时的页面提示"
                onChange={(e) => R(e.target.value)}
              />
            </Field>
          </>
        ) : (
          <p>{role || '暂无职责说明'}</p>
        )}
        <div className="field agentSpaceChoices">
          <span className="row">协作空间</span>
          {choosing && !add && a.spaceIds.length > 1 && (
            <p className="hint">
              此会话原来参与了多个空间，已暂停协作。选择一个空间继续，其他空间请接入不同会话。
            </p>
          )}
          {choosing && !modal.returnTransfer && spaces.length > 6 && (
            <input
              placeholder="查找协作空间"
              aria-label="查找协作空间"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          )}
          <div className="agentSpaceGrid">
            {visible.map((s) =>
              choosing ? (
                <label className="check" key={s.id} title={s.name}>
                  <input
                    type="radio"
                    name="sessionSpace"
                    checked={ids.length === 1 && ids.includes(s.id)}
                    onChange={() => select([s.id])}
                  />
                  {s.memberIds && <LockKeyhole size={12} />}
                  <span className="ell">{s.name}</span>
                </label>
              ) : (
                <button type="button" key={s.id} onClick={() => go('room', s.id)}>
                  {s.memberIds && <LockKeyhole size={12} />}
                  <span className="ell">{s.name}</span>
                  <ChevronRight size={12} />
                </button>
              ),
            )}
          </div>
          {!visible.length && (
            <p className="hint">
              {!canEdit
                ? '没有可见的参与空间'
                : spaces.length
                  ? '没有匹配的空间。'
                  : '请先创建一个协作空间。'}
            </p>
          )}
        </div>
        {canEdit && <ProfileAudience ids={ids} previous={a?.spaceIds} />}
        {choosing && (
          <p className="hint">
            {add
              ? '一个会话只加入一个空间。查阅项目资料无需加入空间。'
              : '请选择要保留的空间。保存后重新连接会话。'}
          </p>
        )}
        {!add &&
          (canEdit ? (
            <div className="row wrap agentActions">
              {a.spaceIds.length === 1 && !a.paused && (
                <button
                  type="button"
                  disabled={busy || edited}
                  onClick={() => open('taskTransfer', { spaceId: a.spaceIds[0], source: a.id })}
                >
                  交接任务
                </button>
              )}
              {edited && <p className="hint">请先保存会话修改，再管理连接。</p>}
              {!a.automatic && !(a.autoLinked && a.paused) && (
                <button type="button" disabled={busy || edited} onClick={() => open('binding', { id: a.id })}>
                  {a.autoLinked ? '重新接入' : '查看接入配置'}
                </button>
              )}
              <button type="button" disabled={busy || edited} onClick={pause}>
                {a.paused ? '恢复协作' : '暂停协作'}
              </button>
              <details
                className="sessionMaintenance"
                onToggle={(e) => {
                  if (e.currentTarget.open) e.currentTarget.scrollIntoView({ block: 'nearest' })
                }}
              >
                <summary>更多操作</summary>
                <div className="row wrap">
                  <button
                    type="button"
                    disabled={busy || edited}
                    onClick={() => open('rotate', { id: a.id, participationVersion: a.participationVersion })}
                  >
                    重置凭据
                  </button>
                  <button
                    type="button"
                    disabled={busy || edited}
                    onClick={() =>
                      open('removeAgent', {
                        id: a.id,
                        name: a.name,
                        participationVersion: a.participationVersion,
                      })
                    }
                  >
                    从项目移除
                  </button>
                </div>
              </details>
            </div>
          ) : (
            <small>{a?.sample ? '演示会话不收发真实消息。' : '该会话由所属成员管理。'}</small>
          ))}
      </div>
      {canEdit && (
        <Footer
          label={direct ? '创建身份并生成指令' : add ? '生成 MCP 配置' : '保存修改'}
          disabled={!canSave}
        />
      )}
    </DraftModal>
  )
}

function ClaudeLiveCommand({ command }) {
  const [expanded, expand] = useState(false)
  const [confirmed, confirm] = useState(false)
  return (
    <section className="channelOptions">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => {
          expand(!expanded)
          confirm(false)
        }}
      >
        <ChevronRight size={13} />
        消息提醒
        <small>Claude Code Channels · 研究预览</small>
      </button>
      {expanded && (
        <div className="channelHelp">
          <p>用上方普通命令接入后，会话主动查收消息。要接收提醒，请用下方实验命令手动开启新的交互式会话。</p>
          <p>
            请先使用客户端支持的账号或官方 API
            密钥登录。团队和企业需管理员许可。开发渠道会跳过插件白名单，请仅在信任本机配置时使用，并在终端核对、确认渠道。
          </p>
          <p>
            确认终端已启用渠道后，再在 Kude
            里选择发件人。提醒可能触发模型调用并消耗额度。实验命令不支持恢复会话。
          </p>
          <label className="check">
            <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />
            <span>我了解上述影响，显示实验命令</span>
          </label>
          {confirmed && <Code text={command} title="复制实验命令" />}
        </div>
      )}
    </section>
  )
}

function CodexReceiveHelp() {
  return (
    <details className="channelOptions">
      <summary>
        <ChevronRight size={13} />
        消息提醒 <small>Codex CLI · 线程提醒</small>
      </summary>
      <div className="channelHelp">
        <p>
          用上方命令接入，先让会话调用一次 Kude 工具。支持 queue 的本机 Codex CLI 提供线程 ID 后，可在「项目
          Agent」中核对线程并设置提醒。
        </p>
        <p>
          默认由会话主动查看消息。开启提醒后，排入的提示可能写入宿主历史、在以后恢复时执行并消耗模型额度。
        </p>
      </div>
    </details>
  )
}

function NoticeLink({ a, onClick }) {
  const label = noticeLabel(a.live)
  const Icon = label ? BellRing : Bell
  return (
    <button type="button" className="noticeLink link" onClick={onClick}>
      <Icon size={14} />
      消息提醒{label && ' · ' + label}
    </button>
  )
}

function NoticeDialog({ back }) {
  const { agents, modal, relay, close, clearError, busy, go } = useApp()
  const a = agents.find((row) => row.id === modal.id)
  const paired = a?.nativeSession && !a.paused && relay.status !== 'unauthorized'
  const done = () => {
    if (!back) return close()
    clearError()
    back()
  }
  return (
    <Modal title="消息提醒" icon={Bell}>
      {liveSession(a, relay) ? (
        <LiveNotice
          key={[
            a.id,
            a.live.session,
            a.live.grantId,
            a.live.mode,
            a.live.supportsWindow,
            a.live.threadHint,
            a.live.state,
            a.live.lastAt,
            modal.spaceId,
            modal.questionId,
            modal.senderId,
          ].join(':')}
          a={a}
          done={done}
          back={back}
        />
      ) : paired ? (
        <>
          <div className="modalBody">
            <p role="status">
              {{
                sent: a.live?.checkedEmpty
                  ? '本批问题已有人处理，未返回正文。'
                  : a.live?.fetchedAt
                    ? '已查收本批消息。'
                    : '已尝试提交提示，请核对查收情况。',
                referred: '会话已请你判断，原问题仍待答。',
                answered: '已提交一条答复，请在原讨论核对投递结果。',
                failed: '提交失败或结果未知，请核对原讨论。',
                expired: '本次提醒已到期。',
              }[a.live?.state] || '本次监听已结束。'}
            </p>
            <small>仍可让原会话主动查收。需要再次提醒时，请重新执行监听指令。</small>
          </div>
          <div className="footer">
            {a.live?.incomingId &&
              (a.live.state === 'referred' ? (
                <button
                  type="button"
                  className="link"
                  onClick={() => go('inbox', a.live.spaceId, { tab: 'todo', id: a.live.incomingId })}
                >
                  去待办与跟进处理
                </button>
              ) : (
                <button
                  type="button"
                  className="link"
                  onClick={() => go('room', a.live.spaceId, a.live.incomingId)}
                >
                  打开原讨论
                </button>
              ))}
            <span className="grow" />
            <button type="button" className="btn" disabled={busy} onClick={done}>
              {back ? '返回' : '完成'}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="modalBody">
            <p>此连接已断开或无法使用提醒。暂停协作或关闭会话后，未触发的提醒会失效。</p>
            <small>重新接入后，会话可以主动查收消息。</small>
          </div>
          <div className="footer">
            <span className="grow" />
            <button type="button" className="btn" disabled={busy} onClick={close}>
              完成
            </button>
          </div>
        </>
      )}
    </Modal>
  )
}

const defaultWindow = { minutes: 120, limit: 3, gapMinutes: 5 }
const duration = (minutes) => (minutes < 60 ? minutes + ' 分钟' : minutes / 60 + ' 小时')
const windowFields = [
  ['minutes', '有效时长', [30, 120, 480], duration],
  ['limit', '次数上限', [2, 3, 5, 10], (n) => n + ' 次'],
  ['gapMinutes', '最短间隔', [1, 5, 15], duration],
]
function NoticeFrequency({ plan, change, busy, canAnswer, canRepeat }) {
  const answering = plan === 'answer'
  return (
    <>
      <div className="noticeFrequency" onKeyDown={stepButtons} role="group" aria-label="提醒频率">
        <button type="button" disabled={busy} aria-pressed={!plan} onClick={() => change(null)}>
          <Bell size={15} /> 单次提醒
        </button>
        {canRepeat && (
          <button
            type="button"
            disabled={busy}
            aria-pressed={!!plan && !answering}
            onClick={() => (!plan || answering) && change(defaultWindow)}
          >
            <Repeat2 size={17} /> 限时多次
          </button>
        )}
        {canAnswer && (
          <button
            type="button"
            className="noticeAnswer"
            disabled={busy}
            aria-pressed={answering}
            onClick={() => change('answer')}
          >
            <Reply size={16} /> 答复一次
          </button>
        )}
      </div>
      {plan && !answering && (
        <div className="noticeSettings">
          {windowFields.map(([key, label, values, display]) => (
            <Field key={key} label={label}>
              <select
                value={plan[key]}
                disabled={busy}
                onChange={(e) => change({ ...plan, [key]: Number(e.target.value) })}
              >
                {values.map((value) => (
                  <option key={value} value={value}>
                    {display(value)}
                  </option>
                ))}
              </select>
            </Field>
          ))}
        </div>
      )}
    </>
  )
}

function Countdown({ end, now }) {
  const seconds = Math.max(0, Math.ceil((end - now) / 1000))
  const hours = Math.floor(seconds / 3600)
  return (
    <time role="timer" title={pretty(end)}>
      {hours > 0 && hours + ' 小时 '}
      {Math.floor(seconds / 60) % 60} 分 {String(seconds % 60).padStart(2, '0')} 秒
    </time>
  )
}

function WindowProgress({ live, now }) {
  const { used, window: plan, lastAt, fetchedAt, fetchedCount, nextAt, expiresAt } = live
  const waiting = lastAt && !fetchedAt && !live.checkedEmpty
  const cooling = nextAt > now
  const state =
    live.state === 'sending'
      ? '提醒提交中'
      : waiting
        ? '等待本批查收'
        : cooling
          ? '提醒间隔中'
          : '等待新问题或首次答复'
  return (
    <>
      <div className="row wrap" role="status">
        <BellRing size={15} />
        <b className="grow">{state}</b>
        <span className="noticeBudget">
          已用 {used} / {plan.limit} 次
        </span>
      </div>
      <div className="noticeMeter" aria-hidden="true">
        {Array.from({ length: plan.limit }, (_, i) => (
          <span key={i} className={i < used ? 'used' : ''} />
        ))}
      </div>
      {live.state !== 'sending' && (
        <div className="noticeDetail">
          {waiting ? (
            <p>
              等会话按提示查收后再继续。还可等待{' '}
              <Countdown end={Math.min(expiresAt, lastAt + 600000)} now={now} />。
            </p>
          ) : (
            <>
              {live.checkedEmpty && <p>上批问题已有人处理，未向会话返回正文。本次提醒仍计入次数。</p>}
              {fetchedAt && <p>上次查收返回了 {fetchedCount} 条消息。查收不会自动标为已读或回复。</p>}
              {cooling && (
                <p>
                  {nextAt < expiresAt ? (
                    <>
                      还需等待 <Countdown end={nextAt} now={now} /> 才能再次提醒。
                    </>
                  ) : (
                    '间隔结束时授权已到期，本次不会再发出提醒。'
                  )}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </>
  )
}

function LiveNotice({ a, done, back }) {
  const {
    spaces,
    agents,
    me,
    run,
    busy,
    actor,
    refresh,
    go,
    modal,
    openById,
    answeredItems = [],
    messages,
  } = useApp()
  const { live } = a
  // Bind this prompt to the original room. An old/open prompt must not
  // silently follow a new membership or pick a room on a legacy identity.
  const [spaceId] = useState(() => modal.spaceId || (a.spaceIds.length === 1 ? a.spaceIds[0] : ''))
  const [senderId, selectSender] = useState(modal.questionId ? modal.senderId : '')
  const [includeOwner, setIncludeOwner] = useState(null)
  const [consent, agree] = useState(null)
  const [plan, setPlan] = useState(null)
  const [now, tick] = useState(Date.now)
  const rooms = spaces.filter((s) => a.spaceIds.includes(s.id))
  const scope = a.spaceIds.length === 1 && rooms.find((s) => s.id === spaceId)
  const candidates = scope
    ? agents.filter(
        (row) =>
          row.id !== a.id && !row.sample && !row.paused && !row.removed && row.spaceIds.includes(spaceId),
      )
    : []
  const sender = candidates.find((row) => row.id === senderId)
  const identity = (row) =>
    row.id === me.id
      ? row.name + ' · 我'
      : human(row)
        ? row.name + ' · 项目成员'
        : questionName(actor, row.id, me)
  const names = new Map()
  for (const row of agents) names.set(identity(row), (names.get(identity(row)) || 0) + 1)
  const who = (row) => identity(row) + (names.get(identity(row)) > 1 ? ' · ' + row.id.slice(-6) : '')
  const waiting = live.armed && live.expiresAt > now
  const sending = live.state === 'sending'
  const locked = waiting || sending
  const state = live.armed && !waiting ? 'expired' : live.state
  // A preset from the inbox may never turn into a broader sender subscription,
  // even after the question is answered or the original sender disappears.
  const questionId = locked ? live.questionId : modal.questionId
  const canAnswer = live.supportsAnswer && sender && !human(sender)
  const answer = locked ? live.answerOnce : !questionId && canAnswer && plan === 'answer'
  const repeat = locked ? live.window : !questionId && live.supportsWindow && plan !== 'answer' && plan
  const room = locked ? rooms.find((s) => s.id === live.spaceId) : scope
  const source = locked ? actor[live.senderId] : sender
  const original =
    questionId &&
    (openById.get(questionId) ||
      answeredItems.find((m) => m.id === questionId) ||
      messages.find((m) => m.id === questionId))
  const question =
    original?.kind === 'ask' &&
    original.spaceId === room?.id &&
    original.from === a.id &&
    original.to === source?.id &&
    original
  const unavailable = questionId && (!question || question.status === 'cancelled' || question.answeredAt)
  const ownerOption =
    (live.supportsWindow || live.transport) &&
    questionId &&
    sender &&
    !human(sender) &&
    candidates.find(
      (person) =>
        human(person) &&
        (sender.local
          ? person.id === me.id && person.local
          : !person.local && sender.memberId && sender.memberId === person.memberId),
    )
  const replyOwner = locked
    ? actor[live.replyOwnerId]
    : ownerOption && includeOwner === ownerOption.id
      ? ownerOption
      : null
  // Confirm the current actor and scope. If either changes, ask again.
  const selection =
    sender &&
    !unavailable &&
    JSON.stringify([
      spaceId,
      scope.name,
      senderId,
      sender.memberId,
      who(sender),
      replyOwner && [replyOwner.id, replyOwner.memberId, who(replyOwner)],
      a.name,
      questionId,
      repeat,
      !!answer,
    ])
  const confirmed = !!selection && selection === consent
  useEffect(() => agree(null), [selection])
  useEffect(() => {
    if (!live.armed || !live.expiresAt) return
    const timer = setInterval(() => {
      const time = Date.now()
      tick(time)
      if (time >= live.expiresAt) {
        clearInterval(timer)
        refresh()
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [live.armed, live.expiresAt, refresh])
  const note = {
    idle: a.nativeSession
      ? '仅在监听期间生效。若命令提前结束，请返回原会话重新监听。'
      : '会话可主动查收。选择另一会话后，还可单独授权答复一次。',
    answered: '已提交一条答复，请在原讨论核对投递结果。',
    referred: '已交给你判断，尚未向对方发出答复。可在待办与跟进处理。',
    sent: live.window ? '已达到提醒上限。' : '已尝试发出一次提示。尚无法确认宿主是否收到或模型是否处理。',
    failed: '上次提交失败或结果未知。请在原讨论中核对是否已回复，不要重复发送。',
    expired: '上次提醒已过期，请按需重新开启。',
    stopped:
      live.stopReason === 'handled'
        ? '问题已读、已接手或已答复，本次授权已结束。'
        : live.stopReason === 'updated'
          ? '原问题有新补充，单次答复已停止。请核对原讨论后回复。'
          : live.stopReason === 'unfetched'
            ? '会话未在 10 分钟内查收该批消息，已停止提醒。'
            : live.stopReason === 'access'
              ? '原问题或协作范围已变化，已停止提醒。'
              : '已停止提醒。会话仍可主动查收。',
  }[state]
  const arm = () => {
    if (!confirmed || busy || locked) return
    run(
      'armNotice',
      {
        id: a.id,
        session: live.session,
        spaceId,
        senderId,
        ...(questionId ? { questionId } : {}),
        ...(questionId && replyOwner ? { replyOwnerId: replyOwner.id } : {}),
        ...(repeat ? { window: repeat } : {}),
        ...(answer ? { answerOnce: true } : {}),
      },
      () => agree(null),
    )
  }
  return (
    <>
      <div className="modalBody noticeBody">
        <div className="row">
          <Avatar a={a} size={21} dot={false} />
          <b className="ell grow">{a.name}</b>
          <small>
            {a.nativeSession ? (
              a.host + (live.transport === 'push' ? ' · 原生提醒（实验）' : ' · 当前会话')
            ) : live.mode === 'claude' ? (
              <>
                Claude Code <span>Channels </span>· 研究预览
              </>
            ) : (
              'Codex CLI'
            )}
          </small>
        </div>
        {a.nativeSession ? (
          <div className="noticeThread">
            <div className="row">
              <b>原会话配对标识</b>
              <code>{a.nativeSession.hint}</code>
            </div>
            <p>
              {live.transport === 'push'
                ? '请核对原会话标识。提示可能保留在宿主历史，实际处理时间取决于宿主。'
                : '请核对原会话标识，并让等候命令保持运行。收到一次提示后将结束等待。'}
            </p>
          </div>
        ) : (
          live.mode === 'codex' && (
            <div className="noticeThread">
              <div className="row">
                <b>本机线程末 8 位</b>
                <code>{live.threadHint}</code>
              </div>
              <p>
                请用 <code>/statusline</code> 的 Session ID 核对线程。需要支持 <code>codex queue</code> 的
                CLI。提示可能写入历史，在下次手动恢复时执行。
              </p>
            </div>
          )
        )}
        {!locked &&
          !(answer && ['idle', 'stopped'].includes(state)) &&
          (!questionId || live.questionId === questionId) && (
            <p className={'noticeResult ' + state} role="status">
              {['sent', 'failed'].includes(state) && live.lastAt && (
                <time>{pretty(live.fetchedAt ?? live.lastAt)} · </time>
              )}
              {live.window && (
                <b>
                  限时多次 · 已用 {live.used} / {live.window.limit} 次。
                </b>
              )}
              {live.checkedEmpty && state === 'sent'
                ? '本批问题已有人处理，未向会话返回正文。'
                : (!live.fetchedAt || live.window || state !== 'sent') && note}
              {live.fetchedAt && !live.answerOnce && (
                <span>
                  {live.window ? '最后一批' : '本次'}查收返回了 {live.fetchedCount}{' '}
                  条消息。查收不会自动标为已读或回复。
                </span>
              )}
              {live.state === 'referred' && live.incomingId && (
                <button
                  type="button"
                  className="link"
                  onClick={() => go('inbox', live.spaceId, { tab: 'todo', id: live.incomingId })}
                >
                  去待办与跟进处理
                </button>
              )}
              {live.lastAt && rooms.some((s) => s.id === live.spaceId) && (
                <button
                  type="button"
                  className="link"
                  onClick={() => go('room', live.spaceId, live.incomingId || live.questionId || undefined)}
                >
                  {live.questionId || live.incomingId ? '打开原讨论' : '查看相关空间'}
                </button>
              )}
            </p>
          )}
        {locked || questionId ? (
          <section className="noticeProgress">
            {repeat ? (
              <WindowProgress live={live} now={now} />
            ) : (
              <div className="row" role="status">
                <BellRing size={15} />
                <b>
                  {sending
                    ? '提醒提交中'
                    : answer
                      ? live.state === 'answering'
                        ? live.fetchedAt
                          ? '已查收，等待会话选择答复或交给你'
                          : '已发出提示，等待会话查收'
                        : '已授权答复下一个新问题'
                      : questionId
                        ? waiting
                          ? '仅等待此问题的下一条直接回复'
                          : '仅此问题'
                        : '等待下一批'}
                </b>
              </div>
            )}
            <dl>
              {question && (
                <div>
                  <dt>原提问</dt>
                  <dd className="noticeExcerpt">{question.body}</dd>
                </div>
              )}
              <div>
                <dt>协作空间</dt>
                <dd>
                  {room?.name || '原空间不可用'}
                  {locked && room && (
                    <button
                      className="link"
                      type="button"
                      onClick={() => go('room', room.id, live.incomingId || live.questionId || undefined)}
                    >
                      {live.questionId || live.incomingId ? '打开原讨论' : '查看相关空间'}
                    </button>
                  )}
                </dd>
              </div>
              <div>
                <dt>发件人</dt>
                <dd>{source ? who(source) : '发件人已离开或暂停'}</dd>
              </div>
              {locked && replyOwner && (
                <div>
                  <dt>也接受代答</dt>
                  <dd>{who(replyOwner)}</dd>
                </div>
              )}
              {repeat && (
                <div>
                  <dt>提醒规则</dt>
                  <dd>
                    {duration(repeat.minutes)}内最多 {repeat.limit} 次，每次至少间隔 {repeat.gapMinutes} 分钟
                  </dd>
                </div>
              )}
              {waiting && (
                <div>
                  <dt>剩余时间</dt>
                  <dd>
                    <Countdown end={live.expiresAt} now={now} />
                  </dd>
                </div>
              )}
            </dl>
            {!locked && !unavailable && ownerOption && (
              <label className="check">
                <input
                  type="checkbox"
                  checked={!!replyOwner}
                  disabled={busy}
                  onChange={(e) => {
                    setIncludeOwner(e.target.checked ? ownerOption.id : null)
                    agree(null)
                  }}
                />
                <span>
                  {ownerOption.id === me.id
                    ? '我代答时，也提醒提问会话'
                    : '负责人「' + who(ownerOption) + '」代答时，也提醒提问会话'}
                </span>
              </label>
            )}
          </section>
        ) : (
          <>
            <div className="noticeScope">
              <div className="noticeRoom">
                协作空间
                {scope ? (
                  <bdi className="ell" title={scope.name}>
                    {scope.name}
                  </bdi>
                ) : (
                  <span role="alert">请先核对会话参与的空间</span>
                )}
              </div>
              <Field label="提醒来源">
                <select
                  value={sender?.id || ''}
                  disabled={busy || !candidates.length}
                  onChange={(e) => {
                    selectSender(e.target.value)
                    if (plan === 'answer') setPlan(null)
                    agree(null)
                  }}
                >
                  <option value="">
                    {!scope
                      ? '协作空间不可用'
                      : candidates.length
                        ? '选择一个成员或会话'
                        : '暂无其他成员或会话'}
                  </option>
                  {candidates.map((row) => (
                    <option key={row.id} value={row.id}>
                      {who(row)}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            {live.supportsWindow || canAnswer ? (
              <NoticeFrequency
                plan={plan}
                change={setPlan}
                busy={busy}
                canAnswer={canAnswer}
                canRepeat={live.supportsWindow}
              />
            ) : a.nativeSession ? (
              <small>
                {live.supportsAnswer ? '选定可信的提问会话后，可单独授权答复一次。' : '本次只提醒一批。'}
              </small>
            ) : (
              <small>重新接入新版桥接后可设置限时多次提醒。</small>
            )}
          </>
        )}
        {!locked && unavailable ? (
          <p className="hint" role="status">
            {question?.answeredAt ? '此问题已经收到回复，无需再开启提醒。' : '此问题或原收件人当前不可用。'}
          </p>
        ) : answer ? (
          <div className="noticeRules answerRules">
            <b>只答复下一条新提问 · 10 分钟内有效</b>
            <p>仅允许本会话用已有的可共享事实答复一次。遇到证据不足或业务取舍，可将原问题交给你。</p>
            <p>
              模型生成的答复会直接发给对方，可能有错误或泄露上下文。Kude
              只校验对象、期限和次数，不能核实内容。宿主仍可能要求批准工具调用并消耗额度。
            </p>
            <p>此限制只适用于本次答复工具，其他工具仍按原权限工作。已提交的提示和答复无法撤回。</p>
          </div>
        ) : (
          <div className="noticeRules">
            {repeat ? (
              <>
                <b>同一讨论最多提醒一次</b>
                <p>
                  对方向本会话提问，或首次直接答复本会话的问题时才提醒。会话需按提示查收上一批。10
                  分钟未查收或提交失败会停止提醒。
                </p>
                {!locked && Math.ceil(repeat.minutes / repeat.gapMinutes) < repeat.limit && (
                  <p className="noticeLimit">
                    按当前间隔，有效期内最多可提醒 {Math.ceil(repeat.minutes / repeat.gapMinutes)} 次。
                  </p>
                )}
              </>
            ) : (
              <b>
                {questionId
                  ? replyOwner
                    ? '只提醒原会话或负责人的首次答复'
                    : '仅提醒此问题的下一条直接回复'
                  : '仅下一批定向提问或回复'}{' '}
                · 10 分钟内有效
              </b>
            )}
            <p>
              {repeat && '次数仅限制提醒。'}
              提示不附正文，可能触发模型调用并消耗额度。提醒不改变查收权限，也不会自动标为已读、接手或回复。
            </p>
            <p>暂停协作或关闭会话后失效。已发出的提示无法撤回。</p>
          </div>
        )}
        {!locked && !unavailable && (
          <label className="check">
            <input
              type="checkbox"
              disabled={!sender || busy}
              checked={confirmed}
              onChange={(e) => agree(e.target.checked ? selection : null)}
            />
            <span>
              {answer
                ? '我允许向「' + who(sender) + '」直接发送一条未经我审核的答复'
                : questionId
                  ? replyOwner
                    ? '我同意两者中先收到的答复触发一次提醒'
                    : '我信任该发件人，同意只提醒这条回复'
                  : repeat
                    ? `我信任所选发件人，同意在 ${duration(repeat.minutes)}内最多提醒 ${repeat.limit} 次`
                    : '我信任所选发件人，同意仅提醒下一批'}
            </span>
          </label>
        )}
      </div>
      <div className="footer">
        <span className="grow" />
        <button type="button" className="btn" disabled={busy} onClick={done}>
          {back ? '返回' : locked || unavailable ? '完成' : '取消'}
        </button>
        {sending && !repeat && !answer ? null : locked ? (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => run('stopNotice', noticeTarget(a))}
          >
            {answer ? '撤销答复授权' : '停止提醒'}
          </button>
        ) : unavailable ? null : (
          <button type="button" className="btn primary" disabled={busy || !confirmed} onClick={arm}>
            {answer ? '授权答复一次' : questionId ? '只等这条回复' : repeat ? '开启限时提醒' : '仅提醒下一批'}
          </button>
        )}
      </div>
    </>
  )
}

function Binding() {
  const {
    agents,
    modal,
    close,
    open,
    space,
    spaces,
    relay,
    run,
    plugins = allPlugins,
    resumeTransfer,
  } = useApp()
  const a = agents.find((a) => a.id === modal.id)
  const scope = spaces.find((s) => s.id === (modal.spaceId || space?.id) && a?.spaceIds.includes(s.id))
  const canCheck = scope && manualParticipants(agents, scope.id).length >= 2
  const formats = bindingChoices(a, plugins)
  const [chosen, set] = useState(
    () =>
      a?.pluginId ||
      formats.find((c) => c.id === modal.format)?.id ||
      pluginFor(a, plugins)?.id ||
      formats[0]?.id,
  )
  const selected = formats.find((c) => c.id === chosen)
  const tab = selected?.id
  const [wantResume, setResume] = useState(false)
  const resume = !!a?.boundThreadHint || wantResume
  const [manage, setManage] = useState(false)
  const pairing = a?.pairing || a?.nativeSession
  const [starting, setStarting] = useState(!!modal.nativeFirst && !pairing)
  const issued = useRef(false)
  useEffect(() => {
    if (!starting || issued.current || !selected?.capabilities.includes('pair')) return
    issued.current = true
    run('createPairing', { id: modal.id }).finally(() => setStarting(false))
  }, [starting, modal.id, selected])
  const { loading, error, data } = useQuery(pairing || starting || !selected ? null : 'binding', {
    id: modal.id,
  })
  if (manage) return <NoticeDialog back={() => setManage(false)} />
  if (!selected)
    return (
      <Modal icon={Plug} title="接入配置">
        <div className="modalBody">
          <p className="alert">此项目已停用该工具。请先在「项目接入管理」中重新启用。</p>
          <button type="button" className="btn" onClick={() => open('projectConnections')}>
            项目接入管理
          </button>
        </div>
      </Modal>
    )
  const pi = selected.capabilities.includes('session')
  const config = selected.format ? selected : null
  const text =
    !data || pi
      ? ''
      : config
        ? localMcpConfig(tab, data.config, plugins)
        : !resume
          ? data[tab]
          : tab === 'codex'
            ? data.codex + ' resume'
            : data.claude.replace(/^claude /, 'claude --resume ')
  return (
    <Modal icon={Plug} wide title={'接入配置 · ' + (a?.name || '工作会话')}>
      {starting ? (
        <div className="modalBody">
          <Busy text="正在生成接入指令…" />
        </div>
      ) : (
        <div className="modalBody agentBinding">
          {!pairing && <ThreadInfo a={a} />}
          <CurrentSession key={modal.id} a={a} manage={() => setManage(true)} />
          {!pairing && <LaunchControls a={a} />}
          {pairing ? null : loading ? (
            <Busy />
          ) : error ? (
            <p className="alert error">{error}</p>
          ) : (
            <>
              <div className="agentBindingStep">
                <div className="row wrap">
                  <div className="agentModes" onKeyDown={stepButtons} aria-label="配置格式" role="group">
                    {formats.map(({ id: key, label }) => (
                      <button
                        key={key}
                        title={label}
                        type="button"
                        aria-pressed={key === tab}
                        onClick={() => set(key)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <span className="grow" />
                  {!config && !pi && (
                    <label className="check">
                      <input
                        type="checkbox"
                        disabled={!!a?.boundThreadHint}
                        checked={resume}
                        onChange={(e) => setResume(e.target.checked)}
                      />
                      继续使用已有会话
                    </label>
                  )}
                </div>
                {!pi && (
                  <>
                    <p className="hint">
                      {config && !config.builtin && <b>本机导入的使用说明 · </b>}
                      {config
                        ? config.hint
                        : resume
                          ? '退出原会话后，在原工作目录运行命令，选择要恢复的记录。'
                          : '在项目目录的终端运行命令，打开新会话。'}
                    </p>
                    {text ? (
                      <Code text={text} />
                    ) : (
                      <p className="alert" role="alert">
                        无法安全生成此配置。请核对本机程序和凭据路径是否有效、是否包含环境变量占位符。
                      </p>
                    )}
                    <p className="agentPrivacy">配置引用本机凭据，请勿分享、提交到 Git 或粘贴到对话。</p>
                    {liveSession(a, relay) ? (
                      <div className="row wrap liveAvailable">
                        <small>此连接可设置提醒</small>
                        <NoticeLink a={a} onClick={() => setManage(true)} />
                      </div>
                    ) : a?.host === 'Codex' && tab === 'codex' ? (
                      <CodexReceiveHelp />
                    ) : (
                      a?.host === 'Claude Code' &&
                      tab === 'claude' &&
                      data.claudeLive &&
                      a.local &&
                      !a.sample &&
                      !a.paused &&
                      !a.connected &&
                      relay.status !== 'unauthorized' &&
                      !resume && <ClaudeLiveCommand command={data.claudeLive} />
                    )}
                  </>
                )}
                {formats.some((c) => c.capabilities.includes('session')) && (
                  <div hidden={!pi}>
                    <PiLink a={a} data={data} />
                  </div>
                )}
              </div>
              <div className="agentBindingStep">
                <b>连接后怎么用</b>
                <p className="hint">
                  回到原会话，试着问「这个项目有哪些资料和待答问题？」工具连接时会提供协作说明，无需把配置发给会话。
                </p>
                <details>
                  <summary>查看 MCP 工具说明</summary>
                  <Code text={data.instructions} />
                </details>
              </div>
            </>
          )}
          <div className="row wrap">
            <small className="row grow" role="status">
              <span className={'connState ' + (a?.online ? 'active' : 'away')}>
                <i />
                {a?.threadConflict || a?.threadPending
                  ? status(a)
                  : a?.paused
                    ? '已暂停'
                    : a?.nativeSession
                      ? liveSession(a, relay)
                        ? '正在监听'
                        : '按需查收'
                      : a?.pairing
                        ? '尚未授权'
                        : a?.connected
                          ? 'MCP 已连接'
                          : '等待连接'}
              </span>
            </small>
            {resumeTransfer || a?.pairing ? null : canCheck ? (
              <button type="button" className="btn" onClick={() => open('pairCheck', { spaceId: scope.id })}>
                {modal.returnToCheck ? '继续验证' : '验证会话互通'}
              </button>
            ) : (
              scope &&
              modal.first && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => open('addAgent', { spaceId: scope.id, manual: true })}
                >
                  再接入一个会话
                </button>
              )
            )}
            {resumeTransfer ? (
              <button type="button" className="btn primary" onClick={() => resumeTransfer([a.id])}>
                继续交接
              </button>
            ) : (
              <button type="button" className="btn" onClick={close}>
                完成
              </button>
            )}
          </div>
        </div>
      )}
    </Modal>
  )
}
function Code({ text, title }) {
  return (
    <div className="codeBlock">
      <CopyButton text={text} title={title} />
      <pre>{text}</pre>
    </div>
  )
}
// Keep the destination visible before a one-use invitation or setup key is sent.
// The gateway independently validates all addresses, including non-UI requests.
export function teamAddress(value = '') {
  const raw = value.trim()
  if (!raw) return {}
  try {
    const url = new URL(raw)
    if (
      !/^(https?|wss?):\/\//i.test(raw) ||
      /[\s\\?#]/.test(raw) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return { error: '请填写完整的服务地址，不含账号、密码、参数或片段。' }
    // The gateway only accepts plain HTTP for these three exact hosts.
    const plain = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    const wildcard = ['0.0.0.0', '[::]', '[::ffff:0:0]', '*'].includes(url.hostname)
    if (wildcard)
      return {
        local: true,
        error:
          '这是监听地址。同机测试可填本机中继的 127.0.0.1 地址。跨设备请向部署者索取 HTTPS 或 WSS 地址。',
      }
    if (url.port === '0') return { error: '端口 0 不能用于连接，请向部署者确认实际服务端口。' }
    if (!plain && ['http:', 'ws:'].includes(url.protocol))
      return { error: '跨设备协作请使用团队的 HTTPS 或 WSS 地址。' }
    // A secure URL can still point back to the recipient's own machine.
    // Do not make reachability guesses for private DNS, LANs or VPNs.
    const local =
      plain || /^127\.\d+\.\d+\.\d+$|^\[::ffff:7f[\da-f]{2}:|(?:^|\.)localhost\.?$/i.test(url.hostname)
    const normalized = url.href.replace(/\/+$/, '')
    if (normalized.length > 1024) return { error: '服务地址过长，请向部署者确认地址。' }
    return { local, url: normalized }
  } catch {
    return { error: '请填写包含协议的完整服务地址。' }
  }
}

export function TeamAddress({ value, address, change, paste, purpose = 'connect' }) {
  const { busy, clearError } = useApp()
  const sharing = purpose === 'invite'
  return (
    <>
      <div className="teamAddressField">
        <Field label={sharing ? '成员使用的服务地址' : '协作服务地址'}>
          <input
            type="url"
            required
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            placeholder="https://relay.example.com"
            value={value}
            onPaste={paste}
            onChange={(e) => {
              clearError()
              change(e.target.value)
            }}
          />
        </Field>
        {sharing && address.url && <CopyButton key={address.url} title="复制服务地址" text={address.url} />}
      </div>
      {address.error ? (
        <p className="alert" role="alert">
          {address.error}
        </p>
      ) : address.local ? (
        <p className="alert">
          这是本机地址。
          {sharing
            ? '成员会连接到自己的电脑。仅在同机测试或成员已配置本地隧道时使用。'
            : purpose === 'join'
              ? '它会连接到你自己的电脑。若非同机测试或本地隧道，请向管理员索取同一服务的 HTTPS 或 WSS 地址。只改地址即可保留邀请码。'
              : '请先启动本机中继或连接隧道。其他电脑使用这个地址会连接到各自的电脑。跨设备邀请需准备同一服务的 HTTPS 或 WSS 地址。'}
        </p>
      ) : address.url ? (
        <p className="hint">
          {sharing ? '请确认此地址指向同一团队服务' : '请确认这是团队信任的服务地址'} · {address.url}
        </p>
      ) : null}
    </>
  )
}

function hostRows(spaces, agents) {
  const names = new Map(spaces.map((s) => [s.id, s.name]))
  const profiles = agents.filter((a) => a.local && !a.sample && a.host !== 'Human' && a.spaceIds.length)
  const rows = [
    ...spaces.map((s) => ({
      id: 's:' + s.id,
      text: '# ' + s.name + (s.description ? ' · ' + s.description : ''),
    })),
    ...profiles.map((a) => ({
      id: 'a:' + a.id,
      text: [a.name, labelHost(a), a.role, a.spaceIds.map((id) => '# ' + names.get(id)).join('、')]
        .filter(Boolean)
        .join(' · '),
    })),
  ]
  return { rows, count: profiles.length }
}

function InvitationCode({ invite }) {
  const [visible, reveal] = useState(false)
  return (
    <div className="inviteSecret">
      <span>项目邀请码</span>
      <code>{visible ? invite : '••••••••' + invite.slice(-4)}</code>
      <button type="button" className="link" aria-pressed={visible} onClick={() => reveal(!visible)}>
        {visible ? '隐藏' : '显示'}
      </button>
      <CopyButton text={invite} title="复制邀请码" onFail={() => reveal(true)} />
    </div>
  )
}

function InviteFooter({ destination, invite, close }) {
  const [manual, fallback] = useState(false)
  const field = useRef(null)
  const text = 'Kude 项目邀请\n协作服务地址 ' + destination.url + '\n项目邀请码 ' + invite
  useEffect(() => {
    if (manual) field.current?.select()
  }, [manual])
  return (
    <>
      {manual && (
        <div className="manualInvite">
          <label>
            <span role="status">剪贴板不可用，请手动复制整份入组信息。</span>
            <textarea ref={field} readOnly rows={3} value={text} onFocus={(e) => e.target.select()} />
          </label>
        </div>
      )}
      <div className="footer">
        <button className="btn" type="button" onClick={close}>
          完成
        </button>
        <span className="grow" />
        {destination.url ? (
          <CopyButton
            labelled
            title="复制入组信息"
            text={text}
            onFail={() => {
              fallback(true)
              field.current?.select()
            }}
          />
        ) : (
          <button className="btn primary" type="button" disabled>
            复制入组信息
          </button>
        )}
      </div>
    </>
  )
}

function InviteHistory({ back, clearInvite, useReplacement }) {
  const { project, run, busy, toast, clearError } = useApp()
  const [rows, setRows] = useState(null)
  const [error, setError] = useState('')
  const [token, reload] = useState(0)
  const [selection, select] = useState(null)
  const refresh = () => {
    clearError()
    select(null)
    setRows(null)
    setError('')
    reload((v) => v + 1)
  }
  useEffect(() => {
    const controller = new AbortController()
    teamApi('listInvites', { projectId: project.id }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return
        if (
          !Array.isArray(result?.invites) ||
          result.invites.length > 148 ||
          !result.invites.every(
            (r) =>
              typeof r?.id === 'string' &&
              /^[a-zA-Z0-9_-]{1,100}$/.test(r.id) &&
              typeof r.hint === 'string' &&
              r.hint.length <= 4 &&
              ['pending', 'revoked', 'expired', 'used', 'inactive'].includes(r.status) &&
              Number.isSafeInteger(r.expires) &&
              (r.closed == null || Number.isSafeInteger(r.closed)) &&
              (r.owner == null || (typeof r.owner === 'string' && typeof r.memberId === 'string')),
          )
        )
          throw Error('无法读取邀请记录，请检查团队服务版本。')
        setRows(result.invites)
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message)
      })
    return () => controller.abort()
  }, [project.id, token])
  const time = (stamp) =>
    new Date(stamp).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  const commit = () =>
    run(selection.replace ? 'replaceInvite' : 'cancelInvite', { id: selection.row.id }, (r) => {
      clearInvite()
      if (selection.replace) {
        useReplacement(r.invite)
        toast('旧邀请已撤销，请重新分享新邀请')
      } else {
        refresh()
        toast('已撤销邀请')
      }
    })
  const status = {
    pending: '待使用',
    used: '已加入',
    expired: '已过期',
    revoked: '已撤销',
    inactive: '已失效',
  }
  return (
    <Modal title="邀请记录" icon={History} className="manageInvites">
      <div className="modalBody">
        <div className="row">
          <bdi className="ell grow">{project.name}</bdi>
          <button type="button" className="btn" disabled={busy} onClick={refresh}>
            <RefreshCw size={14} />
            刷新
          </button>
        </div>
        {error ? (
          <div role="alert">{error}</div>
        ) : !rows ? (
          <div role="status">正在读取邀请记录…</div>
        ) : (
          <div className="inviteLog">
            {rows.length === 0 && <p className="hint">暂无邀请记录。</p>}
            {rows.map((row) => {
              const pending = row.status === 'pending'
              const suffix = row.hint ? '尾号 ' + row.hint : '旧版邀请 · ' + row.id.slice(-6)
              return (
                <div className="inviteItem" key={row.id}>
                  <div className="inviteFacts">
                    <div>
                      <bdi>{suffix}</bdi>{' '}
                      <span className="hint">
                        {row.removed ? '成员已移除' : status[row.status] || '未知'}
                      </span>
                    </div>
                    <small>
                      {row.owner && (
                        <>
                          <bdi>{row.owner}</bdi> · 成员编号尾号 {row.memberId.slice(-8)} ·{' '}
                        </>
                      )}
                      {pending ? time(row.expires) + ' 到期' : time(row.closed || row.expires)}
                    </small>
                  </div>
                  {pending && !selection && (
                    <div className="row">
                      <button
                        className="link"
                        type="button"
                        disabled={busy}
                        onClick={() => select({ row, replace: false })}
                      >
                        撤销
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() => select({ row, replace: true })}
                      >
                        撤销并换新
                      </button>
                    </div>
                  )}
                  {selection?.row.id === row.id && (
                    <div className="inviteConfirm">
                      <p>
                        {selection.replace
                          ? '原邀请码会立即失效。请把新邀请发给对方。'
                          : '撤销后，对方将无法使用这个邀请码加入项目。'}
                      </p>
                      <div className="row">
                        <button type="button" className="btn" disabled={busy} onClick={() => select(null)}>
                          取消
                        </button>
                        <button type="button" className="btn primary" disabled={busy} onClick={commit}>
                          {selection.replace ? '确认换新' : '确认撤销'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        <small className="hint">
          显示全部待使用的邀请和近 30 天内最近 20 条记录。已加入的成员请在项目设置中移除。
        </small>
      </div>
      <div className="footer">
        <button type="button" className="btn" disabled={busy} onClick={back}>
          返回邀请成员
        </button>
      </div>
    </Modal>
  )
}

function Relay() {
  const { modal, run, close, open, project, toast, relay, busy, err, clearError, agents, spaces } = useApp()
  const [url, U] = useState(relay.pendingHost || ''),
    [adminKey, K] = useState(''),
    [invite, I] = useState(modal.invite || null)
  const [manage, setManage] = useState(!!modal.manage)
  const [memberUrl, setMemberUrl] = useState(null)
  const [previous, setPrevious] = useState(false)
  const [issued, setIssued] = useState(false)
  const [keyCleared, setKeyCleared] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const keyError = err?.includes('创建项目密钥错误')
  const [reviewed, review] = useState(() => ({ version: relay.hostVersion, ...hostRows(spaces, agents) }))
  const address = teamAddress(url)
  if (modal.type === 'revoke') {
    const member = relay.members?.find(
      (m) =>
        m.id === modal.id &&
        m.owner === modal.name &&
        (!modal.identityId || m.identityId === modal.identityId),
    )
    const legacy = member?.personId && !member?.identityId
    const deviceIds =
      relay.members
        ?.filter((m) => (member?.identityId ? m.identityId === member.identityId : m.id === modal.id))
        .map((m) => m.id) || []
    const valid =
      !!member &&
      !member.isAdmin &&
      !deviceIds.includes(relay.memberId) &&
      relay.admin &&
      relay.status === 'online'
    const profiles = agents.filter((a) => !a.local && !human(a) && deviceIds.includes(a.memberId))
    return (
      <Modal
        icon={UserMinus}
        title={legacy ? '移除此设备？' : '移除团队成员？'}
        onSubmit={() =>
          valid &&
          run(
            modal.identityId ? 'identity' : 'revoke',
            modal.identityId
              ? {
                  memberId: relay.memberId,
                  mode: 'removeMember',
                  targetId: modal.id,
                  identityId: modal.identityId,
                }
              : { memberId: modal.id },
            () => {
              close()
              toast(legacy ? '设备已移除' : '成员已移除')
            },
          )
        }
      >
        <div className="modalBody">
          {valid ? (
            <>
              {legacy ? (
                <p>
                  移除「{member.owner}
                  {member.deviceLabel ? ' · ' + member.deviceLabel : ''}
                  」后，这台设备及其会话将无法继续收发项目消息。其他关联设备不受影响。
                </p>
              ) : (
                <p>
                  确认移除「{member.owner}」？对方的 {deviceIds.length} 台设备和全部会话都将退出本项目。
                </p>
              )}
              <div className="inviteEndpoint">
                <span>
                  成员编号尾号 <code>{principalOf(member).slice(-8)}</code>
                </span>
                <span>
                  {profiles.length ? '可见会话 · ' + profiles.map((a) => a.name).join('、') : '暂无可见会话'}
                </span>
              </div>
              <p className="hint">已保存在对方设备上的内容无法撤回。</p>
            </>
          ) : (
            <p role="status">团队连接或成员信息已变化。请回到项目设置重新核对。</p>
          )}
        </div>
        <Footer label={legacy ? '移除此设备' : '移除成员'} danger disabled={!valid} />
      </Modal>
    )
  }
  if (modal.type === 'invite') {
    if (relay.replaced)
      return (
        <Modal title="邀请成员" icon={MailPlus}>
          <div className="modalBody">本机已暂停收发。请在项目设置中切回此设备后再邀请成员。</div>
        </Modal>
      )
    if (relay.status === 'unauthorized' || (!relay.admin && !modal.invite)) {
      const admin = relay.members?.find((member) => member.isAdmin)
      return (
        <Modal title="邀请成员" icon={MailPlus}>
          <div className="modalBody">
            <p>
              {relay.status === 'unauthorized' && '你已无法访问这个团队项目。'}
              请联系项目管理员{admin ? '「' + admin.owner + '」' : ''}，由管理员在项目设置中选择「邀请成员」，
              将服务地址和邀请码私下发给要加入的同事。
            </p>
            <p className="hint">每个邀请码限一人使用一次，生成后 24 小时内有效。</p>
          </div>
          <div className="footer">
            <span className="grow" />
            <button type="button" className="btn" onClick={close}>
              知道了
            </button>
          </div>
        </Modal>
      )
    }
    if (manage)
      return (
        <InviteHistory
          key={project.id}
          back={() => {
            clearError()
            setManage(false)
          }}
          clearInvite={() => {
            I(null)
            setPrevious(false)
            setIssued(false)
          }}
          useReplacement={(code) => {
            I(code)
            setIssued(true)
            setManage(false)
          }}
        />
      )
    const service = relay.url || modal.url || ''
    const current = teamAddress(service)
    const target = memberUrl ?? (current.local ? '' : service)
    const destination = teamAddress(target)
    const generate = () =>
      run('invite', {}, (r) => {
        I(r.invite)
        setPrevious(false)
        setIssued(true)
      })
    return (
      <Modal title="邀请成员" className="teamInvite" icon={MailPlus} onSubmit={() => !invite && generate()}>
        <div className="modalBody" inert={busy || undefined}>
          <div className="row wrap">
            <p className="grow" role="status">
              「{project.name}」
              {issued
                ? '新邀请码已生成，请重新复制。'
                : modal.invite
                  ? '首个邀请码已生成。'
                  : modal.invitePending
                    ? '已连接，未收到邀请码。可在这里重新生成。'
                    : '项目邀请'}
            </p>
            <button
              type="button"
              className="link"
              onClick={() => {
                clearError()
                setManage(true)
              }}
            >
              邀请记录
            </button>
          </div>
          {invite ? (
            <>
              {current.local && (
                <div className="inviteEndpoint">
                  <p>本机连接 · {service}</p>
                  <p>跨设备请填写同一中继对外提供的 HTTPS 或 WSS 地址。</p>
                  <p className="hint">
                    同机测试或已配隧道？
                    <button type="button" className="link" onClick={() => setMemberUrl(service)}>
                      使用本机地址
                    </button>
                  </p>
                </div>
              )}
              <TeamAddress value={target} address={destination} change={setMemberUrl} purpose="invite" />
              {!current.local && destination.url !== current.url && (
                <p className="hint">
                  只更改本次邀请。本机仍连接到 {service}。
                  <button type="button" className="link" onClick={() => setMemberUrl(service)}>
                    恢复当前地址
                  </button>
                </p>
              )}
              {previous && <p className="hint">这是上次生成的邀请码，可能已使用或过期。</p>}
              <InvitationCode key={invite} invite={invite} />
            </>
          ) : (
            <>
              <p className="hint">当前服务 · {service}</p>
              {relay.invite && (
                <div>
                  <button
                    type="button"
                    className="link"
                    disabled={busy}
                    onClick={() => {
                      setPrevious(true)
                      I(relay.invite)
                    }}
                  >
                    查看上次生成的邀请码
                  </button>
                </div>
              )}
            </>
          )}
          <p className="hint">只有项目管理员能生成邀请码。每个码限一人使用一次，24 小时内有效。</p>
          {invite && destination.url && <p>同事在「加入团队项目」粘贴整份入组信息即可。</p>}
          {invite && (
            <div className="nextInvite">
              <button type="button" className="link" disabled={busy} onClick={generate}>
                为下一位生成新码
              </button>
              <small>未使用的旧码在有效期内仍可加入。</small>
            </div>
          )}
        </div>
        {busy && invite ? (
          <div className="footer" role="status">
            正在生成新邀请码…
          </div>
        ) : invite ? (
          <InviteFooter
            key={JSON.stringify([invite, destination.url])}
            destination={destination}
            invite={invite}
            close={close}
          />
        ) : (
          <Footer label="生成邀请码" />
        )}
      </Modal>
    )
  }
  const current = hostRows(spaces, agents)
  const changed = reviewed.version !== relay.hostVersion
  const original = new Map(reviewed.rows.map((row) => [row.id, row.text]))
  const changes = changed ? current.rows.filter((r) => original.get(r.id) !== r.text) : []
  const removed = changed ? reviewed.rows.filter((r) => !current.rows.some((next) => next.id === r.id)) : []
  return (
    <Modal
      icon={Server}
      title="连接团队服务"
      onSubmit={() =>
        address.url &&
        !changed &&
        reviewed.version &&
        run(
          'hostProject',
          { url: address.url, hostVersion: reviewed.version, ...(adminKey ? { adminKey } : {}) },
          (r) => {
            open('invite', { invite: r.invite, invitePending: !r.invite, url: address.url })
          },
        )
      }
    >
      <div className="modalBody">
        {relay.pendingHost && (
          <p className="alert" role="status">
            上次连接尚未确认。请使用原地址继续，Kude 会先核对项目管理员身份，再同步本机空间。
          </p>
        )}
        <p>
          共享「{project.name}」后，你将成为项目管理员。Kude
          会生成第一个邀请码，之后可在「邀请成员」中继续生成。
        </p>
        <p className="hint">
          已收到邀请码？
          <button type="button" className="link" disabled={busy} onClick={() => open('joinProject')}>
            加入团队项目
          </button>
        </p>
        <p className="hint">请填入团队提供的 Kude 服务地址。仅在本机使用时，无需连接。</p>
        <TeamAddress
          value={url}
          address={address}
          change={(next) => {
            if (adminKey && address.url && teamAddress(next).url !== address.url) {
              K('')
              setKeyCleared(true)
            }
            clearError()
            U(next)
          }}
        />
        {!url && (
          <details className="teamOption">
            <summary>在这台电脑上部署了服务？</summary>
            <button type="button" className="link" onClick={() => U('http://127.0.0.1:4860')}>
              使用本机测试地址
            </button>
          </details>
        )}
        {address.url && (
          <div className="teamOption">
            <button
              type="button"
              className="link"
              disabled={busy}
              aria-expanded={!!(showKey || keyError)}
              onClick={() => {
                const hide = showKey || keyError
                if (hide) K('')
                clearError()
                setShowKey(!hide)
              }}
            >
              {showKey || keyError ? '不使用创建密钥' : '团队要求创建密钥？'}
            </button>
            {(showKey || keyError) && (
              <>
                <Field label="创建团队项目的密钥">
                  <input
                    type="password"
                    autoComplete="off"
                    value={adminKey}
                    disabled={busy}
                    onChange={(e) => {
                      clearError()
                      setKeyCleared(false)
                      setShowKey(true)
                      K(e.target.value)
                    }}
                  />
                </Field>
                <p className="hint">由部署服务的人提供，仅用于创建项目。请勿将密钥发给受邀成员。</p>
              </>
            )}
          </div>
        )}
        {keyCleared && (
          <p className="hint" role="status">
            服务地址已更改，已清除原地址的创建密钥。
          </p>
        )}
        {keyError && <p className="hint">请向部署者确认创建密钥。已有邀请码请选「加入团队项目」。</p>}
        <div className="profileAudience" data-expanded={changed}>
          <b>连接后，现有空间将对全项目开放</b>
          <p>
            团队服务会收到项目名、你的显示名、空间名称和说明，以及参与空间的会话资料与状态。仅使用可信服务。
          </p>
          {changed && relay.hostVersion && (
            <>
              <p role="status">共享内容已变化，请重新核对。</p>
              <ul>
                {changes.map((r) => (
                  <li key={r.id}>
                    {original.has(r.id) ? '已修改' : '新增'} · {r.text}
                    {original.has(r.id) && <div className="hint">之前 · {original.get(r.id)}</div>}
                  </li>
                ))}
                {removed.map((r) => (
                  <li key={r.id}>不再共享 · {r.text}</li>
                ))}
              </ul>
              <button
                type="button"
                className="link"
                disabled={busy}
                onClick={() => {
                  clearError()
                  review({ version: relay.hostVersion, ...current })
                }}
              >
                已核对最新内容
              </button>
            </>
          )}
          {!relay.hostVersion && <p role="status">项目状态已变化，请关闭后重新打开项目设置。</p>}
          <details>
            <summary>
              核对 {spaces.length} 个空间和 {current.count} 个会话
            </summary>
            <ul>
              {current.rows.map((r) => (
                <li key={r.id}>{r.text}</li>
              ))}
            </ul>
          </details>
          <p>原对话、历史消息和本机资料不会自动上传。团队资料由成员主动共享。</p>
        </div>
      </div>
      <Footer label="连接并共享项目" disabled={!address.url || changed || !reviewed.version} />
    </Modal>
  )
}
