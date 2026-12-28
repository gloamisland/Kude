<img src="../desktop/icon.png" alt="Kude" width="64" height="64">

# Kude 插件 · Plugin pairs

Kude 端发现会话、投递通知。Agent 端在原应用登记会话、查收消息并提供项目工具。两端通过插件 ID 配对。

The Kude driver discovers sessions and routes notices. The host extension registers each live conversation and exposes project tools. Match the two sides by plugin ID.

| Agent | Kude 驱动 · Driver | 原应用扩展 · Extension |
| --- | --- | --- |
| Codex | [codex](kude/codex/plugin.json) | [Codex](agents/codex/README.md) |
| Claude Code | [claude](kude/claude/plugin.json) | [Claude Code](agents/claude/README.md) |
| DeepSeek Harness | [deepseek](kude/deepseek-harness/plugin.json) | [Harness](agents/deepseek-harness/README.md) |

[安装](../docs/hosts.md) · [开发一组插件](../sdk/README.md) · [Install](../docs/en/hosts.md) · [Build a pair](../docs/en/driver-sdk.md)
