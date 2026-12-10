# UMBRA — Always-Listening Ollama Voice UI (`umbra.vaderporium.com`)

A client-side, always-listening voice interface built for **Vaderporium** (`#12141a` / `#c9a35c`) that connects directly to a local or hosted **Ollama** instance with **GitHub OAuth** authentication and browser-native **SpeechRecognition + TTS**.

## Project Files
- `index.html` — Main UI with GitHub OAuth login modal, always-listening mic trigger, model selector, and conversation log.
- `styles.css` — Responsive dark theme styled with Vaderporium colors (`#12141a` & `#c9a35c`).
- `app.js` — Handles GitHub OAuth redirect, streaming Ollama `/api/chat` requests, continuous Web Speech API capture, and `window.speechSynthesis` TTS playback (with automatic mic pause during speech output to prevent echo loops).
- `app.config.js` — Local configuration file holding your GitHub OAuth credentials and Ollama endpoint (**ignored by `.gitignore`**).
- `app.config.example.js` — Safe template file for committing to your public GitHub repository.

## Deployment & Setup Checklist

### 1. GitHub OAuth App Settings
In [GitHub Developer Settings](https://github.com/settings/developers):
- **Homepage URL:** `https://umbra.vaderporium.com`
- **Authorization callback URL:** `https://umbra.vaderporium.com/callback`

### 2. Configure Ollama CORS on Your Host Machine
Because the browser frontend runs on `https://umbra.vaderporium.com` and calls your Ollama API directly, allow the origin on your host machine:
```bash
export OLLAMA_ORIGINS="https://umbra.vaderporium.com"
export OLLAMA_HOST="0.0.0.0:11434"
ollama serve
```
*(Note: If serving the site over HTTPS, browsers block mixed-content `http://` API calls unless Ollama is also behind an HTTPS reverse proxy such as Caddy, Nginx, or Cloudflare Tunnel.)*

### 3. Deploy to Your Subdomain
1. Push `index.html`, `styles.css`, `app.js`, `app.config.example.js`, `.gitignore`, and `README.md` to your public GitHub repository.
2. Keep `app.config.js` local or deploy it directly to your web host for `umbra.vaderporium.com` without committing your secret to GitHub.
