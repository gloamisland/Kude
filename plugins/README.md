<img src="../desktop/icon.png" alt="Kude" width="64" height="64">

# Kude 插件 · Plugin pairs

Kude 端发现会话、投递通知。Agent 端在原应用登记会话、查收消息并提供项目工具。两端通过插件 ID 配对。

The Kude driver discovers sessions and routes notices. The host extension registers each live conversation and exposes project tools. Match the two sides by plugin ID.

Windows 桌面端在「Agent 插件」中提供安装和更新。也可以从 GitHub Releases 下载对应的 `plugin-*.zip`，解压后按 `INSTALL.md` 安装。旧版本可用桌面包中的 `resources/extensions`。开发者可在仓库根目录运行 `npm run package:plugins`，在 `artifacts/plugins` 获取三个跨平台脚本包和 SHA-256 清单。

On Windows, use **Agent plugins** to install or update an extension. For manual installation, extract the matching ZIP from Releases and follow `INSTALL.md`. Older releases include `resources/extensions` with the desktop app. Run `npm run package:plugins` at the repository root to build three portable script packages and checksums in `artifacts/plugins`.

| Agent | Kude 驱动 · Driver | 原应用扩展 · Extension |
| --- | --- | --- |
| Codex | [codex](kude/codex/plugin.json) | [Codex](agents/codex/README.md) |
| Claude Code | [claude](kude/claude/plugin.json) | [Claude Code](agents/claude/README.md) |
| DeepSeek Harness | [deepseek](kude/deepseek-harness/plugin.json) | [Harness](agents/deepseek-harness/README.md) |

[安装](../docs/hosts.md) · [开发一组插件](../sdk/README.md) · [Install](../docs/en/hosts.md) · [Build a pair](../docs/en/driver-sdk.md)

## 构建插件源 · Build a marketplace

运行 `npm run package:marketplace`，输出路径下的 `catalog` 目录包含 Codex 和 Claude Code 的清单，以及三个已组装的插件。将打印的目录作为本地插件源加入任一客户端即可验证。已安装同名 `kude-local` 源的用户请保持原路径，避免重复注册。

发布时可将生成的目录作为同一仓库的独立分发分支，保留历史，不要把源码目录当成插件源。提交分发目录后运行 `node scripts/plugin-marketplace.mjs index <分发目录> <GitHub仓库HTTPS地址>`，将输出的 JSON 托管到静态网站。索引指向这次提交。发布前确认该提交已能公开访问，客户端已启用自定义插件索引。脚本不会推送分支或提交官方市场审核。

Run `npm run package:marketplace` and use the printed catalog path in either host. It contains both marketplace manifests and the three assembled extensions. Keep an existing `kude-local` source at its registered path.

For distribution, commit the catalog as the root of a dedicated branch in this repository. Run `node scripts/plugin-marketplace.mjs index <catalog-checkout> <GitHub-HTTPS-URL>` to generate a static Harness index pinned to that commit. Verify public access to the commit before hosting the JSON. Harness users must enable custom plugin indexes. These commands do not push branches or submit plugins for review.
