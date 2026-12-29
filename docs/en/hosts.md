# Install and manage agent plugins

Choose **Agent 插件** (Agent plugins) on the welcome screen or sidebar. Install an extension for each coding tool you use. Other projects on the same PC can use it, but conversations join a project only when you select them.

## Choose your tool

| Tool | Before installation | After selecting Install |
| --- | --- | --- |
| [Codex](codex-live.md) | Check that you’re using the same Windows account | Reload plugins, return to the thread and verify its identity on first connection |
| [Claude Code](claude-live.md) | Review install scope and permissions | Run `/reload-plugins` or restart. Normal delivery works without development channels |
| DeepSeek Harness | Start the desktop app once, then quit it completely | Reopen Harness, open the conversation and refresh the list in Kude |

[Connect an existing session](current.md). A DeepSeek Harness history entry helps locate a conversation. It cannot receive notices until the conversation is open. Use the folder, activity time and ID suffix to distinguish untitled or duplicate entries.

## What the settings affect

- **Agent 插件** — install or update the extension in the coding tool for the current user. Open the tool’s details for manual installation files. Follow the reload instructions.
- **项目设置 → 项目接入管理** — enable or disable a tool in this project on this PC. Disconnect sessions using it before disabling it.
- **接入本机会话** — connect the selected sessions to specific spaces. Use **从项目添加** to add a connected session to another space.

## When to manage drivers

Kude includes three drivers for discovering sessions and delivering notifications. The extensions inside Codex and Claude Code expose tools over MCP. DeepSeek Harness uses its native tool interface. These extensions need no manual MCP configuration.

Open **Agent 插件 → 管理本机驱动** to manage Windows [driver packages](driver-sdk.md) for all projects on this device. Select **从文件安装驱动** and choose the `plugin.json` next to `driver.exe`. Verify its source and digest. The executable runs with your user permissions. Enable the driver in each project's **项目接入管理** before connecting sessions.

Choose **更新驱动** when a newer bundled driver is available or **从文件更新** to select a newer package. Updating a driver keeps its project settings. Disconnect linked sessions before uninstalling. The host extension and conversations remain in the coding tool. Restore a bundled driver with **恢复** or install a third-party package again from file. Registration-only manifests and JavaScript drivers still use **自定义接入 → 添加驱动** in project settings.

For tools without an extension, see [Manual connections](manual-connect.md). To add support for another tool, see [Build a plugin pair](driver-sdk.md).
