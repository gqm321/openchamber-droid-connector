@echo off
setlocal EnableExtensions

rem Windows wrapper so OpenChamber can spawn openchamber-droid-connector as opencodeBinary.
set "SCRIPT_DIR=%~dp0"
for %%I in ("%SCRIPT_DIR%..") do set "PKG_DIR=%%~fI"

if /I "%~1"=="serve" goto :dispatch
if /I "%~1"=="--version" goto :dispatch
if /I "%~1"=="-v" goto :dispatch
echo opencode-droid wrapper: unsupported command '%~1' (only 'serve' is implemented) 1>&2
exit /b 1

:dispatch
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
  echo opencode-droid wrapper: node.exe not found on PATH or in standard locations 1>&2
  exit /b 1
)

if exist "%PKG_DIR%\dist\cli.js" (
  "%NODE_EXE%" "%PKG_DIR%\dist\cli.js" %*
  exit /b %ERRORLEVEL%
)

if exist "%PKG_DIR%\node_modules\.bin\tsx.cmd" (
  call "%PKG_DIR%\node_modules\.bin\tsx.cmd" "%PKG_DIR%\src\cli.ts" %*
  exit /b %ERRORLEVEL%
)

echo opencode-droid wrapper: neither dist\cli.js nor tsx was found in %PKG_DIR% 1>&2
exit /b 1
