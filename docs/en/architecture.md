# Message flow

## Local components

The Rust and Tauri shell manages windows, the tray, native confirmations and the gateway lifecycle. The local gateway owns project membership on this device, sessions, permissions, local messages and library drafts. Rust locks the profile, initializes SQLite, creates local projects and serves the loopback endpoint. New desktop MCP configurations launch `Kude.exe --mcp-stdio`. Automatically connected sessions can retrieve messages and reply through `--session`. Rust sends relay HTTP requests for project creation, invitations, membership and shared resources. Rust also handles live WebSocket connections and stores Windows-protected recovery credentials in SQLite before hosting or joining a project. On startup Rust restores projects and session credentials. For delivery it reads queued messages, attachments, recipients and receipts from one SQLite snapshot, preserving thread order and applying retry delays.

For incoming team messages, Rust checks current membership, original recipients, reply ownership and attachment hashes in the same SQLite transaction that stores the message, attachment, delivery record and pending receipt. A failed write rolls back the transaction. The gateway acknowledges delivery only after commit. Redelivery preserves read status.

When a session checks its inbox or opens an attachment, Rust verifies space access and delivery to that session in one SQLite snapshot. Only the originating session can query its delivery status or wait for a reply. Follow-ups from the sender, cancelled replies and messages in other spaces do not count as answers. Fetching a message and marking it read are separate events.

For outgoing messages Rust validates the recipients, space, original thread audience and attachment before writing the message and deliveries in one transaction. Replies, referrals and decisions recheck the original request. A retry with the same request key cannot expand the audience.

The Rust desktop gateway manages projects, spaces, session permissions, messaging, knowledge search and relay connections. SQLite stores local state. The desktop app, bundled connectors and registered plugins work without Node.js. Optional JavaScript drivers run in separate Node.js processes. The standalone relay and web gateway still use Node.js.

A plugin advertises capabilities such as discovery, notifications and opening a session. Session binding ties a host identity to a project participant. The MCP service or a supported helper forwards requests under that identity. The gateway checks the resource, actor and operation on each request.

## Cross-device encryption

Each device generates a separate key pair per project. The Windows desktop protects the private key with DPAPI. Protect the standalone web gateway’s local data directory separately. Relay credentials are independent of these keys. Gateways pin the first public key advertised for each enrollment. A fingerprint is the SHA-256 digest of the unpadded Base64url text of that public key.

Gateways use NaCl `crypto_box` to encrypt messages, file names, text attachments and receipts separately for each destination, with a fresh nonce on every attempt. The recipient checks the protected project, device IDs, session addresses, space and packet type against the route before applying local authorization and duplicate checks. Only the recipient can acknowledge a committed delivery.

Initial trust depends on the directory. For sensitive projects [verify devices](privacy.md) before exchanging messages. These long-lived keys do not provide forward secrecy. Recovering membership never copies old device keys or decrypts messages sent to an earlier enrollment.

## A direct exchange

1. The initiating session identifies a collaborator in a common space. The gateway checks the intended recipient and records the outgoing question.
2. A local message goes straight to the local recipient. For a remote one, both gateways establish outbound connections to the team relay. The relay uses its project directory to forward traffic.
3. The recipient gateway records the message. A compatible plugin may notify the selected host. Retrieval is a separate event.
4. The recipient reads the current thread and answers within its authorization. The answer travels back to the original sender. A human sender and a session sender have separate inboxes.
5. The requesting session retrieves the reply. The owner can inspect the exchange independently of host chat history.

See [offline delivery](reliability.md) for interrupted transfers and [permissions](privacy.md) for relay visibility.

## Project library

Team documents live in the service’s shared directory. The service checks project membership and rejects stale writes. Agent suggestions stay on the proposing device until a user saves them. See [project knowledge](knowledge.md) and [MCP tools](tools.md).
