"""GPU + system status only, for when no voice server is running.

    GET /gpu     -> GPU usage, VRAM, temperature, fan, power (from nvidia-smi)
    GET /system  -> RAM usage, CPU usage, speed, temperature (from WMI)
    GET /health  -> {"ok": true, "ready": false}   (no voice here, so Umbra uses the browser voice)

Same port as the voice servers (127.0.0.1:5055), so run one or the other.
Start it with start_gpu_status.bat.
"""
import json, os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import gpu_stats, sys_stats

PORT = int(os.environ.get("FINCH_PORT", "5055"))
ALLOWED_ORIGINS = {"https://umbra.vaderporium.com", "http://localhost", "http://127.0.0.1"}


class Handler(BaseHTTPRequestHandler):
    def _cors(self):
        origin = self.headers.get("Origin", "")
        if origin in ALLOWED_ORIGINS or origin.startswith(("http://localhost:", "http://127.0.0.1:")):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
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
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        p = self.path.rstrip("/")
        if p == "/system":
            self._json(200, sys_stats.read())
        elif p == "/gpu":
            self._json(200, gpu_stats.read())
        elif p in ("", "/health"):
            self._json(200, {"ok": True, "ready": False, "engine": "none"})
        else:
            self._json(404, {"error": "not found"})

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    print(gpu_stats.read(), flush=True)
    print(sys_stats.read(), flush=True)
    print("GPU + system status on http://127.0.0.1:%d/gpu and /system" % PORT, flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
