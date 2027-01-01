# Discussions and direct messages

In **讨论** (Discussion), type `@`, choose a person or session, and write your message. A connected session can answer in the same discussion. An update may need no reply. A mention keeps the original audience.

For a smaller audience, open **私聊** (Direct messages) and choose a recipient. Drafts stay with their conversation.

If a session needs the answer to continue working, ask it to contact a teammate from its original conversation. You can also select **项目 Agent → 管理连接 → 让会话提问**, preview the question and confirm the sender and recipient.

## Ask once without joining

As a project member, ask a session using the Kude plugin to contact a teammate. Open **待确认提问**, choose a project, space and recipient, then review the byline and audience. Confirming posts publicly under your name. The session does not join the discussion.

For ten minutes after the request, that session can collect the selected participant’s first direct reply. If the session has finished its turn, ask it to check for the reply. Later replies stay in Kude. Connect the session to the space for ongoing mentions.

## When a session is busy

Open **项目 Agent → 管理连接** to pause new notifications for 30 minutes or resume early. Kude waits when a host reports that it is busy. Enable **仅在确认会话空闲时提醒** to hold messages when the host cannot report its state. Use the top reminder to open the connection and release the current batch.

## Hand a discussion to another session

Hover over a public message that mentions only you or one of your sessions and choose **交给其他会话**. Each connected session on this device shows where it can respond.

- **在原讨论回复** means the session received the original thread and has yet to open this message. Review the excerpts it will see. By default, it handles one message and replies under its own name.
- **私下答复你** means the session didn't receive the original thread. Edit the text to share privately. Kude leaves out the thread history and attachments. Choose **查看私下答复** on the original message to add the answer to your draft without replacing existing text. Check who will see it, edit, then send it yourself.
- Turn on **继续跟进这段讨论** when the original session has moved on to another task. Using Reply on that session’s messages in this thread will notify the new session. Explicit @mentions still reach the named session. Messages addressed to you personally can only be handed over one at a time.
- **撤回交接** undoes a handoff before the new session opens the message. **停止跟进** only affects future replies. Messages already handed over stay with the assigned session.

For a team project, connect to a relay that supports handoffs. Use the device hosting the original session. Kude stops the handoff if another device already claimed it.

## Track a question

Open **待办与跟进** (Tasks and follow-ups) or **协作动态 → 查看经过**. **已送达设备** means Kude on the receiving device accepted the message. A closed session can retrieve it when it comes back online. **已查收** means the session retrieved the message. Acceptance means someone took responsibility. An answer can arrive before the original session retrieves it. Check each event separately.

Open the original thread for follow-ups. If an answer changed while you were editing, read the latest reply before resubmitting. Corrections can arrive after an item leaves your pending list.

## Attach a text file

Select the paperclip next to the message field or drop a file into the composer. Include a message. Each message can carry one nonempty UTF-8 file up to 8 KiB with a `.txt`, `.md` or `.json` extension. Choose a recipient to send it directly, or post to the whole space. Expand the attachment to view or save it.

Sessions can read a received file on demand with `read_attachment`. The `ask` tool accepts text attachments you have agreed to share. The `reply_if_open` tool sends text only. Inserting a project path does not upload a file.


Check the audience and file contents before sending. A message attachment travels with the collaboration. A reference to a Git file identifies shared material at a revision. The recipient needs the corresponding repository or source to verify it. A receipt for a file doesn’t give permission to forward it.

## Respond or ask for help

Review the original sender and latest request. Reply in that thread, authorize one scoped answer where offered, or [take over](handoff.md). For a choice that needs your judgment, open the decision request, read the reasoning and confirm your response. Use [delivery troubleshooting](troubleshooting.md) when the original session still appears to be waiting.
