import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DoctorReport } from '../types/protocol.js';

export interface AnsiTheme {
  enabled: boolean;
  bold: (s: string) => string;
  dim: (s: string) => string;
  accent: (s: string) => string;
  ok: (s: string) => string;
  warn: (s: string) => string;
  err: (s: string) => string;
}

export function supportsAnsi(
  stream: { isTTY?: boolean } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.TERM === 'dumb') return false;
  if (env.FORCE_COLOR === '0') return false;
  if (env.FORCE_COLOR && env.FORCE_COLOR !== '0') return true;
  return Boolean(stream.isTTY);
}

/**
 * Calm, understated T3-inspired terminal palette.
 * Avoids loud colors/boxes; falls back cleanly to plain text when piped or NO_COLOR is set.
 */
export function createTheme(enabled: boolean = supportsAnsi()): AnsiTheme {
  const wrap = (code: string) => (s: string) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    enabled,
    bold: wrap('1'),
    dim: wrap('2'),
    accent: wrap('36'),
    ok: wrap('32'),
    warn: wrap('33'),
    err: wrap('31'),
  };
}

export function formatT3Header(subtitle: string, version?: string, theme = createTheme()): string {
  const ver = version ? ` ${theme.dim(`v${version}`)}` : '';
  return `\n  ${theme.bold('Perplexity')}${ver}  ${theme.dim('·')}  ${theme.dim(subtitle)}\n`;
}

export function formatStepOk(text: string, theme = createTheme()): string {
  return `  ${theme.ok('✓')} ${text}`;
}

export function formatStepInfo(text: string, theme = createTheme()): string {
  return `  ${theme.dim('·')} ${text}`;
}

export function formatStepWarn(text: string, theme = createTheme()): string {
  return `  ${theme.warn('!')} ${text}`;
}

export function formatStepErr(text: string, theme = createTheme()): string {
  return `  ${theme.err('✗')} ${text}`;
}

export interface ParsedDownloadLine {
  percent: number | null;
  detail: string | null;
}

/**
 * Extracts download percentage or phase from Playwright CLI install stdout/stderr lines.
 */
export function parsePlaywrightProgressLine(line: string): ParsedDownloadLine {
  const clean = line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
  if (!clean) return { percent: null, detail: null };
  const pctMatch = /(\d{1,3})%/.exec(clean);
  if (pctMatch) {
    const pct = Math.min(100, Math.max(0, Number.parseInt(pctMatch[1]!, 10)));
    const sizeMatch = /(\d+(?:\.\d+)?\s*(?:MiB|MB|KiB|KB|GiB|GB)\s*(?:of\s*\d+(?:\.\d+)?\s*(?:MiB|MB|GiB|GB))?)/i.exec(clean);
    return {
      percent: pct,
      detail: sizeMatch ? sizeMatch[1]!.replace(/\s+/g, ' ') : null,
    };
  }
  if (/downloading/i.test(clean)) {
    return { percent: 0, detail: 'starting' };
  }
  if (/extracting|unzipping/i.test(clean)) {
    return { percent: 100, detail: 'extracting' };
  }
  return { percent: null, detail: null };
}

/**
 * Collapses noisy Playwright download output into a single clean in-place progress line on TTYs,
 * or quiet 25% milestone lines when stdout is piped (e.g. non-TTY logs).
 */
export function createDownloadProgressReporter(options?: {
  stream?: Pick<NodeJS.WriteStream, 'write'> & { isTTY?: boolean };
  theme?: AnsiTheme;
  env?: NodeJS.ProcessEnv;
}) {
  const stream = options?.stream ?? process.stdout;
  const env = options?.env ?? process.env;
  const canRedraw = Boolean(stream.isTTY) && env.TERM !== 'dumb';
  const theme = options?.theme ?? createTheme(supportsAnsi(stream, env));
  let lastPercent = -1;
  let lastMilestone = -1;
  let wroteInline = false;

  return {
    onLine(line: string): void {
      const parsed = parsePlaywrightProgressLine(line);
      if (parsed.percent === null) return;

      const suffix = parsed.detail ? ` ${theme.dim(`(${parsed.detail})`)}` : '';
      if (canRedraw) {
        if (parsed.percent === lastPercent && parsed.detail !== 'extracting') return;
        lastPercent = parsed.percent;
        const label =
          parsed.detail === 'extracting'
            ? 'Extracting Managed Chromium…'
            : `Downloading Managed Chromium… ${parsed.percent}%`;
        stream.write(`\r\x1b[2K  ${theme.dim('·')} ${label}${parsed.detail && parsed.detail !== 'extracting' ? suffix : ''}`);
        wroteInline = true;
      } else {
        const milestone = Math.floor(parsed.percent / 25) * 25;
        if (milestone > lastMilestone && milestone > 0) {
          lastMilestone = milestone;
          stream.write(`  · Downloading Managed Chromium… ${milestone}%\n`);
        }
      }
    },
    finish(success: boolean, finalText: string): void {
      if (canRedraw && wroteInline) {
        stream.write('\r\x1b[2K');
      }
      stream.write(`${success ? formatStepOk(finalText, theme) : formatStepErr(finalText, theme)}\n`);
    },
  };
}

/**
 * Finds all executable `perplexity-acp` binaries on PATH (deduplicated by realpath)
 * so we can detect shadowed stale installs.
 */
export function findBinariesOnPath(
  binName = 'perplexity-acp',
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Array<{ entryPath: string; realPath: string }> {
  const pathEnv = env.PATH || '';
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = pathEnv.split(sep).filter(Boolean);
  const results: Array<{ entryPath: string; realPath: string }> = [];
  const seenEntries = new Set<string>();

  for (const dir of dirs) {
    const candidate = path.join(dir, platform === 'win32' ? `${binName}.cmd` : binName);
    if (seenEntries.has(candidate)) continue;
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      if (platform !== 'win32') {
        fs.accessSync(candidate, fs.constants.X_OK);
      }
      seenEntries.add(candidate);
      let real = candidate;
      try {
        real = fs.realpathSync(candidate);
      } catch {
        // ignore
      }
      results.push({ entryPath: candidate, realPath: real });
    } catch {
      // not in this PATH dir
    }
  }
  return results;
}

export function detectShadowedInstall(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): {
  primary: string | null;
  shadowed: Array<{ entryPath: string; realPath: string }>;
} {
  const found = findBinariesOnPath('perplexity-acp', env, platform);
  if (found.length <= 1) {
    return { primary: found[0]?.entryPath ?? null, shadowed: [] };
  }
  const primaryReal = found[0]!.realPath;
  const shadowed = found.slice(1).filter((item) => item.realPath !== primaryReal);
  return { primary: found[0]!.entryPath, shadowed };
}

/**
 * Resolves the cleanest absolute command path to paste into T3 Code Settings → Providers,
 * resilient to macOS LaunchServices stripped PATH.
 */
export function resolveT3CommandPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { command: string; note: string | null } {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(thisDir, '../..');
  const runChromiumPath = path.join(repoRoot, 'run-chromium');

  if (platform !== 'win32') {
    try {
      fs.accessSync(runChromiumPath, fs.constants.X_OK);
      return {
        command: runChromiumPath,
        note: 'Uses the PATH-resilient launcher (works even when T3 launches without Homebrew/nvm on PATH).',
      };
    } catch {
      // fall through
    }
  }

  const onPath = findBinariesOnPath('perplexity-acp', env, platform);
  if (onPath.length > 0) {
    return {
      command: onPath[0]!.entryPath,
      note: null,
    };
  }

  const cliPath = path.join(repoRoot, 'dist', 'cli.js');
  return {
    command: `node ${cliPath}`,
    note: 'Link globally with `npm link` to use `perplexity-acp` directly.',
  };
}

export function copyToClipboard(
  text: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const attempts: Array<{ cmd: string; args: string[] }> =
    platform === 'darwin'
      ? [{ cmd: 'pbcopy', args: [] }]
      : platform === 'win32'
        ? [{ cmd: 'clip', args: [] }]
        : [
            { cmd: 'wl-copy', args: [] },
            { cmd: 'xclip', args: ['-selection', 'clipboard'] },
            { cmd: 'xsel', args: ['--clipboard', '--input'] },
          ];

  for (const { cmd, args } of attempts) {
    try {
      const res = spawnSync(cmd, args, {
        input: text,
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      if (res.status === 0) return true;
    } catch {
      // try next clipboard utility
    }
  }
  return false;
}

/**
 * Checks if Linux Managed Chromium is missing required shared libraries via `ldd`.
 * Returns missing library names (empty on non-Linux or when all libraries are present).
 */
export function checkLinuxChromiumSharedLibs(
  executablePath: string | null,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'linux' || !executablePath || !fs.existsSync(executablePath)) {
    return [];
  }
  try {
    const out = execFileSync('ldd', [executablePath], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const missing: string[] = [];
    for (const line of out.split(/\r?\n/)) {
      const match = /^\s*([^\s=>]+)\s*=>\s*not found/i.exec(line);
      if (match) {
        missing.push(match[1]!);
      }
    }
    return missing;
  } catch {
    return [];
  }
}

export function formatAgeSeconds(ageSeconds: number | null | undefined): string {
  if (ageSeconds === null || ageSeconds === undefined || !Number.isFinite(ageSeconds) || ageSeconds < 0) {
    return 'unknown age';
  }
  if (ageSeconds < 60) {
    return `${Math.max(1, Math.round(ageSeconds))}s ago`;
  }
  if (ageSeconds < 3600) {
    return `${Math.round(ageSeconds / 60)}m ago`;
  }
  if (ageSeconds < 86400) {
    return `${Math.round(ageSeconds / 3600)}h ago`;
  }
  return `${Math.round(ageSeconds / 86400)}d ago`;
}

type ExtendedDoctorReport = DoctorReport & {
  auth: DoctorReport['auth'] & { liveChecked?: boolean };
  error?: string;
  cliVersion?: string;
  versionMismatch?: boolean;
  authCached?: boolean;
};

export function computeDoctorNextStep(
  report: ExtendedDoctorReport,
  options?: {
    missingLinuxLibs?: string[];
    shadowedBins?: Array<{ entryPath: string; realPath: string }>;
    cliVersion?: string;
  },
): { ok: boolean; text: string } {
  if (report.error) {
    return {
      ok: false,
      text: 'Local state database could not be read; run `perplexity-acp stop` and inspect or reset state.sqlite.',
    };
  }
  if (options?.missingLinuxLibs && options.missingLinuxLibs.length > 0) {
    return {
      ok: false,
      text: `Install missing Linux Chromium libraries: npx playwright-core install-deps chromium`,
    };
  }
  if (!report.chromium.installed) {
    return {
      ok: false,
      text: 'Run `perplexity-acp login` (or click Sign in in T3 Settings) to install Managed Chromium and sign in.',
    };
  }
  if (report.chromium.manualLoginActive) {
    return {
      ok: false,
      text: 'Finish signing in inside the open Managed Chromium window, then quit Chromium or press D in the auth terminal.',
    };
  }
  if (report.diagnostics?.cookiePolicy.managedPolicyConflict) {
    return {
      ok: false,
      text: 'An OS/MDM Chrome policy clears cookies on exit; ask IT to allow `[*.]perplexity.ai` cookies.',
    };
  }
  if (report.auth.errorKind === 'challenge_present') {
    return {
      ok: false,
      text: report.chromium.headless
        ? 'Run `perplexity-acp login` to clear the Cloudflare check in a visible window (or `perplexity-acp config headless off`).'
        : 'Run `perplexity-acp login` to complete the Cloudflare check in Managed Chromium.',
    };
  }
  if (!report.auth.signedIn) {
    return {
      ok: false,
      text: 'Run `perplexity-acp login` (or click Sign in in T3 Settings) to connect your Perplexity account.',
    };
  }
  const effectiveCliVersion = options?.cliVersion ?? report.cliVersion;
  if (
    effectiveCliVersion &&
    report.daemon.connected &&
    report.version !== effectiveCliVersion
  ) {
    return {
      ok: false,
      text: `Daemon v${report.version} differs from CLI v${effectiveCliVersion}; run \`perplexity-acp stop\` to finish upgrading.`,
    };
  }
  if (report.contract && !report.contract.ok) {
    return {
      ok: false,
      text: 'Perplexity web UI check reported a mismatch; run `perplexity-acp doctor --bundle` to share diagnostics.',
    };
  }
  if (report.chromium.manifestStale) {
    return {
      ok: true,
      text: 'Ready to use in T3 Code (optional: run `perplexity-acp login` to update Managed Chromium).',
    };
  }
  if (options?.shadowedBins && options.shadowedBins.length > 0) {
    return {
      ok: true,
      text: `Ready to use in T3 Code (note: extra \`perplexity-acp\` binary found at ${options.shadowedBins[0]!.entryPath}).`,
    };
  }
  return {
    ok: true,
    text: 'Ready to use in T3 Code.',
  };
}

export function formatHumanDoctor(
  report: ExtendedDoctorReport,
  options?: {
    theme?: AnsiTheme;
    missingLinuxLibs?: string[];
    shadowedBins?: Array<{ entryPath: string; realPath: string }>;
    cliVersion?: string;
    authCached?: boolean;
  },
): string {
  const theme = options?.theme ?? createTheme();
  const effectiveCliVersion = options?.cliVersion ?? report.cliVersion;
  const headerVersion = effectiveCliVersion ?? report.version;
  const lines: string[] = [formatT3Header('Doctor', headerVersion, theme).trimEnd()];

  lines.push(formatStepOk(`Runtime        Node ${report.nodeVersion} (${report.platform})`, theme));

  const modeLabel = report.chromium.headless ? 'headless' : 'minimized window';
  if (report.chromium.installed) {
    const extra = [
      report.chromium.manifestStale ? 'update available' : null,
      report.chromium.manualLoginActive ? 'sign-in window open' : null,
    ]
      .filter(Boolean)
      .join(', ');
    lines.push(
      formatStepOk(
        `Chromium       Installed (${modeLabel})${extra ? ` · ${extra}` : ''}`,
        theme,
      ),
    );
  } else {
    lines.push(formatStepWarn('Chromium       Not installed yet', theme));
  }

  if (options?.missingLinuxLibs && options.missingLinuxLibs.length > 0) {
    const sample = options.missingLinuxLibs.slice(0, 3).join(', ');
    lines.push(
      formatStepErr(
        `Linux libs     Missing ${options.missingLinuxLibs.length} shared lib(s): ${sample}`,
        theme,
      ),
    );
  }

  if (report.daemon.connected) {
    lines.push(
      formatStepOk(
        `Daemon         Running (PID ${report.daemon.pid}, CDP ${report.daemon.cdpConnected ? 'connected' : 'idle'}, ${report.daemon.openTabs} tab${report.daemon.openTabs === 1 ? '' : 's'})`,
        theme,
      ),
    );
  } else {
    lines.push(formatStepInfo('Daemon         Idle (auto-starts on demand)', theme));
  }

  if (
    effectiveCliVersion &&
    report.daemon.connected &&
    report.version !== effectiveCliVersion
  ) {
    lines.push(
      formatStepWarn(
        `Version skew   CLI v${effectiveCliVersion}, daemon v${report.version} (run \`perplexity-acp stop\` to finish upgrading)`,
        theme,
      ),
    );
  }

  if (report.error) {
    lines.push(formatStepErr(`Local DB       ${report.error}`, theme));
  }

  const isCachedAuth =
    options?.authCached ??
    report.authCached ??
    (report.auth.liveChecked === false
      ? report.auth.signedIn
      : !report.daemon.connected && report.auth.signedIn);

  if (report.auth.signedIn && isCachedAuth) {
    const ageLabel =
      report.catalog.ageSeconds !== null
        ? `cached ${formatAgeSeconds(report.catalog.ageSeconds)}`
        : 'cached';
    lines.push(
      formatStepWarn(
        `Account        Last signed in (${ageLabel} · ${report.catalog.count} model${report.catalog.count === 1 ? '' : 's'}, not live-checked)`,
        theme,
      ),
    );
  } else if (report.auth.signedIn) {
    lines.push(
      formatStepOk(
        `Account        Signed in · ${report.catalog.count} model${report.catalog.count === 1 ? '' : 's'} cached`,
        theme,
      ),
    );
  } else {
    const reason = report.auth.errorKind ? ` (${report.auth.errorKind})` : '';
    lines.push(formatStepWarn(`Account        Not signed in${reason}`, theme));
  }

  if (report.diagnostics) {
    const d = report.diagnostics;
    const cp = d.cookiePolicy;
    const cs = d.cookieStorePresence;
    const policyOk = !cp.managedPolicyConflict && cp.perplexityException === 'allow';
    const cookieSummary = cs.fileExists
      ? `${cs.persistentCount}/${cs.perplexityCookieCount} persistent`
      : 'no cookie store yet';
    const displayLabel = d.displaySessionAvailable ? 'display ok' : 'no desktop display';
    const line = `Persistence    ${displayLabel} · cookies ${cookieSummary} · exception ${cp.perplexityException}${cp.managedPolicyConflict ? ' · MDM conflict' : ''}`;
    lines.push(
      cp.managedPolicyConflict
        ? formatStepErr(line, theme)
        : policyOk
          ? formatStepOk(line, theme)
          : formatStepInfo(line, theme),
    );
  }

  if (report.contract) {
    const entries = Object.entries(report.contract.checks);
    const passing = entries.filter(([, v]) => v.ok).length;
    if (report.contract.ok) {
      lines.push(formatStepOk(`Web contract   ${passing}/${entries.length} checks passed`, theme));
    } else {
      const failedKeys = entries
        .filter(([, v]) => !v.ok)
        .map(([k]) => k)
        .join(', ');
      lines.push(
        formatStepWarn(
          `Web contract   ${passing}/${entries.length} passed (failed: ${failedKeys})`,
          theme,
        ),
      );
    }
  } else {
    lines.push(formatStepInfo('Web contract   Skipped (offline or not signed in)', theme));
  }

  if (report.pending && report.pending.count > 0) {
    const hasStale = report.pending.oldest.some((p) => p.ageMinutes >= 24 * 60);
    const oldest = report.pending.oldest[0];
    const oldestAge = oldest ? formatAgeSeconds(oldest.ageMinutes * 60) : null;
    const isOfflineSnapshot = Boolean(report.pending.note) || !report.daemon.connected;
    const label = isOfflineSnapshot ? 'pending' : 'unresolved';
    lines.push(
      formatStepWarn(
        `Pending turns  ${report.pending.count} ${label}${oldestAge ? ` (oldest ${oldestAge}${hasStale ? ', >24h' : ''})` : ''} · run \`perplexity-acp recover <sessionId>\` or \`perplexity-acp abandon <sessionId>\``,
        theme,
      ),
    );
    if (report.pending.note) {
      lines.push(formatStepInfo(`               ${report.pending.note}`, theme));
    }
    for (const entry of report.pending.oldest) {
      lines.push(
        formatStepInfo(
          `               ${entry.sessionId} (${formatAgeSeconds(entry.ageMinutes * 60)}, webUrl=${entry.hasWebUrl ? 'yes' : 'no'}, backendUuid=${entry.hasBackendUuid ? 'yes' : 'no'})`,
          theme,
        ),
      );
    }
  }

  if (options?.shadowedBins && options.shadowedBins.length > 0) {
    lines.push(
      formatStepWarn(
        `PATH warning   Another \`perplexity-acp\` exists at ${options.shadowedBins[0]!.entryPath}`,
        theme,
      ),
    );
  }

  const nextStep = computeDoctorNextStep(report, options);
  lines.push('');
  lines.push(
    nextStep.ok
      ? `  ${theme.ok('Next step')}      ${nextStep.text}`
      : `  ${theme.warn('Next step')}      ${nextStep.text}`,
  );
  lines.push(`  ${theme.dim('Support JSON')}   ${theme.dim('perplexity-acp doctor --bundle')}`);
  lines.push('');
  return lines.join('\n');
}

export function formatHumanStatus(
  info: {
    version: string;
    daemonRunning: boolean;
    daemonPid: number | null;
    daemonVersion?: string | null;
    cdpConnected: boolean;
    openTabs: number;
    chromiumInstalled: boolean;
    headless: boolean;
    signedIn: boolean;
    modelCount: number;
    authStatus?: 'live' | 'cached' | 'signed_out' | 'error';
    authCacheAgeSeconds?: number | null;
    authErrorKind?: string | null;
    storeError?: string | null;
    pendingCount?: number;
    activePromptCount?: number | null;
    shadowedBins?: Array<{ entryPath: string; realPath: string }>;
  },
  theme = createTheme(),
): string {
  const lines: string[] = [formatT3Header('Status', info.version, theme).trimEnd()];

  const effectiveAuthStatus = info.authStatus ?? (info.signedIn ? 'live' : 'signed_out');
  if (effectiveAuthStatus === 'live') {
    lines.push(
      formatStepOk(
        `Account        Signed in · ${info.modelCount} model${info.modelCount === 1 ? '' : 's'}`,
        theme,
      ),
    );
  } else if (effectiveAuthStatus === 'cached') {
    const ageLabel =
      info.authCacheAgeSeconds !== null && info.authCacheAgeSeconds !== undefined
        ? `cached ${formatAgeSeconds(info.authCacheAgeSeconds)}`
        : 'cached';
    lines.push(
      formatStepWarn(
        `Account        Last signed in (${ageLabel} · ${info.modelCount} model${info.modelCount === 1 ? '' : 's'})`,
        theme,
      ),
    );
  } else if (effectiveAuthStatus === 'error') {
    const reason = info.authErrorKind ? ` (${info.authErrorKind})` : '';
    lines.push(formatStepWarn(`Account        Auth check failed${reason}`, theme));
  } else {
    lines.push(formatStepWarn('Account        Not signed in (run `perplexity-acp login`)', theme));
  }

  lines.push(
    info.chromiumInstalled
      ? formatStepOk(
          `Chromium       Installed · ${info.headless ? 'headless (--headless=new)' : 'minimized window'}`,
          theme,
        )
      : formatStepWarn('Chromium       Not installed yet', theme),
  );
  lines.push(
    info.daemonRunning
      ? formatStepOk(
          `Daemon         Running (PID ${info.daemonPid}, CDP ${info.cdpConnected ? 'connected' : 'idle'}, ${info.openTabs} tab${info.openTabs === 1 ? '' : 's'})`,
          theme,
        )
      : formatStepInfo('Daemon         Stopped (auto-starts on demand)', theme),
  );

  if (info.daemonRunning && info.daemonVersion && info.daemonVersion !== info.version) {
    lines.push(
      formatStepWarn(
        `Version skew   CLI v${info.version}, daemon v${info.daemonVersion} (run \`perplexity-acp stop\` to finish upgrading)`,
        theme,
      ),
    );
  }

  if (info.storeError) {
    lines.push(formatStepErr(`Local DB       ${info.storeError}`, theme));
  }

  if (info.pendingCount && info.pendingCount > 0) {
    const activeInProgress = Boolean(info.activePromptCount && info.activePromptCount > 0);
    lines.push(
      formatStepWarn(
        activeInProgress
          ? `Pending turns  ${info.pendingCount} pending (a turn may still be in progress) — run \`perplexity-acp list\``
          : `Pending turns  ${info.pendingCount} unresolved session${info.pendingCount === 1 ? '' : 's'} — run \`perplexity-acp list\``,
        theme,
      ),
    );
  }

  if (info.shadowedBins && info.shadowedBins.length > 0) {
    lines.push(
      formatStepWarn(
        `PATH warning   Extra \`perplexity-acp\` at ${info.shadowedBins[0]!.entryPath}`,
        theme,
      ),
    );
  }

  lines.push('');
  return lines.join('\n');
}

export function formatT3SetupCard(
  resolved: { command: string; note: string | null },
  theme = createTheme(),
): string {
  const lines = [
    '',
    `  ${theme.bold('T3 Code Setup')}`,
    `  ${theme.dim('Settings → Providers → Local ACP command')}`,
    '',
    `    ${theme.dim('Name')}     ${theme.bold('Perplexity')}`,
    `    ${theme.dim('Command')}  ${theme.accent(resolved.command)}`,
  ];
  if (resolved.note) {
    lines.push(`    ${theme.dim(resolved.note)}`);
  }
  lines.push('');
  return lines.join('\n');
}
