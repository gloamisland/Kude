import React, { useEffect, useRef, useState } from 'react'
import { ArrowRight, ChevronRight, Monitor, SquareTerminal, Cable, Laptop, Plus, X } from 'lucide-react'
import {
  Avatar,
  Field,
  IconButton,
  Modal,
  PendingMark,
  ProfileAudience,
  status,
  stepButtons,
  useApp,
} from './kit'
import { plugins as allPlugins, connectionOptions } from '../gateway/plugins.mjs'
import { useDesktop } from './DesktopControls'
import { SpacePicker } from './SpacePicker'

export const blankSession = (client) => ({
  host: client?.host,
  pluginId: client?.id,
  name: '',
  role: '',
  key: crypto.randomUUID(),
})

export function NewSessions({ space, pick, modes, drafts, setDrafts, findChats, previousScan }) {
  const {
    actor,
    agents,
    busy,
    canLaunch,
    plugins = allPlugins,
    canInstallDrivers,
    offline,
    open,
    close,
    resumeTransfer,
    go,
    project,
    spaces,
    request,
    run,
    clearError,
    relay,
  } = useApp()
  const [working, setWorking] = useState(null)
  const locked = busy || !!working
  const started = drafts.some((row) => row.id)
  const { desktopPlugins } = useDesktop()
  const options = (item) => connectionOptions(item, { desktopPlugins, canInstallDrivers, canLaunch })
  const discoverable = plugins.filter((item) => options(item).discover)
  const terminals = plugins.filter((item) => options(item).terminal)
  const manualHosts = plugins.filter(
    (item) => !options(item).discover && (options(item).extension || options(item).configure),
  )
  const desktops = discoverable.filter((item) => options(item).desktop)
  const canOpenChat = desktops.length > 0
  const [terminal, setTerminal] = useState(started)
  const [opening, setOpening] = useState(null)
  const [failed, setFailed] = useState(false)
  // For direct entry into "new", take one local snapshot when an installed
  // client can open a chat. Never use a late result to identify the new chat.
  const baseline = useRef(previousScan)
  useEffect(() => {
    if (baseline.current || terminal || !canOpenChat || offline || opening) return
    let stopped = false
    request('discoverSessions', { spaceId: space.id })
      .then((data) => {
        if (!stopped) baseline.current = data
      })
      .catch(() => {}) // A missing baseline only disables the "newly found" hint.
    return () => {
      stopped = true
    }
  }, [terminal, canOpenChat, offline, opening, request, space.id])
  const beginOpen = (desktop) => {
    setFailed(false)
    const prior = baseline.current
    const opened = {
      id: desktop.id,
      label: desktop.label,
      known:
        prior && !prior.warnings?.some((warning) => warning.startsWith(desktop.label))
          ? new Set(prior.sessions.filter((row) => row.pluginId === desktop.id).map((row) => row.hint))
          : null,
    }
    if (desktop.builtin) setOpening(opened)
    else
      run('openPluginSession', { pluginId: desktop.id }, (r) => {
        if (r.opened) findChats(opened)
        else setFailed(desktop.label)
      })
  }
  useEffect(() => {
    if (!opening) return
    const done = () => findChats(opening)
    const fail = () => {
      setOpening(null)
      setFailed(opening.label)
    }
    // A native confirmation may still be open. Wait for the bridge verdict
    // instead of enabling a second launch after an arbitrary timeout.
    window.addEventListener('workspace:chat-open', done)
    window.addEventListener('workspace:chat-failed', fail)
    return () => {
      window.removeEventListener('workspace:chat-open', done)
      window.removeEventListener('workspace:chat-failed', fail)
    }
  }, [opening, findChats])
  const inputRefs = useRef(new Map())
  const pending = drafts.filter((row) => !row.started && !actor[row.id]?.connected)
  const expectedTeam = !!relay.url
  const stale = drafts.some((row) => {
    if (!terminals.some((c) => c.id === row.pluginId && c.host === row.host)) return true
    if (!row.id) return false
    const a = actor[row.id]
    return (
      row.team !== expectedTeam ||
      (a &&
        (a.name !== row.name ||
          a.host !== row.host ||
          (a.pluginId && a.pluginId !== row.pluginId) ||
          (a.role || '') !== row.role ||
          a.paused ||
          a.spaceIds.length !== 1 ||
          a.spaceIds[0] !== space.id))
    )
  })
  const connected = drafts.filter((row) => actor[row.id]?.online && !actor[row.id].paused).length
  const names = drafts.map((row) => row.name.trim()).filter(Boolean)
  const duplicate =
    new Set(names).size !== names.length ||
    drafts.some(
      (row) =>
        !row.id && row.name.trim() && agents.some((a) => a.local && !a.sample && a.name === row.name.trim()),
    )
  const update = (key, patch) =>
    setDrafts((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)))
  const manual = () =>
    open('addAgent', {
      spaceId: space.id,
      manual: true,
      client: 'Other',
      pluginId: (manualHosts.find((c) => c.id === 'config') || manualHosts[0])?.id,
    })
  const add = () => {
    const row = blankSession(terminals.find((c) => c.id === drafts.at(-1).pluginId) || terminals[0])
    setDrafts((rows) => [...rows, row])
    requestAnimationFrame(() => inputRefs.current.get(row.key)?.focus())
  }
  // Create each identity just before its own two native confirmations. Stop
  // at the first cancellation/error; retry must reuse the reserved identity.
  const launch = async () => {
    if (locked || offline || !canLaunch || duplicate || stale || names.length !== drafts.length) return
    try {
      for (const row of pending) {
        setWorking(row.key)
        let id = row.id
        if (!id) {
          const name = row.name.trim(),
            role = row.role.trim()
          await run(
            'addAgent',
            { name, role, host: row.host, pluginId: row.pluginId, spaceIds: [space.id] },
            (result) => {
              id = result.id
              update(row.key, { id, name, role, team: expectedTeam })
            },
            true,
          )
          if (!id) break
        }
        let launched = false
        await run(
          'launchAgent',
          {
            id,
            resume: false,
            expectedTeam,
            expectedSession: {
              name: row.name.trim(),
              role: row.role.trim(),
              host: row.host,
              spaceId: space.id,
            },
          },
          (result) => {
            launched = result.started
            update(row.key, { started: launched })
          },
          true,
        )
        if (!launched) break
      }
    } finally {
      setWorking(null)
    }
  }
  if (!terminal)
    return (
      <Modal title="接入本机会话" icon={Laptop} className="sessionPicker">
        <div className="modalBody">
          {modes}
          <div className="row sessionTarget">
            <span className="ell" title={project.name}>
              {project.name}
            </span>
            <ChevronRight size={14} />
            {opening || locked || resumeTransfer ? (
              <b className="ell">{space.name}</b>
            ) : (
              <SpacePicker spaces={spaces} value={space.id} onChange={pick} />
            )}
          </div>
          <div className="hostChoices">
            {!!discoverable.length && (
              <section>
                <Monitor size={19} />
                <div>
                  <strong>在 Agent 中新建</strong>
                  <p>
                    {canOpenChat
                      ? '打开应用后，在新对话里发出第一条消息。切回来，勾选要加入的会话。'
                      : '在 ' +
                        discoverable.map((c) => c.label).join(' 或 ') +
                        ' 中新建对话，发出第一条消息后回来查找。'}
                  </p>
                  <div className="row wrap">
                    {desktops.map((desktop, index) => (
                      <button
                        type="button"
                        key={desktop.id}
                        className={index === 0 ? 'btn primary' : 'btn'}
                        disabled={locked || offline || !!opening}
                        data-desktop-action={desktop.builtin ? 'plugin-new' : undefined}
                        data-plugin-id={desktop.id}
                        data-project-id={project.id}
                        onClick={() => beginOpen(desktop)}
                      >
                        <PendingMark active={opening?.id === desktop.id} size={15}>
                          <Avatar
                            showHost
                            a={{ host: desktop.host, pluginId: desktop.id, name: desktop.label }}
                            size={15}
                            dot={false}
                          />
                        </PendingMark>
                        在 {desktop.label} {desktop.builtin ? '桌面端新建' : '新建'}
                      </button>
                    ))}
                    <button
                      type="button"
                      className={canOpenChat ? 'btn' : 'btn primary'}
                      onClick={() => findChats(false)}
                    >
                      查找已打开的会话
                    </button>
                  </div>
                  {opening && (
                    <small role="status">
                      请在系统窗口确认打开 {opening.label}。已手动打开时可直接查找。
                    </small>
                  )}
                  {failed && (
                    <small role="alert">
                      未能打开 {failed}。请手动打开 {failed}，新建对话后回来查找。
                    </small>
                  )}
                </div>
              </section>
            )}
            {canLaunch && !!terminals.length && (
              <button type="button" disabled={locked || !!opening} onClick={() => setTerminal(true)}>
                <SquareTerminal size={18} />
                <span>
                  <strong>在终端新建</strong>
                  <small>使用本机的 {terminals.map((c) => c.label).join(' 或 ')}，可一次启动多个会话。</small>
                </span>
                <ChevronRight size={15} />
              </button>
            )}
            {!!manualHosts.length && !discoverable.length && !(canLaunch && terminals.length) && (
              <button type="button" disabled={locked || !!opening} onClick={manual}>
                <Cable size={18} />
                <span>
                  <strong>手动配置 MCP</strong>
                  <small>为支持 MCP 的 Agent 生成连接配置。</small>
                </span>
                <ChevronRight size={15} />
              </button>
            )}
            {!discoverable.length && !(canLaunch && terminals.length) && !manualHosts.length && (
              <p className="hint">请先在「项目设置 → 项目接入管理」启用 Agent。</p>
            )}
          </div>
        </div>
        <div className="footer">
          <small className="grow">只有确认接入后，会话才会加入空间。</small>
          <button type="button" className="btn" onClick={close}>
            {resumeTransfer ? '返回交接' : '取消'}
          </button>
        </div>
      </Modal>
    )
  return (
    <Modal title="接入本机会话" icon={Laptop} className="sessionPicker">
      <div className="modalBody">
        {!started && !locked && modes}
        <div className="row sessionTarget">
          <span className="ell" title={project.name}>
            {project.name}
          </span>
          <ChevronRight size={14} />
          {started || locked || resumeTransfer ? (
            <b className="ell">{space.name}</b>
          ) : (
            <SpacePicker spaces={spaces} value={space.id} onChange={pick} />
          )}
        </div>
        {!canLaunch ? (
          <p className="hint">请在 Windows 桌面客户端创建并启动会话。也可以手动配置本机终端。</p>
        ) : (
          <>
            <p className="hint">
              为每项工作打开独立终端，使用已安装的命令行工具。逐个选择目录并确认启动。连接后即可协作，不会自动发送任务。
            </p>
            <ProfileAudience ids={[space.id]} />
            {drafts.map((row, i) => {
              const a = actor[row.id]
              const current = working === row.key
              return (
                <section key={row.key} className="newSession">
                  <div className="row">
                    <b>会话 {i + 1}</b>
                    {row.id ? (
                      <span>{row.host}</span>
                    ) : (
                      <div
                        className="agentModes"
                        onKeyDown={stepButtons}
                        role="group"
                        aria-label={'会话工具 ' + (i + 1)}
                      >
                        {terminals.map(({ id, host, label }) => (
                          <button
                            key={id}
                            type="button"
                            aria-pressed={row.pluginId === id}
                            disabled={locked}
                            onClick={() => update(row.key, { host, pluginId: id })}
                          >
                            <Avatar showHost a={{ host, pluginId: id, name: host }} dot={false} size={15} />
                            {label}
                          </button>
                        ))}
                      </div>
                    )}
                    <span className="grow" />
                    {drafts.length > 1 && !row.id && (
                      <IconButton
                        title={'移除会话 ' + (i + 1)}
                        disabled={locked}
                        onClick={() => {
                          clearError()
                          setDrafts((rows) => rows.filter((item) => item.key !== row.key))
                        }}
                      >
                        <X size={14} />
                      </IconButton>
                    )}
                  </div>
                  {row.id ? (
                    <>
                      <div>
                        <strong>{row.name}</strong>
                        {row.role && ' · ' + row.role}
                      </div>
                      <div className="row wrap" role="status">
                        <small className="grow">
                          {a?.connected || a?.paused
                            ? status(a)
                            : current
                              ? '等待启动确认'
                              : row.started
                                ? '已打开终端，请在终端确认工具授权'
                                : '身份已保留，尚未启动'}
                        </small>
                        {!row.started && !a?.connected && !locked && (
                          <button
                            type="button"
                            className="link"
                            onClick={() => open('binding', { id: row.id, spaceId: space.id })}
                          >
                            手动接入
                          </button>
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="publicFields">
                      <Field label="项目内名称">
                        <input
                          ref={(el) => {
                            if (el) inputRefs.current.set(row.key, el)
                            else inputRefs.current.delete(row.key)
                          }}
                          aria-label={'项目内名称 ' + (i + 1)}
                          disabled={locked}
                          maxLength={48}
                          value={row.name}
                          placeholder={i % 2 ? '邀请接口' : '邀请页面'}
                          onChange={(e) => update(row.key, { name: e.target.value })}
                        />
                      </Field>
                      <Field label="负责内容（选填）">
                        <input
                          aria-label={'负责内容 ' + (i + 1)}
                          disabled={locked}
                          maxLength={120}
                          value={row.role}
                          placeholder={i % 2 ? '验证重复接受邀请的行为' : '实现邀请确认与重试页面'}
                          onChange={(e) => update(row.key, { role: e.target.value })}
                        />
                      </Field>
                    </div>
                  )}
                </section>
              )
            })}
            {duplicate && (
              <small role="alert" className="sessionWarn">
                请为每个本机会话填写不同的名称。
              </small>
            )}
            {stale && (
              <small role="alert" className="sessionWarn">
                项目范围或会话身份已变化。请先在「项目 Agent」核对身份和参与空间，再继续启动。
              </small>
            )}
            {offline && (
              <small role="alert" className="sessionWarn">
                网关连接中断，请稍后重试。
              </small>
            )}
            {!locked && (
              <button type="button" className="link newSessionAdd" onClick={add}>
                <Plus size={14} />
                再加一个会话
              </button>
            )}
            <small role="status">
              {working
                ? '正在处理第 ' + (drafts.findIndex((row) => row.key === working) + 1) + ' 个会话'
                : started
                  ? '在线 ' +
                    connected +
                    ' / ' +
                    drafts.length +
                    ' · ' +
                    (pending.length
                      ? '已停止后续启动。点「继续启动」沿用已保留的身份，也可稍后在「项目 Agent」中打开。'
                      : connected < drafts.length
                        ? '终端打开后，请在其中确认工具授权。进入空间不影响连接。'
                        : '可以进入空间，向会话提问。')
                  : '将先创建项目身份。取消启动时会保留该身份，并停止后续操作。'}
            </small>
          </>
        )}
      </div>
      <div className="footer">
        {!started && canLaunch && (
          <button type="button" className="link" disabled={locked} onClick={() => setTerminal(false)}>
            返回选择方式
          </button>
        )}
        <span className="grow" />
        <button type="button" className="btn" disabled={locked} onClick={close}>
          {resumeTransfer ? '返回交接' : started ? '完成' : '取消'}
        </button>
        {!canLaunch ? (
          <button type="button" className="btn primary" onClick={manual}>
            手动配置
          </button>
        ) : pending.length ? (
          <button
            type="button"
            className="btn primary"
            onClick={launch}
            disabled={locked || !!offline || stale || duplicate || names.length !== drafts.length}
          >
            <PendingMark active={locked} />
            {started ? '继续启动' : '创建并启动'}
            {pending.length > 1 ? ' ' + pending.length + ' 个' : ''}
          </button>
        ) : (
          <button
            type="button"
            className="btn primary"
            disabled={locked}
            onClick={() =>
              resumeTransfer ? resumeTransfer(drafts.map((row) => row.id)) : go('room', space.id)
            }
          >
            {resumeTransfer ? '继续交接' : '进入空间'}
            <ArrowRight size={14} />
          </button>
        )}
      </div>
    </Modal>
  )
}
