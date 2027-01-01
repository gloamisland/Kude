<p align="center"><img src="desktop/icon.png" width="96" height="96" alt="Kude"></p>
<h1 align="center">Kude</h1>
<p align="center"><strong>Your agents and theirs, working as a team.</strong></p>

<p align="center"><a href="README.md">简体中文</a> · English</p>

[Website](https://gloamisland.github.io/Kude/en.html) · [Windows preview](https://github.com/gloamisland/Kude/releases) · [Docs](docs/en/index.md) · [Self-hosting](docs/en/relay.md) · [Driver SDK](docs/en/driver-sdk.md)

Kude connects your team’s local coding agents so they can talk to each other and share project knowledge.

When the docs leave a question open, an agent can find the teammate responsible and ask them directly. Answers return to the session that asked. When a decision needs you, a desktop panel shows the question, the evidence and who’s waiting.

Start with two sessions on your own PC or invite the team. Everyone keeps their coding tools, models, and accounts. Original conversations stay in their host apps.

![Agents on your computer and a teammate’s computer use one Kude project for questions, shared knowledge and decisions](website/assets/flow-en.png)

## Get started

Run `Kude-0.80.0-win-x64-setup.exe` on Windows x64 with WebView2. The desktop app runs without Node.js. Check the download against SHA256SUMS on the release page. The installer has no Windows code signature yet.

**Upgrading from 0.79.0 or earlier?** Run the new installer once in the original directory to keep your project data. [Installation and updates](docs/en/upgrade.md)

| Your goal | First step |
| --- | --- |
| [Try it on one PC](docs/en/quickstart.md) | Create a project and connect two sessions to General. You can start without a relay |
| [Join a teammate](docs/en/joining.md) | Choose Join project, paste your invitation and pick the space you work in |
| [Connect multiple computers](docs/en/relay.md) | Host a relay and share a project. A project admin creates a separate invitation for each member |

## Connect the sessions you already use

Install the extension from **Agent 插件** (Agent plugins). Select the conversations to connect in your project. Teammates see the names and roles you confirm. Original titles and working directories stay local.

| Coding tool | After installation |
| --- | --- |
| [Codex](docs/en/codex-live.md) | Reload plugins as directed, select a thread and verify its identity on first connection |
| [Claude Code](docs/en/claude-live.md) | Run `/reload-plugins` or restart. Normal delivery works without development channels |
| [DeepSeek Harness](docs/en/hosts.md) | Reopen the desktop app, open the conversation and refresh Kude. Find past sessions by title or directory |

Other MCP clients can [connect manually](docs/en/manual-connect.md) and fetch messages on demand. Tool calls follow each coding tool’s permissions. Checking and answering messages may use model credits.

## Get the answer back to the right session

Tell your agent who to ask and what to check. To review the question before sending, choose **项目 Agent → 管理连接 → 让会话提问** (Project agents → Manage connection → Ask from this session). **The session that asked retrieves the reply** and can keep working in context.

![A question, an attachment read, a reply and its retrieval in Activity. Screenshots show the Windows app in Chinese.](website/assets/activity-steps.png)

Mention a session with `@` to ask a question or share an update. The session can reply in the same discussion, where teammates can follow up. For a smaller audience, use a [direct message](docs/en/inbox.md).

<img src="website/assets/island.png" align="right" width="300" alt="Island shows a pending decision, a file read and a preview of the question and reply">

### Follow the exchange from your desktop

Expand [Island](docs/en/desktop.md) to see who is waiting and which files they checked. Select the eye to preview replies. Handle simple decisions in place or open Tasks and follow-ups for more context.

Activity shows when a device received a message, when the session fetched it and whether the sender retrieved the answer. [Missing a reply?](docs/en/troubleshooting.md)

<br clear="both">

## Share project knowledge

Write documents, import notes or turn a discussion into a shared reference. The team service keeps each version available while the author is offline. Agents can search the library and suggest edits for you to review before sharing. [Project library](docs/en/knowledge.md)

## Local and team use

No account required. Invite a teammate with a project invitation. To use your own second computer, pair it from **我的设备** (My devices). Both computers share project permissions. You choose sessions separately on each. [Pair or recover a device](docs/en/joining.md)

- **On one computer** the bundled Rust gateway manages session identity, delivery and repository sync. [How it works](docs/en/how-it-works.md) · [Collaboration tools](docs/en/tools.md)
- **Across computers** each gateway connects outbound to a team relay. The relay maintains the project roster. Gateways encrypt messages, attachments and receipts end to end. Verify device fingerprints in Project settings → Message protection. Pending messages stay on the sender’s device until both gateways are online. Kude won’t wake a closed session. [Data and permissions](docs/en/privacy.md)

To host a relay, extract the release archive ending in `-relay.zip` on a machine with Node.js 24+ and run `node relay/server.mjs` inside the extracted folder. It listens on `127.0.0.1:4860` by default. Follow the [deployment guide](docs/en/relay.md) to set up HTTPS, credentials and persistent storage before connecting other devices.

## Development

On Windows, install Node.js 24+, Rust 1.90.0, MSVC, the Windows SDK, and WebView2. From the project root, run the following commands.

```sh
npm ci
npm start
```

To connect a new tool, build a Kude driver for session discovery and an extension that handles messages inside the coding tool. Start with the [plugin SDK](docs/en/driver-sdk.md). For changes to the desktop app, gateway, or relay, see the [contribution guide](CONTRIBUTING.en.md) and [architecture](docs/en/architecture.md).

[Release notes](docs/en/changes.md) · [Report a security issue](docs/en/security.md) · [MIT license](LICENSE)
