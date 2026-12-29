# Install or update Kude 0.79.0

[Download the Windows x64 preview](https://github.com/gloamisland/Kude/releases). Choose `Kude-0.79.0-win-x64-setup.exe` for a new installation. Both editions require WebView2 and run without Node.js. Install Git if you plan to share project files.

**Upgrading from 0.78.0 or earlier?** Save drafts and run the new installer once in the original folder. Older updaters expect files that are no longer present. Leave your existing data in place. For 0.65.0 and earlier, read the migration notes below first.

## First installation

1. Expand **Assets** on the release page. Choose the standard installer. Use `Kude-0.79.0-win-x64-lite-setup.exe` only to stay on the Lite update channel. Both editions use the same Rust gateway.
2. Compare the file's SHA-256 hash with SHA256SUMS on that page. The installer has no Windows code signature yet.
3. Run setup. Keep `%LOCALAPPDATA%\Programs\Kude` or choose a writable folder on a fixed local drive. Start with an empty folder or one containing just the installer you are running. Kude leaves the installer there.
4. Choose **安装并打开** (Install and open) to install for your Windows account. [Connect two sessions](quickstart.md) or [join a team](joining.md).

## Check for updates

Installed copies check five seconds after startup and every six hours. Open **应用设置 → 版本与更新** (Settings → Version and updates) to check immediately or switch to newer stable releases only. Portable copies need manual updates.

Kude downloads the ZIP for your channel and verifies its signature and version. Choose **重启更新** to verify again, install and restart, or **暂不更新** to defer while you save your work. After restarting, check Project agents for sessions that need to reconnect.

After a successful start, Kude retains the current version and one previous version. Cleanup skips modified or locked directories and versions referenced by sessions or shortcuts. It leaves project data intact.

## Back up, uninstall or repair

- **Find your data.** View the active folder under **应用设置 → 版本与更新 → 本机数据**. New installs store project records, messages, attachments and session pairings in `data` inside the installation folder. Existing installations keep their original data location.
- **Back up.** Choose **退出 Kude** in the tray before copying the entire data folder. Closing the main window leaves Kude running.
- **Uninstall.** Quit Kude, then open Windows Settings → Apps → Installed apps. This removes unchanged program files recorded by setup and their shortcuts. Data, location records and maintenance tools remain.
- **Repair.** Run the installer again in the same directory to restore missing files. Before moving the app, back up and uninstall. Data stays at its previous location. Reconnect the drive or point setup to the existing folder containing `workspace.sqlite` if necessary.

## Build from source

On Windows install Node.js 24 or newer, Rust 1.90 or newer, MSVC build tools, the Windows SDK and WebView2. From the source root run

```sh
npm ci
npm start
```

Sign in to each coding tool separately. Start with [two existing sessions](quickstart.md).

## Migrating from 0.65.0 or earlier

Back up the data directory with Kude stopped. Keep the same Windows account, legacy user profile and compatible 0.65.0 installation until migration is complete. Follow [legacy migration](older-versions.md) before deleting an old installation.
