@echo off
rem Starts the Finch voice server for Umbra (Chatterbox, DoTell's Finch reference).
rem Keep this window open while you use Umbra. Close it to free the GPU.
set V=C:\Users\devan\dotell_voice
set HF_HOME=%V%\hf
set HF_HUB_DISABLE_SYMLINKS_WARNING=1
set TQDM_DISABLE=1
tailscale serve --bg --https=8443 http://127.0.0.1:5055
"%V%\venv\Scripts\python.exe" "%~dp0finch_server.py"
pause
