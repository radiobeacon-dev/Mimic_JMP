<#
.SYNOPSIS
  One-shot production build for the Tauri desktop app (Task 1: packaging).

.DESCRIPTION
  Wraps the three environment pitfalls documented in MEMORY.md so a fresh
  session can build without manual setup:
    1. Execution policy — automation hosts block dot-sourcing the unsigned
       msvc-env.ps1. This script raises the scope to Process-Bypass itself.
    2. cargo not on PATH — adds %USERPROFILE%\.cargo\bin.
    3. MSVC env — dot-sources tools\msvc-env.ps1 (pure directory enumeration,
       no vcvars64.bat / reg.exe).

  Also refuses to start when commit-memory headroom is obviously insufficient:
  the 2026-12-11 build died in rustc metadata encoding with
  "memory allocation of 190859204 bytes failed" because the chat runtime
  (strata) held ~96 GB of commit space with only ~1.6 GB free. rustc needs a
  few GB of headroom; fail fast with a clear message instead.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File tools\build-desktop.ps1
  # or a dry pre-flight only:
  powershell -NoProfile -ExecutionPolicy Bypass -File tools\build-desktop.ps1 -CheckOnly

.NOTES
  Bundling offline notes (learned 2026-12-12):
    - tauri.conf.json targets is pinned to ["nsis"] — MSI/WiX needs
      wix314-binaries.zip from github.com, which is unreachable on this host
      (npm registry IS reachable; github.com is not).
    - The bundler expects the NSIS toolchain at %LOCALAPPDATA%\tauri\NSIS with
      NSIS.exe SHA1 6D45D4E8CCF18FE1FDAC9164058F356102A2ECF2 and
      Plugins\x86-unicode\additional\nsis_tauri_utils.dll v0.5.3
      SHA1 75197FEE3C6A814FE035788D1C34EAD39349B860. Cache is pre-seeded, so a
      successful run downloads nothing. If a tauri CLI upgrade changes those
      constants (grep the cli .node binary with `grep -aob`), re-seed via a
      GitHub mirror such as https://gh-proxy.com/<full-github-url> and verify
      SHA1 before placing files.
    - WebView2 bootstrapper downloads from go.microsoft.com (reachable).
#>
[CmdletBinding()]
param(
  [switch] $CheckOnly,
  [int] $MinFreeCommitGB = 6,
  # 并行编译 job 数。默认 4：本机 28 核，cargo 默认并行 28 个 rustc，
  # 每个峰值数百 MB~1GB+，release LTO 时瞬间挤爆提交内存（见 2026-12-11 rustc OOM）。
  # 物理内存够但提交空间被会话占用时，限并行是解药。
  [int] $Jobs = 4,
  # 是否跳过前端 npm build（仅重编 Rust 侧，调试用）
  [switch] $SkipFrontend
)

$ErrorActionPreference = 'Stop'
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force

# --- pre-flight: commit memory --------------------------------------------
$os = Get-CimInstance Win32_OperatingSystem
$freeCommitGB = $os.FreeVirtualMemory / 1MB
Write-Host ("[build-desktop] free commit: {0:N1} GB (need >= {1} GB)" -f $freeCommitGB, $MinFreeCommitGB)
if ($freeCommitGB -lt $MinFreeCommitGB) {
  throw ("Not enough commit memory ({0:N1} GB free). Close memory-heavy processes or restart the " +
         "WorkBuddy session to release the chat runtime's commit space, then rerun. " +
         "See .workbuddy/memory/2026-12-11.md (rustc OOM).") -f $freeCommitGB
}
if ($CheckOnly) {
  Write-Host '[build-desktop] CheckOnly passed; memory headroom OK.'
  exit 0
}

# --- PATH + MSVC -------------------------------------------------------------
$env:PATH = (Join-Path $env:USERPROFILE '.cargo\bin') + ';' + $env:PATH
. (Join-Path $PSScriptRoot 'msvc-env.ps1') -NoExec

# --- cap parallel rustc jobs ------------------------------------------------
$env:CARGO_BUILD_JOBS = $Jobs.ToString()
Write-Host "[build-desktop] CARGO_BUILD_JOBS = $Jobs (28 logical cores; default would parallel-spike)"

# --- build -------------------------------------------------------------------
# NOTE: native commands (npm/tauri/cargo) write informational lines to stderr
# ("Info Looking up installed tauri packages..."). With $ErrorActionPreference
# = 'Stop' PowerShell 5.1 turns any stderr line into a terminating error when
# the caller pipes with 2>&1 — the 2026-12-12 run died this way even though the
# exe had linked fine. Downgrade to Continue for the native call and judge
# success solely by $LASTEXITCODE.
$ErrorActionPreference = 'Continue'
Push-Location (Join-Path $PSScriptRoot '..')
try {
  npm run tauri build
  if ($LASTEXITCODE -ne 0) { throw "tauri build failed with exit code $LASTEXITCODE" }
  $ErrorActionPreference = 'Stop'
  Write-Host ''
  Write-Host '[build-desktop] SUCCESS. Bundles under src-tauri\target\release\bundle\:'
  Get-ChildItem -Recurse src-tauri\target\release\bundle -Include *.exe, *.msi -ErrorAction SilentlyContinue |
    ForEach-Object { Write-Host ('  ' + $_.FullName + '  (' + [math]::Round($_.Length / 1MB, 1) + ' MB)') }
} finally {
  Pop-Location
}
