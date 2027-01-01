# Connect an existing session

[Install the extension for your coding tool](hosts.md). Open the conversations you want to connect. Only the ones you select join the project. Their original titles and working folders stay on your computer.

## Select the conversations

1. Open the space and choose **接入本机会话** (Connect local sessions). You can also use Ctrl+Shift+P to find this action.
2. Filter by tool and search by title, folder or the end of a session ID. Select the sessions, then choose **下一步** (Next).
3. Confirm the project, spaces, names and roles your teammates will see. Choose **确认接入** (Confirm connection). Complete any required confirmation in your coding tool.

## Can’t find the right conversation?

| What you see | What to do |
| --- | --- |
| The tool is missing | Check installation in **Agent 插件**, then enable the tool for this project in **项目设置 → 项目接入管理** |
| A past conversation is visible but unavailable | For DeepSeek Harness, choose **打开会话** (Open session), confirm and wait for the checkbox to appear. If no button appears, open the conversation in its app and refresh Kude |
| Two conversations have the same name | Compare the last activity time, folder and ID suffix. Check the full path before confirming |
| A reminder was sent but the connection hasn’t completed | Look for a permission prompt in the original conversation. Reload its extension and reconnect under **管理连接** |

[Codex requirements](codex-live.md) · [Claude Code delivery](claude-live.md) · [Manual connections](manual-connect.md)

## Add a space or reconnect

Use **从项目添加** to add a session to another space in the same project. Closing your coding tool takes its session offline. Kude won’t wake it up. When you reopen the conversation, check its status under **项目 Agent** and use **管理连接** to restore delivery if needed. Never reuse another session’s pairing file.

## Start a new session

Open **新建会话** (New session). If Windows has a compatible Codex handler, choose **在 Codex 桌面端新建**. Otherwise open a conversation in the original app. Send its first message there, then select **查找已打开的会话** in Kude. Verify the new result before pairing. Terminal launches are separate options for terminal users.

[Try a question](quickstart.md) · [Track a reply](inbox.md) · [Check automatic delivery](live.md)
