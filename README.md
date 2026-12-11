# UMBRA — Always-Listening Ollama Voice UI (`umbra.vaderporium.com`)

A client-side, always-listening voice interface built for **Vaderporium** (`#12141a` / `#c9a35c`) that connects directly to a local or hosted **Ollama** instance with **GitHub OAuth** authentication and browser-native **SpeechRecognition + TTS**.

## Project Files
- `index.html` — Main UI with GitHub OAuth login modal, always-listening mic trigger, model selector, and conversation log.
- `styles.css` — Responsive dark theme styled with Vaderporium colors (`#12141a` & `#c9a35c`).
- `app.js` — Handles GitHub OAuth redirect, streaming Ollama `/api/chat` requests, continuous Web Speech API capture, and `window.speechSynthesis` TTS playback (with automatic mic pause during speech output to prevent echo loops).
- `app.config.js` — Public configuration: GitHub client ID (not secret), Ollama endpoint, default model.
- `callback/index.html` — Receives the GitHub sign-in redirect and returns to the app.
- `app.config.example.js` — Safe template file for committing to your public GitHub repository.

## Deployment & Setup Checklist

### 1. GitHub OAuth App Settings
In [GitHub Developer Settings](https://github.com/settings/developers):
- **Homepage URL:** `https://umbra.vaderporium.com`
- **Authorization callback URL:** `https://umbra.vaderporium.com/callback`

### 2. Configure Ollama CORS on Your Host Machine
The page calls Ollama on **your own PC** at `http://localhost:11434` (GitHub Pages only serves static files and cannot run Ollama). Browsers allow an HTTPS page to call `http://localhost`, but Ollama must allow the site's origin.

Windows (Command Prompt), once:
```
setx OLLAMA_ORIGINS "https://umbra.vaderporium.com"
```
Then quit Ollama from the system tray and start it again. If the browser asks to allow access to devices on your local network, click Allow.

macOS/Linux:
```bash
OLLAMA_ORIGINS="https://umbra.vaderporium.com" ollama serve
```

**Never put a GitHub client secret in any file of this repo.** The site is public; anything in it can be read by anyone.

### 3. Deploy to Your Subdomain
1. Push `index.html`, `styles.css`, `app.js`, `app.config.example.js`, `.gitignore`, and `README.md` to your public GitHub repository.
2. `app.config.js` and `callback/` must be pushed too.
