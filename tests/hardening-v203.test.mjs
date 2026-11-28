import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { formatDoctorMarkdown, toAcpError } from '../dist/acp/server.js';
import {
  buildNormalLoginArgs,
  checkDisplaySession,
  ChromiumManager,
  writeBrowserManifest,
} from '../dist/browser/chromium.js';
import {
  ensureProfileCookiePolicy,
  hasInitializedCookiesStore,
  inspectCookieStorePresence,
  inspectManagedCookiePolicies,
  inspectProfileCookiePolicy,
  isProfileLocked,
  PERPLEXITY_COOKIE_EXCEPTION_KEY,
} from '../dist/browser/profile-policy.js';
import {
  formatUnsupportedNodeError,
  isNodeVersionSupported,
  parseNodeVersion,
} from '../dist/config/node-version.js';
import { getRuntimePaths } from '../dist/config/paths.js';
import { DaemonClient } from '../dist/daemon/client.js';
import { PerplexityDaemon } from '../dist/daemon/server.js';
import { accountCheckToAdapterError, classifyAuthResponse } from '../dist/perplexity/client.js';
import { RingLogger } from '../dist/store/logger.js';

test('P0-1: profile policy seeds fresh profiles, repairs account_values cookies=4 without weakening global defaults, prunes backups, and respects locks/MDM', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-policy-test-'));
  const profileDir = path.join(tmpDir, 'browser-profile');
  const backupDir = path.join(tmpDir, 'preferences-backups');

  try {
    // 1. Fresh profile seeding
    const seeded = ensureProfileCookiePolicy(profileDir, {
      backupDir,
      managedPolicyOptions: { platform: 'darwin', macPlistPaths: [] },
    });
    assert.equal(seeded.action, 'seeded');
    assert.equal(seeded.policy.browserSigninAllowed, false);
    assert.equal(seeded.policy.perplexityException, 'allow');

    // Second call is a no-op
    const unchanged = ensureProfileCookiePolicy(profileDir, {
      backupDir,
      managedPolicyOptions: { platform: 'darwin', macPlistPaths: [] },
    });
    assert.equal(unchanged.action, 'unchanged');

    // 2. Contaminated profile with global + synced account_values cookies = 4 (session-only)
    const prefsPath = path.join(profileDir, 'Default', 'Preferences');
    const contaminated = {
      signin: { allowed: true },
      profile: {
        default_content_setting_values: { cookies: 4 },
      },
      account_values: {
        profile: {
          default_content_setting_values: { cookies: 4 },
        },
      },
    };
    fs.writeFileSync(prefsPath, JSON.stringify(contaminated, null, 2));

    const beforePolicy = inspectProfileCookiePolicy(profileDir, {
      platform: 'darwin',
      macPlistPaths: [],
    });
    assert.equal(beforePolicy.defaultSetting, 'session_only');
    assert.equal(beforePolicy.accountDefaultSetting, 'session_only');
    assert.equal(beforePolicy.perplexityException, 'none');
    assert.equal(beforePolicy.browserSigninAllowed, true);

    // Repair applies scoped exception + signin.allowed=false WITHOUT weakening global default or touching account_values
    const patched = ensureProfileCookiePolicy(profileDir, {
      backupDir,
      managedPolicyOptions: { platform: 'darwin', macPlistPaths: [] },
    });
    assert.equal(patched.action, 'patched');
    assert.ok(patched.backupPath && fs.existsSync(patched.backupPath));
    assert.equal(patched.policy.perplexityException, 'allow');
    assert.equal(patched.policy.browserSigninAllowed, false);
    assert.equal(patched.policy.defaultSetting, 'session_only');
    assert.equal(patched.policy.accountDefaultSetting, 'session_only');

    const rawAfter = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
    assert.equal(rawAfter.profile.default_content_setting_values.cookies, 4);
    assert.equal(rawAfter.account_values.profile.default_content_setting_values.cookies, 4);
    assert.equal(
      rawAfter.profile.content_settings.exceptions.cookies[PERPLEXITY_COOKIE_EXCEPTION_KEY].setting,
      1,
    );
    assert.equal(rawAfter.signin.allowed, false);
    assert.equal(rawAfter.signin.allowed_on_next_startup, false);

    // 3. Backup pruning keeps at most 3 backups
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(prefsPath, JSON.stringify(contaminated));
      ensureProfileCookiePolicy(profileDir, {
        backupDir,
        managedPolicyOptions: { platform: 'darwin', macPlistPaths: [] },
      });
    }
    const backups = fs.readdirSync(backupDir).filter((f) => f.endsWith('.bak'));
    assert.ok(backups.length <= 3, `Expected <= 3 backups, found ${backups.length}`);

    // 4. SingletonLock pointing to a live PID blocks mutation; dead PID does not
    const lockPath = path.join(profileDir, 'SingletonLock');
    fs.symlinkSync(`testhost-${process.pid}`, lockPath);
    assert.equal(isProfileLocked(profileDir), true);
    fs.writeFileSync(prefsPath, JSON.stringify(contaminated));
    const skipped = ensureProfileCookiePolicy(profileDir, {
      backupDir,
      managedPolicyOptions: { platform: 'darwin', macPlistPaths: [] },
    });
    assert.equal(skipped.action, 'skipped_locked');
    fs.unlinkSync(lockPath);

    fs.symlinkSync('testhost-99999999', lockPath);
    assert.equal(isProfileLocked(profileDir), false);
    fs.unlinkSync(lockPath);

    // 5. Read-only MDM conflict detection (macOS plist/JSON + Linux policy dir)
    const macPolicyFile = path.join(tmpDir, 'com.google.Chrome.plist');
    fs.writeFileSync(macPolicyFile, JSON.stringify({ DefaultCookiesSetting: 4 }));
    assert.equal(
      inspectManagedCookiePolicies({ platform: 'darwin', macPlistPaths: [macPolicyFile] }),
      true,
    );

    const linuxPolicyDir = path.join(tmpDir, 'linux-managed');
    fs.mkdirSync(linuxPolicyDir, { recursive: true });
    fs.writeFileSync(
      path.join(linuxPolicyDir, 'corp.json'),
      JSON.stringify({ ClearBrowsingDataOnExitList: ['cookies_and_other_site_data'] }),
    );
    assert.equal(
      inspectManagedCookiePolicies({ platform: 'linux', linuxPolicyDirs: [linuxPolicyDir] }),
      true,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-1 / P1-3: inspectCookieStorePresence counts Perplexity cookies read-only with zero PII or values', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-cookie-db-'));
  const profileDir = path.join(tmpDir, 'browser-profile');

  try {
    assert.equal(hasInitializedCookiesStore(profileDir), false);
    assert.deepEqual(inspectCookieStorePresence(profileDir), {
      fileExists: false,
      perplexityCookieCount: 0,
      persistentCount: 0,
    });

    const cookiesPath = path.join(profileDir, 'Default', 'Network', 'Cookies');
    fs.mkdirSync(path.dirname(cookiesPath), { recursive: true });
    const db = new DatabaseSync(cookiesPath);
    db.exec(`
      CREATE TABLE cookies (
        host_key TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT NOT NULL,
        expires_utc INTEGER NOT NULL,
        is_persistent INTEGER NOT NULL
      );
    `);
    const ins = db.prepare(
      'INSERT INTO cookies (host_key, name, value, expires_utc, is_persistent) VALUES (?, ?, ?, ?, ?)',
    );
    ins.run('.perplexity.ai', '__Secure-next-auth.session-token', 'SUPER_SECRET_TOKEN_XYZ', 13400000000000000, 1);
    ins.run('www.perplexity.ai', 'pplx_ephemeral', 'SESSION_ONLY_SECRET', 0, 0);
    ins.run('.google.com', 'SID', 'GOOGLE_SECRET_ABC', 13400000000000000, 1);
    db.close();

    assert.equal(hasInitializedCookiesStore(profileDir), true);
    const presence = inspectCookieStorePresence(profileDir);
    assert.deepEqual(presence, {
      fileExists: true,
      perplexityCookieCount: 2,
      persistentCount: 1,
    });

    const serialized = JSON.stringify(presence);
    assert.doesNotMatch(serialized, /SUPER_SECRET_TOKEN_XYZ|SESSION_ONLY_SECRET|GOOGLE_SECRET_ABC|next-auth|perplexity\.ai/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-2 / P1-4: buffered newlines during grace period do NOT kill login browser; explicit done completes cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-login-chaos-'));
  try {
    const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
    const logger = new RingLogger(paths.logPath);
    const mgr = new ChromiumManager(paths, logger);

    // Check normal login flags
    const loginArgs = buildNormalLoginArgs(paths.profileDir, 'https://www.perplexity.ai/');
    assert.ok(loginArgs.includes('--disable-sync'));
    assert.ok(loginArgs.includes('--new-window'));
    assert.ok(loginArgs.includes('--window-size=1100,820'));
    assert.ok(loginArgs.includes('--window-position=120,80'));

    // Check display session helper
    assert.equal(checkDisplaySession({ platform: 'darwin', darwinManagerName: 'Aqua' }), true);
    assert.equal(checkDisplaySession({ platform: 'darwin', darwinManagerName: 'Background' }), false);
    assert.equal(checkDisplaySession({ platform: 'linux', env: {} }), false);
    assert.equal(checkDisplaySession({ platform: 'linux', env: { DISPLAY: ':0' } }), true);

    if (process.platform === 'win32') return;

    // Create a fake long-lived "browser" script inside <home>/browsers
    const fakeBrowser = path.join(paths.browsersDir, 'chromium-fake', 'chrome');
    fs.mkdirSync(path.dirname(fakeBrowser), { recursive: true });
    fs.writeFileSync(fakeBrowser, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    writeBrowserManifest(paths.manifestPath, {
      executable: fakeBrowser,
      playwright: '1.65.1',
      installedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
    });

    const input = new PassThrough();
    const messages = [];
    const started = Date.now();

    const waitPromise = mgr.launchNormalLoginAndWait({
      input,
      onMessage: (m) => messages.push(m),
      stdinGraceMs: 350,
      confirmWindowMs: 1200,
      skipActivation: true,
      checkDisplay: () => true,
    });

    // Inject buffered newlines immediately and during grace period
    input.write('\n\n');
    await new Promise((r) => setTimeout(r, 150));
    input.write('\n');
    await new Promise((r) => setTimeout(r, 100));

    // Process & login marker MUST still be alive after buffered newlines!
    assert.equal(mgr.checkManualLoginActive(), true);

    // Wait past grace period, send a single stray bare Enter -> must ask for confirmation, NOT kill
    await new Promise((r) => setTimeout(r, 150));
    input.write('\n');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(mgr.checkManualLoginActive(), true);
    assert.ok(messages.some((m) => m.includes('Still signing in?')));

    // Send explicit "done" -> cleanly shuts down and clears marker
    input.write('done\n');
    await waitPromise;

    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 450, `Expected login to stay alive past buffered newlines (elapsed=${elapsed}ms)`);
    assert.equal(mgr.checkManualLoginActive(), false);
    assert.equal(fs.existsSync(paths.loginMarkerPath), false);
    // Profile Preferences must have been seeded before launch
    const seededPolicy = inspectProfileCookiePolicy(paths.profileDir, {
      platform: 'darwin',
      macPlistPaths: [],
    });
    assert.equal(seededPolicy.browserSigninAllowed, false);
    assert.equal(seededPolicy.perplexityException, 'allow');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-3 / P0-4 / P1-3: synchronous shutdown avoids restart races, fresh-install probe returns ACP -32000, and doctor includes redacted diagnostics', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-shutdown-race-'));
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });

  try {
    // Stress-test 3 back-to-back start -> shutdownAndWait -> immediate restart cycles
    for (let i = 0; i < 3; i++) {
      const daemon = new PerplexityDaemon({ paths, autostart: false, version: '2.0.3' });
      await daemon.start();
      const client = new DaemonClient({ paths });

      if (i === 0) {
        // Fresh install (no Chromium installed): passiveProbe MUST return session_not_signed_in (-32000)
        await assert.rejects(
          () => client.call('probe', {}, { autostart: false }),
          (err) => {
            assert.equal(err.kind, 'session_not_signed_in');
            assert.equal(err.code, -32000);
            assert.equal(err.details?.reason, 'chromium_not_installed');
            const acpErr = toAcpError(err);
            assert.equal(acpErr.code, -32000);
            return true;
          },
        );

        // Doctor report includes redacted diagnostics block and renders cleanly in markdown
        const doc = await client.call('doctor', { liveProbe: false }, { autostart: false });
        assert.ok(doc.diagnostics);
        assert.equal(typeof doc.diagnostics.displaySessionAvailable, 'boolean');
        assert.equal(doc.diagnostics.cookieStorePresence.fileExists, false);
        assert.equal(doc.diagnostics.cookieStorePresence.perplexityCookieCount, 0);
        const md = formatDoctorMarkdown(doc);
        assert.match(md, /Persistence Diagnostics/);
      }

      const stopped = await client.shutdownAndWait({ stopBrowser: false });
      assert.equal(stopped, true);
      if (process.platform !== 'win32') {
        assert.equal(fs.existsSync(paths.socketPath), false);
      }
      assert.equal(fs.existsSync(paths.daemonPidPath), false);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-1: classifyAuthResponse & accountCheckToAdapterError distinguish signed_in, signed_out, Cloudflare challenge, 429 rate limit, and network error', () => {
  const signedIn = classifyAuthResponse({
    networkError: false,
    httpStatus: 200,
    contentType: 'application/json',
    cfMitigated: false,
    isJson: true,
    userId: 'usr-123',
  });
  assert.equal(signedIn.signedIn, true);
  assert.equal(signedIn.status, 'signed_in');

  const signedOut = classifyAuthResponse({
    networkError: false,
    httpStatus: 200,
    contentType: 'application/json',
    cfMitigated: false,
    isJson: true,
    userId: null,
  });
  assert.equal(signedOut.status, 'signed_out');
  const signedOutErr = accountCheckToAdapterError({ ...signedOut, accountHash: null }, false);
  assert.equal(signedOutErr.kind, 'session_not_signed_in');
  assert.equal(signedOutErr.code, -32000);

  const cfChallenge = classifyAuthResponse({
    networkError: false,
    httpStatus: 403,
    contentType: 'text/html',
    cfMitigated: true,
    isJson: false,
    userId: null,
    bodyHasChallenge: true,
  });
  assert.equal(cfChallenge.status, 'challenge');
  const challengeErr = accountCheckToAdapterError({ ...cfChallenge, accountHash: null }, true);
  assert.equal(challengeErr.kind, 'challenge_present');
  assert.equal(challengeErr.code, -32000);
  assert.match(challengeErr.message, /headless/i);

  const rateLimited = classifyAuthResponse({
    networkError: false,
    httpStatus: 429,
    contentType: 'application/json',
    cfMitigated: false,
    isJson: true,
    userId: null,
  });
  assert.equal(rateLimited.status, 'rate_limited');
  const rateErr = accountCheckToAdapterError({ ...rateLimited, accountHash: null }, false);
  assert.equal(rateErr.kind, 'usage_limited');
  assert.equal(rateErr.retryable, true);

  const netErr = classifyAuthResponse({
    networkError: true,
    httpStatus: null,
    contentType: '',
    cfMitigated: false,
    isJson: false,
    userId: null,
  });
  assert.equal(netErr.status, 'network_error');
  const mappedNetErr = accountCheckToAdapterError({ ...netErr, accountHash: null }, false);
  assert.equal(mappedNetErr.kind, 'turn_failed');
  assert.equal(mappedNetErr.retryable, true);
});

test('P0-5: Node >= 22.5.0 preflight parser, lazy CLI imports, and stripped-PATH run-chromium execution', () => {
  assert.deepEqual(parseNodeVersion('v22.5.0'), { major: 22, minor: 5, patch: 0 });
  assert.equal(isNodeVersionSupported('20.18.0'), false);
  assert.equal(isNodeVersionSupported('22.4.9'), false);
  assert.equal(isNodeVersionSupported('22.5.0'), true);
  assert.equal(isNodeVersionSupported('24.0.0'), true);
  assert.equal(isNodeVersionSupported('26.3.0'), true);

  const msg = formatUnsupportedNodeError('20.18.0');
  assert.match(msg, /v22\.5\.0/);
  assert.match(msg, /brew install node/);
  assert.match(msg, /nvm install 22/);

  // dist/cli.js must NOT statically import node:sqlite or database/server before preflight
  const cliJs = fs.readFileSync(path.resolve('dist/cli.js'), 'utf8');
  assert.doesNotMatch(cliJs, /^import .*node:sqlite/m);
  assert.doesNotMatch(cliJs, /^import .*\.\/store\/database\.js/m);
  assert.doesNotMatch(cliJs, /^import .*\.\/daemon\/server\.js/m);

  // Stripped PATH (/usr/bin:/bin) launcher check on POSIX
  if (process.platform !== 'win32') {
    const out = execFileSync(path.resolve('run-chromium'), ['--version'], {
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME || os.homedir() },
      encoding: 'utf8',
      timeout: 5000,
    }).trim();
    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
    assert.equal(out, pkg.version);
  }
});
