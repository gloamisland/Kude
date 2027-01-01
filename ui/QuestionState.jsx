import React, { useState } from 'react'
import { Hand, LockKeyhole } from 'lucide-react'
import { Empty, inboxIssue, pretty, useApp, useQuery } from './kit'
import { Attachment } from './Attachment'
import { Citation } from './Citation'

export function MessageAccessNotice() {
  const { relay, go } = useApp()
  return (
    <Empty
      icon={LockKeyhole}
      title={relay.replaced ? '此设备的团队连接已暂停' : '当前项目的访问权限已撤销'}
      hint={
        relay.replaced
          ? '项目已在另一台设备上连接。切回本机后可继续处理消息。'
          : '请联系项目管理员核对你的成员资格。'
      }
    >
      <button type="button" className="btn" onClick={() => go('settings')}>
        {relay.replaced ? '查看设备连接' : '查看项目设置'}
      </button>
    </Empty>
  )
}

// One direct message has two independent properties. Its receipt describes
// transport only. Only the gateway can attribute a commitment or an answer.
export const assignedTo = (row, id) => (row.ownerHelp || row.acceptedBy || row.to) === id
// Display labels are local to this project. Never rename a session or use its
// display suffix as a routing key. Include former identities in old threads.
export function sessionNameParts(a, tag = a.tag) {
  return {
    owner: a.local ? '我' : a.owner || '未知成员',
    name: a.name + (tag && tag !== a.owner ? '（' + tag + '）' : ''),
  }
}
export function sessionLabel(a, tag) {
  const { owner, name } = sessionNameParts(a, tag)
  return owner + '的' + name
}
export function indexActors(entries) {
  const byId = Object.fromEntries(entries.map((a) => [a.id, a]))
  const counts = new Map()
  const keys = (a) => [a.name, ['owner', a.name, a.owner]].map((k) => JSON.stringify(k))
  for (const a of Object.values(byId)) {
    for (const key of keys(a)) counts.set(key, (counts.get(key) || 0) + 1)
  }
  for (const a of Object.values(byId)) {
    const [name, owner] = keys(a)
    if (counts.get(name) < 2) {
      if (a.host !== 'Human') byId[a.id] = { ...a, displayName: sessionLabel(a) }
      continue
    }
    const tag =
      a.owner && a.owner !== a.name && counts.get(owner) === 1
        ? a.owner
        : a.host === 'Human' && a.local
          ? '我'
          : (a.host === 'Human' && a.memberId ? a.memberId : a.id).slice(-8)
    byId[a.id] = { ...a, tag, displayName: a.host === 'Human' ? a.name + ' · ' + tag : sessionLabel(a, tag) }
  }
  return byId
}
export const questionName = (actor, id, me) =>
  id && id === me?.id ? '我' : actor[id]?.displayName || actor[id]?.name || '已离开的成员'
export const replyDraftKey = (spaceId, to, root) => [spaceId, to, root].join(':')
export const recipientSnapshot = (a) =>
  a ? { id: a.id, name: a.name, owner: a.owner ?? '', host: a.host ?? '', role: a.role ?? '' } : null

export function useReplyReview(row, id, redraw) {
  const { session } = useApp()
  const map = session.replyTips
  const saved = map.get(id)
  const current = row?.kind === 'ask' ? row.replyTip : undefined
  function track(next) {
    if (!next) map.delete(id)
    else if (current && !map.has(id)) map.set(id, { tip: current, seen: current })
  }
  function confirm(tip) {
    map.set(id, { tip, seen: current })
    redraw((n) => n + 1)
  }
  const changed = saved && current && (saved.invalid || (saved.seen !== current && saved.tip !== current))
  return {
    track,
    tip: saved?.tip,
    warning: changed ? <ReplyReview row={row} previous={saved.tip} confirm={confirm} /> : null,
  }
}

function ReplyReview({ row, previous, confirm }) {
  const { actor, me } = useApp()
  const [retry, reload] = useState(0)
  const { data, error, loading } = useQuery('thread', { spaceId: row.spaceId, id: row.id }, [
    row.replyTip,
    retry,
  ])
  const items = data?.items || []
  const start = items.findIndex((m) => m.id === previous)
  const updates = items.slice(Math.max(1, start + 1)).filter((m) => m.kind === 'reply')
  const tip = items[0]?.replyTip
  const ready = tip && tip === updates.at(-1)?.id
  return (
    <div className="recipientCheck replyReview" role="alert">
      <strong>原讨论有新消息，草稿尚未发送</strong>
      {loading ? (
        <div>正在读取原讨论…</div>
      ) : ready ? (
        <>
          {updates.map((m) => (
            <div key={m.id}>
              <bdi>{questionName(actor, m.from, me)}</bdi> · {m.from === row.from ? '补充了问题' : '已回复'}
              <div dir="auto" style={{ whiteSpace: 'pre-wrap' }}>
                {m.body}
              </div>
              <Citation body={m.body} />
              {m.attachment && <Attachment m={m} />}
            </div>
          ))}
          <button type="button" className="btn sm" onClick={() => confirm(tip)}>
            已核对，继续编辑
          </button>
        </>
      ) : (
        <div>
          {error || '暂时无法核对原讨论。'}{' '}
          <button type="button" className="link" onClick={() => reload((n) => n + 1)}>
            重新读取
          </button>
        </div>
      )}
    </div>
  )
}

export function RecipientCheck({ previous, current, confirm }) {
  const { actor } = useApp()
  const describe = (a) =>
    a.host === 'Human'
      ? [a.name, '成员', actor[a.id]?.memberId?.slice(-8)].filter(Boolean).join(' · ')
      : [a.name, a.owner !== a.name && a.owner, a.id.slice(-8), a.role || '未填写职责']
          .filter(Boolean)
          .join(' · ')
  return (
    <div className="recipientCheck" role="alert">
      <strong>收件人信息已变化，草稿尚未发送</strong>
      <div>
        原来　<bdi>{describe(previous)}</bdi>
      </div>
      <div>
        现在　<bdi>{describe(current)}</bdi>
      </div>
      <button type="button" className="btn sm" onClick={confirm}>
        确认当前收件人
      </button>
    </div>
  )
}
export const waitingStatus = (row, actor) => {
  const target = actor[row.ownerHelp || row.acceptedBy || row.to]
  if (!target || row.answeredAt || target.sample || target.host === 'Human') return ''
  if (target.removed) return '已移除'
  if (target.paused) return '已暂停'
  if (!target.online) return inboxIssue(target) || '离线'
  return ''
}

export function questionState(row) {
  if (row.answeredAt) return '已回复'
  if (row.answerDraft) return '待审阅'
  if (row.ownerHelp && row.acceptedBy !== row.ownerHelp) return '待人判断'
  if (row.acceptedBy) return '已接手'
  if (row.status === 'queued') return '待投递'
  if (row.status === 'read') return '已读待答'
  if (row.sessionFetchedAt) return '已查收待答'
  return '待回复'
}

export function answerReceipt(row) {
  if (row.answerFetchedAt === undefined) return ''
  return row.answerFetchedAt ? '提问会话已查收最新答复' : '最新答复待提问会话查收'
}

export function questionOwner(row, actor, me) {
  const who = (id) => questionName(actor, id, me)
  if (row.answeredAt) return who(row.answeredBy) + ' 已回复'
  if (row.ownerHelp && row.acceptedBy !== row.ownerHelp) return '已请' + who(row.ownerHelp) + '判断'
  if (row.acceptedBy) return who(row.acceptedBy) + ' 已接手'
  return '等 ' + who(row.to) + ' 回复'
}

export function AcceptQuestion({ row, after }) {
  const { busy, run, toast, me } = useApp()
  const [confirming, confirm] = useState(false)
  if (!row.canAccept || row.acceptedBy || row.answeredAt || row.status === 'cancelled') return null
  const accept = () => {
    run('acceptQuestion', { id: row.id }, () => {
      toast('已由你接手，回复后可在处理记录中查看。')
      after?.()
    })
  }
  if (!confirming)
    return (
      <button type="button" className="claimAsk" disabled={busy} onClick={() => confirm(true)}>
        <Hand size={13} />
        我来接手
      </button>
    )
  return (
    <div className="row wrap confirmAsk">
      <span>
        以 {me.name} 的身份接手，仍需回复。
        {row.to !== me.id && '接手后，会话不再收到这条问题的自动提醒。已提交的提醒无法撤回。'}
      </span>
      <button className="btn" disabled={busy} onClick={() => confirm(false)}>
        取消
      </button>
      <button className="btn primary" disabled={busy} onClick={accept}>
        确认接手
      </button>
    </div>
  )
}

export function QuestionTrail({ row }) {
  const { actor, me } = useApp()
  const name = (id) => questionName(actor, id, me)
  const waiting = row.ownerHelp || row.acceptedBy || row.to
  const receipt =
    {
      cancelled: '已停止投递',
      queued: '等待投递',
      read: '已读取',
      delivered: '已送达设备',
    }[row.status] || '暂无回执'
  const hold = actor[row.to]?.deliveryHold
  const queued = row.status === 'queued'
  const note = queued
    ? hold === 'unverified'
      ? '消息还在本机。打开投递详情核对设备，核对后会自动投递。'
      : hold === 'changed'
        ? '对方设备的密钥已变化，投递已暂停。请先联系本人确认。'
        : hold === 'unsupported'
          ? '对方需要升级 Kude 才能收到这条消息。'
          : '消息仍在本机，尚未送达。可以在投递详情中查看原因。'
    : {
        已移除: '原收件人已移除，无法继续接收消息。',
        已暂停: '会话已暂停。',
        离线: '会话离线，重新上线后可处理。',
      }[waitingStatus(row, actor)]
  return (
    <div className="askTrail">
      <dl aria-label="问题进度">
        <div>
          <dt>{row.acceptedBy && row.acceptedBy !== row.to ? '原收件人' : '收件人'}</dt>
          <dd>
            {name(row.to)}
            <span>{receipt}</span>
          </dd>
        </div>
        {row.sessionFetchedAt && (
          <div>
            <dt>本机会话查收</dt>
            <dd>
              {name(row.to)}
              <time>{pretty(row.sessionFetchedAt)}</time>
            </dd>
          </div>
        )}
        {row.acceptedBy && (
          <div>
            <dt>接手人</dt>
            <dd>
              {name(row.acceptedBy)}
              {row.acceptedAt && <time>{pretty(row.acceptedAt)}</time>}
            </dd>
          </div>
        )}
        {!queued && row.status !== 'cancelled' && (
          <div className={row.answeredAt ? 'answered' : 'awaiting'}>
            <dt>{row.latestAnswerId ? '首次答复' : '回复'}</dt>
            <dd>
              {row.answeredAt ? (
                <>
                  {name(row.answeredBy)}
                  <time>{pretty(row.answeredAt)}</time>
                </>
              ) : waiting === me.id ? (
                '等你回复'
              ) : (
                '等 ' + name(waiting) + ' 回复'
              )}
            </dd>
          </div>
        )}
      </dl>
      {row.ownerHelp === me.id && row.ownerNote && (
        <div className="ownerNote">
          <strong>会话的转交说明 · 仅本机可见</strong>
          <div>{row.ownerNote}</div>
          {!row.answeredAt && <small>只会发送你在下方填写的回复。</small>}
        </div>
      )}
      {note && <p>{note}</p>}
    </div>
  )
}
