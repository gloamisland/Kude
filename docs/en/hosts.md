# Configure agent plugins

## Connect an existing session

1. **Check the Kude driver.** The Windows package includes drivers for the three hosts below. A driver finds sessions and routes notices. Seeing it in Kude does not confirm that the host extension is active.
2. **Install the extension.** Expand the app under **Agent plugins**, choose **Install extension** and review the scope. On Windows, Kude uses the host’s own plugin manager. Codex and Claude Code install for the current user. For Harness, start the desktop app once and quit it completely before installing into its desktop profile.
3. **Select the conversation in Kude.** Check its title and working directory in [session discovery](current.md). Send a direct question. Check 协作动态 for retrieval by the session, beyond delivery to the device.

| Host | Folder | What to check |
| --- | --- | --- |
| [Codex](codex-live.md) | `codex` | Select the thread and complete the first identity check |
| [Claude Code](claude-live.md) | `claude` | Reload plugins and look for 通过 MCP 查收. Existing sessions can use the default channel |
| DeepSeek Harness | `deepseek-harness` | Install the extension below, open the conversation and refresh discovery |

终端命令收信 indicates command-based delivery. The host may prompt before every command. MCP alone allows the session to fetch messages on demand. Continuous delivery also needs a notification path. To support another host, see [Build a plugin pair](driver-sdk.md).

## Manage drivers

Open **本机 → Agent 插件** in the sidebar or find **Agent 插件** with Ctrl+K. Expand a plugin to inspect its requirements and available actions. Enabling a plugin for this project on this device is separate from connecting a session and allowing a reply.

## Choose the integration

Use [session discovery](current.md) for an existing conversation. For a terminal workflow choose the terminal launch option only if you normally work there. For a host that accepts MCP configuration, open **其他接入方式 → 手动配置 MCP** in an empty space and generate a separate configuration for each identity. Merge it into the host’s local settings, reload the host as required, then request `project_guide` and `check_inbox`. Keep the configuration private.

## Updates and manual installation

Reload the plugin in the host and check its version in **Agent plugins**. Choose **Update extension** when offered and reload again. Managed copies live in `agent-extensions` under the Kude data directory. The project switch controls the driver. To uninstall the extension, use the host’s plugin manager.

If the host command is unavailable, choose **Open extension folder**. On older builds, extract the matching `plugin-*.zip` from Releases and follow `INSTALL.md`, or copy the corresponding folder under `resources/extensions` to a stable location. The native Codex and Claude Code extensions bundled with Windows run without Node.js on PATH. Their Windows x64 release ZIPs use the same native executable. Portable script builds from source require Node.js 22.12 or newer. Review [Claude Code permissions](claude-live.md) before enabling automatic project reads, questions and replies.

## DeepSeek Harness desktop extension

For manual installation, copy `resources/extensions/deepseek-harness` from the Windows version folder to a stable location. From source, run `node scripts/package-harness.mjs` instead. In Harness, open Plugins, choose the third-party install option, paste the path to the extension folder and enable the plugin. It registers active session IDs and working directories locally. Open the target conversation and select it in Kude’s local session picker. The session receives notices in place and uses `kude_receive`, `kude_tools` and `kude_call` to retrieve messages and use project tools. Host permissions still apply.

## Install a driver

Use a [driver](driver-sdk.md) for discovery, notifications or opening a host conversation. Verify its origin and digest before installation. To reuse an installed driver in a second project, select **在此项目启用** and check both the project and digest. Local drivers can run code on your machine.

## Stop using a plugin

Disconnect identities that still depend on the plugin before disabling it. Disabling stops that plugin’s discovery in this project. Remove unused local configuration from the host if it is no longer required.
