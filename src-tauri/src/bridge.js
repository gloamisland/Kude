// Installed only in the main window. No credentials or application paths cross this bridge.
;(() => {
  if (window.top !== window || location.protocol !== 'http:' || location.hostname !== '127.0.0.1') return
  const invoke = (action, data = null) =>
    window.__TAURI_INTERNALS__.invoke('desktop_action', { action, data })
  const dispatch = (name, detail) => window.dispatchEvent(new CustomEvent('workspace:' + name, { detail }))
  const ready = () => {
    const root = document.documentElement
    root.dataset.windowControlsOverlay = ''
    root.dataset.tauriDesktop = ''
    const extensions = new Map()
    async function manageExtension(pluginId, action) {
      // Only the native installer can authorize a packaged plugin and its operation.
      if (typeof pluginId !== 'string' || !/^[a-z][a-z0-9-]{1,39}$/.test(pluginId)) return
      if (extensions.has(pluginId)) {
        dispatch('extension', { pluginId, action: extensions.get(pluginId), pending: true })
        return
      }
      extensions.set(pluginId, action)
      dispatch('extension', { pluginId, action, pending: true })
      let result
      try {
        result = await invoke(action, { pluginId })
      } catch (e) {
        const reason = typeof e === 'string' ? e.slice(0, 160) : '未收到插件管理结果。请重新检查。'
        result = { error: reason }
      } finally {
        extensions.delete(pluginId)
      }
      dispatch('extension', { pluginId, action, ...result })
    }
    window.addEventListener('workspace:extension-query', ({ detail }) =>
      manageExtension(detail, 'extension-check'),
    )
    const controls = document.createElement('div')
    controls.className = 'workspaceCaption'
    controls.setAttribute('role', 'group')
    controls.setAttribute('aria-label', '窗口')
    for (const [action, label, icon] of [
      ['minimize', '最小化', 'M1 6h10'],
      ['maximize', '最大化', 'M1.5 1.5h9v9h-9z'],
      ['hide', '关闭到托盘', 'M1 1l10 10M11 1L1 11'],
    ]) {
      const button = document.createElement('button')
      button.type = 'button'
      button.title = label
      button.setAttribute('aria-label', label)
      button.dataset.desktopAction = action
      button.innerHTML =
        '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" aria-hidden="true"><path d="' +
        icon +
        '"/></svg>'
      controls.appendChild(button)
    }
    document.body.appendChild(controls)
    function update(s) {
      root.dataset.workspaceVersion = s.version
      root.dataset.islandEnabled = String(s.island)
      root.dataset.islandSaved = String(s.saved)
      root.dataset.desktopPlugins = s.desktopPlugins.join(',')
      const button = controls.children[1]
      button.title = s.maximized ? '向下还原' : '最大化'
      button.setAttribute('aria-label', button.title)
      button
        .querySelector('path')
        .setAttribute('d', s.maximized ? 'M1 3.5h7.5V11H1zM3.5 3.5V1H11v7.5H8.5' : 'M1.5 1.5h9v9h-9z')
      dispatch('desktop')
    }
    window.addEventListener('workspace:native', ({ detail }) => update(detail))
    let checking = false,
      applying = false
    function phase(value) {
      root.dataset.updatePhase = value
      dispatch('desktop')
    }
    window.addEventListener('workspace:download', ({ detail }) => {
      if (!checking) return
      root.dataset.updatePercent = String(Number(detail) || 0)
      phase('downloading')
    })
    async function installed(online = false) {
      if (checking || applying) return
      checking = true
      if (online) {
        root.dataset.updatePercent = ''
        root.dataset.updateError = ''
        phase('checking')
      }
      const status = await invoke(online ? 'check-online' : 'installed-update').catch((err) => ({
        error: online
          ? typeof err === 'string'
            ? err.slice(0, 120)
            : '无法检查更新，请稍后重试。'
          : '无法读取安装记录。',
      }))
      checking = false
      if (status?.online !== undefined || !online) root.dataset.onlineUpdates = String(!!status?.online)
      if (status?.track) root.dataset.updateTrack = status.track
      if (typeof status?.installed === 'boolean') root.dataset.appInstalled = String(status.installed)
      if (typeof status?.lite === 'boolean') root.dataset.liteEdition = String(status.lite)
      root.dataset.installedVersion = status?.version || ''
      if (online || status?.error || status?.version) {
        root.dataset.updateError = status?.error || ''
        root.dataset.updatePhase = online && !status?.error && !status?.version ? 'current' : ''
      }
      dispatch('installed-update')
      dispatch('desktop')
    }
    const refreshUpdates = async () => {
      await installed()
      if (root.dataset.onlineUpdates === 'true' && !root.dataset.installedVersion) await installed(true)
    }
    window.addEventListener('workspace:update-pending', ({ detail }) => {
      if (!detail?.version) installed()
    })
    document.addEventListener(
      'click',
      async (event) => {
        if (!event.isTrusted) return
        const button = event.target.closest?.('button[data-desktop-action]')
        if (!button || button.disabled) return
        const { desktopAction, projectId, pluginId } = button.dataset
        if (['extension-check','extension-install','extension-folder'].includes(desktopAction)) {
          await manageExtension(pluginId, desktopAction)
        } else if (desktopAction === 'open-guide' || desktopAction === 'open-data' || desktopAction === 'manage-installation') {
          const ok=await invoke(desktopAction).catch(()=>false)
          if (button.isConnected) dispatch('manage-result',ok?'':desktopAction==='open-guide'?'无法打开离线文档，请检查安装目录下的 help 文件夹。':desktopAction==='open-data'?'无法打开本机数据目录。':'请在 Windows 设置中打开「应用 → 已安装的应用」。')
        } else if (desktopAction === 'switch-track') {
          if (applying || checking || !root.dataset.updateTrack) return
          checking = true
          phase('checking')
          try {
            await invoke('set-update-track', { stable: root.dataset.updateTrack === 'preview' })
          } catch (error) {
            root.dataset.updateError = String(error).slice(0, 120)
            phase('')
            return
          } finally {
            checking = false
          }
          await refreshUpdates()
        } else if (desktopAction === 'check-online') {
          if (root.dataset.onlineUpdates === 'true') await installed(true)
        } else if (desktopAction === 'launch-installed') {
          if (applying || root.dataset.workspaceUpdateReady !== 'ready' || !root.dataset.installedVersion)
            return
          applying = true
          root.dataset.updateError = ''
          phase('applying')
          button.disabled = true
          try {
            await invoke('launch-installed', { version: root.dataset.installedVersion })
          } catch (error) {
            root.dataset.updateError = String(error).slice(0, 120)
            dispatch('desktop')
          } finally {
            setTimeout(() => {
              applying = false
              phase('')
              if (button.isConnected) button.disabled = false
            }, 1500)
          }
        } else if (desktopAction === 'reset-island') {
          button.disabled = true
          const ok = await invoke('reset-island').catch(() => false)
          button.disabled = false
          if (button.isConnected) dispatch('island-reset', ok)
        } else if (desktopAction === 'plugin-new') {
          const ok = await invoke('plugin-new', { projectId, pluginId }).catch(() => false)
          if (button.isConnected) dispatch(ok ? 'chat-open' : 'chat-failed')
        } else await invoke(desktopAction).catch(() => {})
      },
      true,
    )
    document.addEventListener('keydown', (event) => {
      if (!event.isTrusted || event.repeat || event.key !== 'ArrowDown' || event.isComposing ||
          event.ctrlKey || event.shiftKey || event.altKey || event.metaKey || event.defaultPrevented) return
      if (!event.target.matches?.('.topReminder button[data-desktop-action="island"][aria-pressed="true"]')) return
      event.preventDefault()
      invoke('locate-island', { keyboard: true }).catch(() => {})
    })
    document.addEventListener(
      'mousedown',
      (event) => {
        const target = event.target
        if (
          !event.isTrusted ||
          event.button !== 0 ||
          !target.closest?.('.appBar') ||
          target.closest('button,input,a,select,[role=button]')
        )
          return
        event.preventDefault()
        invoke(event.detail === 2 ? 'maximize' : 'drag').catch(() => {})
      },
      true,
    )
    let last = ''
    const refresh = async () => {
      const count = Number(root.dataset.attention || 0)
      const values = (root.dataset.breakdown || '').split(',').map(Number)
      const projectId = root.dataset.reminderProject || ''
      const revision = Number(root.dataset.reminderRevision || 0)
      const activityRows = Number(root.dataset.reminderRows || 0)
      const signal = root.dataset.reminderSignal || ''
      const workspace = root.dataset.trayWorkspace === 'true'
      const settings = root.dataset.traySettings === 'true'
      const key = [workspace, settings, projectId, count, values, revision, activityRows, signal].join('|')
      if (last === key) return
      last = key
      await invoke('attention', { workspace, settings, projectId, count, values, revision, activityRows, signal }).catch(() => {
        last = ''
      })
    }
    new MutationObserver(refresh).observe(root, {
      attributes: true,
      attributeFilter: [
        'data-attention',
        'data-tray-workspace',
        'data-tray-settings',
        'data-breakdown',
        'data-reminder-project',
        'data-reminder-signal',
        'data-reminder-revision',
        'data-reminder-rows',
      ],
    })
    window.addEventListener('workspace:check-exit', ({ detail }) =>
      invoke('check-exit', { nonce: detail, state: root.dataset.workspaceUpdateReady || 'unknown' }).catch(() => {}),
    )
    window.addEventListener('workspace:check-update', ({ detail }) =>
      invoke('check-update', { nonce: detail, ready: root.dataset.workspaceUpdateReady === 'ready' }).catch(
        () => {},
      ),
    )
    let attempts = 0
    const init = async () => {
      try {
        const s = await invoke('state')
        update(s)
        refresh()
        if (s.pending) dispatch('update-pending', s.pending)
        await installed()
        if (root.dataset.appInstalled === 'true') {
          // Only after the real renderer has loaded the workspace and remains idle.
          let timer
          const idle = new MutationObserver(schedule)
          function schedule() {
            clearTimeout(timer)
            if (root.dataset.workspaceUpdateReady !== 'ready') return
            timer = setTimeout(() => {
              idle.disconnect()
              if (!applying && !root.dataset.installedVersion) invoke('prune-versions').catch(() => {})
            }, 15000)
          }
          idle.observe(root, { attributes: true, attributeFilter: ['data-workspace-update-ready'] })
          schedule()
        }
        // Local installs are inexpensive to discover on activation. Only signed
        // release builds contact their update channel, never a project relay.
        window.addEventListener('focus', () => installed())
        if (root.dataset.onlineUpdates === 'true') {
          setTimeout(refreshUpdates, 5000)
          setInterval(refreshUpdates, 6 * 60 * 60 * 1000)
        }
      } catch {
        if (++attempts < 10) setTimeout(init, 180)
        else {
          root.dataset.nativeError = '1'
          document.title = 'Kude 窗口未连接'
        }
      }
    }
    init()
    let resize
    window.addEventListener('resize', () => {
      clearTimeout(resize)
      resize = setTimeout(
        () =>
          invoke('state')
            .then(update)
            .catch(() => {}),
        160,
      )
    })
  }
  window.addEventListener('DOMContentLoaded', ready, { once: true })
})()
