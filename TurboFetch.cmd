@echo off
setlocal
title TurboFetch
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   TurboFetch needs Node.js 18 or newer.
  echo   Install it from https://nodejs.org  then run this file again.
  echo.
  pause
  exit /b 1
)

rem Start the engine in a hidden window; it opens the app window itself.
powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command ^
  "Start-Process -FilePath 'node' -ArgumentList '\"%~dp0src\server\app.js\"' -WindowStyle Hidden"
exit /b 0
