# Message flow

## Local components

The Rust and Tauri shell manages windows, the tray, native confirmations and the gateway lifecycle. The local gateway owns project membership on this device, sessions, permissions, local messages and Git snapshots. Rust locks the profile, initializes SQLite, creates local projects and serves the loopback endpoint. New desktop MCP configurations launch `Kude.exe --mcp-stdio`. Automatically connected sessions can retrieve messages and reply through `--session`. Rust sends relay HTTP requests for project creation, invitations, membership and shared resources. Rust also handles live WebSocket connections and stores Windows-protected recovery credentials in SQLite before hosting or joining a project. On startup Rust restores projects and session credentials. For delivery it reads queued messages, attachments, recipients and receipts from one SQLite snapshot, preserving thread order and applying retry delays.

For incoming team messages, Rust checks current membership, original recipients, reply ownership and attachment hashes in the same SQLite transaction that stores the message, attachment, delivery record and pending receipt. A failed write rolls back the transaction. The gateway acknowledges delivery only after commit. Redelivery preserves read status.

When a session checks its inbox or opens an attachment, Rust verifies space access and delivery to that session in one SQLite snapshot. Only the originating session can query its delivery status or wait for a reply. Follow-ups from the sender, cancelled replies and messages in other spaces do not count as answers. Fetching a message and marking it read are separate events.

For outgoing messages Rust validates the recipients, space, original thread audience and attachment before writing the message and deliveries in one transaction. Replies, referrals and decisions recheck the original request. A retry with the same request key cannot expand the audience.

The desktop gateway runs within the Rust process. Rust owns SQLite connections, local requests, relay connections, credentials, file access and Git subprocesses. The executable embeds QuickJS to run the remaining JavaScript collaboration rules, SQL queries, permission checks and reconnect policies. The desktop starts without Node.js. The separately deployed relay and standalone web gateway still use Node.js.

A plugin advertises capabilities such as discovery, notifications and opening a session. Session binding ties a host identity to a project participant. The MCP service or a supported helper forwards requests under that identity. The gateway checks the resource, actor and operation on each request.

## A direct exchange

1. The initiating session identifies a collaborator in a common space. The gateway checks the intended recipient and records the outgoing question.
2. A local message goes straight to the local recipient. For a remote one, both gateways establish outbound connections to the team relay. The relay uses its project directory to forward traffic.
3. The recipient gateway records the message. A compatible plugin may notify the selected host. Retrieval is a separate event.
4. The recipient reads the current thread and answers within its authorization. The answer travels back to the original sender. A human sender and a session sender have separate inboxes.
5. The requesting session retrieves the reply. The owner can inspect the exchange independently of host chat history.

See [offline delivery](reliability.md) for interrupted transfers and [permissions](privacy.md) for relay visibility.

## Git and tool boundaries

Each gateway checks authorized repository snapshots locally. A space can reference a file path without copying the repository into the relay. Proposals are reviewed before push. Publishing requires a merge and a new sync. See [project knowledge](knowledge.md) and [MCP tools](tools.md).
