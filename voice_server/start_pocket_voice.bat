@echo off
rem Finch voice for Umbra using Kyutai Pocket TTS (CPU, keeps the GPU free for Ollama).
rem First run installs it into voice_server\.pocket-venv (a few minutes). Keep this window open.
rem Run this OR start_finch_voice.bat (Chatterbox), not both: they share port 5055.
cd /d %~dp0
set UV=C:\Users\devan\dotell_voice\uv.exe
set HF_HUB_DISABLE_SYMLINKS_WARNING=1
if not exist .pocket-venv\Scripts\python.exe (
  echo Setting up Pocket TTS - first run only...
  "%UV%" venv .pocket-venv --python 3.12 || goto fail
  "%UV%" pip install --python .pocket-venv\Scripts\python.exe torch --index-url https://download.pytorch.org/whl/cpu || goto fail
  "%UV%" pip install --python .pocket-venv\Scripts\python.exe pocket-tts scipy numpy "huggingface_hub[cli]" || goto fail
)
tailscale serve --bg --https=8443 http://127.0.0.1:5055
.pocket-venv\Scripts\python.exe pocket_server.py
pause
exit /b
:fail
echo Setup failed - send Claude the lines above.
pause
