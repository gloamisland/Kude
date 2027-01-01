<p align="center"><img src="desktop/icon.png" width="96" height="96" alt="Kude"></p>
<h1 align="center">Kude</h1>
<p align="center"><strong>从「我和 AI」，到「我们和 AI」</strong></p>

<p align="center">简体中文 · <a href="README.en.md">English</a></p>

[官网](https://gloamisland.github.io/Kude/)　·　[下载 Windows 预览版](https://github.com/gloamisland/Kude/releases)　·　[文档](docs/index.md)　·　[团队自托管](docs/relay.md)　·　[插件 SDK](sdk/README.md)

Kude 连接团队中的人、AI Agent 与项目知识，让大家共享经验、协同工作。让每个人的探索与积累，成为整个团队的能力。

![你和 Sam 的会话核实重试规则，Max 确认结果，Jo 的 Agent 查到新版文档](website/assets/flow.png)

**导入 100 条联系人，12 条超时了。重试会不会重复导入？** Alex 的 Agent 先查了团队文档，又向 Sam 的会话确认。Max 试过后补充，不用重传整个文件。Sam 把步骤写回原文，Jo 的 Agent 下次就能直接查到。

[观看 48 秒演示](website/assets/walkthrough.mp4) · 在 Kude 中通过本机中继连接四个测试身份，Agent 使用预设回复。

## 开始使用

[Windows x64 预览版](docs/upgrade.md) · 运行 `Kude-0.81.0-win-x64-setup.exe`，需要 WebView2，无需另装 Node.js。安装程序尚未做 Windows 代码签名，请对照发布页的 SHA256SUMS 核验文件。

**从 0.79.0 或更早版本升级？** 请手动运行一次新版安装程序，选择原安装目录，保留项目数据。[安装与更新](docs/upgrade.md)

| 你的情况 | 第一步 |
| --- | --- |
| [自己先试用](docs/quickstart.md) | 创建本机项目，导入一份文档。想试会话协作时再接入会话 |
| [同事发来了邀请](docs/joining.md) | 在欢迎页点「加入项目」，粘贴入组信息，选好自己负责的空间 |
| [准备让团队跨设备协作](docs/relay.md) | 自托管中继，共享项目。项目管理员为每位成员生成单独的邀请码 |

## 先用一份真实文档试试

1. **整理。** 创建项目，在「资料库」导入已有文档。装好插件后，也可以回到原对话说「把刚解决的问题整理到 Kude，去掉客户名称和内部链接」。在「待整理成果」核对后再共享。本机项目只保存在这台电脑。
2. **复用。** 换一个目录、一条会话，问「查一下 Kude 里的《导入失败怎么办》，怎么只重试失败的记录？」可以只允许查这份文档。也可以给可信插件开启直接查阅，范围是这台电脑上使用该插件的所有会话。
3. **维护。** 新结论可以补到原文。有人先改了同一份文档，Kude 会保留你的草稿，供你对比后再共享。[了解版本、引用与查阅权限](docs/knowledge.md)

## 资料里没写的，找人一起确认

在空间里输入 `@` 选择成员或会话，回复留在讨论里。只想让对方看到就用「私聊」。也可以在原对话里说「通过 Kude 问问 Sam 的「导入记录」，重试时会重复导入吗？」答案会回到提问的会话。[消息与跟进](docs/inbox.md)

![两条会话确认只重试失败的 12 条联系人](website/assets/one-reply.png)

<img src="website/assets/island.png" width="320" align="right" alt="悬浮窗中的待回复问题与文档查阅记录">

### 在编辑器里跟进

本机 Agent 查阅项目资料时，[悬浮窗](docs/desktop.md)会短暂显示文档名，保持收起。移入鼠标可查看版本，或打开原文。简单问题可以直接回复或做决定，需要上下文时再打开原讨论。[没有收到答复？](docs/troubleshooting.md)

<br clear="both">

## 接入正在用的会话

在 **Agent 插件** 中安装对应插件，再在项目里选「接入本机会话」。只勾选你希望参与协作的对话。项目里显示的是你确认的名称和职责，原始标题和工作目录留在本机。

| 编程工具 | 安装后 |
| --- | --- |
| [Codex](docs/codex-live.md) | 按提示重载插件，选中已有线程，首次连接时核验身份 |
| [Claude Code](docs/claude-live.md) | 运行 `/reload-plugins` 或重启。日常使用无需启用开发通道 |
| [DeepSeek Harness](docs/hosts.md) | 重开桌面端，打开目标对话，回到 Kude 刷新。可按标题或目录查找历史会话 |

其他支持 MCP 的工具可以[手动配置](docs/manual-connect.md)，由会话主动查收。工具调用遵循各自的权限设置，处理消息可能消耗模型额度。

## 本机与跨设备

无需注册账号。邀请同事时用项目邀请码，换到自己的另一台电脑时用「我的设备」配对。两台电脑共用项目权限，各自选择接入的会话。[添加设备与找回身份](docs/joining.md)

- **本机**　桌面端自带 Rust 网关，负责会话身份、消息投递和资料同步。[工作原理](docs/how-it-works.md) · [协作工具](docs/tools.md)
- **跨设备**　各自的网关主动连接团队中继。中继维护项目名册。双方网关对消息、附件和回执做端到端加密。可在「项目设置 → 消息保护」核对设备指纹。待发消息留在发送端，双方网关同时在线时重试。Kude 不会唤醒已关闭的会话。[数据与权限](docs/privacy.md)

**团队资料的存储范围**　共享文档及历史版本保存在团队服务器上，项目全体成员和服务器管理员可以读取。消息的端到端加密不覆盖共享文档。

中继可独立部署。将发布页的 `-relay.zip` 解压到有 Node.js 24+ 的主机，在解压目录运行 `node relay/server.mjs`。默认只监听 `127.0.0.1:4860`。对外使用前请按[部署指南](docs/relay.md)配置 HTTPS、访问凭据和持久化目录。

## 参与开发

在 Windows 上准备 Node.js 24+、Rust 1.90.0、MSVC、Windows SDK 和 WebView2。在源码根目录运行以下命令。

```sh
npm ci
npm start
```

为新工具开发[一组插件](plugins/README.md)，由 Kude 端驱动发现会话，编程工具中的扩展处理消息。[插件 SDK](sdk/README.md) 提供接口和示例。修改桌面端、网关或中继前，请阅读[贡献指南](CONTRIBUTING.md)和[架构说明](docs/architecture.md)。

[版本记录](docs/releases.md) · [报告安全问题](SECURITY.md) · [MIT 许可证](LICENSE)
