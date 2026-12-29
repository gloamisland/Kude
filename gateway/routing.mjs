import { createHash, randomUUID } from 'node:crypto'
import { deliveryStatus } from './db.mjs'
import { checkAttachment } from './attachment.mjs'
import { validDirectoryText } from '../relay/resources.mjs'

export const requireValue = (x, reason) => {
  if (!x) throw new Error(reason)
  return x
}

export function field(value, max = 128, optional = false) {
  requireValue(
    typeof value === 'string' && value.trim().length <= max && !value.includes('\0'),
    '内容格式不正确或超过 ' + max + ' 个字符',
  )
  const v = value.trim()
  requireValue(optional || v, '请填写必要信息')
  return v
}

// A malformed public field can otherwise disconnect every identity on the
// device when the relay rejects a complete roster update.
export function directoryField(value, max = 128, optional = false) {
  const text = field(value, max, optional)
  requireValue(
    validDirectoryText(text, max > 128),
    max > 128 ? '说明中含有不可显示的控制字符，请删除后重试' : '名称不能换行或包含制表符、控制字符',
  )
  return text
}

function attachmentInfo(name, content) {
  return {
    name,
    bytes: checkAttachment(name, content),
    sha256: createHash('sha256').update(content).digest('hex'),
  }
}
export const guid = () => randomUUID()
const validId = (s) => typeof s === 'string' && /^[\w-]{1,100}$/.test(s)
const validMentions = (ids) =>
  Array.isArray(ids) &&
  ids.length > 0 &&
  ids.length <= 8 &&
  ids.every(validId) &&
  new Set(ids).size === ids.length
const snapshot = (a) => ({ name: a.name, owner: a.owner, host: a.host, memberId: a.memberId })
const retryDelay = (attempt) => Math.min(120000, 2000 * 2 ** Math.min(attempt, 6))
const eligible = (a, space) => !a.sample && a.spaceIds.includes(space)
// A version describes metadata the sender reviewed, not authority to send.
// Keep presence and roster ordering out so reconnects do not invalidate it.
export function routingVersion(project, from, spaceId, kind, targets) {
  const rows = targets.map((a) => [a.id, a.name, a.owner, a.host, a.role || '', !!a.paused])
  rows.sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
  return createHash('sha256')
    .update(JSON.stringify([project, from, spaceId, kind, rows]))
    .digest('hex')
}

// A human may take responsibility for an incoming ask on this device. The
// message still belongs to its original recipient and keeps its read state.
function eligibleAcceptor(m, actor, human, addresses) {
  const destination = addresses.get(m.to)
  const author = addresses.get(m.from)
  return !!(
    m.kind === 'ask' &&
    ['read', 'delivered'].includes(m.status) &&
    actor !== m.from &&
    (actor === human || (actor === m.to && !destination?.paused)) &&
    destination?.local &&
    eligible(destination, m.spaceId) &&
    author &&
    eligible(author, m.spaceId)
  )
}

export function canAccept(m, human, addresses) {
  return !m.acceptedBy && !m.answerId && eligibleAcceptor(m, human, human, addresses)
}

export class Router {
  constructor(store, project, relay, roster, onQueueChange = () => {}) {
    this.onQueueChange = onQueueChange
    this.db = store
    this.p = project
    this.relay = relay
    this.roster = roster
    this.online = new Set()
  }
  member(id, spaceId) {
    return this.roster().find((a) => a.id === id && a.spaceIds.includes(spaceId))
  }
  postTargets(from, spaceId, participants) {
    return this.roster().filter(
      (a) => eligible(a, spaceId) && a.id !== from && (!participants || participants.has(a.id)),
    )
  }
  replyAudience(from, spaceId, id) {
    const root = validId(id) && this.db.get(this.p.id, id)
    requireValue(
      root?.kind === 'post' &&
        root.to === '*' &&
        root.spaceId === spaceId &&
        !root.parentId &&
        this.p.spaces.some((s) => s.id === spaceId) &&
        this.member(from, spaceId)?.local,
      '无法核对原讨论的收件范围',
    )
    const participants = this.participants(root)
    requireValue(participants.has(from), '当前身份未参与原讨论')
    return this.postTargets(from, spaceId, participants)
      .map((a) => a.id)
      .sort()
  }
  previewPost(from, { spaceId, offset = 0, audienceVersion }) {
    const sender = this.member(from, spaceId)
    requireValue(
      sender?.local && !sender.paused && this.p.spaces.some((s) => s.id === spaceId),
      '不在当前空间',
    )
    const targets = this.postTargets(from, spaceId).sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
    const version = routingVersion(this.p.id, from, spaceId, 'post', targets)
    requireValue(
      Number.isSafeInteger(offset) && offset >= 0 && (offset === 0 || offset < targets.length),
      '收件人起始位置无效',
    )
    requireValue(
      (offset === 0 && audienceVersion === undefined) || audienceVersion === version,
      '收件范围已变化或缺少版本，请从第一页重新核对',
    )
    const end = offset + 24
    return {
      spaceId,
      audienceVersion: version,
      count: targets.length,
      nextOffset: end < targets.length ? end : null,
      recipients: targets.slice(offset, end).map(({ id, name, host, owner, role, paused }) => ({
        id,
        name,
        host,
        owner,
        role: (role || '').slice(0, 240).toWellFormed(),
        ...(role?.length > 240 ? { roleTruncated: true } : {}),
        paused: !!paused,
      })),
      notice:
        '包括离线、暂停的身份和成员。仅预览本机已同步的名单，不代表授权。核对全部页面后，已授权的 post_update 必须带上 audienceVersion，变化后停止并重新核对。',
    }
  }
  // For legacy posts without a shared recipient snapshot, limit replies to
  // confirmed participants known locally. Never infer recipients from today's roster.
  participants(root) {
    const { db, p } = this
    const local = db.recipients(p.id, root.id)
    const known = db.audience(p.id, root.id) ?? [root.from, ...local.map((r) => r.target)]
    const recipients = new Set(known)
    for (const r of local) if (r.state === 'cancelled') recipients.delete(r.target)
    return recipients
  }
  send(from, message) {
    const result = this.db.tx(() => this.#enqueue(from, message))
    if (!result.replayed) this.flush()
    return result
  }
  #enqueue(
    from,
    {
      to,
      spaceId,
      body,
      kind,
      parentId = null,
      requestKey,
      fileName,
      fileText,
      expectedMentions,
      mentions,
      expectedAudience,
      expectedRecipient,
      expectedReplyTip,
      recipientVersion,
      audienceVersion,
    },
  ) {
    const { p, db } = this
    const sender = this.member(from, spaceId)
    requireValue(sender?.local && !sender.paused, '当前身份未加入此空间或已暂停')
    requireValue(
      p.spaces.some((s) => s.id === spaceId),
      '空间不存在',
    )
    const m = {
      id: guid(),
      from,
      to,
      spaceId,
      kind,
      parentId,
      body: field(body, 8000),
      createdAt: Date.now(),
    }
    if (fileName !== undefined || fileText !== undefined) {
      requireValue(['ask', 'post', 'reply'].includes(kind), '此消息不能带附件')
      m.attachment = attachmentInfo(fileName, fileText)
    }
    if (mentions !== undefined) {
      requireValue(
        kind === 'post' &&
          validMentions(mentions) &&
          (expectedAudience !== undefined || audienceVersion !== undefined),
        '请核对空间收件名单，选择 1 至 8 个不同的会话',
      )
      m.mentions = [...mentions].sort()
    }
    let participants
    if (kind === 'decision') {
      requireValue(from !== p.humanId && to === p.humanId && !parentId, '决策仅能交给本机负责人')
      m.status = 'pending'
    } else if (kind === 'reply') {
      const root = validId(parentId) && db.get(p.id, parentId)
      requireValue(root && root.spaceId === spaceId && !root.parentId, '原讨论不存在')
      if (root.to === '*') {
        participants = this.participants(root)
        requireValue(participants.has(from), '该身份未参与原讨论')
      }
      requireValue(
        root.to === '*'
          ? to === '*'
          : (from === root.from || from === root.to || from === p.humanId) &&
              (to === root.to || to === root.from),
        '回复必须返回原讨论的参与方',
      )
      requireValue(
        root.to === '*' || db.delivery(p.id, root.id, to) !== 'cancelled',
        '原消息已停止投递，请新建提问',
      )
    } else {
      requireValue(parentId === null && (to === '*' ? kind === 'post' : kind === 'ask'), '不支持的消息类型')
    }
    const targets =
      to === '*'
        ? this.postTargets(from, spaceId, participants)
        : [requireValue(this.member(to, spaceId), '目标身份没有加入此空间')]
    requireValue(to !== from, '请选择另一个收件人')
    requireValue(!targets.some((t) => t.sample), '示例角色无法真实收信，请接入本机 Agent')
    if (participants) requireValue(targets.length, '原讨论没有可投递的收件人')
    let hash
    if (requestKey !== undefined) {
      requireValue(
        typeof requestKey === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(requestKey),
        'requestKey 需为 1 至 128 个英文字母、数字、点、冒号、短横线或下划线',
      )
      hash = createHash('sha256').update(requestKey).digest('hex')
      const id = db.sentRequest(p.id, from, hash)
      if (id) {
        const previous = db.get(p.id, id)
        requireValue(
          previous &&
            previous.from === from &&
            previous.to === to &&
            previous.spaceId === spaceId &&
            previous.kind === kind &&
            (previous.parentId ?? null) === parentId &&
            previous.body === m.body &&
            JSON.stringify(previous.attachment) === JSON.stringify(m.attachment) &&
            JSON.stringify(previous.mentions) === JSON.stringify(m.mentions),
          '此 requestKey 已用于另一条消息。请核对原记录，本次未发送。',
        )
        // Return only the original identifier. Never recalculate or extend
        // delivery for new participants, or revive a cancelled recipient.
        return { id, kind, replayed: true }
      }
    }
    if (m.mentions)
      requireValue(
        m.mentions.every((id) =>
          targets.some((t) => t.id === id && t.host !== 'Human' && !t.paused && !t.removed),
        ),
        '提醒对象已变化，请重新选择空间内的会话',
      )
    if (m.mentions && expectedAudience !== undefined)
      requireValue(
        Array.isArray(expectedMentions) &&
          expectedMentions.length === m.mentions.length &&
          m.mentions.every((id) => {
            const t = targets.find((a) => a.id === id)
            const known = expectedMentions.find((a) => a?.id === id)
            return known && ['name', 'role', 'host', 'owner'].every((k) => known[k] === (t[k] ?? ''))
          }),
        '提醒对象的分工已变化，请移除后重新选择',
      )
    if (expectedReplyTip !== undefined)
      requireValue(
        kind === 'reply' && to !== '*' && db.replyTips(p.id, [parentId]).get(parentId) === expectedReplyTip,
        '原讨论有新消息，未发送。请核对后再回复。',
      )
    if (recipientVersion !== undefined)
      requireValue(
        kind === 'ask' && recipientVersion === routingVersion(p.id, from, spaceId, kind, targets),
        '收件人信息或职责已变化，未发送。请重新核对，不要改投或去掉版本重试。',
      )
    if (audienceVersion !== undefined)
      requireValue(
        kind === 'post' && audienceVersion === routingVersion(p.id, from, spaceId, kind, targets),
        '收件范围或分工已变化，未发送。请重新预览，不要去掉版本重试。',
      )
    // A desktop roster may change between rendering the draft and committing
    // it. Compare only stable address fields, never transient presence. These
    // expectations stay local and are not part of the stored or relayed message.
    if (expectedAudience !== undefined) {
      requireValue(
        (kind === 'post' || (kind === 'reply' && to === '*')) &&
          expectedAudience ===
            targets
              .map((a) => a.id)
              .sort()
              .join(','),
        '空间参与者已变化，消息未发送。请核对当前收件范围。',
      )
    }
    if (expectedRecipient !== undefined) {
      requireValue(
        to !== '*' &&
          expectedRecipient &&
          ['id', 'name', 'owner', 'host', 'role'].every(
            (field) => expectedRecipient[field] === (targets[0][field] ?? ''),
          ),
        '收件人信息已变化，消息未发送。请核对当前身份和职责。',
      )
    }
    const audience = kind === 'post' ? [from, ...targets.map((a) => a.id)] : undefined
    if ((audience || m.attachment) && targets.some((a) => !a.local)) {
      requireValue(
        (!audience || audience.length <= 384) &&
          Buffer.byteLength(JSON.stringify({ audience, message: m, fileText })) < 64000,
        '收件人和正文总长度超过中继限制，请缩小范围或缩短正文',
      )
    }
    db.put(p.id, m, fileText)
    if (kind === 'reply' && from === p.humanId && to === db.get(p.id, parentId)?.from)
      db.dropAnswerDraft(p.id, parentId)
    if (hash) db.rememberRequest(p.id, from, hash, m.id)
    if (audience) db.setAudience(p.id, m.id, audience)
    for (const recipient of targets) {
      db.deliver(p.id, m.id, recipient.id, recipient.local ? 'delivered' : 'queued', snapshot(recipient))
    }
    return m
  }
  openAsk(actor, id) {
    const { p, db } = this
    const q = validId(id) && db.get(p.id, id)
    requireValue(
      q?.kind === 'ask' && q.to === actor && !q.parentId && q.status !== 'cancelled',
      '只能答复直接发给当前会话的原问题',
    )
    const recipient = this.member(actor, q.spaceId)
    const sender = this.member(q.from, q.spaceId)
    const delivery = db.recipients(p.id, id, actor)[0]
    requireValue(
      !p.accessBlocked &&
        recipient?.local &&
        !recipient.sample &&
        !recipient.paused &&
        sender &&
        !sender.sample &&
        !sender.removed &&
        !sender.paused &&
        ['delivered', 'read'].includes(delivery?.state) &&
        (!delivery.binding.senderMemberId || delivery.binding.senderMemberId === sender.memberId),
      '身份、空间或收件权限已变化，请停止答复',
    )
    requireValue(!db.answer(p.id, id), '原问题已有答复，请勿重复发送')
    requireValue(!q.ownerHelp, '原问题已交给负责人判断，请停止答复')
    requireValue(!q.acceptedBy || q.acceptedBy === actor, '原问题已由其他人接手，请停止答复')
    return q
  }
  referQuestion(actor, id, note, draft) {
    const { p, db } = this
    return db.tx(() => {
      const q = this.openAsk(actor, id)
      requireValue(
        q.from !== p.humanId && this.member(p.humanId, q.spaceId)?.local,
        '不能将本人发起的问题交还本人代答，请向本人确认',
      )
      // Preserve the original acceptance receipt. No read or external reply.
      db.refer(p.id, q, p.humanId, note)
      if (draft) {
        db.saveAnswerDraft(p.id, id, draft)
        return { status: 'drafted', id }
      }
      return { status: 'referred', id }
    })
  }
  replyIfOpen(actor, id, body, expectedReplyTip) {
    const { p, db } = this
    // The decision, outbox insert and local read receipt share one transaction.
    // No relay I/O until commit, and no caller-supplied destination or space.
    const reply = db.tx(() => {
      const q = this.openAsk(actor, id)
      if (expectedReplyTip !== undefined)
        requireValue(
          db.replyTips(p.id, [id]).get(id) === expectedReplyTip,
          '原问题已有新追问，未发送。请先查收最新内容。',
        )
      const result = this.#enqueue(actor, {
        kind: 'reply',
        to: q.from,
        spaceId: q.spaceId,
        parentId: id,
        body,
      })
      this.#read(q, actor)
      return result
    })
    this.flush()
    return { status: 'answered', id: reply.id, parentId: id }
  }
  decide(id, approved, body) {
    const { p, db } = this
    const original = db.get(p.id, id)
    requireValue(
      original?.status === 'pending' &&
        original.to === p.humanId &&
        original.kind === 'decision' &&
        typeof approved === 'boolean',
      '没有对应的待决策请求',
    )
    const note = field(body || '', 7800, true)
    const m = {
      id: guid(),
      from: p.humanId,
      to: original.from,
      spaceId: original.spaceId,
      kind: 'reply',
      parentId: id,
      body: (approved ? '已批准' : '已驳回') + (note ? ' · ' + note : ''),
      createdAt: Date.now(),
    }
    db.tx(() => {
      db.replace(p.id, { ...original, status: approved ? 'approved' : 'rejected' })
      db.put(p.id, m)
      db.deliver(p.id, m.id, m.to, 'delivered')
      db.mark(p.id, id, p.humanId, 'read')
    })
    return m
  }
  accept(actor, id) {
    const { p, db } = this
    const result = db.tx(() => {
      const m = requireValue(validId(id) && db.get(p.id, id), '未找到问题')
      requireValue(m.kind === 'ask' && m.status !== 'cancelled', '只能接手有效的定向提问')
      const addresses = new Map(this.roster().map((a) => [a.id, a]))
      const row = db.recipients(p.id, id, m.to)[0]
      requireValue(!db.answer(p.id, id), '问题已有回复')
      requireValue(
        eligibleAcceptor({ ...m, status: row?.state }, actor, p.humanId, addresses),
        '只有原收件人或其本机负责人可以接手问题',
      )
      if (m.acceptedBy) {
        requireValue(m.acceptedBy === actor, '此问题已有其他人接手，请查看原讨论')
        return { id, acceptedBy: actor, acceptedAt: m.acceptedAt }
      }
      const marker = { id, acceptedBy: actor, acceptedAt: Date.now() }
      db.replace(p.id, { ...m, ...marker })
      if (!addresses.get(m.from).local) {
        db.enqueueReceipt(p.id, id, m.to, m.from, m.spaceId, row.state === 'read', row.binding.wantConfirm)
      }
      return marker
    })
    this.flush()
    return result
  }
  details(id) {
    const { p, db } = this
    const m = requireValue(validId(id) && db.get(p.id, id), '未找到消息')
    const summary = { total: 0, queued: 0, delivered: 0, read: 0, cancelled: 0 }
    const addresses = new Map(
      this.roster()
        .filter((a) => eligible(a, m.spaceId))
        .map((a) => [a.id, a]),
    )
    const author = addresses.get(m.from)
    const link = this.relay()
    const rows = db.recipients(p.id, id)
    const followUps = rows.some((r) => r.state === 'queued')
      ? db.pendingFollowUps(p.id, m.parentId || id, m.parentId && m.to === '*' ? m.from : null)
      : null
    const recipients = rows.map((row) => {
      const { target, state, binding } = row
      const peer = addresses.get(target)
      const first = state === 'queued' && followUps?.get(target)
      const followUp = !m.parentId && first
      const parentState = state === 'queued' && m.parentId ? db.delivery(p.id, m.parentId, target) : null
      const blocked = parentState === 'cancelled'
      let reason = ''
      if (state === 'queued') {
        if (blocked) reason = '原消息已停止投递。请取消这条补充，仍需发送时请另开讨论。'
        else if (p.connectionReplaced) reason = '此身份已在其他客户端连接，本机已暂停收发'
        else if (link?.status === 'unauthorized') reason = '当前设备的团队访问已撤销'
        else if (!author?.local || author.paused) reason = '发件身份暂停或已退出空间'
        else if (!peer || peer.local || (binding.memberId && peer.memberId !== binding.memberId))
          reason = '收件身份已退出或访问已撤销'
        else if (!link || (link.status && link.status !== 'online')) reason = '本机未连接团队服务'
        else if (!peer.gatewayOnline) reason = '对方设备离线，上线后自动补投'
        else if (parentState === 'queued') reason = '等待原消息送达，确认后自动发送补充'
        else if (m.parentId && first && first.id !== id)
          reason = '同一讨论中有较早的回复待发。前一条送达或停止投递后，这条会自动发送。'
      }
      const ready = state === 'queued' && !reason
      const identity = peer || binding
      if (ready) reason = row.attempts ? '等待对方设备确认，超时自动重试' : '等待发送'
      if (state === 'cancelled') reason = '已停止后续重试，无法撤回在途消息'
      summary.total++
      summary[state]++
      return {
        target,
        name: identity.name || target,
        owner: identity.owner || '',
        host: identity.host || '',
        state,
        attempts: row.attempts || 0,
        lastAttemptAt: row.lastAttemptAt || null,
        nextAttemptAt: ready && row.nextAttemptAt > 0 ? row.nextAttemptAt : null,
        updatedAt: row.updatedAt || m.createdAt,
        reason,
        canRetry: ready,
        canCancel: state === 'queued' && !followUp,
        ...(followUp && { followUp }),
        ...(blocked && { blocked: true }),
      }
    })
    const status = m.status || deliveryStatus(summary)
    const result = { id, status, summary, recipients }
    if (m.kind === 'ask') {
      if (m.acceptedBy) Object.assign(result, { acceptedBy: m.acceptedBy, acceptedAt: m.acceptedAt })
      Object.assign(result, db.answer(p.id, id))
      result.canAccept = canAccept({ ...m, ...result }, p.humanId, addresses)
    }
    return result
  }
  retry(id, target = null) {
    requireValue(target === null || validId(target), '收件地址无效')
    const { db, p } = this
    const pending = this.details(id).recipients.filter((r) => r.canRetry && (!target || target === r.target))
    requireValue(pending.length, '收件设备尚未就绪或已无需重试')
    if (db.editOutbox) return this.editQueue('retry', id, pending)
    db.tx(() => {
      for (const r of pending) db.expedite(p.id, id, r.target)
    })
    this.flush()
    return this.details(id)
  }
  cancel(id, target = null) {
    requireValue(target === null || validId(target), '收件地址无效')
    const { db, p } = this
    const pending = this.details(id).recipients.filter(
      (r) => r.state === 'queued' && (!target || target === r.target),
    )
    requireValue(pending.length, '只能取消待发送的收件项')
    requireValue(!pending.some((r) => r.followUp), '请先停止向同一收件人投递待发送的补充消息')
    if (db.editOutbox) return this.editQueue('cancel', id, pending)
    db.tx(() => {
      for (const r of pending) db.mark(p.id, id, r.target, 'cancelled')
    })
    if (db.get(p.id, id)?.parentId) this.flush()
    return this.details(id)
  }
  // SQLite TEMP triggers only observe writes on their own connection. An
  // operator edit on the Rust connection invalidates an outstanding snapshot.
  queueEdits = 0
  queueRevision = 0
  async editQueue(action, id, pending) {
    this.queueEdits++
    this.queueRevision++
    try {
      await this.db.editOutbox({
        project: this.p.id, id, action, now: Date.now(), targets: pending.map(r => r.target),
      })
    } finally {
      if (!--this.queueEdits) this.flush()
    }
    return this.details(id)
  }
  flush(reconcile = false) {
    const { p, db } = this
    const c = this.relay()
    const now = Date.now()
    if (!c || c.status === 'unauthorized') return
    if (c.directoryReady === false) {
      // A cached peer enables offline addressing only. Do not scan a large
      // disk backlog or consume attempts until the relay confirms membership.
      if (reconcile) this.online.clear()
      return
    }
    if (reconcile) {
      const roster = this.roster()
      if (c.directoryReady) db.pruneReceipts(p.id, roster)
      const ready = new Set(roster.filter((a) => !a.local && !a.sample && a.gatewayOnline).map((a) => a.id))
      db.wakeTargets(
        p.id,
        [...ready].filter((id) => !this.online.has(id)),
      )
      this.online = ready
    }
    if (this.queueEdits || !db.due(p.id, now)) return
    if (this.receiving || this.preparing) {
      this.flushAgain = true
      return
    }
    const plan = this.routePlan()
    if (!plan) return
    if (db.prepareOutbox) {
      this.batchDone = this.prepareBatch(c, plan, now)
      return
    }
    const { routes, receiptOnly } = plan
    // Both queues have bounded work per pass; a receiver never waits for the
    // sender to become idle before it can acknowledge durable storage.
    for (const r of db.receipts(p.id, routes.concat(receiptOnly), now, 16)) {
      const read = !!r.isRead
      const sent = c.send({
        type: 'receipt',
        from: r.source,
        to: r.target,
        spaceId: r.space,
        id: r.id,
        read,
        ...(r.acceptedBy ? { acceptedBy: r.acceptedBy } : {}),
        wantConfirm: !!r.wantsConfirm,
      })
      if (!sent) break
      if (!r.wantsConfirm || r.attempts >= 7) {
        db.confirmReceipt(p.id, r.id, r.source, r.target, r.space, read)
      } else db.receiptAttempt(p.id, r.id, r.source, r.attempts + 1, now + retryDelay(r.attempts))
    }
    for (const r of db.pending(p.id, routes, now, 20)) {
      const message = JSON.parse(r.data)
      if (message.attachment) message.fileText = db.fileText(p.id, message.id)
      const audience = message.kind === 'post' ? db.audience(p.id, message.id) : undefined
      if (
        !c.send({
          from: message.from,
          to: r.target,
          spaceId: message.spaceId,
          type: 'message',
          message,
          audience,
          wantConfirm: true,
        })
      )
        break
      db.attempted(p.id, message.id, r.target, r.attempts + 1, now, now + retryDelay(r.attempts))
    }
  }
  routePlan() {
    const routes = []
    const receiptOnly = []
    let hasRemote = false
    for (const a of this.roster()) {
      if (a.sample || (!a.local && !a.gatewayOnline)) continue
      if (!a.local) hasRemote = true
      // A paused session cannot send or read. Its gateway can still accept a
      // delivery and acknowledge durable storage, exactly as for local mail.
      const allowed = a.local && a.paused ? receiptOnly : routes
      for (const space of a.spaceIds) allowed.push([a.id, space, a.local ? null : a.memberId])
    }
    return hasRemote ? { routes, receiptOnly } : null
  }
  async prepareBatch(c, plan, now) {
    const { db, p } = this
    this.preparing = true
    const watch = db.watchOutbox(p.id)
    try {
      const entries = []
      const revision = this.queueRevision
      const batch = await db.prepareOutbox({ project: p.id, now, ...plan })
      if (revision !== this.queueRevision) {
        this.flushAgain = true
        return
      }
      if (c !== this.relay() || !c.directoryReady || c.status === 'unauthorized') return
      // Never send an async snapshot after cancellation, a changed binding or
      // a pause. No await is allowed between this check and the last send.
      if (JSON.stringify(plan) !== JSON.stringify(this.routePlan())) {
        this.flushAgain = true
        return
      }
      // Stop watching before recording attempts. Multiple recipients can
      // share one post ID and all of them belong to this same snapshot.
      watch.close()
      const sentAt = Date.now()
      for (const { packet, attempts, due } of batch.receipts) {
        if (watch.dirty.has(packet.id)) {
          this.flushAgain = true
          continue
        }
        if (!c.send(packet)) break
        entries.push({ ...packet, attempts, due })
      }
      for (const { packet, data, fileText, attempts, due } of batch.messages) {
        packet.message = JSON.parse(data)
        if (watch.dirty.has(packet.message.id) || watch.dirty.has(packet.message.parentId)) {
          this.flushAgain = true
          continue
        }
        if (fileText !== undefined) packet.message.fileText = fileText
        if (!c.send(packet)) break
        entries.push({ type: 'message', id: packet.message.id, to: packet.to, attempts, due })
      }
      const changed = (entries.length && await db.commitOutbox({ project: p.id, now: sentAt, entries })) || this.outboxError
      this.outboxError = undefined
      if (changed) this.onQueueChange()
    } catch {
      if (c === this.relay() && !this.outboxError) {
        this.outboxError = '待发送消息处理失败，将自动重试'
        this.onQueueChange()
      }
      this.flushAgain = false
    } finally {
      watch.close()
      this.preparing = false
      if (this.flushAgain) {
        this.flushAgain = false
        // Coalesce overlapping sends and back off under continuous writes.
        setTimeout(() => this.flush(), 40).unref()
      }
    }
  }
  receive(packet) {
    const { p, db } = this
    const { from, to, spaceId, message: m, type, memberId } = packet
    if ((packet.projectId && packet.projectId !== p.id) || !validId(memberId)) return
    const sender = this.member(from, spaceId)
    const recipient = this.member(to, spaceId)
    if (!recipient?.local || !sender || sender.local || sender.sample || sender.memberId !== memberId) return
    if (type === 'receipt' || type === 'confirmed') {
      if (!validId(packet.id) || typeof packet.read !== 'boolean') return
      const local = db.get(p.id, packet.id)
      if (!local || local.spaceId !== spaceId) return
      if (type === 'confirmed') {
        // A delayed acknowledgement for the original delivery must not drop
        // an acceptance queued later with the same read flag.
        if (local.acceptedBy !== packet.acceptedBy) return
        if (local.from === from && (local.to === to || local.to === '*'))
          db.confirmReceipt(p.id, local.id, to, from, spaceId, packet.read)
        return
      }
      if (local.from !== to || (local.to !== '*' && local.to !== from)) return
      const delivery = db.recipients(p.id, local.id, from)[0]
      if (!delivery || (delivery.binding.memberId && delivery.binding.memberId !== memberId)) return
      // Legacy pending rows have no counter. Newly-created rows never accept
      // unsolicited confirmations before at least one actual send attempt.
      if (delivery.attempts === 0) return
      const { acceptedBy } = packet
      if (acceptedBy !== undefined) {
        if (!validId(acceptedBy) || local.kind !== 'ask' || local.to !== from) return
        const actor = this.member(acceptedBy, spaceId)
        if (
          acceptedBy !== from &&
          (!actor || actor.local || actor.sample || actor.host !== 'Human' || actor.memberId !== memberId)
        )
          return
        if (local.acceptedBy && local.acceptedBy !== acceptedBy) return
      }
      this.applyReceipt(packet, local, ['queued', 'cancelled'].includes(delivery.state))
      return
    }
    if (type !== 'message' || !m || m.from !== from || m.spaceId !== spaceId || !validId(m.id)) return
    if (m.to !== to && m.to !== '*') return
    if (m.kind === 'reply') {
      if (!validId(m.parentId)) return
      const root = db.get(p.id, m.parentId)
      // Do not surface orphan replies. If the parent is still travelling its
      // sender can deliver it first, then the existing idempotent retry works.
      if (!root || root.spaceId !== spaceId || root.parentId || (root.to === '*') !== (m.to === '*')) return
      if (root.to === '*') {
        const allowed = this.participants(root)
        if (!allowed.has(from) || !allowed.has(to) || (to !== root.from && !db.delivery(p.id, root.id, to)))
          return
      } else {
        if (root.kind !== 'ask' || ![root.from, root.to].includes(to)) return
        const outgoing = root.from === to
        const counterpart = outgoing ? root.to : root.from
        if (from !== counterpart && sender.host !== 'Human') return
        // A participant can reply in person, then retire their Agent while
        // the other gateway is offline. Use the original membership, never a
        // matching display name. Both live endpoints were checked above.
        const original = db.recipients(p.id, root.id, root.to)[0]
        if (!original || (outgoing && original.attempts === 0)) return
        const bound = outgoing ? original.binding.memberId : original.binding.senderMemberId
        const current = this.member(counterpart, spaceId)
        if (current && current.memberId !== memberId) return
        if ((bound ?? current?.memberId) !== memberId) return
      }
    } else if (m.parentId != null || (m.to === '*' ? m.kind !== 'post' : m.kind !== 'ask')) return
    const audience = packet.audience
    if (
      audience != null &&
      (m.kind !== 'post' ||
        !Array.isArray(audience) ||
        audience.length > 384 ||
        !audience.every(validId) ||
        !audience.includes(from) ||
        !audience.includes(to) ||
        new Set(audience).size !== audience.length)
    )
      return
    if (
      m.mentions !== undefined &&
      (m.kind !== 'post' ||
        !audience ||
        !validMentions(m.mentions) ||
        !m.mentions.every((id) => id !== from && audience.includes(id)))
    )
      return
    let attachment
    if (m.attachment !== undefined || m.fileText !== undefined) {
      try {
        attachment = attachmentInfo(m.attachment?.name, m.fileText)
      } catch {
        return
      }
      if (attachment.sha256 !== m.attachment.sha256 || attachment.bytes !== m.attachment.bytes) return
    }
    const body = field(m.body, 8000)
    const existing = db.get(p.id, m.id)
    if (
      existing &&
      (existing.from !== from ||
        existing.to !== m.to ||
        existing.spaceId !== spaceId ||
        existing.body !== body ||
        JSON.stringify(existing.attachment) !== JSON.stringify(attachment) ||
        JSON.stringify(existing.mentions) !== JSON.stringify(m.mentions) ||
        existing.kind !== m.kind ||
        (existing.parentId ?? null) !== (m.parentId ?? null))
    )
      return
    if (existing && m.kind === 'post') {
      const prior = db.audience(p.id, m.id)
      if (prior && !prior.includes(to)) return
      if (audience && JSON.stringify(prior) !== JSON.stringify(audience)) return
    }
    this.applyMessage(packet, recipient, !existing, {
      id: m.id, from, to: m.to, spaceId, kind: m.kind, parentId: m.parentId || null,
      ...(m.mentions && { mentions: m.mentions }),
      ...(attachment && { attachment }),
      body,
    })
  }
  // Serialize per project so replies cannot pass their parent during native reads.
  // A dropped frame receives no acknowledgement and remains in the sender's queue.
  enqueueInbound(packet) {
    if ((this.inboundCount || 0) >= 128) return
    this.inboundCount = (this.inboundCount || 0) + 1
    const link = this.relay()
    this.inbound = (this.inbound || Promise.resolve())
      .then(() => this.receiveNative(link, packet))
      .catch(() => {
        if (link && this.relay() === link && !this.inboundError) {
          this.inboundError = '无法核验团队消息，等待对方重试'
          this.onQueueChange()
        }
      })
      .finally(() => { this.inboundCount-- })
    return this.inbound
  }
  async receiveNative(link, packet) {
    const { db, p } = this
    const active = () => link && link === this.relay() && link.directoryReady && !p.accessBlocked
    if (!active()) return
    // Never allow a native commit to invalidate a batch between its SQLite
    // read and send. Only this project waits, and no DB lock crosses IPC.
    this.receiving = true
    let flush = false
    try {
      if (this.preparing) await this.batchDone
      if (!active()) return
      const result = await db.commitInbound({ project: p.id, packet })
      if (!result) return
      this.inboundError = undefined
      this.onQueueChange()
      if (!active()) return
      if (result.confirm && this.member(packet.from, packet.spaceId)?.memberId === packet.memberId)
        link.send(result.confirm)
      flush = result.type === 'message' || result.first
    } finally {
      this.receiving = false
      if (flush || this.flushAgain) {
        this.flushAgain = false
        if (active()) this.flush()
      }
    }
  }
  applyReceipt(packet, local, first) {
    const { p, db } = this
    const { from, to, spaceId, acceptedBy } = packet
    db.tx(() => {
      db.mark(p.id, local.id, from, packet.read ? 'read' : 'delivered')
      if (acceptedBy && !local.acceptedBy) {
        db.replace(p.id, { ...local, acceptedBy, acceptedAt: Date.now() })
      }
    })
    if (packet.wantConfirm === true)
      this.relay()?.send({
        type: 'confirmed',
        id: local.id,
        spaceId,
        from: to,
        to: from,
        read: packet.read,
        ...(acceptedBy ? { acceptedBy } : {}),
      })
    // Release dependent messages on first confirmation, not on duplicate
    // receipts. Even a brief reconnect can complete the whole exchange.
    if (
      first &&
      db.hasPendingFollowUp(
        p.id,
        local.parentId || local.id,
        from,
        local.parentId && local.to === '*' ? local.from : null,
      )
    )
      this.flush()
  }
  applyMessage(packet, recipient, isNew, m) {
    const { p, db } = this
    const { from, to, spaceId, memberId, audience } = packet
    db.tx(() => {
      if (isNew) {
        db.put(p.id, { ...m, createdAt: Date.now() }, packet.message.fileText)
        if (audience) db.setAudience(p.id, m.id, audience)
      }
      db.deliver(p.id, m.id, to, 'delivered', {
        ...snapshot(recipient),
        ...(m.kind === 'ask' && { senderMemberId: memberId }),
        wantConfirm: packet.wantConfirm === true,
      })
      db.enqueueReceipt(
        p.id,
        m.id,
        to,
        from,
        spaceId,
        db.delivery(p.id, m.id, to) === 'read',
        packet.wantConfirm === true,
      )
    })
    this.flush()
  }
  markRead(agent, id) {
    const { p, db } = this
    const m = db.get(p.id, id)
    requireValue(
      m &&
        agent.spaceIds.includes(m.spaceId) &&
        ['read', 'delivered'].includes(db.delivery(p.id, id, agent.id)),
      '未找到指定的收件',
    )
    db.tx(() => this.#read(m, agent.id))
    this.flush()
    return { ok: true }
  }
  #read(m, actor) {
    const { p, db } = this
    db.mark(p.id, m.id, actor, 'read')
    if (!this.member(m.from, m.spaceId)?.local) {
      const row = db.recipients(p.id, m.id, actor)[0]
      db.enqueueReceipt(p.id, m.id, actor, m.from, m.spaceId, true, row.binding.wantConfirm)
    }
  }
}
