"""GPU + system status + authenticated remote console for Umbra.

    GET  /gpu          -> GPU usage, VRAM, temperature, fan, power (nvidia-smi)
    GET  /system       -> RAM usage, CPU usage, speed, temperature (WMI)
    POST /exec         -> run a shell command (needs a signed-in session, see console_server)
    /auth/*            -> sign-in with GitHub (see umbra_auth)
    /claude/*          -> chat with Claude (needs a signed-in session, see claude_brain)
    /voice/*           -> hearing and speaking (needs a signed-in session, see voice)
    GET  /exec/health  -> console status
    GET  /health       -> {"ok": true, ...}

Same port as before (127.0.0.1:5055), exposed through tailscale serve on :8443.
Start it with start_gpu_status.bat.
"""
import json, os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import gpu_stats, sys_stats
import claude_brain, console_server, umbra_auth, voice

PORT = int(os.environ.get("FINCH_PORT", "5055"))
ALLOWED_ORIGINS = {"https://umbra.vaderporium.com", "http://localhost", "http://127.0.0.1"}


class Handler(BaseHTTPRequestHandler):
    def _cors(self):
        origin = self.headers.get("Origin", "")
        if origin in ALLOWED_ORIGINS or origin.startswith(("http://localhost:", "http://127.0.0.1:")):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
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
        if umbra_auth.handle(self, "GET", p) or claude_brain.handle(self, "GET", p):
            return
        if p == "/system":
            self._json(200, sys_stats.read())
        elif p == "/gpu":
            self._json(200, gpu_stats.read())
        elif p == "/exec/health":
            self._json(200, console_server.exec_health())
        elif p in ("", "/health"):
            self._json(200, {"ok": True, "ready": False, "engine": "none",
                             "console": console_server.EXEC_ENABLED})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        p = self.path.rstrip("/")
        if umbra_auth.handle(self, "POST", p) or claude_brain.handle(self, "POST", p) or voice.handle(self, p):
            return
        if p == "/exec":
            console_server.handle_exec(self)
        else:
            self._json(404, {"error": "not found"})

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    print(gpu_stats.read(), flush=True)
    print(sys_stats.read(), flush=True)
    print("GPU + system status on http://127.0.0.1:%d/gpu and /system" % PORT, flush=True)
    print("Remote console on http://127.0.0.1:%d/exec  allowed=%s" % (PORT, sorted(console_server.ALLOWED_USERS)), flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
