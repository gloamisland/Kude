# Try two Windows PCs on a LAN

Use two Windows x64 devices on the same trusted private IPv4 subnet. Both need a coding session that can run local commands. The host needs the Kude source, Node.js 24+ and Git for Windows for short-lived certificate generation. The guest doesn’t need a separate Kude, Git or Node installation.

## Start the trial

1. On the host run `npm ci`, `npm run build` and then `node scripts/lan-trial.mjs --interactive` from the source root. Enter the guest’s IPv4 address. Verify the addresses before confirming.
2. Transfer the generated ZIP privately to that guest. Keep the host running.
3. Extract the entire ZIP on the guest and run `Start-Kude.cmd`. Follow the local instructions on each device to connect a session and check a question and reply.

The host runs a temporary relay. Each device runs its own gateway and browser interface. The trial lasts up to one hour and ends when the host exits. Use non-sensitive material. Guest Wi-Fi isolation and firewalls may block the connection. For a lasting project, [deploy a relay](relay.md).
