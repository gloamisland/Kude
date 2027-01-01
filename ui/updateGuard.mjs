// Keep the editor contents and request payloads in the renderer. The native
// updater only needs the three-state verdict, including before a prompt exists.
let sessions,
  projects = []
let tasks = 0,
  dialogs = 0
let snoozed = ''
export function snoozeUpdate(value) {
  snoozed = value
  checkUpdateWork()
}
let version = '',
  reason = '',
  notice = null
const listeners = new Set()

export function checkUpdateWork() {
  let count = 0,
    first,
    handoff
  for (const [id, s] of sessions || []) {
    const transfer = s.transfers && Array.from(s.transfers).find(([, d]) => d.edited && !d.sent)
    if (!transfer && !s.drafts.size && !s.files.size && !s.mentions.size && !s.sendAttempts.size) continue
    if (!first) {
      first = id
      handoff = transfer?.[0]
    }
    count++
  }
  const state = !sessions || tasks ? 'busy' : count || dialogs ? 'draft' : 'ready'
  const root = document.documentElement.dataset
  if (root.workspaceUpdateReady !== state) root.workspaceUpdateReady = state
  const target = version || root.installedVersion
  const name = target && count ? projects.find((p) => p.id === first)?.name : ''
  const next = target
    ? {
        version: target,
        local: !version,
        snoozed: !version && target === snoozed,
        reason,
        state,
        count,
        name,
        draftProject: first,
        handoff,
        hasDraft: !!sessions?.get(first)?.drafts.size,
        dialog: !!dialogs,
      }
    : null
  if (next === notice || (next && notice && Object.keys(next).every((k) => next[k] === notice[k]))) return
  notice = next
  listeners.forEach((notify) => notify())
}

export function updateWorkspace(active, visible = []) {
  sessions = active
  projects = visible
  checkUpdateWork()
}

export function beginUpdateTask() {
  tasks++
  checkUpdateWork()
  return () => {
    tasks--
    checkUpdateWork()
  }
}

export function holdUpdateForDialog() {
  dialogs++
  checkUpdateWork()
  return () => {
    dialogs--
    checkUpdateWork()
  }
}

export const updateNotice = () => notice
export function subscribeUpdate(notify) {
  listeners.add(notify)
  return () => listeners.delete(notify)
}

window.addEventListener('workspace:installed-update', checkUpdateWork)
window.addEventListener('workspace:update-pending', ({ detail }) => {
  if (typeof detail?.version !== 'string') return
  version = detail.version.slice(0, 64)
  reason = typeof detail.reason === 'string' ? detail.reason.slice(0, 160) : ''
  checkUpdateWork()
})
