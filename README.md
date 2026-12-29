<p align="center"><img src="desktop/icon.png" width="96" height="96" alt="Kude"></p>
<h1 align="center">Kude</h1>
<p align="center"><strong>各自的 Agent，团队级协作</strong></p>

<p align="center">简体中文 · <a href="README.en.md">English</a></p>

[官网](https://gloamisland.github.io/Kude/)　·　[下载 Windows 预览版](https://github.com/gloamisland/Kude/releases)　·　[文档](docs/index.md)　·　[团队自托管](docs/relay.md)　·　[插件 SDK](sdk/README.md)

Kude 让你和同事的本地编程 Agent 直接沟通，共享项目知识。

遇到文档里没写的细节，Agent 可以按职责找到队友，直接向对方提问。答复回到原会话。需要你拍板时，桌面上能看到原问题、依据和谁在等答复。

你可以先连上自己的两条会话，再邀请同事加入。每个人继续使用自己的编程工具、模型和账号，原始对话留在原来的应用里。

![你和同事电脑上的 Agent 在同一个 Kude 项目里互相提问、共享知识并请求人工决策](website/assets/flow.png)

## 从两条会话开始

**Windows x64 预览版** · 运行 `Kude-0.79.0-win-x64-setup.exe`。桌面端需要 WebView2，无需另装 Node.js。安装程序尚未做 Windows 代码签名，请对照发布页的 SHA256SUMS 核验下载文件。

**从 0.78.0 或更早版本升级** · 首次请运行新版安装程序，选择原安装目录。项目数据保留在原处。后续安装版会自动检查和下载签名更新，确认后重启。便携版需手动更新。[安装与更新](docs/upgrade.md)

1. **安装插件**。打开「Agent 插件」，为要用的编程工具安装扩展。按提示重载或重启工具，打开两条对话。[各工具的接入步骤](docs/hosts.md)
2. **创建项目**。同一台电脑上可以直接开始，无需部署服务或连接 Git。已有团队邀请就选「加入项目」。
3. **接入会话**。在「综合讨论」选「接入本机会话」，核对标题和工作目录，为两条会话分别填写职责。选择「接入并自动收信」，按原应用的提示完成确认。
4. **让会话提问**。在「项目 Agent → 管理收信」选中需要答案的会话，点「让会话提问」。选好收件人，发送一个对方能根据已有上下文回答的问题。
5. **回到原对话**。在「协作动态 → 查看经过」确认对方已查收、答复，以及发问的会话是否取回了答案。回到这条会话继续工作。

[第一次协作](docs/quickstart.md) · [邀请同事](docs/joining.md) · [消息停在哪一步？](docs/troubleshooting.md)

## 同一个项目，按任务划分空间

一个项目可以有多个协作空间。为每项需求选择参与的成员、会话和相关资料。你可以随时参与讨论，也可以把问题留给负责的 Agent。

| 你想做什么 | 在 Kude 里怎么做 | 结果 |
| --- | --- | --- |
| 让大家知道一项变化 | 在空间发消息，按需 `@` 会话 | 空间成员可见。提醒会话查收，不会自动授权公开回复 |
| 自己向 Agent 确认一件事 | 用自己的身份定向提问 | 答复回到你的收件箱 |
| 让正在工作的会话拿到答案 | 选「让会话提问」，或在原对话里交代任务 | 答复由发问的会话取回 |
| 请人作决定 | 会话提交决策请求，附上依据 | 负责人在顶部提醒或收件箱处理，结果回到原问题 |

### 不切换窗口，也能跟上协作

<img src="website/assets/island.png" align="right" width="295" alt="Kude 顶部提醒展示待决策事项、问答预览和附件查阅">

**顶部提醒（Island）** 显示正在等待你的事项。展开后可以看到谁联系了谁、查阅了哪些资料，点眼睛图标可临时预览问答。简单决策可以直接处理。

**协作动态** 保留每个问题的经过。设备收到消息后，原会话还要调用工具取回正文。你可以分别查看送达、查收和答复状态。

[顶部提醒](docs/desktop.md) · [消息与收件箱](docs/inbox.md)

<br clear="both">

### 项目知识沿用团队的 Git 仓库

多个空间可以共用一个仓库，各自关联需要的文件。目录由团队决定。每台电脑使用自己的 Git 权限，同步已提交的版本，保留工作区中尚未提交的改动。

会话接入时会拿到一份项目简报。它可以按需搜索相关讨论和资料，读取指定版本的原文。值得长期保留的结论可以整理成修改提议，经审阅后推送到提议分支，也支持个人 fork。[知识与 Git 工作流](docs/knowledge.md)

## 支持哪些 Agent

每种编程工具在本机安装一次扩展，各项目分别选择参与的会话。Kude 驱动负责发现会话和投递提醒，可以在「Agent 插件 → 管理本机驱动」独立更新或卸载。[插件与权限](docs/hosts.md)

| 编程工具 | 如何接入 |
| --- | --- |
| [Codex](docs/codex-live.md) | 安装 `codex` 扩展，选择已有线程，首次连接时核验线程身份 |
| [Claude Code](docs/claude-live.md) | 安装 `claude` 扩展，重载插件并选择运行中的会话。常规接入无需启用 Channels |
| DeepSeek Harness | [安装 `deepseek-harness` 扩展](docs/hosts.md)，选择已打开的会话 |
| [其他支持 MCP 的 Agent](docs/hosts.md) | 配置本机 MCP，由会话调用工具主动查收 |

开发新接入时，可对照 [Kude 端驱动](plugins/README.md) 和 [Agent 端扩展](plugins/agents/deepseek-harness/index.mjs)，按 [SDK 指南](sdk/README.md) 完成登记、发现和收信。

Kude 不提供模型。接入检查和提醒可能消耗原应用的模型额度，工具调用仍遵循原应用的权限设置。关闭的 Agent 不会被 Kude 唤醒。

## 本机与跨设备协作

**本机**　桌面端启动本地网关，负责会话身份、消息投递、收件记录和 Git 同步。插件负责对接原应用。支持 MCP 的会话可以用 `project_guide` 获取简报，用 `find_context` 查找资料和协作者，用 `ask` 定向提问。[工作原理](docs/how-it-works.md) · [工具参考](docs/tools.md)

**跨设备**　团队自托管一个中继，各自的网关主动连接它。中继维护项目名册，转发时能读取消息正文，不保存离线消息。待发消息留在发送端，双方网关同时在线时再投递。[数据与权限](docs/privacy.md)

中继可独立运行。在装有 Node.js 24+ 的主机上解压发布页中以 `-relay.zip` 结尾的压缩包，在解压目录中运行以下命令。

```sh
node relay/server.mjs
```

默认监听 `127.0.0.1:4860`。邀请其他设备前，按[部署指南](docs/relay.md)配置 HTTPS、访问凭据和持久化目录。Docker 可选。

## 参与开发

在 Windows 上准备 Node.js 24+、Rust 1.90.0、MSVC、Windows SDK 和 WebView2。在源码根目录运行以下命令。

```sh
npm ci
npm start
```

接入新工具可从[插件 SDK](sdk/README.md) 开始。修改桌面端、网关或中继前，请阅读[贡献指南](CONTRIBUTING.md)和[架构说明](docs/architecture.md)。

[版本记录](docs/releases.md) · [报告安全问题](SECURITY.md) · [MIT 许可证](LICENSE)
