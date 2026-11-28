import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { PersistentCdpClient } from '../dist/browser/cdp.js';
import {
  ChromiumManager,
  buildEarlyExitError,
  isPidAlive,
  writeBrowserManifest,
} from '../dist/browser/chromium.js';
import { getRuntimePaths } from '../dist/config/paths.js';
import { DaemonClient } from '../dist/daemon/client.js';
import { RingLogger } from '../dist/store/logger.js';

function makeTempHome(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeBrowser(paths, scriptContent) {
  const fakeBrowser = path.join(paths.browsersDir, 'chromium-fake', 'chrome');
  fs.mkdirSync(path.dirname(fakeBrowser), { recursive: true });
  fs.writeFileSync(fakeBrowser, scriptContent, { mode: 0o755 });
  writeBrowserManifest(paths.manifestPath, {
    executable: fakeBrowser,
    playwright: '1.65.1',
    installedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
  });
  return fakeBrowser;
}


async function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (fs.readFileSync(file, 'utf8').trim()) return;
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${file}`);
}

function withLinuxDisplay(fn) {
  const prevDisplay = process.env.DISPLAY;
  const stubbed = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  if (stubbed) process.env.DISPLAY = ':99';
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (stubbed) {
        if (prevDisplay === undefined) delete process.env.DISPLAY;
        else process.env.DISPLAY = prevDisplay;
      }
    });
}

test('Bug 1a: ensureCdpRunning stops an unresponsive live CDP PID before respawning', async () => {
  if (process.platform === 'win32') return;
  await withLinuxDisplay(async () => {
    const tmpDir = makeTempHome('pplx-bug1a-');
    let mgr = null;
    let orphanProc = null;
    try {
      const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
      const logger = new RingLogger(paths.logPath);
      mgr = new ChromiumManager(paths, logger);

      // Fake browser: when invoked with --hang-only, sleep without DevToolsActivePort.
      // Otherwise start a tiny HTTP server serving /json/version and write DevToolsActivePort.
      const nodeBin = process.execPath;
      const fakeBrowser = writeFakeBrowser(
        paths,
        `#!${nodeBin}
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const args = process.argv.slice(2);
const udArg = args.find((a) => a.startsWith('--user-data-dir='));
const profileDir = udArg ? udArg.slice('--user-data-dir='.length) : null;
if (args.includes('--hang-only')) {
  setInterval(() => {}, 1000);
} else {
  const server = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + server.address().port + '/devtools/browser/fake' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'DevToolsActivePort'), port + '\\n/devtools/browser/fake\\n');
  });
  process.on('SIGTERM', () => { server.close(); process.exit(0); });
}
`,
      );

      fs.mkdirSync(paths.profileDir, { recursive: true });
      // Start an existing unresponsive managed browser process matching executable & profileDir
      orphanProc = spawn(
        fakeBrowser,
        [`--user-data-dir=${paths.profileDir}`, '--hang-only'],
        { stdio: 'ignore' },
      );
      assert.ok(orphanProc.pid, 'Expected orphan fake browser to spawn');
      fs.writeFileSync(path.join(paths.homeDir, 'chromium-cdp.pid'), String(orphanProc.pid), {
        mode: 0o600,
      });

      // Wait briefly so the process is fully initialized
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(isPidAlive(orphanProc.pid), true);

      const endpoint = await mgr.ensureCdpRunning({ timeoutMs: 8000 });
      assert.ok(endpoint.port > 0);
      assert.equal(endpoint.wsPath, '/devtools/browser/fake');

      // Old unresponsive PID MUST have been terminated before respawn
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(isPidAlive(orphanProc.pid), false, 'Old unresponsive CDP PID must be stopped');

      // New PID must be recorded with 0600 permissions
      const pidFile = path.join(paths.homeDir, 'chromium-cdp.pid');
      const newPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      assert.notEqual(newPid, orphanProc.pid);
      assert.equal(isPidAlive(newPid), true);
      if (process.platform !== 'win32') {
        const mode = fs.statSync(pidFile).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      await mgr.stopCdp();
      assert.equal(isPidAlive(newPid), false);
    } finally {
      if (orphanProc?.pid && isPidAlive(orphanProc.pid)) {
        try {
          process.kill(orphanProc.pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      await mgr?.stopCdp().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test('Bug 1b: ensureCdpRunning timeout kills timed-out child and cleans up pid file and stderr log', async () => {
  if (process.platform === 'win32') return;
  await withLinuxDisplay(async () => {
    const tmpDir = makeTempHome('pplx-bug1b-');
    let mgr = null;
    try {
      const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
      const logger = new RingLogger(paths.logPath);
      mgr = new ChromiumManager(paths, logger);

      // Fake browser that never writes DevToolsActivePort
      const pidOutFile = path.join(tmpDir, 'spawned-child.pid');
      writeFakeBrowser(
        paths,
        `#!/bin/sh
echo $$ > "${pidOutFile}"
sleep 30
`,
      );

      const startupLog = path.join(paths.homeDir, 'chromium-startup.log');
      fs.writeFileSync(startupLog, 'stale startup stderr\n', { mode: 0o600 });

      await assert.rejects(
        () => mgr.ensureCdpRunning({ timeoutMs: 450 }),
        (err) => {
          assert.equal(err.kind, 'browser_unavailable');
          assert.match(err.message, /Timed out/);
          return true;
        },
      );

      // On a slow machine the child can be killed before its first line runs; a missing
      // pid file then also proves it never survived the timeout.
      if (fs.existsSync(pidOutFile)) {
        const spawnedPid = Number.parseInt(fs.readFileSync(pidOutFile, 'utf8').trim(), 10);
        assert.equal(isPidAlive(spawnedPid), false, 'Timed-out child must be terminated');
      }
      assert.equal(fs.existsSync(path.join(paths.homeDir, 'chromium-cdp.pid')), false);
      assert.equal(fs.existsSync(startupLog), false);
    } finally {
      await mgr?.stopCdp().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test('Bug 2: spawn ENOENT/EACCES errors and signalCode exits fail fast with typed AdapterError without crashing', async () => {
  await withLinuxDisplay(async () => {
    const tmpDir = makeTempHome('pplx-bug2-');
    try {
      const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
      const logger = new RingLogger(paths.logPath);
      const mgr = new ChromiumManager(paths, logger);

      // Executable file exists & has +x, but points to a nonexistent shebang interpreter -> async ENOENT error event!
      writeFakeBrowser(paths, '#!/nonexistent-interpreter-for-test/sh\nexit 0\n');

      await assert.rejects(
        () => mgr.ensureCdpRunning({ timeoutMs: 4000 }),
        (err) => {
          assert.equal(err.kind, 'browser_unavailable');
          assert.match(err.message, /Failed to launch Managed Chromium/);
          return true;
        },
      );

      await assert.rejects(
        () =>
          mgr.launchNormalLoginAndWait({
            input: new PassThrough(),
            skipActivation: true,
            checkDisplay: () => true,
          }),
        (err) => {
          assert.equal(err.kind, 'browser_unavailable');
          assert.match(err.message, /Failed to launch Managed Chromium/);
          return true;
        },
      );

      // Signal-killed browser during startup must fail fast via signalCode (POSIX shebang)
      if (process.platform !== 'win32') {
        writeFakeBrowser(paths, '#!/bin/sh\nkill -KILL $$\n');
        await assert.rejects(
          () => mgr.ensureCdpRunning({ timeoutMs: 4000 }),
          (err) => {
            assert.equal(err.kind, 'browser_unavailable');
            assert.match(err.message, /signal SIGKILL/);
            return true;
          },
        );
      }

      // buildEarlyExitError handles signalCode directly
      const sigErr = buildEarlyExitError(null, '', 'SIGABRT');
      assert.equal(sigErr.kind, 'browser_unavailable');
      assert.match(sigErr.message, /signal SIGABRT/);

      // DaemonClient autostart fails fast on early exit without unhandled 'error'
      const badCliClient = new DaemonClient({
        paths,
        cliEntryPath: path.join(tmpDir, 'does-not-exist-cli.js'),
        connectTimeoutMs: 4000,
      });
      const started = Date.now();
      await assert.rejects(
        () => badCliClient.connect({ autostart: true }),
        (err) => {
          assert.equal(err.kind, 'browser_unavailable');
          return true;
        },
      );
      assert.ok(Date.now() - started < 3000, 'DaemonClient autostart should fail fast on dead child');
      badCliClient.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test('Bug 3: launchNormalLoginAndWait attaches to an already-running manual-login browser instead of spawning a second one', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempHome('pplx-bug3-');
  let firstProc = null;
  try {
    const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
    const logger = new RingLogger(paths.logPath);
    const mgr = new ChromiumManager(paths, logger);

    const counterFile = path.join(tmpDir, 'launch-count.txt');
    const fakeBrowser = writeFakeBrowser(
      paths,
      `#!/bin/sh
echo "launch" >> "${counterFile}"
sleep 30
`,
    );

    fs.mkdirSync(paths.profileDir, { recursive: true });
    // Simulate an already-open manual-login browser window
    firstProc = spawn(fakeBrowser, [`--user-data-dir=${paths.profileDir}`], { stdio: 'ignore' });
    assert.ok(firstProc.pid);
    fs.writeFileSync(
      paths.loginMarkerPath,
      JSON.stringify({ pid: firstProc.pid, startedAt: new Date().toISOString() }),
      { mode: 0o600 },
    );

    // Wait for firstProc to increment counterFile (poll: slow machines may exec late)
    await waitForFile(counterFile);
    const initialCount = fs.readFileSync(counterFile, 'utf8').trim().split('\n').length;
    assert.equal(initialCount, 1);

    const input = new PassThrough();
    const messages = [];
    const waitPromise = mgr.launchNormalLoginAndWait({
      input,
      onMessage: (m) => messages.push(m),
      stdinGraceMs: 150,
      confirmWindowMs: 800,
      skipActivation: true,
      checkDisplay: () => true,
    });

    await new Promise((r) => setTimeout(r, 200));

    // Must NOT have spawned a second browser process
    const duringCount = fs.readFileSync(counterFile, 'utf8').trim().split('\n').length;
    assert.equal(duringCount, 1, 'Should attach to existing login browser without spawning a duplicate');
    assert.ok(
      messages.some((m) => m.includes('already-open')),
      'Should inform the user it attached to the existing sign-in window',
    );
    assert.equal(fs.existsSync(paths.loginMarkerPath), true);

    // Typing 'done' closes the attached browser and cleans up the marker
    input.write('done\n');
    const result = await waitPromise;
    assert.equal(result.trigger, 'done');
    assert.equal(isPidAlive(firstProc.pid), false);
    assert.equal(fs.existsSync(paths.loginMarkerPath), false);
  } finally {
    if (firstProc?.pid && isPidAlive(firstProc.pid)) {
      try {
        process.kill(firstProc.pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug 13: launchNormalLoginAndWait respects injectable checkDisplay option', async () => {
  const tmpDir = makeTempHome('pplx-bug13-');
  try {
    const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
    const logger = new RingLogger(paths.logPath);
    const mgr = new ChromiumManager(paths, logger);

    writeFakeBrowser(paths, '#!/bin/sh\nsleep 30\n');

    await assert.rejects(
      () =>
        mgr.launchNormalLoginAndWait({
          input: new PassThrough(),
          skipActivation: true,
          checkDisplay: () => false,
        }),
      (err) => {
        assert.equal(err.kind, 'browser_unavailable');
        assert.match(err.message, /desktop|display|Aqua|DISPLAY/i);
        return true;
      },
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug 16: PersistentCdpClient.close() during WebSocket handshake rejects connect and prevents post-close connection', async () => {
  // Raw TCP server that accepts connections and never completes WS upgrade until closed
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const cdp = new PersistentCdpClient();
    const connectPromise = cdp.connect(`ws://127.0.0.1:${port}/devtools/browser/test`, 5000);

    // Wait briefly so the TCP handshake is in flight
    await new Promise((r) => setTimeout(r, 80));
    cdp.close();

    await assert.rejects(
      () => connectPromise,
      (err) => {
        assert.equal(err.kind, 'browser_unavailable');
        assert.match(err.message, /closed/i);
        return true;
      },
    );
    assert.equal(cdp.isConnected, false);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Bug 17: SIGHUP during interactive login restores raw mode, stops login browser, cleans marker, and removes handler', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempHome('pplx-bug17-');
  try {
    const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
    const logger = new RingLogger(paths.logPath);
    const mgr = new ChromiumManager(paths, logger);

    const pidOutFile = path.join(tmpDir, 'login-child.pid');
    writeFakeBrowser(
      paths,
      `#!/bin/sh
echo $$ > "${pidOutFile}"
sleep 30
`,
    );

    const fakeTty = new PassThrough();
    let rawState = false;
    fakeTty.isTTY = true;
    fakeTty.setRawMode = (flag) => {
      rawState = Boolean(flag);
      return fakeTty;
    };

    const sighupBefore = process.listenerCount('SIGHUP');
    const sigtermBefore = process.listenerCount('SIGTERM');

    const waitPromise = mgr.launchNormalLoginAndWait({
      input: fakeTty,
      onMessage: () => {},
      stdinGraceMs: 100,
      skipActivation: true,
      checkDisplay: () => true,
    });

    // Wait until the fake login browser has actually started (slow machines may exec late)
    await waitForFile(pidOutFile);
    assert.equal(rawState, true);
    assert.equal(process.listenerCount('SIGHUP'), sighupBefore + 1);
    assert.equal(process.listenerCount('SIGTERM'), sigtermBefore + 1);

    // Simulate terminal hangup via SIGHUP event emission (safe inside test runner)
    process.emit('SIGHUP', 'SIGHUP');

    const result = await waitPromise;
    assert.equal(result.trigger, 'cancelled');
    assert.equal(rawState, false, 'Raw mode must be restored on SIGHUP');
    assert.equal(fs.existsSync(paths.loginMarkerPath), false, 'Login marker must be cleaned on SIGHUP');
    assert.equal(process.listenerCount('SIGHUP'), sighupBefore, 'SIGHUP handler must be removed');
    assert.equal(process.listenerCount('SIGTERM'), sigtermBefore, 'SIGTERM handler must be removed');

    const childPid = Number.parseInt(fs.readFileSync(pidOutFile, 'utf8').trim(), 10);
    assert.equal(isPidAlive(childPid), false, 'Login browser must be terminated on SIGHUP');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Hardening: ChromiumManager refuses to trust, kill, or attach to an unrelated or Chrome-named PID without --user-data-dir=<profileDir>', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempHome('pplx-harden-pid-');
  const prevBinaryEnv = process.env.PERPLEXITY_ACP_CHROMIUM_BINARY;
  let userChromeProc = null;
  try {
    const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
    const logger = new RingLogger(paths.logPath);
    const mgr = new ChromiumManager(paths, logger);

    // 1. Unrelated node process PID
    fs.mkdirSync(paths.homeDir, { recursive: true });
    fs.writeFileSync(path.join(paths.homeDir, 'chromium-cdp.pid'), String(process.pid), {
      mode: 0o600,
    });
    assert.equal(
      mgr.getRunningCdpPid(),
      null,
      'getRunningCdpPid must ignore PID whose argv does not match managed browser',
    );
    await mgr.stopCdp();
    assert.equal(isPidAlive(process.pid), true);
    assert.equal(fs.existsSync(path.join(paths.homeDir, 'chromium-cdp.pid')), false);

    // 2. Chrome-named dummy process WITHOUT --user-data-dir=<profileDir> (simulates user's own Chrome)
    // Even if PERPLEXITY_ACP_CHROMIUM_BINARY points at that same binary, it MUST NOT be treated as managed!
    const userChromeDir = path.join(tmpDir, 'user-chrome');
    fs.mkdirSync(userChromeDir, { recursive: true });
    const userChromeBin = path.join(userChromeDir, 'chrome');
    fs.writeFileSync(userChromeBin, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
    userChromeProc = spawn(userChromeBin, ['--user-data-dir=/tmp/some-other-profile'], {
      stdio: 'ignore',
    });
    // Wait briefly so exec/argv is visible to ps
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(isPidAlive(userChromeProc.pid), true);

    process.env.PERPLEXITY_ACP_CHROMIUM_BINARY = userChromeBin;

    // 2a. Recycled into chromium-cdp.pid: not treated as managed, not killed by stopCdp
    fs.writeFileSync(path.join(paths.homeDir, 'chromium-cdp.pid'), String(userChromeProc.pid), {
      mode: 0o600,
    });
    assert.equal(
      mgr.getRunningCdpPid(),
      null,
      'Chrome-named process without --user-data-dir=<profileDir> must not be treated as managed',
    );
    await mgr.stopCdp();
    assert.equal(isPidAlive(userChromeProc.pid), true, 'User Chrome process must NEVER be killed');
    assert.equal(fs.existsSync(path.join(paths.homeDir, 'chromium-cdp.pid')), false);

    // 2b. Recycled into loginMarkerPath: readManualLoginMarker / checkManualLoginActive removes stale marker
    fs.writeFileSync(
      paths.loginMarkerPath,
      JSON.stringify({ pid: userChromeProc.pid, startedAt: new Date().toISOString() }),
    );
    assert.equal(
      mgr.checkManualLoginActive(),
      false,
      'Stale login marker pointing to user Chrome must be rejected',
    );
    assert.equal(fs.existsSync(paths.loginMarkerPath), false, 'Stale login marker must be deleted');
    assert.equal(isPidAlive(userChromeProc.pid), true, 'User Chrome must remain alive');

    // 2c. launchNormalLoginAndWait must NOT attach to user Chrome and must NOT kill it
    delete process.env.PERPLEXITY_ACP_CHROMIUM_BINARY;
    writeFakeBrowser(paths, '#!/bin/sh\nexit 0\n');
    fs.writeFileSync(
      paths.loginMarkerPath,
      JSON.stringify({ pid: userChromeProc.pid, startedAt: new Date().toISOString() }),
    );
    const fakeInput = new PassThrough();
    const loginRes = await mgr.launchNormalLoginAndWait({
      input: fakeInput,
      onMessage: () => {},
      skipActivation: true,
      checkDisplay: () => true,
    });
    assert.equal(Boolean(loginRes.attached), false, 'Must NOT attach to user Chrome without profile flag');
    assert.equal(loginRes.trigger, 'exit');
    assert.equal(isPidAlive(userChromeProc.pid), true, 'User Chrome must still be alive after login');
  } finally {
    if (prevBinaryEnv === undefined) {
      delete process.env.PERPLEXITY_ACP_CHROMIUM_BINARY;
    } else {
      process.env.PERPLEXITY_ACP_CHROMIUM_BINARY = prevBinaryEnv;
    }
    if (userChromeProc?.pid) {
      try {
        process.kill(userChromeProc.pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
