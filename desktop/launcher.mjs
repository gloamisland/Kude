import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { win32 } from 'node:path'
import { promisify } from 'node:util'
import { pluginForAgent } from '../gateway/plugins.mjs'

const exec = promisify(execFile)
function terminalFor(agent) {
  const plugin = pluginForAgent(agent)
  if (plugin?.host === agent.host && plugin?.capabilities.includes('terminal')) return plugin.terminal
}

// Only absolute PATH entries are considered. Never search the selected checkout for
// executables. The path, workspace and argument vector are data, not shell source.
export function findHost(
  host,
  envPath = process.env.PATH || '',
  isFile = (p) => existsSync(p) && statSync(p).isFile(),
) {
  const names = terminalFor({ host })?.programs
  if (!Array.isArray(names)) return
  for (const raw of envPath.split(';')) {
    const dir = raw.trim().replace(/^"|"$/g, '')
    if (!/^[A-Za-z]:[\\/]/.test(dir)) continue
    for (const name of names) {
      const candidate = win32.join(dir, name)
      try {
        if (isFile(candidate)) return candidate
      } catch {}
    }
  }
}
export function hostParams(host, binding, resume) {
  const terminal = terminalFor({ host })
  if (!terminal) throw Error('当前宿主请使用 MCP 配置接入')
  const args = binding[terminal.args]
  const extra = resume ? [terminal.resume] : []
  return terminal.resumeFirst ? [...extra, ...args] : [...args, ...extra]
}

// Powershell splatting keeps spaces and Unicode intact. Neither the agent name nor
// message contents are command arguments. The launcher never supplies a task.
export const invokeHost = [
  '$launch = ConvertFrom-Json -InputObject $env:TANDEM_INTERACTIVE',
  '$env:TANDEM_INTERACTIVE=$null',
  '$options = [string[]]$launch.args',
  '$target = [string]$launch.program',
  '& $target @options',
].join('; ')
const openTerminal = [
  "$ErrorActionPreference='Stop'",
  '$settings=ConvertFrom-Json -InputObject $env:TANDEM_INTERACTIVE',
  "Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -WorkingDirectory $settings.directory -WindowStyle Normal -ArgumentList '-NoLogo -NoProfile -NoExit -Command \"" +
    invokeHost +
    '"\'',
].join('; ')
export async function startTerminal(params) {
  const shell = win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  await exec(shell, ['-NoProfile', '-NonInteractive', '-Command', openTerminal], {
    windowsHide: true,
    timeout: 12000,
    env: { ...process.env, TANDEM_INTERACTIVE: JSON.stringify(params) },
  }).catch(() => {
    throw Error('无法打开交互终端，请通过接入配置中的命令连接')
  })
}

// This capability is passed only to the desktop's authenticated human API.
// Two native dialogs require a directory choice and an explicit user decision.
export function createLauncher({ choose, confirm, find = findHost, start = startTerminal }) {
  let busy = false
  return async ({ agent, projectName, resume, binding, canStart }) => {
    if (busy) throw Error('请先完成当前的会话启动确认')
    busy = true
    try {
      const { host } = agent
      const terminal = terminalFor(agent)
      if (!terminal || terminalFor({ host }) !== terminal) throw Error('当前身份不支持在终端启动')
      const program = find(host)
      if (!program) throw Error('未在本机 PATH 找到 ' + host + ' CLI。可以在目标终端中使用接入命令。')
      const directory = await choose()
      if (!directory) return { started: false }
      const args = hostParams(host, binding, resume)
      const ok = await confirm({
        host,
        name: agent.name,
        projectName,
        resume,
        directory,
        program,
      })
      if (!ok) return { started: false }
      if (!canStart() || agent.host !== host || terminalFor(agent) !== terminal || find(host) !== program)
        throw Error('接入条件已改变，请重新检查当前身份')
      await start({ program, directory, args })
      return { started: true }
    } finally {
      busy = false
    }
  }
}
