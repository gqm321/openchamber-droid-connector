@echo off
rem Windows entry point for the cross-platform Node launcher.
rem Usage: launch-rune-droid.cmd [Rune arguments...]
setlocal EnableExtensions

set "SCRIPT_DIR=%~dp0"
set "NODE_EXE="

where node.exe >nul 2>nul
if %ERRORLEVEL%==0 (
  for /f "delims=" %%N in ('where node.exe 2^>nul') do (
    if not defined NODE_EXE set "NODE_EXE=%%N"
  )
)
if not defined NODE_EXE if exist "%APPDATA%\fnm\aliases\default\node.exe" (
  set "NODE_EXE=%APPDATA%\fnm\aliases\default\node.exe"
)
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" (
  set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
)
if not defined NODE_EXE (
  echo launch-rune-droid: node.exe not found on PATH or in standard locations 1>&2
  exit /b 1
)

"%NODE_EXE%" "%SCRIPT_DIR%launch-rune-droid.mjs" %*
exit /b %ERRORLEVEL%
