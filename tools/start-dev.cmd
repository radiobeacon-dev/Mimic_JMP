@echo off
REM ===========================================================================
REM  mimic-JMP - start the Tauri 2 desktop GUI (dev mode)
REM
REM  Double-click this file, or run it from your OWN desktop PowerShell window.
REM
REM  dev.ps1 handles the Windows specifics: MSVC env, cargo/rustc PATH, the
REM  local rsproxy mirror, a writable WebView2 data directory (this host's
REM  security policy denies writes to %LOCALAPPDATA% for unsigned exes) and
REM  copying WebView2Loader.dll beside the exe.
REM
REM  Keep this window open while the app runs. Press Ctrl+C to stop.
REM ===========================================================================
title mimic-JMP dev
echo [start-dev] launching tools\dev.ps1 ...
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0dev.ps1"

echo.
echo [start-dev] dev.ps1 exited with code %ERRORLEVEL%.
echo [start-dev] Press any key to close this window.
pause >nul
