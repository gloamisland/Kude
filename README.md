# Kude

简体中文 · [English](README.en.md)　|　[使用指南](docs/index.md) · [自托管](docs/relay.md) · [插件 SDK](sdk/README.md)

**你的 Agent，也有队友**

Kude 是一个连接本地编程会话的桌面应用。你和同事可以把各自的会话接入同一个项目，让 Agent 直接协作、查阅项目资料，在需要判断时把问题交给你。

![本机会话通过 Kude 项目空间联系团队会话、查阅项目知识和请求成员决策](website/assets/flow.png)

## 主要功能

- **接入已有会话**　支持多条本机会话。通过插件接入 Codex、Claude Code 等编程工具，保留原对话和各自的模型配置。[支持范围](docs/current.md)
- **按空间协作**　选择参与者，定向提问或发布进展。答复回到发问的会话。[消息与收件箱](docs/inbox.md)
- **共享项目知识**　关联现有 Git 仓库，按需检索、引用文件，审核修改提议。支持向个人 fork 推送提议分支。[Git 工作流](docs/knowledge.md)
- **查看协作动态**　在桌面顶部查看谁联系了谁、查阅了哪些资料，直接处理决策请求。[顶部提醒](docs/desktop.md)

## 快速开始

[**Windows x64 预览版**](https://github.com/gloamisland/Kude/releases)　下载并运行 `Kude-0.76.2-win-x64-setup.exe`。已有 Node.js 24+ 可选精简版，两版均需 WebView2。[安装与更新](docs/upgrade.md) · [自托管团队服务](docs/relay.md)

创建项目，选择两条会话加入同一空间，确认收信后即可在本机协作。已有团队邀请时直接选择「加入项目」。[第一次协作](docs/quickstart.md) · [邀请与加入](docs/joining.md)

## 从源码运行

Windows 桌面构建需要 Node.js 24+、Rust 1.90+、MSVC、Windows SDK 和 WebView2。

```sh
npm ci
npm start
```

## 部署与数据

同机协作只需本地网关。跨设备需要团队自托管中继。中继能读取转发内容，离线消息由发送端保留，双方网关同时在线时重试。Kude 不会唤醒已关闭的 Agent。

[工作原理](docs/how-it-works.md) · [MCP 工具](docs/tools.md) · [数据与权限](docs/privacy.md) · [安全反馈](SECURITY.md) · [参与开发](CONTRIBUTING.md) · [版本记录](docs/releases.md)

Windows 可执行文件尚未做 Authenticode 签名。

## 许可证

[MIT](LICENSE) · © 2026 Kude contributors
