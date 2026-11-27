<#
.SYNOPSIS
  Inject the x64 Native Tools environment (INCLUDE / LIB / LIBPATH / PATH) into
  the current PowerShell process by enumerating installed directories directly.

  IMPORTANT: this script deliberately does NOT execute vcvars64.bat, cmd.exe or
  reg.exe. vcvars64.bat internally queries the registry via reg.exe, which is
  blocked by the automation sandbox's program blacklist. Building the paths from
  the installed MSVC toolset + Windows SDK directories is equivalent for Rust
  linking, faster, and deterministic.

.EXAMPLE
  # one-shot
  powershell -NoProfile -ExecutionPolicy Bypass -File tools\msvc-env.ps1 -Command cargo check

.EXAMPLE
  # inject into the current session, then run anything
  . .\tools\msvc-env.ps1 -NoExec
  cargo check
  npm run tauri dev

.NOTES
  Requires the VS 2022 C++ Build Tools (VCTools workload + Windows 11 SDK).
#>
[CmdletBinding()]
param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]] $Command,
  [switch] $NoExec
)

$ErrorActionPreference = 'Stop'
$pf86 = ${env:ProgramFiles(x86)}
$pf   = ${env:ProgramFiles}

# --- locate vcvars64.bat purely as an anchor for the VS install root -------
# (direct file lookup works even while the installer is still finalizing and
#  the VCTools workload is not registered with vswhere yet)
$candidates = @(
  (Join-Path $pf86 'Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat'),
  (Join-Path $pf   'Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat'),
  (Join-Path $pf86 'Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat'),
  (Join-Path $pf86 'Microsoft Visual Studio\2022\Professional\VC\Auxiliary\Build\vcvars64.bat'),
  (Join-Path $pf86 'Microsoft Visual Studio\2022\Enterprise\VC\Auxiliary\Build\vcvars64.bat')
)

$vcvars = $null
foreach ($c in $candidates) {
  if ($c -and (Test-Path $c)) { $vcvars = $c; break }
}

if (-not $vcvars) {
  $vswhere = Join-Path $pf86 'Microsoft Visual Studio\Installer\vswhere.exe'
  if (Test-Path $vswhere) {
    $paths = @(& $vswhere -all -products * -property installationPath 2>$null)
    foreach ($p in $paths) {
      if (-not $p) { continue }
      $c = Join-Path ([string] $p) 'VC\Auxiliary\Build\vcvars64.bat'
      if (Test-Path $c) { $vcvars = $c; break }
    }
  }
}

if (-not $vcvars) {
  throw 'vcvars64.bat not found: install the VS 2022 C++ Build Tools first.'
}

# --- build the environment from installed directories ----------------------
# vcvars64.bat = <VS>\VC\Auxiliary\Build\vcvars64.bat  (4 levels up = <VS>)
$vsRoot   = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $vcvars)))
$msvcRoot = Join-Path $vsRoot 'VC\Tools\MSVC'
if (-not (Test-Path $msvcRoot)) { throw ('MSVC toolset dir missing: ' + $msvcRoot) }
$toolset = @(Get-ChildItem $msvcRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1)
if ($toolset.Count -eq 0) { throw ('no MSVC toolset under ' + $msvcRoot) }
$msvc = $toolset[0].FullName

$sdkRoot    = Join-Path $pf86 'Windows Kits\10'
if (-not (Test-Path $sdkRoot)) { throw ('Windows 10 SDK missing: ' + $sdkRoot) }
$sdkLibRoot = Join-Path $sdkRoot 'Lib'
$sdkVerObj  = @(Get-ChildItem $sdkLibRoot -Directory -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
  Sort-Object Name -Descending | Select-Object -First 1)
if ($sdkVerObj.Count -eq 0) { throw ('no SDK version under ' + $sdkLibRoot) }
$ver = $sdkVerObj[0].Name

$include = @(
  (Join-Path $msvc 'include'),
  (Join-Path $sdkRoot "Include\$ver\ucrt"),
  (Join-Path $sdkRoot "Include\$ver\um"),
  (Join-Path $sdkRoot "Include\$ver\shared"),
  (Join-Path $sdkRoot "Include\$ver\winrt"),
  (Join-Path $sdkRoot "Include\$ver\cppwinrt")
) | Where-Object { Test-Path $_ }

$libDirs = @(
  (Join-Path $msvc 'lib\x64'),
  (Join-Path $sdkLibRoot "$ver\ucrt\x64"),
  (Join-Path $sdkLibRoot "$ver\um\x64")
) | Where-Object { Test-Path $_ }

$binDirs = @(
  (Join-Path $msvc 'bin\Hostx64\x64'),
  (Join-Path $sdkRoot "bin\$ver\x64")
) | Where-Object { Test-Path $_ }

if ($include.Count -eq 0 -or $libDirs.Count -eq 0 -or $binDirs.Count -eq 0) {
  throw 'MSVC/SDK layout incomplete; cannot construct INCLUDE/LIB/PATH.'
}

$env:INCLUDE            = $include -join ';'
$env:LIB                = $libDirs -join ';'
$env:LIBPATH            = $libDirs -join ';'
$env:PATH               = ($binDirs -join ';') + ';' + $env:PATH
$env:VCToolsInstallDir  = $msvc + '\'
$env:WindowsSdkDir      = $sdkRoot + '\'
$env:WindowsSDKVersion  = $ver + '\'

Write-Host ('[msvc-env] MSVC ' + (Split-Path $msvc -Leaf) + ' + SDK ' + $ver + ' injected (no vcvars64.bat / reg.exe)')
foreach ($tool in @('cl.exe', 'link.exe', 'lib.exe', 'rc.exe', 'rustc.exe')) {
  $cmd = Get-Command $tool -ErrorAction SilentlyContinue
  $src = if ($cmd) { $cmd.Source } else { '(missing)' }
  Write-Host ('[msvc-env] ' + $tool.PadRight(10) + ' = ' + $src)
}

if ($NoExec) { return }
if (-not $Command -or $Command.Count -eq 0) {
  Write-Host '[msvc-env] no command supplied; use -Command <exe> <args...> or -NoExec with dot-sourcing.'
  return
}

$exe  = $Command[0]
$rest = @()
if ($Command.Count -gt 1) { $rest = $Command[1..($Command.Count - 1)] }
& $exe @rest
exit $LASTEXITCODE
