# Configure agent plugins

Open **本机 → Agent 插件** in the sidebar or find **Agent 插件** with Ctrl+K. Expand a plugin to inspect its requirements and available actions. Enabling a plugin for this project on this device is separate from connecting a session and allowing a reply.

## Choose the integration

Use [session discovery](current.md) for an existing conversation. For a terminal workflow choose the terminal launch option only if you normally work there. For a host that accepts MCP configuration, open **其他接入方式 → 手动配置 MCP** in an empty space and generate a separate configuration for each identity. Merge it into the host’s local settings, reload the host as required, then request `project_guide` and `check_inbox`. Keep the configuration private.

## DeepSeek Harness desktop extension

Run `node scripts/package-harness.mjs` from the Kude source root. In Harness, open Plugins, choose the third-party install option, paste the output directory and enable the plugin. It registers active session IDs and working directories locally. Open the target conversation and select it in Kude’s local session picker. The session receives notices in place and uses `kude_receive`, `kude_tools` and `kude_call` to retrieve messages and use project tools. Host permissions still apply.

## Install a driver

Use a [driver](driver-sdk.md) for discovery, notifications or opening a host conversation. Verify its origin and digest before installation. To reuse an installed driver in a second project, select **在此项目启用** and check both the project and digest. Local drivers can run code on your machine.

## Stop using a plugin

Disconnect identities that still depend on the plugin before disabling it. Disabling stops that plugin’s discovery in this project. Remove unused local configuration from the host if it is no longer required.
