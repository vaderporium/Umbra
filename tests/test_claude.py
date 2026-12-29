"""Claude chat tests: the real HTTP server and storage, with a scripted stand-in for the SDK client."""
import json
import os
import sqlite3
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
    asked = []
    total = 0.25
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
        FakeClient.asked.append(text)

    async def receive_response(self):
        reply = "hello"
        if self.text == "hard":
            await self.options.mcp_servers["umbra"][0].handler({})
        tools = {t.name: t.handler for t in self.options.mcp_servers.get("umbra", [])}
        for line in self.text.split("\n"):
            if line.startswith("start "):
                _, agent, wake, task = line.split(" ", 3)
                r = await tools["start_thread"]({"agent": agent, "title": task, "task": task, "continue_after": wake == "yes"})
                reply = r["content"][0]["text"]
        if self.text.startswith("run "):
            answer = await self.options.can_use_tool("Bash", {"command": self.text[4:]}, ToolPermissionContext())
            reply = "ran" if isinstance(answer, PermissionResultAllow) else "not run"
        if self.text.startswith("open "):
            for url in self.text.split()[1:]:
                answer = await self.options.can_use_tool("WebFetch", {"url": url}, ToolPermissionContext())
                reply = "opened" if isinstance(answer, PermissionResultAllow) else "not opened"
        subtype = "error_max_budget_usd" if self.text.startswith("costly") else "success"
        yield StreamEvent(uuid="u", session_id="s1",
                          event={"type": "content_block_delta", "delta": {"type": "text_delta", "text": reply}})
        yield ResultMessage(subtype=subtype, duration_ms=1, duration_api_ms=1, is_error=subtype != "success", num_turns=1,
                            session_id="s1", total_cost_usd=FakeClient.total)


class ClaudeTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        FakeClient.seen = []
        FakeClient.asked = []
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
        with mock.patch.object(FakeClient, "total", 0.4):      # the SDK's figure covers the whole conversation
            self.assertEqual(self.chat("again", conversation=id_)[-1]["spent"], 0.4)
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

    def wait_for(self, check):
        for _ in range(60):
            value = check()
            if value:
                return value
            time.sleep(0.05)
        self.fail("timed out")

    def threads(self):
        return self.call("GET", "/claude/threads")[1]["threads"]

    def main_chat(self):
        return [(m["role"], m["text"]) for m in self.call("GET", "/claude/conversations/main")[1]["messages"]]

    def test_main_chat_is_always_there_and_first(self):
        self.chat("side chat")
        self.assertEqual(self.call("GET", "/claude/conversations")[1]["conversations"][0]["id"], "main")

    def test_only_the_main_chat_can_start_threads(self):
        self.chat("hi", conversation="main")
        self.chat("hi", mode="auto")
        names = [[t.name for t in o.mcp_servers.get("umbra", [])] for o in FakeClient.seen]
        self.assertEqual(names, [["start_thread", "message_thread", "threads"], ["use_opus"]])

    def test_thread_uses_its_agent_type_and_reports_without_a_paid_turn(self):
        self.chat("start researcher no compare", conversation="main")
        self.wait_for(lambda: [t for t in self.threads() if t["state"] == "done"])
        self.wait_for(lambda: self.main_chat()[-1][0] == "thread")
        thread = FakeClient.seen[1]
        self.assertEqual(thread.tools, claude_brain.agents.READ_ONLY)
        self.assertNotIn("this is the main chat", str(thread.system_prompt).lower())
        time.sleep(0.2)
        self.assertEqual(len(FakeClient.seen), 2)
        self.assertIn("finished: compare", self.main_chat()[-1][1])
        self.chat("and now?", conversation="main")      # Claude reads the result here, once
        self.chat("thanks", conversation="main")
        self.assertIn("hello", FakeClient.asked[2])
        self.assertTrue(FakeClient.asked[2].endswith("The user says:\nand now?"))
        self.assertEqual(FakeClient.asked[3], "thanks")
        # The threads stay out of the list of chats.
        self.assertEqual([c["id"] for c in self.call("GET", "/claude/conversations")[1]["conversations"]], ["main"])

    def test_main_continues_by_itself_only_when_it_asked_to(self):
        self.chat("start coder yes build", conversation="main")
        self.wait_for(lambda: len(FakeClient.asked) == 3)
        self.assertIn("build", FakeClient.asked[2])
        self.wait_for(lambda: not self.call("GET", "/claude/conversations/main")[1]["running"])
        self.assertEqual([r for r, _ in self.main_chat()].count("user"), 1)

    def test_threads_over_the_limit_wait_their_turn(self):
        with mock.patch.object(claude_brain, "MAX_THREADS", 1):
            self.chat("start pc no run one\nstart pc no run two", conversation="main")
            self.wait_for(lambda: self.threads()[0]["approvals"] or self.threads()[1]["approvals"])
            states = {t["title"]: t["state"] for t in self.threads()}
            self.assertEqual(states, {"run one": "running", "run two": "waiting"})
            for title in ("run one", "run two"):
                id_ = next(t["id"] for t in self.threads() if t["title"] == title)
                ask = self.wait_for(lambda: self.call("GET", "/claude/conversations/" + id_)[1]["approvals"])
                self.call("POST", "/claude/approve", {"id": ask[0]["id"], "allow": True})
            self.wait_for(lambda: all(t["state"] == "done" for t in self.threads()))

    def test_a_waiting_thread_can_be_stopped(self):
        with mock.patch.object(claude_brain, "MAX_THREADS", 1):
            self.chat("start pc no run one\nstart pc yes run two", conversation="main")
            ids = {t["title"]: t["id"] for t in self.threads()}
            self.call("POST", "/claude/stop", {"conversation": ids["run two"]})
            self.assertEqual({t["title"]: t["state"] for t in self.threads()}["run two"], "stopped")
            ask = self.wait_for(lambda: self.call("GET", "/claude/conversations/" + ids["run one"])[1]["approvals"])
            self.call("POST", "/claude/approve", {"id": ask[0]["id"], "allow": True})
            self.wait_for(lambda: all(t["state"] != "running" for t in self.threads()))
        self.assertNotIn("run two", FakeClient.asked)

    def test_the_user_can_write_in_a_thread(self):
        self.chat("start coder no build", conversation="main")
        id_ = self.wait_for(lambda: [t for t in self.threads() if t["state"] == "done"])[0]["id"]
        self.wait_for(lambda: len(self.main_chat()) > 2)
        before = len(self.main_chat())
        self.assertEqual(self.said(self.chat("more", conversation=id_, mode="quick")), "hello")
        self.assertEqual((FakeClient.seen[-1].model, FakeClient.seen[-1].resume), (claude_brain.MODELS["work"], "s1"))
        self.assertEqual(len(self.main_chat()), before)

    def test_older_database_is_updated_and_cut_off_threads_are_closed(self):
        self.chat("start coder no build", conversation="main")
        self.wait_for(lambda: [t for t in self.threads() if t["state"] == "done"])
        claude_brain._query("UPDATE conversations SET state='running' WHERE agent='coder'")
        with mock.patch.object(claude_brain, "_opened", None):
            self.assertEqual(self.threads()[0]["state"], "stopped")
        old = tempfile.TemporaryDirectory()
        self.addCleanup(old.cleanup)
        db = sqlite3.connect(os.path.join(old.name, "umbra.db"))
        db.execute("CREATE TABLE conversations(id TEXT PRIMARY KEY, title TEXT, session TEXT, updated REAL)")
        db.execute("INSERT INTO conversations VALUES('a','old chat','s',1)")
        db.commit()
        db.close()
        with mock.patch.object(claude_brain, "DATA_DIR", old.name):
            d = self.call("GET", "/claude/conversations")[1]["conversations"]
        self.assertEqual([c["title"] for c in d], [claude_brain.MAIN_TITLE, "old chat"])

    def test_a_thread_that_reaches_its_limit_still_reports_what_it_has(self):
        self.chat("start researcher no costly search", conversation="main")
        self.wait_for(lambda: self.main_chat()[-1][0] == "thread")
        self.assertIn("may be incomplete.\nhello", self.main_chat()[-1][1])
        self.assertEqual((FakeClient.seen[-1].model, FakeClient.seen[-1].tools), (claude_brain.MODELS["quick"], []))
        self.assertEqual(self.chat("costly question")[-2]["type"], "error")      # an ordinary chat just stops

    def test_all_web_pages_of_one_job_can_be_allowed_at_once(self):
        with self.open("POST", "/claude/chat", {"text": "open a b c", "mode": "quick"}) as r:
            events = []
            for line in r:
                events.append(json.loads(line))
                if events[-1]["type"] == "approval":
                    self.assertTrue(events[-1]["web"])
                    self.call("POST", "/claude/approve", {"id": events[-1]["id"], "allow": True, "all_web": True})
        self.assertEqual(([e["type"] for e in events].count("approval"), self.said(events)), (1, "opened"))
        # Commands still ask, and so does the next job.
        self.assertIn("approval", [e["type"] for e in self.chat("open a", on_approval=False)])

    def test_monthly_limit(self):
        with mock.patch.object(claude_brain, "MONTHLY_LIMIT", 0.2):
            self.chat("hi")
            status, d = self.call("POST", "/claude/chat", {"text": "hi", "mode": "quick"})
        self.assertEqual(status, 503)
        self.assertIn("limit", d["error"])


if __name__ == "__main__":
    unittest.main()
