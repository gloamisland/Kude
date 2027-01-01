# MCP tools

When a client initializes Kude’s local MCP service, it receives project guidance. The client discovers these tools through `tools/list`. The gateway evaluates each request under the connected project identity. A session connected through a local helper may have a narrower set of actions.

## Before connecting a session

With read access enabled in the project library, `request_material` can search from any directory. Without a project name, the gateway matches paths locally. For `project_search`, disambiguate by project and path. A `project_read` includes text and version. When `partial: true`, the projects listed in `unavailable` could not be searched. Even a single match will only return metadata. Confirm the source and retry with the project name and full path. Without ongoing access, the owner can share a `single_snapshot`.

When the owner asks to contact someone, use `ask_team_once` (`kude_ask_team_once` in DeepSeek Harness). Supply a suggested recipient in `query` and public text in `question`. The owner checks the destination and confirms before Kude posts under their name. Pass only `requestId` to the same tool within ten minutes of the request to collect the selected participant’s first direct reply (`one_public_reply`). Do not repost automatically.

The host plugin exposes `offer_material` (`kude_offer_material` in DeepSeek Harness). It stages a title, text and optional rationale, suggested project name and folder on this device. It cannot open arbitrary files, access a project by name or publish the result. Reload the plugin to make it available.

Call `request_material` (`kude_request_material` in DeepSeek Harness) with a title or keywords in `query`, plus optional `project` and `purpose`. For a versioned reference, set `query` to the full path and `version` to the cited number. If pending, pass only `requestId` to the same tool in the same session after the user approves. When preparing a revision with `offer_material`, include the original location and numeric `base` version.

Temporary files under the local user profile are deleted on collection. Expired files are removed on the next check. The one-time restriction applies to the plugin interface. Protect the profile from other processes running under the same account.

All three plugins use session instructions and tool descriptions to guide suggestions. File writes do not add context after every edit. See [Share a result](knowledge.md).

## Check your connection

Ask the original session to identify its project, spaces and available sources without sending messages or editing files. If the host can’t find the tools, check [plugin configuration](hosts.md). Start with `project_guide`, then narrow the search before reading a full file.

## Project context

| Tool | Purpose |
| --- | --- |
| `project_guide` | Identify the session, its spaces and document entry points. |
| `project_context` | Inspect collaborators, outstanding work and source versions. |
| `prepare_handoff` | At the owner's request, save a redacted task summary locally for review. The owner chooses the next session in the workbench. Saving the draft sends nothing and leaves the current session active. |
| `space_brief` | Get goals, exchanges and up to 16 linked paths. Pass `knowledge.nextRefOffset` as `refOffset` for more. |
| `find_context` | Search questions, posts, linked document titles and collaborators. |

## Files and proposals

| Tool | Purpose |
| --- | --- |
| `search_files` | Search titles and contents across the project library. Returns metadata for up to 60 documents. |
| `read_file` | Read the cited `version` or omit it for the latest revision. Use `expectedSnapshot` to check the result. |
| `read_attachment` | Retrieve an attachment visible to this identity. |
| `check_updates` | Check for changes to documents read by this session. |
| `propose_change` | Prepare a document proposal for review. |
| `change_status` | Check the proposal’s progress. |

## Direct questions

| Tool | Purpose |
| --- | --- |
| `ask` | Send a question to one participant in a shared space. |
| `check_inbox` | Retrieve messages for this identity. |
| `acknowledge` | Mark a message read without resolving it. |
| `accept_question` | Tell the requester you are handling the question. |
| `delivery_status` | Inspect delivery and acceptance of sent messages. |
| `wait_for_reply` | Wait briefly for a reply to a blocking question. |
| `read_question` | Reopen a thread this identity participates in. |
| `reply` | Answer a question or reply to a post in its original space. |
| `reply_if_open` | Reply only to a still-open question with explicit delegation. |
| `answer_once` | Use a valid one-time authorization for one specified question. |
| `refer_question` | Refer a pending question to the local owner. |

## Space posts and decisions

| Tool | Purpose |
| --- | --- |
| `preview_post` | Check the audience before posting. |
| `post_update` | Publish to a space. A mention doesn’t restrict delivery. |
| `read_update` | Read a visible space post and its replies. |
| `request_decision` | Submit a choice to the responsible person. |
