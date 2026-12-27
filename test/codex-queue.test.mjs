// Opt-in end-to-end check. A real Codex app-server launches the generated
// Kude stdio binding. All prompts, responses and queue storage stay local.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { zstdDecompressSync } from 'node:zlib'
import { openGateway } from '../gateway/index.mjs'
import { Notices } from '../gateway/notices.mjs'
import { attach } from '../scripts/mcp-client.mjs'
import { hint } from '../gateway/notice-bridge.mjs'
import { isolatedProfile } from './host-fixture.mjs'

function respond(res, seq, item) {
  const id = 'resp_' + seq
  const events = [
    { type: 'response.created', response: { id, object: 'response', status: 'in_progress', output: [] } },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id,
        object: 'response',
        status: 'completed',
        output: [item],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      },
    },
  ]
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''))
}

for (const scenario of ['busy', 'idle', 'window', 'answer', 'denied'])
  test(
    (scenario === 'denied'
      ? 'Codex 宿主拒绝答复工具'
      : scenario === 'answer'
        ? 'Codex 单次答复'
        : scenario === 'window'
          ? 'Codex 连续两批'
          : scenario === 'idle'
            ? 'Codex 空闲时'
            : 'Codex 运行中') + '经真实 MCP 绑定线程，授权固定提醒后在下一轮查收，正文只来自 check_inbox',
    {
      skip: process.env.TANDEM_CODEX_TEST !== '1' && 'Set TANDEM_CODEX_TEST=1 with Codex CLI installed',
      timeout: 55000,
    },
    async (t) => {
      const denied = scenario === 'denied'
      const answering = scenario === 'answer' || denied
      const cleanupSenders = []
      const idle = scenario === 'idle'
      const recurring = scenario === 'window'
      let offset = 0
      const seen = new Set()
      if (recurring) t.mock.method(Notices.prototype, 'now', () => Date.now() + offset)
      const { root, env, cwd, cleanup } = isolatedProfile(t)
      const gateway = await openGateway({ dir: join(root, 'gateway'), demo: false })
      let app,
        threadId,
        question,
        provider,
        failure,
        stderr = '',
        requests = 0,
        completed = 0
      const turns = []
      t.after(async () => {
        if (app?.pid && app.exitCode == null && !app.signalCode) {
          const closed = once(app, 'exit')
          app.stdin.end()
          const timeout = setTimeout(() => app.kill(), 2000)
          try {
            await closed
          } finally {
            clearTimeout(timeout)
          }
        }
        provider?.closeAllConnections()
        provider?.close()
        for (const close of cleanupSenders) await close()
        await gateway.close()
        cleanup()
      })
      const { id: projectId } = await gateway.action('createProject', {
        name: 'Queue fixture',
        owner: 'Local',
      })
      const act = (op, data = {}) => gateway.action(op, { projectId, ...data })
      const { project, spaces } = await act('state')
      const spaceId = spaces[0].id
      const { id: other } = await act('createSpace', { name: 'Other space' })
      const { id } = await act('addAgent', {
        name: 'Test receiver',
        host: 'Codex',
        spaceIds: [spaceId, other],
      })
      const binding = await act('binding', { id })
      const senderId = answering
        ? (await act('addAgent', { name: 'Front end', host: 'Other', spaceIds: [spaceId, other] })).id
        : project.humanId
      const sender = answering ? await attach(gateway, projectId, senderId, cleanupSenders) : null
      const ask = (body, room = spaceId) =>
        sender
          ? sender.call('ask', { spaceId: room, to: id, body })
          : act('send', { kind: 'ask', to: id, spaceId: room, body })
      const answerBody = 'The refund amount is in cents.'
      const receiver = async () => (await act('state')).agents.find((a) => a.id === id)
      const message = 'PRIVATE_QUESTION_' + randomUUID()
      const earlier = 'PREEXISTING_' + randomUUID()
      const unrelated = 'OTHER_SPACE_' + randomUUID()
      const later = 'LATER_MESSAGE_' + randomUUID()
      const awaitCondition = async (check, label, timeout = 12000) => {
        const deadline = Date.now() + timeout
        while (true) {
          if (failure) throw failure
          if (await check()) return
          if (Date.now() > deadline || app.exitCode != null || app.signalCode)
            assert.fail(
              label + ' (model requests ' + requests + ', completed turns ' + completed + '): ' + stderr,
            )
          await delay(40)
        }
      }

      const armAndSend = async (live) => {
        await ask(earlier)
        const window = recurring ? { minutes: 30, limit: 2, gapMinutes: 1 } : undefined
        await act('armNotice', {
          id,
          spaceId,
          senderId,
          session: live.session,
          window,
          answerOnce: answering,
        })
        assert.equal((await receiver()).live.armed, true)
        await ask(unrelated, other)
        question = await ask(message)
        await awaitCondition(
          async () => {
            const updated = (await receiver()).live
            return updated?.used === 1 && updated.state !== 'sending'
          },
          'notice dispatch did not finish',
          18000,
        )
        assert.equal((await receiver()).live.state, answering ? 'answering' : recurring ? 'armed' : 'sent')
        // A later message from the very same sender must not be added to
        // the batch that was frozen before the queue command ran.
        await ask(later)
      }
      provider = createServer(async (req, res) => {
        if (req.method !== 'POST' || !req.url.endsWith('/responses')) return res.writeHead(404).end()
        try {
          const chunks = []
          for await (const c of req) chunks.push(c)
          const bytes = Buffer.concat(chunks)
          const body = JSON.parse(
            (req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(bytes) : bytes).toString(),
          )
          const seq = ++requests
          const suffix = recurring && seq >= 5 ? '_next' : ''
          for (const hidden of seq < 6 ? [earlier, unrelated, later] : [earlier, unrelated])
            assert.ok(!JSON.stringify(body).includes(hidden), 'unrelated message leaked to the model')
          if (seq < 4)
            assert.ok(
              !JSON.stringify(body).includes(message),
              'private mail was copied into the model prompt',
            )
          const request = (name, args) => {
            const namespace = body.tools.find((x) => x.type === 'namespace' && x.name.includes('kude'))
            const direct = body.tools.find((x) => x.name?.endsWith('__' + name))
            assert.ok(namespace || direct, 'missing Kude binding')
            return respond(res, seq, {
              type: 'function_call',
              id: 'fc_' + name + suffix,
              call_id: 'call_' + name + suffix,
              name: namespace ? name : direct.name,
              namespace: namespace?.name,
              arguments: JSON.stringify(args),
              status: 'completed',
            })
          }
          // space_brief is the first authorized tools/call carrying the host
          // thread ID. Model arguments never supply a thread ID.
          if (seq === 1) return request('space_brief', { spaceId })
          const output = (name) =>
            body.input.find((x) => x.type === 'function_call_output' && x.call_id === 'call_' + name + suffix)
          if (seq === 2) {
            const result = output('space_brief')
            assert.ok(
              JSON.stringify(result || {}).includes(spaceId),
              'space_brief did not reach the real gateway',
            )
            await awaitCondition(async () => !!(await receiver()).live, 'missing host thread metadata')
            const { live } = await receiver()
            assert.equal(live.mode, 'codex')
            assert.equal(live.threadHint, threadId.slice(-8))
            assert.ok(!JSON.stringify(await act('state')).includes(threadId))
            if (!idle) await armAndSend(live)
          } else if (seq === 3 || (recurring && seq === 5)) {
            assert.equal(completed, (seq - 1) / 2)
            const next = body.input.filter((x) => x.role === 'user').at(-1)
            const prompt = next?.content?.map((item) => item.text).join('') || ''
            assert.match(prompt, /Kude/)
            assert.match(prompt, /check_inbox/)
            assert.match(prompt, /triggeredOnly/)
            const args = JSON.parse(prompt.match(/\{[^}]+\}/)?.[0])
            if (recurring || answering) {
              assert.match(args.noticeId, /^[a-f0-9-]{36}$/)
              assert.ok(!seen.has(args.noticeId))
              seen.add(args.noticeId)
              assert.deepEqual(args, { triggeredOnly: true, noticeId: args.noticeId })
              if (answering) assert.match(prompt, /answer_once/)
              else assert.equal(prompt, hint.replace('{"triggeredOnly":true}', JSON.stringify(args)))
            } else assert.equal(prompt, hint)
            assert.equal((await receiver()).live.fetchedAt, null)
            for (const privateValue of [spaceId, project.humanId, projectId, id, question.id, message])
              assert.ok(!prompt.includes(privateValue))
            return request('check_inbox', args)
          } else if (answering && seq === 5) {
            const result = output('answer_once')
            if (denied) {
              assert.match(JSON.stringify(result || {}), /requires approval|not approved|approval policy/i)
              assert.equal((await receiver()).live.state, 'answering')
            } else {
              assert.ok(
                JSON.stringify(result || {}).includes(question.id),
                JSON.stringify(result || { output: body.input.at(-1) }).slice(-750),
              )
              assert.equal((await receiver()).live.state, 'answered')
            }
          } else {
            assert.ok(seq === 4 || (recurring && seq === 6), 'more turns than authorized')
            assert.equal(completed, seq / 2 - 1)
            const inbox = output('check_inbox')
            const { live } = await receiver()
            assert.equal(live.fetchedCount, 1)
            assert.ok(live.fetchedAt >= live.lastAt)
            const contents = JSON.stringify(inbox || {})
            assert.ok(
              seq === 4
                ? contents.includes(question.id) && contents.includes(message)
                : contents.includes(later) && !contents.includes(message),
              'message missing in check_inbox result: ' + contents,
            )
            assert.ok(
              !JSON.stringify(body.input.filter((item) => item !== inbox)).includes(
                seq === 4 ? message : later,
              ),
            )
            if (answering)
              return request('answer_once', { id: question.id, noticeId: [...seen][0], body: answerBody })
            if (recurring && seq === 4) {
              // Keep the actual CLI busy while advancing only the gateway
              // budget clock. Never change real time or the CLI profile.
              assert.equal(live.used, 1)
              assert.equal(live.state, 'armed')
              offset += 61000
              await act('setAgent', { id, role: 'Test receiver' })
              await awaitCondition(async () => (await receiver()).live?.state === 'sent', 'second dispatch')
            }
          }
          respond(res, seq, {
            type: 'message',
            id: 'msg_' + seq,
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'ok', annotations: [] }],
          })
        } catch (e) {
          failure ??= e
          res.writeHead(400).end('Fixture failed')
        }
      })
      provider.listen(0, '127.0.0.1')
      await once(provider, 'listening')
      // The subprocess and the stdio bridge must agree on this temporary Codex
      // home. A queue command must never address the operator's actual profile.
      writeFileSync(
        join(env.CODEX_HOME, 'config.toml'),
        `model = "gpt-5.4"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "read-only"
check_for_update_on_startup = false
web_search = "disabled"
[analytics]
enabled = false
[feedback]
enabled = false
[model_providers.fixture]
name = "Offline fixture"
base_url = "http://127.0.0.1:${provider.address().port}/v1"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
[projects.${JSON.stringify(cwd)}]
trust_level = "trusted"
`,
      )
      app = spawn(
        'codex',
        [
          'app-server',
          '--listen',
          'stdio://',
          ...binding.codexArgs,
          '-c',
          'mcp_servers.kude.required=true',
          // Explicit consent for only the one new send tool and only in the
          // throwaway fixture. Product bindings never set approval policy.
          ...(answering && !denied
            ? ['-c', 'mcp_servers.kude.tools.answer_once.approval_mode="approve"']
            : []),
          '-c',
          answering
            ? 'mcp_servers.kude.enabled_tools=["space_brief","check_inbox","answer_once"]'
            : 'mcp_servers.kude.enabled_tools=["space_brief","check_inbox"]',
          '-c',
          'mcp_servers.kude.env.HOME=' + JSON.stringify(env.HOME),
          '-c',
          'mcp_servers.kude.env.USERPROFILE=' + JSON.stringify(env.USERPROFILE),
        ],
        {
          cwd,
          env,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      )
      app.on('error', (e) => {
        failure ??= e
      })
      app.stdin.on('error', (e) => {
        failure ??= e
      })
      app.stderr.on('data', (data) => {
        stderr = (stderr + data).slice(-1200)
      })
      const rpc = (method, params, id) => app.stdin.write(JSON.stringify({ method, params, id }) + '\n')
      createInterface({ input: app.stdout }).on('line', (line) => {
        try {
          const { id: rpcId, result, method, params, error } = JSON.parse(line)
          if (error) throw Error(error.message)
          if (rpcId === 1) {
            rpc('initialized', {})
            rpc(
              'thread/start',
              {
                cwd,
                modelProvider: 'fixture',
                model: 'gpt-5.4',
                approvalPolicy: 'never',
                sandbox: 'read-only',
              },
              2,
            )
          }
          if (rpcId === 2) {
            threadId = result.thread.id
            rpc('turn/start', { threadId, input: [{ type: 'text', text: 'Read local space metadata.' }] }, 3)
          }
          if (method === 'turn/started') {
            assert.equal(params.threadId, threadId)
            turns.push(params.turn.id)
          }
          if (method === 'turn/completed') {
            assert.equal(params.turn.status, 'completed', params.turn.error?.message)
            completed++
          }
        } catch (e) {
          failure ??= e
        }
      })
      rpc(
        'initialize',
        { clientInfo: { name: 'workspace-local-check', version: '1' }, capabilities: { experimentalApi: true } },
        1,
      )
      if (idle) {
        await awaitCondition(() => completed === 1, 'first turn did not finish', 18000)
        await delay(800)
        assert.equal(requests, 2)
        await armAndSend((await receiver()).live)
      }
      const targetTurns = recurring ? 3 : 2
      await awaitCondition(() => completed === targetTurns, 'missing reminder turn', 43000)
      assert.equal(requests, targetTurns * 2 + Number(answering))
      assert.equal(new Set(turns).size, targetTurns)
      assert.equal(seen.size, recurring ? 2 : Number(answering))
      assert.equal((await receiver()).live.used, targetTurns - 1)
      const state = await act('state')
      if (denied) {
        assert.equal(state.messages.length, 4)
        assert.deepEqual(await sender.call('check_inbox'), [])
        assert.equal((await receiver()).pending, 4)
        return
      }
      if (answering) {
        const response = await sender.call('wait_for_reply', { id: question.id })
        assert.equal(response.status, 'answered')
        assert.equal(response.response.body, answerBody)
        assert.equal(response.response.from, id)
        assert.equal(response.response.to, senderId)
        assert.equal(state.messages.length, 5)
        assert.equal((await receiver()).pending, 3)
        assert.equal((await receiver()).live.armed, false)
        return
      }
      assert.deepEqual(
        state.messages.map((m) => m.body),
        [earlier, unrelated, message, later],
      )
      assert.ok(state.messages.every((m) => m.status === 'delivered' && !m.acceptedBy && !m.answerId))
      assert.equal((await receiver()).pending, 4)
      assert.equal((await receiver()).live.armed, false)
    },
  )
