# Migrate a legacy installation

## Before starting

Save unsent drafts. For 0.64.1 and earlier, exit from the tray using **退出并停止本地网关**. Closing the main window alone leaves the gateway running. Back up the complete local data directory after the gateway exits. Keep the original Windows account, user profile and installation directories.

## First migration from 0.65.0 or earlier

The Tauri build uses Windows DPAPI. It may need the verified legacy 0.65.0 runtime to read existing encrypted identities. Keep that installation until all projects have been checked. For a portable install, point the current PowerShell session at the legacy directory before running the new executable.

```powershell
$env:TANDEM_LEGACY_APP = 'D:\Apps\AgentWorkspace-0.65.0-win-x64'
.\Kude.exe
```

If migration can’t find the compatible runtime, restore the original directory. Don’t erase credentials or create replacement identities. Older releases can’t use newly created credentials.

## After the upgrade

Verify memberships, pairings, pending deliveries and Git sources. Keep backups separate from the working profile. See [current installation steps](upgrade.md).
