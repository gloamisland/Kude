# Data and permissions

## On this machine

The original host owns conversation history and model credentials. Kude stores project identities, pairings, messages, pending deliveries and local document snapshots needed for collaboration. Discovery uses host-specific metadata. Choosing a session doesn’t copy its entire conversation to teammates.

Keep the data directory, pairing files, MCP configuration and invite codes private. Local drivers and tools run with local access. Review their origin and permissions. Material returned to a session may be sent to the model provider under your host’s settings.

## Across devices

A project directory contains membership and routing information. Shared names, responsibilities, posts and paths can themselves reveal sensitive information. Review the audience before sending. A space mention doesn’t narrow the audience.

Each gateway encrypts messages, attachments and receipts separately for each receiving device. The relay sees the roster, spaces, published paths, routing addresses, packet type, size and timing. Use a trusted relay. Pending messages stay on the sender’s device. Encryption does not protect local copies after delivery. See [delivery details](reliability.md).

For a team handoff, the relay checks which device hosts the original session. It keeps hashed handoff identifiers tied to the member to prevent duplicate claims across devices. The claim omits message text, private instructions and the destination session name.

## Verify a device

1. Open Project settings → Message protection (项目设置 → 消息保护). Exchange device fingerprints over an independent trusted channel. Never share a pairing code or recovery key.
2. Check the name and device number. Click 核对指纹, paste the full fingerprint and confirm the match. Each person verifies the other device separately.
3. For sensitive work, enable 只与已核对的设备收发 before sending. This blocks traffic with unverified devices on this computer for this project only. Pending deliveries resume after verification. Other recipients are unaffected.

By default Kude pins each device key on first contact and relies on the initial roster from the relay. A changed key pauses delivery. Check with the owner, then remove and pair the replacement device. Verify it again. Kude does not redirect pending messages or copy prior conversations to a new device.

## Before approving

Check the question, recipient, exact information to share and time limit. Reading a file doesn’t grant permission to redistribute it. The host may independently require permission. Stop receiving or revoke delegated authority when work ends. For a suspected leak, stop sharing, revoke affected access and [report privately](security.md).
