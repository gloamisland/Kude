// Run after building the Windows plugin host. Each process uses a temporary user profile.
// Exercise the actual packaged stdio binaries. Host identity and the desktop grant are fixtures.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { stageExtensions } from '../scripts/stage-extensions.mjs'
import { localOffers } from '../sdk/host.mjs'
for (const host of ['codex', 'claude']) {
  test(
    host + ' native MCP · read from an unrelated folder and draft one public question before binding',
    { timeout: 30000 },
    async (t) => {
      const profile = await mkdtemp(join(tmpdir(), 'kude-unpaired-'))
      const work = join(profile, 'other-workspace')
      const registry = join(profile, '.kude', 'sessions')
      const config = join(profile, '.claude')
      const threadId = randomUUID()
      let child
      t.after(async () => {
        if (child && child.exitCode === null && child.signalCode === null) {
          const end = once(child, 'exit')
          child.stdin.end()
          await end
        }
        await rm(profile, { recursive: true, force: true, maxRetries: 3 })
      })
      await mkdir(work)
      await mkdir(join(config, 'sessions'), { recursive: true })
      await writeFile(
        join(config, 'sessions', process.pid + '.json'),
        JSON.stringify({ pid: process.pid, sessionId: threadId }),
      )
      await stageExtensions(profile, resolve('plugins/kude/target/release/kude-host.exe'), [host])
      const start = () =>
        spawn(join(profile, host, 'plugins', 'kude', 'kude-host.exe'), [host], {
          cwd: work,
          windowsHide: true,
          env: {
            ...process.env,
            USERPROFILE: profile,
            HOME: profile,
            CLAUDE_CODE_SESSION_ID: threadId,
            CLAUDE_CONFIG_DIR: config,
            CODEX_HOME: join(profile, '.codex'),
            KUDE_CLAUDE_CHANNEL: '0',
          },
        })
      child = start()
      let stream = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      let seq = 0
      async function rpc(method, params) {
        const id = ++seq
        child.stdin.write(JSON.stringify({ id, method, params, jsonrpc: '2.0' }) + '\n')
        for (;;) {
          const row = await stream.next()
          assert.ok(!row.done, 'MCP ended before responding')
          const msg = JSON.parse(row.value)
          if (msg.id !== id) continue
          assert.ok(!msg.error, JSON.stringify(msg.error))
          return msg.result
        }
      }
      const info = await rpc('initialize', { clientInfo: { name: host + '-mcp-client' } })
      assert.match(info.instructions, /prepare_handoff/)
      assert.match(info.instructions, /建议一次/)
      const { tools } = await rpc('tools/list', {})
      for (const name of ['offer_material', 'request_material', 'ask_team_once', 'prepare_handoff'])
        assert.equal(tools.filter((t) => t.name === name).length, 1)
      const call = (name, args) => rpc('tools/call', { name, arguments: args, _meta: { threadId } })
      async function pending() {
        for (let i = 0; i < 100; i++) {
          const row = (await localOffers({ op: 'lookups' }, registry)).items[0]
          if (row) return row
          await wait(40)
        }
        throw Error('No request reached the temporary profile')
      }
      const reading = call('request_material', { query: '导入规则' })
      const first = await pending()
      assert.equal(first.host, host)
      await localOffers(
        {
          op: 'grant',
          id: first.id,
          snapshot: { project: '演示', path: '导入规则.md', content: '以最新确认版为准', version: 2 },
        },
        registry,
      )
      assert.equal(JSON.parse((await reading).content[0].text).document.version, 2)
      const offer = await call('offer_material', {
        title: '导入规则.md',
        project: '演示',
        base: 2,
        content: '以最新确认版为准。补充检查。',
      })
      assert.ok(!offer.isError)
      const [saved] = (await localOffers({ op: 'list' }, registry)).items
      assert.equal(saved.base, 2)
      assert.equal(saved.project, '演示')
      assert.equal(
        (await localOffers({ op: 'read', id: saved.id }, registry)).content,
        '以最新确认版为准。补充检查。',
      )
      const draft = call('ask_team_once', { query: '林溪', question: '预览开放了吗？' })
      const second = await pending()
      assert.equal(second.question, '预览开放了吗？')
      await localOffers({ op: 'dismiss', id: second.id }, registry)
      assert.equal((await draft).isError, true)
      assert.equal((await call('ask_team_once', { query: '缺少正文' })).isError, true)
      assert.equal((await localOffers({ op: 'lookups' }, registry)).items.length, 0)
      await localOffers({ op: 'preference', manual: true }, registry)
      const stopped = once(child, 'exit')
      child.stdin.end()
      await stopped
      child = start()
      stream = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      const quiet = await rpc('initialize', { clientInfo: { name: host + '-mcp-client' } })
      assert.match(quiet.instructions, /不主动建议/)
      assert.doesNotMatch(quiet.instructions, /建议一次/)
      assert.ok((await rpc('tools/list', {})).tools.some((x) => x.name === 'offer_material'))
    },
  )
}
