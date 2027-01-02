# Release notes

[Install or update](upgrade.md) · [Desktop and Island](desktop.md)

## 0.81.1

- The desktop overlay opens on the current task. Expand recent activity to see other conversations and document reads.
- Check a recent document version while writing a reply. Closing the preview keeps your draft.
- Preview a proposed change before opening the draft in Kude. Opening, closing and reversing the panel now follow one continuous motion.

## 0.81.0

- Select a document in the desktop overlay to preview the version your Agent read. Copy a prompt to reuse that version in another session without sending the document text.
- Switch between documents without losing your reading position or outline. Copy a prompt for a specific version from a discussion or workbench preview.
- The collapsed overlay shows document titles and pending actions. Expand it to reply, handle decisions or open a draft for review. Existing visibility and position settings carry over.
- Updated the website demos and both language editions of the docs to cover collecting, sharing and reusing project knowledge.

If upgrading from 0.79.0 or earlier, back up your data, quit Kude from the tray and run setup once in your existing folder.

## 0.80.0

Windows now uses a single installer. **If you are upgrading from 0.79.0 or earlier, quit Kude from the tray and run the new setup once in your existing installation folder.** Back up your data first. Do not delete the old folder.

- Share documents in the project library, review suggested edits and control which Agent plugins can look up project material.
- Mention a session in a discussion, switch to a private conversation or hand work over to another session.
- Follow activity in the desktop overlay. Search project content separately from commands.
- Updates replace program files in place. Uninstall keeps your data unless you explicitly confirm removal of a recognized data folder.

## 0.79.0

The Windows desktop gateway now runs in Rust. Both the standard and Lite installers work without Node.js. To upgrade an older installation, run the new installer in the original directory to keep your projects and sessions.

Install or update Codex, Claude Code and DeepSeek Harness extensions under **Agent plugins** in Kude. Third-party JavaScript drivers and the self-hosted relay still use Node.js.

- [Connect a session](current.md) by title and folder. For a past DeepSeek Harness conversation, open it in Harness before selecting it.
- [Island](desktop.md) shows the current project with optional previews of questions and replies. Use the tray menu to toggle Island, check the inbox or open settings.
- [Manage drivers](hosts.md) independently on your computer. Use project settings to disable an integration in just one project.

## 0.78.0

The invitation dialog now separates sharing a local project from joining a team. Only the project administrator can issue invitations. Members need the service address and a single-use code, valid for 24 hours.

The Windows desktop gateway now handles relay HTTP requests, live WebSocket connections and enrollment recovery credentials in Rust.

## 0.77.0

Connect Codex, Claude Code and DeepSeek Harness sessions through local plugins. Direct questions and replies stay in the original thread. Island can preview a question and its answer until you collapse it.

Windows setup can run from the destination folder and keeps one previous version after a successful update. The standalone relay now supports HTTPS and WSS directly.

## 0.76.4

Turn a single mention into a direct question before sending, including its attachment. Existing private drafts stay intact. After posting, choose **单独提问** to start a separate question. When delegating a question, you can reuse your draft text without forwarding its attachment.

## 0.76.3

Installed previews now check for signed updates, verify the version and archive, and restart on confirmation. A stable-only track is available.

## 0.76.2

Review reminders for your own @mentions when connecting a session. See per-session retrieval status and request a reminder for a single older post. Open the data folder and Windows uninstall settings from Version and updates. Kude now uses the MIT license.

## 0.76.0

Windows installers now run directly from a single file. Lite uses Node.js 24+ on PATH. The full edition includes a private runtime. The relay ships separately and can run without Docker.

## 0.75.4

KudeSetup.exe stores new profiles in a shared data folder beside version directories. Upgrades preserve existing data. Update-enabled Windows installations verify both the ZIP and its version before installation. Portable copies continue to use manual updates.

## 0.75.3

Empty spaces and the project overview now offer the same session choices. Reuse a project session, connect a local conversation or create one. Manual pairing and MCP configuration are under **其他接入方式**. Explore the interactive collaboration diagram on the home page.

## 0.75.2

Reset Island’s position in Settings → General. Dragging no longer adds a button to the panel. The sidebar keeps teammate names while hiding repeated local labels. The website and user guide are available in English and Chinese.

## 0.75.1

The title bar keeps a single Island switch. Hover over the strip to inspect activity, or focus the enabled switch and press ↓. Press Esc to return.

## 0.75.0

The app, packages, invitations and new MCP configurations use the Kude name. Existing projects, invitations and pairings carry over. Island adapts to its content. The preview has online update checks off by default.
