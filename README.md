# UMBRA - Claude and Ollama Chat + Remote Host Console (`umbra.vaderporium.com`)

A client-side web app built for **Vaderporium** (`#12141a` / `#c9a35c`) that connects to a
local or hosted **Ollama** instance for private chat, talks to **Claude** through the host PC, shows the host PC's **GPU/CPU** status live,
and provides an authenticated **remote console** for running shell commands on the main host -
all behind **GitHub OAuth**.

## Project Files
- `index.html` - Main UI: GitHub login modal, Ollama chat, GPU/CPU panels, and the remote console terminal.
- `styles.css` - Responsive dark theme styled with Vaderporium colors (`#12141a` & `#c9a35c`).
- `app.js` - sign-in, streaming Ollama `/api/chat`, GPU/CPU polling, and the console `/exec` client.
- `app.config.js` - Public configuration: GitHub client ID (not secret), Ollama endpoint, console host.
- `app.config.example.js` - Safe template file for committing to a public repository.
- `callback/index.html` - OAuth callback landing page (redirects to `/`).
- `voice_server/gpu_server.py` - Host server: `GET /gpu`, `GET /system`, `POST /exec` (imports `console_server`).
- `voice_server/console_server.py` - Authenticated remote-console module (`/exec`).
- `voice_server/umbra_auth.py` - Sign-in: runs the GitHub device flow and issues Umbra session tokens.
- `voice_server/claude_brain.py` - Claude chat: Agent SDK, approval taps, history and spending (`/claude/*`).
- `voice_server/code_map.py` - Lets Claude look things up in Graphify code maps.
- `voice_server/start_console.bat` - Starts the host server and exposes it via `tailscale serve` on `:8443`.

> The old always-listening voice/TTS interface was removed. The Finch/Pocket voice servers
> (`finch_server.py`, `pocket_server.py`) remain for reference but are no longer used by the site.

## Deployment & Setup Checklist

### 1. GitHub OAuth App Settings
In [GitHub Developer Settings](https://github.com/settings/developers):
- **Homepage URL:** `https://umbra.vaderporium.com`
- **Authorization callback URL:** `https://umbra.vaderporium.com/callback`
- **Enable Device Flow** (the console sign-in uses the device flow, which needs only the
  public client ID - no client secret, so it is safe to ship in a public repo).

### 2. Configure Ollama CORS on Your Host Machine
The page calls Ollama on **your own PC**. Browsers allow an HTTPS page to call it, but Ollama
must allow the site's origin.

Windows (Command Prompt), once:
```
setx OLLAMA_ORIGINS "https://umbra.vaderporium.com"
```
Then quit Ollama from the system tray and start it again.

**Never put a GitHub client secret in any file of this repo.** The site is public.

### 3. Start the host server (GPU/CPU stats + console)
On the main host PC:
```
voice_server\start_console.bat
```
This runs `gpu_server.py` on `127.0.0.1:5055` and exposes it through
`tailscale serve --bg --https=8443 http://127.0.0.1:5055`, so the site reaches it at
`https://devan-server.tail56690d.ts.net:8443` (`CONSOLE_HOST` in `app.config.js`).

### 4. Remote console
The console terminal in the site sends commands to `POST /exec` on the host server.

- Sign-in uses the **GitHub device flow**, run by the host server (`umbra_auth.py`) because GitHub
  does not allow a web page to call it. The host server must be running to sign in.
- When GitHub confirms an allowlisted login, the server discards the GitHub token and gives the
  browser an Umbra session token, valid for 30 days. `/exec` accepts only that token.
- Sessions are stored as hashes in `%LOCALAPPDATA%\Umbra\sessions.json`. Delete the file and
  restart the server to sign everyone out.
- Allowlist via environment variable (comma-separated GitHub logins), default `vaderporium`:
  ```
  setx UMBRA_CONSOLE_USERS "vaderporium"
  ```
- Choose `cmd` or `powershell` in the console; set an optional working directory.
- The console runs with the privileges of the user who started the server. Keep the
  allowlist tight and only expose it through the Tailscale host.

### 5. Claude
`start_console.bat` installs the Claude Agent SDK into `voice_server\.claude-venv` (Python 3.10+).

1. Create an API key in the [Claude Console](https://platform.claude.com/).
2. On the host PC, save it as the only line of `%LOCALAPPDATA%\Umbra\anthropic_key.txt`.
   Never put it in this repository.
3. Reload Umbra. **Claude: automatic** starts each message on Haiku, which hands harder ones to Opus.
   **Claude: quick** always uses Haiku, **Claude: work** always uses Opus, and **Private** uses Ollama.
   Umbra never moves a private chat to Claude.

- Claude's own folder is `%USERPROFILE%\Umbra`. It can read there and search the web without asking.
  Commands, file changes, web pages and other folders wait for **Allow** in the chat, for up to 5 minutes.
- Chats and spending are saved in `%LOCALAPPDATA%\Umbra\umbra.db`. Private chats are not saved.
- Code maps: with [Graphify](https://graphify.com) installed and a map built (`graphify update .` in the
  project folder), list the folders in `UMBRA_CODE_MAPS`, separated by `;`. Claude then looks up where
  things are in the map and reads only those lines, instead of searching whole files. It can read those
  folders without asking. Run `graphify update .` again after code changes. Set `UMBRA_GRAPHIFY` to the
  full path of graphify if it isn't on `PATH`.
- Threads: the first chat in the list, **Main chat**, is meant to stay open for good. For bigger jobs
  Claude starts a thread there with one of the agent types in `voice_server\agents.py`: a coder (Opus), a
  researcher (Haiku, moving to Opus when needed, and unable to change anything) or a PC helper (Haiku).
  Tap a thread to read it, write to it, stop it or allow what it asks for; it waits an hour for an answer.
  Its result appears in the main chat. Up to 3 threads run at once (`UMBRA_MAX_THREADS`) and the rest wait.
- Settings (environment variables): `UMBRA_DIR`, `UMBRA_FOLDERS` (more folders it may read,
  separated by `;`), `UMBRA_MONTHLY_LIMIT_USD` (default 90), `UMBRA_TURN_LIMIT_USD` (default 5 per message).
- Umbra's spending figure is its own estimate. The Claude Console shows the real one.

### 6. Calls
Tap **Call** next to Send to talk with Umbra out loud, in the main chat. Interrupt it by talking.

- 30 seconds after the last words, or when you say "goodbye", Umbra goes on standby. Say "hey Umbra" to go on.
- Speech is turned into text on the host PC (Parakeet, through sherpa-onnx) and nothing said on standby is kept
  or sent on. What you say to Umbra goes to Claude as text.
- The voice also comes from the host PC (Pocket TTS), which copies a short recording. To add a voice, put a 16-bit
  wav file of 5 to 20 seconds in `%LOCALAPPDATA%\Umbra\voice\voices`; its file name is its name in the menu. Pick one
  under **Umbra's voice** and tap **Try** to hear it. Only use a voice whose owner agrees.
- `start_console.bat` downloads the models once, about 580 MB, into `%LOCALAPPDATA%\Umbra\voice`.
- Approving a command or a change still takes a tap on the screen.
- An iPhone only lets a page listen while the page is open and the screen is on. A shortcut that opens
  `https://umbra.vaderporium.com/#call` starts a call right away.

## Deploy to the subdomain
Push `index.html`, `styles.css`, `app.js`, `call.js`, `app.config.js`, `app.config.example.js`,
`callback/`, `.gitignore`, and `README.md` to the public GitHub repository serving the subdomain.

## Tests
```
python -m unittest discover -s tests
```
`node tests/test_wake.js` checks which phrases wake Umbra.

The Claude tests are skipped unless `voice_server/requirements.txt` is installed.
