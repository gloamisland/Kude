# Install or update Kude 0.81.0

[Download the Windows x64 preview](https://github.com/gloamisland/Kude/releases). Choose `Kude-0.81.0-win-x64-setup.exe` for a new installation. No separate Node.js or Git installation is needed.

If Kude reports a missing WebView2 runtime on startup, [download the WebView2 Runtime from Microsoft](https://developer.microsoft.com/en-us/microsoft-edge/webview2/), install it and open Kude again.

**Upgrading from a versioned installation?** Save drafts, quit Kude from the tray and run the new installer once in the original folder. Older updaters expect files that are no longer present. Leave your existing data in place. For 0.65.0 and earlier, read the migration notes below first.

## First installation

1. Open **Assets** and download the file ending in `-win-x64-setup.exe`.
2. Compare the file's SHA-256 hash with SHA256SUMS on that page. The installer has no Windows code signature yet.
3. Run setup. Keep `%LOCALAPPDATA%\Programs\Kude` or choose a writable folder on a fixed local drive. The folder can contain the installer. Newer installers also let you keep earlier Kude setup files there.
4. Choose **安装** (Install) to install for your Windows account. [Connect two sessions](quickstart.md) or [join a team](joining.md).

## Check for updates

Installed copies check five seconds after startup and every six hours. Open **应用设置 → 版本与更新** (Settings → Version and updates) to check immediately or switch to newer stable releases only. Portable copies need manual updates.

Kude downloads the installer for your channel and verifies its signature and version. Choose **重启更新** to verify again, install and restart, or **暂不更新** to defer while you save your work. After restarting, check Project agents for sessions that need to reconnect.

Updates replace `Kude.exe` and its resources in place. Older version folders are left untouched during migration because sessions may still reference them.

## Back up, uninstall or repair

Quit Kude from the tray before copying the data folder. Check its location under **应用设置 → 版本与更新**. Use Windows Settings → Apps → Installed apps or run `uninstall.exe`. By default your project data stays on disk. To remove the entire local data folder, select **同时删除本机数据** and confirm the path. Back up anything you need first. This also removes unsynced work. The uninstaller leaves unrecognized folders and team server data alone.

Run setup again to replace damaged program files. After uninstalling, choose the original installation folder to reuse its data.

## Build from source

On Windows install Node.js 24 or newer, Rust 1.90 or newer, MSVC build tools, the Windows SDK and WebView2. From the source root run

```sh
npm ci
npm start
```

Sign in to each coding tool separately. Start with [two existing sessions](quickstart.md).

## Migrating from 0.65.0 or earlier

Back up the data directory with Kude stopped. Keep the same Windows account, legacy user profile and compatible 0.65.0 installation until migration is complete. Follow [legacy migration](older-versions.md) before deleting an old installation.
