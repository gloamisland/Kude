import { packagedById, packagedByLabel } from '../plugins/catalog.mjs'
import { createPortal } from 'react-dom'
import React, { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  Folder,
  Hash,
  History,
  Laptop,
  LockKeyhole,
  Puzzle,
  MessageCircleQuestion,
  Radio,
  RefreshCw,
  Search,
  Unplug,
  X,
} from 'lucide-react'
import {
  Avatar,
  Busy,
  PendingMark,
  CopyButton,
  Empty,
  Field,
  IconButton,
  Modal,
  pretty,
  ProfileAudience,
  useApp,
  useQuery,
  stepButtons,
} from './kit'
import './nativeSessions.css'
import { Citation } from './Citation'
import {
  AcceptQuestion,
  recipientSnapshot,
  RecipientCheck,
  replyDraftKey,
  sessionLabel,
} from './QuestionState'
import { citeVersion } from '../gateway/citation.mjs'
import { SpacePicker } from './SpacePicker'
import { plugins as allPlugins, pluginForAgent } from '../gateway/plugins.mjs'
import { otherAgentLabel } from './hostConfigs.mjs'
import { PluginDirectory } from './PluginDirectory'
import { useDesktop } from './DesktopControls'
import { NewSessions, blankSession } from './NewSessions'

const selectable = (row) => row.available && !row.history && !row.connected
const hostOf = (row, catalog = allPlugins) => {
  if (row.pluginLabel) return row.pluginLabel
  const plugin = pluginForAgent(row, catalog)
  if (plugin?.id === 'config') return otherAgentLabel
  return plugin?.client || plugin?.label || (row.host === 'Other' ? otherAgentLabel : row.host)
}
function useHostName() {
  const { allPlugins: catalog, actor } = useApp()
  return (row) => {
    const current = actor?.[row.id]
    const identity = !row.pluginId && current?.host === row.host && current.name === row.name ? current : row
    return hostOf(identity, catalog)
  }
}
const originalTitle = (row) => {
  const title = row.title?.trim()
  // Never substitute the public project alias for a missing local title.
  return title && title !== hostOf(row) + ' · ' + row.hint ? title : ''
}
const titleOf = (row) => {
  const name = originalTitle(row)
  if (name) return name
  const folder = row.cwd?.split(/[\\/]/).filter(Boolean).pop()
  const when =
    row.updatedAt > 0 && row.updatedAt < 8640000000000000
      ? new Date(row.updatedAt).toLocaleString('zh-CN', {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
      : ''
  return [folder || '未命名会话', when].filter(Boolean).join(' · ')
}
const limit = 12
const discoverHosts = (plugins) => [
  null,
  ...new Set(plugins.filter((p) => p.capabilities.includes('discover')).map((p) => p.label)),
]

// Scan only the open picker. A failed scan blocks consent; obsolete results
// must never authorise a different session or silently reduce the chosen set.
function useSessions(spaceId, active, restore = false) {
  const { request } = useApp()
  const [value, set] = useState({ loading: true })
  const [version, update] = useState(0)
  useEffect(() => {
    if (!active || (!spaceId && !restore)) return
    let stopped = false,
      timer,
      scanning = false
    async function refresh() {
      if (stopped || scanning || document.hidden) return
      clearTimeout(timer)
      scanning = true
      set((old) => ({ ...old, loading: true }))
      try {
        const data = restore
          ? await request('discoverReconnect', {})
          : await request('discoverSessions', { spaceId })
        // A known session without a live target still belongs in the reconnect list.
        if (
          !Array.isArray(data?.sessions) ||
          data.sessions.some(
            (row) =>
              !row ||
              (restore && !Array.isArray(row.spaces)) ||
              (typeof row.key !== 'string' && !(restore && row.key == null)),
          )
        )
          throw new Error('会话列表不完整。')
        if (!stopped) set({ data, loading: false })
      } catch (error) {
        if (!stopped) set((old) => ({ ...old, error: error.message, loading: false, manual: false }))
      } finally {
        scanning = false
        if (!stopped) timer = setTimeout(refresh, 12000)
      }
    }
    // Recheck as soon as the user returns from opening the host window.
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    refresh()
    return () => {
      stopped = true
      clearTimeout(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [spaceId, active, version, request, restore])
  function refresh() {
    set((old) => ({ ...old, manual: true }))
    update((n) => n + 1)
  }
  return { ...value, spaceId, refresh, clearScan: () => set({ loading: true }) }
}

function DiscoveryHelp({ rows, only, warnings = [], hosts }) {
  const [expanded, setExpanded] = useState(!rows.length && warnings.length > 0)
  return (
    <details className="sessionHelp" open={expanded} onToggle={(e) => setExpanded(e.currentTarget.open)}>
      <summary>找不到会话？</summary>
      {hosts
        .slice(1)
        .filter((host) => !only || only === host)
        .map((host) => {
          const found = rows.filter((r) => hostOf(r) === host)
          return (
            <div key={host}>
              <Avatar showHost a={{ host, pluginId: found[0]?.pluginId, name: host }} size={17} dot={false} />
              <div>
                <b>{host}</b>
                <small>
                  {found.length
                    ? '找到 ' + found.length + ' 个 · ' + found.filter(selectable).length + ' 个可接入'
                    : warnings.some((warning) => warning.startsWith(host))
                      ? '请检查上方提示'
                      : '未找到会话'}
                </small>
                <p>
                  {packagedByLabel.get(host)?.presentation?.discovery ||
                    '在 ' + host + ' 中打开会话，切回这里重新查找。'}
                </p>
              </div>
            </div>
          )
        })}
      <p>切回 Kude 会重新查找，不读取对话正文。</p>
    </details>
  )
}

// "web" alone can't distinguish two different checkouts named "web".
// Use the shortest distinct suffix across the whole scan, not just search hits.
function directoryLabels(rows) {
  const labels = new Map()
  const paths = new Set(rows.map((r) => r.cwd).filter(Boolean))
  const suffixes = new Map()
  for (const path of paths) {
    let level = suffixes
    for (const part of path.split(/[\\/]/).filter(Boolean).reverse()) {
      if (!level.has(part)) level.set(part, { count: 0, next: new Map() })
      const node = level.get(part)
      node.count++
      level = node.next
    }
  }
  for (const path of paths) {
    const parts = path.split(/[\\/]/).filter(Boolean)
    let level = suffixes
    let i = parts.length
    while (i && level.get(parts[i - 1]).count > 1) level = level.get(parts[--i]).next
    labels.set(path, i ? parts.slice(i - 1).join('/') : path)
  }
  return labels
}

function SessionRow({ row, directory, disabled, selected, toggle, recent, ambiguous }) {
  const { actor, open } = useApp()
  const canJoin = selectable(row)
  const name = titleOf(row)
  const path = row.cwd || ''
  const agent = row.connected && actor[row.agentId]
  const current = agent?.automatic
  const command = canJoin && row.receiveMode === 'command'
  const probe = canJoin && row.receiveMode === 'probe'
  const Row = current ? 'div' : 'label'
  return (
    <Row className={'sessionRow' + (selected ? ' picked' : '') + (canJoin ? '' : ' unavailable')}>
      <input
        type="checkbox"
        checked={selected}
        disabled={!selected && (disabled || !canJoin)}
        aria-label={[name, hostOf(row), directory, row.hint].filter(Boolean).join(' · ')}
        onChange={toggle}
      />
      <Avatar showHost a={{ host: row.host, pluginId: row.pluginId, name }} size={22} dot={false} />
      <span className="stack">
        <span className="sessionTitle" title={name + ' · 会话编号尾号 ' + row.hint}>
          {recent && <small>新发现</small>}
          <b className="ell" dir="auto">
            {name}
          </b>
        </span>
        <span className="row">
          <small>{hostOf(row)}</small>
          {path && (
            <small className="ell sessionPath" title={path}>
              <Folder size={12} />
              {directory}
            </small>
          )}
          {ambiguous && (
            <small className="sessionHint" title="会话编号尾号">
              {row.hint}
            </small>
          )}
        </span>
        {command && <small className="sessionReason">未连接插件，获取消息时可能需要你确认命令。</small>}
        {!canJoin && row.detail && (
          <small className="sessionReason">{agent ? '已接入 · ' + agent.name : row.detail}</small>
        )}
      </span>
      <span className="sessionAvailability" title={current?.detail || row.detail}>
        <span
          className={
            'connState ' +
            (current ? automaticTone(agent) : command || probe || (row.busy && canJoin) ? 'queueable' : '')
          }
        >
          <i />
          {current
            ? automaticLabel(current)
            : row.connected
              ? '已接入'
              : !canJoin
                ? '暂不可用'
                : command
                  ? '命令接入'
                  : probe
                    ? '待验证插件'
                    : row.busy
                      ? '正忙，仍可接入'
                      : row.agentId
                        ? '可重新接入'
                        : '可接入'}
        </span>
        {current ? (
          <button
            aria-label={'管理 ' + agent.name + ' 的连接'}
            type="button"
            className="link"
            disabled={disabled}
            title={disabled ? '请先取消其他会话的选择' : '查看连接状态和恢复方法'}
            onClick={() => open('automatic', { id: agent.id })}
          >
            管理连接
          </button>
        ) : (
          row.updatedAt > 0 && <small title="最近活动">{pretty(row.updatedAt)}</small>
        )}
      </span>
    </Row>
  )
}

function LocalChoices({ result, selected, toggle, relink, filters, opened, dismiss }) {
  const { canLaunch, plugins = allPlugins, run, busy, toast } = useApp()
  const [install, showInstall] = useState(false)
  const { version } = useDesktop()
  const hosts = discoverHosts(plugins)
  const { query, search, filter, choose } = filters
  const { data, error, loading } = result
  const rows = useMemo(
    () =>
      data?.sessions.filter((row) => hosts.includes(hostOf(row)) && (!relink || row.agentId === relink.id)) ||
      [],
    [data, plugins, relink],
  )
  const directories = useMemo(() => directoryLabels(data?.sessions || []), [data])
  // Keep filters stable while typing. A selected host can disappear during a rescan.
  const choices = hosts.filter((host) => !host || host === filter || rows.some((r) => hostOf(r) === host))
  const normalized = (s) => s.toLowerCase().replaceAll('\\', '/')
  const terms = normalized(query)
    .trim()
    .split(/[\s,，]+/)
    .filter(Boolean)
  const matches = rows.filter((r) => {
    const text = normalized([hostOf(r), r.title, titleOf(r), r.cwd, r.hint, r.name, r.role].join(' '))
    return terms.every((t) => text.includes(t))
  })
  const visible = matches.filter((r) => !filter || hostOf(r) === filter)
  const hidden = Array.from(selected.values()).filter(
    ({ row }) =>
      rows.some((r) => r.key === row.key && selectable(r)) && !visible.some((r) => r.key === row.key),
  )
  const duplicates = useMemo(() => {
    const descriptions = new Set(),
      repeated = new Set()
    for (const row of rows) {
      const key = JSON.stringify([hostOf(row), titleOf(row), row.cwd || ''])
      if (descriptions.has(key)) repeated.add(key)
      descriptions.add(key)
    }
    return (row) => repeated.has(JSON.stringify([hostOf(row), titleOf(row), row.cwd || '']))
  }, [rows])
  const ready = visible.filter(selectable)
  const other = visible.filter((r) => !selectable(r) && !r.history)
  const history = visible.filter((r) => r.history)
  const [historyLimit, moreHistory] = useState(24)
  useEffect(() => moreHistory(24), [query, filter])
  // The host opens its own UI and does not tell us which thread the person
  // created. Mark differences as candidates only. Keep the opaque key as the
  // sole identity used for selection, review and the binding request.
  const recent = new Set(
    opened?.known && !error
      ? ready.filter((r) => r.pluginId === opened.id && !r.agentId && !opened.known.has(r.hint))
      : [],
  )
  const waiting = opened && !error && !query.trim() && (!filter || filter === opened.label)
  return (
    <>
      {waiting && (
        <div className="sessionReturn">
          <Laptop size={16} />
          <div role="status">
            <b>已请求打开 {opened.label}</b>
            <p>
              {recent.size
                ? '新发现 ' + recent.size + ' 个可接入会话，已排在前面。请核对标题和目录后勾选。'
                : '在新对话中发出第一条消息，切回这里会自动刷新。请核对后勾选。'}
            </p>
          </div>
          <IconButton title="关闭查找提示" onClick={dismiss}>
            <X size={14} />
          </IconButton>
        </div>
      )}
      {!!rows.length && !relink && (
        <div className="sessionSearch">
          {(choices.length > 2 || filter) && (
            <div className="agentModes" onKeyDown={stepButtons} role="group" aria-label="筛选客户端">
              {choices.map((host) => (
                <button
                  type="button"
                  key={host || ''}
                  title={host || '全部'}
                  onClick={() => choose(host)}
                  aria-pressed={filter === host}
                >
                  <span className="ell">{host || '全部'}</span>
                  <small>{!host ? matches.length : matches.filter((r) => hostOf(r) === host).length}</small>
                </button>
              ))}
            </div>
          )}
          <div className="searchbox">
            <Search size={14} />
            <input
              aria-label="搜索本机会话"
              placeholder="搜索会话、目录或职责"
              value={query}
              onChange={(e) => search(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Escape' && query) {
                  e.preventDefault()
                  search('')
                }
                if (e.key === 'Enter') {
                  e.preventDefault()
                  if (
                    e.repeat ||
                    loading ||
                    error ||
                    !terms.length ||
                    visible.length !== 1 ||
                    !selectable(visible[0])
                  )
                    return
                  if (selected.has(visible[0].key) || selected.size < limit) toggle(visible[0])
                }
              }}
            />
            {query && (
              <IconButton title="清空搜索" onClick={() => search('')}>
                <X size={13} />
              </IconButton>
            )}
          </div>
        </div>
      )}
      {!relink && !!terms.length && visible.length > history.length && (
        <small className="sessionMatch" role="status">
          {visible.length === 1 &&
          ready.length === 1 &&
          !loading &&
          !error &&
          (selected.has(ready[0].key) || selected.size < limit)
            ? selected.has(ready[0].key)
              ? '按 Enter 取消选择'
              : '按 Enter 勾选，核对身份后再接入'
            : '找到 ' + visible.length + ' 条会话 · ' + ready.length + ' 条可接入'}
        </small>
      )}
      {hidden.length > 0 && (
        <div className="sessionHidden" role="group" aria-label="筛选之外的已选会话">
          <small>另选了 {hidden.length} 个会话</small>
          {hidden.map(({ row }) => (
            <button
              key={row.key}
              type="button"
              aria-label={'取消选择 ' + titleOf(row) + ' · ' + row.hint}
              title={hostOf(row) + ' · ' + titleOf(row) + ' · ' + row.hint}
              onClick={() => toggle(row)}
            >
              <span className="ell">{titleOf(row)}</span>
              <small className="sessionHint">{row.hint}</small>
              <X size={12} />
            </button>
          ))}
        </div>
      )}
      {error && (
        <p className="alert error" role="alert">
          {error} 请刷新后重试。
        </p>
      )}
      {!!data?.warnings?.length && (
        <p role="status" className="hint sessionWarn">
          {data.warnings.join(' ')}
        </p>
      )}
      {!data ? (
        loading && <Busy text="正在查找本机会话…" />
      ) : waiting && !visible.length ? (
        <div role="status" className="sessionMissing">
          {loading ? '正在查找…' : '暂未发现 ' + opened.label + ' 会话'}
        </div>
      ) : !rows.length ? (
        <div className="sessionMissing">
          <strong>{relink ? '尚未找到原会话' : '暂未发现本机会话'}</strong>
          <p>
            {relink
              ? '请在 ' +
                hostOf(relink, plugins) +
                ' 打开「' +
                relink.name +
                '」的原会话。重新接入会保留已有身份和消息。'
              : canLaunch
                ? '打开要接入的对话后切回 Kude，或直接新建会话。'
                : '在 Agent 中打开对话，发出第一条消息后切回这里。'}
          </p>
        </div>
      ) : !visible.length ? (
        <Empty
          icon={Search}
          title={filter && matches.length ? filter + ' 中没有匹配的会话' : '没有匹配的会话'}
        >
          <button
            type="button"
            className="btn"
            onClick={() => {
              if (filter && matches.length) choose(null)
              else search('')
            }}
          >
            {filter && matches.length ? '在全部工具中查看 ' + matches.length + ' 条结果' : '清空搜索条件'}
          </button>
        </Empty>
      ) : (
        <div className="sessionChoices" role="group" aria-label="发现的会话">
          {[...recent, ...ready.filter((r) => !recent.has(r)), ...other].map((r) => (
            <SessionRow
              key={r.key}
              row={r}
              ambiguous={duplicates(r)}
              recent={recent.has(r)}
              directory={directories.get(r.cwd)}
              disabled={r.connected ? selected.size > 0 : selected.size >= limit}
              selected={selected.has(r.key)}
              toggle={() => toggle(r)}
            />
          ))}
          {!!history.length && (
            <section className="sessionHistory" aria-label="历史会话">
              <div className="historyHeader">
                <b>
                  <History size={14} aria-hidden="true" />
                  历史会话 · {history.length}
                </b>
                <small>
                  {history.some((r) => r.canResume)
                    ? '先打开对话，再回到这里勾选。也可以在对应工具中打开。'
                    : '在' +
                      (new Set(history.map((r) => hostOf(r))).size === 1
                        ? ' ' + hostOf(history[0]) + ' '
                        : '对应工具') +
                      '打开会话，回到这里勾选。'}
                </small>
              </div>
              {history.slice(0, historyLimit).map((r) => (
                <div className="historyRow" key={r.key}>
                  <Avatar
                    showHost
                    a={{ host: r.host, pluginId: r.pluginId, name: titleOf(r) }}
                    size={19}
                    dot={false}
                  />
                  <div className="stack">
                    <bdi className="ell" title={titleOf(r)}>
                      {titleOf(r)}
                    </bdi>
                    <small className="ell" title={r.cwd || hostOf(r)}>
                      {[!filter && hostOf(r), directories.get(r.cwd), duplicates(r) && '尾号 ' + r.hint]
                        .filter(Boolean)
                        .join(' · ') || hostOf(r)}
                    </small>
                  </div>
                  <div className="historyAside">
                    {r.updatedAt > 0 && r.updatedAt < 8640000000000000 && (
                      <small title={new Date(r.updatedAt).toLocaleString()}>{pretty(r.updatedAt)}</small>
                    )}
                    {r.canResume && (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={busy || loading || !!error}
                        onClick={() =>
                          run(
                            'resumePluginSession',
                            { spaceId: result.spaceId, key: r.key },
                            (resultState) => {
                              if (resultState.opened) {
                                toast('已请求打开会话，切回 Kude 后会自动刷新')
                                result.refresh()
                              }
                            },
                            true,
                          )
                        }
                      >
                        打开会话
                      </button>
                    )}
                    {originalTitle(r) && <CopyButton text={originalTitle(r)} title="复制会话标题" />}
                  </div>
                </div>
              ))}
              {history.length > historyLimit && (
                <button type="button" className="btn sm" onClick={() => moreHistory((n) => n + 24)}>
                  显示更多历史会话
                </button>
              )}
            </section>
          )}
        </div>
      )}
      {selected.size >= limit && <small>一次最多接入 {limit} 个会话。</small>}
      {hosts.length > 1 && data && !error && !query.trim() && (
        <div className="sessionAssistance">
          <DiscoveryHelp
            hosts={hosts}
            key={rows.length ? 'found' : 'missing'}
            rows={rows}
            warnings={data.warnings}
            only={relink ? hostOf(relink, plugins) : filter}
          />
          {version && (
            <button className="btn sm" type="button" onClick={() => showInstall(true)}>
              <Puzzle size={14} />
              检查 Agent 插件
            </button>
          )}
        </div>
      )}
      {install &&
        createPortal(
          <PluginDirectory
            onClose={() => {
              showInstall(false)
              result.refresh()
            }}
          />,
          document.body,
        )}
    </>
  )
}

function OwnMentions({ checked, onChange }) {
  return (
    <label className="ownMentions">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        处理空间里的新 @
        <small>你、同事或其他会话提及时，已连接的插件可在原讨论回复。仅处理接入后的新消息。</small>
      </span>
    </label>
  )
}
function Review({ selection, change, space, duplicates, ownMentions, setOwnMentions }) {
  return (
    <>
      <div className="sessionTerms">
        <Radio size={18} />
        <div>
          <b>接入后</b>
          <p>私聊会通知在线会话，可能消耗模型额度。完全退出 Kude 后需要重新连接。</p>
          <OwnMentions checked={ownMentions} onChange={setOwnMentions} />
          <details className="guidePreview">
            <summary>会话能看到什么</summary>
            <p>
              会话可以查看「{space.name}
              」里的讨论和发给自己的私聊。项目资料库的文件正文按需读取。原有对话不会自动共享。
            </p>
          </details>
        </div>
      </div>
      <ProfileAudience ids={[space.id]} />
      <p className="hint">每个会话只加入一个空间。原会话标题和目录仅你可见。</p>
      <div className="reviewSessions">
        {selection.map(({ row, name, role }, index) => (
          <section key={row.key}>
            <div className="row" title={'会话编号尾号 ' + row.hint}>
              <Avatar
                showHost
                a={{ host: row.host, pluginId: row.pluginId, name: titleOf(row) }}
                size={18}
                dot={false}
              />
              <b title={titleOf(row)} className="ell">
                {titleOf(row)}
              </b>
              <small>{hostOf(row)}</small>
              {selection.some(
                ({ row: other }) =>
                  other.key !== row.key &&
                  other.cwd === row.cwd &&
                  titleOf(other) === titleOf(row) &&
                  hostOf(other) === hostOf(row),
              ) && <small className="sessionHint">{row.hint}</small>}
            </div>
            {row.receiveMode === 'command' && (
              <p className="sessionModeNotice">
                通过终端命令查收，可能弹出审批。会话不会自动发回答案。要直接回复，请先在 {hostOf(row)} 加载
                Kude 插件，再刷新列表。
              </p>
            )}
            {row.receiveMode === 'probe' && (
              <p className="sessionModeNotice">
                接入时会向这条会话发送一次插件连接提醒。插件确认后即可接收消息。
              </p>
            )}
            {row.cwd && (
              <small className="reviewDirectory" dir="auto" title={row.cwd}>
                <Folder size={12} />
                {row.cwd}
              </small>
            )}
            {row.agentId && <small>将沿用已有身份「{row.name}」及其协作记录。</small>}
            {row.busy && <small className="sessionWarn">会话正在执行任务，可能稍后才会处理连接请求。</small>}
            <div className="publicFields">
              <Field
                label="项目内名称"
                hint={index === 0 ? '团队会看到名称和职责。建议按分工命名。' : undefined}
              >
                <input
                  aria-label={'项目内名称 ' + (index + 1)}
                  required
                  maxLength={48}
                  placeholder="例如，前端开发"
                  value={name}
                  onChange={(e) => change(row.key, 'name', e.target.value)}
                />
              </Field>
              <Field label="负责内容（选填）">
                <input
                  aria-label={'负责内容 ' + (index + 1)}
                  maxLength={120}
                  placeholder="填写职责，方便其他会话找到它"
                  value={role}
                  onChange={(e) => change(row.key, 'role', e.target.value)}
                />
              </Field>
            </div>
          </section>
        ))}
      </div>
      {duplicates && (
        <small role="alert" className="sessionWarn">
          请为每个会话设置不同的项目内名称。
        </small>
      )}
    </>
  )
}

export const canReconnect = (a) =>
  a.local && a.autoLinked && !a.paused && !a.automatic && !a.connected && !a.pairing && a.spaceIds.length > 0

export function RecoveryNotice() {
  const { agents, session, open, relay } = useApp()
  const [hidden, hide] = useState(session.hiddenRecovery || new Map())
  const waiting = agents.filter(
    (a) => canReconnect(a) && a.recoveryPending > 0 && (hidden.get(a.id) || 0) < a.recoveryLatest,
  )
  if (relay.status === 'unauthorized' || !waiting.length) return null
  const ids = waiting.map((a) => a.id)
  const count = waiting.reduce((n, a) => n + a.recoveryPending, 0)
  return (
    <div className="recoveryNotice" role="region" aria-label="本机待收消息">
      <Radio size={16} />
      <button
        className="grow recoveryInspect"
        onClick={() => open('reconnect', { ids, preview: true })}
        title={waiting.map((a) => a.name + ' · ' + a.recoveryPending + ' 条').join('\n')}
      >
        {waiting.length === 1 ? <bdi>{waiting[0].name}</bdi> : waiting.length + ' 个本机会话'}
        {' 有 ' + count + ' 条定向消息待收'}
        <span className="recoveryHint"> · 已断开连接</span>
        <span className="previewAction">查看待收</span>
      </button>
      <button className="btn sm" onClick={() => open('reconnect', { ids })}>
        核对并恢复
      </button>
      <IconButton
        title="暂时隐藏，收到新消息时再提示"
        onClick={() => {
          session.hiddenRecovery = new Map([...hidden, ...waiting.map((a) => [a.id, a.recoveryLatest])])
          hide(session.hiddenRecovery)
        }}
      >
        <X size={14} />
      </IconButton>
    </div>
  )
}

function PendingList({ agent, space }) {
  const { actor, go, agents, openById, spaces } = useApp()
  const [offset, move] = useState(0)
  const [retry, refresh] = useState(0)
  const { data, loading, error } = useQuery(
    'previewRecovery',
    { id: agent.id, spaceId: space.id, spaceIds: agent.spaceIds, offset },
    [retry, agents.filter((a) => !a.paused).map((a) => [a.id, a.spaceIds])],
  )
  return (
    <>
      <div className="row wrap pendingTitle">
        <strong className="ell grow">
          {agent.spaceIds.length > 1 ? agent.spaceIds.length + ' 个空间' : space.name} · {agent.name}
        </strong>
        <small>
          {agent.recoveryQuestions} 个问题 · {agent.recoveryPending - agent.recoveryQuestions} 条回复
        </small>
      </div>
      {loading && <p role="status">正在读取本机消息…</p>}
      {error && (
        <div className="alert" role="alert">
          {error}{' '}
          <button className="link" onClick={() => refresh(retry + 1)}>
            重试
          </button>
        </div>
      )}
      {data?.items.map((m) => {
        const sender = actor[m.from]
        return (
          <article key={m.id} className="pendingItem">
            {agent.spaceIds.length > 1 && <small># {spaces.find((s) => s.id === m.spaceId)?.name}</small>}
            <div className="row">
              <span className="ell grow" title={sender?.role}>
                <bdi>{sender?.name || '项目成员'}</bdi>
                {sender?.host !== 'Human' && sender?.owner && ' · ' + sender.owner}
              </span>
              <small>
                {m.kind === 'ask' ? '提问' : '回复'} · {pretty(m.createdAt)}
              </small>
            </div>
            {m.question && (
              <details>
                <summary>查看原问题</summary>
                <Citation body={m.question} />
                <p dir="auto">{citeVersion(m.question, null)}</p>
              </details>
            )}
            <Citation body={m.body} />
            <p dir="auto">{citeVersion(m.body, null)}</p>
            <div className="row wrap">
              <button type="button" className="link" onClick={() => go('room', m.spaceId, m.id)}>
                打开原讨论
              </button>
              <AcceptQuestion
                row={m}
                after={() =>
                  openById.has(m.id)
                    ? go('inbox', m.spaceId, { tab: 'todo', id: m.id })
                    : go('room', m.spaceId, m.id)
                }
              />
            </div>
          </article>
        )
      })}
      {data && !data.items.length && <p>这页已没有待收消息。</p>}
      {(!!offset || data?.more) && (
        <div className="row">
          <button className="btn sm" disabled={!offset} onClick={() => move(offset - 5)}>
            上一页
          </button>
          <span className="grow">第 {offset / 5 + 1} 页</span>
          <button className="btn sm" disabled={!data?.more} onClick={() => move(offset + 5)}>
            下一页
          </button>
        </div>
      )}
    </>
  )
}

export function PendingPreview() {
  const { agents, spaces, modal, relay, offline, open, close } = useApp()
  const waiting =
    offline || relay.status === 'unauthorized'
      ? []
      : agents.filter((a) => modal.ids.includes(a.id) && canReconnect(a) && a.recoveryPending)
  const [chosen, pick] = useState(() => waiting[0]?.id)
  const agent = waiting.find((a) => a.id === chosen)
  const space = spaces.find((s) => s.id === agent?.spaceIds[0])
  return (
    <Modal title="待收消息" icon={Radio} className="sessionPicker pendingPreview">
      <div className="modalBody">
        <p className="hint">仅查看本机已送达的定向消息。不会标为已读，也不会启动会话或发送提醒。</p>
        {(waiting.length > 1 || (!agent && waiting.length > 0)) && (
          <div className="row wrap pendingChoices">
            {waiting.map((a) => (
              <button key={a.id} className="btn sm" aria-pressed={a === agent} onClick={() => pick(a.id)}>
                {a.name} · {a.recoveryPending}
              </button>
            ))}
          </div>
        )}
        {agent && space ? (
          <PendingList
            key={JSON.stringify([
              agent.id,
              agent.spaceIds,
              agent.recoveryPending,
              agent.recoveryQuestions,
              agent.recoveryLatest,
            ])}
            agent={agent}
            space={space}
          />
        ) : (
          <p role="status">会话状态或项目权限已变化，请返回项目重新核对。</p>
        )}
      </div>
      <div className="footer">
        <button className="btn" onClick={close}>
          关闭预览
        </button>
        {agent && space && (
          <button className="btn primary" onClick={() => open('reconnect', { ids: [agent.id] })}>
            核对原会话
          </button>
        )}
      </div>
    </Modal>
  )
}

export function Reconnect({ ids } = {}) {
  const [ownMentions, setOwnMentions] = useState(true)
  const { actor, modal, spaces, run, busy, close, offline, clearError, relay } = useApp()
  const [selected, pick] = useState([])
  const [joined, finish] = useState(null)
  const blocked = !!offline || relay.status === 'unauthorized'
  const { data, loading, error, refresh } = useSessions(null, !joined && !busy && !blocked, true)
  if (joined) return <Joined ids={joined} space={spaces.find((s) => s.id === modal.spaceId)} />
  const rows = blocked
    ? []
    : (data?.sessions || []).filter(
        (r) =>
          (ids || modal.ids).includes(r.id) &&
          actor[r.id] &&
          canReconnect(actor[r.id]) &&
          actor[r.id].spaceIds[0] === r.spaceId &&
          r.spaces.length === actor[r.id].spaceIds.length &&
          r.spaces.every(
            (s, i) =>
              actor[r.id].spaceIds[i] === s.id && spaces.some((x) => x.id === s.id && x.name === s.name),
          ) &&
          actor[r.id].name === r.name &&
          spaces.some((s) => s.id === r.spaceId && s.name === r.spaceName),
      )
  const ready = rows.filter((r) => r.key)
  const withMessages = ready.filter((r) => actor[r.id].recoveryPending > 0)
  const invalid = selected.filter((s) => !ready.some((r) => r.key === s.key && r.id === s.id))
  const locked = busy || blocked || loading || !!error
  function choose(list) {
    clearError()
    pick(list.map(({ id, key }) => ({ id, key })))
  }
  return (
    <Modal title="重连会话" icon={Radio} className="sessionPicker reconnect">
      <div className="modalBody">
        <p>勾选要重新接入的原会话。每个会话保留原来的身份、空间和消息记录。</p>
        <div className="row wrap recoveryActions">
          <b className="grow">{loading ? '正在查找原会话…' : ready.length + ' 个可恢复'}</b>
          <IconButton title="刷新原会话" disabled={busy || loading || blocked} onClick={refresh}>
            <RefreshCw size={15} />
          </IconButton>
          <div className="row wrap">
            {withMessages.length > 0 &&
              withMessages.length < ready.length &&
              withMessages.length <= limit && (
                <button type="button" className="link" disabled={locked} onClick={() => choose(withMessages)}>
                  只选有待收消息的会话
                </button>
              )}
            {ready.length > 1 && ready.length <= limit && (
              <button type="button" className="link" disabled={locked} onClick={() => choose(ready)}>
                全选可恢复会话
              </button>
            )}
            {!!selected.length && (
              <button type="button" className="link" disabled={busy} onClick={() => choose([])}>
                清空选择
              </button>
            )}
          </div>
        </div>
        {(blocked || error) && (
          <p role="alert" className="alert">
            {blocked ? '项目暂不可用，请检查网关连接和项目权限。' : error}
          </p>
        )}
        {!blocked &&
          data?.warnings.map((w) => (
            <small key={w} className="sessionWarn">
              {w}
            </small>
          ))}
        {!locked && !rows.length && (
          <p className="hint">没有需要恢复的会话。请返回项目 Agent 核对当前连接。</p>
        )}
        {!!invalid.length && !blocked && (
          <div role="alert" className="alert row wrap">
            <span className="grow">已选会话发生变化，请重新核对。未恢复任何会话。</span>
            <button
              type="button"
              className="btn sm"
              disabled={busy}
              onClick={() => choose(selected.filter((s) => !invalid.includes(s)))}
            >
              移除失效选择
            </button>
          </div>
        )}
        {spaces.map((space) => {
          const group = rows.filter((r) => r.spaceId === space.id)
          return (
            !!group.length && (
              <section key={space.id}>
                <h3 className="row">
                  <Hash size={14} />
                  <span className="ell">{space.name}</span>
                </h3>
                {group.map((r) => {
                  const checked = selected.some((s) => s.key === r.key && s.id === r.id)
                  const pending = actor[r.id].recoveryPending
                  return (
                    <label className="recoverRow" key={r.id}>
                      <input
                        type="checkbox"
                        aria-label={r.name + ' · ' + space.name + ' · ' + hostOf(r)}
                        checked={checked}
                        disabled={
                          busy || !r.key || (!checked && (selected.length >= limit || invalid.length > 0))
                        }
                        onChange={() =>
                          choose(checked ? selected.filter((s) => s.id !== r.id) : [...selected, r])
                        }
                      />
                      <Avatar showHost a={actor[r.id]} size={21} dot={false} />
                      <span className="stack grow">
                        <span className="row">
                          <b className="ell" title={r.name}>
                            {r.name}
                          </b>
                          <small>{hostOf(r)}</small>
                          {r.hint && <small className="sessionHint">{r.hint}</small>}
                        </span>
                        {(r.title || r.cwd) && (
                          <small
                            className="ell"
                            dir="auto"
                            title={[r.title, r.cwd].filter(Boolean).join('\n')}
                          >
                            {r.title || r.cwd}
                          </small>
                        )}
                        {r.spaces.length > 1 && (
                          <small style={{ overflowWrap: 'anywhere' }}>
                            参与空间 · {r.spaces.map((s) => '# ' + s.name).join('、')}
                          </small>
                        )}
                        {r.detail && <small className="sessionWarn">{r.detail}</small>}
                        {!!pending && (
                          <small>
                            {actor[r.id].recoveryQuestions} 个问题 · {pending - actor[r.id].recoveryQuestions}{' '}
                            条回复
                          </small>
                        )}
                      </span>
                      {!!pending && <small>{pending} 条待收</small>}
                    </label>
                  )
                })}
              </section>
            )
          )
        })}
        {ready.length > limit && <small>每次最多恢复 {limit} 个会话。</small>}
        <div className="sessionTerms">
          <Radio size={17} />
          <div>
            <b>仅向勾选的原会话发送连接检查</b>
            <OwnMentions checked={ownMentions} onChange={setOwnMentions} />
            <p>在线会话会继续处理私聊和积压消息，可能消耗模型额度。不会唤醒已关闭的会话。</p>
          </div>
        </div>
      </div>
      <div className="footer">
        <small className="grow">已选 {selected.length} 个</small>
        <button type="button" className="btn" onClick={close} disabled={busy}>
          取消
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={locked || !!invalid.length || !selected.length}
          onClick={() =>
            run('reconnectSessions', { items: selected, ownMentions, teamMentions: ownMentions }, ({ ids }) =>
              finish(ids),
            )
          }
        >
          确认重连
        </button>
      </div>
    </Modal>
  )
}

function receiving(a) {
  return (
    !!a?.automatic &&
    a.online &&
    !a.paused &&
    !a.removed &&
    !a.automatic.checking &&
    !['failed', 'offline'].includes(a.automatic.status)
  )
}

// The host may have confirmed its connection but still be processing a batch.
// Mirror the gateway's guard here so a blocked delegation never looks ready.
function delegationIssue(a) {
  if (!receiving(a)) return '提问方未就绪，请先核对自动连接状态。'
  if (a.automatic.question) return '请先查看上一个问题的进度。'
  if (a.automatic.answer?.status === 'waiting') return '会话正在答复，完成后可以继续提问。'
  if (['sending', 'submitted'].includes(a.automatic.status)) return '提问方正在查收消息，完成后即可提问。'
  return ''
}

function ConnectionDetail({ agent }) {
  const hostName = useHostName()
  const { open } = useApp()
  const { checking, status, received, pending, hint } = agent.automatic
  const failed = status === 'failed'
  const offline = status === 'offline'
  return (
    <div className="joinDetail">
      {(failed || offline || checking) && (
        <span>
          {agent.automatic.awaitingPermission
            ? '请在 ' + hostName(agent) + ' 原窗口确认权限'
            : failed
              ? checking
                ? agent.automatic.receiveMode === 'plugin'
                  ? hostName(agent) + ' 还没确认插件连接'
                  : '首次连接未确认'
                : '本批消息尚未确认查收'
              : offline
                ? agent.automatic.needsReconnect
                  ? '请断开后重新接入'
                  : '等待原会话重新上线'
                : status === 'submitted'
                  ? '等待 ' + hostName(agent) + ' 确认首次连接'
                  : '正在提交连接检查'}
          {hint && <small className="sessionHint"> · {hint}</small>}
        </span>
      )}
      {(!checking || pending > 0) && (
        <span>
          本次已查收 {received || 0} 条 · {pending} 条待收
        </span>
      )}
      {failed && (
        <button
          type="button"
          className="link"
          aria-label={'排查 ' + agent.name + ' 的连接'}
          onClick={() => open('automatic', { id: agent.id })}
        >
          检查连接
          <ChevronRight size={12} />
        </button>
      )}
    </div>
  )
}

function Joined({ ids, space }) {
  const hostName = useHostName()
  const { actor, go, close, open, spaces, offline: disconnected, clearError, resumeTransfer } = useApp()
  const [reverse, swap] = useState(false)
  const [preparing, prepare] = useState(null)
  const active = ids.map((id) => actor[id]?.automatic).filter(Boolean)
  const ready = disconnected ? 0 : ids.filter((id) => receiving(actor[id])).length
  const failed = active.some((a) => a.status === 'failed')
  const changed = active.some((a) => a.needsReconnect)
  const pluginIssue = active.some((a) => a.checking && a.status === 'failed' && a.receiveMode === 'plugin')
  const commands = active.some((a) => a.receiveMode === 'command')
  const offline = active.some((a) => a.status === 'offline')
  const ended = active.length < ids.length
  // A pair is explicit only when exactly these two sessions joined the same
  // space. Never substitute an arbitrary online peer for an unavailable one.
  const pair =
    !resumeTransfer &&
    space &&
    ids.length === 2 &&
    ready === 2 &&
    ids.every((id) => actor[id].spaceIds.includes(space.id))
  const from = actor[ids[reverse ? 1 : 0]]
  const to = actor[ids[reverse ? 0 : 1]]
  const issue = pair && delegationIssue(from)
  if (preparing)
    return (
      <DelegateAsk
        initial={preparing}
        back={() => {
          clearError()
          prepare(null)
        }}
      />
    )
  return (
    <Modal
      title="接入结果"
      icon={failed || offline || ended ? CircleAlert : ready === ids.length ? CheckCircle2 : Radio}
      className="joinedSessions"
    >
      <div className="modalBody">
        <div role="status">
          <div className="row wrap">
            <b className="grow">
              当前已连接 {ready} / {ids.length}
            </b>
            <small>{space?.name || '跨空间恢复'}</small>
          </div>
          <p className="hint">
            {disconnected
              ? '网关连接中断，恢复后会重新核对连接状态。'
              : ended
                ? '部分会话已断开连接。请核对原身份后重新接入。'
                : pluginIssue
                  ? '有会话还没连上插件。点该会话的「检查连接」查看下一步。'
                  : failed
                    ? '有会话连接异常。点「检查连接」核对原因，其他会话可继续使用。'
                    : changed
                      ? '连接方式已改变。请打开对应的会话详情，断开连接后重新接入。'
                      : offline
                        ? '有会话离线。重新打开原会话后会自动恢复，无需再次接入。'
                        : ready < ids.length
                          ? commands
                            ? '请查看对应会话是否在等待工具授权。关闭窗口后仍会继续检查。'
                            : '正在等会话确认插件连接。关闭此窗口后仍会继续检查。'
                          : commands
                            ? '已连接。通过命令接入的会话可以查看消息，回复前需要你同意。'
                            : '已连接。在空间里 @ 会话，或点「私聊」单独交流。'}
          </p>
        </div>
        <div className="firstRoster">
          {ids.map((id) => {
            const a = actor[id]
            const target = space || spaces.find((s) => s.id === a?.automatic?.spaceId)
            return (
              a && (
                <div className="joinResult" key={id}>
                  <div className="row">
                    <button
                      type="button"
                      className="grow"
                      onClick={() =>
                        open(a.automatic ? 'automatic' : a.autoLinked ? 'binding' : 'agent', { id })
                      }
                    >
                      <Avatar showHost a={a} size={22} dot={false} />
                      <span className="stack ell grow">
                        <b className="ell">{a.name}</b>
                        <small className="ell">
                          {hostName(a)} ·{' '}
                          {space ? a.role || a.automatic?.hint || space.name : target?.name || '未连接'}
                        </small>
                      </span>
                      {a.automatic ? (
                        <span className={'connState ' + automaticTone(a)}>
                          <i />
                          {automaticLabel(a.automatic)}
                        </span>
                      ) : (
                        <small>{a.autoLinked ? '重新接入' : '未连接'}</small>
                      )}
                      <ChevronRight size={13} />
                    </button>
                    <button
                      type="button"
                      className="directAsk"
                      aria-label={'私聊 ' + a.name}
                      title={receiving(a) ? '与此会话私聊' : '可以先写下问题，会话恢复后才能查收'}
                      disabled={
                        disconnected ||
                        !target ||
                        !a.automatic ||
                        a.paused ||
                        a.removed ||
                        !a.spaceIds.includes(target.id)
                      }
                      onClick={() =>
                        !space && a.spaceIds.length > 1
                          ? open('automatic', { id })
                          : go('room', target.id, { askAgent: id })
                      }
                    >
                      <LockKeyhole size={14} /> 私聊
                    </button>
                  </div>
                  {a.automatic && !disconnected && <ConnectionDetail agent={a} />}
                </div>
              )
            )
          })}
        </div>
        {pair && (
          <section className="pairStart" aria-label="让两个会话协作">
            <div className="row">
              <bdi className="ell" title={from.name}>
                {from.name}
              </bdi>
              <ArrowRight size={13} aria-label="向" />
              <bdi className="ell" title={to.name}>
                {to.name}
              </bdi>
              <IconButton title="交换提问方和收件会话" onClick={() => swap(!reverse)}>
                <ArrowLeftRight size={15} />
              </IconButton>
            </div>
            <small>{issue || '先写下问题，核对后再授权。答复会回到提问方的原会话。'}</small>
            <button
              className="btn sm"
              type="button"
              disabled={!!issue}
              onClick={() => prepare({ id: from.id, spaceId: space.id, recipient: recipientSnapshot(to) })}
            >
              让会话提问
              <ChevronRight size={13} />
            </button>
          </section>
        )}
      </div>
      <div className="footer">
        {!resumeTransfer && (
          <button className="link" type="button" onClick={() => go('agents')}>
            管理会话
          </button>
        )}
        <span className="grow" />
        {resumeTransfer ? (
          <button className="btn primary" type="button" onClick={() => resumeTransfer(ids)}>
            继续交接 <ArrowRight size={14} />
          </button>
        ) : (
          <button className="btn" type="button" onClick={close}>
            完成
          </button>
        )}
        {!resumeTransfer && space && (
          <button className="btn primary" type="button" onClick={() => go('room', space.id)}>
            进入空间
            <ArrowRight size={14} />
          </button>
        )}
      </div>
    </Modal>
  )
}

function Picker({ space, pick, relink, creating, setCreating, drafts, setDrafts }) {
  const [ownMentions, setOwnMentions] = useState(true)
  const {
    agents,
    spaces,
    open,
    run,
    busy,
    offline,
    clearError,
    err,
    project,
    modal,
    close,
    canLaunch,
    plugins = allPlugins,
  } = useApp()
  const enabledHosts = discoverHosts(plugins)
  const discoverable = enabledHosts.length > 1
  const [review, setReview] = useState(false)
  const [selected, select] = useState(new Map())
  const [query, search] = useState('')
  const [filter, choose] = useState(
    () => plugins.find((p) => p.id === modal.pluginId && p.capabilities.includes('discover'))?.label || null,
  )
  const [ids, joined] = useState(null)
  const [desktopOpened, setDesktopOpened] = useState(false)
  const result = useSessions(space.id, discoverable && !creating && !review && !ids && !offline)
  const toggle = (row) => {
    const next = new Map(selected)
    if (next.has(row.key)) next.delete(row.key)
    else next.set(row.key, { row, name: row.name || '', role: row.role || '' })
    select(next)
  }
  const change = (key, field, value) => {
    const next = new Map(selected)
    next.set(key, { ...selected.get(key), [field]: value })
    select(next)
    if (err) clearError()
  }
  // Public labels stay editable across refreshes. Review the latest local
  // title and directory for the same opaque key, never an index or name match.
  const byKey = new Map(
    result.data?.sessions.filter((r) => enabledHosts.includes(hostOf(r))).map((r) => [r.key, r]),
  )
  const selection = Array.from(selected.values(), (item) => ({
    ...item,
    row: byKey.get(item.row.key) || item.row,
  }))
  const stale =
    !review && result.data
      ? selection.filter(
          ({ row }) =>
            !byKey.has(row.key) || !selectable(row) || selected.get(row.key).row.agentId !== row.agentId,
        )
      : []
  const discardUnavailable = () => {
    const next = new Map(selected)
    for (const { row } of stale) next.delete(row.key)
    select(next)
  }
  const names = selection.map((item) => item.name.trim()).filter(Boolean)
  const duplicates =
    names.length !== new Set(names).size ||
    selection.some(
      ({ row, name }) =>
        name.trim() &&
        agents.some(
          (a) =>
            a.local &&
            !a.sample &&
            a.id !== row.agentId &&
            a.name === name.trim() &&
            !selection.some((other) => other.row.agentId === a.id),
        ),
    )
  const invalid = names.length !== selected.size || duplicates
  const blocked =
    busy ||
    !!offline ||
    !selected.size ||
    !!result.error ||
    selection.some(({ row }) => !enabledHosts.includes(hostOf(row)))
  const offerNew =
    !selected.size &&
    !relink &&
    canLaunch &&
    result.data &&
    !result.error &&
    !result.data.sessions.some(selectable)
  if (ids) return <Joined ids={ids} space={space} />
  const modes = discoverable && !review && !relink && (
    <div className="sessionPaths" onKeyDown={stepButtons} role="group" aria-label="接入方式">
      {['已有会话', '新建会话'].map((label, index) => (
        <button
          key={label}
          type="button"
          aria-pressed={creating === !!index}
          disabled={busy}
          onClick={() => {
            clearError()
            setCreating(!!index)
          }}
        >
          {label}
        </button>
      ))}
    </div>
  )
  if (creating || (!discoverable && !relink))
    return (
      <NewSessions
        {...{ space, pick, modes, drafts, setDrafts }}
        previousScan={!result.error && result.data}
        findChats={(launched) => {
          const label = launched?.label || null
          if (launched) result.clearScan()
          setDesktopOpened(launched)
          search('')
          choose(enabledHosts.includes(label) ? label : null)
          setCreating(false)
        }}
      />
    )
  return (
    <Modal
      key={String(review)}
      title={review ? '确认接入' : relink ? '重新接入 · ' + relink.name : '接入本机会话'}
      icon={review ? Radio : Laptop}
      className="sessionPicker"
    >
      <div className="modalBody">
        {modes}
        <div className="row sessionTarget">
          <span className="ell" title={project.name}>
            {project.name}
          </span>
          <ChevronRight size={14} />
          {review || relink || modal.returnTransfer ? (
            <b className="ell">{space.name}</b>
          ) : (
            <SpacePicker spaces={spaces} value={space.id} onChange={pick} resetSelection={!!selected.size} />
          )}
          <div className="grow" />
          {review ? (
            <small>已选 {selected.size} 个会话</small>
          ) : (
            <button
              type="button"
              className="btn sm"
              disabled={result.loading || !!offline}
              onClick={result.refresh}
            >
              <PendingMark active={result.loading && result.manual && !!result.data} size={15}>
                <RefreshCw size={13} />
              </PendingMark>
              刷新
            </button>
          )}
        </div>
        {!!offline && (
          <p className="alert" role="alert">
            网关连接中断，请稍后重新检查。
          </p>
        )}
        {review ? (
          <Review
            ownMentions={ownMentions}
            setOwnMentions={setOwnMentions}
            selection={selection}
            change={change}
            duplicates={duplicates}
            space={space}
          />
        ) : (
          <>
            <LocalChoices
              opened={desktopOpened}
              dismiss={() => setDesktopOpened(null)}
              result={result}
              selected={selected}
              toggle={toggle}
              relink={relink}
              filters={{ query, search, filter, choose }}
            />
            {!!stale.length && (
              <div className="alert sessionStale" role="alert">
                <b>所选会话已变更</b>
                {stale.map(({ row }) => (
                  <span key={row.key} className="row">
                    <span className="ell">{titleOf(row)}</span>
                    <small className="sessionHint">{row.hint}</small>
                  </span>
                ))}
                <p>请刷新并核对目录、身份和共享范围。如有变化，移除后重新勾选。</p>
                <button type="button" className="link" disabled={result.loading} onClick={discardUnavailable}>
                  {stale.length === selected.size ? '清空选择' : '移除失效项，保留其余选择'}
                </button>
              </div>
            )}
            {result.data?.sessions.some((r) => !relink || r.agentId === relink.id) && (
              <div className="sessionPrivacy">
                <LockKeyhole size={13} />
                <small>
                  {relink ? '只列出原身份对应的工作会话。' : ''}
                  原标题和目录仅在本机显示，不会作为项目中的会话名称。
                </small>
              </div>
            )}
          </>
        )}
      </div>
      {review ? (
        <div className="footer">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => {
              clearError()
              setReview(false)
            }}
          >
            <ArrowLeft size={14} />
            上一步
          </button>
          <span className="grow" />
          <button
            type="button"
            className="btn primary"
            disabled={blocked || invalid}
            onClick={() =>
              run(
                'bindSessions',
                {
                  spaceId: space.id,
                  ownMentions,
                  teamMentions: ownMentions,
                  items: selection.map(({ row, name, role }) => ({
                    key: row.key,
                    name: name.trim(),
                    role: role.trim(),
                  })),
                },
                ({ ids }) => joined(ids),
              )
            }
          >
            <PendingMark active={busy} />
            确认接入
          </button>
        </div>
      ) : (
        <div className="footer">
          <button
            type="button"
            className="link"
            onClick={() => open('addAgent', { manual: !relink, spaceId: space.id })}
          >
            {relink ? '发现本机会话' : '手动配置 MCP'}
            <ChevronRight size={13} />
          </button>
          <div className="grow" />
          {!offerNew && <small aria-live="polite">已选 {selected.size} 个</small>}
          {modal.returnTransfer && (
            <button className="btn" type="button" onClick={close}>
              返回交接
            </button>
          )}
          {modal.onboarding && (
            <button className="btn" type="button" onClick={close}>
              稍后接入
            </button>
          )}
          {offerNew ? (
            <button
              type="button"
              className="btn primary"
              disabled={busy || !!offline}
              onClick={() => {
                clearError()
                setCreating(true)
              }}
            >
              去新建会话 <ArrowRight size={14} />
            </button>
          ) : (
            <button
              type="button"
              className="btn primary"
              disabled={blocked || !!stale.length || result.loading}
              onClick={() => setReview(true)}
            >
              下一步
              <ArrowRight size={14} />
            </button>
          )}
        </div>
      )}
    </Modal>
  )
}

export function SessionPicker({ relink }) {
  const { modal, spaces, open, relay, plugins = allPlugins } = useApp()
  const [creating, setCreating] = useState(() => !relink && !!modal.createNew)
  const [drafts, setDrafts] = useState(() => [
    blankSession(plugins.find((c) => c.capabilities.includes('terminal'))),
  ])
  const [id, pick] = useState(relink?.spaceIds[0] || modal.spaceId || spaces[0]?.id)
  const space = spaces.find((s) => s.id === id)
  if (
    relink &&
    !plugins.some(
      (p) =>
        p.capabilities.includes('discover') &&
        (relink.pluginId ? p.id === relink.pluginId : p.host === relink.host),
    )
  )
    return (
      <Modal icon={RefreshCw} title="重新接入">
        <div className="modalBody">
          <p>此项目已停用该工具。重新启用后即可查找会话。</p>
          <button type="button" className="btn" onClick={() => open('projectConnections')}>
            项目接入管理
          </button>
        </div>
      </Modal>
    )
  if (relink && (relink.paused || relink.spaceIds.length !== 1 || !relink.spaceIds.includes(id)))
    return (
      <Modal icon={RefreshCw} title="重新接入">
        <div className="modalBody">
          <p>{relink.paused ? '请先恢复协作。' : '请在会话详情中核对参与空间，然后重新勾选原会话。'}</p>
          <button type="button" className="btn" onClick={() => open('agent', { id: relink.id })}>
            会话详情
          </button>
        </div>
      </Modal>
    )
  if (!space || relay.status === 'unauthorized')
    return (
      <Modal title="接入本机会话" icon={Laptop}>
        <div className="modalBody">
          {relay.status === 'unauthorized' ? (
            <p>
              {relay.replaced
                ? '其他客户端正在使用本机的连接凭据，请在项目设置中切回。'
                : '项目访问权限已撤销。'}
            </p>
          ) : !spaces.length ? (
            <>
              <p>请先创建一个协作空间，指定哪些成员可以联系会话。</p>
              <button type="button" className="btn primary" onClick={() => open('createSpace')}>
                新建空间
              </button>
            </>
          ) : (
            <p>原空间已不可用，请关闭后重新选择。</p>
          )}
        </div>
      </Modal>
    )
  return <Picker key={id} {...{ space, pick, relink, creating, setCreating, drafts, setDrafts }} />
}

const questionProgress = {
  queued: '待投递。问题已保存在本机，双方的 Kude 同时在线后会自动投递。',
  cancelled: '投递已取消。请打开原问题查看记录。',
  delivered: '已送达对方设备，暂未收到会话查收或答复的回执。',
  fetched: '收件会话已查收，尚未答复。',
  read: '对方已标记为已读，尚未答复。',
  accepted: '对方已接手，尚未答复。',
  referred: '问题已交给对方负责人判断。',
  answered: '已收到答复，正在等待提问会话查收最新答复。',
  returned: '提问会话已查收最新答复。打开原问题查看内容。',
}

export function GrantCountdown({ expiresAt, label = '授权剩余时间' }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const left = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  return (
    <div className="grantClock" role="timer">
      <span>{left ? label : '已到期，正在更新状态'}</span>
      <b>
        {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
      </b>
    </div>
  )
}

export { delegationIssue }

// A confirmation can outlive a rename. Never put the new name on the
// captured recipient that the user actually reviewed.
function participantLabel(person, actor) {
  const current = actor[person.id]
  if (current?.displayName && current.name === person.name && current.owner === person.owner)
    return current.displayName
  return sessionLabel(person, person.id.slice(-6))
}

export function DelegateAsk({ initial, back } = {}) {
  const { actor, agents, modal, spaces, space, busy, offline, run, go, close, clearError, session } = useApp()
  const [from, setFrom] = useState(initial?.id ?? modal.id)
  const a = actor[from]
  const current = a?.automatic
  const q = current?.question
  const [scope, setScope] = useState(
    initial?.spaceId || modal.spaceId || (a?.spaceIds.includes(space?.id) ? space.id : a?.spaceIds[0]),
  )
  // Keep private content out of modal navigation and the initial delegation.
  const [target, select] = useState(initial?.recipient ?? modal.recipient ?? null)
  const [body, write] = useState('')
  const [review, setReview] = useState(null)
  const peers = agents.filter(
    (b) =>
      b.id !== from &&
      b.host !== 'Human' &&
      !b.sample &&
      !b.paused &&
      !b.removed &&
      b.spaceIds.includes(scope),
  )
  const to = peers.find((b) => b.id === target?.id)
  const changed = target && JSON.stringify(target) !== JSON.stringify(recipientSnapshot(to))
  const [copiedDraft, setCopiedDraft] = useState(false)
  const draftKey =
    modal.recipient && scope === modal.spaceId && to?.id === modal.recipient.id && !changed
      ? replyDraftKey(scope, to.id)
      : null
  const personalText =
    draftKey &&
    !session.sendAttempts.has(draftKey) &&
    JSON.stringify(session.audiences.get(draftKey)) === JSON.stringify(target)
      ? session.drafts.get(draftKey)?.trim()
      : ''
  const issue = delegationIssue(a)
  const stale = review && (review.version !== a?.participationVersion || review.session !== current?.session)
  const room = spaces.find((s) => s.id === (q?.spaceId || scope))
  const validScope = !!room && a?.spaceIds.length === 1 && a.spaceIds[0] === scope
  const blocked = busy || !!offline || !!issue || !to || changed || !body.trim() || !validScope
  const choose = (id) => {
    select(recipientSnapshot(peers.find((b) => b.id === id)))
    setReview(null)
    clearError()
  }
  const reset = (clearBody = false) => {
    if (clearBody || copiedDraft) write('')
    setCopiedDraft(false)
    choose('')
  }
  const clear = (after) => run('clearQuestion', { id: from, ticket: q.ticket, status: q.status }, after)
  const sent = q?.status === 'sent'
  const waiting = q?.status === 'waiting'
  const who = (b) => participantLabel(b, actor)
  const sendQuestion = () => {
    if (!review || blocked || stale || q) return
    return run('requestQuestion', {
      id: from,
      session: review.session,
      version: review.version,
      recipient: target,
      spaceId: scope,
      body: body.trim(),
    })
  }
  return (
    <Modal title={q ? '提问进度' : review ? '发送前确认' : '让会话提问'} icon={MessageCircleQuestion}>
      <div className="modalBody delegatedAsk">
        {!q && !changed && to?.deliveryHold && (
          <p className="alert" role="status">
            {to.deliveryHold === 'unverified'
              ? '对方设备尚未核对。问题会留在本机，核对指纹后自动投递。'
              : to.deliveryHold === 'changed'
                ? '对方设备密钥已变更，投递已暂停。请联系本人确认。'
                : '投递已暂停，请对方升级 Kude。'}
          </p>
        )}
        {!current ? (
          <p className="alert">原会话已断开。请回到原空间查看已发消息，再决定是否重新接入。</p>
        ) : q || review ? (
          <>
            <b>＃ {room?.name}</b>
            <div className="questionRoute">
              {[
                [a, '由这条会话提问并接收答复'],
                [q?.recipient || target, '向谁提问'],
              ].map(([person, label], index) => (
                <div className="row" key={label}>
                  <Avatar showHost a={person} size={22} dot={false} />
                  <div className="stack">
                    <small>{label}</small>
                    <b>{who(person)}</b>
                    {index === 1 && person.role && <span>{person.role}</span>}
                  </div>
                </div>
              ))}
            </div>
            <blockquote>{q?.body || body.trim()}</blockquote>
            {waiting && <GrantCountdown expiresAt={q.expiresAt} label="等待发送，还剩" />}
            <p role="status" className={sent ? 'delegateStatus' : undefined}>
              {sent &&
                (q.progress === 'returned' ? (
                  <CheckCircle2 size={17} />
                ) : q.progress === 'cancelled' ? (
                  <CircleAlert size={17} />
                ) : (
                  <Radio size={17} />
                ))}
              {sent
                ? questionProgress[q.progress] || '原会话已发出。打开原问题查看投递、接手和答复。'
                : waiting
                  ? '等待提问方发送。可以关闭此窗口，超时后不会补发。'
                  : q
                    ? q.status === 'expired'
                      ? '等待超时，问题未发出。'
                      : '连接或参与范围有变化，问题未发出。'
                    : blocked || stale
                      ? '会话或空间状态已变化，请返回重新核对。'
                      : '只允许发送上面这一个问题，可能会消耗双方的模型额度。'}
            </p>
          </>
        ) : (
          <>
            {validScope ? (
              <p className="row hint" aria-label="提问空间">
                <Hash size={14} /> <bdi className="ell">{room.name}</bdi>
              </p>
            ) : (
              <p className="alert" role="alert">
                原会话的参与空间已变化，请返回空间重新选择会话。
              </p>
            )}
            <Field label="提问方">
              <select
                value={from}
                onChange={(e) => {
                  setFrom(e.target.value)
                  reset()
                }}
              >
                {agents
                  .filter((b) => b.local && b.automatic && b.spaceIds.length === 1 && b.spaceIds[0] === scope)
                  .map((b) => (
                    <option key={b.id} value={b.id}>
                      {who(b)}
                    </option>
                  ))}
              </select>
            </Field>
            <Field label="向谁提问">
              <select
                value={to?.id || ''}
                onChange={(e) => {
                  if (copiedDraft) write('')
                  setCopiedDraft(false)
                  choose(e.target.value)
                }}
              >
                <option value="">{peers.length ? '请选择一条会话' : '当前空间暂无其他会话'}</option>
                {peers.map((b) => (
                  <option key={b.id} value={b.id} data-detail={b.role || ''}>
                    {who(b)}
                  </option>
                ))}
              </select>
            </Field>
            {changed && to ? (
              <RecipientCheck previous={target} current={to} confirm={() => choose(to.id)} />
            ) : target && !to ? (
              <p className="alert">收件会话已不可用，请重新选择。</p>
            ) : (
              to && (
                <p className="hint">
                  {to.role || '没有填写职责'}
                  {!to.online &&
                    (to.automatic?.awaitingPermission
                      ? ' · 请在原会话核对权限请求。'
                      : to.automatic?.checking
                        ? ' · 正在确认连接，问题会先保留。'
                        : ' · 对方离线，提问会等待投递或查收。')}
                </p>
              )
            )}
            <Field label="要问的问题">
              <textarea
                maxLength={2000}
                rows={4}
                value={body}
                placeholder="写下要发给对方的问题…"
                onChange={(e) => write(e.target.value)}
              />
            </Field>
            {personalText && !body && (
              <div className="row wrap hint">
                {personalText.length <= 2000 ? (
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      setCopiedDraft(true)
                      write(personalText)
                    }}
                  >
                    复制私聊草稿正文
                  </button>
                ) : (
                  '私聊草稿超过 2000 字，请简述问题。'
                )}
                <span>原草稿保留，附件不会带入。</span>
              </div>
            )}
            <p className="hint">
              {issue || (
                <>
                  答复回到「<bdi>{a.name}</bdi>」。下一步可以预览问题。
                  {copiedDraft ? '切换会话或空间会清空复制的内容。' : ''}
                </>
              )}
            </p>
          </>
        )}
      </div>
      <div className="footer wrap">
        <button
          className="btn"
          type="button"
          onClick={review && !q ? () => setReview(null) : !q && back ? back : close}
        >
          {review && !q ? '返回编辑' : waiting ? '稍后查看' : q ? '完成' : back ? '返回接入结果' : '取消'}
        </button>
        <span className="grow" />
        {current &&
          (q ? (
            <>
              <button
                type="button"
                className="btn"
                disabled={busy || !!offline}
                onClick={() =>
                  clear(
                    sent
                      ? () => reset(true)
                      : () => {
                          setScope(q.spaceId)
                          select(q.recipient)
                          write(q.body)
                          setReview(null)
                        },
                  )
                }
              >
                {waiting ? '取消发送' : sent ? '再问一个问题' : '返回编辑'}
              </button>
              {sent && (
                <button
                  className="btn primary"
                  disabled={busy}
                  onClick={() => clear(() => go('room', q.spaceId, q.id))}
                  type="button"
                >
                  打开原问题
                </button>
              )}
            </>
          ) : review ? (
            <button
              className="btn primary"
              disabled={blocked || !!stale}
              type="button"
              onClick={sendQuestion}
            >
              确认发送
            </button>
          ) : (
            <button
              className="btn primary"
              disabled={blocked}
              onClick={() => setReview({ session: current.session, version: a.participationVersion })}
              type="button"
            >
              预览问题
            </button>
          ))}
      </div>
    </Modal>
  )
}

function PeerPermission({ agent, current }) {
  const { actor, spaces, agents, busy, offline, run, toast } = useApp()
  const [editing, setEditing] = useState(false)
  const [selection, select] = useState(null)
  const panel = React.useRef(null)
  React.useLayoutEffect(() => {
    if (editing) panel.current?.scrollIntoView({ block: 'nearest' })
  }, [editing, selection])
  const permit = current.peer
  const active = spaces.find((s) => s.id === permit?.spaceId)
  if (permit)
    return (
      <section className="answerGrant peerPermission">
        <strong>限时自动答复 · {active?.name}</strong>
        <span>{participantLabel(permit.sender, actor)}</span>
        <small>剩余 {permit.remaining} 次。关闭面板后仍生效。结束授权会取消尚未发出的限时答复。</small>
        <GrantCountdown expiresAt={permit.expiresAt} />
        <button
          className="btn sm"
          type="button"
          disabled={!!busy}
          onClick={() =>
            run('stopPeerAnswers', { id: agent.id, session: current.session, key: permit.key }, () =>
              toast('已结束限时授权'),
            )
          }
        >
          结束限时授权
        </button>
      </section>
    )
  if (!editing)
    return (
      <button
        type="button"
        className="btn"
        disabled={!!busy || !!offline || !agent.online || current.checking}
        onClick={() => setEditing(true)}
      >
        设置限时自动答复
      </button>
    )
  const choices = spaces
    .filter((s) => agent.spaceIds.includes(s.id))
    .flatMap((space) =>
      agents
        .filter(
          (b) =>
            b.id !== agent.id &&
            b.host !== 'Human' &&
            !b.sample &&
            !b.paused &&
            !b.removed &&
            b.spaceIds.includes(space.id),
        )
        .map((b) => ({
          spaceId: space.id,
          spaceName: space.name,
          sender: recipientSnapshot(b),
          version: agent.participationVersion,
        })),
    )
  const chosen = choices.find((c) => JSON.stringify(c) === JSON.stringify(selection))
  return (
    <section className="answerGrant peerPermission" ref={panel}>
      <strong>允许「{agent.name}」自动答复谁？</strong>
      <small>仅处理接下来 30 分钟内来自所选会话的前 5 个新问题。每题只尝试一次，可能消耗模型额度。</small>
      <div className="peerChoices">
        {choices.map((c) => (
          <button
            type="button"
            key={c.spaceId + c.sender.id}
            aria-pressed={chosen === c}
            onClick={() => select(c)}
          >
            <b>{participantLabel(c.sender, actor)}</b>
            <small>{[c.spaceName, c.sender.role].filter(Boolean).join(' · ')}</small>
          </button>
        ))}
        {!choices.length && <small>暂无同空间的其他会话。</small>}
      </div>
      {selection && !chosen && <small role="alert">分工或身份已变化，请重新选择。</small>}
      <small>
        会话自行判断能否回答，答复只发给选中的提问方。Agent 可能要求确认。本设置不影响会话主动发送消息。
      </small>
      <div className="row wrap">
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            setEditing(false)
            select(null)
          }}
        >
          返回
        </button>
        <button
          type="button"
          className="btn primary sm"
          disabled={!chosen || !!busy || !!offline}
          onClick={() =>
            run(
              'allowPeerAnswers',
              { ...chosen, id: agent.id, session: current.session, confirm: true },
              () => {
                setEditing(false)
                select(null)
              },
            )
          }
        >
          允许 30 分钟
        </button>
      </div>
    </section>
  )
}

export function AutomaticDialog() {
  const hostName = useHostName()
  const { actor, spaces, modal, run, open, close, go, busy, offline, toast, clearError } = useApp()
  const a = actor[modal.id]
  const current = a?.automatic
  const [session, viewSession] = useState(current?.session)
  const [confirm, setConfirm] = useState(null)
  if (!session || !current || current.session !== session)
    return (
      <Modal title="会话连接" icon={Radio}>
        <div className="modalBody">
          {current ? (
            <>
              <p>「{a.name}」已重新接入。请先核对新的连接状态。</p>
              <button
                className="btn"
                type="button"
                onClick={() => {
                  clearError()
                  setConfirm(null)
                  viewSession(current.session)
                }}
              >
                查看当前连接
              </button>
            </>
          ) : a?.autoLinked ? (
            <>
              <p>「{a.name}」已断开。原身份和协作记录已保留。</p>
              <button
                className="btn"
                type="button"
                onClick={() => open(a.paused ? 'agent' : 'binding', { id: a.id })}
              >
                {a.paused ? '查看会话详情' : '重新接入原会话'}
              </button>
            </>
          ) : (
            <>
              <p>本次连接已结束。请重新选择本机会话。</p>
              <button className="btn" type="button" onClick={() => open('addAgent')}>
                发现本机会话
              </button>
            </>
          )}
        </div>
      </Modal>
    )
  const { spaceId, hint, status, updatedAt, pending, detail, received } = current
  const space = spaces.find((s) => s.id === spaceId)
  const installedDriver = a.pluginId ? packagedById.get(a.pluginId) : packagedByLabel.get(hostName(a))
  const reconnectHint = current.checking && installedDriver?.presentation?.extension?.reconnect
  const retry = !current.awaitingPermission && ['failed', 'submitted'].includes(status)
  const stale = confirm?.retry && (!retry || confirm.time !== updatedAt)
  const blocked = busy || !!offline
  const action = () => {
    if (!confirm || blocked || stale) return
    run(
      confirm.retry ? 'retryAutomatic' : 'stopAutomatic',
      {
        id: a.id,
        session,
        ...(confirm.retry ? { expectedUpdatedAt: confirm.time } : {}),
      },
      () => {
        if (confirm.retry) {
          setConfirm(null)
          toast('已请求重新提醒')
        } else {
          close()
          toast('已断开连接，原会话和工作身份已保留')
        }
      },
    )
  }
  return (
    <Modal title="会话连接" icon={Radio}>
      <div className="modalBody automaticPanel">
        <div className="row">
          <Avatar showHost a={a} size={23} dot={false} />
          <span className="stack grow">
            <b className="ell">{a.name}</b>
            <small className="ell">
              {hostName(a)} · {hint}
            </small>
          </span>
          <span className={'connState ' + automaticTone(a)}>
            <i />
            {automaticLabel(current)}
          </span>
        </div>
        <div className="sessionSummary">
          {a.spaceIds.map((id) => (
            <React.Fragment key={id}>
              <button
                type="button"
                className="link"
                onClick={() => go('room', id)}
                disabled={!spaces.some((s) => s.id === id)}
              >
                <Hash size={14} />
                <b className="ell">{spaces.find((s) => s.id === id)?.name || '原空间不可用'}</b>
                <ChevronRight size={13} />
              </button>
              {a.spaceIds.length > 1 && (
                <button
                  className="link"
                  type="button"
                  aria-label={'在 ' + spaces.find((s) => s.id === id)?.name + ' 提问'}
                  onClick={() => go('room', id, { askAgent: a.id })}
                >
                  <LockKeyhole size={13} />
                  提问
                </button>
              )}
            </React.Fragment>
          ))}
          <small>
            本次已查收 {received || 0} 条 · {pending} 条待收
          </small>
          <div role="status">
            <p>{detail}</p>
            <small>
              {current.checking ? '首次连接' : '已连接'} · {pretty(updatedAt)}
            </small>
            {status === 'failed' ? (
              <p className="hint">
                {current.checking
                  ? '原窗口还没有取回项目简报，后续消息会暂存在本机。'
                  : '已查收的消息会保留，下一批会在本批核对完成后继续提醒。'}
                {current.receiveMode === 'plugin'
                  ? reconnectHint ||
                    '请检查 ' + hostName(a) + ' 内的 Kude 插件和待确认请求。确认会话空闲后再提醒一次。'
                  : '如果命令仍在排队，请等待执行完成。'}
              </p>
            ) : current.awaitingPermission ? null : status === 'submitted' ? (
              <p className="hint">
                {current.receiveMode === 'plugin'
                  ? '等待 ' + hostName(a) + ' 调用 Kude 插件。会话忙碌时无需重复提醒。'
                  : '到原窗口核对本机命令是否等待审批。忙碌时会话可能稍后处理，无需重复提醒。'}
              </p>
            ) : status === 'offline' ? (
              !current.needsReconnect && <p className="hint">请重新打开原会话，Kude 会自动检查连接。</p>
            ) : (
              !current.checking && (
                <p className="hint">
                  查收表示工具已返回正文。打开「待办与跟进」可核对每个问题的接手和答复情况。
                </p>
              )
            )}
          </div>
        </div>
        {!confirm && current.focusUntil !== undefined && !current.checking && (
          <section className="sessionFocus">
            <div className="row">
              <b>
                {current.focusUntil > Date.now()
                  ? '暂停提醒至 ' +
                    new Date(current.focusUntil).toLocaleTimeString('zh-CN', {
                      hour: '2-digit',
                      minute: '2-digit',
                    })
                  : '新消息提醒'}
              </b>
              <div className="grow" />
              <button
                className="btn"
                type="button"
                disabled={busy || !!offline}
                onClick={() =>
                  run('focusSession', {
                    id: a.id,
                    session,
                    mode: current.focusUntil > Date.now() ? 'resume' : 'snooze',
                  })
                }
              >
                {current.focusUntil > Date.now() ? '恢复提醒' : '暂停 30 分钟'}
              </button>
            </div>
            <p className="hint">暂停期间消息会保留，已发到会话的提醒不受影响。</p>
            <label className="row">
              <input
                type="checkbox"
                role="switch"
                checked={!!current.idleOnly}
                disabled={busy || !!offline}
                onChange={(e) =>
                  run('focusSession', { id: a.id, session, mode: e.target.checked ? 'idle' : 'normal' })
                }
              />
              仅在确认会话空闲时提醒
            </label>
            {current.idleOnly && (
              <p className="hint">如果 {hostName(a)} 未提供忙闲状态，需由你决定何时提醒。</p>
            )}
            {current.status === 'awaitingIdle' && !current.focusUntil && (
              <button
                type="button"
                className="btn"
                disabled={busy || !!offline}
                onClick={() => run('focusSession', { id: a.id, session, mode: 'once' })}
              >
                现在提醒这批消息
              </button>
            )}
          </section>
        )}
        {!confirm && (
          <button
            className="btn"
            type="button"
            disabled={!current.question && (!receiving(a) || !!offline)}
            onClick={() => open('delegateAsk', { id: a.id })}
          >
            {current.question ? '查看提问进度' : '让会话提问'}
          </button>
        )}
        {!confirm && (
          <label className="row">
            <input
              type="checkbox"
              checked={!!current.ownMentions}
              disabled={busy || !!offline}
              onChange={(e) =>
                run('setMentions', { id: a.id, session, scope: 'own', enabled: e.target.checked })
              }
            />
            <span>处理我发来的 @</span>
          </label>
        )}
        {!confirm && (
          <label className="row">
            <input
              type="checkbox"
              checked={!!current.mentionsEnabled}
              disabled={busy || !!offline}
              onChange={(e) =>
                run('setMentions', { id: a.id, session, scope: 'others', enabled: e.target.checked })
              }
            />
            <span>
              处理其他成员和会话发来的 @
              <small className="hint" style={{ display: 'block' }}>
                仅处理开启后的新消息。插件可在原讨论回复，可能消耗模型额度。
              </small>
            </span>
          </label>
        )}
        {!confirm && <PeerPermission key={session} agent={a} current={current} />}
        {!!offline && <p className="alert">网关连接中断，正在重新连接。</p>}
        {confirm ? (
          <div className="sessionTerms warn" role="alert">
            <CircleAlert size={17} />
            <div>
              <b>{stale ? '连接状态已更新' : confirm.retry ? '再次提醒这个会话？' : '断开连接？'}</b>
              <p>
                {stale
                  ? '请返回核对最新情况。'
                  : confirm.retry
                    ? '原提醒可能仍在处理。再次提交可能重复触发模型并消耗额度。'
                    : '已提交的提醒无法撤回。保留工作身份和消息，再次勾选即可重连。'}
              </p>
            </div>
          </div>
        ) : (
          <p className="hint">会话会收到所在空间的私聊提醒。暂停协作或完全退出 Kude 后，需要重新连接。</p>
        )}
      </div>
      <div className="footer wrap">
        {confirm ? (
          <>
            <span className="grow" />
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                clearError()
                setConfirm(null)
              }}
            >
              返回
            </button>
            {!stale && (
              <button type="button" className="btn primary" disabled={blocked} onClick={action}>
                {confirm.retry ? '确认重新提醒' : '确认停止'}
              </button>
            )}
          </>
        ) : (
          <>
            <button
              type="button"
              className="link"
              disabled={blocked}
              onClick={() => setConfirm({ retry: false })}
            >
              <Unplug size={14} />
              断开连接
            </button>
            <span className="grow" />
            {retry && (
              <button
                type="button"
                className="btn"
                disabled={blocked}
                onClick={() => setConfirm({ retry: true, time: updatedAt })}
              >
                重新提醒
              </button>
            )}
            {a.spaceIds.length > 1 ? (
              <button className="btn primary" type="button" onClick={close}>
                完成
              </button>
            ) : (
              <button
                className="btn primary"
                type="button"
                disabled={!space}
                onClick={() => go('room', spaceId, { askAgent: a.id })}
              >
                <LockKeyhole size={14} />
                提问
              </button>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}

export function automaticLabel(current) {
  if (current.needsReconnect) return '需重新接入'
  if (current.focusUntil > Date.now()) return '提醒已暂停'
  if (current.checking && current.receiveMode === 'plugin' && current.status === 'failed') return '插件未响应'
  if (current.awaitingPermission) return '待确认权限'
  if (current.checking && !['offline', 'failed'].includes(current.status)) return '检查中'
  return (
    {
      listening: '已连接',
      focused: '提醒已暂停',
      busy: '会话忙碌中',
      awaitingIdle: '等待你提醒',
      sending: '提交中',
      submitted: '待查收',
      received: current.received ? '已查收' : '已连接',
      offline: '离线',
      failed: '连接异常',
    }[current.status] || '已连接'
  )
}

export function automaticTone(a) {
  if (a.automatic?.status === 'failed') return 'paused'
  if (a.automatic?.checking && a.automatic.status !== 'offline') return 'waiting'
  if (!a.online) return 'away'
  return ['submitted', 'sending'].includes(a.automatic?.status) ? 'waiting' : 'active'
}
