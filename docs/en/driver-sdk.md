# Agent driver SDK v1

Use Node.js 24 or newer. The SDK includes TypeScript types. Use a configuration plugin for MCP settings alone. Use a driver when the host can expose real session identities and receive notices.

## Connect registered sessions

If your host already uses `exposeSession` with the default registry and structured notices, source builds can use the built-in connector. Add `--registered` to the init command below. The package contains only `plugin.json`. Select it in **Agent 插件 → 安装本机驱动**. Kude ignores neighboring code and shows a digest of the normalized manifest. Each live session still requires explicit selection. Use the custom driver below for older clients, custom discovery or opening new sessions.

## Create a driver

From the source root run

```sh
node sdk/cli.mjs init editor-bridge editor-bridge "Editor assistant"
node sdk/cli.mjs check editor-bridge
```

For a standalone installation, install the local SDK archive with `npm install ./kude-driver-sdk-1.0.0.tgz`. Replace `node sdk/cli.mjs` with `npx --no-install workspace-driver` and import from `@kude/driver-sdk/host`.

## Expose one session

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

## Probe and package

Review the driver before running the trusted probe. Use a new output directory.

```sh
node sdk/cli.mjs probe editor-bridge --trust
node sdk/cli.mjs pack editor-bridge editor-release
```

Check that the probe finds the intended session. Review the artifact and digest before enabling it in **Agent 插件**. Verify discovery, delivery to the right session and cleanup on close. Don’t infer reply authority from notification delivery. See [plugin setup](hosts.md).
