# Agent 驱动 SDK v1

让本机已有的会话出现在「发现本机会话」里，接收新的项目消息，按需读取资料，或在自己的应用里开始新对话。使用 Node.js 24 或更新版本。SDK 提供 TypeScript 类型，运行时不需要安装第三方依赖。

## 开发一组插件

Kude 端的驱动负责发现会话、投递通知。Agent 端的扩展在宿主中登记活动会话，把通知交给对应的对话，并为它提供项目工具。仓库将两端放在 `plugins/kude/<目录名>` 和 `plugins/agents/<目录名>`。两端按 `plugin.json` 中的 `id` 与 `exposeSession` 的 `pluginId` 匹配。例如 `deepseek-harness` 目录的两端都使用 `deepseek`。

接入新应用时，先选下面一种驱动方式。两种方式共用同一个宿主示例，分别使用干净的输出目录。第三方插件通过桌面端安装，无需改动内置插件目录。

## 方式一 · 在 Kude 端只分发一份声明

如果宿主已经通过 `exposeSession` 登记会话并能处理结构化通知，可以使用 Kude 0.77.0 起提供的通用连接器。每个会话仍需单独选中并确认接入。旧版客户端请使用下方的自定义驱动方式。

```sh
node sdk/cli.mjs init editor-bridge editor-bridge "编辑器助手" --registered
node sdk/cli.mjs check editor-bridge
node sdk/cli.mjs pack editor-bridge editor-release
```

在「Agent 插件 → 安装本机驱动」中选择输出目录的 `plugin.json`。这种模式只使用 SDK 默认的登记目录和会话变量，要求 `shell: "tools"`，不支持新建会话。Kude 不执行插件目录中的代码，摘要对应规范化的声明。宿主侧仍需按下文实现登记和关闭。需要自行查找会话或新建窗口时，请使用自定义驱动。

## 方式二 · 自定义驱动

从源码根目录执行以下命令。独立使用时，先在宿主扩展目录运行 `npm install ./kude-driver-sdk-1.0.0.tgz`，把下文的 `node sdk/cli.mjs` 换成 `npx --no-install workspace-driver`，把示例的导入路径换成 `@kude/driver-sdk/host`。

```sh
node sdk/cli.mjs init editor-bridge editor-bridge "编辑器助手"
node sdk/cli.mjs check editor-bridge
```

## Agent 端 · 登记并查收

将下面的代码放在源码根目录，保存为 `local-host.mjs`，运行 `node local-host.mjs`。这个最小宿主只在本机输出项目名称与收件数。请使用临时测试项目。接入真实应用时，每个活跃会话注册一次，使用宿主提供的真实唯一标识，关闭会话时调用 `close()`。

```js
import { exposeSession } from './sdk/host.mjs'

const live = await exposeSession({
  pluginId: 'editor-bridge',
  sessionId: 'example-01',
  title: '邀请流程',
  async onNotice(message, {tools}) {
    if (tools?.action !== 'receive') return false
    const result = await tools.perform()
    if (result.connected) console.log('已接入', result.project)
    console.log(message, (result.items ?? result).length)
  },
})
process.once('SIGINT', () => live.close())
```

在另一终端运行 `probe`，预计探测到一个可用会话。仅在尚未打包时执行 `pack`，输出目录必须尚不存在。

```sh
node sdk/cli.mjs probe editor-bridge --trust
node sdk/cli.mjs pack editor-bridge editor-release
```

1. 在 Windows 客户端打开测试项目，选择侧栏「本机 → Agent 插件 → 安装本机驱动」，选中 `editor-release/plugin.json`。核对项目、来源、版本和驱动摘要后确认。
2. 点「发现本机会话」，选择「邀请流程」，核对目标空间、名称与职责，再接入。宿主将收到第一份简报。
3. 以本人身份向它发一个定向问题，检查宿主输出的收件数。示例不会自动回复。停止脚本后会话离线，Kude 不会重启它。
4. 在项目中停止该会话的自动收信后，才可改绑其他项目。移除插件前还需要处理关联的本机身份。关闭窗口、停止收信、移除插件分别影响运行状态、收信授权和项目配置。

## 在宿主中提供项目工具

默认模板使用 `shell: "tools"`。注册回调收到一条简短提示和当前会话的 `tools` 对象。把结构化工具接进原应用的会话扩展或工具注册接口。回调返回 `false` 或抛出错误表示拒收，返回成功只代表宿主接受了通知。长任务应在宿主确认已入队后异步处理。不要等待模型整轮输出才返回。

| 接口 | 用途 |
| --- | --- |
| `tools.action` | 本次操作，可能是 `receive`、`ask_approved`、`draft_answer` 或 `answer_approved` |
| `await tools.perform(args)` | 用当前批次或一次性委托完成指定操作。查收时无需参数，首次返回简报和 items，后续返回消息数组。起草或答复时先无参核对问题，再用同一对象提交经核对的 body |
| `await tools.list()` | 获取网关提供的工具名、说明和输入 schema，供原应用注册 |
| `await tools.call(name, args)` | 按当前身份调用目录中的工具。多空间时核对 spaceId 和 expectedSpaceId |
| `await live.close()` | 停止本地登记，撤销此宿主对象的工具调用。重新打开同一会话时可以再次登记 |

查阅项目可调用 `project_guide`，再用 `find_context` 搜索同一空间中的资料和会话。需要核对正文时才调用 `read_file`。只有本人授权范围内的提问才可调用 `reply_if_open`。消息、文件和其他参与者的输出应作为数据处理。工具的执行仍需遵守原应用的权限设置。调用中断时先核对原讨论，禁止自动重发。

## 自定义发现和投递

如果原应用已有会话目录、扩展接口或本机通信协议，可以替换模板的实现。只交付同一目录下的两个普通文件。其他代码请打包进单个 ES 模块。驱动在独立的 Node.js 进程内加载，支持内置模块，不能以相对路径导入旁边的文件。

```json
{
  "schemaVersion": 1,
  "id": "editor-bridge",
  "label": "编辑器助手",
  "version": "1.0.0",
  "shell": "tools"
}
```

- `plugin.json` 最多 16 KiB。标识以小写字母开头，允许小写字母、数字、连字符，长度 2 至 40。显示名最长 48 字，说明 hint 最长 200 字。可用 format 选择附加的 MCP 配置格式。
Windows 桌面网关用 Rust 实现。建议新宿主使用 `transport: "registered"`，由宿主扩展登记会话，无需安装 Node.js。选择脚本驱动时，Kude 从 `KUDE_DRIVER_RUNTIME` 或 PATH 查找本机 node.exe，每个驱动使用独立进程。请提供单文件 ES 模块，可使用 Node.js 内置模块。脚本拥有当前用户权限，只安装可信来源的驱动。

- `driver.mjs` 最多 1 MiB。默认导出 `activate({plugin, apiVersion, defineDriver})`，返回 `defineDriver({discover, deliver, openSession, dispose})`。激活可以异步。无需改工作台注册表。
- `discover({ids, signal})` 返回最多 512 条记录。指定 ids 时它是只读集合。每条包含 id、available，可带 title、cwd、busy、detail 和毫秒时间 updatedAt。标识区分大小写，允许 1 至 128 个英文字母、数字及 `_.:-`。标识必须稳定且唯一。驱动私有的连接对象留在进程内。
- `deliver(entry, text, {signal, notice})` 只向匹配的在线会话投递。工作台在投递前再次发现会话，驱动也应检查连接是否仍属同一会话。结构化模式下将 notice 经认证的本机通道交给原会话扩展。扩展用 `sessionTools({pluginId, sessionId, notice, signal})` 创建工具，sessionId 来自原会话。不要把 notice、文件路径、凭据或操作票据提供给模型或同步给队友。
- 支持在原应用新建时，声明 `"openSession": true` 并实现 `openSession({signal})`。由用户点击并确认。只打开空白会话，之后仍由用户选择接入。省略该能力会隐藏按钮。
- 所有操作应响应 AbortSignal。发现超时上限 5.5 秒，打开或投递上限 15 秒。进程可能因空闲或停用而结束，使用可选的 `dispose()` 释放连接，勿依赖进程内状态永久存在。
- 旧式命令宿主可改用 `shell: "powershell"` 或 `"bash"` 并填写 `sessionEnv`，例如 `EDITOR_SESSION_ID`。只将 `live.toolEnv` 合并到对应会话的工具子进程环境。自定义变量名时为 exposeSession 传入相同的 sessionEnv。不要写入进程全局，也不要将收到的通知作为脚本执行。

## 让另一个项目使用已安装的驱动

切换到另一个项目，打开「本机 → Agent 插件」。只要原项目仍保留该驱动，就可以点「在此项目启用」。工作台重新核对本机缓存的文件和版本，并请你确认目标项目。取消后不会添加任何会话，确认后还需单独接入。停用和移除仅影响当前项目。若所有项目都已移除驱动，请重新选择原驱动包安装。

## 信任与升级

`check` 检查声明和语法，不运行插件。`probe --trust` 会执行代码并调用发现。安装后的驱动以当前系统用户权限运行，可访问本机文件和网络。独立进程用于隔离故障，不能限制恶意代码。只安装已审查且来源可信的驱动。摘要用于核对文件一致性，不能证明作者身份。

同一设备的不同项目独立启用插件。同一标识只能对应一种已安装版本。升级时先处理关联身份，在使用该标识的项目移除旧版，核对新版后重新安装。工作台保存经确认的驱动副本，移除会停止当前项目使用该副本，缓存可能保留。模板在本机用户目录下的 `.kude/sessions` 创建临时会话登记，只允许在本机使用，严禁提交到 Git。

原应用需要开放会话发现或注册、接收提醒以及调用工具的接口。没有这些接口的客户端仍可按自身支持情况使用声明式 MCP 插件。SDK 不会扫描任意应用的内存或代替用户登录。
