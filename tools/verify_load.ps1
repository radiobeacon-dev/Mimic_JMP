# SPDX-License-Identifier: AGPL-3.0-or-later
#
# S1 WebView2 变体实测 —— 确认参考 loader 能加载 libiworld + 取回探针结果。
# 在你自己的桌面 PowerShell 里跑（需要交互式会话启动 GUI）。
#
# 用法：在桌面 PowerShell（Win+R -> powershell）里：
#   powershell -NoProfile -ExecutionPolicy Bypass -File "D:\AI_DEV\mimic-JMP\tools\verify_load.ps1"
#
# 它会：
#   1. 用 -CDP 模式启动 dev.ps1（Vite + Tauri 窗口，CDP 端口 9222）
#   2. 等 CDP 就绪
#   3. 用 Playwright 连真实 WebView2 窗口，读回 libiworld 加载探针结果
#   4. Ctrl+C 在这个窗口停止

$ErrorActionPreference = 'Stop'
$Root = 'D:\AI_DEV\mimic-JMP'
$CDPPort = 9222

# --- 1. 后台启动 dev.ps1 -CDP ---
Write-Host "[verify_load] 启动 dev.ps1 -CDP（Vite + Tauri 窗口，CDP:$CDPPort）..."
$dev = Start-Process -FilePath 'powershell.exe' `
  -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',"$Root\tools\dev.ps1",'-CDP',"-CDPPort",$CDPPort `
  -WorkingDirectory $Root -PassThru -WindowStyle Normal
Write-Host "[verify_load] dev PID = $($dev.Id)"

# --- 2. 等 CDP 就绪（最多 ~90s：cargo build + Vite + 窗口起来）---
Write-Host "[verify_load] 等 CDP 就绪（最多 90s）..."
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
  Write-Host "[verify_load] CDP 未就绪（90s）。dev 窗口还在跑，检查它的输出。停止 dev。"
  Stop-Process -Id $dev.Id -Force -ErrorAction SilentlyContinue
  exit 1
}
Write-Host "[verify_load] CDP 就绪。"

# --- 3. Playwright 连 CDP 取探针结果 ---
Write-Host "[verify_load] 连 CDP 取 libiworld 加载探针..."
& node --input-type=module -e @"
import { chromium } from 'playwright-core';
const browser = await chromium.connectOverCDP('http://127.0.0.1:$CDPPort');
const contexts = browser.contexts();
const page = contexts[0]?.pages()[0];
if (!page) { console.log('  未找到页面'); process.exit(1); }
await page.waitForSelector('h2', { timeout: 10000 });
// 等探针结果渲染（probeRuntime 完成后 badges 出现）
await page.waitForSelector('.badges', { timeout: 15000 }).catch(() => {});
const probeRows = await page.locator('section', { hasText: '运行时能力探针' }).first().innerText();
console.log('=== 探针结果 ===');
console.log(probeRows);
// 判定：libiworld 加载 + 探针完成
const badges = await page.locator('.badges').first().innerText();
console.log('=== libiworld 加载判定 ===');
console.log(badges.includes('WebAssembly') ? '  ✓ libiworld 已加载（WebAssembly badge 出现）' : '  ✗ libiworld 未加载');
console.log(badges.includes('memory64') ? '  ✓ memory64 可用' : '  ✗ memory64 不可用');
console.log('=== 运行模式 ===');
const mode = await page.locator('section', { hasText: '运行状态' }).first().innerText();
console.log(mode.split('\n').filter(l => l.includes('运行模式')).join('\n'));
await browser.close();
"@

# --- 4. 停止 dev ---
Write-Host "`n[verify_load] 完成后按 Ctrl+C 停止 dev（PID $($dev.Id)），或继续保留窗口观察。"
