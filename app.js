(() => {
    // Fallback config if app.config.js is not present
    const CONFIG = typeof APP_CONFIG !== "undefined" ? APP_CONFIG : {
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
    const claudeBar = document.getElementById("claude-bar");
    const callBtn = document.getElementById("call-btn");
    const callBar = document.getElementById("call-bar");
    const callState = document.getElementById("call-state");
    const threadList = document.getElementById("thread-list");
    const claudeSpent = document.getElementById("claude-spent");
    const conversationSelect = document.getElementById("conversation-select");
    const newChatBtn = document.getElementById("new-chat-btn");
    const stopBtn = document.getElementById("stop-btn");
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
    let sessionToken = null;
    let usingClaude = null;             // null until the models are loaded
    const MAIN_CHAT = "main";           // the lasting conversation, from which Claude starts threads
    let conversationId = localStorage.getItem("umbra_chat") || MAIN_CHAT;
    let threads = [];
    let mainSeen = null;                // newest message id in the main chat when it was last drawn
    let spendLimit = 0;

    // --- 1. Sign-in (GitHub device flow, run by the host server; see voice_server/umbra_auth.py) ---
    function saveSession(token) {
        localStorage.setItem("umbra_session", JSON.stringify({
            authenticated: true, token: token, timestamp: Date.now()
        }));
    }

    function loadSession() {
        try {
            const s = JSON.parse(localStorage.getItem("umbra_session") || "null");
            if (s && s.token) return s.token;
        } catch (_) {}
        return null;
    }

    function clearSession() { localStorage.removeItem("umbra_session"); }

    function showLogin() {
        loginModal.classList.remove("hidden");
        appInterface.classList.add("hidden");
    }

    function showApp() {
        loginModal.classList.add("hidden");
        appInterface.classList.remove("hidden");
        ollamaHostInput.value = ollamaHost;
        loadModels();
        termPrint("Type a command and press Enter.", "dim");
    }

    function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

    // Call the host server's /auth/* endpoints. Throws with .status set when it answers with an error.
    async function authCall(path, method, body, token) {
        const headers = {};
        if (body) headers["Content-Type"] = "application/json";
        if (token) headers["Authorization"] = "Bearer " + token;
        let res;
        try {
            res = await fetch(CONSOLE_HOST + path, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
        } catch (_) {
            throw new Error("can't reach devan-server. Check that the host server is running and this device is on Tailscale");
        }
        const d = await res.json().catch(() => ({}));
        if (!res.ok) {
            const err = new Error(d.error || "HTTP " + res.status);
            err.status = res.status;
            throw err;
        }
        return d;
    }

    async function startDeviceFlow() {
        githubLoginBtn.disabled = true;
        const msgEl = document.getElementById("device-flow-msg");
        msgEl.textContent = "Contacting GitHub...";
        msgEl.classList.remove("hidden");
        try {
            const d = await authCall("/auth/start", "POST");
            // A link to tap, not window.open: iPhone blocks pop-ups opened after a network call.
            const link = document.createElement("a");
            link.href = d.verification_uri;
            link.target = "_blank";
            link.rel = "noopener";
            link.textContent = "Open GitHub";
            const code = document.createElement("strong");
            code.className = "df-code";
            code.textContent = d.user_code;
            msgEl.replaceChildren(link, " and enter code ", code, ". This page continues by itself.");
            let interval = d.interval;
            for (;;) {
                await sleep(interval * 1000);
                let p;
                try {
                    p = await authCall("/auth/poll", "POST", { flow: d.flow });
                } catch (e) {
                    // A phone drops requests while the GitHub tab is in front; the sign-in itself is still valid.
                    if (!e.status || e.status === 502) continue;
                    throw e;
                }
                if (p.status === "ok") {
                    sessionToken = p.token;
                    saveSession(sessionToken);
                    msgEl.classList.add("hidden");
                    showApp();
                    return;
                }
                interval = p.interval;
            }
        } catch (e) {
            msgEl.textContent = "Sign-in failed: " + e.message;
        } finally {
            githubLoginBtn.disabled = false;
        }
    }

    async function initAuth() {
        localStorage.removeItem("umbra_gh_session");   // GitHub token kept by older versions
        const token = loadSession();
        if (!token) { showLogin(); return; }
        try {
            await authCall("/auth/session", "GET", null, token);
        } catch (e) {
            if (e.status === 401) { clearSession(); showLogin(); return; }
            // Host server unreachable: keep the session, the panels show it as offline.
        }
        sessionToken = token;
        showApp();
    }

    function logout() {
        if (sessionToken) authCall("/auth/logout", "POST", null, sessionToken).catch(() => {});
        clearSession();
        sessionToken = null;
        showLogin();
    }

    const CLAUDE_MODELS = [["claude:auto", "Claude: automatic"], ["claude:quick", "Claude: quick (Haiku)"], ["claude:work", "Claude: work (Opus)"]];

    // --- 2. Models: Claude through the host server, Ollama directly ---
    async function loadModels() {
        const [claude, ollama] = await Promise.all([
            authCall("/claude/status", "GET", null, sessionToken).catch(e => ({ problem: e.message })),
            fetch(`${ollamaHost}/api/tags`).then(r => r.ok ? r.json() : Promise.reject()).then(d => d.models || []).catch(() => null)
        ]);
        loadVoices();
        const options = [], notices = [];
        if (claude.ready) options.push(...CLAUDE_MODELS);
        else notices.push("Claude is off: " + claude.problem);
        if (ollama) ollama.forEach(m => options.push([m.name, "Private: " + m.name]));
        else notices.push(`Could not reach Ollama at ${ollamaHost}. Check CORS (OLLAMA_ORIGINS) and host URL.`);
        if (!options.length) { notices.forEach(appendSystemMessage); watchForClaude(); return; }
        const has = v => options.some(o => o[0] === v);
        const saved = localStorage.getItem("umbra_model");
        modelSelect.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
        modelSelect.value = has(saved) ? saved : claude.ready ? "claude:auto" : has(CONFIG.DEFAULT_MODEL) ? CONFIG.DEFAULT_MODEL : options[0][0];
        showSpent(claude);
        usingClaude = null;
        await modelChanged();
        notices.forEach(appendSystemMessage);
        if (!claude.ready) watchForClaude();
    }

    // Claude was off when the page loaded, for example during a restart: notice when it is back.
    let claudeWatch = 0;
    function watchForClaude() {
        clearTimeout(claudeWatch);
        claudeWatch = setTimeout(async () => {
            if (!sessionToken) return;          // signing in loads the models again
            const d = document.hidden ? {} : await authCall("/claude/status", "GET", null, sessionToken).catch(() => ({}));
            if (!d.ready || isProcessing) { watchForClaude(); return; }
            if (!conversationHistory.length) { await loadModels(); return; }
            // A private chat is open: leave it alone and only offer Claude in the menu.
            modelSelect.prepend(...CLAUDE_MODELS.map(([value, label]) => new Option(label, value)));
            showSpent(d);
            appendSystemMessage("Claude is on again. Choose it in the menu at the top.");
        }, 8000);
    }

    function showSpent(d) {
        if (d.limit) spendLimit = d.limit;
        if (d.spent != null && spendLimit) claudeSpent.textContent = `$${d.spent.toFixed(2)} of $${spendLimit} this month`;
    }

    // Private chats and Claude chats never share a history: switching sides starts a separate one.
    async function modelChanged() {
        const claude = modelSelect.value.startsWith("claude:");
        if (claude === usingClaude) return;
        usingClaude = claude;
        if (!claude && call.on) call.stop();
        if (followed) stopFollowing();
        claudeBar.classList.toggle("hidden", !claude);
        drawThreads();
        conversationHistory = [];
        chatLog.replaceChildren();
        if (!claude) {
            appendSystemMessage("Private: this chat stays on your own PC and is not saved.");
            return;
        }
        await listConversations();
        // The address with #call (an iPhone shortcut, for example) starts a call right away.
        if (location.hash === "#call") { history.replaceState(null, "", location.pathname); startCall(); }
        if (conversationId) await openConversation(conversationId);
        watchThreads();
    }

    // --- 3. Claude (host server's /claude/*; see voice_server/claude_brain.py) ---
    function setConversation(id) {
        conversationId = id;
        if (id) localStorage.setItem("umbra_chat", id);
        else localStorage.removeItem("umbra_chat");
        showConversation();
        drawThreads();
    }

    async function listConversations() {
        try {
            const d = await authCall("/claude/conversations", "GET", null, sessionToken);
            conversationSelect.replaceChildren(new Option("New chat", ""), ...d.conversations.map(c => new Option(c.title, c.id)));
            showConversation();
        } catch (_) { /* the list is a convenience; chatting reports its own errors */ }
    }

    // Threads are not in the list of chats, so the open one gets an entry of its own.
    function showConversation() {
        conversationSelect.querySelector("[data-thread]")?.remove();
        const thread = threads.find(t => t.id === conversationId);
        if (thread) {
            const option = new Option("Thread: " + thread.title, thread.id);
            option.dataset.thread = "";
            conversationSelect.append(option);
        }
        conversationSelect.value = conversationId || "";
    }

    const THREAD_STATES = { waiting: "waiting", running: "working", done: "done", stopped: "stopped" };

    function drawThreads() {
        const shown = threads.filter((t, i) => i < 4 || t.state === "running" || t.state === "waiting" || t.id === conversationId);
        const chips = shown.map(t => {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "thread-chip " + (t.approvals ? "asks" : t.state) + (t.id === conversationId ? " open" : "");
            b.textContent = `${t.label}: ${t.title} (${t.approvals ? "needs your answer" : THREAD_STATES[t.state] || t.state})`;
            b.addEventListener("click", () => { if (!isProcessing || followed) openConversation(t.id); });
            return b;
        });
        if (chips.length && conversationId !== MAIN_CHAT) {
            const back = document.createElement("button");
            back.type = "button";
            back.className = "thread-chip";
            back.textContent = "Back to main chat";
            back.addEventListener("click", () => { if (!isProcessing || followed) openConversation(MAIN_CHAT); });
            chips.unshift(back);
        }
        threadList.replaceChildren(...chips);
        threadList.classList.toggle("hidden", !(usingClaude && chips.length));
    }

    // Threads work in the background, and their results can add to the main chat at any time.
    let threadTimer = 0;
    async function watchThreads() {
        clearTimeout(threadTimer);
        if (sessionToken && usingClaude && !document.hidden) {
            try {
                const d = await authCall("/claude/threads", "GET", null, sessionToken);
                threads = d.threads;
                drawThreads();
                const open = threads.find(t => t.id === conversationId);
                if (!isProcessing && (conversationId === MAIN_CHAT ? d.main !== mainSeen : open && open.state === "running")) {
                    openConversation(conversationId);
                }
            } catch (_) { /* offline: the panels above say so */ }
        }
        const active = threads.some(t => t.state === "running" || t.state === "waiting");
        threadTimer = setTimeout(watchThreads, active ? 3000 : 15000);
    }
    document.addEventListener("visibilitychange", () => { if (!document.hidden) watchThreads(); });

    function setBusy(busy) {
        isProcessing = busy;
        stopBtn.classList.toggle("hidden", !(busy && usingClaude));
        modelSelect.disabled = conversationSelect.disabled = newChatBtn.disabled = busy && !followed;
    }

    function appendApproval(a) {
        const card = appendMessage("approval", "");
        card.dataset.approval = a.id;
        const text = document.createElement("div");
        text.className = "approval-text";
        text.textContent = a.text;
        const choices = [["Allow", true, "btn-primary"], ["Refuse", false, "btn-secondary"]];
        if (a.web) choices.splice(1, 0, ["Allow all web pages for this job", true, "btn-secondary", true]);
        const buttons = choices.map(([label, allow, cls, all_web]) => {
            const b = document.createElement("button");
            b.textContent = label;
            b.className = cls;
            b.addEventListener("click", async () => {
                buttons.forEach(x => { x.disabled = true; });
                try {
                    await authCall("/claude/approve", "POST", { id: a.id, allow, all_web }, sessionToken);
                } catch (e) {
                    appendSystemMessage(e.message);
                    if (e.status !== 410) buttons.forEach(x => { x.disabled = false; });
                }
            });
            return b;
        });
        card.append("Claude asks to:", text, ...buttons);
        chatLog.scrollTop = chatLog.scrollHeight;
    }

    // Results of threads are read aloud during a call.
    let resultsSeen = null;
    function announceResults(messages) {
        const results = messages.filter(m => m.role === "thread");
        if (call.on && resultsSeen !== null) {
            results.slice(resultsSeen).forEach(m => call.speak(m.text.length > 400 ? m.text.slice(0, 400) + ". The rest is on the screen." : m.text));
        }
        resultsSeen = results.length;
    }

    // Draw a saved conversation, and keep drawing it while Claude is still working on it.
    let followed = null;                // the conversation being drawn; opening another one replaces it
    function stopFollowing() {
        followed = null;
        setBusy(false);
    }

    async function openConversation(id) {
        const mine = followed = {};
        setConversation(id);
        setBusy(true);
        let last = "";
        try {
            for (;;) {
                if (followed !== mine) return;
                let d;
                try {
                    d = await authCall("/claude/conversations/" + id, "GET", null, sessionToken);
                } catch (e) {
                    if (e.status === 404) { setConversation(null); chatLog.replaceChildren(); return; }
                    if (e.status) throw e;
                    await sleep(3000);          // connection dropped: Claude carries on, so try again
                    continue;
                }
                if (followed !== mine) return;
                const now = JSON.stringify(d);
                if (now !== last) {
                    last = now;
                    if (id === MAIN_CHAT) { mainSeen = d.last; announceResults(d.messages); }
                    chatLog.replaceChildren();
                    d.messages.forEach(m => appendMessage(m.role, m.text));
                    d.approvals.forEach(appendApproval);
                }
                if (!d.running) return;
                await sleep(2000);
            }
        } catch (e) {
            if (followed === mine) appendMessage("error", e.message);
        } finally {
            if (followed === mine) stopFollowing();
        }
    }

    async function sendToClaude(text, onText) {       // onText: said in a call, so the answer is read aloud
        if (!text.trim() || isProcessing) return;
        setBusy(true);
        appendMessage("user", text);
        let started = false, finished = false, reply = null;
        try {
            const res = await fetch(`${CONSOLE_HOST}/claude/chat`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": "Bearer " + sessionToken },
                body: JSON.stringify({ text, mode: modelSelect.value.slice(7), conversation: conversationId || undefined, spoken: !!onText })
            });
            if (!res.ok) {
                const d = await res.json().catch(() => ({}));
                if (res.status === 401) { clearSession(); sessionToken = null; showLogin(); }
                throw new Error(d.error || "HTTP " + res.status);
            }
            await readJsonLines(res, e => {
                if (e.type === "start") { started = true; setConversation(e.conversation); }
                else if (e.type === "text") {
                    if (!reply) reply = appendMessage("assistant", "");
                    reply.textContent += e.text;
                    if (onText) onText(e.text);
                    chatLog.scrollTop = chatLog.scrollHeight;
                }
                else if (e.type === "tool" || e.type === "model") { reply = null; appendMessage("tool", e.text); }
                else if (e.type === "approval") {
                    reply = null;
                    appendApproval(e);
                    if (onText) onText("\nI need your OK on the screen first.\n");
                }
                else if (e.type === "approval_done") {
                    const card = chatLog.querySelector(`[data-approval="${e.id}"]`);
                    if (card) card.replaceChildren(e.text);
                }
                else if (e.type === "error") {
                    appendMessage("error", e.text);
                    if (onText && e.text !== "Stopped.") onText("\n" + e.text + "\n");
                }
                else if (e.type === "done") { finished = true; showSpent(e); }
            });
        } catch (e) {
            if (!started) appendMessage("error", e.message);
            if (onText && !started) onText("\n" + e.message + "\n");
        } finally {
            setBusy(false);
        }
        if (started && !finished) await openConversation(conversationId);   // stream lost, Claude still working
        if (started) { await listConversations(); mainSeen = null; watchThreads(); }
    }

    // --- 4. Calls (see call.js) ---
    const CALL_STATES = {
        off: "", starting: "Starting the call...", listening: "Listening", thinking: "Thinking...",
        speaking: "Speaking", standby: 'On standby. Say "hey Umbra".'
    };

    async function voicePost(path, body) {
        const sound = body instanceof ArrayBuffer;
        let res;
        try {
            res = await fetch(CONSOLE_HOST + path, {
                method: "POST",
                headers: { "Authorization": "Bearer " + sessionToken, "Content-Type": sound ? "application/octet-stream" : "application/json" },
                body: sound ? body : JSON.stringify(body || {})
            });
        } catch (_) {
            throw new Error("I can't reach devan-server.");
        }
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "HTTP " + res.status);
        return res;
    }

    // The voice menu. Choosing a voice changes it for every device.
    const voiceSelect = document.getElementById("voice-select");
    const voiceTryBtn = document.getElementById("voice-try-btn");

    async function loadVoices() {
        try {
            const d = await (await voicePost("/voice/voices")).json();
            voiceSelect.replaceChildren(...d.voices.map(name => new Option(name)));
            voiceSelect.value = d.chosen || "";
            document.getElementById("voice-bar").classList.toggle("hidden", !d.voices.length);
        } catch (_) { /* no voice on this server: the Call button says why */ }
    }

    voiceSelect.addEventListener("change", () => {
        voicePost("/voice/voices", { choose: voiceSelect.value }).catch(e => appendSystemMessage(e.message));
    });

    voiceTryBtn.addEventListener("click", async () => {
        const output = new AudioContext();          // made during the tap, or an iPhone stays silent
        voiceTryBtn.disabled = true;
        voiceTryBtn.textContent = "Loading...";
        try {
            const sound = await voicePost("/voice/say", {
                voice: voiceSelect.value,
                text: "Good evening. You have three things left today, and honestly? The second one can wait!"
            });
            const source = output.createBufferSource();
            source.buffer = await output.decodeAudioData(await sound.arrayBuffer());
            source.connect(output.destination);
            source.onended = () => output.close();
            source.start();
        } catch (e) {
            output.close();
            appendSystemMessage(e.message);
        } finally {
            voiceTryBtn.disabled = false;
            voiceTryBtn.textContent = "Try";
        }
    });

    const call = createCall({
        post: voicePost,
        async ask(text, onText) {
            while (isProcessing && call.on) await sleep(200);       // the main chat may be busy with a thread's result
            if (!call.on) return;
            if (conversationId !== MAIN_CHAT) await openConversation(MAIN_CHAT);
            await sendToClaude(text, onText);
        },
        stopReply() {
            authCall("/claude/stop", "POST", { conversation: MAIN_CHAT }, sessionToken).catch(() => {});
        },
        show(state, note) {
            callBar.className = "call-bar " + state + (state === "off" ? " hidden" : "");
            callState.textContent = note || CALL_STATES[state];
            callBtn.classList.toggle("hidden", state !== "off");
            if (state === "off" && note) appendSystemMessage(note);
        }
    });

    async function startCall() {
        if (!usingClaude) { appendSystemMessage("Choose Claude in the menu at the top to call Umbra."); return; }
        const started = call.start();
        if (conversationId !== MAIN_CHAT) openConversation(MAIN_CHAT);
        await started;
    }

    // One JSON object per line, but a network chunk can end mid-line: keep the rest for the next one.
    async function readJsonLines(response, onObject) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        for (;;) {
            const { done, value } = await reader.read();
            pending += done ? decoder.decode() + "\n" : decoder.decode(value, { stream: true });
            const lines = pending.split("\n");
            pending = lines.pop();
            for (const line of lines) if (line.trim()) onObject(JSON.parse(line));
            if (done) return;
        }
    }

    // --- 5. Ollama (private) ---
    async function sendToOllama(userText) {
        if (!userText.trim() || isProcessing) return;
        setBusy(true);
        appendMessage("user", userText);
        conversationHistory.push({ role: "user", content: userText });

        const assistantMsgEl = appendMessage("assistant", "...");
        let fullReply = "";
        const slow = setTimeout(() => { assistantMsgEl.textContent = "Loading the model on your PC..."; }, 6000);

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

            await readJsonLines(response, parsed => {
                if (parsed.error) throw new Error(parsed.error);
                if (parsed.message && parsed.message.content) {
                    clearTimeout(slow);
                    fullReply += parsed.message.content;
                    assistantMsgEl.textContent = fullReply;
                    chatLog.scrollTop = chatLog.scrollHeight;
                }
            });

            conversationHistory.push({ role: "assistant", content: fullReply });
        } catch (err) {
            assistantMsgEl.textContent = `Error: ${err.message}`;
        } finally {
            clearTimeout(slow);
            setBusy(false);
        }
    }

    // --- 6. Remote console (authenticated /exec on the host server) ---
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
        if (!sessionToken) { termPrint("Not signed in.", "err"); return; }
        if (!CONSOLE_HOST) { termPrint("No console host configured.", "err"); return; }
        termPrint((termCwd.value ? termCwd.value : "~") + "> " + cmd, "cmd");
        termSetState("running...", "busy");
        try {
            const res = await fetch(`${CONSOLE_HOST}/exec`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": "Bearer " + sessionToken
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
                clearSession(); sessionToken = null; showLogin();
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
    logoutBtn.addEventListener("click", () => { call.stop(); logout(); });
    callBtn.addEventListener("click", startCall);
    document.getElementById("hang-up-btn").addEventListener("click", () => call.stop());
    modelSelect.addEventListener("change", () => {
        localStorage.setItem("umbra_model", modelSelect.value);
        modelChanged();
    });
    const newChat = () => { if (followed) stopFollowing(); setConversation(null); chatLog.replaceChildren(); };
    newChatBtn.addEventListener("click", newChat);
    conversationSelect.addEventListener("change", () => {
        if (conversationSelect.value) openConversation(conversationSelect.value);
        else newChat();
    });
    stopBtn.addEventListener("click", () => {
        authCall("/claude/stop", "POST", { conversation: conversationId }, sessionToken).catch(e => appendSystemMessage(e.message));
    });

    saveHostBtn.addEventListener("click", () => {
        const newHost = ollamaHostInput.value.trim().replace(/\/api\/.*$/, "").replace(/\/+$/, "");
        if (newHost) {
            ollamaHost = newHost;
            localStorage.setItem("umbra_ollama_host", ollamaHost);
            appendSystemMessage(`Updated Ollama host to ${ollamaHost}`);
            loadModels();
        }
    });

    manualForm.addEventListener("submit", (e) => {
        e.preventDefault();
        if (isProcessing) return;       // keep what was typed until Claude or Ollama is done
        const text = manualInput.value;
        manualInput.value = "";
        if (usingClaude) sendToClaude(text);
        else sendToOllama(text);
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
