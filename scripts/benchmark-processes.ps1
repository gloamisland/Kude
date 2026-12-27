param(
    [Parameter(Mandatory=$true)][int]$RootProcessId,
    [Parameter(Mandatory=$true)][long]$NotBefore,
    [ValidateRange(200,5000)][int]$IntervalMs=1100
)

# Only the new test instance and its descendants are returned. Never use a
# machine-wide sum by image name, particularly for the shared WebView2 runtime.
$ErrorActionPreference = 'Stop'
$properties = @('IDProcess', 'CreatingProcessID', 'WorkingSetPrivate', 'WorkingSet', 'PrivateBytes', 'Name')
$roles = @{}
function Get-ProcessRole($process) {
    if ($process.ProcessId -eq $RootProcessId) { return 'main' }
    if ($process.Name -eq 'node.exe') { return 'gateway' }
    if ($process.Name -notmatch '^(Kude|AgentWorkspace|msedgewebview2)\.exe$') { return 'other' }
    if ($process.CommandLine -match '--utility-sub-type=(network|storage|audio)\.') { return $Matches[1] }
    if ($process.CommandLine -match '--type=(gpu-process|renderer|utility|crashpad-handler)\b') { return $Matches[1] }
    if ($process.CommandLine -and $process.Name -eq 'msedgewebview2.exe') { return 'browser' }
    return 'other'
}
function Get-AppSample {
    $rows = @(Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process -Property $properties)
    $measured = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $selected = @{}
    foreach ($row in $rows) {
        if ($row.IDProcess -eq $RootProcessId) {
            $selected[[int]$row.IDProcess] = $row
            break
        }
    }
    if ($selected.Count -ne 1) { throw 'The test process was not running at sampling time' }
    do {
        $count = $selected.Count
        foreach ($row in $rows) {
            if ($row.IDProcess -and $selected.ContainsKey([int]$row.CreatingProcessID)) {
                $selected[[int]$row.IDProcess] = $row
            }
        }
    } while ($selected.Count -gt $count)

    # Inspect command lines only for the measured tree and retain only coarse
    # role labels, never command arguments, tokens, project names or URLs.
    $filters = @(
        foreach ($processId in $selected.Keys) {
            if (!$roles.ContainsKey($processId)) { "ProcessId=$processId" }
        }
    )
    if ($filters.Count) {
        $members = Get-CimInstance -ClassName Win32_Process -Filter ($filters -join ' OR ') -Property ProcessId,Name,CommandLine,CreationDate
        foreach ($member in $members) {
            $roles[[int]$member.ProcessId] = @{
                role = Get-ProcessRole $member
                since = ([DateTimeOffset]$member.CreationDate).ToUnixTimeMilliseconds()
            }
        }
    }
    $result = @(
        foreach ($row in $selected.Values) {
            $details = $roles[[int]$row.IDProcess]
            [pscustomobject]@{
                image = ($row.Name -replace '#[0-9]+$', '')
                role = $(if ($details) { $details.role } else { 'unknown' })
                createdMs = $details.since
                privateWorkingSet = [long]$row.WorkingSetPrivate
                workingSet = [long]$row.WorkingSet
                privateBytes = [long]$row.PrivateBytes
            }
        }
    )
    return [pscustomobject]@{
        unixMs = $measured
        processes = $result
    }
}

# Prime the local counter provider before the first measurement.
$null = Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process -Property IDProcess -Filter "IDProcess=$RootProcessId"
$samples = @()
for ($index=0; $index -lt 3; $index++) {
    $remaining = $NotBefore - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($remaining -gt 0) { Start-Sleep -Milliseconds ([int]$remaining) }
    $samples += Get-AppSample
    $NotBefore = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $IntervalMs
}
ConvertTo-Json -Depth 5 -InputObject $samples -Compress
