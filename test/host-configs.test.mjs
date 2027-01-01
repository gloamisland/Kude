import test from 'node:test'
import assert from 'node:assert/strict'
import { parse } from 'yaml'
import { bindingChoices, hostConfigs, hostLabel, localMcpConfig, pluginFor } from '../ui/hostConfigs.mjs'
import { catalog } from '../gateway/plugins.mjs'

const server = {
  command: "C:\\工作 目录\\O'Neil #1\\node.exe",
  args: ['D:/a: b/"quoted"[1]/bridge.mjs', '/home/\n---\n&test\u2028行\u0085/grant.json'],
}
const binding = (kude) => JSON.stringify({ mcpServers: { kude } })
const config = binding({ ...server, env: { PRIVATE: 'local-only' }, headers: { key: 'not-for-export' } })

test('本机按安装目录显示客户端，远端不借用本机同名插件或推断协议', () => {
  const a = { local: true, host: 'Other', pluginId: 'test-editor' }
  const installed = catalog([{ schemaVersion: 1, id: a.pluginId, format: 'config', label: '编辑器' }])
  assert.equal(hostLabel(a, installed), '编辑器')
  assert.equal(hostLabel({ ...a, local: false }, installed), '')
  assert.equal(hostLabel({ ...a, local: false, pluginId: undefined }), '')
  assert.equal(hostLabel(a), '插件未安装')
  assert.equal(hostLabel({ ...a, pluginId: 'pi' }), 'Pi')
  assert.equal(hostLabel({ ...a, pluginId: 'config' }), '其他 Agent')
  assert.equal(hostLabel({ local: true, host: 'Other' }), '其他 Agent')
  assert.equal(hostLabel({ host: 'Codex' }), 'Codex')
  assert.equal(hostLabel({ host: 'Codex', local: false }), '')
})

test('Hermes 生成专用的 MCP 配置，路径作为字符串逐项保留', () => {
  assert.deepEqual(parse(localMcpConfig('hermes', config)), { mcp_servers: { kude: server } })
})

test('DeepSeek Harness 生成一个 stdio 插件条目，保留参数边界', () => {
  assert.deepEqual(parse(localMcpConfig('deepseek', config)), [
    {
      id: 'mcp-kude',
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'kude', transport: 'stdio', ...server },
    },
  ])
})

test('只保留 stdio 连接的程序和参数，不复制额外字段', () => {
  assert.deepEqual(JSON.parse(localMcpConfig('config', config)), JSON.parse(binding(server)))
  assert.equal(new Set(hostConfigs.map((entry) => entry.id)).size, hostConfigs.length)
  assert.equal(localMcpConfig('unknown', config), null)
})

test('拒绝格式异常的连接配置和 Hermes 会展开的路径', () => {
  for (const { id } of hostConfigs)
    for (const invalid of [
      '{',
      '{}',
      binding(null),
      binding({ args: [] }),
      binding({ ...server, args: [null] }),
      binding({ ...server, args: ['foo\0bar'] }),
    ])
      assert.equal(localMcpConfig(id, invalid), null)
  const env = '$' + '{HOME}/node'
  assert.equal(localMcpConfig('hermes', binding({ ...server, command: env })), null)
  assert.equal(localMcpConfig('hermes', binding({ ...server, args: [env] })), null)
})

test('本地导入的插件沿用指定格式的安全检查，停用后不会切换成其他入口', () => {
  const id = 'test-editor'
  const enabled = catalog([{ schemaVersion: 1, id, format: 'hermes', label: '本地编辑器' }])
  const a = { host: 'Other', pluginId: id }
  assert.deepEqual(
    bindingChoices(a, enabled).map((p) => p.id),
    [id],
  )
  assert.equal(localMcpConfig(id, config, enabled), localMcpConfig('hermes', config))
  const env = '$' + '{HOME}/node'
  assert.equal(localMcpConfig(id, binding({ ...server, command: env }), enabled), null)
  assert.equal(localMcpConfig(id, config), null)
  assert.deepEqual(bindingChoices(a), [])
  assert.deepEqual(bindingChoices({ ...a, host: 'Codex' }, enabled), [])
})

test('旧身份能重新接入，锁定的线程及具名插件不会展示其他宿主', () => {
  const ids = (a) => bindingChoices(a).map((p) => p.id)
  assert.equal(pluginFor({ host: 'Other' }).id, 'config')
  assert.ok(ids({ host: 'Other' }).includes('pi'))
  assert.ok(!ids({ host: 'Other', pluginId: 'config' }).includes('pi'))
  assert.deepEqual(ids({ host: 'Other', pluginId: 'pi' }), ['pi'])
  assert.deepEqual(ids({ host: 'Codex' }), ['codex', 'config'])
  assert.deepEqual(ids({ host: 'Codex', boundThreadHint: 'locked' }), ['codex'])
})
