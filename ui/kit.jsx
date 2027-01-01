import { validDriverIcon } from '../sdk/index.mjs'
import { packagedById, packagedByLabel } from '../plugins/catalog.mjs'
import React, { createContext, useContext, useRef, useEffect, useLayoutEffect, useState } from 'react'
import { holdUpdateForDialog } from './updateGuard.mjs'
import { angles, stroke, weight } from './brand.mjs'
import {
  Check,
  Copy,
  FileText,
  FileX2,
  Bot,
  FileCode2,
  X,
  Activity,
  PanelsTopLeft,
  ListChecks,
  Users,
  BookOpen,
  SlidersHorizontal,
} from 'lucide-react'

// The sidebar, page heading and command palette share the same identity.
export const workspacePages = {
  overview: { title: '项目总览', icon: PanelsTopLeft },
  inbox: { title: '待办与跟进', icon: ListChecks },
  activity: { title: '协作动态', icon: Activity },
  agents: { title: '项目 Agent', icon: Users },
  library: { title: '资料库', icon: BookOpen },
  settings: { title: '项目设置', icon: SlidersHorizontal },
}

export function PageIcon({ page, size = 16 }) {
  const Icon = workspacePages[page].icon
  return <Icon size={size} aria-hidden="true" />
}

export function PageHeader({ page, className = '', children }) {
  return (
    <header className={'topbar pageHeader ' + className} data-page={page}>
      <h1 className="pageHeading">
        <PageIcon page={page} />
        {workspacePages[page].title}
      </h1>
      {children}
    </header>
  )
}

// The active view owns its search field. Do not take over typing, IME
// composition or shortcuts while the user is in a dialog.
export function usePageSearch(reveal) {
  const input = useRef(null)
  const before = useRef(reveal)
  before.current = reveal
  useLayoutEffect(() => {
    function focus(e) {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.altKey ||
        e.shiftKey ||
        !input.current ||
        document.querySelector('dialog[open]')
      )
        return
      const modifier = e.ctrlKey || e.metaKey
      if (modifier ? e.key.toLowerCase() !== 'f' : e.key !== '/') return
      const editing = e.target.closest?.('input,textarea,select,[contenteditable=true]')
      if (editing && (!modifier || editing !== input.current)) return
      if (!input.current.getClientRects().length && !before.current) return
      e.preventDefault()
      const select = () => {
        input.current?.focus()
        input.current?.select()
      }
      if (before.current && !input.current.getClientRects().length) {
        before.current()
        requestAnimationFrame(select)
      } else select()
    }
    document.addEventListener('keydown', focus)
    return () => document.removeEventListener('keydown', focus)
  }, [])
  return input
}

export function stepButtons(event) {
  if (
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)
  )
    return
  const buttons = [...event.currentTarget.querySelectorAll('button:not(:disabled)')].filter(
    (b) => b.offsetWidth,
  )
  const index = buttons.indexOf(event.target)
  if (index < 0) return
  event.preventDefault()
  const offset = event.key === 'ArrowLeft' ? -1 : 1
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? buttons.length - 1
        : (index + offset + buttons.length) % buttons.length
  buttons[next].focus()
}

export const Store = createContext(null)
export const useApp = () => useContext(Store)

// Mirror the relay's directory rule. A profile is visible to the union of
// space audiences, even when its owner pauses automatic delivery.
export function ProfileAudience({ ids, previous = [], joining }) {
  const { relay, spaces } = useApp()
  if (!relay.url || relay.status === 'unauthorized') return null
  const scope = (keys) => spaces.filter((s) => keys.includes(s.id))
  const rooms = scope(ids)
  const everyone = rooms.some((s) => !s.memberIds)
  const members = new Set(rooms.flatMap((s) => s.memberIds || []))
  const roster = relay.members || []
  const myself = roster.find((m) => m.id === relay.memberId)?.identityId || relay.memberId
  const peers = roster.filter((m, index) => {
    const id = m.identityId || m.id
    return (
      id !== myself &&
      (everyone || members.has(id)) &&
      roster.findIndex((x) => (x.identityId || x.id) === id) === index
    )
  })
  const newlyPublic = (keys) => keys.length > 0 && !scope(keys).some((s) => !s.memberIds)
  const expanded =
    everyone && (joining ? joining.some((a) => newlyPublic(a.spaceIds)) : newlyPublic(previous))
  const title = !rooms.length
    ? '未选空间，下次同步后从团队名册隐藏'
    : everyone
      ? '全项目可见，包括以后加入的成员'
      : joining
        ? '本空间指定成员可见，原空间仍保留'
        : '仅所选空间的指定成员可见'
  return (
    <div className="profileAudience" role="group" aria-label="会话资料可见范围" data-expanded={!!expanded}>
      <b>{title}</b>
      {expanded && <p role="status">会话原本只在受限空间可见。请先核对名称和职责是否适合公开给全组。</p>}
      {rooms.length > 0 && (
        <>
          <p>共享项目内名称、职责、工具和状态。不会补发其他空间的历史消息。</p>
          {relay.status !== 'online' ? (
            <p>当前离线，连接后同步名册。</p>
          ) : peers.length ? (
            <details>
              <summary>
                {joining ? '目标空间' : '当前范围'}另有 {peers.length} 位成员
              </summary>
              <ul>
                {peers.map((m) => (
                  <li key={m.id}>
                    {m.owner} · {m.id.slice(-8)}
                  </li>
                ))}
              </ul>
            </details>
          ) : (
            <p>当前范围内只有你。</p>
          )}
        </>
      )}
    </div>
  )
}
export const nameOf = (path) => path.split('/').at(-1)
export const pretty = (n) =>
  n
    ? new Date(n).toLocaleString('zh-CN', {
        hour12: false,
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '暂无'
export const clock = (n) =>
  new Date(n).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
export const short = (hash) => hash?.slice(0, 8)
export const human = (a) => a?.host === 'Human'
export function noticeLabel(live) {
  if (live?.answerOnce && (live.armed || live.state === 'sending'))
    return live.state === 'answering' ? '等待会话答复' : '已授权答复一次'
  if (live?.state === 'sending') return '正在提交提醒'
  if (!live?.armed) return ''
  if (live.window) return `限时多次 · 已用 ${live.used}/${live.window.limit} 次`
  return live.questionId ? '等待指定回复' : '等待下一批'
}
export function inboxIssue(a) {
  if (a?.automatic?.awaitingPermission) return '待确认权限'
  if (a?.automatic?.status === 'failed') return '连接异常'
  if (a?.automatic?.checking && a.automatic.status !== 'offline') return '检查中'
  return ''
}
export function sessionWarning(a) {
  return !!(a?.paused || a?.threadConflict || a?.threadPending || inboxIssue(a))
}
export function onlineSession(a) {
  return !!a?.online && !a.sample && !sessionWarning(a) && a.automatic?.status !== 'offline'
}
export function status(a) {
  if (a?.deliveryHold === 'unverified') return '待核对设备'
  if (a?.deliveryHold === 'changed') return '设备密钥已变更'
  if (a?.deliveryHold === 'unsupported') return '待对方升级'
  if (a?.sample) return '演示会话'
  if (a?.paused) return '已暂停'
  if (a?.threadConflict) return '线程不符'
  if (a?.threadPending) return '待核对线程'
  const issue = inboxIssue(a)
  if (issue) return issue
  if (onlineSession(a)) return '在线'
  if (a?.gatewayOnline) return '会话离线'
  return '离线'
}
export function rosterPresence(agents) {
  if (!agents.length) return '暂无会话'
  const real = agents.filter((a) => !a.sample)
  const online = real.filter(onlineSession).length
  const samples = agents.length - real.length
  if (samples && !real.length) return samples + ' 个演示会话'
  return online + '/' + real.length + ' 在线' + (samples ? ' · ' + samples + ' 演示' : '')
}
export function BrandMark({ size = 20, moving = false }) {
  return (
    <svg
      className={moving ? 'brand-motion' : undefined}
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden="true"
    >
      <g
        fill="none"
        stroke="currentColor"
        strokeWidth={weight(size)}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {angles.map((a) => (
          <path key={a} d={stroke} transform={`rotate(${a} 50 50)`} />
        ))}
      </g>
    </svg>
  )
}
// Keep the original action icon on fast operations, including local sends.
export function PendingMark({ active, size = 16, children = null }) {
  const [visible, show] = useState(false)
  useEffect(() => {
    if (!active) return
    const timer = setTimeout(() => show(true), 180)
    return () => {
      clearTimeout(timer)
      show(false)
    }
  }, [active])
  return active && visible ? <BrandMark moving size={size} /> : children
}
export function Brand() {
  return (
    <div className="brand">
      <BrandMark />
      <span>Kude</span>
    </div>
  )
}
function useDriver(id) {
  const app = useApp()
  return (
    app?.driverPackages?.find((p) => p.id === id) ||
    app?.allPlugins?.find((p) => p.id === id) ||
    packagedById.get(id)
  )
}
export function HostGlyph({ id, size = 18 }) {
  const key = React.useId()
  const installed = useDriver(id)
  const layers = installed?.icon ?? packagedById.get(id)?.icon
  if (!validDriverIcon(layers))
    return <Bot size={size} className="toolGlyph toolFallback" aria-hidden="true" />
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      className="toolGlyph"
      data-driver-icon={id}
      stroke="none"
    >
      {layers.map(({ path, fill, evenodd }, i) => {
        const gradient = Array.isArray(fill)
        const ref = 'driver-' + key + '-' + i
        return (
          <React.Fragment key={i}>
            {gradient && (
              <defs>
                <linearGradient id={ref} x1="12" x2="12" y1="3" y2="21" gradientUnits="userSpaceOnUse">
                  {fill.map((color, index) => (
                    <stop key={index} offset={index / (fill.length - 1)} stopColor={color} />
                  ))}
                </linearGradient>
              </defs>
            )}
            <path
              d={path}
              fillRule={evenodd ? 'evenodd' : 'nonzero'}
              fill={gradient ? 'url(#' + ref + ')' : fill || 'currentColor'}
            />
          </React.Fragment>
        )
      })}
    </svg>
  )
}
export function Avatar({ a, size = 24, dot = true, showHost = false }) {
  const type = human(a) ? 'user' : 'session'
  const tone = [...String(a?.name || '')].reduce((v, c) => v + c.charCodeAt(0), 0) % 5
  return (
    <span
      className={'avatar ' + type + ' tone' + tone}
      style={{ '--size': size + 'px' }}
      title={
        (a?.name || '未知成员') +
        ' · ' +
        (human(a) ? '成员' : '会话') +
        (dot || a?.sample ? ' · ' + status(a) : '')
      }
    >
      {type === 'user' ? (
        [...(a.name || a.owner || '我')][0]
      ) : showHost && a?.local !== false ? (
        <HostGlyph
          id={a?.pluginId || packagedByLabel.get(a?.host)?.id}
          size={Math.max(12, Math.round(size * 0.84))}
        />
      ) : (
        <Bot
          size={Math.max(13, Math.round(size * 0.8))}
          strokeWidth={1.65}
          className="toolGlyph"
          aria-hidden="true"
        />
      )}
      {dot && !a?.sample && (
        <span className={'light ' + (sessionWarning(a) ? 'away' : onlineSession(a) ? 'online' : '')} />
      )}
    </span>
  )
}
// One transient hint for the whole workbench, including dialogs and disabled
// controls. Keep the accessible name available even when the hint is closed.
export function useActionHints() {
  useEffect(() => {
    const hint = document.createElement('div')
    hint.className = 'actionHint'
    hint.id = 'kude-action-hint'
    hint.setAttribute('role', 'tooltip')
    const topLayer = typeof hint.showPopover === 'function'
    if (topLayer) hint.setAttribute('popover', 'manual')
    let anchor,
      timer,
      nativeTitle,
      described,
      tabbing = false
    const observe = new MutationObserver(() => {
      if (anchor && (!anchor.isConnected || !anchor.getClientRects().length)) hide()
    })
    const changes = new MutationObserver(() => hide())
    function hide() {
      clearTimeout(timer)
      observe.disconnect()
      changes.disconnect()
      if (anchor && nativeTitle && !anchor.hasAttribute('title')) anchor.title = nativeTitle
      if (anchor && described && anchor.getAttribute('aria-describedby') === hint.id)
        anchor.removeAttribute('aria-describedby')
      nativeTitle = null
      described = false
      anchor = null
      hint.remove()
    }
    function show(button) {
      if (!button.isConnected || !button.getClientRects().length) return hide()
      if (button.closest('[inert]') || button.matches('[aria-expanded=true]:not([data-tip])')) return hide()
      const text = button.dataset.tip || button.title || button.getAttribute('aria-label')
      if (!text) return hide()
      nativeTitle = button.getAttribute('title')
      if (nativeTitle) button.removeAttribute('title')
      described =
        !!button.dataset.tip &&
        button.dataset.tip !== button.getAttribute('aria-label') &&
        !button.hasAttribute('aria-describedby')
      if (described) button.setAttribute('aria-describedby', hint.id)
      hint.textContent = text
      const shortcut = button.getAttribute('aria-keyshortcuts')
      if (shortcut && !button.disabled && !text.includes(shortcut.replace('Control+', 'Ctrl+'))) {
        const key = document.createElement('kbd')
        key.textContent = shortcut.replace('Control+', 'Ctrl+')
        hint.append(key)
      }
      const parent = button.closest('dialog') || document.body
      parent.append(hint)
      if (topLayer) hint.showPopover()
      const r = button.getBoundingClientRect()
      const w = hint.offsetWidth,
        h = hint.offsetHeight
      const left = Math.max(8, Math.min(innerWidth - w - 8, r.left + (r.width - w) / 2))
      const top = r.top > h + 14 ? r.top - h - 7 : Math.min(innerHeight - h - 8, r.bottom + 7)
      hint.style.left = Math.round(left) + 'px'
      hint.style.top = Math.round(top) + 'px'
      observe.observe(document.body, { childList: true, subtree: true })
      changes.observe(button, {
        attributes: true,
        attributeFilter: ['aria-expanded', 'aria-label', 'data-tip', 'disabled', 'title'],
      })
    }
    function enter(e) {
      const b = e.target.closest?.('button')
      if (!b || e.pointerType === 'touch' || e.buttons || b.contains(e.relatedTarget)) return
      if (e.type === 'focusin' && (!tabbing || !b.matches(':focus-visible'))) return
      if (!b.dataset.tip && !b.matches('.iconBtn') && (!b.querySelector('svg') || b.textContent.trim()))
        return
      if (!b.dataset.tip && !b.title && !b.getAttribute('aria-label')) return
      hide()
      anchor = b
      if (e.type === 'focusin') show(b)
      else timer = setTimeout(() => show(b), 320)
    }
    function leave(e) {
      if (anchor?.contains(e.target) && !anchor.contains(e.relatedTarget)) hide()
    }
    function key(e) {
      tabbing = e.key === 'Tab'
      // Hints never own focus. Escape must still dismiss the current popup.
      if (anchor) hide()
    }
    const events = {
      pointerover: enter,
      pointerout: leave,
      focusin: enter,
      focusout: leave,
      pointerdown: () => {
        tabbing = false
        hide()
      },
      click: hide,
      keydown: key,
      keyup: () => {
        tabbing = false
      },
      scroll: hide,
      resize: hide,
      blur: (e) => {
        if (e.target === window) hide()
      },
    }
    for (const [name, fn] of Object.entries(events)) window.addEventListener(name, fn, true)
    return () => {
      for (const [name, fn] of Object.entries(events)) window.removeEventListener(name, fn, true)
      hide()
    }
  }, [])
}

export function IconButton({ title, children, className = '', ...props }) {
  return (
    <button type="button" className={'iconBtn ' + className} aria-label={title} title={title} {...props}>
      {children}
    </button>
  )
}
export function Empty({ icon: Icon, title, hint, children }) {
  return (
    <div className="empty">
      <div className="emptyIcon">
        <Icon size={25} />
      </div>
      <strong>{title}</strong>
      {hint && <span>{hint}</span>}
      {children}
    </div>
  )
}
export function Busy({ text = '正在加载…', size = 20 }) {
  return (
    <div className="loading" role="status">
      <BrandMark moving size={size} />
      {text}
    </div>
  )
}
export function CopyButton({ text, title = '复制', labelled = false, onFail }) {
  const { toast } = useApp()
  const [ok, set] = useState(false)
  const timer = useRef()
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      set(true)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => set(false), 1800)
    } catch {
      if (onFail) onFail()
      else toast('复制失败，请选中文本手动复制', true)
    }
  }
  const glyph = ok ? <Check size={16} /> : <Copy size={16} />
  const label = ok ? '已复制' : title
  if (labelled)
    return (
      <button type="button" className="btn primary" onClick={copy} aria-live="polite">
        {glyph}
        {label}
      </button>
    )
  return (
    <IconButton title={label} onClick={copy}>
      {glyph}
    </IconButton>
  )
}
export function CommandHelp({ cmd, prompt = '' }) {
  return (
    <details className="commandHelp">
      <summary>在 Agent 里用快捷指令</summary>
      <p>
        {prompt
          ? '复制时会带上上面的要求，也可以直接输入指令。'
          : '在原会话中输入指令，后面可以补充交接范围。'}
      </p>
      {[
        ['Codex', '$kude:' + cmd],
        ['Claude Code', '/kude:' + cmd],
        ['DeepSeek Harness', '/kude-' + cmd],
      ].map(([name, command]) => (
        <div key={name}>
          <span>{name}</span>
          <code>{command}</code>
          <CopyButton
            key={command}
            title={'复制 ' + name + ' 指令'}
            text={command + (prompt ? ' ' + prompt : '')}
          />
        </div>
      ))}
      <small>在 DeepSeek Harness 输入 /kude 查看用法。没有快捷指令时，直接描述你的需求。</small>
    </details>
  )
}
export function FileIcon({ path }) {
  const ext = path.split('.').at(-1).toLowerCase()
  const code = ['ts', 'rs', 'js', 'py', 'json', 'yml', 'yaml', 'go', 'css', 'html', 'jsx', 'tsx'].includes(
    ext,
  )
  return (
    <span className={'fileIcon ' + (code ? 'amber' : ext === 'md' ? 'blue' : 'violet')}>
      {code ? <FileCode2 size={16} /> : <FileText size={16} />}
    </span>
  )
}
export function Field({ label, hint, children }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  )
}
// Route the modal and footer's shared close action through this editor only.
export function DraftModal({ dirty, back, discardHint, ...props }) {
  const app = useApp()
  const leave = back || app.close
  const prompt = useRef(null)
  function requestClose() {
    if (app.busy) return
    if (!dirty) return leave()
    if (!prompt.current.open) prompt.current.showModal()
  }
  return (
    <>
      <Store.Provider value={{ ...app, close: requestClose }}>
        <Modal {...props} />
      </Store.Provider>
      {dirty && (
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
            {discardHint ||
              (back
                ? '关闭后将丢失本次修订，原提议不受影响。'
                : '尚未生成本地提议。关闭后将丢失本次编辑，原讨论不受影响。')}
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
      )}
    </>
  )
}

export function Footer({ label = '确认', disabled, children, danger = false }) {
  const { close, busy } = useApp()
  return (
    <div className="footer">
      {children}
      <div className="grow" />
      <button type="button" onClick={close} className="btn">
        取消
      </button>
      <button type="submit" disabled={busy || disabled} className={'btn ' + (danger ? 'danger' : 'primary')}>
        <PendingMark active={busy} />
        {label}
      </button>
    </div>
  )
}

export function Modal({
  title,
  children,
  wide = false,
  onSubmit,
  className = '',
  icon: Icon,
  blocksUpdate = true,
  onClose,
}) {
  const {
    close: closeModal,
    err,
    pendingInboxLabel,
    inboxAccepted,
    acceptPendingInbox,
    cancelPendingInbox,
  } = useApp()
  const close = onClose || closeModal
  const ref = useRef()
  React.useLayoutEffect(() => (blocksUpdate ? holdUpdateForDialog() : undefined), [blocksUpdate])
  // Close while the dialog is still connected so the host restores the opener's focus.
  React.useLayoutEffect(() => {
    const d = ref.current
    d.showModal()
    d.querySelector('input:not([readonly]):not([type=checkbox]), textarea')?.focus()
    return () => d.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className={(wide ? 'wide ' : '') + className}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        e.stopPropagation()
        close()
      }}
      onClick={(e) => {
        if (e.target === ref.current) close()
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          if (onSubmit) onSubmit(e)
        }}
      >
        <div className="modalHead">
          <h2 className="row">
            {Icon && (
              <span className="dialogIcon" aria-hidden="true">
                <Icon size={16} />
              </span>
            )}
            {title}
          </h2>
          <IconButton title="关闭" onClick={close}>
            <X size={19} />
          </IconButton>
        </div>
        {!onClose && err && (
          <p role="alert" className="alert error">
            {err}
          </p>
        )}
        {children}
        {pendingInboxLabel && (
          <div className="pendingInbox" role="status">
            {pendingInboxLabel === '协作动态' ? <Activity size={15} /> : <ListChecks size={15} />}
            <span>
              {inboxAccepted ? '编辑结束后打开' : '稍后查看'}「{pendingInboxLabel}」
              {inboxAccepted ? '' : '？'}
            </span>
            {!inboxAccepted && (
              <button type="button" onClick={acceptPendingInbox}>
                关闭后打开
              </button>
            )}
            <button type="button" onClick={cancelPendingInbox}>
              {inboxAccepted ? '取消' : '忽略'}
            </button>
          </div>
        )}
      </form>
    </dialog>
  )
}

export function useOutside(element, handler, active = true) {
  // Close a transient popover on outside click or Escape.
  useEffect(() => {
    if (!active) return
    const outside = (e) => {
      if (!element.current?.contains(e.target)) handler()
    }
    const esc = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        handler()
      }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', esc, true)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', esc, true)
    }
  }, [active, element, handler])
}
export function useQuery(action, args = {}, deps = [], keepWithin) {
  const { request } = useApp()
  const [result, set] = useState({ loading: true })
  const key = JSON.stringify([action, args, keepWithin, ...deps])
  const scope = action && keepWithin ? JSON.stringify([action, args, keepWithin]) : null
  useEffect(() => {
    let alive = true
    if (!action) {
      set({ data: null, key })
      return
    }
    const handle = setTimeout(
      () => {
        request(action, args)
          .then((data) => {
            if (alive) set({ data, key, scope })
          })
          .catch((e) => {
            if (alive) set({ error: e.message, key })
          })
      },
      args.query ? 230 : 0,
    )
    return () => {
      alive = false
      clearTimeout(handle)
    }
  }, [key, request])
  return result.key === key
    ? result
    : { loading: true, data: scope && scope === result.scope ? result.data : undefined }
}
