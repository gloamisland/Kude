import React, { useEffect, useState } from 'react'
import { ArrowRightLeft, ArrowRight, Check, Plus, Clock3 } from 'lucide-react'
import { CommandHelp, useApp, useQuery, Modal, Field, human } from './kit'
import { recipientSnapshot } from './QuestionState'
import { checkUpdateWork } from './updateGuard.mjs'

// A handover contains only text reviewed by the owner. Never reuse the
// sender's grant, pairing, history or outstanding permissions in a new session.
export function TaskTransfer() {
  const {
    session,
    handoffDrafts = [],
    modal,
    actor,
    agents,
    spaces,
    me,
    relay,
    open,
    close,
    busy,
    run,
    go,
    revision,
    messages,
    canLaunch,
    toast,
  } = useApp()
  const eligible = agents.filter(
    (a) =>
      a.local &&
      !human(a) &&
      !a.sample &&
      !a.removed &&
      !a.paused &&
      a.spaceIds.length === 1 &&
      (!modal.spaceId || a.spaceIds[0] === modal.spaceId),
  )
  const key = modal.source || session.transferSource?.[modal.spaceId] || eligible[0]?.id
  const [from, choose] = useState(key)
  const sid = modal.spaceId || actor[from]?.spaceIds[0]
  const space = spaces.find((s) => s.id === sid)
  const initial = (id) => {
    const own = session.transfers?.get(id)
    const ready = handoffDrafts.find((d) => d.source === id)
    if (own || !ready) return own || {}
    return { text: ready.text, ownerVersion: ready.ownerVersion, handoffId: ready.id }
  }
  const [saved, set] = useState(() => initial(from))
  const [discarding, confirmDiscard] = useState(false)
  const source = eligible.find((a) => a.id === from)
  const targets = eligible.filter((a) => a.id !== from && a.spaceIds[0] === sid)
  const target = targets.find((a) => a.id === saved.target)
  const save = (patch) => {
    const next = { ...saved, spaceId: sid, ...patch }
    session.transfers ??= new Map()
    session.transfers.set(from, next)
    checkUpdateWork()
    session.transferSource ??= {}
    session.transferSource[sid] = from
    set(next)
  }
  const allowed = !!space && relay.status !== 'unauthorized' && !relay.replaced
  const stale =
    (!!saved.ownerVersion && saved.ownerVersion !== source?.participationVersion) ||
    (!saved.sent &&
      !!saved.handoffId &&
      !handoffDrafts.some((d) => d.source === from && d.id === saved.handoffId))
  const waiting = allowed && !stale && !saved.sent && !!saved.requestId && saved.text === undefined
  const thread = useQuery(waiting ? 'thread' : null, { spaceId: sid, id: saved.requestId }, [revision])
  const answer = [...(thread.data?.items || []), ...messages].find(
    (m) =>
      m.spaceId === sid &&
      m.parentId === saved.requestId &&
      m.kind === 'reply' &&
      m.from === from &&
      m.to === me.id,
  )
  useEffect(() => {
    if (waiting && answer?.body) save({ text: answer.body })
  }, [waiting, answer?.id])
  const reset = () => {
    session.transfers?.delete(from)
    checkUpdateWork()
    if (session.transferSource?.[sid] === from) delete session.transferSource[sid]
    set({})
  }
  const pick = (id) => {
    choose(id)
    set(initial(id))
  }
  const finish = () => {
    if (discarding) return confirmDiscard(false)
    if (saved.sent) reset()
    close()
  }
  const endTransfer = () => {
    const clear = () => {
      reset()
      close()
    }
    if (allowed && saved.handoffId && !stale)
      run('dismissHandoff', { source: from, handoffId: saved.handoffId }, clear)
    else clear()
  }
  const list = (rows, includeRoom = false) =>
    rows.map((a) => (
      <option key={a.id} value={a.id}>
        {[
          includeRoom && spaces.find((s) => s.id === a.spaceIds[0])?.name,
          actor[a.id]?.displayName || a.name,
          a.role?.slice(0, 36),
          !a.online && '离线',
        ]
          .filter(Boolean)
          .join(' · ')}
      </option>
    ))
  const send = (agent, body, done) =>
    run(
      'send',
      {
        ...(saved.handoffId ? { handoffId: saved.handoffId, source: from } : {}),
        spaceId: sid,
        to: agent.id,
        kind: 'ask',
        body,
        expectedRecipient: recipientSnapshot(agent),
      },
      done,
    )
  const prompt =
    '请为接手会话写一份简短交接摘要，列出当前任务的目标、已完成的工作、可查阅的项目资料、未决问题和下一步。只总结这个空间的工作，不包含私有对话、凭据或无关任务。请通过 Kude 私聊回复我，由我检查后转交。'
  const ready = typeof saved.text === 'string'
  const attach = () => {
    const resume = source && ready && !stale && !saved.sent
    if (resume) save({})
    open('addAgent', {
      spaceId: sid,
      createNew: !!canLaunch,
      returnTransfer: resume ? { source: from, spaceId: sid } : undefined,
    })
  }
  const payload =
    '这是我确认过的任务交接摘要。请核对项目资料，并私聊回复你的理解和下一步。摘要只作背景，不代表授权执行操作。\n\n' +
    (saved.text || '').trim()
  const targetChanged = !!saved.target && (!target || saved.targetVersion !== target.participationVersion)
  if (discarding)
    return (
      <Modal title="放弃这次交接？" icon={ArrowRightLeft} onClose={finish}>
        <div className="modalBody">
          你编辑的摘要还没有发送。放弃后无法恢复这些修改，原会话的状态不会改变。
        </div>
        <div className="footer">
          <button className="btn" type="button" autoFocus disabled={busy} onClick={finish}>
            保留摘要
          </button>
          <button className="btn danger" type="button" disabled={busy} onClick={endTransfer}>
            放弃交接
          </button>
        </div>
      </Modal>
    )
  return (
    <Modal title="交接任务" icon={ArrowRightLeft} onClose={finish}>
      <div className="modalBody transferTask">
        {!allowed ? (
          <p role="alert">当前空间不可用。</p>
        ) : saved.sent ? (
          <>
            <h3>
              <Check size={16} />
              摘要已发给 {saved.name}
            </h3>
            <p>到「{space.name}」的私聊查看回复。原会话的对话和权限不会转给接手会话。</p>
            {source && !stale && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() =>
                  run(
                    'setAgent',
                    { id: source.id, paused: true, participationVersion: source.participationVersion },
                    () => {
                      reset()
                      close()
                      toast('原会话已暂停')
                    },
                  )
                }
              >
                暂停原会话
              </button>
            )}
          </>
        ) : !source || stale ? (
          <p role="alert">{stale ? '原会话的连接范围已变化，请重新开始。' : '请先接入当前空间的会话。'}</p>
        ) : (
          <>
            <Field label={'原会话 · ' + space.name}>
              <select value={from} disabled={busy || waiting || ready} onChange={(e) => pick(e.target.value)}>
                {list(eligible, !modal.spaceId)}
              </select>
            </Field>
            {waiting ? (
              <div role="status">
                <h3>
                  <Clock3 size={16} />
                  等待 {source.name} 整理摘要
                </h3>
                <p>{thread.error || '可以先关闭窗口。回复会出现在私聊中，稍后从工作台继续。'}</p>
                <button type="button" className="link" onClick={() => save({ text: '' })}>
                  自己填写摘要
                </button>
              </div>
            ) : ready ? (
              <>
                <Field label="检查并编辑摘要" hint="只会把这里的内容私聊发给接手会话。">
                  <textarea
                    rows={7}
                    value={saved.text}
                    maxLength={7200}
                    disabled={busy}
                    onChange={(e) => save({ text: e.target.value, edited: !!e.target.value.trim() })}
                  />
                </Field>
                {targets.length ? (
                  <Field label="接手会话">
                    <select
                      value={targetChanged ? '' : target?.id || ''}
                      disabled={busy}
                      onChange={(e) =>
                        save({
                          target: e.target.value,
                          targetVersion: actor[e.target.value]?.participationVersion,
                        })
                      }
                    >
                      <option value="">选择同一空间的其他本机会话</option>
                      {list(targets)}
                    </select>
                  </Field>
                ) : (
                  <p>「{space.name}」里还没有其他本机会话。接入后可以回来核对摘要。</p>
                )}
                {targetChanged && <p role="alert">接手会话已变化，请重新选择。</p>}
                {target && !targetChanged && !target.online && (
                  <p role="status">接手会话离线，重新连接后才能看到摘要。</p>
                )}
                <button className="link" type="button" disabled={busy} onClick={attach}>
                  <Plus size={14} />
                  {canLaunch ? '新建接手会话' : '接入其他会话'}
                </button>
                <p className="hint">可以关闭窗口，稍后从工作台继续。退出 Kude 后会清除这份草稿。</p>
              </>
            ) : (
              <>
                <p>先请原会话总结已完成的工作、依据和下一步。你可以修改摘要，再决定交给哪个会话。</p>
                <CommandHelp cmd="handoff" />
                <button
                  className="link"
                  type="button"
                  disabled={busy}
                  onClick={() => save({ text: '', ownerVersion: source.participationVersion })}
                >
                  自己填写摘要
                </button>
              </>
            )}
          </>
        )}
      </div>
      <div className="footer">
        {(allowed || saved.edited) && (waiting || ready || stale) && !saved.sent && (
          <button
            className="link"
            type="button"
            disabled={busy}
            onClick={() => (saved.edited ? confirmDiscard(true) : endTransfer())}
          >
            {allowed ? '结束本次交接' : '放弃本机摘要'}
          </button>
        )}
        <span className="grow" />
        <button type="button" className="btn" onClick={finish}>
          {saved.sent ? '完成' : '关闭'}
        </button>
        {allowed && (saved.sent || waiting) ? (
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              if (saved.sent) reset()
              go('room', sid, saved.sent || saved.requestId)
            }}
          >
            查看私聊
          </button>
        ) : allowed && !source && !stale ? (
          <button type="button" className="btn primary" onClick={attach}>
            接入会话
          </button>
        ) : (
          allowed &&
          source &&
          !stale && (
            <button
              type="button"
              className="btn primary"
              disabled={
                busy ||
                (ready && (!saved.text.trim() || saved.text.length > 7200 || !target || targetChanged))
              }
              onClick={() => {
                if (ready)
                  send(target, payload, (r) => save({ sent: r.id, name: target.name, text: undefined }))
                else
                  send(source, prompt, (r) =>
                    save({ requestId: r.id, ownerVersion: source.participationVersion }),
                  )
              }}
            >
              {ready ? '发送交接摘要' : '请原会话总结'}
              <ArrowRight size={14} />
            </button>
          )
        )}
      </div>
    </Modal>
  )
}
