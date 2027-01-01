# PowerShell 7 on Windows. One fresh, console-free process per test file.
# The normal node --test runner spawns its own workers without windowsHide.
param([string[]]$Files, [string]$Pattern)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if (!$Files) {
  $Files = Get-ChildItem -LiteralPath (Join-Path $root 'test') -Filter '*.test.mjs' -File |
    Sort-Object Name | Select-Object -ExpandProperty FullName
}
if (!$Files) { throw 'No tests found' }
$failed = @()
foreach ($file in $Files) {
  $start = [System.Diagnostics.ProcessStartInfo]::new($node)
  $start.WorkingDirectory = $root
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.StandardOutputEncoding = $start.StandardErrorEncoding = [Text.Encoding]::UTF8
  $start.ArgumentList.Add('--test')
  $start.ArgumentList.Add('--test-isolation=none')
  if ($Pattern) { $start.ArgumentList.Add("--test-name-pattern=$Pattern") }
  $start.ArgumentList.Add($file)
  $worker = [System.Diagnostics.Process]::Start($start)
  try {
    $worker.StandardInput.Close()
    $out = $worker.StandardOutput.ReadToEndAsync()
    $err = $worker.StandardError.ReadToEndAsync()
    $worker.WaitForExit()
    $out.GetAwaiter().GetResult()
    $errors = $err.GetAwaiter().GetResult()
    if ($errors) { [Console]::Error.Write($errors) }
    if ($worker.ExitCode -ne 0) { $failed += $file }
  } finally {
    if (!$worker.HasExited) { $worker.Kill($true) }
    $worker.Dispose()
  }
}
if ($failed.Count) { throw "Failed tests: $($failed -join ', ')" }
