import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PersistentCdpClient } from '../dist/browser/cdp.js';
import {
  argvMatchesProfileDir,
  ChromiumManager,
  cmdlineMatchesProfileDir,
  isPidAlive,
  writeBrowserManifest,
} from '../dist/browser/chromium.js';
import { computeDoctorNextStep, formatHumanDoctor } from '../dist/cli/ui.js';
import {
  ensureSecureSocketDir,
  getRuntimePaths,
  resolveLegacySocketPath,
  resolveSocketPath,
  verifySecureSocketDir,
  verifySocketFileOwnership,
} from '../dist/config/paths.js';
import {
  compareSemver,
  DaemonClient,
  getPingBusyCount,
  getPingConnectedClients,
} from '../dist/daemon/client.js';
import { PerplexityDaemon } from '../dist/daemon/server.js';
import { RingLogger } from '../dist/store/logger.js';
import { StateStore } from '../dist/store/database.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'dist', 'cli.js');
const INSTALL_SH = path.join(REPO_ROOT, 'scripts', 'install.sh');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliAsync(args, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const baseEnv = { ...process.env };
    delete baseEnv.XDG_RUNTIME_DIR;
    delete baseEnv.PERPLEXITY_ACP_SOCKET;
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...baseEnv, ...envOverrides },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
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

/**
 * Start a mock NDJSON RPC daemon on an arbitrary Unix socket path.
 */
async function startMockDaemon(socketPath, handler, options = {}) {
  const mode = options.mode ?? 0o600;
  if (options.ensureDir !== false) {
    ensureSecureSocketDir(socketPath, { isOverride: Boolean(options.isOverride) });
  } else {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  }
  try {
    fs.unlinkSync(socketPath);
  } catch {
    // ignore
  }
  const calls = [];
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('close', () => sockets.delete(sock));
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
        calls.push(req);
        Promise.resolve()
          .then(() => handler(req, { sockets, sock }))
          .then((result) => {
            if (!sock.destroyed) {
              sock.write(`${JSON.stringify({ id: req.id, type: 'result', result })}\n`);
            }
          })
          .catch((err) => {
            if (!sock.destroyed) {
              sock.write(
                `${JSON.stringify({
                  id: req.id,
                  type: 'error',
                  error: {
                    kind: err?.kind || 'internal_error',
                    message: err?.message || String(err),
                  },
                })}\n`,
              );
            }
          });
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(socketPath, mode);
        } catch {
          // ignore
        }
      }
      resolve();
    });
  });

  return {
    server,
    calls,
    sockets,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(() => r()));
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // ignore
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Item 1: Legacy/older daemons never killed mid-answer; busy counts all queue work
// ---------------------------------------------------------------------------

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

test('R2-1: pre-2.0.5 daemon missing activePrompts or failing ping is treated as unknown/busy and never shut down', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item1-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  let mockLegacy = null;
  let mockFailPing = null;
  try {
    // 1a. Pre-2.0.5 mock daemon omits activePrompts / busy / connectedClients
    mockLegacy = await startMockDaemon(paths.socketPath, (req) => {
      if (req.method === 'ping') {
        return { ok: true, pid: process.pid, version: '2.0.4', cdpConnected: true };
      }
      return { ok: true };
    });

    const warnings1 = [];
    const client1 = new DaemonClient({
      paths,
      expectedVersion: '2.0.5',
      onVersionWarning: (msg) => warnings1.push(msg),
    });
    await client1.connect({ autostart: true });
    assert.equal(
      mockLegacy.calls.some((c) => c.method === 'shutdown'),
      false,
      'Must NOT send shutdown to legacy daemon missing activePrompts',
    );
    assert.equal(client1.versionMismatch?.reason, 'unknown_activity');
    assert.equal(client1.versionMismatch?.activePrompts, null);
    assert.equal(warnings1.length, 1);
    assert.match(warnings1[0], /perplexity-acp stop/);
    assert.doesNotMatch(warnings1[0], /deferred until idle/i);
    client1.close();
    await mockLegacy.close();
    mockLegacy = null;

    // 1b. Ping returns an error (gives null ping) -> warn, keep connection, NO shutdown
    mockFailPing = await startMockDaemon(paths.socketPath, (req) => {
      if (req.method === 'ping') {
        throw new Error('ping unavailable');
      }
      return { ok: true };
    });
    const warnings2 = [];
    const client2 = new DaemonClient({
      paths,
      expectedVersion: '2.0.5',
      onVersionWarning: (msg) => warnings2.push(msg),
    });
    await client2.connect({ autostart: true });
    assert.equal(
      mockFailPing.calls.some((c) => c.method === 'shutdown'),
      false,
      'Must NOT send shutdown when ping fails',
    );
    assert.equal(client2.versionMismatch?.reason, 'ping_failed');
    assert.equal(warnings2.length, 1);
    client2.close();

    // 1c. Helper unit assertions on missing / non-numeric values
    assert.equal(getPingBusyCount(null), null);
    assert.equal(getPingBusyCount({ version: '2.0.4' }), null);
    assert.equal(getPingBusyCount({ activePrompts: 'not-a-number' }), null);
    assert.equal(getPingBusyCount({ activePrompts: 0 }), 0);
    assert.equal(getPingBusyCount({ activePrompts: 0, busy: 2 }), 2);
    assert.equal(getPingBusyCount({ activePrompts: 0, queueRunning: true, queueSize: 1 }), 2);
    assert.equal(getPingConnectedClients(null), null);
    assert.equal(getPingConnectedClients({ version: '2.0.4' }), null);
    assert.equal(getPingConnectedClients({ connectedClients: 2 }), 2);
  } finally {
    await mockLegacy?.close();
    await mockFailPing?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R2-1: daemon ping counts running and queued non-prompt queue tasks in activePrompts and busy', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item1-queue-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  const daemon = new PerplexityDaemon({ paths, version: '2.0.5' });
  let releaseTask;
  try {
    await daemon.start();

    const taskDone = daemon.queue.enqueue(
      1,
      () =>
        new Promise((resolve) => {
          releaseTask = resolve;
        }),
    );
    const queuedTaskDone = daemon.queue.enqueue(2, async () => 'second');

    // Allow first task to start running
    await new Promise((r) => setTimeout(r, 30));

    const client = new DaemonClient({ paths, checkVersion: false });
    const busyPing = await client.call('ping', {}, { autostart: false });
    assert.equal(busyPing.queueRunning, true);
    assert.equal(busyPing.queueSize, 1);
    assert.equal(busyPing.busy, 2);
    assert.equal(busyPing.activePrompts, 2);
    assert.equal(busyPing.connectedClients, 1);

    releaseTask();
    await Promise.all([taskDone, queuedTaskDone]);

    const idlePing = await client.call('ping', {}, { autostart: false });
    assert.equal(idlePing.queueRunning, false);
    assert.equal(idlePing.queueSize, 0);
    assert.equal(idlePing.busy, 0);
    assert.equal(idlePing.activePrompts, 0);
    client.close();
  } finally {
    releaseTask?.();
    await daemon.stop({ stopBrowser: false });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 2: Unidirectional semver restart + sole-client guard + warning text
// ---------------------------------------------------------------------------
test('R2-2: semver compare, older client reuses newer daemon, and sole-client guard prevents restarting multi-client daemon', async () => {
  assert.equal(compareSemver('2.0.5', '2.0.4'), 1);
  assert.equal(compareSemver('2.0.4', '2.0.5'), -1);
  assert.equal(compareSemver('2.0.5', '2.0.5'), 0);
  assert.equal(compareSemver('2.1.0', '2.0.99'), 1);
  assert.equal(compareSemver('2.0.5-rc.1', '2.0.5'), -1);
  assert.equal(compareSemver('not-semver', '2.0.5'), null);

  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item2-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  const daemon = new PerplexityDaemon({ paths, version: '2.1.0' });
  try {
    await daemon.start();

    // 2a. Older client (2.0.4) connecting to newer idle daemon (2.1.0): reuse + warn, NEVER shut down!
    const olderWarnings = [];
    const olderClient = new DaemonClient({
      paths,
      expectedVersion: '2.0.4',
      onVersionWarning: (msg) => olderWarnings.push(msg),
    });
    const ping1 = await olderClient.call('ping', {}, { autostart: true });
    assert.equal(ping1.version, '2.1.0');
    assert.equal(olderClient.versionMismatch?.reason, 'daemon_newer');
    assert.equal(olderWarnings.length, 1);
    assert.match(olderWarnings[0], /newer than CLI/);
    assert.match(olderWarnings[0], /perplexity-acp stop/);

    // 2b. Newer client (2.2.0) connecting while olderClient is STILL connected (connectedClients === 2):
    // MUST NOT restart daemon while another client is connected!
    const newerWarnings = [];
    const newerClient = new DaemonClient({
      paths,
      expectedVersion: '2.2.0',
      onVersionWarning: (msg) => newerWarnings.push(msg),
    });
    const ping2 = await newerClient.call('ping', {}, { autostart: true });
    assert.equal(ping2.version, '2.1.0', 'Must not kill daemon while another client is connected');
    assert.equal(ping2.connectedClients, 2);
    assert.equal(newerClient.versionMismatch?.reason, 'other_clients_connected');
    assert.equal(newerWarnings.length, 1);
    assert.match(newerWarnings[0], /2 connected clients/);
    assert.match(newerWarnings[0], /perplexity-acp stop/);
    assert.doesNotMatch(newerWarnings[0], /deferred until idle/i);

    olderClient.close();
    newerClient.close();
  } finally {
    await daemon.stop({ stopBrowser: false });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 3: In-place upgrade split-brain protection (compat symlink & legacy busy guard)
// ---------------------------------------------------------------------------
test('R2-3: new daemon creates legacy compat symlink for old clients, removes it on stop, and refuses split-brain over live legacy daemon', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item3-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  let daemon = null;
  let legacyMock = null;
  try {
    // 3a. New daemon creates compat symlink at legacySocketPath -> socketPath
    daemon = new PerplexityDaemon({ paths, version: '2.0.5' });
    await daemon.start();

    const lstat = fs.lstatSync(paths.legacySocketPath);
    assert.equal(lstat.isSymbolicLink(), true, 'legacySocketPath should be a compat symlink');
    assert.equal(fs.readlinkSync(paths.legacySocketPath), paths.socketPath);

    // Pre-2.0.5 client connecting directly to legacySocketPath reaches the SAME new daemon!
    const legacyResp = await new Promise((resolve, reject) => {
      const sock = net.createConnection(paths.legacySocketPath);
      sock.setEncoding('utf8');
      let buf = '';
      sock.once('error', reject);
      sock.once('connect', () => {
        sock.write(`${JSON.stringify({ id: 'legacy-1', method: 'ping', params: {} })}\n`);
      });
      sock.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('\n')) {
          sock.destroy();
          resolve(JSON.parse(buf.trim()));
        }
      });
    });
    assert.equal(legacyResp.type, 'result');
    assert.equal(legacyResp.result.version, '2.0.5');
    assert.equal(legacyResp.result.pid, process.pid);

    // Stopping daemon cleans up compat symlink
    await daemon.stop({ stopBrowser: false });
    daemon = null;
    assert.equal(fs.existsSync(paths.legacySocketPath), false, 'Compat symlink must be removed on stop');

    // 3b. Live legacy daemon running on legacySocketPath: new daemon refuses to start (no split-brain)
    legacyMock = await startMockDaemon(
      paths.legacySocketPath,
      (req) => {
        if (req.method === 'ping') {
          return { ok: true, pid: process.pid, version: '2.0.4' };
        }
        return { ok: true };
      },
      { ensureDir: false },
    );

    const conflictingDaemon = new PerplexityDaemon({ paths, version: '2.0.5' });
    await assert.rejects(
      () => conflictingDaemon.start(),
      /already running/i,
      'New daemon must not spawn a second instance while legacy daemon is live',
    );

    // Client connecting to live pre-2.0.5 legacy daemon must NOT kill it (missing activePrompts)
    const warnings = [];
    const client = new DaemonClient({
      paths,
      expectedVersion: '2.0.5',
      onVersionWarning: (msg) => warnings.push(msg),
    });
    const ping = await client.call('ping', {}, { autostart: true });
    assert.equal(ping.version, '2.0.4');
    assert.equal(
      legacyMock.calls.some((c) => c.method === 'shutdown'),
      false,
      'Must NOT shut down legacy daemon whose activity is unknown',
    );
    assert.equal(warnings.length, 1);
    client.close();
  } finally {
    await daemon?.stop({ stopBrowser: false });
    await legacyMock?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 4: PERPLEXITY_ACP_SOCKET override & managed dir 0755 -> 0700 auto-repair
// ---------------------------------------------------------------------------
test('R2-4: PERPLEXITY_ACP_SOCKET works under /tmp or 0755 parent, enforces 0600 socket mode, and auto-repairs 0755 managed dir', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item4-');
  const tmpOverrideSock = `/tmp/pplx-r2-ovr-${process.pid}-${Date.now()}.sock`;
  // Short path under /tmp so macOS 104-byte sun_path limit isn't exceeded by long TMPDIR
  const homeLikeDir = `/tmp/pplx-r2-h4-${process.pid}`;
  let daemon1 = null;
  let daemon2 = null;
  let looseMock = null;
  try {
    // 4a. Override directly in /tmp (macOS /tmp is symlink + 1777)
    const overridePaths1 = getRuntimePaths({
      PERPLEXITY_ACP_HOME: tmpDir,
      PERPLEXITY_ACP_SOCKET: tmpOverrideSock,
    });
    assert.equal(overridePaths1.socketPathIsOverride, true);
    daemon1 = new PerplexityDaemon({ paths: overridePaths1, version: '2.0.5' });
    await daemon1.start();

    const c1 = new DaemonClient({ paths: overridePaths1, checkVersion: false });
    const p1 = await c1.call('ping', {}, { autostart: false });
    assert.equal(p1.ok, true);
    c1.close();
    await daemon1.stop({ stopBrowser: false });
    daemon1 = null;

    // 4b. Override inside a 0755 directory (like $HOME)
    fs.mkdirSync(homeLikeDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(homeLikeDir, 0o755);
    const homeSock = path.join(homeLikeDir, 'custom.sock');
    const overridePaths2 = getRuntimePaths({
      PERPLEXITY_ACP_HOME: tmpDir,
      PERPLEXITY_ACP_SOCKET: homeSock,
    });
    daemon2 = new PerplexityDaemon({ paths: overridePaths2, version: '2.0.5' });
    await daemon2.start();
    const c2 = new DaemonClient({ paths: overridePaths2, checkVersion: false });
    const p2 = await c2.call('ping', {}, { autostart: false });
    assert.equal(p2.ok, true);
    c2.close();
    await daemon2.stop({ stopBrowser: false });
    daemon2 = null;

    // 4c. Override socket with loose 0644 permissions is refused by client
    const looseSock = path.join(homeLikeDir, 'loose.sock');
    looseMock = await startMockDaemon(
      looseSock,
      () => ({ ok: true }),
      { isOverride: true, mode: 0o644 },
    );
    const loosePaths = getRuntimePaths({
      PERPLEXITY_ACP_HOME: tmpDir,
      PERPLEXITY_ACP_SOCKET: looseSock,
    });
    assert.throws(
      () => verifySocketFileOwnership(looseSock, { requirePrivateMode: true }),
      /group\/other permissions/i,
    );
    const c3 = new DaemonClient({ paths: loosePaths, checkVersion: false });
    await assert.rejects(
      () => c3.call('ping', {}, { autostart: false }),
      /group\/other permissions/i,
    );
    c3.close();
    await looseMock.close();
    looseMock = null;

    // 4d. Existing user-owned real managed directory `pplx-acp-<uid>` with 0755 auto-repairs to 0700
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const managedDir = path.join(tmpDir, `pplx-acp-${uid}`);
    fs.mkdirSync(managedDir, { mode: 0o755 });
    fs.chmodSync(managedDir, 0o755);
    assert.equal(fs.lstatSync(managedDir).mode & 0o777, 0o755);

    const managedSock = path.join(managedDir, 'test.sock');
    ensureSecureSocketDir(managedSock);
    assert.equal(fs.lstatSync(managedDir).mode & 0o777, 0o700, 'Managed dir must be auto-repaired to 0700');

    // Also verify verifySecureSocketDir repairs when repairManaged:true, and rejects non-managed 0755 dir
    fs.chmodSync(managedDir, 0o755);
    assert.equal(verifySecureSocketDir(managedDir, { allowMissing: false, repairManaged: true }), true);
    assert.equal(fs.lstatSync(managedDir).mode & 0o777, 0o700);
    assert.throws(
      () => verifySecureSocketDir(homeLikeDir, { allowMissing: false, repairManaged: true }),
      /group\/other permissions/i,
    );
  } finally {
    await daemon1?.stop({ stopBrowser: false });
    await daemon2?.stop({ stopBrowser: false });
    await looseMock?.close();
    try {
      fs.unlinkSync(tmpOverrideSock);
    } catch {
      // ignore
    }
    fs.rmSync(homeLikeDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 5: XDG_RUNTIME_DIR validation & UTF-8 byte length
// ---------------------------------------------------------------------------
test('R2-5: XDG_RUNTIME_DIR validates existence, dir type, absoluteness, whitespace, writability, and UTF-8 byte length', () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item5-');
  const homeDir = path.join(tmpDir, 'home');
  const readOnlyDir = path.join(tmpDir, 'ro');
  try {
    // 1. Missing directory -> /tmp
    const missing = resolveSocketPath(homeDir, { XDG_RUNTIME_DIR: path.join(tmpDir, 'does-not-exist') }, 'linux');
    assert.ok(missing.startsWith('/tmp/pplx-acp-'), `Expected /tmp fallback, got ${missing}`);

    // 2. File instead of directory -> /tmp
    const filePath = path.join(tmpDir, 'not-a-dir');
    fs.writeFileSync(filePath, 'hi');
    const fromFile = resolveSocketPath(homeDir, { XDG_RUNTIME_DIR: filePath }, 'linux');
    assert.ok(fromFile.startsWith('/tmp/pplx-acp-'));

    // 3. Relative path -> /tmp
    const rel = resolveSocketPath(homeDir, { XDG_RUNTIME_DIR: 'relative/runtime' }, 'linux');
    assert.ok(rel.startsWith('/tmp/pplx-acp-'));

    // 4. Leading/trailing whitespace -> /tmp
    const validDir = path.join('/tmp', `p5-${process.pid}`);
    fs.mkdirSync(validDir, { recursive: true, mode: 0o700 });
    try {
      const ws = resolveSocketPath(homeDir, { XDG_RUNTIME_DIR: ` ${validDir} ` }, 'linux');
      assert.ok(ws.startsWith('/tmp/pplx-acp-'), `Whitespace XDG_RUNTIME_DIR must fall back: ${ws}`);

      // 5. Valid short writable dir -> accepted consistently for BOTH managed and legacy
      const managed = resolveSocketPath(homeDir, { XDG_RUNTIME_DIR: validDir }, 'linux');
      const legacy = resolveLegacySocketPath(homeDir, { XDG_RUNTIME_DIR: validDir }, 'linux');
      assert.ok(managed.startsWith(`${validDir}/pplx-acp-`), `Expected managed under ${validDir}, got ${managed}`);
      assert.ok(legacy.startsWith(`${validDir}/pplx-acp-`), `Expected legacy under ${validDir}, got ${legacy}`);
      assert.ok(Buffer.byteLength(managed, 'utf8') <= 100);
      assert.ok(Buffer.byteLength(legacy, 'utf8') <= 100);
    } finally {
      fs.rmSync(validDir, { recursive: true, force: true });
    }

    // 6. Non-writable directory (0500) -> /tmp (skipped if running as root)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.mkdirSync(readOnlyDir, { mode: 0o500 });
      fs.chmodSync(readOnlyDir, 0o500);
      const fromRo = resolveSocketPath(homeDir, { XDG_RUNTIME_DIR: readOnlyDir }, 'linux');
      assert.ok(fromRo.startsWith('/tmp/pplx-acp-'), `Non-writable dir must fall back, got ${fromRo}`);
    }

    // 7. Multi-byte UTF-8 path whose UTF-16 length <= 45 but UTF-8 byte length exceeds 100
    // 25 Japanese chars = 25 UTF-16 code units, 75 UTF-8 bytes; + '/pplx-acp-501/123456789012.sock' > 100 bytes
    const utf8Dir = path.join('/tmp', '日'.repeat(25));
    fs.mkdirSync(utf8Dir, { recursive: true, mode: 0o700 });
    try {
      assert.ok(utf8Dir.length <= 45, 'Test precondition: UTF-16 length <= 45');
      assert.ok(Buffer.byteLength(utf8Dir, 'utf8') > 70, 'Test precondition: UTF-8 byte length > 70');
      const fromUtf8 = resolveSocketPath(homeDir, { XDG_RUNTIME_DIR: utf8Dir }, 'linux');
      const legacyUtf8 = resolveLegacySocketPath(homeDir, { XDG_RUNTIME_DIR: utf8Dir }, 'linux');
      assert.ok(fromUtf8.startsWith('/tmp/pplx-acp-'), `Over-byte-limit UTF-8 XDG_RUNTIME_DIR must fall back for managed socket: ${fromUtf8}`);
      assert.ok(legacyUtf8.startsWith(`${utf8Dir}/pplx-acp-`), `Legacy socket must follow exact v2.0.4 length <= 50 rule: ${legacyUtf8}`);
    } finally {
      fs.rmSync(utf8Dir, { recursive: true, force: true });
    }
  } finally {
    try {
      fs.chmodSync(readOnlyDir, 0o700);
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 6: Strict profileDir matching helpers
// ---------------------------------------------------------------------------
test('R2-6: cmdlineMatchesProfileDir and argvMatchesProfileDir match exact/realpath and reject prefix collisions', () => {
  assert.equal(
    cmdlineMatchesProfileDir(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/pplx/profile --headless=new',
      '/tmp/pplx/profile',
    ),
    true,
  );
  assert.equal(
    cmdlineMatchesProfileDir(
      '/usr/bin/chrome --user-data-dir=/tmp/pplx/profile-other --headless=new',
      '/tmp/pplx/profile',
    ),
    false,
    'Prefix collision must be rejected',
  );
  assert.equal(
    cmdlineMatchesProfileDir(
      '/usr/bin/chrome --user-data-dir=/tmp/my folder/profile --no-first-run',
      '/tmp/my folder/profile',
    ),
    true,
    'Profile paths with spaces must match',
  );
  assert.equal(
    argvMatchesProfileDir(['/usr/bin/chrome', '--user-data-dir=/tmp/a/profile'], '/tmp/a/profile'),
    true,
  );
  assert.equal(
    argvMatchesProfileDir(['/usr/bin/chrome', '--user-data-dir', '/tmp/a/profile'], '/tmp/a/profile'),
    true,
  );
  assert.equal(
    argvMatchesProfileDir(['/usr/bin/chrome', '--user-data-dir=/tmp/a/profile2'], '/tmp/a/profile'),
    false,
  );
});

// ---------------------------------------------------------------------------
// Item 7: ensureCdpRunning tolerates slow /json/version timeout, restarts fast on refused
// ---------------------------------------------------------------------------
test('R2-7: ensureCdpRunning retries through slow /json/version timeouts without killing live browser', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item7-');
  let dummyBrowser = null;
  let server = null;
  try {
    const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
    fs.mkdirSync(paths.profileDir, { recursive: true });
    writeFakeBrowser(paths, '#!/bin/sh\nexit 0\n');
    const logger = new RingLogger(paths.logPath);
    const mgr = new ChromiumManager(paths, logger);

    // Mock CDP HTTP server: first 2 /json/version requests hang (timeout), 3rd returns 200 OK
    let attempts = 0;
    server = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        attempts += 1;
        if (attempts <= 2) {
          // Stall longer than perProbeTimeoutMs
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200);
              res.end('{}');
            }
          }, 800);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ Browser: 'Chromium/fake' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    // Launch a dummy managed process with --user-data-dir=<profileDir>
    dummyBrowser = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 10000);', '--', `--user-data-dir=${paths.profileDir}`],
      { stdio: 'ignore' },
    );
    await new Promise((r) => setTimeout(r, 60));

    fs.writeFileSync(path.join(paths.homeDir, 'chromium-cdp.pid'), String(dummyBrowser.pid), {
      mode: 0o600,
    });
    fs.writeFileSync(
      path.join(paths.profileDir, 'DevToolsActivePort'),
      `${port}\n/devtools/browser/slow-ok\n`,
    );

    const endpoint = await mgr.ensureCdpRunning({
      perProbeTimeoutMs: 120,
      existingProbeTimeoutMs: 3000,
    });
    assert.equal(endpoint.port, port);
    assert.equal(endpoint.wsUrl, `ws://127.0.0.1:${port}/devtools/browser/slow-ok`);
    assert.equal(isPidAlive(dummyBrowser.pid), true, 'Slow-responding browser must NOT be killed');
    assert.ok(attempts >= 3, `Expected retries through timeout, got ${attempts}`);

    const logText = fs.readFileSync(paths.logPath, 'utf8');
    assert.match(logText, /chromium_cdp_probe_timeout_retrying/);
  } finally {
    if (dummyBrowser?.pid) {
      try {
        process.kill(dummyBrowser.pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    if (server) {
      await new Promise((r) => server.close(() => r()));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 8: Attached login (a) detach-only cancel, (b) closed stdin, (c) SIGINT + re-entry
// ---------------------------------------------------------------------------
test('R2-8a & 8c: cancelling attached login detaches without killing browser/marker; owned login handles SIGINT re-entry cleanly', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item8ac-');
  let existingLoginProc = null;
  try {
    const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
    fs.mkdirSync(paths.profileDir, { recursive: true });
    writeFakeBrowser(paths, '#!/bin/sh\nexit 0\n');
    const logger = new RingLogger(paths.logPath);
    const mgr = new ChromiumManager(paths, logger);

    // 8a. Existing login browser owned by another terminal
    existingLoginProc = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 10000);', '--', `--user-data-dir=${paths.profileDir}`],
      { stdio: 'ignore' },
    );
    await new Promise((r) => setTimeout(r, 60));
    fs.writeFileSync(
      paths.loginMarkerPath,
      JSON.stringify({ pid: existingLoginProc.pid, startedAt: new Date().toISOString() }),
    );

    const fakeTty = new PassThrough();
    fakeTty.isTTY = true;
    fakeTty.setRawMode = () => {};

    const attachPromise = mgr.launchNormalLoginAndWait({
      input: fakeTty,
      onMessage: () => {},
      stdinGraceMs: 50,
      skipActivation: true,
      checkDisplay: () => true,
    });

    await new Promise((r) => setTimeout(r, 100));
    fakeTty.write('q');

    const attachRes = await attachPromise;
    assert.equal(attachRes.attached, true);
    assert.equal(attachRes.trigger, 'cancelled');
    assert.equal(
      isPidAlive(existingLoginProc.pid),
      true,
      'Cancelling an attached login must NOT kill the other terminal browser',
    );
    assert.equal(
      fs.existsSync(paths.loginMarkerPath),
      true,
      'Cancelling an attached login must NOT remove the other terminal login marker',
    );

    // Clean up existing login proc before 8c
    process.kill(existingLoginProc.pid, 'SIGKILL');
    existingLoginProc = null;
    fs.rmSync(paths.loginMarkerPath, { force: true });

    // 8c. Owned login: SIGINT registered, re-entry guarded, handlers cleaned up after finally
    const pidOutFile = path.join(tmpDir, 'owned.pid');
    writeFakeBrowser(
      paths,
      `#!/bin/sh\necho $$ > ${JSON.stringify(pidOutFile)}\nexec sleep 30\n`,
    );

    const sigintBefore = process.listenerCount('SIGINT');
    const sigtermBefore = process.listenerCount('SIGTERM');
    const sighupBefore = process.listenerCount('SIGHUP');

    const ownedInput = new PassThrough();
    const ownedPromise = mgr.launchNormalLoginAndWait({
      input: ownedInput,
      onMessage: () => {},
      stdinGraceMs: 50,
      skipActivation: true,
      checkDisplay: () => true,
    });

    // Wait until the fake browser has actually started (slow machines may exec late)
    await waitForFile(pidOutFile);
    assert.equal(process.listenerCount('SIGINT'), sigintBefore + 1);
    assert.equal(process.listenerCount('SIGTERM'), sigtermBefore + 1);
    assert.equal(process.listenerCount('SIGHUP'), sighupBefore + 1);

    // Emit SIGINT twice back-to-back to verify re-entry guard keeps cleanup intact
    process.emit('SIGINT', 'SIGINT');
    process.emit('SIGINT', 'SIGINT');

    const ownedRes = await ownedPromise;
    assert.equal(ownedRes.trigger, 'cancelled');
    assert.equal(Boolean(ownedRes.attached), false);
    assert.equal(fs.existsSync(paths.loginMarkerPath), false);
    assert.equal(process.listenerCount('SIGINT'), sigintBefore);
    assert.equal(process.listenerCount('SIGTERM'), sigtermBefore);
    assert.equal(process.listenerCount('SIGHUP'), sighupBefore);

    const ownedPid = Number.parseInt(fs.readFileSync(pidOutFile, 'utf8').trim(), 10);
    assert.equal(isPidAlive(ownedPid), false);
  } finally {
    if (existingLoginProc?.pid) {
      try {
        process.kill(existingLoginProc.pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R2-8b: attached login with closed stdin stays alive until attached browser exits (no premature exit 13)', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item8b-');
  let loginBrowser = null;
  try {
    const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
    fs.mkdirSync(paths.profileDir, { recursive: true });
    writeFakeBrowser(paths, '#!/bin/sh\nexit 0\n');

    // Launch a dummy managed login browser that stays alive 350ms then exits
    loginBrowser = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => process.exit(0), 350);', '--', `--user-data-dir=${paths.profileDir}`],
      { stdio: 'ignore' },
    );
    await new Promise((r) => setTimeout(r, 60));
    fs.writeFileSync(
      paths.loginMarkerPath,
      JSON.stringify({ pid: loginBrowser.pid, startedAt: new Date().toISOString() }),
    );

    const script = `
      import { ChromiumManager } from ${JSON.stringify(`file://${path.join(REPO_ROOT, 'dist', 'browser', 'chromium.js')}`)};
      import { getRuntimePaths } from ${JSON.stringify(`file://${path.join(REPO_ROOT, 'dist', 'config', 'paths.js')}`)};
      const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: ${JSON.stringify(tmpDir)} });
      const mgr = new ChromiumManager(paths);
      const res = await mgr.launchNormalLoginAndWait({
        onMessage: () => {},
        skipActivation: true,
        checkDisplay: () => true,
      });
      process.stdout.write(JSON.stringify(res));
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(exitCode, 0, `Expected clean exit 0 (not 13), stderr=${stderr}`);
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.attached, true);
    assert.equal(parsed.trigger, 'exit');
  } finally {
    if (loginBrowser?.pid) {
      try {
        process.kill(loginBrowser.pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 9: Human `status` does not queue live `auth` behind busy daemon; timeout falls back honestly
// ---------------------------------------------------------------------------
test('R2-9: human status returns fast when daemon is busy without calling auth, and falls back honestly on auth timeout', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item9-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  let mockBusy = null;
  let mockTimeout = null;
  try {
    // Seed cached catalog
    const store = new StateStore(paths.dbPath);
    store.setMeta('catalog_cache', {
      fetchedAt: Date.now() - 3600 * 1000,
      source: 'dom',
      accountHash: 'acct_cached',
      models: [{ id: 'sonar', name: 'Sonar' }],
    });
    store.close();

    // 9a. Busy daemon (activePrompts: 1) with CDP connected and a recent lastAuth
    mockBusy = await startMockDaemon(paths.socketPath, (req) => {
      if (req.method === 'ping') {
        return {
          ok: true,
          pid: process.pid,
          version: '2.0.4',
          cdpConnected: true,
          openTabs: 1,
          activePrompts: 1,
          busy: 1,
          connectedClients: 2,
          lastAuth: {
            signedIn: true,
            accountHash: 'acct_live',
            errorKind: null,
            checkedAt: Date.now() - 30_000,
          },
        };
      }
      if (req.method === 'auth') {
        return new Promise(() => {}); // would hang forever if called!
      }
      return { ok: true };
    });

    const t0 = Date.now();
    const res1 = await runCliAsync(['status'], { PERPLEXITY_ACP_HOME: tmpDir, NO_COLOR: '1' });
    const elapsed = Date.now() - t0;
    assert.equal(res1.code, 0);
    assert.ok(elapsed < 1500, `Busy status should return fast, took ${elapsed}ms`);
    assert.equal(
      mockBusy.calls.some((c) => c.method === 'auth'),
      false,
      'status must NOT call auth RPC while daemon is busy',
    );
    assert.match(res1.stdout, /✓\s+Account\s+Signed in/);
    await mockBusy.close();
    mockBusy = null;

    // 9b. Idle daemon with CDP connected, lastAuth=null, whose auth RPC stalls > 3s -> times out and falls back to SQLite cache
    mockTimeout = await startMockDaemon(paths.socketPath, (req) => {
      if (req.method === 'ping') {
        return {
          ok: true,
          pid: process.pid,
          version: '2.0.4',
          cdpConnected: true,
          openTabs: 0,
          activePrompts: 0,
          busy: 0,
          connectedClients: 1,
          lastAuth: null,
        };
      }
      if (req.method === 'auth') {
        return new Promise(() => {}); // simulate hung auth
      }
      return { ok: true };
    });

    const res2 = await runCliAsync(['status'], { PERPLEXITY_ACP_HOME: tmpDir, NO_COLOR: '1' });
    assert.equal(res2.code, 0);
    assert.match(res2.stdout, /!\s+Account\s+Last signed in \(cached/);
    assert.doesNotMatch(res2.stdout, /✓\s+Account\s+Signed in/);
  } finally {
    await mockBusy?.close();
    await mockTimeout?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 10: `stop --if-idle` & `scripts/install.sh`
// ---------------------------------------------------------------------------
test('R2-10: stop --if-idle skips busy or multi-client daemon, stops idle daemon, succeeds when none running, and install.sh uses it', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item10-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  let daemon = null;
  let otherClient = null;
  try {
    // 10a. No daemon running -> exit 0
    const resNone = await runCliAsync(['stop', '--if-idle'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.equal(resNone.code, 0);
    assert.match(resNone.stdout, /No running daemon/);

    // 10b. Busy daemon -> skipped, daemon remains alive
    daemon = new PerplexityDaemon({ paths, version: '2.0.4' });
    await daemon.start();
    daemon.activePrompts.set('p1', new AbortController());

    const resBusy = await runCliAsync(['stop', '--if-idle'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.equal(resBusy.code, 0);
    assert.match(resBusy.stdout, /skipped stop/);
    assert.equal(fs.existsSync(paths.socketPath), true, 'Busy daemon must remain running');

    // 10c. Idle daemon with another client connected -> skipped, daemon remains alive
    daemon.activePrompts.clear();
    otherClient = new DaemonClient({ paths, checkVersion: false });
    await otherClient.connect({ autostart: false });

    const resOther = await runCliAsync(['stop', '--if-idle'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.equal(resOther.code, 0);
    assert.match(resOther.stdout, /skipped stop/);
    assert.equal(fs.existsSync(paths.socketPath), true, 'Multi-client daemon must remain running');

    // 10d. Idle daemon with no other clients -> stopped cleanly
    otherClient.close();
    otherClient = null;
    await new Promise((r) => setTimeout(r, 50));

    const resIdle = await runCliAsync(['stop', '--if-idle'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.equal(resIdle.code, 0);
    assert.match(resIdle.stdout, /Stopped Perplexity ACP daemon/);
    assert.equal(fs.existsSync(paths.socketPath), false);
    daemon = null;

    // 10e. scripts/install.sh syntax valid and invokes `stop --if-idle`
    execFileSync('sh', ['-n', INSTALL_SH], { stdio: 'pipe' });
    const installContent = fs.readFileSync(INSTALL_SH, 'utf8');
    assert.match(installContent, /stop --if-idle/);
  } finally {
    otherClient?.close();
    await daemon?.stop({ stopBrowser: false });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 11: doctor nextStep error precedence + online doctor liveChecked:false
// ---------------------------------------------------------------------------
test('R2-11: doctor nextStep prioritizes report.error over auth, and online doctor marks unprobed cached auth as warning', async () => {
  // 11a. computeDoctorNextStep shows state.sqlite unreadable even when !signedIn
  const nextStep = computeDoctorNextStep({
    version: '2.0.4',
    error: 'state.sqlite unreadable: SQLITE_CORRUPT',
    daemon: { connected: false, pid: null, socketPath: '/tmp/x.sock' },
    chromium: { installed: true, executable: '/bin/chrome', headless: true, cdpConnected: false, openTabs: 0 },
    auth: { signedIn: false, accountPresent: false, errorKind: null },
    catalog: { modelCount: 0, ageSeconds: null },
    cookieStore: null,
  });
  assert.equal(nextStep.ok, false);
  assert.match(nextStep.text, /state database could not be read|state\.sqlite/i);

  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item11-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  let daemon = null;
  try {
    // Seed cached catalog with accountHash, WITHOUT installing Chromium (so live probe is skipped)
    const store = new StateStore(paths.dbPath);
    store.setMeta('catalog_cache', {
      fetchedAt: Date.now() - 2 * 3600 * 1000,
      source: 'dom',
      accountHash: 'acct_cached_doctor',
      models: [{ id: 'sonar', name: 'Sonar' }],
    });
    store.close();

    daemon = new PerplexityDaemon({ paths, version: '2.0.4' });
    await daemon.start();

    // Online doctor bundle must report auth.liveChecked === false and authCached === true
    const bundleRes = await runCliAsync(['doctor', '--bundle'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.equal(bundleRes.code, 0);
    const parsed = JSON.parse(bundleRes.stdout);
    assert.equal(parsed.daemon.connected, true);
    assert.equal(parsed.auth.signedIn, true);
    assert.equal(parsed.auth.liveChecked, false);
    assert.equal(parsed.authCached, true);

    // Online human doctor must render cached warning, NOT "✓ Account Signed in"
    const humanRes = await runCliAsync(['doctor'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.equal(humanRes.code, 0);
    assert.match(humanRes.stdout, /!\s+Account\s+Last signed in \(cached .*not live-checked\)/);
    assert.doesNotMatch(humanRes.stdout, /✓\s+Account\s+Signed in/);

    // Direct formatHumanDoctor also respects auth.liveChecked === false even without options.authCached
    const directFormatted = formatHumanDoctor(parsed, { cliVersion: '2.0.4' });
    assert.match(directFormatted, /not live-checked/);
  } finally {
    await daemon?.stop({ stopBrowser: false });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 12: Read-only utility commands do NOT restart an older idle daemon
// ---------------------------------------------------------------------------
test('R2-12: read-only CLI utilities (list, usage, models, auth) never restart an older idle daemon', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item12-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  let oldMock = null;
  try {
    oldMock = await startMockDaemon(paths.socketPath, (req) => {
      switch (req.method) {
        case 'ping':
          return {
            ok: true,
            pid: process.pid,
            version: '2.0.1',
            activePrompts: 0,
            busy: 0,
            connectedClients: 1,
          };
        case 'session_list':
          return { sessions: [] };
        case 'usage':
          return { sessions: [], totals: { turns: 0 } };
        case 'models':
          return { models: [] };
        case 'auth':
          return { authenticated: true };
        default:
          return { ok: true };
      }
    });

    for (const cmd of ['list', 'usage', 'models', 'auth']) {
      const res = await runCliAsync([cmd], { PERPLEXITY_ACP_HOME: tmpDir, NO_COLOR: '1' });
      assert.equal(res.code, 0, `${cmd} should succeed: ${res.stderr}`);
    }

    assert.equal(
      oldMock.calls.some((c) => c.method === 'shutdown'),
      false,
      'Read-only utilities must NEVER send shutdown to an older idle daemon',
    );
  } finally {
    await oldMock?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 13: Last-chance connect in DaemonClient.connectInternal enforces socket security
// ---------------------------------------------------------------------------
test('R2-13: DaemonClient last-chance connect after child exit rejects insecure socket permissions', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-r2-item13-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  let insecureServer = null;
  try {
    // Fake CLI exits quickly with code 0; while it exits, a 0644 socket appears so the
    // child-exit last-chance connect branch in DaemonClient.connectInternal must refuse it.
    ensureSecureSocketDir(paths.socketPath);
    const fastExitCli = path.join(tmpDir, 'fast-exit.mjs');
    fs.writeFileSync(fastExitCli, 'setTimeout(() => process.exit(0), 60);\n');

    setTimeout(async () => {
      insecureServer = await startMockDaemon(
        paths.socketPath,
        () => ({ ok: true, version: '2.0.4', activePrompts: 0, connectedClients: 1 }),
        { mode: 0o644 },
      );
    }, 30);

    const client = new DaemonClient({
      paths,
      cliEntryPath: fastExitCli,
      checkVersion: false,
    });
    await assert.rejects(
      () => client.connect({ autostart: true }),
      /group\/other permissions|exited early/i,
      'Last-chance connect must refuse a 0644 socket file',
    );
    client.close();
  } finally {
    await insecureServer?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 14: PersistentCdpClient heartbeat catch ignores rejection from superseded ws
// ---------------------------------------------------------------------------
test('R2-14: PersistentCdpClient heartbeat rejection from superseded WebSocket does not disconnect new WebSocket', async () => {
  const client = new PersistentCdpClient();
  // Create two fake WebSocket-like objects
  const oldWs = { readyState: 1, close() {}, send() {} };
  const newWs = { readyState: 1, close() {}, send() {} };

  let disconnectCount = 0;
  client.handleDisconnect = () => {
    disconnectCount += 1;
  };

  let rejectHeartbeat;
  client.send = () =>
    new Promise((_resolve, reject) => {
      rejectHeartbeat = reject;
    });

  // Start heartbeat with oldWs active, using a tiny interval via direct invocation
  client.ws = oldWs;
  // Trigger one heartbeat tick immediately by temporarily overriding setInterval
  const realSetInterval = globalThis.setInterval;
  let capturedTick = null;
  globalThis.setInterval = (fn) => {
    capturedTick = fn;
    return { unref() {} };
  };
  try {
    client.startHeartbeat();
  } finally {
    globalThis.setInterval = realSetInterval;
  }

  assert.equal(typeof capturedTick, 'function');
  capturedTick();

  // Supersede ws before the old heartbeat rejects
  client.ws = newWs;
  rejectHeartbeat(new Error('old ws closed'));
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(
    disconnectCount,
    0,
    'Stale heartbeat rejection from superseded ws must NOT trigger handleDisconnect on new ws',
  );
  assert.equal(client.ws, newWs);
});
