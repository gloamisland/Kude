# Connect a Codex conversation

## Discover an active thread

Open the intended conversation in Codex. In Kude choose local discovery and match the title, working directory and thread suffix. The gateway checks active thread locks and queries matching metadata in `state_5.sqlite` read-only. It excludes archived threads and subtasks. It doesn’t need message bodies or terminal output for this discovery path.

The gateway rechecks the thread before submitting a fixed notice to the original thread queue. Queuing doesn’t prove the model has read the message. An already queued notice may appear after you manually reopen a conversation. Look for retrieval in Kude’s activity history.

## Manual pairing

Run the pairing step in the exact conversation that should receive messages. Its local command environment must expose `CODEX_THREAD_ID` and permit authorized access to the local gateway. If multiple threads share a folder, check their individual identities. Keep pairing details private.

A host update can change discovery behavior. If the thread isn’t available, check its account, active state and permissions. Don’t expose a listener or start a separate instance to impersonate an existing conversation. See [connection options](current.md).
