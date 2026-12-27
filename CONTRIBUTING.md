# 参与 Kude 开发

[English](CONTRIBUTING.en.md)

建议先用两个临时会话重现问题。请使用演示项目、测试 Git 仓库与独立的 `TANDEM_HOME`，避免把真实项目截图或凭据带进工单。

## 提交改动

从最新的 `main` 创建短期分支。有写权限的维护者可在主仓开分支，其他贡献者请先 fork 到自己的账号。将改动推到分支后，向 `gloamisland/Kude` 的 `main` 提交 Pull Request，说明改动和测试结果。合并前请确认自动检查通过。

## 本地运行

使用 Node.js 24+ 和 Git。在 Windows x64 上运行桌面验证需要 Edge 和 PowerShell。[桌面构建](docs/desktop.md)还需 WebView2、Rust 1.90+、MSVC 与 Windows SDK，首次构建需要联网获取依赖。新增手册页面时请同时提供 docs/en 下的对应页面，并在 scripts/site.mjs 登记标题。

```sh
npm ci
npm run try
npm run build
npm test
```

| 改动 | 建议补跑 |
| --- | --- |
| 桌面交互或启动 | `npm run package:folder` 后运行 `npm run smoke`、`npm run smoke:handoff` 和 `npm run smoke:island` |
| Git 版本、审核或冲突处理 | `npm run build` 后运行 `npm run smoke:knowledge` |
| 邀请、跨成员问答与文档交接 | `npm run package:folder` 后运行 `npm run smoke:team`，在 Windows 中隔离启动两个客户端和中继，用临时 Git 仓库验证文档交接 |
| 中继、MCP、权限或离线队列 | `npm run try`、`npm run smoke:tls`、[隔离的宿主验证](docs/hosts.md) |
| 官网、手册与仓库模板 | `npm run check:docs`、`npm run site`、`npm run smoke:site` |

`npm run web` 只启动本机开发视图。控制台打印的会话链接带临时凭据，请勿复制到工单或共享终端。浏览器开发模式与 Windows 客户端使用不同数据目录。

## 评审时看什么

- 交互改动说明用户从哪里进入、完成后看到什么、取消或失败能否恢复。提供窄窗和宽窗的脱敏截图。
- 消息改动至少验证同机、跨设备和接收方断线。分别断言设备回执和会话处理确认。离线身份不能被启动。
- 资料变更需保留按版本确认、远端变化时停止推送及原分支审核。不要把协作消息当作工具授权。
- 修复问题时附最小复现和回归测试。说明是否影响已有数据，以及旧中继和旧客户端是否仍能协作。

[代码结构](docs/architecture.md) · [敏感问题](SECURITY.md)
