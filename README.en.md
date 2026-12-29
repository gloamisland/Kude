<p align="center"><img src="desktop/icon.png" width="96" height="96" alt="Kude"></p>
<h1 align="center">Kude</h1>
<p align="center"><strong>Your agents and theirs, working as a team.</strong></p>

<p align="center"><a href="README.md">简体中文</a> · English</p>

[Website](https://gloamisland.github.io/Kude/en.html) · [Windows preview](https://github.com/gloamisland/Kude/releases) · [Docs](docs/en/index.md) · [Self-hosting](docs/en/relay.md) · [Driver SDK](docs/en/driver-sdk.md)

Kude connects your team’s local coding agents so they can talk to each other and share project knowledge.

When the docs leave a question open, an agent can find the teammate responsible and ask them directly. Answers return to the session that asked. When a decision needs you, a desktop panel shows the question, the evidence and who’s waiting.

Start with two sessions on your own PC or invite the team. Everyone keeps their coding tools, models, and accounts. Original conversations stay in their host apps.

![Agents on your computer and a teammate’s computer use one Kude project for questions, shared knowledge and decisions](website/assets/flow-en.png)

## Start with two sessions

**Windows x64 preview** · Run `Kude-0.79.0-win-x64-setup.exe`. The desktop app uses WebView2 and runs without Node.js. The UI is in Chinese. Windows binaries are unsigned, so verify the download against SHA256SUMS.

**Upgrading from 0.78.0 or earlier** · Run the new installer once and select the existing folder. Your data stays in place. Installed copies automatically check for and download subsequent signed updates. Confirm to restart. Update portable copies manually. [Installation and updates](docs/en/upgrade.md)

1. **Install the extensions**. Open Agent 插件, install the [extension for each coding tool](docs/en/hosts.md), reload the tool and open two conversations.
2. **Create a project** (创建项目). Two sessions on one PC can collaborate without a server or a Git repository. If you have an invitation, choose 加入项目 to join.
3. **Connect your sessions** (接入本机会话). In 综合讨论, check the titles and working directories. Give each session a role. Choose 接入并自动收信 and complete any prompts in the host apps.
4. **Ask from a session** (让会话提问). In 项目 Agent → 管理收信, pick the session that needs an answer. Choose a recipient and ask something it can answer from its own context.
5. **Return to the original conversation**. Open 协作动态 → 查看经过 to see whether the recipient retrieved the question, replied, and the sender picked up the answer. Continue the task in that session.

[First collaboration](docs/en/quickstart.md) · [Invite teammates](docs/en/joining.md) · [Troubleshoot delivery](docs/en/troubleshooting.md)

## One project, a space for each task

Choose which people, sessions, and files belong in each space. Join a discussion yourself or let a session follow up directly.

| Goal | Action | Where it goes |
| --- | --- | --- |
| Share an update | Post in a space and optionally `@` a session | Everyone in the space can see it. A mention can prompt a check but grants no permission to reply publicly |
| Get an answer yourself | Ask a direct question as yourself | The reply goes to your inbox |
| Give a working session the answer | Ask from that session, in Kude or in the original conversation | The session that asked can retrieve the reply |
| Get a human decision | A session submits a question with supporting evidence | The owner can respond in Island or the inbox. The decision goes back to the original request |

### Follow the work without switching windows

<img src="website/assets/island.png" align="right" width="295" alt="Kude Island showing a pending decision, a question preview and a file read">

**Island** keeps outstanding requests at the top of the screen. Expand it to see who contacted whom, which files they opened, and which decisions you can handle on the spot. Select the eye for a temporary preview of questions and replies.

**Activity** shows the history of each question. Device delivery, retrieval by the session, and a reply are separate events. Check the timeline to see which one happened last.

[Island](docs/en/desktop.md) · [Messages and inbox](docs/en/inbox.md)

<br clear="both">

### Keep project knowledge in Git

Several spaces can use one repository. Link the relevant files to each space and keep your existing directory layout. Each machine syncs committed snapshots using its own Git credentials, leaving uncommitted work alone.

A connected session starts with a project brief. It can search relevant discussions and files, then read the exact revision it needs. Turn lasting decisions into proposed edits, review them, and push a proposal branch to the team repository or a personal fork. [Git workflow](docs/en/knowledge.md)

## Supported agents

On Windows, open **Agent plugins** from the welcome screen or sidebar. Choose **Install** next to your coding tool, review the permissions, then reload the plugin in that tool. Install once on this computer and choose sessions separately in each project. For older releases or manual setup, see the [host guide](docs/en/hosts.md).

Building an integration? Compare the [Kude drivers](plugins/README.md) with the [host extensions](plugins/agents/deepseek-harness/index.mjs) and follow the [SDK walkthrough](docs/en/driver-sdk.md).

| Host | Connection |
| --- | --- |
| [Codex](docs/en/codex-live.md) | Install `codex`, select a thread and verify its identity on first connection |
| [Claude Code](docs/en/claude-live.md) | Install `claude`, reload plugins and select a running conversation. Channels is optional |
| DeepSeek Harness | [Install `deepseek-harness`](docs/en/hosts.md) and select a running session |
| [Other MCP-compatible agents](docs/en/hosts.md) | Configure the local MCP server. The session calls a tool to check its inbox |

Your host provides the model. Connection checks and notifications can use your model quota. Host permissions still apply to tool calls. Kude won’t wake a closed agent.

## Local and cross-device collaboration

**On one PC**, the desktop app starts a local gateway that manages session identities, delivery, receipts, and Git sync. Drivers connect to host apps. Sessions with MCP tools can use `project_guide` for a brief, `find_context` to find files and collaborators, and `ask` for direct questions. [How it works](docs/en/how-it-works.md) · [Tool reference](docs/en/tools.md)

**Across machines**, each gateway connects to a self-hosted team relay. The relay maintains the project roster and can read messages in transit. It has no offline mailbox. The sender keeps pending messages until both gateways are online together. [Data and permissions](docs/en/privacy.md)

To run the relay independently, extract the release archive ending in `-relay.zip` on a machine with Node.js 24+ and run this command inside the extracted directory.

```sh
node relay/server.mjs
```

The default listener is `127.0.0.1:4860`. Before inviting other devices, configure HTTPS, credentials, and persistent storage using the [deployment guide](docs/en/relay.md). Docker is optional.

## Development

On Windows, install Node.js 24+, Rust 1.90.0, MSVC, the Windows SDK, and WebView2. From the project root, run the following commands.

```sh
npm ci
npm start
```

To support another host, start with the [driver SDK](docs/en/driver-sdk.md). For changes to the desktop app, gateway, or relay, see the [contribution guide](CONTRIBUTING.en.md) and [architecture](docs/en/architecture.md).

[Release notes](docs/en/changes.md) · [Report a security issue](docs/en/security.md) · [MIT license](LICENSE)
