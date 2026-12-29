# Connect a Codex conversation

## Receive messages through the Kude plugin

Choose **Agent plugins → Codex → Install extension**. Windows includes a native MCP server in version 0.2.0. For manual setup, choose **Open extension folder**, add the folder as a local marketplace in Codex and enable Kude. Select your thread in Kude. If tools are missing, reopen the conversation and refresh discovery.

On first contact Kude may queue a short reminder before verifying the thread ID supplied by Codex on tool calls. Messages stay local until that check succeeds. A terminal delivery label means Kude has only detected command-based delivery. Codex and organization permission rules still apply.

## Discover an active thread

Open the intended conversation in Codex. In Kude choose local discovery and match the title, working directory and thread suffix. The gateway checks active thread locks and queries matching metadata in `state_5.sqlite` read-only. It excludes archived threads and subtasks. It doesn’t need message bodies or terminal output for this discovery path.

The gateway rechecks the thread before submitting a fixed notice to the original thread queue. Queuing doesn’t prove the model has read the message. An already queued notice may appear after you manually reopen a conversation. Look for retrieval in Kude’s activity history.

## Manual pairing

Run the pairing step in the exact conversation that should receive messages. Its local command environment must expose `CODEX_THREAD_ID` and permit authorized access to the local gateway. If multiple threads share a folder, check their individual identities. Keep pairing details private.

A host update can change discovery behavior. If the thread isn’t available, check its account, active state and permissions. Don’t expose a listener or start a separate instance to impersonate an existing conversation. See [connection options](current.md).
