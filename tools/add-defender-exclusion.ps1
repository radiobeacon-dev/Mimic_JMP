# SPDX-License-Identifier: AGPL-3.0-or-later
# add-defender-exclusion.ps1 — 把构建/开发目录加入 Defender 排除
# 用法：以管理员身份运行一次即可（永久生效，无需重复）
#
# 必须以管理员身份运行：Start-Process powershell -Verb RunAs

Write-Host "=== mimic-JMP / tauri-min-test Defender 排除设置 ===" -ForegroundColor Cyan
Write-Host ""

# 确认管理员权限
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "❌ 需要管理员权限！请右键此脚本 → 以管理员身份运行" -ForegroundColor Red
    Write-Host "   或者在管理员 PowerShell 里直接运行：" -ForegroundColor Yellow
    Write-Host "   Add-MpPreference -ExclusionPath `"D:\AI_DEV\tauri-min-test`""
    Write-Host "   Add-MpPreference -ExclusionPath `"D:\AI_DEV\mimic-JMP`""
    Write-Host ""
    Write-Host "（按任意键退出）" -ForegroundColor DarkGray
    $null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
    exit 1
}

Write-Host "✅ 已以管理员身份运行" -ForegroundColor Green
Write-Host ""

# 要排除的目录（构建脚本经常在此写入 probe/build 脚本，会被 Defender 锁住扫描）
$exclusionPaths = @(
    "D:\AI_DEV\tauri-min-test",
    "D:\AI_DEV\mimic-JMP"
)

foreach ($path in $exclusionPaths) {
    Write-Host "→ 添加排除路径: $path" -ForegroundColor Cyan
    try {
        Add-MpPreference -ExclusionPath $path
        Write-Host "  ✅ 已添加" -ForegroundColor Green
    } catch {
        Write-Host "  ⚠️ 已存在或添加失败：$($_.Exception.Message)" -ForegroundColor Yellow
    }
}

# 验证
Write-Host ""
Write-Host "=== 当前排除路径列表 ===" -ForegroundColor Cyan
$exclusions = (Get-MpPreference).ExclusionPath
$exclusions | ForEach-Object {
    $marker = if ($path -in $exclusionPaths) { "★" } else { " " }
    Write-Host "  $marker $_"
}

Write-Host ""
Write-Host "✅ 设置完成！现在可以重新运行：" -ForegroundColor Green
Write-Host "   D:\AI_DEV\tauri-min-test\build.cmd"
Write-Host ""
Write-Host "构建脚本里的 probe 小程序将不再被 Defender 锁住扫描。" -ForegroundColor Cyan
Write-Host ""

# 暂停，方便用户看输出
Write-Host "（按任意键退出）" -ForegroundColor DarkGray
$null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
