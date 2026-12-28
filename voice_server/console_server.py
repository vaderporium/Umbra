"""Remote console for Umbra: authenticated /exec endpoint.

The browser signs in through umbra_auth.py and sends the Umbra session token it
gets back in the Authorization header. This server checks that session, then
runs the command locally. GitHub tokens are not accepted here.

    POST /exec  Authorization: Bearer <umbra_session_token>
                {"cmd": "...", "cwd": "D:\\optional", "shell": "cmd"|"powershell"}
        -> {"ok": true, "stdout": "...", "stderr": "...", "code": 0, "cwd": "..."}

    GET  /exec/health  -> {"ok": true, "service": "console", "allowed": ["..."]}

Security:
  - Only sessions of GitHub logins in UMBRA_CONSOLE_USERS may execute.
  - The token is never logged or returned.
  - This runs with the privileges of the user who started it. That is the
    point of the feature (remote console on the main host) - keep the
    allowlist tight and only run it on the Tailscale-exposed loopback.

This module is imported by gpu_server.py; it can also run standalone:
    python console_server.py            # serves only sign-in, /exec + health on :5055
"""
import json
import os
import subprocess

import umbra_auth
from umbra_auth import ALLOWED_USERS

MAX_CMD = 8000          # characters
MAX_OUT = 100000        # characters of stdout/stderr returned
TIMEOUT = 60            # seconds per command
EXEC_ENABLED = os.environ.get("UMBRA_CONSOLE_ENABLED", "1") != "0"


def _clamp(s):
    if s is None:
        return ""
    if len(s) > MAX_OUT:
        return s[:MAX_OUT] + "\n... [truncated]"
    return s


def _run(cmd, cwd, shell):
    if shell == "powershell":
        argv = [
            "powershell", "-NoProfile", "-NonInteractive",
            "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " + cmd,
        ]
    else:
        argv = ["cmd", "/d", "/c", cmd]
    if cwd:
        if not os.path.isdir(cwd):
            return None, "cwd not found: " + cwd, 2, os.getcwd()
        run_cwd = cwd
    else:
        run_cwd = os.getcwd()
    try:
        proc = subprocess.run(
            argv, cwd=run_cwd, capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=TIMEOUT,
        )
        return _clamp(proc.stdout), _clamp(proc.stderr), proc.returncode, run_cwd
    except subprocess.TimeoutExpired:
        return "", "timed out after %ds" % TIMEOUT, 124, run_cwd
    except Exception as e:
        return "", "exec error: %s" % e, 1, run_cwd


def handle_exec(handler):
    """Handle POST /exec. Writes the JSON response and returns True."""
    if not EXEC_ENABLED:
        handler._json(403, {"ok": False, "error": "console disabled"})
        return True
    login = umbra_auth.user_for(umbra_auth.token_from(handler))
    if not login:
        handler._json(401, {"ok": False, "error": "not signed in"})
        return True

    try:
        length = int(handler.headers.get("Content-Length") or 0)
    except ValueError:
        length = 0
    raw = handler.rfile.read(max(0, min(length, 65536))) if length else b"{}"
    try:
        body = json.loads(raw.decode("utf-8", "replace") or "{}")
    except Exception:
        handler._json(400, {"ok": False, "error": "invalid JSON body"})
        return True

    cmd = body.get("cmd")
    if not isinstance(cmd, str) or not cmd.strip():
        handler._json(400, {"ok": False, "error": "missing cmd"})
        return True
    if len(cmd) > MAX_CMD:
        handler._json(400, {"ok": False, "error": "cmd too long"})
        return True
    cwd = body.get("cwd")
    if cwd is not None and not isinstance(cwd, str):
        cwd = None
    shell = body.get("shell")
    if shell not in ("cmd", "powershell"):
        shell = "cmd"

    stdout, stderr, code, run_cwd = _run(cmd.strip(), cwd, shell)
    handler._json(200, {
        "ok": True, "user": login, "stdout": stdout,
        "stderr": stderr, "code": code, "cwd": run_cwd,
    })
    return True


def exec_health():
    return {"ok": True, "service": "console",
            "enabled": EXEC_ENABLED, "allowed": sorted(ALLOWED_USERS)}


if __name__ == "__main__":
    # Standalone: serve only sign-in, /exec + health (no GPU stats).
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    PORT = int(os.environ.get("FINCH_PORT", "5055"))

    class Handler(BaseHTTPRequestHandler):
        def _cors(self):
            origin = self.headers.get("Origin", "")
            if origin == "https://umbra.vaderporium.com" or origin.startswith(("http://localhost:", "http://127.0.0.1:")):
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
            if umbra_auth.handle(self, "GET", p):
                return
            if p in ("", "/health", "/exec/health"):
                self._json(200, exec_health())
            else:
                self._json(404, {"error": "not found"})

        def do_POST(self):
            p = self.path.rstrip("/")
            if umbra_auth.handle(self, "POST", p):
                return
            if p == "/exec":
                handle_exec(self)
            else:
                self._json(404, {"error": "not found"})

        def log_message(self, *a):
            pass

    print("Umbra console on http://127.0.0.1:%d/exec  allowed=%s" % (PORT, sorted(ALLOWED_USERS)), flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
