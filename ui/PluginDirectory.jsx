import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  CheckCircle2,
  SlidersHorizontal,
  ChevronRight,
  FileJson,
  FileUp,
  Puzzle,
  Trash2,
} from 'lucide-react'
import { packagedDrivers } from '../plugins/catalog.mjs'
import { pluginForAgent, validateManifest } from '../gateway/plugins.mjs'
import { Field, HostGlyph, Modal, useApp } from './kit'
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
      title="导入 MCP 模板"
      icon={FileJson}
      className="pluginImport"
      onSubmit={() => {
        if (manifest && !busy && !offline) run('addPlugin', { manifest }, () => added(manifest))
      }}
    >
      <div className="modalBody">
        <p>在此项目中为其他工具生成 MCP 配置。请勿粘贴实际接入配置、密钥或命令。</p>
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
          添加到项目
        </button>
      </div>
    </Modal>
  )
}

function HostExtension({ id, label, desktop, extension, busy }) {
  const { hint, how, before, confirm: confirmation, permission } = extension
  const [state, set] = useState({})
  const [expanded, expand] = useState(false)
  const [confirm, ask] = useState(false)
  const region = useRef(null)
  const retry = useRef(null)
  useEffect(() => {
    if (!desktop) return
    function result({ detail }) {
      if (detail?.pluginId !== id) return
      const { pending, action, error } = detail
      if (pending || error || detail.state === 'folder') {
        set((prev) => ({ ...prev, pending: !!pending, action, error }))
      } else set(detail)
      if (!pending) {
        ask(false)
        if (error || action === 'extension-install' || action === 'extension-folder') expand(true)
      }
    }
    window.addEventListener('workspace:extension', result)
    window.dispatchEvent(new CustomEvent('workspace:extension-query', { detail: id }))
    return () => window.removeEventListener('workspace:extension', result)
  }, [desktop, id])
  useEffect(() => {
    if (!expanded && !confirm) return
    const frame = requestAnimationFrame(() => {
      if (confirm || !state.error) region.current?.scrollIntoView({ block: 'nearest' })
      if (confirm) retry.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [confirm, expanded, state.error])
  const action = (name) => ({
    'data-plugin-id': id,
    'data-desktop-action': 'extension-' + name,
    disabled: !!state.pending,
  })
  const { state: status, version, available, error, pending } = state
  const update = status === 'update'
  const installing = state.action === 'extension-install'
  const folder = state.action === 'extension-folder'
  const verb = update ? '更新' : status === 'repair' ? '修复' : '安装'
  const title = !desktop
    ? '在 Kude 桌面端安装'
    : pending
      ? installing
        ? '正在' + verb + '…'
        : folder
          ? '正在打开…'
          : '正在检查…'
      : error
        ? (installing ? verb : folder ? '打开文件夹' : '检查') + '失败'
        : {
            installed: '已安装 · v' + version,
            disabled: '已安装，已停用',
            absent: '未安装',
            update: 'v' + version + ' → v' + available,
            manual: '需要手动安装',
            init: '需先启动一次 ' + label,
            repair: '插件文件不完整',
          }[status] || '正在检查…'
  const installable = !error && (status === 'absent' || status === 'repair' || update)
  const helper = !desktop
    ? '打开 Kude 桌面端的「Agent 插件」，选择 ' + label + '。'
    : folder && !pending && !error
      ? how
      : status === 'manual'
        ? '未找到 ' + label + ' 的插件管理命令。' + how
        : status === 'init'
          ? '先打开一次 ' + label + '，完全退出后再检查。'
          : status === 'disabled'
            ? '在 ' + label + ' 的插件列表中启用 Kude。'
            : status === 'installed'
              ? hint
              : before || '安装到当前用户的 ' + label + '，供所有工作区使用。'
  return (
    <section className="hostExtension" id={'plugin-' + id} ref={region}>
      <div className="extensionLine">
        <button
          type="button"
          className="pluginName"
          aria-label={label}
          aria-describedby={'plugin-status-' + id}
          aria-expanded={expanded || confirm}
          aria-controls={'extension-' + id}
          disabled={confirm}
          onClick={() => expand(!expanded)}
        >
          <span className="hostBadge">
            <HostGlyph id={id} size={25} />
          </span>
          <span className="extensionTitle">
            <b>{label}</b>
            <span id={'plugin-status-' + id} role="status" className={error ? 'hostIssue' : ''}>
              {status === 'installed' && !pending && !error && <CheckCircle2 size={12} />}
              {title}
            </span>
          </span>
        </button>
        {!confirm && installable && (
          <button type="button" className="btn sm" disabled={pending} onClick={() => ask(true)}>
            {verb}
          </button>
        )}
        {!confirm && desktop && (error || status === 'init') && (
          <button type="button" className="btn sm" {...action('check')}>
            重新检查
          </button>
        )}
        {!confirm && !error && status === 'manual' && (
          <button type="button" className="btn sm" {...action('folder')}>
            打开插件文件夹
          </button>
        )}
        {!confirm && (
          <button
            type="button"
            tabIndex={-1}
            className="moreExtension"
            aria-label={(expanded ? '收起' : '展开') + label + ' 详情'}
            aria-expanded={expanded}
            aria-controls={'extension-' + id}
            onClick={() => expand(!expanded)}
          >
            <ChevronRight size={16} />
          </button>
        )}
      </div>
      <div id={'extension-' + id} className="extensionBody" hidden={!expanded && !confirm}>
        {confirm ? (
          <>
            <p>
              {confirmation ||
                '将向 ' +
                  label +
                  ' 添加本地插件源 kude-local。' +
                  verb +
                  '后，当前用户的所有工作区都能使用 Kude。'}
            </p>
            {permission && <p>{permission}</p>}
            <div className="row">
              <button
                ref={retry}
                type="button"
                className="btn sm"
                disabled={pending}
                onClick={() => ask(false)}
              >
                取消
              </button>
              <button type="button" className="btn sm primary" {...action('install')}>
                确认{verb}
              </button>
            </div>
          </>
        ) : (
          <>
            {error ? (
              <p role="alert" className="pluginError" aria-label={label + ' 插件'}>
                {error.startsWith(label) ? error : label + ' · ' + error}
              </p>
            ) : (
              <p>{helper}</p>
            )}
            {desktop && (
              <div className="row wrap">
                {!error && status !== 'init' && (
                  <button type="button" className="link" {...action('check')}>
                    重新检查
                  </button>
                )}
                {status !== 'manual' && (
                  <button type="button" className="link" {...action('folder')}>
                    打开插件文件夹
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  )
}

function ProcessExtension({ plugin }) {
  const { run, busy, offline } = useApp()
  const [status, setStatus] = useState(null)
  const [pending, setPending] = useState('')
  async function call(name) {
    setPending(name)
    try {
      await run(
        'manageExtension',
        { pluginId: plugin.id, method: 'extension-' + name },
        (result) => {
          if (!result.cancelled) setStatus(result.state)
        },
        true,
      )
    } finally {
      setPending('')
    }
  }
  const title = {
    missing: '未安装',
    absent: '未安装',
    repair: '需要修复',
    manual: '请在编程工具中手动安装',
    disabled: '请在编程工具中启用扩展',
    init: '请先打开 ' + plugin.label,
    installed: '已安装',
    update: '有可用更新',
    restart: '请重启 ' + plugin.label,
    unavailable: '请先安装 ' + plugin.label,
  }
  const active = status === 'installed' || status === 'update'
  const disabled = !!(pending || busy || offline)
  return (
    <section className="hostExtension">
      <div className="extensionLine">
        <div className="pluginName">
          <span className="hostBadge">
            <HostGlyph id={plugin.id} size={25} />
          </span>
          <span className="extensionTitle">
            <bdi>{plugin.label}</bdi>
            <span role="status">
              {pending
                ? { check: '正在检查…', install: '正在安装…', uninstall: '正在卸载…' }[pending]
                : title[status] || '自定义插件'}
            </span>
          </span>
        </div>
        {active && plugin.extension === 'manage' && (
          <button type="button" className="link" disabled={disabled} onClick={() => call('uninstall')}>
            卸载扩展
          </button>
        )}
        {['missing', 'absent', 'update', 'repair'].includes(status) && (
          <button type="button" className="btn sm" disabled={disabled} onClick={() => call('install')}>
            {active ? '更新' : status === 'repair' ? '修复' : '安装'}
          </button>
        )}
        <button type="button" className="btn sm" disabled={disabled} onClick={() => call('check')}>
          {status ? '重新检查' : '检查安装'}
        </button>
      </div>
    </section>
  )
}

function PackageManager({ removed }) {
  const { driverPackages, run, busy, offline, toast, err } = useApp()
  const [message, setMessage] = useState('')
  const change = (method, plugin) => {
    setMessage('')
    return run('driverPackage', { method, pluginId: plugin?.id }, (result) => {
      if (result.cancelled) return
      const label = result.label || plugin?.label || result.id
      const text = result.cleanupPending
        ? '旧文件仍在使用，已停止加载。'
        : result.unchanged
          ? '已是这个版本'
          : method === 'remove'
            ? '已卸载 ' + label + ' 的本机驱动'
            : method === 'import'
              ? '已安装 ' + label + '。在项目设置中启用后即可接入会话。'
              : method === 'restore'
                ? '已恢复 ' + label
                : '已更新 ' + label
      setMessage(text)
      if (!result.loaded) toast?.(text)
    })
  }
  const disabled = busy || offline
  const choices = driverPackages.slice().sort((a, b) => a.label.localeCompare(b.label))
  return (
    <details className="packageManager" open={choices.length === 0 || undefined}>
      <summary>
        <ChevronRight size={15} />
        管理本机驱动<span>{choices.length} 个已安装</span>
      </summary>
      <p>驱动让 Kude 连接编程工具。安装和卸载对本机所有项目生效，工具中的扩展和对话会保留。</p>
      {choices.map((p) => (
        <div className="packageLine" key={p.id}>
          <div>
            <HostGlyph id={p.id} size={16} />
            <bdi>{p.label}</bdi>
            <small>
              v{p.version}
              {p.availableVersion && ' → ' + p.availableVersion}
            </small>
          </div>
          {p.availableVersion && (
            <button type="button" className="btn sm" disabled={disabled} onClick={() => change('upgrade', p)}>
              更新驱动
            </button>
          )}
          <button
            type="button"
            className="link"
            aria-label={'从文件更新 ' + p.label}
            disabled={disabled}
            onClick={() => change('update', p)}
          >
            从文件更新
          </button>
          <button
            type="button"
            className="link"
            aria-label={'卸载 ' + p.label + ' 驱动'}
            disabled={disabled}
            onClick={() => change('remove', p)}
          >
            卸载
          </button>
        </div>
      ))}
      {packagedDrivers
        .filter((p) => removed.includes(p.id))
        .map((p) => (
          <div className="packageLine" key={p.id}>
            <div>
              <HostGlyph id={p.id} size={16} />
              <bdi>{p.label}</bdi>
              <small>未安装</small>
            </div>
            <button
              className="btn sm"
              type="button"
              aria-label={'恢复 ' + p.label + ' 驱动'}
              disabled={disabled}
              onClick={() => change('restore', p)}
            >
              恢复
            </button>
          </div>
        ))}
      <button type="button" className="btn sm" disabled={disabled} onClick={() => change('import')}>
        <FileUp size={14} />
        从文件安装驱动
      </button>
      {message && !err && <p role="status">{message}</p>}
    </details>
  )
}

export function PluginDirectory({ onClose }) {
  const { version } = useDesktop()
  const ctx = useApp()
  const removed = ctx?.unloadedAdapters || []
  const custom = [
    ...new Map(
      [...(ctx?.plugins || []), ...(ctx?.driverPackages || [])]
        .filter(
          (p) =>
            p.transport === 'process' && p.extension && !packagedDrivers.some((seed) => seed.id === p.id),
        )
        .map((p) => [p.id, p]),
    ).values(),
  ]
  const managed = !!(version && ctx?.canInstallDrivers && Array.isArray(ctx.driverPackages))
  return (
    <Modal title="Agent 插件" icon={Puzzle} className="pluginDirectory" onClose={onClose}>
      <div className="modalBody">
        <p className="pluginIntro">
          {version
            ? '将 Kude 扩展安装到编程工具，再到项目中选择要接入的会话。'
            : '请打开 Kude 桌面端，在「Agent 插件」中安装或更新。'}
        </p>
        <div className="extensionList">
          {packagedDrivers
            .filter((p) => p.presentation?.extension && !removed.includes(p.id))
            .map((p) => (
              <HostExtension
                key={p.id + ':' + ctx?.driverPackages?.find((entry) => entry.id === p.id)?.version}
                id={p.id}
                label={p.client || p.label}
                desktop={!!version}
                extension={p.presentation.extension}
                busy={ctx?.busy || ctx?.offline}
              />
            ))}
          {!!version &&
            custom.map((plugin) => (
              <ProcessExtension key={plugin.id + ':' + plugin.version} plugin={plugin} />
            ))}
        </div>
        {managed && <PackageManager removed={removed} />}
      </div>
    </Modal>
  )
}

function PluginRow({ plugin, enabled, linked, expanded, expand, remove }) {
  const { busy, offline, open, run, toast, go } = useApp()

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
  const installed = useApp().driverPackages?.some((p) => p.id === plugin.id)
  const reason = linked ? '有 ' + linked + ' 个会话正在使用。请先在「项目 Agent」移除这些会话。' : ''
  const locked = busy || !!offline
  const registered = plugin.transport === 'registered'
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
          <HostGlyph id={id} size={18} />
          <span>
            <bdi>{label}</bdi>
            {!builtin && <small>{registered ? '会话登记' : plugin.driver ? '自定义驱动' : 'MCP 模板'}</small>}
            {!!linked && <small>{linked} 个会话使用中</small>}
          </span>
        </button>
        <div className="pluginToggle">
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
        </div>
      </div>
      {expanded && (
        <div className="pluginDetail" id={'plugin-' + id}>
          {!enabled && <p>在此项目中已停用。其他项目不受影响。</p>}
          {!builtin && !plugin.driver && <p>{hint}</p>}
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
              <p>
                {registered ? '插件声明' : plugin.transport === 'process' ? 'driver.exe' : 'driver.mjs'} ·
                SHA-256
              </p>
              <code>{plugin.sha256}</code>
            </details>
          )}
          {reason && <small>{reason}</small>}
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
              {!builtin && enabled && has('pair') && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => open('addAgent', { nativeFirst: true, pluginId: id })}
                >
                  手动配对
                </button>
              )}
              {!builtin && enabled && has('mcp') && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => open('addAgent', { manual: true, pluginId: id })}
                >
                  {has('session') ? '配置会话扩展' : '配置 MCP'}
                </button>
              )}
              {!builtin && !installed && (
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

export function ProjectConnections() {
  const {
    canInstallDrivers,
    reusableDrivers = [],
    allPlugins = [],
    plugins = [],
    agents,
    project,
    busy,
    offline,
    clearError,
    run,
    toast,
  } = useApp()
  const [importing, setImporting] = useState(false)
  const [advanced, setAdvanced] = useState(false)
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
          setAdvanced(true)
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
  const tools = allPlugins.filter((p) => p.id !== 'config' && (p.builtin || p.driver))
  const templates = allPlugins.filter((p) => !p.builtin && !p.driver)
  const renderRow = (plugin) => (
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
          toast('已从项目移除 ' + plugin.label)
        })
      }
    />
  )
  return (
    <Modal title="项目接入管理" icon={SlidersHorizontal} className="projectConnections">
      <div className="modalBody">
        <p className="pluginIntro">选择「{project.name}」在这台电脑上可以接入的工具。停用不会卸载插件。</p>
        {tools.length ? (
          <div className="pluginMatrix">{tools.map(renderRow)}</div>
        ) : (
          <p className="pluginIntro">还没有可用的工具。在「Agent 插件」中恢复，或在下方添加自定义驱动。</p>
        )}
        <details
          className="advancedConnections"
          open={advanced}
          onToggle={(e) => setAdvanced(e.currentTarget.open)}
        >
          <summary>自定义接入{templates.length ? ' · ' + templates.length + ' 个模板' : ''}</summary>
          {!!templates.length && <div className="pluginMatrix">{templates.map(renderRow)}</div>}
          <div className="connectionOption">
            <div>
              <strong>MCP 模板</strong>
              <p>为其他工具生成连接配置。模板不运行代码。</p>
            </div>
            <button type="button" className="btn sm" disabled={busy || offline} onClick={() => change(true)}>
              导入 MCP 模板
            </button>
          </div>
          {canInstallDrivers && (
            <div className="connectionOption">
              <div>
                <strong>自定义驱动</strong>
                <p>选择可信的 plugin.json。安装本机驱动后，可在上方为此项目启用。</p>
              </div>
              <button
                type="button"
                className="btn sm"
                disabled={busy || offline}
                onClick={() =>
                  run('installDriver', {}, (result) => {
                    if (result.cancelled) return toast('已取消安装，未添加驱动')
                    setCurrent(result.id)
                    toast(
                      result.loaded
                        ? '已安装驱动，请打开右侧开关在本项目启用。'
                        : '已为此项目添加 ' + result.label,
                    )
                  })
                }
              >
                添加驱动
              </button>
            </div>
          )}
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
        </details>
      </div>
    </Modal>
  )
}
