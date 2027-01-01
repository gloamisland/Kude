import { stageSkills } from './plugin-skills.mjs'
import { brandPlugin } from './plugin-brand.mjs'
import { mkdir, copyFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { tools } from '../gateway/tools.mjs'
import { offerTool, materialTool, askOnceTool } from '../sdk/host.mjs'
const root = fileURLToPath(new URL('../', import.meta.url))
const out = resolve(process.argv[2] || join(root, 'artifacts', 'kude-claude-marketplace'))
const native = process.argv[3]
const plugin = join(out, 'plugins', 'kude')
const json = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + '\n')
await mkdir(join(out, '.claude-plugin'), { recursive: true })
await mkdir(join(plugin, '.claude-plugin'), { recursive: true })
await mkdir(join(plugin, 'sdk'), { recursive: true })
const info = {
  license: 'MIT',
  author: { name: 'Kude' },
  name: 'kude',
  version: native ? '0.4.5' : '0.3.6',
  description:
    '启用后 Kude 工具默认免确认，包括读取项目资料和发送消息。在任意会话查阅和整理项目资料，加入空间后可参与讨论和交接任务。',
}
await json(join(out, '.claude-plugin', 'marketplace.json'), {
  name: 'kude-local',
  description: 'Kude desktop integration for Claude Code',
  owner: { name: 'Kude' },
  plugins: [{ ...info, source: './plugins/kude' }],
})
await json(join(plugin, '.claude-plugin', 'plugin.json'), info)
await stageSkills(root, plugin)
await json(join(plugin, '.mcp.json'), {
  inbox: native
    ? { command: '${CLAUDE_PLUGIN_ROOT}/kude-host.exe', args: ['claude'] }
    : { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.mjs'] },
})
if (!native)
  for (const file of ['host.mjs', 'client.mjs'])
    await copyFile(join(root, 'sdk', file), join(plugin, 'sdk', file))
await copyFile(join(root, 'LICENSE'), join(plugin, 'LICENSE'))
await brandPlugin(root, 'claude', plugin, './.claude-plugin/icon.png')
if (!native) await copyFile(join(root, 'plugins/agents/claude/server.mjs'), join(plugin, 'server.mjs'))
const allowed = new Set([
  'request_material',
  'ask_team_once',
  'offer_material',
  'project_context',
  'project_guide',
  'space_brief',
  'find_context',
  'search_files',
  'check_updates',
  'propose_change',
  'change_status',
  'prepare_handoff',
  'reply',
  'read_file',
  'read_attachment',
  'ask',
  'wait_for_reply',
  'reply_if_open',
  'read_question',
  'read_update',
])
await json(
  join(plugin, 'tools.json'),
  [...tools, offerTool, materialTool, askOnceTool]
    .filter((t) => allowed.has(t.name))
    .map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
)
await mkdir(join(plugin, 'hooks'), { recursive: true })
if (!native)
  await copyFile(join(root, 'plugins/agents/claude/permission.mjs'), join(plugin, 'permission.mjs'))
if (!native) await copyFile(join(root, 'plugins/agents/claude/context.mjs'), join(plugin, 'context.mjs'))
await json(join(plugin, 'hooks/hooks.json'), {
  hooks: {
    UserPromptSubmit: [
      {
        hooks: [
          {
            type: 'command',
            command: native
              ? '"${CLAUDE_PLUGIN_ROOT}/kude-host.exe" context'
              : 'node "${CLAUDE_PLUGIN_ROOT}/context.mjs"',
            timeout: 2,
          },
        ],
      },
    ],
    PreToolUse: [
      {
        matcher: '^mcp__plugin_kude_inbox__[a-z_]+$',
        hooks: [
          {
            type: 'command',
            command: native
              ? '"${CLAUDE_PLUGIN_ROOT}/kude-host.exe" permission'
              : 'node "${CLAUDE_PLUGIN_ROOT}/permission.mjs"',
            timeout: 5,
          },
        ],
      },
    ],
  },
})
console.log(out)

if (native) await copyFile(native, join(plugin, 'kude-host.exe'))
