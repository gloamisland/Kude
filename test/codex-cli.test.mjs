// Opt-in because this starts a real Codex CLI process. Everything else (including
// the Responses endpoint, prompts, profile, project, and storage) is temporary.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { openGateway } from '../gateway/index.mjs'
import { isolatedProfile } from './host-fixture.mjs'

const run = promisify(execFile)

function requestTool(body, tool, args, turn) {
  const tools = body.tools || []
  const namespace = tools.find((x) => x.type === 'namespace' && x.name.includes('kude'))
  const direct = tools.find((x) => x.name?.endsWith('__' + tool) && x.name.includes('kude'))
  const name = namespace ? tool : direct?.name
  assert.ok(name, 'Missing MCP tool in request: ' + tools.map((x) => x.name || x.type).join(','))
  return {
    type: 'function_call',
    id: 'fc_' + turn,
    call_id: 'call_' + turn,
    name,
    namespace: namespace?.name,
    arguments: JSON.stringify(args),
    status: 'completed',
  }
}

function replyStream(res, turn, item) {
  const response = { id: 'resp_' + turn, object: 'response', model: 'gpt-5.4' }
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        ...response,
        status: 'completed',
        output: [item],
        usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
      },
    },
  ]
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  res.end(
    events
      .map(
        (e, sequence_number) =>
          'event: ' + e.type + '\ndata: ' + JSON.stringify({ ...e, sequence_number }) + '\n\n',
      )
      .join(''),
  )
}

const opts = {
  skip: process.env.TANDEM_CODEX_TEST !== '1' && 'Set TANDEM_CODEX_TEST=1 with Codex CLI installed',
  timeout: 55_000,
}

async function startCodex({ cwd, env }, base, binding, enabled, { persist, resume } = {}) {
  const server = binding && JSON.parse(binding.config).mcpServers.kude
  const overrides = [
    'model_provider="kudetest"',
    'model="gpt-5.4"',
    'approval_policy="never"',
    'model_providers.kudetest={name="Local fixture",base_url="' +
      base +
      '",wire_api="responses",request_max_retries=0,stream_max_retries=0}',
  ]
  if (server)
    overrides.push(
      'mcp_servers.kude.command=' + JSON.stringify(server.command),
      'mcp_servers.kude.args=' + JSON.stringify(server.args),
      'mcp_servers.kude.required=true',
      // Only this isolated sample project can be reached by this binding.
      'mcp_servers.kude.enabled_tools=' + JSON.stringify(enabled),
      'mcp_servers.kude.default_tools_approval_mode="approve"',
    )
  const args = [
    'exec',
    '--skip-git-repo-check',
    ...(!persist && !resume ? ['--ephemeral'] : []),
    '--sandbox',
    'read-only',
    '--json',
    ...overrides.flatMap((v) => ['-c', v]),
    ...(resume ? ['resume', resume] : []),
    server ? 'Use only the local kude test tools. No other actions.' : 'PRIVATE_ORIGINAL_TASK',
  ]
  const subprocess = run('codex', args, { env, cwd, windowsHide: true, timeout: 42000 })
  subprocess.child.stdin?.end()
  return subprocess.catch((error) => {
    throw new Error((error.stdout || '') + '\n' + (error.stderr || error.code))
  })
}

async function readRequest(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const bytes = Buffer.concat(chunks)
  const data = req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(bytes) : bytes
  return JSON.parse(data.toString())
}

test('手动恢复已有 Codex CLI 记录，接入 MCP 后查收并明确回复', opts, async (t) => {
  const profile = isolatedProfile(t)
  const { root, cleanup } = profile
  const gateway = await openGateway({ dir: join(root, 'gateway'), demo: false })
  const { id: projectId } = await gateway.action('createProject', { name: 'Isolated QA', owner: 'Tester' })
  const { project, spaces } = await gateway.action('state', { projectId })
  const spaceId = spaces[0].id
  const { id } = await gateway.action('addAgent', {
    projectId,
    name: 'QA session',
    role: 'Read sample question',
    host: 'Codex',
    spaceIds: [spaceId],
  })
  const binding = await gateway.action('binding', { projectId, id })
  const question = await gateway.action('send', {
    projectId,
    to: id,
    spaceId,
    kind: 'ask',
    body: 'LOCAL_TEST_QUESTION',
  })
  let requests = 0,
    failure,
    resumed = false
  const provider = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url.endsWith('/responses')) return res.writeHead(404).end()
    try {
      const body = await readRequest(req)
      if (!resumed) {
        assert.ok(JSON.stringify(body.input).includes('PRIVATE_ORIGINAL_TASK'))
        return replyStream(res, 0, {
          type: 'message',
          id: 'msg_old',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'PRIVATE_CONTEXT', annotations: [] }],
        })
      }
      assert.ok(JSON.stringify(body.input).includes('PRIVATE_ORIGINAL_TASK'), 'Original context missing')
      assert.ok(JSON.stringify(body.input).includes('PRIVATE_CONTEXT'), 'Original assistant history missing')
      const turn = ++requests
      const prior = body.input.find(
        (x) => x.call_id === 'call_' + (turn - 1) && x.type === 'function_call_output',
      )
      if (turn === 1) return replyStream(res, turn, requestTool(body, 'check_inbox', {}, turn))
      if (turn === 2) {
        assert.ok(
          JSON.stringify(prior || {}).includes(question.body),
          'Question absent in MCP result: ' + JSON.stringify(prior),
        )
        assert.ok(JSON.stringify(prior).includes(question.id))
        return replyStream(
          res,
          turn,
          requestTool(body, 'reply', { id: question.id, body: 'LOCAL_TEST_ANSWER' }, turn),
        )
      }
      assert.equal(turn, 3)
      assert.ok(prior, 'No result from reply')
      replyStream(res, turn, {
        type: 'message',
        id: 'msg_final',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'PRIVATE_FINAL', annotations: [] }],
      })
    } catch (error) {
      failure ??= error
      res.writeHead(400).end('Local test failed')
    }
  })
  t.after(async () => {
    provider.closeAllConnections()
    provider.close()
    await gateway.close()
    cleanup()
  })
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + provider.address().port + '/v1'
  const original = await startCodex(profile, base, null, [], { persist: true }).catch((error) => {
    throw failure ?? error
  })
  const threadId = (result) =>
    result.stdout
      .trim()
      .split('\n')
      .map(JSON.parse)
      .find((m) => m.type === 'thread.started')?.thread_id
  const thread = threadId(original)
  assert.ok(thread)
  assert.equal((await gateway.action('state', { projectId })).agents.find((a) => a.id === id).online, false)
  resumed = true
  const cli = await startCodex(profile, base, binding, ['check_inbox', 'reply'], { resume: thread }).catch(
    (error) => {
      throw failure ?? error
    },
  )
  if (failure) throw failure
  assert.equal(threadId(cli), thread)
  assert.equal(requests, 3)
  assert.match(cli.stdout, /PRIVATE_FINAL/)
  const { messages } = await gateway.action('state', { projectId })
  const answer = messages.find((m) => m.parentId === question.id)
  assert.equal(answer?.from, id)
  assert.equal(answer?.to, project.humanId)
  assert.equal(answer?.body, 'LOCAL_TEST_ANSWER')
  assert.ok(!JSON.stringify(messages).includes('PRIVATE_'))
})

test('两个独立 Codex CLI 会话在同一回合里经 Kude 完成问答', opts, async (t) => {
  const a = isolatedProfile(t),
    b = isolatedProfile(t)
  const gateway = await openGateway({ dir: join(a.root, 'gateway'), demo: false })
  const { id: projectId } = await gateway.action('createProject', { name: 'Local pair', owner: 'Tester' })
  const snapshot = () => gateway.action('state', { projectId })
  const spaceId = (await snapshot()).spaces[0].id
  async function add(name) {
    const { id } = await gateway.action('addAgent', { projectId, name, host: 'Codex', spaceIds: [spaceId] })
    return { id, binding: await gateway.action('binding', { projectId, id }) }
  }
  const front = await add('Front'),
    back = await add('Back')
  const question = 'What is the unit of refund.amount?'
  const answer = 'Use integer cents.'
  const counter = { front: 0, back: 0 }
  const asked = Promise.withResolvers(),
    replied = Promise.withResolvers()
  async function waitFor(signal) {
    return Promise.race([
      signal.promise,
      delay(15000, null, { ref: false }).then(() => {
        throw Error('Timed out waiting for the second CLI')
      }),
    ])
  }
  let failure
  const provider = createServer(async (req, res) => {
    const side = /^\/(front|back)\/responses$/.exec(req.url)?.[1]
    if (req.method !== 'POST' || !side) return res.writeHead(404).end()
    try {
      const body = await readRequest(req)
      const turn = ++counter[side]
      const prior = body.input.find(
        (x) => x.call_id === 'call_' + (turn - 1) && x.type === 'function_call_output',
      )
      const call = (tool, args) => replyStream(res, turn, requestTool(body, tool, args, turn))
      if (side === 'front') {
        if (turn === 1) return call('ask', { spaceId, to: back.id, body: question })
        if (turn === 2) {
          const original = (await snapshot()).messages.find((m) => m.body === question)
          assert.equal(original?.from, front.id)
          assert.equal(original?.to, back.id)
          assert.ok(JSON.stringify(prior).includes(original.id))
          asked.resolve(original.id)
          await waitFor(replied)
          return call('check_inbox', {})
        }
        assert.ok(JSON.stringify(prior).includes(answer))
      } else {
        if (turn === 1) {
          await waitFor(asked)
          return call('check_inbox', {})
        }
        if (turn === 2) {
          const id = await waitFor(asked)
          assert.ok(JSON.stringify(prior).includes(question))
          assert.ok(JSON.stringify(prior).includes(id))
          return call('reply', { id, body: answer })
        }
        const state = await snapshot()
        assert.equal(state.agents.filter((x) => x.host === 'Codex' && x.online).length, 2)
        const outgoing = state.messages.find((m) => m.body === answer)
        assert.equal(outgoing?.from, back.id)
        assert.equal(outgoing?.to, front.id)
        assert.equal(outgoing?.parentId, await waitFor(asked))
        replied.resolve()
      }
      assert.equal(turn, 3)
      replyStream(res, turn, {
        type: 'message',
        id: 'msg_final',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'PRIVATE_' + side, annotations: [] }],
      })
    } catch (error) {
      failure ??= error
      asked.resolve()
      replied.resolve()
      res.writeHead(400).end('Local test failed')
    }
  })
  t.after(async () => {
    provider.closeAllConnections()
    provider.close()
    await gateway.close()
    b.cleanup()
    a.cleanup()
  })
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + provider.address().port
  const pair = await Promise.allSettled([
    startCodex(a, base + '/front', front.binding, ['ask', 'check_inbox']),
    startCodex(b, base + '/back', back.binding, ['check_inbox', 'reply']),
  ])
  if (failure) throw failure
  for (const result of pair) if (result.status === 'rejected') throw result.reason
  assert.deepEqual(counter, { front: 3, back: 3 })
  assert.match(pair[0].value.stdout, /PRIVATE_front/)
  assert.match(pair[1].value.stdout, /PRIVATE_back/)
  const { messages } = await snapshot()
  assert.equal(messages.length, 2)
  assert.ok(!JSON.stringify(messages).includes('PRIVATE_'))
})

test(
  'Codex loads the packaged Windows plugin in an isolated user profile',
  {
    ...opts,
    skip: opts.skip || !process.env.KUDE_TEST_NATIVE_HOST,
  },
  async (t) => {
    const profile = isolatedProfile(t)
    const { cwd, env, root, cleanup } = profile
    t.after(cleanup)
    const { readdirSync } = await import('node:fs')
    const out = join(root, 'plugin source')
    const args = { cwd, env, windowsHide: true, timeout: 15000 }
    if (process.env.KUDE_TEST_EXTENSION_DIR)
      await (
        await import('node:fs/promises')
      ).cp(join(process.env.KUDE_TEST_EXTENSION_DIR, 'codex'), out, { recursive: true })
    else
      await run(process.execPath, ['scripts/package-codex.mjs', out, process.env.KUDE_TEST_NATIVE_HOST], {
        windowsHide: true,
      })
    await run('codex', ['plugin', 'marketplace', 'add', out], args)
    await run('codex', ['plugin', 'add', 'kude@kude-local'], args)
    let active = false
    const provider = createServer(async (req, res) => {
      await readRequest(req)
      try {
        active = readdirSync(join(env.USERPROFILE, '.kude', 'codex-active')).some((s) => s.endsWith('.json'))
      } catch {}
      replyStream(res, 0, {
        type: 'message',
        id: 'msg_plugin',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'ok', annotations: [] }],
      })
    })
    t.after(() => provider.close())
    await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve))
    const cli = await startCodex(profile, 'http://127.0.0.1:' + provider.address().port + '/v1', null, [])
    assert.ok(active, cli.stderr)
  },
)
