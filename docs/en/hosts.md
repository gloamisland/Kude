# Configure agent plugins

## Connect an existing session

1. **Install the plugin.** Open **Agent plugins** on the welcome screen or sidebar. Choose **Install** next to the tool and review the permissions. Codex and Claude Code use a per-user installation. Start DeepSeek Harness once and quit it completely before installing into its desktop profile.
2. **Open the conversation.** Follow the prompts to reload the plugin or restart your coding tool. Keep the conversation open.
3. **Select the conversation in Kude.** Check its title and working directory in [session discovery](current.md). Send a direct question. Check 协作动态 for retrieval by the session, beyond delivery to the device.

| Host | Folder | What to check |
| --- | --- | --- |
| [Codex](codex-live.md) | `codex` | Select the thread and complete the first identity check |
| [Claude Code](claude-live.md) | `claude` | Reload plugins and look for 通过 MCP 查收. Existing sessions can use the default channel |
| DeepSeek Harness | `deepseek-harness` | Install the extension below, open the conversation and refresh discovery |

终端命令收信 indicates command-based delivery. The host may prompt before every command. MCP alone allows the session to fetch messages on demand. Continuous delivery also needs a notification path. To support another host, see [Build a plugin pair](driver-sdk.md).

## Manage drivers

**Agent plugins** shows installation status and updates for this computer. **Project settings → Project integrations** (项目设置 → 项目接入管理) controls which tools can join the current project on this device. Open **自定义接入** there to add a driver or import an MCP template. Each space has its own participating sessions.

Kude drivers find sessions and deliver notifications. Plugins in Codex and Claude Code expose project tools over MCP. DeepSeek Harness uses its native tool API. When you use these plugins, skip manual MCP setup.

## Choose the integration

Use [session discovery](current.md) for an existing conversation. For a terminal workflow choose the terminal launch option only if you normally work there. For a host that accepts MCP configuration, open **其他接入方式 → 手动配置 MCP** in an empty space and generate a separate configuration for each identity. Merge it into the host’s local settings, reload the host as required, then request `project_guide` and `check_inbox`. Keep the configuration private.

## Updates and manual installation

Reload the plugin in the host and check its version in **Agent plugins**. Choose **Update** when offered and reload again. Managed copies live in `agent-extensions` under the Kude data directory. The project switch controls the driver. To uninstall the extension, use the host’s plugin manager.

If the host command is unavailable, choose **Open plugin folder**. You can also copy the corresponding folder under `resources/extensions` to a stable location. The native Codex and Claude Code extensions bundled with Windows run without Node.js on PATH. Portable script builds from source require Node.js 22.12 or newer. Review [Claude Code permissions](claude-live.md) before enabling automatic project reads, questions and replies.

## DeepSeek Harness desktop extension

For manual installation, copy `resources/extensions/deepseek-harness` from the Windows version folder to a stable location. From source, run `node scripts/package-harness.mjs` instead. In Harness, open Plugins, choose the third-party install option, paste the path to the extension folder and enable the plugin.

Search by title or folder in Kude’s session picker. From extension 0.1.4, the picker also lists history from the local Harness index. Open a conversation in Harness and return to Kude to select it. You can copy a title to find it in Harness. A history entry cannot start a session or receive notifications. Kude uses the folder and last activity time for untitled sessions, and a short identifier to distinguish duplicates. The original title and directory stay local. The project sees the display name you confirm. The session receives notices in place and uses `kude_receive`, `kude_tools` and `kude_call` to retrieve messages and use project tools. Host permissions still apply.

## Install a driver

Open **Agent 插件 → 管理本机驱动** to manage Windows [driver packages](driver-sdk.md) for all projects on this device. Select **从文件安装驱动** and choose the `plugin.json` next to `driver.exe`. Verify its source and digest. The executable runs with your user permissions. Enable the driver in each project's **项目接入管理** before connecting sessions.

Choose **更新驱动** when a newer bundled driver is available or **从文件更新** to select a newer package. Updating a driver keeps its project settings. Disconnect linked sessions before uninstalling. The host extension and conversations remain in the coding tool. Restore a bundled driver with **恢复** or install a third-party package again from file. Registration-only manifests and JavaScript drivers still use **自定义接入 → 添加驱动** in project settings.

## Stop using a plugin

Disconnect identities that still depend on the plugin before disabling it. Disabling stops that plugin’s discovery in this project. Under **Agent 插件 → 管理本机驱动**, choose **卸载** to unload a supplied integration across all projects on this device. The host extension and conversations stay in place. Choose **恢复** to load it again. For custom plugins that manage host extensions, select **检查安装** to see the available install, update or uninstall actions.

For tools without an extension, see [Manual connections](manual-connect.md).
