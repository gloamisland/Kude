// Revision waiters are edge-triggered. Comparing the previous revision before waiting
// avoids missing an arrival between reading a snapshot and subscribing to changes.
export class Changes {
  revision = 0
  listeners = new Set()
  closed = false
  notify = () => {
    this.revision++
    for (const ready of this.listeners) ready()
  }
  wait(revision, milliseconds = 22000, signal) {
    if (this.closed || revision !== this.revision || signal?.aborted || milliseconds <= 0)
      return Promise.resolve(this.revision)
    return new Promise((resolve) => {
      const ready = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', ready)
        this.listeners.delete(ready)
        resolve(this.revision)
      }
      const timer = setTimeout(ready, milliseconds)
      this.listeners.add(ready)
      signal?.addEventListener('abort', ready, { once: true })
    })
  }
  close() {
    this.closed = true
    this.notify()
  }
}
