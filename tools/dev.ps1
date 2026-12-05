<#
.SYNOPSIS
  Start the mimic-JMP Tauri 2 desktop GUI (dev mode) in an interactive desktop
  session, from a plain PowerShell window.

  Handles the three things a bare `npm run tauri dev` needs on this machine:
    1. cargo / rustc on PATH  (~/.cargo/bin is not always in a fresh shell)
    2. MSVC x64 environment   (INCLUDE / LIB / LIBPATH / PATH), injected by pure
       directory enumeration -- no vcvars64.bat, cmd.exe or reg.exe involved
    3. crate resolution       (pre-warm `cargo build` with the rsproxy mirror,
       then run offline so the crates.io sparse index never stalls)

.USAGE
  # In YOUR OWN desktop PowerShell window (Win+R -> powershell):
  powershell -NoProfile -ExecutionPolicy Bypass -File "D:\AI_DEV\mimic-JMP\tools\dev.ps1"

  # Verify the native build only (no GUI, no dev server):
  powershell -NoProfile -ExecutionPolicy Bypass -File "D:\AI_DEV\mimic-JMP\tools\dev.ps1" -BuildOnly

  # Allow cargo to reach the network (default is offline, all 432 crates cached):
  powershell -NoProfile -ExecutionPolicy Bypass -File "D:\AI_DEV\mimic-JMP\tools\dev.ps1" -Online

  # Expose a DevTools/CDP endpoint on the real WebView2 window (S1 实测用)：
  #   Playwright can connect to ws://127.0.0.1:9222 and drive the window.
  powershell -NoProfile -ExecutionPolicy Bypass -File "D:\AI_DEV\mimic-JMP\tools\dev.ps1" -CDP

.NOTES
  The earlier "os error 5" startup failure was NOT a desktop-session boundary:
  Tauri's setup calls create_dir_all(%LOCALAPPDATA%\com.mimicjmp.app), which is
  denied for a freshly built unsigned exe by this host's security policy. The
  script sets MIMIC_JMP_WEBVIEW_DATA_DIR to a project-local writable folder
  and copies WebView2Loader.dll beside the exe. Keep this window open; Ctrl+C
  stops the app.
#>
[CmdletBinding()]
param(
  [switch] $BuildOnly,
  [switch] $Online,
  # Expose a DevTools/CDP endpoint on the real WebView2 window (S1 manual test use).
  # Default port 9222. Only enable when needed -- do not ship in a production install.
  [switch] $CDP,
  [int] $CDPPort = 9222,
  # DIAGNOSTIC: pass --disable-gpu to WebView2. Use ONLY to test whether the blank
  # window is caused by GPU/ANGLE init stalling. Do not ship.
  [switch] $NoGpu
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Tauri = Join-Path $Root 'src-tauri'

function Step([string] $Message) { Write-Host ('[dev] ' + $Message) }

# --- 1. make node / npm / cargo / rustc resolvable --------------------------
$cargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
if (Test-Path $cargoBin) {
  $env:PATH = $cargoBin + ';' + $env:PATH
  Step ('cargo bin  = ' + $cargoBin)
} else {
  throw ('cargo bin not found: ' + $cargoBin)
}

# Vite 8 requires Node >= 20.19 / 22.12; project verified on 22.x.
# If PATH resolves to an older node, prefer the newest Node under
# %USERPROFILE%\.workbuddy\binaries\node\versions (fallback), else hard fail.
function Get-NodeMajor([string]$nodeExe) {
  try { [int](( & $nodeExe -v ) -replace '^v(\d+).*', '$1') } catch { 0 }
}
$needMajor = 22
$npmCmd = Get-Command npm -ErrorAction SilentlyContinue
$nodeOk = $false
if ($npmCmd) {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if ($nodeCmd -and (Get-NodeMajor $nodeCmd.Source) -ge $needMajor) { $nodeOk = $true }
}
if (-not $nodeOk) {
  $versions = Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions'
  if (Test-Path $versions) {
    $nodeDir = @(Get-ChildItem $versions -Directory | Sort-Object Name -Descending | Select-Object -First 1)
    if ($nodeDir.Count -gt 0) {
      $env:PATH = $nodeDir[0].FullName + ';' + $env:PATH
      Step ('node bin  = ' + $nodeDir[0].FullName + ' (auto-detected, overrides older PATH node)')
    }
  }
}
$npmCmd = Get-Command npm -ErrorAction SilentlyContinue
if (-not $npmCmd) { throw 'npm not found on PATH; install Node.js >= 22.12 or add its folder to PATH.' }
$nodeVer = ( & node -v )
if ((Get-NodeMajor (Get-Command node).Source) -lt $needMajor) {
  throw ("node $nodeVer is too old (Vite 8 needs >= 22.12 for this project). " +
         'Install Node 22 LTS or ensure it precedes older Node folders in PATH.')
}
Step ('node     = ' + $nodeVer + ' (' + (Get-Command node).Source + ')')

# --- 2. MSVC environment (pure directory enumeration, no reg.exe) -----------
. (Join-Path $Root 'tools\msvc-env.ps1') -NoExec

# --- 3. project-local cargo mirror (idempotent, gitignored) -----------------
# `npm run tauri dev` spawns its OWN `cargo run`; that child does NOT inherit
# a parent `cargo --config` flag. A project-level .cargo/config.toml is the
# only way to give the child the rsproxy mirror. Kept out of git so CI and
# other developers still use the default crates.io registry.
$cargoDir = Join-Path $Tauri '.cargo'
$cargoCfg = Join-Path $cargoDir 'config.toml'
if (-not (Test-Path $cargoCfg)) {
  if (-not (Test-Path $cargoDir)) { New-Item -ItemType Directory -Path $cargoDir -Force | Out-Null }
  $mirror = Join-Path $Root 'tools\cargo-rsproxy.toml'
  if (Test-Path $mirror) {
    Copy-Item $mirror $cargoCfg -Force
    Step ('generated local cargo mirror: ' + $cargoCfg)
  }
}

# --- 3b. pre-warm native build (cargo check does not produce an exe) ------
$cargo = Join-Path $cargoBin 'cargo.exe'
$cargoArgs = @('build')

$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'   # cargo writes progress to stderr
Push-Location $Tauri
try {
  Step 'cargo build (pre-warm native executable) ...'
  & $cargo @cargoArgs
  $buildExit = $LASTEXITCODE
} finally {
  Pop-Location
  $ErrorActionPreference = $prevEap
}
Step ('cargo build exit = ' + $buildExit)
if ($buildExit -ne 0) { throw ('cargo build failed, exit ' + $buildExit) }

$exe = Join-Path $Tauri 'target\debug\mimic-jmp.exe'
if (-not (Test-Path $exe)) { throw ('native exe missing after build: ' + $exe) }
Step ('native exe  = ' + $exe)

if ($BuildOnly) {
  Step 'BuildOnly: skipping dev server and GUI.'
  exit 0
}

# --- 4a. WebView2 user-data directory ----------------------------------------
# Tauri defaults to %LOCALAPPDATA%\com.mimicjmp.app. On hardened Windows hosts a
# freshly built, unsigned exe is denied when creating ANY directory there (os error
# 5), and the WebView2 renderer process itself is blocked when spawned. The fix
# that WORKED (verified 2026-12-05): keep ALL WebView2 activity inside
# D:\AI_DEV\mimic-JMP\webview-data -- which MUST be added to Defender exclusions
# (tools/add-defender-exclusion.ps1). Do NOT use .workbuddy\tmp\ (not excluded) or
# %LOCALAPPDATA% (blocked). Production installs can leave this unset once signed.
$wvData = Join-Path $Root 'webview-data'
New-Item -ItemType Directory -Path $wvData -Force | Out-Null
$env:MIMIC_JMP_WEBVIEW_DATA_DIR = $wvData
# WEBVIEW2_USER_DATA_FOLDER is read by WebView2 BEFORE
# CreateCoreWebView2EnvironmentWithOptions, so it works without a message loop
# (needed because tauri.conf.json now uses create:true and setup() must not call
# builder.build() -- that caused a COM deadlock where the renderer never spawned).
$env:WEBVIEW2_USER_DATA_FOLDER = $wvData
Step ('WEBVIEW2 data dir = ' + $wvData + ' (inside Defender-excluded project root)')

# --- 4b. WebView2Loader.dll next to the exe ----------------------------------
# webview2-com-sys copies the loader into target/debug/build/.../out/x64, but
# `tauri dev`'s `cargo run` needs it beside the exe for the delay-loaded
# CreateCoreWebView2EnvironmentWithOptions call.
$loaderRoot = Join-Path $Tauri 'target\debug\build\webview2-com-sys'
$loaderDst  = Join-Path $Tauri 'target\debug\WebView2Loader.dll'
if (-not (Test-Path $loaderDst) -and (Test-Path $loaderRoot)) {
  $loaderSrc = Get-ChildItem $loaderRoot -Recurse -Filter 'WebView2Loader.dll' -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match '\\out\\x64\\WebView2Loader\.dll$' } |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($loaderSrc) {
    Copy-Item $loaderSrc.FullName $loaderDst -Force
    Step ('copied WebView2Loader.dll -> ' + $loaderDst)
  }
}

# --- 4. offline + start Tauri dev -------------------------------------------
if (-not $Online) {
  $env:CARGO_NET_OFFLINE = 'true'
  Step 'CARGO_NET_OFFLINE=true (all dependencies already cached)'
}
$env:CARGO_NET_RETRY = '3'
$env:CARGO_HTTP_TIMEOUT = '60'

if ($CDP) {
  # WebView2 官方尊重 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 传递 Chromium 启动参数。
  # 加 --remote-debugging-port=<port> 后，DevTools/CDP 端点开在 ws://127.0.0.1:<port>，
  # Playwright 可连真实 WebView2 窗口驱动它（S1 变体实测用，按需开启，勿在生产安装用）。
  #
  # Chromium 111+ 额外要求：CDP WebSocket 握手若带 Origin 头（Playwright / websockets 库默认带），
  # 必须命中 --remote-allow-origins 白名单，否则 WS 一律被静默拒绝（HTTP 端口通≠WS 握手通）。
  # 因此 Playwright 连 browser 端点必须配 --remote-allow-origins=*（仅本地调试用，勿在生产开）。
  # 同时 host-rules 保证 Host 头校验通过（v66+ 要求 host 为 IP 或 localhost）。
  # --disable-gpu / --no-sandbox 是实测让 renderer 进程能 spawn 的关键组合
  # （Defender/EDR 在硬化的主机上会拦 GPU 进程 + 沙箱化 renderer 创建）。
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--disable-gpu --no-sandbox --remote-debugging-port=$CDPPort --remote-allow-origins=* --host-rules=`"MAP * 127.0.0.1`""
  Step "CDP on: WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"
  Step "  -> Playwright CDP: http://127.0.0.1:$CDPPort/json/version"
} else {
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = ""
  Remove-Item Env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS -ErrorAction SilentlyContinue
}

if ($NoGpu) {
  # DIAGNOSTIC ONLY: --disable-gpu forces software rendering. If the blank window
  # becomes non-blank, the root cause is GPU/ANGLE init stalling on this host.
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS =
    ($env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS + " --disable-gpu")
  Step "NoGpu: added --disable-gpu to WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"
}

Step 'starting Vite (localhost:1420) + Tauri desktop window ...'
Step 'press Ctrl+C in this window to stop.'
Push-Location $Root
try {
  & npm run tauri dev
  $devExit = $LASTEXITCODE
} finally {
  Pop-Location
}
Step ('tauri dev exited, code = ' + $devExit)
exit $devExit
