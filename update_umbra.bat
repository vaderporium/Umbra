@echo off
rem One-click update for Umbra: push to GitHub, then (re)start the host server.
cd /d %~dp0
echo Pushing to GitHub...
git push origin main
echo.
echo Stopping any old server on port 5055...
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:"127.0.0.1:5055 .*LISTENING"') do taskkill /PID %%p /F
echo Starting the Umbra host server (GPU/CPU stats + console) in a new window...
start "Umbra host server" cmd /k "%~dp0voice_server\start_console.bat"
echo Done. You can close this window.
timeout /t 15
