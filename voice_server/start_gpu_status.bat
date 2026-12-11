@echo off
rem GPU status for Umbra without a voice server (the voice servers include it already).
rem Same port as the voice servers: run one or the other. Keep this window open.
cd /d %~dp0
tailscale serve --bg --https=8443 http://127.0.0.1:5055
set PY=C:\Users\devan\dotell_voice\venv\Scripts\python.exe
if exist .pocket-venv\Scripts\python.exe set PY=.pocket-venv\Scripts\python.exe
"%PY%" gpu_server.py
pause
