"""Finch voice server for Umbra, Kyutai Pocket TTS edition.

Same HTTP API as finch_server.py (Chatterbox), but uses Kyutai Pocket TTS: a 100M model
that runs on the CPU, so the GPU stays free for Ollama. It clones Finch from DoTell's
reference clip.

    POST /tts   {"text": "..."}  -> audio/wav
    GET  /gpu                    -> GPU usage, VRAM, temperature, fan, power
    GET  /health                 -> {"ok": true, "voice": "finch", "engine": "pocket-tts"}

Listens on 127.0.0.1:5055 (same port as the Chatterbox server: run one or the other).
Start it with start_pocket_voice.bat.
"""
import io, json, os, re, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import gpu_stats, sys_stats  # GET /gpu and /system for Umbra's status panels

import numpy as np
import scipy.io.wavfile

DOTELL = os.environ.get("DOTELL_ROOT", r"C:\Users\devan\DoTell-Godot")
REF = os.environ.get("FINCH_REF", os.path.join(DOTELL, "data", "voice", "refs_v2", "finch.wav"))
STATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "finch_pocket.safetensors")
PORT = int(os.environ.get("FINCH_PORT", "5055"))
MAX_CHARS = 400
ALLOWED_ORIGINS = {
    "https://umbra.vaderporium.com",
    "http://localhost", "http://127.0.0.1",
}

lock = threading.Lock()
model = None
voice = None


def clean(text):
    text = re.sub(r"\[[^\]]*\]|\*[^*]*\*", " ", text)   # stage directions, *actions*
    text = re.sub(r"[#`_>|]", " ", text)                 # markdown leftovers
    text = re.sub(r"\s+", " ", text).strip()
    return text[:MAX_CHARS]


def synth(text):
    with lock:
        audio = model.generate_audio(voice, text)
    w = audio.detach().float().cpu().numpy()
    sr = model.sample_rate
    idx = np.where(np.abs(w) > 0.01)[0]
    if len(idx):
        a = max(0, idx[0] - int(0.05 * sr))
        b = min(len(w), idx[-1] + int(0.15 * sr))
        w = w[a:b]
    peak = float(np.max(np.abs(w))) if len(w) else 0.0
    if peak > 0:
        w = w * (0.89 / peak)
    buf = io.BytesIO()
    scipy.io.wavfile.write(buf, sr, (w * 32767).astype(np.int16))
    return buf.getvalue()


class Handler(BaseHTTPRequestHandler):
    def _cors(self):
        origin = self.headers.get("Origin", "")
        if origin in ALLOWED_ORIGINS or origin.startswith(("http://localhost:", "http://127.0.0.1:")):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.rstrip("/") in ("", "/health"):
            self._json(200, {"ok": True, "voice": "finch", "engine": "pocket-tts", "ready": voice is not None})
        elif self.path.rstrip("/") == "/system":
            self._json(200, sys_stats.read())
        elif self.path.rstrip("/") == "/gpu":
            self._json(200, gpu_stats.read())
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path.rstrip("/") != "/tts":
            return self._json(404, {"error": "not found"})
        try:
            n = int(self.headers.get("Content-Length", "0"))
            text = clean(json.loads(self.rfile.read(n) or b"{}").get("text", ""))
        except Exception:
            return self._json(400, {"error": "bad request"})
        if not re.search(r"[A-Za-z]{2}", text):
            return self._json(400, {"error": "no speakable text"})
        t0 = time.time()
        try:
            audio = synth(text)
        except Exception as e:
            print("synth failed:", e, flush=True)
            return self._json(500, {"error": "synthesis failed"})
        print("%.1fs  %s" % (time.time() - t0, text[:70]), flush=True)
        self.send_response(200)
        self._cors()
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", str(len(audio)))
        self.end_headers()
        self.wfile.write(audio)

    def log_message(self, *a):
        pass


def main():
    global model, voice
    import torch
    torch.set_num_threads(max(1, (os.cpu_count() or 4) - 1))
    from pocket_tts import TTSModel, export_model_state, import_model_state
    print("loading Pocket TTS (CPU)...", flush=True)
    try:
        model = TTSModel.load_model()
    except Exception as e:
        print("\nCould not load Pocket TTS:", e, flush=True)
        print("The voice-cloning model is gated. Once, in a browser: open", flush=True)
        print("  https://huggingface.co/kyutai/pocket-tts  and accept the terms,", flush=True)
        print("then in this window's folder run:  .pocket-venv\\Scripts\\hf.exe auth login", flush=True)
        sys.exit(1)
    if os.path.exists(STATE):
        voice = import_model_state(STATE)
    else:
        if not os.path.exists(REF):
            sys.exit("Finch reference clip not found: " + REF)
        print("cloning Finch from", REF, flush=True)
        voice = model.get_state_for_audio_prompt(REF)
        try:
            export_model_state(voice, STATE)
        except Exception as e:
            print("(could not cache the voice:", e, ")", flush=True)
    t0 = time.time()
    synth("Ready when you are.")
    print("warm-up %.1fs" % (time.time() - t0), flush=True)
    print("Finch (Pocket TTS) ready on http://127.0.0.1:%d" % PORT, flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
