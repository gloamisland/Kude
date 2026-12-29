import { hostLabel } from './hostConfigs.mjs'
import React, { useState, useEffect } from 'react'
import {
  ArrowUpRight,
  BookOpen,
  Users,
  ArrowRightLeft,
  Bell,
  BellRing,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  GitBranch,
  GitPullRequest,
  Link2,
  LockKeyhole,
  Maximize2,
  Plus,
  X,
} from 'lucide-react'
import {
  Avatar,
  Busy,
  FileIcon,
  stepButtons,
  IconButton,
  useApp,
  useQuery,
  nameOf,
  noticeLabel,
  rosterPresence,
  status,
  pretty,
  short,
} from './kit'
import { Markdown } from './Library'
import { SplitHandle } from './SplitHandle'
import { participants } from './FirstRun'

function Folder({ title, children, action, count }) {
  const [open, set] = useState(true)
  return (
    <section className="inspectorGroup">
      <div className="inspectorTitle">
        <button aria-expanded={open} onClick={() => set(!open)}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {title}
          {count != null && <small>{count}</small>}
        </button>
        {action}
      </div>
      {open && children}
    </section>
  )
}

function SessionActivity({ sessions }) {
  const { open, actor, knowledge, relay, go, space, allPlugins } = useApp()
  const [expanded, show] = useState(false)
  if (!sessions.length || relay.status === 'unauthorized') return null
  return (
    <Folder title="查阅与联系">
      <button
        type="button"
        className="inspectorLink"
        onClick={() => go('activity', undefined, { spaceId: space.id })}
      >
        查看本空间动态 <ArrowUpRight size={13} />
      </button>
      <p className="hint">选择本机会话，查看它查阅的资料和发出的消息。</p>
      {sessions.slice(0, expanded ? sessions.length : 3).map((a) => (
        <button
          type="button"
          key={a.id}
          className="inspectorLink sessionActivity"
          onClick={() => open('agent', { id: a.id, activity: true })}
          aria-label={'查看' + (actor[a.id]?.displayName || a.name) + '的查阅与联系'}
        >
          <Avatar a={a} size={18} dot={false} />
          <span className="ell grow">{actor[a.id]?.displayName || a.name}</span>
          <small className="ell">{hostLabel(a, allPlugins)}</small>
          <ChevronRight size={13} />
        </button>
      ))}
      {sessions.length > 3 && (
        <button className="inspectorLink" aria-expanded={expanded} onClick={() => show(!expanded)}>
          {expanded ? '收起会话' : '查看全部 ' + sessions.length + ' 个会话'}
        </button>
      )}
      <details className="contextHelp">
        <summary>会话如何找到资料？</summary>
        <p>
          会话通过项目简报了解职责和空间，用 <code>find_context</code> 搜索相关讨论和资料，再用{' '}
          <code>read_file</code> 核对正文。
        </p>
        <p>
          {knowledge.configured
            ? '关联文件方便会话找到重点。可检索的范围还包括本机已同步的其他项目文件。'
            : '本机还没有连接项目 Git。会话可以查找有权查看的讨论，接入仓库后才能读取项目文件。'}
        </p>
      </details>
    </Folder>
  )
}

function FilePreview({ path, back }) {
  const { knowledge, open } = useApp()
  const { loading, data, error } = useQuery('gitRead', { path, expectedSnapshot: knowledge.snapshotId }, [
    knowledge.sourceId,
    knowledge.head,
  ])
  const [plain, set] = useState(false)
  const md = /\.(md|mdown|markdown)$/i.test(path)
  return (
    <div className="inspectFile">
      <div className="filePreviewHead row gap6">
        <IconButton title="返回关联文件" onClick={back}>
          <ChevronLeft size={16} />
        </IconButton>
        <b className="ell grow" title={path}>
          {nameOf(path)}
        </b>
        {md && <button onClick={() => set(!plain)}>{plain ? '预览' : '源码'}</button>}
        <IconButton title="展开文件" onClick={() => open('file', { path })}>
          <Maximize2 size={14} />
        </IconButton>
      </div>
      <div className="inspectScroll">
        {loading ? (
          <Busy />
        ) : error ? (
          <p className="alert error">{error}</p>
        ) : !plain && md ? (
          <Markdown content={data.content} />
        ) : (
          <pre>{data.content}</pre>
        )}
      </div>
    </div>
  )
}

// Git's file headers appear before the first hunk. Later +++ or --- can be
// actual content, including Markdown separators or a YAML front matter block.
export function proposalChanges(diff = '') {
  const lines = diff.split('\n')
  const start = lines.findIndex((line) => line.startsWith('@@'))
  return start === -1 ? [] : lines.slice(start + 1).filter((line) => /^[+-]/.test(line))
}

function Proposal({ item }) {
  const { open } = useApp()
  const { data, loading, error } = useQuery('review', { id: item.id }, [item.status, item.revision])
  const { changes, plus } = React.useMemo(() => {
    const changes = proposalChanges(data?.diff)
    return { changes, plus: changes.filter((s) => s.startsWith('+')).length }
  }, [data])
  const review = () => open('review', { id: item.id })
  return (
    <div className="inspectorChange">
      <button className="changePath" onClick={review} title={item.path}>
        <GitPullRequest size={14} />
        <strong className="ell grow">{nameOf(item.path)}</strong>
        {!!changes.length && (
          <span className="changeCount">
            <ins>+{plus}</ins>
            <del>−{changes.length - plus}</del>
          </span>
        )}
      </button>
      {item.note && <p className="changeNote">{item.note}</p>}
      {loading ? (
        <Busy />
      ) : error ? (
        <p className="hint">{error}</p>
      ) : (
        changes.length > 0 && (
          <button className="miniPatch" onClick={review} title="打开完整差异">
            {changes.slice(0, 6).map((l, i) => (
              <span key={i} className={l[0] === '+' ? 'plus' : 'minus'}>
                <i>{l[0]}</i>
                <span>
                  {l.slice(1, 141)}
                  {l.length > 141 ? '…' : ''}
                </span>
              </span>
            ))}
            {changes.length > 6 && <span>另有 {changes.length - 6} 行</span>}
          </button>
        )
      )}
      <div className="changeReview row">
        <small className="ell grow" title={pretty(item.createdAt)}>
          {item.author}
        </small>
        <button onClick={review}>
          审核变更 <ArrowUpRight size={13} />
        </button>
      </div>
    </div>
  )
}

export function Inspector({ bots, close, drawer, view, setView, askAgent }) {
  const { agents, actor, space, open, go, knowledge, relay, drafts, appearance, allPlugins } = useApp()
  const own = participants(agents, space.id)
  const outside = agents.some(
    (a) => a.local && a.host !== 'Human' && !a.sample && !a.spaceIds.includes(space.id),
  )
  const refs = space.refs || []
  const check = useQuery(
    knowledge.configured && refs.length && relay.status !== 'unauthorized' ? 'gitReferences' : null,
    { spaceId: space.id },
    [knowledge.sourceId, knowledge.head, knowledge.snapshotId, refs],
  )
  const broken = new Set(
    check.data?.refs.filter((r) => !['present', 'unchecked'].includes(r.state)).map((r) => r.path),
  )
  const connectFiles = (focus) => open('configure', { spaceId: space.id, focus, returnToRefs: true })
  const proposals = drafts.filter((p) => refs.includes(p.path))
  const [limit, expand] = useState(2)
  const people = view === 'people'
  const file = view?.path
  const back = () => setView('files')
  useEffect(() => {
    if (file && !refs.includes(file)) back()
  }, [file, refs])
  return (
    <aside
      id="room-info"
      className="info"
      aria-label="空间详情"
      ref={drawer}
      style={{ '--saved': (appearance.infoWidth || 320) + 'px' }}
    >
      <SplitHandle name="infoWidth" reverse label="调整资料宽度" min={260} max={560} fallback={320} />
      <div className="infoHead">
        <div className="tabs" role="group" aria-label="空间详情分类" onKeyDown={stepButtons}>
          <button onClick={back} className={!people ? 'current' : ''} aria-pressed={!people}>
            <BookOpen size={14} aria-hidden />
            空间资料
          </button>
          <button onClick={() => setView('people')} className={people ? 'current' : ''} aria-pressed={people}>
            <Users size={14} aria-hidden />
            参与会话 <small>{bots.length}</small>
          </button>
        </div>
        <IconButton title="收起空间详情" onClick={close}>
          <X size={15} />
        </IconButton>
      </div>
      {people ? (
        <div className="inspectScroll peopleList">
          <div className="row">
            <small className="grow">{rosterPresence(bots)}</small>
            <button className="btn sm" onClick={() => open('addAgent', { spaceId: space.id })}>
              <Plus size={13} />
              接入 Agent
            </button>
          </div>
          {bots.map((a) => (
            <div key={a.id} className="rosterEntry">
              <button className="roster" onClick={() => open('agent', { id: a.id })} title={a.role}>
                <Avatar a={a} size={20} dot={false} />
                <span className="stack ell grow">
                  <b className="ell">{actor[a.id]?.displayName || a.name}</b>
                  <small className="ell">
                    {[a.owner, hostLabel(a, allPlugins)].filter(Boolean).join(' · ')}
                  </small>
                  {a.role && <small className="ell">{a.role}</small>}
                </span>
                <small className={!a.sample && a.online && !a.paused ? 'live' : ''}>{status(a)}</small>
              </button>
              {a.local && a.live && a.online && !a.paused && (
                <IconButton
                  title={['收信方式', a.name, noticeLabel(a.live)].filter(Boolean).join(' · ')}
                  onClick={() => open('agent', { notice: true, id: a.id, spaceId: space.id })}
                >
                  {noticeLabel(a.live) ? <BellRing size={15} color="var(--amber)" /> : <Bell size={15} />}
                </IconButton>
              )}
              {!a.sample && (
                <IconButton
                  title={'向 ' + (actor[a.id]?.displayName || a.name) + ' 定向提问'}
                  onClick={() => askAgent(a.id)}
                >
                  <LockKeyhole size={15} />
                </IconButton>
              )}
            </div>
          ))}
          {outside && (
            <button className="inspectorLink" onClick={() => open('linkAgent', { spaceId: space.id })}>
              从项目添加 <Plus size={13} />
            </button>
          )}
          {own.length > 0 && relay.status !== 'unauthorized' && (
            <button className="inspectorLink" onClick={() => open('handoffGuide', { spaceId: space.id })}>
              生成交接指引 <ClipboardList size={13} />
            </button>
          )}
          {own.filter((a) => !a.automatic && !a.autoLinked).length >= 2 && (
            <button className="inspectorLink" onClick={() => open('pairCheck', { spaceId: space.id })}>
              验证会话互通 <ArrowRightLeft size={13} />
            </button>
          )}
          <button className="inspectorLink" onClick={() => go('agents')}>
            管理项目会话 <ArrowUpRight size={13} />
          </button>
        </div>
      ) : file ? (
        <FilePreview key={file} path={file} back={back} />
      ) : (
        <div className="inspectScroll">
          {(space.description || space.memberIds?.length > 0) && (
            <Folder title={space.description ? '协作目标' : '参与范围'}>
              {space.description && <p className="spaceNote">{space.description}</p>}
              {!!space.memberIds?.length && (
                <p className="spaceNote">
                  <LockKeyhole size={12} /> 仅限{' '}
                  {space.memberIds
                    .map((id) => {
                      const user = relay.members?.find((m) => m.id === id)
                      if (!user) return '项目成员'
                      if (id === relay.memberId) return user.owner + '（我）'
                      return relay.members.some((m) => m.id !== id && m.owner === user.owner)
                        ? user.owner + '（' + id.slice(-8) + '）'
                        : user.owner
                    })
                    .join('、')}{' '}
                  参与
                </p>
              )}
            </Folder>
          )}
          <Folder
            title="关联文件"
            count={refs.length}
            action={
              <IconButton title="管理关联资料" onClick={() => open('refs')}>
                <Link2 size={15} />
              </IconButton>
            }
          >
            {space.localRefs && <p className="hint">仅本机可见</p>}
            {check.error && <p className="hint">{check.error}</p>}
            {broken.size > 0 && (
              <button
                className="inspectorLink"
                style={{ color: 'var(--amber)' }}
                onClick={() => open('refs', { focus: [...broken][0] })}
              >
                {broken.size} 份资料需检查 <ArrowUpRight size={13} />
              </button>
            )}
            {refs.map((path) => (
              <button
                key={path}
                className="refLink"
                title={path}
                onClick={() =>
                  broken.has(path)
                    ? open('refs', { focus: path })
                    : knowledge.configured
                      ? setView({ path })
                      : connectFiles(path)
                }
              >
                <FileIcon path={path} />
                <span className="ell">{nameOf(path)}</span>
                {broken.has(path) ? (
                  <small style={{ color: 'var(--amber)' }}>需检查</small>
                ) : (
                  path.includes('/') && <small className="ell">{path.slice(0, path.lastIndexOf('/'))}</small>
                )}
              </button>
            ))}
            {!refs.length && (
              <button
                className="inspectorLink"
                onClick={() => (knowledge.configured ? open('refs', { spaceId: space.id }) : connectFiles())}
              >
                <Plus size={13} />
                {knowledge.configured ? '关联文件' : '连接项目 Git（可选）'}
              </button>
            )}
          </Folder>
          <SessionActivity sessions={own} />
          {proposals.length > 0 && (
            <Folder title="待审核" count={proposals.length}>
              {proposals.slice(0, limit).map((p) => (
                <Proposal key={p.id} item={p} />
              ))}
              {proposals.length > limit && (
                <button className="inspectorLink" onClick={() => expand(limit + 3)}>
                  更多提议 ({proposals.length - limit})
                </button>
              )}
            </Folder>
          )}
        </div>
      )}
      <button
        className="repoSummary"
        title={knowledge.configured ? '上次同步 ' + pretty(knowledge.lastSync) : '浏览项目知识'}
        onClick={() => go('library')}
      >
        <GitBranch size={13} />
        <span className="ell">{knowledge.configured ? knowledge.branch : '项目知识'}</span>
        {knowledge.head && <span className="commitHash">{short(knowledge.head)}</span>}
        <span className="grow" />
        <ArrowUpRight size={13} />
      </button>
    </aside>
  )
}
