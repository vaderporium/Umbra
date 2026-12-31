"""Umbra's ears and voice, both running on this PC's processor (sherpa-onnx, no cloud service).

Every address needs a signed-in Umbra session (see umbra_auth.py).

    POST /voice/warm                   -> {"ok": true}, after loading the models (slow the first time)
    POST /voice/hear  16 kHz mono 16-bit samples -> {"text": "..."}   empty when nobody spoke
    POST /voice/say   {"text": "...", "voice"?} -> audio/wav, in the chosen voice unless another one is named
    POST /voice/voices {"choose"?}     -> {"voices": [name], "chosen"}

Nothing that is said is saved here. The page decides what goes on to Claude (see call.js).

The speech model copies the voice of a short recording, including how lively it sounds. The voices to choose from
are the 16-bit wav files in FOLDER\\voices; without any, it uses the sample that comes with the model.

Run "python voice.py" once to download the models (about 580 MB) into FOLDER.
"""
import hashlib
import io
import json
import os
import re
import sys
import tarfile
import threading
import urllib.request
import wave

import umbra_auth

try:
    import numpy as np
    import sherpa_onnx
except ImportError:
    sherpa_onnx = None

FOLDER = os.path.join(os.path.dirname(umbra_auth.SESSION_FILE) or ".", "voice")
RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
EARS = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8"
MOUTH = "sherpa-onnx-pocket-tts-int8-2026-01-26"
VAD = "silero_vad.onnx"
DOWNLOADS = {       # name in FOLDER -> address, SHA-256
    EARS: (RELEASES + "asr-models/" + EARS + ".tar.bz2",
           "32138e576b4f074155bb3c51f3a7c242c741948b5fce2c6e670cfbf43ccd4775"),
    MOUTH: (RELEASES + "tts-models/" + MOUTH + ".tar.bz2",
            "f4da7c7bd465f7b91e89191487fe90504396a51d6f0bcf94d0787633e2657293"),
    VAD: (RELEASES + "asr-models/" + VAD,
          "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6")}
CLIP_SECONDS = 20
LEAD = "Okay. "
THREADS = 4
RATE = 16000
MAX_SECONDS = 30
MAX_CHARS = 600

_lock = threading.Lock()        # one job at a time: more would only slow each other down
_models = None
_styles = {}            # voice name -> settings for the speech model


def _in(folder, name):
    return os.path.join(FOLDER, folder, name)


def _problem():
    if sherpa_onnx is None:
        return "Umbra's voice isn't installed on devan-server. Run start_console.bat again."
    if not all(os.path.exists(os.path.join(FOLDER, name)) for name in DOWNLOADS):
        return "Umbra's voice files are missing on devan-server. Run start_console.bat again."
    return None


def _read_wav(path):
    with wave.open(path, "rb") as w:
        if w.getsampwidth() != 2:
            raise ValueError("%s must be a 16-bit wav file" % path)
        samples = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float32) / 32768
        return samples.reshape(-1, w.getnchannels()).mean(axis=1), w.getframerate()


def _load():
    global _models
    if _models is None:
        s = sherpa_onnx
        ears = s.OfflineRecognizer.from_transducer(
            encoder=_in(EARS, "encoder.int8.onnx"), decoder=_in(EARS, "decoder.int8.onnx"),
            joiner=_in(EARS, "joiner.int8.onnx"), tokens=_in(EARS, "tokens.txt"),
            num_threads=THREADS, model_type="nemo_transducer")
        mouth = s.OfflineTts(s.OfflineTtsConfig(model=s.OfflineTtsModelConfig(
            pocket=s.OfflineTtsPocketModelConfig(
                lm_flow=_in(MOUTH, "lm_flow.int8.onnx"), lm_main=_in(MOUTH, "lm_main.int8.onnx"),
                encoder=_in(MOUTH, "encoder.onnx"), decoder=_in(MOUTH, "decoder.int8.onnx"),
                text_conditioner=_in(MOUTH, "text_conditioner.onnx"), vocab_json=_in(MOUTH, "vocab.json"),
                token_scores_json=_in(MOUTH, "token_scores.json")),
            num_threads=THREADS)))
        _models = ears, mouth
    return _models


def voices():
    """The recordings in the voices folder, by file name without .wav."""
    try:
        return sorted(f[:-4] for f in os.listdir(os.path.join(FOLDER, "voices")) if f.lower().endswith(".wav"))
    except OSError:
        return []


def chosen():
    try:
        with open(os.path.join(FOLDER, "chosen.txt"), encoding="utf-8") as f:
            voice = f.read().strip()
    except OSError:
        voice = None
    there = voices()
    return voice if voice in there else (there or [None])[0]


def _style(voice):
    if voice not in _styles:
        style = sherpa_onnx.GenerationConfig()
        samples, rate = _read_wav(_in("voices", voice + ".wav") if voice else _in(MOUTH, "test_wavs/bria.wav"))
        style.reference_audio, style.reference_sample_rate = samples[:rate * CLIP_SECONDS], rate
        style.num_steps = 2
        _styles[voice] = style
    return _styles[voice]


def _has_speech(samples):
    """Whether someone speaks. Without this check the recognizer can invent words from noise."""
    vad = sherpa_onnx.VoiceActivityDetector(sherpa_onnx.VadModelConfig(
        silero_vad=sherpa_onnx.SileroVadModelConfig(model=os.path.join(FOLDER, VAD), min_speech_duration=0.1),
        sample_rate=RATE), MAX_SECONDS + 1)
    for i in range(0, len(samples) - 511, 512):
        vad.accept_waveform(samples[i:i + 512])
    vad.flush()
    return not vad.empty()


def hear(pcm):
    samples = np.frombuffer(pcm, "<i2").astype(np.float32) / 32768
    with _lock:
        ears = _load()[0]
        if not _has_speech(samples):
            return ""
        stream = ears.create_stream()
        stream.accept_waveform(RATE, samples)
        ears.decode_stream(stream)
        return stream.result.text.strip()


def speakable(text):
    """Leave out what sounds wrong when read aloud."""
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)        # [title](address)
    text = re.sub(r"https?://\S+", "the link", text)
    text = re.sub(r"[*#`_>|~]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def _cut_lead(samples, rate):
    """Drop the LEAD word: returns the rest, or None when there is no clear pause after it."""
    n = rate // 100                                             # 10 ms frames
    if len(samples) < n:
        return None
    rms = np.sqrt((samples[:len(samples) // n * n].reshape(-1, n) ** 2).mean(1))
    loud = rms > 0.05 * rms.max()
    if not loud.any():
        return None
    i = int(np.argmax(loud)) + 30                               # LEAD lasts at least 300 ms
    while i < min(150, len(loud)):                              # the pause must start within 1.5 s
        if loud[i]:
            i += 1
            continue
        end = i
        while end < len(loud) and not loud[end]:
            end += 1
        if end == len(loud):
            return None
        if end - i >= 5:                                        # 50 ms of quiet
            rest = samples[(end - 3) * n:].copy()
            rest[:n // 2] *= np.linspace(0, 1, n // 2, dtype=rest.dtype)
            return rest
        i = end
    return None


def say(text, voice=None):
    # The speech model swallows a soft first sound ("Hello" became "So"), so it says LEAD first, which is cut off.
    with _lock:
        mouth, style = _load()[1], _style(voice or chosen())
        audio = mouth.generate(LEAD + text, style)
        samples = _cut_lead(np.asarray(audio.samples, np.float32), audio.sample_rate)
        if samples is None:
            audio = mouth.generate(text, style)
            samples = np.asarray(audio.samples, np.float32)
    samples = samples * (0.9 / max(0.05, float(np.abs(samples).max(initial=0))))       # voices differ in loudness
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(audio.sample_rate)
        w.writeframes((samples * 32767).astype("<i2").tobytes())
    return out.getvalue()


def handle(handler, path):
    """Answer POST /voice/* requests. Returns False when the path isn't one of them."""
    if not path.startswith("/voice/"):
        return False
    if not umbra_auth.user_for(umbra_auth.token_from(handler)):
        handler._json(401, {"error": "not signed in"})
        return True
    problem = _problem()
    if problem:
        handler._json(503, {"error": problem})
        return True
    length = int(handler.headers.get("Content-Length") or 0)
    if length > RATE * 2 * MAX_SECONDS:
        handler.close_connection = True
        handler._json(413, {"error": "too long"})
        return True
    body = handler.rfile.read(max(0, length))
    if path == "/voice/warm":
        with _lock:
            _load()
            _style(chosen())
        handler._json(200, {"ok": True})
    elif path == "/voice/hear":
        handler._json(200, {"text": hear(body[:len(body) // 2 * 2])})
    elif path in ("/voice/say", "/voice/voices"):
        try:
            data = json.loads(body or b"{}")
        except ValueError:
            data = None
        voice = data.get("voice", data.get("choose")) if isinstance(data, dict) else None
        if not isinstance(data, dict) or (voice is not None and voice not in voices()):
            handler._json(400, {"error": "unknown voice or invalid JSON"})
            return True
        if path == "/voice/voices":
            if voice:
                with open(os.path.join(FOLDER, "chosen.txt"), "w", encoding="utf-8") as f:
                    f.write(voice)
            handler._json(200, {"voices": voices(), "chosen": chosen()})
            return True
        text = data.get("text")
        text = speakable(text)[:MAX_CHARS] if isinstance(text, str) else ""
        if not re.search(r"\w", text):
            handler._json(400, {"error": "nothing to say"})
            return True
        sound = say(text, voice)
        handler.send_response(200)
        handler._cors()
        handler.send_header("Content-Type", "audio/wav")
        handler.send_header("Cache-Control", "no-store")
        handler.send_header("Content-Length", str(len(sound)))
        handler.end_headers()
        handler.wfile.write(sound)
    else:
        handler._json(404, {"error": "not found"})
    return True


def download():
    """Fetch what is missing, and check each file as it was saved."""
    os.makedirs(os.path.join(FOLDER, "voices"), exist_ok=True)
    for name, (address, expected) in DOWNLOADS.items():
        target = os.path.join(FOLDER, name)
        if os.path.exists(target):
            continue
        print("Downloading %s ..." % name, flush=True)
        part = os.path.join(FOLDER, "download.part")
        with urllib.request.urlopen(address, timeout=60) as r, open(part, "wb") as f:
            while chunk := r.read(1 << 20):
                f.write(chunk)
        with open(part, "rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != expected:
                raise SystemExit("%s arrived damaged. Run this again." % name)
        if address.endswith(".tar.bz2"):
            unpacked = os.path.join(FOLDER, "unpacked")
            with tarfile.open(part) as t:
                t.extractall(unpacked, filter="data")
            os.replace(os.path.join(unpacked, name), target)
            os.remove(part)
        else:
            os.replace(part, target)


if __name__ == "__main__":
    if sherpa_onnx is None:
        sys.exit("sherpa-onnx is not installed")
    download()
