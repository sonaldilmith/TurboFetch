@echo off
setlocal
cd /d "%~dp0"

rem Ask the engine to shut down cleanly (saves the queue first), then make
rem sure nothing is left running if it did not answer.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$m = Join-Path $env:LOCALAPPDATA 'TurboFetch\server.json';" ^
  "if (-not (Test-Path $m)) { Write-Host 'TurboFetch is not running.'; exit 0 }" ^
  "$marker = Get-Content $m -Raw | ConvertFrom-Json; $p = $marker.pid; $port = $marker.port;" ^
  "try { Invoke-RestMethod -Method Post -Uri ('http://127.0.0.1:' + $port + '/api/shutdown') -TimeoutSec 2 | Out-Null } catch {}" ^
  "Start-Sleep -Milliseconds 600;" ^
  "$proc = Get-Process -Id $p -ErrorAction SilentlyContinue;" ^
  "if ($proc) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue; Write-Host 'TurboFetch stopped.' } else { Write-Host 'TurboFetch stopped cleanly.' }" ^
  "Remove-Item $m -Force -ErrorAction SilentlyContinue"
exit /b 0
