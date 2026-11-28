# Contributing

Thanks for helping improve Perplexity ACP. Bug reports, Linux and Windows test results, and focused pull requests are all welcome.

## Development setup

You need Node.js 22.5.0 or newer.

```bash
git clone https://github.com/Care-MJT/perplexity-acp.git
cd perplexity-acp
npm install
npm run check
```

`npm run check` runs TypeScript type checking (`tsc --noEmit`), compiles `src/` into `dist/`, and runs all 598 offline tests across 23 test files in `tests/`. Every test runs offline with zero live Perplexity calls.

## Project layout

- `src/acp/`: ACP stdio protocol server, slash commands, config options, and attachment sandbox
- `src/browser/`: Managed Chromium installer, CDP client, login window controls, and profile cookie policy
- `src/cli/`: terminal UI formatting, progress bar, doctor and status rendering
- `src/config/`: Node version check and cross-platform data and socket paths
- `src/daemon/`: local Unix socket / named pipe daemon, client, and priority queue
- `src/perplexity/`: fetch SSE bridge, citation resolver, DOM selectors, signed-URL scrubber, and main client
- `src/store/`: SQLite WAL state store and redacted ring logger
- `tests/`: offline unit and integration tests using `node:test`

## Ground rules for changes

- Keep the codebase pure TypeScript on Node.js 22.5+ with zero Python or native C++ build steps.
- Never add CAPTCHA bypasses, anti-bot stealth patches, or cookie extraction outside Managed Chromium.
- Keep `events.jsonl` and `doctor --bundle` free of prompts, answers, tokens, signed URLs, cookies, and email addresses.
- Add or update an offline regression test in `tests/` for every bug fix or behavior change.
- Run `npm run check` before opening a pull request.

## Opening a pull request

1. Fork the repo and create a branch from `main`.
2. Keep each PR focused on one fix or feature.
3. Explain what changed and how you tested it (offline tests and any live check in T3 Code).
4. Mention your OS and Node.js version if your change touches paths, Chromium launch, or shell scripts.

## Reporting bugs or testing platforms

If something breaks, run `perplexity-acp doctor --bundle` and open a Bug Report with that JSON output. If you test Perplexity ACP on Linux or Windows, share your result with the Platform Report issue form so we can keep the support table accurate.
