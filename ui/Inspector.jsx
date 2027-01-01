import { ActorName, ParticipantAvatar } from './Participant'
import { LibraryRecents } from './Documents'
import React, { useState } from 'react'
import {
  ArrowUpRight,
  BookOpen,
  Users,
  ArrowRightLeft,
  Bell,
  BellRing,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  LockKeyhole,
  MessageCircle,
  Plus,
  X,
} from 'lucide-react'
import { FileIcon, stepButtons, IconButton, useApp, noticeLabel, rosterPresence, status } from './kit'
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
  const { open, actor, relay, go, space } = useApp()
  const [expanded, show] = useState(false)
  if (!sessions.length || relay.status === 'unauthorized') return null
  return (
    <Folder title="会话记录">
      <button
        type="button"
        className="inspectorLink"
        onClick={() => go('activity', undefined, { spaceId: space.id })}
      >
        查看本空间动态 <ArrowUpRight size={13} />
      </button>
      {sessions.slice(0, expanded ? sessions.length : 3).map((a) => (
        <button
          type="button"
          key={a.id}
          className="inspectorLink sessionActivity"
          onClick={() => open('agent', { id: a.id, activity: true })}
          aria-label={'查看' + (actor[a.id]?.displayName || a.name) + '的查阅与联系'}
        >
          <ParticipantAvatar a={a} compact />
          <span className="ell grow">
            <ActorName actor={actor[a.id] || a} />
          </span>
          {a.role && <small className="ell">{a.role}</small>}
          <ChevronRight size={13} />
        </button>
      ))}
      {sessions.length > 3 && (
        <button className="inspectorLink" aria-expanded={expanded} onClick={() => show(!expanded)}>
          {expanded ? '收起会话' : '查看全部 ' + sessions.length + ' 个会话'}
        </button>
      )}
    </Folder>
  )
}

export function proposalChanges(diff = '') {
  const lines = diff.split('\n')
  const start = lines.findIndex((line) => line.startsWith('@@'))
  return start === -1 ? [] : lines.slice(start + 1).filter((line) => /^[+-]/.test(line))
}

export function Inspector({ bots, members = [], close, drawer, view, setView, askAgent, inviteMember }) {
  const { agents, actor, space, open, go, relay, me, appearance } = useApp()
  const own = participants(agents, space.id)
  const people = view === 'people'
  const back = () => setView('files')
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
            成员与会话 <small>{bots.length + members.length}</small>
          </button>
        </div>
        <IconButton title="收起空间详情" onClick={close}>
          <X size={15} />
        </IconButton>
      </div>
      {people ? (
        <div className="inspectScroll peopleList">
          <div className="row">
            <b>成员</b>
            <small className="grow">{members.length}</small>
            {inviteMember && (
              <button type="button" className="btn sm" onClick={inviteMember}>
                <Plus size={13} />
                {relay.status === 'local' || relay.admin ? '邀请成员' : '邀请方式'}
              </button>
            )}
          </div>
          {members.map((a) => (
            <div className="rosterEntry" key={a.id}>
              <span className="roster">
                <ParticipantAvatar a={a} compact />
                <b className="ell grow">{actor[a.id]?.displayName || a.name}</b>
                {a.id === me.id && <small>我</small>}
              </span>
              {a.id !== me.id && !a.sample && (
                <IconButton
                  title={'私聊 ' + (actor[a.id]?.displayName || a.name)}
                  onClick={() => askAgent(a.id)}
                >
                  <MessageCircle size={15} />
                </IconButton>
              )}
            </div>
          ))}
          {!!space.memberIds?.length && (
            <p className="rosterScope">此空间只对创建时选择的成员开放。要与其他成员讨论，请新建空间。</p>
          )}
          <div className="row">
            <b>Agent 会话</b>
            <small className="grow">{rosterPresence(bots)}</small>
            <button className="btn sm" onClick={() => open('addAgent', { spaceId: space.id })}>
              <Plus size={13} />
              接入 Agent
            </button>
          </div>
          {bots.map((a) => (
            <div key={a.id} className="rosterEntry">
              <button
                className="roster"
                onClick={() => open('agent', { id: a.id })}
                title={[actor[a.id]?.displayName || a.name, a.role].filter(Boolean).join(' · ')}
              >
                <ParticipantAvatar a={a} compact />
                <span className="stack ell grow">
                  <b className="ell">
                    <ActorName actor={actor[a.id] || a} />
                  </b>
                  {a.role && <small className="ell">{a.role}</small>}
                </span>
                <small className={!a.sample && a.online && !a.paused ? 'live' : ''}>{status(a)}</small>
              </button>
              {a.local && a.live && a.online && !a.paused && (
                <IconButton
                  title={['消息提醒', a.displayName || a.name, noticeLabel(a.live)]
                    .filter(Boolean)
                    .join(' · ')}
                  onClick={() => open('agent', { notice: true, id: a.id, spaceId: space.id })}
                >
                  {noticeLabel(a.live) ? <BellRing size={15} color="var(--amber)" /> : <Bell size={15} />}
                </IconButton>
              )}
              {!a.sample && (
                <IconButton
                  title={'私聊 ' + (actor[a.id]?.displayName || a.name)}
                  onClick={() => askAgent(a.id)}
                >
                  <MessageCircle size={15} />
                </IconButton>
              )}
            </div>
          ))}
          {own.length > 0 && relay.status !== 'unauthorized' && (
            <button className="inspectorLink" onClick={() => open('taskTransfer', { spaceId: space.id })}>
              交接任务 <ClipboardList size={13} />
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
                      const user = relay.members?.find((m) => (m.identityId || m.id) === id)
                      if (!user) return '项目成员'
                      if (
                        id ===
                        (relay.members?.find((m) => m.id === relay.memberId)?.identityId || relay.memberId)
                      )
                        return user.owner + '（我）'
                      return relay.members.some(
                        (m) => (m.identityId || m.id) !== id && m.owner === user.owner,
                      )
                        ? user.owner + '（' + id.slice(-8) + '）'
                        : user.owner
                    })
                    .join('、')}{' '}
                  参与
                </p>
              )}
            </Folder>
          )}
          <LibraryRecents key={space.id} space={space} />
          <SessionActivity sessions={own} />
        </div>
      )}
      <button className="repoSummary" title="打开资料库" onClick={() => go('library')}>
        <FileIcon path="doc.md" />
        <span className="ell">资料库</span>
        <span className="grow" />
        <ArrowUpRight size={13} />
      </button>
    </aside>
  )
}
