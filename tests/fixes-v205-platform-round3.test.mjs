import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  isLikelyManagedBrowserPid,
  procCmdlineMatchesProfileDir,
} from '../dist/browser/chromium.js';
import {
  ensureSecureSocketDir,
  getRuntimePaths,
  resolveLegacySocketPath,
  resolveSocketPath,
} from '../dist/config/paths.js';
import { DaemonClient } from '../dist/daemon/client.js';
import { readFileSync as __readPkg } from 'node:fs';
const PKG_VERSION = JSON.parse(__readPkg(new URL('../package.json', import.meta.url), 'utf8')).version;
const PKG_VERSION_RE = PKG_VERSION.replace(/\./g, '\\.');

const CLI_JS = path.resolve('dist/cli.js');
const INSTALL_SH = path.resolve('scripts/install.sh');

function makeTempDir(prefix = 'pplx-r3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliAsync(args, env = {}, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const baseEnv = { ...process.env };
    delete baseEnv.XDG_RUNTIME_DIR;
    delete baseEnv.PERPLEXITY_ACP_SOCKET;
    const child = spawn(process.execPath, [CLI_JS, ...args], {
      env: { ...baseEnv, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut: false });
    });
  });
}

function startMockRpcServer(socketPath, handler, options = {}) {
  return new Promise((resolve, reject) => {
    if (options.ensureSecureDir) {
      ensureSecureSocketDir(socketPath);
    } else {
      fs.mkdirSync(path.dirname(socketPath), { recursive: true });
    }
    try {
      fs.rmSync(socketPath, { force: true });
    } catch {
      // ignore
    }
    const sockets = new Set();
    const server = net.createServer((sock) => {
      sockets.add(sock);
      sock.once('close', () => sockets.delete(sock));
      sock.setEncoding('utf8');
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let req;
          try {
            req = JSON.parse(line);
          } catch {
            continue;
          }
          Promise.resolve(handler(req, sock, () => closeServer())).then(
            (res) => {
              if (res === undefined || sock.destroyed) return;
              if (res && typeof res === 'object' && '__error' in res) {
                sock.write(`${JSON.stringify({ id: req.id, type: 'error', error: res.__error })}\n`);
              } else {
                sock.write(`${JSON.stringify({ id: req.id, type: 'result', result: res })}\n`);
              }
            },
            (err) => {
              if (sock.destroyed) return;
              sock.write(
                `${JSON.stringify({
                  id: req.id,
                  type: 'error',
                  error: { kind: 'adapter_error', message: err instanceof Error ? err.message : String(err) },
                })}\n`,
              );
            },
          );
        }
      });
    });

    let closed = false;
    const closeServer = () =>
      new Promise((res) => {
        if (closed) {
          res();
          return;
        }
        closed = true;
        for (const s of sockets) {
          try {
            s.destroy();
          } catch {
            // ignore
          }
        }
        server.close(() => {
          try {
            fs.rmSync(socketPath, { force: true });
          } catch {
            // ignore
          }
          res();
        });
      });

    server.once('error', reject);
    server.listen(socketPath, () => {
      try {
        fs.chmodSync(socketPath, options.mode ?? 0o600);
      } catch {
        // ignore
      }
      resolve({
        server,
        close: closeServer,
        isClosed: () => closed,
      });
    });
  });
}

function createFakeInstallEnv(tmpDir) {
  const fakeBin = path.join(tmpDir, 'fake-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(fakeBin, 'node'));
  const fakeNpm = path.join(fakeBin, 'npm');
  fs.writeFileSync(fakeNpm, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(fakeNpm, 0o755);
  const env = {
    ...process.env,
    PATH: `${fakeBin}:/usr/bin:/bin`,
    PERPLEXITY_ACP_HOME: tmpDir,
    NO_COLOR: '1',
  };
  delete env.XDG_RUNTIME_DIR;
  delete env.PERPLEXITY_ACP_SOCKET;
  return env;
}

function runInstallSh(args, env, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', [INSTALL_SH, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += String(c);
    });
    child.stderr.on('data', (c) => {
      stderr += String(c);
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut: false });
    });
  });
}

function runInstallShInPty(args, env, inputToSend, timeoutMs = 15000) {
  const pyScript = `
import os, pty, select, subprocess, sys, time

cmd = sys.argv[1:]
to_send = os.environ.get("TEST_PTY_INPUT", "")
master, slave = pty.openpty()
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)

out = bytearray()
sent = False
deadline = time.time() + 12.0
while True:
    if time.time() > deadline:
        proc.kill()
        break
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            chunk = os.read(master, 4096)
            if not chunk:
                break
            out.extend(chunk)
            if not sent and b"Restart it now? [Y/n]" in out:
                os.write(master, to_send.encode("utf-8"))
                sent = True
        except OSError:
            break
    if proc.poll() is not None:
        # drain any remaining bytes
        while True:
            r2, _, _ = select.select([master], [], [], 0.05)
            if not r2:
                break
            try:
                chunk = os.read(master, 4096)
                if not chunk:
                    break
                out.extend(chunk)
            except OSError:
                break
        break

os.close(master)
rc = proc.wait()
sys.stdout.buffer.write(out)
sys.exit(rc)
`;
  return new Promise((resolve) => {
    const child = spawn('python3', ['-c', pyScript, '/bin/sh', INSTALL_SH, ...args], {
      env: { ...env, TEST_PTY_INPUT: inputToSend },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += String(c);
    });
    child.stderr.on('data', (c) => {
      stderr += String(c);
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut: false });
    });
  });
}

// ---------------------------------------------------------------------------
// Item 1 (HIGH): Linux strict PID check handles both NUL-split and space-joined /proc/<pid>/cmdline
// ---------------------------------------------------------------------------
test('R3-1: Linux /proc/<pid>/cmdline matches NUL-split argv and rewritten space-joined title, preserves spaces & boundaries, and falls back to ps', () => {
  const spacedProfile = '/home/alice/Application Support/Perplexity Chromium ACP/browser-profile';

  // 1a. Standard NUL-separated /proc/<pid>/cmdline (exact match, separate flag, spaces in path)
  assert.equal(
    procCmdlineMatchesProfileDir(
      `/opt/chromium/chrome\0--user-data-dir=${spacedProfile}\0--headless=new\0`,
      spacedProfile,
    ),
    true,
    'NUL-separated --user-data-dir=<dir> with spaces must match',
  );
  assert.equal(
    procCmdlineMatchesProfileDir(
      `/opt/chromium/chrome\0--user-data-dir\0${spacedProfile}/\0--no-first-run\0`,
      spacedProfile,
    ),
    true,
    'NUL-separated --user-data-dir <dir> with trailing slash must match',
  );

  // 1b. Rewritten single space-joined /proc/<pid>/cmdline (real Linux Chromium behavior)
  assert.equal(
    procCmdlineMatchesProfileDir(
      `/opt/chromium/chrome --type=browser --user-data-dir=${spacedProfile} --remote-debugging-port=9222 --headless=new\0\0\0`,
      spacedProfile,
    ),
    true,
    'Rewritten single space-joined string with spaces in path and NUL padding must match',
  );
  assert.equal(
    procCmdlineMatchesProfileDir(
      `/opt/chromium/chrome --user-data-dir=${spacedProfile}`,
      spacedProfile,
    ),
    true,
    'Rewritten space-joined string ending at profileDir with no NUL must match',
  );
  assert.equal(
    procCmdlineMatchesProfileDir(
      `/opt/chromium/chrome --user-data-dir ${spacedProfile}/// --no-first-run\0`,
      spacedProfile,
    ),
    true,
    'Rewritten space-joined --user-data-dir <dir> with trailing slashes must match',
  );

  // 1c. Boundary-safe rejection of prefix collisions in BOTH shapes
  assert.equal(
    procCmdlineMatchesProfileDir(
      `/opt/chromium/chrome --user-data-dir=${spacedProfile}-other --headless=new\0\0`,
      spacedProfile,
    ),
    false,
    'Space-joined hyphenated prefix collision must be rejected',
  );
  assert.equal(
    procCmdlineMatchesProfileDir(
      `/opt/chromium/chrome --user-data-dir=${spacedProfile}/sub --headless=new\0`,
      spacedProfile,
    ),
    false,
    'Space-joined child subdir must be rejected',
  );
  assert.equal(
    procCmdlineMatchesProfileDir(
      `/opt/chromium/chrome\0--user-data-dir=${spacedProfile} 2\0--headless=new\0`,
      spacedProfile,
    ),
    false,
    'NUL-separated space-extended prefix collision must be rejected',
  );
  assert.equal(
    procCmdlineMatchesProfileDir(
      `/opt/chromium/chrome\0--user-data-dir=${spacedProfile}-v2\0--headless=new\0`,
      spacedProfile,
    ),
    false,
    'NUL-separated hyphenated prefix collision must be rejected',
  );

  // 1d. isLikelyManagedBrowserPid on Linux with injectable /proc & ps readers
  let psCalled = false;
  assert.equal(
    isLikelyManagedBrowserPid(4242, spacedProfile, null, {
      platform: 'linux',
      isAlive: () => true,
      readProcCmdline: () =>
        `/opt/chromium/chrome --user-data-dir=${spacedProfile} --headless=new\0\0`,
      readPsArgs: () => {
        psCalled = true;
        return null;
      },
    }),
    true,
    'isLikelyManagedBrowserPid must recognize rewritten Linux Chromium cmdline',
  );
  assert.equal(psCalled, false, 'Should not invoke ps when /proc/<pid>/cmdline succeeded');

  // 1e. Non-matching /proc/<pid>/cmdline returns false without invoking ps
  assert.equal(
    isLikelyManagedBrowserPid(4242, spacedProfile, null, {
      platform: 'linux',
      isAlive: () => true,
      readProcCmdline: () => `/opt/chromium/chrome --user-data-dir=${spacedProfile}-other --headless=new\0`,
      readPsArgs: () => {
        psCalled = true;
        return `/opt/chromium/chrome --user-data-dir=${spacedProfile}`;
      },
    }),
    false,
  );
  assert.equal(psCalled, false);

  // 1f. Unreadable or empty /proc/<pid>/cmdline falls back to ps -ww -o args=
  assert.equal(
    isLikelyManagedBrowserPid(4242, spacedProfile, null, {
      platform: 'linux',
      isAlive: () => true,
      readProcCmdline: () => null,
      readPsArgs: () => {
        psCalled = true;
        return `/opt/chromium/chrome --user-data-dir=${spacedProfile} --headless=new`;
      },
    }),
    true,
    'Should fall back to ps when /proc/<pid>/cmdline is unreadable',
  );
  assert.equal(psCalled, true);

  psCalled = false;
  assert.equal(
    isLikelyManagedBrowserPid(4242, spacedProfile, null, {
      platform: 'linux',
      isAlive: () => true,
      readProcCmdline: () => '\0\0\0',
      readPsArgs: () => {
        psCalled = true;
        return `/opt/chromium/chrome --user-data-dir=${spacedProfile}-other`;
      },
    }),
    false,
    'Empty /proc falls back to ps and still rejects prefix collision',
  );
  assert.equal(psCalled, true);
});

// ---------------------------------------------------------------------------
// Item 2(a): ACP/CLI client auto-path warns without killing legacy daemon and drops "restart T3"
// ---------------------------------------------------------------------------
test('R3-2a: DaemonClient auto-path keeps legacy v2.0.4 daemon running and warns to run `perplexity-acp stop` to finish upgrading (no restart T3)', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r3-2a-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  let shutdownCalled = false;
  let mockLegacy = null;
  let client = null;
  try {
    mockLegacy = await startMockRpcServer(paths.legacySocketPath, (req) => {
      if (req.method === 'ping') {
        // Exact v2.0.4 ping shape: no activity fields
        return {
          ok: true,
          pid: process.pid,
          version: '2.0.4',
          cdpConnected: true,
          openTabs: 1,
        };
      }
      if (req.method === 'shutdown') {
        shutdownCalled = true;
        return { ok: true, pid: process.pid };
      }
      return { ok: true };
    });

    const warnings = [];
    client = new DaemonClient({
      paths,
      expectedVersion: '2.0.5',
      onVersionWarning: (msg) => warnings.push(msg),
    });
    const ping = await client.call('ping');
    assert.equal(ping.version, '2.0.4');
    assert.equal(shutdownCalled, false, 'Auto-path must NOT kill legacy v2.0.4 daemon automatically');
    assert.equal(client.versionMismatch?.reason, 'unknown_activity');
    assert.equal(warnings.length, 1);
    assert.ok(
      warnings[0].includes('run `perplexity-acp stop` to finish upgrading'),
      `Expected exact upgrade hint, got: ${warnings[0]}`,
    );
    assert.doesNotMatch(warnings[0], /restart T3/i, `Must drop "restart T3", got: ${warnings[0]}`);
  } finally {
    client?.close();
    await mockLegacy?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 2(b): stop --if-idle exit code 3 for legacy daemon + install.sh TTY/--yes/non-TTY handling
// ---------------------------------------------------------------------------
test('R3-2b: stop --if-idle exits 3 on legacy older daemon (0 on same/newer), and install.sh handles non-TTY, --yes, and interactive TTY', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r3-2b-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  let mockDaemon = null;

  const startLegacyMock = async (version) => {
    let shutdownCalled = false;
    const srv = await startMockRpcServer(paths.legacySocketPath, (req, _sock, closeSelf) => {
      if (req.method === 'ping') {
        return {
          ok: true,
          pid: 999999,
          version,
          cdpConnected: true,
          openTabs: 1,
        };
      }
      if (req.method === 'shutdown') {
        shutdownCalled = true;
        setTimeout(() => void closeSelf(), 20);
        return { ok: true, pid: 999999 };
      }
      return { ok: true };
    });
    return { srv, wasShutdownCalled: () => shutdownCalled };
  };

  try {
    // Syntax checks on install.sh (both sh -n and bash -n)
    execFileSync('sh', ['-n', INSTALL_SH], { stdio: 'pipe' });
    execFileSync('bash', ['-n', INSTALL_SH], { stdio: 'pipe' });
    const installText = fs.readFileSync(INSTALL_SH, 'utf8');
    assert.doesNotMatch(installText, /restart T3/i, 'install.sh must not mention "restart T3"');

    // 1. Legacy older daemon (v2.0.3 < CLI v2.0.4) -> stop --if-idle returns exit code 3
    let legacy = await startLegacyMock('2.0.3');
    mockDaemon = legacy.srv;

    const resLegacy = await runCliAsync(['stop', '--if-idle'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.equal(resLegacy.code, 3, `Expected exit 3 for legacy daemon, got ${resLegacy.code}: ${resLegacy.stdout}`);
    assert.match(resLegacy.stdout, /Legacy daemon v2\.0\.3/);
    assert.ok(resLegacy.stdout.includes('run `perplexity-acp stop` to finish upgrading'));
    assert.equal(legacy.wasShutdownCalled(), false, 'stop --if-idle must not auto-kill legacy daemon');

    // 2. Non-TTY install.sh WITHOUT --yes -> prints exact stop instruction, keeps legacy daemon alive, exits 0
    const fakeEnv = createFakeInstallEnv(tmpDir);
    const resNonTty = await runInstallSh(['--no-setup', '--skip-link'], fakeEnv);
    assert.equal(resNonTty.code, 0, `install.sh failed: ${resNonTty.stderr}\n${resNonTty.stdout}`);
    assert.ok(
      resNonTty.stdout.includes('run `perplexity-acp stop` to finish upgrading'),
      `Non-TTY install.sh must print stop instruction, got:\n${resNonTty.stdout}`,
    );
    assert.equal(legacy.wasShutdownCalled(), false, 'Non-TTY install.sh without --yes must not stop legacy daemon');

    // 3. Non-TTY install.sh WITH --yes -> stops legacy daemon and exits 0
    const resYes = await runInstallSh(['--no-setup', '--skip-link', '--yes'], fakeEnv);
    assert.equal(resYes.code, 0, `install.sh --yes failed: ${resYes.stderr}\n${resYes.stdout}`);
    assert.match(resYes.stdout, /Stopped legacy v2\.0\.3 daemon/);
    assert.equal(legacy.wasShutdownCalled(), true, 'install.sh --yes must stop legacy daemon');
    await mockDaemon.close();
    mockDaemon = null;

    // 4. Interactive TTY install.sh: prompt + answer "n" keeps daemon, answer "y" stops daemon
    let hasPython3 = false;
    try {
      execFileSync('python3', ['--version'], { stdio: 'pipe' });
      hasPython3 = true;
    } catch {
      hasPython3 = false;
    }

    if (hasPython3) {
      legacy = await startLegacyMock('2.0.3');
      mockDaemon = legacy.srv;

      const resPtyNo = await runInstallShInPty(['--no-setup', '--skip-link'], fakeEnv, 'n\n');
      assert.equal(resPtyNo.code, 0, `PTY install.sh (n) failed: ${resPtyNo.stderr}\n${resPtyNo.stdout}`);
      assert.ok(
        resPtyNo.stdout.includes(
          'A running v2.0.3 daemon must be restarted to finish the upgrade; any in-progress Perplexity answer will be interrupted. Restart it now? [Y/n]',
        ),
        `Expected exact interactive prompt, got:\n${resPtyNo.stdout}`,
      );
      assert.ok(resPtyNo.stdout.includes('run `perplexity-acp stop` to finish upgrading'));
      assert.equal(legacy.wasShutdownCalled(), false, 'Answering n must keep legacy daemon running');

      const resPtyYes = await runInstallShInPty(['--no-setup', '--skip-link'], fakeEnv, 'y\n');
      assert.equal(resPtyYes.code, 0, `PTY install.sh (y) failed: ${resPtyYes.stderr}\n${resPtyYes.stdout}`);
      assert.match(resPtyYes.stdout, /Stopped legacy v2\.0\.3 daemon/);
      assert.equal(legacy.wasShutdownCalled(), true, 'Answering y must stop legacy daemon');
      await mockDaemon.close();
      mockDaemon = null;
    }

    // 5. Same-version or newer daemon without activity fields -> NOT treated as legacy upgrade (exit 0, skipped)
    for (const ver of [PKG_VERSION, '9.9.9']) {
      const other = await startLegacyMock(ver);
      mockDaemon = other.srv;
      const resOther = await runCliAsync(['stop', '--if-idle'], {
        PERPLEXITY_ACP_HOME: tmpDir,
        NO_COLOR: '1',
      });
      assert.equal(resOther.code, 0, `v${ver} without activity fields should exit 0, got ${resOther.code}`);
      assert.match(resOther.stdout, /skipped stop/);
      assert.equal(other.wasShutdownCalled(), false);
      await mockDaemon.close();
      mockDaemon = null;
    }
  } finally {
    await mockDaemon?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 2(c): status and doctor show Version skew row with "run `perplexity-acp stop` to finish upgrading"
// ---------------------------------------------------------------------------
test('R3-2c: status and doctor show clear Version skew row with exact `run \\`perplexity-acp stop\\` to finish upgrading` against legacy daemon', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r3-2c-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  let mockLegacy = null;
  try {
    mockLegacy = await startMockRpcServer(paths.legacySocketPath, (req) => {
      if (req.method === 'ping') {
        return {
          ok: true,
          pid: 42424,
          version: '2.0.3',
          cdpConnected: true,
          openTabs: 1,
        };
      }
      if (req.method === 'doctor') {
        return {
          version: '2.0.3',
          platform: `${process.platform}-${process.arch}`,
          nodeVersion: process.version,
          homeDir: paths.homeDir,
          chromium: {
            installed: true,
            executableExists: true,
            playwrightVersion: '1.65.1',
            manifestStale: false,
            manualLoginActive: false,
            runningCdpPid: null,
            headless: true,
          },
          daemon: {
            connected: true,
            pid: 42424,
            cdpConnected: true,
            openTabs: 1,
          },
          auth: {
            signedIn: true,
            accountPresent: true,
            errorKind: null,
            liveChecked: true,
          },
          catalog: { count: 4, source: 'live', ageSeconds: 10 },
          contract: null,
          recentEvents: [],
        };
      }
      return { ok: true };
    });

    const statusRes = await runCliAsync(['status'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.equal(statusRes.code, 0);
    assert.match(statusRes.stdout, new RegExp(`!\\s+Version skew\\s+CLI v${PKG_VERSION_RE}, daemon v2\\.0\\.3`));
    assert.ok(
      statusRes.stdout.includes('run `perplexity-acp stop` to finish upgrading'),
      `status output missing exact upgrade hint:\n${statusRes.stdout}`,
    );

    const doctorRes = await runCliAsync(['doctor', '--offline'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.equal(doctorRes.code, 0);
    assert.match(doctorRes.stdout, new RegExp(`!\\s+Version skew\\s+CLI v${PKG_VERSION_RE}, daemon v2\\.0\\.3`));
    assert.ok(
      doctorRes.stdout.includes('run `perplexity-acp stop` to finish upgrading'),
      `doctor output missing exact upgrade hint:\n${doctorRes.stdout}`,
    );
  } finally {
    await mockLegacy?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 3 (LOW): stop --if-idle distinguishes ENOENT/ECONNREFUSED vs ping timeout vs security error
// ---------------------------------------------------------------------------
test('R3-3: stop --if-idle distinguishes ENOENT/ECONNREFUSED (0) from ping timeout (4) and untrusted socket (5), and install.sh handles both', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r3-3-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  const fakeEnv = createFakeInstallEnv(tmpDir);
  let hungServer = null;
  let insecureServer = null;
  try {
    // 3a. ENOENT (no socket) -> exit 0, "No running daemon found."
    const resEnoent = await runCliAsync(['stop', '--if-idle'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.equal(resEnoent.code, 0);
    assert.match(resEnoent.stdout, /No running daemon found/);

    // 3b. ECONNREFUSED (stale socket file left behind by a SIGKILL'd process) -> exit 0, "No running daemon found."
    ensureSecureSocketDir(paths.socketPath);
    const holder = spawn(
      process.execPath,
      [
        '-e',
        `const net=require('node:net'),fs=require('node:fs');const s=net.createServer();s.listen(${JSON.stringify(paths.socketPath)},()=>{fs.chmodSync(${JSON.stringify(paths.socketPath)},0o600);process.stdout.write('READY\\n');});`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('holder timeout')), 5000);
      holder.stdout.once('data', () => {
        clearTimeout(t);
        resolve();
      });
    });
    holder.kill('SIGKILL');
    await new Promise((resolve) => holder.once('close', resolve));
    assert.equal(fs.existsSync(paths.socketPath), true, 'Stale socket file should exist');

    const resRefused = await runCliAsync(['stop', '--if-idle'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.equal(resRefused.code, 0);
    assert.match(resRefused.stdout, /No running daemon found/);
    fs.rmSync(paths.socketPath, { force: true });

    // 3c. Running daemon whose ping times out -> exit 4, warns not responding; install.sh handles cleanly
    hungServer = await startMockRpcServer(
      paths.socketPath,
      () => undefined, // never respond to ping
      { ensureSecureDir: true, mode: 0o600 },
    );

    const resTimeout = await runCliAsync(['stop', '--if-idle'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.equal(resTimeout.code, 4, `Expected exit 4 on ping timeout, got ${resTimeout.code}: ${resTimeout.stdout}`);
    assert.match(resTimeout.stdout, /Daemon present but not responding.*skipped stop/i);
    assert.doesNotMatch(resTimeout.stdout, /No running daemon found/);

    const installTimeout = await runInstallSh(['--no-setup', '--skip-link'], fakeEnv);
    assert.equal(installTimeout.code, 0, `install.sh should not abort under set -eu on exit 4: ${installTimeout.stderr}`);
    assert.match(installTimeout.stdout, /Daemon present but not responding; skipped stop/);

    await hungServer.close();
    hungServer = null;

    // 3d. Socket rejected by security check (mode 0666) -> exit 5, warns untrusted; install.sh handles cleanly
    insecureServer = await startMockRpcServer(
      paths.socketPath,
      (req) => (req.method === 'ping' ? { ok: true, version: '2.0.4' } : { ok: true }),
      { ensureSecureDir: true, mode: 0o666 },
    );

    const resUntrusted = await runCliAsync(['stop', '--if-idle'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.equal(resUntrusted.code, 5, `Expected exit 5 on untrusted socket, got ${resUntrusted.code}: ${resUntrusted.stdout}`);
    assert.match(resUntrusted.stdout, /Daemon present but untrusted.*skipped stop/i);
    assert.doesNotMatch(resUntrusted.stdout, /No running daemon found/);

    const installUntrusted = await runInstallSh(['--no-setup', '--skip-link'], fakeEnv);
    assert.equal(installUntrusted.code, 0, `install.sh should not abort under set -eu on exit 5: ${installUntrusted.stderr}`);
    assert.match(installUntrusted.stdout, /Daemon present but untrusted.*skipped stop/);
  } finally {
    await hungServer?.close();
    await insecureServer?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 4 (LOW): resolveLegacySocketPath uses exact v2.0.4 rule (no validation); managed keeps validation
// ---------------------------------------------------------------------------
test('R3-4: resolveLegacySocketPath uses exact v2.0.4 Linux XDG_RUNTIME_DIR <= 50 rule with no validation while resolveSocketPath validates', () => {
  const homeDir = '/tmp/pplx-r3-item4-home';

  // 4a. Nonexistent short XDG_RUNTIME_DIR on Linux -> legacy uses it verbatim, managed falls back to /tmp
  const nonexistentShort = '/run/user/999999';
  assert.ok(nonexistentShort.length <= 50);
  const legacyNonexistent = resolveLegacySocketPath(homeDir, { XDG_RUNTIME_DIR: nonexistentShort }, 'linux');
  const managedNonexistent = resolveSocketPath(homeDir, { XDG_RUNTIME_DIR: nonexistentShort }, 'linux');
  assert.ok(
    legacyNonexistent.startsWith(`${nonexistentShort}/pplx-acp-`),
    `Legacy path must use short XDG_RUNTIME_DIR without stat validation, got ${legacyNonexistent}`,
  );
  assert.ok(
    managedNonexistent.startsWith('/tmp/pplx-acp-'),
    `Managed path must validate existence and fall back to /tmp, got ${managedNonexistent}`,
  );

  // 4b. Relative short XDG_RUNTIME_DIR on Linux -> legacy uses it verbatim, managed falls back to /tmp
  const relShort = 'rel/runtime';
  const legacyRel = resolveLegacySocketPath(homeDir, { XDG_RUNTIME_DIR: relShort }, 'linux');
  const managedRel = resolveSocketPath(homeDir, { XDG_RUNTIME_DIR: relShort }, 'linux');
  assert.ok(legacyRel.startsWith(`${relShort}/pplx-acp-`), `Got ${legacyRel}`);
  assert.ok(managedRel.startsWith('/tmp/pplx-acp-'), `Got ${managedRel}`);

  // 4c. Exact length boundary: 50 chars accepted, 51 chars falls back to /tmp
  const len50 = '/' + 'a'.repeat(49);
  const len51 = '/' + 'a'.repeat(50);
  assert.equal(len50.length, 50);
  assert.equal(len51.length, 51);
  assert.ok(
    resolveLegacySocketPath(homeDir, { XDG_RUNTIME_DIR: len50 }, 'linux').startsWith(`${len50}/pplx-acp-`),
    '50-char XDG_RUNTIME_DIR must be accepted by legacy rule',
  );
  assert.ok(
    resolveLegacySocketPath(homeDir, { XDG_RUNTIME_DIR: len51 }, 'linux').startsWith('/tmp/pplx-acp-'),
    '51-char XDG_RUNTIME_DIR must fall back to /tmp by legacy rule',
  );

  // 4d. Non-Linux ignores XDG_RUNTIME_DIR and uses /tmp
  assert.ok(
    resolveLegacySocketPath(homeDir, { XDG_RUNTIME_DIR: nonexistentShort }, 'darwin').startsWith('/tmp/pplx-acp-'),
  );

  // 4e. PERPLEXITY_ACP_SOCKET override -> legacy returns undefined
  assert.equal(
    resolveLegacySocketPath(homeDir, { PERPLEXITY_ACP_SOCKET: '/tmp/custom.sock', XDG_RUNTIME_DIR: nonexistentShort }, 'linux'),
    undefined,
  );
});
