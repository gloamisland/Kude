import { definePlugin, validateDriverManifest } from './driver-sdk.mjs'
import harness from '../plugins/deepseek-harness/plugin.json' with { type: 'json' }
// Browser-safe descriptors. Only the local gateway loads trusted drivers.
const yamlValue = (value) =>
  JSON.stringify(value).replace(
    /[\u0085\u2028\u2029]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
const stdio = ({ command, args }) => '    command: ' + yamlValue(command) + '\n    args: ' + yamlValue(args)

function freeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const v of Object.values(value)) freeze(v)
  return Object.freeze(value)
}
const builtins = [
  {
    id: 'codex',
    label: 'Codex',
    host: 'Codex',
    driver: 'codex',
    module: './native-codex.mjs',
    identity: 'thread',
    nativeIndex: true,
    pushModes: ['queue', 'loaded'],
    noticeMode: 'codex',
    version: '1.0.0',
    sessionEnv: 'CODEX_THREAD_ID',
    shell: 'powershell',
    capabilities: ['discover', 'notify', 'pair', 'desktop', 'terminal', 'mcp'],
    openSession: true,
    desktopUrl: 'codex://threads/new',
    terminal: {
      programs: ['codex.exe', 'codex.cmd'],
      args: 'codexArgs',
      resume: 'resume',
      resumeFirst: false,
    },
    hint: '在原桌面对话中查收，或选用本机终端。',
  },
  {
    id: 'claude',
    label: 'Claude Code',
    host: 'Claude Code',
    driver: 'claude',
    module: './native-claude.mjs',
    identity: 'peer',
    pushModes: ['pipe'],
    noticeMode: 'claude',
    version: '1.0.0',
    sessionEnv: 'CLAUDE_CODE_SESSION_ID',
    shell: 'bash',
    capabilities: ['discover', 'notify', 'pair', 'terminal', 'mcp'],
    terminal: {
      programs: ['claude.exe', 'claude.cmd'],
      args: 'claudeArgs',
      resume: '--resume',
      resumeFirst: true,
    },
    hint: '查找正在工作的会话，或在终端加载协作工具。',
  },
  {
    id: 'pi',
    legacy: true,
    label: 'Pi',
    host: 'Other',
    capabilities: ['session', 'mcp'],
    hint: '实验性扩展。仅向选中的 Pi 会话注册项目工具。',
  },
  {
    id: 'hermes',
    legacy: true,
    label: 'Hermes',
    host: 'Other',
    capabilities: ['mcp'],
    format: 'hermes',
    hint: '合并到专用 profile 的 config.yaml，在原会话运行 /reload mcp。不要让多个会话共用这个 profile。',
    render: (server) => 'mcp_servers:\n  kude:\n' + stdio(server),
  },
  {
    ...validateDriverManifest(harness),
    host: 'Other',
    driver: harness.id,
    capabilities: ['discover', 'notify', 'mcp'],
    render: (server) =>
      "- id: mcp-kude\n  name: '@deepseek-ai/dsh-mcp-client'\n  config:\n    serverName: kude\n    transport: stdio\n" +
      stdio(server),
  },
  {
    id: 'config',
    label: 'JSON',
    client: '其他 MCP',
    host: 'Other',
    capabilities: ['mcp'],
    format: 'config',
    hint: '将 JSON 合并到本机 MCP 配置，每个身份只连接一个会话。',
    render: (kude) => JSON.stringify({ mcpServers: { kude } }, null, 2),
  },
]
export const plugins = freeze(builtins.map((plugin) => definePlugin({ builtin: true, ...plugin })))
// The renderer and the new-session picker must agree on what this device
// can actually launch. A manifest alone does not grant execution rights.
export function connectionOptions(
  plugin,
  { desktopPlugins = [], canLaunch = false, canInstallDrivers = false } = {},
) {
  const has = (flag) => plugin.capabilities.includes(flag)
  return {
    discover: has('discover'),
    notify: has('notify'),
    extension: has('session'),
    configure: has('mcp'),
    terminal: !!canLaunch && has('terminal'),
    desktop:
      !!plugin.openSession &&
      has('desktop') &&
      (plugin.builtin ? desktopPlugins.includes(plugin.id) : !!canInstallDrivers),
  }
}
export const pluginById = (id, available = plugins) => available.find((p) => p.id === id)
export const pluginForAgent = (a, available = plugins) => {
  if (!a) return
  if (a.pluginId !== undefined) return available.find((p) => p.id === a.pluginId && p.host === a.host)
  return available.find((p) => p.builtin && (a.host === 'Other' ? p.id === 'config' : p.host === a.host))
}

const simpleText = (s, n) =>
  typeof s === 'string' &&
  s.trim().length > 0 &&
  s.length <= n &&
  !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(s)
export function validateManifest(m) {
  if (
    !m ||
    typeof m !== 'object' ||
    Array.isArray(m) ||
    Object.getPrototypeOf(m) !== Object.prototype ||
    m.schemaVersion !== 1 ||
    Object.keys(m).some((k) => !['schemaVersion', 'id', 'label', 'format', 'hint'].includes(k))
  )
    throw Error('需要第 1 版配置插件。只能包含 schemaVersion、id、label、format 和 hint。')
  if (
    typeof m.id !== 'string' ||
    !/^[a-z][a-z0-9-]{1,39}$/.test(m.id) ||
    m.id in Object.prototype ||
    pluginById(m.id)
  )
    throw Error('标识需要 2 至 40 个小写字母、数字或连字符，以字母开头，不能与内置插件相同。')
  if (!simpleText(m.label, 48) || (m.hint !== undefined && !simpleText(m.hint, 200)))
    throw Error('请填写 48 字以内的插件名称，可附 200 字以内的使用说明。')
  if (!pluginById(m.format)?.format) throw Error('请选择受支持的配置格式。')
  return {
    schemaVersion: 1,
    id: m.id,
    label: m.label.trim(),
    format: m.format,
    ...(m.hint && { hint: m.hint.trim() }),
  }
}
export function driverDescriptor({ manifest, sha256 }) {
  const m = validateDriverManifest(manifest)
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw Error('无效的插件摘要')
  const format = pluginById(m.format)
  return freeze(
    definePlugin({
      ...m,
      host: 'Other',
      builtin: false,
      driver: m.id,
      sha256,
      render: format.render,
      hint: m.hint || format.hint,
      capabilities: ['discover', 'notify', 'mcp', ...(m.openSession ? ['desktop'] : [])],
    }),
  )
}
export function catalog(manifests = [], drivers = []) {
  if (!manifests.length && !drivers.length) return plugins
  if (drivers.length > 32) throw Error('每个项目最多安装 32 个驱动')
  if (manifests.length > 32) throw Error('每个项目最多添加 32 个本机插件')
  const all = [...plugins]
  for (const entry of drivers) {
    const descriptor = driverDescriptor(entry)
    if (
      all.some(
        (p) =>
          p.id === descriptor.id ||
          [p.label, p.client].some((s) => s?.toLowerCase() === descriptor.label.toLowerCase()),
      )
    )
      throw Error('插件标识或名称已存在')
    all.push(descriptor)
  }
  for (const item of manifests) {
    const manifest = validateManifest(item)
    if (
      all.some(
        (p) =>
          p.id === manifest.id ||
          [p.label, p.client].some((s) => s?.toLowerCase() === manifest.label.toLowerCase()),
      )
    )
      throw Error('插件标识或名称已存在')
    const base = pluginById(manifest.format)
    all.push(
      definePlugin({
        ...manifest,
        builtin: false,
        host: 'Other',
        capabilities: ['mcp'],
        hint: manifest.hint || base.hint,
        render: base.render,
      }),
    )
  }
  return freeze(all)
}
export function pluginEnabled(project, id, available) {
  const driver = project?.driverPlugins?.find((p) => p.manifest.id === id)
  if (driver)
    return (
      (!available || pluginById(id, available)?.sha256 === driver.sha256) &&
      !project.disabledPlugins?.includes(id)
    )
  if (available && pluginById(id, available)?.sha256) return false
  if (id === 'config') return true
  return (
    !!(pluginById(id) || project?.localPlugins?.some((p) => p.id === id)) &&
    !project?.disabledPlugins?.includes(id)
  )
}
export function enabledPlugin(project, agent) {
  const plugin = pluginForAgent(agent, catalog(project.localPlugins, project.driverPlugins))
  if (!plugin || !pluginEnabled(project, plugin.id)) throw Error('接入插件不可用，或与所选宿主不匹配')
  return plugin
}
export function pluginUpdate(project, action, data) {
  const localPlugins = project.localPlugins || []
  const disabledPlugins = project.disabledPlugins || []
  const all = catalog(localPlugins, project.driverPlugins)
  if (action === 'addPlugin') {
    const next = [...localPlugins, validateManifest(data.manifest)]
    catalog(next, project.driverPlugins)
    return { localPlugins: next }
  }
  const plugin = pluginById(data.pluginId, all)
  if (!plugin || plugin.id === 'config') throw Error('该插件不可修改')
  const remove = action === 'removePlugin'
  if (remove && plugin.builtin) throw Error('内置插件只能停用')
  if (!remove && typeof data.enabled !== 'boolean') throw Error('请指定插件开关')
  if (
    (remove || !data.enabled) &&
    project.agents.some((a) => !a.sample && pluginForAgent(a, all)?.id === plugin.id)
  )
    throw Error('此插件仍有关联的本机会话，请先在「项目 Agent」核对身份。')
  const rest = disabledPlugins.filter((id) => id !== plugin.id)
  return remove
    ? {
        ...(plugin.driver
          ? { driverPlugins: project.driverPlugins.filter((r) => r.manifest.id !== plugin.id) }
          : { localPlugins: localPlugins.filter((p) => p.id !== plugin.id) }),
        disabledPlugins: rest,
      }
    : { disabledPlugins: data.enabled ? rest : [...rest, plugin.id] }
}
