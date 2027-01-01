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
  BookOpen,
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
  ['创建或加入项目', '可以从本机开始，也可以用同事发来的邀请加入团队项目。', '团队项目', Users],
  [
    '把成果留给团队',
    '导入已有文档，或让会话整理可复用的经验。你确认后，其他成员就能在资料库里找到它。',
    '项目资料库',
    BookOpen,
  ],
  [
    '在原会话中查资料',
    '给常用工具安装插件并允许查阅。无论在哪个目录工作，都可以让会话查找项目资料、核对版本。',
    '按需查阅',
    Layers,
  ],
  [
    '一起做一件事',
    '选一个空间接入会话，在讨论中 @ 同事或会话。要换人接手时，先整理一份交接摘要。',
    '协作空间',
    MessagesSquare,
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
            {['项目', '积累', '复用', '协作'][i]}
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
                    ['整理经验', '补充文档'],
                    ['查找资料', '核对版本'],
                    ['发起讨论', '补充结论'],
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
    open,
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
            <p>和同事共用一份项目资料。让各自的 AI 会话查阅、补充，或加入讨论。</p>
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
              <button disabled={busy} onClick={() => open('activateDevice')}>
                关联已有设备
              </button>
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
            '团队已有 ' +
              new Set(relay.members.map((m) => m.identityId || m.personId || m.id)).size +
              ' 名成员',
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
                '会话还没连上，请检查连接。',
                resume,
                () => open(destination, { id: waiting.id }),
              ]
            : [
                '接入会话',
                '用已有对话继续，或新建会话。',
                '选择会话',
                () => open('addAgent', { spaceId: space.id }),
              ],
    ['资料库', '写下约定，让新加入的成员和会话也能查到。', '打开资料库', () => go('library')],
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
