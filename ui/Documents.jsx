import { ParticipantAvatar, ActorName } from './Participant'
import { reuseRequest } from '../src-tauri/notch/status.js'
import { SourceAnswers, useSourceCheck } from './DecisionNote'
import { useStars, StarButton } from './Stars'
import {
  collectText,
  compareLines,
  mergeRevisions,
  documentSections,
  insertNote,
  documentLink,
  readableExcerpt,
  discussionSources,
} from './documentChanges.mjs'
import React, { useState, useEffect, useRef } from 'react'
import {
  FileText,
  MoreHorizontal,
  Star,
  FilePenLine,
  PanelLeftClose,
  PanelLeftOpen,
  ListTree,
  FilePlus2,
  History,
  Search,
  ArrowLeft,
  ArrowDown,
  ArrowUp,
  X,
  RefreshCw,
  FolderOpen,
  Plus,
  UserPlus,
  Info,
  Folder,
  ChevronsUpDown,
  ArrowUpRight,
  Columns2,
  LockKeyhole,
  Users,
  Monitor,
  BookOpen,
  Upload,
  Download,
  ChevronRight,
  Check,
  MessagesSquare,
} from 'lucide-react'
import {
  HostGlyph,
  human,
  useApp,
  useQuery,
  useOutside,
  PageHeader,
  Modal,
  IconButton,
  CopyButton,
  CommandHelp,
  Empty,
  Busy,
  DraftModal,
  Footer,
  pretty,
  usePageSearch,
  stepButtons,
} from './kit'
import { Hit, Markdown } from './Library'
import { MessageAccessNotice, recipientSnapshot, replyDraftKey } from './QuestionState'
import { draftCountChanged } from './MessageDrafts'
import { useAudience, postAudience } from './Audience'
import './documents.css'

export function MaterialHelp() {
  const { project, open, offers, relay, modal } = useApp()
  const ref = modal.reference
  const [mode, change] = useState(ref ? 'find' : 'collect')
  const cmd = { collect: 'dig', find: 'find', revise: 'update' }[mode]
  const tasks = ref
    ? { find: '复用此版本', ...(!ref.readOnly ? { revise: '修订最新版' } : {}) }
    : { collect: '整理成果', find: '查找资料', revise: '更新资料' }
  const examples = {
    collect:
      '请从这次工作中提炼值得复用的结论、依据和注意事项，整理成「' +
      project.name +
      '」的资料草稿，交给我确认。没有可复用的内容就跳过。',
    find:
      '先查「' + project.name + '」里和当前任务有关的团队资料，告诉我哪些结论可以直接用，并注明来源和版本。',
    revise:
      '对照「' +
      project.name +
      '」的现有资料，整理本次工作中需要更新的部分。保留原文其余内容，准备修订草稿给我确认。',
  }
  const prompt = ref
    ? mode === 'find'
      ? reuseRequest(project.name, ref)
      : '请先从 Kude 读取这份资料的最新版本，结合本次工作的结论准备修订草稿，保留其他内容，由我确认。\n' +
        '项目「' +
        project.name +
        '」 · ' +
        ref.path
    : examples[mode]
  return (
    <Modal title={ref ? '在会话中使用' : '从会话整理资料'} icon={FilePenLine}>
      <div className="modalBody materialHelp">
        <p>
          {ref
            ? '复制下面的内容，发给装有 Kude 插件的会话。'
            : '装好 Kude 插件后，在任意会话中直接说就行，无需先加入空间。'}
        </p>
        <div className="homeFilter" role="group" onKeyDown={stepButtons}>
          {Object.entries(tasks).map(([id, label]) => (
            <button type="button" key={id} aria-pressed={mode === id} onClick={() => change(id)}>
              {label}
            </button>
          ))}
        </div>
        <blockquote>{prompt}</blockquote>
        <CommandHelp cmd={cmd} prompt={prompt} />
        <p className="hint">
          {mode === 'find'
            ? '允许查阅后，所选 Agent 的会话可从任何目录查询这个项目。'
            : relay.status === 'local'
              ? '草稿先留在本机，由你确认存入资料库。'
              : '草稿只在本机可见。你检查内容和目标项目后，再决定是否共享。'}
        </p>
      </div>
      <div className="footer">
        <button className="link" type="button" onClick={() => open('readers')}>
          查阅权限
        </button>
        <span className="grow" />
        {!ref && !!offers.length && (
          <button className="btn" onClick={() => open('offers')}>
            查看待确认内容
          </button>
        )}
        <CopyButton key={mode} labelled title="复制这段话" text={prompt} />
      </div>
    </Modal>
  )
}
export function HubBar() {
  const { page, go, attention, relay, open, busy, rotationDemo, demoSetupPending } = useApp()
  const blocked = relay.status === 'unauthorized'
  return (
    <header
      className={
        'workspaceHeader ' +
        (page === 'overview' ? (rotationDemo ? 'demoOverviewHeader' : 'overviewHeader') : '')
      }
    >
      <nav className="hubBar" aria-label="工作台" onKeyDown={stepButtons}>
        {[
          ['overview', '总览', '项目总览'],
          ['inbox', '待办', '待办与跟进'],
          ['activity', '动态', '协作动态'],
        ].map(([id, label, title]) => (
          <button
            key={id}
            aria-current={page === id ? 'page' : undefined}
            aria-label={title}
            title={title}
            onClick={() => go(id)}
          >
            {label}
            {id === 'inbox' && !!attention && <b>{attention}</b>}
          </button>
        ))}
      </nav>
      {page === 'overview' && (
        <div className="workspaceActions">
          {' '}
          {rotationDemo ? (
            <>
              <span className="demoOverviewHint">
                <Info size={14} />
                {demoSetupPending
                  ? '你仍可以做决策。示例成员不会回复。'
                  : '你可以在这里做决策、审核文档。示例成员不会回复。'}
              </span>
              <button className="btn sm" onClick={() => open('createProject')}>
                <Plus size={14} />
                创建我的项目
              </button>
            </>
          ) : (
            !blocked && (
              <>
                <button
                  className="btn sm"
                  aria-label="新建空间"
                  title="新建空间"
                  onClick={() => open('createSpace')}
                >
                  <Plus size={14} />
                  <span>新建空间</span>
                </button>
                <button
                  type="button"
                  className="btn primary sm"
                  aria-label="邀请成员"
                  title={
                    relay.status === 'local'
                      ? '先连接团队服务，获取邀请码'
                      : relay.admin
                        ? '生成或复制项目邀请码'
                        : '查看管理员邀请方式'
                  }
                  disabled={busy}
                  onClick={() => open(relay.status === 'local' ? 'host' : 'invite')}
                >
                  <UserPlus size={14} />
                  <span>邀请成员</span>
                </button>
              </>
            )
          )}
        </div>
      )}
    </header>
  )
}
export function useLibrary(query = '', personal = false) {
  const [tick, refresh] = useState(0)
  const { project, relay } = useApp()
  useEffect(() => {
    const update = () => {
      if (!document.hidden) refresh((t) => t + 1)
    }
    const timer = setInterval(update, 30000)
    document.addEventListener('visibilitychange', update)
    window.addEventListener('focus', update)
    window.addEventListener('kude-doc', update)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', update)
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('kude-doc', update)
    }
  }, [])
  const key = JSON.stringify([project.id, relay.status === 'local', personal, query])
  const result = useQuery(
    relay.status === 'unauthorized' ? null : 'library',
    { op: 'list', query, personal, excerpts: !!query.trim() },
    [key, tick],
  )
  const cache = useRef()
  if (result.data) cache.current = { key, items: result.data.items }
  return {
    ...result,
    items: cache.current?.key === key && !result.error ? cache.current.items : [],
    refresh: () => refresh((t) => t + 1),
  }
}
export const linkedPaths = (space) => (space?.localRefs ? space.teamRefs : space?.refs) || []

export function LibraryRecents({ space }) {
  const { open, relay, page, go } = useApp()
  const { items, error, loading, refresh } = useLibrary()
  const paths = linkedPaths(space)
  const pinned = paths.length > 0
  const index = new Map(items.map((d) => [d.path, d]))
  const rows = pinned ? paths.map((path) => index.get(path) || { path }) : items.slice(0, 3)
  const canEdit = relay.status === 'local' || space?.canEditRefs
  const [expanded, expand] = useState(false)
  if (page === 'overview' && !pinned && !items.length && !error) return null
  return (
    <section className="docRecent" aria-label="空间资料">
      <div className="row">
        {(pinned || rows.length > 0) && <b>{pinned ? '已关联的资料' : '最近更新'}</b>}
        <div className="grow" />
        {canEdit && (pinned || items.length > 0) && (
          <button className="link" onClick={() => open('spaceDocuments', { spaceId: space.id })}>
            {pinned ? '调整关联' : '关联资料'}
          </button>
        )}
      </div>
      {!error &&
        rows.slice(0, expanded ? rows.length : 4).map((f) => (
          <button
            className="recentEntry"
            key={f.path}
            title={f.path}
            onClick={() => open('readDocument', { path: f.path })}
          >
            <FileText size={15} />
            <span className="stack min0 grow">
              <bdi className="ell">{f.path.split('/').pop()}</bdi>
              <small className="ell">
                {[
                  f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '',
                  f.author,
                  f.updated ? pretty(f.updated) : loading ? '' : '未找到文档',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </small>
            </span>
            <ChevronRight size={13} />
          </button>
        ))}
      {error ? (
        <button onClick={refresh}>{error} · 重试</button>
      ) : !rows.length ? (
        loading ? (
          <small>正在加载…</small>
        ) : (
          <div className="roomLibraryEmpty">
            <BookOpen size={20} aria-hidden />
            <span>资料库还没有文档</span>
            <button className="btn sm" onClick={() => open('document', { local: relay.status === 'local' })}>
              新建文档
            </button>
          </div>
        )
      ) : (
        rows.length > 4 && (
          <button className="link" onClick={() => expand(!expanded)}>
            {expanded ? '收起' : '查看全部 ' + rows.length + ' 份'}
          </button>
        )
      )}
    </section>
  )
}

export function SpaceDocuments() {
  const { spaces, modal, run, relay, close, toast } = useApp()
  const space = spaces.find((s) => s.id === modal.spaceId)
  const [shared] = useState(relay.status !== 'local')
  const [original] = useState(() => linkedPaths(space))
  const [paths, select] = useState(original)
  const [q, search] = useState('')
  const { items, error, loading, refresh } = useLibrary()
  const index = new Map(items.map((f) => [f.path, f]))
  const rows = [...new Set([...original, ...index.keys()])].filter((path) =>
    path.toLowerCase().includes(q.trim().toLowerCase()),
  )
  const stale =
    shared !== (relay.status !== 'local') ||
    !space ||
    JSON.stringify(linkedPaths(space)) !== JSON.stringify(original)
  const changed = JSON.stringify(paths) !== JSON.stringify(original)
  const issue = stale
    ? '空间资料已变化，请关闭后重新选择。'
    : shared && (!space.canEditRefs || relay.status !== 'online')
      ? '需要空间创建人或项目管理员在线操作。'
      : shared && !space.supportsExpectedRefs
        ? '团队服务需要更新后才能安全修改关联。'
        : paths.length > 200
          ? '一个空间最多关联 200 份文档。'
          : ''
  const save = () => {
    if (!changed || issue || loading || error) return
    run('setRefs', { spaceId: space.id, refs: paths, expectedRefs: original, shared }, () => {
      close()
      toast(paths.length ? '已关联 ' + paths.length + ' 份资料' : '已移除关联，原文档保留在资料库')
    })
  }
  return (
    <DraftModal
      title="关联资料"
      icon={BookOpen}
      dirty={changed}
      onSubmit={save}
      discardHint="尚未保存的关联会丢失。"
    >
      <div className="modalBody docLinks">
        <p>加入「{space?.name}」的会话能在简报中看到这些文档，按需查阅最新版。关联不会改变文档的访问范围。</p>
        <input
          type="search"
          aria-label="筛选项目文档"
          placeholder="搜索标题或目录"
          value={q}
          onChange={(e) => search(e.target.value)}
        />
        <div>
          {error ? (
            <button type="button" onClick={refresh}>
              {error} · 重试
            </button>
          ) : loading && !items.length ? (
            <Busy />
          ) : !rows.length ? (
            <p>没有匹配的文档</p>
          ) : (
            rows.map((path) => (
              <label key={path}>
                <input
                  type="checkbox"
                  aria-label={path}
                  checked={paths.includes(path)}
                  onChange={(e) =>
                    select(e.target.checked ? [...paths, path] : paths.filter((p) => p !== path))
                  }
                />
                <span className="stack min0">
                  <bdi className="ell">{path.split('/').pop()}</bdi>
                  <small className="ell">
                    {path.includes('/') ? path.slice(0, path.lastIndexOf('/')) + ' · ' : ''}
                    {index.has(path)
                      ? index.get(path).author + ' · ' + pretty(index.get(path).updated)
                      : '未找到文档，可取消关联'}
                  </small>
                </span>
              </label>
            ))
          )}
        </div>
        {issue && <p role="alert">{issue}</p>}
      </div>
      <Footer label="保存关联" disabled={!changed || !!issue || loading || !!error}>
        <span>已选 {paths.length} 份</span>
      </Footer>
    </DraftModal>
  )
}

function ChangeSummary({ before, after, from, to }) {
  const changes = React.useMemo(() => compareLines(before, after), [before, after])
  const count = (kind) => changes.reduce((n, c) => n + (c.kind === kind ? c.text.split('\n').length : 0), 0)
  const added = count('added'),
    removed = count('removed')
  return (
    <section className="changeSummary" aria-label="版本对比">
      <header>
        <Columns2 size={15} />
        <b>{from}</b>
        <span>→</span>
        <b>{to}</b>
        <span className="grow" />
        {removed > 0 && <span className="removedCount">移除 {removed} 行</span>}
        {added > 0 && <span className="addedCount">新增 {added} 行</span>}
      </header>
      {!changes.length && <p>两个版本的正文相同</p>}
      {changes.map(({ kind, start, text }, i) => {
        const end = start + text.split('\n').length - 1
        return (
          <div className={kind} key={i}>
            <span>
              {kind === 'added' ? '新增' : '移除'} · 第 {end === start ? start : start + '–' + end} 行
            </span>
            <pre>{text.trim() ? text.replace(/^(?:\r?\n)+/, '') : '空行'}</pre>
          </div>
        )
      })}
    </section>
  )
}

export function DocPreview() {
  const { modal, relay, close, go, project, page } = useApp()
  const [manual, showManual] = useState(null)
  const [attempt, retry] = useState(0)
  const [view, switchView] = useState('quoted')
  const blocked = relay.status === 'unauthorized' || relay.replaced
  const current = useQuery(blocked ? null : 'library', { op: 'read', path: modal.path }, [
    project.id,
    relay.status,
    attempt,
  ])
  const latest = current.data
  const version = modal.version
  const when = modal.fromActivity ? '查阅时' : '引用时'
  const changed = !!(latest && version && version !== latest.version)
  const history = useQuery(
    changed && !blocked ? 'library' : null,
    { op: 'read', path: modal.path, version },
    [project.id, relay.status, attempt],
  )
  const quoted = changed && view !== 'latest'
  const { loading, error, data: doc } = quoted ? history : current
  const missing = quoted && (error || (doc && doc.version !== version))
  const prompt =
    !blocked && !loading && !missing && !error && doc && doc.version && view !== 'diff'
      ? reuseRequest(project.name, doc)
      : null
  return (
    <Modal title="文档预览" icon={FileText} wide blocksUpdate={false}>
      <div className="modalBody docPeek">
        {changed && !blocked && (
          <div className="docModes row">
            <div role="group" aria-label="查看文档版本" onKeyDown={stepButtons}>
              <button type="button" aria-pressed={view === 'quoted'} onClick={() => switchView('quoted')}>
                {when} v{version}
              </button>
              <button type="button" aria-pressed={view === 'latest'} onClick={() => switchView('latest')}>
                最新 v{latest.version}
              </button>
              {history.data?.version === version && latest.content !== history.data.content && (
                <button type="button" aria-pressed={view === 'diff'} onClick={() => switchView('diff')}>
                  看改动
                </button>
              )}
            </div>
          </div>
        )}
        {blocked ? (
          <MessageAccessNotice />
        ) : loading ? (
          <Busy />
        ) : missing ? (
          <Empty title={'无法读取' + when + '的 v' + version} hint={error || '版本不匹配'} icon={FileText}>
            <button className="btn sm" type="button" onClick={() => retry((v) => v + 1)}>
              重试
            </button>
            <button type="button" className="btn sm" onClick={() => switchView('latest')}>
              查看最新版本
            </button>
          </Empty>
        ) : error ? (
          <Empty title="无法打开这份资料" icon={FileText} hint={error}>
            <button className="btn sm" type="button" onClick={() => retry((v) => v + 1)}>
              重试
            </button>
          </Empty>
        ) : (
          doc && (
            <>
              <small>
                {doc.path.includes('/') ? doc.path.slice(0, doc.path.lastIndexOf('/')) : '资料库'}
              </small>
              <h2>{doc.path.split('/').pop()}</h2>
              {changed && view === 'diff' ? (
                <ChangeSummary
                  before={doc.content}
                  after={latest.content}
                  from={when + ' v' + version}
                  to={'最新 v' + latest.version}
                />
              ) : (
                <>
                  <div className="docMeta">
                    {quoted ? when : '最新版本'} v{doc.version} · {doc.author} · {pretty(doc.updated)}
                  </div>
                  <DocumentContent doc={doc} />
                </>
              )}
            </>
          )
        )}
      </div>
      {prompt && manual === prompt && (
        <label className="field docManualCopy">
          请按 Ctrl + C 复制，再粘贴到 Agent 会话
          <textarea value={prompt} readOnly autoFocus onFocus={(e) => e.target.select()} />
        </label>
      )}
      <div className="footer">
        <button
          type="button"
          className="btn"
          disabled={blocked || !latest}
          onClick={() => {
            close()
            go('library', undefined, { path: modal.path })
          }}
        >
          {changed ? '在资料库查看最新版' : '在资料库打开'} <ArrowUpRight size={14} />
        </button>
        <div className="grow" />
        {prompt && (
          <CopyButton
            key={prompt}
            labelled
            title="复制查阅指令"
            text={prompt}
            onFail={() => showManual(prompt)}
          />
        )}
        <button type="button" className="btn" onClick={close}>
          {page === 'room' ? '返回讨论' : '关闭预览'}
        </button>
      </div>
    </Modal>
  )
}

function LibraryTree({ items, selected, choose, flat, add, query }) {
  const [closed, setClosed] = useState(new Set())
  const root = { dirs: new Map(), files: [] }
  for (const doc of items) {
    let node = root
    if (!flat)
      for (const name of doc.path.split('/').slice(0, -1)) {
        if (!node.dirs.has(name)) node.dirs.set(name, { dirs: new Map(), files: [] })
        node = node.dirs.get(name)
      }
    node.files.push(doc)
  }
  function render(node, prefix = '', depth = 0) {
    const style = { '--indent': Math.min(4, depth) * 13 + 'px' }
    return (
      <>
        {[...node.dirs]
          .sort(([a], [b]) => a.localeCompare(b, 'zh'))
          .map(([dir, child]) => {
            const path = prefix + dir + '/',
              folded = closed.has(path)
            return (
              <React.Fragment key={path}>
                <div className="directoryRow" style={style}>
                  <button
                    type="button"
                    title={path}
                    aria-expanded={!folded}
                    onClick={() =>
                      setClosed((old) => {
                        const next = new Set(old)
                        if (next.has(path)) next.delete(path)
                        else next.add(path)
                        return next
                      })
                    }
                  >
                    <ChevronRight size={13} />
                    {folded ? <Folder size={16} /> : <FolderOpen size={16} />}
                    <bdi className="ell">{dir}</bdi>
                  </button>
                  {add && (
                    <IconButton title={'在「' + path.slice(0, -1) + '」中新建文档'} onClick={() => add(path)}>
                      <Plus size={15} />
                    </IconButton>
                  )}
                </div>
                {!folded && render(child, path, depth + 1)}
              </React.Fragment>
            )
          })}
        {node.files.map((f) => (
          <button
            type="button"
            className="docLeaf"
            key={f.path}
            style={style}
            title={f.path}
            aria-current={selected === f}
            onClick={() => choose(f.path)}
          >
            <FileText size={16} />
            <span className="stack min0">
              <b className="ell">
                <Hit text={f.path.split('/').pop()} query={query} />
              </b>
              {query && f.excerpt && (
                <small className="docExcerpt">
                  <Hit text={readableExcerpt(f.excerpt, query)} query={query} />
                </small>
              )}
              {flat && (
                <small className="ell">
                  {f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) + ' · ' : ''}
                  {f.author} · {pretty(f.updated)}
                </small>
              )}
            </span>
          </button>
        ))}
      </>
    )
  }
  return render(root)
}

// Use the same draft and audience snapshot as the room composer. History
// navigation can reopen a draft, but never repeats the insertion or sends it.
export function DiscussDocument() {
  const { modal, spaces, session, agents, me, project, relay, busy, offline, go } = useApp()
  const { path, version } = modal
  const [query, search] = useState('')
  const token = documentLink({ path, version })
  const blocked =
    !token ||
    offline ||
    relay.status === 'unauthorized' ||
    relay.replaced ||
    modal.project !== project.id ||
    modal.local !== (relay.status === 'local')
  const rooms = spaces
    .filter((s) => s.name.toLowerCase().includes(query.trim().toLowerCase()))
    .map((space) => ({ space, linked: linkedPaths(space).includes(path) }))
    .sort((a, b) => Number(b.linked) - Number(a.linked))
  function withCitation(text) {
    return text.includes(token) ? text : text + (text && !/\s$/u.test(text) ? '\n' : '') + token + ' '
  }
  function edit(space) {
    if (blocked || busy) return
    const draftId = replyDraftKey(space.id, '*')
    const text = session.drafts.get(draftId) || ''
    const next = withCitation(text)
    if (!session.sendAttempts.has(draftId) && next !== text && next.length <= 8000) {
      if (!session.audiences.has(draftId))
        session.audiences.set(draftId, postAudience(agents, me, space.id).join(','))
      session.drafts.delete(draftId)
      session.drafts.set(draftId, next)
      draftCountChanged(session)
    }
    go('room', space.id, { draftId })
  }
  return (
    <Modal title="引用到讨论" icon={MessagesSquare}>
      <div className="modalBody discussDoc">
        <div className="row">
          <FileText size={16} />
          <bdi className="ell" title={path}>
            {path}
          </bdi>
          <small>v{version}</small>
        </div>
        <p className="hint">选一个空间，把此版本的引用放入草稿。由你编辑后发送。</p>
        {blocked ? (
          <p role="alert">项目连接已变化，请重新打开文档。</p>
        ) : (
          <>
            {spaces.length > 5 && (
              <input
                type="search"
                aria-label="搜索协作空间"
                placeholder="搜索协作空间"
                value={query}
                onChange={(e) => search(e.target.value)}
              />
            )}
            {rooms.map(({ space, linked }) => {
              const key = replyDraftKey(space.id, '*')
              const alone = !postAudience(agents, me, space.id).length
              const pending = session.sendAttempts.has(key)
              const draft = session.drafts.get(key) || ''
              const full = withCitation(draft).length > 8000
              return (
                <button type="button" key={space.id} disabled={busy} onClick={() => edit(space)}>
                  {space.memberIds?.length ? <LockKeyhole size={16} /> : <MessagesSquare size={16} />}
                  <span className="ell grow">{space.name}</span>
                  <small>
                    {pending
                      ? '先核对上次发送'
                      : full
                        ? '请先缩短草稿'
                        : [
                            linked && '已关联',
                            alone ? '仅自己可见' : space.memberIds?.length ? '仅限本空间' : '',
                            draft.includes(token) ? '已引用' : session.drafts.has(key) && '有草稿',
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                  </small>
                  <ChevronRight size={14} />
                </button>
              )
            })}
            {!rooms.length && <p className="hint">{query ? '没有匹配的空间' : '请先建立协作空间'}</p>}
          </>
        )}
      </div>
    </Modal>
  )
}

function FileActions({ doc, onDownload, pinned, cache, reference }) {
  const { open } = useApp()
  const root = useRef(null)
  const [expanded, show] = useState(false)
  const toggle = useRef(null)
  const cached = pinned?.version === doc.version
  const offline = !pinned ? '离线保存' : cached ? '移除离线副本' : '更新离线副本'
  const download = doc.asset ? '下载文件说明' : /\.csv$/i.test(doc.path) ? '下载 CSV' : '下载 Markdown'
  useOutside(root, () => show(false), expanded)
  const choose = (action) => {
    show(false)
    toggle.current?.focus()
    action()
  }
  return (
    <div
      className="docMore"
      ref={root}
      onBlur={(e) => {
        if (!root.current?.contains(e.relatedTarget)) show(false)
      }}
    >
      <button
        type="button"
        className="iconBtn"
        ref={toggle}
        title="文件操作"
        aria-label="文件操作"
        aria-expanded={expanded}
        onClick={() => show(!expanded)}
      >
        <MoreHorizontal size={16} />
      </button>
      {expanded && (
        <div className="docMenu" role="group" aria-label="文件操作">
          {reference && (
            <button type="button" onClick={() => choose(() => open('materialHelp', { reference }))}>
              <ArrowUpRight size={14} />
              在会话中使用
            </button>
          )}
          {cache && (
            <button
              type="button"
              title={offline}
              onClick={() => choose(() => cache(cached ? 'remove' : 'save', doc))}
            >
              <Monitor size={14} />
              {offline}
            </button>
          )}
          <button type="button" title={download} onClick={() => choose(onDownload)}>
            <Download size={14} />
            {download}
          </button>
        </div>
      )}
    </div>
  )
}
function DocumentFind({ sheet, value, change, close, doc, input, restore, position }) {
  const [count, total] = useState(0)
  const [index, select] = useState(() => (restore.current ? position.current : 0))
  const [more, limited] = useState(false)
  const marks = useRef([])
  const term = value.trim()
  const step = (dir) => {
    if (!count) return
    select((prev) => (prev + dir + count) % count)
  }
  React.useLayoutEffect(() => {
    // The sibling's ref may not be attached until after this layout effect.
    const page = sheet.current || input.current?.closest('.docBody')?.querySelector('.docSheet')
    marks.current = term && doc ? Array.from(page?.querySelectorAll('mark') || []) : []
    total(marks.current.length)
    limited(!!page?.querySelector('[data-more-hits]'))
    select(restore.current ? position.current : 0)
  }, [term, doc])
  React.useLayoutEffect(() => {
    const current = marks.current[index]
    position.current = index
    if (!current) return
    current.setAttribute('aria-current', 'true')
    if (!restore.current && current.getClientRects().length)
      current.scrollIntoView({ block: 'center', inline: 'nearest' })
    return () => current.removeAttribute('aria-current')
  }, [term, doc, index])
  useEffect(() => {
    const move = (e) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented || document.querySelector('dialog[open]'))
        return
      if (e.key === 'F3' && count && input.current?.getClientRects().length) {
        e.preventDefault()
        step(e.shiftKey ? -1 : 1)
      }
    }
    window.addEventListener('keydown', move)
    return () => window.removeEventListener('keydown', move)
  }, [count])
  return (
    <div className="docFind row" role="search" aria-label="文档内查找">
      <Search size={14} />
      <input
        ref={input}
        aria-label="查找本文"
        placeholder="查找本文"
        maxLength={256}
        value={value}
        onChange={(e) => change(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'Enter' || e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            if (e.key === 'Escape') close()
            else step(e.shiftKey ? -1 : 1)
          }
        }}
      />
      <small role="status">
        {term && doc && (count ? index + 1 + ' / ' + count + (more ? '+' : '') : '正文无匹配')}
      </small>
      <IconButton title="上一处" aria-keyshortcuts="Shift+F3" disabled={count < 2} onClick={() => step(-1)}>
        <ArrowUp size={14} />
      </IconButton>
      <IconButton title="下一处" aria-keyshortcuts="F3" disabled={count < 2} onClick={() => step(1)}>
        <ArrowDown size={14} />
      </IconButton>
      <IconButton title="关闭查找" onClick={close}>
        <X size={14} />
      </IconButton>
    </div>
  )
}

function DocBody({ item, local, personal, query, pinned, cache, concentrated, concentrate, entry }) {
  const { open, spaces, go, actor, revision, project, session } = useApp()
  const readingKey = JSON.stringify([project.id, local, personal, item.path, item.version, query])
  const previous =
    entry.reading?.key === readingKey ? entry.reading : !query && session.readingPositions?.get(readingKey)
  const restore = useRef(previous)
  const position = useRef(previous?.position?.current || 0)
  const [find, changeFind] = useState(() =>
    previous ? previous.find : item.excerpt || entry.msgId?.find === query ? query || null : null,
  )
  const findInput = useRef()
  const [outline, toggleOutline] = useState(!!previous?.outline)
  const [headings, setHeadings] = useState([])
  const [section, setSection] = useState(-1)
  const sheet = useRef(null)
  const readers = useQuery(
    personal ? null : 'libraryDraft',
    { op: 'readers', path: item.path, expectedTeam: !local },
    [revision, item.version],
  )
  const behind = (readers.data?.items || []).filter(
    (row) => actor[row.actor] && Number(row.version) < item.version,
  )
  const [history, set] = useState(false)
  const [compare, toggleCompare] = useState(false),
    [ver, choose] = useState()
  const revs = useQuery(history ? 'library' : null, { op: 'history', path: item.path, personal }, [
    item.version,
    local,
  ])
  const [attempt, retry] = useState(0)
  const data = useQuery('library', { op: 'read', personal, path: item.path, version: ver || item.version }, [
    local,
    attempt,
  ])
  const doc = data.data
  const remember = () => {
    if (!sheet.current || compare || ver || !doc || doc.path !== item.path || doc.version !== item.version)
      return
    const { scrollTop: top, clientHeight, scrollHeight } = sheet.current
    const end = top > 0 && top + clientHeight >= scrollHeight - 2
    entry.reading = { key: readingKey, top, end, outline, find, position }
    // Back/forward can restore a search. Reopening a document only resumes reading.
    if (query || find != null) return
    const positions = (session.readingPositions ??= new Map())
    positions.delete(readingKey)
    positions.set(readingKey, { top, end, outline, find: null })
    if (positions.size > 20) positions.delete(positions.keys().next().value)
  }
  const revealFind = () => {
    changeFind((s) => s ?? '')
    requestAnimationFrame(() => {
      findInput.current?.focus()
      findInput.current?.select()
    })
  }
  const closeFind = () => {
    changeFind(null)
    sheet.current?.focus({ preventScroll: true })
  }
  useEffect(() => {
    const key = (e) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.keyCode === 229 ||
        e.altKey ||
        compare ||
        !sheet.current?.getClientRects().length ||
        document.querySelector('dialog[open]')
      )
        return
      if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'f' &&
        (concentrated || e.target === findInput.current)
      ) {
        e.preventDefault()
        revealFind()
      }
    }
    document.addEventListener('keydown', key, true)
    return () => document.removeEventListener('keydown', key, true)
  }, [concentrated, compare])
  React.useLayoutEffect(() => {
    const rows = sheet.current?.querySelectorAll('.kb-markdown :is(h1,h2,h3,h4,h5,h6)')
    setHeadings(Array.from(rows || []).map((el) => ({ title: el.textContent, el })))
    if ((compare || ver) && entry.reading?.key === readingKey) restore.current = entry.reading
    if (sheet.current && (!find || compare)) sheet.current.scrollTop = 0
  }, [doc, compare, ver])
  React.useLayoutEffect(() => {
    const page = sheet.current
    if (!page || !doc || compare || ver || doc.version !== item.version) return
    // The outline takes width only once its headings mount. Wait for that
    // layout before restoring, otherwise the shorter first render clamps top.
    if (
      outline &&
      !headings.length &&
      page.querySelectorAll('.kb-markdown :is(h1,h2,h3,h4,h5,h6)').length > 1
    )
      return
    const saved = restore.current || (entry.reading?.key === readingKey && entry.reading)
    if (saved?.end && find == null) page.scrollTop = page.scrollHeight
    else if (restore.current) page.scrollTop = restore.current.top
    restore.current = null
    remember()
  }, [doc, outline, find, compare, ver, concentrated, headings])
  useEffect(() => {
    const page = sheet.current
    if (!outline || !page || !headings.length) return
    let frame
    const update = () => {
      const top = page.getBoundingClientRect().top
      const end = page.scrollTop > 0 && page.scrollTop + page.clientHeight >= page.scrollHeight - 2
      setSection(
        end
          ? headings.length - 1
          : headings.findLastIndex((h) => h.el.getBoundingClientRect().top <= top + 32),
      )
    }
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(update)
    }
    const resize = new ResizeObserver(schedule)
    resize.observe(page)
    page.addEventListener('scroll', schedule, { passive: true })
    update()
    return () => {
      cancelAnimationFrame(frame)
      resize.disconnect()
      page.removeEventListener('scroll', schedule)
    }
  }, [outline, headings])
  const old = !!doc && doc.version !== item.version
  const current = useQuery(
    old && compare ? 'library' : null,
    { op: 'read', personal, path: item.path, version: item.version },
    [local],
  )
  const download = () => {
    const link = document.createElement('a')
    link.download =
      doc.path
        .split('/')
        .pop()
        .replace(/[.](md|txt)$/i, '') + '.md'
    if (/\.csv$/i.test(doc.path)) link.download = doc.path.split('/').pop()
    link.href = URL.createObjectURL(new Blob([doc.content], { type: 'text/markdown;charset=utf-8' }))
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }
  return (
    <div className="docBody">
      <div className="row docControls">
        <IconButton
          className="docFocus"
          title={concentrated ? '显示资料目录' : '专注阅读'}
          onClick={() => concentrate(!concentrated)}
        >
          {concentrated ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
        </IconButton>
        <span className="ell" title={item.path}>
          {item.path.split('/').join(' / ')}
        </span>
        <div className="grow" />
        {doc && !compare && (
          <IconButton title="查找本文" aria-expanded={find != null} onClick={revealFind}>
            <Search size={15} />
          </IconButton>
        )}
        {headings.length > 1 && (
          <IconButton title="文档大纲" aria-expanded={outline} onClick={() => toggleOutline(!outline)}>
            <ListTree size={15} />
          </IconButton>
        )}
        {!personal && doc && <StarButton path={item.path} />}
        {!personal && doc && !!spaces.length && documentLink(doc) && (
          <IconButton
            title="引用到讨论"
            onClick={() =>
              open('discussDocument', { project: project.id, local, path: doc.path, version: doc.version })
            }
          >
            <MessagesSquare size={15} />
          </IconButton>
        )}
        {doc && !personal && documentLink(doc) && (
          <CopyButton title={'复制 v' + doc.version + ' 引用，粘贴到项目讨论中'} text={documentLink(doc)} />
        )}
        {doc && (
          <FileActions
            key={doc.path}
            doc={doc}
            reference={
              !personal && {
                path: doc.path,
                version: doc.version,
                readOnly: item.readOnly || !!doc.mediaType,
              }
            }
            pinned={pinned}
            onDownload={download}
            cache={!local && !personal && !old && !doc.asset ? cache : null}
          />
        )}
        {!item.readOnly && (
          <button
            className="btn sm"
            aria-expanded={history}
            onClick={() => {
              set(!history)
              choose(undefined)
              toggleCompare(false)
            }}
          >
            <History size={14} />
            历史版本
          </button>
        )}
        {old && (
          <button
            type="button"
            className="btn sm"
            aria-pressed={compare}
            onClick={() => toggleCompare(!compare)}
          >
            <Columns2 size={14} />
            {compare ? '查看原文' : '对比最新'}
          </button>
        )}
        {item.readOnly ? (
          <span>外部目录 · 只读</span>
        ) : personal ? (
          <button
            className="btn sm primary"
            disabled={!doc}
            onClick={() =>
              open('document', {
                local: false,
                note: doc.content,
                copyTitle: doc.path,
                asset: doc.asset ? doc : undefined,
              })
            }
          >
            复制到共享目录
          </button>
        ) : (
          <button
            className="btn sm primary"
            disabled={!doc}
            onClick={() => open('document', { doc, base: item.version, local })}
          >
            {old ? '恢复此版本' : '编辑'}
          </button>
        )}
      </div>
      {history && (
        <div className="docHistory">
          {revs.error ||
            revs.data?.items.map((v) => (
              <button
                key={v.version}
                aria-pressed={(ver || item.version) === v.version}
                onClick={() => {
                  choose(v.version)
                  toggleCompare(false)
                }}
              >
                v{v.version} · {v.author} · {pretty(v.updated)}
              </button>
            ))}
        </div>
      )}
      {doc && !compare && find != null && (
        <DocumentFind
          sheet={sheet}
          input={findInput}
          value={find}
          doc={doc}
          restore={restore}
          position={position}
          change={changeFind}
          close={closeFind}
        />
      )}
      {data.loading ? (
        <Busy />
      ) : data.error ? (
        <p role="alert" className="alert">
          {data.error}
          <button className="btn sm" type="button" onClick={() => retry((v) => v + 1)}>
            重试
          </button>
        </p>
      ) : (
        doc && (
          <div className="readingPage">
            <section className="docSheet" ref={sheet} onScroll={remember} tabIndex={-1} aria-label="文档内容">
              <h2>{doc.path.split('/').pop()}</h2>
              <div className="docMeta">
                {doc.author} · {pretty(doc.updated)} · v{doc.version}
                {old ? ' · 历史版本' : ''}
                {!personal &&
                  !old &&
                  spaces
                    .filter((s) => linkedPaths(s).includes(item.path))
                    .map((s) => (
                      <button
                        type="button"
                        className="docSpace"
                        key={s.id}
                        title={'进入讨论 · ' + s.name}
                        onClick={() => go('room', s.id)}
                      >
                        # <bdi className="ell">{s.name}</bdi>
                      </button>
                    ))}
              </div>
              {!old && pinned && pinned.version < item.version && (
                <p className="docImpact">
                  此设备保存的是 v{pinned.version}。{' '}
                  <button className="link" onClick={() => cache('save', doc)}>
                    更新离线副本
                  </button>
                </p>
              )}
              {!old && !item.readOnly && !!behind.length && (
                <details className="docImpact">
                  <summary>{behind.length} 个本机会话上次读的是旧版</summary>
                  {behind.map((r) => (
                    <div key={r.actor} className="row">
                      <ParticipantAvatar a={actor[r.actor]} />
                      <ActorName actor={actor[r.actor]} />
                      <div className="grow" />
                      <small>
                        v{r.version} · {pretty(r.at)}
                      </small>
                      <button
                        type="button"
                        className="link"
                        onClick={() => {
                          set(true)
                          choose(Number(r.version))
                          toggleCompare(true)
                        }}
                      >
                        对比改动
                      </button>
                    </div>
                  ))}
                </details>
              )}
              {old && compare ? (
                current.loading ? (
                  <Busy />
                ) : current.error ? (
                  <p role="alert">{current.error}</p>
                ) : (
                  current.data && (
                    <ChangeSummary
                      before={doc.content}
                      after={current.data.content}
                      from={'v' + doc.version}
                      to={'最新 v' + item.version}
                    />
                  )
                )
              ) : (
                <DocumentContent doc={doc} query={find?.trim()} />
              )}
            </section>
            {outline && headings.length > 1 && (
              <nav className="docOutline" aria-label="文档大纲">
                <strong>本文目录</strong>
                {headings.map(({ title, el }, i) => (
                  <button
                    className="ell"
                    key={i}
                    title={title}
                    aria-current={section === i ? 'location' : undefined}
                    onClick={() => {
                      const box = sheet.current
                      box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - 18
                      if (box.clientWidth < 590) toggleOutline(false)
                    }}
                  >
                    {title}
                  </button>
                ))}
              </nav>
            )}
          </div>
        )
      )}
    </div>
  )
}
export function Readers() {
  const { project, relay, allPlugins, request, toast, disabledPlugins, modal } = useApp()
  const [revision, update] = useState(0)
  const [saving, setSaving] = useState('')
  const [saved, setSaved] = useState(null)
  const { data: initial, error } = useQuery('localOffers', { op: 'readers' }, [revision, project.id])
  // Keep the switches mounted and focused while saving. Reflect only the
  // authoritative list returned by this project's gateway.
  const data = saved?.project === project.id ? saved.data : initial
  const tools = allPlugins.filter(
    (p) => p.id && !p.legacy && (p.installer || ['install', 'manage'].includes(p.extension)),
  )
  const hosts = [...new Set([...tools.map((p) => p.id), ...(data?.hosts || [])])]
  const allowed = hosts.filter((id) => data?.hosts?.includes(id) && !disabledPlugins?.includes(id))
  async function toggle(host, allow) {
    if (saving) return
    setSaving(host)
    try {
      const result = await request('localOffers', {
        op: 'setReader',
        host,
        allow,
        expectedTeam: relay.status !== 'local',
        projectName: project.name,
      })
      setSaved({ project: project.id, data: result })
    } catch (e) {
      toast(e.message, true)
      setSaved(null)
      update((n) => n + 1)
    } finally {
      setSaving('')
    }
  }
  return (
    <Modal title="Agent 查阅权限" icon={BookOpen}>
      <div className="modalBody readerOptions readerAccess">
        <div className="readerIntro">
          <h3>{project.name}</h3>
          <p>开启后，该 Agent 在本机的所有会话都能直接查阅本项目资料，不限工作目录，也无需加入协作空间。</p>
        </div>
        {error ? (
          <div className="row">
            <p role="alert" className="grow">
              {error}
            </p>
            <button className="btn sm" onClick={() => update((n) => n + 1)}>
              重试
            </button>
          </div>
        ) : !data ? (
          <Busy />
        ) : data.unsupported ? (
          <p>请在 Kude 桌面端管理查阅权限。</p>
        ) : !hosts.length ? (
          <p>还没有可用的插件。请先在「Agent 插件」中安装。</p>
        ) : (
          <div className="accessRows">
            {hosts.map((id) => {
              const active = data.hosts?.includes(id) || false
              const paused = disabledPlugins?.includes(id)
              return (
                <label key={id} className="row">
                  <HostGlyph id={id} size={20} />
                  <b>{tools.find((p) => p.id === id)?.label || id}</b>
                  <span className="grow" />
                  <small aria-hidden="true">
                    {saving === id ? '保存中…' : paused ? '插件已停用' : active ? '直接查阅' : '每次询问'}
                  </small>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label={tools.find((p) => p.id === id)?.label || id}
                    checked={active}
                    aria-disabled={!!saving}
                    disabled={!active && paused}
                    onChange={() => toggle(id, !active)}
                  />
                </label>
              )
            })}
          </div>
        )}
        {data && !data.unsupported && (
          <div className="readerHelp" role="status">
            {allowed.length > 0 && modal.examplePath ? <p>在会话里试试</p> : null}
            {allowed.length > 0 && modal.examplePath ? (
              <div className="readerExample">
                帮我查一下 Kude「{project.name}」里的《{modal.examplePath}》。
              </div>
            ) : null}
            <small>
              {allowed.length
                ? '关闭后，已读的内容仍可能保留在会话里。'
                : '需要临时查阅时，你可以只提供一份资料。'}
              修改和共享仍需你确认。
            </small>
          </div>
        )}
      </div>
    </Modal>
  )
}
export function Documents({ initial, favorites, entry }) {
  const { relay, open, project, revision, run, actor, request, toast, offers, disabledPlugins } = useApp()
  const local = relay.status === 'local'
  const restored = entry.libraryView?.local === local ? entry.libraryView : null
  const [q, search] = useState(restored?.q || ''),
    [path, select] = useState(restored?.path ?? initial),
    [focus, show] = useState(restored?.focus ?? !!initial)
  const { modal } = useApp()
  const access = useQuery(!project.demo ? 'localOffers' : null, { op: 'readers' }, [project.id, modal?.type])
  const readerCount = access.data?.hosts?.filter((id) => !disabledPlugins?.includes(id)).length
  const [concentrated, concentrate] = useState(!!restored?.concentrated)
  const input = usePageSearch(() => {
    show(false)
    concentrate(false)
  })
  const [archive, setArchive] = useState(!!restored?.archive)
  const [pins, refreshPins] = useState(0)
  const copies = useQuery(!local && relay.status !== 'unauthorized' ? 'libraryCache' : null, { op: 'list' }, [
    pins,
  ])
  const [kept, pin] = useState(restored?.kept || '')
  const saved = copies.data?.items || []
  const cached = useQuery(
    !local && relay.status !== 'unauthorized' && kept ? 'libraryCache' : null,
    { op: 'read', path: kept },
    [pins],
  )
  async function cache(op, doc) {
    try {
      const { path, version, content } = doc
      await request('libraryCache', { op, path, version, content: op === 'save' ? content : undefined })
      if (op === 'remove' && kept === path) pin('')
      refreshPins((n) => n + 1)
      toast(op === 'save' ? '已离线保存 · v' + version : '已移除离线副本')
    } catch (e) {
      toast(e.message, true)
    }
  }
  const [recent, sortRecent] = useState(!!restored?.recent)
  const { pendingDrafts, reviewDraft } = useApp()
  const archives = useQuery(
    !local && relay.status !== 'unauthorized' ? 'library' : null,
    { op: 'list', personal: true },
    [project.id],
  )
  const personal = !local && archive
  const [onlyStars, filter] = useState(restored?.onlyStars ?? !!favorites)
  const { paths } = useStars(personal)
  const { items: allItems, loading, error, refresh, data: catalog } = useLibrary(q, personal)
  const starred = onlyStars && !q && !personal
  const items = starred ? allItems.filter((d) => paths.includes(d.path)) : allItems
  React.useLayoutEffect(() => {
    entry.libraryView = { local, q, path, focus, concentrated, archive, kept, recent, onlyStars }
  }, [entry, local, q, path, focus, concentrated, archive, kept, recent, onlyStars])
  useEffect(() => {
    if (!concentrated) return
    function exit(e) {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('dialog[open]'))
        concentrate(false)
    }
    window.addEventListener('keydown', exit)
    return () => window.removeEventListener('keydown', exit)
  }, [concentrated])
  const missing =
    !!initial &&
    initial === path &&
    !personal &&
    !q &&
    !loading &&
    !error &&
    !allItems.some((f) => f.path === path)
  const selected = items.find((f) => f.path === path) || (missing ? undefined : items[0])
  useEffect(() => {
    if (!path && !q && selected && !personal && !starred) select(selected.path)
  }, [selected, q, path, personal, starred])
  useEffect(() => {
    function saved(e) {
      if (e.detail.project === project.id) {
        if (!e.detail.path) return
        filter(false)
        pin('')
        setArchive(false)
        select(e.detail.path)
        show(true)
        search('')
      }
    }
    window.addEventListener('kude-doc', saved)
    return () => window.removeEventListener('kude-doc', saved)
  }, [project.id])
  if (relay.status === 'unauthorized') return <MessageAccessNotice />
  const add = (prefix = '') => open('document', { local, copyTitle: prefix })
  return (
    <>
      <PageHeader page="library">
        <div className="grow" />
        {!personal && !project.demo && !relay.replaced && (
          <button
            className="btn sm libraryAccess"
            aria-label="查阅权限"
            onClick={() => open('readers', { examplePath: selected?.path })}
          >
            <BookOpen size={14} />
            查阅权限
            {readerCount != null && (
              <small>{readerCount ? readerCount + ' 个 Agent 可直接查阅' : '每次询问'}</small>
            )}
          </button>
        )}
        <IconButton title="刷新资料库" onClick={refresh}>
          <RefreshCw size={15} />
        </IconButton>
        {!personal && (
          <button className="btn primary sm" onClick={() => add()}>
            <FilePlus2 size={15} />
            新建文档
          </button>
        )}
      </PageHeader>
      <div
        className={
          'documents' +
          (focus && (kept || selected) ? ' reading' : '') +
          (concentrated && selected && !kept ? ' docConcentrated' : '')
        }
      >
        <aside className="docIndex">
          <label>
            <Search size={15} />
            <input
              type="search"
              ref={input}
              aria-label="搜索标题和正文"
              aria-keyshortcuts="Control+f Meta+f /"
              value={q}
              maxLength={256}
              onChange={(e) => {
                search(e.target.value)
                show(false)
              }}
              placeholder="搜索标题和正文"
            />
          </label>
          {!local && archives.data?.items.length ? (
            <div className="docScopes">
              <button
                aria-pressed={!personal}
                onClick={() => {
                  pin('')
                  setArchive(false)
                  search('')
                  show(false)
                }}
              >
                项目共享
              </button>
              <button
                aria-pressed={personal}
                title="查看共享项目前保存在这台设备上的文档"
                onClick={() => {
                  pin('')
                  setArchive(true)
                  search('')
                  show(false)
                }}
              >
                本机存档
              </button>
            </div>
          ) : (
            <div className="row docListTitle">
              {local ? <Monitor size={14} /> : <Users size={14} />}
              {local ? '本机项目' : '全项目共享'}
              <div className="grow" />
              {items.length}
            </div>
          )}
          {personal && (
            <p className="docScopeHint">
              <LockKeyhole size={13} />
              仅此设备可见。选择文档后，可单独复制到项目共享目录。
            </p>
          )}
          {!q && (allItems.length > 0 || starred) && (
            <div className="docSort" role="group" aria-label="浏览方式" onKeyDown={stepButtons}>
              <button
                aria-pressed={!recent && !starred}
                onClick={() => {
                  filter(false)
                  sortRecent(false)
                }}
              >
                <Folder size={13} />
                目录
              </button>
              <button
                aria-pressed={recent && !starred}
                onClick={() => {
                  filter(false)
                  sortRecent(true)
                }}
              >
                <History size={13} />
                最近更新
              </button>
              {!personal && (
                <button aria-pressed={starred} onClick={() => filter(true)}>
                  <Star size={13} />
                  收藏
                </button>
              )}
            </div>
          )}
          {catalog?.unavailable > 0 && (
            <small role="status">{catalog.unavailable} 份外部资料暂时不可用</small>
          )}
          <div className="docList">
            {!!offers.length && (
              <button className="btn sm reviewOffers" onClick={() => open('offers')}>
                <LockKeyhole size={14} />
                {offers.some((r) => r.question)
                  ? '待确认提问'
                  : offers.some((r) => r.kind === 'lookup')
                    ? '资料请求'
                    : '待整理成果'}{' '}
                · {offers.length}
                <span className="grow" />
                <ChevronRight size={14} />
              </button>
            )}
            {!personal && saved.length > 0 && (
              <details className="docPins" open={!!error || !!kept || undefined}>
                <summary>离线副本 · {saved.length}</summary>
                {saved
                  .filter((it) => it.path.toLowerCase().includes(q.trim().toLowerCase()))
                  .map((it) => (
                    <button
                      key={it.path}
                      title={it.path}
                      aria-pressed={kept === it.path}
                      onClick={() => {
                        pin(it.path)
                        show(true)
                      }}
                    >
                      <Monitor size={14} />
                      <span className="ell grow">{it.path}</span>
                      <small>v{it.version}</small>
                    </button>
                  ))}
              </details>
            )}
            {!personal && pendingDrafts.length > 0 && (
              <section className="docDrafts">
                <h4>会话草稿 · 尚未共享</h4>
                {pendingDrafts.map((d) => (
                  <button key={d.id} onClick={() => reviewDraft(d)}>
                    <FilePlus2 size={16} />
                    <span className="stack min0">
                      <b className="ell">{d.path}</b>
                      <small className="ell">{actor[d.actor]?.displayName || '已离开的会话'}</small>
                    </span>
                  </button>
                ))}
              </section>
            )}
            <LibraryTree
              key={String(personal) + String(recent) + String(!!q)}
              items={items}
              query={q.trim()}
              flat={!!q || recent || starred}
              selected={kept ? null : selected}
              add={personal ? null : add}
              choose={(p) => {
                pin('')
                select(p)
                show(true)
              }}
            />
            {!items.length && (error || loading || q || starred) && (
              <p className="hint">
                {error || (loading ? '正在打开资料库…' : q ? '没有找到这份资料' : '还没有收藏')}
              </p>
            )}
          </div>
          {!personal && (
            <div className="docAddOptions">
              <button className="docCollect" onClick={() => open('materialHelp')}>
                <FilePenLine size={14} />
                从会话整理资料
              </button>
              <button className="docImport" onClick={() => open('document', { local, importing: true })}>
                <Upload size={14} />
                导入本机文档
              </button>
            </div>
          )}
        </aside>
        <section className="docReader">
          <button className="docBack" onClick={() => show(false)}>
            <ArrowLeft size={14} />
            全部资料
          </button>
          {kept && !local && !personal ? (
            cached.loading ? (
              <Busy />
            ) : cached.data ? (
              <div className="docBody">
                <div className="row docControls">
                  <span>离线副本 · 只读</span>
                  <div className="grow" />
                  {!error && items.some((i) => i.path === kept) && (
                    <button
                      className="btn sm"
                      onClick={() => {
                        select(kept)
                        pin('')
                      }}
                    >
                      查看项目版本
                    </button>
                  )}
                  <button className="btn sm" onClick={() => cache('remove', cached.data)}>
                    移除离线副本
                  </button>
                </div>
                <section className="docSheet">
                  <h2>{kept}</h2>
                  <div className="docMeta">
                    v{cached.data.version} · {pretty(cached.data.saved)} 保存 · 可能已有新版本
                  </div>
                  <Markdown content={cached.data.content} />
                </section>
              </div>
            ) : (
              <p role="alert">{cached.error}</p>
            )
          ) : selected ? (
            <DocBody
              concentrated={concentrated}
              concentrate={concentrate}
              pinned={personal ? null : saved.find((i) => i.path === selected.path)}
              cache={cache}
              key={JSON.stringify([selected.path, selected.version, personal, q.trim()])}
              item={selected}
              entry={entry}
              query={q.trim() || (!personal && selected.path === initial ? entry.msgId?.find : '') || ''}
              personal={personal}
              local={local}
            />
          ) : loading ? (
            <Busy />
          ) : starred && !error ? (
            <Empty icon={Star} title="还没有收藏" hint="在文档上点星标，即可在工作台快速找到它。">
              <button className="btn" onClick={() => filter(false)}>
                查看全部资料
              </button>
            </Empty>
          ) : missing ? (
            <Empty icon={BookOpen} title="没有找到这份资料" hint={path}>
              <button
                className="btn"
                onClick={() => {
                  select(null)
                  show(false)
                }}
              >
                返回资料库
              </button>
            </Empty>
          ) : personal && !error && !q ? (
            <Empty icon={Monitor} title="没有本机存档" hint="在项目共享之前写下的本机资料会保存在这里。" />
          ) : (
            <Empty
              icon={BookOpen}
              title={error ? '暂时无法打开资料库' : q ? '没有匹配的资料' : '还没有文档'}
              hint={
                error ||
                (q
                  ? '试试更短的关键词。'
                  : local
                    ? '保存常用规范和经验，授权后 Agent 就能查阅。'
                    : '共享项目规范和经验，供成员和已授权的 Agent 查阅。')
              }
            >
              <button className="btn" onClick={error ? refresh : q ? () => search('') : () => add()}>
                {error ? '重试' : q ? '清空搜索' : '写一份文档'}
              </button>
            </Empty>
          )}
        </section>
      </div>
    </>
  )
}
// An editorial guardrail, not a classification service. Never send drafts to a scanner.
function sharingCaution(text) {
  return /不(?:应|可|得|要|宜)(?:对外)?(?:共享|分享|传播|外传|公开)|请勿(?:共享|分享|传播|外传|公开)|禁止(?:共享|分享|传播|外传|公开)|仅供本人|仅限内部|机密|保密资料|\b(?:confidential|do not (?:share|distribute)|internal only)\b/iu.test(
    text || '',
  )
}
function SourcePicker({ sources, selected, append, space, onBack, onApply }) {
  const { actor } = useApp()
  const [ids, setIds] = useState(() => (append ? new Set() : new Set(selected)))
  const [query, search] = useState('')
  const [onlySelected, limit] = useState(false)
  const anchor = useRef(null)
  const start = sources.findLast((row) => selected.has(row.id))
  useEffect(() => {
    anchor.current?.scrollIntoView({ block: 'center' })
  }, [])
  const filter = query.trim().toLowerCase()
  const visible = sources.filter((row) => {
    if (onlySelected && !ids.has(row.id)) return false
    const author = actor[row.from]
    return (
      !filter ||
      [row.body, author?.name, author?.displayName, author?.owner].some(
        (value) => typeof value === 'string' && value.toLowerCase().includes(filter),
      )
    )
  })
  return (
    <Modal
      wide
      icon={MessagesSquare}
      title={append ? '追加讨论原文' : '选择讨论原文'}
      onClose={onBack}
      onSubmit={() => {
        if (ids.size) onApply(ids)
      }}
    >
      <div className="sourcePicker">
        <div className="row sourceBar">
          <span className="ell"># {space?.name}</span>
          <label className="sourceSearch">
            <Search size={14} />
            <input
              type="search"
              value={query}
              aria-label="搜索消息或发言人"
              placeholder="搜索消息或发言人"
              onChange={(e) => search(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.preventDefault()
              }}
            />
          </label>
          <button
            className="btn sm"
            type="button"
            aria-pressed={onlySelected}
            onClick={() => limit(!onlySelected)}
          >
            {onlySelected ? '全部消息' : '只看已选'}
          </button>
        </div>
        <div className="sourceList" role="group" aria-label="讨论消息">
          {visible.map((row) => {
            const included = append && selected.has(row.id)
            return (
              <label
                key={row.id}
                ref={start?.id === row.id ? anchor : undefined}
                className={'sourceRow' + (ids.has(row.id) ? ' selected' : '') + (included ? ' included' : '')}
              >
                <input
                  type="checkbox"
                  checked={included || ids.has(row.id)}
                  disabled={included}
                  onChange={(e) => {
                    const next = new Set(ids)
                    if (e.target.checked) next.add(row.id)
                    else next.delete(row.id)
                    setIds(next)
                  }}
                />
                <ParticipantAvatar a={actor[row.from]} compact />
                <div className="min0">
                  <div className="row">
                    <b className="ell">
                      <ActorName actor={actor[row.from]} fallback="已离开的成员" />
                    </b>
                    <small>{pretty(row.createdAt)}</small>
                    {included && <small>已摘录</small>}
                  </div>
                  <p>{row.body}</p>
                </div>
              </label>
            )
          })}
          {!visible.length && <p role="status">{query ? '没找到匹配的消息' : '还没有选中消息'}</p>}
        </div>
        <small>
          {append ? '保留你的编辑，所选文字追加到草稿末尾。' : '按讨论顺序摘录文字，不包含署名、时间和附件。'}
        </small>
      </div>
      <div className="footer">
        <span role="status">
          {append ? '新增' : '已选'} {ids.size} 条
        </span>
        <div className="grow" />
        <button type="button" className="btn" onClick={onBack}>
          取消
        </button>
        <button type="submit" className="btn primary" disabled={!ids.size}>
          {append ? '追加到草稿' : '放入草稿'}
        </button>
      </div>
    </Modal>
  )
}

function NoteAnswers({ item }) {
  const source = useSourceCheck({
    id: item.id,
    firstId: item.answerId,
    latestId: item.latestAnswerId || item.answerId,
  })
  return <SourceAnswers source={source} readOnly />
}

function NoteOrigin({ item }) {
  const { actor } = useApp()
  const privateThread = item.kind === 'ask'
  const [expanded, setExpanded] = useState(false)
  return (
    <details
      className="noteOrigin"
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary>
        <span>{privateThread ? '查看原问答' : '查看决策原文'}</span>
        <small>{privateThread ? '私聊原文不会带入文档' : '原请求仅供核对，不写入文档'}</small>
      </summary>
      {expanded && (
        <div className="noteOriginContent">
          <b>
            <ActorName actor={actor[item.from]} fallback="已离开的成员" />
          </b>
          <p>{item.body}</p>
          {privateThread && <NoteAnswers item={item} />}
        </div>
      )}
    </details>
  )
}

export function DocEditor() {
  const { modal, relay, run, close, toast, err, project, go, actor, spaces, request, refresh, allPlugins } =
    useApp()
  const { messages, me } = useApp()
  const { doc, note, item, importing, draft, offer } = modal
  const [initialSources, pinSources] = useState(() => modal.sources || [])
  const [selected, selectSources] = useState(() => new Set(item ? [item.id] : []))
  // Notice corrections in the selected discussions without touching the editor.
  // A room can have other conversations going on while this dialog is open.
  const newReplies = React.useMemo(() => {
    if (!item || !modal.knownReplies) return []
    const roots = new Set(initialSources.filter((s) => selected.has(s.id)).map((s) => s.parentId || s.id))
    const known = new Set(initialSources.map((s) => s.id))
    const candidates = messages.filter(
      (m) => roots.has(m.parentId) && !modal.knownReplies.has(m.id) && !known.has(m.id),
    )
    return discussionSources(candidates, item.spaceId, actor, me.id)
  }, [messages, selected, initialSources, modal.knownReplies, item, actor, me.id])
  const sources = newReplies.length
    ? [...initialSources, ...newReplies].sort((a, b) => a.createdAt - b.createdAt)
    : initialSources
  const recent = newReplies.filter((row) => !selected.has(row.id))
  const [choosing, chooseSources] = useState(false)
  const beforeInsert = useRef(null)
  const originSpace = item && spaces.find((s) => s.id === item.spaceId)
  const [confirmDiscard, discard] = useState(false)
  const [local] = useState(modal.local ?? relay.status === 'local')
  const [path, title] = useState(doc?.path || modal.copyTitle || '')
  const [body, write] = useState(doc?.content || note || '')
  const [base, rebase] = useState(modal.base || 0)
  const [error, setError] = useState('')
  const fileSequence = useRef(0)
  const [pendingFile, confirmFile] = useState(null)
  const [attachment, attach] = useState(modal.asset)
  const [reading, readingFile] = useState(false)
  const [revised, setRevised] = useState(null)
  const [preview, view] = useState(false)
  const [compare, showChanges] = useState(!!draft?.base)
  const [section, setSection] = useState(modal.appendTo && offer?.base ? 'revise' : '')
  const [existing, chooseExisting] = useState(modal.appendTo || '')
  const [picking, pickExisting] = useState(!!modal.appendTo)
  const [appendDoc, attachDoc] = useState(null)
  const teamMismatch = local !== (relay.status === 'local')
  const creating = !doc && !base && !teamMismatch && !appendDoc
  const candidates = useQuery(creating ? 'library' : null, { op: 'list' })
  const folders = React.useMemo(() => {
    const choices = new Set()
    for (const row of candidates.data?.items || []) {
      const parts = row.path.split('/')
      parts.pop()
      let prefix = ''
      for (const p of parts) {
        prefix += p + '/'
        choices.add(prefix)
      }
    }
    return [...choices].sort((a, b) => a.localeCompare(b, 'zh'))
  }, [candidates.data])
  const directory = path.slice(0, path.lastIndexOf('/') + 1)
  const originalInput = useRef(null)
  const titleInput = useRef(null)
  const selectedDoc = useQuery(picking && existing && !teamMismatch ? 'library' : null, {
    op: 'read',
    path: existing,
  })
  const sections = React.useMemo(() => documentSections(selectedDoc.data?.content || ''), [selectedDoc.data])
  const previous = useQuery(draft && draft.base && !teamMismatch ? 'library' : null, {
    op: 'read',
    path: draft?.path,
    version: draft?.base,
  })
  const source = revised || previous.data || appendDoc || (doc && doc.version === modal.base ? doc : null)
  const invalidPath =
    path.trim().length > 200 ||
    path
      .trim()
      .split('/')
      .some(
        (part) =>
          !part || part === '.' || part === '..' || part !== part.trim() || /[\\\x00-\x1f\x7f]/u.test(part),
      )

  const behind = !!(
    section === 'revise' &&
    offer?.base &&
    appendDoc &&
    appendDoc.path === modal.copyTitle &&
    !revised &&
    offer.base !== appendDoc.version
  )
  const referenceVersion = useQuery(behind && !teamMismatch ? 'library' : null, {
    op: 'read',
    path: appendDoc?.path,
    version: offer?.base,
  })
  const conflict = !teamMismatch && (behind || err?.includes('新版本'))
  const [retry, retryRead] = useState(0)
  const latest = useQuery(
    conflict ? 'library' : null,
    { op: 'read', path: path.trim(), expectedTeam: !local },
    [project.id, retry],
  )
  const difference = useRef(null)
  // On short windows the disabled Save button can otherwise be the only
  // visible indication of a conflict. Keep the draft and the diff together.
  React.useLayoutEffect(() => {
    if (!conflict || latest.loading || !difference.current) return
    difference.current.focus({ preventScroll: true })
    difference.current.scrollIntoView({ block: 'nearest' })
  }, [conflict, latest.loading, latest.data?.version])
  const restore = doc && doc.version !== modal.base
  const bytes = new TextEncoder().encode(body).length
  const readOnlyConflict =
    creating && candidates.data?.items.some((r) => r.readOnly && r.path === path.trim())
  const ancestor = behind ? referenceVersion.data : source
  const combined =
    conflict && ancestor?.path === path.trim() && latest.data && !latest.data.mediaType && !attachment
      ? mergeRevisions(ancestor.content, body, latest.data.content)
      : null
  const unchanged = !!source && !attachment && source.content === body
  const blocked =
    unchanged ||
    readOnlyConflict ||
    (compare && !!draft?.base && previous.loading) ||
    reading ||
    !!pendingFile ||
    invalidPath ||
    !body.trim() ||
    bytes > 49152 ||
    teamMismatch ||
    !!conflict ||
    !!error ||
    picking ||
    !!body.includes('\0')
  const save = () => {
    if (blocked) return
    run(
      'library',
      { op: 'save', expectedTeam: !local, path: path.trim(), content: body, base, asset: attachment?.asset },
      (result) => {
        close()
        if (offer)
          request('localOffers', { op: 'dismiss', id: offer.id })
            .then(() => window.dispatchEvent(new Event('kude-offers')))
            .catch(() => toast('已保存。待整理列表未刷新，请勿重复共享。', true))
        if (draft) {
          request('libraryDraft', { op: 'published', id: draft.id, expectedTeam: !local })
            .then(() => {
              window.dispatchEvent(new CustomEvent('kude-doc', { detail: { project: project.id } }))
              return refresh()
            })
            .catch(() => toast('文档已保存，草稿状态未更新。请核对资料库中的最新版本，避免重复发布。', true))
        }
        if (!item && !modal.cite) go('library', undefined, { path: result.path })
        window.dispatchEvent(
          new CustomEvent('kude-doc', { detail: { path: result.path, project: project.id } }),
        )
        const ref = documentLink(result)
        toast(
          (local ? '已保存到本机' : '已共享') + ' · ' + result.path + ' · v' + result.version,
          false,
          modal.cite && ref
            ? { label: '引用到草稿', run: () => modal.cite(ref) }
            : item
              ? { label: '打开文档', run: () => go('library', undefined, { path: result.path }) }
              : undefined,
        )
      },
    )
  }
  const { clearError } = useApp()
  const target = selectedDoc.data
  const cannotInsert =
    teamMismatch ||
    !body.trim() ||
    !target ||
    target.path !== existing ||
    target.readOnly ||
    selectedDoc.loading ||
    !!selectedDoc.error ||
    (section && section !== 'revise' && !sections[section])
  function insertDraft() {
    if (cannotInsert) return
    const merged = section === 'revise' ? body : insertNote(target.content, body, sections[section])
    beforeInsert.current = { path, body, merged }
    attachDoc(target)
    rebase(target.version)
    title(target.path)
    write(merged)
    showChanges(true)
    view(false)
    pickExisting(false)
  }
  function chooseAgain() {
    const previous = beforeInsert.current
    if (!previous || body !== previous.merged) return
    beforeInsert.current = null
    write(previous.body)
    title(previous.path)
    attachDoc(null)
    rebase(modal.base || 0)
    showChanges(false)
    view(false)
    setSection('')
    pickExisting(true)
  }
  const appendOnly = !!item && !!body.trim() && body !== collectText(sources, selected)
  if (choosing)
    return (
      <SourcePicker
        sources={sources}
        selected={selected}
        append={appendOnly}
        space={originSpace}
        onBack={() => chooseSources(false)}
        onApply={(ids) => {
          const excerpt = collectText(sources, ids)
          if (newReplies.length)
            pinSources(sources.filter((s) => ids.has(s.id) || initialSources.includes(s)))
          write(appendOnly ? insertNote(body, excerpt) : excerpt)
          selectSources(appendOnly ? new Set([...selected, ...ids]) : ids)
          chooseSources(false)
          view(false)
        }}
      />
    )
  return (
    <DraftModal
      wide
      icon={FileText}
      title={
        appendDoc
          ? '更新已有文档'
          : offer
            ? picking
              ? '选择整理方式'
              : '整理会话成果'
            : draft
              ? '审阅草稿'
              : restore
                ? '恢复为新版本'
                : doc
                  ? '编辑文档'
                  : item
                    ? '整理到资料库'
                    : importing
                      ? '导入文档'
                      : '新建文档'
      }
      dirty={body !== (doc?.content || note || '') || path !== (doc?.path || modal.copyTitle || '')}
      discardHint="尚未保存的内容将丢失。"
      onSubmit={picking ? insertDraft : save}
    >
      <div className="modalBody docEditor">
        <p className="row">
          {local ? <Monitor size={15} /> : <Users size={15} />}
          {local
            ? '文档保存在本机，已授权的 Agent 可以查阅。'
            : '项目成员和已授权的 Agent 可以查阅。正文和历史版本保存在团队服务器。'}
        </p>
        {draft && (
          <div className="draftAuthor">
            <ParticipantAvatar a={actor[draft.actor]} />
            <div className="min0">
              <div className="row">
                <b className="ell">
                  <ActorName actor={actor[draft.actor]} fallback="已离开的会话" />
                </b>
                <small>{draft.base ? '建议修改 · v' + draft.base : '建议新建'}</small>
              </div>
              <p>{draft.note}</p>
            </div>
          </div>
        )}
        {item && !local && originSpace?.memberIds?.length > 0 && (
          <p role="alert">原讨论仅部分成员可见。请删去不适合向全项目公开的内容。</p>
        )}
        {modal.type === 'decisionNote' && ['ask', 'decision'].includes(item?.kind) && (
          <NoteOrigin item={item} />
        )}
        {recent.length > 0 && (
          <details className="recentReplies">
            <summary>
              <span role="status">原讨论有 {recent.length} 条新回复，未加入草稿</span>
            </summary>
            {recent.map((row) => (
              <div key={row.id}>
                <b>
                  <ActorName actor={actor[row.from]} fallback="已离开的成员" />
                </b>
                <p>{row.body}</p>
              </div>
            ))}
          </details>
        )}
        {offer && (
          <div className="offerSource">
            <FolderOpen size={16} />
            <b>{project.name}</b>
            <ChevronRight size={14} />
            <span>资料库</span>
            <small>
              来自 {allPlugins.find((p) => p.id === offer.host)?.label || offer.host} · 仅共享下方编辑后的内容
            </small>
          </div>
        )}
        {(item || offer) && !appendDoc && !attachment && !reading && (
          <div className="docAppend">
            {picking ? (
              <>
                <label>{offer ? '选择要更新的文档' : '选择要补充的文档'}</label>
                {candidates.loading ? (
                  <Busy />
                ) : candidates.error ? (
                  <p role="alert">{candidates.error}</p>
                ) : (
                  <select
                    aria-label="选择已有文档"
                    value={existing}
                    onChange={(e) => {
                      chooseExisting(e.target.value)
                      setSection('')
                    }}
                  >
                    <option value="">
                      {candidates.data?.items.length ? '选择文档' : '还没有可补充的文档'}
                    </option>
                    {candidates.data?.items
                      .filter((f) => !f.readOnly)
                      .map((f) => (
                        <option key={f.path} value={f.path}>
                          {f.path}
                        </option>
                      ))}
                  </select>
                )}
                {(!!sections.length || (offer && !!selectedDoc.data)) && (
                  <select aria-label="补充位置" value={section} onChange={(e) => setSection(e.target.value)}>
                    <option value="">文档末尾</option>
                    {offer && <option value="revise">作为完整修订，对比原文</option>}
                    {sections.map((s, i) => (
                      <option key={s.start} value={i}>
                        {'　'.repeat(s.level - 1) + s.name}
                      </option>
                    ))}
                  </select>
                )}
                {section === 'revise' && selectedDoc.data && (
                  <small>
                    用这份成果替换 v{selectedDoc.data.version} 的正文。下一步先对比，确认后才会保存。
                    {selectedDoc.data.mediaType ? '附带原件将保留。' : ''}
                  </small>
                )}
                {selectedDoc.error && <p role="alert">{selectedDoc.error}</p>}
                <div className="docExtractPreview">
                  <small>待整理的文字</small>
                  <p>{body}</p>
                </div>
              </>
            ) : (
              <div className="row extractBar">
                {item && (
                  <>
                    <MessagesSquare size={16} />
                    <span className="ell">#{originSpace?.name || '讨论'}</span>
                    <small>{modal.mark || '已摘录 ' + selected.size + ' 条'}</small>
                    {(!appendOnly || sources.length > selected.size) && sources.length > 0 && (
                      <button type="button" className="link" onClick={() => chooseSources(true)}>
                        {appendOnly ? '追加消息' : '选择消息'}
                      </button>
                    )}
                  </>
                )}
                <div className="grow" />
                <button
                  type="button"
                  className="btn sm"
                  disabled={!body.trim() || conflict || teamMismatch}
                  onClick={() => pickExisting(true)}
                >
                  <FileText size={14} />
                  补充到已有文档
                </button>
              </div>
            )}
          </div>
        )}
        {!picking && (
          <>
            {offer &&
              !appendDoc &&
              (attachment ? (
                <button className="btn sm" type="button" onClick={() => attach(undefined)}>
                  移除原件
                </button>
              ) : (
                <button
                  type="button"
                  className="btn sm"
                  disabled={reading}
                  onClick={() => originalInput.current?.click()}
                >
                  附上图片或 PDF
                </button>
              ))}
            {(importing || (offer && !appendDoc && !attachment)) && (
              <input
                ref={originalInput}
                hidden={!!offer}
                style={offer ? { display: 'none' } : undefined}
                aria-label={offer ? '选择成果原件' : '选择文档'}
                type="file"
                accept={offer ? '.png,.jpg,.jpeg,.pdf' : '.md,.txt,.csv,.png,.jpg,.jpeg,.pdf'}
                onChange={async (e) => {
                  const f = e.target.files?.[0]
                  if (!f) return
                  e.target.value = ''
                  const request = ++fileSequence.current
                  confirmFile(null)
                  readingFile(true)
                  setError('')
                  try {
                    const picked = await readImport(f)
                    if (request !== fileSequence.current) return
                    if (offer) {
                      if (!picked.asset) throw Error()
                      attach(picked)
                    } else if (path || body) confirmFile(picked)
                    else {
                      title(picked.path)
                      write(picked.content)
                      attach(picked.asset ? picked : undefined)
                    }
                  } catch {
                    if (request === fileSequence.current)
                      setError(
                        offer
                          ? '请选择不超过 1 MB 的 PNG、JPEG 或 PDF 原件。'
                          : '请选择 UTF-8 文本、Markdown、CSV（最多 48 KB），或 PNG、JPEG、PDF（最多 1 MB）。',
                      )
                  } finally {
                    if (request === fileSequence.current) readingFile(false)
                  }
                }}
              />
            )}
            {attachment && (
              <>
                <AssetPreview doc={attachment} />
                <small>文件原件和下方说明会一起保存。会话可搜索并阅读说明。</small>
              </>
            )}
            {pendingFile && (
              <div className="draftSource">
                <p>要用「{pendingFile.path}」替换当前标题和正文吗？</p>
                <div className="row">
                  <button className="btn sm" type="button" onClick={() => confirmFile(null)}>
                    保留编辑
                  </button>
                  <button
                    className="btn sm"
                    type="button"
                    onClick={() => {
                      title(pendingFile.path)
                      write(pendingFile.content)
                      attach(pendingFile.asset ? pendingFile : undefined)
                      confirmFile(null)
                    }}
                  >
                    替换内容
                  </button>
                </div>
              </div>
            )}
            {appendDoc ? (
              <div className="row">
                <div className="docRevisionTitle min0 grow">{path}</div>
                {!conflict && !revised && beforeInsert.current?.merged === body && (
                  <button type="button" className="btn sm" onClick={chooseAgain}>
                    重选文档
                  </button>
                )}
              </div>
            ) : (
              <input
                ref={titleInput}
                autoFocus={!!creating && !picking}
                aria-label="文档标题"
                placeholder="文档标题，目录可用 / 分隔"
                value={path}
                maxLength={200}
                readOnly={reading || !!doc || conflict || !!draft?.base || !!appendDoc || picking}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                  e.preventDefault()
                  e.currentTarget.form?.querySelector('textarea')?.focus()
                }}
                onChange={(e) => title(e.target.value)}
              />
            )}
            {creating && !conflict && folders.length > 0 && (
              <div className="row docLocation">
                <Folder size={14} />
                <span>保存到</span>
                <select
                  aria-label="保存目录"
                  value={directory}
                  onChange={(e) => {
                    title(e.target.value + path.slice(directory.length))
                    titleInput.current?.focus()
                  }}
                >
                  <option value="">资料库根目录</option>
                  {directory && !folders.includes(directory) && (
                    <option value={directory}>{directory.slice(0, -1)}（新目录）</option>
                  )}
                  {folders.map((prefix) => (
                    <option key={prefix} value={prefix}>
                      {prefix.slice(0, -1)}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {teamMismatch && <p role="alert">项目的共享范围已变化。请先复制正文，再重新打开文档。</p>}
            {offer?.base && !revised && appendDoc && offer.base !== appendDoc.version && (
              <small role="alert">
                参考版本 v{offer.base} 与目前的 v{appendDoc.version} 不同，请核对改动后再保存。
              </small>
            )}
            {unchanged && <small role="status">正文与已有版本相同，无需更新。</small>}
            {(item || offer) && !local && sharingCaution(path + ' ' + body) && (
              <small className="shareCaution" role="status">
                内容标有分享限制。请删去私人部分，或确认整份内容都适合给项目成员查看。
              </small>
            )}
            {readOnlyConflict && (
              <small role="alert">这个位置已有同名只读文件。请更改标题或选择其他目录。</small>
            )}
            {path.trim() && (offer || modal.fromSearch || path !== modal.copyTitle) && invalidPath && (
              <small role="alert">
                {path.trim().length > 200
                  ? '目录和标题合计不能超过 200 字。'
                  : '请填写完整标题，用 / 分隔目录，目录名不能为空。'}
              </small>
            )}
            <div className="row docModes">
              <div role="group" aria-label="文档视图" onKeyDown={stepButtons}>
                <button
                  type="button"
                  aria-pressed={!preview && (!compare || !!previous.error)}
                  onClick={() => {
                    view(false)
                    showChanges(false)
                  }}
                >
                  编辑
                </button>
                <button
                  type="button"
                  aria-pressed={preview}
                  onClick={() => {
                    view(true)
                    showChanges(false)
                  }}
                >
                  预览
                </button>
                {source && (
                  <button
                    type="button"
                    aria-pressed={compare}
                    onClick={() => {
                      view(false)
                      showChanges(true)
                    }}
                  >
                    改动
                  </button>
                )}
              </div>
              <span className="grow" />
              <small>
                {bytes > 49152
                  ? '正文超出 48 KB，请缩短内容'
                  : bytes > 40960
                    ? (bytes / 1024).toFixed(1) + ' / 48 KB'
                    : Array.from(body).length + ' 字'}
              </small>
            </div>
            {compare && previous.loading && draft?.base ? <Busy /> : null}
            {previous.error && <small role="alert">暂时无法对比原版本。{previous.error}</small>}
            {compare && draft?.base && previous.loading ? null : compare && source ? (
              <ChangeSummary before={source.content} after={body} from={'v' + source.version} to="当前草稿" />
            ) : preview ? (
              <Markdown content={body} />
            ) : (
              <textarea
                aria-label="文档正文"
                readOnly={reading || picking}
                value={body}
                placeholder={
                  attachment
                    ? '描述文件，方便团队搜索'
                    : item?.kind === 'ask'
                      ? '写下适合项目成员查阅的结论'
                      : item?.kind === 'decision'
                        ? '记录最终决定、原因和适用范围'
                        : '输入正文，支持 Markdown'
                }
                onChange={(e) => write(e.target.value)}
              />
            )}
          </>
        )}
        {error && (
          <p role="alert">
            {error}{' '}
            <button className="link" type="button" onClick={() => setError('')}>
              继续编辑
            </button>
          </p>
        )}
        {conflict && (
          <div className="docConflict" role="region" aria-label="核对最新版本" tabIndex={-1} ref={difference}>
            {latest.data ? (
              <>
                <b>
                  {local ? '本机' : '团队'}最新版本 · v{latest.data.version} · {latest.data.author}
                </b>
                <ChangeSummary
                  before={latest.data.content}
                  after={body}
                  from={'最新 v' + latest.data.version}
                  to="我的草稿"
                />
                <details>
                  <summary>查看最新原文</summary>
                  <pre>{latest.data.content}</pre>
                </details>
                <div className="row wrap gap6">
                  {!doc && !appendDoc && !draft && (
                    <button
                      className="btn sm"
                      type="button"
                      onClick={() => {
                        clearError()
                        rebase(0)
                        title(path.trim().slice(0, 195) + ' 副本')
                      }}
                    >
                      换个标题另存
                    </button>
                  )}
                  {combined != null && combined !== body && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setRevised(latest.data)
                        write(combined)
                        rebase(latest.data.version)
                        showChanges(true)
                        view(false)
                        clearError()
                        toast('已合并到草稿，核对改动后再保存')
                      }}
                    >
                      合并双方改动并预览
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setRevised(latest.data)
                      rebase(latest.data.version)
                      clearError()
                    }}
                  >
                    保留我的内容，基于此版本继续编辑
                  </button>
                </div>
              </>
            ) : latest.error ? (
              <div className="row wrap gap6">
                <span role="alert">{latest.error}</span>
                <button type="button" className="btn sm" onClick={() => retryRead((n) => n + 1)}>
                  重新获取最新版本
                </button>
              </div>
            ) : (
              '正在获取最新版…'
            )}
          </div>
        )}
      </div>
      {picking ? (
        <div className="footer">
          <button type="button" className="btn" onClick={() => pickExisting(false)}>
            返回草稿
          </button>
          <div className="grow" />
          <button type="submit" className="btn primary" disabled={!!cannotInsert}>
            {section === 'revise' ? '对比修订' : section ? '补充到本节' : '补充到文末'}
          </button>
        </div>
      ) : (
        <Footer
          disabled={blocked || !!error}
          label={local ? '保存到本机' : base ? '更新共享文档' : '保存并共享'}
        >
          {draft && (
            <button
              type="button"
              className="link"
              onClick={() => {
                if (!confirmDiscard) return discard(true)
                run('libraryDraft', { op: 'dismiss', id: draft.id, expectedTeam: !local }, () => {
                  close()
                  window.dispatchEvent(new CustomEvent('kude-doc', { detail: { project: project.id } }))
                })
              }}
            >
              {confirmDiscard ? '确认丢弃这份草稿' : '丢弃草稿'}
            </button>
          )}
        </Footer>
      )}
    </DraftModal>
  )
}

// One project-scoped list for the library, home and Notch. Never fetch
// draft bodies until an explicit click. Retain the list across live revisions.
export function usePendingDrafts(request, project, relay, revision) {
  const [items, set] = useState([])
  const [serial, reload] = useState(0)
  const local = relay.status === 'local'
  const enabled = !project.demo && relay.status !== 'unauthorized'
  useEffect(() => {
    const saved = (e) => {
      if (e.detail?.project === project.id) reload((n) => n + 1)
    }
    window.addEventListener('kude-doc', saved)
    return () => window.removeEventListener('kude-doc', saved)
  }, [project.id])
  useEffect(() => {
    if (!enabled) return
    let alive = true
    request('libraryDraft', { op: 'pending', expectedTeam: !local })
      .then((result) => {
        if (alive) set(result.items || [])
      })
      .catch(() => {
        if (alive) set([])
      })
    return () => {
      alive = false
    }
  }, [request, project.id, local, enabled, revision, serial])
  return enabled ? items : []
}

export function useLocalOffers(request, demo) {
  const [items, set] = useState([])
  useEffect(() => {
    if (demo) return
    let alive = true,
      seq = 0
    let lastFull = 0
    let pending = false
    async function refresh(event) {
      if (document.hidden && !window.__TAURI_INTERNALS__) return
      // A lookup poll cannot replace the full list requested after a publish or dismissal.
      if (!event && pending) return
      pending = true
      const key = ++seq
      try {
        const full = !!event || Date.now() - lastFull >= 12000
        const r = await request('localOffers', { op: full ? 'list' : 'lookups' })
        if (!alive || key !== seq) return
        if (full) lastFull = Date.now()
        set((old) => {
          const next = full ? [...r.items] : r.items.concat(old.filter((x) => x.kind !== 'lookup'))
          next.sort(
            (a, b) =>
              Number(!!b.question) - Number(!!a.question) ||
              Number(b.kind === 'lookup') - Number(a.kind === 'lookup') ||
              b.at - a.at,
          )
          return old.length === next.length && old.every((x, i) => x.id === next[i].id) ? old : next
        })
      } catch {
        /* The local inbox is optional on previous gateways. */
      } finally {
        if (key === seq) pending = false
      }
    }
    refresh()
    const timer = setInterval(refresh, 3000)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('kude-offers', refresh)
    return () => {
      alive = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('kude-offers', refresh)
    }
  }, [request, demo])
  return items
}
function recommend(row, items) {
  const clean = (s) =>
    s
      .toLowerCase()
      .replace(/\.(md|txt)$/, '')
      .replace(/[\s\p{P}]/gu, '')
  const words = (s) => {
    const v = clean(s)
    return new Set(Array.from(v.slice(1), (_, i) => v.slice(i, i + 2)))
  }
  const terms = words(row.title)
  const ranked = items
    .map(({ path }) => {
      const tokens = words(path.split('/').pop())
      const common = [...terms].filter((t) => tokens.has(t)).length
      return { path, score: (2 * common) / (tokens.size + terms.size || 1) }
    })
    .sort((a, b) => b.score - a.score)
  const related = ranked.find((r) => r.score >= 0.38)
  const proposed = row.folder
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..' && !s.includes('\\'))
    .join('/')
  const folder = proposed
  const title = row.title.replace(/[\\/]/g, ' ').trim()
  return { path: folder ? folder + '/' + title : title, related: related?.path }
}
export function LocalOffers() {
  const { offers, project, projects, modal, relay, refresh } = useApp()
  const [id, select] = useState(modal.id)
  const row = offers.find((x) => x.id === id) || offers[0]
  useEffect(() => {
    if (row && !id) select(row.id)
  }, [row, id])
  // Offers can arrive before the project list refresh (e.g. a project was just created).
  useEffect(() => {
    if (row?.id) void refresh()
  }, [row?.id, refresh])
  const looking = row?.kind === 'lookup'
  return (
    <Modal
      title={row?.question ? '确认发到讨论' : looking ? '资料请求' : '待整理成果'}
      icon={row?.question ? MessagesSquare : looking ? BookOpen : LockKeyhole}
      wide
    >
      <div className="modalBody offerPane">
        {!row ? (
          <p>暂时没有待整理成果。</p>
        ) : (
          <>
            {offers.length > 1 && (
              <div className="offerTabs">
                {offers.map((r) => (
                  <button
                    type="button"
                    key={r.id}
                    aria-pressed={r === row}
                    onClick={() => select(r.id)}
                    className="ell"
                  >
                    {r.kind === 'lookup' ? (r.purpose || r.host) + ' · ' : ''}
                    {r.title}
                  </button>
                ))}
              </div>
            )}
            {row.question ? (
              <AskOnce key={project.id + row.id} row={row} />
            ) : looking ? (
              <Lookup key={row.id} row={row} returning={modal.returning && row.id === modal.id} />
            ) : (
              <OfferReview
                key={row.id}
                row={row}
                project={project}
                projects={projects.filter((p) => !p.demo)}
                blocked={relay.status === 'unauthorized' || relay.replaced}
                returning={modal.returning && row.id === modal.id}
              />
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
function OfferReview({ row, projects, project, blocked, returning }) {
  const { open, enter, toast, close, offers, request, relay, allPlugins } = useApp()
  const exact = projects.filter((p) => p.name.toLowerCase() === row.project.toLowerCase())
  const match = exact.length
    ? exact
    : projects.filter(
        (p) =>
          p.name.length > 1 &&
          (row.title + ' ' + row.folder + ' ' + row.reason).toLowerCase().includes(p.name.toLowerCase()),
      )
  const suggested = match.length === 1 ? match[0] : null
  const [selection, choose] = useState(returning ? project.id : null)
  const target =
    selection ?? (row.project ? (exact.length === 1 ? exact[0].id : '') : suggested?.id || project.id)
  const [original, raw] = useState(false)
  const [confirm, discard] = useState(false)
  const [busy, pending] = useState(false)
  const current = target === project.id
  const preview = useQuery('localOffers', { op: 'read', id: row.id })
  const list = useQuery(current && !blocked ? 'library' : null, { op: 'list' })
  const { path, related } = recommend(
    row,
    (list.data?.items || []).filter((f) => !f.readOnly),
  )
  const matchPath = current && list.data?.items.find((x) => x.path === path)
  const collision = matchPath && !matchPath.readOnly
  function next(appendTo) {
    if (!current) return enter(target, { offer: row.id })
    open('document', {
      local: relay.status === 'local',
      offer: row,
      copyTitle: path,
      note: preview.data.content,
      appendTo,
    })
  }
  const local = relay.status === 'local'
  const caution = !local && sharingCaution([row.title, row.reason, path, preview.data?.content].join(' '))
  const quick =
    !caution &&
    current &&
    !blocked &&
    !list.loading &&
    list.data &&
    !matchPath &&
    !related &&
    !row.base &&
    preview.data &&
    path.length <= 200 &&
    path.split('/').every((s) => s.trim() === s && !!s && s !== '.' && s !== '..') &&
    !/[\\/]/.test(row.title)
  async function saveNow() {
    if (busy || !quick) return
    pending(true)
    try {
      await request('localOffers', { op: 'read', id: row.id })
      await request('library', {
        op: 'save',
        expectedTeam: !local,
        path,
        base: 0,
        content: preview.data.content,
      })
      await request('localOffers', { op: 'dismiss', id: row.id }).catch(() =>
        toast('已保存。待整理列表未刷新，请勿重复共享。', true),
      )
      window.dispatchEvent(new Event('kude-offers'))
      window.dispatchEvent(new CustomEvent('kude-doc', { detail: { path, project: project.id } }))
      if (offers.length === 1) close()
      toast((local ? '已保存到本机' : '已共享给全项目') + ' · ' + path)
    } catch (e) {
      toast(e.message, true)
    } finally {
      pending(false)
    }
  }
  async function dismiss() {
    if (!confirm) return discard(true)
    pending(true)
    try {
      await request('localOffers', { op: 'dismiss', id: row.id })
      window.dispatchEvent(new Event('kude-offers'))
      if (offers.length === 1) close()
    } catch (e) {
      toast(e.message, true)
    } finally {
      pending(false)
    }
  }
  return (
    <>
      <div className="offerInfo">
        <LockKeyhole size={14} />
        仅本机可见<span>·</span>
        {allPlugins.find((p) => p.id === row.host)?.label || row.host}
        <span>·</span>
        {pretty(row.at)}
        <span className="grow" />
        <button type="button" className="link" onClick={() => raw(!original)}>
          {original ? '查看预览' : '查看原文'}
        </button>
      </div>
      <div className="offerText">
        <h2>{row.title}</h2>
        {row.reason && <p>{row.reason}</p>}
        {preview.loading ? (
          <Busy />
        ) : preview.error ? (
          <p role="alert">{preview.error}</p>
        ) : original ? (
          <pre className="offerOriginal">{preview.data.content}</pre>
        ) : (
          <Markdown content={preview.data.content} />
        )}
      </div>
      <div className="offerTo">
        <label>
          保存到
          <select aria-label="选择项目" value={target} onChange={(e) => choose(e.target.value)}>
            {!target && (
              <option disabled value="">
                请核对目标项目
              </option>
            )}
            {projects.map((p) => (
              <option value={p.id} key={p.id}>
                {p.name}
                {p.id === suggested?.id ? ' · 推荐' : p.id === project.id ? ' · 当前项目' : ''}
              </option>
            ))}
          </select>
        </label>
        {current && !blocked && (
          <div className="offerSource">
            <FolderOpen size={15} />
            <span>{path}</span>
          </div>
        )}
        {current && !blocked && (
          <small>{local ? '仅本机项目可见' : '保存后，全项目成员及接入的会话可查阅。'}</small>
        )}
        {current && caution && (
          <small className="shareCaution" role="status">
            <LockKeyhole size={14} />
            内容标有分享限制，请先检查再共享。
          </small>
        )}
        {row.base && current && matchPath?.version !== row.base && (
          <p role="alert">
            会话参考的是 v{row.base}。
            {matchPath
              ? '当前已是 v' + matchPath.version + '，请对照最新内容，避免覆盖后续修改。'
              : '当前目录找不到原件，请核对项目和位置。'}
          </p>
        )}
        {matchPath?.readOnly && <span>同名文件来自只读目录，下一步请修改标题。</span>}
        {collision && <span>已有同名文档。可以对比修订、补充内容或改名另存。</span>}
        {current && blocked && <p role="alert">当前项目不可用，请选择其他项目。</p>}
        {current && list.error && <p role="alert">{list.error}</p>}
        {current && related && !collision && (
          <button type="button" className="link" onClick={() => next(related)} disabled={!preview.data}>
            补充到相似文档「{related}」
          </button>
        )}
      </div>
      <div className="row offerActions">
        <button type="button" className="link" disabled={busy} onClick={dismiss}>
          {confirm ? '确认移除本机副本' : '忽略'}
        </button>
        <div className="grow" />
        <button
          type="button"
          className={quick ? 'btn' : 'btn primary'}
          disabled={
            !target || busy || !preview.data || (current && (blocked || list.loading || !!list.error))
          }
          onClick={() => next(collision ? path : '')}
        >
          {current
            ? collision
              ? '核对已有文档'
              : caution
                ? '检查并编辑'
                : quick
                  ? '编辑'
                  : '编辑并确认'
            : '切换到所选项目'}
          {!quick && <ChevronRight size={15} />}
        </button>
        {quick && (
          <button type="button" className="btn primary" disabled={busy} onClick={saveNow}>
            {local ? '直接保存到本机' : '共享到项目'}
          </button>
        )}
      </div>
    </>
  )
}

async function readImport(file) {
  const path = file.name
  const binary = /\.(png|jpe?g|pdf)$/i.test(path)
  if (file.size > (binary ? 1048576 : 49152) || !file.size) throw Error()
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (binary) {
    const is = (...signature) => signature.every((v, i) => bytes[i] === v)
    const mediaType =
      /\.png$/i.test(path) && is(137, 80, 78, 71, 13, 10, 26, 10)
        ? 'image/png'
        : /\.jpe?g$/i.test(path) && is(255, 216, 255)
          ? 'image/jpeg'
          : /\.pdf$/i.test(path) && is(37, 80, 68, 70, 45)
            ? 'application/pdf'
            : ''
    if (!mediaType) throw Error()
    let data = ''
    for (let i = 0; i < bytes.length; i += 8192) data += String.fromCharCode(...bytes.subarray(i, i + 8192))
    return { path, asset: btoa(data), mediaType, bytes: file.size, content: path.replace(/\.[^.]+$/, '') }
  }
  if (!/\.(md|txt|csv)$/i.test(path)) throw Error()
  const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (content.includes('\0')) throw Error()
  return { path, content }
}
function AssetPreview({ doc }) {
  const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'application/pdf': 'pdf' }[doc.mediaType]
  if (!doc.asset || !['png', 'jpg', 'pdf'].includes(ext) || !/^[A-Za-z0-9+/]+=*$/.test(doc.asset)) return null
  const uri = 'data:' + doc.mediaType + ';base64,' + doc.asset
  const file =
    doc.path
      .split('/')
      .pop()
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9\p{L} ._-]/gu, '_') +
    '.' +
    ext
  return (
    <div className="assetPreview">
      {ext !== 'pdf' && <img src={uri} alt={file} />}
      <div className="row">
        <FileText size={15} />
        <bdi className="ell">{file}</bdi>
        <small>{Math.ceil(doc.bytes / 1024)} KB</small>
        <div className="grow" />
        <a className="btn sm" href={uri} download={file}>
          下载原件
        </a>
      </div>
    </div>
  )
}
function csvRows(text) {
  const rows = [],
    row = []
  let quote = false,
    cell = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      if (quote && text[i + 1] === '"') {
        cell += '"'
        i++
      } else quote = !quote
    } else if (!quote && (c === ',' || c === '\n' || c === '\r')) {
      row.push(cell)
      cell = ''
      if (row.length > 64) return null
      if (c !== ',') {
        if (c === '\r' && text[i + 1] === '\n') i++
        rows.push(row.splice(0))
        if (rows.length > 300) return null
      }
    } else cell += c
  }
  if (quote) return null
  if (cell || row.length) rows.push([...row, cell])
  return rows
}
function DocumentContent({ doc, query }) {
  const table = /\.csv$/i.test(doc.path) ? csvRows(doc.content) : null
  return (
    <>
      <AssetPreview doc={doc} />
      {table ? (
        <div className="assetTable">
          <table>
            <tbody>
              {table.map((row, i) => (
                <tr key={i}>
                  {row.map((s, j) => {
                    const Cell = i === 0 ? 'th' : 'td'
                    return (
                      <Cell key={j}>
                        <Hit text={s} query={query} />
                      </Cell>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Markdown content={doc.content} query={query} />
      )}
    </>
  )
}

function AskOnce({ row }) {
  const { project, projects, spaces, me, agents, relay, allPlugins, request, close, toast, enter } = useApp()
  const [sid, select] = useState(spaces.length === 1 ? spaces[0].id : '')
  const [to, pick] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, error] = useState('')
  const room = spaces.find((s) => s.id === sid)
  const audience = useAudience(sid)
  const options = agents.filter(
    (a) => a.id !== me.id && !a.sample && !a.paused && !a.removed && a.spaceIds.includes(sid),
  )
  const target = options.find((a) => a.id === to)
  const choices = projects.filter((p) => !p.demo)
  const host = allPlugins.find((p) => p.id === row.host)?.label || row.host
  const blocked = relay.status === 'unauthorized' || relay.replaced || !audience.key || !target || !room
  async function finish(post) {
    setBusy(true)
    error('')
    try {
      await request(
        'localOffers',
        post
          ? {
              op: 'askOnce',
              id: row.id,
              projectName: project.name,
              owner: project.owner,
              spaceId: sid,
              spaceName: room.name,
              expectedAudience: audience.key,
              target: recipientSnapshot(target),
              body: row.question,
            }
          : { op: 'dismiss', id: row.id },
      )
      window.dispatchEvent(new Event('kude-offers'))
      close()
      toast(post ? '已发送。原会话可取回指定对象的首次回复。' : '已取消，没有发送')
    } catch (e) {
      error(e.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="readerOptions">
      <h3 className="row">
        <HostGlyph id={row.host} size={18} /> {host} 拟了一条给「{row.title}」的问题
      </h3>
      {row.project && <small>会话建议的项目 · {row.project}</small>}
      <div className="askTargets">
        <label>
          项目
          <select
            value={project.id}
            disabled={busy}
            onChange={(e) => enter(e.target.value, { offer: row.id })}
          >
            {choices.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          空间
          <select
            value={sid}
            disabled={busy}
            onChange={(e) => {
              select(e.target.value)
              pick('')
            }}
          >
            <option value="">选择讨论空间</option>
            {spaces.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          提醒谁
          <select value={to} disabled={!room || busy} onChange={(e) => pick(e.target.value)}>
            <option value="">{room && !options.length ? '没有其他参与者' : '选择成员或会话'}</option>
            {options.map((a) => (
              <option key={a.id} value={a.id}>
                {human(a)
                  ? a.displayName || a.name
                  : (a.local ? '我' : a.owner || '成员') + '的' + (a.displayName || a.name)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="askPreview">
        <div className="row">
          <ParticipantAvatar a={me} compact />
          <b>{me.displayName || project.owner}</b>
          <small>
            {room ? '发到 # ' + room.name + ' · 另有 ' + audience.ids.length + ' 位参与者可见' : '空间内公开'}
          </small>
        </div>
        <div>
          {target && (
            <b>
              @<ActorName actor={target} />{' '}
            </b>
          )}
          {row.question}
        </div>
      </div>
      <small>
        原会话不会加入讨论。{new Date(row.at + 600000).toLocaleTimeString('zh-CN')}{' '}
        前可取回对方的第一条直接回复，后续消息留在 Kude。
      </small>
      {problem && <p role="alert">{problem}</p>}
      <div className="row">
        <button className="link" disabled={busy} onClick={() => finish(false)}>
          取消发送
        </button>
        <div className="grow" />
        <button type="button" className="btn primary" disabled={busy || blocked} onClick={() => finish(true)}>
          以我的名义发送一次
        </button>
      </div>
    </div>
  )
}
function Lookup({ row, returning }) {
  const { project, projects, relay, allPlugins, toast, enter, request, close, offers } = useApp()
  const choices = projects.filter((p) => !p.demo)
  const match = choices.filter((p) => p.name === row.project)
  const [pickedProject, choose] = useState(returning ? project.id : null)
  const dest = pickedProject ?? (!row.project ? project.id : match.length === 1 ? match[0].id : '')
  const current = dest === project.id
  const blocked = relay.status === 'unauthorized' || relay.replaced
  const [key, search] = useState('')
  const [original, raw] = useState(false)
  const [path, select] = useState(null)
  const [busy, setBusy] = useState(false)
  const [problem, error] = useState('')
  const list = useQuery(current && !blocked ? 'library' : null, { op: 'list' })
  const doc = useQuery(current && !blocked && path ? 'library' : null, {
    op: 'read',
    path,
    version: row.version ?? undefined,
    metadataOnly: true,
  })
  const options = (list.data?.items || []).filter((r) => !row.version || r.path === row.title.trim())
  const preferred = recommend({ ...row, folder: '' }, options).related
  useEffect(() => {
    if (!list.data || path !== null || !current) return
    const normalize = (s) =>
      s
        .toLowerCase()
        .replace(/\.(?:md|txt|csv)$/i, '')
        .trim()
    const exact = options.filter((item) =>
      [item.path, item.path.split('/').pop()].some((v) => normalize(v) === normalize(row.title)),
    )
    select(exact.length === 1 ? exact[0].path : '')
  }, [path, current, list.data, row.title])
  const q = key.trim().toLowerCase()
  const filtered = options
    .filter((r) => r.path.toLowerCase().includes(q))
    .sort((a, b) => Number(b.path === preferred) - Number(a.path === preferred))
  const host = allPlugins.find((p) => p.id === row.host)?.label || row.host
  const wrongVersion = !!(row.version && doc.data && doc.data.version !== row.version)
  const selected = wrongVersion ? null : doc.data
  async function respond(allow) {
    if (busy) return
    setBusy(true)
    error('')
    try {
      if (allow) {
        if (!current || blocked || !selected || selected.path !== path) throw Error('请重新选择资料')
        const latest = await request('library', {
          op: 'read',
          path,
          metadataOnly: true,
          version: row.version ?? undefined,
        })
        if (latest.version !== selected.version || latest.content !== selected.content) {
          select('')
          throw Error('这份资料刚刚有更新，请重新选择并核对。')
        }
        await request('localOffers', {
          op: 'grant',
          id: row.id,
          snapshot: { project: project.name, path, version: selected.version, content: selected.content },
        })
      } else await request('localOffers', { op: 'dismiss', id: row.id })
      window.dispatchEvent(new Event('kude-offers'))
      if (offers.length === 1) close()
      toast(allow ? '已允许 ' + host + ' 读取这份资料一次' : '已拒绝查阅')
    } catch (e) {
      error(e.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <div className="lookupHeading">
        <div>
          <h2 className="lookupNeed">
            {host} 想查阅「{row.title}」{row.version ? ' v' + row.version : ''}
          </h2>
          <small>
            {row.purpose ? row.purpose + ' · ' : '仅本次有效 · '}
            {new Date(row.at + 600000).toLocaleTimeString('zh-CN', {
              hour: '2-digit',
              minute: '2-digit',
            })}{' '}
            到期
          </small>
        </div>
        <div className="grow" />
        <label>
          <FolderOpen size={15} />
          <select
            disabled={busy}
            aria-label="查阅项目"
            value={dest}
            onChange={(e) => {
              choose(e.target.value)
              select(null)
              search('')
              error('')
            }}
          >
            {!dest && (
              <option disabled value="">
                请核对目标项目
              </option>
            )}
            {choices.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {current &&
        (blocked ? (
          <p role="alert">当前项目暂不可用，请换个项目。</p>
        ) : list.error ? (
          <p role="alert">{list.error}</p>
        ) : list.loading ? (
          <Busy />
        ) : path ? (
          <div className="lookupRead">
            <div className="lookupToolbar">
              <FileText size={15} />
              <b className="ell grow" title={path}>
                {path}
              </b>
              <small>{selected ? 'v' + selected.version : ''}</small>
              <button className="link" disabled={busy} onClick={() => raw(!original)}>
                {original ? '预览' : '原文'}
              </button>
              {!row.version && (
                <button
                  className="btn sm"
                  disabled={busy}
                  onClick={() => {
                    select('')
                    error('')
                  }}
                >
                  换一份
                </button>
              )}
            </div>
            {wrongVersion ? (
              <p role="alert">无法取得引用的版本。未向会话提供其他版本。</p>
            ) : doc.error ? (
              <p role="alert">{doc.error}</p>
            ) : !selected ? (
              <Busy />
            ) : original ? (
              <pre>{selected.content}</pre>
            ) : (
              <Markdown content={selected.content} />
            )}
          </div>
        ) : (
          <div className="lookupFiles">
            <input
              type="search"
              aria-label="在资料库中选择"
              placeholder="按标题或目录查找"
              value={key}
              onChange={(e) => search(e.target.value)}
            />
            {filtered.slice(0, 60).map((r) => (
              <button
                key={r.path}
                type="button"
                onClick={() => {
                  select(r.path)
                  error('')
                }}
              >
                <FileText size={15} />
                <span className="ell grow">{r.path}</span>
                {preferred === r.path && <small>标题相关</small>}
                <small>v{r.version}</small>
                <ChevronRight size={14} />
              </button>
            ))}
            {!filtered.length && (
              <p>
                {q
                  ? '没有匹配的文档'
                  : row.version
                    ? '此项目中找不到引用的路径，请核对项目。'
                    : '这个项目还没有资料'}
              </p>
            )}
            {filtered.length > 60 && <small>仅显示前 60 份，请输入关键词缩小范围。</small>}
          </div>
        ))}
      <small className="lookupScope">
        <LockKeyhole size={14} />
        只提供这份资料的项目名、路径和正文。会话可保留内容，不会加入项目。
      </small>
      {current && !blocked && (
        <small>经常使用 {host}？可在「资料库 → 查阅权限」允许它从任意目录读取本项目资料。</small>
      )}
      {problem && <p role="alert">{problem}</p>}
      <div className="row offerActions">
        <button type="button" className="link" onClick={() => respond(false)} disabled={busy}>
          拒绝
        </button>
        <div className="grow" />
        {current ? (
          <button
            type="button"
            className="btn primary"
            disabled={busy || blocked || !selected}
            onClick={() => respond(true)}
          >
            允许查阅一次
          </button>
        ) : (
          <button
            type="button"
            className="btn primary"
            disabled={busy || !dest}
            onClick={() => enter(dest, { offer: row.id })}
          >
            切换到所选项目
          </button>
        )}
      </div>
    </>
  )
}
