import React, { useEffect, useState } from 'react'

// Match the folded Notch silhouette, including its curved shoulders.
function NotchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="1.75" y="4.25" width="20.5" height="15.5" rx="3" stroke="currentColor" />
      <path
        fill="currentColor"
        d="M5 4.25h14c-1.05 0-1.5.55-1.5 1.5V6A2.5 2.5 0 0 1 15 8.5H9A2.5 2.5 0 0 1 6.5 6v-.25c0-.95-.45-1.5-1.5-1.5Z"
      />
    </svg>
  )
}

const privacyKey = 'kude.hideCompactDocument'
export function useCompactPrivacy() {
  const [hidden, setHidden] = useState(() => localStorage.getItem(privacyKey) === '1')
  useEffect(() => {
    const refresh = () => setHidden(localStorage.getItem(privacyKey) === '1')
    window.addEventListener('kude:notch-privacy', refresh)
    return () => window.removeEventListener('kude:notch-privacy', refresh)
  }, [])
  return [
    hidden,
    (value) => {
      localStorage.setItem(privacyKey, value ? '1' : '0')
      window.dispatchEvent(new Event('kude:notch-privacy'))
    },
  ]
}

const desktop = () => {
  const d = document.documentElement.dataset
  return {
    version: d.workspaceVersion,
    gatewayControls: d.gatewayControls === 'true',
    installed: d.appInstalled === 'true',
    track: d.updateTrack,
    onlineUpdates: d.onlineUpdates === 'true',
    phase: d.updatePhase || '',
    percent: Number(d.updatePercent || 0),
    updateError: d.updateError || '',
    desktopPlugins: (d.desktopPlugins || '').split(',').filter(Boolean),
    notch: d.notchEnabled === 'true',
    saved: d.notchSaved !== 'false',
  }
}

export function useDesktop() {
  const [state, set] = useState(desktop)
  useEffect(() => {
    const sync = () => set(desktop())
    window.addEventListener('workspace:desktop', sync)
    sync()
    return () => window.removeEventListener('workspace:desktop', sync)
  }, [])
  return state
}

export function DesktopControls({ preferences = false }) {
  const { version, notch, saved } = useDesktop()
  const [hidden, hide] = useCompactPrivacy()
  const [notice, setNotice] = useState('')
  useEffect(() => {
    if (!preferences || !notch) return
    let timer
    function result({ detail }) {
      clearTimeout(timer)
      setNotice(detail ? '已恢复到主屏顶部居中' : '位置未保存，请重试')
      timer = setTimeout(() => setNotice(''), 3000)
    }
    setNotice('')
    window.addEventListener('workspace:notch-reset', result)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('workspace:notch-reset', result)
    }
  }, [preferences, notch])
  if (!version) return null
  return (
    <div className={preferences ? 'desktopPreferences' : 'topReminder'}>
      {preferences ? (
        <div className="grow">
          <b>悬浮窗</b>
          <p>悬停展开，可查看资料、回复消息和处理待办。拖动可调整位置。</p>
          {notch && (
            <div className="reminderPlacement">
              <label title="只影响收起时的提示。展开后仍会显示查阅记录。">
                <input type="checkbox" checked={hidden} onChange={(e) => hide(e.target.checked)} />
                收起时隐藏文档名
              </label>
              <button type="button" data-desktop-action="reset-notch">
                恢复默认位置
              </button>
              <span role="status">{notice}</span>
            </div>
          )}
        </div>
      ) : null}
      <button
        type="button"
        aria-label={preferences ? '设置悬浮窗' : '悬浮窗'}
        aria-pressed={notch}
        aria-keyshortcuts={notch && !preferences ? 'ArrowDown' : undefined}
        data-tip={notch ? '隐藏悬浮窗' : '显示悬浮窗 · 在屏幕顶部查看资料、回复消息和处理待办'}
        data-desktop-action="notch"
      >
        {!preferences && <NotchIcon />}
        {!preferences && <span>悬浮窗</span>}
        <i className="reminderSwitch" aria-hidden="true" />
      </button>
      {!saved && (
        <small role="alert" title="本次偏好未保存">
          未保存
        </small>
      )}
    </div>
  )
}
