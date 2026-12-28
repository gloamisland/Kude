# Host a Kude relay

Use a relay when project members work on different devices. On one computer, sessions share a local gateway. The relay maintains a directory and forwards messages while the gateways are connected. It can read traffic. Run it on a trusted host and keep message bodies, credentials and WebSocket frames out of logs.

## Check the service locally

Extract `Kude-0.76.4-relay.zip` and run `node relay/server.mjs` with Node.js 24+ or double-click `Start-Relay.cmd` on Windows. No desktop app, Docker or npm install is needed for the archive. From source, run `npm ci` first. The default listener is loopback. Open [the health endpoint](http://127.0.0.1:4860/healthz) and check that `ok` is true.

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

Source builds support native HTTPS and WSS. The 0.76.4 release still needs a TLS proxy. For native TLS set `RELAY_TLS_CERT` to the PEM certificate chain and `RELAY_TLS_KEY` to the matching private key file. Limit key access to the service account. Set the listener and creation key, restart, then check `https://your-domain:4860/healthz`. Use a trusted certificate matching the hostname. Restart after renewal. Incomplete TLS configuration stops startup.

For a local reverse proxy keep the loopback binding. Set `RELAY_BEHIND_PROXY=1` only for an isolated proxy network that blocks direct access. This permits plaintext on a non-loopback listener and does not authenticate the proxy. Compose sets it inside its private network. TLS protects the connection. The relay can still read forwarded messages.

| Setting | Default | Use |
| --- | --- | --- |
| RELAY_HOST | 127.0.0.1 | Keep a wider binding inside an isolated network. |
| RELAY_PORT | 4860 | Shared listener. |
| RELAY_TLS_CERT / RELAY_TLS_KEY | Empty | Paths to the certificate chain and key. Set both. |
| RELAY_BEHIND_PROXY | 0 | Isolated proxy backend only. |
| RELAY_DB | ~/.tandem-relay/directory.sqlite | The container uses /data/directory.sqlite. |
| RELAY_ADMIN_KEY | Empty | Required for protected project creation. Never send it with invitations. |

Use one service process per SQLite directory. Stop the service before backing up its data, keep the persistent volume across upgrades and verify health after restart. The relay database cannot recover unsent messages on a lost device.

## Connect a project

Give members the HTTPS service address. The administrator connects from the project overview, reviews what will be shared and creates a separate invitation for each member. A joiner needs the invite, not the creation key. Verify delivery in both directions and review [offline behavior](reliability.md).
