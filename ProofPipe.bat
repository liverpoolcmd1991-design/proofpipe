@echo off
title ProofPipe
rem ProofPipe launcher - double-click to install deps (if needed) and start background daemon + Windows tray.
rem Tip: double-click ProofPipe.vbs directly to avoid even the brief console flash from cmd.exe.
rem Pass --console to run in an attached foreground terminal window instead.
cd /d "%~dp0"

if not exist node_modules (
  echo Installing dependencies, one moment...
  call npm install --no-audit --no-fund
)

rem more libuv threads: parallel uploads (fs + sharp) do not queue behind each other
set UV_THREADPOOL_SIZE=16

if /i "%~1"=="--console" goto :console

rem Default: launch Windows tray + background daemon silently via GUI subsystem and open/focus workbench
start "" wscript.exe "%~dp0ProofPipe.vbs" --open
exit /b 0

:console
set "PPP=%PORT%"
if "%PPP%"=="" set "PPP=8787"
node -e "import('./scripts/daemon.js').then(async m => { const s = await m.getStatus(); process.exit(s.running ? 0 : 1); }).catch(() => process.exit(1));" >nul 2>&1
if not errorlevel 1 (
  echo ProofPipe is ALREADY RUNNING on port %PPP% - opening workbench...
  node scripts/daemon.js open
  echo Stop the background server first with: npm run daemon -- stop
  echo.
  pause
  exit /b 1
)

set PP_OPEN_BROWSER=1
echo ProofPipe server running - KEEP THIS WINDOW OPEN.
echo Closing this window stops the server.
echo.
node server.js

echo.
echo ProofPipe exited - see any error message above.
pause
