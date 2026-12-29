// A spoken conversation with Umbra: microphone -> devan-server (speech to text) -> Claude -> devan-server (voice).
//
// The microphone stays on until the call ends. On standby, what people say is turned into text on devan-server and
// then dropped, unless it starts with "hey Umbra". Only what is said to Umbra goes on to Claude.
//
// app.js supplies: post(path, body) -> Response from devan-server, ask(text, onText) -> a promise that ends with the
// reply, stopReply(), and show(state, note) for the call bar.

// If someone calls Umbra, returns what they say after that ("" for just "hey Umbra"), otherwise null. Speech
// recognition often mishears the name, so what it made of test recordings counts too: "Okay, umbrella",
// "Bookie umbra", "Hayumbra", "And hey, Umbra". During a conversation, "Stop, Umbra" is a normal sentence.
function afterWakePhrase(text, inConversation) {
    const patterns = [
        /^\W*(?:(?:and|but|so|oh|um|uh)\W+)?(?:hey|hay|hi|hello|okay|ok)\W+(?:umbrah?|umbrella|ombra|umber|umbro|ambra|embra)\b\W*/i,
        /^\W*(?:(?!pen)\w{1,3})?umbra\b\W*/i,          // "Umbra", "Heyumbra", "Tumbra"
    ];
    if (!inConversation) patterns.push(/^\W*(?!(?:good)?bye\b)\w+\W+umbra\b\W*/i);     // any one word before the exact name
    for (const p of patterns) {
        const found = text.match(p);
        if (found) return text.slice(found[0].length);
    }
    return null;
}

function createCall({ post, ask, stopReply, show }) {
    const RATE = 16000;                 // what the speech recognition expects
    const PAUSE = 0.9;                  // seconds of silence that end a sentence
    const LONGEST = 28;                 // seconds; the server takes 30
    const AWAKE_MS = 30000;             // how long Umbra keeps listening without "hey Umbra"
    const GOODBYE = /^\W*(?:good ?bye|bye|bye bye|that's all|that is all|stop listening|go to sleep)(?:\W+umbra)?\W*$/i;

    let on = false, state = "off";
    let input = null, output = null, stream = null, screenLock = null;
    let awakeUntil = 0;
    let waiting = [];                   // said while Umbra was still working on the last thing
    let answering = false;
    let dismissed = false;              // the user said goodbye while Umbra was still working
    let speech = null;                  // the reply being spoken

    function setState(next, note) { state = next; show(next, note || ""); }

    function settle() {
        if (!on) return;
        if (speech && speech.playing) setState("speaking");
        else if (answering) setState("thinking");
        else setState(Date.now() < awakeUntil ? "listening" : "standby");
    }

    // Whether something said now is meant for Umbra without "hey Umbra" in front.
    function inConversation() {
        return Date.now() < awakeUntil || (!dismissed && (answering || !!(speech && speech.playing && speech.inConversation)));
    }

    // --- Speaking ---
    // Sentences are fetched one after the other, only a few seconds ahead, so an interruption wastes little work.
    function startSpeech() {
        const s = { rest: "", said: "", chain: Promise.resolve(), playing: 0, sources: new Set(), next: 0, cancelled: false,
            inConversation: Date.now() < awakeUntil };
        const queue = text => {
            if (!/[\p{L}\p{N}]/u.test(text)) return;
            s.said += " " + text;
            s.chain = s.chain.then(async () => {
                while (!s.cancelled && s.next - output.currentTime > 6) await new Promise(r => setTimeout(r, 200));
                if (s.cancelled) return;
                const buffer = await output.decodeAudioData(await (await post("/voice/say", { text })).arrayBuffer());
                if (s.cancelled) return;
                const source = output.createBufferSource();
                source.buffer = buffer;
                source.connect(output.destination);
                s.next = Math.max(output.currentTime + 0.05, s.next);
                source.start(s.next);
                s.next += buffer.duration + 0.12;
                s.playing++;
                s.sources.add(source);
                source.onended = () => { s.playing--; s.sources.delete(source); if (!s.cancelled) finished(s); };
                settle();
            }).catch(e => { if (!s.cancelled) show(state, e.message); });
        };
        s.add = text => {
            s.rest += text;
            // A long first sentence starts sooner when its first part is spoken by itself.
            const start = !s.said && s.rest.length > 80 && s.rest.match(/^[^.!?:;\n]{25,}?,\s/);
            if (start) { queue(start[0].trim()); s.rest = s.rest.slice(start[0].length); }
            for (;;) {
                const end = s.rest.search(/[.!?:;]["')\]]*\s|\n/);
                if (end < 0) break;
                const cut = end + s.rest.slice(end).match(/^\S*\s/)[0].length;
                queue(s.rest.slice(0, cut).trim());
                s.rest = s.rest.slice(cut);
            }
            for (; s.rest.length > 500;) { queue(s.rest.slice(0, 500)); s.rest = s.rest.slice(500); }
        };
        s.end = () => { queue(s.rest.trim()); s.rest = ""; return s.chain; };
        s.cancel = () => { s.cancelled = true; s.sources.forEach(x => { x.onended = null; x.stop(); }); s.sources.clear(); s.playing = 0; };
        return s;
    }

    function finished(s) {
        // Something said on standby, like a goodbye or a thread's result, must not open the microphone to Claude.
        if (s === speech && !s.playing && s.inConversation) awakeUntil = Math.max(awakeUntil, Date.now() + AWAKE_MS);
        settle();
    }

    async function speak(text) {
        if (!on) return;
        if (speech && !speech.playing && !answering) speech = null;
        const s = speech || (speech = startSpeech());
        s.add(text + "\n");
        await s.end();
    }

    // --- Answering ---
    async function answer(text) {
        waiting.push(text);
        if (answering) return;
        answering = true;
        try {
            while (on && waiting.length) {
                const said = waiting.join(" ");
                waiting = [];
                if (speech) speech.cancel();
                const mine = speech = startSpeech();
                settle();
                try {
                    await ask(said, part => { if (on && !mine.cancelled) mine.add(part); });
                } catch (e) {
                    if (on && !mine.cancelled) mine.add("That didn't work. " + e.message);
                }
                if (on && !mine.cancelled) await mine.end();
            }
        } finally {
            answering = false;
            if (!dismissed) awakeUntil = Date.now() + AWAKE_MS;
            settle();
        }
    }

    // Loudspeakers can leak into the microphone. Umbra's own words are not something the user said.
    function isEcho(text) {
        if (!speech) return false;
        const words = t => t.toLowerCase().match(/[\p{L}\p{N}']+/gu) || [];
        const heard = words(text), said = new Set(words(speech.said));
        return heard.length >= 3 && heard.filter(w => said.has(w)).length / heard.length > 0.8;
    }

    async function heard(samples, rate, duringSpeech, meant) {
        let text;
        try {
            text = (await (await post("/voice/hear", await toPcm(samples, rate))).json()).text;
        } catch (e) {
            if (on) { resumeSpeech(); show(state, e.message); }
            return;
        }
        if (!on) return;
        if (!text || (duringSpeech && isEcho(text))) { resumeSpeech(); return; }
        const called = afterWakePhrase(text, meant), wake = called !== null;
        if (wake) text = called;
        else if (!meant) { resumeSpeech(); return; }       // said to someone else
        if (speech && (duringSpeech || !answering)) speech.cancel();
        resumeSpeech();
        if (duringSpeech && answering) stopReply();
        if (GOODBYE.test(text)) {
            waiting = [];
            awakeUntil = 0;
            dismissed = true;
            if (answering) stopReply();
            speech = null;
            await speak("Okay. Say hey Umbra when you need me.");
            return;
        }
        awakeUntil = Date.now() + AWAKE_MS;
        dismissed = false;
        if (/[\p{L}\p{N}]/u.test(text)) answer(text.trim());
        else if (wake) speak("Yes?");
    }

    function resumeSpeech() { if (output && output.state === "suspended") output.resume().catch(() => {}); settle(); }

    // --- Listening ---
    async function toPcm(samples, rate) {
        const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(samples.length * RATE / rate)), RATE);
        const buffer = offline.createBuffer(1, samples.length, rate);
        buffer.copyToChannel(samples, 0);
        const source = offline.createBufferSource();
        source.buffer = buffer;
        source.connect(offline.destination);
        source.start();
        const data = (await offline.startRendering()).getChannelData(0);
        const pcm = new Int16Array(data.length);
        for (let i = 0; i < data.length; i++) pcm[i] = Math.max(-1, Math.min(1, data[i])) * 32767;
        return pcm.buffer;
    }

    // Cuts the sound into sentences by loudness, measured against the noise in the room.
    function createCutter(rate) {
        let floor = 0.004, loud = 0, quiet = 0, talking = false, during = false, meant = false, kept = [], length = 0;
        return block => {
            let sum = 0;
            for (const x of block) sum += x * x;
            const level = Math.sqrt(sum / block.length), seconds = block.length / rate;
            const speaking = !!(speech && speech.playing);
            const isLoud = level > Math.max(speaking && !talking ? 0.03 : 0.01, floor * 3);
            if (!talking) floor += (level - floor) * (level < floor ? 0.2 : 0.01);
            kept.push(block);
            length += block.length;
            if (!talking) {
                while (length - kept[0].length > rate * 0.5) length -= kept.shift().length;       // keep the start of the word
                loud = isLoud ? loud + seconds : 0;
                if (loud < (speaking ? 0.25 : 0.08)) return;
                talking = true;
                quiet = 0;
                during = speaking;
                meant = inConversation();
                if (speaking) output.suspend().catch(() => {});       // hush while the user talks
                return;
            }
            quiet = isLoud ? 0 : quiet + seconds;
            if (quiet < PAUSE && length < LONGEST * rate) return;
            const samples = new Float32Array(length);
            let at = 0;
            for (const b of kept) { samples.set(b, at); at += b.length; }
            talking = false; loud = 0; kept = []; length = 0;
            heard(samples, rate, during, meant);
        };
    }

    const WORKLET = `registerProcessor("umbra-mic", class extends AudioWorkletProcessor {
        constructor() { super(); this.block = new Float32Array(1024); this.at = 0; }
        process(inputs) {
            const samples = inputs[0][0];
            if (samples) for (const x of samples) {
                this.block[this.at++] = x;
                if (this.at === 1024) { this.port.postMessage(this.block); this.block = new Float32Array(1024); this.at = 0; }
            }
            return true;
        }
    });`;

    async function openMicrophone() {
        stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
        const address = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
        await input.audioWorklet.addModule(address);
        URL.revokeObjectURL(address);
        const mic = new AudioWorkletNode(input, "umbra-mic", { numberOfOutputs: 0 });
        const cut = createCutter(input.sampleRate);
        mic.port.onmessage = e => { if (on) cut(e.data); };
        input.createMediaStreamSource(stream).connect(mic);
        stream.getAudioTracks()[0].onended = () => { if (on) stop("The microphone was taken away. Tap Call to start again."); };
    }

    async function keepScreenOn() {
        try { screenLock = await navigator.wakeLock.request("screen"); } catch (_) { /* not supported, or battery saver */ }
    }

    async function start() {
        if (on) return;
        on = true;
        dismissed = false;
        setState("starting");
        // Made before the first "await": iPhones only allow sound that starts with a tap.
        input = new AudioContext();
        output = new AudioContext();
        output.resume();
        try {
            await openMicrophone();
            await post("/voice/warm");
        } catch (e) {
            stop(e.name === "NotAllowedError" ? "Umbra needs the microphone. Allow it for this site and tap Call again." : e.message);
            return;
        }
        if (!on) return;
        keepScreenOn();
        awakeUntil = Date.now() + AWAKE_MS;
        settle();
        await speak("I'm listening.");
    }

    function stop(note) {
        const busy = answering;
        on = false;
        if (speech) speech.cancel();
        speech = null;
        waiting = [];
        if (stream) stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
        [input, output].forEach(c => c && c.state !== "closed" && c.close().catch(() => {}));
        if (screenLock) screenLock.release().catch(() => {});
        stream = input = output = screenLock = null;
        setState("off", note);
        if (busy) stopReply();
    }

    document.addEventListener("visibilitychange", () => {
        if (!on || document.hidden) return;
        if (input) input.resume().catch(() => {});
        if (output) output.resume().catch(() => {});
        keepScreenOn();
    });
    setInterval(() => { if (on && state === "listening") settle(); }, 1000);

    return { start, stop, speak, get on() { return on; } };
}
