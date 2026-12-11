(() => {
    // Fallback config if app.config.js is not present
    const CONFIG = window.APP_CONFIG || {
        GITHUB_CLIENT_ID: "Ov23ctG02H1FYhgbn0QY",
        REDIRECT_URI: "https://umbra.vaderporium.com/callback",
        OLLAMA_HOST: "https://devan-server.tail56690d.ts.net",
        DEFAULT_MODEL: "gemma4:e2b"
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
    function speakText(text) {
        if (!("speechSynthesis" in window)) return;
        window.speechSynthesis.cancel();

        // Pause recognition while speaking so mic doesn't pick up TTS output
        if (recognition && isAlwaysListening) {
            try { recognition.stop(); } catch (_) {}
        }

        const utterance = new SpeechSynthesisUtterance(text);
        utterance.rate = 1.02;
        utterance.pitch = 1.0;

        utterance.onstart = () => {
            isSpeaking = true;
            setStatus("Speaking...", "speaking");
        };

        utterance.onend = () => {
            isSpeaking = false;
            if (isAlwaysListening) {
                setStatus("Listening (Always-On)...", "listening");
                try { recognition.start(); } catch (_) {}
            } else {
                setStatus("Tap Mic to Start Always-Listening", "");
            }
        };

        utterance.onerror = () => {
            isSpeaking = false;
            if (isAlwaysListening) {
                try { recognition.start(); } catch (_) {}
            }
        };

        window.speechSynthesis.speak(utterance);
    }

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
        if (isAlwaysListening) {
            stopListening();
        } else {
            startListening();
        }
    });

    stopTtsBtn.addEventListener("click", () => {
        window.speechSynthesis.cancel();
        isSpeaking = false;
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
        e.preventDefault();
        const text = manualInput.value;
        manualInput.value = "";
        sendToOllama(text);
    });

    // Boot
    initAuth();
})();
