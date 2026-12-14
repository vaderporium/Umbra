@echo off
rem Start the Umbra host server: GPU/CPU stats + authenticated remote console.
rem Serves on 127.0.0.1:5055 and exposes it through tailscale serve on :8443.
cd /d %~dp0
echo Exposing 127.0.0.1:5055 through tailscale serve on :8443 ...
tailscale serve --bg --https=8443 http://127.0.0.1:5055
echo Starting the Umbra host server (GPU/CPU stats + console) ...
python gpu_server.py
pause
