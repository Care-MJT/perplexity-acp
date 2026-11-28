# Known issues and FAQ

## Current limits

### One prompt at a time

Perplexity ACP sends one prompt at a time per user (concurrency is 1). If you send prompts in two T3 threads at the same moment, the second thread waits in the daemon queue until the first finishes. This keeps browser tabs stable and avoids rate limits.

### Read-only research agent

Perplexity ACP cannot edit local files, run git commands, or execute shell scripts. It only searches the web, reads attached files, and saves generated artifacts to your downloads folder.

### Windows install scripts

`scripts/install.sh` and `run-chromium` are POSIX shell scripts for macOS and Linux. Windows users can run the Node runtime directly with `npm install`, `npm run build`, `npm link`, and `perplexity-acp setup`. Automated Windows CI checks are included, while live Windows desktop testing is still community tested.

### Linux needs a desktop session for sign-in

Interactive sign-in opens a real Chromium window, so Linux requires an X11 or Wayland desktop session the first time you run `perplexity-acp login`. Once signed in, you can switch to `perplexity-acp config headless on`.

### Perplexity web UI changes

Perplexity ACP talks to `perplexity.ai` inside Managed Chromium instead of a paid API. If Perplexity changes its web layout or SSE stream format, some answers or models may fail until the adapter updates. Run `perplexity-acp doctor --bundle` and open a bug report if web contract checks drop below 6/6.

## Troubleshooting common errors

### Cloudflare check or bot wall

If Perplexity shows a Cloudflare Turnstile page, the adapter stops right away and never tries to bypass it.

Fix:

```bash
perplexity-acp config headless off
perplexity-acp login --force
```

Complete the check in the Chromium window, close the window, and retry in T3 Code. You can turn headless mode back on later if it stays clear.

### "Signed out" or expired session

Web sessions can expire after a long break or a Perplexity security change. Run `perplexity-acp login` (or click Sign in in T3 Code settings) to refresh your cookies. Your local chat history and settings stay intact.

Note: if `perplexity-acp status` shows `! Account  Last signed in (cached Xh ago)`, that only means the daemon has been idle and has not probed Perplexity yet. Send a prompt or run `perplexity-acp doctor` to verify live status.

### Email magic link opens in Safari or Chrome instead of Managed Chromium

Clicking a Perplexity login link in Mail opens your system default browser, not Managed Chromium. Copy the 6-digit code from the email, or right-click the magic link, copy its URL, and paste it into Managed Chromium's address bar.

### Chromium fails to start on Linux

Missing system libraries stop Chromium from booting on minimal Linux distros. Run:

```bash
npx playwright-core install-deps chromium
```

Then run `perplexity-acp login` again.

### "Pending turn" blocks a new prompt

If your network dropped or a stream broke before the final frame, Perplexity ACP locks the thread so it will not silently resend your prompt and double-spend quota.

Fix inside that T3 thread:

- Run `/recover` to pull the finished answer from Perplexity.
- If the turn never ran or you want to start fresh, run `/abandon`.

You can also list and clear pending turns from the terminal with `perplexity-acp status` and `perplexity-acp abandon <sessionId>`.

### Version skew warning after an upgrade

If `perplexity-acp status` says `CLI v2.0.7, daemon v2.0.6`, an older daemon is still running in the background. Wait for any active reply to finish, then run:

```bash
perplexity-acp stop
```

The next prompt or `perplexity-acp doctor` call starts the new daemon.

### T3 Code cannot find `node` or `perplexity-acp`

Desktop apps on macOS often launch with a stripped `PATH` that does not include Homebrew or nvm. Point T3 Code's Local ACP command at the full path to `./run-chromium` inside your repo instead of bare `perplexity-acp`. Run `perplexity-acp setup --no-copy` to print the exact path.

### Old provider name still shows in T3 Code

T3 Code caches the custom provider label in `~/.t3/userdata/settings.json`. If it still shows an older name after upgrading, edit the provider name to `Perplexity` in T3 Settings and restart T3 Code.

### Generated file did not auto-download

Perplexity ACP auto-downloads generated files up to 25 MB when Perplexity exposes a valid download URL. Larger files, or files stored behind an indirect viewer, fall back to a link to the Perplexity web thread where you can download them directly.

## Getting help

Before opening a GitHub issue, run:

```bash
perplexity-acp doctor --bundle
```

This prints a redacted JSON report with zero prompts, answers, cookies, tokens, or email addresses. Paste it into the Bug Report template so maintainers can trace the issue quickly.
