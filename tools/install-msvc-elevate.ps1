<#
.SYNOPSIS
  UAC wrapper for install-msvc-buildtools.ps1. Run this from a NORMAL (unelevated)
  shell; Windows will show one consent prompt, then the install runs silently.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-msvc-elevate.ps1

.NOTES
  A single UAC "Yes" click is the only manual step. Download size is ~1.5-3 GB
  depending on the recommended SDK components selected by Visual Studio.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot 'install-msvc-buildtools.ps1'
$result = Join-Path (Split-Path -Parent $PSScriptRoot) '.workbuddy\tmp\msvc-install-result.json'

if (-not (Test-Path $script)) { throw ('installer script missing: ' + $script) }
if (Test-Path $result) { Remove-Item $result -Force }

Write-Host '[msvc-elevate] requesting elevation via UAC...'
$p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -ArgumentList @(
  '-NoProfile',
  '-ExecutionPolicy', 'Bypass',
  '-File', ('"' + $script + '"')
)
Write-Host ('[msvc-elevate] launcher exit = ' + $p.ExitCode)

if (Test-Path $result) {
  Write-Host '[msvc-elevate] result file:'
  Get-Content $result -Raw
} else {
  Write-Host '[msvc-elevate] NO result file: UAC was cancelled, or the installer failed before writing it.'
  Write-Host ('[msvc-elevate] check %TEMP%\dd_*.log and ' + $result)
}

exit $p.ExitCode
