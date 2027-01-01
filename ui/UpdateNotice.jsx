import React, { useId, useRef, useSyncExternalStore } from 'react'
import { ArrowUpCircle, ChevronUp, X, RefreshCw } from 'lucide-react'
import { subscribeUpdate, updateNotice, snoozeUpdate } from './updateGuard.mjs'
import { useDesktop } from './DesktopControls'
import { BrandMark } from './kit'
import './updateNotice.css'

function Installation({ installed }) {
  const [error, setError] = React.useState('')
  React.useEffect(() => {
    const update = (e) => setError(e.detail)
    window.addEventListener('workspace:manage-result', update)
    return () => window.removeEventListener('workspace:manage-result', update)
  }, [])
  return (
    <section className="installationOptions">
      <div className="row">
        <div className="grow">
          <b>本机数据</b>
          <p>项目、消息、附件和会话配对</p>
        </div>
        <button className="btn sm" type="button" data-desktop-action="open-data">
          打开文件夹
        </button>
      </div>
      <div className="row">
        <div className="grow">
          <b>离线文档</b>
          <p>随当前版本提供，断网也能查看。</p>
        </div>
        <button className="btn sm" type="button" data-desktop-action="open-guide">
          查看文档
        </button>
      </div>
      {installed && (
        <div className="row">
          <div className="grow">
            <b>卸载 Kude</b>
            <p>从托盘退出后，在 Windows 已安装的应用中卸载。本机数据会保留。</p>
          </div>
          <button className="btn sm" type="button" data-desktop-action="manage-installation">
            打开系统设置
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
export function UpdateNotice({ floating = false, settings = false, projectId, onDrafts }) {
  const pending = useSyncExternalStore(subscribeUpdate, updateNotice)
  const desktop = useDesktop()
  const id = useId()
  const card = useRef(null)
  const trigger = useRef(null)
  // Only version details in settings and the launcher are permanent.
  if (pending?.dialog || (!settings && (!floating || !desktop.version) && (!pending || pending.snoozed)))
    return null
  const { version, count, name, state, reason, draftProject, hasDraft, local, handoff } = pending || {}
  const project = name ? '「' + name + '」' : ''
  const scope = count > 1 ? project + (project ? '等 ' : '') + count + ' 个项目' : project
  const canReview = state === 'draft' && (hasDraft || handoff) && draftProject === projectId && onDrafts
  const hint =
    state === 'busy'
      ? '正在处理当前操作，完成后可以更新。'
      : count
        ? scope +
          (handoff
            ? '有未发送的交接摘要，处理后可更新。'
            : canReview
              ? '有未发草稿，处理后可更新。'
              : '有未发送的内容，请回到相应项目处理。')
        : reason || (floating ? '更新后会重新打开 Kude。' : '重启后将回到当前项目。')
  function dismiss() {
    card.current?.hidePopover()
    trigger.current?.focus({ preventScroll: true })
  }
  const details = (
    <>
      {pending && <p role="status">{hint}</p>}
      {desktop.updateError && <p role="alert">{desktop.updateError}</p>}
      {pending && (
        <div className="updateActions">
          {(!settings || !local) && (
            <button
              type="button"
              className="btn sm"
              data-desktop-action={local ? undefined : 'cancel-update'}
              onClick={() => {
                snoozeUpdate(version)
                dismiss()
              }}
            >
              暂不更新
            </button>
          )}
          {state === 'busy' && <span className="updateWorking">处理中…</span>}
          {canReview && (
            <button
              type="button"
              className="btn sm primary"
              onClick={() => {
                dismiss()
                onDrafts(handoff)
              }}
            >
              {handoff ? '继续交接' : '查看草稿'}
            </button>
          )}
          {state === 'ready' && (
            <button
              type="button"
              className="btn sm primary"
              disabled={desktop.phase === 'applying'}
              data-desktop-action={local ? 'launch-installed' : 'apply-update'}
            >
              {desktop.phase === 'applying' ? '正在更新…' : '重启更新'}
            </button>
          )}
        </div>
      )}
    </>
  )
  const manual = desktop.installed
    ? '请安装支持在线更新的新版 Kude。'
    : '当前运行的是便携版。运行安装程序后即可接收在线更新。'
  const checking = desktop.phase === 'checking'
  const downloading = desktop.phase === 'downloading'
  const check = !pending && desktop.version && desktop.onlineUpdates && (
    <div className="checkUpdates" role="status">
      {downloading ? (
        <>
          <span>正在下载更新{desktop.percent ? ' · ' + desktop.percent + '%' : '…'}</span>
          <progress aria-label="下载进度" max={100} value={desktop.percent || undefined} />
        </>
      ) : (
        <>
          {desktop.phase === 'current' && !desktop.updateError && <span>已是最新版本</span>}
          <button className="btn sm" type="button" disabled={checking} data-desktop-action="check-online">
            <RefreshCw size={13} />
            {checking ? '正在检查…' : desktop.updateError ? '重试' : '检查更新'}
          </button>
        </>
      )}
    </div>
  )
  if (settings)
    return (
      <div className="versionPage">
        <header>
          <div className="settingsLogo" aria-hidden="true">
            <BrandMark size={38} />
          </div>
          <div>
            <h3>Kude</h3>
            <p>
              {desktop.version
                ? '当前版本 ' + desktop.version + ' · Windows'
                : '浏览器访问'}
            </p>
          </div>
        </header>
        <div className="versionStatus">
          {version && <b>新版本 {version} 已就绪</b>}
          {details}
          {check}
          {!version && !desktop.updateError && !desktop.onlineUpdates && (
            <p>{desktop.version ? manual : '请在桌面端管理版本。'}</p>
          )}
        </div>
        {desktop.onlineUpdates && desktop.track && (
          <section className="installationOptions">
            <div className="row">
              <div className="grow">
                <b>更新通道 · {desktop.track === 'stable' ? '稳定版' : '预览版'}</b>
                <p>
                  {desktop.track === 'stable'
                    ? '仅接收版本号更高的稳定版，当前版本可以继续使用。'
                    : '自动检查并下载预览版，验证签名后由你确认重启。'}
                </p>
              </div>
              <button
                type="button"
                className="btn sm"
                data-desktop-action="switch-track"
                disabled={checking || downloading || !!pending || desktop.phase === 'applying'}
              >
                {desktop.track === 'preview' ? '切换到稳定版' : '切换到预览版'}
              </button>
            </div>
          </section>
        )}
        {desktop.version && <Installation installed={desktop.installed} />}
      </div>
    )
  return (
    <div className={'updateNotice' + (floating ? ' floating' : '')}>
      <button
        type="button"
        className={'updateTrigger' + (floating ? '' : ' navItem')}
        ref={trigger}
        popoverTarget={id}
        title={version ? '版本更新 · ' + version : '版本与更新'}
        aria-label={version ? '版本更新 · ' + version : '版本与更新'}
        aria-haspopup="dialog"
      >
        <ArrowUpCircle size={16} aria-hidden="true" />
        <span>{version ? '版本更新' : '版本与更新'}</span>
        <span className="updateVersion">
          <bdi>{version || desktop.version}</bdi>
        </span>
        <ChevronUp size={13} aria-hidden="true" />
      </button>
      <section id={id} ref={card} role="dialog" aria-label="Kude 更新" popover="auto" className="updateCard">
        <div className="updateHeading">
          <strong>{version ? '新版本 ' + version + ' 已就绪' : '当前版本 ' + desktop.version}</strong>
          <button type="button" className="iconBtn" onClick={dismiss} aria-label="收起更新提示" title="收起">
            <X size={15} />
          </button>
        </div>
        {details}
        {!pending && !desktop.updateError && !desktop.onlineUpdates && <p>{manual}</p>}
        {!pending && check}
      </section>
    </div>
  )
}
