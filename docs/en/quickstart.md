# Try Kude on one PC

[Install Kude](upgrade.md), create a project called Team Directory and open **资料库** (Library). No relay or teammate is required.

## Save one useful fact

Create a document called **Troubleshooting imports** and save this note.

> Open Import History, find the original job by filename and time, and select Retry failed records.

[Install the plugin](hosts.md) for your agent and reload as prompted. Open a conversation in any directory and ask it to check Troubleshooting imports in Kude. Where can I retry failed records?

If **资料请求** appears, check the document and allow one read. If the session stopped waiting, ask it to continue. The answer should mention the original job in Import History. You can stop here or [change read access](reuse.md).

## Optional · Check with another session

Open two interactive sessions. In the second one, give the agent a fact it can share: “12 of 100 contacts timed out. Retry failed records only runs those 12 again.” Each tool uses its own account and model quota.

1. In **综合讨论**, [connect both sessions](current.md) to the same space. Name them Contact Import and Import History. Confirm in each tool if prompted.
2. In the original Contact Import conversation, ask it to check with Import History through Kude whether retrying duplicates the other 88 contacts. The answer returns to the requesting session. To involve the whole space instead, mention Import History with `@` in the discussion.
3. Open the document again. Add the confirmed retry behavior and check the differences in version history.

![Two sessions checking the retry behavior in the Chinese UI](../../website/assets/one-reply.png)

[Missing a reply?](troubleshooting.md) · [Invite others](joining.md) · [Keep documents current](knowledge.md)
