# Changelog

All main changes to Perplexity ACP are listed below.

## v2.0.8 (2026-12-24)

- Kept Citations shared across models and advertised per-model Thinking for T3 Code 0.1.11+ (`33a0778`).
- Updated `@agentclientprotocol/sdk` from `2.7.0` to `2.15.0` (#1, #9), `playwright-core` from `1.65.1` to `1.66.0` (#6, #10), and `@types/node` from `25.9.9` to `25.9.13` (#5, #8).
- Added cross-platform GitHub Actions CI covering macOS, Linux, and Windows on Node 22 and Node 24 (#4).

## v2.0.7 (2026-11-27)

- Renamed user-facing labels to `Perplexity` across ACP sign-in prompts (`Sign in to Perplexity`, `Use existing Perplexity session`), the registry manifest, CLI help text, and logout messages.
- Kept the macOS app-data folder path the same so logins, browser cache, and chat history stay safe across updates.

## v2.0.6 (2026-11-25)

- Fixed late stream drops right after a real final chunk. Perplexity's web app began closing streams right after the last chunk, which v2.0.5 flagged as `sse_read_error`. v2.0.6 treats that late drop as safe, so replies finish with full Markdown and links.
- Rebuilt `/recover` with strict checks. It tries stream replay first, then a clean saved copy, then stable page text (marked as plain text with no links). Cut-off or old turns are never saved as done.
- Left turns pending if a stream stops with no final chunk, so you can run `/recover` instead of saving half a page.
- Kept line breaks and tables in plain page text fallback.
- Added typo hints for slash commands (like `/recovery` suggesting `/recover`) so typos do not go to Perplexity as prompts.
- Updated `doctor` and `status` to list pending turns in other chats and show live streams as in progress.
- Kept tab cleanup from stalling recovery and stopped model rewrites from hanging requests.
- Updating from v2.0.5: v2.0.6 restarts an idle v2.0.5 daemon on its own. Open tabs keep working and pick up the new listener on their next page load.
- Rolling back from v2.0.6: finish or clear any pending turn with `/recover` or `/abandon` before you go back to v2.0.5 or older.

## v2.0.5 (2026-11-24)

- Fixed about 50 bugs found in a multi-agent safety and stability audit.
- Clicking Stop before submit now cancels cleanly and never sends the prompt. Broken streams stay open for `/recover`, and T3 gets the fixed text when Perplexity edits streamed text.
- Stripped signed download links from SQLite history and logs while leaving normal links intact.
- Scoped browser checks to Managed Chromium only so your own Chrome profile is never touched.
- Moved the daemon socket into a private `0700` user folder with strict owner and mode checks.
- Added version checks so a newer CLI restarts an older idle daemon when it is the only client.
- Made `status` and `doctor` fast and non-blocking with clean JSON output, and fixed `scripts/install.sh` for nvm and paths with spaces.

## v2.0.4 (2026-11-23)

- Added a clean terminal UI (`src/cli/ui.ts`) that respects `NO_COLOR`, `TERM=dumb`, and pipes, and turns Playwright's download spam into one short line.
- Added single-key login controls (`R` to focus, `D` for done, `Q` to cancel) and macOS red close-button detection with no extra macOS prompts.
- Added `perplexity-acp setup` with a one-time headless prompt, ready-to-paste T3 Code card, and clipboard copy.
- Added `scripts/install.sh` for one-step macOS and Linux setup.
- Made `doctor` and `status` short and easy to scan with a single Next step line, while keeping `--bundle` and `--json` intact.
- Added Linux `ldd` and crash-log hints pointing straight to `npx playwright-core install-deps chromium`.

## v2.0.3 (2026-11-22)

- Set closed-profile cookie rules (`signin.allowed = false` plus `[*.]perplexity.ai,*` allow) so Google and Perplexity logins last across restarts.
- Added a 2-second grace window at login start so stray Enter keys do not close Chromium early.
- Made daemon shutdown wait cleanly to avoid restart races, and added a Node 22.5+ check plus the `./run-chromium` launcher.

## v2.0.2 (2026-11-21)

- Added live clickable inline links while answers stream, plus clean `(uploaded attachment)` source labels.
- Added auto-downloads for files Perplexity makes, saved to `~/Downloads/perplexity-acp/` with safe names and a 25 MB cap.
- Added sandboxed auto-upload for native T3 Code attachments inside `~/.t3/userdata/attachments/`.

| Column 1 | Column 2 | Column 3 |
| --- | --- | --- |
|  |  |  |
