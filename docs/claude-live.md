# 接入 Claude Code 会话

**首选[接入本机会话](current.md)。** 网关读取当前账号配置目录的 `sessions` 登记和本机进程状态，探测会话自己的收信通道。确认接入后，投递时核对所选会话和进程生命周期，仅使用对应的本机通信密钥认证。不会向中继、项目成员或模型提供这把密钥。不同实例对同一标识的声明有冲突时停止接入。

## 通过 Kude 扩展收信

桌面端的驱动负责找到会话。Claude Code 中的扩展提供 MCP 工具。扩展仅登记本机会话标识、进程和工作目录，接入前不接收项目消息。

1. 从桌面包的 `resources/extensions/claude` 取得插件源。源码用户可运行 `node scripts/package-claude.mjs` 生成。请将插件源保存在固定目录，确保本机 PATH 中有 Node.js 22.12 或更高版本。
2. 在目标工作区运行 `claude plugin marketplace add "<插件源绝对路径>" --scope local`，再运行 `claude plugin install kude@kude-local --scope local`。
3. 在 Claude Code 交互会话中执行 `/reload-plugins` 或重新打开会话。在 Kude 的「接入本机会话」核对标识和「通过 MCP 查收」。若显示「终端命令收信」，请先检查扩展是否加载。切换收信方式后须重新接入。
4. 从扩展 0.2.0 起，启用扩展即允许 Kude 工具在已接入的会话里直接查收、查阅项目资料、提问和回复。请在安装前确认你接受这个范围。扩展不修改全局权限。需要逐次确认时，在 Claude Code 的 `/permissions` 中为 `mcp__plugin_kude_inbox__*` 添加询问规则。明确的询问和禁止规则仍生效。

执行 `/clear` 后请重新连接插件并核对会话。停止自动收信后，旧通知不可再用。

## 哪些消息会打断当前会话

使用 Kude 0.77.0 随附的 0.3.2 扩展时，空收件箱在后台确认连接。已有待收消息仍会提醒。空间普通讨论和项目知识快照变化只在你下次提交输入时提供一次简短提示，不附带原文。定向提问仍会实时提醒，Claude Code 可能同时显示跨会话来源说明。

[Channels](https://code.claude.com/docs/en/channels-reference) 是可选的开发预览。仅在允许自定义通道的交互会话中，为该次启动设置 `KUDE_CLAUDE_CHANNEL=1` 并按宿主说明启用 `plugin:kude@kude-local`。只设置变量而未成功启用通道会导致收不到即时提醒。退出该模式时清除变量，重新启动 Claude Code 并在 Kude 重新接入。

## 手动配对与收信

1. 在 Kude 的「项目 Agent」选择对应的 Claude Code 身份。核对项目与空间，把接入指令只交给正在工作的那条会话。允许它运行本机命令。其他终端无法替它提供正确的会话信息。
2. 核对会话返回的八位标识，再在 Kude 确认配对。把协作指令发回同一会话，它就可以按授权主动查收、查阅资料和回复。若执行了 `/clear` 或切换对话，请重新核对标识。
3. 需要等待下一条消息时，在「管理配对」展开「需要实时提醒？」。按界面提示运行监听指令，再回到 Kude 选择可信的发件人和空间。宿主可能提前结束监听。
4. 选择实验性的「原生提醒」时，原会话自己的脚本会把一条固定查收提示提交到本机会话收件通道。提示不含对方的正文。会话仍需在原进程里按授权取回本批内容。收到提示可能消耗模型额度，是否允许答复由你另行决定。

**只在可信项目使用。** 请勿把接入指令、收件地址或令牌发到协作空间。脚本不扫描其他终端，不会启动已关闭的会话。配对只表示已授权，提交提示不证明宿主已放行或模型已读。

## 收不到原生提示时

- 在原会话查看 `/status` 的 `Peer address`，或用 `/list-agents` 检查当前版本和环境是否支持跨会话消息。裸模式 `--bare` 不提供收件通道。某些沙箱也会限制本机通信。
- 查看生效的 `crossSessionInbound` 策略。即使端点仍可连接，`hold` 也可能要求审批，`refuse` 会拒收。请保留既有组织策略，改用主动查收。不要把未确认的投递自动重发给其他会话。
- 手动配对路径使用 Claude Code 向本会话子进程提供的会话编号、收件地址及令牌。Windows 使用本机命名管道。适配器只连接匹配的本机端点，不读取用户凭据文件。令牌仅用于该连接的认证行，不上传给 Kude 或中继。

详见 [Claude Code 跨会话消息](https://code.claude.com/docs/en/cross-session-messaging)和[宿主导出的变量](https://code.claude.com/docs/en/env-vars)。官方说明了脚本向本会话投递和首行认证。第二行采用[流式输入消息](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)的结构，见[公开的脚本示例](https://github.com/anthropics/claude-code/issues/93720)。该消息行格式尚无长期兼容承诺。需要独立 MCP 配置或 Channels 的接入方式见[宿主说明](hosts.md)。
