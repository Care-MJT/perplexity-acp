import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { formatDoctorMarkdown } from '../dist/acp/server.js';
import {
  buildEarlyExitError,
  ChromiumManager,
  detectLinuxMissingSharedLibs,
  writeBrowserManifest,
} from '../dist/browser/chromium.js';
import {
  computeDoctorNextStep,
  createDownloadProgressReporter,
  createTheme,
  detectShadowedInstall,
  formatHumanDoctor,
  formatHumanStatus,
  formatT3SetupCard,
  parsePlaywrightProgressLine,
  resolveT3CommandPath,
  supportsAnsi,
} from '../dist/cli/ui.js';
import { getRuntimePaths } from '../dist/config/paths.js';
import { RingLogger } from '../dist/store/logger.js';

test('QoL #1: download progress reporter collapses Playwright lines into quiet milestones (piped) and single in-place updates (TTY)', () => {
  assert.deepEqual(parsePlaywrightProgressLine('|■■■■■     | 52% of 162.4 MiB'), {
    percent: 52,
    detail: '162.4 MiB',
  });
  assert.deepEqual(parsePlaywrightProgressLine('Extracting chromium...'), {
    percent: 100,
    detail: 'extracting',
  });

  // Piped mode: emits only 25/50/75/100 milestones
  const pipedChunks = [];
  const pipedReporter = createDownloadProgressReporter({
    stream: { isTTY: false, write: (c) => pipedChunks.push(c) },
    theme: createTheme(false),
  });
  for (const pct of [5, 12, 26, 30, 51, 55, 80, 100]) {
    pipedReporter.onLine(`Downloading ${pct}% of 180 MiB`);
  }
  pipedReporter.finish(true, 'Managed Chromium installed');
  const pipedText = pipedChunks.join('');
  assert.match(pipedText, /25%/);
  assert.match(pipedText, /50%/);
  assert.match(pipedText, /75%/);
  assert.match(pipedText, /100%/);
  assert.doesNotMatch(pipedText, /12%|30%|55%/);
  assert.match(pipedText, /✓ Managed Chromium installed/);

  // TTY mode: uses \r\x1b[2K to update in-place
  const ttyChunks = [];
  const ttyReporter = createDownloadProgressReporter({
    stream: { isTTY: true, write: (c) => ttyChunks.push(c) },
    theme: createTheme(false),
    env: { TERM: 'xterm-256color' },
  });
  ttyReporter.onLine('Downloading 42% of 180 MiB');
  ttyReporter.finish(true, 'Managed Chromium installed');
  assert.ok(ttyChunks.some((c) => c.includes('\r\x1b[2K') && c.includes('42%')));

  // Respects NO_COLOR and TERM=dumb
  assert.equal(supportsAnsi({ isTTY: true }, { NO_COLOR: '1' }), false);
  assert.equal(supportsAnsi({ isTTY: true }, { TERM: 'dumb' }), false);
  assert.equal(supportsAnsi({ isTTY: false }, {}), false);
});

test('QoL #2: single-key raw TTY controls support Q cancel and D done while ignoring grace-period noise', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-raw-tty-test-'));
  try {
    const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
    const logger = new RingLogger(paths.logPath);
    const mgr = new ChromiumManager(paths, logger);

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

    // Simulate a raw-capable TTY input stream
    const fakeTty = new PassThrough();
    let rawState = false;
    fakeTty.isTTY = true;
    fakeTty.setRawMode = (flag) => {
      rawState = Boolean(flag);
      return fakeTty;
    };

    const waitPromise = mgr.launchNormalLoginAndWait({
      input: fakeTty,
      onMessage: () => {},
      stdinGraceMs: 250,
      confirmWindowMs: 1000,
      skipActivation: true,
      checkDisplay: () => true,
    });

    // Grace-period keystroke ('q') must be ignored
    fakeTty.write('q');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(mgr.checkManualLoginActive(), true);
    assert.equal(rawState, true);

    // After grace period, single-key 'q' cancels cleanly and restores rawMode=false
    await new Promise((r) => setTimeout(r, 200));
    fakeTty.write('q');
    const result = await waitPromise;
    assert.equal(result.trigger, 'cancelled');
    assert.equal(rawState, false);
    assert.equal(mgr.checkManualLoginActive(), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('QoL #3 & #5: T3 command resolver, PATH shadow detector, and human doctor/status with Next step', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-path-shadow-'));
  try {
    const dirA = path.join(tmpDir, 'binA');
    const dirB = path.join(tmpDir, 'binB');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const binName = process.platform === 'win32' ? 'perplexity-acp.cmd' : 'perplexity-acp';
    const binA = path.join(dirA, binName);
    const binB = path.join(dirB, binName);
    fs.writeFileSync(binA, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(binB, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 });

    const shadow = detectShadowedInstall({ PATH: `${dirA}${path.delimiter}${dirB}` }, process.platform);
    assert.equal(shadow.primary, binA);
    assert.equal(shadow.shadowed.length, 1);
    assert.equal(shadow.shadowed[0].entryPath, binB);

    const resolved = resolveT3CommandPath();
    assert.ok(resolved.command.length > 0);
    const setupCard = formatT3SetupCard(resolved, createTheme(false));
    assert.match(setupCard, /T3 Code Setup/);
    assert.match(setupCard, /Name\s+Perplexity/);

    const sampleReport = {
      version: '2.0.4',
      platform: 'linux-x64',
      nodeVersion: 'v22.5.0',
      homeDir: '/tmp/home',
      chromium: {
        installed: true,
        executableExists: true,
        playwrightVersion: '1.65.1',
        manifestStale: false,
        manualLoginActive: false,
        runningCdpPid: null,
        headless: true,
      },
      daemon: { connected: false, pid: null, cdpConnected: false, openTabs: 0 },
      auth: { signedIn: false, accountPresent: false, errorKind: 'session_not_signed_in' },
      catalog: { count: 0, source: null, ageSeconds: null },
      diagnostics: {
        displaySessionAvailable: true,
        cookiePolicy: {
          defaultSetting: 'unknown',
          accountDefaultSetting: 'unknown',
          perplexityException: 'allow',
          browserSigninAllowed: false,
          managedPolicyConflict: false,
        },
        cookieStorePresence: { fileExists: false, perplexityCookieCount: 0, persistentCount: 0 },
      },
      contract: null,
      recentEvents: [],
    };

    const nextMissingLibs = computeDoctorNextStep(sampleReport, {
      missingLinuxLibs: ['libnss3.so'],
    });
    assert.equal(nextMissingLibs.ok, false);
    assert.match(nextMissingLibs.text, /install-deps chromium/);

    const humanDoctor = formatHumanDoctor(sampleReport, {
      theme: createTheme(false),
      shadowedBins: shadow.shadowed,
    });
    assert.match(humanDoctor, /Perplexity v2\.0\.4\s+·\s+Doctor/);
    assert.match(humanDoctor, /Next step/);
    assert.match(humanDoctor, /perplexity-acp login/);
    assert.match(humanDoctor, /PATH warning/);

    const mdDoctor = formatDoctorMarkdown(sampleReport);
    assert.match(mdDoctor, /\*\*Next step\*\*:/);

    const humanStatus = formatHumanStatus(
      {
        version: '2.0.4',
        daemonRunning: true,
        daemonPid: 1234,
        cdpConnected: true,
        openTabs: 1,
        chromiumInstalled: true,
        headless: true,
        signedIn: true,
        modelCount: 8,
      },
      createTheme(false),
    );
    assert.match(humanStatus, /Signed in · 8 models/);
    assert.match(humanStatus, /headless/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('QoL #4 & #6: Linux missing shared-lib stderr parser produces exact install-deps fix and install.sh passes shell syntax check', () => {
  const sampleStderr =
    '/home/user/.local/share/perplexity-acp/browsers/chromium-1200/chrome: error while loading shared libraries: libnss3.so: cannot open shared object file: No such file or directory\n';
  const libs = detectLinuxMissingSharedLibs(sampleStderr);
  assert.deepEqual(libs, ['libnss3.so']);

  const err = buildEarlyExitError(127, sampleStderr);
  assert.equal(err.kind, 'browser_unavailable');
  assert.match(err.message, /libnss3\.so/);
  assert.match(err.message, /npx playwright-core install-deps chromium/);

  const genericErr = buildEarlyExitError(1, '');
  assert.match(genericErr.message, /exited early during startup \(code 1\)/);

  // Verify scripts/install.sh is valid POSIX sh syntax
  if (process.platform !== 'win32') {
    const installScript = path.resolve('scripts/install.sh');
    assert.ok(fs.existsSync(installScript));
    execFileSync('sh', ['-n', installScript], { encoding: 'utf8', timeout: 3000 });
  }
});
