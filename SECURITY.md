# Security policy

## Supported versions

Security fixes go to the latest `2.0.x` release on `main`.

| Version | Supported |
|---|---|
| `2.0.7` | Yes |
| `< 2.0.7` | No (update to `2.0.7`) |

## How to report a bug

Do not open a public GitHub issue for a security bug.

Send a private report on GitHub here:
`https://github.com/Care-MJT/perplexity-acp/security/advisories/new`

Please share:

- What the bug does and who it affects
- Steps to trigger it
- Your OS, Node.js version, and Perplexity ACP version
- Output from `perplexity-acp doctor --bundle` if it helps

We aim to reply within 72 hours and share a fix plan within 7 days.

## How we protect your account and files

Perplexity ACP runs on your own machine with tight file and network rules:

- Cookies stay in the browser. Session cookies and tokens stay inside a private `0700` Managed Chromium profile. Nothing copies or replays your cookies outside Chromium.
- Private local socket. On macOS and Linux, the daemon uses a `0600` Unix socket inside a `0700` folder owned by your user. Each client checks folder and file owners with `lstat` before it connects.
- Safe file uploads. T3 Code file uploads check real disk paths with `fs.realpathSync` so only files inside `~/.t3/userdata/attachments/` can upload. Path `..` tricks and outside symlinks are blocked.
- Safe file downloads. Files only download from an allowlist of Perplexity hosts, use clean file names, cap size at 25 MB, and strip signed tokens before saving to SQLite or logs.
- No bypass tricks. The adapter uses plain Chromium. If Perplexity asks for a sign-in, a Cloudflare check, or a rate limit pause, the adapter stops and lets you handle it.
- Clean logs. `events.jsonl` is `0600`, caps at 5 MB, and strips prompts, answers, cookies, tokens, signed links, and emails. You can share `perplexity-acp doctor --bundle` in public bug reports.
- No code runs on your disk. Perplexity ACP never writes to your project folder or runs shell commands from chat replies.
