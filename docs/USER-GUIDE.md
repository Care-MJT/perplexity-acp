# User guide

## Requirements

- Node.js 22.5.0 or newer (used for built-in `WebSocket` and `node:sqlite`)
- A Perplexity account (Free, Pro, Max, or Enterprise)
- A desktop display (macOS, Linux with X11 or Wayland, or Windows) for the first sign-in
- T3 Code or another ACP client

Check your Node version before you start:

```bash
node -v
```

If your version is below 22.5, install Node 22 or newer with Homebrew (`brew install node`) on macOS or `nvm install 22` on Linux.

## Installing Perplexity ACP

### macOS and Linux

```bash
git clone https://github.com/Care-MJT/perplexity-acp.git
cd perplexity-acp
./scripts/install.sh
```

The install script does five things:

1. Finds Node 22.5+ across Homebrew, system paths, Volta, fnm, and nvm.
2. Runs `npm install` and compiles the TypeScript source into `dist/`.
3. Stops any idle older daemon so you do not hit version mismatch errors.
4. Links the `perplexity-acp` command onto your `PATH`.
5. Launches `perplexity-acp setup` to sign in and print your T3 Code command.

To skip the guided setup step, run `./scripts/install.sh --no-setup`.

### Linux browser libraries

On a fresh Linux system, Chromium may need extra system packages. During `login`, Perplexity ACP runs `ldd` on the browser binary and warns you if any library is missing. Install them with one command:

```bash
npx playwright-core install-deps chromium
```

### Windows

POSIX shell scripts (`install.sh` and `run-chromium`) do not run natively in PowerShell. Build and link with npm instead:

```powershell
git clone https://github.com/Care-MJT/perplexity-acp.git
cd perplexity-acp
npm install
npm run build
npm link
perplexity-acp setup
```

## Signing in to Perplexity

Run `perplexity-acp setup` for first-time setup, or `perplexity-acp login` later if your session expires. You can also click Sign in next to Perplexity inside T3 Code settings.

When login starts, Perplexity ACP downloads its own Managed Chromium build (around 180 MB) into your user app-data folder. It does not touch your personal Chrome, Safari, or Edge profile.

Managed Chromium then opens `https://www.perplexity.ai/` as a normal window with remote debugging turned off. Sign in with Google, Apple, Passkey, or email.

Tips during sign-in:

- Email magic links: copy the 6-digit code or paste the link straight into the Managed Chromium address bar. Do not open the link in Safari or your default browser.
- Window hidden behind another app: press `R` in the terminal to bring Managed Chromium to the front.
- Finishing sign-in: close the Chromium window (on macOS, clicking the red close button works), quit Chromium, or press `D` in the terminal.
- Cancelling: press `Q` or `Ctrl+C` in the terminal.

Once the window closes, Perplexity ACP starts the background daemon, checks `/api/auth/session`, warms your model list, and confirms you are ready.

## Connecting to T3 Code

Open T3 Code, then go to Settings, Providers, Local ACP command:

- Name: `Perplexity`
- Command on macOS or Linux: `/full/path/to/perplexity-acp/run-chromium`
- Command on Windows: `perplexity-acp`

Use `run-chromium` on macOS and Linux when possible. Desktop apps often start with a minimal `PATH` that misses Homebrew or nvm, and `run-chromium` finds your Node 22.5+ binary on its own.

When you run `perplexity-acp setup`, the setup card prints the exact command path for your machine and offers to copy it to your clipboard.

## Headless mode

By default, the background browser starts as a minimized window. After you sign in once, you can switch to headless mode so no browser window appears at all:

```bash
perplexity-acp config headless on
```

To turn headless mode off (for example, if Perplexity ever shows a Cloudflare check):

```bash
perplexity-acp config headless off
```

To check the current setting without changing it:

```bash
perplexity-acp config headless
```

You can also override headless mode for one shell command by setting `PERPLEXITY_ACP_HEADLESS=1` or `PERPLEXITY_ACP_HEADLESS=0`.

## Using Perplexity inside T3 Code

Each Perplexity thread in T3 Code gives you four live controls in the composer bar:

- Model: populated live from your Perplexity account tier. Run `/models` if Perplexity adds a new model.
- Thinking: switches extended reasoning on or off for models that support it.
- Mode: choose `Search` for fast web-grounded answers or `Deep Research` for multi-step reports.
- Citations: choose `Inline links + Sources`, `Sources footer`, or `Off`.

During a turn, search queries, reasoning steps, and progress ticks stream into the thought section. The final Markdown answer streams into the main reply with clickable links.

### Uploading files from T3 Code

Attach files directly in the T3 Code composer (PDF, Markdown, Word, CSV, JSON, text, or images). Perplexity ACP uploads them into the Perplexity composer with their real file names.

Prompts longer than 32 KB are also sent as a clean file attachment so Perplexity does not clip long pastes. Uploaded files show up in the sources footer as `(uploaded attachment)` instead of broken private storage links.

### Downloading files generated by Perplexity

When Perplexity creates a downloadable document or sandbox output file, Perplexity ACP downloads it inside Managed Chromium to `~/Downloads/perplexity-acp/` (up to 25 MB per file) and prints a clickable file link in your T3 chat.

If Perplexity hides the direct download URL, the reply gives you a direct link to the web thread so you can grab the file in one click.

### Stopping and recovering turns

Click Stop in T3 Code to cancel a running answer. The adapter clicks the real Stop button in Perplexity and clears the turn lock so your next prompt works right away.

If your laptop sleeps, Wi-Fi drops, or a stream cuts off before Perplexity finishes, the turn stays marked as pending. Perplexity ACP never resends your prompt behind your back. Instead, run:

- `/recover` to pull the finished answer from Perplexity's reconnect stream or saved checkpoint.
- `/abandon` to drop the pending lock and move on.

If a thread ever looks out of sync with Perplexity on the web, run `/sync` to line up local history with the web page.

## Slash commands

| Command | Action |
|---|---|
| `/status` | Prints current model, Thinking, Mode, Citations, headless state, and Perplexity web link |
| `/models` | Refreshes live models from Perplexity and updates the T3 picker |
| `/usage` | Shows remaining Pro, Deep Research, and Labs quotas plus local session turns |
| `/recover` | Recovers a pending turn without resending the prompt |
| `/sync` | Syncs local session history with the live Perplexity web thread |
| `/abandon` | Clears a pending turn lock without resending |
| `/doctor` | Runs non-destructive health and web-contract checks |

If you mistype a slash command (such as `/recovery`), the adapter asks "Did you mean `/recover`?" instead of sending it as a search query.

## CLI reference

| Command | Action |
|---|---|
| `perplexity-acp` or `perplexity-acp serve` | Starts the ACP stdio server (used by T3 Code) |
| `perplexity-acp setup` | Guided setup, sign-in, headless prompt, and T3 setup card |
| `perplexity-acp login [--force]` | Installs Managed Chromium if missing and opens sign-in (`--force` opens even if signed in) |
| `perplexity-acp logout` | Clears your Perplexity login profile while keeping the browser binary |
| `perplexity-acp config headless [on\|off]` | Shows or updates persistent headless mode |
| `perplexity-acp status [--json]` | Shows account, browser, and daemon status (`--json` for scripts) |
| `perplexity-acp doctor [--bundle]` | Runs diagnostics (`--bundle` prints redacted JSON for bug reports) |
| `perplexity-acp stop [--if-idle]` | Stops the background daemon and Managed Chromium |
| `perplexity-acp uninstall [--yes]` | Deletes Managed Chromium, your login profile, SQLite database, and logs |
| `perplexity-acp models [--refresh]` | Lists cached models or fetches fresh ones |
| `perplexity-acp usage` | Prints account quotas from the terminal |
| `perplexity-acp list` | Lists saved local sessions |
| `perplexity-acp recover <sessionId>` | Recovers a pending turn for a session from the CLI |
| `perplexity-acp sync <sessionId>` | Syncs a session from the CLI |
| `perplexity-acp abandon <sessionId>` | Abandons a pending turn for a session from the CLI |

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PERPLEXITY_ACP_HEADLESS` | From `config.json` (`false`) | Set to `1` or `0` to override headless mode |
| `PERPLEXITY_ACP_HOME` | OS app-data folder | Moves browser binary, profile, SQLite DB, and logs to a custom folder |
| `PERPLEXITY_ACP_DOWNLOADS_DIR` | `~/Downloads/perplexity-acp` | Changes where auto-downloaded Perplexity files are saved |
| `PERPLEXITY_ACP_SOCKET` | Private per-user socket | Overrides the daemon Unix socket or Windows named pipe path |
| `PERPLEXITY_ACP_CHROMIUM_BINARY` | Managed Chromium | Points to a custom Chromium binary path |
| `PERPLEXITY_ACP_IDLE_TIMEOUT_MS` | `600000` (10 minutes) | Idle timeout before the background daemon shuts down (minimum `5000`) |
| `NO_COLOR` | Unset | Turns off colored terminal output |

## Where data lives on disk

- macOS: `~/Library/Application Support/Perplexity Chromium ACP`
- Linux: `~/.local/share/perplexity-acp` (or `$XDG_DATA_HOME/perplexity-acp`)
- Windows: `%LOCALAPPDATA%\perplexity-acp`

Inside that folder you will find `browsers/` (Managed Chromium), `browser-profile/` (cookies and login), `state.sqlite` (sessions and model cache), `config.json` (headless toggle), and `events.jsonl` (redacted log capped at 5 MB).

## Upgrading

```bash
cd perplexity-acp
git pull --ff-only
./scripts/install.sh --no-setup --yes
```

On Windows, run `git pull --ff-only && npm install && npm run build && perplexity-acp stop`.

Your login, cookies, settings, and local chat history stay intact.

## Uninstalling

To sign out but keep the downloaded Chromium binary:

```bash
perplexity-acp logout
```

To delete the Chromium binary, profile, local database, and logs completely:

```bash
perplexity-acp uninstall
```

Then remove the Perplexity entry from T3 Code settings and delete your cloned repo folder.
