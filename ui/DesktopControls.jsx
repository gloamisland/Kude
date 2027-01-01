import React, { useEffect, useState } from 'react'
import { PanelTop } from 'lucide-react'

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
    island: d.islandEnabled === 'true',
    saved: d.islandSaved !== 'false',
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
  const { version, island, saved } = useDesktop()
  const [notice, setNotice] = useState('')
  useEffect(() => {
    if (!preferences || !island) return
    let timer
    function result({ detail }) {
      clearTimeout(timer)
      setNotice(detail ? '已恢复到主屏顶部居中' : '位置未保存，请重试')
      timer = setTimeout(() => setNotice(''), 3000)
    }
    setNotice('')
    window.addEventListener('workspace:island-reset', result)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('workspace:island-reset', result)
    }
  }, [preferences, island])
  if (!version) return null
  return (
    <div className={preferences ? 'desktopPreferences' : 'topReminder'}>
      {preferences ? (
        <div className="grow">
          <b>悬浮窗</b>
          <p>查看 Agent 查阅了哪些资料，回复消息或处理待办。可拖动调整位置。</p>
          {island && (
            <div className="reminderPlacement">
              <button type="button" data-desktop-action="reset-island">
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
        aria-pressed={island}
        aria-keyshortcuts={island && !preferences ? 'ArrowDown' : undefined}
        data-tip={island ? '隐藏悬浮窗' : '显示悬浮窗 · 查看资料动态、回复消息和处理待办'}
        data-desktop-action="island"
      >
        {!preferences && <PanelTop size={14} />}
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
