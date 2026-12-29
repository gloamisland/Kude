# Install or update Kude 0.78.0

Windows desktop builds from current source no longer require Node.js. The 0.78.0 updater checks for files from the previous gateway. For the first upgrade to a build without Node.js, run the new installer and select your existing installation folder. The following instructions apply to the published 0.78.0 installers.

## Windows x64 preview

Run `Kude-0.78.0-win-x64-setup.exe` directly. The full edition includes Node.js. To use Node.js 24+ on PATH, choose `Kude-0.78.0-win-x64-lite-setup.exe` instead. Lite checks for SQLite support at launch. Keep a compatible Node.js installation on PATH. Each edition downloads its own updates. Both require WebView2. Install Git separately for project knowledge.

The installer defaults to `%LOCALAPPDATA%\Programs\Kude` for your Windows account. Choose **Browse** or enter the full path to a writable folder on a fixed local drive. For a new installation, choose an empty folder or one containing only the standalone installer you are running. Kude leaves that installer in place. Updates reuse the installation folder. To move the app, back up your data, uninstall, then reinstall. Data stays at the previous location. Rerun the same build to restore missing program files. If the data folder is unavailable, reconnect the drive or locate the original folder containing `workspace.sqlite` in setup. The installer uses the Windows .NET Framework.

### Local data

Fresh installations store project records, messages, attachments and session pairings in `data` alongside the version folders. Updates leave existing data in place. Quit Kude before backing up. Do not delete the entire installation folder.

In **应用设置 → 版本与更新**, use **打开文件夹** to open the active data directory or **打开系统设置** to manage an installed copy. Quit Kude from the tray and use Windows Settings → Apps → Installed apps to uninstall. Only unchanged files tracked by the installer and their shortcuts are removed. Data, location preferences and the maintenance helper remain for reinstalls. Older and manually extracted folders may remain.

## Build from source

On Windows install Node.js 24 or newer, Rust 1.90 or newer, MSVC build tools, the Windows SDK and WebView2. From the source root run

```sh
npm ci
npm start
```

Sign in to each coding tool separately. Start with [two existing sessions](quickstart.md).

## Update without losing work

Save drafts and finish active operations before handoff. Installation directories are versioned. The new app takes over when the previous version is idle.

**Installed copies** clean up older versions after the new desktop is ready. Kude keeps the current version and one previous version. It skips modified or locked builds and those referenced by registered sessions or shortcuts. Cleanup leaves `data` intact and does not roll back the app.

Installed builds with online updates enabled check GitHub Releases shortly after launch and every six hours. To check manually, choose **应用设置 → 版本与更新 → 检查更新**. Kude verifies the package signature and version before offering **重启更新**. Failed downloads or verification leave the current installation in place. Updates bypass the team relay.

Install once if upgrading from 0.76.2 or earlier. Installed previews check after five seconds and every six hours. In 应用设置 → 版本与更新 you can also check immediately or switch to newer stable releases only.

Kude downloads the ZIP for your edition and verifies its signature and version. Choose 重启更新 to verify again, install in place and restart, or 暂不更新 to defer. Portable copies still require manual updates.

## Migrating from 0.65.0 or earlier

Back up the data directory with Kude stopped. Keep the same Windows account, legacy user profile and compatible 0.65.0 installation until migration is complete. Follow [legacy migration](older-versions.md) before deleting an old installation.
