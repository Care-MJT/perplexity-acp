# Perplexity ACP

Perplexity ACP connects T3 Code and other Agent Client Protocol (ACP) clients to Perplexity Search, Deep Research, and multi-model Thinking. It uses your own Perplexity Free, Pro, Max, or Enterprise plan through a private Managed Chromium browser, so you do not need a paid Perplexity API key.

Pair it in T3 Code with coding agents such as Claude Code, Codex, or Antigravity. Perplexity ACP handles web research, fact checks, and document review. It never edits files on your disk or runs shell commands.

## Platform support

| Platform | Status | Notes |
|---|---|---|
| macOS (Apple Silicon and Intel) | Verified | Full support with `./scripts/install.sh`, `./run-chromium`, and red close-button detection |
| Linux (x64 and arm64, X11 or Wayland) | Supported | Full code support and shared-library check; desktop session needed for first sign-in |
| Windows (x64) | Experimental | Named pipes and local data paths work in Node; run `npm install && npm run build && npm link` instead of `install.sh` |
| Other ACP clients (such as Zed) | Compatible | Standard ACP stdio server; T3 file auto-upload is skipped outside T3 Code |

## What it does

Live streaming and thinking: answers stream token by token as Markdown, keeping code blocks, tables, and math intact. Search queries, reasoning steps, and progress ticks stream into the thought panel so long Deep Research turns stay alive.

Clickable citations: inline `[1]` markers turn into clickable links while the answer streams. You can pick inline links with a sources footer, a footer only, or no citations.

Models, Thinking, and Deep Research: the adapter reads your live Perplexity model list, lets you toggle Thinking on or off, and switches between Search and Deep Research per thread.

File uploads and auto-downloads: files attached in T3 Code (PDF, Markdown, Word, CSV, JSON, images) upload to Perplexity with their real names. When Perplexity creates a downloadable file, the adapter saves it to `~/Downloads/perplexity-acp/` and posts a one-click link in chat.

Safe cancel and crash recovery: pressing Stop in T3 clicks the Stop button in Perplexity. A local SQLite journal tracks pending turns so you can run `/recover` or `/abandon` without silent resends.

Private local runtime: Node.js 22.5+ runs a single local daemon over a private `0700` socket and one persistent browser link. No Python or native C++ build tools are needed.

## Quick start

You need Node.js 22.5 or newer, a desktop session for the first sign-in, and a Perplexity account.

### macOS and Linux

Clone the repo and run the install script:

```bash
git clone https://github.com/Care-MJT/perplexity-acp.git
cd perplexity-acp
./scripts/install.sh
```

The script checks Node.js, builds the project, links `perplexity-acp` onto your `PATH`, checks Linux browser libraries if needed, and starts the guided setup.

### Windows (PowerShell)

```powershell
git clone https://github.com/Care-MJT/perplexity-acp.git
cd perplexity-acp
npm install
npm run build
npm link
perplexity-acp setup
```

### Add Perplexity in T3 Code

Open T3 Code, then go to Settings, Providers, Local ACP command:

- Name: `Perplexity`
- Command on macOS or Linux: `/path/to/perplexity-acp/run-chromium` (the setup screen prints this exact path and offers to copy it)
- Command on Windows: `perplexity-acp`

### Sign in once

Click Sign in next to Perplexity in T3 Settings, or run `perplexity-acp login` in a terminal.

1. First run downloads Managed Chromium (about 180 MB) into your user app-data folder.
2. A clean Chromium window opens to `https://www.perplexity.ai/` so Google, Apple, Passkey, and email sign-in work as normal.
3. If you use an email magic link, paste the 6-digit code or link into that Managed Chromium window.
4. Close or quit Chromium when signed in (or press `D` in the terminal). The daemon switches to background mode, checks your account, and loads your models.

After sign-in, you can hide the background browser window:

```bash
perplexity-acp config headless on
```

Switch back at any time with `perplexity-acp config headless off`.

## Slash commands in chat

| Command | What it does |
|---|---|
| `/status` | Shows the active model, Thinking, Mode, Citations, headless state, and Perplexity web thread link |
| `/models` | Refreshes your live Perplexity model list in T3 Code |
| `/usage` | Shows remaining Pro, Deep Research, and Labs quotas plus local turn count |
| `/recover` | Recovers an interrupted turn from Perplexity without resending your prompt |
| `/sync` | Reconciles local chat history with the live Perplexity web thread |
| `/abandon` | Clears a stuck pending turn lock without resending |
| `/doctor` | Runs health and web-contract checks with private data stripped |

## Common CLI commands

```bash
perplexity-acp setup
perplexity-acp login
perplexity-acp logout
perplexity-acp config headless on
perplexity-acp status
perplexity-acp doctor --bundle
perplexity-acp stop
perplexity-acp uninstall
```

Run `perplexity-acp --help` for the full command list, or read the [User guide](docs/USER-GUIDE.md).

## Frequently asked questions

### Does Perplexity ACP need a Perplexity API key?

No. It signs in through a dedicated Managed Chromium profile using your existing Perplexity Free, Pro, Max, or Enterprise account.

### How does it keep my account and files safe?

Cookies stay inside a private `0700` browser profile and never leave Chromium. Attachment uploads only read real paths inside `~/.t3/userdata/attachments/`, blocking path traversal and outside symlinks. The adapter does not try to bypass Cloudflare or rate limits. If Perplexity asks for a check, the adapter stops and hands control to you. Read [SECURITY.md](SECURITY.md) for details.

### Does it work on macOS, Linux, and Windows?

Yes on macOS (tested on Apple Silicon). Linux desktop setups (X11 and Wayland) are supported and need a desktop display only for the first sign-in. Windows support is experimental and skips the POSIX shell scripts. See [Known issues](docs/KNOWN-ISSUES.md) for details.

### How do I update to a new release?

```bash
cd perplexity-acp
git pull --ff-only
./scripts/install.sh --no-setup --yes
```

Your signed-in browser profile, model cache, and chat history stay in place across updates.

## Documentation

- [User guide](docs/USER-GUIDE.md): full install, sign-in, file workflows, settings, and CLI reference
- [Known issues and FAQ](docs/KNOWN-ISSUES.md): fixes for common errors, Cloudflare checks, and current limits
- [Changelog](CHANGELOG.md): release notes and upgrade steps
- [Security](SECURITY.md): privacy rules, redaction, and how to report security bugs
- [Contributing](CONTRIBUTING.md): dev setup, running all 598 tests, and pull request rules

## Disclaimer

Perplexity ACP is an independent open-source project. It is not affiliated with, endorsed by, or sponsored by Perplexity AI or T3 Code.

## License

MIT. See [LICENSE](LICENSE).
