// SDK v1. Shared by the packaged hosts, local driver processes and the SDK CLI.
// No node:* dependencies here: the renderer can validate descriptors without
// evaluating any driver code.
export const apiVersion = 1
export function defineDriver(implementation) {
  if (
    !implementation ||
    typeof implementation.discover !== 'function' ||
    typeof implementation.deliver !== 'function' ||
    (implementation.openSession != null && typeof implementation.openSession !== 'function') ||
    (implementation.dispose != null && typeof implementation.dispose !== 'function')
  )
    throw Error('插件必须实现 discover 和 deliver')
  return Object.freeze({
    discover: implementation.discover.bind(implementation),
    deliver: implementation.deliver.bind(implementation),
    openSession: implementation.openSession?.bind(implementation),
    dispose: implementation.dispose?.bind(implementation),
  })
}
const simple = (s, n) =>
  typeof s === 'string' &&
  s.length <= n &&
  s.trim().length > 0 &&
  !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(s)
export function definePlugin(options) {
  const { id, label, host, capabilities: flags } = options
  if (
    !simple(id, 40) ||
    !/^[a-z][a-z0-9-]{1,39}$/.test(id) ||
    id in Object.prototype ||
    !simple(label, 48) ||
    !simple(host, 48) ||
    !Array.isArray(flags) ||
    flags.length === 0 ||
    new Set(flags).size !== flags.length ||
    flags.some(
      (flag) => !['discover', 'notify', 'mcp', 'session', 'terminal', 'desktop', 'pair'].includes(flag),
    )
  )
    throw Error('无效的插件标识、名称或能力')
  if (
    flags.includes('discover') !== flags.includes('notify') ||
    (flags.includes('discover') &&
      (!simple(options.sessionEnv, 63) ||
        !/^[A-Z][A-Z0-9_]{0,59}_ID$/.test(options.sessionEnv) ||
        !['powershell', 'bash', 'tools'].includes(options.shell)))
  )
    throw Error('原生插件需要会话环境变量、命令环境以及发现和提醒能力')
  return { ...options, schemaVersion: apiVersion }
}
export function validateDriverManifest(m) {
  if (
    !m ||
    typeof m !== 'object' ||
    Array.isArray(m) ||
    Object.getPrototypeOf(m) !== Object.prototype ||
    m.schemaVersion !== apiVersion ||
    Object.keys(m).some(
      (k) =>
        ![
          'schemaVersion',
          'id',
          'label',
          'hint',
          'version',
          'sessionEnv',
          'shell',
          'format',
          'openSession',
          'transport',
        ].includes(k),
    ) ||
    (m.transport !== undefined &&
      (m.transport !== 'registered' ||
        m.shell !== 'tools' ||
        m.openSession ||
        (m.sessionEnv !== undefined &&
          (typeof m.id !== 'string' ||
            m.sessionEnv !== m.id.toUpperCase().replaceAll('-', '_') + '_SESSION_ID')))) ||
    !simple(m.version, 32) ||
    !/^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/.test(m.version) ||
    (m.openSession !== undefined && typeof m.openSession !== 'boolean') ||
    (m.hint !== undefined && !simple(m.hint, 200)) ||
    (m.format !== undefined && !['config', 'hermes', 'deepseek'].includes(m.format))
  )
    throw Error('需要兼容 SDK v1 的 plugin.json，包含版本号、会话标识和命令环境')
  const sessionEnv =
    m.sessionEnv === undefined && m.shell === 'tools' && typeof m.id === 'string'
      ? m.id.toUpperCase().replaceAll('-', '_') + '_SESSION_ID'
      : m.sessionEnv
  const descriptor = definePlugin({
    ...m,
    sessionEnv,
    host: 'Other',
    capabilities: ['discover', 'notify', 'mcp'],
  })
  return {
    schemaVersion: apiVersion,
    id: m.id,
    label: descriptor.label.trim(),
    version: m.version,
    sessionEnv,
    shell: m.shell,
    ...(m.transport && { transport: m.transport }),
    ...(m.openSession && { openSession: true }),
    format: m.format || 'config',
    ...(m.hint && { hint: m.hint.trim() }),
  }
}
export async function activateDriver(source, manifest) {
  const module = await import('data:text/javascript;base64,' + source)
  return activateModule(module, manifest)
}
export async function activateModule(module, manifest) {
  if (typeof module.default !== 'function') throw Error('driver.mjs 需要默认导出 activate 函数')
  const driver = defineDriver(
    await module.default(Object.freeze({ apiVersion, defineDriver, plugin: Object.freeze({ ...manifest }) })),
  )
  if (manifest.openSession && !driver.openSession) throw Error('驱动声明了新建会话，但未实现 openSession')
  return driver
}
