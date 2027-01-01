import React, { useState } from 'react'
import {
  ArrowUpRight,
  BookOpen,
  MessagesSquare,
  Reply,
  Clock3,
  CheckCheck,
  ChevronRight,
  Eye,
  FilePlus2,
  FileText,
  FolderOpen,
  Hash,
  LockKeyhole,
  UsersRound,
  Upload,
  ArrowRight,
  Layers3,
  Plus,
  FilePenLine,
  RefreshCw,
} from 'lucide-react'
import { useApp, useQuery, pretty, IconButton, human, stepButtons } from './kit'
import { useLibrary } from './Documents'
import './home.css'

import { StarButton, useStars } from './Stars'
import { uniqueMembers } from './Identity'

// Show one result per discussion. Delivery and read receipts are details,
// never separate events. Do not infer causation from a nearby document read.
export function collaborationHighlights(rows, actor, me) {
  const latest = new Set(rows.filter((r) => r.kind === 'reply').map((r) => r.messageId))
  const seen = new Set(),
    result = []
  const name = (id, label) => (id === me ? '你' : actor[id]?.displayName || label)
  for (const row of rows) {
    if (row.status === 'cancelled' || (row.kind === 'ask' && latest.has(row.answerId))) continue
    const file = !!row.path
    const peer = row.peerId
      ? name(row.peerId, row.peerName)
      : row.mentions?.length
        ? name(row.mentions[0].id, row.mentions[0].name)
        : row.spaceName
    const from = name(row.actorId, row.actorName)
    const key = file
      ? JSON.stringify([row.kind, row.actorId, row.path, row.spaceId])
      : row.parentId || row.messageId || row.key
    if (
      !from ||
      seen.has(key) ||
      (!file && !['ask', 'reply', 'decision'].includes(row.kind) && !row.mentions?.length)
    )
      continue
    seen.add(key)
    let route
    if (file) route = from + (row.kind === 'attachment' ? ' 查阅了附件' : ' 查阅了资料')
    else if (row.kind === 'decision') route = from + ' 发起了决策'
    else if (row.kind === 'ask')
      route = (row.actorId === me ? '' : from + ' ') + '向 ' + (peer || '空间') + ' 提问'
    else route = from + (row.kind === 'reply' ? ' 回复了' : ' 提到了') + (peer || '空间')
    const detail = file
      ? row.path
      : [
          row.spaceName,
          row.needsMe
            ? row.kind === 'decision'
              ? '等你决定'
              : '等你回复'
            : row.kind === 'reply'
              ? '查看回复'
              : row.waitingForId
                ? '等待回复'
                : row.reason,
        ]
          .filter(Boolean)
          .join(' · ')
    result.push({
      row,
      route,
      detail,
      Icon: file
        ? FileText
        : row.kind === 'decision'
          ? CheckCheck
          : row.waitingForId
            ? Clock3
            : row.kind === 'reply'
              ? Reply
              : MessagesSquare,
    })
    if (result.length === 3) break
  }
  return result
}
export function ProjectHome() {
  const {
    project,
    transfers,
    pendingDrafts,
    reviewDraft,
    go,
    open,
    agents,
    relay,
    spaces,
    pins = [],
    offers,
    revision,
    attention,
    decisions,
    actor,
    visitCollaboration,
    knowledge,
  } = useApp()
  const { items, error, refresh, loading } = useLibrary()
  const { paths } = useStars()
  const [favorites, filter] = useState(false)
  const local = relay.status === 'local'
  const directory = useQuery('overview', {}, [revision])
  const summaries = new Map((directory.data?.spaces || []).map((s) => [s.id, s]))
  const recent = useQuery(
    relay.status === 'unauthorized' ? null : 'collaboration',
    {},
    [project.id, revision, knowledge?.readsVersion, knowledge?.sourceId],
    [project.id, relay.status, knowledge?.sourceId, spaces.map((s) => s.id)],
  )
  const highlights = collaborationHighlights(recent.data?.items || [], actor, project.humanId)
  const rooms = spaces
    .map((s) => ({ ...s, summary: summaries.get(s.id) }))
    .sort(
      (a, b) =>
        Number(pins.includes(b.id)) - Number(pins.includes(a.id)) ||
        b.unread - a.unread ||
        (b.summary?.last?.at || 0) - (a.summary?.last?.at || 0),
    )
  const people = local ? 1 : uniqueMembers(relay.members).length
  const live = agents.filter((a) => !a.sample && !human(a) && !a.removed && !a.paused)
  const docs = new Map(items.map((d) => [d.path, d]))
  const saved = paths.map((p) => docs.get(p)).filter(Boolean)
  const entries = favorites ? saved : items
  const draft = pendingDrafts[0]
  const pending = offers.length || attention || draft || transfers.length
  const emptyLibrary = !loading && !error && !items.length
  return (
    <div className="projectScroll">
      <div className="projectHome">
        <header className="projectIntro">
          <div className="min0">
            <h1 title={project.name} className="ell">
              {project.name}
            </h1>
            <div className="projectFacts">
              <button onClick={() => go('library')}>
                <BookOpen size={14} />
                {(loading && !items.length) || error ? '资料库' : items.length + ' 份资料'}
              </button>
              <button onClick={() => go('overview', undefined, { directory: true })}>
                <Layers3 size={14} />
                {rooms.length} 个空间
              </button>
              {!!people && (
                <button onClick={() => go('agents')}>
                  <UsersRound size={14} />
                  {people} 位成员
                </button>
              )}
              <button onClick={() => go('agents')}>
                {live.some((a) => a.online) && <span className="dot" />}
                {live.filter((a) => a.online).length} 个会话在线
              </button>
            </div>
          </div>
        </header>
        {!!pending && (
          <section className="homeFollow" aria-label="需要我处理">
            {transfers.map(([id, x]) => (
              <button
                key={id}
                onClick={() => open('taskTransfer', { source: id, spaceId: actor[id].spaceIds[0] })}
              >
                <ArrowRight size={15} />
                <strong>{x.id ? '确认交接' : '继续交接'}</strong>
                <span className="ell">{actor[id].name}</span>
                <ChevronRight size={14} />
              </button>
            ))}
            {!!offers.length && (
              <button onClick={() => open('offers', { id: offers[0].id })}>
                <LockKeyhole size={15} />
                <strong>
                  {offers[0].question
                    ? '确认提问'
                    : offers[0].kind === 'lookup'
                      ? '确认资料请求'
                      : '整理本机成果'}
                </strong>
                <span className="ell">仅你可见 · {offers.length} 项</span>
                <ChevronRight size={14} />
              </button>
            )}
            {draft && (
              <button onClick={() => reviewDraft(draft)}>
                <FilePenLine size={15} />
                <strong>查看会话草稿</strong>
                <span className="ell">{draft.path}</span>
                <ChevronRight size={14} />
              </button>
            )}
            {!!attention && (
              <button onClick={() => go('inbox')}>
                <CheckCheck size={15} />
                <strong>{decisions.length ? '有决定等你确认' : '查看待办'}</strong>
                <span className="ell">{attention} 项待处理</span>
                <ChevronRight size={14} />
              </button>
            )}
          </section>
        )}
        <div className="homeColumns">
          <section className="homeLibrary">
            <header>
              <button className="homeTitle" onClick={() => go('library')}>
                项目资料
                <ChevronRight size={15} />
              </button>
              <div className="grow" />
              {!emptyLibrary && (
                <IconButton title="导入本机文档" onClick={() => open('document', { local, importing: true })}>
                  <Upload size={15} />
                </IconButton>
              )}
              <IconButton title="新建文档" onClick={() => open('document', { local })}>
                <FilePlus2 size={15} />
              </IconButton>
            </header>
            {!!items.length && (
              <div className="homeFilter" role="group" aria-label="资料视图" onKeyDown={stepButtons}>
                <button aria-pressed={!favorites} onClick={() => filter(false)}>
                  最近更新
                </button>
                <button aria-pressed={favorites} onClick={() => filter(true)}>
                  我的收藏 {saved.length || ''}
                </button>
              </div>
            )}
            {error ? (
              <button className="link" title={error} onClick={refresh}>
                <RefreshCw size={14} />
                重新加载资料
              </button>
            ) : !items.length && loading ? (
              <p role="status">正在加载资料…</p>
            ) : !items.length ? (
              <div className="homeEmpty">
                <FolderOpen size={25} />
                <strong>添加项目资料</strong>
                <p>
                  从本机导入文档，或让会话整理一份草稿。{local ? '资料保存在本机。' : '确认后再共享给团队。'}
                </p>
                <button className="btn" onClick={() => open('document', { local, importing: true })}>
                  <Upload size={14} />
                  导入文档
                </button>
                <button className="link" onClick={() => open('materialHelp')}>
                  从会话整理
                  <ArrowUpRight size={13} />
                </button>
              </div>
            ) : !entries.length ? (
              <p className="homeHint">在文档上点星标，常用资料就会出现在这里。</p>
            ) : (
              <>
                {entries.slice(0, 7).map((d) => (
                  <div className="homeAsset" key={d.path}>
                    <button
                      title={d.path}
                      aria-keyshortcuts="Space"
                      onKeyDown={(e) => {
                        if (e.key === ' ' && !e.repeat) {
                          e.preventDefault()
                          open('readDocument', { path: d.path })
                        }
                      }}
                      onClick={() => go('library', undefined, { path: d.path })}
                    >
                      <FileText size={17} />
                      <span className="min0">
                        <strong className="ell">{d.path.split('/').pop()}</strong>
                        <small className="ell">
                          {[d.path.split('/').slice(0, -1).join('/'), d.author].filter(Boolean).join(' · ') ||
                            '资料库'}
                        </small>
                      </span>
                      <time>{pretty(d.updated)}</time>
                    </button>
                    <IconButton
                      className="quickRead"
                      title="快速预览 · 空格"
                      onClick={() => open('readDocument', { path: d.path })}
                    >
                      <Eye size={15} />
                    </IconButton>
                    <StarButton path={d.path} />
                  </div>
                ))}
                {entries.length > 7 && (
                  <button className="link homeMore" onClick={() => go('library', undefined, { favorites })}>
                    查看全部 {entries.length} 份<ArrowRight size={13} />
                  </button>
                )}
              </>
            )}
          </section>
          <div className="projectSide">
            <section>
              <header>
                <button className="homeTitle" onClick={() => go('overview', undefined, { directory: true })}>
                  协作空间
                  <ChevronRight size={15} />
                </button>
              </header>
              {rooms.slice(0, 5).map((s) => (
                <button className="homeRoom" key={s.id} onClick={() => go('room', s.id)}>
                  {s.memberIds?.length ? <LockKeyhole size={15} /> : <Hash size={15} />}
                  <span className="min0">
                    <strong className="ell">{s.name}</strong>
                    <small className="ell">{s.summary?.last?.excerpt || s.description || '开始讨论'}</small>
                  </span>
                  {s.unread > 0 ? <b>{s.unread}</b> : <ArrowUpRight size={14} />}
                </button>
              ))}
              {rooms.length > 5 && (
                <button
                  className="link homeMore"
                  onClick={() => go('overview', undefined, { directory: true })}
                >
                  全部空间
                  <ArrowRight size={13} />
                </button>
              )}
            </section>
            {!!highlights.length && (
              <section className="homeRecent" aria-label="最近协作">
                <header>
                  <button className="homeTitle" onClick={() => go('activity')}>
                    最近协作
                    <ChevronRight size={15} />
                  </button>
                </header>
                {highlights.map(({ row, route, detail, Icon }) => (
                  <button
                    className="homeRoom"
                    key={row.key}
                    onClick={() => visitCollaboration(row)}
                    title={route + ' · ' + detail}
                  >
                    <span className="recentIcon" data-kind={row.needsMe ? 'attention' : row.kind}>
                      <Icon size={14} />
                    </span>
                    <span className="min0">
                      <strong className="ell">{route}</strong>
                      <small className="ell">{detail}</small>
                    </span>
                    <time title={new Date(row.at).toLocaleString()}>
                      {new Date(row.at).toDateString() === new Date().toDateString()
                        ? new Date(row.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
                        : pretty(row.at)}
                    </time>
                  </button>
                ))}
              </section>
            )}
            <section className="projectTools">
              <header>
                <h2 className="homeTitle">常用操作</h2>
              </header>
              {!emptyLibrary && (
                <button onClick={() => open('materialHelp')}>
                  <FilePenLine size={15} />
                  从会话整理资料
                  <ChevronRight size={14} />
                </button>
              )}
              <button onClick={() => open('addAgent', { spaceId: rooms[0]?.id })} disabled={!rooms.length}>
                <Plus size={15} />
                接入本机会话
                <ChevronRight size={14} />
              </button>
              {live.some((a) => a.local && a.spaceIds.length === 1) && (
                <button onClick={() => open('taskTransfer')}>
                  <ArrowRight size={15} />
                  交接任务
                  <ChevronRight size={14} />
                </button>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  )
}
