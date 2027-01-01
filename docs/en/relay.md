# Host a Kude relay

Use a relay when project members work on different devices. On one computer, sessions share a local gateway. The relay maintains a directory and forwards messages while the gateways are connected. It sees names, shared resource references, routing addresses and traffic patterns. The gateways encrypt message contents, attachments and receipts end to end. Run it on a trusted host and keep message bodies, credentials and WebSocket frames out of logs.

## Shared document storage

The relay stores shared documents under `RELAY_LIBRARY_DIR`, defaulting to the relay database path with `.library` appended. Use a private, writable directory on a persistent volume. Stop the service and back up the entire directory, including the SQLite catalog and revision files, together with the membership database. A database-only backup excludes the documents. Do not write to the directory directly. Project members can read and edit through Kude. Server administrators can read document contents and history. Chat encryption does not cover these files.

## Check the service locally

Extract `Kude-0.81.0-relay.zip` and run `node relay/server.mjs` with Node.js 24+ or double-click `Start-Relay.cmd` on Windows. No desktop app, Docker or npm install is needed for the archive. From source, run `npm ci` first. The default listener is loopback. Open [the health endpoint](http://127.0.0.1:4860/healthz) and check that `ok` is true.

## Run without Docker

Run the same command as a dedicated user under a process manager. Set a random RELAY_ADMIN_KEY and a persistent RELAY_DB path outside the package. Use an HTTPS reverse proxy to 127.0.0.1:4860 with Authorization and WebSocket upgrade headers. Share the HTTPS endpoint and one-time invites with members. Stop the service and back up the database directory before upgrading. Reuse the configuration and database with the new package and check the health endpoint.

### Run with systemd

Place the extracted package at `/opt/kude-relay` with read access for the service. Check the Node.js executable path in the [service unit](../../deploy/kude-relay.service). Create a root-only `/etc/kude-relay.env` with one line setting `RELAY_ADMIN_KEY` to a random secret. The service stores its database in `/var/lib/kude-relay` and listens on loopback port 4860.

```sh
sudo install -m 644 /opt/kude-relay/deploy/kude-relay.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now kude-relay
curl --fail http://127.0.0.1:4860/healthz
```

## Optional Docker Compose deployment

Prepare `deploy/.env` from the [environment example](../../deploy/.env.example). Generate a separate random `RELAY_ADMIN_KEY` for project creation. Restrict access and keep this file out of version control. From the package or repository root run

```sh
docker compose --env-file deploy/.env -f deploy/compose.yaml up --build -d
docker compose --env-file deploy/.env -f deploy/compose.yaml ps
```

Check the [Compose file](../../deploy/compose.yaml) and [Dockerfile](../../deploy/Dockerfile). The default published port is local to the server. Point an HTTPS reverse proxy at `127.0.0.1:4860`, preserving Authorization and WebSocket upgrade headers. Use an idle timeout above 60 seconds. Clients accept plain HTTP only on loopback.

For the bundled HTTPS profile, set `RELAY_DOMAIN`, configure public DNS and ensure the service can use ports 80 and 443. Then run

```sh
docker compose --env-file deploy/.env -f deploy/compose.yaml --profile https up --build -d
```

## Configuration and backup

The relay supports native HTTPS and WSS. For native TLS set `RELAY_TLS_CERT` to the PEM certificate chain and `RELAY_TLS_KEY` to the matching private key file. Limit key access to the service account. Set the listener and creation key, restart, then check `https://your-domain:4860/healthz`. Use a trusted certificate matching the hostname. Restart after renewal. Incomplete TLS configuration stops startup.

For a local reverse proxy keep the loopback binding. Set `RELAY_BEHIND_PROXY=1` only for an isolated proxy network that blocks direct access. This permits plaintext on a non-loopback listener and does not authenticate the proxy. Compose sets it inside its private network. Upgrade the relay first, then every client. The new relay rejects plaintext routes. An older relay cannot distribute device keys, so new clients keep pending messages locally. TLS remains necessary to protect credentials and metadata. See [device verification](privacy.md).

| Setting | Default | Use |
| --- | --- | --- |
| RELAY_HOST | 127.0.0.1 | Keep a wider binding inside an isolated network. |
| RELAY_PORT | 4860 | Shared listener. |
| RELAY_TLS_CERT / RELAY_TLS_KEY | Empty | Paths to the certificate chain and key. Set both. |
| RELAY_BEHIND_PROXY | 0 | Isolated proxy backend only. |
| RELAY_DB | ~/.tandem-relay/directory.sqlite | The container uses /data/directory.sqlite. |
| RELAY_ADMIN_KEY | Empty | Required for protected project creation. Never send it with invitations. |
| RELAY_OPS_PORT | Empty | Optional loopback operations page on a separate port such as 4861. |
| RELAY_OPS_KEY | Empty | Set an independent random key together with the port. |

Use one service process per SQLite directory. Stop the service before copying a raw data volume. Keep the volume across upgrades and verify health after restart.

## Check relay status

Use `GET /healthz` for process liveness and `GET /readyz` for directory readability. The latter returns 503 when the required tables cannot be read. Check delivery in the project to see whether an individual session has read a message.

For a host deployment, run `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` in a private terminal. Set the result as `RELAY_OPS_KEY` in the protected service environment, set `RELAY_OPS_PORT=4861` and restart. Use a different key for project creation. Open `http://127.0.0.1:4861/` on the server, or forward the port with `ssh -N -L 127.0.0.1:4861:127.0.0.1:4861 user@host` and open the same local address. Keep it off public proxies. The container does not publish this listener.

The read-only page refreshes aggregate gateway, invite, forwarding and rate limit counters every 15 seconds. With native TLS it also displays certificate expiry. Project administrators manage [members, invitations and linked devices](joining.md) in Kude.

## Back up and restore a directory

Run as the relay service user with the same `RELAY_DB`. Create private key and backup folders in advance. Generate the key once, keep it separate and protect it from loss. Use filesystems that support hard links.

```sh
node relay/backup.mjs keygen /private/relay.key
node relay/backup.mjs backup /private/relay.key /backup/team.kude
node relay/backup.mjs verify /private/relay.key /backup/team.kude
node relay/backup.mjs restore /private/relay.key /backup/team.kude /data/recovered
```

The online backup checks a temporary SQLite snapshot beside the database and encrypts the archive with AES-256-GCM. Choose a fresh filename each time. Protect the live database and temporary files with local access controls and disk encryption. Verification authenticates the archive without exporting plaintext.

Restore into a new directory. Test it in isolation with the existing administrator device. Restoring invalidates outstanding invites, pairing codes, recovery keys and assistance codes. Members must choose their recovery contact again. Keep a working administrator device. A restored snapshot can reinstate a previous administrator or access removed after backup. Review membership and space permissions before accepting external connections. Stop the old instance, point `RELAY_DB` to the new `directory.sqlite`, then restart and check readiness and delivery in both directions. Messages, attachments and local credentials remain on the original computers.

## Connect a project

Give members the HTTPS service address. The administrator connects from the project overview, reviews what will be shared and creates a separate invitation for each member. A joiner needs the invite, not the creation key. Verify delivery in both directions and review [offline behavior](reliability.md).

## Change the project administrator

Use [Transfer administration](joining.md) while the current administrator can still authenticate. Only the two participants receive the pending request. It expires in ten minutes or on relay restart. Acceptance changes both roles and invalidates unused invitations in one transaction. Clients receive the new roles from the updated roster.

## When another device takes over

Only one gateway can use a particular device credential at a time. After restoring a backup, the new device must authenticate and register its sessions before the relay pauses the original device (close code `4009`). If registration fails, the connection drops before registration, or the 15-second registration window expires, the original device stays connected. Pair a second computer from **我的设备** to share membership with independent device credentials. See [pairing, recovery and administration](joining.md). The relay groups devices by project-scoped `identityId`. Wire `memberId` remains a routing address for one enrollment. Older `personId` links grant no permissions.

The relay keeps online status in memory. It combines rapid changes into one roster update and sends any pending update before forwarding a message. Session names, roles, space membership and pause settings persist across restarts.

Each source IP has a budget of 300 HTTP requests or unsuccessful WebSocket handshakes per minute, excluding health checks. Successful upgrades count separately, up to 12 per member and 768 per source IP per minute. A reverse proxy shares its source budget across users. If the initial budget runs out, even a valid reconnect must wait. A `429` response includes the wait in seconds in `Retry-After`. Existing connections stay open.

## Team library

Set `RELAY_LIBRARY_DIR` to a persistent directory writable by a single service instance. The default is the relay database path with a .library suffix. Back up the directory along with the database. Administrators can read library contents and history. Message encryption does not cover the library. Text is limited to 48 KiB per revision. PNG, JPEG and PDF originals are limited to 1 MiB each and 128 MiB per project including history.

To add a read-only source, set `RELAY_LIBRARY_SOURCES` to the path of a UTF-8 JSON file. Replace PROJECT_ID and restart the service.

```json
[{"project":"PROJECT_ID","folder":"Reference","root":"D:/Team/Docs","files":["Guide.md","Design/Colors.csv"]}]
```

List up to 128 explicit UTF-8 Markdown, text or CSV files per project. Use an absolute root and relative file names without links. All members can access the selected documents. Existing library entries take priority. External files reflect the source without storing historical bodies. Back up originals separately.
