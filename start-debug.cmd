@echo off
setlocal
title Pixora - Local Debug
where pwsh.exe >nul 2>&1
if errorlevel 1 (
    set "PS=powershell.exe"
) else (
    set "PS=pwsh.exe"
)
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\dev.ps1" -Interactive %*
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" if "%~1"=="" pause
exit /b %RESULT%
