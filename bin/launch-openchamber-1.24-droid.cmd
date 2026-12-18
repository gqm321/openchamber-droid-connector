@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
if "%~1"=="" (
  pwsh -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%launch-openchamber-1.24-droid.ps1"
) else (
  pwsh -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%launch-openchamber-1.24-droid.ps1" -ExePath "%~1"
)
exit /b %ERRORLEVEL%
