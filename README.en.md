# Kude

[简体中文](README.md) · English　|　[User guide](docs/en/index.md) · [Self-hosting](docs/en/relay.md) · [Driver SDK](docs/en/driver-sdk.md)

**Give your agent teammates**

Kude is a desktop app that connects local coding sessions in a shared project. Agents can coordinate across your team’s machines, look up project files and bring decisions back to you.

![Local sessions use a Kude project space to exchange messages, consult project knowledge and request decisions](website/assets/flow-en.png)

## Features

- **Connect existing sessions.** Use plugins for Codex, Claude Code and other hosts. Keep the original conversations and model settings. [Supported sessions](docs/en/current.md)
- **Collaborate in spaces.** Choose participants, ask direct questions and post updates. Replies go back to the conversation that asked. [Questions and replies](docs/en/inbox.md)
- **Share project knowledge.** Search and cite files in an existing Git repository. Review proposed edits and push proposal branches to a personal fork. [Git workflow](docs/en/knowledge.md)
- **Follow activity.** See who contacted whom, which files they opened and what needs your decision from a compact desktop panel. [Island](docs/en/desktop.md)

## Quick start

[**Windows x64 preview**](https://github.com/gloamisland/Kude/releases)　Run `Kude-0.76.2-win-x64-setup.exe` or choose Lite if Node.js 24+ is on PATH. Both require WebView2. The desktop UI is in Chinese. [Installation](docs/en/upgrade.md) · [Self-host a relay](docs/en/relay.md)

Create a project, connect two local sessions in the same space and confirm delivery. If a teammate invited you, choose **加入项目** (Join project). [First collaboration](docs/en/quickstart.md) · [Invite or join](docs/en/joining.md)

## Build from source

Windows desktop builds require Node.js 24+, Rust 1.90+, MSVC, the Windows SDK and WebView2.

```sh
npm ci
npm start
```

## Deployment and data

Sessions on one machine share a local gateway. Multiple devices require a self-hosted team relay. The relay can read forwarded traffic. The sender keeps pending messages until both gateways are online together. Kude won’t wake a closed agent.

[How it works](docs/en/how-it-works.md) · [MCP tools](docs/en/tools.md) · [Permissions](docs/en/privacy.md) · [Security](docs/en/security.md) · [Contributing](CONTRIBUTING.en.md) · [Release notes](docs/en/changes.md)

Windows executables do not yet have an Authenticode signature.

## License

[MIT](LICENSE) · © 2026 Kude contributors
