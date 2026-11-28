import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  createDownloadProgressReporter,
  createTheme,
  formatHumanDoctor,
  formatHumanStatus,
} from '../dist/cli/ui.js';
import {
  ensureSecureSocketDir,
  getRuntimePaths,
  resolveLegacySocketPath,
  resolveSocketPath,
  verifySecureSocketDir,
} from '../dist/config/paths.js';
import { DaemonClient } from '../dist/daemon/client.js';
import { PerplexityDaemon } from '../dist/daemon/server.js';
import { StateStore } from '../dist/store/database.js';
import { readFileSync as __readPkg } from 'node:fs';
const PKG_VERSION = JSON.parse(__readPkg(new URL('../package.json', import.meta.url), 'utf8')).version;
const PKG_VERSION_RE = PKG_VERSION.replace(/\./g, '\\.');

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve('dist/cli.js');
const RUN_CHROMIUM_PATH = path.resolve('run-chromium');
const INSTALL_SH_PATH = path.resolve('scripts/install.sh');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildIsolatedCliEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.XDG_RUNTIME_DIR;
  delete env.PERPLEXITY_ACP_SOCKET;
  return { ...env, ...overrides };
}

function runCliSync(args, env = {}) {
  return execFileSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: buildIsolatedCliEnv(env),
    timeout: 8000,
  });
}

async function runCliAsync(args, env = {}) {
  const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: buildIsolatedCliEnv(env),
    timeout: 8000,
  });
  return stdout;
}

test('Bug 4: socket lives inside 0700 per-user dir under macOS sun_path limit; unsafe dirs rejected; legacy socket supported', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = makeTempDir('pplx-bug4-');
  let legacyDaemon = null;
  try {
    const sockPath = resolveSocketPath(tmpDir);
    const uid = String(process.getuid());
    assert.ok(sockPath.includes(`pplx-acp-${uid}${path.sep}`), `Expected per-user dir in ${sockPath}`);
    assert.ok(sockPath.length < 104, `Socket path ${sockPath} must stay under 104-byte sun_path limit`);

    // ensureSecureSocketDir creates 0700 directory
    const customDir = path.join(tmpDir, 'sockdir');
    const customSock = path.join(customDir, 'daemon.sock');
    ensureSecureSocketDir(customSock);
    const stat = fs.lstatSync(customDir);
    assert.equal(stat.mode & 0o777, 0o700);
    assert.equal(verifySecureSocketDir(customDir), true);

    // Rejects group/world-accessible directory (0755)
    fs.chmodSync(customDir, 0o755);
    assert.throws(
      () => verifySecureSocketDir(customDir),
      (err) => err.kind === 'browser_unavailable' && /0700/.test(err.message),
    );

    // Daemon and client both refuse insecure socket directory
    const badPaths = { ...getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir }), socketPath: customSock };
    const badDaemon = new PerplexityDaemon({ paths: badPaths, version: '2.0.4' });
    await assert.rejects(() => badDaemon.start(), (err) => err.kind === 'browser_unavailable');
    const badClient = new DaemonClient({ paths: badPaths, checkVersion: false });
    await assert.rejects(
      () => badClient.connect({ autostart: false }),
      (err) => err.kind === 'browser_unavailable',
    );
    badClient.close();

    // Rejects symlinked socket directory
    const realTarget = path.join(tmpDir, 'real-dir');
    fs.mkdirSync(realTarget, { mode: 0o700 });
    const symlinkDir = path.join(tmpDir, 'symlink-dir');
    fs.symlinkSync(realTarget, symlinkDir);
    assert.throws(
      () => verifySecureSocketDir(symlinkDir),
      (err) => err.kind === 'browser_unavailable' && /not a real directory/.test(err.message),
    );

    // Legacy flat socket discovery & shutdown migration
    const legacyHome = makeTempDir('pplx-bug4-legacy-');
    try {
      const legacyEnv = { PERPLEXITY_ACP_HOME: legacyHome };
      const legacyPaths = getRuntimePaths(legacyEnv);
      const legacySocket = resolveLegacySocketPath(legacyHome, legacyEnv);
      assert.ok(legacySocket && legacySocket.endsWith('.sock'));

      // Start a mock pre-v2.0.5 daemon listening on the legacy flat socket path
      const server = net.createServer((sock) => {
        let buf = '';
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let nl = buf.indexOf('\n');
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            nl = buf.indexOf('\n');
            if (!line) continue;
            const req = JSON.parse(line);
            if (req.method === 'ping') {
              sock.write(
                `${JSON.stringify({
                  type: 'result',
                  id: req.id,
                  result: { ok: true, pid: process.pid, version: '2.0.2', cdpConnected: false, openTabs: 0 },
                })}\n`,
              );
            } else if (req.method === 'shutdown') {
              sock.write(
                `${JSON.stringify({ type: 'result', id: req.id, result: { ok: true } })}\n`,
              );
              sock.end();
              server.close(() => {
                try {
                  fs.rmSync(legacySocket, { force: true });
                } catch {
                  // ignore
                }
              });
            }
          }
        });
      });
      await new Promise((resolve) => server.listen(legacySocket, resolve));
      legacyDaemon = server;

      const client = new DaemonClient({ paths: legacyPaths, checkVersion: false });
      const ping = await client.call('ping', {}, { autostart: false });
      assert.equal(ping.version, '2.0.2');
      const stopped = await client.shutdownAndWait({ stopBrowser: true, timeoutMs: 3000 });
      assert.equal(stopped, true);
      assert.equal(fs.existsSync(legacySocket), false);
      legacyDaemon = null;
    } finally {
      if (legacyDaemon) {
        await new Promise((resolve) => legacyDaemon.close(resolve));
      }
      fs.rmSync(legacyHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug 5: session_new preserves typed accountCheck errors and releases tab on auth failure', async () => {
  const tmpDir = makeTempDir('pplx-bug5-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  const daemon = new PerplexityDaemon({ paths, version: '2.0.4' });
  const client = new DaemonClient({ paths, checkVersion: false });
  await daemon.start();
  try {
    const releasedTabs = [];
    const activeTabs = new Set();
    let checkAccountResult = {
      signedIn: false,
      accountHash: null,
      status: 'challenge',
      detail: 'Cloudflare challenge',
    };

    daemon.perplexity.ensureTabForSession = async (sessionId) => {
      activeTabs.add(sessionId);
      return { cdpSessionId: `cdp-${sessionId}` };
    };
    daemon.perplexity.releaseSessionTab = async (sessionId) => {
      releasedTabs.push(sessionId);
      activeTabs.delete(sessionId);
    };
    daemon.perplexity.checkAccount = async () => checkAccountResult;

    // 1. Challenge -> challenge_present (NOT session_not_signed_in) and tab released
    await assert.rejects(
      () => client.call('session_new', { cwd: tmpDir }, { autostart: false }),
      (err) => err.kind === 'challenge_present',
    );
    assert.equal(activeTabs.size, 0, 'Tab must be released after challenge failure');
    assert.equal(releasedTabs.length, 1);

    // 2. HTTP 429 rate limit -> usage_limited and tab released
    checkAccountResult = {
      signedIn: false,
      accountHash: null,
      status: 'rate_limited',
      httpStatus: 429,
      detail: 'Too many requests',
    };
    await assert.rejects(
      () => client.call('session_new', { cwd: tmpDir }, { autostart: false }),
      (err) => err.kind === 'usage_limited',
    );
    assert.equal(activeTabs.size, 0, 'Tab must be released after rate_limited failure');
    assert.equal(releasedTabs.length, 2);

    // 3. Network error -> turn_failed and tab released
    checkAccountResult = {
      signedIn: false,
      accountHash: null,
      status: 'network_error',
      detail: 'Failed to fetch',
    };
    await assert.rejects(
      () => client.call('session_new', { cwd: tmpDir }, { autostart: false }),
      (err) => err.kind === 'turn_failed',
    );
    assert.equal(activeTabs.size, 0, 'Tab must be released after network_error failure');
    assert.equal(releasedTabs.length, 3);
  } finally {
    client.close();
    await daemon.stop({ stopBrowser: false });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug 6 & 12: corrupt state.sqlite still emits valid JSON in doctor --bundle --offline; status --json never autostarts daemon', () => {
  const tmpDir = makeTempDir('pplx-bug6-12-');
  try {
    const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
    fs.mkdirSync(paths.homeDir, { recursive: true });
    // Write a corrupt SQLite file
    fs.writeFileSync(paths.dbPath, 'this is definitely not a valid sqlite database file', {
      mode: 0o600,
    });

    // Bug 6: doctor --bundle --offline must emit valid JSON with an error field
    const doctorOut = runCliSync(['doctor', '--bundle', '--offline'], {
      PERPLEXITY_ACP_HOME: tmpDir,
    });
    const doctorJson = JSON.parse(doctorOut);
    assert.ok(doctorJson.error, 'Offline doctor JSON must report state.sqlite error');
    assert.match(doctorJson.error, /state\.sqlite/i);
    assert.equal(doctorJson.daemon.connected, false);

    // Bug 6: human status must also handle corrupt state.sqlite without crashing
    const statusHuman = runCliSync(['status'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.match(statusHuman, /Local DB/);
    assert.match(statusHuman, /Daemon\s+Stopped/);

    // Bug 12: status --json must NOT autostart the daemon and must output valid JSON
    const statusJsonOut = runCliSync(['status', '--json'], {
      PERPLEXITY_ACP_HOME: tmpDir,
    });
    const statusJson = JSON.parse(statusJsonOut);
    assert.equal(statusJson.ok, false);
    assert.equal(statusJson.daemonRunning, false);
    assert.equal(fs.existsSync(paths.socketPath), false, 'status --json must not autostart daemon');
    assert.equal(fs.existsSync(paths.daemonPidPath), false, 'status --json must not create daemon.pid');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug 7 & 18: run-chromium and install.sh handle spaces in HOME for nvm and always place NODE_DIR first in PATH', () => {
  if (process.platform === 'win32') return;
  const baseDir = makeTempDir('pplx-bug7-18-');
  const homeWithSpaces = path.join(baseDir, 'user home with spaces');
  const oldBinDir = path.join(baseDir, 'old-node-bin');
  const nvmOldDir = path.join(homeWithSpaces, '.nvm', 'versions', 'node', 'v20.11.0', 'bin');
  const nvmMidDir = path.join(homeWithSpaces, '.nvm', 'versions', 'node', 'v22.9.0', 'bin');
  const nvmTopDir = path.join(homeWithSpaces, '.nvm', 'versions', 'node', 'v22.14.0', 'bin');
  const fakeRepo = path.join(baseDir, 'fake-repo');
  try {
    fs.mkdirSync(oldBinDir, { recursive: true });
    fs.mkdirSync(nvmOldDir, { recursive: true });
    fs.mkdirSync(nvmMidDir, { recursive: true });
    fs.mkdirSync(nvmTopDir, { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'dist'), { recursive: true });

    // Fake unsupported old node (v18.0.0) earlier in PATH
    const oldNode = path.join(oldBinDir, 'node');
    fs.writeFileSync(oldNode, '#!/bin/sh\nif [ "$1" = "-e" ]; then exit 1; fi\necho "v18.0.0"\n', {
      mode: 0o755,
    });
    fs.writeFileSync(
      path.join(nvmOldDir, 'node'),
      '#!/bin/sh\nif [ "$1" = "-e" ]; then exit 1; fi\necho "v20.11.0"\n',
      { mode: 0o755 },
    );

    // Fake supported nvm nodes (delegate to real Node >= 22.5)
    for (const dir of [nvmMidDir, nvmTopDir]) {
      fs.writeFileSync(path.join(dir, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, {
        mode: 0o755,
      });
    }

    // Copy run-chromium into fakeRepo with a tiny dist/cli.js printing PATH & argv
    const fakeRunChromium = path.join(fakeRepo, 'run-chromium');
    fs.copyFileSync(RUN_CHROMIUM_PATH, fakeRunChromium);
    fs.chmodSync(fakeRunChromium, 0o755);
    fs.writeFileSync(
      path.join(fakeRepo, 'dist', 'cli.js'),
      'process.stdout.write(JSON.stringify({ path: process.env.PATH, argv: process.argv.slice(2) }));\n',
    );

    // Case A (Bug 7): real NODE_DIR appears LATER in PATH behind oldBinDir -> MUST be prepended FIRST!
    const realNodeDir = path.dirname(process.execPath);
    const outA = execFileSync(fakeRunChromium, ['--test-arg'], {
      encoding: 'utf8',
      env: {
        HOME: homeWithSpaces,
        PATH: `${oldBinDir}:/usr/bin:/bin:${realNodeDir}`,
      },
      timeout: 5000,
    });
    const parsedA = JSON.parse(outA);
    assert.notEqual(parsedA.path.split(':')[0], oldBinDir, 'Older node dir must NOT remain first in PATH');
    assert.equal(
      fs.existsSync(path.join(parsedA.path.split(':')[0], 'node')),
      true,
      'Selected supported NODE_DIR must be FIRST in PATH',
    );
    assert.deepEqual(parsedA.argv, ['--test-arg']);

    // Case B (Bug 18 + Bug 7): Test find_nvm_node() + PATH prepend from BOTH run-chromium and install.sh
    // under sh, bash (and zsh/dash when installed) with spaces in HOME and multiple nvm versions.
    const shells = ['sh', 'bash'];
    for (const optionalShell of ['zsh', 'dash']) {
      try {
        execFileSync('sh', ['-c', `command -v ${optionalShell}`], { stdio: 'ignore' });
        shells.push(optionalShell);
      } catch {
        // optional shell not installed
      }
    }

    const installSrc = fs.readFileSync(INSTALL_SH_PATH, 'utf8');
    assert.match(installSrc, /dist\/cli\.js"\s+stop/, 'install.sh must stop running daemon after build');

    for (const [label, src] of [
      ['run-chromium', fs.readFileSync(RUN_CHROMIUM_PATH, 'utf8')],
      ['install.sh', installSrc],
    ]) {
      const fnStart = src.indexOf('is_node_supported()');
      const pathBlockStart = src.indexOf('NODE_DIR="$(dirname -- "$NODE_BIN")"');
      const pathBlockEnd = src.indexOf('esac', pathBlockStart) + 'esac'.length;
      assert.ok(fnStart > 0 && pathBlockStart > fnStart && pathBlockEnd > pathBlockStart, label);

      // Extract is_node_supported + find_nvm_node + PATH prepend, skipping hardcoded /opt/homebrew probe
      const nvmFnStart = src.indexOf('find_nvm_node()');
      const nvmFnEnd = src.indexOf('\nif [ -z "$NODE_BIN" ]; then', nvmFnStart);
      const isNodeFnEnd = src.indexOf('\nNODE_BIN=""', fnStart);
      const probeScript = path.join(baseDir, `probe-${label}.sh`);
      fs.writeFileSync(
        probeScript,
        [
          '#!/bin/sh',
          'set -eu',
          src.slice(fnStart, isNodeFnEnd),
          src.slice(nvmFnStart, nvmFnEnd),
          'NODE_BIN="$(find_nvm_node || true)"',
          src.slice(pathBlockStart, pathBlockEnd),
          'printf "%s|%s\\n" "$NODE_BIN" "$PATH"',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      for (const sh of shells) {
        const res = execFileSync(sh, [probeScript], {
          encoding: 'utf8',
          env: { HOME: homeWithSpaces, PATH: `${oldBinDir}:/usr/bin:/bin:${nvmTopDir}` },
          timeout: 5000,
        });
        const [foundBin, finalPath] = res.trim().split('|');
        assert.equal(
          foundBin,
          path.join(nvmTopDir, 'node'),
          `${label} under ${sh} must pick highest supported nvm version in HOME with spaces`,
        );
        assert.equal(
          finalPath.split(':')[0],
          nvmTopDir,
          `${label} under ${sh} must prepend NODE_DIR FIRST even when already later in PATH`,
        );
      }
    }
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('Bug 8: human status and offline doctor show cached auth as warning with age, and live status overrides stale cache', async () => {
  const tmpDir = makeTempDir('pplx-bug8-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  let daemon = null;
  try {
    // Seed a 17-hour-old catalog cache with an accountHash
    const store = new StateStore(paths.dbPath);
    const seventeenHoursAgo = Date.now() - 17 * 3600 * 1000;
    store.setMeta('catalog_cache', {
      fetchedAt: seventeenHoursAgo,
      source: 'dom',
      accountHash: 'acct_hash_old',
      models: [{ id: 'sonar', name: 'Sonar' }],
    });
    store.close();

    // 1. Offline human status must warn "Last signed in (cached 17h ago ...)", NOT "✓ Account Signed in"
    const offlineStatus = runCliSync(['status'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.match(offlineStatus, /!\s+Account\s+Last signed in \(cached 17h ago · 1 model\)/);
    assert.doesNotMatch(offlineStatus, /✓\s+Account\s+Signed in/);

    // 2. Offline human doctor must also warn "Last signed in (cached 17h ago ... not live-checked)"
    const offlineDoctor = runCliSync(['doctor', '--offline'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.match(
      offlineDoctor,
      /!\s+Account\s+Last signed in \(cached 17h ago · 1 model, not live-checked\)/,
    );
    assert.doesNotMatch(offlineDoctor, /✓\s+Account\s+Signed in/);

    // 3. Running daemon with CDP connected whose live auth check says NOT signed in overrides stale SQLite cache!
    daemon = new PerplexityDaemon({ paths, version: '2.0.4' });
    await daemon.start();
    Object.defineProperty(daemon.perplexity, 'isCdpConnected', { get: () => true });
    daemon.perplexity.ensureTabForSession = async () => ({ cdpSessionId: 'cdp-auth' });
    daemon.perplexity.checkAccount = async () => ({
      signedIn: false,
      accountHash: null,
      status: 'signed_out',
    });

    const liveStatus = await runCliAsync(['status'], {
      PERPLEXITY_ACP_HOME: tmpDir,
      NO_COLOR: '1',
    });
    assert.match(liveStatus, /!\s+Account\s+Not signed in/);
    assert.doesNotMatch(liveStatus, /Last signed in/);
  } finally {
    await daemon?.stop({ stopBrowser: false });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug 9: version-skew detection restarts idle mismatched daemon, warns when busy, and formats Version skew row', async () => {
  const tmpDir = makeTempDir('pplx-bug9-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  let oldDaemon = null;
  try {
    // 1. Busy mismatched daemon (activePrompts > 0): client warns and preserves it
    oldDaemon = new PerplexityDaemon({ paths, version: '2.0.2' });
    await oldDaemon.start();
    oldDaemon.activePrompts.set('sess-busy', new AbortController());

    const warnings = [];
    const busyClient = new DaemonClient({
      paths,
      expectedVersion: '2.0.4',
      onVersionWarning: (msg) => warnings.push(msg),
    });
    await busyClient.connect({ autostart: true });
    assert.ok(busyClient.versionMismatch, 'Should record versionMismatch when daemon is busy');
    assert.equal(busyClient.versionMismatch.daemonVersion, '2.0.2');
    assert.equal(busyClient.versionMismatch.clientVersion, '2.0.4');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /2\.0\.2.*2\.0\.4/);
    busyClient.close();

    // 2. Idle mismatched daemon (activePrompts === 0): client shuts it down and autostarts new version
    // Use a wrapper script that scopes PERPLEXITY_ACP_HOME strictly to tmpDir so we never touch real user home!
    const isolatedCli = path.join(tmpDir, 'isolated-cli.mjs');
    fs.writeFileSync(
      isolatedCli,
      `import { pathToFileURL } from 'node:url';\nprocess.env.PERPLEXITY_ACP_HOME = ${JSON.stringify(tmpDir)};\ndelete process.env.XDG_RUNTIME_DIR;\ndelete process.env.PERPLEXITY_ACP_SOCKET;\nawait import(pathToFileURL(${JSON.stringify(CLI_PATH)}).href);\n`,
    );

    oldDaemon.activePrompts.clear();
    const restartClient = new DaemonClient({
      paths,
      expectedVersion: PKG_VERSION,
      cliEntryPath: isolatedCli,
    });
    const ping = await restartClient.call('ping', {}, { autostart: true });
    assert.equal(ping.version, PKG_VERSION, 'Client must restart idle older daemon on the new version');
    assert.notEqual(ping.pid, process.pid, 'Restarted daemon should be a fresh process');
    const stopped = await restartClient.shutdownAndWait({ stopBrowser: false, timeoutMs: 4000 });
    assert.equal(stopped, true);
    oldDaemon = null;

    // 3. Human status and doctor render clear Version skew rows
    const statusText = formatHumanStatus(
      {
        version: '2.0.4',
        daemonRunning: true,
        daemonPid: 4321,
        daemonVersion: '2.0.2',
        cdpConnected: false,
        openTabs: 0,
        chromiumInstalled: true,
        headless: true,
        signedIn: true,
        modelCount: 5,
      },
      createTheme(false),
    );
    assert.match(statusText, /!\s+Version skew\s+CLI v2\.0\.4, daemon v2\.0\.2/);

    const doctorText = formatHumanDoctor(
      {
        version: '2.0.2',
        platform: 'darwin-arm64',
        nodeVersion: 'v22.5.0',
        homeDir: tmpDir,
        chromium: {
          installed: true,
          executableExists: true,
          playwrightVersion: '1.65.1',
          manifestStale: false,
          manualLoginActive: false,
          runningCdpPid: null,
          headless: true,
        },
        daemon: { connected: true, pid: 4321, cdpConnected: false, openTabs: 0 },
        auth: { signedIn: true, accountPresent: true, errorKind: null },
        catalog: { count: 5, source: 'dom', ageSeconds: 10 },
        contract: null,
        recentEvents: [],
      },
      { theme: createTheme(false), cliVersion: '2.0.4' },
    );
    assert.match(doctorText, /!\s+Version skew\s+CLI v2\.0\.4, daemon v2\.0\.2/);
    assert.match(doctorText, /perplexity-acp stop/);
  } finally {
    await oldDaemon?.stop({ stopBrowser: false });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug 10 & 11: idle timer re-arms after disconnect during prompt; session_set_config fails fast while busy', async () => {
  const tmpDir = makeTempDir('pplx-bug10-11-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });
  const daemon = new PerplexityDaemon({
    paths,
    autostart: true,
    idleTimeoutMs: 60_000,
    version: '2.0.4',
  });
  await daemon.start();

  const clientA = new DaemonClient({ paths, checkVersion: false });
  const clientB = new DaemonClient({ paths, checkVersion: false });
  try {
    const now = Date.now();
    daemon.store.saveSession({
      sessionId: 'sess-10-11',
      cwd: tmpDir,
      webUrl: null,
      title: 'Test',
      accountHash: 'acct_1',
      modelId: 'sonar',
      thinking: 'auto',
      searchMode: 'web',
      citations: 'on',
      pending: null,
      history: [],
      usage: { turns: 0, estimatedTokens: 0 },
      createdAt: now,
      updatedAt: now,
      lastTabAccessedAt: now,
    });

    let releasePrompt = null;
    const promptStarted = new Promise((resolve) => {
      daemon.perplexity.submitAndStream = async () => {
        resolve();
        await new Promise((r) => {
          releasePrompt = r;
        });
        return { stopReason: 'end_turn', answer: 'done', citations: [] };
      };
    });

    // Start a long-running prompt on clientA
    const promptPromise = clientA
      .call('session_prompt', { sessionId: 'sess-10-11', prompt: 'hello' }, { autostart: false })
      .catch(() => null);
    await promptStarted;

    // Bug 11: session_set_config on clientB MUST fail fast (< 250ms) with busy instead of waiting for prompt
    const t0 = Date.now();
    await assert.rejects(
      () =>
        clientB.call(
          'session_set_config',
          { sessionId: 'sess-10-11', configId: 'model', value: 'gpt-4' },
          { autostart: false },
        ),
      (err) => err.kind === 'busy',
    );
    assert.ok(Date.now() - t0 < 250, 'session_set_config must fail fast while prompt is active');

    // Bug 10: Disconnect both clients while prompt is still running
    clientB.close();
    clientA.close();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(daemon.sockets.size, 0);
    assert.equal(daemon.idleTimer, null, 'Idle timer must not arm while prompt is active');

    // Finish the prompt -> outer finally MUST re-arm the idle timer!
    releasePrompt();
    await promptPromise;
    await new Promise((r) => setTimeout(r, 50));
    assert.notEqual(
      daemon.idleTimer,
      null,
      'Idle timer must be re-armed once active prompt completes with zero connected clients',
    );

    // Bug 11 follow-up: once prompt is done, session_set_config succeeds immediately
    const clientC = new DaemonClient({ paths, checkVersion: false });
    try {
      const updated = await clientC.call(
        'session_set_config',
        { sessionId: 'sess-10-11', configId: 'citations', value: 'off' },
        { autostart: false },
      );
      assert.equal(updated.session.citations, 'off');
    } finally {
      clientC.close();
    }
  } finally {
    clientA.close();
    clientB.close();
    await daemon.stop({ stopBrowser: false });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug 14: createDownloadProgressReporter never emits ANSI redraw sequences on TERM=dumb TTYs', () => {
  const chunks = [];
  const reporter = createDownloadProgressReporter({
    stream: { isTTY: true, write: (c) => chunks.push(c) },
    env: { TERM: 'dumb' },
  });
  for (const pct of [10, 25, 50, 75, 100]) {
    reporter.onLine(`Downloading ${pct}% of 180 MiB`);
  }
  reporter.finish(true, 'Managed Chromium installed');
  const out = chunks.join('');
  assert.equal(out.includes('\r\x1b[2K'), false, 'TERM=dumb TTY must not emit \\r\\x1b[2K');
  assert.equal(out.includes('\x1b['), false, 'TERM=dumb TTY must not emit ANSI escapes');
  assert.match(out, /25%/);
  assert.match(out, /100%/);
  assert.match(out, /Managed Chromium installed/);
});

test('Bug 15 & Hardening: StateStore preserves original error when ROLLBACK throws, supports readOnly, and sets 0600 mode', () => {
  const tmpDir = makeTempDir('pplx-bug15-');
  const dbPath = path.join(tmpDir, 'state.sqlite');
  let store = null;
  let roStore = null;
  try {
    store = new StateStore(dbPath);
    if (process.platform !== 'win32') {
      assert.equal(
        fs.statSync(dbPath).mode & 0o777,
        0o600,
        'state.sqlite should have 0600 permissions',
      );
    }

    const now = Date.now();
    store.saveSession({
      sessionId: 'sess-15',
      cwd: tmpDir,
      webUrl: null,
      title: 'Rollback Test',
      accountHash: null,
      modelId: 'sonar',
      thinking: 'auto',
      searchMode: 'web',
      citations: 'on',
      pending: null,
      history: [],
      usage: { turns: 0, estimatedTokens: 0 },
      createdAt: now,
      updatedAt: now,
      lastTabAccessedAt: now,
    });

    // Read-only open works for inspection
    roStore = new StateStore(dbPath, { readOnly: true });
    assert.equal(roStore.getSession('sess-15')?.title, 'Rollback Test');
    roStore.close();
    roStore = null;

    // Force an error inside a transaction where ROLLBACK also throws -> original error MUST be preserved!
    const origPrepare = store.db.prepare.bind(store.db);
    const origExec = store.db.exec.bind(store.db);
    store.db.prepare = () => {
      throw new Error('ORIGINAL_SQL_FAILURE');
    };
    store.db.exec = (sql) => {
      if (String(sql).toUpperCase().includes('ROLLBACK')) {
        throw new Error('SECONDARY_ROLLBACK_FAILURE');
      }
      return origExec(sql);
    };

    assert.throws(
      () => store.clearPending('sess-15'),
      (err) => err.message === 'ORIGINAL_SQL_FAILURE',
    );

    // Restore original methods before close
    store.db.prepare = origPrepare;
    store.db.exec = origExec;
    try {
      store.db.exec('ROLLBACK');
    } catch {
      // ignore
    }
  } finally {
    try {
      roStore?.close();
    } catch {
      // ignore
    }
    try {
      store?.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
