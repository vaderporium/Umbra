(() => {
    // Fallback config if app.config.js is not present
    const CONFIG = window.APP_CONFIG || {
        GITHUB_CLIENT_ID: "Ov23ctG02H1FYhgbn0QY",
        REDIRECT_URI: "https://umbra.vaderporium.com/callback",
        OLLAMA_HOST: "https://devan-server.tail56690d.ts.net",
        DEFAULT_MODEL: "gemma4:e2b",
        CONSOLE_HOST: "https://devan-server.tail56690d.ts.net:8443"
    };

    // DOM Elements
    const loginModal = document.getElementById("login-modal");
    const appInterface = document.getElementById("app-interface");
    const githubLoginBtn = document.getElementById("github-login-btn");
    const logoutBtn = document.getElementById("logout-btn");
    const chatLog = document.getElementById("chat-log");
    const manualForm = document.getElementById("manual-form");
    const manualInput = document.getElementById("manual-input");
    const ollamaHostInput = document.getElementById("ollama-host-input");
    const saveHostBtn = document.getElementById("save-host-btn");
    const modelSelect = document.getElementById("model-select");
    const termLog = document.getElementById("term-log");
    const termForm = document.getElementById("term-form");
    const termInput = document.getElementById("term-input");
    const termShell = document.getElementById("term-shell");
    const termCwd = document.getElementById("term-cwd");
    const termState = document.getElementById("term-state");

    // State
    let isProcessing = false;
    let conversationHistory = [];
    let savedHost = localStorage.getItem("umbra_ollama_host");
    if (savedHost && savedHost.includes("umbra.vaderporium.com")) {
        localStorage.removeItem("umbra_ollama_host");
        savedHost = null;
    }
    let ollamaHost = (savedHost || CONFIG.OLLAMA_HOST).replace(/\/api\/.*$/, "").replace(/\/+$/, "");
    const CONSOLE_HOST = (CONFIG.CONSOLE_HOST || "").replace(/\/+$/, "");
    let ghToken = null;

    // --- 1. GitHub Device-Flow OAuth (real access token; client ID only) ---
    function saveSession(token) {
        localStorage.setItem("umbra_gh_session", JSON.stringify({
            authenticated: true, token: token, timestamp: Date.now()
        }));
    }

    function loadSession() {
        try {
            const s = JSON.parse(localStorage.getItem("umbra_gh_session") || "null");
            if (s && s.token) return s.token;
        } catch (_) {}
        return null;
    }

    function clearSession() { localStorage.removeItem("umbra_gh_session"); }

    function showLogin() {
        loginModal.classList.remove("hidden");
        appInterface.classList.add("hidden");
    }

    function showApp() {
        loginModal.classList.add("hidden");
        appInterface.classList.remove("hidden");
        ollamaHostInput.value = ollamaHost;
        fetchOllamaModels();
        termPrint("Type a command and press Enter. GitHub identity verified via device flow.", "dim");
    }

    function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

    async function startDeviceFlow() {
        githubLoginBtn.disabled = true;
        const msgEl = document.getElementById("device-flow-msg");
        msgEl.textContent = "Contacting GitHub...";
        msgEl.classList.remove("hidden");
        try {
            const res = await fetch("https://github.com/login/device/code", {
                method: "POST",
                headers: { "Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({ client_id: CONFIG.GITHUB_CLIENT_ID, scope: "read:user" })
            });
            if (!res.ok) throw new Error("device code request failed (" + res.status + ")");
            const d = await res.json();
            if (!d.device_code) throw new Error(d.error_description || d.error || "no device code");
            msgEl.innerHTML = "Go to <strong>github.com/login/device</strong> and enter code <strong class=\"df-code\">" +
                d.user_code + "</strong> — this window will continue automatically.";
            window.open(d.verification_uri || "https://github.com/login/device", "_blank");
            const interval = Math.max(3, d.interval || 5) * 1000;
            const deadline = Date.now() + (d.expires_in || 900) * 1000;
            while (Date.now() < deadline) {
                await sleep(interval);
                const pr = await fetch("https://github.com/login/oauth/access_token", {
                    method: "POST",
                    headers: { "Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded" },
                    body: new URLSearchParams({
                        client_id: CONFIG.GITHUB_CLIENT_ID,
                        device_code: d.device_code,
                        grant_type: "urn:ietf:params:oauth:grant-type:device_code"
                    })
                });
                const p = await pr.json();
                if (p.access_token) {
                    ghToken = p.access_token;
                    saveSession(ghToken);
                    msgEl.classList.add("hidden");
                    showApp();
                    return;
                }
                if (p.error === "slow_down") { await sleep(5000); continue; }
                if (p.error === "authorization_pending") continue;
                throw new Error(p.error_description || p.error || "authorization failed");
            }
            throw new Error("sign-in timed out");
        } catch (e) {
            msgEl.textContent = "Sign-in failed: " + e.message;
        } finally {
            githubLoginBtn.disabled = false;
        }
    }

    async function initAuth() {
        const token = loadSession();
        if (!token) { showLogin(); return; }
        // Validate the stored token once against the GitHub API.
        try {
            const r = await fetch("https://api.github.com/user", {
                headers: { "Authorization": "Bearer " + token, "Accept": "application/vnd.github+json" }
            });
            if (!r.ok) throw new Error("expired");
            ghToken = token;
            showApp();
        } catch (_) {
            clearSession();
            showLogin();
        }
    }

    function logout() {
        clearSession();
        ghToken = null;
        showLogin();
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
                    } catch (_) { /* ignore partial JSON chunks */ }
                }
            }

            conversationHistory.push({ role: "assistant", content: fullReply });
        } catch (err) {
            assistantMsgEl.textContent = `Error: ${err.message}`;
        } finally {
            isProcessing = false;
        }
    }

    // --- 3. Remote console (authenticated /exec on the host server) ---
    function termPrint(text, cls) {
        if (!termLog) return;
        const div = document.createElement("div");
        div.className = "term-line" + (cls ? " " + cls : "");
        div.textContent = text;
        termLog.appendChild(div);
        termLog.scrollTop = termLog.scrollHeight;
    }

    function termSetState(text, cls) {
        if (!termState) return;
        termState.textContent = text;
        termState.className = "term-state" + (cls ? " " + cls : "");
    }

    async function runCommand(cmd) {
        if (!ghToken) { termPrint("Not signed in.", "err"); return; }
        if (!CONSOLE_HOST) { termPrint("No console host configured.", "err"); return; }
        termPrint((termCwd.value ? termCwd.value : "~") + "> " + cmd, "cmd");
        termSetState("running...", "busy");
        try {
            const res = await fetch(`${CONSOLE_HOST}/exec`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": "Bearer " + ghToken
                },
                body: JSON.stringify({
                    cmd: cmd,
                    cwd: termCwd.value.trim() || undefined,
                    shell: termShell.value
                })
            });
            const d = await res.json().catch(() => ({}));
            if (res.status === 401) {
                termPrint("Session expired - sign in again.", "err");
                termSetState("unauthorized", "off");
                clearSession(); ghToken = null; showLogin();
                return;
            }
            if (res.status === 403) {
                termPrint("Forbidden: " + (d.error || "not allowed"), "err");
                termSetState("forbidden", "off");
                return;
            }
            if (d.stdout) termPrint(d.stdout.replace(/\s+$/, ""), "out");
            if (d.stderr) termPrint(d.stderr.replace(/\s+$/, ""), "err");
            if (d.cwd) termCwd.value = d.cwd;
            termSetState(d.code === 0 ? "ok" : "exit " + d.code, d.code === 0 ? "live" : "warn");
        } catch (e) {
            termPrint("console unreachable: " + e.message, "err");
            termSetState("offline", "off");
        }
    }

    const termHistory = [];
    let termHistIdx = -1;

    // --- GPU status panel (from the host server's GET /gpu, i.e. nvidia-smi on the PC) ---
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
            if (visible && CONSOLE_HOST) {
                try {
                    const ctl = new AbortController();
                    const t = setTimeout(() => ctl.abort(), 4000);
                    const r = await fetch(`${CONSOLE_HOST}/gpu`, { signal: ctl.signal, cache: "no-store" });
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
                        setState("offline - start the host server on the PC", "off");
                        hist.push({ util: null, mem: null, temp: null });
                        if (hist.length > POINTS) hist.shift();
                    }
                }
                draw();
            } else if (!CONSOLE_HOST) {
                setState("no server set (CONSOLE_HOST)", "off");
            }
            timer = setTimeout(poll, failures >= 3 ? POLL_MS * 3 : POLL_MS);
        }

        document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
        resize();
        poll();
        return { poll };
    })();

    // --- CPU & RAM status panel (from the host server's GET /system, i.e. WMI on the PC) ---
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
            if (visible && CONSOLE_HOST) {
                try {
                    const ctl = new AbortController();
                    const t = setTimeout(() => ctl.abort(), 4000);
                    const r = await fetch(`${CONSOLE_HOST}/system`, { signal: ctl.signal, cache: "no-store" });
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
                        setState("offline - start the host server on the PC", "off");
                        hist.push({ cpu: null, ram: null, temp: null });
                        if (hist.length > POINTS) hist.shift();
                    }
                }
                draw();
            } else if (!CONSOLE_HOST) {
                setState("no server set (CONSOLE_HOST)", "off");
            }
            timer = setTimeout(poll, failures >= 3 ? POLL_MS * 3 : POLL_MS);
        }

        document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
        resize();
        poll();
        return { poll };
    })();

    // --- UI Helpers ---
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
    githubLoginBtn.addEventListener("click", startDeviceFlow);
    logoutBtn.addEventListener("click", logout);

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
        e.preventDefault();
        const text = manualInput.value;
        manualInput.value = "";
        sendToOllama(text);
    });

    if (termForm) {
        termForm.addEventListener("submit", (e) => {
            e.preventDefault();
            const cmd = termInput.value;
            if (!cmd.trim()) return;
            termInput.value = "";
            termHistory.push(cmd);
            termHistIdx = termHistory.length;
            runCommand(cmd);
        });
        termInput.addEventListener("keydown", (e) => {
            if (e.key === "ArrowUp") {
                if (termHistIdx > 0) { termHistIdx--; termInput.value = termHistory[termHistIdx] || ""; }
                e.preventDefault();
            } else if (e.key === "ArrowDown") {
                if (termHistIdx < termHistory.length - 1) { termHistIdx++; termInput.value = termHistory[termHistIdx] || ""; }
                else { termHistIdx = termHistory.length; termInput.value = ""; }
                e.preventDefault();
            }
        });
    }

    // Boot
    initAuth();
})();
