import { hostLabel } from './hostConfigs.mjs'
import React, { useState } from 'react'
import { Users, Search } from 'lucide-react'
import { Avatar, Modal, human, status, useApp, useQuery } from './kit'

// A new post can use the current roster. For replies, only the gateway knows
// the original recipients and whether a queued delivery was cancelled.
export function useAudience(spaceId, rootId) {
  const { agents, me, messages, relay, offline } = useApp()
  const [attempt, retry] = useState(0)
  const candidates = agents.filter((a) => a.id !== me.id && !a.sample && a.spaceIds.includes(spaceId))
  const roster = candidates.map((a) => a.id).sort()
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

export function AudienceDialog() {
  const { actor, modal, spaces, close, session, relay, allPlugins } = useApp()
  const { spaceId, rootId, draftId } = modal
  const space = spaces.find((s) => s.id === spaceId)
  const { key, ids, loading, error, refresh } = useAudience(spaceId, rootId)
  const [query, search] = useState('')
  const original = session.audiences.get(draftId)
  const changed = key !== null && original !== undefined && original !== key
  const previous = new Set(original ? original.split(',') : [])
  const added = changed ? ids.filter((id) => !previous.has(id)) : []
  const removed = changed ? [...previous].filter((id) => !ids.includes(id)) : []
  const members = ids.filter((id) => human(actor[id]))
  const sessions = ids.filter((id) => !human(actor[id]))
  const stale = relay.status !== 'local' && relay.status !== 'online'
  const deferred = (id) => actor[id]?.local === false && !actor[id].gatewayOnline
  const waiting = stale ? 0 : ids.filter(deferred).length
  const delivery = (id) => {
    const a = actor[id]
    if (a?.local === false) {
      if (stale) return '状态未知'
      if (deferred(id)) return '设备离线'
    }
    return status(a)
  }
  const groups = [
    ['新增收件人', added],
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
    <Modal title="收件名单" icon={Users} className="audienceDialog">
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
            <p className="hint">
              {rootId
                ? '仅发给仍在空间内的原讨论参与者，后来加入的身份不会收到。'
                : ids.length
                  ? '不含你本人。离线或暂停的会话仍在名单内，恢复后可查收。'
                  : '没有其他收件人。可以将草稿作为笔记保存在这台电脑上。'}
            </p>
            {stale && <p className="alert">中继未连接，显示本机上次同步的名单。</p>}
            {waiting > 0 && (
              <p className="hint" role="status">
                {waiting} 个收件人所在设备离线，消息会留在本机，双方同时在线时再投递。
              </p>
            )}
            {changed && (
              <p className="alert" role="status">
                请核对草稿的收件范围。确认只会更新草稿，不会发送消息。
              </p>
            )}
            {none && <p className="alert">原讨论已没有可接收回复的身份。</p>}
            {!!(ids.length || removed.length) && (
              <>
                <label className="row audienceSearch">
                  <Search size={15} />
                  <input
                    type="search"
                    aria-label="筛选收件名单"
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
                            {a && <Avatar a={a} size={23} dot={false} />}
                            <span className="stack grow">
                              <b className="ell" title={a?.name}>
                                {a?.displayName || a?.name || '已离开的身份'}
                              </b>
                              <small className="ell" title={a?.role}>
                                {[
                                  a && !human(a) && a.owner,
                                  hostLabel(a, allPlugins),
                                  a?.role,
                                  a && human(a) && a.memberId
                                    ? a.tag
                                      ? ''
                                      : '成员编号尾号 ' + a.memberId.slice(-8)
                                    : id.slice(-8),
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </small>
                            </span>
                            <small>{label === '不再收到' ? '已移出' : delivery(id)}</small>
                          </div>
                        )
                      })}
                    </section>
                  ))}
                  {!rows.length && <p className="hint">没有符合条件的收件人。</p>}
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
              {!ids.length ? '改为笔记草稿' : rootId ? '确认回复范围' : '改为当前空间草稿'}
            </button>
          ))}
      </div>
    </Modal>
  )
}
