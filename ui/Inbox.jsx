import { hostLabel } from './hostConfigs.mjs'
import { Attachment, useMessageDraft } from './Attachment'
import { Citation } from './Citation'
import { proposalChanges } from './Inspector'
import { compareCitation, citeVersion } from '../gateway/citation.mjs'
import React, { useState, useRef, useEffect, useLayoutEffect } from 'react'
import {
  Send,
  ArrowDownWideNarrow,
  ArrowUpWideNarrow,
  ChevronDown,
  Bell,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock3,
  GitPullRequest,
  Inbox,
  ListFilter,
  LockKeyhole,
  MessageCircleQuestion,
  Paperclip,
  RefreshCw,
  Search,
  X,
  SquareCheck,
} from 'lucide-react'
import {
  Avatar,
  Busy,
  Empty,
  IconButton,
  Modal,
  PageHeader,
  usePageSearch,
  stepButtons,
  clock,
  noticeLabel,
  pretty,
  useApp,
  useQuery,
} from './kit'
import './inbox.css'
import { DecisionNoteLink } from './DecisionNote'
import { canReconnect, GrantCountdown } from './NativeSessions'
import {
  AcceptQuestion,
  MessageAccessNotice,
  answerReceipt,
  assignedTo,
  questionName,
  questionOwner,
  questionState,
  QuestionTrail,
  recipientSnapshot,
  RecipientCheck,
  useReplyReview,
  replyDraftKey,
  waitingStatus,
} from './QuestionState'

const states = { queued: '等待投递', read: '已读取', delivered: '已送达', cancelled: '已取消' }
const reviews = {
  pending: '待审核',
  pushed: '已推送提议',
  rejected: '已驳回',
  superseded: '已被修订',
  stale: '基线已变',
  published: '已发布',
}
const timeOf = (r) =>
  r.latestAnsweredAt ||
  r.answeredAt ||
  r.questionUpdates?.items?.at(-1)?.createdAt ||
  r.updatedAt ||
  r.createdAt
const rowKey = (r) => (r.path ? 'file' : 'msg') + r.id
const isPendingAsk = (m) => m.kind === 'ask' && !m.answeredAt && m.status !== 'cancelled'
// Order is the four-count desktop contract, including zeroes. Keep draft review
// separate from a question needing an original answer.
export function todoGroups(decisions, drafts, items, humanId) {
  const mine = items.filter((m) => isPendingAsk(m) && assignedTo(m, humanId))
  return [
    ['需要你决策', decisions],
    ['待审阅的答复', mine.filter((m) => m.answerDraft)],
    ['等你回复', mine.filter((m) => !m.answerDraft)],
    ['知识变更', drafts],
  ]
}
function todoReason(row, sender, recipient, humanId, canReply) {
  if (row.path) return '请核对下方差异。通过后只推送提议分支，不会直接合并。'
  if (row.kind === 'decision') return sender + ' 等你做决定。处理结果会发回原讨论，不会自动执行变更。'
  if (!canReply) return '当前无法直接回复，请先核对提问人的参与状态。'
  if (row.questionUpdates?.manual) return '这里无法显示完整追问，请在原讨论中核对后回复。'
  if (row.answerDraft) return recipient + ' 已拟好答复。请先审阅，发送时将署你的名字。'
  if (row.acceptedBy === humanId) return '你已接手这个问题，' + sender + ' 还在等回复。'
  if (row.ownerHelp === humanId) return '收件会话已请你判断，尚未对外答复。请核对后回复 ' + sender + '。'
  return sender + ' 直接向你提问。回复只发给提问人。'
}
const hints = {
  todo: ['暂无待处理事项', '需要你答复、决策或审核的事项会显示在这里。'],
  follow: ['暂无待跟进问题', '你发出的问题会保留到收到答复。'],
  outbox: ['没有待投递消息', '对方设备离线时，消息会留在本机等待重试。'],
  history: ['暂无处理记录', '已答复的问题、决策和审核记录会显示在这里。'],
}
const shortTime = (n) => {
  const when = new Date(n)
  return when.toDateString() === new Date().toDateString()
    ? clock(n)
    : when.getMonth() + 1 + '/' + when.getDate()
}
// Only the receiving device records a session fetch. A delivery to a teammate's
// gateway tells us nothing about whether their particular session read it.
function localReceipt(row, actor) {
  const target = actor[row.to]
  if (
    !isPendingAsk(row) ||
    !target?.local ||
    target.host === 'Human' ||
    target.sample ||
    target.removed ||
    !target.spaceIds?.includes(row.spaceId) ||
    row.ownerHelp ||
    (row.acceptedBy && row.acceptedBy !== row.to) ||
    row.status === 'queued' ||
    row.questionUpdates?.manual
  )
    return ''
  if (row.questionUpdates && !row.questionUpdates.fetched) return '追问待查收'
  if (row.questionUpdates?.fetched && row.sessionFetchedAt) return '追问已查收'
  if (!row.acceptedBy && row.status === 'delivered' && !row.sessionFetchedAt) return '待会话查收'
  return ''
}

function FollowRecovery({ row }) {
  const { actor, open, offline } = useApp()
  const target = actor[row.to]
  const receipt = localReceipt(row, actor)
  if (!receipt || row.questionUpdates?.fetched || offline) return null
  const auto = target.automatic
  const action = target.paused ? 'agent' : auto ? 'automatic' : canReconnect(target) ? 'reconnect' : 'agent'
  const actionLabel = {
    agent: '查看收件会话',
    automatic: '管理收件会话',
    reconnect: '检查连接',
  }[action]
  let hint
  if (target.paused) hint = '会话已暂停。重连会话后，它才能查收这条消息。'
  else if (auto?.awaitingPermission)
    hint = '原会话正在等你确认工具权限。请回到 ' + hostLabel(target) + ' 查看请求，无需重复提问。'
  else if (action === 'reconnect') hint = '核对原会话和待收内容后，可重新连接会话。'
  else if (auto?.status === 'failed' || auto?.status === 'submitted')
    hint = '请先到原窗口查看是否需要批准工具调用。提醒可能还在排队，无需重复发问。'
  else if (auto?.checking && auto.status !== 'offline') hint = '首次连接还在检查中，请留意原窗口的工具审批。'
  else if (target.threadConflict || target.threadPending) hint = '请先核对当前连接的会话身份。'
  else if (!target.online)
    hint = auto
      ? '重新打开原会话后，Kude 会继续尝试提醒。'
      : row.canAccept
        ? '问题已保留，无需重发。也可以接手后以你的身份回复。'
        : '问题已保留。重新接入后，请让原会话查收。'
  else if (!auto) hint = '本机已收到消息。请打开原会话查看消息。'
  else return null
  return (
    <div className="inboxReason followRecovery">
      <span>{hint}</span>
      <button
        type="button"
        className="link"
        onClick={() =>
          open(
            action,
            action === 'reconnect' ? { ids: [target.id], spaceId: row.spaceId } : { id: target.id },
          )
        }
      >
        {actionLabel}
        <ChevronRight size={13} aria-hidden />
      </button>
    </div>
  )
}
function describe(row, actor, spaces, tab) {
  const file = !!row.path
  const delivery = tab === 'outbox'
  const source = actor[row.from]
  const space = spaces.find((s) => s.id === row.spaceId)
  const ask = row.kind === 'ask'
  const receipt = tab === 'follow' && localReceipt(row, actor)
  const state =
    receipt ||
    (file
      ? reviews[row.status] || '变更提议'
      : delivery
        ? row.delivery.blocked
          ? row.delivery.blocked + ' 项已暂停'
          : row.delivery.queued + ' 待投递'
        : ask
          ? row.latestAnswerId
            ? '有补充'
            : row.questionUpdates
              ? '有追问'
              : questionState(row)
          : row.status === 'pending'
            ? '待决策'
            : row.status === 'approved'
              ? '已通过'
              : '已驳回')
  const sender = file ? row.author || '项目知识' : questionName(actor, row.from)
  const recipient = row.to === '*' ? '全体成员' : questionName(actor, row.to)
  const location = file ? row.branch : space?.name || '已离开的空间'
  const body = file ? row.note || '' : row.body
  const parts = !file && body.match(/^([^\n]{2,64}?[？?]|[^\n]{2,64}\n|[^\n]{2,64}$)\s*([\s\S]*)$/)
  const heading = file ? row.path : parts ? parts[1].trim() : ''
  const text = parts ? parts[2] : body
  const title = file ? row.path.split('/').at(-1) : heading || body
  const Icon = file ? GitPullRequest : delivery ? Clock3 : ask ? MessageCircleQuestion : SquareCheck
  const tone = delivery
    ? 'queued'
    : ask
      ? row.answeredAt
        ? 'approved'
        : row.acceptedBy
          ? 'accepted'
          : row.status === 'queued'
            ? 'queued'
            : 'ask'
      : file && row.status === 'pending'
        ? 'review'
        : row.status
  const type = file ? '知识变更' : delivery ? '投递队列' : ask ? '提问' : '决策'
  return {
    file,
    delivery,
    source,
    space,
    sender,
    recipient,
    location,
    title,
    heading,
    text,
    state,
    Icon,
    tone,
    type,
  }
}

function ChangePreview({ row }) {
  const { data, loading, error } = useQuery('review', { id: row.id }, [row.revision, row.status])
  if (loading) return <small>正在获取差异…</small>
  if (error) return <p className="hint">{error}</p>
  const diff = proposalChanges(data?.diff)
  if (!diff.length) return null
  const adds = diff.filter((l) => l[0] === '+').length
  return (
    <div className="inboxDiff">
      <div className="row">
        变更预览
        <span className="grow" />
        <span className="insert">+{adds}</span>
        <span className="remove">−{diff.length - adds}</span>
      </div>
      <pre>
        {diff.slice(0, 8).map((line, i) => (
          <span key={i} className={line[0] === '+' ? 'insert' : 'remove'}>
            {line.slice(0, 240)}
            {line.length > 240 ? '…' : ''}
          </span>
        ))}
      </pre>
      {diff.length > 8 && <small>另有 {diff.length - 8} 行变更，可查看完整差异。</small>}
    </div>
  )
}

function QuickReply({ row }) {
  const { busy, run, me, actor, unsent, toast, session } = useApp()
  const [, redraw] = useState(0)
  const [discard, setDiscard] = useState(false)
  const suggestion = row.answerDraft
  const id = replyDraftKey(row.spaceId, row.from, row.id)
  const review = useReplyReview(row, id, redraw)
  const direct = recipientSnapshot(actor[row.from])
  const staleSuggestion =
    suggestion && (suggestion.changed || JSON.stringify(suggestion.sender) !== JSON.stringify(direct))
  const original = session.audiences.get(id)
  const changed = direct && original && JSON.stringify(original) !== JSON.stringify(direct)
  const composer = useMessageDraft(id, review, direct, redraw)
  const { draft, file, reading, set: change } = composer
  const focus = () => document.getElementById('quickText')?.focus()
  const body = draft.trim()
  const citation = compareCitation(draft, null)
  const text = citation ? citeVersion(draft, null) : draft
  const lead = citation ? '[资料版本 ' + citation.commit + '] ' : ''
  const disabled =
    busy || reading || !text.trim() || draft.length > 8000 || !direct || !!changed || !!review.warning
  function submit() {
    if (disabled) return
    run(
      'send',
      {
        kind: 'reply',
        spaceId: row.spaceId,
        parentId: row.id,
        to: row.from,
        body,
        ...file,
        expectedRecipient: direct,
        expectedReplyTip: review.tip,
      },
      () => {
        composer.sent(body)
        toast('已发出回复，可在处理记录中查看。')
      },
    )
  }
  return (
    <div className="quickReply" {...composer.bindings(focus, !!direct)}>
      {review.warning}
      {suggestion && (
        <section className="answerGrant draftSuggestion">
          <strong>{questionName(actor, row.to)} 拟的答复 · 仅本机可见</strong>
          <p>{suggestion.body}</p>
          <small>
            {staleSuggestion
              ? '原讨论或提问人信息已变化。请打开原讨论，核对后自行回复。'
              : draft === suggestion.body
                ? '已填入回复框。请核对并修改，发送后将署你的名字。'
                : draft
                  ? '回复框里已有内容。请对照建议修改，原文不会被覆盖。'
                  : '填入后可以修改。发送前，请先核对收件人和内容。'}
          </small>
          <div className="row wrap">
            {!discard ? (
              <>
                <button
                  type="button"
                  className="btn sm"
                  disabled={!!(draft || busy || staleSuggestion)}
                  onClick={() => {
                    if (unsent.get(id)) return
                    change(suggestion.body)
                    document.getElementById('quickText')?.focus()
                  }}
                >
                  {draft === suggestion.body ? '已填入' : '填入回复框'}
                </button>
                <button type="button" className="link" onClick={() => setDiscard(true)}>
                  丢弃建议
                </button>
              </>
            ) : (
              <>
                <button type="button" className="btn sm" onClick={() => setDiscard(false)}>
                  保留
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy}
                  onClick={() => run('discardAnswerDraft', { id: row.id }, () => setDiscard(false))}
                >
                  确认丢弃建议
                </button>
                <small>不清空回复框。</small>
              </>
            )}
          </div>
        </section>
      )}
      {changed && (
        <RecipientCheck
          previous={original}
          current={direct}
          confirm={() => {
            session.audiences.set(id, direct)
            redraw((n) => n + 1)
          }}
        />
      )}
      {citation && (
        <div className="row">
          <Citation body={draft} draft />
          <button type="button" className="link" onClick={() => change(text)}>
            移除引用
          </button>
        </div>
      )}
      <label htmlFor="quickText">
        以 {me.name} 的身份回复 {questionName(actor, row.from)}
      </label>
      {composer.preview('仅发给 ' + questionName(actor, row.from), focus, !!direct)}
      <textarea
        id="quickText"
        maxLength={8000 - lead.length}
        value={text}
        rows={3}
        disabled={busy}
        onChange={(e) => change(lead + e.target.value)}
        onKeyDown={(e) => {
          if (!e.nativeEvent.isComposing && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            submit()
          }
        }}
        placeholder={file ? '请补充回复内容，再发送附件…' : '仅发给原提问人'}
      />
      <div className="row">
        <IconButton
          title={file ? '替换文本附件' : '添加文本附件'}
          disabled={busy || reading || !direct}
          onClick={() => composer.upload.current?.click()}
        >
          <Paperclip size={16} />
        </IconButton>
        <span>{draft.length > 7600 ? draft.length + ' / 8000' : 'Ctrl / ⌘ + Enter 发送'}</span>
        <span className="grow" />
        <button className="btn primary" disabled={disabled} onClick={submit}>
          发送回复
        </button>
      </div>
    </div>
  )
}

function MatchedText({ value, terms }) {
  if (!terms?.length || !value || terms.length > 32 || terms.join(' ').length > 512) return value
  const words = [...new Set(terms)].sort((a, b) => b.length - a.length)
  const parts = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = new RegExp('(' + parts.join('|') + ')', 'giu')
  return value.split(pattern).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part))
}

function EarlierAnswers({ row, actor, me, terms, alreadyShown }) {
  const [open, setOpen] = useState(false)
  const thread = useQuery(open ? 'thread' : null, { spaceId: row.spaceId, id: row.id }, [row.latestAnswerId])
  const answers = thread.data?.items
    ?.filter(
      (m) =>
        m.kind === 'reply' &&
        m.parentId === row.id &&
        m.to === row.from &&
        m.status !== 'cancelled' &&
        m.id !== row.latestAnswerId &&
        m.id !== alreadyShown,
    )
    .reverse()
  return (
    <details className="earlierAnswers" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{alreadyShown ? '查看中间补充' : '查看此前答复'}</summary>
      {open &&
        (thread.error ? (
          <p role="alert">{thread.error}</p>
        ) : !answers ? (
          <p>正在读取…</p>
        ) : answers.length ? (
          answers.map((m) => (
            <div className="inboxReply" key={m.id}>
              <b className="replyUpdate">
                {m.id === row.answerId ? '首次答复' : '后续补充'} · {questionName(actor, m.from, me)} ·{' '}
                {pretty(m.createdAt)}
              </b>
              <Citation body={m.body} />
              <MatchedText value={m.body} terms={terms} />
              {m.attachment && <Attachment m={m} />}
            </div>
          ))
        ) : (
          <p className="hint">没有其他答复。</p>
        ))}
    </details>
  )
}

function AnswerScope({ row, draft, shared, offer, onSelect, changed }) {
  const { actor, me, spaces, allPlugins } = useApp()
  const files = [row, ...(row.questionUpdates?.items || [])]
    .map((m, i) => ({ file: m.attachment?.name, index: i }))
    .filter((f) => f.file)
  const person = (id) => {
    const a = actor[id]
    return (
      <span className="grantPerson">
        <Avatar a={a} size={17} dot={false} />
        <bdi>{id === me.id ? '你' : questionName(actor, id)}</bdi>
        {id !== me.id && (
          <small>
            <bdi>
              {[a.owner !== a.name && a.owner, a.host === 'Human' ? '项目成员' : a.role, id.slice(-8)]
                .filter(Boolean)
                .join(' · ')}
            </bdi>
          </small>
        )}
      </span>
    )
  }
  return (
    <>
      <dl className="grantRoute">
        <dt>原提问人</dt>
        <dd>{person(row.from)}</dd>
        <dt>{draft ? '拟稿会话' : '答复会话'}</dt>
        <dd>{person(row.to)}</dd>
        <dt>协作空间</dt>
        <dd>
          <bdi>{spaces.find((s) => s.id === row.spaceId)?.name}</bdi>
        </dd>
        {files.map(({ file, index }) => (
          <React.Fragment key={index}>
            <dt>{index ? '追问 ' + index : '原题附件'}</dt>
            <dd>
              <span className="grantPerson">
                <Paperclip size={13} />
                <bdi>{file}</bdi>
                {!index && row.attachmentReadAt && (
                  <small>本机会话已查阅 · {pretty(row.attachmentReadAt)}</small>
                )}
              </span>
            </dd>
          </React.Fragment>
        ))}
      </dl>
      {draft ? (
        <p>仅拟一份本机草稿，交给你在「待处理」中审阅。你确认发送后，提问人才会收到署你名字的答复。</p>
      ) : shared ? (
        <p>会话只向原提问人发送一次与本题直接相关的附件结论，发出前不再请你确认。</p>
      ) : (
        <p>会话只向原提问人答复一次，发出前不再请你确认。答复仅限你已允许分享的事实。</p>
      )}
      {offer && onSelect ? (
        <label className="grantAttachment">
          <input
            type="checkbox"
            checked={shared}
            disabled={!!changed}
            onChange={(e) => onSelect(e.target.checked)}
          />
          <span>
            允许向本机原提问方分享这份附件的相关结论
            <small>
              {shared
                ? '仅本次有效，禁止引用原文或披露其他资料。'
                : '不勾选时，不得分享附件原文或据此得出的结论。'}
            </small>
          </span>
        </label>
      ) : shared ? (
        <small>仅允许向本机原提问方说明结论，禁止引用原文或披露其他资料。</small>
      ) : files.length && !draft ? (
        <small>
          本次不能分享附件原文或据此得出的结论。仅在双方都使用本机会话、收件方已查阅原题附件且没有追问时，可单独授权分享结论。
        </small>
      ) : null}
    </>
  )
}

function AuthorizeAnswer({ row }) {
  const { actor, busy, offline, run, me } = useApp()
  const [review, setReview] = useState(null)
  const [share, setShare] = useState(false)
  const panel = useRef(null)
  useLayoutEffect(() => {
    if (review) panel.current?.scrollIntoView({ block: 'nearest' })
  }, [review])
  const a = actor[row.to]
  const sender = actor[row.from]
  const auto = a?.automatic
  if (
    !a?.local ||
    !auto ||
    !sender ||
    !row.sessionFetchedAt ||
    row.answeredAt ||
    row.ownerHelp ||
    (row.acceptedBy && row.acceptedBy !== row.to)
  )
    return null
  const grant = auto.answer
  const current = grant?.id === row.id
  const waiting = grant?.status === 'waiting'
  const identity = {
    id: a.id,
    session: auto.session,
    version: a.participationVersion,
    spaceId: row.spaceId,
    questionId: row.id,
    replyTip: row.replyTip,
    sender: recipientSnapshot(sender),
    draftOnly: review?.draftOnly ?? false,
  }
  // Native grants apply to one immutable question. The checkbox is always
  // opt-in and is never forwarded as free-form instructions.
  const attachment =
    row.attachmentConclusionVersion &&
    row.attachmentReadAt &&
    row.attachment?.sha256 &&
    !row.questionUpdates &&
    sender.local &&
    sender.host !== 'Human' &&
    !sender.sample &&
    sender.participationVersion
      ? {
          questionId: row.id,
          sha256: row.attachment.sha256,
          senderVersion: sender.participationVersion,
          questionVersion: row.attachmentConclusionVersion,
        }
      : null
  const start = (draftOnly) => {
    setShare(false)
    setReview({ ...identity, draftOnly, attachment: draftOnly ? null : attachment })
  }
  const changed =
    review &&
    JSON.stringify({ ...identity, attachment: review.draftOnly ? null : attachment }) !==
      JSON.stringify(review)
  const submit = () => {
    if (changed) return
    const { attachment: source, ...payload } = review
    if (!review.draftOnly && share && source) payload.attachmentConclusion = source
    run(review.draftOnly ? 'requestAnswerDraft' : 'requestAnswer', payload, () => setReview(null))
  }
  const blocked = busy || offline || !a.online || a.paused || sender.paused || sender.removed || auto.checking
  if (waiting && !current) return <p className="hint">收件会话还有一条答复授权正在处理，请稍后再试。</p>
  if (waiting)
    return (
      <section className="answerGrant" aria-label="本次答复进度">
        <strong>
          {questionName(actor, a.id)} ·{' '}
          {grant.checked
            ? grant.draftOnly
              ? '已查收问题，正在等会话拟稿'
              : '已查收问题，答复尚未发送'
            : '等待原会话查收问题'}
        </strong>
        <AnswerScope row={row} draft={grant.draftOnly} shared={grant.attachmentConclusion === true} />
        {grant.automatic && <small>由限时授权触发。取消本题不会取消后续授权，可在「管理连接」中结束。</small>}
        <GrantCountdown
          expiresAt={grant.expiresAt}
          label={grant.draftOnly ? '等待草稿，还剩' : '等待答复，还剩'}
        />
        <small>需要批准工具调用时，请查看原窗口。离开此页不会取消授权。</small>
        <button
          className="btn sm"
          type="button"
          disabled={!!busy || !!offline}
          onClick={() => run('cancelAnswer', { id: a.id, ticket: grant.ticket })}
        >
          {grant.draftOnly ? '取消拟稿' : '取消答复授权'}
        </button>
      </section>
    )
  if (row.questionUpdates?.manual) return null
  if (row.questionUpdates && !row.questionUpdates.fetched)
    return <p className="hint">等原会话查收全部追问后，可以重新授权。你也可以直接接手。</p>
  if (!review)
    return (
      <div className="row wrap answerOffer">
        {sender.id !== me.id && (
          <button type="button" className="btn sm" disabled={!!blocked} onClick={() => start(true)}>
            先让会话拟稿
          </button>
        )}
        <button type="button" className="btn sm" disabled={!!blocked} onClick={() => start(false)}>
          让原会话答复
        </button>
        <small>
          {current && grant.status === 'needsOwner'
            ? '会话需要你判断，尚未发出答复。'
            : current && grant.status === 'expired'
              ? '授权已过期，未发出答复。'
              : current && grant.status === 'failed'
                ? '本次授权未完成，尚无答复记录。请核对原讨论。'
                : !a.online
                  ? '原会话离线。'
                  : row.questionUpdates
                    ? '包括上方全部追问'
                    : '仅限这条问题'}
        </small>
      </div>
    )
  return (
    <section className="answerGrant" aria-label="核对本次答复" ref={panel}>
      <strong>
        {review.draftOnly
          ? '请 ' + questionName(actor, a.id) + ' 拟稿，交给我审阅'
          : '授权 ' + questionName(actor, a.id) + ' 直接答复一次'}
      </strong>
      <AnswerScope
        row={row}
        draft={review.draftOnly}
        shared={share && !changed}
        offer={review.attachment}
        onSelect={setShare}
        changed={changed}
      />
      <small>
        授权两分钟内有效，可能消耗模型额度。会话可把不确定的问题交给你判断。原有工具权限保持不变。
      </small>
      {row.questionUpdates && (
        <strong>本次授权包含原问题和 {row.questionUpdates.items.length} 条追问。</strong>
      )}
      {changed && <p className="alert">问题、参与人或会话已变化，请返回重新核对。</p>}
      <div className="row wrap">
        <button type="button" className="btn sm" onClick={() => setReview(null)}>
          返回
        </button>
        <button type="button" className="btn primary sm" disabled={!!blocked || !!changed} onClick={submit}>
          {review.draftOnly ? '只拟稿，不发送' : '授权答复一次'}
        </button>
      </div>
    </section>
  )
}

function InboxPreview({ row, tab, index, count, navigate, action, back, accepted, firstHit, terms, engage }) {
  const { actor, spaces, open, messages, me, unsent, allPlugins } = useApp()
  const {
    file,
    delivery,
    source,
    space,
    sender,
    recipient,
    location,
    heading,
    text,
    state,
    Icon,
    tone,
    type,
  } = describe(row, actor, spaces, tab)
  const decision = !delivery && row.kind === 'decision' && row.status === 'pending'
  const ask = row.kind === 'ask' && !delivery
  const canReply =
    ask &&
    tab === 'todo' &&
    space &&
    source?.spaceIds?.includes(space.id) &&
    !source.sample &&
    !source.removed &&
    row.from !== me.id
  const history = tab === 'history' && !file
  const matches = (m) =>
    m.kind === 'reply' &&
    m.parentId === row.id &&
    m.status !== 'cancelled' &&
    (ask ? m.id === (row.latestAnswerId || row.answerId) : m.from === row.to && m.to === row.from)
  const recent = history && messages.find(matches)
  const archive = useQuery(
    history && !recent && space ? 'thread' : null,
    {
      spaceId: row.spaceId,
      id: row.id,
    },
    [row.answerId, row.latestAnswerId],
  )
  const response = recent || archive.data?.items?.find(matches)
  const original = useQuery(
    firstHit && history && row.latestAnswerId ? 'questionSource' : null,
    { id: row.id, page: 'oldest' },
    [row.answerId, row.latestAnswerId],
  )
  const first = original.data?.answers?.find((a) => a.id === row.answerId)
  const timestamp = row.createdAt || timeOf(row)
  return (
    <aside className="inboxPreview" aria-label="任务详情">
      <div className="inboxPreviewHeader">
        <IconButton className="backToInbox" title="返回事项列表" onClick={back}>
          <ChevronLeft size={15} />
          列表
        </IconButton>
        <span className={'inboxState ' + tone}>
          {!heading && <Icon size={15} aria-hidden />}
          {state}
        </span>
        {location && (
          <span className="ell" title={location}>
            {!file && '# '}
            {file && location.startsWith('team/proposal/') ? '提议分支' : location}
          </span>
        )}
        {file && row.base && (
          <span className="inboxBase" title={row.base}>
            基线 {row.base.slice(0, 8)}
          </span>
        )}
        <span className="grow" />
        <span className="inboxPosition">
          {index + 1} / {count}
        </span>
        <IconButton title="上一项" disabled={!index} onClick={() => navigate(index - 1)}>
          <ChevronUp size={15} />
        </IconButton>
        <IconButton title="下一项" disabled={index === count - 1} onClick={() => navigate(index + 1)}>
          <ChevronDown size={15} />
        </IconButton>
      </div>
      <div className="inboxPreviewBody" key={rowKey(row)} onFocusCapture={engage} onClickCapture={engage}>
        <article aria-label={type}>
          {heading && (
            <h2 className="detailHeading">
              <Icon className={'inboxGlyph ' + tone} size={16} aria-hidden />
              <bdi>
                <MatchedText value={heading} terms={terms} />
              </bdi>
            </h2>
          )}
          <div className="inboxAuthor">
            {!file && <Avatar a={source} size={19} dot={false} />}
            <b className="ell" title={sender}>
              {sender}
            </b>
            {source && source.host !== 'Human' && (
              <span className="ell" title={source.owner}>
                {source.owner}
              </span>
            )}
            {!file && row.to !== '*' && (
              <span className="privateTo ell" title={'发给 ' + recipient}>
                <LockKeyhole size={11} />
                {row.to === me.id ? '发给我' : '发给 ' + recipient}
              </span>
            )}
            <time title={new Date(timestamp).toLocaleString()}>{pretty(timestamp)}</time>
          </div>
          {text && (
            <p className="inboxText">
              <MatchedText value={text} terms={terms} />
            </p>
          )}
          {tab === 'todo' && (
            <div className="inboxReason" aria-label="为什么需要你">
              <Icon size={15} aria-hidden />
              <span>{todoReason(row, sender, recipient, me.id, canReply)}</span>
            </div>
          )}
          {row.attachment && <Attachment key={row.id} m={row} />}
          <Citation body={row.body} />
          {ask &&
            row.questionUpdates &&
            (row.questionUpdates.manual ? (
              tab !== 'todo' && <p className="hint">无法在这里完整核对追问，请打开原讨论查看并回复。</p>
            ) : (
              <section className="questionUpdates" aria-label="提问人的追问">
                {row.questionUpdates.items.map((m, i) => (
                  <div key={m.id}>
                    <small>
                      追问 {i + 1} · {pretty(m.createdAt)}
                    </small>
                    <p dir="auto">
                      <MatchedText value={m.body} terms={terms} />
                    </p>
                    <Citation body={m.body} />
                    {m.attachment && <Attachment m={{ ...m, spaceId: row.spaceId }} />}
                  </div>
                ))}
              </section>
            ))}
          {file && <ChangePreview row={row} />}
          {ask && <QuestionTrail row={row} />}
          {ask && tab === 'follow' && <FollowRecovery row={row} />}
          {ask && tab === 'follow' && <AuthorizeAnswer key={row.id} row={row} />}
          {ask &&
            tab === 'follow' &&
            source?.local &&
            source.online &&
            !source.paused &&
            source.live &&
            space &&
            actor[row.to] &&
            !actor[row.to].sample &&
            !actor[row.to].removed &&
            !actor[row.to].paused &&
            actor[row.to].spaceIds.includes(space.id) &&
            source.spaceIds.includes(space.id) && (
              <button
                className="btn sm"
                onClick={() =>
                  open('agent', {
                    id: source.id,
                    notice: true,
                    spaceId: space.id,
                    senderId: row.to,
                    questionId: row.id,
                  })
                }
              >
                <Bell size={14} />
                {noticeLabel(source.live) ? '查看消息提醒' : '只等这条回复'}
              </button>
            )}
          {response && (
            <div className="inboxReply">
              {row.latestAnswerId && (
                <b className="replyUpdate">
                  最新补充 · {questionName(actor, response.from, me)} · {pretty(response.createdAt)}
                </b>
              )}
              <Citation body={response.body} />
              <MatchedText value={response.body} terms={terms} />
              {response.attachment && <Attachment key={response.id} m={response} />}
              {ask && <small>回复投递状态 · {states[response.status] || '暂无回执'}</small>}
              {ask && answerReceipt(row) && (
                <div className="answerReceipt">
                  <small>
                    {answerReceipt(row)}
                    {row.answerFetchedAt ? ' · ' + pretty(row.answerFetchedAt) : ''}
                  </small>
                  {row.answerFetchedAt === null && response.status === 'read' && (
                    <small>这条答复已标为已读，不会再次提醒。可让提问会话回看原问题。</small>
                  )}
                  {row.answerFetchedAt === null && source && response.status !== 'read' && (
                    <button
                      type="button"
                      className="link"
                      onClick={() => {
                        if (source.automatic) open('automatic', { id: source.id })
                        else if (canReconnect(source))
                          open('reconnect', { ids: [source.id], spaceId: row.spaceId })
                        else open('agent', { id: source.id })
                      }}
                    >
                      {source.automatic ? '管理连接' : canReconnect(source) ? '检查连接' : '查看提问会话'}
                    </button>
                  )}
                </div>
              )}
              {row.latestAnswerId && <small>按本机收到的顺序显示，最新答复在前。</small>}
            </div>
          )}
          {first && (
            <div className="inboxReply">
              <b className="replyUpdate">
                首次答复匹配搜索 · {questionName(actor, first.from, me)} · {pretty(first.createdAt)}
              </b>
              <Citation body={first.body} />
              <MatchedText value={first.body} terms={terms} />
              {first.attachment && <Attachment key={first.id} m={{ ...first, spaceId: row.spaceId }} />}
            </div>
          )}
          {ask && history && row.latestAnswerId && space && (
            <EarlierAnswers
              key={row.id}
              row={row}
              actor={actor}
              me={me}
              terms={terms}
              alreadyShown={first?.id}
            />
          )}
          {original.error && <p className="hint">未能加载首次答复，{original.error}</p>}
          {history && !recent && archive.error && <p className="hint">未能加载回复正文，{archive.error}</p>}
          {ask && history && unsent.has(replyDraftKey(row.spaceId, row.from, row.id)) && (
            <p className="hint">原讨论里还保留着你的未发送草稿。</p>
          )}
          {canReply && !row.questionUpdates?.manual && <QuickReply key={row.id} row={row} />}
          {delivery && (
            <div className="inboxProgress">
              {!!row.delivery.blocked && (
                <p>部分收件人的原消息已停投。请查看投递详情，取消相应的补充消息。</p>
              )}
              <div className="row">
                投递进度
                <span className="grow" />
                {row.delivery.delivered + row.delivery.read} / {row.delivery.total} 已送达
              </div>
              <progress
                max={row.delivery.total}
                value={row.delivery.delivered + row.delivery.read}
                aria-label="投递进度"
              />
            </div>
          )}
          <div className="inboxActions">
            {tab === 'history' && <DecisionNoteLink item={row} />}
            {!file && !delivery && space && (
              <button
                type="button"
                className={decision || canReply ? 'link' : 'btn'}
                onClick={() => action(row)}
              >
                {ask ? '打开原讨论' : '查看讨论'}
              </button>
            )}
            {ask && <AcceptQuestion row={row} after={accepted} />}
            {ask && row.delivery?.queued > 0 && (
              <button className="btn" onClick={() => open('delivery', { id: row.id, original: row })}>
                查看投递详情
              </button>
            )}
            {decision && (
              <>
                <span className="grow" />
                <button
                  className="btn"
                  onClick={() => open('decision', { id: row.id, approved: false, original: row })}
                >
                  驳回
                </button>
                <button
                  className="btn primary"
                  onClick={() => open('decision', { id: row.id, approved: true, original: row })}
                >
                  通过
                </button>
              </>
            )}
            {(file || delivery) && (
              <button className="btn primary" onClick={() => action(row)}>
                {delivery ? '查看投递详情' : row.status === 'pending' ? '审核文件变更' : '查看变更详情'}
              </button>
            )}
          </div>
        </article>
      </div>
    </aside>
  )
}

export function InboxPage() {
  const { relay } = useApp()
  return relay.status === 'unauthorized' ? <MessageAccessNotice /> : <InboxContents />
}

function InboxContents() {
  const {
    drafts,
    decisions,
    queued,
    messages,
    proposals,
    me,
    open,
    go,
    spaces,
    actor,
    openItems = messages,
    answeredItems = [],
    session,
    inboxTarget,
    modal,
    toast,
    dismissNotice,
  } = useApp()
  const pending = openItems.filter(isPendingAsk)
  const mine = pending.filter((m) => assignedTo(m, me.id))
  const follow = pending.filter((m) => !assignedTo(m, me.id))
  const count = decisions.length + drafts.length + mine.length
  const history = [
    ...messages.filter(
      (m) => m.kind === 'decision' && m.to === me.id && ['approved', 'rejected'].includes(m.status),
    ),
    ...proposals.filter((p) => p.status !== 'pending'),
  ]
  const groups = {
    todo: todoGroups(decisions, drafts, pending, me.id),
    follow: [
      ['等本机 Agent 回复', follow.filter((m) => actor[m.to]?.local)],
      ['等协作者回复', follow.filter((m) => !actor[m.to]?.local)],
    ],
    outbox: [
      ['原消息已停投', queued.filter((r) => r.delivery.blocked)],
      ['等待投递', queued.filter((r) => !r.delivery.blocked)],
    ],
    history: [
      ['决策与知识审核记录', history],
      ['待会话查收的答复', answeredItems.filter((m) => m.answerFetchedAt === null)],
      ['已回复的问题', answeredItems.filter((m) => m.answerFetchedAt !== null)],
    ],
  }
  const tabs = [
    ['todo', '待处理', count],
    ['follow', '跟进', follow.length],
    ['outbox', '投递队列', queued.length],
    ['history', '处理记录', 0],
  ]
  const saved = session.inbox
  const [tab, setTab] = useState(
    saved?.tab || (count ? 'todo' : follow.length ? 'follow' : queued.length ? 'outbox' : 'todo'),
  )
  const [query, setQuery] = useState(saved?.query || '')
  const [scope, setScope] = useState(saved?.scope || '')
  const [oldest, sort] = useState(saved?.oldest || false)
  const [selected, choose] = useState(saved?.selected || null)
  const [collapsed, collapse] = useState(saved?.collapsed || {})
  const [limits, setLimits] = useState({})
  const [detail, showDetail] = useState(saved?.detail || null)
  const list = useRef(null)
  const input = usePageSearch(() => showDetail(null))
  const scoped = spaces.find((s) => s.id === scope)
  // Counts describe the selected category, before any free-text search.
  // Include project-level reviews in the total even when they have no space.
  const spaceCounts = new Map()
  let total = 0
  for (const [, rows] of groups[tab]) {
    total += rows.length
    for (const row of rows) spaceCounts.set(row.spaceId, (spaceCounts.get(row.spaceId) || 0) + 1)
  }
  const scopedCount = spaceCounts.get(scoped?.id) || 0
  const category = tabs.find(([id]) => id === tab)[1]
  const projectReviews = tab === 'todo' ? drafts.filter((d) => !d.spaceId) : []
  const outside = scoped && !query.trim() && total > scopedCount ? total - scopedCount : 0
  const terms = query.trim().toLowerCase().split(/\s+/)
  const filtering = !!(query.trim() || scoped)
  const searchAnswers = tab === 'history' && !!query.trim() && answeredItems.length > 0
  const lookup = useQuery(
    searchAnswers ? 'inboxAnswerMatches' : null,
    { query: searchAnswers ? query.trim() : '', spaceId: scoped?.id },
    [searchAnswers && answeredItems.map((r) => [r.answerId, r.latestAnswerId])],
  )
  const hits = new Map(lookup.data || [])
  const filtered = groups[tab]
    .map(([label, items]) => [
      label,
      items
        .filter((r) => {
          if (scoped && scoped.id !== r.spaceId) return false
          if (!query.trim()) return true
          const haystack = [
            r.path,
            r.note,
            r.author,
            r.body,
            r.attachment?.name,
            r.ownerNote,
            r.questionUpdates && '有追问',
            ...(r.questionUpdates?.items || []).flatMap((m) => [m.body, m.attachment?.name]),
            r.answerDraft && '待审阅的答复',
            r.latestAnswerId && '有补充',
            answerReceipt(r),
            ...[r.from, r.to, r.acceptedBy, r.answeredBy, r.latestAnsweredBy].flatMap((id) => [
              actor[id]?.name,
              actor[id]?.owner,
              actor[id]?.tag,
            ]),
            r.kind === 'ask' ? questionState(r) : reviews[r.status],
            tab === 'follow' && localReceipt(r, actor),
            states[r.status],
            r.acceptedBy && '已接手',
            r.kind === 'ask' && waitingStatus(r, actor),
            spaces.find((s) => s.id === r.spaceId)?.name,
          ]
            .join(' ')
            .toLowerCase()
          return terms.every(
            (term, i) =>
              haystack.includes(term) ||
              hits.get(r.answerId)?.includes(i) ||
              hits.get(r.latestAnswerId)?.includes(i),
          )
        })
        .sort((a, b) => (timeOf(a) - timeOf(b)) * (oldest ? 1 : -1)),
    ])
    .filter(([, rows]) => rows.length)
    .map(([label, rows]) => {
      // A deep link or an active row can move beyond the first page.
      const until = rows.findIndex((r) => rowKey(r) === selected) + 1
      return [label, rows, Math.max(limits[label] || 60, until)]
    })
  const visible = filtered.flatMap(([label, rows, limit]) => (collapsed[label] ? [] : rows.slice(0, limit)))
  const index = Math.max(
    0,
    visible.findIndex((r) => rowKey(r) === selected),
  )
  const active = visible[index]
  const activeKey = active ? rowKey(active) : null
  function reset(value, id = null) {
    if (list.current) list.current.scrollTop = 0
    setQuery(value)
    setLimits({})
    choose(id)
    showDetail(id)
    collapse({})
  }
  function switchTab(next) {
    dismissNotice()
    setTab(next)
    reset('')
  }
  useLayoutEffect(() => {
    // Restoring a match in a reply may require an asynchronous history query.
    // Don't select the first unrelated result while the answer is on its way.
    if (selected && searchAnswers && lookup.loading && selected !== activeKey) return
    if (activeKey !== selected) {
      const referred = selected && mine.find((r) => rowKey(r) === selected && r.ownerHelp === me.id)
      if (tab === 'follow' && detail === selected && referred) {
        setTab('todo')
        reset('', selected)
        if (!referred.answerDraft) toast('原会话已交给你判断。')
        return
      }
      // An agent may answer while its owner is composing a reply. Keep the
      // owner on the same question and retain their private discussion draft.
      const answered = selected && answeredItems.find((row) => rowKey(row) === selected)
      if (answered && tab === 'follow' && detail === selected) {
        setTab('history')
        reset('', selected)
        toast('已收到答复，正在查看原问题的处理记录。')
        return
      }
      if (
        tab === 'todo' &&
        answered &&
        answered.answeredBy !== me.id &&
        session.drafts.has(replyDraftKey(answered.spaceId, answered.from, answered.id))
      ) {
        setTab('history')
        reset('', selected)
        toast('原问题已收到回复。你的草稿仍保留在原讨论中。')
        return
      }
      choose(activeKey)
      showDetail(null)
    }
    session.inbox = { tab, query, scope, oldest, selected: activeKey, collapsed, detail }
  }, [
    session,
    tab,
    query,
    scope,
    oldest,
    selected,
    collapsed,
    activeKey,
    detail,
    searchAnswers,
    lookup.loading,
  ])
  // An explicit overview link takes priority over this window's last filter.
  // The item may already have moved to history by the time it opens.
  useLayoutEffect(() => {
    if (!inboxTarget) return
    const { id, spaceId } = inboxTarget
    let next = groups[inboxTarget.tab] ? inboxTarget.tab : 'todo'
    let item
    if (Number.isInteger(inboxTarget.category)) {
      // A panel shortcut always points into the current live project. Never
      // retain the previously selected space, hidden sections or search.
      const bucket = groups.todo[inboxTarget.category]
      if (bucket?.[1].length)
        item = [...bucket[1]].sort((a, b) => (timeOf(a) - timeOf(b)) * (oldest ? 1 : -1))[0]
      else toast('这类待办已处理，正在显示当前项目的待办。')
    } else if (id) {
      for (const key of new Set([next, ...Object.keys(groups)])) {
        item = groups[key].flatMap(([, rows]) => rows).find((r) => r.id === id)
        if (item) {
          next = key
          break
        }
      }
      if (!item) toast('这项内容已不在当前列表中，请通过项目搜索查找。', true)
    }
    setScope(id && item ? item.spaceId || '' : spaceId || '')
    setTab(next)
    reset('', item ? rowKey(item) : null)
  }, [inboxTarget])
  useLayoutEffect(() => {
    if (activeKey && selected === activeKey)
      list.current?.querySelector('button.task[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
  }, [activeKey, selected])
  function back() {
    showDetail(null)
    requestAnimationFrame(() => list.current?.querySelector('button.task[aria-pressed=true]')?.focus())
  }
  useEffect(() => {
    if (modal) return
    function key(e) {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.metaKey || e.ctrlKey) return
      if (
        e.key === 'Escape' &&
        detail &&
        list.current?.closest('.inboxBody')?.querySelector('.backToInbox')?.offsetWidth
      ) {
        back()
      }
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [modal, detail])
  const activate = (row, event) => {
    const panel = event.currentTarget.closest('.inboxBody').querySelector('.inboxPreview')
    if (panel?.offsetWidth) return action(row)
    dismissNotice()
    choose(rowKey(row))
    showDetail(rowKey(row))
    requestAnimationFrame(() => panel?.querySelector('.backToInbox')?.focus())
  }
  const action = (row) =>
    row.path
      ? open('review', { id: row.id })
      : tab === 'outbox'
        ? open('delivery', { id: row.id, original: row })
        : go('room', row.spaceId, row.kind === 'ask' ? { fromInbox: row.id } : row.id)
  const navigate = (i, focus = false) => {
    if (!visible[i]) return
    const key = rowKey(visible[i])
    dismissNotice()
    choose(key)
    showDetail(focus ? null : key)
    const button = list.current?.querySelectorAll('button.task')[i]
    button?.scrollIntoView({ block: 'nearest' })
    if (focus) button?.focus()
  }
  function accepted() {
    setTab('todo')
    reset('', activeKey)
  }
  const Sort = oldest ? ArrowUpWideNarrow : ArrowDownWideNarrow
  return (
    <>
      <PageHeader page="inbox" className="inboxTitle">
        <div className="inboxTabs pageTabs" onKeyDown={stepButtons} role="group" aria-label="待办与跟进分类">
          {tabs.map(([id, label, n]) => {
            const shown =
              scoped && n
                ? groups[id].reduce(
                    (sum, [, rows]) =>
                      sum + rows.reduce((num, row) => num + Number(row.spaceId === scoped.id), 0),
                    0,
                  )
                : n
            return (
              <button
                key={id}
                aria-pressed={id === tab}
                className={id === tab ? 'current' : ''}
                title={
                  n
                    ? label +
                      ' · ' +
                      (scoped ? scoped.name + ' ' + shown + ' 项 / ' : '') +
                      '全项目 ' +
                      n +
                      ' 项'
                    : label
                }
                onClick={() => switchTab(id)}
              >
                {label}
                {n > 0 && <span>{shown}</span>}
              </button>
            )
          })}
        </div>
      </PageHeader>
      <div className="inboxWorkspace">
        <div
          className={
            'inboxBody ' + (active ? 'hasPreview' : '') + (detail && detail === activeKey ? ' detail' : '')
          }
          key={tab}
        >
          <div className="inboxList">
            <div className="inboxTools">
              <div className="inboxQuery">
                <Search size={14} />
                <input
                  ref={input}
                  value={query}
                  aria-label="搜索当前待办与跟进"
                  aria-keyshortcuts="Control+f Meta+f /"
                  placeholder={tab === 'history' ? '搜索问题、答复或附件名' : '搜索事项、成员或附件名'}
                  title="按 / 搜索当前分类，支持成员、附件名和多个关键词"
                  onChange={(e) => reset(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return
                    if (e.key === 'ArrowDown' && active) {
                      e.preventDefault()
                      navigate(0, true)
                    }
                    if (e.key === 'Escape') reset('')
                  }}
                />
                {query && (
                  <IconButton
                    title="清空搜索"
                    onClick={() => {
                      reset('')
                      input.current?.focus()
                    }}
                  >
                    <X size={13} />
                  </IconButton>
                )}
              </div>
              <label
                className={'inboxFilter' + (scoped ? ' active' : '')}
                title={scoped ? '当前空间 · ' + scoped.name : '按空间筛选'}
              >
                <ListFilter size={15} />
                <span>空间</span>
                <ChevronDown size={12} />
                <select
                  value={scoped?.id || ''}
                  aria-label="按空间筛选"
                  onChange={(e) => {
                    setScope(e.target.value)
                    reset(query)
                  }}
                >
                  <optgroup label={category + ' · 按空间查看' + (query.trim() ? '（搜索前）' : '')}>
                    <option
                      value=""
                      data-count={total}
                      data-detail={
                        projectReviews.length ? '含 ' + projectReviews.length + ' 份项目知识提议' : ''
                      }
                    >
                      全部空间
                    </option>
                    {spaces.map((s) => (
                      <option
                        key={s.id}
                        value={s.id}
                        data-count={spaceCounts.get(s.id) || 0}
                        data-detail={[s.memberIds && '仅限指定成员', s.description]
                          .filter(Boolean)
                          .join(' · ')}
                      >
                        {s.name}
                      </option>
                    ))}
                  </optgroup>
                </select>
              </label>
              <IconButton
                title={oldest ? '最早优先，切换至最新优先' : '最新优先，切换至最早优先'}
                aria-pressed={oldest}
                onClick={() => {
                  choose(null)
                  sort(!oldest)
                  if (list.current) list.current.scrollTop = 0
                }}
              >
                <Sort size={16} />
              </IconButton>
            </div>
            {scoped && (
              <div className="inboxScope">
                <span className="ell" title={scoped.name}>
                  # {scoped.name}
                </span>
                <IconButton
                  title="清除空间筛选"
                  onClick={() => {
                    setScope('')
                    reset(query)
                  }}
                >
                  <X size={13} />
                </IconButton>
              </div>
            )}
            {scoped && projectReviews.length > 0 && !query.trim() && (
              <button
                className="projectReviews"
                onClick={() => {
                  setScope('')
                  reset('', rowKey(projectReviews[0]))
                }}
              >
                <GitPullRequest size={14} />
                查看 {projectReviews.length} 份项目知识提议
                <ChevronRight size={14} />
              </button>
            )}
            <div className="inboxRows" ref={list}>
              {(tab === 'outbox'
                ? queued.length >= 1000
                : tab === 'history'
                  ? answeredItems.length >= 1000
                  : Math.max(pending.length, decisions.length) >= 1000) && (
                <p className="alert">每类最多显示最近 1,000 条，较早的讨论可用项目搜索查找。</p>
              )}
              {searchAnswers && lookup.loading && (
                <p className="hint" role="status">
                  正在查找答复…
                </p>
              )}
              {lookup.error && <p className="alert">答复搜索未完成，{lookup.error}</p>}
              {!filtered.length && !(searchAnswers && lookup.loading) && !lookup.error && (
                <Empty
                  icon={filtering ? Search : Inbox}
                  title={outside ? '当前空间' + hints[tab][0] : filtering ? '没有匹配的事项' : hints[tab][0]}
                  hint={
                    outside
                      ? '全项目还有 ' + outside + ' 项「' + category + '」。'
                      : filtering
                        ? '试试其他关键词或空间。'
                        : hints[tab][1]
                  }
                >
                  {filtering ? (
                    <button
                      className="btn"
                      onClick={() => {
                        setScope('')
                        reset(scoped ? query : '')
                      }}
                    >
                      {scoped ? (query.trim() ? '在全部空间搜索' : '查看全部空间') : '清空搜索'}
                    </button>
                  ) : (
                    tab === 'todo' &&
                    (queued.length ? (
                      <button className="btn" onClick={() => switchTab('outbox')}>
                        查看 {queued.length} 条待投递消息
                      </button>
                    ) : follow.length > 0 ? (
                      <button className="btn" onClick={() => switchTab('follow')}>
                        查看跟进中的 {follow.length} 个问题
                      </button>
                    ) : history.length || answeredItems.length ? (
                      <button className="btn" onClick={() => switchTab('history')}>
                        查看处理记录
                      </button>
                    ) : null)
                  )}
                </Empty>
              )}
              {filtered.map(([label, items, limit]) => (
                <section key={label} className="inboxSection">
                  <button
                    className="inboxSectionHead"
                    aria-expanded={!collapsed[label]}
                    onClick={() => collapse({ ...collapsed, [label]: !collapsed[label] })}
                  >
                    <ChevronDown size={13} />
                    {label}
                    <small>{items.length}</small>
                  </button>
                  {!collapsed[label] &&
                    items.slice(0, limit).map((row) => {
                      const { title, file, sender, recipient, location, state, delivery, Icon, tone } =
                        describe(row, actor, spaces, tab)
                      const time = timeOf(row)
                      const availability = tab === 'follow' && waitingStatus(row, actor)
                      const hasFile = !!(
                        row.attachment || row.questionUpdates?.items?.some((m) => m.attachment)
                      )
                      const summary = [
                        delivery
                          ? '发给 ' + recipient
                          : row.kind === 'ask' && tab !== 'todo'
                            ? questionName(actor, row.from, me) +
                              ' → ' +
                              questionName(
                                actor,
                                row.latestAnsweredBy ||
                                  row.answeredBy ||
                                  row.ownerHelp ||
                                  row.acceptedBy ||
                                  row.to,
                                me,
                              )
                            : sender,
                        file ? row.path.split('/').slice(0, -1).join('/') : location,
                      ]
                        .filter(Boolean)
                        .join(' · ')
                      const selected = active && rowKey(active) === rowKey(row)
                      return (
                        <button
                          key={rowKey(row)}
                          className="task"
                          aria-pressed={!!selected}
                          onClick={() => {
                            dismissNotice()
                            choose(rowKey(row))
                            showDetail(rowKey(row))
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                              e.preventDefault()
                              navigate(visible.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1), true)
                            }
                            if (e.key === 'Home' || e.key === 'End') {
                              e.preventDefault()
                              navigate(e.key === 'Home' ? 0 : visible.length - 1, true)
                            }
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              activate(row, e)
                            }
                          }}
                          title={summary + ' · ' + state}
                        >
                          <span className={'inboxGlyph ' + tone} aria-label={state}>
                            <Icon size={15} />
                          </span>
                          <span className="stack grow">
                            <span className="row">
                              {hasFile && <Paperclip size={13} aria-label="含附件" />}
                              <b className="ell grow">{title}</b>
                              <time title={pretty(time)}>{shortTime(time)}</time>
                            </span>
                            <span className="inboxRowMeta">
                              <span className="ell grow">{summary}</span>
                              {availability && <span className="askIdle">{availability}</span>}
                              {(tab !== 'todo' || row.kind === 'ask') && (
                                <span className={'inboxState ' + tone}>{state}</span>
                              )}
                            </span>
                          </span>
                        </button>
                      )
                    })}
                  {!collapsed[label] && items.length > limit && (
                    <button
                      className="loadInbox"
                      onClick={() => setLimits({ ...limits, [label]: limit + 60 })}
                    >
                      <ChevronDown size={13} />
                      继续查看 · 还剩 {items.length - limit} 条
                    </button>
                  )}
                </section>
              ))}
            </div>
          </div>
          {active && (
            <InboxPreview
              row={active}
              engage={() => {
                // Acting in a search preview selects it just like opening the list row.
                if (detail !== activeKey) {
                  choose(activeKey)
                  showDetail(activeKey)
                }
              }}
              tab={tab}
              index={index}
              count={visible.length}
              navigate={navigate}
              action={action}
              back={back}
              accepted={accepted}
              firstHit={hits.has(active.answerId)}
              terms={query.trim() ? terms : null}
            />
          )}
        </div>
      </div>
    </>
  )
}

export function DeliveryDialog() {
  const {
    relay,
    modal,
    messages,
    openById,
    run,
    busy,
    go,
    actor,
    me,
    open,
    queued,
    allPlugins,
    answeredItems = [],
  } = useApp()
  const [reload, setReload] = useState(0)
  const [cancel, setCancel] = useState(null)
  const [notice, note] = useState('')
  const message =
    openById.get(modal.id) ||
    messages.find((m) => m.id === modal.id) ||
    answeredItems.find((m) => m.id === modal.id) ||
    modal.original
  const { data, loading, error } = useQuery('deliveryDetails', { id: modal.id }, [
    relay.members?.map((m) => [m.id, m.protection]),
    message?.delivery,
    message?.acceptedBy,
    message?.answerId,
    queued.filter((item) => item.parentId === modal.id).map((item) => [item.id, item.delivery.queued]),
    reload,
  ])
  function inspect(payload) {
    setCancel(null)
    note('')
    open('delivery', payload)
  }
  function submit(target, stop) {
    run(stop ? 'cancelDelivery' : 'retryDelivery', { id: modal.id, target }, (result) => {
      setCancel(null)
      const pending = result?.recipients?.find((r) => r.target === target)?.state === 'queued'
      note(
        stop
          ? '已停止本机对此收件人的后续投递。'
          : pending
            ? '已安排重试，仍在等待接收方确认。'
            : '已请求重试。',
      )
      setReload((value) => value + 1)
    })
  }
  return (
    <Modal icon={Send} title="投递详情" className="deliveryModal" wide>
      <div className="modalBody">
        {modal.parent && (
          <button type="button" className="btn sm" disabled={busy} onClick={() => inspect(modal.parent)}>
            <ChevronLeft size={14} />
            返回原消息的投递详情
          </button>
        )}
        {message && (
          <button
            type="button"
            className="receiptPreview"
            onClick={() => go('room', message.spaceId, message.id)}
          >
            <span className="ell grow">{message.body}</span>查看讨论 <ChevronRight size={14} />
          </button>
        )}
        <div className="receiptSummary row wrap">
          <b>{modal.forTarget ? '补充消息 · 当前收件人' : '收件人'}</b>
          {message?.sessionFetchedAt && (
            <span title="查收工具已返回消息正文，不代表已读或处理完毕。">
              本机会话已查收 · {pretty(message.sessionFetchedAt)}
            </span>
          )}
          {data &&
            !modal.forTarget &&
            Object.entries(states).map(
              ([id, label]) =>
                data.summary[id] > 0 && (
                  <span key={id} className={'inboxState ' + id}>
                    {label} {data.summary[id]}
                  </span>
                ),
            )}
          <span className="grow" />
          <IconButton
            disabled={loading || busy}
            title="刷新投递状态"
            onClick={() => setReload((value) => value + 1)}
          >
            <RefreshCw size={15} />
          </IconButton>
        </div>
        {message?.to === '*' && message.kind === 'post' && (
          <p className="hint">回到原讨论即可回复，或 @ 其他参与者。</p>
        )}
        {message?.kind === 'ask' && data && data.status !== 'cancelled' && (
          <small>问题进度 · {questionOwner({ ...data, to: message.to }, actor, me)}</small>
        )}
        {notice && <small role="status">{notice}</small>}
        {loading ? (
          <Busy />
        ) : error ? (
          <p className="alert error">{error}</p>
        ) : !data?.recipients.length ? (
          <p className="hint">没有可查看的收件记录。</p>
        ) : (
          data.recipients
            .filter((r) => !modal.forTarget || r.target === modal.forTarget)
            .map((r) => (
              <div className="receipt" key={r.target}>
                <div className="row wrap">
                  <Avatar
                    a={{ ...r, host: r.host || 'Other', name: r.name || '未知' }}
                    dot={false}
                    size={20}
                  />
                  <b className="ell">{r.name || '已离开项目'}</b>
                  <small className="ell">
                    {[r.host === 'Human' ? '项目成员' : '会话', r.owner].filter(Boolean).join(' · ')}
                  </small>
                  <span className={'inboxState ' + r.state}>
                    {r.blocked ? '原消息已停投' : states[r.state] || r.state}
                  </span>
                  <span className="grow" />
                  {cancel !== r.target && (r.canRetry || r.canCancel) && (
                    <div className="receiptActions">
                      {r.canRetry && (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={busy}
                          onClick={() => submit(r.target, false)}
                        >
                          立即重试
                        </button>
                      )}
                      {r.canCancel && (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={busy}
                          onClick={() => setCancel(r.target)}
                        >
                          取消投递
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <div className="row wrap receiptStats">
                  <small>已尝试 {r.attempts || 0} 次</small>
                  {!!r.lastAttemptAt && <small>上次尝试 {pretty(r.lastAttemptAt)}</small>}
                  {r.state === 'queued' && !!r.nextAttemptAt && (
                    <small>下次重试 {pretty(r.nextAttemptAt)}</small>
                  )}
                  {r.state !== 'queued' && !!r.updatedAt && <small>更新于 {pretty(r.updatedAt)}</small>}
                  {r.reason && <small>{r.reason}</small>}
                  {r.verifyDevice && (
                    <button
                      type="button"
                      className="link"
                      onClick={() => open('verifyRecipient', { peer: r.verifyDevice, back: modal })}
                    >
                      核对设备指纹
                    </button>
                  )}
                </div>
                {r.followUp && (
                  <div className="alert">
                    还有 {r.followUp.count} 条补充消息待发给此收件人。如需停止投递，请先逐条取消补充消息。
                    <div className="receiptActions">
                      <button
                        type="button"
                        className="btn sm"
                        disabled={busy}
                        onClick={() =>
                          inspect({
                            id: r.followUp.id,
                            forTarget: r.target,
                            parent: { id: modal.id, original: message },
                          })
                        }
                      >
                        查看待发补充 <ChevronRight size={14} />
                      </button>
                    </div>
                  </div>
                )}
                {cancel === r.target && r.canCancel && (
                  <div className="alert">
                    停止向 {r.name || '此收件人'} 重试？已发出的消息仍可能送达，无法撤回。
                    <div className="receiptActions">
                      <button type="button" className="btn sm" onClick={() => setCancel(null)}>
                        保留消息
                      </button>
                      <button
                        type="button"
                        className="btn sm danger"
                        onClick={() => submit(r.target, true)}
                        disabled={busy}
                      >
                        确认取消投递
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))
        )}
        <p className="hint">已送达设备后，仍需会话查收。重试不会唤醒离线会话。</p>
      </div>
    </Modal>
  )
}
