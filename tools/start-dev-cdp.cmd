@echo off
REM ===========================================================================
REM  mimic-JMP - start Tauri 2 desktop GUI in DEV mode WITH CDP (DevTools) port
REM
REM  CDP 端口 9222 会暴露真实 WebView2 窗口的 DevTools 端点，供外部自动驱动
REM  (Playwright connectOverCDP)。仅用于自动化实测，勿在正式安装用。
REM
REM  双击本文件即可。等价于：
REM    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0dev.ps1" -CDP -CDPPort 9222
REM ===========================================================================
title mimic-JMP dev (CDP on 9222)
echo [start-dev-cdp] launching tools\dev.ps1 -CDP -CDPPort 9222 ...
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0dev.ps1" -CDP -CDPPort 9222

echo.
echo [start-dev-cdp] dev.ps1 exited with code %ERRORLEVEL%.
echo [start-dev-cdp] Press any key to close this window.
pause >nul
