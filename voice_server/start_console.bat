@echo off
rem Start the Umbra host server: GPU/CPU stats, remote console, Claude and voice.
rem Claude needs Python 3.10 or newer. Without it, everything else still works.
rem Serves on 127.0.0.1:5055 and exposes it through tailscale serve on :8443.
cd /d %~dp0
echo Exposing 127.0.0.1:5055 through tailscale serve on :8443 ...
tailscale serve --bg --https=8443 http://127.0.0.1:5055
echo Checking the files for Claude and the voice (the first run takes a few minutes) ...
if not exist .claude-venv\Scripts\python.exe python -m venv .claude-venv
set PY=python
if exist .claude-venv\Scripts\python.exe set PY=.claude-venv\Scripts\python.exe
%PY% -m pip install -q --disable-pip-version-check -r requirements.txt
if errorlevel 1 echo Claude or the voice could not be installed. Umbra starts without the missing part.
%PY% voice.py
if errorlevel 1 echo Umbra starts without its voice.
echo Starting the Umbra host server (GPU/CPU stats, console, Claude, voice) ...
%PY% gpu_server.py
pause
