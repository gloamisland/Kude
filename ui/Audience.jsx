import { hostLabel } from './hostConfigs.mjs'
import React, { useState } from 'react'
import { Users, Search } from 'lucide-react'
import { Modal, human, status, useApp, useQuery } from './kit'
import { ActorName, ParticipantAvatar } from './Participant'

export function postAudience(agents, me, spaceId) {
  return agents
    .filter((a) => a.id !== me.id && !a.sample && a.spaceIds.includes(spaceId))
    .map((a) => a.id)
    .sort()
}

// A new post can use the current roster. For replies, only the gateway knows
// the original recipients and whether a queued delivery was cancelled.
export function useAudience(spaceId, rootId) {
  const { agents, me, messages, relay, offline } = useApp()
  const [attempt, retry] = useState(0)
  const roster = postAudience(agents, me, spaceId)
  const blocked = !!offline || relay.status === 'unauthorized'
  const lookup = useQuery(rootId && !blocked ? 'replyAudience' : null, { spaceId, id: rootId }, [
    attempt,
    rootId && roster,
    rootId && messages.find((m) => m.id === rootId)?.delivery,
  ])
  const ids = rootId ? lookup.data : roster
  const error = blocked ? '请先恢复项目连接。' : lookup.error
  const key = error || !ids ? null : ids.join(',')
  return {
    key,
    ids: ids || [],
    error,
    loading: !error && key === null,
    refresh: !blocked && lookup.error ? () => retry(attempt + 1) : null,
  }
}

function audienceChanges(original, ids) {
  const previous = new Set(original ? original.split(',') : [])
  const current = new Set(ids)
  return {
    added: ids.filter((id) => !previous.has(id)),
    removed: [...previous].filter((id) => !current.has(id)),
  }
}

export function AudienceChange({ original, ids }) {
  const { actor } = useApp()
  if (original === null) return '写草稿时还没连上讨论，请先确认谁能看到。'
  if (!original) return '这是你的私人笔记。确认分享范围前，只有你能看到。'
  if (!ids.length) return '原来的参与者都已离开。'
  const { added, removed } = audienceChanges(original, ids)
  if (added.length + removed.length === 1) {
    const a = actor[added[0] || removed[0]]
    if (a)
      return (
        <>
          {added.length ? '这条消息也会发给' : '这条消息将不再发给'}「<ActorName actor={a} />
          」。
        </>
      )
  }
  return (
    '参与者有变化，' +
    [added.length && '新增 ' + added.length + ' 位', removed.length && '减少 ' + removed.length + ' 位']
      .filter(Boolean)
      .join('，') +
    '。'
  )
}

export function AudienceDialog() {
  const { actor, modal, spaces, close, session, relay, allPlugins } = useApp()
  const { spaceId, rootId, draftId } = modal
  const space = spaces.find((s) => s.id === spaceId)
  const { key, ids, loading, error, refresh } = useAudience(spaceId, rootId)
  const [query, search] = useState('')
  const original = session.audiences.get(draftId)
  const changed = key !== null && original !== undefined && original !== key
  const { added, removed } = changed ? audienceChanges(original, ids) : { added: [], removed: [] }
  const members = ids.filter((id) => human(actor[id]))
  const sessions = ids.filter((id) => !human(actor[id]))
  const stale = relay.status !== 'local' && relay.status !== 'online'
  const deferred = (id) => actor[id]?.local === false && !actor[id].gatewayOnline
  const waiting = stale ? 0 : ids.filter(deferred).length
  const held = ids.filter((id) => actor[id]?.deliveryHold).length
  const delivery = (id) => {
    const a = actor[id]
    if (a?.local === false) {
      if (stale) return '状态未知'
      if (deferred(id)) return '设备离线'
    }
    return status(a)
  }
  const groups = [
    [original === '' ? '将分享给' : '新增参与者', added],
    ['不再收到', removed],
    ['成员', members.filter((id) => !added.includes(id))],
    ['会话', sessions.filter((id) => !added.includes(id))],
  ]
  const words = query.trim().toLowerCase().split(/\s+/)
  const rows = groups
    .map(([label, keys]) => [
      label,
      keys.filter((id) => {
        const a = actor[id]
        const info = [
          a?.name,
          a?.owner,
          a?.role,
          hostLabel(a, allPlugins),
          delivery(id),
          ((a && human(a) && a.memberId) || id).slice(-8),
          label,
        ]
          .join(' ')
          .toLowerCase()
        return words.every((w) => info.includes(w))
      }),
    ])
    .filter(([, keys]) => keys.length)
  const none = rootId && !ids.length
  const accept = () => {
    if (changed && !none && !query.trim()) session.audiences.set(draftId, key)
    close()
  }
  return (
    <Modal title="谁能看到这条消息" icon={Users} className="audienceDialog">
      <div className="modalBody">
        {error || !space ? (
          <p className="alert">
            {error || '空间已不可用'}{' '}
            {refresh && (
              <button type="button" className="link" onClick={refresh}>
                重新核对
              </button>
            )}
          </p>
        ) : loading ? (
          <p>正在核对原讨论…</p>
        ) : (
          <>
            <div className="row">
              <b className="ell grow" title={space.name}>
                # {space.name}
              </b>
              <span className="audienceTotal">
                {members.length} 位成员 · {sessions.length} 个会话
              </span>
            </div>
            {!changed && (
              <p className="hint">
                {rootId
                  ? '只有仍在空间里的原讨论参与者能看到回复。后来加入的人和会话看不到。'
                  : ids.length
                    ? '空间里的这些成员和会话都能看到。@ 只提醒你点名的对象。'
                    : '空间里只有你。笔记仅保存在这台电脑上。'}
              </p>
            )}
            {stale && <p className="alert">中继未连接，显示本机上次同步的名单。</p>}
            {held > 0 && (
              <p className="hint">有 {held} 位参与者暂时无法接收加密消息。给他们的消息会留在本机。</p>
            )}
            {waiting > 0 && (
              <p className="hint" role="status">
                有 {waiting} 位参与者的设备离线，双方都在线时会自动发送。
              </p>
            )}
            {changed && (
              <p className="alert" role="status">
                {original === ''
                  ? '原来的笔记仅自己可见。改为消息草稿后，仍需你点击发送。'
                  : '确认后会返回草稿，消息不会自动发送。'}
              </p>
            )}
            {none && <p className="alert">原讨论的其他参与者都已离开，无法继续回复。</p>}
            {!!(ids.length || removed.length) && (
              <>
                <label className="row audienceSearch">
                  <Search size={15} />
                  <input
                    type="search"
                    aria-label="筛选参与者"
                    placeholder="搜索成员、会话或职责"
                    value={query}
                    onChange={(e) => search(e.target.value)}
                  />
                </label>
                <div className="audienceList">
                  {rows.map(([label, keys]) => (
                    <section key={label} aria-label={label}>
                      <h3>
                        {label} · {keys.length}
                      </h3>
                      {keys.map((id) => {
                        const a = actor[id]
                        return (
                          <div key={id} className="row audienceRow">
                            <ParticipantAvatar a={a} />
                            <span className="stack grow">
                              <b className="ell" title={a?.name}>
                                <ActorName actor={a} fallback="已离开的参与者" />
                              </b>
                              <small className="ell" title={a?.role}>
                                {[a?.role, !a && '编号尾号 ' + id.slice(-8)].filter(Boolean).join(' · ')}
                              </small>
                            </span>
                            <small>{label === '不再收到' ? '已移出' : delivery(id)}</small>
                          </div>
                        )
                      })}
                    </section>
                  ))}
                  {!rows.length && <p className="hint">没有匹配的成员或会话。</p>}
                </div>
              </>
            )}
          </>
        )}
      </div>
      <div className="footer">
        <button className="btn" type="button" onClick={close}>
          返回草稿
        </button>
        {changed &&
          !none &&
          space &&
          (query.trim() ? (
            <button type="button" className="btn" onClick={() => search('')}>
              查看完整名单
            </button>
          ) : (
            <button type="button" className="btn primary" onClick={accept}>
              {!ids.length
                ? '改为笔记草稿'
                : rootId
                  ? '确认回复范围'
                  : original === ''
                    ? '改为消息草稿'
                    : '确认分享范围'}
            </button>
          ))}
      </div>
    </Modal>
  )
}
