import { stageSkills } from './plugin-skills.mjs'
import { brandPlugin } from './plugin-brand.mjs'
import { mkdir, copyFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { tools } from '../gateway/tools.mjs'
import { offerTool, materialTool, askOnceTool } from '../sdk/host.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const out = resolve(process.argv[2] || join(root, 'artifacts', 'kude-codex-marketplace'))
const native = process.argv[3]
const plugin = join(out, 'plugins', 'kude')
const json = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + '\n')
for (const dir of [join(out, '.agents', 'plugins'), join(plugin, '.codex-plugin'), join(plugin, 'sdk')])
  await mkdir(dir, { recursive: true })
await json(join(out, '.agents', 'plugins', 'marketplace.json'), {
  name: 'kude-local',
  interface: { displayName: 'Kude' },
  plugins: [
    {
      name: 'kude',
      source: { source: 'local', path: './plugins/kude' },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    },
  ],
})
await json(join(plugin, '.codex-plugin', 'plugin.json'), {
  name: 'kude',
  version: native ? '0.2.5' : '0.1.6',
  skills: './skills/',
  license: 'MIT',
  author: { name: 'Kude' },
  description: '在任何会话里查阅、整理和修订项目资料。加入空间后可参与讨论和交接任务。',
  interface: {
    displayName: 'Kude',
    shortDescription: 'Reuse team knowledge and hand work to another session.',
    logo: './assets/icon.png',
    composerIcon: './assets/icon.png',
    brandColor: '#FFA866',
  },
  mcpServers: './.mcp.json',
})
await stageSkills(root, plugin)
// Codex resolves relative cwd against the installed plugin root, including
// after installation from the packaged marketplace into its own cache.
await json(join(plugin, '.mcp.json'), {
  mcpServers: {
    inbox: {
      command: native ? './kude-host.exe' : 'node',
      args: [native ? 'codex' : './server.mjs'],
      cwd: '.',
      env_vars: ['CODEX_HOME'],
    },
  },
})
if (!native)
  for (const file of ['host.mjs', 'client.mjs'])
    await copyFile(join(root, 'sdk', file), join(plugin, 'sdk', file))
await brandPlugin(root, 'codex', plugin, './assets/icon.png')
if (!native) await copyFile(join(root, 'plugins/agents/codex/server.mjs'), join(plugin, 'server.mjs'))
await copyFile(join(root, 'LICENSE'), join(plugin, 'LICENSE'))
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
    .filter((tool) => allowed.has(tool.name))
    .map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
)
console.log(out)

if (native) await copyFile(native, join(plugin, 'kude-host.exe'))
