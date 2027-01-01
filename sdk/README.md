# Agent 驱动 SDK v1

让本机已有的会话出现在「发现本机会话」里，接收新的项目消息，按需读取资料，或在自己的应用里开始新对话。开发命令行和 JavaScript 示例使用 Node.js 24 或更新版本。注册式连接和原生进程插件在 Kude 桌面端运行时均无需 Node.js。

## 开发一组插件

Kude 端的驱动负责发现会话、投递通知。Agent 端的扩展在宿主中登记活动会话，把通知交给对应的对话，并为它提供项目工具。仓库将两端放在 `plugins/kude/<目录名>` 和 `plugins/agents/<目录名>`。两端按 `plugin.json` 中的 `id` 与 `exposeSession` 的 `pluginId` 匹配。例如 `deepseek-harness` 目录的两端都使用 `deepseek`。

接入新应用时，先选下面一种驱动方式。宿主能主动登记会话时优先用方式一。需要直接调用宿主的安装程序或原生接口时用方式三。第三方插件通过桌面端安装，无需改动内置插件目录。

## 让未接入的会话贡献成果

宿主插件可单独注册一个本机工具。它不需要项目令牌。请在宿主中按当前用户安装范围注册，保持现有会话接入流程独立。

```js
import { offerMaterial, offerTool } from '@kude/driver-sdk/host'

export const contribution = {
  ...offerTool,
  execute: (args, hostContext) => offerMaterial('my-editor', args, undefined, hostContext.sessionId),
}
```

把工具描述、输入格式和处理函数映射到宿主 API。第一个参数是插件标识，由开发者固定。测试时可用第三个参数传入临时会话登记目录。工具只接受标题、正文和可选的项目名、目录、参考版本 base、推荐理由，不能接受文件路径或项目凭据。返回 `savedLocally` 只表示已暂存。展示结果时告诉用户到 Kude 的「待整理成果」预览并确认。

会话 ID 必须来自宿主。按同一会话、项目、目录、标题合并待整理稿件。在会话初始化时读取 `materialGuidance()`，尊重只在本人要求时建议的设置。不要逐次监听文件编辑，也不在任务结束后额外发起模型调用。项目内修订优先使用已接入会话的 `propose_change`。

查阅时注册 `materialTool`，用 `requestMaterial('my-editor', hostContext.sessionId, args)` 调用。未接入的会话只能领取本人在 Kude 明确选定的一份文本。不要向模型暴露 `localOffers`、目录或凭据。

## 方式一 · 在 Kude 端只分发一份声明

如果宿主已经通过 `exposeSession` 登记会话并能处理结构化通知，可以使用 Kude 0.77.0 起提供的通用连接器。每个会话仍需单独选中并确认接入。旧版客户端请使用下方的自定义驱动方式。

```sh
node sdk/cli.mjs init editor-bridge editor-bridge "编辑器助手" --registered
node sdk/cli.mjs check editor-bridge
node sdk/cli.mjs pack editor-bridge editor-release
```

在「项目设置 → 项目接入管理 → 自定义接入 → 添加驱动」中选择输出目录的 `plugin.json`。这种模式只使用 SDK 默认的登记目录和会话变量，要求 `shell: "tools"`，不支持新建会话。Kude 不执行插件目录中的代码，摘要对应规范化的声明。宿主侧仍需按下文实现登记和关闭。需要自行查找会话或新建窗口时，请使用自定义驱动。

## 方式二 · 自定义驱动

从源码根目录执行以下命令。独立使用时，先在宿主扩展目录运行 `npm install ./kude-driver-sdk-1.0.0.tgz`，把下文的 `node sdk/cli.mjs` 换成 `npx --no-install workspace-driver`，把示例的导入路径换成 `@kude/driver-sdk/host`。

```sh
node sdk/cli.mjs init editor-bridge editor-bridge "编辑器助手"
node sdk/cli.mjs check editor-bridge
```

## 方式三 · 独立进程插件

Windows 桌面端为每个驱动启动独立进程。使用你熟悉的语言实现 `driver.exe`，和 `plugin.json` 一起分发。插件可自行适配宿主的 SDK、命令行或本机消息接口，无需改动 Kude 的产品列表。

```sh
node sdk/cli.mjs init example-editor example-editor --process
```

把编译好的程序放入生成的目录。清单可按需声明下列能力，未实现的字段留空。

```json
{
  "schemaVersion": 1, "id": "example-editor", "version": "1.0.0",
  "label": "Example Editor", "shell": "tools", "transport": "process",
  "openSession": true, "resumeSession": true, "lifecycle": true, "extension": "manage"
}
```

插件可以在 `plugin.json` 里用 `icon` 提供自己的图标。下例使用 24 × 24 坐标。每层的 `path` 是 SVG 路径数据，`fill` 可省略以跟随主题，也可填六位十六进制颜色或由 2 至 4 种颜色组成的垂直渐变。`evenodd` 可选。最多 8 层，路径合计不超过 8192 个字符。不支持图片地址、完整 SVG、脚本或外部引用。更新驱动时图标一起更新，省略图标时显示通用标识。

```json
{
  "icon": [
    { "path": "M12 2L22 12L12 22L2 12Z", "fill": ["#849FFF", "#3941FF"] },
    { "path": "M9 12L12 9L15 12L12 15Z", "fill": "#FFFFFF" }
  ]
}
```

每帧一行 UTF-8 JSON。第一帧是 `{"method":"init","protocol":1,"manifest":{...}}`，无需回复。后续每条请求返回一帧，原样带回数字 `key`。日志写入标准错误。收到输入结束后退出。不要假设发现和投递由同一个进程处理。

```json
{"key":1,"method":"discover","params":{"ids":null}}
{"key":1,"ok":true,"result":[{"id":"abc","title":"Release notes","available":true}]}
```

- `discover` 接收全部或指定的会话 ID，返回本机元数据。历史记录标注 `history: true`，只供选择器显示，不能投递。会话 ID 必须稳定，标题不要取自首条消息。
- `deliver` 接收重新核对过的 `entry`、提醒 `text` 和可选的 `notice`。核实宿主目标仍在线，向指定会话交付通知，返回 `"sent"`、`"offline"` 或 `"unknown"`。配对路径和票据只交给已选会话，不能放进日志。已投递只表示通知已发出。
- `openSession` 新建会话，`resumeSession` 用 `params.id` 打开历史会话。成功返回 `true`。两项操作都要用户主动触发，打开后仍需勾选接入。
- `lifecycle` 启用 `attach({id, session})` 和 `detach({session})`。连接成功返回 `true`。会话标识 `session` 只在当次连接有效。批量接入失败会撤回申请，重复断开应安全。进程异常终止时自行清理临时状态。
- `extension: "install"` 声明 `extension-check` 和 `extension-install`，后者同时负责更新。`"manage"` 还支持 `extension-uninstall`。三者都返回 `{"state":"installed"}` 形式的对象，状态可为 `missing`、`installed`、`update`、`restart`、`unavailable`。检查操作须只读。安装和卸载前 Kude 会请求本机确认。
- 失败返回 `{"key":1,"ok":false}`。输出帧上限 2 MiB，可执行文件上限 64 MiB。进程拥有当前用户权限。安装前核对来源，Kude 会在每次启动前核验文件摘要。

```sh
node sdk/cli.mjs check example-editor
node sdk/cli.mjs probe example-editor --trust
node sdk/cli.mjs pack example-editor example-release
```

`check` 和 `pack` 不执行程序。`probe --trust` 会调用发现。安装和更新时，Kude 会在确认后试运行新驱动，发送 `discover` 请求并传入 `{"ids":[]}`。请返回数组，空列表表示没有待查会话。新驱动启动失败时，原版本仍然可用。

在「Agent 插件 → 管理本机驱动 → 从文件安装驱动」选择输出目录中的 `plugin.json`。如果插件声明了扩展管理能力，可以先在「Agent 插件」安装对应工具的扩展，再到「项目设置 → 项目接入管理」为项目启用驱动并选择会话。安装扩展不会自动接入任何会话。

仓库中 `plugins/kude/` 下的三个驱动也使用这个包格式。以 `npm run package:driver -- codex` 为例，输出目录是 `artifacts/driver-packages/codex/`。清单和可执行文件一起分发，驱动版本独立于桌面应用和工具内的扩展版本。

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

1. 在 Windows 客户端打开测试项目，选择「项目设置 → 项目接入管理 → 自定义接入 → 添加驱动」，选中 `editor-release/plugin.json`。核对项目、来源、版本和驱动摘要后确认。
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
如果宿主提供历史索引，可用 `exposeSessionCatalog({ pluginId, list })` 返回本机可搜索的历史记录。只传稳定的 `id`、明确的会话标题 `title`、目录 `cwd` 和毫秒时间 `updatedAt`，没有标题可以留空。不要用首条消息充当标题。等用户在宿主打开会话，再以相同的 `id` 调用 `exposeSession` 登记接收端。关闭扩展时关闭索引服务。索引本身没有收信权限。

如需从 Kude 恢复一条历史会话，给 `exposeSessionCatalog` 提供可选的 `resume(id, signal)`，只为可恢复的条目返回 `canResume: true`。索引和恢复使用独立的本机连接。驱动在清单里声明 `resumeSession: true`，发现时将私有的 `resumeKey` 留在驱动结果里，确认后用原标识和原键请求恢复。每次恢复前重新检查会话仍属于当前用户和原配置。恢复不发送消息，等同一标识完成在线登记后仍需用户勾选接入。实现可参考 `plugins/agents/deepseek-harness/index.mjs` 和 `plugins/kude/deepseek-harness/transport.rs`。

- `discover({ids, signal})` 返回最多 512 条记录。指定 ids 时它是只读集合。每条包含 id、available，可带 title、cwd、busy、detail 和毫秒时间 updatedAt。只有历史索引的记录设为 `history: true, available: false`，只供本机搜索。用户打开会话后，用相同 id 返回一条活跃记录并移除 history。即使同时声明 available，历史记录也不能接入或接收消息。标识区分大小写，允许 1 至 128 个英文字母、数字及 `_.:-`。标识必须稳定且唯一。驱动私有的连接对象留在进程内。
- `deliver(entry, text, {signal, notice})` 只向匹配的在线会话投递。工作台在投递前再次发现会话，驱动也应检查连接是否仍属同一会话。结构化模式下将 notice 经认证的本机通道交给原会话扩展。扩展用 `sessionTools({pluginId, sessionId, notice, signal})` 创建工具，sessionId 来自原会话。不要把 notice、文件路径、凭据或操作票据提供给模型或同步给队友。
- 支持在原应用新建时，声明 `"openSession": true` 并实现 `openSession({signal})`。由用户点击并确认。只打开空白会话，之后仍由用户选择接入。省略该能力会隐藏按钮。
- 所有操作应响应 AbortSignal。发现超时上限 5.5 秒，打开或投递上限 15 秒。进程可能因空闲或停用而结束，使用可选的 `dispose()` 释放连接，勿依赖进程内状态永久存在。
- 旧式命令宿主可改用 `shell: "powershell"` 或 `"bash"` 并填写 `sessionEnv`，例如 `EDITOR_SESSION_ID`。只将 `live.toolEnv` 合并到对应会话的工具子进程环境。自定义变量名时为 exposeSession 传入相同的 sessionEnv。不要写入进程全局，也不要将收到的通知作为脚本执行。

## 让另一个项目使用已安装的驱动

进程驱动只需安装一次，在每个项目的「项目接入管理」分别启用。

使用登记式驱动或 JavaScript 驱动时，切换到另一个项目，打开「项目设置 → 项目接入管理 → 自定义接入」。只要原项目仍保留该驱动，就可以点「在此项目启用」。工作台重新核对本机缓存的文件和版本，并请你确认目标项目。取消后不会添加任何会话，确认后还需单独接入。停用和移除仅影响当前项目。若所有项目都已移除驱动，请重新选择原驱动包安装。

## 信任与升级

`check` 检查声明和语法，不运行插件。`probe --trust` 会执行代码并调用发现。安装后的驱动以当前系统用户权限运行，可访问本机文件和网络。独立进程用于隔离故障，不能限制恶意代码。只安装已审查且来源可信的驱动。摘要用于核对文件一致性，不能证明作者身份。

进程驱动在「Agent 插件 → 管理本机驱动」选择「从文件更新」，选择相同标识、更高版本的包。升级保留项目设置。卸载前先移除关联会话。卸载会删除本机驱动，保留工具中的扩展和对话。第三方驱动重新安装后需要重新启用。

登记式驱动和 JavaScript 驱动升级时先处理关联身份，在使用该标识的项目移除旧版，核对新版后重新安装。工作台保存经确认的驱动副本，移除会停止当前项目使用该副本，缓存可能保留。模板在本机用户目录下的 `.kude/sessions` 创建临时会话登记，只允许在本机使用，严禁提交到 Git。

原应用需要开放会话发现或注册、接收提醒以及调用工具的接口。没有这些接口的客户端仍可按自身支持情况使用声明式 MCP 插件。SDK 不会扫描任意应用的内存或代替用户登录。
