import { packagedDrivers } from '../plugins/catalog.mjs'
import { hostLabel } from './hostConfigs.mjs'
import { DesktopControls } from './DesktopControls'
import React, { useEffect, useRef, useState } from 'react'
import { desktopMode } from '../knowledge/query.mjs'
import {
  ArrowUpCircle,
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  Bot,
  Bell,
  Box,
  ChevronDown,
  ChevronsUpDown,
  Pencil,
  UserRound,
  ChevronRight,
  ArrowLeft,
  ArrowRight,
  Menu,
  FolderPlus,
  FilePenLine,
  BookOpen,
  Check,
  CornerDownLeft,
  Hash,
  LockKeyhole,
  LogOut,
  MailPlus,
  ClipboardList,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  PinOff,
  Plus,
  Puzzle,
  Search,
  Settings,
  SlidersHorizontal,
  Server,
  Keyboard,
  Sun,
  UserPlus,
  X,
} from 'lucide-react'
import { api } from './api.js'
import {
  Avatar,
  Brand,
  workspacePages,
  PageIcon,
  FileIcon,
  Field,
  Footer,
  IconButton,
  Modal,
  human,
  nameOf,
  noticeLabel,
  onlineSession,
  sessionWarning,
  pretty,
  status,
  useApp,
  useOutside,
  useQuery,
  stepButtons,
} from './kit'
import { SplitHandle } from './SplitHandle'
import { UpdateNotice } from './UpdateNotice'
import { DraftLink } from './MessageDrafts'
import { manualParticipants } from './FirstRun'
import { canReconnect } from './NativeSessions'
import './navigation.css'

const themes = [
  ['light', Sun, '浅色'],
  ['dark', Moon, '深色'],
  ['system', Monitor, '跟随系统'],
]
const serviceLabels = {
  connecting: '正在连接服务端',
  offline: '协作服务离线',
  unauthorized: '访问已撤销',
}

export function WindowBar({ toggle, mobile }) {
  const { project, appearance, personalize, canBack, canForward, travel, open, welcome, busy } = useApp()
  const compact = !!appearance.compactNav
  return (
    <div className={'appBar' + (project.demo ? ' demoBar' : '')}>
      <IconButton className="mobileMenu" title="导航" aria-expanded={mobile} onClick={toggle}>
        <Menu size={16} />
      </IconButton>
      <Brand />
      <IconButton
        className="collapseNav"
        title={(compact ? '展开侧栏' : '收起侧栏') + ' (Ctrl+B)'}
        aria-keyshortcuts="Control+b"
        onClick={() => personalize('compactNav', !compact)}
      >
        {compact ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
      </IconButton>
      <div className="historyNav">
        <IconButton title="后退 (Alt+←)" disabled={!canBack} onClick={() => travel(-1)}>
          <ArrowLeft size={15} />
        </IconButton>
        <IconButton title="前进 (Alt+→)" disabled={!canForward} onClick={() => travel(1)}>
          <ArrowRight size={15} />
        </IconButton>
      </div>
      <button
        className="searchLauncher"
        aria-label="搜索项目"
        aria-keyshortcuts="Control+k"
        title={'在 ' + project.name + ' 中搜索'}
        onClick={() => open('search')}
      >
        <Search size={13} />
        <span className="ell">搜索项目</span>
        <kbd>Ctrl K</kbd>
      </button>
      {!project.demo && <DesktopControls />}
      {project.demo && (
        <button
          className="exitDemo"
          disabled={busy}
          title="退出演示，返回欢迎页创建或加入项目"
          onClick={() => welcome()}
        >
          <LogOut size={13} />
          退出演示
        </button>
      )}
    </div>
  )
}
function ProjectPicker() {
  const { project, projects, open, refresh, busy, toast, welcome, relay } = useApp()
  const [menu, set] = useState(false)
  const [preparing, setPreparing] = useState(false)
  const picker = useRef(null)
  useOutside(picker, () => set(false), menu)
  async function switchProject(id) {
    if (preparing || busy) return
    try {
      setPreparing(true)
      set(false)
      if (id === project.id) return
      await api('selectProject', { projectId: id })
      await refresh(id)
    } catch (e) {
      toast(e.message, true)
    } finally {
      setPreparing(false)
    }
  }
  return (
    <div
      className="picker"
      ref={picker}
      onKeyDown={(e) => {
        if (menu && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
          e.preventDefault()
          const items = [...picker.current.querySelectorAll('.projectMenu button:enabled')]
          const index = items.indexOf(document.activeElement)
          items[
            (index + (e.key === 'ArrowDown' ? 1 : index < 0 ? 0 : -1) + items.length) % items.length
          ]?.focus()
        }
      }}
      onBlur={(e) => {
        if (e.relatedTarget && !picker.current.contains(e.relatedTarget)) set(false)
      }}
    >
      <button
        className="projectSwitch"
        onClick={() => set(!menu)}
        aria-expanded={menu}
        title={'切换项目 · ' + project.name}
        aria-label={'切换项目 · ' + project.name}
      >
        <Box size={17} />
        <strong className="ell">{project.name}</strong>
        {project.demo && <span className="demo">演示</span>}
        <ChevronDown size={13} />
      </button>
      {menu && (
        <div className="pop projectMenu">
          <div className="tinyTitle">切换项目</div>
          {projects.map((p) => (
            <button
              key={p.id}
              disabled={busy || preparing}
              onClick={() => switchProject(p.id)}
              aria-current={p.id === project.id || undefined}
            >
              <Box size={15} />
              <span className="ell grow">{p.name}</span>
              {p.demo && <span className="demo">演示</span>}
              {!!p.unread && (
                <span className="badge" aria-label={p.unread + ' 条未读'}>
                  {p.unread > 99 ? '99+' : p.unread}
                </span>
              )}
              {p.id === project.id && <Check size={15} />}
            </button>
          ))}
          <hr />
          {!project.demo && (
            <button
              className="projectInvite"
              aria-label="邀请成员"
              disabled={busy || preparing}
              onClick={() => {
                set(false)
                open(relay.status === 'local' ? 'host' : 'invite')
              }}
            >
              <MailPlus size={16} />
              <span>
                邀请成员
                <small>
                  {relay.status === 'local'
                    ? '连接团队服务，获取邀请码'
                    : relay.admin && relay.status !== 'unauthorized'
                      ? '生成或复制项目邀请码'
                      : '向项目管理员索取邀请码'}
                </small>
              </span>
            </button>
          )}

          <button
            title="新建项目"
            disabled={preparing}
            onClick={() => {
              set(false)
              open('createProject')
            }}
          >
            <Plus size={16} />
            新建项目
          </button>
          <button
            disabled={preparing}
            onClick={() => {
              set(false)
              open('joinProject')
            }}
          >
            <UserPlus size={16} />
            加入团队项目
          </button>
          <hr />
          <button disabled={busy || preparing} onClick={welcome}>
            <ArrowLeft size={15} />
            返回欢迎页
          </button>
        </div>
      )}
    </div>
  )
}

function SpaceLink({ s, pinned }) {
  const { page, space, go, decisions, run, busy } = useApp()
  const active = page === 'room' && space?.id === s.id
  const unread = s.unread > 0 ? s.unread : 0
  const waiting = decisions.some((d) => d.spaceId === s.id)
  const shortcut = [...s.name][0]
  const PinIcon = pinned ? PinOff : Pin
  return (
    <div className={'spaceEntry' + (active ? ' isCurrent' : '') + (pinned ? ' isPinned' : '')}>
      <button
        className={'navItem roomLink' + (active ? ' selected' : '')}
        title={s.name}
        aria-current={active ? 'page' : undefined}
        aria-label={s.name + (unread ? ' · ' + unread + ' 条未读' : waiting ? ' · 有待决策事项' : '')}
        onClick={() => go('room', s.id)}
      >
        {s.memberIds?.length ? <LockKeyhole /> : <Hash />}
        <span className="spaceInitial" aria-hidden>
          {shortcut}
        </span>
        <span className="ell grow">{s.name}</span>
        {unread ? (
          <span className="badge">{unread > 99 ? '99+' : unread}</span>
        ) : waiting ? (
          <span className="marker" title="有待决策事项" />
        ) : (
          pinned && <Pin size={13} className="pinnedIcon" />
        )}
      </button>
      <IconButton
        className="pinAction"
        title={(pinned ? '取消置顶' : '置顶') + ' · ' + s.name}
        disabled={busy}
        onClick={() => run('pinSpace', { spaceId: s.id, pinned: !pinned })}
      >
        <PinIcon size={14} />
      </IconButton>
    </div>
  )
}

function membership(project, relay) {
  if (project.demo) return '演示成员'
  if (relay.replaced) return '本机已暂停'
  if (relay.status === 'unauthorized') return '访问已撤销'
  if (relay.status === 'local') return '本机成员'
  return relay.admin ? '项目管理员' : '项目成员'
}

function ProfileButton() {
  const { project, me, relay, open } = useApp()
  return (
    <div className="profileSlot">
      <button
        type="button"
        className="profileRow"
        title={'个人资料 · ' + me.name}
        aria-label={'个人资料 · ' + me.name}
        aria-haspopup="dialog"
        onClick={() => open('profile')}
      >
        <Avatar a={me} dot={false} size={28} />
        <bdi className="ell">{me.name}</bdi>
        {(relay.replaced || relay.status === 'unauthorized' || project.demo) && (
          <small>{membership(project, relay)}</small>
        )}
        <ChevronsUpDown size={14} aria-hidden="true" />
      </button>
    </div>
  )
}

export function MemberProfile() {
  const { me, project, agents, relay, offline, run, busy, close, go, toast } = useApp()
  const [edit, setEdit] = useState(null)
  const field = useRef(null)
  const blocked = relay.status === 'unauthorized' || relay.replaced
  const local = !project.demo && relay.status === 'local' && !relay.pendingHost && !offline
  const mine = agents.filter((a) => !human(a) && a.local && !a.sample)
  const connection = offline
    ? '网关离线'
    : relay.replaced
      ? '本机已暂停'
      : relay.pendingHost
        ? '连接待确认'
        : relay.status === 'local'
          ? '本机项目'
          : relay.status === 'online'
            ? '团队在线'
            : serviceLabels[relay.status]
  const valid =
    local && edit && edit.before === me.name && edit.name.trim() && edit.name.trim() !== edit.before
  useEffect(() => {
    if (edit) field.current?.select()
  }, [!!edit])
  function save() {
    if (!valid || busy) return
    run('renameLocalMember', { name: edit.name.trim(), expectedOwner: edit.before }, () => {
      close()
      toast('已更新你在当前项目的名字')
    })
  }
  return (
    <Modal
      icon={edit ? Pencil : UserRound}
      className="memberCard"
      title={edit ? '修改项目显示名' : '个人资料'}
      onSubmit={save}
    >
      <div className="modalBody">
        {edit ? (
          <>
            <Field label="显示名" hint="仅修改你在这个项目中的名字。已有消息和会话仍归属同一成员。">
              <input
                ref={field}
                aria-label="显示名"
                maxLength={32}
                required
                value={edit.name}
                onChange={(e) => setEdit({ ...edit, name: e.target.value })}
              />
            </Field>
            {(!local || edit.before !== me.name) && (
              <small role="alert">项目身份或连接已变化，请关闭后重新查看。</small>
            )}
          </>
        ) : (
          <>
            <div className="memberIntro">
              <Avatar a={me} dot={false} size={42} />
              <div className="grow">
                <strong dir="auto">{me.name}</strong>
                <small>{membership(project, relay)}</small>
              </div>
              {local && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setEdit({ before: me.name, name: me.name })}
                >
                  <Pencil size={13} />
                  改名
                </button>
              )}
            </div>
            <div className="memberContext">
              <span>当前项目</span>
              <bdi className="ell" title={project.name}>
                {project.name}
              </bdi>
            </div>
            <div className="memberLinks">
              {!blocked && (
                <button type="button" onClick={() => go('agents', 'local')}>
                  <Bot size={16} />
                  <span>我的会话</span>
                  <small>{mine.length}</small>
                  <ChevronRight size={14} />
                </button>
              )}
              <button type="button" onClick={() => go('settings')}>
                <SlidersHorizontal size={16} />
                <span>项目身份与连接</span>
                <small>{connection}</small>
                <ChevronRight size={14} />
              </button>
            </div>
            {!blocked && !project.demo && relay.status !== 'local' && (
              <small className="memberHelp">名字和角色来自当前团队的成员名册。</small>
            )}
          </>
        )}
      </div>
      {edit && <Footer label="保存" disabled={!valid} />}
    </Modal>
  )
}

export function Sidebar() {
  const {
    actor,
    allPlugins,
    project,
    modal,
    page,
    spaces,
    drafts,
    attention,
    go,
    open,
    relay,
    pins = [],
    appearance,
    personalize,
    offline,
    agents,
  } = useApp()
  const healthy = !offline && !relay.replaced && ['local', 'online'].includes(relay.status)
  const [foldSpaces, fold] = useState(false)
  const [foldAgents, collapse] = useState(false)
  const ordered = [...spaces].sort((a, b) => Number(pins.includes(b.id)) - Number(pins.includes(a.id)))
  const bots = agents
    .filter((a) => !human(a))
    .sort(
      (a, b) =>
        Number(!!a.sample) - Number(!!b.sample) || Number(onlineSession(b)) - Number(onlineSession(a)),
    )

  const connection = offline
    ? '本地网关离线'
    : relay.replaced
      ? '本机已暂停 · 查看连接'
      : serviceLabels[relay.status] || '本地网关'
  const counts = { inbox: attention, library: drafts.length }
  return (
    <aside className="nav" aria-label="项目导航" style={{ '--saved': (appearance.navWidth || 232) + 'px' }}>
      <div className="projectRow">
        <ProjectPicker />
        <IconButton
          title={workspacePages.settings.title}
          className={'projectSettings' + (page === 'settings' ? ' selected' : '')}
          aria-current={page === 'settings' ? 'page' : undefined}
          onClick={() => go('settings')}
        >
          <PageIcon page="settings" size={15} />
        </IconButton>
      </div>
      {!healthy && (
        <button
          className="gatewayStatus"
          title={connection + ' · 查看项目连接'}
          onClick={() => go('settings')}
        >
          <span className="dot yellow" />
          <span className="ell">{connection}</span>
          <ChevronRight size={12} />
        </button>
      )}
      <div className="navSection links">
        {Object.entries(workspacePages).map(([id, { title: label }]) => {
          if (id === 'settings') return null
          const count = counts[id]
          return (
            <button
              key={id}
              className={'navItem ' + (page === id ? 'selected' : '')}
              aria-current={page === id ? 'page' : undefined}
              title={label}
              aria-label={label + (count ? ' · ' + count + ' 项待处理' : '')}
              onClick={() => go(id)}
            >
              <PageIcon page={id} />
              <span>{label}</span>
              {!!count && <span className="badge">{count > 99 ? '99+' : count}</span>}
            </button>
          )
        })}
      </div>
      <div className="navFill">
        <div className="navCap">
          <button aria-expanded={!foldSpaces} onClick={() => fold(!foldSpaces)}>
            {foldSpaces ? <ChevronRight size={12} /> : <ChevronDown size={12} />}协作空间
          </button>
          <IconButton title="新建空间" onClick={() => open('createSpace')}>
            <Plus size={15} />
          </IconButton>
        </div>
        {!foldSpaces && (
          <div className="navSection spaceList">
            {ordered.map((s) => (
              <SpaceLink key={s.id} s={s} pinned={pins.includes(s.id)} />
            ))}
            {!spaces.length && (
              <button className="navItem" onClick={() => open('createSpace')} title="新建空间">
                <Plus />
                <span>新建空间</span>
              </button>
            )}
          </div>
        )}
        {appearance.showAgents !== false && (
          <div className="quickAgents">
            <div className="navCap">
              <button aria-expanded={!foldAgents} onClick={() => collapse(!foldAgents)}>
                {foldAgents ? <ChevronRight size={12} /> : <ChevronDown size={12} />}会话
              </button>
              {(bots.length > 0 || foldAgents) && (
                <IconButton title="接入本机会话" onClick={() => open('addAgent')}>
                  <Plus size={15} />
                </IconButton>
              )}
            </div>
            {!foldAgents && (
              <div className="navSection">
                {bots.map((a) => (
                  <button
                    key={a.id}
                    className="navItem shortcutAgent"
                    onClick={() => open('agent', { id: a.id })}
                    title={[a.name, hostLabel(a, allPlugins), a.owner, status(a), a.role]
                      .filter(Boolean)
                      .join(' · ')}
                  >
                    <Avatar a={a} size={16} dot={false} />
                    <span className="ell grow">{a.name}</span>
                    {!a.local && (actor[a.id]?.tag || a.owner) && (
                      <span className="shortcutOwner ell">{actor[a.id]?.tag || a.owner}</span>
                    )}
                    {a.sample ? (
                      <span className="demo" title="演示会话不收发真实消息">
                        演示
                      </span>
                    ) : (
                      <i
                        className={
                          'dot ' + (sessionWarning(a) ? 'yellow' : onlineSession(a) ? 'green' : 'idle')
                        }
                        title={status(a)}
                        aria-label={status(a)}
                      />
                    )}
                  </button>
                ))}
                {!bots.length && (
                  <button className="navItem" onClick={() => open('addAgent')}>
                    <Plus />
                    接入本机会话
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      <div className="navFoot">
        <DraftLink />
        {project.demo && (
          <button className="newProjectHint" onClick={() => open('createProject')}>
            <Plus size={14} />
            创建自己的项目
          </button>
        )}
        <div className="deviceLinks navSection" role="group" aria-label="本机工具">
          <div className="deviceLabel">本机</div>
          <button
            className="navItem"
            title="Agent 插件"
            aria-label="Agent 插件"
            aria-haspopup="dialog"
            onClick={() => open('plugins')}
          >
            <Puzzle />
            <span>Agent 插件</span>
          </button>
          <button
            className="navItem"
            title="应用设置 (Ctrl+,)"
            aria-label="应用设置"
            aria-keyshortcuts="Control+,"
            aria-haspopup="dialog"
            onClick={() => open('appearance')}
          >
            <Settings />
            <span>应用设置</span>
          </button>
          {modal?.type !== 'appearance' && (
            <UpdateNotice
              projectId={project.id}
              onDrafts={
                relay.status !== 'unauthorized' && !relay.replaced ? () => open('messageDrafts') : undefined
              }
            />
          )}
        </div>
      </div>
      <ProfileButton />
      <SplitHandle name="navWidth" label="调整导航宽度" min={196} max={340} fallback={232} />
    </aside>
  )
}
export function Appearance() {
  const { appearance, personalize, offline, modal, open, project, relay } = useApp()
  const [section, select] = useState(modal.section || 'general')
  const sections = [
    ['general', '通用', SlidersHorizontal],
    ['keys', '键盘快捷键', Keyboard],
    ['update', '版本与更新', ArrowUpCircle],
  ]
  const [, sectionTitle, SectionIcon] = sections.find(([id]) => id === section) || sections[0]
  return (
    <Modal icon={Settings} title="应用设置" className="deviceSettings" blocksUpdate={false}>
      <div className="settingsLayout">
        <nav className="settingsRail" aria-label="应用设置分类">
          {sections.map(([id, title, Icon]) => (
            <button
              key={id}
              type="button"
              aria-current={section === id ? 'page' : undefined}
              onClick={() => select(id)}
            >
              <Icon size={15} />
              {title}
            </button>
          ))}
        </nav>
        <div key={section} className="modalBody preferences">
          <h2 className="detailHeading">
            <SectionIcon size={16} aria-hidden />
            {sectionTitle}
          </h2>
          {section === 'general' && (
            <>
              <div className="prefHeading">
                <b>外观</b>
                <small>本机所有项目共用</small>
              </div>
              <div className="themeChoices" onKeyDown={stepButtons} role="group" aria-label="切换主题">
                {themes.map(([value, I, label]) => (
                  <button
                    type="button"
                    key={value}
                    aria-pressed={(appearance.theme || 'dark') === value}
                    onClick={() => personalize('theme', value)}
                  >
                    <span className="row gap6">
                      <I size={15} />
                      {label}
                    </span>
                  </button>
                ))}
              </div>
              <label className="row">
                在侧栏显示项目会话
                <span className="grow" />
                <input
                  type="checkbox"
                  role="switch"
                  checked={appearance.showAgents !== false}
                  onChange={(e) => personalize('showAgents', e.target.checked)}
                />
              </label>
              <div className="sendPreference">
                <span className="grow">
                  <b>发送消息</b>
                  <small>{appearance.ctrlEnterSends ? '按 Enter 换行' : '按 Shift + Enter 换行'}</small>
                </span>
                <div className="themeChoices" role="group" aria-label="发送快捷键" onKeyDown={stepButtons}>
                  {['Enter', 'Ctrl + Enter'].map((label, i) => (
                    <button
                      key={label}
                      type="button"
                      aria-pressed={!!appearance.ctrlEnterSends === !!i}
                      onClick={() => personalize('ctrlEnterSends', !!i)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <DesktopControls preferences />
              <div className="deviceHealth">
                <Server size={16} />
                <div className="grow">
                  <b>本地网关</b>
                  <p>
                    {offline
                      ? '正在尝试重新连接，请先保留草稿。'
                      : '负责发现本机会话、收发消息和访问项目资料。'}
                  </p>
                </div>
                <span role="status">
                  <i className={'dot ' + (offline ? 'yellow' : 'green')} />
                  {offline ? '重连中' : '运行中'}
                </span>
              </div>
            </>
          )}
          {section === 'update' && (
            <UpdateNotice
              settings
              projectId={project.id}
              onDrafts={
                !relay.replaced && relay.status !== 'unauthorized' ? () => open('messageDrafts') : undefined
              }
            />
          )}
          {section === 'keys' && (
            <div className="keysList">
              {[
                ['应用设置', 'Ctrl', ','],
                ['搜索与快速跳转', 'Ctrl', 'K'],
                ['打开项目总览', 'Alt', 'O'],
                ['打开收件箱', 'Alt', 'I'],
                ['展开或收起侧栏（非输入时）', 'Ctrl', 'B'],
                ['后退和前进', 'Alt', '←', '→'],
                ['消息加粗', 'Ctrl', 'B'],
                ['行内代码', 'Ctrl', 'E'],
                ['搜索时切换结果', '↑', '↓'],
                ['搜索当前列表', 'Ctrl', 'F'],
                ['定位当前搜索框（非输入时）', '/'],
                ['移动分类焦点', '←', '→'],
                ['下一处正文匹配', 'F3'],
                ['打开选中结果', 'Enter'],
                ...(appearance.ctrlEnterSends
                  ? [
                      ['消息换行', 'Enter'],
                      ['发送消息', 'Ctrl', 'Enter'],
                    ]
                  : [
                      ['消息换行', 'Shift', 'Enter'],
                      ['发送消息', 'Enter'],
                    ]),
                ['关闭弹窗', 'Esc'],
              ].map(([label, ...keys]) => (
                <div className="row gap6" key={label}>
                  <span className="grow">{label}</span>
                  {keys.map((key) => (
                    <kbd key={key}>{key}</kbd>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}

function Highlight({ text, query, snippet = false }) {
  const start = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1
  if (start < 0) return snippet ? text.slice(0, 170) : text
  const left = snippet ? Math.max(0, start - 18) : 0
  const end = start + query.length
  return (
    <>
      {left ? '…' : ''}
      {text.slice(left, start)}
      <mark>{text.slice(start, end)}</mark>
      {text.slice(end, snippet ? end + 130 : undefined)}
    </>
  )
}

export function SearchDialog() {
  const {
    allPlugins,
    canLaunch,
    agents,
    space,
    spaces,
    messages,
    go,
    open,
    close,
    actor,
    knowledge,
    project,
    relay,
  } = useApp()
  const [q, set] = useState('')
  const [scope, filter] = useState('all')
  const [active, focus] = useState(0)
  const [pointed, point] = useState(null)
  const [limit, expand] = useState(80)
  const input = useRef(null),
    list = useRef(null)
  const query = q.trim()
  const blocked = relay.status === 'unauthorized' || relay.replaced
  const canJoin = !blocked && !project.demo && !!spaces.length
  const accepts = (id) => scope === 'all' || scope === id
  const search = useQuery(!blocked && query && accepts('messages') ? 'searchMessages' : null, { query }, [
    messages.at(-1)?.id,
  ])
  const fileSearch = !blocked && knowledge.configured && accepts('files') && (query || scope === 'files')
  const docs = useQuery(
    fileSearch && query.length <= 256 ? 'gitList' : null,
    { query, mode: desktopMode(query), expectedSnapshot: knowledge.snapshotId },
    [knowledge.sourceId, knowledge.head],
  )
  const match = (t) =>
    String(t || '')
      .toLowerCase()
      .includes(query.toLowerCase())
  const found = blocked
    ? []
    : (search.data?.items ??
      (search.loading && query
        ? []
        : messages
            .filter((m) => match(m.body) || match(m.attachment?.name))
            .slice(query ? -80 : -8)
            .reverse()))
  const groups = []
  const rows = []
  function add(key, title, items) {
    if (!accepts(key) || !items.length) return
    groups.push({ title, items: items.map((item) => ({ ...item, index: rows.push(item) - 1 })) })
  }
  const verify = '验证会话互通'
  const canCheck =
    space && relay.status !== 'unauthorized' && manualParticipants(agents, space.id).length >= 2
  if (scope === 'all') {
    add(
      'all',
      '快速操作',
      [
        ...(canJoin
          ? [
              {
                title: '接入本机会话',
                sub: '接入 Agent · 发现本机会话',
                icon: <Bot size={17} />,
                action: () => open('addAgent'),
              },
            ]
          : []),
        ...(!blocked
          ? [{ title: '新建空间', icon: <Plus size={17} />, action: () => open('createSpace') }]
          : []),
        ...(canJoin && query
          ? [
              ...(canLaunch
                ? [
                    {
                      title: '新建会话',
                      sub: '选择编程工具和工作目录',
                      icon: <Plus size={17} />,
                      action: () => open('addAgent', { createNew: true }),
                    },
                  ]
                : []),
              {
                title: '手动配置 MCP',
                sub: '为其他编程工具生成连接配置',
                icon: <Bot size={17} />,
                action: () => open('addAgent', { manual: true }),
              },
            ]
          : []),
        { title: '打开收件箱', icon: <PageIcon page="inbox" size={17} />, action: () => go('inbox') },
        {
          title: '查看协作动态',
          sub: '等待回复、查阅资料和联系记录',
          icon: <PageIcon page="activity" size={17} />,
          action: () => go('activity'),
        },
        {
          title: 'Agent 插件',
          sub: '安装或更新本机插件',
          aliases: packagedDrivers.flatMap((p) => [p.label, p.id]),
          icon: <Puzzle size={17} />,
          action: () => open('plugins'),
        },
        ...(!project.demo && !relay.replaced && !blocked
          ? [
              {
                title: '项目接入管理',
                sub: '允许接入的工具、自定义驱动和 MCP 模板',
                icon: <PageIcon page="settings" size={17} />,
                action: () => open('projectConnections'),
              },
            ]
          : []),
        ...(query && !blocked
          ? [
              {
                title: '消息草稿',
                sub: '继续编辑本窗口未发送的消息和附件',
                icon: <FilePenLine size={17} />,
                action: () => open('messageDrafts'),
              },
            ]
          : []),
        ...(!project.demo && !blocked
          ? [
              {
                title: '邀请成员',
                sub:
                  relay.status === 'local'
                    ? '连接团队服务，获取项目邀请码'
                    : relay.admin && relay.status !== 'unauthorized'
                      ? '生成或复制项目邀请码'
                      : '向项目管理员索取邀请码',
                icon: <MailPlus size={17} />,
                action: () => open(relay.status === 'local' ? 'host' : 'invite'),
              },
            ]
          : []),
        ...(query
          ? [
              {
                title: '加入团队项目',
                sub: '使用入组信息或邀请码加入项目',
                icon: <UserPlus size={17} />,
                action: () => open('joinProject'),
              },
              {
                title: '新建项目',
                sub: '在本机创建项目',
                icon: <FolderPlus size={17} />,
                action: () => open('createProject'),
              },
              {
                title: '个人资料',
                sub: '我的身份 · 显示名 · 我的会话',
                icon: <UserRound size={17} />,
                action: () => open('profile'),
              },
              {
                title: '项目设置',
                sub: '项目身份 · 成员与邀请 · 团队服务',
                icon: <PageIcon page="settings" size={17} />,
                action: () => go('settings'),
              },
              {
                title: '版本与更新',
                sub: '当前版本 · 检查更新 · 重启更新',
                icon: <ArrowUpCircle size={17} />,
                action: () => open('appearance', { section: 'update' }),
              },
              {
                title: '应用设置',
                sub: '主题 · 外观 · 顶部提醒 · 本地网关 · 快捷键',
                icon: <Settings size={17} />,
                action: () => open('appearance'),
              },
              ...(!project.demo && relay.status !== 'unauthorized'
                ? [
                    {
                      title: knowledge.configured ? '项目 Git · 仓库设置' : '连接项目 Git',
                      sub: relay.git ? '核对团队推荐的仓库与分支' : '本机资料来源 · 项目仓库',
                      icon: <BookOpen size={17} />,
                      action: () => open('configure'),
                    },
                  ]
                : []),
            ]
          : []),
        ...(relay.status !== 'unauthorized' && agents.some(canReconnect)
          ? [
              {
                title: '恢复收信',
                sub: '重新接入原会话 · 保留各自空间',
                icon: <Bell size={17} />,
                action: () => open('reconnect', { ids: agents.filter(canReconnect).map((a) => a.id) }),
              },
            ]
          : []),
        {
          title: '打开项目 Agent',
          sub: '会话列表 · 负责内容 · 收信状态',
          icon: <PageIcon page="agents" size={17} />,
          action: () => go('agents'),
        },
        { title: '浏览项目知识', icon: <PageIcon page="library" size={17} />, action: () => go('library') },
        ...(canCheck
          ? [
              {
                title: verify,
                sub: space.name,
                icon: <ArrowRightLeft size={17} />,
                action: () => open('pairCheck', { spaceId: space.id }),
              },
            ]
          : []),
        { title: '打开项目总览', icon: <PageIcon page="overview" size={17} />, action: () => go('overview') },
        ...(space && relay.status !== 'unauthorized'
          ? [
              {
                title: '生成交接指引',
                sub: space.name,
                icon: <ClipboardList size={17} />,
                action: () => open('handoffGuide', { spaceId: space.id }),
              },
            ]
          : []),
        ...agents
          .filter((a) => a.local && a.automatic)
          .map((a) => ({
            title: '自动收信 · ' + a.name,
            sub: hostLabel(a, allPlugins),
            icon: <Bell size={17} />,
            action: () => open('automatic', { id: a.id }),
          })),
        ...agents
          .filter((a) => a.local && a.live && a.online && !a.paused)
          .map((a) => ({
            title: '收信方式 · ' + a.name,
            sub: noticeLabel(a.live) || hostLabel(a, allPlugins),
            icon: <Bell size={17} />,
            action: () =>
              open('agent', {
                notice: true,
                id: a.id,
                spaceId: a.spaceIds.includes(space?.id) ? space.id : undefined,
              }),
          })),
      ].filter((item) => match(item.title) || match(item.sub) || item.aliases?.some(match)),
    )
  }
  add(
    'spaces',
    '协作空间',
    spaces
      .filter((s) => match(s.name) || match(s.description))
      .map((s) => ({
        title: s.name,
        sub: query && !match(s.name) ? s.description : null,
        icon: s.memberIds?.length ? <LockKeyhole size={17} /> : <Hash size={17} />,
        action: () => go('room', s.id),
      })),
  )
  add(
    'agents',
    '项目 Agent',
    agents
      .filter(
        (a) =>
          !human(a) && (match(a.name) || match(a.role) || match(a.owner) || match(hostLabel(a, allPlugins))),
      )
      .map((a) => ({
        title: a.name,
        sub: [hostLabel(a, allPlugins), a.owner, status(a), a.role].filter(Boolean).join(' · '),
        icon: <Avatar a={a} size={26} />,
        action: () => open('agent', { id: a.id }),
      })),
  )
  add(
    'messages',
    query ? '讨论消息' : '最近讨论',
    found.map((m) => ({
      title: m.body,
      followUp:
        m.laterReply && (actor[m.laterReply.from]?.name || '已离开的成员') + ' · ' + m.laterReply.excerpt,
      snippet: true,
      icon: <Avatar a={actor[m.from]} size={26} dot={false} />,
      sub: [
        m.attachment && '附件 ' + m.attachment.name,
        actor[m.from]?.displayName || actor[m.from]?.name || '已离开的成员',
        spaces.find((s) => s.id === m.spaceId)?.name,
        pretty(m.createdAt),
      ]
        .filter(Boolean)
        .join(' · '),
      action: () => go('room', m.spaceId, m.id),
    })),
  )
  add(
    'files',
    '项目文件',
    (docs.data || []).slice(0, limit).map((f) => ({
      title: nameOf(f.path),
      sub: f.excerpt || f.path,
      icon: <FileIcon path={f.path} />,
      action: () => open('file', { path: f.path, query, mode: desktopMode(query) }),
    })),
  )
  if (docs.data?.length > limit) {
    add('files', '更多结果', [
      {
        title: '显示更多文件（还有 ' + (docs.data.length - limit) + ' 个）',
        icon: <Plus size={16} />,
        action: () => {
          expand((n) => n + 80)
          input.current.focus()
        },
      },
    ])
  }
  const pending = (search.loading && query && accepts('messages')) || (fileSearch && docs.loading)
  const noMatches = !pending && !rows.length
  const unavailable = blocked && ['messages', 'files'].includes(scope)
  const missingGit = scope === 'files' && !knowledge.configured
  const selected = Math.min(pointed ?? active, rows.length - 1)
  useEffect(() => {
    list.current.scrollTop = 0
    focus(0)
    point(null)
    expand(80)
  }, [scope, query])
  useEffect(() => {
    if (pointed == null)
      list.current.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [selected, scope, query])
  function keydown(e) {
    if (e.nativeEvent.isComposing || !rows.length) return
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      point(null)
      focus((selected + (e.key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      rows[selected]?.action()
    }
  }
  return (
    <Modal icon={Search} title="搜索项目" className="searchDialog">
      <div className="omniHead">
        <Search size={20} />
        <input
          ref={input}
          maxLength={512}
          value={q}
          role="combobox"
          aria-label="搜索项目"
          aria-expanded={rows.length > 0}
          aria-controls="omniList"
          aria-autocomplete="list"
          aria-activedescendant={selected < 0 ? undefined : 'opt' + selected}
          placeholder="搜索操作、空间、Agent、讨论或文件"
          onChange={(e) => set(e.target.value)}
          onKeyDown={keydown}
        />
        {q && (
          <IconButton
            title="清空搜索"
            onClick={() => {
              set('')
              input.current.focus()
            }}
          >
            <X size={16} />
          </IconButton>
        )}
        <button type="button" className="dismissSearch" onClick={close}>
          <kbd>Esc</kbd>
        </button>
      </div>
      <div className="omniScope">
        {[
          ['all', '全部'],
          ['spaces', '空间'],
          ['agents', 'Agent'],
          ['messages', '讨论'],
          ['files', '文件'],
        ].map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={id === scope}
            onClick={() => {
              filter(id)
              input.current.focus()
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div
        className="omniResults"
        id="omniList"
        ref={list}
        role={noMatches ? 'group' : 'listbox'}
        aria-label="搜索结果"
      >
        {groups.map((group) => (
          <div key={group.title} role="group" aria-label={group.title}>
            <div className="tinyTitle">
              {group.title} <small>{group.items.length}</small>
            </div>
            {group.items.map(({ title, sub, icon, action, index, snippet, followUp }) => (
              <button
                key={index}
                type="button"
                id={'opt' + index}
                tabIndex={-1}
                role="option"
                aria-selected={index === selected}
                onPointerMove={() => point(index)}
                onClick={action}
              >
                <span className="omniIcon">{icon}</span>
                <span className="stack grow ell">
                  <span className="ell">
                    <Highlight text={title} query={query} snippet={snippet} />
                  </span>
                  {followUp && (
                    <span className="omniLater ell" title={followUp}>
                      <strong>最新回复</strong>
                      {followUp}
                    </span>
                  )}
                  {sub && (
                    <small className="ell">
                      <Highlight text={sub} query={query} snippet />
                    </small>
                  )}
                </span>
                {index === selected && <CornerDownLeft size={15} />}
              </button>
            ))}
          </div>
        ))}
        {pending && (
          <div className="tinyTitle" role="status">
            搜索中…
          </div>
        )}
        {noMatches && (
          <div className="nothing" role="status">
            <Search size={24} />
            {unavailable
              ? '当前身份无法访问此项目的讨论和文件'
              : missingGit
                ? '此项目还未连接 Git 仓库'
                : query
                  ? '没有找到匹配的内容'
                  : '暂无内容'}
            {unavailable ? (
              <button type="button" className="btn sm" onClick={() => go('settings')}>
                查看项目设置
              </button>
            ) : missingGit && !project.demo ? (
              <button type="button" className="btn sm" onClick={() => open('configure')}>
                连接项目 Git
              </button>
            ) : (
              query &&
              scope !== 'all' && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    filter('all')
                    input.current.focus()
                  }}
                >
                  搜索全部
                </button>
              )
            )}
          </div>
        )}
        {search.error && <p className="hint">历史搜索失败，仅显示近期匹配</p>}
        {docs.error && <p className="hint">文件搜索失败 · {docs.error}</p>}
        {fileSearch && query.length > 256 && (
          <p className="hint">搜索文件时请将关键词缩短到 256 个字符以内。</p>
        )}
        {search.data?.hasMore && <p className="hint">已显示最近 80 条讨论，请细化关键词</p>}
      </div>
      <div className="omniFoot row gap6">
        <span className="ell grow">{project.name}</span>
        {rows.length > 0 && (
          <>
            <kbd>
              <ArrowUp size={11} />
            </kbd>
            <kbd>
              <ArrowDown size={11} />
            </kbd>{' '}
            选择{' '}
            <kbd>
              <CornerDownLeft size={11} />
            </kbd>{' '}
            打开
          </>
        )}
      </div>
    </Modal>
  )
}
