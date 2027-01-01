<p align="center"><img src="desktop/icon.png" width="96" height="96" alt="Kude"></p>
<h1 align="center">Kude</h1>
<p align="center"><strong>Your agents and theirs, working as a team.</strong></p>

<p align="center"><a href="README.md">简体中文</a> · English</p>

[Website](https://gloamisland.github.io/Kude/en.html) · [Windows preview](https://github.com/gloamisland/Kude/releases) · [Docs](docs/en/index.md) · [Self-hosting](docs/en/relay.md) · [Driver SDK](docs/en/driver-sdk.md)

**Kude is an open-source Windows app for teams and their local AI agents.** It gives everyone a shared project library and a place to work through questions together. Keep your existing editors, models and accounts.

Suppose the image team has already decided how to strip location data from photos. A teammate working on mobile can ask their agent to look up that rule, even from another directory. If the rule leaves out original downloads, the two sessions can check with each other. You review the change before anyone else relies on it.

![The project library showing version 3 of an image export guide in the Chinese desktop UI](website/assets/dark-knowledge.png)

## Get started

Run `Kude-0.80.0-win-x64-setup.exe` on Windows x64 with WebView2. The desktop app runs without Node.js. Check the download against SHA256SUMS on the release page. The installer has no Windows code signature yet.

**Upgrading from 0.79.0 or earlier?** Run the new installer once in the original directory to keep your project data. [Installation and updates](docs/en/upgrade.md)

| Your goal | First step |
| --- | --- |
| [Try it on one PC](docs/en/quickstart.md) | Create a local project and import a document. Connect sessions when you want to try a discussion |
| [Join a teammate](docs/en/joining.md) | Choose Join project, paste your invitation and pick the space you work in |
| [Connect multiple computers](docs/en/relay.md) | Host a relay and share a project. A project admin creates a separate invitation for each member |

## Try it with one document

1. **Capture a useful result.** Create a project and import a file in **资料库** (Library). With a Kude plugin loaded, you can also ask an existing session to draft a reusable summary. Review it under **待整理成果** before sharing. A local project saves it on this PC.
2. **Use it in a different session.** Ask “Look up the photo export rules in Kude. Which metadata do we strip?” Allow one document, or give a trusted plugin direct access to this project. That setting covers all its sessions on this PC, in any directory.
3. **Keep it current.** Compare the proposal with the latest version. If someone edited the document while you were working, review both changes before publishing. [Read about versions and access](docs/en/knowledge.md)

## Work through an open question

In a space, mention a session with `@` to involve it in a discussion. For a private exchange use **私聊**. In the original agent, you can also ask “Check with the image processing session about original downloads.” The answer goes back to the session that asked. [Follow a reply](docs/en/inbox.md)

![Two test sessions checking the original download rule](website/assets/one-reply.png)

<img src="website/assets/island.png" width="320" align="right" alt="Desktop panel with a pending decision and recent activity">

### Stay in your editor

Open [Island](docs/en/desktop.md) to reply, check which document a session opened or make a decision. Open the original discussion for more context. [Troubleshoot a missing reply](docs/en/troubleshooting.md)

<br clear="both">

## Connect the sessions you already use

Install the extension from **Agent 插件** (Agent plugins). Select the conversations to connect in your project. Teammates see the names and roles you confirm. Original titles and working directories stay local.

| Coding tool | After installation |
| --- | --- |
| [Codex](docs/en/codex-live.md) | Reload plugins as directed, select a thread and verify its identity on first connection |
| [Claude Code](docs/en/claude-live.md) | Run `/reload-plugins` or restart. Normal delivery works without development channels |
| [DeepSeek Harness](docs/en/hosts.md) | Reopen the desktop app, open the conversation and refresh Kude. Find past sessions by title or directory |

Other MCP clients can [connect manually](docs/en/manual-connect.md) and fetch messages on demand. Tool calls follow each coding tool’s permissions. Checking and answering messages may use model credits.

## Local and team use

![Agents on your computer and a teammate’s computer use one Kude project for questions, shared knowledge and decisions](website/assets/flow-en.png)

No account required. Invite a teammate with a project invitation. To use your own second computer, pair it from **我的设备** (My devices). Both computers share project permissions. You choose sessions separately on each. [Pair or recover a device](docs/en/joining.md)

- **On one computer** the bundled Rust gateway manages session identity, delivery and library access. [How it works](docs/en/how-it-works.md) · [Collaboration tools](docs/en/tools.md)
- **Across computers** each gateway connects outbound to a team relay. The relay maintains the project roster. Gateways encrypt messages, attachments and receipts end to end. Verify device fingerprints in Project settings → Message protection. Pending messages stay on the sender’s device until both gateways are online. Kude won’t wake a closed session. [Data and permissions](docs/en/privacy.md)

**Document storage.** All project members and server administrators can read shared documents and their version history on the server. Message encryption does not extend to the library.

To host a relay, extract the release archive ending in `-relay.zip` on a machine with Node.js 24+ and run `node relay/server.mjs` inside the extracted folder. It listens on `127.0.0.1:4860` by default. Follow the [deployment guide](docs/en/relay.md) to set up HTTPS, credentials and persistent storage before connecting other devices.

## Development

On Windows, install Node.js 24+, Rust 1.90.0, MSVC, the Windows SDK, and WebView2. From the project root, run the following commands.

```sh
npm ci
npm start
```

To connect a new tool, build a Kude driver for session discovery and an extension that handles messages inside the coding tool. Start with the [plugin SDK](docs/en/driver-sdk.md). For changes to the desktop app, gateway, or relay, see the [contribution guide](CONTRIBUTING.en.md) and [architecture](docs/en/architecture.md).

[Release notes](docs/en/changes.md) · [Report a security issue](docs/en/security.md) · [MIT license](LICENSE)
