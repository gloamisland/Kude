import React, { useState, useCallback, useSyncExternalStore } from 'react'
import { FilePenLine, Hash, MessageCircle, Paperclip, Search } from 'lucide-react'
import { CopyButton, Modal, useApp } from './kit'
import { checkUpdateWork } from './updateGuard.mjs'
import './messageDrafts.css'

// Keep only a count in navigation. The editor owns the window-local message
// maps. Neither draft bodies nor files go into search requests or navigation.
export function draftCountChanged(session) {
  checkUpdateWork()
  session.draftListeners?.forEach((notify) => notify())
}

export function DraftLink() {
  const { session, open, busy, relay } = useApp()
  const subscribe = useCallback(
    (notify) => {
      const listeners = (session.draftListeners ??= new Set())
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    [session],
  )
  const count = useSyncExternalStore(subscribe, () => session.drafts.size)
  if (!count || relay.status === 'unauthorized') return null
  return (
    <div className="navSection">
      <button
        className="navItem draftsLink"
        title="消息草稿"
        aria-label={'消息草稿 · ' + count + ' 条未发送'}
        onClick={() => open('messageDrafts')}
        disabled={busy}
      >
        <FilePenLine />
        <span>消息草稿</span>
        <span className="badge">{count}</span>
      </button>
    </div>
  )
}

function DraftRow({ item, confirming, confirm, discard }) {
  const { go, busy } = useApp()
  const { key, room, title, scope, text, file, unavailable, mentions } = item
  return (
    <article className="draftEntry">
      <div className="row">
        {item.private ? <MessageCircle size={14} /> : <Hash size={14} />}
        <b className="ell grow" title={title}>
          {title}
        </b>
        <small>{scope}</small>
      </div>
      {item.context && <small className="draftContext">{item.context}</small>}
      {text && <p dir="auto">{text}</p>}
      {file && (
        <details>
          <summary>
            <Paperclip size={13} /> {file.fileName}
          </summary>
          <pre dir="auto">{file.fileText}</pre>
        </details>
      )}
      {mentions && <small>提醒 {mentions}</small>}
      {unavailable && <small className="draftUnavailable">{unavailable}，可在这里保留或复制草稿。</small>}
      <div className="row wrap">
        {confirming ? (
          <>
            <span className="grow">{file ? '草稿和附件将一起移除。' : '丢弃后无法恢复。'}</span>
            <button type="button" className="btn sm" onClick={() => confirm(null)}>
              保留
            </button>
            <button type="button" className="btn sm danger" disabled={busy} onClick={() => discard(key)}>
              确认丢弃
            </button>
          </>
        ) : (
          <>
            <button type="button" className="link" disabled={busy} onClick={() => confirm(key)}>
              丢弃草稿
            </button>
            <span className="grow" />
            {text && <CopyButton text={text} title="复制草稿正文" />}
            {!unavailable && (
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                onClick={() => go('room', room.id, { draftId: key })}
              >
                继续编辑
              </button>
            )}
          </>
        )}
      </div>
    </article>
  )
}

export function MessageDrafts() {
  const { session, actor, spaces, unsent, busy, relay } = useApp()
  const [query, search] = useState('')
  const [confirming, confirm] = useState(null)
  if (relay.status === 'unauthorized')
    return (
      <Modal icon={FilePenLine} title="消息草稿">
        <p className="modalBody" role="alert">
          当前无法查看这个项目的消息草稿。
        </p>
      </Modal>
    )
  function discard(key) {
    if (busy || confirming !== key) return
    for (const map of [
      unsent,
      session.files,
      session.mentions,
      session.audiences,
      session.replyTips,
      session.sendAttempts,
    ])
      map.delete(key)
    confirm(null)
    if (!unsent.size) search('')
    draftCountChanged(session)
  }
  const words = query.trim().toLowerCase().split(/\s+/)
  const items = [...unsent]
    .reverse()
    .map(([key, text]) => {
      const [spaceId, to, root] = key.split(':')
      const room = spaces.find((s) => s.id === spaceId)
      const file = session.files.get(key)
      const saved = session.audiences.get(key)
      const contact = actor[to]
      const direct = to !== '*'
      const unavailable = !room
        ? '空间已不可用'
        : direct && (!contact?.spaceIds?.includes(spaceId) || contact.removed)
          ? '对方已离开'
          : ''
      const recipient = saved?.name || contact?.name || '原私聊对象'
      const local = !direct && !root && saved === ''
      const humanRecipient = saved?.host === 'Human' || contact?.host === 'Human'
      const displayId = humanRecipient ? contact?.memberId : to
      const duplicate =
        direct &&
        Object.values(actor).some(
          (a) => a.id !== to && a.name === recipient && a.spaceIds?.includes(spaceId) && !a.removed,
        )
      const title = direct ? recipient : room?.name || '原空间'
      const context = direct
        ? [
            '# ' + (room?.name || '原空间'),
            humanRecipient ? '成员' : '会话',
            (duplicate || unavailable) && displayId?.slice(-8),
          ]
            .filter(Boolean)
            .join(' · ')
        : ''
      const scope = root
        ? direct
          ? '私聊回复'
          : '讨论串回复'
        : direct
          ? '私聊'
          : local
            ? '笔记'
            : '空间消息'
      const mentions = session.mentions
        .get(key)
        ?.map((m) => '@' + m.name)
        .join('、')
      const index = [
        title,
        context,
        displayId?.slice(-8),
        scope,
        text,
        file?.fileName,
        saved?.owner,
        mentions,
      ]
        .join(' ')
        .toLowerCase()
      return {
        key,
        room,
        title,
        context,
        text,
        file,
        scope,
        mentions,
        unavailable,
        private: direct || local || !!room?.memberIds,
        index,
      }
    })
    .filter((item) => words.every((w) => item.index.includes(w)))
  return (
    <Modal title="消息草稿" className="draftManager" icon={FilePenLine}>
      <div className="modalBody">
        <p className="hint">仅在本窗口保留。刷新页面或关闭窗口后会清空。</p>
        {!!unsent.size && (
          <label className="row draftSearch">
            <Search size={15} />
            <input
              type="search"
              className="grow"
              value={query}
              aria-label="搜索消息草稿"
              placeholder="搜索空间、成员、会话、正文或附件名"
              onChange={(e) => {
                search(e.target.value)
                confirm(null)
              }}
            />
            <small>{items.length} 条</small>
          </label>
        )}
        {items.map((item) => (
          <DraftRow
            key={item.key}
            item={item}
            confirming={confirming === item.key}
            confirm={confirm}
            discard={discard}
          />
        ))}
        {!items.length && (
          <p role="status">{unsent.size ? '没有匹配的草稿。' : '本项目没有未发送的消息草稿。'}</p>
        )}
      </div>
    </Modal>
  )
}
