// Separate process. Only the per-driver reply channel crosses this boundary.
import * as api from './capabilities.mjs'
const events = new api.EventEmitter()
process.connected = true
process.on = events.on.bind(events)
process.send = (value) => __emit(JSON.stringify(value))
process.exit = () => {
  globalThis.finished = true
}
globalThis.driverBindings = api
globalThis.dispatchEventFromRust = (frame) => events.emit('message', frame)
process.kudeNative = async (kind, params) => JSON.parse(__driverCall(kind, JSON.stringify(params)))
awaitDriver()
async function awaitDriver() {
  await import('./plugin-worker.mjs')
}
