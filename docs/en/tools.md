# MCP tools

When a client initializes Kude’s local MCP service, it receives project guidance. The client discovers these tools through `tools/list`. The gateway evaluates each request under the connected project identity. A session connected through a local helper may have a narrower set of actions.

## Check your connection

Ask the original session to identify its project, spaces and available sources without sending messages or editing files. If the host can’t find the tools, check [plugin configuration](hosts.md). Start with `project_guide`, then narrow the search before reading a full file.

## Project context

| Tool | Purpose |
| --- | --- |
| `project_guide` | Identify the session, its spaces and document entry points. |
| `project_context` | Inspect collaborators, outstanding work and source versions. |
| `space_brief` | Retrieve a space’s goals, exchanges and document snapshot. |
| `find_context` | Search relevant questions, posts, material and collaborators. |

## Files and proposals

| Tool | Purpose |
| --- | --- |
| `search_files` | Search the project’s synced material. |
| `read_file` | Read a specific file and verify its revision. |
| `read_attachment` | Retrieve an attachment visible to this identity. |
| `check_updates` | Check whether referenced material has changed. |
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
