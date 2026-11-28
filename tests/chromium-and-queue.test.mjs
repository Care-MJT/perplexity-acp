import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  acquireSetupLock,
  buildCdpLaunchArgs,
  ChromiumManager,
  resolveManagedExecutable,
  writeBrowserManifest,
} from '../dist/browser/chromium.js';
import {
  getRuntimePaths,
  readRuntimeConfig,
  resolveHeadlessMode,
  writeRuntimeConfig,
} from '../dist/config/paths.js';
import { PriorityQueue } from '../dist/daemon/queue.js';
import { RingLogger } from '../dist/store/logger.js';

test('PriorityQueue serializes tasks and lets interactive priority 1 preempt background priority 2', async () => {
  const queue = new PriorityQueue();
  const order = [];

  const first = queue.enqueue(1, async () => {
    order.push('first-start');
    await new Promise((r) => setTimeout(r, 30));
    order.push('first-end');
  });
  const background = queue.enqueue(2, async () => {
    order.push('background');
  });
  const interactive = queue.enqueue(1, async () => {
    order.push('interactive');
  });

  await Promise.all([first, background, interactive]);
  assert.deepEqual(order, ['first-start', 'first-end', 'interactive', 'background']);
});

test('ChromiumManager self-heals stale manual-login markers and enforces browser directory boundary', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-chrome-test-'));
  let managedDummy = null;
  try {
    const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
    const logger = new RingLogger(paths.logPath);
    const mgr = new ChromiumManager(paths, logger);

    // Stale manual-login marker with dead PID self-heals to false
    fs.writeFileSync(
      paths.loginMarkerPath,
      JSON.stringify({ pid: 99999999, startedAt: new Date().toISOString() }),
    );
    assert.equal(mgr.checkManualLoginActive(), false);
    assert.equal(fs.existsSync(paths.loginMarkerPath), false);

    // Recycled/unrelated live PID without --user-data-dir=<profileDir> self-heals to false on POSIX
    // (on Windows isLikelyManagedBrowserPid intentionally skips ps/proc inspection for live PIDs)
    if (process.platform !== 'win32') {
      fs.writeFileSync(
        paths.loginMarkerPath,
        JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      );
      assert.equal(mgr.checkManualLoginActive(), false);
      assert.equal(fs.existsSync(paths.loginMarkerPath), false);
    }

    // Active manual-login marker with a live process launched with --user-data-dir=<profileDir> stays active
    fs.mkdirSync(paths.profileDir, { recursive: true });
    managedDummy = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 10000);', '--', `--user-data-dir=${paths.profileDir}`],
      { stdio: 'ignore' },
    );
    fs.writeFileSync(
      paths.loginMarkerPath,
      JSON.stringify({ pid: managedDummy.pid, startedAt: new Date().toISOString() }),
    );
    assert.equal(mgr.checkManualLoginActive(), true);
    fs.rmSync(paths.loginMarkerPath, { force: true });

    // Manifest boundary: executable outside <home>/browsers is rejected
    const outsideExe = path.join(tmpDir, 'outside-chrome');
    fs.writeFileSync(outsideExe, '#!/bin/sh\n', { mode: 0o755 });
    writeBrowserManifest(paths.manifestPath, {
      executable: outsideExe,
      playwright: '1.65.1',
      installedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
    });
    assert.equal(resolveManagedExecutable(paths, {}), null);

    // Executable inside <home>/browsers is accepted
    const insideExe = path.join(paths.browsersDir, 'chromium-123', 'chrome');
    fs.mkdirSync(path.dirname(insideExe), { recursive: true });
    fs.writeFileSync(insideExe, '#!/bin/sh\n', { mode: 0o755 });
    writeBrowserManifest(paths.manifestPath, {
      executable: insideExe,
      playwright: '1.65.1',
      installedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
    });
    assert.equal(resolveManagedExecutable(paths, {}), fs.realpathSync(insideExe));

    // DevToolsActivePort parsing
    fs.mkdirSync(paths.profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(paths.profileDir, 'DevToolsActivePort'),
      '51234\n/devtools/browser/abc-123\n',
    );
    const ep = mgr.readDevToolsEndpoint();
    assert.equal(ep?.port, 51234);
    assert.equal(ep?.wsUrl, 'ws://127.0.0.1:51234/devtools/browser/abc-123');
  } finally {
    if (managedDummy?.pid) {
      try {
        process.kill(managedDummy.pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('acquireSetupLock prevents concurrent installs and cleans stale dead-PID locks', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-lock-test-'));
  try {
    const lockDir = path.join(tmpDir, '.setup.lock');
    const release = acquireSetupLock(lockDir);
    assert.throws(() => acquireSetupLock(lockDir), /already running/);
    release();

    // Simulate dead process lock
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'pid'), '99999999');
    const release2 = acquireSetupLock(lockDir);
    release2();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildCdpLaunchArgs toggles --headless=new + desktop viewport vs --start-minimized', () => {
  const headed = buildCdpLaunchArgs('/tmp/profile', false);
  assert.ok(headed.includes('--start-minimized'));
  assert.ok(!headed.includes('--headless=new'));

  const headless = buildCdpLaunchArgs('/tmp/profile', true);
  assert.ok(headless.includes('--headless=new'));
  assert.ok(headless.includes('--window-size=1440,900'));
  assert.ok(!headless.includes('--start-minimized'));
});

test('resolveHeadlessMode obeys env override > config.json > default false', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-cfg-test-'));
  try {
    const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
    assert.deepEqual(resolveHeadlessMode(paths, {}), { headless: false, source: 'default' });

    writeRuntimeConfig(paths.configPath, { headless: true });
    assert.deepEqual(readRuntimeConfig(paths.configPath), { headless: true });
    assert.deepEqual(resolveHeadlessMode(paths, {}), { headless: true, source: 'config' });

    assert.deepEqual(resolveHeadlessMode(paths, { PERPLEXITY_ACP_HEADLESS: '0' }), {
      headless: false,
      source: 'env',
    });
    assert.deepEqual(resolveHeadlessMode(paths, { PERPLEXITY_ACP_HEADLESS: 'on' }), {
      headless: true,
      source: 'env',
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
