<img src="../../../desktop/icon.png" alt="Kude" width="64" height="64">

# Kude for DeepSeek Harness

Type `/kude` to see a local guide without sending a model request. Pick a skill from the slash menu or describe your goal in a message. Older versions without skill discovery still support natural language. Add a topic or document name to narrow the scope.

| Action | DeepSeek Harness |
| --- | --- |
| Find a project document and cite its version | `/kude-find` |
| Extract reusable findings from the current task | `/kude-dig` |
| Prepare a revision against the latest version | `/kude-update` |
| Prepare a private handoff for your review | `/kude-handoff` |

Project members can use the first three from any folder without joining a discussion. Read access follows the project settings in Kude. Drafts stay on your device until you confirm sharing. For a handoff, connect the source session first, then review the summary on the Kude home screen and choose another of your sessions in the same space. Unsent handoff summaries expire when Kude exits.

Install the bundled deepseek-harness directory as a local plugin in Harness. Open the conversation you want to use, then select it in Kude. Only connected sessions receive project notices.

In the session picker, search by title or folder. If a conversation is listed under history, open it in Harness and return to Kude before selecting it. The extension uses the local Harness index for titles, directories and dates. History alone cannot receive messages. These local labels do not become project display names. Use kude_receive to retrieve notices and kude_tools to inspect the project tools available to this conversation. Closing the conversation ends the registration.
