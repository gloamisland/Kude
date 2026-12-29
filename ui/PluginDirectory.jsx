import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  FileJson,
  FileUp,
  Plug,
  Puzzle,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import { connectionOptions, pluginForAgent, validateManifest } from '../gateway/plugins.mjs'
import { Field, Modal, useApp } from './kit'
import { useDesktop } from './DesktopControls'
import './plugins.css'

const example = JSON.stringify(
  {
    schemaVersion: 1,
    id: 'my-editor',
    label: '我的编辑器',
    format: 'config',
    hint: '请将 JSON 加到该会话专用的 MCP 配置。',
  },
  null,
  2,
)

const formats = { config: '通用 JSON', hermes: 'Hermes YAML', deepseek: 'DeepSeek Harness YAML' }

function ImportPlugin({ back, added }) {
  const { run, busy, offline, allPlugins, clearError } = useApp()
  const [text, setText] = useState('')
  const [fileError, failed] = useState('')
  const file = useRef(null)
  const generation = useRef(0)
  useEffect(
    () => () => {
      generation.current++
    },
    [],
  )
  const change = (value) => {
    generation.current++
    clearError()
    failed('')
    setText(value)
  }
  const read = async (e) => {
    const source = e.target.files?.[0]
    e.target.value = ''
    if (!source) return
    change('')
    if (source.size > 16384) return failed('请选择 16 KiB 以内的 JSON 声明文件。')
    const n = generation.current
    try {
      const body = await source.text()
      if (generation.current === n) {
        if (body.trim()) change(body)
        else failed('文件为空，请重新选择。')
      }
    } catch {
      if (generation.current === n) failed('无法读取文件，请重新选择或粘贴 JSON。')
    }
  }
  let manifest,
    error = fileError
  if (text.trim()) {
    try {
      const item = validateManifest(JSON.parse(text))
      if (
        allPlugins.some(
          (p) =>
            p.id === item.id ||
            [p.label, p.client].some((s) => s?.toLowerCase() === item.label.toLowerCase()),
        )
      )
        error = '名称或标识已存在，请改用其他名称或标识。'
      else manifest = item
    } catch (e) {
      error = e instanceof SyntaxError ? 'JSON 格式有误，请检查引号、逗号和括号。' : e.message
    }
  }
  return (
    <Modal
      title="导入配置插件"
      icon={FileJson}
      className="pluginImport"
      onSubmit={() => {
        if (manifest && !busy && !offline) run('addPlugin', { manifest }, () => added(manifest))
      }}
    >
      <div className="modalBody">
        <p>
          为常用客户端添加一个本机 MCP
          配置入口。只保存名称、标识、格式和说明。请勿粘贴实际接入配置、密钥或命令。
        </p>
        <div className="row wrap">
          <button className="btn sm" type="button" disabled={busy} onClick={() => file.current.click()}>
            <FileUp size={14} />
            选择 JSON 文件
          </button>
          <button
            type="button"
            className="link"
            disabled={busy || !!text.trim()}
            onClick={() => change(example)}
          >
            填入示例
          </button>
        </div>
        <Field label="插件声明（JSON）" hint="format 可选 config（通用 JSON） 或 deepseek（YAML）。">
          <textarea
            autoFocus
            rows={8}
            disabled={busy}
            placeholder={example}
            spellCheck={false}
            value={text}
            onChange={(e) => change(e.target.value)}
            aria-invalid={!!error}
            aria-label="插件声明（JSON）"
          />
        </Field>
        <input ref={file} type="file" hidden accept=".json,application/json" onChange={read} />
        {error && (
          <p role="alert" className="alert error">
            {error}
          </p>
        )}
        {manifest && (
          <div className="pluginPreview" role="status">
            <bdi>{manifest.label}</bdi> · {formats[manifest.format]}
            <small>仅生成配置，不执行代码，不增加自动收信能力。</small>
          </div>
        )}
      </div>
      <div className="footer">
        <button type="button" className="btn" disabled={busy} onClick={back}>
          <ArrowLeft size={14} />
          返回
        </button>
        <span className="grow" />
        <button type="submit" className="btn primary" disabled={busy || !!offline || !manifest}>
          导入并启用
        </button>
      </div>
    </Modal>
  )
}

function HostExtension({ id, label }) {
  const [state, set] = useState({})
  const [confirm, ask] = useState(false)
  useEffect(() => {
    function result({ detail }) {
      if (detail.pluginId !== id) return
      if (detail.pending || detail.error || detail.state === 'folder') {
        set((prev) => ({ ...prev, pending: !!detail.pending, action: detail.action, error: detail.error }))
      } else set(detail)
      if (!detail.pending) ask(false)
    }
    window.addEventListener('workspace:extension', result)
    window.dispatchEvent(new CustomEvent('workspace:extension-query', { detail: id }))
    return () => window.removeEventListener('workspace:extension', result)
  }, [id])
  const action = (name) => ({
    'data-plugin-id': id,
    'data-desktop-action': 'extension-' + name,
    disabled: !!state.pending,
  })
  const update = state.state === 'update'
  const manual = state.state === 'manual'
  const title = state.pending
    ? state.action === 'extension-install'
      ? '正在安装…'
      : state.action === 'extension-folder'
        ? '正在准备文件…'
        : '正在检查…'
    : {
        installed: '已安装 · v' + state.version,
        disabled: '已停用 · v' + state.version,
        absent: '未安装',
        update: '可更新 · v' + state.version + ' → v' + state.available,
        manual: '在原应用安装',
        init: '请先打开桌面版',
        repair: '扩展文件缺失',
      }[state.state] || '尚未核实'
  const hint =
    id === 'deepseek' && (manual || state.action === 'extension-folder')
      ? '打开扩展文件夹，在 Harness 的插件页选择从本地目录安装，选中包含 package.json 的这个文件夹。'
      : state.state === 'init'
        ? '请启动一次 Harness 桌面版，完成初始化后退出，再点重新检查。'
        : manual || state.action === 'extension-folder'
          ? '将扩展文件夹作为本地插件源添加到原应用，选择 Kude。'
          : state.state === 'disabled'
            ? '请在原应用的插件列表启用 Kude。'
            : state.state === 'installed'
              ? '在原应用重载插件或重新打开会话，然后在 Kude 选择要接入的会话。'
              : id === 'deepseek'
                ? '请先完全退出 Harness 桌面版，安装后重新打开。'
                : '安装在本机当前用户的插件列表。接入会话仍需你在项目里选择。'
  return (
    <div className="hostExtension">
      <div className="row wrap">
        <strong>{label} 扩展</strong>
        <span className="grow" role="status">
          {title}
        </span>
        {!confirm && !manual && (state.state === 'absent' || state.state === 'repair' || update) && (
          <button type="button" className="btn sm primary" disabled={state.pending} onClick={() => ask(true)}>
            {update ? '更新扩展' : state.state === 'repair' ? '修复扩展' : '安装扩展'}
          </button>
        )}
        {!confirm && (
          <button type="button" className="btn sm" {...action('folder')}>
            打开扩展文件夹
          </button>
        )}
        {!confirm && (
          <button type="button" className="link" {...action('check')}>
            重新检查
          </button>
        )}
      </div>
      {confirm ? (
        <>
          <p>
            {id === 'deepseek' ? (
              '通过 Harness 自带的插件管理器安装到本机桌面配置。已有同名扩展时将替换其链接。请先完全退出 Harness。'
            ) : (
              <>
                将通过 {label} 添加本地插件源 kude-local，{update ? '更新' : '安装'}当前用户的 Kude
                扩展，对此用户的所有工作区生效。
              </>
            )}
            {id === 'claude' && '启用后，Kude 的读取、提问和回复工具默认免逐次确认，原应用的明确限制仍有效。'}
          </p>
          <div className="row">
            <button type="button" className="btn sm" disabled={state.pending} onClick={() => ask(false)}>
              取消
            </button>
            <button type="button" className="btn sm primary" {...action('install')}>
              {update ? '确认更新' : '确认安装'}
            </button>
          </div>
        </>
      ) : (
        <p>{hint}</p>
      )}
      {state.error && (
        <p className="alert error" role="alert">
          {state.error}
        </p>
      )}
    </div>
  )
}

function PluginRow({ plugin, enabled, linked, expanded, expand, remove }) {
  const { busy, offline, open, run, toast, canLaunch, canInstallDrivers, go } = useApp()
  const { desktopPlugins, version } = useDesktop()
  const [confirm, setConfirm] = useState(false)
  const row = useRef(null)
  useEffect(() => {
    if (!expanded) return
    // Wait for the dialog to be mounted before revealing a newly imported row.
    const frame = requestAnimationFrame(() => row.current?.scrollIntoView({ block: 'nearest' }))
    return () => cancelAnimationFrame(frame)
  }, [expanded, confirm])
  const { id, hint, builtin, capabilities } = plugin
  const label = plugin.client || plugin.label
  const has = (flag) => capabilities.includes(flag)
  const fixed = id === 'config'
  const reason = fixed ? '通用 MCP 配置始终可用' : linked ? '已有关联的本机身份，请先在项目 Agent 中核对' : ''
  const locked = busy || !!offline
  const { desktop, terminal, discover, notify, extension } = connectionOptions(plugin, {
    desktopPlugins,
    canLaunch,
    canInstallDrivers,
  })
  const registered = plugin.transport === 'registered'
  const localDriver = !builtin && plugin.driver
  const mode = discover ? '勾选会话' : extension ? '会话扩展' : 'MCP 配置'
  return (
    <section ref={row} className="pluginItem" data-enabled={enabled}>
      <div className="pluginGrid">
        <button
          type="button"
          className="pluginName"
          aria-expanded={expanded}
          aria-controls={expanded ? 'plugin-' + id : undefined}
          onClick={() => {
            setConfirm(false)
            expand()
          }}
        >
          <ChevronRight size={14} />
          <span>
            <bdi>{label}</bdi>
            {!builtin && <small>{registered ? '会话登记' : plugin.driver ? '本机驱动' : '本人添加'}</small>}
            {!!linked && <small>{linked} 个身份使用中</small>}
          </span>
        </button>
        <span data-col="已有会话">{mode}</span>
        <span data-col="新建入口">
          {desktop && terminal ? '桌面端 / 终端' : desktop ? '桌面端' : terminal ? '终端' : '在原应用新建'}
        </span>
        <span data-col="消息">{notify ? '可自动收信' : '按需查收'}</span>
        <div className="pluginToggle">
          {fixed ? (
            <small title={reason}>常开</small>
          ) : (
            <button
              type="button"
              role="switch"
              aria-label={label}
              aria-checked={enabled}
              disabled={locked || (!!linked && enabled)}
              title={reason || (enabled ? '在本项目停用' : '在本项目启用')}
              onClick={() =>
                run('setPlugin', { pluginId: id, enabled: !enabled }, () =>
                  toast((enabled ? '已停用 ' : '已启用 ') + label),
                )
              }
            />
          )}
        </div>
      </div>
      {expanded && (
        <div className="pluginDetail" id={'plugin-' + id}>
          {version && builtin && ['claude', 'codex', 'deepseek'].includes(id) && (
            <HostExtension id={id} label={label} />
          )}
          <p>
            {registered
              ? '在原应用中打开会话。登记后即可勾选接入，关闭会话后停止收信。'
              : localDriver
                ? '请在原应用里打开会话，再从这里查找并勾选。确认接入后，驱动才能向该会话投递协作提醒。'
                : hint}
          </p>
          {!builtin && (
            <small>
              标识 {id} · {plugin.driver ? '本机驱动 v' + plugin.version : formats[plugin.format]} ·
              说明来自本机导入的声明
            </small>
          )}
          {!builtin && plugin.driver && (
            <details
              className="driverFingerprint"
              onToggle={(e) => {
                if (e.currentTarget.open) row.current?.scrollIntoView({ block: 'nearest' })
              }}
            >
              <summary>查看安装的驱动信息</summary>
              <p>
                {registered
                  ? '使用 Kude 内置连接器，不加载外部驱动代码。'
                  : '本机代码以你的系统账号运行，可以读写文件、访问网络。'}
              </p>
              <p>
                版本 {plugin.version} · {plugin.shell} · {plugin.sessionEnv}
              </p>
              <p>{registered ? '插件声明' : 'driver.mjs'} · SHA-256</p>
              <code>{plugin.sha256}</code>
            </details>
          )}
          {reason && <small>{reason}</small>}
          {!enabled && <small>已在本项目停用。启用后即可从接入面板选择。</small>}
          {confirm ? (
            <div className="row wrap">
              <strong className="grow">
                从本项目移除「{label}」{plugin.driver ? '驱动' : '配置入口'}？
              </strong>
              <button type="button" className="btn sm" disabled={locked} onClick={() => setConfirm(false)}>
                取消
              </button>
              <button type="button" className="btn danger sm" disabled={locked || !!linked} onClick={remove}>
                确认移除
              </button>
            </div>
          ) : (
            <div className="row wrap">
              {!!linked && (
                <button type="button" className="btn sm" onClick={() => go('agents')}>
                  项目 Agent
                </button>
              )}
              {enabled && has('discover') && (
                <button type="button" className="btn sm" onClick={() => open('addAgent', { pluginId: id })}>
                  发现本机会话
                </button>
              )}
              {enabled && has('pair') && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => open('addAgent', { nativeFirst: true, pluginId: id })}
                >
                  手动配对
                </button>
              )}
              {enabled && has('mcp') && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => open('addAgent', { manual: true, pluginId: id })}
                >
                  {has('session') ? '配置会话扩展' : '配置 MCP'}
                </button>
              )}
              {!builtin && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={locked || !!linked}
                  onClick={() => setConfirm(true)}
                >
                  <Trash2 size={13} />
                  移除
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export function PluginDirectory() {
  const {
    canInstallDrivers,
    reusableDrivers = [],
    allPlugins = [],
    plugins = [],
    agents,
    project,
    open,
    busy,
    offline,
    clearError,
    run,
    toast,
  } = useApp()
  const [importing, setImporting] = useState(false)
  const [current, setCurrent] = useState(null)
  const enabled = new Set(plugins.map((p) => p.id))
  const change = (value) => {
    clearError()
    setImporting(value)
  }
  if (importing)
    return (
      <ImportPlugin
        back={() => change(false)}
        added={(item) => {
          change(false)
          setCurrent(item.id)
          toast('已添加 ' + item.label)
        }}
      />
    )
  const usage = new Map()
  for (const a of agents) {
    if (!a.local || a.sample) continue
    const plugin = pluginForAgent(a, allPlugins)
    if (plugin) usage.set(plugin.id, (usage.get(plugin.id) || 0) + 1)
  }
  return (
    <Modal title="Agent 插件" icon={Puzzle} wide className="pluginDirectory">
      <div className="modalBody">
        <div className="pluginSummary row">
          <span>当前项目</span>
          <b className="ell" title={project.name}>
            {project.name}
          </b>
          <small>
            已启用 {enabled.size} / {allPlugins.length}
          </small>
        </div>
        <p className="scopeHint">展开应用查看扩展和安装方式。右侧开关仅控制当前项目的驱动。</p>
        {canInstallDrivers && reusableDrivers.length > 0 && (
          <section className="reuseLocal">
            <h3>本机已安装，尚未加入此项目</h3>
            {reusableDrivers.map((item) => (
              <div className="row gap6" key={item.key}>
                <bdi className="ell grow" title={item.id}>
                  {item.label}
                </bdi>
                <small>v{item.version}</small>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || !!offline}
                  onClick={() =>
                    run('installDriver', { reuseKey: item.key }, (result) => {
                      if (!result.cancelled) {
                        setCurrent(result.id)
                        toast('已为当前项目启用 ' + result.label)
                      }
                    })
                  }
                >
                  在此项目启用
                </button>
              </div>
            ))}
          </section>
        )}
        <div className="pluginMatrix">
          <div className="pluginGrid pluginHead" aria-hidden="true">
            <span>客户端</span>
            <span>已有会话</span>
            <span>新建入口</span>
            <span>消息</span>
            <span>启用</span>
          </div>
          {allPlugins.map((plugin) => (
            <PluginRow
              key={plugin.id}
              plugin={plugin}
              linked={usage.get(plugin.id)}
              enabled={enabled.has(plugin.id)}
              expanded={current === plugin.id}
              expand={() => {
                clearError()
                setCurrent(current === plugin.id ? null : plugin.id)
              }}
              remove={() =>
                run('removePlugin', { pluginId: plugin.id }, () => {
                  setCurrent(null)
                  toast('已移除 ' + plugin.label)
                })
              }
            />
          ))}
        </div>
        <div className="pluginNote">
          <ShieldCheck size={15} />
          <p>
            配置插件只生成连接参数。
            {canInstallDrivers &&
              '安装时选择 plugin.json。已登记的会话使用内置连接器。自定义驱动会以你的系统账号运行，请先核实 driver.mjs。'}
          </p>
        </div>
      </div>
      <div className="footer">
        <button type="button" className="btn" disabled={busy || !!offline} onClick={() => change(true)}>
          <FileUp size={14} />
          导入配置插件
        </button>
        {canInstallDrivers && (
          <button
            type="button"
            className="btn"
            disabled={busy || !!offline}
            onClick={() =>
              run('installDriver', {}, (result) => {
                if (!result.cancelled) {
                  setCurrent(result.id)
                  toast('已安装 ' + result.label + '，可查找会话')
                } else toast('已取消安装，未添加驱动')
              })
            }
          >
            <Plug size={14} />
            安装本机驱动
          </button>
        )}
        <span className="grow" />
        <button
          type="button"
          className="btn primary"
          disabled={busy || !!offline}
          onClick={() => open('addAgent')}
        >
          接入会话
          <ArrowRight size={14} />
        </button>
      </div>
    </Modal>
  )
}
