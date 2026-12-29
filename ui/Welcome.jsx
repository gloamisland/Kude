import { PluginDirectory } from './PluginDirectory'
import { DesktopControls, useDesktop } from './DesktopControls'
import React, { useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  FolderPlus,
  Mail,
  Folder,
  Users,
  ArrowLeft,
  ArrowLeftRight,
  UserRound,
  Layers,
  GitBranch,
  MessagesSquare,
  ChevronRight,
  Puzzle,
  PanelsTopLeft,
  Braces,
} from 'lucide-react'
import { Brand, BrandMark, Store, useApp } from './kit'
import { api } from './api'
import { participants, readySession, sessionAction } from './FirstRun'
import './welcome.css'

const steps = [
  ['创建或加入项目', '同一项目可以按任务划分空间，再为每个空间选择成员和会话。', '团队项目', Users],
  [
    '选择会话',
    '各自选择本机会话，写明分工。团队能看到会话名称和职责，原对话留在各自的应用里。',
    '各自授权接入',
    Layers,
  ],
  ['发起协作', '会话可以按分工找到队友、直接提问。需要你判断时，去收件箱处理。', '协作空间', MessagesSquare],
  [
    '共享项目知识',
    '连接项目的 Git 仓库。各空间可以关联不同文件，会话按需查阅，修改提议由团队审核。',
    '项目共享文档',
    GitBranch,
  ],
]
function Journey({ onEnd }) {
  const [index, move] = useState(0)
  const [title, body, label, Icon] = steps[index]
  return (
    <aside className="pathGuide" aria-label="团队协作引导">
      <header>
        <b>团队协作引导</b>
        <span>
          {index + 1} / {steps.length}
        </span>
        <button onClick={() => onEnd(false)}>跳过引导</button>
      </header>
      <div
        className="pathProgress"
        role="group"
        aria-label="选择引导步骤"
        onKeyDown={(e) => {
          const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: steps.length - 1 }[e.key]
          if (!Number.isInteger(next) || e.altKey || e.ctrlKey || e.metaKey) return
          e.preventDefault()
          if (!steps[next]) return
          move(next)
          e.currentTarget.children[next].focus()
        }}
      >
        {steps.map(([name], i) => (
          <button
            key={name}
            title={name}
            aria-label={name}
            aria-current={i === index ? 'step' : undefined}
            className={i <= index ? 'filled' : ''}
            onClick={() => move(i)}
          >
            {['项目', '会话', '协作', '知识'][i]}
          </button>
        ))}
      </div>
      <div className="pathArt" data-step={index}>
        <div className="pathPair">
          {['本机会话', '同事的会话'].map((role, i) => (
            <div key={role} className="pathPerson">
              <div>
                <UserRound size={20} />
              </div>
              <strong>{i ? '同事' : '你'}</strong>
              <span>
                {i ? <Braces size={16} /> : <PanelsTopLeft size={16} />}
                {role}
              </span>
              <small key={index}>
                {
                  [
                    ['创建项目', '通过邀请加入'],
                    ['选择会话', '说明分工'],
                    ['提出问题', '答复原会话'],
                    ['提出修改', '审核后合并'],
                  ][index][i]
                }
              </small>
            </div>
          ))}
          <ArrowLeftRight className="pathExchange" size={21} />
        </div>
        <svg viewBox="0 0 300 35" preserveAspectRatio="none" height="35" fill="none" aria-hidden="true">
          <path
            d="M65 0V7Q65 17 75 17H140Q150 17 150 27V35 M235 0V7Q235 17 225 17H160Q150 17 150 27"
            stroke="currentColor"
            strokeWidth="1.5"
          />
        </svg>
        <span className="pathHub" key={index}>
          <Icon size={16} />
          {label}
        </span>
      </div>
      <div className="pathCopy" aria-live="polite" aria-atomic="true">
        <h2 key={title}>{title}</h2>
        <p key={body}>{body}</p>
      </div>
      <footer>
        <button className="btn" hidden={!index} onClick={() => move(index - 1)}>
          <ArrowLeft size={15} />
          上一步
        </button>
        <button
          className="btn primary"
          onClick={() => (index === steps.length - 1 ? onEnd(true) : move(index + 1))}
        >
          {index === steps.length - 1 ? '完成引导' : '下一步'}
          <ArrowRight size={15} />
        </button>
      </footer>
    </aside>
  )
}
export function Welcome({ data, refresh, enter, offline, Create }) {
  const { version } = useDesktop()
  const [dialog, show] = useState(null),
    [err, error] = useState(''),
    [busy, wait] = useState(false)
  const lock = useRef(false)
  const [guide, tour] = useState(true)
  const skipped = useRef(false)
  const primary = useRef(null),
    panel = useRef(null)
  function end(done = false) {
    skipped.current = !done
    tour(false)
    primary.current?.focus()
  }
  const real = data.projects.filter((p) => !p.demo)
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = data.appearance?.theme || 'dark'
  }, [data.appearance?.theme])
  async function run(action, payload = {}, firstStep) {
    if (lock.current) return
    lock.current = true
    wait(true)
    error('')
    try {
      if (action === 'driverPackage' || action === 'manageExtension') {
        const result = await api(action, payload)
        if (!result.cancelled) await refresh()
        if (typeof firstStep === 'function') firstStep(result)
        return
      }
      let id = payload.projectId
      if (action !== 'selectProject') id = (await api(action, payload)).id
      else await api('selectProject', { projectId: id })
      await enter(id, firstStep, !skipped.current)
    } catch (e) {
      error(e.message)
    } finally {
      lock.current = false
      wait(false)
    }
  }
  function open(kind) {
    error('')
    show(kind)
  }
  const ctx = {
    run,
    startProject: run,
    canInstallDrivers: data.canInstallDrivers,
    unloadedAdapters: data.unloadedAdapters,
    driverPackages: data.driverPackages,
    offline,
    busy,
    err: err || offline,
    clearError: () => error(''),
    close: () => {
      if (!lock.current) open(null)
    },
    project: data.project || { owner: '' },
    relay: { status: 'local' },
  }
  return (
    <Store.Provider value={ctx}>
      <div className="appBar">
        <Brand />
        <DesktopControls />
      </div>
      <div className="launchHome">
        <section className={guide ? 'launchInner' : 'launchInner solo'}>
          <div className="launchActions">
            <BrandMark size={44} />
            <h1>欢迎使用 Kude</h1>
            <p>让你和同事的本地编程 Agent 直接沟通，共享项目知识。</p>
            {real.length > 0 && (
              <div className="resumeProjects">
                <b>已有项目</b>
                {real.map((p) => (
                  <button
                    disabled={busy}
                    key={p.id}
                    onClick={() => run('selectProject', { projectId: p.id })}
                  >
                    <Folder size={16} />
                    <span className="ell">{p.name}</span>
                    <ChevronRight size={15} />
                  </button>
                ))}
              </div>
            )}
            <button
              ref={primary}
              className="startProject"
              aria-label="创建项目"
              aria-describedby="createHelp"
              disabled={busy}
              onClick={() => open('createProject')}
            >
              <FolderPlus />
              <span>
                创建项目<small id="createHelp">从本机开始，随时邀请同事</small>
              </span>
              <ArrowRight />
            </button>
            <button
              className="startProject secondary"
              aria-label="加入项目"
              aria-describedby="joinHelp"
              disabled={busy}
              onClick={() => open('joinProject')}
            >
              <Mail />
              <span>
                加入项目<small id="joinHelp">使用同事发来的邀请码</small>
              </span>
              <ArrowRight />
            </button>
            <div className="tryProject">
              {version && (
                <button disabled={busy} onClick={() => open('plugins')}>
                  <Puzzle size={15} />
                  Agent 插件
                </button>
              )}
              {guide ? (
                version ? (
                  <span>按需安装，各项目共用</span>
                ) : (
                  <span>本机使用无需部署服务。</span>
                )
              ) : (
                <button
                  onClick={() => {
                    skipped.current = false
                    tour(true)
                    requestAnimationFrame(() => panel.current?.querySelector('button')?.focus())
                  }}
                >
                  <Users size={15} />
                  查看协作引导
                </button>
              )}
            </div>
            {!dialog && (err || offline) && (
              <p role="alert" className="alert error">
                {err || offline}
              </p>
            )}
          </div>
          {guide && (
            <div ref={panel}>
              <Journey onEnd={end} />
            </div>
          )}
        </section>
      </div>
      {dialog === 'plugins' ? <PluginDirectory /> : dialog && <Create kind={dialog} />}
    </Store.Provider>
  )
}
export function ProjectSteps() {
  const { project, session, relay, agents, space, open, go, knowledge, busy, messages, me } = useApp()
  const [index, move] = useState(session.tourStep ?? 0)
  if (!session.guide || project.demo || relay.status === 'unauthorized' || !space || index >= 3) return null
  const local = relay.status === 'local'
  const own = participants(agents, space.id)
  // A completed exchange remains useful even if the session just closed.
  // Link to the discussion without exposing its content outside the room.
  const localIds = new Set(own.map((a) => a.id))
  const recentExchange = messages.findLast(
    (m) =>
      m.kind === 'ask' &&
      m.spaceId === space.id &&
      m.status !== 'cancelled' &&
      (localIds.has(m.to) || localIds.has(m.from)),
  )
  const pending = recentExchange && !recentExchange.answeredAt ? recentExchange : null
  const reply = messages.findLast(
    (m) =>
      m.kind === 'reply' &&
      m.spaceId === space.id &&
      m.status !== 'cancelled' &&
      ((localIds.has(m.from) && (m.to === '*' || m.to === me.id || localIds.has(m.to))) ||
        (localIds.has(m.to) && m.from !== me.id)),
  )
  const active = own.find((a) => a.automatic && readySession(a)) || own.find(readySession)
  const waiting = own.find((a) => !a.paused) || own[0]
  const [resume, destination] = waiting ? sessionAction(waiting) : []
  const readyToAsk =
    active?.automatic &&
    agents.some(
      (a) =>
        a.id !== active.id && !a.paused && !a.sample && a.host !== 'Human' && a.spaceIds.includes(space.id),
    )
  const list = [
    local
      ? ['邀请同事（可选）', '本机协作可跳过。连接团队服务后可生成邀请。', '连接团队服务', () => open('host')]
      : relay.status === 'online' && relay.members?.length > 1
        ? [
            '团队已有 ' + relay.members.length + ' 名成员',
            '每位成员可以选择自己的会话参与协作。',
            '查看成员',
            () => go('settings'),
          ]
        : relay.admin
          ? ['邀请同事加入', '将项目邀请私下发给同事，由对方确认加入。', '邀请成员', () => open('invite')]
          : ['查看项目成员', '在项目设置中查看已加入的团队成员。', '查看成员', () => go('settings')],
    pending
      ? [
          pending.ownerHelp ? '需要负责人判断' : pending.status === 'queued' ? '问题等待投递' : '正在等答复',
          pending.ownerHelp
            ? '会话把问题交给了负责人。打开讨论核对提问和补充。'
            : pending.status === 'queued'
              ? '消息已保存在本机，双方的 Kude 同时在线后会自动投递。'
              : pending.sessionFetchedAt
                ? '收件会话已查收原问题。可以从原讨论跟进，不用重复提问。'
                : '可以从原讨论核对收件人和投递情况，无需重复提问。',
          '查看待答问题',
          () => go('room', space.id, pending.id),
        ]
      : reply
        ? [
            '已收到答复',
            '回到原讨论查看详情，或将结论整理为项目资料。',
            '查看这条回复',
            () => go('room', space.id, reply.id),
          ]
        : active
          ? readyToAsk
            ? [
                '让会话提问',
                '确认收件人和问题后，由会话发出，答复回到原会话。',
                '准备提问',
                () => open('delegateAsk', { id: active.id, spaceId: space.id }),
              ]
            : [
                '向会话提问',
                '以你的身份提问，答复会发给你。',
                '写下问题',
                () => go('room', space.id, { askAgent: active.id }),
              ]
          : waiting
            ? [
                '完成会话接入',
                '本机会话还不能收信，请检查连接。',
                resume,
                () => open(destination, { id: waiting.id }),
              ]
            : [
                '接入会话',
                '选择本机已打开的会话，或新建会话。',
                '选择会话',
                () => open('addAgent', { spaceId: space.id }),
              ],
    knowledge?.configured
      ? ['团队资料', '查看项目仓库中的共享文档。', '查看资料', () => go('library')]
      : relay.git
        ? [
            '团队推荐了项目仓库',
            '推荐分支为 ' + (relay.git.branch || '远端默认分支') + '。核对后再连接，也可以跳过。',
            '核对仓库',
            () => open('configure', { shared: true }),
          ]
        : [
            '共享文档（可选）',
            '所有空间共用项目仓库，只需在本机连接一次。',
            '连接仓库',
            () => open('configure'),
          ],
  ]
  // Start with the path chosen in the project dialog, including for guests.
  const order = session.teamFirst ? [0, 1, 2] : [1, 0, 2]
  const [title, note, action, act] = list[order[index]]
  function jump(i) {
    session.tourStep = i
    move(i)
  }
  return (
    <div className="workSteps" role="region" aria-label="项目设置引导">
      <span>开始协作 {index + 1} / 3</span>
      <div aria-live="polite">
        <b>{title}</b>
        <small>{note}</small>
      </div>
      <button className="btn sm" disabled={busy} onClick={act}>
        {action}
      </button>
      {index > 0 && (
        <button aria-label="上一步" onClick={() => jump(index - 1)}>
          <ArrowLeft size={14} />
        </button>
      )}
      <button onClick={() => jump(index + 1)}>{index === 2 ? '完成' : '下一步'}</button>
      <button aria-label="关闭项目引导" title="关闭项目引导" onClick={() => jump(3)}>
        ×
      </button>
    </div>
  )
}
