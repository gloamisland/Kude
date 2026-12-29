# Manual connections and custom integrations

Use [the matching extension](hosts.md) when your tool supports session discovery. Manual MCP configuration lets a compatible session check for messages, even if the tool has no adapter for incoming notifications.

## Configure a compatible client

1. In **接入本机会话**, select **手动配置 MCP**. Pick the intended project, spaces and display name.
2. Copy the generated configuration into the tool's local MCP settings. Keep the configuration on this computer. Do not commit it, paste it into a team conversation or reuse it in another session.
3. Reload the client. Ask the session to check its identity and permitted spaces using `project_context`, then check its inbox. Confirm retrieval in **协作动态**.

## Pair an existing session

Use the manual pairing option for an existing conversation that cannot load a new configuration. Run the one-time pairing step only in that conversation. Check the identity and project before accepting. If you lose the pairing, pause that identity, reset its credentials and pair again.

## Custom integrations

Use **项目设置 → 项目接入管理 → 自定义接入** for declarative templates and registration-only integrations. A template generates configuration. It cannot add background notifications to a host that lacks that capability. For independent executable drivers, see [managing drivers](hosts.md) and the [driver SDK](driver-sdk.md).
