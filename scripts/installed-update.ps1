# Use a disposable Windows runner only. This exercises the public, installed build
# and its normal preview feed, without CDP, test flags or signing credentials.
$ErrorActionPreference = 'Stop'
if ($env:KUDE_RUNNER -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:GITHUB_REPOSITORY -ne 'gloamisland/Kude' -or $env:TANDEM_HOME -or
    (Test-Path "$env:LOCALAPPDATA\Kude\install-location.json") -or (Get-Process Kude -ErrorAction SilentlyContinue)) {
    throw 'A clean GitHub-hosted Windows runner is required.'
}

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
$old = $env:KUDE_BASE_VERSION
$hash = $env:KUDE_BASE_SHA256
if ($old -notmatch '^\d+\.\d+\.\d+$' -or $hash -notmatch '^[a-fA-F0-9]{64}$') { throw 'Expected NSIS preview version and pinned SHA-256' }
$base = Join-Path $env:RUNNER_TEMP 'Kude Installed'
$downloads = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP 'KudeDownloads')
$installer = Join-Path $downloads.FullName "Kude-$old-win-x64-setup.exe"
$ProgressPreference = 'SilentlyContinue'
Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/gloamisland/Kude/releases/download/preview-v$old/Kude-$old-win-x64-setup.exe" -OutFile $installer -TimeoutSec 120
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $installer).Hash -ne $hash) { throw 'Unexpected installer digest' }
$setup = Start-Process -FilePath $installer -ArgumentList "/S /D=$base" -PassThru -Wait -WindowStyle Hidden
if ($setup.ExitCode -ne 0) { throw "Setup returned $($setup.ExitCode)" }

function Read-KudeRecord($name) {
    try { Get-Content -LiteralPath (Join-Path $base $name) -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch { return $null }
}

function Assert-KudeInstall($version) {
    $reg = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Kude'
    $link = Join-Path ([Environment]::GetFolderPath('Programs')) 'Kude.lnk'
    if (!(Test-Path -LiteralPath $link)) { throw 'Missing Start menu shortcut' }
    $target = (New-Object -ComObject WScript.Shell).CreateShortcut($link).TargetPath
    if (!(Test-Path -LiteralPath (Join-Path $base 'uninstall.exe')) -or $reg.DisplayVersion -ne $version -or
        $reg.InstallLocation -ne $base -or $target -ne "$base\Kude.exe") {
        throw "Install marker, uninstall registration or shortcut mismatch for $version"
    }
}

function Get-KudeButtons($process) {
    $process.Refresh()
    if ($process.HasExited) { throw 'Kude closed before confirmation' }
    if ($process.MainWindowHandle -eq [IntPtr]::Zero) { return }
    $window = [System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
    $condition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Button)
    $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
}

function Wait-KudeButton($process, $pattern, $seconds) {
    $end = [DateTime]::UtcNow.AddSeconds($seconds)
    do {
        Start-Sleep -Milliseconds 650
        $buttons = @(Get-KudeButtons $process)
        foreach ($button in $buttons) {
            if ($button.Current.IsEnabled -and !$button.Current.IsOffscreen -and $button.Current.Name -match $pattern) {
                return $button
            }
        }
    } while ([DateTime]::UtcNow -lt $end)
    throw "Missing $pattern, last button names: $($buttons.ForEach({$_.Current.Name}) -join ', ')"
}

function Invoke-KudeButton($button) {
    $name = $button.Current.Name
    $pattern = $null
    if ($button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        Write-Host "Invoking $name"
        $pattern.Invoke()
        return
    }
    $button.SetFocus()
    # A WebView2 popover trigger may expose ExpandCollapse instead of Invoke.
    # Use normal keyboard activation only after this exact button has focus.
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        Start-Sleep -Milliseconds 100
        $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
        if ($focused -and [System.Windows.Automation.Automation]::Compare($focused, $button)) {
            Write-Host "Activating $($button.Current.Name)"
            [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
            return
        }
    }
    throw "Could not focus $name"
}

Assert-KudeInstall $old
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
$client = Start-Process -FilePath "$base\Kude.exe" -WorkingDirectory $base -PassThru
Write-Host "Started installed preview $old, waiting for automatic download."
$button = Wait-KudeButton $client '^版本更新\s*·\s*\d+\.\d+\.\d+$' 290
$next = [regex]::Match($button.Current.Name, '\d+\.\d+\.\d+').Value
if ([version]$next -le [version]$old) { throw 'Expected a newer release' }
Assert-KudeInstall $old
if ((Read-KudeRecord 'data\desktop-owner.json').pid -ne $client.Id) { throw 'Initial owner mismatch' }
Write-Host "Update $next is ready. Confirming restart."
Invoke-KudeButton $button
$null = Wait-KudeButton $client '^重启更新$' 20
# Resolve the button again after the WebView2 popover finishes opening.
Start-Sleep -Milliseconds 500
Invoke-KudeButton (Wait-KudeButton $client '^重启更新$' 10)
$end = [DateTime]::UtcNow.AddSeconds(100)
do {
    Start-Sleep -Milliseconds 700
    $owner = Read-KudeRecord 'data\desktop-owner.json'
    if ($client.HasExited -and $owner.version -eq $next -and $owner.pid -ne $client.Id) {
        $new = Get-Process -Id $owner.pid
        if ($new.Path -ne "$base\Kude.exe") { throw 'Unexpected restart path' }
        Assert-KudeInstall $next
        $null = Wait-KudeButton $new '^版本与更新$' 40
        Write-Host "Confirmed $old -> $next, new desktop owner and UI, install location, shortcut and uninstall entry."
        exit 0
    }
} while ([DateTime]::UtcNow -lt $end)
throw "No confirmed restart. Previous version $old, owner: $($owner.version)"
