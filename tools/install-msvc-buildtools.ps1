<#
.SYNOPSIS
  Silently install the VS 2022 Build Tools C++ workload, which unblocks the Rust
  x86_64-pc-windows-msvc linker (link.exe / cl.exe / rc.exe) required by Tauri 2.

.DESCRIPTION
  Works from a normal (unelevated) shell too: it relaunches itself with a UAC
  prompt. From an administrator shell the prompt is skipped entirely. An explicit
  wrapper is also available:
      powershell -NoProfile -ExecutionPolicy Bypass -File tools\install-msvc-elevate.ps1

  Components installed:
    - Microsoft.VisualStudio.Workload.VCTools  (MSVC v143 cl.exe / link.exe / lib.exe)
    - --includeRecommended                    (Windows 11 SDK: rc.exe, mt.exe, *.lib)

  Result JSON is written to .workbuddy\tmp\msvc-install-result.json.
  VS installer logs land in %TEMP%\dd_*.log / vslogs.zip.
#>
[CmdletBinding()]
param(
  [string] $InstallerPath,
  [string] $ResultPath
)

# NOTE: $PSScriptRoot is EMPTY inside param() default-value expressions when
# the script is launched via `powershell.exe -File` (PS 5.1). Resolve paths
# here in the script body, where $PSScriptRoot is always populated.
$scriptDir = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($scriptDir)) {
  $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
$root = Split-Path -Parent $scriptDir
if ([string]::IsNullOrWhiteSpace($root) -or -not (Test-Path $root)) {
  $root = 'D:\AI_DEV\mimic-JMP'
}
if ([string]::IsNullOrWhiteSpace($InstallerPath)) {
  $InstallerPath = Join-Path $root '.workbuddy\tmp\vs_BuildTools.exe'
}
if ([string]::IsNullOrWhiteSpace($ResultPath)) {
  $ResultPath = Join-Path $root '.workbuddy\tmp\msvc-install-result.json'
}

$ErrorActionPreference = 'Stop'

function Write-Step([string] $Message) {
  Write-Host ('[msvc-install] ' + $Message)
}

# --- 0. elevation guard: auto-relaunch with UAC if this shell is unelevated --
$identity  = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Step 'this shell is not elevated; relaunching with a UAC prompt (click Yes)...'
  if (Test-Path $ResultPath) { Remove-Item $ResultPath -Force }
  $relArgs = @(
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', $PSCommandPath,
    '-InstallerPath', $InstallerPath,
    '-ResultPath', $ResultPath
  )
  $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -ArgumentList $relArgs
  Write-Step ('elevated run exit = ' + $p.ExitCode)
  if (Test-Path $ResultPath) {
    Write-Step 'result file from elevated run:'
    Get-Content $ResultPath -Raw | Write-Host
    exit 0
  }
  throw ('UAC was cancelled, or the elevated run failed before writing ' + $ResultPath)
}

if (-not (Test-Path $InstallerPath)) {
  throw ('installer not found: ' + $InstallerPath)
}
Write-Step ('installer = ' + $InstallerPath)
Write-Step ('sha256   = ' + (Get-FileHash $InstallerPath -Algorithm SHA256).Hash)

# --- 1. silent install ------------------------------------------------------
# --wait makes the bootstrapper block until the real installer finishes.
# --norestart avoids rebooting the dev machine mid-session (exit 3010 = reboot pending).
$vsArgs = @(
  '--quiet',
  '--wait',
  '--norestart',
  '--nocache',
  '--add', 'Microsoft.VisualStudio.Workload.VCTools',
  '--includeRecommended'
)
Write-Step ('args = ' + ($vsArgs -join ' '))
$sw = [Diagnostics.Stopwatch]::StartNew()
$proc = Start-Process -FilePath $InstallerPath -ArgumentList $vsArgs -Wait -PassThru -NoNewWindow
$sw.Stop()
$code = $proc.ExitCode
Write-Step ('exit code = ' + $code + '  elapsed = ' + [math]::Round($sw.Elapsed.TotalSeconds, 1) + 's')

# --- 2. locate the installed toolchain --------------------------------------
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$installPath = $null
$vcvars64    = $null
if (Test-Path $vswhere) {
  $found = @(& $vswhere -latest -products * -requires Microsoft.VisualStudio.Workload.VCTools -property installationPath 2>$null)
  if ($found.Count -gt 0 -and $found[0]) { $installPath = [string] $found[0] }
  if ($installPath) {
    $candidate = Join-Path $installPath 'VC\Auxiliary\Build\vcvars64.bat'
    if (Test-Path $candidate) { $vcvars64 = $candidate }
  }
}

$result = [ordered]@{
  exitCode         = $code
  success          = ($code -eq 0 -or $code -eq 3010)
  needsReboot      = ($code -eq 3010)
  elapsedSeconds   = [math]::Round($sw.Elapsed.TotalSeconds, 1)
  installerSha256  = (Get-FileHash $InstallerPath -Algorithm SHA256).Hash
  vswhere          = $vswhere
  installationPath = $installPath
  vcvars64         = $vcvars64
  timestamp        = (Get-Date -Format 'o')
}

$json = $result | ConvertTo-Json -Depth 3
$json | Set-Content -Path $ResultPath -Encoding UTF8
Write-Step ('result -> ' + $ResultPath)
Write-Host $json

if (-not $result.success) { exit $code }
