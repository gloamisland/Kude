<img src="../../../desktop/icon.png" alt="Kude" width="64" height="64">

# Kude for Claude Code

Choose a skill or describe the task in your own words. Add a topic or document name to narrow the scope.

| Action | Claude Code |
| --- | --- |
| Find a project document and cite its version | `/kude:find` |
| Extract reusable findings from the current task | `/kude:dig` |
| Prepare a revision against the latest version | `/kude:update` |
| Prepare a private handoff for your review | `/kude:handoff` |

Project members can use the first three from any folder without joining a discussion. Read access follows the project settings in Kude. Drafts stay on your device until you confirm sharing. For a handoff, connect the source session first, then review the summary on the Kude home screen and choose another of your sessions in the same space. Unsent handoff summaries expire when Kude exits.

Use a running Claude Code conversation in a Kude project. Select the conversation in Kude to start receiving notifications. The plugin registers a local session ID and working directory. It does not read conversation history.

On Windows, the desktop bundle uses a native MCP server and hooks. The portable package requires Node.js 22.12+ on PATH. Both require a Claude Code version that supplies CLAUDE_CODE_SESSION_ID to stdio servers. Reload plugins in the interactive session after installation. If the session ID changes, reconnect the plugin and select the new conversation in Kude.

Starting with plugin 0.2.0, enabling the plugin allows all Kude tools to run without individual prompts, including project reads, questions and replies. Review this scope before installing. The PreToolUse hook grants no Bash or other MCP permissions. Explicit ask and deny rules still apply. Add an ask rule for `mcp__plugin_kude_inbox__*` in `/permissions` to require confirmation.
