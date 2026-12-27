import React, { useEffect, useState } from 'react'
import { PanelTop } from 'lucide-react'

const desktop = () => {
  const d = document.documentElement.dataset
  return {
    version: d.workspaceVersion,
    installed: d.appInstalled === 'true',
    lite: d.liteEdition === 'true',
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
          <b>屏幕顶部提醒</b>
          <p>拖动提醒条或面板标题可调整位置，按 Esc 收起面板。</p>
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
        aria-label={preferences ? '设置顶部提醒' : '顶部提醒'}
        aria-pressed={island}
        aria-keyshortcuts={island && !preferences ? 'ArrowDown' : undefined}
        title={
          (island ? '关闭顶部提醒 · 聚焦此开关时按 ↓ 展开待办' : '开启顶部提醒 · 在主屏顶部显示协作待办') +
          ' · v' +
          version
        }
        data-desktop-action="island"
      >
        {!preferences && <PanelTop size={14} />}
        {!preferences && <span>顶部提醒</span>}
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
