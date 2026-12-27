# Connect a Claude Code session

## Select a live conversation

Keep the intended session running. Discovery checks the current account’s session registrations and process state, then probes the session’s local receiving channel. Match the working directory and title before approving. A conflicting identity blocks connection.

Kude checks the selected session and process lifetime on delivery. Its local authentication material stays on the device. A reminder prompts the conversation to retrieve work. The original application may still ask for permission.

## If no notification arrives

Check **Peer address** under `/status` or inspect `/list-agents` in that session. Bare mode (`--bare`) doesn’t provide a receiving channel. Sandboxes can restrict local communication. If push is unavailable, use the supported pairing or MCP connection and ask the intended session to check its inbox. Check [delivery history](troubleshooting.md) before retrying.
