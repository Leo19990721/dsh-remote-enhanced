#requires -Version 7.0
# Run only the offline workspace integration tests, using the current Desktop's ASAR-aware Node.
$ErrorActionPreference = 'Stop'
if (!$env:DSH_NODE_EXECUTABLE -or !$env:DSH_INSTALL_DIR) { throw 'Run inside DSH Desktop with its installation environment.' }
$start = [System.Diagnostics.ProcessStartInfo]::new($env:DSH_NODE_EXECUTABLE)
$start.WorkingDirectory = Split-Path -Parent $PSScriptRoot
$start.ArgumentList.Add('tests/installed-workspaces.mjs')
$start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$process = [System.Diagnostics.Process]::Start($start)
$stderr = $process.StandardError.ReadToEndAsync()
$stdout = $process.StandardOutput.ReadToEnd()
$process.WaitForExit()
[Console]::Out.Write($stdout)
[Console]::Error.Write($stderr.Result)
exit $process.ExitCode
