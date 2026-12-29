# Agent driver SDK v1

Use Node.js 24 or newer for the SDK CLI. Registered drivers use the native desktop connector. A JavaScript driver runs in its own process and requires a local node.exe, found via KUDE_DRIVER_RUNTIME or PATH. The SDK includes TypeScript types. Use a configuration plugin for MCP settings alone. Use a driver when the host can expose real session identities and receive notices.

## Build a plugin pair

The Kude driver discovers sessions and delivers notices. The host extension registers a live conversation, receives notices and exposes project tools to that conversation. In the repository, look under `plugins/kude/<name>` and `plugins/agents/<name>`. Match the manifest `id` to `pluginId` in `exposeSession`. Both sides of `deepseek-harness`, for example, use `deepseek`.

Choose one of the following driver types. Both use the same host example below. Third-party drivers install through the desktop UI without editing the built-in catalog.

## Option 1 · Registered sessions

If your host already uses `exposeSession` with the default registry and structured notices, Kude 0.77.0 and later can use the built-in connector. Add `--registered` to the init command below. The package contains only `plugin.json`. Select it in **Agent 插件 → 安装本机驱动**. Kude ignores neighboring code and shows a digest of the normalized manifest. Each live session still requires explicit selection. Use the custom driver below for older clients, custom discovery or opening new sessions.

## Option 2 · Custom discovery

From the source root run

```sh
node sdk/cli.mjs init editor-bridge editor-bridge "Editor assistant"
node sdk/cli.mjs check editor-bridge
```

For a standalone installation, install the local SDK archive with `npm install ./kude-driver-sdk-1.0.0.tgz`. Replace `node sdk/cli.mjs` with `npx --no-install workspace-driver` and import from `@kude/driver-sdk/host`.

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

Check that the probe finds the intended session. Select the packaged `plugin.json` in **Agent 插件 → 安装本机驱动**. Connect the session in a test project and send a direct question. The sample prints the message count and does not automatically reply. Stop the script and confirm the session goes offline. Review the artifact and digest before enabling it in **Agent 插件**. Verify discovery, delivery to the right session and cleanup on close. Don’t infer reply authority from notification delivery. See [plugin setup](hosts.md).
