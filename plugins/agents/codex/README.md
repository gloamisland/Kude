<img src="../../../desktop/icon.png" alt="Kude" width="64" height="64">

# Kude for Codex

Choose a skill or describe the task in your own words. Add a topic or document name to narrow the scope.

| Action | Codex |
| --- | --- |
| Find a project document and cite its version | `$kude:find` |
| Extract reusable findings from the current task | `$kude:dig` |
| Prepare a revision against the latest version | `$kude:update` |
| Prepare a private handoff for your review | `$kude:handoff` |

Project members can use the first three from any folder without joining a discussion. Read access follows the project settings in Kude. Drafts stay on your device until you confirm sharing. For a handoff, connect the source session first, then review the summary on the Kude home screen and choose another of your sessions in the same space. Unsent handoff summaries expire when Kude exits.

Install the Kude plugin from the bundled local marketplace and enable its inbox MCP server. The Windows desktop bundle uses a native MCP server. The portable package requires Node.js 22.12 or later on PATH. Keep the source folder available for updates. If only an existing conversation is missing the tools, reopen it. If that fails, save your work and restart Codex before retrying delivery in Kude.

Select a running conversation in Kude. The plugin uses the thread ID supplied by Codex with each tool call. A local registration connects that thread to its own Kude session. Installing the plugin alone does not share project data, grant access to other conversations, or send messages.

The plugin provides tools to receive notifications, read shared project files, ask questions, and reply. Codex permission settings and organization policies still apply. Disconnect the conversation in Kude to stop delivery.
