import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { newProject } from './project.mjs'
import { guid } from './routing.mjs'
const run = promisify(execFile)

const docs = {
  '密钥轮换需求.md':
    '# API 密钥轮换\n\n客户分批部署多个服务，轮换期间不能中断调用。\n\n## 控制台\n\n- 分开展示「创建新密钥」和「确认切换」。\n- 确认前说明旧密钥何时停用。\n- 待定：确认后立即停用，还是给未更新的服务留 24 小时？\n',
  '接口/密钥轮换.md':
    '# 创建新密钥\n\nPOST /v1/keys/rotate\n\n| 返回字段 | 含义 |\n|---|---|\n| key_id | 新密钥编号 |\n| status | 当前状态 |\n\n成功后新密钥立即生效。\n',
  '测试/轮换验收清单.md':
    '# 轮换验收清单\n\n- [ ] 新密钥可以发起请求\n- [ ] 创建后、确认切换前，旧服务的请求仍能成功\n- [ ] 确认前显示旧密钥停用时间\n- [ ] 过期后使用旧密钥的请求返回 401\n',
  '调用量看板.md':
    '# 调用量看板\n\n按应用展示近七天的请求总量、失败率和延迟。点击异常时段，查看对应的请求记录。\n',
  '通知/重试策略.md':
    '# Webhook 重试\n\n在投递记录中标出失败原因、重试次数和下次投递时间。手动重试沿用原事件编号。\n',
}

export function makeDemo(db) {
  const p = newProject('开发者平台', 'Alex')
  p.demo = true
  p.demoScenario = 'api-key-rotation'
  p.demoSetup = true
  const space = (name, description, ...refs) => ({ id: guid(), name, description, refs })
  const rotation = space(
    'API 密钥轮换',
    '让客户分批切换服务，确认旧密钥的停用时间和控制台提示。',
    '密钥轮换需求.md',
    '接口/密钥轮换.md',
    '测试/轮换验收清单.md',
  )
  const dashboard = space('调用量看板', '从请求趋势定位失败率异常的时段。', '调用量看板.md')
  const hooks = space('Webhook 重试', '跟踪回调状态，避免重复处理同一事件。', '通知/重试策略.md')
  p.spaces = [rotation, dashboard, hooks]
  function agent(name, role, host, owner, active, ...spaces) {
    const id = guid()
    p.agents.push({
      id,
      name,
      role,
      host,
      owner,
      active,
      spaceIds: spaces.map((s) => s.id),
      sample: true,
      paused: false,
    })
    return id
  }
  const front = agent('控制台', '密钥轮换页面和状态提示', 'Codex', 'Alex', true, rotation, dashboard)
  const back = agent('密钥服务', '密钥轮换接口与停用逻辑', 'Claude Code', 'Sam', true, rotation, hooks)
  const qa = agent('回归测试', '验证新旧密钥的可用时间', 'Codex', 'Jo', false, rotation, hooks)
  agent('设计评审', '趋势图和异常状态展示', 'Claude Code', 'Max', true, dashboard)
  const ago = (m) => Date.now() - m * 60000
  const post = (from, body, time, to = '*', kind = 'post', parentId = null) => {
    const id = guid()
    db.put(p.id, {
      id,
      spaceId: rotation.id,
      from,
      body,
      to,
      kind,
      parentId,
      createdAt: ago(time),
      status: kind === 'decision' ? 'pending' : 'read',
    })
    return id
  }
  db.tx(() => {
    db.save(p)
    post(p.humanId, '客户有三个服务，不能同时更新。先确认轮换时哪些请求还能成功。', 54)
    const ask = post(front, '创建新密钥后，旧密钥还有效吗？我在写切换页面的提示。', 32, back, 'ask')
    post(
      back,
      '旧密钥仍有效，确认切换后才开始停用流程。我已提议把这个行为补进接口文档。',
      28,
      front,
      'reply',
      ask,
    )
    post(qa, '已在 `测试/轮换验收清单.md` 加入旧服务继续调用和过期后返回 401 的用例。', 16)
    post(
      front,
      '确认切换后，旧密钥是否保留 24 小时？\n建议留出 24 小时，给尚未更新的服务过渡。若立即停用，仍在使用旧密钥的请求会失败。',
      5,
      p.humanId,
      'decision',
    )
  })
  return p
}

export async function initializeDemo({ project: p, kb, db, dir }) {
  if (!p.demoSetup) return
  if (kb.status().busy) throw Error('项目资料正在更新')
  if (!kb.status().configured) {
    // Never reinitialize a checkout left by an interrupted attempt.
    const base = join(dir, 'example', p.id)
    await mkdir(base, { recursive: true })
    const root = await mkdtemp(join(base, 'seed-')),
      src = join(root, 'source'),
      remote = join(root, 'example.git')
    await mkdir(src)
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
    )
    env.GIT_CONFIG_NOSYSTEM = '1'
    env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null'
    const git = (...args) =>
      run(
        'git',
        [
          '-c',
          'user.name=Kude Example',
          '-c',
          'user.email=example@localhost',
          '-c',
          'core.hooksPath=' + join(root, 'no-hooks'),
          ...args,
        ],
        { cwd: src, env, windowsHide: true, timeout: 9000 },
      )
    await git('init', '-q', '-b', 'main')
    for (const [path, content] of Object.entries(docs)) {
      await mkdir(join(src, ...path.split('/').slice(0, -1)), { recursive: true })
      await writeFile(join(src, path), content, { flag: 'wx' })
    }
    await git('add', '--', '.')
    await git('commit', '-qm', '开发者平台 · 示例资料')
    await git('clone', '-q', '--bare', src, remote)
    const { stdout } = await git('rev-parse', 'HEAD')
    // Record ownership before configure commits to the separate Git store.
    p.demoSetup = { remote: await realpath(remote), head: stdout.trim() }
    db.save(p)
    if (kb.status().busy || kb.status().configured) throw Error('项目资料已变化')
    await kb.configure({ remote, branch: 'main' })
  }
  const { remote, branch, head, sourceId } = kb.status()
  const owned = () =>
    remote === p.demoSetup?.remote &&
    branch === 'main' &&
    head === p.demoSetup.head &&
    kb.status().sourceId === sourceId &&
    kb.status().head === head &&
    !kb.proposals().length
  if (owned()) {
    const file = await kb.read('接口/密钥轮换.md')
    if (owned())
      await kb.propose({
        sourceId,
        path: file.path,
        base: file.version,
        author: '密钥服务',
        note: '补充创建和确认切换之间的行为，方便控制台说明旧服务是否受影响。',
        content: file.content + '\n确认切换前，新旧密钥可同时使用。\n',
      })
  }
  db.save({ ...p, demoSetup: undefined })
  delete p.demoSetup
}
