import React, { useState, useRef } from 'react'
import { ChevronDown, Download, Paperclip } from 'lucide-react'
import { CopyButton, useApp } from './kit'
import { draftCountChanged } from './MessageDrafts'
import { beginUpdateTask } from './updateGuard.mjs'
import { checkAttachment, checkAttachmentName, maxAttachmentBytes } from '../gateway/attachment.mjs'

// A reply may move between the space and the inbox. Both surfaces must show
// and submit the same file, and pin the recipient even before text is entered.
export function useMessageDraft(id, review, audience, redraw) {
  const { busy, session, unsent, toast } = useApp()
  const upload = useRef(null)
  const [reading, setReading] = useState(false)
  const draft = unsent.get(id) || ''
  const file = session.files.get(id)
  function set(value) {
    const count = unsent.size
    const next = typeof value === 'function' ? value(unsent.get(id) || '') : value
    const dirty = !!next || session.files.has(id) || session.mentions.has(id)
    review.track(dirty)
    if (dirty) {
      // Map insertion order gives the draft list its most-recently-edited order.
      unsent.delete(id)
      unsent.set(id, next)
      if (!session.audiences.has(id)) session.audiences.set(id, audience)
    } else {
      unsent.delete(id)
      session.audiences.delete(id)
      session.sendAttempts.delete(id)
    }
    if (unsent.size !== count) draftCountChanged(session)
    redraw((n) => n + 1)
  }
  async function select(files, done) {
    if (busy || reading || !files.length) return
    if (files.length !== 1) return toast('一次只能附一份文件', true)
    const f = files[0]
    const active = () => upload.current?.dataset.draft === id
    const finish = beginUpdateTask()
    setReading(true)
    try {
      checkAttachmentName(f.name)
      if (!f.size || f.size > maxAttachmentBytes) throw Error('请选择 8 KiB 以内的非空文本文件')
      let fileText
      try {
        fileText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await f.arrayBuffer())
      } catch {
        throw Error('无法读取附件，请选择 UTF-8 文本文件')
      }
      if (!active()) return
      checkAttachment(f.name, fileText)
      session.files.set(id, { fileName: f.name, fileText })
      set((current) => current)
      done?.()
    } catch (e) {
      if (active()) toast(e.message + (file ? '。已保留原附件。' : ''), true)
    } finally {
      setReading(false)
      finish()
    }
  }
  function bindings(done, enabled = true, disabledMessage = '请先选择收件人') {
    function transfer(e) {
      const data = e.clipboardData || e.dataTransfer
      if (!data?.types.includes('Files')) return
      e.preventDefault()
      if (!enabled) return toast(disabledMessage, true)
      select(data.files, done)
    }
    return {
      onDragOver(e) {
        if (e.dataTransfer.types.includes('Files')) e.preventDefault()
      },
      onDrop: transfer,
      onPaste: transfer,
    }
  }
  function preview(scope, done, enabled = true) {
    return (
      <>
        <input
          ref={upload}
          key={id}
          data-draft={id}
          type="file"
          hidden
          disabled={busy || reading || !enabled}
          accept=".md,.txt,.json"
          onChange={(e) => {
            const files = Array.from(e.target.files)
            e.target.value = ''
            if (enabled) select(files, done)
          }}
        />
        {file && (
          <div className="attachmentDraft">
            <Paperclip size={15} />
            <details className="grow sendPreview" key={id + file.fileName}>
              <summary>
                {file.fileName} · {new TextEncoder().encode(file.fileText).length} B · 预览
              </summary>
              <pre>{file.fileText}</pre>
            </details>
            <button
              type="button"
              className="link"
              disabled={busy || reading}
              onClick={() => {
                session.files.delete(id)
                set((current) => current)
                done?.()
              }}
            >
              移除附件
            </button>
            <small role="status">{scope} · 发送前请检查敏感信息</small>
          </div>
        )}
      </>
    )
  }
  function sent(body) {
    if (session.files.get(id) === file) session.files.delete(id)
    set((current) => (current.trim() === body ? '' : current))
  }
  // Narrow one unsent space draft to its selected session. Never merge two
  // drafts or move a message whose previous send may still be acknowledged.
  function moveToQuestion(key, recipient) {
    if (busy || reading || session.sendAttempts.has(id)) return false
    if (unsent.has(key) || session.files.has(key) || session.sendAttempts.has(key)) return false
    if (file) session.files.set(key, file)
    session.files.delete(id)
    session.mentions.delete(id)
    session.audiences.delete(id)
    unsent.delete(id)
    if (draft || file) {
      unsent.set(key, draft)
      session.audiences.set(key, recipient)
    }
    draftCountChanged(session)
    return true
  }
  return { upload, draft, file, reading, set, sent, bindings, preview, moveToQuestion }
}

export function Attachment({ m }) {
  const { request, toast } = useApp()
  const [data, show] = useState(null)
  const [loading, setLoading] = useState(false)
  async function read() {
    if (loading) return
    if (data) {
      show(null)
      return
    }
    setLoading(true)
    try {
      const result = await request('readAttachment', { id: m.id, spaceId: m.spaceId })
      if (result.sha256 !== m.attachment.sha256 || typeof result.content !== 'string')
        throw Error('未找到对应附件')
      show(result)
    } catch (e) {
      toast(e.message, true)
    } finally {
      setLoading(false)
    }
  }
  return (
    <div className="messageFile">
      <button
        type="button"
        className="btn"
        onClick={read}
        aria-expanded={!!data}
        aria-busy={loading}
        disabled={loading}
        title={(data ? '收起附件 · ' : '查看附件 · ') + m.attachment.name}
      >
        <Paperclip size={14} />
        <span className="ell">{m.attachment.name}</span>
        <small>
          {loading
            ? '读取中…'
            : m.attachment.bytes < 1024
              ? m.attachment.bytes + ' B'
              : (m.attachment.bytes / 1024).toFixed(1) + ' KB'}
        </small>
        <ChevronDown size={14} aria-hidden />
      </button>
      {data && (
        <>
          <pre>{data.content}</pre>
          <div className="row fileActions">
            <a
              download={data.name}
              href={'data:text/plain;charset=utf-8,' + encodeURIComponent(data.content)}
            >
              <Download size={14} />
              保存附件
            </a>
            <CopyButton text={data.content} title="复制附件内容" />
          </div>
        </>
      )}
    </div>
  )
}
