@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
if /i "%~1"=="--no-pause" set "AGENT_HUB_NONINTERACTIVE=1"
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0scripts\stop-agent-hub.ps1" -Mode Start
set "result=%errorlevel%"
if not "%AGENT_HUB_NONINTERACTIVE%"=="1" pause
exit /b %result%
