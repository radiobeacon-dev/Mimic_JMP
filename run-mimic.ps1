# mimic-jmp 桌面启动（Defender 排除路径版）
# 用法：在 PowerShell 里 .\run-mimic.ps1
# 前提：D:\AI_DEV\mimic-JMP\ 和 D:\AI_DEV\mimic-JMP\webview-data\ 已加入 Defender 排除
#      Vite dev server 已在 1420 端口运行

# 注入 MSVC 环境
. "D:\AI_DEV\mimic-JMP\tools\msvc-env.ps1" -NoExec | Out-Null

# WebView2 数据目录 → Defender 白名单路径（避开 %LOCALAPPDATA% os error 5）
$env:MIMIC_JMP_WEBVIEW_DATA_DIR  = "D:\AI_DEV\mimic-JMP\webview-data"
$env:WEBVIEW2_USER_DATA_FOLDER   = "D:\AI_DEV\mimic-JMP\webview-data"
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--disable-gpu --no-sandbox --remote-allow-origins=*"

# 编译（增量，只编译改动的 Rust 代码）
Write-Host "=== cargo build（增量）===" -ForegroundColor Cyan
Set-Location "D:\AI_DEV\mimic-JMP\src-tauri"
$env:CARGO_NET_OFFLINE = "true"
cmd /c "cargo build 2>&1"
if ($LASTEXITCODE -ne 0) {
    Write-Host "❌ cargo build 失败" -ForegroundColor Red
    exit 1
}

# 启动
Write-Host "=== 启动 mimic-jmp.exe ===" -ForegroundColor Cyan
Set-Location "D:\AI_DEV\mimic-JMP\src-tauri\target\debug"
& ".\mimic-jmp.exe"
