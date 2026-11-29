# SPDX-License-Identifier: AGPL-3.0-or-later
#
# 质量工程面板 桌面实测 —— 一键启动 + 全自动验证 + 截图
# 在你自己的桌面 PowerShell 里跑（需要交互式会话启动 GUI）。
#
# 用法：双击 tools\verify_quality.cmd，或在桌面 PowerShell 里：
#   powershell -NoProfile -ExecutionPolicy Bypass -File "D:\AI_DEV\mimic-JMP\tools\verify_quality.ps1"
#
# 它会：
#   1. 用 -CDP 模式后台启动 dev.ps1（Vite + Tauri 窗口，CDP 端口 9222）
#   2. 等 CDP 就绪（最多 90s）
#   3. 运行 e2e_quality_desktop.mjs：
#      · 导入 Type-1 CSV（30 行重复测量）+ Gage R&R CSV（45 行平衡）
#      · 验证 SPC 控制图 SVG 渲染
#      · 验证 Type-1 Cg/Cgk 表 + 三色判定 badge
#      · 验证 Gage R&R EV/AV/GRR/PV/TV 全表 + 方法切换
#      · 检查运行时 console error
#      · 每步截图到 spike/results/
#   4. 完成后窗口保留供观察；Ctrl+C 停止

$ErrorActionPreference = 'Stop'
$Root = 'D:\AI_DEV\mimic-JMP'
$CDPPort = 9222

# --- 1. 后台启动 dev.ps1 -CDP ---
Write-Host "[verify_quality] 启动 dev.ps1 -CDP（Vite + Tauri 窗口，CDP:$CDPPort）..."
$dev = Start-Process -FilePath 'powershell.exe' `
  -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',"$Root\tools\dev.ps1",'-CDP',"-CDPPort",$CDPPort `
  -WorkingDirectory $Root -PassThru -WindowStyle Normal
Write-Host "[verify_quality] dev PID = $($dev.Id)"

# --- 2. 等 CDP 就绪（最多 ~90s）---
Write-Host "[verify_quality] 等 CDP 就绪（最多 90s）..."
$cdpReady = $false
for ($i = 0; $i -lt 90; $i++) {
  try {
    $ver = Invoke-RestMethod "http://127.0.0.1:$CDPPort/json/version" -TimeoutSec 2
    if ($ver.webSocketDebuggerUrl) { $cdpReady = $true; break }
  } catch { }
  Start-Sleep -Seconds 1
  if ($i % 10 -eq 9) { Write-Host "  ...等 $i s" }
}
if (-not $cdpReady) {
  Write-Host "[verify_quality] CDP 未就绪（90s）。dev 窗口还在跑，检查它的输出。停止 dev。"
  Stop-Process -Id $dev.Id -Force -ErrorAction SilentlyContinue
  exit 1
}
Write-Host "[verify_quality] CDP 就绪。"

# --- 3. 运行 e2e 质量面板测试 ---
Write-Host "[verify_quality] 运行 e2e_quality_desktop.mjs ..."
& node "$Root\spike\scripts\e2e_quality_desktop.mjs"
$e2eExit = $LASTEXITCODE
Write-Host "[verify_quality] e2e 退出码 = $e2eExit"

# --- 4. 停止 dev ---
Write-Host ""
Write-Host "[verify_quality] 完成后按 Ctrl+C 停止 dev（PID $($dev.Id)），或继续保留窗口观察。"
if ($e2eExit -eq 0) {
  Write-Host "[verify_quality] ✓ 全部通过"
} else {
  Write-Host "[verify_quality] ✗ 有失败，请检查上方输出与截图（spike/results/）"
}
