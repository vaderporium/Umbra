"""Umbra sign-in: GitHub device flow run by this server, not by the web page.

GitHub does not let a browser call its device-flow addresses, so the page asks
this server instead. When GitHub confirms an allowed user, the server throws the
GitHub token away and gives the page Umbra's own session token. Only that token
is accepted by /exec, so a GitHub token issued to some other app is useless here.

    POST /auth/start   -> {"flow": "...", "user_code": "ABCD-1234", "verification_uri": "...", "interval": 5}
    POST /auth/poll    {"flow": "..."} -> {"status": "pending", "interval": 5}
                                       or {"status": "ok", "token": "...", "user": "..."}
    GET  /auth/session (Authorization: Bearer <umbra token>) -> 200 {"user": "..."} or 401
    POST /auth/logout  (Authorization: Bearer <umbra token>) -> ends that session

Sessions last 30 days and survive a restart. Only a SHA-256 of each token is
written to disk (%LOCALAPPDATA%\\Umbra\\sessions.json, or ~/.umbra elsewhere).
"""
import hashlib
import json
import os
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

CLIENT_ID = os.environ.get("UMBRA_GITHUB_CLIENT_ID", "Ov23ctG02H1FYhgbn0QY")  # public, not a secret
ALLOWED_USERS = {
    u.strip().lower()
    for u in os.environ.get("UMBRA_CONSOLE_USERS", "vaderporium").split(",")
    if u.strip()
}
SESSION_SECONDS = 30 * 24 * 3600
MAX_FLOWS = 20          # unfinished sign-ins kept at once
GRANT = "urn:ietf:params:oauth:grant-type:device_code"

_base = os.environ.get("LOCALAPPDATA")
SESSION_FILE = os.environ.get("UMBRA_SESSION_FILE") or (
    os.path.join(_base, "Umbra", "sessions.json") if _base
    else os.path.join(os.path.expanduser("~"), ".umbra", "sessions.json"))

_lock = threading.Lock()
_flows = {}             # flow id -> {"device_code", "interval", "next", "expires"}
_sessions = None        # sha256(token) -> {"user", "expires"}; loaded on first use


class AuthError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def _github(url, form=None, token=None):
    """Call GitHub and return its JSON. Raises AuthError when it can't be reached."""
    headers = {"Accept": "application/json", "User-Agent": "umbra-console"}
    if token:
        headers["Authorization"] = "Bearer " + token
    data = urllib.parse.urlencode(form).encode() if form is not None else None
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=data, headers=headers), timeout=10) as r:
            out = json.loads(r.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        raise AuthError(502, "GitHub answered with error %d" % e.code)
    except (OSError, ValueError):
        raise AuthError(502, "could not reach GitHub")
    if not isinstance(out, dict):
        raise AuthError(502, "unexpected answer from GitHub")
    return out


def _hash(token):
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _load():
    """Fill _sessions from disk once. Call with _lock held."""
    global _sessions
    if _sessions is None:
        try:
            with open(SESSION_FILE, encoding="utf-8") as f:
                data = json.load(f)
            _sessions = {k: v for k, v in data.items()
                         if isinstance(v, dict) and "user" in v and "expires" in v}
        except (OSError, ValueError, AttributeError):
            _sessions = {}
    return _sessions


def _save():
    """Write unexpired sessions to disk. Call with _lock held."""
    now = time.time()
    for k in [k for k, v in _sessions.items() if v["expires"] <= now]:
        del _sessions[k]
    try:
        os.makedirs(os.path.dirname(SESSION_FILE) or ".", exist_ok=True)
        tmp = SESSION_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(_sessions, f)
        os.replace(tmp, SESSION_FILE)
    except OSError as e:
        print("Umbra: could not save sessions, sign-ins will end on restart: %s" % e, flush=True)


def start():
    d = _github("https://github.com/login/device/code", {"client_id": CLIENT_ID, "scope": "read:user"})
    if not d.get("device_code") or not d.get("user_code"):
        raise AuthError(502, d.get("error_description") or d.get("error") or "GitHub gave no sign-in code")
    now = time.time()
    interval = max(5, int(d.get("interval") or 5))
    flow = secrets.token_urlsafe(24)
    with _lock:
        for k in [k for k, v in _flows.items() if v["expires"] <= now]:
            del _flows[k]
        if len(_flows) >= MAX_FLOWS:
            raise AuthError(429, "too many unfinished sign-ins, try again in a few minutes")
        _flows[flow] = {"device_code": d["device_code"], "interval": interval,
                        "next": now, "expires": now + int(d.get("expires_in") or 900)}
    return {"flow": flow, "user_code": d["user_code"], "interval": interval,
            "verification_uri": d.get("verification_uri") or "https://github.com/login/device"}


def poll(flow):
    now = time.time()
    with _lock:
        f = _flows.get(flow) if isinstance(flow, str) else None
        if not f or f["expires"] <= now:
            _flows.pop(flow, None) if isinstance(flow, str) else None
            raise AuthError(410, "this sign-in expired, start again")
        if "result" in f:           # signed in already, but the page missed the answer
            return f["result"]
        if now < f["next"]:         # never ask GitHub faster than it allows
            return {"status": "pending", "interval": f["interval"]}
        f["next"] = now + f["interval"]
    p = _github("https://github.com/login/oauth/access_token",
                {"client_id": CLIENT_ID, "device_code": f["device_code"], "grant_type": GRANT})
    if not p.get("access_token"):
        err = p.get("error")
        if err in ("authorization_pending", "slow_down"):
            with _lock:
                if err == "slow_down":
                    f["interval"] = max(f["interval"] + 5, int(p.get("interval") or 0))
                    f["next"] = time.time() + f["interval"]
                return {"status": "pending", "interval": f["interval"]}
        with _lock:
            _flows.pop(flow, None)
        raise AuthError(403, p.get("error_description") or err or "sign-in failed")
    login = _github("https://api.github.com/user", token=p["access_token"]).get("login")
    if not isinstance(login, str) or login.lower() not in ALLOWED_USERS:
        with _lock:
            _flows.pop(flow, None)
        raise AuthError(403, "this GitHub account is not allowed to use Umbra")
    token = secrets.token_urlsafe(32)
    with _lock:
        _load()[_hash(token)] = {"user": login.lower(), "expires": time.time() + SESSION_SECONDS}
        _save()
        # Kept for two minutes: a phone can lose this answer while the GitHub tab is in front.
        f["result"] = {"status": "ok", "token": token, "user": login}
        f["expires"] = time.time() + 120
        return f["result"]


def user_for(token):
    """The signed-in user for an Umbra session token, else None."""
    if not token:
        return None
    with _lock:
        s = _load().get(_hash(token))
    if not s or s["expires"] <= time.time() or s["user"] not in ALLOWED_USERS:
        return None
    return s["user"]


def end(token):
    with _lock:
        if token and _load().pop(_hash(token), None):
            _save()


def token_from(handler):
    auth = handler.headers.get("Authorization", "")
    return auth[len("Bearer "):].strip() if auth.startswith("Bearer ") else ""


def handle(handler, method, path):
    """Answer /auth/* requests. Returns False when the path isn't one of them."""
    try:
        if (method, path) == ("POST", "/auth/start"):
            handler._json(200, start())
        elif (method, path) == ("POST", "/auth/poll"):
            try:
                length = max(0, min(int(handler.headers.get("Content-Length") or 0), 4096))
                body = json.loads(handler.rfile.read(length) or b"{}")
            except ValueError:
                body = None
            handler._json(200, poll(body.get("flow") if isinstance(body, dict) else None))
        elif (method, path) == ("GET", "/auth/session"):
            user = user_for(token_from(handler))
            handler._json(200 if user else 401, {"user": user} if user else {"error": "not signed in"})
        elif (method, path) == ("POST", "/auth/logout"):
            end(token_from(handler))
            handler._json(200, {"ok": True})
        else:
            return False
    except AuthError as e:
        handler._json(e.status, {"error": str(e)})
    return True
