"""Voice tests: the real HTTP handling, with stand-ins for the speech models."""
import io
import json
import os
import sys
import tempfile
import threading
import types
import unittest
import urllib.error
import urllib.request
import wave
from http.server import ThreadingHTTPServer
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "voice_server"))
import gpu_server  # noqa: E402
import voice  # noqa: E402

if voice.sherpa_onnx is None:
    raise unittest.SkipTest("sherpa-onnx is not installed")


class Ears:
    def create_stream(self):
        return types.SimpleNamespace(accept_waveform=lambda rate, samples: setattr(self, "got", (rate, len(samples))),
                                     result=types.SimpleNamespace(text=" hey umbra "))

    def decode_stream(self, stream):
        pass


class Mouth:
    def generate(self, text, style):
        self.text = text
        return types.SimpleNamespace(samples=[0.0, 0.5, 2.0], sample_rate=24000)


class VoiceTest(unittest.TestCase):
    def setUp(self):
        self.ears, self.mouth = Ears(), Mouth()
        for target, name, value in ((voice, "_models", (self.ears, self.mouth, None)), (voice, "_problem", lambda: None),
                                    (voice, "_has_speech", lambda samples: bool(samples.any())),
                                    (voice.umbra_auth, "user_for", lambda t: "me" if t == "good" else None)):
            p = mock.patch.object(target, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), gpu_server.Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def post(self, path, data, token="good"):
        req = urllib.request.Request("http://127.0.0.1:%d%s" % (self.server.server_port, path), data=data,
                                     headers={"Authorization": "Bearer " + token})
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=10) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            with e:
                return e.code, e.read()

    def test_every_address_needs_a_session(self):
        for path in ("/voice/warm", "/voice/hear", "/voice/say"):
            self.assertEqual(self.post(path, b"{}", token="bad")[0], 401)

    def test_hear(self):
        self.assertEqual(json.loads(self.post("/voice/hear", b"\1\1" * 1600)[1]), {"text": "hey umbra"})
        self.assertEqual(self.ears.got, (16000, 1600))
        self.assertEqual(json.loads(self.post("/voice/hear", b"\0\0" * 1600)[1]), {"text": ""})

    def test_say(self):
        status, sound = self.post("/voice/say", json.dumps({"text": "**Hi**, see [this](https://a.b) or https://c.d"}).encode())
        self.assertEqual((status, self.mouth.text), (200, "Hi , see this or the link"))
        with wave.open(io.BytesIO(sound)) as w:
            self.assertEqual((w.getframerate(), w.getnframes()), (24000, 3))
            self.assertEqual(max(memoryview(w.readframes(3)).cast("h")), 29490)      # as loud as every other voice
        self.assertEqual(self.post("/voice/say", b'{"text": "..."}')[0], 400)
        self.assertEqual(self.post("/voice/say", b"nonsense")[0], 400)

    def test_missing_files_are_reported(self):
        with tempfile.TemporaryDirectory() as empty, mock.patch.object(voice, "FOLDER", empty), \
                mock.patch.object(voice, "_problem", REAL_PROBLEM):
            status, body = self.post("/voice/warm", b"")
        self.assertEqual(status, 503)
        self.assertIn("missing", json.loads(body)["error"])


REAL_PROBLEM = voice._problem

if __name__ == "__main__":
    unittest.main()
