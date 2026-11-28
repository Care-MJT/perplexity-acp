import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDir } from '../config/paths.js';
import type { RingLogger } from '../store/logger.js';

export type CookieSettingValue = 'allow' | 'session_only' | 'block' | 'unknown';
export type PerplexityExceptionValue = 'allow' | 'block' | 'session_only' | 'none' | 'other';

export interface ProfileCookiePolicyReport {
  defaultSetting: CookieSettingValue;
  accountDefaultSetting: CookieSettingValue;
  perplexityException: PerplexityExceptionValue;
  browserSigninAllowed: boolean | null;
  managedPolicyConflict: boolean;
}

export interface CookieStorePresenceReport {
  fileExists: boolean;
  perplexityCookieCount: number;
  persistentCount: number;
}

export interface EnsureProfilePolicyResult {
  action: 'seeded' | 'patched' | 'unchanged' | 'skipped_locked' | 'skipped_corrupt';
  backupPath: string | null;
  policy: ProfileCookiePolicyReport;
}

export interface ManagedPolicyCheckOptions {
  platform?: NodeJS.Platform;
  macPlistPaths?: string[];
  linuxPolicyDirs?: string[];
}

export const PERPLEXITY_COOKIE_EXCEPTION_KEY = '[*.]perplexity.ai,*';
const MAX_PREFERENCES_BACKUPS = 3;

function isPidAliveLocal(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function lstatExists(filePath: string): fs.Stats | null {
  try {
    return fs.lstatSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Checks whether Chromium currently holds a profile lock on `profileDir`.
 * Uses `lstatSync` because POSIX `SingletonLock` is typically a dangling symlink (`<host>-<pid>`).
 */
export function isProfileLocked(profileDir: string): boolean {
  const lockPath = path.join(profileDir, 'SingletonLock');
  const lockStat = lstatExists(lockPath);
  if (lockStat) {
    if (lockStat.isSymbolicLink()) {
      try {
        const target = fs.readlinkSync(lockPath);
        const match = /-(\d+)$/.exec(target);
        if (match) {
          const pid = Number.parseInt(match[1]!, 10);
          if (Number.isInteger(pid) && pid > 0) {
            return isPidAliveLocal(pid);
          }
        }
      } catch {
        // Conservatively treat unreadable lock as active
      }
    }
    return true;
  }

  // Windows Chromium uses `lockfile`
  if (lstatExists(path.join(profileDir, 'lockfile'))) {
    return true;
  }

  return false;
}

export async function waitForSingletonLockRemoval(
  profileDir: string,
  timeoutMs = 4000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const lockPath = path.join(profileDir, 'SingletonLock');
  while (Date.now() < deadline) {
    if (!lstatExists(lockPath) && !isProfileLocked(profileDir)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !isProfileLocked(profileDir);
}

function mapCookieSetting(val: unknown): CookieSettingValue {
  if (val === 1) return 'allow';
  if (val === 2) return 'block';
  if (val === 4) return 'session_only';
  return 'unknown';
}

function mapPerplexityException(val: unknown): PerplexityExceptionValue {
  if (val === undefined || val === null) return 'none';
  if (val === 1) return 'allow';
  if (val === 2) return 'block';
  if (val === 4) return 'session_only';
  return 'other';
}

function isConflictingPolicyObject(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false;
  const rec = obj as Record<string, unknown>;
  const defaultCookies = rec.DefaultCookiesSetting;
  if (defaultCookies === 2 || defaultCookies === 4) {
    return true;
  }
  const clearList = rec.ClearBrowsingDataOnExitList;
  if (
    Array.isArray(clearList) &&
    clearList.some(
      (item) =>
        typeof item === 'string' &&
        (item === 'cookies_and_other_site_data' || item === 'browsing_history_and_cookies'),
    )
  ) {
    return true;
  }
  return false;
}

function parsePlistOrJsonFile(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    if (text.trimStart().startsWith('{')) {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    }
  } catch {
    // Fall through to plutil on macOS binary/XML plists
  }

  if (process.platform === 'darwin') {
    try {
      const jsonOut = execFileSync('plutil', ['-convert', 'json', '-o', '-', filePath], {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const parsed = JSON.parse(jsonOut);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Read-only enterprise MDM policy detector. Never attempts to bypass or modify OS policies.
 */
export function inspectManagedCookiePolicies(options?: ManagedPolicyCheckOptions): boolean {
  const platform = options?.platform ?? process.platform;

  if (platform === 'darwin') {
    const plistPaths = options?.macPlistPaths ?? [
      '/Library/Managed Preferences/com.google.Chrome.plist',
      '/Library/Managed Preferences/org.chromium.Chromium.plist',
    ];
    for (const plistPath of plistPaths) {
      const parsed = parsePlistOrJsonFile(plistPath);
      if (isConflictingPolicyObject(parsed)) {
        return true;
      }
    }
    return false;
  }

  if (platform === 'linux') {
    const dirs = options?.linuxPolicyDirs ?? [
      '/etc/chromium/policies/managed',
      '/etc/opt/chrome/policies/managed',
    ];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
      } catch {
        continue;
      }
      for (const file of entries) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
          if (isConflictingPolicyObject(parsed)) {
            return true;
          }
        } catch {
          // ignore unreadable policy file
        }
      }
    }
    return false;
  }

  if (platform === 'win32') {
    const keys = [
      'HKLM\\SOFTWARE\\Policies\\Google\\Chrome',
      'HKLM\\SOFTWARE\\Policies\\Chromium',
    ];
    for (const key of keys) {
      try {
        const out = execFileSync('reg', ['query', key, '/v', 'DefaultCookiesSetting'], {
          encoding: 'utf8',
          timeout: 1500,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (/0x[24]\b/i.test(out)) {
          return true;
        }
      } catch {
        // key absent or reg unavailable
      }
    }
    return false;
  }

  return false;
}

function getPreferencesPath(profileDir: string): string {
  return path.join(profileDir, 'Default', 'Preferences');
}

function readPreferencesObject(prefsPath: string): {
  exists: boolean;
  corrupt: boolean;
  data: Record<string, unknown>;
} {
  if (!fs.existsSync(prefsPath)) {
    return { exists: false, corrupt: false, data: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { exists: true, corrupt: false, data: parsed as Record<string, unknown> };
    }
    return { exists: true, corrupt: true, data: {} };
  } catch {
    return { exists: true, corrupt: true, data: {} };
  }
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

/**
 * Inspects `<profileDir>/Default/Preferences` and OS MDM managed policies in read-only mode.
 * Returns redacted enum/boolean values only (zero PII, emails, or tokens).
 */
export function inspectProfileCookiePolicy(
  profileDir: string,
  options?: ManagedPolicyCheckOptions,
): ProfileCookiePolicyReport {
  const prefsPath = getPreferencesPath(profileDir);
  const { data } = readPreferencesObject(prefsPath);

  const profile = asRecord(data.profile);
  const defaultContentSettings = asRecord(profile?.default_content_setting_values);
  const contentSettings = asRecord(profile?.content_settings);
  const exceptions = asRecord(contentSettings?.exceptions);
  const cookieExceptions = asRecord(exceptions?.cookies);
  const pplxEntry = asRecord(cookieExceptions?.[PERPLEXITY_COOKIE_EXCEPTION_KEY]);

  const accountValues = asRecord(data.account_values);
  const accountProfile = asRecord(accountValues?.profile);
  const accountDefaults = asRecord(accountProfile?.default_content_setting_values);

  const signin = asRecord(data.signin);
  let browserSigninAllowed: boolean | null = null;
  if (signin) {
    if (signin.allowed === false || signin.allowed_on_next_startup === false) {
      browserSigninAllowed = false;
    } else if (typeof signin.allowed === 'boolean') {
      browserSigninAllowed = signin.allowed;
    }
  }

  return {
    defaultSetting: mapCookieSetting(defaultContentSettings?.cookies),
    accountDefaultSetting: mapCookieSetting(accountDefaults?.cookies),
    perplexityException: mapPerplexityException(pplxEntry?.setting),
    browserSigninAllowed,
    managedPolicyConflict: inspectManagedCookiePolicies(options),
  };
}

function chromeLastModifiedString(nowMs = Date.now()): string {
  // Windows FILETIME epoch offset (1601-01-01 to 1970-01-01) in microseconds
  const filetimeUs = (BigInt(nowMs) + 11644473600000n) * 1000n;
  return filetimeUs.toString();
}

function backupAndPrunePreferences(prefsPath: string, backupDir: string): string {
  ensurePrivateDir(backupDir);
  const stamp = `${Date.now()}-${process.pid}`;
  const backupPath = path.join(backupDir, `Preferences.${stamp}.bak`);
  const content = fs.readFileSync(prefsPath);
  fs.writeFileSync(backupPath, content, { mode: 0o600 });

  // Prune to at most MAX_PREFERENCES_BACKUPS newest backups
  try {
    const entries = fs
      .readdirSync(backupDir)
      .filter((name) => name.startsWith('Preferences.') && name.endsWith('.bak'))
      .map((name) => {
        const full = path.join(backupDir, name);
        let mtime = 0;
        try {
          mtime = fs.statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { name, full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));

    for (const stale of entries.slice(MAX_PREFERENCES_BACKUPS)) {
      try {
        fs.rmSync(stale.full, { force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore pruning errors
  }

  return backupPath;
}

/**
 * Seeds or repairs `Default/Preferences` on a **closed** Managed Chromium profile so:
 * 1. Chrome browser-level sign-in (`signin.allowed`) is disabled (Google OAuth inside the
 *    web page will not sign the Chromium browser itself into a Google profile that syncs
 *    `cookies = 4` "clear on exit" policies).
 * 2. A strictly scoped cookie allow exception (`[*.]perplexity.ai,*` -> `setting: 1`) is set
 *    without ever weakening global cookie defaults or modifying `account_values`.
 *
 * Strictly refuses to write if `SingletonLock` or a live Chromium PID owns `profileDir`.
 */
export function ensureProfileCookiePolicy(
  profileDir: string,
  options?: {
    backupDir?: string;
    logger?: RingLogger;
    checkLivePid?: () => boolean;
    managedPolicyOptions?: ManagedPolicyCheckOptions;
  },
): EnsureProfilePolicyResult {
  if (options?.checkLivePid?.() || isProfileLocked(profileDir)) {
    const policy = inspectProfileCookiePolicy(profileDir, options?.managedPolicyOptions);
    options?.logger?.info('profile_policy_skipped_locked');
    return { action: 'skipped_locked', backupPath: null, policy };
  }

  const defaultDir = path.join(profileDir, 'Default');
  const prefsPath = path.join(defaultDir, 'Preferences');
  const existing = readPreferencesObject(prefsPath);
  if (existing.corrupt) {
    const policy = inspectProfileCookiePolicy(profileDir, options?.managedPolicyOptions);
    options?.logger?.warn('profile_policy_skipped_corrupt');
    return { action: 'skipped_corrupt', backupPath: null, policy };
  }

  const data = existing.data;
  const signin = asRecord(data.signin) ?? {};
  const profile = asRecord(data.profile) ?? {};
  const contentSettings = asRecord(profile.content_settings) ?? {};
  const exceptions = asRecord(contentSettings.exceptions) ?? {};
  const cookieExceptions = asRecord(exceptions.cookies) ?? {};
  const existingPplx = asRecord(cookieExceptions[PERPLEXITY_COOKIE_EXCEPTION_KEY]) ?? {};

  const alreadyIsolated =
    signin.allowed === false &&
    signin.allowed_on_next_startup === false &&
    existingPplx.setting === 1;

  if (existing.exists && alreadyIsolated) {
    return {
      action: 'unchanged',
      backupPath: null,
      policy: inspectProfileCookiePolicy(profileDir, options?.managedPolicyOptions),
    };
  }

  ensurePrivateDir(profileDir);
  ensurePrivateDir(defaultDir);

  let backupPath: string | null = null;
  if (existing.exists && options?.backupDir) {
    backupPath = backupAndPrunePreferences(prefsPath, options.backupDir);
  }

  data.signin = {
    ...signin,
    allowed: false,
    allowed_on_next_startup: false,
  };
  data.profile = {
    ...profile,
    content_settings: {
      ...contentSettings,
      exceptions: {
        ...exceptions,
        cookies: {
          ...cookieExceptions,
          [PERPLEXITY_COOKIE_EXCEPTION_KEY]: {
            ...existingPplx,
            last_modified:
              typeof existingPplx.last_modified === 'string' && existingPplx.last_modified.length > 0
                ? existingPplx.last_modified
                : chromeLastModifiedString(),
            setting: 1,
          },
        },
      },
    },
  };

  const tmpPath = `${prefsPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, prefsPath);

  const action = existing.exists ? 'patched' : 'seeded';
  const policy = inspectProfileCookiePolicy(profileDir, options?.managedPolicyOptions);
  options?.logger?.info('profile_cookie_policy_applied', {
    action,
    defaultSetting: policy.defaultSetting,
    accountDefaultSetting: policy.accountDefaultSetting,
    perplexityException: policy.perplexityException,
    managedPolicyConflict: policy.managedPolicyConflict,
  });
  return { action, backupPath, policy };
}

/**
 * Returns the path to Chromium's Cookies SQLite database if it exists and is non-empty.
 */
export function getCookiesDbPath(profileDir: string): string | null {
  const candidates = [
    path.join(profileDir, 'Default', 'Network', 'Cookies'),
    path.join(profileDir, 'Default', 'Cookies'),
  ];
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile() && stat.size > 0) {
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function hasInitializedCookiesStore(profileDir: string): boolean {
  return getCookiesDbPath(profileDir) !== null;
}

/**
 * Read-only, PII-free cookie store presence check.
 * Counts Perplexity cookies and persistent cookies ONLY — never reads cookie names, values,
 * encrypted blobs, emails, or arbitrary domains.
 */
export function inspectCookieStorePresence(profileDir: string): CookieStorePresenceReport {
  const dbPath = getCookiesDbPath(profileDir);
  if (!dbPath) {
    return {
      fileExists: false,
      perplexityCookieCount: 0,
      persistentCount: 0,
    };
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const cols = db.prepare('PRAGMA table_info(cookies)').all() as Array<{ name?: string }>;
    const colNames = new Set(cols.map((c) => String(c.name || '').toLowerCase()));
    if (!colNames.has('host_key')) {
      return { fileExists: true, perplexityCookieCount: 0, persistentCount: 0 };
    }

    const persistentExpr =
      colNames.has('expires_utc') && colNames.has('is_persistent')
        ? 'CASE WHEN expires_utc > 0 OR is_persistent = 1 THEN 1 ELSE 0 END'
        : colNames.has('expires_utc')
          ? 'CASE WHEN expires_utc > 0 THEN 1 ELSE 0 END'
          : colNames.has('is_persistent')
            ? 'CASE WHEN is_persistent = 1 THEN 1 ELSE 0 END'
            : '0';

    const row = db
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(${persistentExpr}), 0) AS persistent FROM cookies WHERE host_key LIKE '%perplexity.ai'`,
      )
      .get() as { total?: number; persistent?: number } | undefined;

    return {
      fileExists: true,
      perplexityCookieCount: Number(row?.total ?? 0),
      persistentCount: Number(row?.persistent ?? 0),
    };
  } catch {
    return {
      fileExists: true,
      perplexityCookieCount: 0,
      persistentCount: 0,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
