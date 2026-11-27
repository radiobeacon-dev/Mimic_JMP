<#
.SYNOPSIS
  Verify the MSVC toolchain after VS Build Tools installation.

  Injects the x64 Native Tools environment (INCLUDE / LIB / LIBPATH / PATH),
  links a minimal Rust program with link.exe, then runs `cargo check` on the
  Tauri crate. A JSON result is written for the automation watcher.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File tools\verify-msvc.ps1
#>
[CmdletBinding()]
param(
  [string] $Root = 'D:\AI_DEV\mimic-JMP'
)

$ErrorActionPreference = 'Stop'
$tmp = Join-Path $Root '.workbuddy\tmp'
if (-not (Test-Path $tmp)) { New-Item -ItemType Directory -Path $tmp -Force | Out-Null }

function Step([string] $Message) { Write-Host ('[verify-msvc] ' + $Message) }

$result = [ordered]@{
  timestamp      = (Get-Date -Format 'o')
  envInjected    = $false
  tools          = [ordered]@{}
  rustcProbe     = $false
  cargoCheckExit = $null
  success        = $false
}

try {
  # --- 1. inject vcvars64 environment into this process --------------------
  . (Join-Path $Root 'tools\msvc-env.ps1') -NoExec
  $result.envInjected = $true
  Step 'vcvars64 environment injected'
  foreach ($t in @('cl.exe', 'link.exe', 'lib.exe', 'rc.exe', 'rustc.exe')) {
    $c = Get-Command $t -ErrorAction SilentlyContinue
    $result.tools[$t] = if ($c) { [string] $c.Source } else { $null }
    Step ('  ' + $t.PadRight(10) + ' = ' + $result.tools[$t])
  }

  # --- 2. minimal rustc link probe (uses MSVC link.exe by default) --------
  $rustc = Join-Path $env:USERPROFILE '.cargo\bin\rustc.exe'
  $src   = Join-Path $tmp 'probe.rs'
  if (-not (Test-Path $src)) {
    Set-Content -Path $src -Value 'fn main() { println!("probe-ok"); }' -Encoding ASCII
  }
  $exe = Join-Path $tmp 'probe-msvc.exe'
  Remove-Item $exe -Force -ErrorAction SilentlyContinue
  & $rustc $src -o $exe
  if ($LASTEXITCODE -ne 0) { throw ('rustc probe compile failed, exit ' + $LASTEXITCODE) }
  $probeOut = @(& $exe)
  $result.rustcProbe = (($probeOut -join '') -eq 'probe-ok')
  Step ('rustc link probe = ' + $result.rustcProbe)
  if (-not $result.rustcProbe) { throw 'rustc probe did not produce expected output' }

  # --- 3. cargo check on the Tauri crate ----------------------------------
  $cargo = Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe'
  $crate = Join-Path $Root 'src-tauri'
  $cargoArgs = @()
  $mirror = Join-Path $Root 'tools\cargo-rsproxy.toml'
  if (Test-Path $mirror) {
    $cargoArgs += @('--config', $mirror)
    Step ('using cargo mirror config: ' + $mirror)
  }
  $cargoArgs += 'check'

  # cargo writes progress ("Updating crates.io index", "Downloading ...") to
  # stderr. With $ErrorActionPreference='Stop' that becomes a terminating error.
  # Relax it for this native call, then restore.
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  Push-Location $crate
  try {
    $env:CARGO_NET_RETRY        = '3'
    $env:CARGO_HTTP_TIMEOUT     = '60'
    $env:CARGO_HTTP_MULTIPLEXING = 'false'
    & $cargo @cargoArgs
    $result.cargoCheckExit = $LASTEXITCODE
  } finally {
    Pop-Location
    $ErrorActionPreference = $prevEap
  }
  Step ('cargo check exit = ' + $result.cargoCheckExit)

  $result.success = ($result.rustcProbe -and ($result.cargoCheckExit -eq 0))
} catch {
  Step ('ERROR: ' + $_.Exception.Message)
  $result.error = $_.Exception.Message
}

$json = $result | ConvertTo-Json -Depth 5
$outFile = Join-Path $tmp 'msvc-verify-result.json'
$json | Set-Content -Path $outFile -Encoding UTF8
Write-Host $json
if (-not $result.success) { exit 1 }
