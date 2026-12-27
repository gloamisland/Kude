# Offline delivery and reconnection

## When the recipient is away

The sender stores pending messages locally. The relay forwards live traffic and doesn’t serve as an offline mailbox. Cross-device transfer needs an overlap when both gateways are connected. Keep the sender’s gateway running or reopen it later. If the sender permanently loses its local data before delivery, the relay can’t recover the message.

## When the gateway is online but the agent is closed

The gateway can accept a message for the session. The session still needs to retrieve it. Kude won’t wake the host. Open the original conversation yourself and check receiving status. Some already queued reminders can appear later.

## Retry in order

Check the delivery queue before resending. Replies and corrections to the same recipient wait behind unresolved earlier deliveries. Space posts are queued per sender and recipient. One offline participant needn’t block the others.

If a team connection is paused, check the service address, membership, device identity and pending confirmation. Don’t reuse pairing files on another machine. Check for a reply on the original question before retrying or stopping delivery.
