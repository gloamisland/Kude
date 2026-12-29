import { beginUpdateTask } from './updateGuard.mjs'

// A single-window capability, passed in the fragment so it never reaches HTTP logs.
export const showWelcome = new URLSearchParams(location.search).get('welcome') === '1'
if (location.hash.startsWith('#session=')) {
  sessionStorage.setItem('tandem', location.hash.slice(9))
  history.replaceState(null, '', location.pathname)
}

export async function api(action, data = {}, signal) {
  // The long poll has no user work to commit and normally never goes idle.
  if (action === 'watch') return request(action, data, signal)
  const finish = beginUpdateTask()
  try {
    return await request(action, data, signal)
  } finally {
    finish()
  }
}

async function request(action, data, signal) {
  let response, reply
  try {
    response = await fetch('/api', {
      signal,
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + sessionStorage.getItem('tandem'),
      },
      body: JSON.stringify({ action, data }),
    })
    reply = await response.json()
  } catch (error) {
    if (action === 'hostProject' && data.projectId) {
      const saved = await api('state', { projectId: data.projectId }, AbortSignal.timeout(8000)).catch(
        () => null,
      )
      if (
        saved?.project?.id === data.projectId &&
        saved.relay?.admin &&
        saved.relay.url === data.url.replace(/^ws/, 'http')
      )
        return { invite: saved.relay.invite }
      throw Error('未能确认连接结果。请在原项目中使用原服务地址重新连接。')
    }
    if ((action === 'createProject' || action === 'joinProject') && data.requestKey) {
      // A missing response is not evidence that the write failed. Only read
      // the local receipt here; never resubmit a create/join in the background.
      const saved = await api(
        'projectResult',
        { ...data, operation: action },
        AbortSignal.timeout(8000),
      ).catch(() => null)
      if (saved?.id) return saved
      throw Error('未能确认项目是否已保存。请保留表单，连接恢复后再次提交相同内容，Kude 会先核对上次结果。')
    }
    if (action === 'send' && data.requestKey)
      throw Error('未收到发送结果。请保留原草稿，在当前窗口重试，已提交的消息不会重复发送。')
    if (signal?.aborted || error.name === 'AbortError') throw error
    throw Error('未收到 Kude 的响应。请在连接恢复后核对最新状态。')
  }
  if (!response.ok) throw new Error(reply.error || '无法连接本地网关')
  return reply
}

// Only revision numbers travel through the long poll. State is fetched on demand.
export function subscribe(changed, initialRevision) {
  const controller = new AbortController()
  const { signal } = controller
  let revision = Number.isSafeInteger(initialRevision) ? initialRevision : -1
  let timer,
    failures = 0
  const listen = async () => {
    while (!signal.aborted) {
      try {
        // The gateway holds a watch for up to 22 s. A stalled transport must
        // not leave this window relying on the fallback timer indefinitely.
        const data = await api('watch', { revision }, AbortSignal.any([signal, AbortSignal.timeout(30000)]))
        if (signal.aborted) return
        if (revision !== data.revision || failures) changed()
        revision = data.revision
        failures = 0
      } catch {
        if (signal.aborted) return
        if (!failures) changed()
        timer = setTimeout(listen, Math.min(12000, 800 * 2 ** Math.min(failures++, 4)))
        return
      }
    }
  }
  listen()
  return () => {
    controller.abort()
    clearTimeout(timer)
  }
}
