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
        self.text, self.style = text, style
        return types.SimpleNamespace(samples=[0.0, 0.5, 2.0], sample_rate=24000)


class VoiceTest(unittest.TestCase):
    def setUp(self):
        self.ears, self.mouth = Ears(), Mouth()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.ids = ["Gorm Kray", "Narrator"]
        os.mkdir(os.path.join(folder.name, "voices"))
        for level, id_ in enumerate(self.ids):          # a clip is recognised below by its loudness
            with wave.open(os.path.join(folder.name, "voices", id_ + ".wav"), "wb") as w:
                w.setparams((1, 2, 100, 0, "NONE", ""))
                w.writeframes(int(8192 * (level + 1)).to_bytes(2, "little") * 3000)
        for target, name, value in ((voice, "_models", (self.ears, self.mouth)), (voice, "_problem", lambda: None),
                                    (voice, "_styles", {}), (voice, "FOLDER", folder.name),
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

    def test_the_lead_word_is_cut_off(self):
        said = []

        def generate(text, style):
            said.append(text)
            tone = lambda seconds, level: [level] * int(24000 * seconds)        # noqa: E731
            lead = tone(.1, .5) + tone(.06, 0) + tone(.1, .5) + tone(.08, 0) if text.startswith("Okay. ") else []
            return types.SimpleNamespace(samples=lead + tone(.1, .25) + tone(.06, 0) + tone(.84, .25), sample_rate=24000)

        with mock.patch.object(self.mouth, "generate", generate):
            sound = self.post("/voice/say", b'{"text": "Hello"}')[1]
        self.assertEqual(said, ["Okay. Hello"])
        with wave.open(io.BytesIO(sound)) as w:
            self.assertAlmostEqual(w.getnframes() / 24000, 1.03, places=2)      # the word and 30 ms before it

    def test_choosing_a_voice(self):
        level = lambda: round(self.mouth.style.reference_audio[0] * 4)      # noqa: E731
        first = json.loads(self.post("/voice/voices", b"")[1])
        self.assertEqual((first["voices"], first["chosen"]), (self.ids, self.ids[0]))
        self.post("/voice/say", json.dumps({"text": "hi", "voice": self.ids[1]}).encode())      # only trying it
        self.assertEqual((level(), len(self.mouth.style.reference_audio)), (2, 2000))
        self.post("/voice/say", b'{"text": "hi"}')
        self.assertEqual(level(), 1)
        self.assertEqual(json.loads(self.post("/voice/voices", json.dumps({"choose": self.ids[1]}).encode())[1])["chosen"], self.ids[1])
        self.post("/voice/say", b'{"text": "hi"}')
        self.assertEqual(level(), 2)
        self.assertEqual(self.post("/voice/voices", b'{"choose": "../finch"}')[0], 400)
        self.assertEqual(self.post("/voice/voices", b'{"choose": ["x"]}')[0], 400)

    def test_missing_files_are_reported(self):
        with tempfile.TemporaryDirectory() as empty, mock.patch.object(voice, "FOLDER", empty), \
                mock.patch.object(voice, "_problem", REAL_PROBLEM):
            status, body = self.post("/voice/warm", b"")
        self.assertEqual(status, 503)
        self.assertIn("missing", json.loads(body)["error"])


REAL_PROBLEM = voice._problem

if __name__ == "__main__":
    unittest.main()
