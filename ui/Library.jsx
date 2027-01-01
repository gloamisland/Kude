import React, { useState, useMemo, useEffect, useRef } from 'react'
import { desktopMode, wordsFor } from '../knowledge/query.mjs'
import './knowledge.css'
import { DecisionNote, SourceAnswers, useSourceCheck, RevisionEditor } from './DecisionNote'
import {
  Link2,
  FileText,
  FilePenLine,
  FilePlus2,
  GitCompare,
  ArrowRight,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  ChevronRight,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Hash,
  History,
  GitCommitHorizontal,
  GitMerge,
  ListFilter,
  Maximize2,
  FileSearch,
  Folder,
  ArrowDownAZ,
  ArrowUpAZ,
  TriangleAlert,
  Plus,
  RefreshCw,
  Search,
  Settings,
  X,
} from 'lucide-react'
import {
  Busy,
  PendingMark,
  CopyButton,
  Empty,
  Field,
  FileIcon,
  Footer,
  IconButton,
  Modal,
  DraftModal,
  PageHeader,
  usePageSearch,
  stepButtons,
  nameOf,
  pretty,
  short,
  useApp,
  useQuery,
} from './kit'

const labels = {
  pending: '待审核',
  pushed: '已推送提议',
  published: '已发布',
  stale: '基线已变',
  rejected: '已驳回',
  superseded: '已被修订',
}

function repoName(remote) {
  const parts = remote.replaceAll('\\', '/').replace(/\/+$/, '').split('/')
  return parts.at(-1) || remote
}
const fileSize = (bytes) =>
  bytes < 1024
    ? bytes + ' B'
    : bytes < 1024 * 1024
      ? (bytes / 1024).toFixed(1) + ' KB'
      : (bytes / 1024 / 1024).toFixed(1) + ' MB'
const folder = (path) => path.split('/').slice(0, -1).join('/')

function usePublishedLinks() {
  const { knowledge: k, proposals, spaces, relay } = useApp()
  const ids = proposals.filter((p) => p.status === 'published').map((p) => p.id)
  return useQuery(
    k.configured && !k.error && relay.status !== 'unauthorized' && ids.length ? 'publishedLinks' : null,
    {},
    [k.snapshotId, ids, spaces.map((s) => [s.id, s.refs, s.localRefs])],
  )
}

export function Library() {
  const { open, project, knowledge: k, busy, run, proposals, drafts, toast, relay, spaces } = useApp()
  const [section, set] = useState('files')
  const links = usePublishedLinks()
  const candidates = links.data?.items || []
  const activity = useQuery(k.configured ? 'gitActivity' : null, {}, [
    k.sourceId,
    k.head,
    k.readsVersion,
    k.historyCount,
  ])
  const paths = spaces.flatMap((s) => s.refs || [])
  const references = useQuery(k.configured && paths.length ? 'gitReferences' : null, {}, [
    k.sourceId,
    k.head,
    paths,
  ])
  const issues =
    references.data?.refs.filter((r) => r.state !== 'present' && r.state !== 'unchecked').length || 0
  const updated = (activity.data?.outdated?.length || 0) + issues
  const shared = relay.git
  const aligned = shared?.remote === k.remote && shared?.branch === k.branch
  const mayShare =
    relay.admin &&
    relay.status === 'online' &&
    k.configured &&
    !aligned &&
    /^(https:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:)/i.test(k.remote)
  return (
    <>
      <PageHeader page="library" className={'kb-header' + (k.configured ? ' connected' : '')}>
        {k.configured && (
          <>
            <nav className="kb-tabs pageTabs" onKeyDown={stepButtons} aria-label="知识视图">
              <button aria-pressed={section === 'files'} onClick={() => set('files')}>
                项目文件
              </button>
              <button aria-pressed={section === 'updates'} onClick={() => set('updates')}>
                同步记录 {updated > 0 && <span>{updated}</span>}
              </button>
              <button aria-pressed={section === 'proposals'} onClick={() => set('proposals')}>
                变更提议 {drafts.length > 0 && <span>{drafts.length}</span>}
              </button>
            </nav>
            <div className="grow" />
            <IconButton title="仓库设置" onClick={() => open('configure')}>
              <Settings size={15} />
            </IconButton>
            <button
              className="kb-sync-button"
              aria-label="同步"
              title={'同步 · 上次同步 ' + pretty(k.lastSync)}
              disabled={busy || k.syncing}
              onClick={() => run('gitSync', {}, () => toast('已同步项目知识'))}
            >
              <PendingMark active={k.syncing}>
                <RefreshCw size={13} />
              </PendingMark>
              <span>同步</span>
            </button>
            <button
              className="btn primary"
              aria-label="新增文件"
              title="新增文件"
              onClick={() => open('propose')}
            >
              <Plus size={14} />
              <span>新增文件</span>
            </button>
          </>
        )}
      </PageHeader>
      {!k.configured ? (
        <Empty
          icon={FolderGit2}
          title={shared ? '团队推荐了一个项目仓库' : '连接现有的 Git 仓库'}
          hint={
            shared
              ? shared.remote + ' · ' + (shared.branch || '默认分支') + '。确认后才会连接。'
              : '整个项目共用一份资料来源。各空间按需关联文件，无需分别建仓。未连接 Git 也能使用会话协作。'
          }
        >
          <button className="btn primary" onClick={() => open('configure')}>
            连接仓库
          </button>
        </Empty>
      ) : (
        <>
          {k.error && <div className="alert error kb-sync-error">{k.error}</div>}
          {candidates.length > 0 && section !== 'proposals' && (
            <button className="kb-linkNotice row" onClick={() => set('proposals')}>
              <Hash size={15} />
              <span className="ell grow">{candidates.length} 份已发布的资料可关联到原空间</span>
              <span>查看提议</span>
              <ChevronRight size={14} />
            </button>
          )}
          {section === 'files' ? (
            <Browser
              key={k.sourceId}
              activity={activity.data}
              updated={updated}
              history={() => set('updates')}
            />
          ) : (
            <div className="pagePad kb-page">
              {section === 'updates' ? (
                <HistoryPanel key={k.sourceId} activity={activity} references={references} />
              ) : (
                <Proposals key={k.sourceId} proposals={proposals} candidates={candidates} />
              )}
            </div>
          )}
          <footer className="kb-sync">
            <button type="button" className="kb-repo" onClick={() => open('configure')} title={k.remote}>
              <FolderGit2 size={13} />
              <span className="ell">{project.demo ? '示例仓库' : repoName(k.remote)}</span>
            </button>
            <button
              type="button"
              className="kb-ref-link"
              onClick={() => set('updates')}
              title={k.branch + ' · ' + k.head}
            >
              <GitBranch size={12} />
              <span className="ell">{k.branch}</span>
              <code>{short(k.head)}</code>
            </button>
            {aligned && <span>团队推荐</span>}
            {shared && !aligned && (
              <button
                className="link"
                title="当前仓库与团队推荐不同"
                onClick={() => open('configure', { shared: true })}
              >
                查看推荐地址
              </button>
            )}
            {mayShare && (
              <button className="link" onClick={() => open('shareGit')}>
                推荐给团队
              </button>
            )}
            {shared && relay.admin && relay.status === 'online' && (
              <button className="link" onClick={() => open('clearGit')}>
                取消推荐
              </button>
            )}
            <div className="grow" />
            <span>
              {k.error
                ? '本机副本 · ' + pretty(k.lastSync)
                : k.syncing
                  ? '正在同步…'
                  : '上次同步 ' + pretty(k.lastSync)}
            </span>
          </footer>
        </>
      )}
    </>
  )
}

function Proposals({ proposals, candidates }) {
  const { open } = useApp()
  const [filter, choose] = useState('all')
  const ready = new Set(candidates.map((c) => c.id))
  if (!proposals.length)
    return (
      <Empty
        icon={GitPullRequest}
        title="暂无变更提议"
        hint="打开文件，选择「提议修改」，也可以由 Agent 发起。"
      />
    )
  const queue = proposals.filter(
    (p) => filter === 'all' || (filter === 'link' ? ready.has(p.id) : p.status === filter),
  )
  if (filter === 'all') queue.sort((a, b) => Number(ready.has(b.id)) - Number(ready.has(a.id)))
  return (
    <div className="kb-queue">
      <div className="kb-queue-head">
        <b>{queue.length} 份提议</b>
        <span className="grow" />
        <label className="kb-select">
          <ListFilter size={14} />
          <select aria-label="筛选提议状态" value={filter} onChange={(e) => choose(e.target.value)}>
            <option value="all">全部状态</option>
            {(ready.size > 0 || filter === 'link') && <option value="link">可关联到原空间</option>}
            {Object.entries(labels).map(([key, value]) => (
              <option key={key} value={key}>
                {value}
              </option>
            ))}
          </select>
          <ChevronDown size={13} />
        </label>
      </div>
      {queue.map((p) => (
        <button className="task kb-task" key={p.id} onClick={() => open('review', { id: p.id })}>
          <GitPullRequest size={15} />
          <span className="stack ell grow">
            <b className="ell" title={p.path}>
              {p.path}
            </b>
            {p.note && <small className="ell">{p.note}</small>}
          </span>
          <span className="stack kb-by ell">
            <b className="ell">{p.author}</b>
            <small>{pretty(p.createdAt)}</small>
          </span>
          <span className={'pill kb-proposal-status ' + p.status}>
            {ready.has(p.id) ? '已发布 · 可关联' : labels[p.status]}
          </span>
          <ChevronRight size={15} />
        </button>
      ))}
      {!queue.length && (
        <div className="kb-blank kb-not-found">
          没有符合筛选条件的提议
          <button className="link" onClick={() => choose('all')}>
            查看全部提议
          </button>
        </div>
      )}
    </div>
  )
}

function patternFor(query, mode) {
  const words = wordsFor(query, mode).sort((a, b) => b.length - a.length)
  const literal = words.map((word) => word.replace(/[.*+?^$()|[\]\\]/g, '\\$&'))
  return literal.length ? new RegExp(literal.join('|'), 'giu') : null
}

export function Hit({ text, query }) {
  if (!query) return text
  const matches = query instanceof RegExp ? query : patternFor(query, 'exact')
  if (!matches) return text
  const items = []
  let start = 0
  for (const { index, 0: value } of text.matchAll(matches)) {
    // Keep a one-character search in a large source file bounded.
    if (items.length >= 400) {
      items.push(<span key="more" data-more-hits="" />)
      break
    }
    items.push(text.slice(start, index), <mark key={index}>{value}</mark>)
    start = index + value.length
  }
  return items.length ? [...items, text.slice(start)] : text
}

function summary(file, query) {
  if (!file.excerpt) return folder(file.path)
  const i = query ? file.excerpt.search(query) : -1
  return i > 10 ? '…' + file.excerpt.slice(i - 9) : file.excerpt
}

// The default Git order keeps subtrees together. Keep indentation bounded
// for deep repositories and switch to flat paths when searching or sorting.
function fileRows(files, flat, closed) {
  const rows = []
  const seen = new Set()
  for (const file of files) {
    const dirs = flat ? [] : file.path.split('/').slice(0, -1)
    if (dirs.length > 6) dirs.push(dirs.splice(5).join('/'))
    let parent = ''
    let hidden = false
    for (const [depth, name] of dirs.entries()) {
      parent += name + '/'
      const collapsed = closed.has(parent)
      if (!seen.has(parent)) {
        seen.add(parent)
        rows.push({ key: parent, name, depth, collapsed })
      }
      if (collapsed) {
        hidden = true
        break
      }
    }
    if (!hidden) rows.push({ key: file.path, file, depth: dirs.length })
  }
  return rows
}

function moveFocus(event) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const items = Array.from(event.currentTarget.querySelectorAll('button'))
  const index = items.indexOf(event.target)
  if (index < 0) return
  event.preventDefault()
  const to = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }
  items[Math.max(0, to[event.key])]?.focus()
}

function Browser({ activity, updated, history }) {
  const { knowledge, open, spaces, drafts, session } = useApp()
  // Keep navigation in the current workspace only. Read files and permissions
  // afresh when returning from a proposal, a room, or the sync log.
  const saved = session.fileView?.source === knowledge.sourceId ? session.fileView : null
  const [query, search] = useState(saved?.query ?? '')
  const [path, pick] = useState(saved?.path ?? '')
  const [scope, choose] = useState(saved?.scope ?? '')
  const [order, sort] = useState(saved?.order ?? '')
  const [closed, collapse] = useState(() => saved?.closed || new Set())
  const [count, show] = useState(saved?.count ?? 120)
  const [exact, setExact] = useState(saved?.exact ?? false)
  const tree = useRef(null)
  const restoreTop = useRef(saved?.top || 0)
  React.useLayoutEffect(() => {
    session.fileView = {
      source: knowledge.sourceId,
      query,
      path,
      scope,
      order,
      closed,
      count,
      exact,
      top: tree.current?.scrollTop || 0,
    }
  }, [session, knowledge.sourceId, query, path, scope, order, closed, count, exact])
  const input = usePageSearch()
  const q = query.trim()
  const multi = desktopMode(q) === 'all'
  const mode = exact ? 'exact' : desktopMode(q)
  const pattern = useMemo(() => patternFor(q, mode), [q, mode])
  const { loading, error, data } = useQuery(
    'gitList',
    { query: q, mode, expectedSnapshot: knowledge.snapshotId },
    [knowledge.sourceId, knowledge.head],
  )
  React.useLayoutEffect(() => {
    if (!data || !tree.current || !restoreTop.current) return
    tree.current.scrollTop = restoreTop.current
    session.fileView.top = tree.current.scrollTop
    restoreTop.current = 0
  }, [data, session])
  const focus = spaces.find((s) => s.id === scope)
  const files = useMemo(() => {
    const list = focus ? data?.filter((f) => focus.refs?.includes(f.path)) : data
    if (!list) return []
    if (order)
      return [...list].sort(
        (a, b) =>
          nameOf(a.path).localeCompare(nameOf(b.path), 'zh-CN', { numeric: true }) *
          (order === 'asc' ? 1 : -1),
      )
    return list
  }, [data, focus, order])
  const selected = files.find((f) => f.path === path) || files[0]
  const flat = !!(q || order)
  const rows = useMemo(() => fileRows(files.slice(0, count), flat, closed), [files, count, flat, closed])
  const toggle = (dir) => {
    const next = new Set(closed)
    if (next.has(dir)) next.delete(dir)
    else next.add(dir)
    collapse(next)
  }
  const pending = useMemo(() => new Set(drafts.map((p) => p.path)), [drafts])
  const changed = activity?.history[0]?.base
  return (
    <div className="kb-browser">
      <aside className="kb-list">
        <div className="searchbox">
          <Search size={13} />
          <input
            type="text"
            ref={input}
            value={query}
            maxLength={256}
            aria-label="搜索文件路径或文本内容"
            aria-keyshortcuts="Control+f Meta+f /"
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Escape' && query) {
                event.preventDefault()
                search('')
              } else if (event.key === 'ArrowDown' && files.length) {
                event.preventDefault()
                event.currentTarget.closest('.kb-list').querySelector('.kb-list-scroll button')?.focus()
              }
            }}
            placeholder="搜索资料 · 空格分词"
            onChange={(e) => {
              search(e.target.value)
              show(120)
            }}
          />
          {query && (
            <IconButton
              title="清空搜索"
              onClick={() => {
                search('')
                input.current?.focus()
              }}
            >
              <X size={14} />
            </IconButton>
          )}
        </div>
        {multi && (
          <div className="kb-switch kb-match-mode" onKeyDown={stepButtons} role="group" aria-label="匹配方式">
            <button type="button" aria-pressed={!exact} onClick={() => setExact(false)}>
              全部关键词
            </button>
            <button type="button" aria-pressed={exact} onClick={() => setExact(true)}>
              完整短语
            </button>
          </div>
        )}
        <div className="kb-list-head">
          <label className="kb-select">
            <select
              aria-label="按空间筛选文件"
              value={scope}
              onChange={(e) => {
                choose(e.target.value)
                show(120)
              }}
            >
              <option value="">全部文件</option>
              {spaces.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <ChevronDown size={13} />
          </label>
          {!loading && <span className="kb-count">{files.length}</span>}
          <div className="grow" />
          <IconButton
            title={order === 'asc' ? '按名称降序' : order === 'desc' ? '恢复目录顺序' : '按名称升序'}
            className={order ? 'kb-sorted' : ''}
            onClick={() => sort(order === 'asc' ? 'desc' : order === 'desc' ? '' : 'asc')}
          >
            {order === 'asc' ? <ArrowUpAZ size={14} /> : <ArrowDownAZ size={14} />}
          </IconButton>
        </div>
        <div
          className="kb-list-scroll"
          ref={tree}
          key={scope + q}
          onKeyDown={moveFocus}
          onScroll={(e) => {
            session.fileView.top = e.currentTarget.scrollTop
          }}
        >
          {loading ? (
            <Busy />
          ) : error ? (
            <p className="alert error">{error}</p>
          ) : files.length === 0 ? (
            <div className="kb-blank kb-not-found">
              {q ? '未找到匹配文件' : focus ? '此空间尚未关联资料' : '没有可用文件'}
              {q && (
                <button
                  className="link"
                  onClick={() => {
                    search('')
                    input.current?.focus()
                  }}
                >
                  清除关键词
                </button>
              )}
              {focus && (
                <button className="link" onClick={() => choose('')}>
                  在全部文件中查找
                </button>
              )}
              {multi && exact && (
                <button className="link" onClick={() => setExact(false)}>
                  拆成关键词查找
                </button>
              )}
            </div>
          ) : (
            rows.map(({ key, name, depth, collapsed, file: f }) =>
              f ? (
                <button
                  type="button"
                  key={key}
                  style={{ '--depth': depth }}
                  title={f.path}
                  className={'fileRow kb-item' + (f === selected ? ' selected' : '') + (flat ? ' flat' : '')}
                  aria-pressed={f === selected}
                  onClick={(e) => {
                    const compact =
                      getComputedStyle(e.currentTarget).getPropertyValue('--kb-compact').trim() === '1'
                    pick(f.path)
                    if (compact) open('file', { path: f.path, query: q, mode })
                  }}
                >
                  <FileIcon path={f.path} />
                  <span className="kb-file-summary">
                    <b className="ell">
                      <Hit text={nameOf(f.path)} query={pattern} />
                    </b>
                    {flat && summary(f, pattern) && (
                      <small className="ell">
                        {f.line && <span className="kb-hit-line">L{f.line}</span>}
                        <Hit text={summary(f, pattern)} query={pattern} />
                      </small>
                    )}
                  </span>
                  {pending.has(f.path) && (
                    <span className="kb-pending" title="待审核" aria-label="有待审核提议" />
                  )}
                </button>
              ) : (
                <button
                  key={key}
                  type="button"
                  className="kb-dir"
                  style={{ '--depth': depth }}
                  title={key}
                  aria-expanded={!collapsed}
                  onKeyDown={(e) => {
                    if (e.key === (collapsed ? 'ArrowRight' : 'ArrowLeft')) toggle(key)
                  }}
                  onClick={() => toggle(key)}
                >
                  <ChevronRight size={12} />
                  <Folder size={14} />
                  <span className="ell">{name}</span>
                </button>
              ),
            )
          )}
          {files.length > count && (
            <button className="link kb-more" onClick={() => show(count + 120)}>
              加载更多
            </button>
          )}
        </div>
        {(changed || updated > 0) && (
          <button className={'kb-notice' + (updated ? ' affected' : '')} onClick={history}>
            {updated ? <TriangleAlert size={15} /> : <History size={15} />}
            <span className="ell grow">{updated ? updated + ' 处引用需复核' : '查看最近的版本变化'}</span>
            <ArrowRight size={14} />
          </button>
        )}
      </aside>
      <section className="kb-pane">
        {selected ? (
          <Reader key={selected.path} path={selected.path} query={q} mode={mode} />
        ) : (
          !loading && (
            <Empty
              icon={FileSearch}
              title="没有可预览的文件"
              hint={q ? '更换搜索词或切换空间。' : '选择其他空间查看项目资料。'}
            />
          )
        )}
      </section>
    </div>
  )
}

const refStates = {
  present: '可读取',
  binary: '非 UTF-8 文本',
  missing: '路径缺失',
  unsupported: '不支持此类型',
  invalid: '路径无效',
  oversize: '超过 512 KiB',
  unchecked: '未检查',
}

function ReferenceStatus({ item }) {
  const changed = item.state === 'present' && item.base
  return (
    <span className={'kb-state ' + (changed ? 'changed' : item.state)}>
      {changed ? '内容有变' : refStates[item.state]}
    </span>
  )
}

function ReferenceReport({ references }) {
  const { open, spaces, relay } = useApp()
  const [expand, setExpand] = useState(null)
  const [onlyAttention, filterRefs] = useState(false)
  const { data, loading, error } = references
  if (loading || (!data && !error)) return null
  if (error) return <p className="alert error">关联资料检查失败 · {error}</p>
  const { refs, head, truncated } = data
  const rank = (item) => (item.state === 'present' ? (item.base ? 1 : 2) : 0)
  const ordered = [...refs].sort((a, b) => rank(a) - rank(b))
  const issues = refs.filter((r) => rank(r) === 0).length
  const changed = refs.filter((r) => rank(r) === 1).length
  const optional = !!(issues + changed) && issues + changed < refs.length
  const expanded = expand ?? !!(issues || changed || truncated)
  const owners = new Map()
  for (const space of spaces) {
    for (const path of space.refs || []) {
      if (!owners.has(path)) owners.set(path, [])
      owners.get(path).push(space)
    }
  }
  return (
    <section className="kb-references">
      <button
        type="button"
        className="kb-section-title"
        aria-expanded={expanded}
        onClick={() => setExpand(!expanded)}
      >
        <Hash size={15} /> 空间关联资料
        <small>共 {refs.length} 份</small>
        {!!changed && <small className="kb-state changed">{changed} 份有变化</small>}
        {!!issues && <small className="kb-state">{issues} 份需核对</small>}
        <span className="grow" />
        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {expanded && (
        <>
          <div className="row wrap refFilter">
            <small className="grow">与上次同步的版本比较</small>
            {optional && (
              <button
                type="button"
                aria-pressed={onlyAttention}
                className="btn sm"
                onClick={() => filterRefs(!onlyAttention)}
              >
                只看变动与异常
              </button>
            )}
          </div>
          {truncated && <p className="alert">仅检查了部分内容。请到各空间单独核对未检查的路径。</p>}
          {ordered
            .filter((item) => !optional || !onlyAttention || rank(item) !== 2)
            .map((item) => {
              const { path, base, state, suggestedPath } = item
              return (
                <div key={path} className="kb-reference">
                  <ReferenceStatus item={item} />
                  <div className="stack">
                    <b>{path}</b>
                    {suggestedPath && <small>同内容文件 · {suggestedPath}</small>}
                  </div>
                  <div className="row wrap kb-reference-actions">
                    {base && (state === 'present' || state === 'missing') && (
                      <button
                        type="button"
                        className="link"
                        onClick={() => open('knowledgeDiff', { path, base, head })}
                      >
                        {state === 'missing' ? '查看旧版' : '对比变化'}
                      </button>
                    )}
                    {state === 'present' && (
                      <button type="button" className="link" onClick={() => open('file', { path })}>
                        阅读
                      </button>
                    )}
                    {owners.get(path)?.map((s) => {
                      const repair = state === 'missing' && (relay.status === 'local' || s.canEditRefs)
                      return (
                        <button
                          key={s.id}
                          className="btn sm"
                          type="button"
                          title={s.name}
                          onClick={() => open('refs', { spaceId: s.id, focus: path })}
                        >
                          {repair ? '修复关联' : '查看关联'} <span className="ell">#{s.name}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )
            })}
        </>
      )}
    </section>
  )
}

function HistoryPanel({ activity, references }) {
  const { data, loading, error } = activity
  const { open } = useApp()
  const [choice, choose] = useState(null)
  const [more, expand] = useState(false)
  if (loading) return <Busy />
  if (error) return <p className="alert error">{error}</p>
  const { history, outdated, truncated, older } = data
  const selected = history.find((h) => h.id === choice) || history[0]
  return (
    <div className="kb-history">
      <div className="kb-checks">
        <ReferenceReport references={references} />
        {outdated.length > 0 && (
          <section className="kb-refs">
            <div className="kb-section-title">
              <Bot size={16} />
              需要复核的本机引用 <small>{outdated.length}</small>
            </div>
            <p className="hint">会话下次获取项目背景或检查更新时会收到提示。</p>
            {outdated
              .slice(0, more ? outdated.length : 4)
              .map(({ id, name, path, base, head, linkedPaths, linksUnchecked }) =>
                linkedPaths || linksUnchecked ? (
                  <div key={id + path} className="linkedReview">
                    <bdi>
                      {name} · {path}
                    </bdi>
                    {linkedPaths && (
                      <>
                        文档未变，以下文件有改动
                        {linkedPaths.map((target) => (
                          <button
                            type="button"
                            key={target}
                            className="kb-ref"
                            onClick={() =>
                              open('knowledgeDiff', { name, path: target, base, head, linkedFrom: path })
                            }
                          >
                            <span className="ell grow">{target}</span>
                            <code>{short(base)}</code>
                            <ArrowRight size={13} />
                            <code>{short(head)}</code>
                            <ArrowUpRight size={14} />
                          </button>
                        ))}
                      </>
                    )}
                    {linksUnchecked && <span>部分链接未核对</span>}
                  </div>
                ) : (
                  <button
                    key={id + path}
                    className="kb-ref"
                    title={name + ' · ' + path}
                    onClick={() => open('knowledgeDiff', { name, path, base, head })}
                  >
                    <b className="ell">{name}</b>
                    <span className="ell grow">{path}</span>
                    <code>{short(base)}</code>
                    <ArrowRight size={13} />
                    <code>{short(head)}</code>
                    <ArrowUpRight size={14} />
                  </button>
                ),
              )}
            {outdated.length > 4 && (
              <button className="link kb-more" onClick={() => expand(!more)}>
                {more ? '收起' : '查看全部 ' + outdated.length + ' 处引用'}
              </button>
            )}
          </section>
        )}
        {truncated && <p className="alert">引用较多，仅显示部分结果。请先更新相关会话的引用，再次检查。</p>}
      </div>
      <div className="kb-section-title">
        <History size={14} />
        本机同步记录
        <small>按版本变化记录</small>
      </div>
      <div className="kb-columns">
        <div className="kb-timeline">
          {history.map((h) => (
            <button
              className={'kb-version' + (selected.id === h.id ? ' selected' : '')}
              key={h.id}
              aria-pressed={selected.id === h.id}
              onClick={() => choose(h.id)}
            >
              <GitCommitHorizontal size={15} />
              <div className="stack ell grow">
                <b>
                  {pretty(h.at)} {h.id === history[0].id && <em>当前</em>}
                </b>
                <span className="ell" title={h.summary}>
                  {h.base ? h.summary || '更新发布版本' : '初始版本'}
                </span>
                <code>{short(h.head)}</code>
              </div>
            </button>
          ))}
          {older && <p className="hint">显示最近 40 条记录</p>}
        </div>
        {selected && <HistoryFiles key={selected.id} entry={selected} />}
      </div>
    </div>
  )
}

function HistoryFiles({ entry }) {
  const { open } = useApp()
  const [offset, page] = useState(0)
  const { base, head } = entry
  const { loading, error, data } = useQuery(base ? 'gitChanges' : null, { base, head, offset })
  if (!base)
    return (
      <div className="kb-first">
        <b>初始版本</b>
        <code>{short(head)}</code>
        <p>同步到新版本后可对比文件变化。</p>
      </div>
    )
  if (loading) return <Busy />
  if (error) return <p className="alert error">{error}</p>
  const { files, total, pageSize, skipped } = data
  return (
    <section className="kb-files">
      <div className="row wrap kb-pair">
        <code>{short(base)}</code>
        <ArrowRight size={13} />
        <code>{short(head)}</code>
        <span className="grow" />
        <small>{total} 个文件</small>
      </div>
      {entry.summary && <p className="hint">最新提交 · {entry.summary}</p>}
      {files.map(({ status, path }) => (
        <button
          className="kb-change"
          title={path}
          key={path}
          onClick={() => open('knowledgeDiff', { path, base, head })}
        >
          <span className={'kb-kind ' + status}>
            {{ A: '新增', M: '修改', D: '删除', T: '类型' }[status] || '变更'}
          </span>
          <span className="ell grow">{path}</span>
          <ChevronRight size={15} />
        </button>
      ))}
      {!total && <p className="hint">两个版本之间没有可显示的文件变化。</p>}
      {!!skipped && <p className="hint">{skipped} 个文件的路径格式不受支持。</p>}
      {total > pageSize && (
        <div className="row kb-steps">
          <button className="btn sm" disabled={offset === 0} onClick={() => page(offset - pageSize)}>
            上一页
          </button>
          <small>
            {offset + 1}–{offset + files.length} / {total}
          </small>
          <button
            className="btn sm"
            disabled={offset + pageSize >= total}
            onClick={() => page(offset + pageSize)}
          >
            下一页
          </button>
        </div>
      )}
    </section>
  )
}
function FileList({ toggle, chosen }) {
  const { knowledge, open } = useApp()
  const [query, Q] = useState('')
  const mode = desktopMode(query)
  const { loading, error, data } = useQuery(
    'gitList',
    { query: query.trim(), mode, expectedSnapshot: knowledge.snapshotId },
    [knowledge.head, knowledge.sourceId],
  )
  return (
    <div className="fileList">
      <div className="searchbox">
        <Search size={16} />
        <input value={query} placeholder="搜索文件路径或文本内容" onChange={(e) => Q(e.target.value)} />
        {query && (
          <IconButton title="清空搜索" onClick={() => Q('')}>
            <X size={14} />
          </IconButton>
        )}
      </div>
      {loading ? (
        <Busy />
      ) : error ? (
        <p className="alert error">{error}</p>
      ) : data?.length ? (
        data.map((f) => (
          <button
            className="fileRow"
            key={f.path}
            type="button"
            onClick={() => (toggle ? toggle(f.path) : open('file', { path: f.path, query, mode }))}
          >
            <FileIcon path={f.path} />
            <div className="stack grow ell">
              <b className="ell">{f.path}</b>
              {f.excerpt && <small className="ell">{f.excerpt}</small>}
            </div>
            {toggle ? (
              chosen.includes(f.path) ? (
                <Check size={16} />
              ) : (
                <Plus size={15} />
              )
            ) : (
              <>
                <small>{f.size > 1024 ? (f.size / 1024).toFixed(1) + ' KB' : f.size + ' B'}</small>
                <ChevronRight size={14} />
              </>
            )}
          </button>
        ))
      ) : (
        <p className="hint">{query ? '这个版本中未找到匹配文件' : '暂无可浏览的文件'}</p>
      )}
    </div>
  )
}
export function KnowledgeDialogs() {
  const { modal, knowledge, run, close, toast } = useApp()
  if (modal.type === 'clearGit')
    return (
      <Modal
        icon={FolderGit2}
        title="取消推荐仓库？"
        onSubmit={() =>
          run('shareGit', { clear: true }, () => {
            close()
            toast('已移除团队推荐')
          })
        }
      >
        <div className="modalBody">
          移除团队服务中的推荐地址和分支。成员已经连接的仓库和本地副本不受影响。
        </div>
        <Footer label="取消推荐" />
      </Modal>
    )
  if (modal.type === 'shareGit')
    return (
      <Modal
        icon={FolderGit2}
        title="向团队推荐这个仓库？"
        onSubmit={() =>
          run('shareGit', {}, () => {
            close()
            toast('已向团队推荐仓库')
          })
        }
      >
        <div className="modalBody">
          <p>
            项目成员和团队服务将看到以下仓库地址及分支。请确认地址不含凭据。每位成员仍需自行授权 Git 访问。
          </p>
          <code>
            {knowledge.remote} · {knowledge.branch}
          </code>
        </div>
        <Footer label="共享地址和分支" />
      </Modal>
    )
  if (modal.type === 'decisionNote') return <DecisionNote Patch={Patch} />
  if (modal.type === 'reviseQuestion') return <RevisionEditor />
  if (modal.type === 'refs') return <Refs />
  if (modal.type === 'configure') return <Config />
  if (modal.type === 'knowledgeDiff') return <DiffDialog />
  if (modal.type === 'knowledgeReapply') return <ReapplyDialog />
  if (modal.type === 'file') return <Read />
  if (modal.type === 'propose') return <Propose />
  return <Review key={modal.id} />
}
const publishedRefs = (space) => (space?.localRefs ? space.teamRefs : space?.refs) || []
function Refs() {
  const { knowledge, space: current, spaces, modal, run, close, open, toast, relay, busy } = useApp()
  const [spaceId] = useState(modal.spaceId || current?.id)
  const space = spaces.find((s) => s.id === spaceId)
  const latest = publishedRefs(space)
  const [original, setOriginal] = useState(space?.localRefs ? [] : latest)
  const [source, setSource] = useState([knowledge.sourceId, knowledge.head])
  const [refs, set] = useState(space?.refs || [])
  const [legacyConsent, consent] = useState(null)
  const [reapplied, markReapplied] = useState(false)
  const shared = relay.status !== 'local'
  const [originalShared, setShared] = useState(shared)
  const scopeChanged = originalShared !== shared
  const pathsChanged = JSON.stringify(original) !== JSON.stringify(latest)
  const sourceChanged = source[0] !== knowledge.sourceId || source[1] !== knowledge.head
  const changed = pathsChanged || sourceChanged || scopeChanged
  const check = useQuery(knowledge.configured && space?.refs?.length ? 'gitReferences' : null, { spaceId }, [
    knowledge.sourceId,
    knowledge.head,
    space?.refs,
  ])
  const status = new Map(check.data?.refs.map((item) => [item.path, item]))
  const focused = useRef(null)
  useEffect(() => {
    if (modal.focus && focused.current) focused.current.focus()
  }, [modal.focus])
  if (!space)
    return (
      <Modal icon={Link2} title="关联项目资料">
        <div className="modalBody">空间已不可用，请关闭后重试。</div>
      </Modal>
    )
  const toggle = (path) => set(refs.includes(path) ? refs.filter((v) => v !== path) : [...refs, path])
  const replace = (path, next) => set([...new Set(refs.map((p) => (p === path ? next : p)))])
  const editable = !shared || space.canEditRefs === true
  const legacy = shared && !space.supportsExpectedRefs
  const selection = JSON.stringify([source, original, refs])
  const disabled =
    changed ||
    (shared && relay.status !== 'online') ||
    refs.length > 200 ||
    (legacy && legacyConsent !== selection)
  const undo = space.localRefs && !reapplied ? space.refs : original
  const dirty = JSON.stringify(refs) !== JSON.stringify(undo)
  const additions = latest.filter((path) => !original.includes(path))
  const removals = original.filter((path) => !latest.includes(path))
  // Reapply the operator's additions and deletions to the latest list.
  // Never silently revive a path that another editor removed.
  const reapply = () =>
    run('state', {}, (snapshot) => {
      const current = snapshot.spaces.find((s) => s.id === spaceId)
      if (!current) return
      const next = publishedRefs(current)
      const base = originalShared === (snapshot.relay.status !== 'local') ? original : []
      const added = refs.filter((path) => !base.includes(path))
      const removed = new Set(base.filter((path) => !refs.includes(path)))
      set([...new Set([...next.filter((path) => !removed.has(path)), ...added])])
      setOriginal(next)
      setShared(snapshot.relay.status !== 'local')
      setSource([snapshot.knowledge.sourceId, snapshot.knowledge.head])
      markReapplied(true)
      consent(null)
    })
  const ordered = [...refs].sort((a, b) => Number(b === modal.focus) - Number(a === modal.focus))
  return (
    <Modal
      icon={Link2}
      title="关联项目资料"
      onSubmit={() =>
        editable &&
        !disabled &&
        run(
          'setRefs',
          {
            spaceId: space.id,
            refs,
            expectedRefs: original,
            shared: originalShared,
            sourceId: source[0] ?? null,
            head: source[1] ?? null,
            allowLegacy: legacy && legacyConsent === selection,
          },
          () => {
            close()
            toast('已更新关联资料')
          },
        )
      }
    >
      <div className="modalBody">
        <p className="hint">
          {editable
            ? '将文件路径关联到 #' + space.name + '，方便参与者按需查阅。'
            : '#' + space.name + ' 的关联资料由空间创建人或项目管理员维护。请连接同一 Git 仓库查看文件。'}
        </p>
        {shared && editable && (
          <p className="alert">
            保存将把所选文件的完整相对路径共享给团队服务和本空间其他成员。成员需自行连接仓库才能读取文件内容。
          </p>
        )}
        {editable && legacy && (
          <label className="check">
            <input
              type="checkbox"
              disabled={busy || changed}
              checked={legacyConsent === selection}
              onChange={(e) => consent(e.target.checked ? selection : null)}
            />
            <span>当前中继无法检查并发修改。已和其他编辑者确认，允许按当前选择覆盖共享列表。</span>
          </label>
        )}
        {editable && changed ? (
          <div className="alert" role="alert">
            <b>
              {scopeChanged ? '项目共享范围已变化' : pathsChanged ? '空间关联资料已变化' : '仓库版本已变化'}
            </b>
            <p>本次选择仍在下方。可以将你的增删应用到最新列表，核对后再保存。</p>
            {sourceChanged && pathsChanged && <p>仓库版本也有变化，请核对文件是否适用。</p>}
            {!!additions.length && (
              <p style={{ overflowWrap: 'anywhere' }}>最新列表新增了 {additions.join('、')}</p>
            )}
            {!!removals.length && (
              <p style={{ overflowWrap: 'anywhere' }}>最新列表移除了 {removals.join('、')}</p>
            )}
            <button type="button" className="btn sm" disabled={busy} onClick={reapply}>
              在最新列表上应用我的修改
            </button>
          </div>
        ) : (
          editable &&
          reapplied && (
            <p className="hint" role="status">
              已应用到最新列表，尚未保存。请核对下方选择。
            </p>
          )
        )}
        {refs.length > 200 && <p className="alert">每个空间最多关联 200 份资料。</p>}
        {check.error && <p className="alert">暂时无法检查关联资料 · {check.error}</p>}
        <div className="stack kb-chosen">
          {ordered.map((path) => {
            const item = status.get(path)
            const next = item?.suggestedPath
            return (
              <div className="refChip" key={path} ref={path === modal.focus ? focused : null} tabIndex={-1}>
                <div className="row">
                  {item && <ReferenceStatus item={item} />}
                  {!original.includes(path) && <span className="kb-state changed">待关联</span>}
                  <span className="grow">{path}</span>
                  {editable && (
                    <button
                      type="button"
                      aria-label={'移除关联 ' + path}
                      title="移除关联"
                      onClick={() => toggle(path)}
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>
                {next && (
                  <div className="row kb-repair">
                    <span className="grow">同内容文件 · {next}</span>
                    {editable && (
                      <button
                        className="btn sm"
                        type="button"
                        disabled={changed}
                        onClick={() => replace(path, next)}
                      >
                        {refs.includes(next) ? '保留新路径' : '替换路径'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          })}
          {dirty && (
            <button type="button" className="link kb-undo" onClick={() => set(undo)}>
              撤销本次修改
            </button>
          )}
        </div>
        {knowledge.configured ? (
          editable && <FileList toggle={toggle} chosen={refs} />
        ) : (
          <button className="btn" type="button" onClick={() => open('configure')}>
            连接本机仓库
          </button>
        )}
      </div>
      {editable && <Footer label={shared ? '保存并共享路径' : '保存关联'} disabled={disabled} />}
    </Modal>
  )
}
function Config() {
  const { knowledge: k, run, close, open, toast, relay, modal, project, busy, clearError } = useApp()
  const preset = relay.git && (modal.shared || !k.configured) ? relay.git : k
  const [remote, R] = useState(preset.remote || ''),
    [branch, B] = useState(preset.branch || '')
  const [checked, review] = useState({ local: k.sourceId, team: relay.git || null })
  const recommended = relay.git
  const aligned = recommended && recommended.remote === remote.trim() && recommended.branch === branch.trim()
  const teamChanged =
    recommended?.remote !== checked.team?.remote || recommended?.branch !== checked.team?.branch
  const localChanged = k.sourceId !== checked.local
  const changed = teamChanged || localChanged
  const disabled = changed || !remote.trim() || relay.status === 'unauthorized'
  function choose(source) {
    clearError()
    if (source) {
      R(source.remote)
      B(source.branch)
    }
    review({ local: k.sourceId, team: recommended || null })
  }
  return (
    <Modal
      icon={FolderGit2}
      title="连接项目 Git"
      onSubmit={() =>
        !disabled &&
        run(
          'gitConfigure',
          {
            remote: remote.trim(),
            ...(branch.trim() ? { branch: branch.trim() } : {}),
            expectedSourceId: checked.local,
            expectedRecommendation: checked.team,
          },
          () => {
            if (modal.returnToRefs && modal.spaceId)
              open('refs', { spaceId: modal.spaceId, focus: modal.focus })
            else close()
            toast('已同步项目知识')
          },
        )
      }
    >
      <div className="modalBody">
        <p className="hint">
          「{project.name}
          」的所有空间共用一个仓库。可以使用项目代码仓库，再为各空间选择相关文件。
        </p>
        {modal.returnToRefs && <p className="hint">同步成功后可选择空间资料，确认前不会更改关联。</p>}
        {(recommended || changed) && (
          <section className="stack kb-source-check" aria-label="核对资料来源">
            {changed && (
              <strong role="alert">
                {teamChanged ? (recommended ? '团队推荐已更新' : '团队已取消推荐') : '本机仓库已切换'}
                ，已保留你的输入。
              </strong>
            )}
            {localChanged && (
              <div>
                本机当前使用{' '}
                <bdi>
                  {k.remote} · {k.branch}
                </bdi>
              </div>
            )}
            {recommended && (
              <>
                <b>{aligned ? '与团队推荐一致' : '团队推荐的资料来源'}</b>
                {!aligned && (
                  <bdi>
                    {recommended.remote} · {recommended.branch}
                  </bdi>
                )}
                <small>
                  {relay.status !== 'online'
                    ? '中继未连接，显示上次同步的推荐。'
                    : '请核对地址、分支和访问权限。'}
                  不会自动连接或切换。
                </small>
              </>
            )}
            <div className="row wrap">
              {recommended && !aligned && (
                <button type="button" className="btn sm" disabled={busy} onClick={() => choose(recommended)}>
                  填入团队推荐
                </button>
              )}
              {changed && (
                <button type="button" className="btn sm" disabled={busy} onClick={() => choose(null)}>
                  保留当前输入
                </button>
              )}
            </div>
          </section>
        )}
        <Field label="仓库地址" hint="使用受信任的地址或本地仓库的绝对路径，请勿在地址中填写密码或令牌。">
          <input
            required
            value={remote}
            placeholder="https://git.example.com/team/project.git"
            onChange={(e) => R(e.target.value)}
          />
        </Field>
        <Field label="同步分支" hint="留空使用默认分支。只读取已提交的文件。">
          <input placeholder="例如，main" value={branch} onChange={(e) => B(e.target.value)} />
        </Field>
        {k.configured && (remote.trim() !== k.remote || branch.trim() !== k.branch) && (
          <p className="alert">
            切换后查看新来源的资料和提议。旧副本、提议与同步记录仍保留在本机，重新连接原地址与分支即可查看。请检查空间里关联的路径是否仍适用。
          </p>
        )}
        <details>
          <summary>团队使用 Fork？</summary>
          <p className="hint">
            这里填写上游仓库。审核提议时可以改推到个人 Fork，再去 Git 平台发起合并请求。只读资料无需推送权限。
          </p>
        </details>
        <p className="hint">Kude 在本机单独保存副本。同步不会修改工作区，也不会向仓库推送文件。</p>
      </div>
      <Footer label="连接并同步" disabled={disabled} />
    </Modal>
  )
}
// Render a bounded Markdown subset as React text nodes. Repository content
// never becomes HTML, executable links, or URLs for fetching images.
function inline(text, query) {
  const tokens = text.split(
    /(\x60[^\x60\n]{1,512}\x60|\*\*[^*\n]{1,512}\*\*|!?\[[^\]\n]{1,256}\]\([^\)\n]{1,500}\))/g,
  )
  return tokens.map((token, i) => {
    const mark = (value) => <Hit key={i} text={value} query={query} />
    if (i % 2 === 0) return mark(token)
    if (token.startsWith('\x60')) return <code key={i}>{mark(token.slice(1, -1))}</code>
    if (token.startsWith('**')) return <strong key={i}>{mark(token.slice(2, -2))}</strong>
    const match = /^(!?)\[([^\]]*)\]\((.*)\)$/.exec(token)
    return match ? (
      <span className="kb-link-text" key={i} title={match[3]}>
        {match[1] ? '图片 · ' : ''}
        {mark(match[2])}
      </span>
    ) : (
      mark(token)
    )
  })
}
function cells(line) {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((s) => s.trim())
}
export function Markdown({ content, query = '' }) {
  const sections = useMemo(() => {
    if (!canFormat(content))
      return (
        <pre className="kb-code">
          <Hit text={content} query={query} />
        </pre>
      )
    const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/)
    const parts = []
    const format = (s) => inline(s, query)
    let i = 0
    while (i < lines.length) {
      const key = i
      const line = lines[i++]
      if (!line.trim()) continue
      const heading = /^(#{1,6})\s+(.+)/.exec(line)
      const fence = /^(\x60{3,}|~{3,})/.exec(line)
      const ordered = /^\d+\.\s+/
      const list = /^[-*+]\s+/
      const method = /^(GET|POST|PUT|PATCH|DELETE|HEAD)\s+(\/\S+)$/.exec(line)
      if (fence) {
        const body = []
        while (i < lines.length && !lines[i].startsWith(fence[1])) body.push(lines[i++])
        i++
        parts.push(
          <pre key={key}>
            <Hit text={body.join('\n')} query={query} />
          </pre>,
        )
      } else if (heading) {
        const Tag = 'h' + Math.min(heading[1].length, 4)
        parts.push(<Tag key={key}>{format(heading[2])}</Tag>)
      } else if (method) {
        parts.push(
          <p className="kb-endpoint" key={key}>
            <b>{method[1]}</b>
            <code>{format(method[2])}</code>
          </p>,
        )
      } else if (
        line.includes('|') &&
        lines[i]?.includes('|') &&
        cells(lines[i]).every((c) => /^:?-{3,}:?$/.test(c))
      ) {
        const headers = cells(line)
        const body = []
        i++
        while (i < lines.length && lines[i].includes('|')) body.push(cells(lines[i++]))
        parts.push(
          <div className="kb-table" key={key}>
            <table>
              <thead>
                <tr>
                  {headers.map((item, index) => (
                    <th key={index}>{format(item)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {body.map((row, index) => (
                  <tr key={index}>
                    {row.map((item, j) => (
                      <td key={j}>{format(item)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        )
      } else if (list.test(line) || ordered.test(line)) {
        const expr = list.test(line) ? list : ordered
        const Items = expr === list ? 'ul' : 'ol'
        const items = [line]
        while (i < lines.length && expr.test(lines[i])) items.push(lines[i++])
        parts.push(
          <Items key={key}>
            {items.map((l, j) => {
              const label = l.replace(expr, '')
              const task = /^\[([xX ])\]\s+/.exec(label)
              return task ? (
                <li key={j} className="kb-check">
                  <span aria-label={task[1] === ' ' ? '未完成' : '已完成'}>
                    {task[1] !== ' ' && <Check size={12} />}
                  </span>
                  <span>{format(label.slice(task[0].length))}</span>
                </li>
              ) : (
                <li key={j}>{format(label)}</li>
              )
            })}
          </Items>,
        )
      } else if (/^>\s?/.test(line)) {
        parts.push(<blockquote key={key}>{format(line.replace(/^>\s?/, ''))}</blockquote>)
      } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
        parts.push(<hr key={key} />)
      } else parts.push(<p key={key}>{format(line)}</p>)
    }
    return parts
  }, [content, query])
  return <article className="kb-markdown">{sections}</article>
}

function canFormat(text) {
  return (
    text.length <= 96000 &&
    text.split('\n', 1801).length <= 1800 &&
    text.split(/[|\x60*\[]/, 6001).length <= 6000
  )
}

function previewable(path, text) {
  return /\.(md|mdown|markdown)$/i.test(path) && canFormat(text)
}

function Source({ content, query, total }) {
  const numbers = useMemo(
    () => (total > 0 && total <= 5000 ? Array.from({ length: total }, (_, i) => i + 1).join('\n') : ''),
    [total],
  )
  return (
    <pre className="kb-code kb-editor">
      {numbers && (
        <span className="kb-gutter" aria-hidden="true">
          {numbers}
        </span>
      )}
      <span className="kb-text">
        <Hit text={content} query={query} />
      </span>
    </pre>
  )
}

function Reader({ path, query = '', mode = 'exact', expanded = false }) {
  const { open, knowledge, spaces, go, drafts } = useApp()
  const { data, error, loading } = useQuery('gitRead', { path, expectedSnapshot: knowledge.snapshotId }, [
    knowledge.sourceId,
    knowledge.head,
  ])
  const [source, setSource] = useState(false)
  const sheet = useRef(null)
  const pattern = useMemo(() => patternFor(query, mode), [query, mode])
  const [index, setIndex] = useState(0)
  const [count, setCount] = useState(0)
  const [more, setMore] = useState(false)
  const marks = useRef([])
  useEffect(() => {
    marks.current = pattern && data ? Array.from(sheet.current.querySelectorAll('mark')) : []
    setIndex(0)
    setCount(marks.current.length)
    setMore(!!sheet.current?.querySelector('[data-more-hits]'))
  }, [data, pattern, source])
  useEffect(() => {
    const mark = marks.current[index]
    if (!mark) return
    mark.setAttribute('aria-current', 'true')
    mark.scrollIntoView({ block: 'center', inline: 'nearest' })
    return () => mark.removeAttribute('aria-current')
  }, [index, data, pattern, source])
  function step(delta) {
    if (count) setIndex((i) => (i + delta + count) % count)
  }
  useEffect(() => {
    if (!count) return
    const move = (e) => {
      if (e.isComposing || e.defaultPrevented || e.key !== 'F3') return
      if (expanded !== !!document.querySelector('dialog[open]')) return
      e.preventDefault()
      setIndex((i) => (i + (e.shiftKey ? -1 : 1) + count) % count)
    }
    window.addEventListener('keydown', move)
    return () => window.removeEventListener('keydown', move)
  }, [expanded, count])
  if (loading) return <Busy text="正在读取文件…" />
  if (error)
    return (
      <div className="kb-blank">
        <Folder size={15} />
        {error}
      </div>
    )
  const preview = previewable(path, data.content)
  const rendered = preview && !source
  const total = data.content.split('\n').length - Number(data.content.endsWith('\n'))
  const refs = spaces.filter((s) => (s.refs || []).includes(path))
  const pending = drafts.filter((d) => d.path === path)
  return (
    <div className={'kb-reader' + (expanded ? ' expanded' : '')}>
      <div className="kb-doc-head">
        <div
          className="kb-breadcrumb ell"
          title={path}
          role={expanded ? undefined : 'heading'}
          aria-level={expanded ? undefined : 2}
        >
          <FileIcon path={path} />
          {folder(path) && (
            <>
              <span className="ell">{folder(path)}</span>
              <ChevronRight size={13} />
            </>
          )}
          <b className="ell">{nameOf(path)}</b>
        </div>
        <CopyButton text={path} title="复制文件路径" />
        <div className="grow" />
        {preview && (
          <div className="kb-switch" onKeyDown={stepButtons} role="group" aria-label="阅读模式">
            <button type="button" aria-pressed={!source} onClick={() => setSource(false)}>
              预览
            </button>
            <button type="button" aria-pressed={source} onClick={() => setSource(true)}>
              源码
            </button>
          </div>
        )}
        <CopyButton text={data.content} title="复制文件内容" />
        {!expanded && (
          <IconButton title="展开阅读" onClick={() => open('file', { path, query, mode })}>
            <Maximize2 size={14} />
          </IconButton>
        )}
        <button type="button" className="kb-edit" onClick={() => open('propose', { file: data })}>
          提议修改
        </button>
      </div>
      {pattern && (
        <div className="kb-find" role="group" aria-label="正文匹配">
          <Search size={13} />
          <span className="ell grow" title={query}>
            {query}
          </span>
          {count ? (
            <>
              <span aria-live="polite">
                {index + 1} / {count}
                {more ? '+' : ''}
              </span>
              <IconButton title="上一处匹配" onClick={() => step(-1)} disabled={count === 1}>
                <ChevronUp size={14} />
              </IconButton>
              <IconButton title="下一处匹配" onClick={() => step(1)} disabled={count === 1}>
                <ChevronDown size={14} />
              </IconButton>
            </>
          ) : rendered && data.content.search(pattern) >= 0 ? (
            <button className="link" onClick={() => setSource(true)}>
              在源码中定位
            </button>
          ) : (
            <span>仅路径命中</span>
          )}
        </div>
      )}
      <div className="kb-reader-scroll" key={rendered ? 'rendered' : 'raw'}>
        <div className={'kb-sheet' + (rendered ? '' : ' raw')} ref={sheet}>
          {!data.content ? (
            <div className="kb-blank">文件内容为空</div>
          ) : rendered ? (
            <Markdown content={data.content} query={pattern} />
          ) : (
            <Source content={data.content} query={pattern} total={total} />
          )}
          <div className="kb-context">
            <div className="kb-links">
              {refs.map((s) => (
                <button
                  type="button"
                  key={s.id}
                  title={'关联空间 · ' + s.name}
                  onClick={() => go('room', s.id)}
                >
                  <Hash size={13} />
                  <span className="ell">{s.name}</span>
                </button>
              ))}
              <span className="grow" />
              <small>
                {total} 行 · {fileSize(new Blob([data.content]).size)}
              </small>
            </div>
            {pending.slice(0, 3).map((p) => (
              <button
                type="button"
                className="kb-pending-link"
                key={p.id}
                onClick={() => open('review', { id: p.id })}
              >
                <GitPullRequest size={14} />
                <span className="ell grow">{p.note || p.author + ' 提出了修改'}</span>
                <b>待审核</b>
                <ChevronRight size={14} />
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

function Read() {
  const { modal } = useApp()
  return (
    <Modal icon={FileText} wide className="kb-dialog kb-read-dialog" title={nameOf(modal.path)}>
      <Reader key={modal.path} path={modal.path} query={modal.query} mode={modal.mode} expanded />
    </Modal>
  )
}
function Propose() {
  const { modal, knowledge, run, open } = useApp()
  const [base] = useState(modal.file?.version || knowledge.head)
  const [source] = useState(knowledge.sourceId)
  const changed = base !== knowledge.head || source !== knowledge.sourceId
  const [path, P] = useState(modal.file?.path || ''),
    [content, C] = useState(modal.file?.content || ''),
    [note, N] = useState('')
  return (
    <DraftModal
      dirty={path !== (modal.file?.path || '') || content !== (modal.file?.content || '') || !!note.trim()}
      discardHint="这份提议尚未保存。关闭后将丢失本次编辑，仓库文件不受影响。"
      icon={modal.file ? FilePenLine : FilePlus2}
      wide
      className="kb-dialog"
      title={modal.file ? '提议修改' : '新增文件提议'}
      onSubmit={() =>
        !changed &&
        run(
          'propose',
          { sourceId: source, base, path: path.trim(), content, note: note.trim(), createOnly: !modal.file },
          (r) => open('review', { id: r.id }),
        )
      }
    >
      <div className="modalBody">
        <Field label="文件路径">
          <input
            readOnly={!!modal.file}
            required
            placeholder="例如，接口/密钥轮换.md"
            value={path}
            onChange={(e) => P(e.target.value)}
          />
        </Field>
        <Field label="文件内容">
          <textarea
            className="editor"
            rows={12}
            spellCheck="false"
            value={content}
            onChange={(e) => C(e.target.value)}
          />
        </Field>
        <Field label="变更说明（可选）">
          <input placeholder="说明本次变更的原因和依据" value={note} onChange={(e) => N(e.target.value)} />
        </Field>
        <p className="hint">基于 {short(base)}。提议仅保存在本机，审核通过后才会推送到 Git。</p>
        {changed && (
          <div className="row alert">
            编辑期间发布版本已变化。请先复制内容，再根据新版本起草。
            <CopyButton text={content} title="复制草稿" />
          </div>
        )}
      </div>
      <Footer
        label="生成本地提议"
        disabled={changed || !path.trim() || !content || content === modal.file?.content}
      />
    </DraftModal>
  )
}

function patchLines(diff) {
  const lines = diff.replace(/\n$/, '').split('\n')
  const result = []
  let old = null,
    latest = null,
    added = 0,
    deleted = 0
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) {
      old = Number(hunk[1])
      latest = Number(hunk[2])
      result.push({ type: 'hunk', text: line })
      continue
    }
    if (old === null) continue
    const symbol = line[0]
    if (symbol === '+') added++
    if (symbol === '-') deleted++
    if (result.length < 3001)
      result.push({
        type: symbol === '+' ? 'add' : symbol === '-' ? 'del' : '',
        left: symbol === '+' || symbol === '\\' ? '' : old++,
        right: symbol === '-' || symbol === '\\' ? '' : latest++,
        text: line.slice(1),
        symbol,
      })
  }
  return { lines: result, added, deleted }
}
function Patch({ diff, parsed }) {
  const { lines } = parsed || patchLines(diff)
  if (!lines.length || lines.length > 3000) return <pre className="source">{diff}</pre>
  return (
    <pre className="kb-patch" aria-label="文件差异">
      {lines.map((line, i) => (
        <span className={'kb-diff-line ' + line.type} key={i}>
          {line.type !== 'hunk' && (
            <>
              <span aria-hidden="true" className="kb-num">
                {line.left}
              </span>
              <span aria-hidden="true" className="kb-num">
                {line.right}
              </span>
              <span className="kb-sign">{line.symbol}</span>
            </>
          )}
          <span>{line.text}</span>
        </span>
      ))}
    </pre>
  )
}

function DiffView({ data, preview = false }) {
  const [view, set] = useState('diff')
  const parsed = useMemo(() => patchLines(data.diff), [data.diff])
  const options = { diff: '差异', before: '变更前', after: '变更后' }
  if (preview && previewable(data.path, data.after || '')) options.preview = '预览'
  return (
    <div className="kb-review-diff">
      <div className="kb-doc-tools">
        <div className="kb-switch" onKeyDown={stepButtons} role="group" aria-label="变更视图">
          {Object.entries(options).map(([key, label]) => (
            <button
              type="button"
              key={key}
              aria-pressed={view === key}
              disabled={data[key] === null}
              onClick={() => set(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="grow" />
        <div className="kb-delta" aria-label={'新增 ' + parsed.added + ' 行，删除 ' + parsed.deleted + ' 行'}>
          <b>+{parsed.added}</b>
          <b>−{parsed.deleted}</b>
        </div>
        <CopyButton text={view === 'preview' ? data.after : data[view]} title="复制当前内容" />
      </div>
      {view === 'diff' ? (
        <Patch diff={data.diff} parsed={parsed} />
      ) : view === 'preview' ? (
        <div className="kb-doc-review">
          <Markdown content={data.after} />
        </div>
      ) : (
        <pre className="source">{data[view] || '文件内容为空'}</pre>
      )}
    </div>
  )
}

function DiffDialog() {
  const { modal, knowledge, open } = useApp()
  const { base, head, path, name } = modal
  const { loading, error, data } = useQuery('gitDiff', { base, head, path }, [knowledge.sourceId])
  return (
    <Modal icon={GitCompare} wide className="kb-dialog" title="查看资料变化">
      <div className="modalBody">
        <div className="row wrap kb-pair">
          <b className="grow ell" title={path}>
            {path}
          </b>
          {name && (
            <small>
              {name} 上次读取{modal.linkedFrom ? '「' + modal.linkedFrom + '」时' : ''}
            </small>
          )}
          <code>{short(base)}</code>
          <ArrowRight size={14} />
          <code>{short(head)}</code>
          {head === knowledge.head && <small>当前版本</small>}
        </div>
        {loading ? (
          <Busy />
        ) : error ? (
          <p className="alert error">{error}</p>
        ) : (
          <>
            <DiffView data={data} />
            {data.after !== null && head === knowledge.head && (
              <div className="row">
                <span className="grow" />
                <button type="button" className="btn" onClick={() => open('file', { path })}>
                  查看当前文件 <ArrowUpRight size={14} />
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}

function ReapplyDialog() {
  const { modal } = useApp()
  const { loading, error, data } = useQuery('gitReapply', { id: modal.id })
  if (loading || error)
    return (
      <Modal icon={RefreshCw} wide className="kb-dialog" title="重新应用提议">
        <div className="modalBody">{loading ? <Busy /> : <p className="alert error">{error}</p>}</div>
      </Modal>
    )
  return <ReapplyForm data={data} />
}

function ReapplyForm({ data }) {
  const { knowledge, open, run, modal } = useApp()
  const { path, base, originalBase, mode, latest } = data
  const [content, edit] = useState(data.content)
  const [checked, confirm] = useState(false)
  const [note, explain] = useState(data.note)
  const manual = ['added', 'deleted', 'conflict'].includes(mode)
  const outdated = knowledge.head !== base || modal.sourceId !== knowledge.sourceId
  const markers = mode === 'conflict' && /^(<{7} CURRENT|\|{7} BASE|>{7} PROPOSAL|={7})\r?$/m.test(content)
  const blocked = (manual && !checked) || outdated || markers || content === latest
  const info = {
    identical: '正式版本已包含提议内容，无需重复提交。',
    clean: '目标文件没有变化。已把原提议放到最新基线上，请核对后生成一份新提议。',
    merged: '已按原始版本合并两侧互不重叠的改动。请检查合并结果后再提议。',
    conflict: '两侧修改了同一段文字。请编辑合并结果，保留必要内容，并移除全部冲突标记。',
    added: '正式版本新增了同名文件。编辑区从当前正式内容开始，请对照原提议手动整合。',
    deleted: '正式版本已经删除此文件。确认需要恢复时，才可使用原提议重新创建。',
  }
  return (
    <DraftModal
      dirty={content !== data.content || note !== data.note}
      discardHint="合并结果尚未保存。关闭后将丢失本次修改，原提议会保留。"
      icon={RefreshCw}
      wide
      className="kb-dialog"
      title="重新应用提议"
      onSubmit={() => {
        if (!blocked && mode !== 'identical')
          run(
            'propose',
            { sourceId: modal.sourceId, path, base, content, note: note.trim(), reapplyFrom: modal.id },
            (r) => open('review', { id: r.id }),
          )
      }}
    >
      <div className="modalBody">
        <div className="row">
          <FileIcon path={path} />
          <b className="ell grow" title={path}>
            {path}
          </b>
          <code>{short(originalBase)}</code>
          <ArrowRight size={14} />
          <code>{short(base)}</code>
        </div>
        <p className={manual ? 'alert' : 'hint'}>{info[mode]}</p>
        {mode === 'identical' ? (
          <button type="button" className="btn" onClick={() => open('file', { path })}>
            查看当前文件
          </button>
        ) : (
          <>
            <details className="kb-compare" open={mode === 'added'}>
              <summary>原提议差异</summary>
              <Patch diff={data.diff} />
              {mode === 'added' && <CopyButton text={data.proposal} title="复制原提议内容" />}
            </details>
            {latest !== null && (
              <details className="kb-compare">
                <summary>最新发布内容</summary>
                <pre className="source">{latest}</pre>
              </details>
            )}
            <Field label="新提议内容">
              <textarea
                className="editor"
                spellCheck="false"
                value={content}
                rows={10}
                onChange={(e) => {
                  edit(e.target.value)
                  confirm(false)
                }}
              />
            </Field>
            <Field label="变更说明（可选）">
              <input value={note} onChange={(e) => explain(e.target.value)} />
            </Field>
            {outdated ? (
              <div className="row alert">
                发布基线再次变化，请先复制内容，再用最新版本复核。
                <CopyButton text={content} title="复制草稿" />
              </div>
            ) : markers ? (
              <p className="hint">合并标记中 CURRENT 为最新版本，BASE 为原基线，PROPOSAL 为原提议。</p>
            ) : (
              manual && (
                <label className="row kb-confirm">
                  <input type="checkbox" checked={checked} onChange={(e) => confirm(e.target.checked)} />
                  {mode === 'deleted' ? '我确认要提议恢复已删除的文件' : '我已核对两个版本并手动处理冲突'}
                </label>
              )
            )}
            <p className="hint">原提议与历史记录将保留。新提议仅在本机生成，推送前需要再次审核。</p>
          </>
        )}
      </div>
      {mode !== 'identical' && <Footer label="生成新提议" disabled={blocked} />}
    </DraftModal>
  )
}

function PublishedLink({ proposal, source }) {
  const { spaces, relay, run, busy, offline, knowledge, toast, open } = useApp()
  const { data, error, loading } = usePublishedLinks()
  const [accepted, confirm] = useState(null)
  const item = data?.items.find((row) => row.id === proposal.id)
  const space = spaces.find((s) => s.id === source.data?.spaceId)
  if (!space || !source.data || relay.status === 'unauthorized') return null
  const shared = relay.status !== 'local'
  const refs = publishedRefs(space)
  if (refs.includes(proposal.path))
    return <p className="hint">已关联到 #{space.name}，参与会话可在空间简报中查看文件路径。</p>
  if (knowledge.error || error)
    return <p className="alert">暂时无法核对已发布的文件。请同步项目 Git 后重试。</p>
  if (loading) return <small role="status">正在核对发布版本…</small>
  if (space.localRefs || refs.length >= 200 || (shared && !space.supportsExpectedRefs))
    return (
      <p className="hint">
        请在原空间核对现有关联和共享范围。{' '}
        <button type="button" className="link" onClick={() => open('refs', { spaceId: space.id })}>
          管理关联资料
        </button>
      </p>
    )
  if (
    !item ||
    item.spaceId !== space.id ||
    item.path !== proposal.path ||
    proposal.sourceId !== knowledge.sourceId
  )
    return <p className="hint">当前发布分支的文件与提议版本不同，无法直接关联。请先核对项目文件。</p>
  if (shared && !space.canEditRefs)
    return (
      <div className="row wrap">
        <span className="hint">请由 #{space.name} 的空间创建人或项目管理员关联此文件。</span>
        <CopyButton text={item.path} title="复制文件路径" />
      </div>
    )
  const payload = {
    ...item,
    snapshotId: data.snapshotId,
    shared,
    expectedRefs: refs,
    stamp: source.data.stamp,
  }
  const key = JSON.stringify(payload)
  const sure = accepted === key
  const disabled = busy || offline || knowledge.syncing || (shared && relay.status !== 'online')
  return (
    <section className="kb-publishedLink">
      <div className="row wrap">
        <Hash size={15} />
        <b className="ell">{space.name}</b>
        <span className="grow" />
        {!sure && (
          <button type="button" className="btn sm" disabled={disabled} onClick={() => confirm(key)}>
            关联到原空间
          </button>
        )}
      </div>
      <p>文件会排在空间简报的关联资料首位。不会转发原讨论或唤醒会话。</p>
      {source.changed && (
        <p className="alert">原讨论有新回复，请对照下方讨论和已发布的内容，确认文件仍适用。</p>
      )}
      {shared && relay.status !== 'online' && <p>团队服务离线，恢复连接后才能关联。</p>}
      {sure && (
        <>
          <code>{proposal.path}</code>
          <p>
            {shared
              ? '此相对路径将共享给团队服务和原空间成员。文件内容仍按各自的 Git 权限读取。'
              : '本次仅在本机项目中添加路径。'}
            现有 {refs.length} 条关联全部保留。
          </p>
          <div className="row wrap">
            <button type="button" className="btn sm" disabled={busy} onClick={() => confirm(null)}>
              取消
            </button>
            <button
              type="button"
              className="btn sm primary"
              disabled={disabled}
              onClick={() =>
                run('linkPublished', { ...payload, confirm: true }, () => {
                  confirm(null)
                  toast('已关联到 #' + space.name)
                })
              }
            >
              {shared ? '确认共享路径' : '确认关联'}
            </button>
          </div>
        </>
      )}
    </section>
  )
}

function Review() {
  const { modal, proposals, run, open, close, busy, knowledge, toast } = useApp()
  const current = proposals.find((p) => p.id === modal.id)
  const { data: p, loading, error } = useQuery('review', { id: modal.id }, [current?.status])
  const source = useSourceCheck(p?.question)
  const [confirmed, set] = useState(false)
  const [fork, setFork] = useState(null)
  const approvalKey = JSON.stringify([p?.id, p?.revision, source.data?.stamp, fork])
  const sure = !source.blocked && confirmed === approvalKey
  const confirm = useRef(null)
  useEffect(() => {
    if (sure) confirm.current?.scrollIntoView({ block: 'nearest' })
  }, [sure])
  function decide(yes) {
    if (yes && source.blocked) return
    if (yes && !sure) {
      set(approvalKey)
      return
    }
    run(
      yes ? 'approve' : 'reject',
      {
        id: p.id,
        ...(yes && p.question && { reviewedAnswers: source.data.stamp, confirmUpdate: source.changed }),
        ...(yes ? { base: p.base, revision: p.revision, ...(fork !== null && { fork: fork.trim() }) } : {}),
      },
      () => {
        close()
        toast(yes ? '已推送提议分支，请在 Git 平台审核合并' : '已驳回提议')
      },
    )
  }
  return (
    <Modal icon={GitPullRequest} wide className="kb-dialog" title="知识变更审核">
      <div className="modalBody kb-review">
        {loading ? (
          <Busy />
        ) : error ? (
          <p className="alert error">{error}</p>
        ) : (
          <>
            <div className="row kb-review-name">
              <div className="row wrap grow ell">
                <b className="ell" title={p.path}>
                  {p.path}
                </b>
                <small className="ell" title={p.author + ' · ' + pretty(p.createdAt) + ' · ' + p.base}>
                  {p.author} · {pretty(p.createdAt)} · 基于 {short(p.base)}
                </small>
              </div>
              <span className={'pill kb-proposal-status ' + p.status}>{labels[p.status]}</span>
            </div>
            {p.note && <p className="kb-note">{p.note}</p>}
            {p.status === 'published' && p.question && <PublishedLink proposal={p} source={source} />}
            {(p.previous || p.next) && (
              <div className="row wrap">
                {p.previous && (
                  <button type="button" className="link" onClick={() => open('review', { id: p.previous })}>
                    查看上一版
                  </button>
                )}
                {p.next && (
                  <>
                    <small>此版本仅供查阅，无法再推送。</small>
                    <button type="button" className="link" onClick={() => open('review', { id: p.next })}>
                      查看修订版
                    </button>
                  </>
                )}
              </div>
            )}
            {p.previous && (
              <details className="kb-compare">
                <summary>与上一版草稿对比 · 仅本机可见</summary>
                <Patch diff={p.revisionDiff} />
              </details>
            )}
            {p.question && (
              <div className="stack">
                <b>原讨论 · 仅本机可见</b>
                {source.data && (
                  <div className="decisionOrigin">
                    <p>{source.data.body}</p>
                  </div>
                )}
                <SourceAnswers source={source} readOnly={p.status !== 'pending'} />
                <small>
                  {p.status === 'pending'
                    ? '以下差异才会推送。原讨论和未引用的回复只供核对。'
                    : '这里显示当前讨论，下面的差异保留此版提议的内容。'}
                </small>
              </div>
            )}
            <DiffView data={p} preview />
            {['pending', 'pushed'].includes(p.status) && (
              <div className="kb-target">
                <div className="row">
                  <GitBranch size={14} />
                  <small>提议分支</small>
                  <code className="ell" title={p.branch}>
                    {p.branch}
                  </code>
                  <CopyButton text={p.branch} title="复制提议分支" />
                </div>
                <details open={sure}>
                  <summary title={knowledge.remote}>
                    上游 · {repoName(knowledge.remote)} / {knowledge.branch}
                  </summary>
                  <code>{knowledge.remote}</code>
                </details>
              </div>
            )}
            {p.status === 'stale' && <p className="alert">发布分支已更新。请先对比版本，再重新应用提议。</p>}
            {p.status === 'pending' && (
              <div className="kb-fork">
                <label className="check">
                  <input
                    type="checkbox"
                    disabled={busy || sure}
                    checked={fork !== null}
                    onChange={(e) => setFork(e.target.checked ? '' : null)}
                  />
                  推送到个人 Fork
                </label>
                {fork !== null && (
                  <Field
                    label="Fork 仓库地址"
                    hint="先将上游分支同步到 Fork。此地址仅用于本次提议，不会更改项目资料来源。"
                  >
                    <input
                      disabled={busy || sure}
                      value={fork}
                      autoComplete="off"
                      placeholder="https://git.example.com/me/project.git"
                      onChange={(e) => setFork(e.target.value)}
                    />
                  </Field>
                )}
              </div>
            )}
            {p.status === 'pushed' && (
              <p className="hint" style={{ overflowWrap: 'anywhere' }}>
                已推送到 {p.fork || knowledge.remote}。请在 Git 平台从提议分支向上游 {knowledge.branch} 发起
                PR / MR，合并后同步项目仓库。
              </p>
            )}
            {p.status === 'pending' && sure && (
              <p className="alert" role="alert" ref={confirm}>
                推送到{' '}
                <b style={{ overflowWrap: 'anywhere' }}>{fork === null ? knowledge.remote : fork.trim()}</b>{' '}
                的提议分支。目标仓库的读者可以查看改动。请核对地址和可见范围，确认共享？
              </p>
            )}
          </>
        )}
      </div>
      {p && ['pending', 'stale'].includes(p.status) && (
        <div className="footer kb-action-bar">
          <button disabled={busy} type="button" className="btn" onClick={() => decide(false)}>
            驳回
          </button>
          {p.status === 'pending' &&
            !sure &&
            (p.question ? (
              <button
                type="button"
                className="btn"
                disabled={busy || !source.data}
                onClick={() => open('reviseQuestion', { id: p.id, proposal: p, stamp: source.data.stamp })}
              >
                修订结论
              </button>
            ) : (
              <small>只推送提议分支，正式分支保持不变</small>
            ))}
          <div className="grow" />
          {p.status === 'stale' && (
            <button
              type="button"
              className="btn primary"
              disabled={busy}
              onClick={() => open('knowledgeReapply', { id: p.id, sourceId: knowledge.sourceId })}
            >
              <GitMerge size={15} />
              重新应用提议
            </button>
          )}
          {p.status === 'pending' && (
            <>
              {sure && (
                <button type="button" disabled={busy} className="link" onClick={() => set(false)}>
                  取消推送
                </button>
              )}
              <button
                disabled={busy || source.blocked || (fork !== null && !fork.trim())}
                type="button"
                className="btn primary"
                onClick={() => decide(true)}
              >
                {sure ? '确认推送' : '通过并推送提议'}
              </button>
            </>
          )}
        </div>
      )}
    </Modal>
  )
}
