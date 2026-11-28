import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AdapterError } from '../types/errors.js';

export interface RuntimePaths {
  homeDir: string;
  profileDir: string;
  browsersDir: string;
  manifestPath: string;
  setupLockDir: string;
  loginMarkerPath: string;
  dbPath: string;
  logPath: string;
  configPath: string;
  accountSaltPath: string;
  legacySessionsDir: string;
  tempAttachmentsDir: string;
  downloadsDir: string;
  socketPath: string;
  socketPathIsOverride?: boolean;
  legacySocketPath?: string;
  daemonPidPath: string;
}

export interface RuntimeConfig {
  headless?: boolean;
}

export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PERPLEXITY_ACP_HOME?.trim();
  if (override) {
    return path.resolve(expandTilde(override));
  }
  const home = os.homedir();
  if (process.platform === 'darwin') {
    // Reuse the canonical v0.8.0 Managed Chromium home so existing users keep
    // their signed-in profile, downloaded Chromium binary, and account salt.
    return path.join(home, 'Library', 'Application Support', 'Perplexity Chromium ACP');
  }
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return path.join(localAppData, 'perplexity-acp');
  }
  const xdgData = env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(xdgData, 'perplexity-acp');
}

const MAX_UNIX_SOCKET_PATH_BYTES = 100;

function resolvePosixRuntimeBase(
  env: NodeJS.ProcessEnv,
  hash: string,
  uid: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'linux') {
    return '/tmp';
  }
  const raw = env.XDG_RUNTIME_DIR;
  if (!raw || raw.trim() !== raw || !raw.trim()) {
    return '/tmp';
  }
  if (!path.posix.isAbsolute(raw)) {
    return '/tmp';
  }
  try {
    const st = fs.statSync(raw);
    if (!st.isDirectory()) {
      return '/tmp';
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      return '/tmp';
    }
    fs.accessSync(raw, fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    return '/tmp';
  }
  const candidateManaged = path.posix.join(raw, `pplx-acp-${uid}`, `${hash}.sock`);
  if (Buffer.byteLength(candidateManaged, 'utf8') > MAX_UNIX_SOCKET_PATH_BYTES) {
    return '/tmp';
  }
  return raw;
}

export function resolveSocketPath(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.PERPLEXITY_ACP_SOCKET?.trim();
  if (override) {
    if (platform === 'win32' && override.startsWith('\\\\.\\pipe\\')) {
      return override;
    }
    return path.resolve(expandTilde(override));
  }
  const hash = crypto.createHash('sha256').update(path.resolve(homeDir)).digest('hex').slice(0, 12);
  if (platform === 'win32') {
    return `\\\\.\\pipe\\perplexity-acp-${hash}`;
  }
  // Use a per-user 0700 directory under /tmp (or validated short XDG_RUNTIME_DIR on Linux)
  // so different shells/T3 processes share one daemon without /tmp squatting or
  // exceeding macOS's 104-byte / Linux's 108-byte sun_path limit.
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  const runtimeBase = resolvePosixRuntimeBase(env, hash, uid, platform);
  return path.posix.join(runtimeBase, `pplx-acp-${uid}`, `${hash}.sock`);
}

/**
 * Legacy pre-v2.0.5 flat `/tmp/pplx-acp-<uid>-<hash>.sock` (or short `XDG_RUNTIME_DIR` on Linux)
 * path, using the exact v2.0.4 rule with no extra directory validation so v2.0.5 matches where
 * old daemons/clients actually placed their socket.
 */
export function resolveLegacySocketPath(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform === 'win32' || env.PERPLEXITY_ACP_SOCKET?.trim()) {
    return undefined;
  }
  const hash = crypto.createHash('sha256').update(path.resolve(homeDir)).digest('hex').slice(0, 12);
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  const xdgRuntime = platform === 'linux' ? env.XDG_RUNTIME_DIR : undefined;
  const runtimeBase = xdgRuntime && xdgRuntime.length <= 50 ? xdgRuntime : '/tmp';
  return path.posix.join(runtimeBase, `pplx-acp-${uid}-${hash}.sock`);
}

export function isManagedSocketDir(dirPath: string): boolean {
  if (process.platform === 'win32') {
    return false;
  }
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  return path.basename(path.resolve(dirPath)) === `pplx-acp-${uid}`;
}

/**
 * Verifies that a POSIX daemon socket directory is a real directory (not a symlink),
 * owned by the current user, with no group/other permissions (`0700`).
 * If `repairManaged` is true and the directory is a real, user-owned managed `pplx-acp-<uid>`
 * directory with wider permissions, tightens it to `0700` and re-verifies via `lstat`.
 * Returns `false` if `allowMissing` is true and the directory does not exist.
 */
export function verifySecureSocketDir(
  dirPath: string,
  options?: { allowMissing?: boolean; repairManaged?: boolean },
): boolean {
  if (process.platform === 'win32') {
    return true;
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (err) {
    if (options?.allowMissing && (err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return false;
    }
    throw new AdapterError(
      'browser_unavailable',
      `Unable to inspect daemon socket directory ${dirPath}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err, details: { reason: 'socket_security' } },
    );
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new AdapterError(
      'browser_unavailable',
      `Refusing to use insecure daemon socket directory (not a real directory): ${dirPath}`,
      { details: { reason: 'socket_security' } },
    );
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new AdapterError(
      'browser_unavailable',
      `Refusing to use daemon socket directory not owned by current user: ${dirPath}`,
      { details: { reason: 'socket_security' } },
    );
  }
  if ((stat.mode & 0o077) !== 0) {
    if (options?.repairManaged && isManagedSocketDir(dirPath)) {
      try {
        fs.chmodSync(dirPath, 0o700);
        stat = fs.lstatSync(dirPath);
      } catch (err) {
        throw new AdapterError(
          'browser_unavailable',
          `Failed to tighten permissions on managed daemon socket directory ${dirPath}: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err, details: { reason: 'socket_security' } },
        );
      }
      if (
        stat.isSymbolicLink() ||
        !stat.isDirectory() ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
        (stat.mode & 0o077) !== 0
      ) {
        throw new AdapterError(
          'browser_unavailable',
          `Refusing to use daemon socket directory with group/other permissions (expected 0700): ${dirPath}`,
          { details: { reason: 'socket_security' } },
        );
      }
      return true;
    }
    throw new AdapterError(
      'browser_unavailable',
      `Refusing to use daemon socket directory with group/other permissions (expected 0700): ${dirPath}`,
      { details: { reason: 'socket_security' } },
    );
  }
  return true;
}

/**
 * Creates the per-user 0700 socket directory if absent, then verifies it via `lstat`
 * (auto-tightening a real, user-owned managed `pplx-acp-<uid>` directory to 0700).
 * For explicit `PERPLEXITY_ACP_SOCKET` overrides, skips the parent-dir 0700/symlink check
 * so overrides like `/tmp/my.sock` or `~/pplx.sock` work cleanly while still enforcing
 * socket-file ownership and `0600` mode.
 */
export function ensureSecureSocketDir(
  socketPath: string,
  options?: { isOverride?: boolean },
): void {
  if (process.platform === 'win32') {
    return;
  }
  const dirPath = path.dirname(socketPath);
  if (options?.isOverride) {
    try {
      if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw new AdapterError(
          'browser_unavailable',
          `Failed to create daemon socket directory ${dirPath}: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    }
    return;
  }

  try {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
      throw new AdapterError(
        'browser_unavailable',
        `Failed to create daemon socket directory ${dirPath}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }
  verifySecureSocketDir(dirPath, { allowMissing: false, repairManaged: true });
}

/**
 * Verifies that an existing POSIX socket path is a real Unix socket owned by the current user
 * (and optionally that it has no group/other permissions, i.e. `0600`).
 * Returns `false` if the path does not exist, `true` if it exists and is valid, or throws if unsafe.
 */
export function verifySocketFileOwnership(
  socketPath: string,
  options?: { requirePrivateMode?: boolean },
): boolean {
  if (process.platform === 'win32') {
    return true;
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return false;
    }
    throw new AdapterError(
      'browser_unavailable',
      `Unable to inspect daemon socket ${socketPath}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err, details: { reason: 'socket_security' } },
    );
  }

  if (stat.isSymbolicLink() || !stat.isSocket()) {
    throw new AdapterError(
      'browser_unavailable',
      `Refusing to use non-socket daemon path: ${socketPath}`,
      { details: { reason: 'socket_security' } },
    );
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new AdapterError(
      'browser_unavailable',
      `Refusing to use daemon socket not owned by current user: ${socketPath}`,
      { details: { reason: 'socket_security' } },
    );
  }
  if (options?.requirePrivateMode && (stat.mode & 0o077) !== 0) {
    throw new AdapterError(
      'browser_unavailable',
      `Refusing to use daemon socket with group/other permissions (expected 0600): ${socketPath}`,
      { details: { reason: 'socket_security' } },
    );
  }
  return true;
}

export function getRuntimePaths(env: NodeJS.ProcessEnv = process.env): RuntimePaths {
  const homeDir = resolveHomeDir(env);
  const browsersDir = path.join(homeDir, 'browsers');
  const downloadsOverride = env.PERPLEXITY_ACP_DOWNLOADS_DIR?.trim();
  const downloadsDir = downloadsOverride
    ? path.resolve(expandTilde(downloadsOverride))
    : path.join(os.homedir(), 'Downloads', 'perplexity-acp');
  const socketOverride = env.PERPLEXITY_ACP_SOCKET?.trim();
  return {
    homeDir,
    profileDir: path.join(homeDir, 'browser-profile'),
    browsersDir,
    manifestPath: path.join(browsersDir, 'current.json'),
    setupLockDir: path.join(homeDir, '.setup.lock'),
    loginMarkerPath: path.join(homeDir, 'manual-login'),
    dbPath: path.join(homeDir, 'state.sqlite'),
    logPath: path.join(homeDir, 'events.jsonl'),
    configPath: path.join(homeDir, 'config.json'),
    accountSaltPath: path.join(homeDir, 'account-salt'),
    legacySessionsDir: path.join(homeDir, 'sessions'),
    tempAttachmentsDir: path.join(homeDir, 'tmp-attachments'),
    downloadsDir,
    socketPath: resolveSocketPath(homeDir, env),
    socketPathIsOverride: Boolean(socketOverride),
    legacySocketPath: resolveLegacySocketPath(homeDir, env),
    daemonPidPath: path.join(homeDir, 'daemon.pid'),
  };
}

export function readRuntimeConfig(configPath: string): RuntimeConfig {
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const obj = parsed as Record<string, unknown>;
    const cfg: RuntimeConfig = {};
    if (typeof obj.headless === 'boolean') {
      cfg.headless = obj.headless;
    }
    return cfg;
  } catch {
    return {};
  }
}

export function writeRuntimeConfig(configPath: string, patch: Partial<RuntimeConfig>): RuntimeConfig {
  ensurePrivateDir(path.dirname(configPath));
  const next: RuntimeConfig = { ...readRuntimeConfig(configPath), ...patch };
  fs.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(configPath, 0o600);
    } catch {
      // ignore
    }
  }
  return next;
}

export function resolveHeadlessMode(
  paths: Pick<RuntimePaths, 'configPath'>,
  env: NodeJS.ProcessEnv = process.env,
): { headless: boolean; source: 'env' | 'config' | 'default' } {
  const rawEnv = env.PERPLEXITY_ACP_HEADLESS?.trim().toLowerCase();
  if (rawEnv === '1' || rawEnv === 'true' || rawEnv === 'on' || rawEnv === 'yes') {
    return { headless: true, source: 'env' };
  }
  if (rawEnv === '0' || rawEnv === 'false' || rawEnv === 'off' || rawEnv === 'no') {
    return { headless: false, source: 'env' };
  }
  const cfg = readRuntimeConfig(paths.configPath);
  if (typeof cfg.headless === 'boolean') {
    return { headless: cfg.headless, source: 'config' };
  }
  return { headless: false, source: 'default' };
}

export function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // Best-effort permission tightening on existing directories.
    }
  }
}

export function getOrCreateAccountSalt(saltPath: string): string {
  ensurePrivateDir(path.dirname(saltPath));
  try {
    const existing = fs.readFileSync(saltPath, 'utf8').trim();
    if (existing.length >= 16) {
      return existing;
    }
  } catch {
    // Will create below.
  }
  const salt = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(saltPath, salt, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(saltPath, 0o600);
    } catch {
      // ignore
    }
  }
  return salt;
}

export function hashAccountId(salt: string, rawUserId: string): string {
  return crypto.createHash('sha256').update(`${salt}:${rawUserId}`).digest('hex');
}

function expandTilde(input: string): string {
  if (input === '~') {
    return os.homedir();
  }
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}
