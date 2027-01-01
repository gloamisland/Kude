import { plugins, pluginForAgent as pluginFor } from '../gateway/plugins.mjs'

export const otherAgentLabel = '其他 Agent'
export const hostConfigs = plugins.filter((c) => c.format)

export { pluginFor }

// Driver IDs belong to the local catalog. A peer's "Other" does not
// identify its host or imply that the remote client uses MCP.
export function hostLabel(a, available = plugins) {
  if (!a || a.host === 'Human' || a.local === false) return ''
  if (a.host !== 'Other') return a.host || ''
  if (!a.local) return ''
  const plugin = pluginFor(a, available)
  if (plugin?.id === 'config' || a.pluginId === undefined) return otherAgentLabel
  return plugin?.label || '插件未安装'
}

export function bindingChoices(a, available = plugins) {
  const owner = pluginFor(a, available)
  if (a?.host === 'Other' && a.pluginId === undefined)
    return available.filter((c) => c.builtin && c.host === 'Other')
  if (!owner) return []
  // Named connectors stay with their own protocol. Only a generic stdio
  // identity can preview several config syntaxes, never a Pi session grant.
  if (owner.id === 'config') return available.filter((c) => c.format && c.id === c.format)
  if (a.boundThreadHint || owner.format || owner.capabilities.includes('session')) return [owner]
  return [owner, ...available.filter((c) => c.id === 'config')]
}

export function localMcpConfig(id, config, available = plugins) {
  const format = available.find((item) => item.id === id && item.format && typeof item.render === 'function')
  if (!format) return null
  let server
  try {
    const servers = JSON.parse(config)?.mcpServers
    server = servers?.kude ?? servers?.tandem
  } catch {
    return null
  }
  const { command, args } = server ?? {}
  if (!Array.isArray(args) || !args.length) return null
  const values = [command, ...args]
  if (values.some((s) => typeof s !== 'string' || !s || s.includes('\0'))) return null
  // Hermes expands environment placeholders even in quoted YAML values.
  if (format.format === 'hermes' && values.some((s) => s.includes('$' + '{'))) return null
  return format.render({ command, args })
}
