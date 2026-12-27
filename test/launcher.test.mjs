import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join, win32 } from 'node:path'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createLauncher, findHost, hostParams, invokeHost } from '../desktop/launcher.mjs'

const input = {
  agent: { host: 'Codex', name: '本机项目' },
  projectName: '开发协作',
  resume: true,
  canStart: () => true,
  binding: {
    codexArgs: ['-c', "mcp_servers.kude.command='node'"],
    claudeArgs: ['--mcp-config', 'C:/我的文件/mcp.json'],
  },
}
test('manual launcher accepts only a supported CLI in an absolute local PATH entry', () => {
  const paths = ['.', 'C:relative', 'D:\\Programs\\工作 文件', 'D:\\Elsewhere']
  const program = win32.join(paths[2], 'codex.exe')
  assert.equal(
    findHost('Codex', paths.join(';'), () => true),
    program,
  )
  assert.equal(
    findHost('unknown', paths.join(';'), () => true),
    undefined,
  )
  assert.equal(
    findHost('Claude Code', paths.join(';'), (s) => s.endsWith('.cmd')),
    win32.join(paths[2], 'claude.cmd'),
  )
  assert.deepEqual(hostParams('Claude Code', input.binding, true), ['--resume', ...input.binding.claudeArgs])
  assert.throws(() => hostParams('Other', input.binding, true))
})

test('workspace selection, human confirmation and another eligibility check precede each launch', async () => {
  const started = []
  const make = (args = {}) =>
    createLauncher({
      find: () => '/trusted/codex.exe',
      choose: async () => 'D:/开发/订单',
      confirm: async () => true,
      start: async (opts) => started.push(opts),
      ...args,
    })
  assert.equal((await make({ choose: async () => undefined })(input)).started, false)
  assert.equal((await make({ confirm: async () => false })(input)).started, false)
  await assert.rejects(make()({ ...input, canStart: () => false }), /改变/)
  await assert.rejects(make({ find: () => undefined })(input), /PATH/)
  assert.deepEqual(started, [])
  const result = await make()(input)
  assert.equal(result.started, true)
  assert.deepEqual(started, [
    {
      program: '/trusted/codex.exe',
      directory: 'D:/开发/订单',
      args: [...input.binding.codexArgs, 'resume'],
    },
  ])
})

test('terminal launch rejects a changed, missing or incompatible plugin before starting any process', async () => {
  const agent = { ...input.agent, pluginId: 'codex' }
  let choices = 0
  const launch = createLauncher({
    find: () => '/trusted/codex.exe',
    choose: async () => {
      choices++
      return 'D:/work'
    },
    confirm: async () => {
      agent.pluginId = 'claude'
      return true
    },
    start: () => assert.fail('无有效终端插件不得启动'),
  })
  for (const pluginId of ['hermes', 'claude', 'absent']) {
    await assert.rejects(launch({ ...input, agent: { ...agent, pluginId } }), /不支持在终端/)
  }
  assert.equal(choices, 0)
  await assert.rejects(launch({ ...input, agent }), /接入条件已改变/)
  assert.equal(choices, 1)
})

test(
  'Windows terminal argument transport preserves TOML and paths with spaces without opening a real agent',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'kude launch-'))
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 2 }))
    const echo = join(dir, 'print cli arguments.cjs')
    await writeFile(echo, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
    const args = [
      '-c',
      "mcp_servers.kude.command='D:/Program Files/Kude/node.exe'",
      '-c',
      "mcp_servers.kude.args=['D:/中文 目录/kude.mjs','C:/local/grant.json']",
      'resume',
    ]
    const stdout = execFileSync(
      win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NonInteractive', '-NoProfile', '-Command', invokeHost],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10000,
        env: {
          ...process.env,
          TANDEM_INTERACTIVE: JSON.stringify({
            program: process.execPath,
            directory: dir,
            args: [echo, ...args],
          }),
        },
      },
    )
    assert.deepEqual(JSON.parse(stdout), args)
  },
)
