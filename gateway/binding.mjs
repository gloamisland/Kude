import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import { instructions } from './tools.mjs'

// Set only by the desktop service, never from a project or plugin manifest.
let nativeBridge
export function useDesktopBridge(binary) {
  nativeBridge = binary
}

// A different grant per designated host session. Keep bearer keys out of shell history.
export function binding(dir, project, agent) {
  const folder = join(dir, 'bindings', agent.id, agent.generation || 'initial')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const file = join(folder, 'grant.json')
  const configPath = join(folder, 'mcp.json')
  writeFileSync(
    file,
    JSON.stringify({
      projectId: project.id,
      agentId: agent.id,
      key: agent.key,
      endpoint: join(dir, 'endpoint.json'),
    }),
    { mode: 0o600 },
  )
  const program =
    process.env.TANDEM_NODE ||
    (process.versions.electron
      ? process.defaultApp
        ? 'node'
        : join(process.resourcesPath, 'runtime', 'node.exe')
      : process.execPath)
  const bridge = join(dirname(fileURLToPath(import.meta.url)), 'bridge.mjs')
  const normal = (s) => s.replaceAll('\\', '/')
  const server =
    nativeBridge && agent.host === 'Other'
      ? { command: normal(nativeBridge), args: ['--mcp-stdio', normal(file)] }
      : { command: normal(program), args: [normal(bridge), normal(file)] }
  const config = JSON.stringify({ mcpServers: { kude: server } }, null, 2)
  writeFileSync(configPath, config, { mode: 0o600 })
  const quote = (s) =>
    process.platform === 'win32'
      ? "'" + s.replaceAll("'", "''") + "'"
      : "'" + s.replaceAll("'", "'\\''") + "'"
  // PowerShell's legacy native argument parser strips nested double quotes.
  const toml = (s) => (s.includes("'") ? JSON.stringify(s) : "'" + s + "'")
  const flag = (s) =>
    process.platform === 'win32'
      ? '"' + s.replaceAll('`', '``').replaceAll('$', '`$').replaceAll('"', '`"') + '"'
      : quote(s)
  const commandOption = 'mcp_servers.kude.command=' + toml(server.command)
  const argsOption = 'mcp_servers.kude.args=[' + server.args.map(toml).join(',') + ']'
  const homeOption = "mcp_servers.kude.env_vars=['CODEX_HOME']"
  const codex = 'codex -c ' + flag(commandOption) + ' -c ' + flag(argsOption) + ' -c ' + flag(homeOption)
  const claude = 'claude --mcp-config ' + quote(normal(configPath))
  const live = {}
  if (agent.host === 'Claude Code') {
    const livePath = join(folder, 'mcp-live.json')
    live.liveConfig = JSON.stringify(
      { mcpServers: { kude: { ...server, args: [...server.args, '--claude-channel'] } } },
      null,
      2,
    )
    writeFileSync(livePath, live.liveConfig, { mode: 0o600 })
    live.claudeLive =
      'claude --mcp-config ' +
      quote(normal(livePath)) +
      ' --dangerously-load-development-channels server:kude'
  }
  return {
    ...live,
    codex,
    claude,
    config,
    ...(agent.host === 'Other' &&
      (!agent.pluginId || agent.pluginId === 'pi') && {
        piExtension: normal(fileURLToPath(new URL('./pi.js', import.meta.url))),
      }),
    instructions,
    codexArgs: ['-c', commandOption, '-c', argsOption, '-c', homeOption],
    claudeArgs: ['--mcp-config', normal(configPath)],
  }
}

// Local, short-lived discovery only. The bridge still has to authenticate its
// grant and obtain an exclusive lease. Never put grant data in the offer.
export function offerPi(dir, project, agent) {
  binding(dir, project, agent)
  const folder = join(dir, 'host-links', 'pi')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const token = randomUUID()
  const path = join(folder, token + '.json')
  const until = Date.now() + 300000
  const label = [project.name, agent.name]
    .map((name) => name.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, ' ').slice(0, 100))
    .join(' / ')
  const data = { version: 1, token, until, id: agent.id, generation: agent.generation || 'initial', label }
  writeFileSync(path, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
  const cancel = () => {
    try {
      unlinkSync(path)
    } catch {}
  }
  return { until, cancel }
}
