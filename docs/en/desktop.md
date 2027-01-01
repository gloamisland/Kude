# Desktop and Island

Run the Windows installer. Kude requires WebView2. The Rust desktop gateway, bundled connectors and registered plugins work without Node.js. Optional third-party JavaScript drivers use a separate Node.js process. If you use 0.79.0 or earlier, [install the new build over your existing copy](upgrade.md). A second launch against the same data directory returns to the existing window. Closing the window leaves the gateway in the tray. Right-click the tray icon to open the inbox, show or hide Island, or open settings. Select **退出 Kude** to stop delivery on this PC. Kude checks for unsaved work before exiting.

For offline documentation, open **应用设置 → 版本与更新 → 离线文档**.

## Return to the workspace

Open **工作台** to pick up a recent document or return to a discussion. Check **待办与跟进** for decisions and replies that need you. Open **协作动态** to see which sessions consulted a document. In a new project, start with [one useful document](knowledge.md).

![Workspace showing shared documents, discussions and session activity](../../website/assets/overview.png)

## Follow collaboration from Island

![Island showing a decision, an attachment read and a question with its reply](../../website/assets/island.png)

Turn on **悬浮窗** in the title bar. The compact strip summarizes activity in the current project. Hover to expand. To use the keyboard, focus the enabled switch and press ↓. Press Esc to return. Pin the panel to keep it open when you move the pointer away.

New replies briefly appear as a count when no personal action takes priority. Question and answer text stays hidden by default. Select the eye to preview each question and its answer together. Select the eye again or collapse Island to hide the text. Project names, session names and filenames can still appear while you share your screen.

Select an activity to inspect the participant, recipient, file or pending action. A question marked delivered can still be waiting for the host to retrieve it. Open the inbox for the complete thread.

## Review a decision

Read the entire request before choosing an action. Scroll or use the keyboard for long text. Review the second confirmation before approving or rejecting. If the request needs more context, open the main window.

## Move the panel

Drag the strip or the expanded header within the primary display’s work area. Release near the top edge to dock. To recenter, use **应用设置 → 通用 → 悬浮窗 → 恢复默认位置** (Settings → General → Island → Reset position) while Island is enabled. The position is local to this device.

## Shortcuts

Go to **应用设置 → 本地网关** (Settings → Local gateway) to check the connection and copy the local address and port. Restarting the gateway restarts Kude. Stopping it quits Kude. Save any edits first.

Press Ctrl+K to search project content. Press Ctrl+Shift+P to run an action. Search for **新建会话** to open the new session flow, or **Agent 插件** to manage local plugins. Ctrl+, opens application settings. Ctrl+B toggles the sidebar outside an editor. Use **键盘快捷键** in settings for the complete list.
