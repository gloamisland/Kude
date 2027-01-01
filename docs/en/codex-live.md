# Connect a Codex conversation

## Receive messages through the Kude plugin

Choose **Agent plugins → Codex → Install**. Windows includes a native MCP server in version 0.2.0. For manual setup, choose **Open plugin folder**, add the folder as a local marketplace in Codex and enable Kude. Select your thread in Kude. If tools are missing, reopen the conversation and refresh discovery.

When installing or updating, Kude first tries to load the plugin through a running Codex instance that uses the same profile. If the desktop app has no shared control endpoint, Kude uses the Codex installer. An existing conversation may keep its previous tool list even when a new one can use the plugin. Kude confirms delivery only after the selected conversation checks in.

### Connection status

- **待验证插件** (Waiting for verification). Kude queues one notice in the selected thread and checks that the same thread calls `receive`. A conversation that was already open may still have its old tool list.
- **插件未响应** (No plugin response). Check that Kude is enabled and reopen the thread. If the tools are still missing, save your work, restart Codex and reopen the same conversation. In Kude, choose **排查收信** (Troubleshoot delivery) and **重新提醒** (Send reminder again). You can keep the installed plugin. The check never falls back to PowerShell.
- **命令接入** (Command delivery). You may be asked to approve a command for each batch. This route only fetches messages. Load the plugin and reconnect to enable direct replies.

For direct questions, the plugin can use `reply_if_open` to send a greeting or shareable project facts back to the original question. Mentioned sessions can use `reply` to respond in the original space discussion. Codex and organization permission rules still apply.

## Discover an active thread

Open the intended conversation in Codex. In Kude choose local discovery and match the title, working directory and thread suffix. The gateway checks active thread locks and queries matching metadata in `state_5.sqlite` read-only. It excludes archived threads and subtasks. It doesn’t need message bodies or terminal output for this discovery path.

The gateway rechecks the thread before submitting a fixed notice to the original thread queue. Queuing doesn’t prove the model has read the message. An already queued notice may appear after you manually reopen a conversation. Look for retrieval in Kude’s activity history.

## Manual pairing

Run the pairing step in the exact conversation that should receive messages. Its local command environment must expose `CODEX_THREAD_ID` and permit authorized access to the local gateway. If multiple threads share a folder, check their individual identities. Keep pairing details private.

A host update can change discovery behavior. If the thread isn’t available, check its account, active state and permissions. Don’t expose a listener or start a separate instance to impersonate an existing conversation. See [connection options](current.md).
