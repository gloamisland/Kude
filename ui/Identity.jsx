import React, { useState, useEffect, useRef } from 'react'
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Fingerprint,
  KeyRound,
  Laptop,
  Monitor,
  Plus,
  Search,
  ShieldCheck,
  UserRound,
  X,
} from 'lucide-react'
import { useApp, Field, Footer, Modal, CopyButton, IconButton } from './kit'
import './identity.css'

// identityId is relay-authenticated. personId on older relays is only a
// display preference and cannot confer authority over a second device.
export const principalOf = (m) => m.identityId || m.id
export function uniqueMembers(members = []) {
  return Array.from(new Map(members.map((m) => [principalOf(m), m])).values())
}

export function ActivateDevice({ teamAddress }) {
  const { startProject, busy, clearError } = useApp()
  const [text, edit] = useState('')
  const [label, setLabel] = useState('')
  const [confirmed, confirm] = useState(false)
  const ref = useRef(null)
  const match =
    /^Kude (设备配对|身份恢复)\r?\n项目 ([^\r\n]+)\r?\n服务 (\S{1,1024})\r?\n(k[drh]1_[a-zA-Z0-9_-]{43})$/.exec(
      text.trim(),
    )
  const reset = match?.[1] === '身份恢复'
  const address = teamAddress(match?.[3] || '')
  const valid = match && address.url && (reset ? /^k[rh]1_/ : /^kd1_/).test(match[4])
  const ready = valid && (!reset || confirmed)
  return (
    <Modal
      title="在这台电脑上继续"
      icon={Laptop}
      onSubmit={() => {
        if (!ready || busy) return
        const data = {
          url: address.url,
          owner: '本机',
          invite: match[4],
          intent: reset ? 'recover' : 'pair',
          deviceLabel: label.trim(),
        }
        if (ref.current?.input !== JSON.stringify(data))
          ref.current = { input: JSON.stringify(data), key: crypto.randomUUID() }
        startProject('joinProject', { ...data, requestKey: ref.current.key }, 'later')
      }}
    >
      <div className="modalBody idFlow">
        <p>
          在原电脑打开「个人资料 → 我的设备 →
          添加设备」，复制配对信息。若已丢失所有设备，请使用保存的恢复信息，或联系预先指定的管理员。
        </p>
        <Field label="配对或恢复信息">
          <textarea
            className="idInput"
            rows={3}
            autoComplete="off"
            spellCheck={false}
            value={text}
            disabled={busy}
            placeholder="粘贴完整信息"
            onChange={(e) => {
              clearError()
              edit(e.target.value)
              confirm(false)
            }}
          />
        </Field>
        {text && !valid && (
          <p role="alert" className="alert">
            {address.error || '请粘贴完整的配对或恢复信息。同事发来的邀请请用「加入项目」。'}
          </p>
        )}
        {valid && (
          <>
            <div className="idSummary">
              <b>{match[2]}</b>
              <bdi>{address.url}</bdi>
              <small>请核对服务地址。仅恢复项目身份和权限，不复制聊天、文件或会话。</small>
            </div>
            <Field label="这台设备的名称（选填）">
              <input
                value={label}
                placeholder="例如，办公笔记本"
                maxLength={40}
                onChange={(e) => setLabel(e.target.value)}
              />
            </Field>
            {reset && (
              <label className="check">
                <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />
                确认恢复。此项目的其他设备将全部下线，原恢复密钥立即失效。
              </label>
            )}
          </>
        )}
      </div>
      <Footer label={reset ? '恢复身份' : '关联此设备'} danger={reset} disabled={!ready} />
    </Modal>
  )
}

export function Devices({ me, back }) {
  const { project, relay, busy, offline, run, request, toast, clearError } = useApp()
  const list = relay.members.filter((m) => principalOf(m) === principalOf(me))
  const [step, move] = useState(null)
  const [issued, show] = useState(null)
  const [codes, setCodes] = useState({})
  const [now, tick] = useState(Date.now())
  const ready = relay.status === 'online' && !busy && !offline
  const revision = useRef(0)
  const act = (mode, data, done) => {
    revision.current++
    return run('identity', { memberId: me.id, mode, ...data }, done, true)
  }
  const [statusError, setStatusError] = useState(false)
  const [retry, reload] = useState(0)
  const deviceSet = JSON.stringify([me.id, me.isAdmin, ...list.map((m) => m.id).sort()])
  useEffect(() => {
    if (relay.status !== 'online' || offline) return
    // Background refresh must not lock the dialog or overwrite a newer action.
    const version = ++revision.current
    setStatusError(false)
    request('identity', { memberId: me.id, mode: 'status' })
      .then((v) => {
        if (revision.current !== version) return
        setCodes(v)
        tick(Date.now())
        show((old) => {
          if (!old || old.expires === v[old.kind]) return old
          if (old.kind === 'pair' && list.some((m) => !old.ids.includes(m.id)))
            return { ...old, code: null, completed: true }
          return null
        })
      })
      .catch(() => {
        if (revision.current === version) setStatusError(true)
      })
    return () => {
      revision.current++
    }
  }, [deviceSet, request, offline, relay.status, retry])
  useEffect(() => {
    if (!issued && !codes.pair && !codes.recover) return
    const timer = setInterval(() => tick(Date.now()), issued ? 1000 : 15000)
    return () => clearInterval(timer)
  }, [issued, codes.pair, codes.recover])
  const reset = step === 'recover'
  const target = list.find((m) => m.id === step)
  const date = (ms) => new Date(ms).toLocaleDateString()
  const packet =
    issued &&
    [
      'Kude ' + (reset ? '身份恢复' : '设备配对'),
      '项目 ' + project.name,
      '服务 ' + relay.url,
      issued.code,
    ].join('\n')
  const completed = issued && !reset && (issued.completed || list.some((m) => !issued.ids.includes(m.id)))
  const leave = () => {
    move(null)
    show(null)
    clearError()
  }
  const cancel = (kind) =>
    act(kind === 'pair' ? 'cancelPair' : 'cancelRecovery', {}, () => {
      setCodes({ ...codes, [kind]: null })
      leave()
      toast(kind === 'pair' ? '配对码已撤销' : '恢复密钥已撤销')
    })
  return (
    <Modal title="我的设备" icon={Monitor} className="memberCard devicePanel">
      <div className="modalBody idFlow">
        <div className="row">
          <button type="button" className="link" disabled={busy} onClick={step ? leave : back}>
            返回{step ? '设备列表' : '个人资料'}
          </button>
          <bdi className="ell idProject">{project.name}</bdi>
        </div>
        {!ready && !busy && <p role="status">团队服务离线，连接后可管理设备。</p>}
        {statusError && ready && (
          <p role="status">
            无法查看配对码和恢复密钥的状态。
            <button type="button" className="link" onClick={() => reload((n) => n + 1)}>
              重试
            </button>
          </p>
        )}
        {!step ? (
          <>
            <div className="idList">
              {list.map((m) => (
                <div className="idRow" key={m.id}>
                  <span className="idGlyph">
                    <Monitor size={17} />
                  </span>
                  <span>
                    <b>{m.deviceLabel || (m.id === me.id ? '这台电脑' : '其他电脑')}</b>
                    <small>设备编号 · {m.id.slice(-8)}</small>
                  </span>
                  <small className={'connState ' + (m.gatewayOnline ? 'active' : 'away')}>
                    <i />
                    {m.id === me.id ? '本机' : m.gatewayOnline ? '在线' : '离线'}
                  </small>
                  {m.id !== me.id && (
                    <button className="link" type="button" disabled={!ready} onClick={() => move(m.id)}>
                      移除
                    </button>
                  )}
                </div>
              ))}
            </div>
            <div className="idList">
              <button type="button" className="idRow" disabled={!ready} onClick={() => move('pair')}>
                <span className="idGlyph">
                  <Plus size={17} />
                </span>
                <span>
                  <b>添加设备</b>
                  <small>在另一台电脑使用同一项目身份</small>
                </span>
                <ChevronRight size={15} />
              </button>
              <button type="button" className="idRow" disabled={!ready} onClick={() => move('recover')}>
                <span className="idGlyph">
                  <KeyRound size={17} />
                </span>
                <span>
                  <b>身份恢复</b>
                  <small>
                    {codes.recover > now
                      ? '已有密钥 · 有效至 ' + date(codes.recover)
                      : '备份密钥，以便丢失设备后找回身份'}
                  </small>
                </span>
                <ChevronRight size={15} />
              </button>
            </div>
            <RecoveryContact me={me} act={act} ready={ready} />
            {codes.pair > now && (
              <button className="link" type="button" disabled={!ready} onClick={() => cancel('pair')}>
                撤销未使用的配对码
              </button>
            )}
          </>
        ) : target ? (
          <>
            <h3>移除「{target.deviceLabel || target.id.slice(-8)}」？</h3>
            <p>
              这台设备将退出本项目，已保存的副本仍在设备上。配对码和恢复密钥会失效，请重新备份。
              {me.isAdmin && '未使用的项目邀请也会撤销。'}
            </p>
            <button
              className="btn danger"
              type="button"
              disabled={!ready}
              onClick={() =>
                act('removeDevice', { targetId: target.id, identityId: me.identityId }, () => {
                  setCodes({})
                  leave()
                  toast('已移除设备')
                })
              }
            >
              确认移除
            </button>
          </>
        ) : !reset && step !== 'pair' ? (
          <p>该设备已移除。</p>
        ) : completed ? (
          <p role="status">设备已关联。可返回设备列表查看。</p>
        ) : (
          <>
            <h3>{reset ? '备份项目身份' : '添加另一台电脑'}</h3>
            <p>
              {reset
                ? '恢复密钥只显示一次，有效期一年。请保存在这台电脑以外的安全位置。使用后，其他设备将退出此项目。'
                : '在新电脑的欢迎页选择「关联已有设备」，粘贴配对信息。配对码 5 分钟内有效，只能使用一次。'}
            </p>
            <div className="idSummary">
              <b className="row">
                <ShieldCheck size={15} />
                {me.owner} · {me.isAdmin ? '管理员' : '项目成员'}
              </b>
              <small>
                持有完整信息的人可以使用你的{me.isAdmin ? '管理员' : ''}身份和空间权限。请勿发给同事。
              </small>
              {relay.url && /^(?:http|ws)s?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])[:/]/.test(relay.url) && (
                <small>当前中继地址仅供本机使用，其他电脑无法通过此地址连接。</small>
              )}
            </div>
            {issued && issued.expires > now ? (
              <>
                <code className="idPacket" tabIndex="0">
                  {packet}
                </code>
                <small role="status">
                  {reset
                    ? '有效至 ' + date(issued.expires)
                    : '剩余 ' + Math.ceil((issued.expires - now) / 1000) + ' 秒'}
                </small>
                <div className="row wrap">
                  <CopyButton labelled title={reset ? '复制恢复信息' : '复制配对信息'} text={packet} />
                  <button type="button" className="btn" onClick={leave}>
                    完成
                  </button>
                </div>
              </>
            ) : (
              <>
                {issued && <p role="status">{reset ? '恢复密钥' : '配对码'}已过期，请重新生成。</p>}
                {codes[step] > now && <small>生成后，原{reset ? '恢复密钥' : '配对码'}立即失效。</small>}
                <button
                  type="button"
                  className="btn primary"
                  disabled={!ready}
                  onClick={() =>
                    act(step, { confirmAdmin: me.isAdmin }, (v) => {
                      tick(Date.now())
                      show({ ...v, kind: step, ids: list.map((m) => m.id) })
                      setCodes({ ...codes, [step]: v.expires })
                    })
                  }
                >
                  {reset ? '生成恢复密钥' : '生成配对码'}
                </button>
              </>
            )}
            {codes[step] > now && (
              <button type="button" className="link" disabled={!ready} onClick={() => cancel(step)}>
                撤销{reset ? '恢复密钥' : '配对码'}
              </button>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}

function RecoveryContact({ me, act, ready }) {
  const { relay, toast } = useApp()
  const contacts = uniqueMembers(relay.members).filter((m) => m.isAdmin && m.identityId !== me.identityId)
  const current = contacts.find((m) => m.identityId === me.guardian)
  const [selected, select] = useState('')
  const chosen = contacts.find((m) => m.identityId === selected)
  if (!contacts.length) return null
  return (
    <details className="idContact">
      <summary>恢复联系人 · {current?.owner || '未设置'}</summary>
      <p>
        若丢失所有设备和密钥，指定的管理员可以为你生成一次性恢复信息。对方也能凭此接管你的身份，请只选择你信任的人。
      </p>
      {current ? (
        <>
          <b>
            {current.owner} · {current.identityId.slice(-8)}
          </b>
          <button
            className="btn sm"
            type="button"
            disabled={!ready}
            onClick={() =>
              act('untrust', {}, () => {
                select('')
                toast('已取消委托，协助恢复码已失效')
              })
            }
          >
            取消委托
          </button>
        </>
      ) : (
        <>
          {contacts.map((m) => (
            <label className="row" key={m.id}>
              <input
                name="guardian"
                type="radio"
                checked={selected === m.identityId}
                onChange={() => select(m.identityId)}
              />
              {m.owner} · {m.identityId.slice(-8)}
            </label>
          ))}
          <button
            type="button"
            className="btn"
            disabled={!ready || !chosen}
            onClick={() =>
              act('trust', { targetId: chosen.id, identityId: chosen.identityId }, () =>
                toast('已设置恢复联系人'),
              )
            }
          >
            确认委托
          </button>
        </>
      )}
      <small>任一方角色变化或恢复身份后，需要重新设置。</small>
    </details>
  )
}

export function AssistRecovery() {
  const { modal, project, relay, run, busy, close } = useApp()
  const [packet, show] = useState(null)
  const [checked, check] = useState(false)
  const m = relay.members.find((d) => d.id === modal.id && d.identityId === modal.identityId && d.canAssist)
  useEffect(() => {
    if (!packet) return
    const timeout = setTimeout(() => show(null), Math.max(0, packet.expires - Date.now()))
    return () => clearTimeout(timeout)
  }, [packet])
  const live = m && relay.admin && relay.status === 'online'
  const submit = () =>
    live &&
    checked &&
    !packet &&
    !busy &&
    run(
      'identity',
      { memberId: relay.memberId, mode: 'assist', targetId: m.id, identityId: m.identityId },
      (result) => {
        show(result)
        check(false)
      },
      true,
    )
  const text =
    packet && ['Kude 身份恢复', '项目 ' + project.name, '服务 ' + relay.url, packet.code].join('\n')
  return (
    <Modal title="协助恢复身份" icon={KeyRound} onSubmit={submit}>
      <div className="modalBody idFlow">
        {live ? (
          <>
            <b>
              {m.owner} · {m.identityId.slice(-8)}
            </b>
            {packet ? (
              <>
                <p>请私下发送给本人，5 分钟内可使用一次。在新电脑上打开「关联已有设备」，粘贴完整信息。</p>
                <code className="idPacket">{text}</code>
                <CopyButton labelled title="复制恢复信息" text={text} />
                <button type="button" className="btn" onClick={close}>
                  完成
                </button>
              </>
            ) : (
              <>
                <p>对方已指定你协助恢复。使用后，此人原来的设备和密钥都会失效，成员权限将在新电脑上恢复。</p>
                <label className="check">
                  <input type="checkbox" checked={checked} onChange={(e) => check(e.target.checked)} />
                  我已通过其他方式核实本人和恢复请求
                </label>
              </>
            )}
          </>
        ) : (
          <p>委托已失效或项目已离线。</p>
        )}
      </div>
      {(!packet || !live) && <Footer label="生成一次性恢复信息" disabled={!checked || !live} />}
    </Modal>
  )
}

export function IdentityConfirm() {
  const { modal, relay, run, close, toast } = useApp()
  const { id, identityId, mode } = modal
  const m = relay.members.find((x) => x.id === id && x.identityId === identityId)
  const labels = { promote: '设为管理员', demote: '取消管理员权限', removeDevice: '移除设备' }
  const live = m && relay.admin && relay.status === 'online' && m.isAdmin === (mode === 'demote')
  const remove = mode === 'removeDevice'
  const body = {
    promote: '该成员的所有设备将获得管理权限，原配对码、恢复密钥和恢复委托会失效。请提醒对方重新备份。',
    demote: '此成员在所有设备上都将失去管理权限。相关恢复委托和未使用的项目邀请将全部撤销。',
    removeDevice: '只退出所选设备，其他设备仍可协作。该成员需要重新备份恢复密钥。',
  }
  return (
    <Modal
      icon={UserRound}
      title={labels[mode] + '？'}
      onSubmit={() =>
        live &&
        run('identity', { memberId: relay.memberId, mode, targetId: id, identityId }, () => {
          close()
          toast('已更新项目成员')
        })
      }
    >
      <div className="modalBody idFlow">
        {live ? (
          <>
            <div className="idSummary">
              <b>
                {m.owner} · {remove ? m.deviceLabel || id.slice(-8) : identityId.slice(-8)}
              </b>
              <small>
                {remove
                  ? '设备编号 ' + id.slice(-8)
                  : relay.members.filter((x) => x.identityId === identityId).length + ' 台设备'}
              </small>
            </div>
            <p>{body[mode]}</p>
          </>
        ) : (
          <p role="status">成员或权限已变化，请回到项目设置重新核对。</p>
        )}
      </div>
      <Footer label={labels[mode]} danger={mode !== 'promote'} disabled={!live} />
    </Modal>
  )
}

const protectionLabels = {
  ready: '已加密 · 未核对',
  verified: '已核对',
  unverified: '待核对 · 已暂停',
  changed: '密钥变更 · 已暂停',
  unsupported: '请对方升级 Kude',
  offline: '离线',
}
const groupPrint = (value) =>
  value
    ?.toUpperCase()
    .match(/.{1,8}/g)
    ?.join(' ')

export function VerifyRecipient() {
  const { modal, open, relay, close, err } = useApp()
  const back = () => (modal.back ? open('delivery', modal.back) : close())
  const device = relay.members?.find((m) => m.id === modal.peer)
  return (
    <Modal title="核对设备指纹" icon={ShieldCheck} className="verifyDevice" onClose={back}>
      <div className="modalBody idFlow">
        <button className="link row" type="button" onClick={back}>
          <ArrowLeft size={14} />
          {modal.back ? '返回投递详情' : '返回编辑'}
        </button>
        {err && (
          <p className="alert error" role="alert">
            {err}
          </p>
        )}
        {device?.gatewayOnline && relay.status === 'online' ? (
          <DeviceProtection focus={modal.peer} done={back} />
        ) : (
          <p role="status">设备已离线或不在当前项目，请返回查看收件人状态。</p>
        )}
      </div>
    </Modal>
  )
}
export function DeviceProtection({ focus, done }) {
  const { relay, busy, run, toast } = useApp()
  const [selected, choose] = useState(focus || '')
  const [input, edit] = useState('')
  const [policy, ask] = useState(null)
  const [filter, setFilter] = useState('')
  const members = relay.members || []
  const me = members.find((m) => m.id === relay.memberId)
  if (!me?.fingerprint || relay.replaced || relay.status === 'unauthorized') return null
  const live = relay.status === 'online'
  const strict = me.requireVerified
  const peers = members.filter((m) => m !== me && (!focus || m.id === focus))
  const needsAttention = (m) =>
    live && m.gatewayOnline && ['unverified', 'changed', 'unsupported'].includes(m.protection)
  const blocked = peers.filter(needsAttention).length
  const searchable = !focus && (peers.length > 5 || !!filter)
  const results = peers.filter((m) =>
    [m.owner, m.deviceLabel || '电脑', m.id, m.identityId].some((v) =>
      v?.toLowerCase().includes(filter.trim().toLowerCase()),
    ),
  )
  // Don't reorder rows during verification. A second click must not hit another device.
  const select = (id) => {
    choose(id)
    edit('')
    ask(null)
  }
  const check = input.replace(/\s/g, '').toLowerCase()
  const otherDevice = check && members.find((m) => m.fingerprint === check)
  const feedback = (matched) => {
    if (matched)
      return strict ? '指纹一致。确认后会自动发送等待中的消息。' : '指纹一致。确认后将此设备标为已核对。'
    if (otherDevice === me) return '这是本机指纹，请粘贴对方的指纹。'
    if (otherDevice) return '这是另一台设备的指纹，请确认选择的设备。'
    if (check.length < 64) return '指纹不完整，请复制全部 64 个字符。'
    return '指纹不一致，请与设备主人核对。'
  }
  const submit = (d, message) =>
    run('deviceTrust', { memberId: me.id, ...d }, () => {
      select('')
      toast(message)
      done?.()
    })
  const Wrapper = focus ? 'div' : 'details'
  return (
    <Wrapper
      className="deviceSecurity"
      onToggle={(e) => {
        if (!e.currentTarget.open) {
          select('')
          setFilter('')
        }
      }}
    >
      {!focus && (
        <summary className="prefLine">
          <span className="prefLabel">
            <ShieldCheck size={15} />
            消息保护
          </span>
          <span className={'grow protectionState' + (blocked ? ' pendingTrust' : '')}>
            {live && (blocked ? <CircleAlert size={14} /> : <CircleCheck size={14} />)}
            {!live
              ? '离线'
              : blocked
                ? blocked + ' 台设备暂停收发'
                : strict
                  ? '仅收发已核对设备的消息'
                  : '端到端加密'}
          </span>
          <ChevronDown size={15} />
        </summary>
      )}
      <div className="securityBody">
        {!focus && <p>消息、附件和回执在发送前加密。中继仍可见成员名单、空间和收发地址。</p>}
        <div className="idSummary">
          <div className="row">
            <Fingerprint size={16} />
            <b className="grow">本机指纹</b>
            <CopyButton title="复制本机指纹" text={me.fingerprint} />
          </div>
          <code dir="ltr">{groupPrint(me.fingerprint)}</code>
          <small>
            请通过电话或其他可信渠道交换指纹。
            {focus
              ? '对方可以在「项目设置 → 消息保护」找到自己的指纹。'
              : '首次连接会记住对方的密钥，密钥变化会自动暂停收发。'}
          </small>
        </div>
        {searchable && (
          <div className="searchbox trustSearch">
            <Search size={15} />
            <input
              aria-label="搜索设备"
              placeholder="搜索成员、设备或编号"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value)
                select('')
              }}
            />
            {filter && (
              <IconButton
                title="清空搜索"
                onClick={() => {
                  setFilter('')
                  select('')
                }}
              >
                <X size={14} />
              </IconButton>
            )}
          </div>
        )}
        {!peers.length && !focus && <p>其他设备加入项目后，你可以在这里核对它们的指纹。</p>}
        {filter && !results.length && <p role="status">没找到匹配的设备，请检查成员名称或编号。</p>}
        {results.length > 0 && (
          <div className="idList">
            {results.map((m) => {
              const active = live && m.gatewayOnline
              const actionable = active && ['ready', 'unverified', 'verified'].includes(m.protection)
              const matched = check && check === m.fingerprint
              const opened = selected === m.id && actionable
              return (
                <div key={m.id} className="trustRow">
                  <div className="idRow">
                    <span className="idGlyph">
                      <Monitor size={16} />
                    </span>
                    <span>
                      <b>
                        {m.owner} · {m.deviceLabel || '电脑'}
                      </b>
                      <small>
                        设备 {m.id.slice(-8)}
                        <span
                          className={
                            'trustStatus ' + (needsAttention(m) ? 'warn' : active ? m.protection : '')
                          }
                        >
                          {active ? protectionLabels[m.protection] : live ? '离线' : '未同步'}
                        </span>
                      </small>
                    </span>
                    {!focus && actionable && (
                      <button
                        type="button"
                        className="btn sm"
                        aria-expanded={opened}
                        onClick={() => select(opened ? '' : m.id)}
                      >
                        {opened ? '收起' : m.protection === 'verified' ? '查看指纹' : '核对指纹'}
                      </button>
                    )}
                  </div>
                  {active && m.protection === 'changed' && (
                    <p>已保留待发消息。请向本人确认设备变更，移除旧设备后重新关联。不会自动信任新密钥。</p>
                  )}
                  {opened && (
                    <div className="fingerCheck">
                      {m.protection === 'verified' ? (
                        <>
                          <code>{groupPrint(m.fingerprint)}</code>
                          {!focus && (
                            <>
                              <small>
                                {strict
                                  ? '撤销核对会暂停与这台设备收发消息，直到重新核对。'
                                  : '撤销核对只移除已核对标记，仍会记住密钥并加密收发。'}
                              </small>
                              <button
                                type="button"
                                className="btn sm"
                                disabled={busy}
                                onClick={() =>
                                  submit(
                                    { mode: 'unverify', peer: m.id, fingerprint: m.fingerprint },
                                    '已撤销核对',
                                  )
                                }
                              >
                                撤销核对
                              </button>
                            </>
                          )}
                        </>
                      ) : (
                        <>
                          <label>
                            粘贴对方的设备指纹
                            <textarea
                              spellCheck={false}
                              rows={2}
                              maxLength={120}
                              value={input}
                              onChange={(e) => edit(e.target.value)}
                              autoComplete="off"
                            />
                          </label>
                          {check && (
                            <small role="status" className={matched ? 'matched' : 'mismatch'}>
                              {matched ? <CircleCheck size={15} /> : <CircleAlert size={15} />}
                              {feedback(matched)}
                            </small>
                          )}
                          <button
                            type="button"
                            className="btn primary sm"
                            disabled={busy || !matched}
                            onClick={() =>
                              submit({ mode: 'verify', peer: m.id, fingerprint: check }, '已核对此设备')
                            }
                          >
                            确认一致
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {!focus && (
          <div className="trustPolicy">
            <div>
              <b>只与已核对的设备收发</b>
              <small id="trustScope">仅对此项目和本机生效。未核对前暂停收发，核对后自动补发。</small>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="只与已核对的设备收发"
              aria-describedby="trustScope"
              aria-checked={strict}
              className="trustToggle"
              disabled={!live || busy}
              onClick={() => {
                select('')
                ask(!strict)
              }}
            >
              <span />
            </button>
          </div>
        )}
        {policy !== null && policy !== strict && (
          <div className="idSummary">
            <b>{policy ? '暂停与未核对设备的通信？' : '恢复与未核对设备的通信？'}</b>
            <small>
              {policy
                ? '待发消息留在本机，核对指纹后自动继续。'
                : '已记住且密钥未变的设备可以收发加密消息，包括排队中的消息。'}
            </small>
            <div className="row wrap">
              <button className="btn sm" type="button" onClick={() => ask(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn primary sm"
                disabled={busy || !live}
                onClick={() => submit({ mode: 'policy', strict: policy }, '消息保护设置已更新')}
              >
                {policy ? '确认开启' : '确认关闭'}
              </button>
            </div>
          </div>
        )}
      </div>
    </Wrapper>
  )
}
