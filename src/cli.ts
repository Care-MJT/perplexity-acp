#!/usr/bin/env node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import readline from 'node:readline';
import {
  formatUnsupportedNodeError,
  isNodeVersionSupported,
} from './config/node-version.js';
import type { DaemonPingInfo } from './daemon/client.js';
import type { CatalogSnapshot, DoctorReport } from './types/protocol.js';

const require = createRequire(import.meta.url);

function getPackageVersion(): string {
  try {
    const pkg = require('../package.json') as { version?: string };
    return pkg.version || '2.0.7';
  } catch {
    return '2.0.7';
  }
}

function printHelp(): void {
  const version = getPackageVersion();
  process.stdout.write(
    [
      `perplexity-acp v${version} — Perplexity ACP research agent for T3 Code`,
      '',
      'Usage:',
      '  perplexity-acp [serve]                  Start ACP stdio server (default, used by T3 Code)',
      '  perplexity-acp setup                    Guided first-time setup, sign-in, and T3 Code config',
      '  perplexity-acp login [--force]          Install Managed Chromium (if needed) and sign in',
      '  perplexity-acp logout                   Clear Perplexity sign-in profile (keeps browser binary)',
      '  perplexity-acp config headless [on|off] Toggle headless Chromium mode (--headless=new)',
      '  perplexity-acp doctor [--bundle]        Show health diagnostics (--bundle for redacted JSON)',
      '  perplexity-acp status [--json]          Show concise runtime status (or session status)',
      '  perplexity-acp daemon                   Run persistent-CDP daemon in foreground',
      '  perplexity-acp stop [--if-idle]         Stop background daemon and Managed Chromium',
      '  perplexity-acp uninstall [--yes]        Remove Managed Chromium cache, profile, and local DB',
      '',
      'Utility commands:',
      '  perplexity-acp auth | models [--refresh] | usage | list',
      '  perplexity-acp recover <sessionId> | sync <sessionId> | abandon <sessionId>',
      '',
    ].join('\n'),
  );
}

function askQuestion(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    rl.question(prompt, (answer) => {
      answered = true;
      rl.close();
      resolve(answer.trim());
    });
    rl.once('close', () => {
      if (!answered) resolve('');
    });
  });
}

async function askYesNo(prompt: string, defaultYes = false): Promise<boolean> {
  const answer = await askQuestion(prompt);
  if (!answer) return defaultYes;
  if (/^y(es)?$/i.test(answer)) return true;
  if (/^n(o)?$/i.test(answer)) return false;
  return defaultYes;
}

async function runCli(): Promise<void> {
  if (!isNodeVersionSupported(process.versions.node)) {
    process.stderr.write(`${formatUnsupportedNodeError(process.versions.node)}\n`);
    process.exit(1);
  }

  const [rawCmd, ...rest] = process.argv.slice(2);
  const cmd = rawCmd || 'serve';

  if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    process.exit(0);
  }
  if (cmd === '-v' || cmd === '--version' || cmd === 'version') {
    process.stdout.write(`${getPackageVersion()}\n`);
    process.exit(0);
  }

  // Dynamically import runtime modules AFTER Node >= 22.5.0 preflight passes
  // so older Node runtimes get a clear upgrade error instead of crashing on `node:sqlite`.
  const [
    { startAcpStdioServer },
    { ChromiumManager },
    {
      hasInitializedCookiesStore,
      inspectCookieStorePresence,
      inspectProfileCookiePolicy,
    },
    {
      checkLinuxChromiumSharedLibs,
      copyToClipboard,
      createDownloadProgressReporter,
      createTheme,
      detectShadowedInstall,
      formatHumanDoctor,
      formatHumanStatus,
      formatStepErr,
      formatStepInfo,
      formatStepOk,
      formatStepWarn,
      formatT3Header,
      formatT3SetupCard,
      resolveT3CommandPath,
    },
    { getRuntimePaths, resolveHeadlessMode, writeRuntimeConfig },
    { compareSemver, DaemonClient, getPingBusyCount, getPingConnectedClients },
    { buildDoctorDiagnostics, PerplexityDaemon },
    { StateStore },
    { RingLogger },
    { AdapterError },
  ] = await Promise.all([
    import('./acp/server.js'),
    import('./browser/chromium.js'),
    import('./browser/profile-policy.js'),
    import('./cli/ui.js'),
    import('./config/paths.js'),
    import('./daemon/client.js'),
    import('./daemon/server.js'),
    import('./store/database.js'),
    import('./store/logger.js'),
    import('./types/errors.js'),
  ]);

  if (cmd === 'serve') {
    startAcpStdioServer({ version: getPackageVersion() });
    return;
  }

  const theme = createTheme();
  const out = (msg: string) => process.stdout.write(`${msg}\n`);

  const buildOfflineDoctorReport = (): DoctorReport & {
    error?: string;
    authCached?: boolean;
  } => {
    const paths = getRuntimePaths();
    const logger = new RingLogger(paths.logPath);
    const chromium = new ChromiumManager(paths, logger);
    const st = chromium.getStatus();
    let catalogCount = 0;
    let catalogSource: string | null = null;
    let catalogAge: number | null = null;
    let cachedSignedIn = false;
    let storeError: string | null = null;
    let pending: DoctorReport['pending'];
    if (fs.existsSync(paths.dbPath)) {
      let store: InstanceType<typeof StateStore> | null = null;
      try {
        store = new StateStore(paths.dbPath, { logger, readOnly: true });
        const cached = store.getCatalogCache();
        catalogCount = cached.snapshot?.models.length ?? 0;
        catalogSource = cached.snapshot?.source ?? null;
        catalogAge = cached.ageMs !== null ? Math.round(cached.ageMs / 1000) : null;
        cachedSignedIn = Boolean(cached.snapshot?.accountHash);
        const now = Date.now();
        const pendingCount = store.countPending();
        pending = {
          count: pendingCount,
          oldest: store.listPendingSessions(5).map((entry) => ({
            sessionId: entry.sessionId,
            ageMinutes: Math.max(0, Math.round((now - entry.startedAt) / 60_000)),
            hasWebUrl: entry.hasWebUrl,
            hasBackendUuid: entry.hasBackendUuid,
          })),
          ...(pendingCount > 0
            ? {
                note: 'Offline check cannot inspect live daemon state; a listed turn may still be streaming.',
              }
            : {}),
        };
      } catch (err) {
        storeError = err instanceof Error ? err.message : String(err);
      } finally {
        try {
          store?.close();
        } catch {
          // ignore close errors on corrupt DB
        }
      }
    }
    let diagnostics: DoctorReport['diagnostics'];
    try {
      diagnostics = buildDoctorDiagnostics(paths);
    } catch {
      diagnostics = undefined;
    }
    let recentEvents: DoctorReport['recentEvents'] = [];
    try {
      recentEvents = logger.readRecent(20);
    } catch {
      recentEvents = [];
    }
    return {
      version: getPackageVersion(),
      platform: `${process.platform}-${process.arch}`,
      nodeVersion: process.version,
      homeDir: paths.homeDir,
      chromium: {
        installed: st.installed,
        executableExists: st.executableExists,
        playwrightVersion: st.playwrightVersion,
        manifestStale: st.manifestStale,
        manualLoginActive: st.manualLoginActive,
        runningCdpPid: st.runningCdpPid,
        headless: st.headless,
      },
      daemon: {
        connected: false,
        pid: null,
        cdpConnected: false,
        openTabs: 0,
      },
      auth: {
        signedIn: cachedSignedIn,
        accountPresent: cachedSignedIn,
        errorKind: null,
      },
      catalog: {
        count: catalogCount,
        source: catalogSource,
        ageSeconds: catalogAge,
      },
      diagnostics,
      ...(pending ? { pending } : {}),
      contract: null,
      recentEvents,
      ...(cachedSignedIn ? { authCached: true } : {}),
      ...(storeError ? { error: `state.sqlite unreadable: ${storeError}` } : {}),
    };
  };

  const diagnoseCookiePersistence = (profileDir: string): string | null => {
    const cookies = inspectCookieStorePresence(profileDir);
    const policy = inspectProfileCookiePolicy(profileDir);

    if (policy.managedPolicyConflict) {
      return 'Detected an OS/MDM Chrome/Chromium policy that clears or blocks cookies on exit.';
    }

    if (cookies.perplexityCookieCount === 0 || cookies.persistentCount === 0) {
      const sessionOnlyOrBlocked =
        policy.defaultSetting === 'session_only' ||
        policy.defaultSetting === 'block' ||
        policy.accountDefaultSetting === 'session_only' ||
        policy.accountDefaultSetting === 'block';
      if (sessionOnlyOrBlocked && policy.perplexityException !== 'allow') {
        return 'Chromium cookie policy is set to clear/block cookies on exit without a perplexity.ai allow exception.';
      }
      return (
        'No persistent Perplexity session cookies were saved on disk. ' +
        'This usually means Chromium was closed before sign-in finished, or an email magic link opened in Safari/your default browser instead of Managed Chromium.'
      );
    }

    return null;
  };

  const promptHeadlessPreference = async (
    paths: ReturnType<typeof getRuntimePaths>,
  ): Promise<boolean> => {
    const current = resolveHeadlessMode(paths);
    if (process.env.PERPLEXITY_ACP_HEADLESS) {
      return current.headless;
    }
    const enableHeadless = await askYesNo(
      `\n  Run Chromium silently in the background (no browser window)? ${theme.dim('[Y/n]')} `,
      true,
    );
    writeRuntimeConfig(paths.configPath, { headless: enableHeadless });
    if (enableHeadless !== current.headless) {
      const stopClient = new DaemonClient({ paths });
      const stopped = await stopClient.shutdownAndWait({ stopBrowser: true });
      if (!stopped) {
        const cm = new ChromiumManager(paths);
        await cm.stopCdp().catch(() => {});
      }
    }
    out(
      formatStepOk(
        enableHeadless
          ? 'Background mode set to headless (--headless=new)'
          : 'Background mode set to minimized window',
        theme,
      ),
    );
    return enableHeadless;
  };

  const runLogin = async (
    args: string[],
    options?: { fromSetup?: boolean },
  ): Promise<number> => {
    const forceReauth = args.includes('--force');
    const paths = getRuntimePaths();
    const logger = new RingLogger(paths.logPath);
    const chromium = new ChromiumManager(paths, logger);
    const client = new DaemonClient({ paths });

    if (!options?.fromSetup) {
      out(formatT3Header('Sign in', getPackageVersion(), theme));
    }

    // Step 1: Ensure Managed Chromium is installed
    const status = chromium.getStatus();
    if (!status.installed || status.manifestStale) {
      const actionLabel = status.installed
        ? 'Updating Managed Chromium…'
        : 'Downloading Managed Chromium (~180 MB, one-time setup)…';
      out(formatStepInfo(actionLabel, theme));
      await client.shutdownAndWait({ stopBrowser: true });
      await chromium.stopCdp();
      const progress = createDownloadProgressReporter({ theme });
      try {
        await chromium.install((line) => progress.onLine(line));
        progress.finish(true, 'Managed Chromium installed');
      } catch (err) {
        progress.finish(false, 'Managed Chromium download failed');
        throw err;
      }
    } else {
      out(formatStepOk('Managed Chromium ready', theme));
    }

    // Linux shared-library preflight before launching
    const updatedStatus = chromium.getStatus();
    const missingLibs = checkLinuxChromiumSharedLibs(updatedStatus.executable);
    if (missingLibs.length > 0) {
      out(
        formatStepErr(
          `Missing Linux Chromium shared libraries (${missingLibs.slice(0, 3).join(', ')})`,
          theme,
        ),
      );
      out(`    Run once: ${theme.bold('npx playwright-core install-deps chromium')}`);
      return 1;
    }

    // Step 2: Check whether existing profile is already signed in (skip cold boot on empty profile)
    if (forceReauth) {
      out(formatStepInfo('Starting fresh interactive sign-in (--force)', theme));
    } else if (updatedStatus.manualLoginActive) {
      out(formatStepInfo('Resuming interactive sign-in', theme));
    } else if (!hasInitializedCookiesStore(paths.profileDir)) {
      out(formatStepInfo('Fresh profile — opening sign-in window', theme));
    } else {
      out(formatStepInfo('Checking existing Perplexity session…', theme));
      try {
        const auth = await client.call<{
          authenticated: boolean;
          catalog: CatalogSnapshot;
        }>('auth');
        if (auth.authenticated) {
          const mode = resolveHeadlessMode(paths);
          out(
            formatStepOk(
              `Already signed in · ${auth.catalog.models.length} models · ${mode.headless ? 'headless' : 'minimized window'}`,
              theme,
            ),
          );
          if (!options?.fromSetup) {
            out(`    ${theme.dim('Ready to use in T3 Code.')}\n`);
          }
          client.close();
          return 0;
        }
      } catch {
        out(formatStepInfo('Sign-in required', theme));
      } finally {
        client.close();
      }
    }

    // Step 3 & 4: Interactive sign-in + verification (with TTY retry loop)
    while (true) {
      const stopClient = new DaemonClient({ paths });
      await stopClient.shutdownAndWait({ stopBrowser: true });

      const attachingExisting = chromium.checkManualLoginActive();
      out(
        attachingExisting
          ? formatStepInfo('Attaching to existing sign-in window', theme)
          : formatStepOk('Sign-in window opened', theme),
      );
      const loginResult = await chromium.launchNormalLoginAndWait({
        onMessage: out,
      });

      if (loginResult.trigger === 'cancelled') {
        out(
          formatStepInfo(
            loginResult.attached
              ? 'Detached from sign-in window (existing sign-in browser left open).\n'
              : 'Sign-in cancelled.\n',
            theme,
          ),
        );
        return 1;
      }

      const persistenceHint = diagnoseCookiePersistence(paths.profileDir);
      if (persistenceHint) {
        out(formatStepWarn(persistenceHint, theme));
      }

      out(formatStepInfo('Verifying session in background CDP mode…', theme));
      const verifyClient = new DaemonClient({ paths });
      try {
        const auth = await verifyClient.call<{
          authenticated: boolean;
          catalog: CatalogSnapshot;
        }>('auth');
        const mode = resolveHeadlessMode(paths);
        let finalHeadless = mode.headless;

        out(
          formatStepOk(
            `Connected · ${auth.catalog.models.length} model${auth.catalog.models.length === 1 ? '' : 's'} available`,
            theme,
          ),
        );

        if (!options?.fromSetup) {
          if (mode.source === 'default' && process.stdin.isTTY && !process.env.PERPLEXITY_ACP_HEADLESS) {
            finalHeadless = await promptHeadlessPreference(paths);
          } else if (!finalHeadless) {
            out(
              `    ${theme.dim('Tip: Run `perplexity-acp config headless on` to hide the background browser window.')}`,
            );
          }
          out(`    ${theme.dim(`Ready to use in T3 Code (${finalHeadless ? 'headless' : 'minimized window'}).`)}\n`);
        }
        return 0;
      } catch (err) {
        const ae = AdapterError.fromSerialized(err);
        out('');
        process.stderr.write(`${formatStepErr(`Sign-in verification failed (${ae.kind})`, theme)}\n`);
        process.stderr.write(`    ${ae.message}\n`);
        if (persistenceHint) {
          process.stderr.write(`    ${theme.dim(persistenceHint)}\n`);
        }

        if (!process.stdin.isTTY) {
          process.stderr.write(
            '    Run `perplexity-acp login` again if you closed Chromium before signing in.\n',
          );
          return 1;
        }

        let action = '';
        while (action !== 'r' && action !== 'q') {
          const choice = (
            await askQuestion(
              `\n  ${theme.bold('[R]')} Reopen sign-in   ${theme.bold('[D]')} Diagnostics   ${theme.bold('[Q]')} Quit: `,
            )
          ).toLowerCase();
          if (choice === 'r' || choice === 'retry' || choice === 'reopen') {
            action = 'r';
          } else if (choice === 'd' || choice === 'doctor' || choice === 'diag') {
            out(formatHumanDoctor(buildOfflineDoctorReport(), { theme }));
          } else if (choice === 'q' || choice === 'quit' || choice === '') {
            action = 'q';
          }
        }
        if (action === 'q') {
          return 1;
        }
      } finally {
        verifyClient.close();
      }
    }
  };

  const runSetup = async (args: string[]): Promise<number> => {
    const paths = getRuntimePaths();
    out(formatT3Header('Setup', getPackageVersion(), theme));
    out(formatStepOk(`Node ${process.version} (${process.platform}-${process.arch})`, theme));

    const shadowed = detectShadowedInstall();
    if (shadowed.shadowed.length > 0) {
      out(
        formatStepWarn(
          `Multiple \`perplexity-acp\` binaries on PATH (using ${shadowed.primary}; extra at ${shadowed.shadowed[0]!.entryPath})`,
          theme,
        ),
      );
    }

    const loginCode = await runLogin(args, { fromSetup: true });
    if (loginCode !== 0) {
      return loginCode;
    }

    const noCopy = args.includes('--no-copy');
    const nonInteractive = args.includes('--yes') || args.includes('-y') || !process.stdin.isTTY;

    const mode = resolveHeadlessMode(paths);
    if (mode.source === 'default' && !nonInteractive && !process.env.PERPLEXITY_ACP_HEADLESS) {
      await promptHeadlessPreference(paths);
    } else if (mode.source === 'default' && !mode.headless) {
      out(
        formatStepInfo(
          'Optional: Run `perplexity-acp config headless on` to run windowless',
          theme,
        ),
      );
    }

    const resolved = resolveT3CommandPath();
    out(formatT3SetupCard(resolved, theme).trimEnd());

    if (!noCopy && !nonInteractive) {
      const wantCopy = await askYesNo(
        `  Copy command to clipboard? ${theme.dim('[Y/n]')} `,
        true,
      );
      if (wantCopy) {
        if (copyToClipboard(resolved.command)) {
          out(formatStepOk('Copied command to clipboard', theme));
        } else {
          out(formatStepInfo('Clipboard tool unavailable — copy the command above manually', theme));
        }
      }
    }

    out(`\n  ${theme.dim('Setup complete. Add Perplexity in T3 Code and start chatting.')}\n`);
    return 0;
  };

  const runLogout = async (): Promise<number> => {
    const paths = getRuntimePaths();
    const logger = new RingLogger(paths.logPath);
    const chromium = new ChromiumManager(paths, logger);
    const client = new DaemonClient({ paths, checkVersion: false });

    await client.shutdownAndWait({ stopBrowser: true });
    await chromium.logout();

    if (fs.existsSync(paths.dbPath)) {
      let store: InstanceType<typeof StateStore> | null = null;
      try {
        store = new StateStore(paths.dbPath, { logger });
        store.setMeta('catalog_cache', null);
      } catch (err) {
        out(
          formatStepWarn(
            `Could not clear cached catalog in state.sqlite (${err instanceof Error ? err.message : String(err)}).`,
            theme,
          ),
        );
      } finally {
        try {
          store?.close();
        } catch {
          // ignore
        }
      }
    }

    out(formatStepOk('Signed out of Perplexity (browser binary kept).', theme));
    return 0;
  };

  const runUninstall = async (args: string[]): Promise<number> => {
    const paths = getRuntimePaths();
    const yes = args.includes('--yes') || args.includes('-y');
    if (!yes) {
      const confirmed = await askYesNo(
        `Remove Managed Chromium binary cache, browser profile, sessions, and logs at:\n  ${paths.homeDir}\nContinue? [y/N] `,
        false,
      );
      if (!confirmed) {
        out('Uninstall cancelled.');
        return 0;
      }
    }

    const client = new DaemonClient({ paths, checkVersion: false });
    await client.shutdownAndWait({ stopBrowser: true });

    const chromium = new ChromiumManager(paths);
    await chromium.uninstall();
    out(formatStepOk(`Removed all Perplexity ACP local data at ${paths.homeDir}`, theme));
    return 0;
  };

  const runDoctor = async (args: string[]): Promise<number> => {
    const bundle = args.includes('--bundle') || args.includes('--json');
    const offline = args.includes('--offline');
    const cliVersion = getPackageVersion();
    const paths = getRuntimePaths();
    const client = new DaemonClient({ paths, checkVersion: false });

    let report: DoctorReport & {
      auth: DoctorReport['auth'] & { liveChecked?: boolean };
      error?: string;
      cliVersion?: string;
      versionMismatch?: boolean;
      authCached?: boolean;
    };
    try {
      report = await client.call<
        DoctorReport & {
          auth: DoctorReport['auth'] & { liveChecked?: boolean };
          authCached?: boolean;
        }
      >('doctor', { liveProbe: !offline }, { autostart: !offline });
      if (
        report.auth.signedIn &&
        (offline || report.authCached === true || report.auth.liveChecked === false)
      ) {
        report.authCached = true;
      }
    } catch {
      report = buildOfflineDoctorReport();
    } finally {
      client.close();
    }

    if (report.daemon.connected && report.version !== cliVersion) {
      report.cliVersion = cliVersion;
      report.versionMismatch = true;
    }

    if (bundle) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      const chromium = new ChromiumManager(paths);
      const st = chromium.getStatus();
      const missingLinuxLibs = checkLinuxChromiumSharedLibs(st.executable);
      const { shadowed } = detectShadowedInstall();
      process.stdout.write(
        `${formatHumanDoctor(report, {
          theme,
          missingLinuxLibs,
          shadowedBins: shadowed,
          cliVersion,
          authCached: report.authCached,
        })}\n`,
      );
    }
    return 0;
  };

  const runDaemon = async (args: string[]): Promise<number> => {
    const autostart = args.includes('--autostart');
    const daemon = new PerplexityDaemon({
      autostart,
      version: getPackageVersion(),
    });

    await daemon.start();

    const shutdown = async () => {
      await daemon.stop({ stopBrowser: true });
      process.exit(0);
    };
    process.once('SIGTERM', () => void shutdown());
    process.once('SIGINT', () => void shutdown());

    await new Promise<void>(() => {});
    return 0;
  };

  const runStop = async (args: string[] = []): Promise<number> => {
    const ifIdle = args.includes('--if-idle');
    const paths = getRuntimePaths();
    const client = new DaemonClient({ paths, checkVersion: false });

    if (ifIdle) {
      let ping: DaemonPingInfo | null = null;
      try {
        ping = await client.call<DaemonPingInfo>(
          'ping',
          {},
          { autostart: false, timeoutMs: 2500 },
        );
      } catch (err) {
        client.close();
        const ae = AdapterError.fromSerialized(err);
        const reason = typeof ae.details?.reason === 'string' ? ae.details.reason : null;
        if (reason === 'not_running') {
          out(formatStepInfo('No running daemon found.', theme));
          return 0;
        }
        if (reason === 'socket_security') {
          out(
            formatStepWarn(
              `Daemon present but untrusted (${ae.message}); skipped stop.`,
              theme,
            ),
          );
          return 5;
        }
        out(
          formatStepWarn(
            `Daemon present but not responding (${ae.message}); skipped stop.`,
            theme,
          ),
        );
        return 4;
      }

      const cliVersion = getPackageVersion();
      const daemonVersion =
        typeof ping?.version === 'string' && ping.version.trim() ? ping.version.trim() : null;
      const busyCount = getPingBusyCount(ping);
      const connectedClients = getPingConnectedClients(ping);

      const isLegacyOlder =
        busyCount === null &&
        connectedClients === null &&
        Boolean(daemonVersion) &&
        compareSemver(cliVersion, daemonVersion!) === 1;
      if (isLegacyOlder) {
        client.close();
        out(
          formatStepWarn(
            `Legacy daemon v${daemonVersion} is running (activity unknown) — skipped stop; run \`perplexity-acp stop\` to finish upgrading.`,
            theme,
          ),
        );
        return 3;
      }

      if (busyCount !== 0 || connectedClients !== 1) {
        client.close();
        const detail =
          busyCount === null || connectedClients === null
            ? 'Daemon activity could not be verified'
            : 'Daemon is currently active';
        out(
          formatStepWarn(
            `${detail} — skipped stop. Run \`perplexity-acp stop\` when idle.`,
            theme,
          ),
        );
        return 0;
      }

      const stoppedDaemon = await client.shutdownAndWait({ stopBrowser: true });
      if (stoppedDaemon) {
        out(formatStepOk('Stopped Perplexity ACP daemon and Managed Chromium.', theme));
      } else {
        out(formatStepInfo('No running daemon found.', theme));
      }
      return 0;
    }

    const stoppedDaemon = await client.shutdownAndWait({ stopBrowser: true });
    if (stoppedDaemon) {
      out(formatStepOk('Stopped Perplexity ACP daemon and Managed Chromium.', theme));
    } else {
      const chromium = new ChromiumManager(paths);
      await chromium.stopCdp();
      out(formatStepInfo('No running daemon found (ensured Managed Chromium is stopped).', theme));
    }
    return 0;
  };

  const runConfig = async (args: string[]): Promise<number> => {
    const paths = getRuntimePaths();
    const [key, rawVal] = args;

    if (!key || (key === 'headless' && !rawVal)) {
      const mode = resolveHeadlessMode(paths);
      process.stdout.write(
        `headless: ${mode.headless ? 'on' : 'off'} (source: ${mode.source})\n` +
          `config file: ${paths.configPath}\n`,
      );
      return 0;
    }

    if (key !== 'headless') {
      process.stderr.write(`Unknown config key: ${key}\nSupported keys: headless (on|off)\n`);
      return 2;
    }

    const normalized = (rawVal || '').trim().toLowerCase();
    let headless: boolean;
    if (normalized === 'on' || normalized === 'true' || normalized === '1' || normalized === 'yes') {
      headless = true;
    } else if (normalized === 'off' || normalized === 'false' || normalized === '0' || normalized === 'no') {
      headless = false;
    } else {
      process.stderr.write(`Invalid value for headless: "${rawVal}". Expected "on" or "off".\n`);
      return 2;
    }

    writeRuntimeConfig(paths.configPath, { headless });

    const client = new DaemonClient({ paths, checkVersion: false });
    const stopped = await client.shutdownAndWait({ stopBrowser: true });
    if (!stopped) {
      const chromium = new ChromiumManager(paths);
      await chromium.stopCdp().catch(() => {});
    }

    out(
      formatStepOk(
        `Managed Chromium headless mode: ${headless ? 'on (--headless=new, no window)' : 'off (minimized window)'}`,
        theme,
      ),
    );
    out(formatStepInfo('Stopped running background Chromium so the change takes effect next turn.', theme));
    if (process.env.PERPLEXITY_ACP_HEADLESS) {
      out(
        formatStepWarn(
          `PERPLEXITY_ACP_HEADLESS=${process.env.PERPLEXITY_ACP_HEADLESS} is set in this shell and overrides config.json.`,
          theme,
        ),
      );
    }
    return 0;
  };

  const runStatus = async (args: string[]): Promise<number> => {
    const wantJson = args.includes('--json');
    const positional = args.filter((a) => !a.startsWith('-'));
    const sid = positional[0];
    const cliVersion = getPackageVersion();
    const paths = getRuntimePaths();
    const client = new DaemonClient({ paths, checkVersion: false });

    interface PingPayload {
      ok?: boolean;
      pid?: number;
      version?: string;
      cdpConnected?: boolean;
      openTabs?: number;
      activePrompts?: number;
      busy?: number;
      queueSize?: number;
      queueRunning?: boolean;
      connectedClients?: number;
      lastAuth?: {
        signedIn: boolean;
        accountHash: string | null;
        errorKind: string | null;
        checkedAt: number;
      } | null;
    }

    try {
      if (sid) {
        try {
          const res = await client.call('session_status', { sessionId: sid });
          process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
          return 0;
        } catch (err) {
          if (wantJson) {
            const ae = AdapterError.fromSerialized(err);
            process.stdout.write(
              `${JSON.stringify({ ok: false, kind: ae.kind, error: ae.message }, null, 2)}\n`,
            );
            return 1;
          }
          throw err;
        }
      }

      if (wantJson) {
        try {
          const ping = await client.call<PingPayload>(
            'ping',
            {},
            { autostart: false, timeoutMs: 2500 },
          );
          const payload = {
            ...ping,
            daemonRunning: true,
            cliVersion,
            ...(ping?.version && ping.version !== cliVersion ? { versionMismatch: true } : {}),
          };
          process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
          return 0;
        } catch (err) {
          const ae = AdapterError.fromSerialized(err);
          process.stdout.write(
            `${JSON.stringify(
              {
                ok: false,
                daemonRunning: false,
                version: cliVersion,
                error: ae.message,
              },
              null,
              2,
            )}\n`,
          );
          return 0;
        }
      }

      let ping: PingPayload | null = null;
      try {
        ping = await client.call<PingPayload>(
          'ping',
          {},
          { autostart: false, timeoutMs: 2500 },
        );
      } catch {
        ping = null;
      }

      const chromium = new ChromiumManager(paths);
      const st = chromium.getStatus();
      let cachedSignedIn = false;
      let modelCount = 0;
      let cachedAgeSeconds: number | null = null;
      let storeError: string | null = null;
      let pendingCount = 0;
      if (fs.existsSync(paths.dbPath)) {
        let store: InstanceType<typeof StateStore> | null = null;
        try {
          store = new StateStore(paths.dbPath, { readOnly: true });
          const cached = store.getCatalogCache();
          cachedSignedIn = Boolean(cached.snapshot?.accountHash);
          modelCount = cached.snapshot?.models.length ?? 0;
          cachedAgeSeconds = cached.ageMs !== null ? Math.round(cached.ageMs / 1000) : null;
          pendingCount = store.countPending();
        } catch (err) {
          storeError = err instanceof Error ? err.message : String(err);
        } finally {
          try {
            store?.close();
          } catch {
            // ignore close errors on corrupt DB
          }
        }
      }

      let signedIn = cachedSignedIn;
      let authStatus: 'live' | 'cached' | 'signed_out' | 'error' = cachedSignedIn
        ? 'cached'
        : 'signed_out';
      let authCacheAgeSeconds: number | null = cachedAgeSeconds;
      let authErrorKind: string | null = null;

      const applyPingLastAuth = (lastAuth: NonNullable<PingPayload['lastAuth']>) => {
        const ageSec = Math.max(0, Math.round((Date.now() - lastAuth.checkedAt) / 1000));
        if (lastAuth.signedIn) {
          signedIn = true;
          if (ageSec <= 300) {
            authStatus = 'live';
            authCacheAgeSeconds = null;
          } else {
            authStatus = 'cached';
            authCacheAgeSeconds = ageSec;
          }
        } else {
          signedIn = false;
          authErrorKind = lastAuth.errorKind;
          authStatus =
            lastAuth.errorKind && lastAuth.errorKind !== 'session_not_signed_in'
              ? 'error'
              : 'signed_out';
        }
      };

      const busyCount = getPingBusyCount(ping);
      const daemonIdle = busyCount === 0;
      const lastAuthAgeSec =
        ping?.lastAuth != null
          ? Math.max(0, Math.round((Date.now() - ping.lastAuth.checkedAt) / 1000))
          : null;
      const lastAuthFresh = lastAuthAgeSec !== null && lastAuthAgeSec <= 300;

      if (ping?.lastAuth && (lastAuthFresh || !ping.cdpConnected || !daemonIdle)) {
        applyPingLastAuth(ping.lastAuth);
      } else if (ping?.cdpConnected && daemonIdle) {
        try {
          const auth = await client.call<{
            authenticated: boolean;
            catalog?: CatalogSnapshot;
          }>('auth', {}, { autostart: false, timeoutMs: 3000 });
          if (auth.authenticated) {
            signedIn = true;
            authStatus = 'live';
            modelCount = auth.catalog?.models?.length ?? modelCount;
            authCacheAgeSeconds = null;
          } else {
            signedIn = false;
            authStatus = 'signed_out';
          }
        } catch (err) {
          const ae = AdapterError.fromSerialized(err);
          if (ae.kind === 'browser_unavailable' && /timed out/i.test(ae.message)) {
            if (ping.lastAuth) {
              applyPingLastAuth(ping.lastAuth);
            }
          } else {
            signedIn = false;
            authErrorKind = ae.kind;
            authStatus = ae.kind === 'session_not_signed_in' ? 'signed_out' : 'error';
          }
        }
      }

      const { shadowed } = detectShadowedInstall();
      process.stdout.write(
        formatHumanStatus(
          {
            version: cliVersion,
            daemonRunning: Boolean(ping),
            daemonPid: ping?.pid ?? null,
            daemonVersion: ping?.version ?? null,
            cdpConnected: Boolean(ping?.cdpConnected),
            openTabs: ping?.openTabs ?? 0,
            chromiumInstalled: st.installed,
            headless: st.headless,
            signedIn,
            modelCount,
            authStatus,
            authCacheAgeSeconds,
            authErrorKind,
            storeError,
            pendingCount,
            activePromptCount: busyCount,
            shadowedBins: shadowed,
          },
          theme,
        ),
      );
      return 0;
    } finally {
      client.close();
    }
  };

  const runRpcUtility = async (utilCmd: string, args: string[]): Promise<number> => {
    const paths = getRuntimePaths();
    const readOnlyUtils = new Set(['list', 'usage', 'models', 'auth']);
    const client = new DaemonClient({
      paths,
      checkVersion: !readOnlyUtils.has(utilCmd),
    });
    try {
      switch (utilCmd) {
        case 'auth': {
          const res = await client.call('auth');
          process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
          return 0;
        }
        case 'models': {
          const res = await client.call('models', { forceRefresh: args.includes('--refresh') });
          process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
          return 0;
        }
        case 'usage': {
          const res = await client.call('usage', { sessionId: args[0] });
          process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
          return 0;
        }
        case 'list': {
          const res = await client.call('session_list');
          process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
          return 0;
        }
        case 'recover':
        case 'sync':
        case 'abandon': {
          const sid = args[0];
          if (!sid) {
            process.stderr.write(`Usage: perplexity-acp ${utilCmd} <sessionId>\n`);
            return 2;
          }
          const method =
            utilCmd === 'recover'
              ? 'session_recover'
              : utilCmd === 'sync'
                ? 'session_sync'
                : 'session_abandon';
          const res = await client.call(method, { sessionId: sid });
          process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
          return 0;
        }
        default:
          return 2;
      }
    } catch (err) {
      const ae = AdapterError.fromSerialized(err);
      process.stderr.write(`Error (${ae.kind}): ${ae.message}\n`);
      return 1;
    } finally {
      client.close();
    }
  };

  let code = 0;
  try {
    switch (cmd) {
      case 'setup':
        code = await runSetup(rest);
        break;
      case 'login':
        code = await runLogin(rest);
        break;
      case 'logout':
        code = await runLogout();
        break;
      case 'config':
        code = await runConfig(rest);
        break;
      case 'doctor':
        code = await runDoctor(rest);
        break;
      case 'status':
        code = await runStatus(rest);
        break;
      case 'daemon':
        code = await runDaemon(rest);
        break;
      case 'stop':
        code = await runStop(rest);
        break;
      case 'uninstall':
        code = await runUninstall(rest);
        break;
      case 'auth':
      case 'models':
      case 'usage':
      case 'list':
      case 'recover':
      case 'sync':
      case 'abandon':
        code = await runRpcUtility(cmd, rest);
        break;
      default:
        process.stderr.write(`Unknown command: ${cmd}\n\n`);
        printHelp();
        code = 2;
    }
  } catch (err) {
    const ae = AdapterError.fromSerialized(err);
    if (rest.includes('--json') || rest.includes('--bundle')) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, kind: ae.kind, error: ae.message }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`${formatStepErr(`Error (${ae.kind}): ${ae.message}`, theme)}\n`);
    }
    code = 1;
  }
  process.exit(code);
}

void runCli();
