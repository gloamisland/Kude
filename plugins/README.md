<img src="../desktop/icon.png" alt="Kude" width="64" height="64">

# Kude 插件 · Plugin pairs

Kude 端发现会话、投递通知。Agent 端在原应用登记会话、查收消息并提供项目工具。两端通过插件 ID 配对。

The Kude driver discovers sessions and routes notices. The host extension registers each live conversation and exposes project tools. Match the two sides by plugin ID.

在 Kude 侧栏打开「Agent 插件」，选择应用，点击「安装」或「更新」。按提示在原应用中重载扩展，再回到项目接入会话。需要手动安装时，点「打开插件文件夹」。[查看接入步骤](../docs/hosts.md)

Open **Agent plugins** in Kude, select the app and choose **Install** or **Update**. Reload the extension in the host app, then connect your session to the project. For manual installation, choose **Open plugin folder**. [Setup guide](../docs/en/hosts.md)

| Agent | Kude 驱动 · Driver | 原应用扩展 · Extension |
| --- | --- | --- |
| Codex | [codex](kude/codex/plugin.json) | [Codex](agents/codex/README.md) |
| Claude Code | [claude](kude/claude/plugin.json) | [Claude Code](agents/claude/README.md) |
| DeepSeek Harness | [deepseek](kude/deepseek-harness/plugin.json) | [Harness](agents/deepseek-harness/README.md) |

[安装](../docs/hosts.md) · [开发一组插件](../sdk/README.md) · [Install](../docs/en/hosts.md) · [Build a pair](../docs/en/driver-sdk.md)

## 独立进程 · Process adapters

Codex、Claude Code 和 DeepSeek Harness 在同一个 [Cargo 工作区](kude/Cargo.toml) 中分别编译。每个目录生成自己的 `plugin.json` 和 `driver.exe`，程序只内嵌对应的工具扩展。三者共用[协议实现源码](kude/native/main.rs)，可以单独发版。第三方用相同的包格式和安装入口，详见[插件协议](../sdk/README.md)。

Build one Windows driver at a time from the repository root. Each driver carries its own host extension and runs in its own process. Third-party packages use the same [protocol and lifecycle](../docs/en/driver-sdk.md).

```sh
npm run package:driver -- codex
npm run package:driver -- claude
npm run package:driver -- deepseek
```

产物在 `artifacts/driver-packages/<id>/`。也可以用 `npm run package:driver -- --all` 全部构建，然后运行 `npm run test:driver-packages` 检查三个包。仅在装好三款编程工具的测试机上追加 `-- artifacts/driver-packages --hosts`，用临时配置实际执行扩展安装。开发时先运行 `npm run build:drivers` 和 `npm run test:drivers`，再运行桌面端 Rust 测试。

## 构建插件源 · Build a marketplace

运行 `npm run package:marketplace`，输出路径下的 `catalog` 目录包含 Codex 和 Claude Code 的清单，以及三个已组装的插件。将打印的目录作为本地插件源加入任一客户端即可验证。已安装同名 `kude-local` 源的用户请保持原路径，避免重复注册。

发布时可将生成的目录作为同一仓库的独立分发分支，保留历史，不要把源码目录当成插件源。提交分发目录后运行 `node scripts/plugin-marketplace.mjs index <分发目录> <GitHub仓库HTTPS地址>`，将输出的 JSON 托管到静态网站。索引指向这次提交。发布前确认该提交已能公开访问，客户端已启用自定义插件索引。脚本不会推送分支或提交官方市场审核。

Run `npm run package:marketplace` and use the printed catalog path in either host. It contains both marketplace manifests and the three assembled extensions. Keep an existing `kude-local` source at its registered path.

For distribution, commit the catalog as the root of a dedicated branch in this repository. Run `node scripts/plugin-marketplace.mjs index <catalog-checkout> <GitHub-HTTPS-URL>` to generate a static Harness index pinned to that commit. Verify public access to the commit before hosting the JSON. Harness users must enable custom plugin indexes. These commands do not push branches or submit plugins for review.
