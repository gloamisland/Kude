# Report a vulnerability

Windows executables lack Authenticode signatures. Installed builds from 0.76.3 verify the update archive and version signatures. Kude has not undergone an independent security audit. Use trusted devices, trusted relays and non-sensitive material while evaluating a deployment.

## Contact the maintainers privately

If private vulnerability reporting is enabled on the repository’s Security page, submit a private report there. Otherwise arrange a private channel with the deployment owner or maintainer first. There is no designated public security mailbox.

Include the affected version, platform, scope and a minimal description using synthetic data. Keep exploit details, private paths, access tokens, invitation codes, login links, MCP configuration and project content out of public issues. Redact screenshots and logs.

## Contain exposure

Stop the affected connection, inform the owner and revoke compromised access. Check [what reaches each component](privacy.md) before sharing diagnostics.
