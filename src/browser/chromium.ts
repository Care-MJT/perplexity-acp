import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { ensurePrivateDir, resolveHeadlessMode, type RuntimePaths } from '../config/paths.js';
import type { RingLogger } from '../store/logger.js';
import { AdapterError } from '../types/errors.js';
import {
  ensureProfileCookiePolicy,
  waitForSingletonLockRemoval,
} from './profile-policy.js';

const require = createRequire(import.meta.url);

export interface BrowserManifest {
  executable: string;
  playwright: string;
  installedAt: string;
  platform: string;
  arch: string;
}

export interface ManualLoginMarker {
  pid: number;
  startedAt: string;
  reason?: string;
}

export interface DevToolsEndpoint {
  port: number;
  wsPath: string;
  wsUrl: string;
}

export interface ChromiumStatus {
  installed: boolean;
  executable: string | null;
  executableExists: boolean;
  playwrightVersion: string | null;
  manifestStale: boolean;
  manualLoginActive: boolean;
  runningCdpPid: number | null;
  headless: boolean;
}

export function getPlaywrightVersion(): string | null {
  try {
    const pkg = require('playwright-core/package.json') as { version?: string };
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

export function getPlaywrightCliPath(): string {
  const pkgPath = require.resolve('playwright-core/package.json');
  return path.join(path.dirname(pkgPath), 'cli.js');
}

export function readBrowserManifest(manifestPath: string): BrowserManifest | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Partial<BrowserManifest>;
    if (parsed && typeof parsed.executable === 'string') {
      return {
        executable: parsed.executable,
        playwright: typeof parsed.playwright === 'string' ? parsed.playwright : '',
        installedAt: typeof parsed.installedAt === 'string' ? parsed.installedAt : '',
        platform: typeof parsed.platform === 'string' ? parsed.platform : process.platform,
        arch: typeof parsed.arch === 'string' ? parsed.arch : process.arch,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeBrowserManifest(manifestPath: string, manifest: BrowserManifest): void {
  ensurePrivateDir(path.dirname(manifestPath));
  const tmp = `${manifestPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, manifestPath);
}

export function resolveManagedExecutable(
  paths: RuntimePaths,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const override = env.PERPLEXITY_ACP_CHROMIUM_BINARY?.trim();
  if (override) {
    const resolved = path.resolve(override);
    return isExecutableFile(resolved) ? resolved : null;
  }

  const manifest = readBrowserManifest(paths.manifestPath);
  if (!manifest?.executable) {
    return null;
  }
  try {
    const browsersRoot = fs.realpathSync(paths.browsersDir);
    const resolved = fs.realpathSync(manifest.executable);
    if (!resolved.startsWith(`${browsersRoot}${path.sep}`)) {
      return null;
    }
    return isExecutableFile(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

export function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function acquireSetupLock(lockDir: string): () => void {
  ensurePrivateDir(path.dirname(lockDir));
  const pidFile = path.join(lockDir, 'pid');

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      fs.writeFileSync(pidFile, String(process.pid), { encoding: 'utf8', mode: 0o600 });
      return () => {
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw err;
      }
      let pid = Number.NaN;
      try {
        pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      } catch {
        // ignore
      }
      if (isPidAlive(pid)) {
        throw new AdapterError(
          'busy',
          'Another Managed Chromium setup is already running. Wait for it to finish and retry.',
        );
      }
      let ageMs = Number.POSITIVE_INFINITY;
      try {
        ageMs = Date.now() - fs.statSync(lockDir).mtimeMs;
      } catch {
        // ignore
      }
      if (!Number.isInteger(pid) && ageMs < 10_000) {
        throw new AdapterError(
          'busy',
          'Another Managed Chromium setup just started. Wait a moment and retry.',
        );
      }
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  }

  throw new AdapterError('busy', 'Could not acquire Managed Chromium setup lock.');
}

export function buildCdpLaunchArgs(profileDir: string, headless: boolean): string[] {
  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--lang=en-US',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-sync',
    '--disable-features=Translate',
  ];
  if (headless) {
    args.push('--headless=new', '--window-size=1440,900');
  } else {
    args.push('--start-minimized');
  }
  args.push('about:blank');
  return args;
}

export function buildNormalLoginArgs(
  profileDir: string,
  targetUrl = 'https://www.perplexity.ai/',
): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    '--lang=en-US',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--new-window',
    '--window-size=1100,820',
    '--window-position=120,80',
    targetUrl,
  ];
}

export class ChromiumManager {
  private readonly paths: RuntimePaths;
  private readonly logger?: RingLogger;
  private readonly cdpPidPath: string;
  private child: ChildProcess | null = null;

  constructor(paths: RuntimePaths, logger?: RingLogger) {
    this.paths = paths;
    this.logger = logger;
    this.cdpPidPath = path.join(paths.homeDir, 'chromium-cdp.pid');
  }

  isHeadlessEnabled(): boolean {
    return resolveHeadlessMode(this.paths).headless;
  }

  getStatus(): ChromiumStatus {
    const manifest = readBrowserManifest(this.paths.manifestPath);
    const pwVersion = getPlaywrightVersion();
    const executable = resolveManagedExecutable(this.paths);
    const manualLoginActive = this.checkManualLoginActive();
    const runningCdpPid = this.getRunningCdpPid();
    return {
      installed: Boolean(executable),
      executable,
      executableExists: Boolean(executable && isExecutableFile(executable)),
      playwrightVersion: pwVersion,
      manifestStale: Boolean(manifest && pwVersion && manifest.playwright !== pwVersion),
      manualLoginActive,
      runningCdpPid,
      headless: this.isHeadlessEnabled(),
    };
  }

  /**
   * Reads the manual-login marker if its PID is a verified managed browser for this profile;
   * self-heals stale, recycled, or corrupt markers.
   */
  readManualLoginMarker(): ManualLoginMarker | null {
    if (!fs.existsSync(this.paths.loginMarkerPath)) {
      return null;
    }
    try {
      const raw = JSON.parse(
        fs.readFileSync(this.paths.loginMarkerPath, 'utf8'),
      ) as Partial<ManualLoginMarker>;
      if (
        typeof raw.pid === 'number' &&
        isLikelyManagedBrowserPid(raw.pid, this.paths.profileDir)
      ) {
        return {
          pid: raw.pid,
          startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : new Date().toISOString(),
          reason: typeof raw.reason === 'string' ? raw.reason : undefined,
        };
      }
      // Process exited or PID was recycled to an unrelated process — self-heal stale marker!
      fs.rmSync(this.paths.loginMarkerPath, { force: true });
      this.logger?.info('manual_login_stale_cleared', { stalePid: raw.pid ?? null });
      return null;
    } catch {
      fs.rmSync(this.paths.loginMarkerPath, { force: true });
      this.logger?.info('manual_login_corrupt_cleared');
      return null;
    }
  }

  /**
   * Self-healing manual-login check: if the marker exists on disk but the
   * recorded login browser PID has already exited, automatically clear it so
   * users never get wedged after closing the login window.
   */
  checkManualLoginActive(): boolean {
    return this.readManualLoginMarker() !== null;
  }

  readDevToolsEndpoint(): DevToolsEndpoint | null {
    const portFile = path.join(this.paths.profileDir, 'DevToolsActivePort');
    try {
      const lines = fs
        .readFileSync(portFile, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const port = Number.parseInt(lines[0] || '', 10);
      const wsPath = lines[1] || '';
      if (!Number.isInteger(port) || port <= 0 || port > 65535 || !wsPath.startsWith('/')) {
        return null;
      }
      return {
        port,
        wsPath,
        wsUrl: `ws://127.0.0.1:${port}${wsPath}`,
      };
    } catch {
      return null;
    }
  }

  getRunningCdpPid(): number | null {
    if (
      this.child?.pid &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      isPidAlive(this.child.pid)
    ) {
      return this.child.pid;
    }
    try {
      const pid = Number.parseInt(fs.readFileSync(this.cdpPidPath, 'utf8').trim(), 10);
      if (isPidAlive(pid)) {
        const executable = resolveManagedExecutable(this.paths);
        if (isLikelyManagedBrowserPid(pid, this.paths.profileDir, executable)) {
          return pid;
        }
        this.logger?.warn('chromium_cdp_pid_mismatch', { pid });
        this.cleanupPidFile();
      }
    } catch {
      // ignore
    }
    return null;
  }

  async install(onOutput?: (line: string) => void): Promise<string> {
    ensurePrivateDir(this.paths.homeDir);
    ensurePrivateDir(this.paths.browsersDir);
    const release = acquireSetupLock(this.paths.setupLockDir);

    try {
      const cliPath = getPlaywrightCliPath();
      this.logger?.info('chromium_install_start');

      await new Promise<void>((resolve, reject) => {
        const proc = spawn(process.execPath, [cliPath, 'install', '--no-shell', 'chromium'], {
          env: {
            ...process.env,
            PLAYWRIGHT_BROWSERS_PATH: this.paths.browsersDir,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        const forward = (stream: NodeJS.ReadableStream | null) => {
          if (!stream) return;
          stream.setEncoding('utf8');
          stream.on('data', (chunk: string) => {
            if (onOutput) {
              for (const line of chunk.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (trimmed) onOutput(trimmed);
              }
            }
          });
        };

        forward(proc.stdout);
        forward(proc.stderr);

        proc.once('error', (err) => {
          reject(
            new AdapterError(
              'browser_unavailable',
              `Failed to launch Managed Chromium installer: ${err.message}`,
              { cause: err },
            ),
          );
        });
        proc.once('close', (code, signal) => {
          if (code === 0) {
            resolve();
          } else {
            const detail = signal ? `signal ${signal}` : `exit ${code ?? 'unknown'}`;
            reject(
              new AdapterError(
                'browser_unavailable',
                `Managed Chromium download failed (${detail}). Your profile and sessions were not modified.`,
              ),
            );
          }
        });
      });

      process.env.PLAYWRIGHT_BROWSERS_PATH = this.paths.browsersDir;
      const { chromium } = await import('playwright-core');
      const executable = chromium.executablePath();
      if (!isExecutableFile(executable)) {
        throw new AdapterError(
          'browser_unavailable',
          'Managed Chromium download completed but the executable was not found. Retry `perplexity-acp login`.',
        );
      }

      const manifest: BrowserManifest = {
        executable,
        playwright: getPlaywrightVersion() || 'unknown',
        installedAt: new Date().toISOString(),
        platform: process.platform,
        arch: process.arch,
      };
      writeBrowserManifest(this.paths.manifestPath, manifest);
      this.logger?.info('chromium_install_done', { playwright: manifest.playwright });
      return executable;
    } finally {
      release();
    }
  }

  /**
   * Ensure Managed Chromium is running in CDP mode and return its WebSocket endpoint.
   * Never downloads a browser automatically during runtime requests.
   */
  async ensureCdpRunning(options?: {
    timeoutMs?: number;
    existingProbeTimeoutMs?: number;
    perProbeTimeoutMs?: number;
  }): Promise<DevToolsEndpoint> {
    if (this.checkManualLoginActive()) {
      throw new AdapterError(
        'browser_unavailable',
        'Managed Chromium is currently open for manual sign-in. Complete sign-in and press Enter (or quit the login browser) to resume.',
      );
    }

    const executable = resolveManagedExecutable(this.paths);
    if (!executable) {
      throw new AdapterError(
        'browser_unavailable',
        'Managed Chromium is not installed yet. Click "Sign in" in T3 Code (or run `perplexity-acp login`) to set it up automatically.',
      );
    }

    // Reuse existing live CDP browser if DevToolsActivePort is reachable.
    // Restart quickly only when clearly unusable (missing/stale DevToolsActivePort or
    // ECONNREFUSED). If probes merely time out while the port file exists (e.g. sleep/wake
    // or heavy CPU), retry for longer (~10s) before stopping and respawning.
    const existingPid = this.getRunningCdpPid();
    if (existingPid) {
      const existingBudgetMs = options?.existingProbeTimeoutMs ?? 10_000;
      const perProbeMs = options?.perProbeTimeoutMs ?? 2000;
      const existingDeadline = Date.now() + existingBudgetMs;
      let missingPortCount = 0;
      let refusedCount = 0;
      let loggedTimeoutRetry = false;
      let restartReason = 'unresponsive';

      while (isPidAlive(existingPid)) {
        const existingEndpoint = this.readDevToolsEndpoint();
        if (!existingEndpoint) {
          missingPortCount += 1;
          restartReason = 'missing_port_file';
          if (missingPortCount >= 3 || Date.now() >= existingDeadline) {
            break;
          }
          await sleep(200);
          continue;
        }

        missingPortCount = 0;
        const probe = await this.probeDevToolsPort(existingEndpoint.port, perProbeMs);
        if (probe === 'ok') {
          return existingEndpoint;
        }
        if (probe === 'refused') {
          refusedCount += 1;
          restartReason = 'connection_refused';
          if (refusedCount >= 2 || Date.now() >= existingDeadline) {
            break;
          }
          await sleep(200);
          continue;
        }

        // Timeout or transient error while DevToolsActivePort is present and PID is alive:
        // keep retrying up to existingBudgetMs instead of killing a waking/busy browser.
        refusedCount = 0;
        restartReason = probe === 'timeout' ? 'probe_timeout' : 'probe_error';
        if (!loggedTimeoutRetry) {
          loggedTimeoutRetry = true;
          this.logger?.warn('chromium_cdp_probe_timeout_retrying', {
            pid: existingPid,
            port: existingEndpoint.port,
            budgetMs: existingBudgetMs,
          });
        }
        if (Date.now() >= existingDeadline) {
          break;
        }
        await sleep(300);
      }

      if (!isPidAlive(existingPid)) {
        restartReason = 'process_exited';
      }
      this.logger?.warn('chromium_cdp_unresponsive_restarting', {
        pid: existingPid,
        reason: restartReason,
      });
      await this.stopCdp();
    }

    // Clear stale DevToolsActivePort before launching fresh instance.
    const portFile = path.join(this.paths.profileDir, 'DevToolsActivePort');
    try {
      fs.rmSync(portFile, { force: true });
    } catch {
      // ignore
    }

    ensurePrivateDir(this.paths.profileDir);
    const { headless, source: headlessSource } = resolveHeadlessMode(this.paths);
    if (!headless) {
      assertDisplayAvailableIfLinux();
    }

    ensureProfileCookiePolicy(this.paths.profileDir, {
      backupDir: path.join(this.paths.homeDir, 'preferences-backups'),
      logger: this.logger,
      checkLivePid: () => Boolean(this.getRunningCdpPid()),
    });

    const args = buildCdpLaunchArgs(this.paths.profileDir, headless);

    this.logger?.info('chromium_cdp_launch', {
      platform: process.platform,
      headless,
      headlessSource,
    });

    const stderrLogPath = path.join(this.paths.homeDir, 'chromium-startup.log');
    let stderrFd: number | null = null;
    if (process.platform === 'linux') {
      try {
        stderrFd = fs.openSync(stderrLogPath, 'w', 0o600);
        try {
          fs.fchmodSync(stderrFd, 0o600);
        } catch {
          // ignore
        }
      } catch {
        stderrFd = null;
      }
    }

    let proc: ChildProcess;
    try {
      proc = spawn(executable, args, {
        detached: true,
        stdio: ['ignore', 'ignore', stderrFd ?? 'ignore'],
        env: {
          ...process.env,
          LANG: 'en_US.UTF-8',
        },
      });
    } finally {
      if (stderrFd !== null) {
        try {
          fs.closeSync(stderrFd);
        } catch {
          // ignore
        }
      }
    }

    // Attach 'error' listener immediately so ENOENT/EACCES never crashes the daemon.
    let spawnError: Error | null = null;
    const spawnErrorPromise = new Promise<Error>((resolve) => {
      proc.once('error', (err) => {
        spawnError = err;
        resolve(err);
      });
    });

    if (!proc.pid) {
      const err = await Promise.race([
        spawnErrorPromise,
        sleep(500).then(() => new Error('Chromium process failed to spawn (no PID)')),
      ]);
      readAndCleanStartupLog(stderrLogPath);
      throw new AdapterError(
        'browser_unavailable',
        `Failed to launch Managed Chromium: ${err.message}`,
        { cause: err },
      );
    }

    proc.unref();
    this.child = proc;

    fs.writeFileSync(this.cdpPidPath, String(proc.pid), { encoding: 'utf8', mode: 0o600 });
    tightenFileMode(this.cdpPidPath, 0o600);

    const deadline = Date.now() + (options?.timeoutMs ?? 20_000);
    while (Date.now() < deadline) {
      if (spawnError) {
        if (this.child === proc) this.child = null;
        this.cleanupPidFile();
        readAndCleanStartupLog(stderrLogPath);
        throw new AdapterError(
          'browser_unavailable',
          `Failed to launch Managed Chromium: ${(spawnError as Error).message}`,
          { cause: spawnError },
        );
      }
      if (proc.exitCode !== null || proc.signalCode !== null) {
        if (this.child === proc) this.child = null;
        this.cleanupPidFile();
        const stderrText = readAndCleanStartupLog(stderrLogPath);
        throw buildEarlyExitError(proc.exitCode, stderrText, proc.signalCode);
      }
      const endpoint = this.readDevToolsEndpoint();
      if (endpoint && (await this.canConnectDevTools(endpoint.port))) {
        try {
          fs.rmSync(stderrLogPath, { force: true });
        } catch {
          // ignore
        }
        this.logger?.info('chromium_cdp_ready', { port: endpoint.port, pid: proc.pid ?? null });
        return endpoint;
      }
      await sleep(150);
    }

    // Clean up timed-out child, pid file, and startup stderr log before throwing.
    const timedOutPid = proc.pid;
    if (timedOutPid && isPidAlive(timedOutPid)) {
      await terminatePid(timedOutPid, 3000);
      await waitForSingletonLockRemoval(this.paths.profileDir, 2000);
    }
    if (this.child === proc) {
      this.child = null;
    }
    this.cleanupPidFile();
    readAndCleanStartupLog(stderrLogPath);

    throw new AdapterError(
      'browser_unavailable',
      'Timed out waiting for Managed Chromium CDP endpoint to become ready.',
    );
  }

  /**
   * Stop any owned CDP Chromium process cleanly and wait for Chromium to release `SingletonLock`.
   */
  async stopCdp(graceMs = 4000): Promise<void> {
    const pid = this.getRunningCdpPid();
    if (!pid) {
      this.cleanupPidFile();
      return;
    }
    this.logger?.info('chromium_cdp_stop', { pid });
    await terminatePid(pid, graceMs);
    this.child = null;
    this.cleanupPidFile();
    await waitForSingletonLockRemoval(this.paths.profileDir, 3000);
  }

  /**
   * Launch Managed Chromium in normal mode (no `--remote-debugging-port`) so
   * Google OAuth / Apple / Passkeys / Cloudflare sign-in work natively.
   *
   * Hardened against:
   * - Buffered/accidental terminal newlines right after launch (`stdinGraceMs` + confirmation)
   * - Chromium browser sign-in pulling synced `cookies = 4` policies (`ensureProfileCookiePolicy` + `--disable-sync`)
   * - Backgrounded windows on macOS/Windows (activation polling + `[R]` focus shortcut)
   * - macOS red-X window close leaving Chromium running in Dock (0-window detection via CGWindowList)
   * - Abrupt SIGTERM/SIGHUP leaving TTY in raw mode or login browser orphaned
   * - Concurrent `login` spawning a duplicate ProcessSingleton browser on the same profile
   */
  async launchNormalLoginAndWait(options?: {
    url?: string;
    onMessage?: (line: string) => void;
    input?: NodeJS.ReadableStream;
    stdinGraceMs?: number;
    confirmWindowMs?: number;
    skipActivation?: boolean;
    suppressDefaultPrompt?: boolean;
    /** Test-only override for display session detection (avoids real launchctl/DISPLAY checks in headless CI/SSH). */
    checkDisplay?: () => boolean;
  }): Promise<{
    trigger: 'exit' | 'window_closed' | 'done' | 'enter_confirmed' | 'cancelled';
    attached?: boolean;
  }> {
    const executable = resolveManagedExecutable(this.paths);
    if (!executable) {
      throw new AdapterError(
        'browser_unavailable',
        'Managed Chromium executable is missing. Run `perplexity-acp login` to install it.',
      );
    }

    assertDisplayAvailableForInteractiveLogin(options?.checkDisplay);

    const say = options?.onMessage ?? ((msg: string) => process.stdout.write(`${msg}\n`));
    const stderrLogPath = path.join(this.paths.homeDir, 'chromium-login-startup.log');

    // If an interactive manual-login Chromium is already running, attach to it instead of
    // spawning a second Chromium that exits immediately via ProcessSingleton and wipes the marker.
    const existingMarker = this.readManualLoginMarker();
    let proc: ChildProcess | null = null;
    let pid: number;
    let attachedToExisting = false;
    let onAsyncSpawnError: (() => void) | null = null;

    if (
      existingMarker &&
      isLikelyManagedBrowserPid(existingMarker.pid, this.paths.profileDir, executable)
    ) {
      pid = existingMarker.pid;
      attachedToExisting = true;
      this.logger?.info('chromium_manual_login_attached', { pid });
    } else {
      if (existingMarker) {
        // Stale marker pointing at a recycled unrelated PID
        try {
          fs.rmSync(this.paths.loginMarkerPath, { force: true });
        } catch {
          // ignore
        }
      }

      await this.stopCdp();
      ensurePrivateDir(this.paths.profileDir);

      const policyRes = ensureProfileCookiePolicy(this.paths.profileDir, {
        backupDir: path.join(this.paths.homeDir, 'preferences-backups'),
        logger: this.logger,
      });
      if (policyRes.policy.managedPolicyConflict) {
        say(
          '  ! An OS/MDM Chrome policy on this machine may clear cookies when Chromium exits.',
        );
      }

      const targetUrl = options?.url || 'https://www.perplexity.ai/';
      const args = buildNormalLoginArgs(this.paths.profileDir, targetUrl);

      let stderrFd: number | null = null;
      if (process.platform === 'linux') {
        try {
          stderrFd = fs.openSync(stderrLogPath, 'w', 0o600);
          try {
            fs.fchmodSync(stderrFd, 0o600);
          } catch {
            // ignore
          }
        } catch {
          stderrFd = null;
        }
      }

      try {
        proc = spawn(executable, args, {
          detached: false,
          stdio: ['ignore', 'ignore', stderrFd ?? 'ignore'],
          env: { ...process.env, LANG: 'en_US.UTF-8' },
        });
      } finally {
        if (stderrFd !== null) {
          try {
            fs.closeSync(stderrFd);
          } catch {
            // ignore
          }
        }
      }

      // Attach 'error' listener immediately before checking proc.pid so ENOENT/EACCES never crashes.
      const spawnErrorPromise = new Promise<Error>((resolve) => {
        proc!.once('error', (err) => {
          resolve(err);
          onAsyncSpawnError?.();
        });
      });

      if (!proc.pid) {
        const err = await Promise.race([
          spawnErrorPromise,
          sleep(500).then(() => new Error('Failed to launch Managed Chromium login window.')),
        ]);
        readAndCleanStartupLog(stderrLogPath);
        throw new AdapterError(
          'browser_unavailable',
          `Failed to launch Managed Chromium login window: ${err.message}`,
          { cause: err },
        );
      }

      pid = proc.pid;

      const marker: ManualLoginMarker = {
        pid,
        startedAt: new Date().toISOString(),
        reason: 'interactive_login',
      };
      fs.writeFileSync(this.paths.loginMarkerPath, JSON.stringify(marker, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      tightenFileMode(this.paths.loginMarkerPath, 0o600);
      this.logger?.info('chromium_manual_login_started', { pid });
    }

    const inputStream = options?.input ?? process.stdin;
    const isRawCapableTty = Boolean(
      'isTTY' in inputStream &&
        (inputStream as NodeJS.ReadStream).isTTY &&
        typeof (inputStream as NodeJS.ReadStream).setRawMode === 'function',
    );

    if (!options?.suppressDefaultPrompt) {
      if (attachedToExisting) {
        say('  · Attached to the already-open Managed Chromium sign-in window.');
      } else {
        say('  · Sign in at perplexity.ai in the Managed Chromium window.');
      }
      say('    Email magic link? Copy the 6-digit code or paste the link into Managed Chromium.');
      if (isRawCapableTty) {
        say('    Quit Chromium when done, or press:  [R] Focus window   [D] Done   [Q] Cancel');
      } else {
        say('    Quit Chromium when done, or type "done" + Enter ("r" + Enter to focus, "q" to cancel).');
      }
    }

    const stdinGraceMs = options?.stdinGraceMs ?? 2000;
    const confirmWindowMs = options?.confirmWindowMs ?? 10_000;
    const startedAt = Date.now();
    let rl: readline.Interface | null = null;
    let rawKeyListener: ((chunk: Buffer | string) => void) | null = null;
    let rawModeEnabled = false;
    let settled = false;
    let earlyExitCode: number | null = null;
    let attachPollTimer: NodeJS.Timeout | null = null;
    let onSignalHandler: (() => void) | null = null;
    let finalTrigger: 'exit' | 'window_closed' | 'done' | 'enter_confirmed' | 'cancelled' | null =
      null;

    if (!options?.skipActivation) {
      void pollFocusLoginWindow(pid, 15_000, () => settled || !isPidAlive(pid));
    }

    const cleanupInputAndTimers = () => {
      if (attachPollTimer) {
        clearInterval(attachPollTimer);
        attachPollTimer = null;
      }
      if (rl) {
        try {
          rl.close();
        } catch {
          // ignore
        }
        rl = null;
      }
      if (rawKeyListener) {
        try {
          (inputStream as NodeJS.ReadStream).off('data', rawKeyListener);
        } catch {
          // ignore
        }
        rawKeyListener = null;
      }
      if (rawModeEnabled) {
        try {
          (inputStream as NodeJS.ReadStream).setRawMode(false);
        } catch {
          // ignore
        }
        try {
          inputStream.pause();
        } catch {
          // ignore
        }
        rawModeEnabled = false;
      }
    };

    const cleanupSignalHandlers = () => {
      if (onSignalHandler) {
        process.off('SIGINT', onSignalHandler);
        process.off('SIGHUP', onSignalHandler);
        process.off('SIGTERM', onSignalHandler);
        onSignalHandler = null;
      }
    };

    try {
      const trigger = await new Promise<
        'exit' | 'window_closed' | 'done' | 'enter_confirmed' | 'cancelled'
      >((resolve) => {
        let confirmPrompted = false;

        const finish = (
          t: 'exit' | 'window_closed' | 'done' | 'enter_confirmed' | 'cancelled',
        ) => {
          if (settled) return;
          settled = true;
          finalTrigger = t;
          cleanupInputAndTimers();
          this.logger?.info('chromium_manual_login_ended', { trigger: t, pid });
          resolve(t);
        };

        // Keep SIGINT / SIGHUP / SIGTERM handlers active through browser termination and
        // marker cleanup in finally so a second signal cannot interrupt cleanup.
        onSignalHandler = () => {
          if (settled) return;
          finish('cancelled');
        };
        process.on('SIGINT', onSignalHandler);
        process.on('SIGHUP', onSignalHandler);
        process.on('SIGTERM', onSignalHandler);

        if (proc) {
          onAsyncSpawnError = () => finish('exit');
          proc.once('exit', (code) => {
            if (typeof code === 'number' && code !== 0 && Date.now() - startedAt < 5000) {
              earlyExitCode = code;
            }
            finish('exit');
          });
          if (proc.exitCode !== null || proc.signalCode !== null) {
            finish('exit');
            return;
          }
        } else {
          // Attached to an existing manual-login PID: poll liveness until it exits.
          // Intentionally keep the interval ref'd so closed/EOF stdin cannot let the
          // process exit before the attached login window finishes.
          if (!isPidAlive(pid)) {
            finish('exit');
            return;
          }
          attachPollTimer = setInterval(() => {
            if (!isPidAlive(pid)) {
              finish('exit');
            }
          }, 200);
        }

        // On macOS, detect red-X window close so closing the last browser window finishes automatically
        if (process.platform === 'darwin' && !options?.skipActivation) {
          void watchMacWindowClose(
            pid,
            startedAt,
            () => settled || !isPidAlive(pid),
            () => finish('window_closed'),
          );
        }

        const isDestroyed =
          'destroyed' in inputStream && Boolean((inputStream as { destroyed?: boolean }).destroyed);
        if (!inputStream || isDestroyed) {
          return;
        }

        if (isRawCapableTty) {
          const tty = inputStream as NodeJS.ReadStream;
          try {
            tty.setRawMode(true);
            tty.resume();
            rawModeEnabled = true;
          } catch {
            rawModeEnabled = false;
          }
        }

        if (rawModeEnabled) {
          rawKeyListener = (chunk: Buffer | string) => {
            if (settled) return;
            const elapsed = Date.now() - startedAt;
            if (elapsed < stdinGraceMs) {
              this.logger?.info('chromium_manual_login_stdin_ignored_grace', { elapsed });
              return;
            }
            const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
            if (str.includes('\u0003')) {
              finish('cancelled');
              return;
            }
            const key = str.trim().toLowerCase();
            if (key === 'r') {
              say('  · Focusing Managed Chromium window…');
              void focusLoginWindow(pid);
              return;
            }
            if (key === 'd') {
              finish('done');
              return;
            }
            if (key === 'q') {
              finish('cancelled');
              return;
            }
            if (str === '\r' || str === '\n' || str === '\r\n') {
              if (!confirmPrompted || elapsed < confirmWindowMs) {
                confirmPrompted = true;
                say('  · Still signing in? Press D when done, R to focus Chromium, or Q to cancel.');
                return;
              }
              finish('enter_confirmed');
              return;
            }
          };
          (inputStream as NodeJS.ReadStream).on('data', rawKeyListener);
        } else {
          rl = readline.createInterface({ input: inputStream, terminal: false });
          rl.on('line', (rawLine) => {
            if (settled) return;
            const elapsed = Date.now() - startedAt;
            if (elapsed < stdinGraceMs) {
              this.logger?.info('chromium_manual_login_stdin_ignored_grace', { elapsed });
              return;
            }
            const cmd = rawLine.trim().toLowerCase();
            if (cmd === 'r' || cmd === 'focus' || cmd === 'raise') {
              say('  · Focusing Managed Chromium window…');
              void focusLoginWindow(pid);
              return;
            }
            if (cmd === 'd' || cmd === 'done' || cmd === 'ok' || cmd === 'finish' || cmd === 'finished') {
              finish('done');
              return;
            }
            if (cmd === 'q' || cmd === 'cancel' || cmd === 'abort') {
              finish('cancelled');
              return;
            }
            if (cmd === '') {
              if (!confirmPrompted || elapsed < confirmWindowMs) {
                confirmPrompted = true;
                say(
                  '  · Still signing in? Type "done" + Enter (or press Enter again) once signed in, or "r" + Enter to focus Chromium.',
                );
                return;
              }
              finish('enter_confirmed');
              return;
            }
            say(
              '  · Type "done" + Enter when finished signing in, "r" + Enter to focus Chromium, or "q" + Enter to cancel.',
            );
          });
          rl.once('close', () => {
            // Only finish on EOF if the process already died; otherwise keep waiting for exit.
            if (!isPidAlive(pid)) {
              finish('exit');
            }
          });
        }
      });

      if (attachedToExisting && trigger === 'cancelled') {
        // Cancelling an attached session only detaches — never kill another terminal's
        // login browser or delete its active manual-login marker.
        return { trigger, attached: true };
      }

      if (!attachedToExisting) {
        const linuxStderr = readAndCleanStartupLog(stderrLogPath);
        if (trigger === 'exit' && earlyExitCode !== null && process.platform === 'linux') {
          const missing = detectLinuxMissingSharedLibs(linuxStderr);
          if (missing.length > 0) {
            throw buildEarlyExitError(earlyExitCode, linuxStderr);
          }
        }
      }

      if (isPidAlive(pid)) {
        if (trigger !== 'cancelled') {
          say('  · Closing sign-in browser cleanly and flushing cookies…');
        }
        await gracefulTerminateBrowserPid(pid, this.paths.profileDir, 6000);
      } else {
        await waitForSingletonLockRemoval(this.paths.profileDir, 4000);
      }

      return attachedToExisting ? { trigger, attached: true } : { trigger };
    } finally {
      settled = true;
      cleanupInputAndTimers();
      if (!attachedToExisting) {
        try {
          fs.rmSync(stderrLogPath, { force: true });
        } catch {
          // ignore
        }
      }
      const preserveAttachedMarker = attachedToExisting && finalTrigger === 'cancelled';
      if (!preserveAttachedMarker) {
        // Only remove loginMarkerPath if it still belongs to this pid (or is unreadable/dead)
        try {
          if (fs.existsSync(this.paths.loginMarkerPath)) {
            const current = JSON.parse(
              fs.readFileSync(this.paths.loginMarkerPath, 'utf8'),
            ) as Partial<ManualLoginMarker>;
            if (
              current.pid === pid ||
              typeof current.pid !== 'number' ||
              !isLikelyManagedBrowserPid(current.pid, this.paths.profileDir)
            ) {
              fs.rmSync(this.paths.loginMarkerPath, { force: true });
            }
          }
        } catch {
          try {
            fs.rmSync(this.paths.loginMarkerPath, { force: true });
          } catch {
            // ignore
          }
        }
      }
      // Remove signal handlers only AFTER browser termination and marker cleanup complete.
      cleanupSignalHandlers();
    }
  }

  /**
   * Sign out cleanly by stopping Chromium and clearing session cookies/storage
   * while preserving the downloaded Managed Chromium binary.
   */
  async logout(): Promise<void> {
    await this.stopCdp();
    fs.rmSync(this.paths.loginMarkerPath, { force: true });
    if (fs.existsSync(this.paths.profileDir)) {
      fs.rmSync(this.paths.profileDir, { recursive: true, force: true });
    }
    this.logger?.info('chromium_logout_complete');
  }

  /**
   * Full uninstall: stop browser and remove the entire Managed Chromium home directory
   * (binary cache, browser profile, SQLite DB, logs).
   */
  async uninstall(): Promise<void> {
    await this.stopCdp();
    if (fs.existsSync(this.paths.homeDir)) {
      fs.rmSync(this.paths.homeDir, { recursive: true, force: true });
    }
    if (process.platform !== 'win32') {
      for (const sockPath of [this.paths.socketPath, this.paths.legacySocketPath]) {
        if (!sockPath) continue;
        try {
          const st = fs.lstatSync(sockPath);
          const ownedByUs = typeof process.getuid !== 'function' || st.uid === process.getuid();
          if (ownedByUs && (st.isSocket() || st.isSymbolicLink())) {
            fs.rmSync(sockPath, { force: true });
          }
        } catch {
          // ignore
        }
      }
    }
  }

  private cleanupPidFile(): void {
    try {
      fs.rmSync(this.cdpPidPath, { force: true });
    } catch {
      // ignore
    }
  }

  private async probeDevToolsPort(
    port: number,
    timeoutMs = 2000,
  ): Promise<'ok' | 'refused' | 'timeout' | 'error'> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: controller.signal,
      });
      return res.ok ? 'ok' : 'error';
    } catch (err) {
      if (isAbortError(err)) {
        return 'timeout';
      }
      if (isConnRefusedError(err)) {
        return 'refused';
      }
      return 'error';
    } finally {
      clearTimeout(timer);
    }
  }

  private async canConnectDevTools(port: number): Promise<boolean> {
    return (await this.probeDevToolsPort(port, 1500)) === 'ok';
  }
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string; cause?: unknown };
  if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return true;
  return e.cause ? isAbortError(e.cause) : false;
}

function isConnRefusedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; cause?: unknown; errors?: unknown[] };
  if (e.code === 'ECONNREFUSED') return true;
  if (Array.isArray(e.errors) && e.errors.some((sub) => isConnRefusedError(sub))) {
    return true;
  }
  return e.cause ? isConnRefusedError(e.cause) : false;
}

export function checkDisplaySession(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  darwinManagerName?: string | null;
}): boolean {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;

  if (platform === 'linux') {
    return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  }

  if (platform === 'darwin') {
    if (options?.darwinManagerName !== undefined) {
      return options.darwinManagerName === null || options.darwinManagerName.trim() === 'Aqua';
    }
    try {
      const out = execFileSync('launchctl', ['managername'], {
        encoding: 'utf8',
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return out === '' || out === 'Aqua';
    } catch {
      return true;
    }
  }

  if (platform === 'win32') {
    return env.SESSIONNAME !== 'Services';
  }

  return true;
}

function assertDisplayAvailableIfLinux(): void {
  if (
    process.platform === 'linux' &&
    !process.env.DISPLAY &&
    !process.env.WAYLAND_DISPLAY
  ) {
    throw new AdapterError(
      'browser_unavailable',
      'No graphical display detected (DISPLAY / WAYLAND_DISPLAY is unset). Managed Chromium requires a desktop session for interactive Perplexity sign-in.',
    );
  }
}

function assertDisplayAvailableForInteractiveLogin(
  checkDisplay: () => boolean = () => checkDisplaySession(),
): void {
  if (checkDisplay()) {
    return;
  }
  if (process.platform === 'darwin') {
    throw new AdapterError(
      'browser_unavailable',
      'No macOS graphical desktop session detected (non-Aqua session). Run sign-in from the Mac desktop or Screen Sharing session.',
    );
  }
  assertDisplayAvailableIfLinux();
  throw new AdapterError(
    'browser_unavailable',
    'No interactive desktop session detected for Managed Chromium sign-in.',
  );
}

function tightenFileMode(filePath: string, mode: number): void {
  if (process.platform === 'win32') return;
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // best effort
  }
}

function normalizeProfileCandidate(dir: string): string {
  const trimmed = dir.trim();
  if (!trimmed) return '';
  if (trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '');
}

function getProfileDirCandidates(profileDir: string): string[] {
  const set = new Set<string>();
  const add = (p: string) => {
    const n = normalizeProfileCandidate(p);
    if (n) set.add(n);
  };
  add(profileDir);
  if (profileDir.trim()) {
    add(path.resolve(profileDir));
    try {
      add(fs.realpathSync(profileDir));
    } catch {
      // profileDir may not exist yet
    }
  }
  return [...set];
}

export function cmdlineMatchesProfileDir(cmdline: string, profileDir: string): boolean {
  if (!cmdline || !profileDir) return false;
  const candidates = getProfileDirCandidates(profileDir);
  for (const dir of candidates) {
    for (const prefix of [`--user-data-dir=${dir}`, `--user-data-dir ${dir}`]) {
      let idx = cmdline.indexOf(prefix);
      while (idx !== -1) {
        const beforeOk = idx === 0 || /\s/.test(cmdline[idx - 1]!);
        const endIdx = idx + prefix.length;
        let afterIdx = endIdx;
        while (cmdline[afterIdx] === '/') {
          afterIdx += 1;
        }
        const afterOk = afterIdx >= cmdline.length || /\s/.test(cmdline[afterIdx]!);
        if (beforeOk && afterOk) {
          return true;
        }
        idx = cmdline.indexOf(prefix, idx + 1);
      }
    }
  }
  return false;
}

export function argvMatchesProfileDir(argv: string[], profileDir: string): boolean {
  if (!argv.length || !profileDir) return false;
  const candidates = new Set(getProfileDirCandidates(profileDir));
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--user-data-dir=')) {
      const val = normalizeProfileCandidate(arg.slice('--user-data-dir='.length));
      if (candidates.has(val)) {
        return true;
      }
    } else if (arg === '--user-data-dir' && i + 1 < argv.length) {
      const val = normalizeProfileCandidate(argv[i + 1]!);
      if (candidates.has(val)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Matches a raw Linux `/proc/<pid>/cmdline` payload against `profileDir`.
 * Handles both standard NUL-delimited argv and Chromium's rewritten single space-joined
 * process title string, while preserving boundary-safe matching (no prefix collisions).
 */
export function procCmdlineMatchesProfileDir(raw: string, profileDir: string): boolean {
  if (!raw || !profileDir) return false;
  const argv = raw.split('\0').filter(Boolean);
  if (argv.length === 0) return false;
  if (argvMatchesProfileDir(argv, profileDir)) {
    return true;
  }
  // If `/proc/<pid>/cmdline` has multiple NUL-separated arguments and already contains a
  // discrete `--user-data-dir` token that did not match, trust the exact argv boundary and
  // avoid false-matching space-extended paths (e.g. `profile 2` vs `profile`).
  if (
    argv.length > 1 &&
    argv.some((a) => a.startsWith('--user-data-dir=') || a === '--user-data-dir')
  ) {
    return false;
  }
  const joined = raw.replace(/\0/g, ' ').trim();
  if (!joined) return false;
  return cmdlineMatchesProfileDir(joined, profileDir);
}

export interface ManagedBrowserPidCheckOptions {
  platform?: NodeJS.Platform;
  isAlive?: (pid: number) => boolean;
  readProcCmdline?: (pid: number) => string | null;
  readPsArgs?: (pid: number) => string | null;
}

/**
 * Verifies that a PID read from disk (`chromium-cdp.pid` or `manual-login`) still belongs to
 * our Managed Chromium profile by checking that its untruncated command line contains
 * `--user-data-dir=<profileDir>` (or its realpath). Never trusts generic browser names or
 * executable paths alone, and returns `false` if process inspection fails.
 */
export function isLikelyManagedBrowserPid(
  pid: number,
  profileDir: string,
  _executable?: string | null,
  options?: ManagedBrowserPidCheckOptions,
): boolean {
  const isAlive = options?.isAlive ?? isPidAlive;
  if (!Number.isInteger(pid) || pid <= 0 || !profileDir || !isAlive(pid)) {
    return false;
  }
  const platform = options?.platform ?? process.platform;
  if (platform === 'win32') {
    return true;
  }

  const readPs =
    options?.readPsArgs ??
    ((targetPid: number): string | null => {
      try {
        const out = execFileSync('ps', ['-ww', '-p', String(targetPid), '-o', 'args='], {
          encoding: 'utf8',
          timeout: 1000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        return out || null;
      } catch {
        return null;
      }
    });

  if (platform === 'linux') {
    const readProc =
      options?.readProcCmdline ??
      ((targetPid: number): string | null => {
        try {
          return fs.readFileSync(`/proc/${targetPid}/cmdline`, 'utf8');
        } catch {
          return null;
        }
      });
    const raw = readProc(pid);
    if (raw !== null && raw.replace(/\0/g, '').trim().length > 0) {
      return procCmdlineMatchesProfileDir(raw, profileDir);
    }
    // Fallback to `ps -ww -p <pid> -o args=` if `/proc/<pid>/cmdline` was unreadable or empty.
    const psCmdline = readPs(pid);
    if (!psCmdline) {
      return false;
    }
    return cmdlineMatchesProfileDir(psCmdline, profileDir);
  }

  const cmdline = readPs(pid);
  if (!cmdline) {
    return false;
  }
  return cmdlineMatchesProfileDir(cmdline, profileDir);
}

function execFileQuiet(file: string, args: string[], timeoutMs = 2000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs }, (err, stdout) => {
      if (err) {
        resolve(null);
      } else {
        resolve(String(stdout || '').trim());
      }
    });
  });
}

/**
 * Best-effort window activation helper for macOS and Windows.
 */
export async function focusLoginWindow(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) {
    return false;
  }
  if (process.platform === 'darwin') {
    const script = [
      'ObjC.import("AppKit");',
      `const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});`,
      'if (app && !app.isNil()) {',
      '  app.unhide;',
      '  app.activateWithOptions(3);',
      '  app.finishedLaunching ? "ready" : "launching";',
      '} else {',
      '  "missing";',
      '}',
    ].join('\n');
    const out = await execFileQuiet('osascript', ['-l', 'JavaScript', '-e', script], 2000);
    return out === 'ready';
  }

  if (process.platform === 'win32') {
    const ps = [
      `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue;`,
      'if ($p -and $p.MainWindowHandle -ne 0) {',
      '  Add-Type -MemberDefinition "[DllImport(\\"user32.dll\\")] public static extern bool SetForegroundWindow(IntPtr hWnd);" -Name Win32Focus -Namespace PplxAcp;',
      '  [PplxAcp.Win32Focus]::SetForegroundWindow($p.MainWindowHandle) | Out-Null;',
      '  "ready"',
      '}',
    ].join(' ');
    const out = await execFileQuiet('powershell', ['-NoProfile', '-Command', ps], 2500);
    return out === 'ready';
  }

  return false;
}

async function pollFocusLoginWindow(
  pid: number,
  maxMs: number,
  shouldStop: () => boolean,
): Promise<void> {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    return;
  }
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline && !shouldStop()) {
    const focused = await focusLoginWindow(pid);
    if (focused) {
      // One brief follow-up activation after window creation finishes
      await sleep(750);
      if (!shouldStop()) {
        await focusLoginWindow(pid);
      }
      return;
    }
    await sleep(600);
  }
}

/**
 * Gracefully quits Chromium via OS-native app termination so SQLite Cookies WAL
 * flushes cleanly before falling back to SIGTERM/SIGKILL, then waits for SingletonLock removal.
 */
async function gracefulTerminateBrowserPid(
  pid: number,
  profileDir: string,
  graceMs = 6000,
): Promise<void> {
  if (!isPidAlive(pid)) {
    await waitForSingletonLockRemoval(profileDir, 4000);
    return;
  }

  if (process.platform === 'darwin') {
    const script = [
      'ObjC.import("AppKit");',
      `const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});`,
      'if (app && !app.isNil()) { app.terminate; "sent"; } else { "none"; }',
    ].join('\n');
    const out = await execFileQuiet('osascript', ['-l', 'JavaScript', '-e', script], 2000);
    if (out === 'sent') {
      const nativeDeadline = Date.now() + graceMs;
      while (Date.now() < nativeDeadline) {
        if (!isPidAlive(pid)) {
          await waitForSingletonLockRemoval(profileDir, 4000);
          return;
        }
        await sleep(100);
      }
    }
  } else if (process.platform === 'win32') {
    await execFileQuiet('taskkill', ['/PID', String(pid)], 2000);
    const nativeDeadline = Date.now() + graceMs;
    while (Date.now() < nativeDeadline) {
      if (!isPidAlive(pid)) {
        await waitForSingletonLockRemoval(profileDir, 4000);
        return;
      }
      await sleep(100);
    }
    await execFileQuiet('taskkill', ['/F', '/T', '/PID', String(pid)], 2000);
    await waitForSingletonLockRemoval(profileDir, 4000);
    return;
  }

  await terminatePid(pid, 3000);
  await waitForSingletonLockRemoval(profileDir, 4000);
}

async function terminatePid(pid: number, graceMs: number): Promise<void> {
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await sleep(100);
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // ignore
  }
}

/**
 * Parses Linux Chromium stderr for missing dynamic shared libraries (e.g. libnss3, libgbm, libasound).
 */
export function detectLinuxMissingSharedLibs(stderrText: string): string[] {
  if (!stderrText) return [];
  const libs = new Set<string>();
  const re =
    /(?:error while loading shared libraries|cannot open shared object file)[^:\n]*:\s*([^\s:,\n]+\.so(?:\.\d+)*)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stderrText)) !== null) {
    if (match[1]) libs.add(match[1]);
  }
  const directRe = /\b(lib[a-z0-9._+-]+\.so(?:\.\d+)*)\b(?=[^\n]*(?:cannot open shared object file|No such file))/gi;
  while ((match = directRe.exec(stderrText)) !== null) {
    if (match[1]) libs.add(match[1]);
  }
  return [...libs];
}

export function buildEarlyExitError(
  exitCode: number | null,
  stderrText: string,
  signalCode?: NodeJS.Signals | null,
): AdapterError {
  const missingLibs = detectLinuxMissingSharedLibs(stderrText);
  if (missingLibs.length > 0) {
    const sample = missingLibs.slice(0, 3).join(', ');
    return new AdapterError(
      'browser_unavailable',
      `Managed Chromium failed to start because required Linux shared libraries are missing (${sample}). ` +
        'Install them once with: `npx playwright-core install-deps chromium`, then retry.',
      { details: { exitCode, signalCode: signalCode ?? null, missingLibs } },
    );
  }
  if (signalCode && exitCode === null) {
    return new AdapterError(
      'browser_unavailable',
      `Managed Chromium exited early during startup (signal ${signalCode}).`,
      { details: { exitCode, signalCode } },
    );
  }
  return new AdapterError(
    'browser_unavailable',
    `Managed Chromium exited early during startup (code ${exitCode ?? 'unknown'}).`,
    { details: { exitCode, ...(signalCode ? { signalCode } : {}) } },
  );
}

function readAndCleanStartupLog(logPath: string): string {
  let content = '';
  try {
    if (fs.existsSync(logPath)) {
      content = fs.readFileSync(logPath, 'utf8').slice(0, 8192);
    }
  } catch {
    // ignore
  }
  try {
    fs.rmSync(logPath, { force: true });
  } catch {
    // ignore
  }
  return content;
}

/**
 * Counts standard browser windows owned by `pid` on macOS across all Spaces (including minimized),
 * using CoreGraphics CGWindowListCopyWindowInfo (requires zero Accessibility/Screen Recording permissions).
 * Returns `null` if unavailable or on non-macOS platforms.
 */
export async function countMacAppWindows(pid: number): Promise<number | null> {
  if (process.platform !== 'darwin' || !Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) {
    return null;
  }
  const script = [
    'ObjC.import("CoreGraphics");',
    'const raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionExcludeDesktopElements, $.kCGNullWindowID);',
    'const list = ObjC.deepUnwrap(ObjC.castRefToObject(raw)) || [];',
    `list.filter(w => w.kCGWindowOwnerPID === ${pid} && w.kCGWindowLayer === 0 && w.kCGWindowBounds && w.kCGWindowBounds.Width > 100 && w.kCGWindowBounds.Height > 100).length;`,
  ].join('\n');
  const out = await execFileQuiet('osascript', ['-l', 'JavaScript', '-e', script], 2000);
  if (out === null) return null;
  const parsed = Number.parseInt(out, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Solves the macOS "Close Window (red X) != Quit App" stall:
 * Once Chromium has opened a visible window, if all windows are closed for 2 consecutive
 * checks (~2.4s) after at least 5s of runtime, invokes `onClosed()`.
 */
async function watchMacWindowClose(
  pid: number,
  startedAt: number,
  shouldStop: () => boolean,
  onClosed: () => void,
): Promise<void> {
  let sawWindow = false;
  let consecutiveZero = 0;

  while (!shouldStop()) {
    await sleep(1200);
    if (shouldStop()) return;

    const count = await countMacAppWindows(pid);
    if (count === null) continue;

    if (count > 0) {
      sawWindow = true;
      consecutiveZero = 0;
    } else if (sawWindow && Date.now() - startedAt >= 5000) {
      consecutiveZero += 1;
      if (consecutiveZero >= 2) {
        onClosed();
        return;
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
