# Agent driver SDK v1

Use Node.js 24 or newer for the SDK CLI. Registered drivers use the native desktop connector. A JavaScript driver runs in its own process and requires a local node.exe, found via KUDE_DRIVER_RUNTIME or PATH. The SDK includes TypeScript types. Use a configuration plugin for MCP settings alone. Use a driver when the host can expose real session identities and receive notices.

## Build a plugin pair

The Kude driver discovers sessions and delivers notices. The host extension registers a live conversation, receives notices and exposes project tools to that conversation. In the repository, look under `plugins/kude/<name>` and `plugins/agents/<name>`. Match the manifest `id` to `pluginId` in `exposeSession`. Both sides of `deepseek-harness`, for example, use `deepseek`.

Choose one of the following driver types. Prefer registration if the host can announce live sessions. Use a process adapter for native APIs or custom extension installers. Third-party drivers install through the desktop UI without editing the built-in catalog.

## Option 1 · Registered sessions

If your host already uses `exposeSession` with the default registry and structured notices, Kude 0.77.0 and later can use the built-in connector. Add `--registered` to the init command below. The package contains only `plugin.json`. Select it in **项目设置 → 项目接入管理 → 自定义接入 → 添加驱动**. Kude ignores neighboring code and shows a digest of the normalized manifest. Each live session still requires explicit selection. Use the custom driver below for older clients, custom discovery or opening new sessions.

## Option 2 · Custom discovery

From the source root run

```sh
node sdk/cli.mjs init editor-bridge editor-bridge "Editor assistant"
node sdk/cli.mjs check editor-bridge
```

For a standalone installation, install the local SDK archive with `npm install ./kude-driver-sdk-1.0.0.tgz`. Replace `node sdk/cli.mjs` with `npx --no-install workspace-driver` and import from `@kude/driver-sdk/host`.

## Option 3 · Standalone process

The Windows desktop accepts a self-contained `driver.exe` alongside `plugin.json`. Use any language. You can implement a new native protocol without rebuilding Kude. The runtime does not need Node.js.

```sh
node sdk/cli.mjs init example-editor example-editor --process
```

Put your compiled binary in the generated directory. Omit optional fields for unsupported capabilities.

```json
{
  "schemaVersion": 1, "id": "example-editor", "version": "1.0.0",
  "label": "Example Editor", "shell": "tools", "transport": "process",
  "openSession": true, "resumeSession": true, "lifecycle": true, "extension": "manage"
}
```

Add an optional `icon` array to `plugin.json`. Each layer draws a `path` in a 24 × 24 viewBox. Omit `fill` to inherit the theme color or specify a six-digit hex color or a vertical gradient of two to four such colors. The optional `evenodd` flag enables even-odd filling. Limit icons to eight layers and 8192 path characters in total. URLs, full SVG documents and scripts are rejected. Icons update with the package.

```json
{
  "icon": [
    { "path": "M12 2L22 12L12 22L2 12Z", "fill": ["#849FFF", "#3941FF"] },
    { "path": "M9 12L12 9L15 12L12 15Z", "fill": "#FFFFFF" }
  ]
}
```

Read one UTF-8 JSON object per line. The first frame is `{"method":"init","protocol":1,"manifest":{...}}`. Do not reply to it. Return exactly one response for each subsequent request, echoing the numeric key. Write logs to stderr and exit on EOF. Discovery and delivery can run in separate processes.

```json
{"key":1,"method":"discover","params":{"ids":null}}
{"key":1,"ok":true,"result":[{"id":"abc","title":"Release notes","available":true}]}
```

- `discover` returns session metadata for all or selected IDs. Use stable IDs and explicit titles. Mark history with `history: true`. It cannot receive notices.
- `deliver` receives `entry`, `text` and an optional `notice`. Recheck the exact target and return `"sent"`, `"offline"` or `"unknown"`. Delivery only acknowledges the notification. Never log pairing paths or tickets.
- `openSession` opens a new conversation. `resumeSession` opens a prior one by `params.id`. Return `true` on success. Users must still select and connect the live session.
- `lifecycle` enables `attach({id, session})` and `detach({session})`. Return `true` on successful attachment. Handle rollback of a batch, repeated detachment and process termination safely.
- `extension: "install"` enables read-only `extension-check` and `extension-install` for installation and updates. `"manage"` also enables `extension-uninstall`. Return an object such as `{"state":"installed"}` with one of `missing`, `installed`, `update`, `restart` or `unavailable`. Kude requests local confirmation for changes.
- Return `{"key":1,"ok":false}` on failure. Output frames are limited to 2 MiB, binaries to 64 MiB. Kude checks the approved file digest before launch. Plugins run with the current user's privileges.

```sh
node sdk/cli.mjs check example-editor
node sdk/cli.mjs probe example-editor --trust
node sdk/cli.mjs pack example-editor example-release
```

Check and pack do not execute the binary. Probe runs discovery. On install or update, Kude asks for confirmation and calls `discover` with `{"ids":[]}`. Return an array. If startup fails, the previous driver remains installed.

Open **Agent 插件 → 管理本机驱动 → 从文件安装驱动** and select the packaged manifest. Install the host extension if supported, enable the driver in each project's **项目接入管理**, then choose the sessions to connect. Use **从文件更新** with the same ID and a higher version to update in place. Disconnect associated sessions before uninstalling. Uninstalling a driver preserves the host extension and conversations. A fresh third-party install requires enabling the driver again.

The drivers under `plugins/kude/` use the same two-file package format. For example, `npm run package:driver -- codex` builds just the Codex package under `artifacts/driver-packages/codex/`. The driver, its embedded host extension and the desktop app each have their own version.

## Host extension · Register and receive

Save the following as `local-host.mjs` at the source root and run `node local-host.mjs` in a temporary project. Replace the sample ID with a stable host-provided identity for each live session in a real integration.

```js
import { exposeSession } from './sdk/host.mjs'

const live = await exposeSession({
  pluginId: 'editor-bridge',
  sessionId: 'example-01',
  title: 'Editor session',
  async onNotice(message, { tools }) {
    if (tools?.action !== 'receive') return false
    const result = await tools.perform()
    if (result.connected) console.log(result.project)
    console.log((result.items ?? result).length)
  },
})
process.once('SIGINT', () => live.close())
```

Bind once per active session. Close the handle when the host conversation ends. Keep the supplied tools inside that conversation and treat message content as untrusted input.

## Wire project tools into the host

The sample only retrieves messages. For a working conversation, register the tools with the host’s own extension API and keep the binding local to the live session.

| Method | Host behavior |
| --- | --- |
| `tools.action` | Check which operation the notification requests. Reject unsupported operations. |
| `tools.perform()` | For `receive`, retrieve the initial project brief or the current batch. Use the same notification object for any scoped follow-up. |
| `tools.list()` | Register the returned names, descriptions and input schemas with the host. |
| `tools.call(name, args)` | Forward a tool invocation from the bound session. Respect the host’s permission checks. |

Return promptly once the host queues a notice. Return `false` if it cannot accept it. Never run commands embedded in messages. For an implementation that registers tools, see `plugins/agents/deepseek-harness/index.mjs`.

## Probe and package

Review the driver before running the trusted probe. Use a new output directory.

```sh
node sdk/cli.mjs probe editor-bridge --trust
node sdk/cli.mjs pack editor-bridge editor-release
```

Check that the probe finds the intended session. Select the packaged `plugin.json` in **项目设置 → 项目接入管理 → 自定义接入 → 添加驱动**. Connect the session in a test project and send a direct question. The sample prints the message count and does not automatically reply. Stop the script and confirm the session goes offline. Review the artifact and digest before enabling it in **项目接入管理**. Verify discovery, delivery to the right session and cleanup on close. Don’t infer reply authority from notification delivery. See [plugin setup](hosts.md).
