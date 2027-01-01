import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { join, dirname, delimiter } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { openGateway } from '../gateway/index.mjs'
import { isolatedProfile } from './host-fixture.mjs'

function claudeCommand() {
  if (process.platform !== 'win32') return 'claude'
  // On Windows npm installs a .cmd shim around the native executable.
  for (const dir of process.env.PATH.split(delimiter)) {
    for (const path of [
      join(dir, 'claude.exe'),
      join(dir, 'node_modules/@anthropic-ai/claude-code/bin/claude.exe'),
    ]) {
      if (existsSync(path)) return path
    }
  }
  throw Error('Claude Code executable not found')
}

for (const native of process.env.KUDE_TEST_NATIVE_HOST ? [false, true] : [false])
  test(
    native
      ? 'Claude Code loads the native Kude extension'
      : 'Claude Code CLI → --mcp-config → 本地 MCP 身份与工具发现（不发起模型请求）',
    {
      skip: process.env.TANDEM_CLAUDE_TEST !== '1' && 'Set TANDEM_CLAUDE_TEST=1 with Claude Code installed',
      timeout: 35000,
    },
    async (t) => {
      const { root, cwd, env, cleanup } = isolatedProfile(t)
      const gateway = await openGateway({ dir: join(root, 'gateway'), demo: false })
      const { id: projectId } = await gateway.action('createProject', {
        name: 'Isolated QA',
        owner: 'Tester',
      })
      const { spaces } = await gateway.action('state', { projectId })
      const { id } = await gateway.action('addAgent', {
        projectId,
        name: 'Test Claude session',
        host: 'Claude Code',
        spaceIds: [spaces[0].id],
      })
      const binding = await gateway.action('binding', { projectId, id })
      const config = join(dirname(JSON.parse(binding.config).mcpServers.kude.args[1]), 'mcp.json')
      assert.ok(existsSync(config))
      let modelCalls = 0
      const disabled = createServer((req, res) => {
        if (req.url.includes('/messages')) modelCalls++
        res.writeHead(403).end()
      })
      await new Promise((resolve) => disabled.listen(0, '127.0.0.1', resolve))
      Object.assign(env, {
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        CLAUDE_CODE_SIMPLE: '1',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + disabled.address().port,
        ANTHROPIC_API_KEY: 'sample-no-model-access',
      })
      if (native) {
        const source = join(root, 'plugin source')
        delete env.CLAUDE_CODE_SIMPLE
        if (process.env.KUDE_TEST_EXTENSION_DIR)
          await (
            await import('node:fs/promises')
          ).cp(join(process.env.KUDE_TEST_EXTENSION_DIR, 'claude'), source, { recursive: true })
        else
          execFileSync(
            process.execPath,
            ['scripts/package-claude.mjs', source, process.env.KUDE_TEST_NATIVE_HOST],
            { windowsHide: true },
          )
        for (const command of [
          ['marketplace', 'add', source],
          ['install', 'kude@kude-local'],
        ]) {
          execFileSync(claudeCommand(), ['plugin', ...command, '--scope', 'user'], {
            env,
            cwd,
            windowsHide: true,
            timeout: 10000,
          })
        }
      }
      // Only SDK control requests. No user prompt is ever sent.
      const child = spawn(
        claudeCommand(),
        [
          ...(native ? [] : ['--bare', '--mcp-config', config, '--strict-mcp-config']),
          '--no-session-persistence',
          '--print',
          '--verbose',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
        ],
        { env, cwd, windowsHide: true, timeout: 27000 },
      )
      let output = '',
        closed = false
      child.stderr.on('data', (b) => {
        output += b.toString().slice(0, 400)
      })
      child.stdin.on('error', () => {})
      const done = new Promise((resolve) => {
        child.on('error', (e) => {
          output += e.message
        })
        child.once('close', () => {
          closed = true
          resolve()
        })
      })
      t.after(async () => {
        if (!closed) child.stdin.end()
        if (!closed) await Promise.race([done, delay(1800, null, { ref: false })])
        if (!closed) child.kill()
        await done
        disabled.closeAllConnections()
        disabled.close()
        await gateway.close()
        cleanup()
        assert.equal(modelCalls, 0)
      })
      const send = (subtype) =>
        child.stdin.write(
          JSON.stringify({
            type: 'control_request',
            request_id: subtype,
            request: { subtype },
          }) + '\n',
        )
      send('initialize')
      let lastStatus
      for await (const line of createInterface({ input: child.stdout })) {
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg.type !== 'control_response') continue
        const result = msg.response
        assert.equal(result.subtype, 'success', String(result.error))
        if (result.request_id === 'mcp_status') {
          const kude = result.response.mcpServers.find(
            (s) => s.name === (native ? 'plugin:kude:inbox' : 'kude'),
          )
          lastStatus = kude?.status
          if (lastStatus === 'connected') {
            if (native) {
              for (const name of [
                'receive',
                'request_material',
                'offer_material',
                'search_files',
                'check_updates',
                'propose_change',
                'change_status',
              ])
                assert.ok(
                  kude.tools.some((t) => t.name === name),
                  name,
                )
              return
            }
            const state = await gateway.action('state', { projectId })
            assert.equal(state.agents.find((a) => a.id === id).online, true)
            const names = kude.tools.map((tool) => tool.name)
            assert.ok(names.includes('check_inbox') && names.includes('reply'))
            return
          }
          if (lastStatus === 'failed') throw Error('Claude Code MCP initialization failed: ' + kude.error)
          await delay(200)
        }
        send('mcp_status')
      }
      assert.fail('MCP status: ' + lastStatus + '. ' + output.slice(-600))
    },
  )
