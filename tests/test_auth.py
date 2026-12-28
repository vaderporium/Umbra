"""Sign-in and console tests. GitHub is faked; the HTTP server is the real one."""
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "voice_server"))
import console_server  # noqa: E402
import gpu_server  # noqa: E402
import umbra_auth  # noqa: E402


class FakeGitHub:
    def __init__(self):
        self.answers = []       # what the access_token address says, in order
        self.login = "Vaderporium"

    def __call__(self, url, form=None, token=None):
        if url.endswith("/device/code"):
            return {"device_code": "dev-secret", "user_code": "ABCD-1234", "interval": 5,
                    "expires_in": 900, "verification_uri": "https://github.com/login/device"}
        if url.endswith("/access_token"):
            return self.answers.pop(0)
        return {"login": self.login}


class AuthTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.github = FakeGitHub()
        self.now = 1000.0
        for p in (mock.patch.object(umbra_auth, "SESSION_FILE", os.path.join(self.dir.name, "u", "s.json")),
                  mock.patch.object(umbra_auth, "_sessions", None),
                  mock.patch.object(umbra_auth, "_flows", {}),
                  mock.patch.object(umbra_auth, "_github", self.github),
                  mock.patch.object(umbra_auth.time, "time", lambda: self.now)):
            p.start()
            self.addCleanup(p.stop)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), gpu_server.Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def call(self, method, path, body=None, token=None):
        headers = {"Authorization": "Bearer " + token} if token else {}
        req = urllib.request.Request("http://127.0.0.1:%d%s" % (self.server.server_port, path), method=method,
                                     data=json.dumps(body).encode() if body is not None else None, headers=headers)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=10) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.loads(e.read())

    def sign_in(self):
        self.github.answers = [{"access_token": "gho_x"}]
        flow = self.call("POST", "/auth/start", {})[1]["flow"]
        return self.call("POST", "/auth/poll", {"flow": flow})

    def test_sign_in_then_run_a_command(self):
        status, d = self.sign_in()
        self.assertEqual((status, d["status"]), (200, "ok"))
        with mock.patch.object(console_server, "_run", return_value=("hi", "", 0, "C:\\")):
            status, out = self.call("POST", "/exec", {"cmd": "echo hi"}, d["token"])
        self.assertEqual((status, out["stdout"]), (200, "hi"))

    def test_device_code_and_github_token_never_reach_the_page(self):
        start = self.call("POST", "/auth/start", {})[1]
        self.assertNotIn("dev-secret", json.dumps(start))
        self.assertNotIn("gho_x", json.dumps(self.sign_in()[1]))

    def test_console_refuses_github_and_missing_tokens(self):
        with mock.patch.object(console_server, "_run") as run:
            self.assertEqual(self.call("POST", "/exec", {"cmd": "x"}, "gho_x")[0], 401)
            self.assertEqual(self.call("POST", "/exec", {"cmd": "x"})[0], 401)
        run.assert_not_called()

    def test_other_github_account_is_refused(self):
        self.github.login = "someone-else"
        status, d = self.sign_in()
        self.assertEqual(status, 403)
        self.assertNotIn("token", d)

    def test_pending_and_slow_down(self):
        self.github.answers = [{"error": "authorization_pending"}, {"error": "slow_down"}, {"access_token": "gho_x"}]
        flow = {"flow": self.call("POST", "/auth/start", {})[1]["flow"]}
        self.assertEqual(self.call("POST", "/auth/poll", flow)[1], {"status": "pending", "interval": 5})
        self.call("POST", "/auth/poll", flow)             # too soon: must not reach GitHub
        self.assertEqual(len(self.github.answers), 2)
        self.now += 5
        self.assertEqual(self.call("POST", "/auth/poll", flow)[1]["interval"], 10)
        self.now += 10
        self.assertEqual(self.call("POST", "/auth/poll", flow)[1]["status"], "ok")

    def test_expired_or_unknown_flow(self):
        flow = self.call("POST", "/auth/start", {})[1]["flow"]
        self.now += 901
        self.assertEqual(self.call("POST", "/auth/poll", {"flow": flow})[0], 410)
        self.assertEqual(self.call("POST", "/auth/poll", {"flow": ["x"]})[0], 410)
        self.assertEqual(self.call("POST", "/auth/poll", [1])[0], 410)

    def test_session_survives_restart_is_hashed_and_expires(self):
        token = self.sign_in()[1]["token"]
        with open(umbra_auth.SESSION_FILE) as f:
            self.assertNotIn(token, f.read())
        umbra_auth._sessions = None                       # as after a restart
        self.assertEqual(self.call("GET", "/auth/session", token=token), (200, {"user": "vaderporium"}))
        self.now += umbra_auth.SESSION_SECONDS + 1
        self.assertEqual(self.call("GET", "/auth/session", token=token)[0], 401)

    def test_a_lost_answer_can_be_fetched_again_briefly(self):
        self.github.answers = [{"access_token": "gho_x"}]
        flow = {"flow": self.call("POST", "/auth/start", {})[1]["flow"]}
        first = self.call("POST", "/auth/poll", flow)
        self.assertEqual(self.call("POST", "/auth/poll", flow), first)
        self.now += 121
        self.assertEqual(self.call("POST", "/auth/poll", flow)[0], 410)

    def test_logout_ends_the_session(self):
        token = self.sign_in()[1]["token"]
        self.call("POST", "/auth/logout", token=token)
        self.assertEqual(self.call("GET", "/auth/session", token=token)[0], 401)


if __name__ == "__main__":
    unittest.main()
