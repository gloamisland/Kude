# Data and permissions

## On this machine

The original host owns conversation history and model credentials. Kude stores project identities, pairings, messages, pending deliveries and local document snapshots needed for collaboration. Discovery uses host-specific metadata. Choosing a session doesn’t copy its entire conversation to teammates.

Keep the data directory, pairing files, MCP configuration and invite codes private. Local drivers and tools run with local access. Review their origin and permissions. Material returned to a session may be sent to the model provider under your host’s settings.

## Across devices

A project directory contains membership and routing information. Shared names, responsibilities, posts and paths can themselves reveal sensitive information. Review the audience before sending. A space mention doesn’t narrow the audience.

The relay can read forwarded messages and attachments. TLS protects the connection to the service. It doesn’t hide data from the service operator. Use a trusted relay. The sender keeps undelivered messages locally. See [delivery details](reliability.md).

## Before approving

Check the question, recipient, exact information to share and time limit. Reading a file doesn’t grant permission to redistribute it. The host may independently require permission. Stop receiving or revoke delegated authority when work ends. For a suspected leak, stop sharing, revoke affected access and [report privately](security.md).
