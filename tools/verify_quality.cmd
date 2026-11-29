@echo off
REM ===========================================================================
REM  mimic-JMP - 质量工程面板桌面实测（一键启动 + 全自动验证 + 截图）
REM
REM  双击本文件即可。等价于：
REM    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0verify_quality.ps1"
REM
REM  它会：
REM    1. 用 -CDP 模式后台启动 dev.ps1（Vite + Tauri 窗口，CDP 端口 9222）
REM    2. 等CDP 就绪
REM    3. 运行 e2e_quality_desktop.mjs：
REM       · 导入 Type-1 CSV + Gage R&R CSV
REM       · 验证 SPC 控制图 SVG + Type-1 Cg/Cgk + Gage R&R 全表 + 方法切换
REM       · 检查 console error + 每步截图到 spike/results/
REM    4. 窗口保留供观察；Ctrl+C 停止
REM ===========================================================================
title mimic-JMP 质量面板桌面实测
echo [verify_quality] launching tools\verify_quality.ps1 ...
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0verify_quality.ps1"

echo.
echo [verify_quality] ps1 exited with code %ERRORLEVEL%.
echo [verify_quality] Press any key to close this window.
pause >nul
