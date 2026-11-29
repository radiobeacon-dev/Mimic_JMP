@echo off
REM ===========================================================================
REM  mimic-JMP - quality engineering panel desktop verification
REM  (one-click launch + automated checks + screenshots)
REM
REM  Double-click this file, or run it from your OWN desktop console.
REM
REM  NOTE: this .cmd file is intentionally ASCII-only. Chinese text lives in
REM        verify_quality.ps1, which is saved as UTF-8 with BOM.
REM ===========================================================================
title mimic-JMP quality panel desktop verify
echo [verify_quality] launching tools\verify_quality.ps1 ...
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0verify_quality.ps1"

echo.
echo [verify_quality] ps1 exited with code %ERRORLEVEL%.
echo [verify_quality] Press any key to close this window.
pause >nul
