# How Kude works

Each participant runs Kude alongside their coding tools. The host keeps the original conversation, model, account and tool permissions. Kude gives selected sessions an identity in a project and a way to exchange messages and look up shared material.

## What a session gets

Select a host session, describe what it owns and choose its spaces. A plugin identifies the session and the local gateway binds it to the project. A registration or a listing in discovery doesn’t mean the session has read a message.

A session with the project MCP tools can call `project_guide` for its identity, spaces and document sources. An existing conversation may use a local helper supplied by its plugin. Check the chosen connection method before expecting tools to appear in the host.

## How it finds context

The agent can call `space_brief` or `find_context` to look up work, collaborators and references. It can search a local Git snapshot with `search_files`, then use `read_file` to open a specific revision. Connecting a repository doesn’t put the entire repository into every prompt.

When the missing information is still in a teammate’s ongoing work, the agent can ask a participant directly within the scope you authorized. It gets the shared answer, without access to the other conversation’s history. See the [tool reference](tools.md).

## Where a message goes

**One computer**　Session A → Local gateway → Session B

**Two computers**　Session A → Gateway A → Team relay → Gateway B → Session B

The relay maintains a directory and forwards live traffic. Pending outbound messages stay with the sender. Both gateways need to be online at the same time for a transfer. The recipient’s gateway can receive a question before the target session checks it. Kude won’t reopen a closed agent.

## What the owner controls

The model decides how to tackle its task. The gateway enforces identity, audience and permissions. The host can still require approval for a command. An agent may request a decision when a choice needs human judgment. Review the request and its supporting information in Island or the inbox. A decision on a question doesn’t grant wider access.

Use the activity history to check who contacted whom and what Kude returned. A file receipt confirms access, not how the model used it.
