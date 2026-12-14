(() => {
    // Fallback config if app.config.js is not present
    const CONFIG = window.APP_CONFIG || {
        GITHUB_CLIENT_ID: "Ov23ctG02H1FYhgbn0QY",
        REDIRECT_URI: "https://umbra.vaderporium.com/callback",
        OLLAMA_HOST: "https://devan-server.tail56690d.ts.net",
        DEFAULT_MODEL: "gemma4:e2b",
        VOICE_HOST: "https://devan-server.tail56690d.ts.net:8443"  // Finch voice server (voice_server/); empty = browser voice only
    };

    // DOM Elements
    const loginModal = document.getElementById("login-modal");
    const appInterface = document.getElementById("app-interface");
    const githubLoginBtn = document.getElementById("github-login-btn");
    const logoutBtn = document.getElementById("logout-btn");
    const micToggleBtn = document.getElementById("mic-toggle-btn");
    const stopTtsBtn = document.getElementById("stop-tts-btn");
    const statusText = document.getElementById("status-text");
    const interimTranscriptEl = document.getElementById("interim-transcript");
    const chatLog = document.getElementById("chat-log");
    const manualForm = document.getElementById("manual-form");
    const manualInput = document.getElementById("manual-input");
    const ollamaHostInput = document.getElementById("ollama-host-input");
    const saveHostBtn = document.getElementById("save-host-btn");
    const modelSelect = document.getElementById("model-select");

    // State
    let isAlwaysListening = false;
    let isSpeaking = false;
    let isProcessing = false;
    let recognition = null;
    let conversationHistory = [];
    let savedHost = localStorage.getItem("umbra_ollama_host");
    // Drop the old, unreachable default (GitHub Pages can't serve Ollama)
    if (savedHost && savedHost.includes("umbra.vaderporium.com")) {
        localStorage.removeItem("umbra_ollama_host");
        savedHost = null;
    }
    let ollamaHost = (savedHost || CONFIG.OLLAMA_HOST).replace(/\/api\/.*$/, "").replace(/\/+$/, "");

    // --- 1. GitHub OAuth Flow ---
    function initAuth() {
        const urlParams = new URLSearchParams(window.location.search);
        const code = urlParams.get("code");
        const returnedState = urlParams.get("state");
        const savedState = sessionStorage.getItem("github_oauth_state");

        if (code) {
            if (savedState && returnedState !== savedState) {
                alert("OAuth state mismatch. Please try signing in again.");
                window.history.replaceState({}, document.title, "/");
                showLogin();
                return;
            }
            // Store session token marker locally
            localStorage.setItem("umbra_gh_session", JSON.stringify({
                authenticated: true,
                code: code,
                timestamp: Date.now()
            }));
            window.history.replaceState({}, document.title, "/");
            showApp();
            return;
        }

        const existingSession = localStorage.getItem("umbra_gh_session");
        if (existingSession) {
            showApp();
        } else {
            showLogin();
        }
    }

    function startGitHubOAuth() {
        const state = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2);
        sessionStorage.setItem("github_oauth_state", state);
        const authUrl = new URL("https://github.com/login/oauth/authorize");
        authUrl.searchParams.set("client_id", CONFIG.GITHUB_CLIENT_ID);
        authUrl.searchParams.set("redirect_uri", CONFIG.REDIRECT_URI);
        authUrl.searchParams.set("scope", "read:user");
        authUrl.searchParams.set("state", state);
        window.location.href = authUrl.toString();
    }

    function logout() {
        stopListening();
        window.speechSynthesis.cancel();
        localStorage.removeItem("umbra_gh_session");
        showLogin();
    }

    function showLogin() {
        loginModal.classList.remove("hidden");
        appInterface.classList.add("hidden");
    }

    function showApp() {
        loginModal.classList.add("hidden");
        appInterface.classList.remove("hidden");
        ollamaHostInput.value = ollamaHost;
        fetchOllamaModels();
        initSpeechRecognition();
    }

    // --- 2. Ollama Integration ---
    async function fetchOllamaModels() {
        try {
            const res = await fetch(`${ollamaHost}/api/tags`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            if (data.models && data.models.length > 0) {
                modelSelect.innerHTML = "";
                data.models.forEach(m => {
                    const opt = document.createElement("option");
                    opt.value = m.name;
                    opt.textContent = m.name;
                    if (m.name === CONFIG.DEFAULT_MODEL) opt.selected = true;
                    modelSelect.appendChild(opt);
                });
                appendSystemMessage(`Connected to Ollama (${data.models.length} models available).`);
            }
        } catch (err) {
            appendSystemMessage(`Could not reach Ollama at ${ollamaHost}. Check CORS (OLLAMA_ORIGINS) and host URL.`);
        }
    }

    async function sendToOllama(userText) {
        if (!userText.trim() || isProcessing) return;
        isProcessing = true;
        appendMessage("user", userText);
        conversationHistory.push({ role: "user", content: userText });

        setStatus("Thinking...", "");
        const assistantMsgEl = appendMessage("assistant", "...");
        let fullReply = "";

        try {
            const response = await fetch(`${ollamaHost}/api/chat`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    model: modelSelect.value || CONFIG.DEFAULT_MODEL,
                    messages: conversationHistory,
                    stream: true
                })
            });

            if (!response.ok) throw new Error(`Ollama API error: ${response.status}`);

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            assistantMsgEl.textContent = "";

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = decoder.decode(value, { stream: true });
                const lines = chunk.split("\n").filter(Boolean);
                for (const line of lines) {
                    try {
                        const parsed = JSON.parse(line);
                        if (parsed.message && parsed.message.content) {
                            fullReply += parsed.message.content;
                            assistantMsgEl.textContent = fullReply;
                            chatLog.scrollTop = chatLog.scrollHeight;
                        }
                    } catch (_) {
                        // Ignore partial JSON chunks
                    }
                }
            }

            conversationHistory.push({ role: "assistant", content: fullReply });
            speakText(fullReply);

        } catch (err) {
            assistantMsgEl.textContent = `Error: ${err.message}`;
            setStatus(isAlwaysListening ? "Listening..." : "Idle", isAlwaysListening ? "listening" : "");
        } finally {
            isProcessing = false;
        }
    }

    // --- 3. Always-Listening Web Speech API ---
    function initSpeechRecognition() {
        const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRecognition) {
            appendSystemMessage("SpeechRecognition API is not supported in this browser. Use Chrome, Edge, or Safari.");
            micToggleBtn.disabled = true;
            return;
        }

        recognition = new SpeechRecognition();
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.lang = "en-US";

        recognition.onstart = () => {
            if (!isSpeaking && !isProcessing) {
                setStatus("Listening (Always-On)...", "listening");
            }
        };

        recognition.onresult = (event) => {
            if (isSpeaking) return; // Prevent self-triggering during TTS playback

            let interim = "";
            let finalTranscript = "";

            for (let i = event.resultIndex; i < event.results.length; i++) {
                const transcript = event.results[i][0].transcript;
                if (event.results[i].isFinal) {
                    finalTranscript += transcript;
                } else {
                    interim += transcript;
                }
            }

            interimTranscriptEl.textContent = interim;

            if (finalTranscript.trim()) {
                interimTranscriptEl.textContent = "";
                sendToOllama(finalTranscript.trim());
            }
        };

        recognition.onerror = (event) => {
            if (event.error === "not-allowed") {
                isAlwaysListening = false;
                setStatus("Microphone Permission Denied", "");
                appendSystemMessage("Please allow microphone permissions in your browser settings.");
            }
        };

        // Auto-restart loop for continuous always-listening behavior
        recognition.onend = () => {
            if (isAlwaysListening && !isSpeaking) {
                try {
                    recognition.start();
                } catch (_) {}
            } else if (!isAlwaysListening) {
                setStatus("Tap Mic to Start Always-Listening", "");
            }
        };
    }

    function startListening() {
        if (!recognition) return;
        isAlwaysListening = true;
        try {
            recognition.start();
            setStatus("Listening (Always-On)...", "listening");
        } catch (_) {}
    }

    function stopListening() {
        isAlwaysListening = false;
        if (recognition) {
            try {
                recognition.stop();
            } catch (_) {}
        }
        interimTranscriptEl.textContent = "";
        setStatus("Tap Mic to Start Always-Listening", "");
    }

    // --- 4. Text-to-Speech (TTS) ---
    // iOS Safari only plays speech after a speak() call made inside a tap,
    // so the first tap on the mic or Send "unlocks" it with a silent utterance.
    let ttsUnlocked = false;
    function unlockTTS() {
        if (ttsUnlocked || !("speechSynthesis" in window)) return;
        const u = new SpeechSynthesisUtterance(" ");
        u.volume = 0;
        window.speechSynthesis.speak(u);
        ttsUnlocked = true;
    }

    function pickVoice() {
        const voices = window.speechSynthesis.getVoices();
        return voices.find(v => /en[-_]US/i.test(v.lang) && v.localService) ||
               voices.find(v => /^en/i.test(v.lang)) || null;
    }

    // Split long replies: Chrome stops long utterances after ~15 seconds.
    function chunkText(text) {
        const parts = text.replace(/\s+/g, " ").match(/[^.!?]+[.!?]*\s*/g) || [text];
        const chunks = [];
        let cur = "";
        for (const p of parts) {
            if ((cur + p).length > 220 && cur) { chunks.push(cur.trim()); cur = ""; }
            cur += p;
        }
        if (cur.trim()) chunks.push(cur.trim());
        return chunks;
    }

    function finishSpeaking() {
        isSpeaking = false;
        wave.stop();
        if (isAlwaysListening) {
            setStatus("Listening (Always-On)...", "listening");
            try { recognition.start(); } catch (_) {}
        } else {
            setStatus("Tap Mic to Start Always-Listening", "");
        }
    }

    // --- Finch voice (Chatterbox server on the PC), browser voice as fallback ---
    const VOICE_HOST = (CONFIG.VOICE_HOST || "").replace(/\/+$/, "");
    let audioCtx = null, analyser = null, currentSource = null;
    let finchOk = null, finchCheckedAt = 0, speakToken = 0;

    function unlockAudio() {
        try {
            if (!audioCtx) {
                audioCtx = new (window.AudioContext || window.webkitAudioContext)();
                analyser = audioCtx.createAnalyser();
                analyser.fftSize = 128;
                analyser.connect(audioCtx.destination);
            }
            if (audioCtx.state === "suspended") audioCtx.resume();
            const b = audioCtx.createBuffer(1, 1, 22050);   // silent tick unlocks iOS audio
            const s = audioCtx.createBufferSource();
            s.buffer = b; s.connect(audioCtx.destination); s.start(0);
        } catch (_) {}
    }

    async function checkFinch() {
        if (!VOICE_HOST) return false;
        if (finchOk !== null && Date.now() - finchCheckedAt < 60000) return finchOk;
        finchCheckedAt = Date.now();
        try {
            const ctl = new AbortController();
            const t = setTimeout(() => ctl.abort(), 3000);
            const r = await fetch(`${VOICE_HOST}/health`, { signal: ctl.signal });
            clearTimeout(t);
            const j = await r.json();
            finchOk = !!(j.ok && j.ready);
        } catch (_) {
            finchOk = false;
        }
        return finchOk;
    }

    async function fetchFinch(text) {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 45000);
        try {
            const r = await fetch(`${VOICE_HOST}/tts`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ text }),
                signal: ctl.signal
            });
            if (!r.ok) throw new Error(`voice server ${r.status}`);
            const data = await r.arrayBuffer();
            return await new Promise((res, rej) => audioCtx.decodeAudioData(data, res, rej));
        } finally {
            clearTimeout(t);
        }
    }

    function playBuffer(buf) {
        return new Promise((resolve) => {
            const src = audioCtx.createBufferSource();
            src.buffer = buf;
            src.connect(analyser);
            src.onended = () => { if (currentSource === src) currentSource = null; resolve(); };
            currentSource = src;
            src.start(0);
        });
    }

    function stopAllSpeech() {
        speakToken++;
        window.speechSynthesis.cancel();
        if (currentSource) { try { currentSource.stop(); } catch (_) {} currentSource = null; }
    }

    // Browser voice for the chunks Finch couldn't do.
    function speakBrowser(chunks, token) {
        if (!("speechSynthesis" in window)) { finishSpeaking(); return; }
        const voice = pickVoice();
        let i = 0;
        const next = () => {
            if (token !== speakToken || !isSpeaking) return;
            if (i >= chunks.length) { finishSpeaking(); return; }
            const u = new SpeechSynthesisUtterance(chunks[i++]);
            if (voice) u.voice = voice;
            u.rate = 1.02; u.pitch = 1.0; u.volume = 1.0;
            u.onboundary = () => wave.kick();
            u.onend = next;
            u.onerror = (e) => {
                if (e.error !== "interrupted" && e.error !== "canceled") {
                    appendSystemMessage(`Speech error: ${e.error}`);
                }
                finishSpeaking();
            };
            window.speechSynthesis.speak(u);
        };
        next();
    }

    async function speakFinch(chunks, token) {
        // Voice the next sentence while the current one plays.
        const pending = chunks.map(() => null);
        const want = (i) => {
            if (i < chunks.length && !pending[i]) pending[i] = fetchFinch(chunks[i]);
            return pending[i];
        };
        setStatus("Finch is finding the words...", "speaking");
        for (let i = 0; i < chunks.length; i++) {
            let buf;
            try {
                buf = await want(i);
            } catch (e) {
                if (token !== speakToken) return;
                finchOk = false; finchCheckedAt = Date.now();
                appendSystemMessage("Finch voice unavailable, using the browser voice.");
                wave.useAnalyser(null);
                speakBrowser(chunks.slice(i), token);
                return;
            }
            if (token !== speakToken) return;
            want(i + 1);
            setStatus("Speaking...", "speaking");
            await playBuffer(buf);
            if (token !== speakToken) return;
        }
        finishSpeaking();
    }

    async function speakText(text) {
        if (!text.trim()) return;
        stopAllSpeech();
        const token = speakToken;
        isSpeaking = true;
        setStatus("Speaking...", "speaking");

        // Release the mic first: on iPhone, speech played while the mic is open
        // is routed to the quiet earpiece or muted entirely.
        if (recognition && isAlwaysListening) {
            try { recognition.abort(); } catch (_) {}
        }

        const chunks = chunkText(text);
        const useFinch = audioCtx && await checkFinch();
        if (token !== speakToken) return;
        if (useFinch) {
            if (audioCtx.state === "suspended") { try { await audioCtx.resume(); } catch (_) {} }
            wave.useAnalyser(analyser);
            wave.start();
            speakFinch(chunks, token);
        } else {
            wave.useAnalyser(null);
            wave.start();
            setTimeout(() => speakBrowser(chunks, token), 350);   // let the mic close first
        }
    }

    // --- Speaking wave visualizer ---
    // Browsers don't expose the speech audio itself, so the wave is driven by
    // word timing from the speech engine plus a gentle idle motion.
    const wave = (() => {
        const canvas = document.getElementById("tts-wave");
        const ctx = canvas ? canvas.getContext("2d") : null;
        let running = false, energy = 0, t = 0, raf = 0;
        let an = null, freq = null;
        const BARS = 32;
        const levels = new Array(BARS).fill(0);

        function resize() {
            if (!canvas) return;
            const dpr = window.devicePixelRatio || 1;
            canvas.width = canvas.clientWidth * dpr;
            canvas.height = canvas.clientHeight * dpr;
        }
        window.addEventListener("resize", resize);

        function frame() {
            if (!ctx) return;
            const w = canvas.width, h = canvas.height;
            ctx.clearRect(0, 0, w, h);
            t += 0.08;
            energy *= 0.93;
            if (an) an.getByteFrequencyData(freq);
            const gap = w / BARS;
            const barW = gap * 0.55;
            const color = getComputedStyle(document.documentElement)
                .getPropertyValue("--status-speaking").trim() || "#60a5fa";
            ctx.fillStyle = color;
            for (let b = 0; b < BARS; b++) {
                const center = 1 - Math.abs(b - BARS / 2) / (BARS / 2);
                const wobble = (Math.sin(t * 1.7 + b * 0.55) + Math.sin(t * 2.9 + b * 1.3)) * 0.25 + 0.5;
                let target;
                if (!running) {
                    target = 0;
                } else if (an) {
                    // real audio: mirror the spectrum outward from the centre
                    const k = Math.min(freq.length - 1, Math.floor(Math.abs(b - BARS / 2) * 1.4) + 1);
                    target = Math.max(0.05, Math.pow(freq[k] / 255, 1.3)) * (0.45 + 0.55 * center);
                } else {
                    target = (0.12 + energy * wobble) * (0.35 + 0.65 * center);
                }
                levels[b] += (target - levels[b]) * 0.25;
                const bh = Math.max(2, levels[b] * h);
                const x = b * gap + (gap - barW) / 2;
                ctx.globalAlpha = 0.85;
                ctx.fillRect(x, (h - bh) / 2, barW, bh);
            }
            if (running || levels.some(l => l > 0.01)) {
                raf = requestAnimationFrame(frame);
            } else {
                canvas.classList.remove("active");
                raf = 0;
            }
        }

        return {
            start() {
                if (!canvas) return;
                running = true;
                energy = 0.6;
                canvas.classList.add("active");
                resize();
                if (!raf) raf = requestAnimationFrame(frame);
            },
            kick() { energy = Math.min(1, energy + 0.55); },
            useAnalyser(node) { an = node; freq = node ? new Uint8Array(node.frequencyBinCount) : null; },
            stop() { running = false; }
        };
    })();

    // --- GPU status panel (from the voice server's GET /gpu, i.e. nvidia-smi on the PC) ---
    const gpu = (() => {
        const panel = document.getElementById("gpu-panel");
        const toggle = document.getElementById("gpu-toggle-btn");
        const canvas = document.getElementById("gpu-graph");
        if (!panel || !canvas) return {};
        const el = (id) => document.getElementById(id);
        const POLL_MS = 2000, POINTS = 90;            // 90 x 2 s = 3 minutes
        const hist = [];
        let timer = 0, failures = 0;

        let shown = true;
        try { shown = localStorage.getItem("umbra_gpu_panel") !== "off"; } catch (_) {}
        panel.classList.toggle("hidden", !shown);

        toggle && toggle.addEventListener("click", () => {
            shown = !shown;
            panel.classList.toggle("hidden", !shown);
            try { localStorage.setItem("umbra_gpu_panel", shown ? "on" : "off"); } catch (_) {}
            if (shown) { draw(); poll(); }
        });

        function setVal(id, text, level) {
            const n = el(id);
            n.textContent = text;
            n.classList.toggle("warn", level === 1);
            n.classList.toggle("hot", level === 2);
        }

        function setState(text, cls) {
            const s = el("gpu-state");
            s.textContent = text;
            s.className = "gpu-state" + (cls ? " " + cls : "");
        }

        function show(g) {
            el("gpu-name").textContent = (g.name || "GPU").replace(/^NVIDIA\s+(GeForce\s+)?/i, "");
            setVal("gpu-util", g.util == null ? "--" : `${Math.round(g.util)}%`);
            if (g.mem_used != null && g.mem_total) {
                const pct = g.mem_used / g.mem_total * 100;
                setVal("gpu-mem", `${(g.mem_used / 1024).toFixed(1)}/${(g.mem_total / 1024).toFixed(0)} GB`,
                       pct > 95 ? 2 : pct > 85 ? 1 : 0);
            } else setVal("gpu-mem", "--");
            setVal("gpu-temp", g.temp == null ? "--" : `${Math.round(g.temp)}°C`,
                   g.temp >= 83 ? 2 : g.temp >= 75 ? 1 : 0);
            setVal("gpu-power", g.power == null ? "--" : `${Math.round(g.power)} W`);
            setVal("gpu-fan", g.fan == null ? "--" : `${Math.round(g.fan)}%`);
        }

        function resize() {
            const dpr = window.devicePixelRatio || 1;
            canvas.width = Math.max(1, canvas.clientWidth * dpr);
            canvas.height = Math.max(1, canvas.clientHeight * dpr);
        }
        window.addEventListener("resize", () => { resize(); draw(); });

        function cssVar(name, fallback) {
            return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
        }

        function draw() {
            if (!shown) return;
            if (canvas.width !== Math.round(canvas.clientWidth * (window.devicePixelRatio || 1))) resize();
            const ctx = canvas.getContext("2d");
            const w = canvas.width, h = canvas.height, dpr = window.devicePixelRatio || 1;
            ctx.clearRect(0, 0, w, h);
            // grid at 25/50/75 %
            ctx.strokeStyle = cssVar("--border-color", "#2f3545");
            ctx.lineWidth = 1;
            for (const f of [0.25, 0.5, 0.75]) {
                ctx.beginPath(); ctx.moveTo(0, h * f); ctx.lineTo(w, h * f); ctx.stroke();
            }
            const line = (pick, color) => {
                ctx.strokeStyle = color;
                ctx.lineWidth = 1.6 * dpr;
                ctx.beginPath();
                let started = false;
                hist.forEach((p, i) => {
                    const v = pick(p);
                    if (v == null || isNaN(v)) { started = false; return; }
                    const x = w - (hist.length - 1 - i) * (w / (POINTS - 1));
                    const y = h - Math.max(0, Math.min(100, v)) / 100 * (h - 2 * dpr) - dpr;
                    if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
                });
                ctx.stroke();
            };
            line(p => p.temp == null ? null : (p.temp - 30) / 60 * 100, cssVar("--gpu-temp", "#f87171"));
            line(p => p.mem, cssVar("--gpu-mem", "#60a5fa"));
            line(p => p.util, cssVar("--gpu-util", "#c9a35c"));
        }

        async function poll() {
            clearTimeout(timer);
            const visible = shown && !document.hidden && !appInterface.classList.contains("hidden");
            if (visible && VOICE_HOST) {
                try {
                    const ctl = new AbortController();
                    const t = setTimeout(() => ctl.abort(), 4000);
                    const r = await fetch(`${VOICE_HOST}/gpu`, { signal: ctl.signal, cache: "no-store" });
                    clearTimeout(t);
                    const d = await r.json();
                    if (!d.ok || !d.gpus || !d.gpus.length) throw new Error(d.error || "no data");
                    const g = d.gpus[0];
                    show(g);
                    hist.push({
                        util: g.util,
                        mem: g.mem_total ? g.mem_used / g.mem_total * 100 : null,
                        temp: g.temp
                    });
                    if (hist.length > POINTS) hist.shift();
                    failures = 0;
                    setState("live", "live");
                } catch (e) {
                    failures++;
                    if (failures >= 2) {
                        setState("offline - start a voice or GPU server on the PC", "off");
                        hist.push({ util: null, mem: null, temp: null });
                        if (hist.length > POINTS) hist.shift();
                    }
                }
                draw();
            } else if (!VOICE_HOST) {
                setState("no server set (VOICE_HOST)", "off");
            }
            timer = setTimeout(poll, failures >= 3 ? POLL_MS * 3 : POLL_MS);
        }

        document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
        resize();
        poll();
        return { poll };
    })();

    // --- CPU & RAM status panel (from the voice server's GET /system, i.e. WMI on the PC) ---
    const sys = (() => {
        const panel = document.getElementById("sys-panel");
        const toggle = document.getElementById("sys-toggle-btn");
        const canvas = document.getElementById("sys-graph");
        if (!panel || !canvas) return {};
        const el = (id) => document.getElementById(id);
        const POLL_MS = 2000, POINTS = 90;            // 90 x 2 s = 3 minutes
        const hist = [];
        let timer = 0, failures = 0;

        let shown = true;
        try { shown = localStorage.getItem("umbra_sys_panel") !== "off"; } catch (_) {}
        panel.classList.toggle("hidden", !shown);

        toggle && toggle.addEventListener("click", () => {
            shown = !shown;
            panel.classList.toggle("hidden", !shown);
            try { localStorage.setItem("umbra_sys_panel", shown ? "on" : "off"); } catch (_) {}
            if (shown) { draw(); poll(); }
        });

        function setVal(id, text, level) {
            const n = el(id);
            n.textContent = text;
            n.classList.toggle("warn", level === 1);
            n.classList.toggle("hot", level === 2);
        }

        function setState(text, cls) {
            const s = el("sys-state");
            s.textContent = text;
            s.className = "gpu-state" + (cls ? " " + cls : "");
        }

        function show(d) {
            setVal("sys-cpu", d.cpu_util == null ? "--" : `${Math.round(d.cpu_util)}%`,
                   d.cpu_util >= 95 ? 2 : d.cpu_util >= 85 ? 1 : 0);
            setVal("sys-speed", d.cpu_speed_mhz == null ? "--" :
                   d.cpu_speed_mhz >= 1000 ? `${(d.cpu_speed_mhz / 1000).toFixed(2)} GHz` : `${Math.round(d.cpu_speed_mhz)} MHz`);
            setVal("sys-temp", d.cpu_temp == null ? "--" : `${Math.round(d.cpu_temp)}°C`,
                   d.cpu_temp >= 90 ? 2 : d.cpu_temp >= 80 ? 1 : 0);
            if (d.ram_used_gb != null && d.ram_total_gb) {
                const pct = d.ram_used_gb / d.ram_total_gb * 100;
                setVal("sys-ram", `${d.ram_used_gb.toFixed(1)}/${d.ram_total_gb.toFixed(0)} GB`,
                       pct > 95 ? 2 : pct > 85 ? 1 : 0);
            } else setVal("sys-ram", "--");
        }

        function resize() {
            const dpr = window.devicePixelRatio || 1;
            canvas.width = Math.max(1, canvas.clientWidth * dpr);
            canvas.height = Math.max(1, canvas.clientHeight * dpr);
        }
        window.addEventListener("resize", () => { resize(); draw(); });

        function cssVar(name, fallback) {
            return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
        }

        function draw() {
            if (!shown) return;
            if (canvas.width !== Math.round(canvas.clientWidth * (window.devicePixelRatio || 1))) resize();
            const ctx = canvas.getContext("2d");
            const w = canvas.width, h = canvas.height, dpr = window.devicePixelRatio || 1;
            ctx.clearRect(0, 0, w, h);
            ctx.strokeStyle = cssVar("--border-color", "#2f3545");
            ctx.lineWidth = 1;
            for (const f of [0.25, 0.5, 0.75]) {
                ctx.beginPath(); ctx.moveTo(0, h * f); ctx.lineTo(w, h * f); ctx.stroke();
            }
            const line = (pick, color) => {
                ctx.strokeStyle = color;
                ctx.lineWidth = 1.6 * dpr;
                ctx.beginPath();
                let started = false;
                hist.forEach((p, i) => {
                    const v = pick(p);
                    if (v == null || isNaN(v)) { started = false; return; }
                    const x = w - (hist.length - 1 - i) * (w / (POINTS - 1));
                    const y = h - Math.max(0, Math.min(100, v)) / 100 * (h - 2 * dpr) - dpr;
                    if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
                });
                ctx.stroke();
            };
            line(p => p.temp == null ? null : (p.temp - 30) / 60 * 100, cssVar("--sys-temp", "#f87171"));
            line(p => p.ram, cssVar("--sys-ram", "#34d399"));
            line(p => p.cpu, cssVar("--sys-cpu", "#c9a35c"));
        }

        async function poll() {
            clearTimeout(timer);
            const visible = shown && !document.hidden && !appInterface.classList.contains("hidden");
            if (visible && VOICE_HOST) {
                try {
                    const ctl = new AbortController();
                    const t = setTimeout(() => ctl.abort(), 4000);
                    const r = await fetch(`${VOICE_HOST}/system`, { signal: ctl.signal, cache: "no-store" });
                    clearTimeout(t);
                    const d = await r.json();
                    if (!d.ok) throw new Error(d.error || "no data");
                    show(d);
                    hist.push({
                        cpu: d.cpu_util,
                        ram: d.ram_total_gb ? d.ram_used_gb / d.ram_total_gb * 100 : null,
                        temp: d.cpu_temp
                    });
                    if (hist.length > POINTS) hist.shift();
                    failures = 0;
                    setState("live", "live");
                } catch (e) {
                    failures++;
                    if (failures >= 2) {
                        setState("offline - start a voice or GPU server on the PC", "off");
                        hist.push({ cpu: null, ram: null, temp: null });
                        if (hist.length > POINTS) hist.shift();
                    }
                }
                draw();
            } else if (!VOICE_HOST) {
                setState("no server set (VOICE_HOST)", "off");
            }
            timer = setTimeout(poll, failures >= 3 ? POLL_MS * 3 : POLL_MS);
        }

        document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
        resize();
        poll();
        return { poll };
    })();

    // --- UI Helpers ---
    function setStatus(label, modeClass) {
        statusText.textContent = label;
        micToggleBtn.classList.remove("listening", "speaking");
        if (modeClass) micToggleBtn.classList.add(modeClass);
    }

    function appendMessage(role, text) {
        const div = document.createElement("div");
        div.className = `msg ${role}`;
        div.textContent = text;
        chatLog.appendChild(div);
        chatLog.scrollTop = chatLog.scrollHeight;
        return div;
    }

    function appendSystemMessage(text) {
        const div = document.createElement("div");
        div.className = "msg system";
        div.textContent = text;
        chatLog.appendChild(div);
        chatLog.scrollTop = chatLog.scrollHeight;
    }

    // --- Event Listeners ---
    githubLoginBtn.addEventListener("click", startGitHubOAuth);
    logoutBtn.addEventListener("click", logout);

    micToggleBtn.addEventListener("click", () => {
        unlockTTS();
        unlockAudio();
        if (isAlwaysListening) {
            stopListening();
        } else {
            startListening();
        }
    });

    stopTtsBtn.addEventListener("click", () => {
        stopAllSpeech();
        isSpeaking = false;
        wave.stop();
        if (isAlwaysListening) {
            setStatus("Listening (Always-On)...", "listening");
            try { recognition.start(); } catch (_) {}
        } else {
            setStatus("Tap Mic to Start Always-Listening", "");
        }
    });

    saveHostBtn.addEventListener("click", () => {
        const newHost = ollamaHostInput.value.trim().replace(/\/api\/.*$/, "").replace(/\/+$/, "");
        if (newHost) {
            ollamaHost = newHost;
            localStorage.setItem("umbra_ollama_host", ollamaHost);
            appendSystemMessage(`Updated Ollama host to ${ollamaHost}`);
            fetchOllamaModels();
        }
    });

    manualForm.addEventListener("submit", (e) => {
        unlockTTS();
        unlockAudio();
        e.preventDefault();
        const text = manualInput.value;
        manualInput.value = "";
        sendToOllama(text);
    });

    // Boot
    initAuth();
})();
