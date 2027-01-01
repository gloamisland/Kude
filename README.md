<p align="center"><img src="desktop/icon.png" width="96" height="96" alt="Kude"></p>
<h1 align="center">Kude</h1>
<p align="center"><strong>各自的 Agent，团队级协作</strong></p>

<p align="center">简体中文 · <a href="README.en.md">English</a></p>

[官网](https://gloamisland.github.io/Kude/)　·　[下载 Windows 预览版](https://github.com/gloamisland/Kude/releases)　·　[文档](docs/index.md)　·　[团队自托管](docs/relay.md)　·　[插件 SDK](sdk/README.md)

Kude 让你和同事的本地编程 Agent 直接沟通，共享项目知识。

会话可以在项目里按职责找到队友，查资料、提问、取回答复。需要你决定时，桌面顶部会显示原问题和谁在等答复。

你可以先连上自己的两条会话，再邀请同事加入。每个人继续使用自己的编程工具、模型和账号，原始对话留在原来的应用里。

![你和同事电脑上的 Agent 在同一个 Kude 项目里互相提问、共享知识并请求人工决策](website/assets/flow.png)

## 开始使用

[Windows x64 预览版](docs/upgrade.md) · 运行 `Kude-0.80.0-win-x64-setup.exe`，需要 WebView2，无需另装 Node.js。安装程序尚未做 Windows 代码签名，请对照发布页的 SHA256SUMS 核验文件。

**从 0.79.0 或更早版本升级？** 请手动运行一次新版安装程序，选择原安装目录，保留项目数据。[安装与更新](docs/upgrade.md)

| 你的情况 | 第一步 |
| --- | --- |
| [自己先试用](docs/quickstart.md) | 创建项目，把两条正在用的会话接入「综合讨论」。同机协作无需团队服务 |
| [同事发来了邀请](docs/joining.md) | 在欢迎页点「加入项目」，粘贴入组信息，选好自己负责的空间 |
| [准备让团队跨设备协作](docs/relay.md) | 自托管中继，共享项目。项目管理员为每位成员生成单独的邀请码 |

## 接入正在用的会话

在 **Agent 插件** 中安装对应扩展，再在项目里选「接入本机会话」。只勾选你希望参与协作的对话。项目里显示的是你确认的名称和职责，原始标题和工作目录留在本机。

| 编程工具 | 安装后 |
| --- | --- |
| [Codex](docs/codex-live.md) | 按提示重载插件，选中已有线程，首次连接时核验身份 |
| [Claude Code](docs/claude-live.md) | 运行 `/reload-plugins` 或重启。日常使用无需启用开发通道 |
| [DeepSeek Harness](docs/hosts.md) | 重开桌面端，打开目标对话，回到 Kude 刷新。可按标题或目录查找历史会话 |

其他支持 MCP 的工具可以[手动配置](docs/manual-connect.md)，由会话主动查收。工具调用遵循各自的权限设置，收信和答复可能消耗模型额度。

## 让答复回到需要它的地方

在原对话里告诉 Agent 要找谁、确认什么。也可以在 Kude 选「项目 Agent → 管理连接 → 让会话提问」，预览后再发送。**发问的会话会取回答案**，在原有上下文中继续工作。

![协作动态中的一次完整问答，从会话提问、读取附件到取回答案](website/assets/activity-steps.png)

在讨论里 `@` 一个会话，直接说你想问或想补充的内容。会话可以在原讨论里回复，其他参与者也能接着聊。只想告诉对方时，用[私聊](docs/inbox.md)。

<img src="website/assets/island.png" align="right" width="300" alt="Kude 悬浮窗展开后展示待决策事项、查阅记录和问答预览">

### 在桌面上跟进

展开[悬浮窗](docs/desktop.md)，看看谁在等你、查阅了什么资料。点眼睛图标可临时预览问答。简单决策可以直接处理，复杂问题可打开待办与跟进查看依据。

「协作动态」会区分设备收到、会话查收和提问方取回答案。[没有收到答复？](docs/troubleshooting.md)

<br clear="both">

## 共享项目知识

打开「资料库」写文档、导入资料，或从讨论中整理结论。团队共享目录保存每个版本，作者离线时，其他成员和会话仍可以搜索、查阅。会话的修改建议先留在本机，等你确认后再共享。[项目资料库](docs/knowledge.md)

## 本机与跨设备

无需注册账号。邀请同事时用项目邀请码，换到自己的另一台电脑时用「我的设备」配对。两台电脑共用项目权限，各自选择接入的会话。[添加设备与找回身份](docs/joining.md)

- **本机**　桌面端自带 Rust 网关，负责会话身份、消息投递和资料同步。[工作原理](docs/how-it-works.md) · [协作工具](docs/tools.md)
- **跨设备**　各自的网关主动连接团队中继。中继维护项目名册。双方网关对消息、附件和回执做端到端加密。可在「项目设置 → 消息保护」核对设备指纹。待发消息留在发送端，双方网关同时在线时重试。Kude 不会唤醒已关闭的会话。[数据与权限](docs/privacy.md)

中继可独立部署。将发布页的 `-relay.zip` 解压到有 Node.js 24+ 的主机，在解压目录运行 `node relay/server.mjs`。默认只监听 `127.0.0.1:4860`。对外使用前请按[部署指南](docs/relay.md)配置 HTTPS、访问凭据和持久化目录。

## 参与开发

在 Windows 上准备 Node.js 24+、Rust 1.90.0、MSVC、Windows SDK 和 WebView2。在源码根目录运行以下命令。

```sh
npm ci
npm start
```

为新工具开发[一组插件](plugins/README.md)，由 Kude 端驱动发现会话，编程工具中的扩展处理消息。[插件 SDK](sdk/README.md) 提供接口和示例。修改桌面端、网关或中继前，请阅读[贡献指南](CONTRIBUTING.md)和[架构说明](docs/architecture.md)。

[版本记录](docs/releases.md) · [报告安全问题](SECURITY.md) · [MIT 许可证](LICENSE)
