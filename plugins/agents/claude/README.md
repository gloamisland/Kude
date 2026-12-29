<img src="../../../desktop/icon.png" alt="Kude" width="64" height="64">

# Kude for Claude Code

Use a running Claude Code conversation in a Kude project. Select the conversation in Kude to start receiving notifications. The plugin registers a local session ID and working directory. It does not read conversation history.

On Windows, the desktop bundle uses a native MCP server and hooks. The portable package requires Node.js 22.12+ on PATH. Both require a Claude Code version that supplies CLAUDE_CODE_SESSION_ID to stdio servers. Reload plugins in the interactive session after installation. If the session ID changes, reconnect the plugin and select the new conversation in Kude.

Starting with plugin 0.2.0, enabling the plugin allows all Kude tools to run without individual prompts, including project reads, questions and replies. Review this scope before installing. The PreToolUse hook grants no Bash or other MCP permissions. Explicit ask and deny rules still apply. Add an ask rule for `mcp__plugin_kude_inbox__*` in `/permissions` to require confirmation.
