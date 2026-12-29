import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

// Exercise both generated stdio bindings. Each call crosses the MCP bridge, the
// local HTTP grant and SQLite router. No real model or user session is opened.
export async function attach(gateway, projectId, id, cleanup) {
  const grant = await gateway.action('binding', { projectId, id })
  const binding = JSON.parse(grant.config).mcpServers.kude
  return attachBinding(binding, cleanup, binding.args[0] === '--mcp-stdio' ? binding.command : process.execPath)
}
export async function attachBinding(binding, cleanup, runtime = process.execPath) {
  const child = spawn(runtime, binding.args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  })
  const lines = createInterface({ input: child.stdout })
  // Notifications may arrive between a request and its matching response.
  const notices = []
  lines.on('line', (text) => {
    try {
      const frame = JSON.parse(text)
      if (frame.method === 'notifications/claude/channel') notices.push(frame.params.content)
      else if (frame.id != null) lines.emit('reply-' + frame.id, frame)
    } catch (error) {
      lines.emit('error', error)
    }
  })
  child.stdin.on('error', (error) => lines.emit('error', error))
  // A failed write can race a close. Fail a pending read without a process-wide exception.
  lines.on('error', () => {})
  const close = async () => {
    if (child.exitCode != null || child.signalCode) return
    const done = once(child, 'exit')
    child.stdin.end()
    const kill = setTimeout(() => child.kill(), 2000)
    await done
    clearTimeout(kill)
  }
  cleanup.push(close)
  let seq = 0
  const rpc = async (method, params) => {
    const id = ++seq
    const reply = once(lines, 'reply-' + id, { signal: AbortSignal.timeout(6000) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    const [value] = await reply
    assert.equal(value.id, id)
    assert.ifError(value.error)
    return value.result
  }
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'KudeLocalCheck', version: '1' },
  })
  assert.equal(init.protocolVersion, '2025-06-18')
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  return {
    close,
    notices,
    async call(name, args = {}) {
      const result = await rpc('tools/call', { name, arguments: args })
      if (result.isError) throw new Error(result.content[0].text)
      return JSON.parse(result.content[0].text)
    },
  }
}
