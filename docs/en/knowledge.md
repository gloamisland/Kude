# Project library

Open **Library** to write or read a document. You can use the library without connecting an agent.
[Look up a document from any session](reuse.md) · [Try the full example](quickstart.md)

## Share a result from another session

1. Ask your agent to save the reusable findings to Kude and remove private details. With the Kude plugin loaded, even a session outside the project can prepare a local copy. Agents may also suggest this on their own, depending on the host and model.
2. Open **Pending contributions** (待整理成果) in the sidebar. Check the text, project and suggested folder. Switching projects does not publish anything. Dismissing a suggestion removes the local copy and leaves the original session untouched.
3. Share a new document directly from the preview if the text and location look right. Otherwise edit the text, attach an original file or add the result to a section of an existing document. For a complete rewrite, select the existing document and compare the proposed revision with the current text. Review the destination and select **Save and share**. Saving to a local project keeps the result on this device.

Only the latest pending draft from the same session for the same project, folder and title is kept. Ask the agent to keep the original path and base version when revising an existing text. Disable proactive suggestions in **Settings → General** and reload the plugin to work on request only. Edits do not trigger a prompt after each write.

This does not connect the session or grant it project access. Remove sensitive details before staging a result and check the original file separately.

## Who can read a document?

In a local project, documents stay on the device and connected project sessions can read them. When you share a project, existing documents stay in a local archive. Open an archived document to copy it to the shared directory. Review the copy before publishing.

Every project member and their connected sessions can read shared documents, including those created from a restricted discussion. The [team service](relay.md) stores documents and version history even when the author is offline. Server administrators can read them. End-to-end message encryption does not cover the library.

## Write and share

Create a document or import a UTF-8 Markdown, text or CSV file of up to 48 KiB. You can attach a PNG, JPEG or PDF of up to 1 MiB. Agents can search the title and description. Kude does not extract text from images or PDFs. Use a slash in a title to group related documents, for example `Design/Editor`. Browse by folder, sort by recent updates, or search titles and content.

## Give sessions a starting point

Select a space in the workspace and link documents. In team projects, the space creator or project administrator can change these links. Members can open the documents from the space sidebar. Sessions see paths in their brief and read documents on demand. Removing a link keeps the original and leaves project access unchanged.

Choose **引用项目资料** in chat and enter a document title. If nothing matches, you can start a document with that title. Once you save it, choose **引用到草稿** to insert the reference and keep writing your message.

A versioned reference opens the revision you cited. If the document changes, choose **最新** to read the latest version or **看改动** to compare. Kude tells you if the cited revision is unavailable. Older references without a version still open the latest revision.

## Turn a discussion into a document

1. Choose **整理到资料库** on a message in a space. Edit it directly, or use **选择消息** to find related messages by author or text and select the parts to keep.
2. Kude puts the text in discussion order and leaves out names, timestamps, attachments and private chats. Start a new document or append to an existing document or section.
3. Check the changes and who can read them before saving. A shared document may reach more people than the discussion. Choose **引用到草稿** to add a reference to your draft, then review and send it.

If someone replies to a selected thread while you edit, expand **新回复** to check for additions or corrections. Your draft stays unchanged. When you start from a private chat, the document opens with a blank body so you can decide what to share.

## Edit together

If someone saves an edit first, your text stays open alongside the new version. Combine the changes and save again. Select a previous revision in the history panel to compare it with the latest version. Restoring an earlier revision creates another version and keeps the intervening changes.

![Compare two revisions of the guide to failed imports](../../website/assets/owner-review.png)

## Work with an agent

Ask a connected session to look up a topic and cite the document and version. The session can search and read individual documents with the [project tools](tools.md). It can check for changes to previously read documents and propose an edit. The suggestion stays on the local device until you review and save it in the library.

## Reuse a document

Check the document for sessions still using an earlier revision. Ask a connected session to check for updates and read the latest revision before continuing.

Save a read-only offline copy of a team document without a binary attachment on this device. Refresh it manually after reconnecting. Edit files from external directories at the source.
