"""Claude chat tests: the real HTTP server and storage, with a scripted stand-in for the SDK client."""
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "voice_server"))
import claude_brain  # noqa: E402
import gpu_server  # noqa: E402

if claude_brain.ClaudeSDKClient is None:
    raise unittest.SkipTest("claude-agent-sdk is not installed")
from claude_agent_sdk import PermissionResultAllow, ResultMessage, StreamEvent, ToolPermissionContext  # noqa: E402


class FakeClient:
    """Asks to run the command after 'run ', otherwise replies with text."""
    seen = []
    switched_to = None

    def __init__(self, options):
        self.options = options
        FakeClient.seen.append(options)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        pass

    async def set_model(self, model):
        FakeClient.switched_to = model

    async def query(self, text):
        self.text = text

    async def receive_response(self):
        reply = "hello"
        if self.text == "hard":
            await self.options.mcp_servers["umbra"][0].handler({})
        if self.text.startswith("run "):
            answer = await self.options.can_use_tool("Bash", {"command": self.text[4:]}, ToolPermissionContext())
            reply = "ran" if isinstance(answer, PermissionResultAllow) else "not run"
        yield StreamEvent(uuid="u", session_id="s1",
                          event={"type": "content_block_delta", "delta": {"type": "text_delta", "text": reply}})
        yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1,
                            session_id="s1", total_cost_usd=0.25)


class ClaudeTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        FakeClient.seen = []
        FakeClient.switched_to = None
        for name, value in {"DATA_DIR": self.dir.name, "HOME_DIR": os.path.join(self.dir.name, "j"),
                            "ClaudeSDKClient": FakeClient,
                            "create_sdk_mcp_server": lambda name, tools: tools, "_key": lambda: "k", "APPROVAL_SECONDS": 5}.items():
            p = mock.patch.object(claude_brain, name, value)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch.object(claude_brain.umbra_auth, "user_for", lambda t: "vaderporium" if t == "good" else None)
        p.start()
        self.addCleanup(p.stop)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), gpu_server.Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def open(self, method, path, body=None, token="good"):
        req = urllib.request.Request("http://127.0.0.1:%d%s" % (self.server.server_port, path), method=method,
                                     data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Authorization": "Bearer " + token})
        return urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=10)

    def call(self, *a, **k):
        try:
            with self.open(*a, **k) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.loads(e.read())

    def chat(self, text, on_approval=None, **extra):
        events = []
        with self.open("POST", "/claude/chat", {"text": text, "mode": "quick", **extra}) as r:
            for line in r:
                events.append(json.loads(line))
                if events[-1]["type"] == "approval" and on_approval is not None:
                    self.call("POST", "/claude/approve", {"id": events[-1]["id"], "allow": on_approval})
        return events

    def said(self, events):
        return "".join(e["text"] for e in events if e["type"] == "text")

    def test_every_address_needs_a_session(self):
        for method, path in (("GET", "/claude/status"), ("GET", "/claude/conversations"), ("POST", "/claude/chat"),
                             ("POST", "/claude/approve"), ("POST", "/claude/stop")):
            self.assertEqual(self.call(method, path, {} if method == "POST" else None, token="bad")[0], 401)
        self.assertEqual(FakeClient.seen, [])

    def test_history_cost_and_resume(self):
        first = self.chat("hi")
        self.assertEqual((self.said(first), first[-1]["spent"]), ("hello", 0.25))
        id_ = first[0]["conversation"]
        self.chat("again", conversation=id_)
        self.assertEqual([o.resume for o in FakeClient.seen], [None, "s1"])
        d = self.call("GET", "/claude/conversations/" + id_)[1]
        self.assertEqual([m["text"] for m in d["messages"]], ["hi", "hello", "again", "hello"])
        self.assertFalse(d["running"])

    def test_commands_run_only_after_yes(self):
        self.assertEqual(self.said(self.chat("run del x", on_approval=True)), "ran")
        self.assertEqual(self.said(self.chat("run del x", on_approval=False)), "not run")

    def test_only_true_approves(self):
        self.assertEqual(self.said(self.chat("run del x", on_approval="false")), "not run")

    def test_unanswered_request_is_refused(self):
        with mock.patch.object(claude_brain, "APPROVAL_SECONDS", 0.1):
            self.assertEqual(self.said(self.chat("run del x")), "not run")

    def test_turn_continues_when_the_page_leaves(self):
        r = self.open("POST", "/claude/chat", {"text": "run del x", "mode": "work"})
        id_ = json.loads(r.readline())["conversation"]
        ask = json.loads(r.readline())
        r.close()
        d = self.call("GET", "/claude/conversations/" + id_)[1]
        self.assertEqual((d["running"], d["approvals"][0]["id"]), (True, ask["id"]))
        self.assertEqual(self.call("POST", "/claude/chat", {"text": "x", "mode": "work", "conversation": id_})[0], 409)
        self.call("POST", "/claude/approve", {"id": ask["id"], "allow": True})
        for _ in range(50):
            d = self.call("GET", "/claude/conversations/" + id_)[1]
            if not d["running"]:
                break
            time.sleep(0.1)
        self.assertEqual(d["messages"][-1]["text"], "ran")

    def test_automatic_starts_quick_and_can_hand_over_to_opus(self):
        self.chat("hi", mode="auto")
        self.assertIsNone(FakeClient.switched_to)
        events = self.chat("hard", mode="auto")
        self.assertEqual([o.model for o in FakeClient.seen], [claude_brain.MODELS["quick"]] * 2)
        self.assertEqual(FakeClient.switched_to, claude_brain.MODELS["work"])
        self.assertIn("model", [e["type"] for e in events])

    def test_a_manual_choice_is_never_switched(self):
        self.chat("hi", mode="quick")
        self.assertEqual(FakeClient.seen[0].mcp_servers, {})

    def test_monthly_limit(self):
        with mock.patch.object(claude_brain, "MONTHLY_LIMIT", 0.2):
            self.chat("hi")
            status, d = self.call("POST", "/claude/chat", {"text": "hi", "mode": "quick"})
        self.assertEqual(status, 503)
        self.assertIn("limit", d["error"])


if __name__ == "__main__":
    unittest.main()
