"""Finch voice server for Umbra.

Speaks text in Finch Cawdore's voice from DoTell: Chatterbox cloning the DoTell
reference clip, the same model and settings the game uses. Runs on this PC's GPU.

    POST /tts   {"text": "..."}  -> audio/wav
    GET  /gpu                    -> GPU usage, VRAM, temperature, fan, power
    GET  /health                 -> {"ok": true, "voice": "finch"}

Listens on 127.0.0.1:5055. Reach it from other devices through Tailscale:
    tailscale serve --bg --https=8443 http://127.0.0.1:5055
Start it with start_finch_voice.bat.
"""
import io, json, os, re, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import gpu_stats, sys_stats  # GET /gpu and /system for Umbra's status panels

import numpy as np
import soundfile as sf
import torch

DOTELL = os.environ.get("DOTELL_ROOT", r"C:\Users\devan\DoTell-Godot")
REF = os.environ.get("FINCH_REF", os.path.join(DOTELL, "data", "voice", "refs_v2", "finch.wav"))
PORT = int(os.environ.get("FINCH_PORT", "5055"))
BASE_EXAG = 0.75          # Finch's baseline in DoTell (build_voice_cbx.py BASE_EXAG)
MAX_CHARS = 400
ALLOWED_ORIGINS = {
    "https://umbra.vaderporium.com",
    "http://localhost", "http://127.0.0.1",
}

sys.path.insert(0, os.path.join(DOTELL, "tools", "voice"))
import lowmem_load  # noqa: E402  (DoTell's low-memory Chatterbox loader)

lock = threading.Lock()
model = None


def exaggeration(text):
    # Same rules as DoTell: livelier for "!" and SHOUTED words, a touch for questions, calmer for "..."
    ex = BASE_EXAG
    if "!" in text:
        ex += 0.15
    if re.search(r"\b[A-Z]{3,}\b", text):
        ex += 0.15
    if text.rstrip().endswith("?"):
        ex += 0.05
    if "..." in text:
        ex -= 0.05
    return max(0.25, min(1.2, ex))


def clean(text):
    text = re.sub(r"\[[^\]]*\]|\*[^*]*\*", " ", text)   # stage directions, *actions*
    text = re.sub(r"[#`_>|]", " ", text)                 # markdown leftovers
    text = re.sub(r"\s+", " ", text).strip()
    return text[:MAX_CHARS]


def synth(text):
    ex = exaggeration(text)
    cfg = 0.35 if ex >= 0.7 else 0.45
    with lock, torch.inference_mode():
        wav = model.generate(text, exaggeration=ex, cfg_weight=cfg)  # Finch conditionals cached at startup
    w = wav.squeeze(0).float().cpu().numpy()
    # trim silence at the ends, gentle peak normalise
    idx = np.where(np.abs(w) > 0.01)[0]
    if len(idx):
        a = max(0, idx[0] - int(0.05 * model.sr))
        b = min(len(w), idx[-1] + int(0.15 * model.sr))
        w = w[a:b]
    peak = float(np.max(np.abs(w))) if len(w) else 0.0
    if peak > 0:
        w = w * (0.89 / peak)
    buf = io.BytesIO()
    sf.write(buf, w.astype(np.float32), model.sr, format="WAV", subtype="PCM_16")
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
            self._json(200, {"ok": True, "voice": "finch", "ready": model is not None})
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
    global model
    if not os.path.exists(REF):
        sys.exit("Finch reference clip not found: " + REF)
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    print("loading Chatterbox on", dev, flush=True)
    model = lowmem_load.load_model(dev)
    model.prepare_conditionals(REF, exaggeration=BASE_EXAG)
    synth("Ready.")  # warm-up
    print("Finch voice ready on http://127.0.0.1:%d" % PORT, flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
