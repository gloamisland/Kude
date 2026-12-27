# Install or update Kude 0.76.1

## Windows x64 preview

Run `Kude-0.76.1-win-x64-setup.exe` directly. The full edition includes Node.js. To use Node.js 24+ on PATH, choose `Kude-0.76.1-win-x64-lite-setup.exe` instead. Lite checks for SQLite support at launch. Keep a compatible Node.js installation on PATH. Each edition downloads its own updates. Both require WebView2. Install Git separately for project knowledge.

The installer defaults to `%LOCALAPPDATA%\Programs\Kude` for your Windows account. Choose **Browse** or enter the full path to an empty, writable folder on a fixed local drive. Online updates reuse that location. To switch folders, run the new installer again. Your shortcuts will point to the new build. Previous versions remain on disk. The installer uses the Windows .NET Framework.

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

The preview doesn’t check online by default. Run the new installer or launch the new portable executable. Save drafts and finish active operations before handoff. Installation directories are versioned. The new app takes over when the previous version is idle.

Installed builds with online updates enabled check GitHub Releases shortly after launch and every six hours. To check manually, choose **应用设置 → 版本与更新 → 检查更新**. Kude verifies the package signature and version before offering **重启更新**. Failed downloads or verification leave the current installation in place. Updates bypass the team relay.

If settings show **此版本未启用在线更新**, install a newer update-enabled release once using the corresponding installer. Running `Kude.exe` directly from an extracted archive keeps it portable and requires manual updates.

## Migrating from 0.65.0 or earlier

Back up the data directory with Kude stopped. Keep the same Windows account, legacy user profile and compatible 0.65.0 installation until migration is complete. Follow [legacy migration](older-versions.md) before deleting an old installation.
