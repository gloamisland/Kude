// A model-free round trip. All credentials, profiles and sockets belong to this run.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openGateway } from '../gateway/index.mjs'
import { createRelay } from '../relay/server.mjs'
import { attach, attachBinding } from './mcp-client.mjs'

const dir = await mkdtemp(join(tmpdir(), 'workspace-try-'))
const open = (member) => openGateway({ dir: join(dir, member), demo: false })
let relay, sender, recipient
const cleanup = []
async function observe(check, label) {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await delay(40)
  }
  throw Error('等待超时，未观察到' + label)
}
try {
  console.log('\nKude  /  两个本机网关 · 临时中继 · 脚本模拟宿主和授权 · 不调用模型\n')
  relay = await createRelay({ host: '127.0.0.1', port: 0, dbPath: ':memory:' })
  sender = await open('front')
  recipient = await open('back')
  const { id: projectId } = await sender.action('createProject', { name: '团队管理', owner: 'Alex' })
  const { id: spaceId } = await sender.action('createSpace', { projectId, name: '接受邀请' })
  const { invite } = await sender.action('hostProject', { projectId, url: relay.url })
  await recipient.action('joinProject', { url: relay.url, invite, owner: 'Sam' })
  const state = (g) => g.action('state', { projectId })
  await observe(
    async () =>
      (await state(recipient)).relay.status === 'online' && (await state(sender)).relay.status === 'online',
    '两个设备上线',
  )
  console.log('  团队管理 / 接受邀请\n')
  const add = (g, name, host, role) =>
    g.action('addAgent', { projectId, name, host, role, spaceIds: [spaceId] })
  const front = await add(sender, '邀请页面', 'Codex', '接受邀请与跳转')
  const back = await add(recipient, '成员接口', 'Claude Code', '成员加入接口和状态变化')
  const target = async () => (await state(sender)).agents.find((a) => a.id === back.id)
  await observe(async () => (await target())?.gatewayOnline, '空间同步')
  const a = await attach(sender, projectId, front.id, cleanup)
  const byRole = async (query) => {
    const { collaborators } = await a.call('find_context', { spaceId, query })
    const [only] = collaborators
    if (collaborators.length !== 1 || !only.matchedBy.role.includes(query))
      throw Error('无法按职责确定唯一协作者，停止发送')
    return only
  }
  const match = await byRole('成员加入接口')
  console.log('  1   邀请页面按职责「' + match.role + '」找到「' + match.name + '」。同事的设备即将离线。')
  await recipient.close()
  recipient = undefined
  await observe(async () => (await target())?.gatewayOnline === false, '成员接口所在设备离线')
  const question = '已加入的账号再次接受邀请，会创建第二个成员吗？'
  const { id } = await a.call('ask', { spaceId, to: match.id, body: question })
  const status = async () => (await a.call('delivery_status', { id })).status
  if ((await status()) !== 'queued') throw Error('离线提问未保留在发件箱')
  console.log('  2   邀请页面 → 成员接口   ' + question + '   [本机待发]')
  recipient = await open('back')
  await observe(async () => (await status()) === 'delivered', '设备送达回执')
  if ((await target())?.online) throw Error('成员接口会话应保持离线')
  console.log('  3   同事的设备重连，消息已送达。成员接口会话仍然离线。')
  const b = await attach(recipient, projectId, back.id, cleanup)
  const brief = await b.call('space_brief', { spaceId })
  if (brief.pending !== 1 || brief.incoming.count !== 1) throw Error('接手简报没有显示待答问题')
  console.log('  4   成员接口会话接入，空间简报显示 ' + brief.incoming.count + ' 个待答问题。')
  const inbox = await b.call('check_inbox')
  if (inbox.length !== 1 || inbox[0].id !== id || inbox[0].body !== question)
    throw Error('成员接口收件与提问不一致')
  await b.call('accept_question', { id })
  await observe(async () => (await a.call('delivery_status', { id })).acceptedBy === back.id, '接手回执')
  const working = await b.call('space_brief', { spaceId })
  if (working.incoming.count !== 1) throw Error('接手后问题应保留在待答中')
  console.log('  5   成员接口已接手，邀请页面收到接手回执，问题仍然待答。')
  const answer = '不会。首次返回 201，重试返回 200，成员 ID 相同。'
  const sent = await b.call('reply', { id, body: answer })
  const [reply] = await a.call('check_inbox', { waitSeconds: 4 })
  if (reply?.parentId !== id || reply.id !== sent.id || reply.body !== answer)
    throw Error('回复没有回到原问题')
  await a.call('acknowledge', { id: reply.id })
  await observe(async () => (await status()) === 'read', '原问题的已读回执')
  console.log('  6   成员接口 → 邀请页面   ' + reply.body + '   [原问题已读]')

  console.log('\n另接入一个临时会话。下列两问分别模拟一次本人授权，示例回答由脚本预设。')
  const docs = await add(recipient, '平台文档', 'Claude Code', '邀请有效期与重试后的跳转规则')
  const config = await recipient.action('binding', { projectId, id: docs.id })
  const host = await attachBinding(JSON.parse(config.liveConfig).mcpServers.kude, cleanup)
  const live = async () => (await state(recipient)).agents.find((agent) => agent.id === docs.id)?.live
  await observe(
    async () =>
      (await live())?.supportsAnswer &&
      (await state(sender)).agents.some((agent) => agent.id === docs.id && agent.online),
    '平台文档接入',
  )
  const askOnce = async (query, body) => {
    const collaborator = await byRole(query)
    if (collaborator.id !== docs.id) throw Error('当前问题与获授权的协作者不符')
    await recipient.action('armNotice', {
      projectId,
      id: docs.id,
      session: (await live()).session,
      spaceId,
      senderId: front.id,
      answerOnce: true,
    })
    const { id } = await a.call('ask', { spaceId, to: collaborator.id, body })
    const prompt = await observe(
      async () => (await live()).state === 'answering' && host.notices.shift(),
      '单次答复提示',
    )
    if (prompt.includes(body) || !prompt.includes('answer_once')) throw Error('提示范围不正确')
    const scope = JSON.parse(prompt.match(/\{[^{}]*"noticeId"[^{}]*\}/)?.[0] || '{}')
    if (scope.triggeredOnly !== true || !scope.noticeId) throw Error('缺少本批查收范围')
    const rows = await host.call('check_inbox', scope)
    if (rows.length !== 1 || rows[0].id !== id || rows[0].body !== body) throw Error('未限定在授权问题内')
    return { id, noticeId: scope.noticeId }
  }
  const fact = await askOnce('邀请有效期', '邀请链接多久过期？')
  const response = await host.call('answer_once', { ...fact, body: '邀请链接有效期为七天。' })
  const got = await a.call('wait_for_reply', { id: fact.id })
  if (got.status !== 'answered' || got.response.id !== response.id || got.response.parentId !== fact.id)
    throw Error('单次答复未返回原提问')
  console.log('  7   邀请页面询问邀请有效期。平台文档 → 邀请页面   ' + got.response.body + '   [单次答复]')
  const policy = await askOnce('重试后的跳转规则', '重试成功后要直接进入团队，还是先显示已加入？')
  const referral = await host.call('answer_once', { ...policy, needsOwner: true })
  const local = await state(recipient)
  const pending = local.openItems.find((m) => m.id === policy.id)
  await observe(
    async () => (await a.call('delivery_status', { id: policy.id })).status === 'delivered',
    '重试后的跳转规则问题设备送达',
  )
  if (
    referral.status !== 'referred' ||
    pending?.ownerHelp !== local.project.humanId ||
    (await state(sender)).messages.some((m) => m.parentId === policy.id)
  )
    throw Error('需人判断的问题未正确保留')
  console.log('  8   重试成功后要直接进入团队，还是先显示已加入？平台文档交给负责人决定。   [未外发结论]')
} catch (error) {
  console.error('\n验证中断。' + error.message)
  process.exitCode = 1
} finally {
  await Promise.allSettled(cleanup.map((close) => close()))
  await Promise.all([sender?.close(), recipient?.close()])
  await relay?.close()
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
}
if (!process.exitCode)
  console.log('\n已验证按职责查找、离线补投、接手、回复与回执、单次答复和转交负责人。临时数据已清理。\n')
