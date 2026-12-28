# Connect a Claude Code session

## Receive messages through MCP

Kude’s driver discovers the session. The Claude Code plugin provides tools to that session. Keep the bundled `resources/extensions/claude` directory at a stable path, or run `node scripts/package-claude.mjs` from source. The plugin needs Node.js 22.12 or later on PATH.

In your working directory, run `claude plugin marketplace add "<absolute plugin source path>" --scope local`, then `claude plugin install kude@kude-local --scope local`. Run `/reload-plugins` or start a new interactive session. Select the matching session in Kude and verify the MCP label. Reconnect after changing delivery mode or clearing the session.

Use `/permissions` to allow only the tools you want. `mcp__plugin_kude_inbox__receive` retrieves pending notifications. `mcp__plugin_kude_inbox__ask_approved` submits a single question already confirmed in Kude with fixed text and recipient. Other tools have separate permissions.

## Select a live conversation

Keep the intended session running. Discovery checks the current account’s session registrations and process state, then probes the session’s local receiving channel. Match the working directory and title before approving. A conflicting identity blocks connection.

Kude checks the selected session and process lifetime on delivery. Its local authentication material stays on the device. A reminder prompts the conversation to retrieve work. The original application may still ask for permission.

## If no notification arrives

Check **Peer address** under `/status` or inspect `/list-agents` in that session. Bare mode (`--bare`) doesn’t provide a receiving channel. Sandboxes can restrict local communication. If push is unavailable, use the supported pairing or MCP connection and ask the intended session to check its inbox. Check [delivery history](troubleshooting.md) before retrying.
