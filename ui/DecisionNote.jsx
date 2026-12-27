import React, { useEffect, useRef, useState } from 'react'
import { BookPlus, FilePenLine, FileX2 } from 'lucide-react'
import { CopyButton, Field, Footer, Modal, pretty, short, Store, useApp, useQuery } from './kit'
import { questionName } from './QuestionState'

// Only the local human's decision note can prefill a file. Answers require an explicit selection.
export function DecisionNoteLink({ item, replies }) {
  const { me, open, messages, spaces, relay } = useApp()
  const ask = item.kind === 'ask' && !!item.answerId
  const post = item.kind === 'post' && item.to === '*' && item.status !== 'cancelled'
  if (
    (!post &&
      !ask &&
      (item.kind !== 'decision' || item.to !== me.id || !['approved', 'rejected'].includes(item.status))) ||
    !spaces.some((s) => s.id === item.spaceId) ||
    relay.status === 'unauthorized'
  )
    return null
  const mark = post ? '空间讨论' : ask ? '已答问题' : item.status === 'approved' ? '已批准' : '已驳回'
  const result =
    !ask &&
    !post &&
    (replies || messages).find(
      (m) =>
        m.kind === 'reply' &&
        m.from === me.id &&
        m.to === item.from &&
        m.parentId === item.id &&
        m.spaceId === item.spaceId &&
        m.body.startsWith(mark + ' · '),
    )
  return (
    <button
      type="button"
      className="link decisionNoteLink"
      onClick={() =>
        open('decisionNote', {
          item,
          mark,
          note: result ? result.body.slice(mark.length + 3) : '',
        })
      }
    >
      <BookPlus size={14} />
      整理为项目知识
    </button>
  )
}

export function useSourceCheck(question) {
  const { revision, relay } = useApp()
  const [checked, confirm] = useState(null)
  const [baseline, setBaseline] = useState(null)
  const [cursor, setCursor] = useState(null)
  const page = cursor && cursor.id === question?.id ? cursor.page : 0
  const query = useQuery(question ? 'questionSource' : null, { id: question?.id, page }, [
    question ? revision : null,
    relay.status,
  ])
  const data = query.data
  const expected = question?.stamp ?? (baseline?.id === question?.id ? baseline?.stamp : null)
  useEffect(() => {
    if (!data) return
    if (!expected) {
      const stale =
        question.firstId && (question.firstId !== data.firstId || question.latestId !== data.latestId)
      setBaseline({ id: data.id, stamp: stale ? 'outdated' : data.stamp })
    }
    if (page && cursor?.stamp !== data.stamp) setCursor(null)
  }, [data, expected, page, cursor, question?.firstId, question?.latestId])
  const changed = !!data && !!expected && data.stamp !== expected
  const blocked = !!question && (!data || !expected || (changed && checked !== data.stamp))
  const jump = (next) => setCursor({ id: data.id, page: next, stamp: data.stamp })
  return { ...query, changed, blocked, confirm, jump }
}

export function SourceAnswers({ source, quote, readOnly = false }) {
  const { actor, me, busy } = useApp()
  const { data, changed, error, blocked, confirm, jump } = source
  if (error)
    return (
      <p role="alert" className="alert">
        {error}
      </p>
    )
  if (!data) return <small role="status">正在核对原讨论…</small>
  const post = data.kind === 'post'
  return (
    <div className="sourceAnswers">
      {post && (
        <div className="row wrap postSourceBar">
          <b className="ell">{questionName(actor, data.from, me)} 发起</b>
          <small>{data.replyCount} 条回复</small>
          <span className="grow" />
          {quote && (
            <button type="button" className="link" disabled={busy} onClick={() => quote(data.body)}>
              引用原帖
            </button>
          )}
        </div>
      )}
      {!post && data.replyCount > 1 && <small>共 {data.replyCount} 条答复，最新在前</small>}
      {data.answers.map((a, i) => (
        <section key={a.id}>
          <div className="row wrap">
            <b>
              {post
                ? i === 0 && !data.page
                  ? '最新回复'
                  : '回复 ' + (data.replyCount - data.page * 4 - i)
                : a.id === data.firstId
                  ? '首次答复'
                  : a.id === data.latestId
                    ? '最新补充'
                    : '第 ' + (data.replyCount - data.page * 4 - i) + ' 条答复'}
            </b>
            <span className="ell">{questionName(actor, a.from, me)}</span>
            <small>
              {pretty(a.createdAt)}
              {a.status === 'queued' ? ' · 待投递' : ''}
            </small>
            <span className="grow" />
            {quote && (
              <button type="button" className="link" disabled={busy} onClick={() => quote(a.body)}>
                {post
                  ? '引用回复'
                  : a.id === data.firstId
                    ? '引用答复'
                    : a.id === data.latestId
                      ? '引用补充'
                      : '引用此条'}
              </button>
            )}
          </div>
          <p>{a.body}</p>
        </section>
      ))}
      {data.replyCount > 4 && (
        <div className="row wrap postSourcePages">
          <button
            type="button"
            className="link"
            disabled={busy || !data.page}
            onClick={() => jump(data.page - 1)}
          >
            较新回复
          </button>
          <small>
            第 {data.page + 1} / {Math.ceil(data.replyCount / 4)} 页
          </small>
          <button
            type="button"
            className="link"
            disabled={busy || (data.page + 1) * 4 >= data.replyCount}
            onClick={() => jump(data.page + 1)}
          >
            更早回复
          </button>
        </div>
      )}
      {changed && !readOnly && data.page > 0 && blocked && (
        <button type="button" className="link" onClick={() => jump(0)}>
          讨论已变化，返回核对最新回复
        </button>
      )}
      {changed && !readOnly && !data.page && (
        <label className="check alert">
          <input
            type="checkbox"
            checked={!blocked}
            disabled={busy}
            onChange={(e) => confirm(e.target.checked ? data.stamp : null)}
          />
          {post ? '空间讨论已变化。' : '原答复已变化。'}我已核对最新内容，确认结论仍然适用。
        </label>
      )}
    </div>
  )
}

// A background sync may land mid-edit. Compare only snapshots from the same
// source. Changing the baseline must not also create or publish a proposal.
function DecisionRecovery({ target, unlinked, base, head, resume, Patch }) {
  const { busy } = useApp()
  const compare = !!target && !unlinked && head !== base
  const { loading, error, data } = useQuery(compare ? 'gitDiff' : null, { path: target, base, head })
  const deleted = data?.after === null
  const reselect = unlinked || deleted || !!error
  return (
    <>
      <div className="row wrap alert">
        <div role="alert" className="decisionRecovery">
          <b>空间或仓库版本已变化，结论草稿已保留。</b>
          {unlinked ? (
            <p>空间已取消关联「{target}」。请重新选择保存位置。</p>
          ) : deleted ? (
            <p>最新版本已删除「{target}」。请重新选择保存位置。</p>
          ) : error ? (
            <p>
              无法核对「{target}」的变化。{error}
            </p>
          ) : compare ? (
            <p>
              {loading
                ? '正在核对目标文件…'
                : data.diff
                  ? '请核对以下变化，再决定是否继续追加。'
                  : '目标文件没有变化。'}
            </p>
          ) : (
            <p>使用新版本后仍需手动生成提议，已有文件不会被覆盖。</p>
          )}
        </div>
        <button
          type="button"
          className="btn sm"
          disabled={busy || (compare && loading)}
          onClick={() => resume(reselect)}
        >
          {reselect ? '重新选择保存位置' : '保留结论，使用新版'}
        </button>
      </div>
      {compare && !reselect && data && (
        <div className="kb-compare">
          <div className="row wrap kb-pair">
            <b className="ell grow" title={target}>
              {target}
            </b>
            <code>
              {short(base)} → {short(head)}
            </code>
          </div>
          {data.diff && <Patch diff={data.diff} />}
        </div>
      )}
    </>
  )
}

// Route the modal and footer's shared close action through this editor only.
function DraftModal({ dirty, back, ...props }) {
  const app = useApp()
  const leave = back || app.close
  const prompt = useRef(null)
  function requestClose() {
    if (app.busy) return
    if (!dirty) return leave()
    prompt.current.showModal()
  }
  return (
    <>
      <Store.Provider value={{ ...app, close: requestClose }}>
        <Modal {...props} />
      </Store.Provider>
      <dialog
        ref={prompt}
        aria-labelledby="discard-title"
        aria-describedby="discard-detail"
        onClick={(e) => {
          if (e.target === e.currentTarget) prompt.current.close()
        }}
      >
        <div className="modalHead">
          <h2 id="discard-title" className="row">
            <span className="dialogIcon" aria-hidden="true">
              <FileX2 size={16} />
            </span>
            放弃这份草稿？
          </h2>
        </div>
        <div className="modalBody" id="discard-detail">
          {back
            ? '关闭后将丢失本次修订，原提议不受影响。'
            : '尚未生成本地提议。关闭后将丢失本次编辑，原讨论不受影响。'}
        </div>
        <div className="footer">
          <span className="grow" />
          <button type="button" className="btn" onClick={() => prompt.current.close()}>
            继续编辑
          </button>
          <button type="button" className="btn danger" onClick={leave}>
            放弃草稿
          </button>
        </div>
      </dialog>
    </>
  )
}

function noteLayout(before) {
  const lf = before.includes('\r\n') ? '\r\n' : '\n'
  const prefix = before + (before ? (before.endsWith('\n') ? lf : lf + lf) : '')
  return { lf, prefix, compose: (summary) => prefix + summary.trim().replace(/\r?\n/g, lf) + lf }
}

export function RevisionEditor() {
  const { modal, knowledge, proposals, spaces, run, open, busy } = useApp()
  const { proposal: p, stamp } = modal
  const source = useSourceCheck({ id: p.question.id, stamp })
  const current = proposals.find((item) => item.id === p.id)
  const { prefix, compose } = noteLayout(p.before)
  // A reapplied proposal can contain merged edits in the middle of the file.
  // Only strip the published prefix when the original append layout matches.
  const original = p.after.slice(prefix.length).trim()
  const append = compose(original) === p.after
  const initial = (append ? original : p.after).replace(/\r\n/g, '\n')
  const [text, edit] = useState(initial)
  const content = append ? compose(text) : text.replace(/\n/g, p.after.includes('\r\n') ? '\r\n' : '\n')
  const changed = text !== initial
  const outdated =
    p.sourceId !== knowledge.sourceId ||
    p.base !== knowledge.head ||
    current?.status !== 'pending' ||
    current.revision !== p.revision
  const unlinked =
    !p.newFile && source.data && !spaces.find((s) => s.id === source.data.spaceId)?.refs?.includes(p.path)
  const blocked =
    busy ||
    source.blocked ||
    outdated ||
    unlinked ||
    !changed ||
    !text.trim() ||
    content === p.after ||
    content === p.before
  function submit() {
    if (blocked) return
    run(
      'propose',
      {
        sourceId: p.sourceId,
        path: p.path,
        base: p.base,
        content,
        note: p.note,
        createOnly: p.newFile,
        question: { id: p.question.id, stamp: source.data.stamp },
        reviseFrom: { id: p.id, revision: p.revision },
      },
      (result) => open('review', { id: result.id }),
    )
  }
  return (
    <DraftModal
      title="修订结论"
      icon={FilePenLine}
      wide
      className="kb-dialog"
      dirty={changed}
      back={() => open('review', { id: p.id })}
      onSubmit={submit}
    >
      <div className="modalBody">
        <div className="row wrap">
          <b>{p.path}</b>
          <small>基于 {short(p.base)}</small>
        </div>
        {source.data && (
          <div className="decisionOrigin">
            <b>{source.data.kind === 'post' ? '空间原帖' : '原问题'}</b>
            <p>{source.data.body}</p>
          </div>
        )}
        <SourceAnswers
          source={source}
          quote={(body) => edit((prev) => (prev ? prev.trimEnd() + '\n\n' + body : body))}
        />
        <Field
          label={append ? '共享结论' : '修订后的完整文件'}
          hint={
            !append
              ? '原提议包含合并后的文件内容，请核对全文。'
              : p.before
                ? '只修改追加的结论，保留原文件内容。'
                : '修改新文件的内容。'
          }
        >
          <textarea
            rows={append ? 5 : 10}
            value={text}
            disabled={busy}
            onChange={(e) => edit(e.target.value)}
          />
        </Field>
        {outdated || unlinked ? (
          <p className="alert" role="alert">
            原提议、仓库或文件关联已变化。请先复制修订内容，再返回核对。
          </p>
        ) : (
          <p className="hint">保存后，旧版只供查阅。请重新审核新版差异，确认后才会推送。</p>
        )}
      </div>
      <Footer label="保存修订并审核" disabled={blocked}>
        <CopyButton text={text} title="复制修订内容" />
      </Footer>
    </DraftModal>
  )
}

export function DecisionNote({ Patch }) {
  const {
    modal: { item, mark, note },
    knowledge,
    spaces,
    run,
    open,
    relay,
    busy,
    err,
    clearError,
  } = useApp()
  const [version, setVersion] = useState(() => ({ head: knowledge.head, source: knowledge.sourceId }))
  // The editor can open before the first Git snapshot reaches this window.
  // No destination was selectable then. Pin the first usable snapshot only.
  if (!version.head && !version.source && knowledge.head && knowledge.sourceId) {
    setVersion({ head: knowledge.head, source: knowledge.sourceId })
  }
  const [target, select] = useState('')
  const [name, rename] = useState('')
  const [summary, edit] = useState(note)
  const ask = item.kind === 'ask'
  const post = item.kind === 'post'
  const source = useSourceCheck(
    post
      ? { id: item.id }
      : ask
        ? { id: item.id, firstId: item.answerId, latestId: item.latestAnswerId || item.answerId }
        : null,
  )
  const space = spaces.find((s) => s.id === item.spaceId)
  const paths = space?.refs || []
  const unavailable = knowledge.sourceId !== version.source || !space || relay.status === 'unauthorized'
  const unlinked = !!target && !paths.includes(target)
  const stale = unavailable || version.head !== knowledge.head || unlinked
  const { data, error, loading } = useQuery(target && !stale ? 'gitRead' : null, { path: target }, [
    version.source,
    version.head,
  ])
  const path = target || name.trim()
  const canAppendInstead = !target && !!err?.includes('该路径已有文件') && paths.includes(path)
  function changeTarget(next) {
    clearError()
    select(next)
  }
  function resume(reselect) {
    clearError()
    if (reselect) {
      select('')
      rename('')
    }
    setVersion({ head: knowledge.head, source: version.source })
  }
  const blocked =
    busy ||
    source.blocked ||
    stale ||
    !knowledge.head ||
    !summary.trim() ||
    !path ||
    !!(
      target &&
      (loading ||
        error ||
        typeof data?.content !== 'string' ||
        data.version !== version.head ||
        data.path !== target)
    )
  function submit() {
    if (blocked) return
    const before = target ? data.content : ''
    const content = noteLayout(before).compose(summary)
    run(
      'propose',
      {
        sourceId: version.source,
        base: version.head,
        path,
        content,
        createOnly: !target,
        note: post ? '整理空间讨论' : ask ? '整理项目问答' : '整理已处理的项目决策',
        ...((ask || post) && { question: { id: item.id, stamp: source.data.stamp } }),
      },
      (r) => open('review', { id: r.id }),
    )
  }
  return (
    <DraftModal
      title="整理为项目知识"
      className="kb-dialog"
      icon={BookPlus}
      dirty={summary !== note || (!target && !!name.trim())}
      onSubmit={submit}
    >
      <div className="modalBody">
        <div className="decisionOrigin">
          <b>
            {space?.name} · {mark}
          </b>
          <p>{item.body}</p>
        </div>
        {(ask || post) && (
          <SourceAnswers
            source={source}
            quote={(body) => edit((prev) => (prev ? prev.trimEnd() + '\n\n' + body : body))}
          />
        )}
        <Field label="共享结论">
          <textarea
            rows={5}
            disabled={busy}
            value={summary}
            onChange={(e) => edit(e.target.value)}
            placeholder="只写下可复用的规则、适用条件和例外。"
          />
        </Field>
        <p className="hint">
          {ask || post ? '引用会把所选正文追加到编辑区。只有共享结论会写入文件。' : '原问题仅供参考。'}
          请检查结论中是否含有私密信息，仓库的可见范围可能大于当前空间。
        </p>
        {unavailable ? (
          <p role="alert" className="alert">
            空间不可用或仓库来源已切换。请先复制结论，确认空间和仓库后重新打开。
          </p>
        ) : stale ? (
          <DecisionRecovery
            target={target}
            unlinked={unlinked}
            base={version.head}
            head={knowledge.head}
            resume={resume}
            Patch={Patch}
          />
        ) : !version.head ? (
          <p className="hint">尚无项目资料快照。首次同步完成后可在这里选择保存位置。关闭前请先复制结论。</p>
        ) : (
          <>
            <Field label="保存位置">
              <select value={target} disabled={busy} onChange={(e) => changeTarget(e.target.value)}>
                <option value="">新建文件</option>
                {paths.map((p) => (
                  <option value={p} key={p}>
                    追加到 {p}
                  </option>
                ))}
              </select>
            </Field>
            {!target ? (
              <Field label="文件路径">
                <input
                  value={name}
                  disabled={busy}
                  onChange={(e) => {
                    clearError()
                    rename(e.target.value)
                  }}
                  placeholder="填写仓库内的相对路径"
                  required
                />
              </Field>
            ) : error ? (
              <p role="alert" className="alert">
                {error}
              </p>
            ) : (
              <p className="hint">
                {loading ? '正在读取原文件…' : '保留原文件内容，在末尾另起一段。请在审核时检查文件格式。'}
              </p>
            )}
            {canAppendInstead && (
              <div className="row wrap">
                <button type="button" className="btn sm" disabled={busy} onClick={() => changeTarget(path)}>
                  改为追加到此文件
                </button>
                <small>保留原文，在末尾添加结论。</small>
              </div>
            )}
            <p className="hint">
              基于 {knowledge.branch} · {short(version.head)}
              。提议只存本机，下一步可以检查差异。审核通过后才推送 Git 分支。
            </p>
          </>
        )}
      </div>
      <Footer label="生成本地提议" disabled={blocked}>
        {summary.trim() && <CopyButton text={summary} title="复制共享结论" />}
      </Footer>
    </DraftModal>
  )
}
