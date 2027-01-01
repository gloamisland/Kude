// Standalone JavaScript gateway. Desktop builds resolve the operations to Rust.
import { createHash } from 'node:crypto'
export function operations({
  requireValue,
  field,
  attachmentInfo,
  guid,
  validId,
  validMentions,
  snapshot,
  routingVersion,
  eligibleAcceptor,
}) {
  return class {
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
          ['post','reply'].includes(kind) && to === '*' &&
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
            targets.some((t) => t.id === id && !t.paused && !t.removed),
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
}

export function admitMcp(_, p) {
  if (!p.expected || p.expected !== p.key || typeof p.lease !== 'string' || p.lease.length < 16)
    throw Error('接入凭据无效')
  if (p.replaced) throw Error('其他客户端正在使用本机的连接凭据，请在项目设置中切回')
  const active = p.current && p.now - p.current.time <= 25000
  const same = p.current?.lease === p.lease
  if (p.action === 'attach') {
    if (p.paired) throw Error('此身份已用于当前会话配对，请先断开配对')
    if (p.nativeBinding) throw Error('该身份已绑定原生插件会话，请从会话列表接入或重置身份')
    if (p.legacyBinding) throw Error('此身份已关联 Claude Code 原会话，请从本机会话列表接入或重置身份')
    if (p.revoked) throw Error('团队权限已撤销')
    if (active && !same) throw Error('此身份已由另一会话占用。请为新会话新增身份。')
    const native = p.codexHost && p.codexClient
    if (same && active && p.current.codexClient !== native) throw Error('宿主发生变化，请重新接入')
    return { same: same && active, native }
  }
  if (!same) throw Error('此连接已断开，请重新接入')
  if (['detach', 'noticeDisable'].includes(p.action)) return
  if (!['call', 'noticeWatch', 'noticeDispatch', 'noticeResult'].includes(p.action))
    throw Error('无效的宿主请求')
  if (p.revoked) throw Error('团队权限已撤销')
  if (!active) throw Error('本机连接已过期，请重新接入')
}
