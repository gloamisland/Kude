import { randomUUID } from 'node:crypto'
import { answerSQL, remindableAsk } from './db.mjs'
import { field, requireValue } from './routing.mjs'

// Each permit belongs to one live MCP connection. Neither credentials nor
// notice state are copied into the project directory, relay, or message log.
const MINUTE = 60_000
const TTL = 10 * MINUTE
function parseWindow(d, n) {
  if (d.window == null) return null
  requireValue(n.supportsWindow, '请重新接入新版桥接后使用限时多次提醒')
  requireValue(d.questionId == null, '只等这条回复仅支持单次提醒')
  const { minutes, limit, gapMinutes } = d.window
  requireValue(
    [30, 120, 480].includes(minutes) &&
      [2, 3, 5, 10].includes(limit) &&
      [1, 5, 15].includes(gapMinutes) &&
      Object.keys(d.window).length === 3,
    '请重新选择提醒时长、次数和间隔',
  )
  return { minutes, limit, gapMinutes }
}
const active = (a, space) => a && !a.sample && !a.paused && !a.removed && a.spaceIds.includes(space)
const stamp = (a) => (a.local ? 'local' : a.memberId)

export class Notices {
  constructor(runtime) {
    this.runtime = runtime
    const db = runtime.db.db
    this.latest = db.prepare('SELECT coalesce(max(rowid),0) AS pos FROM messages WHERE project=?')
    // Bind to the first arriving question even if someone handles it during
    // batching. A later question must never inherit the one-shot grant.
    this.firstAsk = db.prepare(`SELECT id FROM messages
      WHERE project=? AND rowid>? AND json_extract(data,'$.spaceId')=?
      AND json_extract(data,'$.from')=? AND json_extract(data,'$.to')=?
      AND json_extract(data,'$.kind')='ask' ORDER BY rowid LIMIT 1`)
    // Only a new, direct, unread delivery can consume a permit. Ignore sender
    // clocks, tool call contents, receipts, posts, decisions, and old backlog.
    this.canRemind = db.prepare(`SELECT 1 FROM messages m WHERE m.project=? AND m.id=? AND ${remindableAsk}`)
    this.arrival = db.prepare(`SELECT m.id FROM messages m
       JOIN deliveries d ON d.project=m.project AND d.id=m.id AND d.target=$target
       WHERE m.project=$pid AND m.rowid>$after AND d.state='delivered'
       AND json_extract(m.data,'$.spaceId')=$space AND json_extract(m.data,'$.from')=$sender
       AND json_extract(m.data,'$.to')=$target AND (json_extract(m.data,'$.kind')='reply' OR ${remindableAsk})
       AND json_extract(m.data,'$.status') IS NOT 'cancelled'
       AND ($recurring=0 OR json_extract(m.data,'$.kind')='ask' OR EXISTS (
         SELECT 1 FROM messages q
         JOIN deliveries qd ON qd.project=q.project AND qd.id=q.id AND qd.target=$sender
         WHERE q.project=m.project AND q.id=json_extract(m.data,'$.parentId')
         AND qd.state!='cancelled' AND json_extract(q.data,'$.kind')='ask'
         AND json_extract(q.data,'$.from')=$target AND json_extract(q.data,'$.to')=$sender
         AND json_extract(q.data,'$.spaceId')=$space AND json_extract(q.data,'$.status') IS NOT 'cancelled'
         AND m.rowid=${answerSQL('q')}
       ))
       ORDER BY m.rowid LIMIT 20`)
  }
  // Permit timing is independent of the transport's lease clock.
  now() {
    return Date.now()
  }
  get(id) {
    const r = this.runtime
    const lease = r.leases.get(id)
    if (!lease || Date.now() - lease.time > 25000 || r.closed || r.status === 'unauthorized') return
    return lease.notice
  }
  view(id) {
    const n = this.get(id)
    if (!n) return null
    const { mode, threadHint, session, state, spaceId, senderId, expiresAt, lastAt } = n
    return {
      mode,
      transport: n.transport,
      threadHint,
      session,
      state,
      questionId: n.questionId ?? null,
      replyOwnerId: n.replyOwnerId ?? null,
      supportsWindow: n.supportsWindow,
      supportsAnswer: n.supportsAnswer,
      answerOnce: !!n.answerOnce,
      incomingId: n.incomingId ?? null,
      grantId: n.grantId ?? null,
      window: n.window ? { ...n.window } : null,
      used: n.used ?? 0,
      nextAt: state === 'armed' ? (n.nextAt ?? null) : null,
      stopReason: n.stopReason ?? null,
      armed: state === 'armed' || state === 'answering',
      spaceId,
      senderId,
      expiresAt,
      lastAt,
      fetchedAt: n.fetchedAt ?? null,
      checkedEmpty: !!n.checkedEmpty,
      fetchedCount: n.fetchedCount ?? 0,
    }
  }
  // Resolve the human on the original device from its membership, never
  // from a display name. A different owner cannot inherit this consent.
  validOwner(sender, ownerId, questionId, spaceId, roster) {
    const { db, project } = this.runtime
    const owner = roster.find((row) => row.id === ownerId)
    if (!active(owner, spaceId) || owner.host !== 'Human' || sender.host === 'Human') return false
    if (sender.local) return owner.local && owner.id === project.humanId
    const binding = db.recipients(project.id, questionId, sender.id)[0]?.binding
    return (
      !owner.local &&
      !!sender.memberId &&
      sender.memberId === owner.memberId &&
      binding?.memberId === sender.memberId
    )
  }
  waitingForReply(id, n) {
    const { db, project } = this.runtime
    const q = db.get(project.id, n.questionId)
    if (!q || q.status === 'cancelled' || db.delivery(project.id, q.id, n.senderId) === 'cancelled')
      return false
    const first = db.answer(project.id, q.id)
    // A reply may have been handled during the debounce window. A later
    // follow-up must not take the place of the reply the user authorized.
    return (
      !first ||
      ((first.answeredBy === n.senderId || (n.replyOwnerId && first.answeredBy === n.replyOwnerId)) &&
        db.delivery(project.id, first.answerId, id) === 'delivered')
    )
  }
  finish(n, state, reason = null) {
    n.state = state
    n.stopReason = reason
    n.token = null
    delete n.batch
    delete n.noticeId
    this.runtime.changes.notify()
  }
  answerable(id, n) {
    const { db, project } = this.runtime
    const q = db.get(project.id, n.incomingId)
    return (
      q?.kind === 'ask' &&
      q.from === n.senderId &&
      q.to === id &&
      q.spaceId === n.spaceId &&
      !q.acceptedBy &&
      !q.ownerHelp &&
      q.status !== 'cancelled' &&
      db.delivery(project.id, q.id, id) === 'delivered' &&
      !db.answer(project.id, q.id) &&
      q
    )
  }
  // The one-shot batch contains only the first question. A follow-up is
  // new information, even if it arrived before the original prompt ran.
  // Leave both messages in the inbox without granting a second attempt.
  currentQuestion(id, n) {
    if (!this.answerable(id, n)) {
      this.finish(n, 'stopped', 'handled')
      return false
    }
    const { db, project } = this.runtime
    if (db.replyTips(project.id, [n.incomingId]).get(n.incomingId) !== n.incomingId) {
      this.finish(n, 'stopped', 'updated')
      return false
    }
    return true
  }
  // A grant governs future dispatches. Its final batch has its own read
  // deadline. Stopping or losing scope invalidates both immediately.
  reconcileOne(id, n, now = this.now()) {
    if (!n || this.get(id) !== n || (n.state !== 'armed' && !n.batch)) return
    const r = this.runtime
    const roster = r.roster()
    const sender = roster.find((a) => a.id === n.senderId)
    if (
      !active(
        roster.find((a) => a.id === id),
        n.spaceId,
      ) ||
      !active(sender, n.spaceId) ||
      stamp(sender) !== n.member ||
      (n.replyOwnerId && !this.validOwner(sender, n.replyOwnerId, n.questionId, n.spaceId, roster)) ||
      (n.state === 'armed' && n.questionId && !this.waitingForReply(id, n)) ||
      !r.project.spaces.some((s) => s.id === n.spaceId)
    )
      return this.finish(n, 'stopped', 'access')
    // The one-shot send grant has a hard deadline, including model time.
    // Ordinary read-only notices retain the separate post-dispatch read TTL.
    if (n.answerOnce && now >= n.expiresAt) return this.finish(n, 'expired')
    if (n.answerOnce && n.incomingId && !this.currentQuestion(id, n)) return
    if (n.state === 'sending' && now - n.lastAt >= 15000) return this.finish(n, 'failed')
    if (n.state === 'armed' && now >= n.expiresAt) {
      n.state = 'expired'
      n.token = null
      r.changes.notify()
    }
    if (n.batch && now >= n.lastAt + TTL) {
      if (n.state === 'armed' && !n.fetchedAt && !n.checkedEmpty)
        return this.finish(n, 'stopped', 'unfetched')
      delete n.batch
      delete n.noticeId
    }
  }
  reconcile(now = this.now()) {
    for (const [id, lease] of this.runtime.leases) this.reconcileOne(id, lease.notice, now)
  }
  stopMany(items) {
    const r = this.runtime
    requireValue(
      Array.isArray(items) && items.length > 0 && items.length <= r.leases.size,
      '提醒范围已变更，请重新核对',
    )
    const selected = new Set()
    // Validate the complete selection synchronously before stopping any
    // grant. A later grant on the same MCP connection is not a substitute.
    const now = this.now()
    for (const row of items) {
      const n = this.get(row?.id)
      this.reconcileOne(row?.id, n, now)
      requireValue(
        n &&
          !selected.has(n) &&
          ['armed', 'sending', 'answering'].includes(n.state) &&
          n.session === row.session &&
          n.grantId === row.grantId,
        '提醒范围已变更，请重新核对',
      )
      selected.add(n)
    }
    for (const n of selected) this.finish(n, 'stopped', 'manual')
    return { stopped: selected.size }
  }
  control(a, d, arm) {
    const r = this.runtime,
      n = this.get(a.id)
    requireValue(n && n.session === d.session, '连接已变更，请重新打开收信方式')
    if (!arm && d.grantId !== undefined) requireValue(n.grantId === d.grantId, '提醒已变更，请重新核对')
    this.reconcileOne(a.id, n)
    requireValue(
      n.state !== 'sending' || (!arm && (n.window || n.answerOnce)),
      '提醒正在提交，请稍后核对结果',
    )
    if (arm) {
      requireValue(
        !n.transport || (this.runtime.leases.get(a.id)?.inUse && n.waiting),
        '请在原会话重新开始监听',
      )
      requireValue(!['armed', 'answering'].includes(n.state), '已在等候下一条消息，请先停止旧提醒')
      const window = parseWindow(d, n)
      const roster = r.roster()
      const sender = roster.find((b) => b.id === d.senderId)
      requireValue(
        active(a, d.spaceId) && r.project.spaces.some((s) => s.id === d.spaceId),
        '当前会话不在此空间或已暂停',
      )
      requireValue(
        active(sender, d.spaceId) && sender.id !== a.id && stamp(sender),
        '请选择该空间内的另一位有效发件人',
      )
      requireValue(d.answerOnce === undefined || typeof d.answerOnce === 'boolean', '请核对答复权限')
      if (d.answerOnce) {
        requireValue(
          n.supportsAnswer && !window && d.questionId == null && sender.host !== 'Human',
          '仅可单独授权答复另一会话的下一个问题',
        )
      }
      if (d.questionId != null) {
        requireValue(typeof d.questionId === 'string' && d.questionId.length <= 100, '无效的问题')
        const q = r.db.get(r.project.id, d.questionId)
        requireValue(
          q?.kind === 'ask' &&
            q.from === a.id &&
            q.to === sender.id &&
            q.spaceId === d.spaceId &&
            q.status !== 'cancelled' &&
            ['queued', 'delivered', 'read'].includes(r.db.delivery(r.project.id, q.id, sender.id)) &&
            !r.db.answer(r.project.id, q.id),
          '该问题已答复、已取消或不属于当前会话',
        )
      }
      if (d.replyOwnerId != null)
        requireValue(
          (n.supportsWindow || n.transport) &&
            !!d.questionId &&
            typeof d.replyOwnerId === 'string' &&
            this.validOwner(sender, d.replyOwnerId, d.questionId, d.spaceId, roster),
          '仅可为原问题选择收件会话对应的负责人，请重新核对身份',
        )
      delete n.batch
      delete n.noticeId
      Object.assign(n, {
        replyOwnerId: d.replyOwnerId ?? null,
        window,
        answerOnce: d.answerOnce === true,
        incomingId: null,
        grantId: randomUUID(),
        used: 0,
        nextAt: null,
        stopReason: null,
        state: 'armed',
        questionId: d.questionId ?? null,
        spaceId: d.spaceId,
        senderId: sender.id,
        member: stamp(sender),
        expiresAt: Math.min(
          this.now() + (window ? window.minutes * MINUTE : TTL),
          this.runtime.leases.get(a.id)?.listenUntil ?? Infinity,
        ),
        after: this.latest.get(r.project.id).pos,
        token: randomUUID(),
        lastAt: null,
        checkedEmpty: false,
        fetchedAt: null,
        fetchedCount: 0,
      })
    } else if (n.state === 'armed' || n.state === 'sending' || n.batch) {
      this.finish(n, 'stopped', 'manual')
      return this.view(a.id)
    }
    r.changes.notify()
    return this.view(a.id)
  }
  async watch(a, lease, { mode, threadHint, supportsWindow, supportsAnswer }, signal) {
    const r = this.runtime
    requireValue(
      !r.closed && r.status !== 'unauthorized' && Date.now() - lease.time <= 25000,
      '本机连接已过期',
    )
    const claude = mode === 'claude' && a.host === 'Claude Code'
    requireValue(
      claude || (mode === 'codex' && a.host === 'Codex' && /^[0-9a-f]{8}$/.test(threadHint)),
      '当前身份不支持此提醒方式',
    )
    if (!lease.notice) {
      lease.notice = {
        mode,
        supportsWindow: supportsWindow === true,
        supportsAnswer: supportsAnswer === true,
        threadHint: claude ? null : threadHint,
        session: randomUUID(),
        state: 'idle',
        spaceId: null,
        senderId: null,
        expiresAt: null,
        lastAt: null,
      }
      r.changes.notify()
    }
    const n = lease.notice
    requireValue(
      n.mode === mode &&
        n.supportsWindow === (supportsWindow === true) &&
        n.supportsAnswer === (supportsAnswer === true) &&
        (claude || n.threadHint === threadHint) &&
        !n.waiting,
      '收信连接冲突',
    )
    n.waiting = true
    const until = Math.min(Date.now() + 17500, lease.listenUntil ?? Infinity)
    try {
      while (!signal?.aborted && !r.changes.closed && this.get(a.id) === n) {
        if (n.transport && ['expired', 'failed', 'stopped'].includes(n.state)) return {}
        const revision = r.changes.revision
        const now = this.now()
        this.reconcileOne(a.id, n, now)
        if (this.ready(n, now) && this.match(a.id, n).length) return { ready: n.token }
        let remaining = until - Date.now()
        if (n.state === 'armed' && n.nextAt > now) remaining = Math.min(remaining, n.nextAt - now)
        if (remaining <= 0) break
        await r.changes.wait(revision, remaining, signal)
      }
      return {}
    } finally {
      n.waiting = false
    }
  }
  ready(n, now) {
    return n.state === 'armed' && (!n.lastAt || ((n.fetchedAt != null || n.checkedEmpty) && now >= n.nextAt))
  }
  match(id, n) {
    if (n.questionId) {
      // Freeze a single first reply even when both senders reply within
      // the same debounce window. Ignore sender-provided timestamps.
      const { project, db } = this.runtime
      const first = db.answer(project.id, n.questionId)
      if (!first || !this.waitingForReply(id, n)) return []
      return [{ id: first.answerId }]
    }
    if (n.answerOnce) {
      const row = this.firstAsk.get(this.runtime.project.id, n.after, n.spaceId, n.senderId, id)
      if (!row) return []
      n.incomingId = row.id
      return this.currentQuestion(id, n) ? [row] : []
    }
    return this.arrival.all({
      pid: this.runtime.project.id,
      target: id,
      after: n.after,
      space: n.spaceId,
      sender: n.senderId,
      recurring: n.window ? 1 : 0,
    })
  }
  inbox(id, noticeId) {
    const n = this.get(id)
    this.reconcileOne(id, n)
    if (!n?.batch || n.checkedEmpty || noticeId !== n.noticeId) return []
    const { db, project } = this.runtime
    // Snapshot membership only. Recheck the current delivery, access and
    // answer state at read time. A later arrival never joins this batch.
    let handled = 0
    const rows = n.batch.flatMap((mid) => {
      if (db.delivery(project.id, mid, id) !== 'delivered') return []
      const m = db.get(project.id, mid)
      if (
        !m ||
        m.to !== id ||
        (m.from !== n.senderId && !(n.replyOwnerId && m.from === n.replyOwnerId)) ||
        m.spaceId !== n.spaceId ||
        m.status === 'cancelled'
      )
        return []
      if (
        n.questionId &&
        (m.kind !== 'reply' ||
          m.parentId !== n.questionId ||
          db.answer(project.id, n.questionId)?.answerId !== mid)
      )
        return []
      if (m.kind === 'ask' && !this.canRemind.get(project.id, mid)) {
        handled++
        return []
      }
      return [{ ...m, status: 'delivered' }]
    })
    // A real check that found only handled questions consumes its slot. Do
    // not invent a fetch receipt or let that prompt fetch later arrivals.
    if (!n.fetchedAt && handled > 0 && handled === n.batch.length) {
      n.checkedEmpty = true
      this.runtime.changes.notify()
    }
    // Record the first non-empty tool result on this lease only. This is
    // not an acknowledgement from the host and never updates deliveries.
    if (rows.length && !n.fetchedAt) {
      n.fetchedAt = this.now()
      n.fetchedCount = rows.length
      this.runtime.changes.notify()
    }
    return rows
  }
  // Recheck the user grant immediately before delivery. Mark spent before
  // returning, even when the transport subsequently loses the response.
  dispatch(id, token) {
    const n = this.get(id)
    const now = this.now()
    this.reconcileOne(id, n, now)
    if (!n || n.token !== token || !this.ready(n, now)) return {}
    const arrivals = this.match(id, n)
    if (!arrivals.length) return {}
    n.batch = arrivals.map((m) => m.id)
    // One burst costs one slot. Overflow stays in the ordinary inbox and
    // cannot keep draining the budget after the cooldown.
    n.after = this.latest.get(this.runtime.project.id).pos
    n.used++
    n.state = 'sending'
    n.lastAt = now
    n.checkedEmpty = false
    n.fetchedAt = null
    n.fetchedCount = 0
    n.nextAt = null
    // Native one-shot notifications may stay in a host queue after the
    // foreground command exits. Never let an old prompt fetch a newer batch.
    if (n.window || n.answerOnce || n.transport || n.replyOwnerId) n.noticeId = randomUUID()
    this.runtime.changes.notify()
    if (n.answerOnce) return { deliver: true, noticeId: n.noticeId, answerOnce: true }
    return n.noticeId ? { deliver: true, noticeId: n.noticeId } : { deliver: true }
  }
  result(id, { token, ok }) {
    const n = this.get(id)
    const now = this.now()
    this.reconcileOne(id, n, now)
    if (n?.state !== 'sending' || n.token !== token) return {}
    if (ok !== true) {
      this.finish(n, 'failed')
      return {}
    }
    n.token = null
    if (n.answerOnce) n.state = 'answering'
    else if (!n.window || n.used >= n.window.limit) n.state = 'sent'
    else if (now >= n.expiresAt) n.state = 'expired'
    else {
      n.state = 'armed'
      n.nextAt = n.lastAt + n.window.gapMinutes * MINUTE
      n.token = randomUUID()
    }
    this.runtime.changes.notify()
    return {}
  }
  answer(a, args) {
    const r = this.runtime
    const n = this.get(a.id)
    this.reconcileOne(a.id, n)
    requireValue(
      n?.answerOnce &&
        ['sending', 'answering'].includes(n.state) &&
        n.fetchedAt &&
        n.noticeId &&
        args.noticeId === n.noticeId &&
        n.incomingId === args.id,
      '没有匹配的单次答复授权，或该问题已处理。请停止，不要改用其他工具发送。',
    )
    requireValue(
      Object.keys(args).every((k) => ['id', 'noticeId', 'body', 'needsOwner'].includes(k)) &&
        (args.needsOwner === true
          ? args.body === undefined
          : args.needsOwner === undefined || args.needsOwner === false),
      '只能答复原问题，或请本机负责人处理',
    )
    const q = requireValue(this.answerable(a.id, n), '原问题已变化')
    const text = args.needsOwner ? null : field(args.body, 800)
    // Consume before routing. An uncertain failure may have committed a
    // message already. Never reissue, infer a different recipient or retry.
    this.finish(n, 'failed')
    if (args.needsOwner) {
      const result = r.router.referQuestion(a.id, q.id, '')
      this.finish(n, 'referred')
      return result
    }
    // Commit the local reply and read receipt together before relay I/O.
    const reply = r.router.replyIfOpen(a.id, q.id, text)
    this.finish(n, 'answered')
    return reply
  }
}
