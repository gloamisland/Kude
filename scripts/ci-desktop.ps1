# WebView2 does not expose its CDP endpoint to elevated applications.
# Use a disposable standard account on the hosted Windows runner only.
param([switch]$Worker, [string]$NodeDirectory)
$ErrorActionPreference = 'Stop'
if ($Worker) {
    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Expected a standard user' }
    $env:Path = "$NodeDirectory;$env:Path"
    # The hosted runner's own temp directory is private to runneradmin.
    # Keep disposable WebView2 test data inside the worker's writable output folder.
    $scratch = Join-Path (Get-Location) ('artifacts/qa-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory $scratch | Out-Null
    $env:TEMP = $env:TMP = $scratch
    $env:GITHUB_ACTIONS = 'true'
    $env:CI = 'true'
    node.exe --version
    if ($LASTEXITCODE) { throw 'Missing Node runtime' }
    $failed = @()
    foreach ($test in 'handoff-smoke', 'tauri-island-smoke', 'smoke', 'team-smoke') {
        Write-Host "::group::$test (standard user)"
        $options = if ($test -eq 'team-smoke') { @('--packaged', '--mixed') } else { @() }
        node.exe "scripts/$test.mjs" @options
        if ($LASTEXITCODE) { $failed += $test }
        Write-Host '::endgroup::'
    }
    if ($failed.Count) { throw "Failed desktop checks: $failed" }
    exit 0
}
if ($env:KUDE_RUNNER -ne 'github-hosted' -or !$IsWindows -or $env:GITHUB_ACTIONS -ne 'true') {
    throw 'For disposable GitHub-hosted Windows machines only'
}
$workspace = (Get-Location).Path
$node = Split-Path (Get-Command node.exe).Source
$name = 'Kude' + [guid]::NewGuid().ToString('N').Substring(0, 10)
$password = ConvertTo-SecureString ('Aa1!' + [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))) -AsPlainText -Force
$user = New-LocalUser -Name $name -Password $password -AccountExpires (Get-Date).AddHours(1)
try {
    if ($user.SID.Value -notin (Get-LocalGroupMember -SID 'S-1-5-32-545').SID.Value) {
        Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
    }
    $cred = [pscredential]::new("$env:COMPUTERNAME\$name", $password)
    New-Item -ItemType Directory -Force artifacts | Out-Null
    icacls.exe $workspace /grant "$($name):(OI)(CI)RX"
    if ($LASTEXITCODE) { throw 'Cannot read workspace' }
    icacls.exe artifacts /grant "$($name):(OI)(CI)M"
    if ($LASTEXITCODE) { throw 'Cannot write test output' }
    $child = Start-Process -FilePath "$PSHOME\pwsh.exe" -WorkingDirectory $workspace -Credential $cred -LoadUserProfile -PassThru -Wait -ArgumentList @(
        '-NoProfile', '-NonInteractive', '-File', '"scripts/ci-desktop.ps1"', '-Worker', '-NodeDirectory', ('"' + $node + '"')
    ) -RedirectStandardOutput "$env:RUNNER_TEMP\desktop-out.log" -RedirectStandardError "$env:RUNNER_TEMP\desktop-err.log"
    Get-Content "$env:RUNNER_TEMP\desktop-out.log", "$env:RUNNER_TEMP\desktop-err.log"
    if ($child.ExitCode -ne 0) { throw "Desktop checks returned $($child.ExitCode)" }
} finally {
    Remove-LocalUser -SID $user.SID
    $password.Dispose()
}
