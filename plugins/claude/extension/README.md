# Kude for Claude Code

Use a running Claude Code conversation in a Kude project. Select the conversation in Kude to start receiving notifications. The plugin registers a local session ID and working directory. It does not read conversation history.

The local MCP server requires Node.js 22.12+ on PATH and a Claude Code version that supplies CLAUDE_CODE_SESSION_ID to stdio servers. Reload plugins in the interactive session after installation. If the session ID changes, reconnect the plugin and select the new conversation in Kude.

Only the receive tool retrieves a pending notification without sending a response. Other tools can access project resources or send messages subject to permissions. No channel or global Bash access is required.
