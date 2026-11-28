import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPidAlive } from '../browser/chromium.js';
import {
  getRuntimePaths,
  verifySecureSocketDir,
  verifySocketFileOwnership,
  type RuntimePaths,
} from '../config/paths.js';
import { AdapterError } from '../types/errors.js';
import type {
  DaemonMethod,
  DaemonRpcFrame,
  DaemonRpcRequest,
  StreamEvent,
} from '../types/protocol.js';

const require = createRequire(import.meta.url);

function getDefaultClientVersion(): string {
  try {
    const pkg = require('../../package.json') as { version?: string };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : '2.0.7';
  } catch {
    return '2.0.7';
  }
}

interface InFlightRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  onEvent?: (event: StreamEvent) => void;
  timer?: NodeJS.Timeout;
}

export interface DaemonPingInfo {
  ok?: boolean;
  pid?: number;
  version?: string;
  cdpConnected?: boolean;
  openTabs?: number;
  activePrompts?: number;
  busy?: number;
  queueSize?: number;
  queueRunning?: boolean;
  connectedClients?: number;
  lastAuth?: {
    signedIn: boolean;
    accountHash: string | null;
    errorKind: string | null;
    checkedAt: number;
  } | null;
}

export interface DaemonVersionMismatch {
  daemonVersion: string;
  clientVersion: string;
  activePrompts: number | null;
  connectedClients?: number | null;
  reason?: string;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(
  raw: string,
): { major: number; minor: number; patch: number; pre: string[] } | null {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number.parseInt(m[1]!, 10),
    minor: Number.parseInt(m[2]!, 10),
    patch: Number.parseInt(m[3]!, 10),
    pre: m[4] ? m[4].split('.') : [],
  };
}

/**
 * Compares two semver strings. Returns `1` if `a > b`, `-1` if `a < b`, `0` if equal,
 * or `null` if either string is not valid semver.
 */
export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia) ? Number.parseInt(ia, 10) : null;
    const nb = /^\d+$/.test(ib) ? Number.parseInt(ib, 10) : null;
    if (na !== null && nb !== null) return na > nb ? 1 : -1;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return ia > ib ? 1 : -1;
  }
  return 0;
}

export function getPingBusyCount(ping: DaemonPingInfo | null | undefined): number | null {
  if (!ping) return null;
  const hasBusy = typeof ping.busy === 'number' && Number.isFinite(ping.busy) && ping.busy >= 0;
  const hasActive =
    typeof ping.activePrompts === 'number' &&
    Number.isFinite(ping.activePrompts) &&
    ping.activePrompts >= 0;
  const hasQueueSize =
    typeof ping.queueSize === 'number' && Number.isFinite(ping.queueSize) && ping.queueSize >= 0;
  const hasQueueRunning = typeof ping.queueRunning === 'boolean';
  const hasQueue = hasQueueSize || hasQueueRunning;
  const queueBusy = (hasQueueRunning && ping.queueRunning ? 1 : 0) + (hasQueueSize ? ping.queueSize! : 0);

  if (!hasBusy && !hasActive && !hasQueue) {
    return null;
  }
  return Math.max(
    hasBusy ? ping.busy! : 0,
    hasActive ? ping.activePrompts! : 0,
    hasQueue ? queueBusy : 0,
  );
}

export function getPingConnectedClients(ping: DaemonPingInfo | null | undefined): number | null {
  if (!ping) return null;
  return typeof ping.connectedClients === 'number' &&
    Number.isFinite(ping.connectedClients) &&
    ping.connectedClients >= 0
    ? ping.connectedClients
    : null;
}

export interface DaemonClientOptions {
  paths?: RuntimePaths;
  cliEntryPath?: string;
  expectedVersion?: string;
  checkVersion?: boolean;
  onVersionWarning?: (message: string) => void;
}

export class DaemonClient {
  private readonly paths: RuntimePaths;
  private readonly cliEntryPath: string;
  private readonly expectedVersion: string;
  private readonly checkVersion: boolean;
  private readonly onVersionWarning: (message: string) => void;
  private socket: net.Socket | null = null;
  private connectedSocketPath: string | null = null;
  private buffer = '';
  private readonly inflight = new Map<string, InFlightRequest>();
  private connecting: Promise<void> | null = null;
  public versionMismatch: DaemonVersionMismatch | null = null;

  constructor(options?: DaemonClientOptions) {
    this.paths = options?.paths ?? getRuntimePaths();
    this.expectedVersion = options?.expectedVersion ?? getDefaultClientVersion();
    this.checkVersion = options?.checkVersion ?? true;
    this.onVersionWarning =
      options?.onVersionWarning ??
      ((msg: string) => {
        try {
          process.stderr.write(`${msg}\n`);
        } catch {
          // ignore
        }
      });
    if (options?.cliEntryPath) {
      this.cliEntryPath = options.cliEntryPath;
    } else {
      const thisDir = path.dirname(fileURLToPath(import.meta.url));
      this.cliEntryPath = path.resolve(thisDir, '../cli.js');
    }
  }

  async connect(options?: { autostart?: boolean; timeoutMs?: number }): Promise<void> {
    if (this.socket && !this.socket.destroyed) {
      return;
    }
    if (this.connecting) {
      return await this.connecting;
    }
    this.connecting = this.connectInternal(options?.autostart ?? true, options?.timeoutMs ?? 10_000);
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  close(): void {
    const sock = this.socket;
    this.socket = null;
    this.connectedSocketPath = null;
    if (sock) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.failAll(new AdapterError('browser_unavailable', 'Disconnected from Perplexity daemon.'));
  }

  async call<T = unknown>(
    method: DaemonMethod,
    params?: Record<string, unknown>,
    options?: { onEvent?: (event: StreamEvent) => void; autostart?: boolean; timeoutMs?: number },
  ): Promise<T> {
    await this.connect({ autostart: options?.autostart ?? true });
    return await this.sendRawRpc<T>(method, params, {
      onEvent: options?.onEvent,
      timeoutMs: options?.timeoutMs,
    });
  }

  /**
   * Requests a graceful daemon shutdown and waits until the daemon finishes closing its
   * browser, Unix socket, and (if out-of-process) exits cleanly.
   * Returns `true` if a running daemon was stopped, or `false` if none was running.
   */
  async shutdownAndWait(options?: {
    stopBrowser?: boolean;
    timeoutMs?: number;
  }): Promise<boolean> {
    const stopBrowser = options?.stopBrowser !== false;
    const timeoutMs = options?.timeoutMs ?? 6000;

    let res: { ok?: boolean; pid?: number };
    try {
      res = await this.call<{ ok?: boolean; pid?: number }>(
        'shutdown',
        { stopBrowser },
        { autostart: false, timeoutMs: Math.max(timeoutMs, 6000) },
      );
    } catch {
      this.close();
      return false;
    }

    const watchedSocket = this.connectedSocketPath || this.paths.socketPath;
    await this.waitForShutdownCompletion(watchedSocket, res?.pid, timeoutMs);
    return true;
  }

  private async waitForShutdownCompletion(
    watchedSocket: string,
    remotePidRaw: number | undefined,
    timeoutMs: number,
  ): Promise<void> {
    const sock = this.socket;
    if (sock && !sock.destroyed) {
      await new Promise<void>((resolve) => {
        const onClose = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          sock.off('close', onClose);
          resolve();
        }, Math.min(timeoutMs, 2000));
        sock.once('close', onClose);
      });
    }
    this.close();

    const deadline = Date.now() + timeoutMs;
    const remotePid =
      typeof remotePidRaw === 'number' && remotePidRaw !== process.pid ? remotePidRaw : null;
    while (Date.now() < deadline) {
      const socketGone = process.platform === 'win32' || !fs.existsSync(watchedSocket);
      const pidGone = remotePid === null || !isPidAlive(remotePid);
      if (socketGone && pidGone) {
        return;
      }
      await sleep(50);
    }
  }

  private async sendRawRpc<T = unknown>(
    method: DaemonMethod,
    params?: Record<string, unknown>,
    options?: { onEvent?: (event: StreamEvent) => void; timeoutMs?: number },
  ): Promise<T> {
    if (!this.socket || this.socket.destroyed) {
      throw new AdapterError('browser_unavailable', 'Not connected to Perplexity daemon.');
    }

    const id = crypto.randomUUID();
    const request: DaemonRpcRequest = { id, method, params };

    return await new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      if (options?.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          this.inflight.delete(id);
          reject(
            new AdapterError(
              'browser_unavailable',
              `Daemon RPC "${method}" timed out after ${options.timeoutMs}ms.`,
              { details: { reason: 'timeout' } },
            ),
          );
        }, options.timeoutMs);
      }

      this.inflight.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
        onEvent: options?.onEvent,
        timer,
      });
      try {
        this.socket!.write(`${JSON.stringify(request)}\n`);
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.inflight.delete(id);
        reject(
          new AdapterError('browser_unavailable', 'Failed to send request to Perplexity daemon.', {
            cause: err,
          }),
        );
      }
    });
  }

  private async tryConnectPrimarySocketDetailed(): Promise<
    | { status: 'connected'; socket: net.Socket }
    | { status: 'absent'; code?: string }
    | { status: 'timeout'; message: string }
    | { status: 'error'; code?: string; message: string }
  > {
    if (process.platform !== 'win32') {
      if (!this.paths.socketPathIsOverride) {
        // Refuse insecure socket directories (symlink, wrong owner, group/other perms),
        // auto-tightening a real, user-owned managed `pplx-acp-<uid>` dir if needed.
        const dirExists = verifySecureSocketDir(path.dirname(this.paths.socketPath), {
          allowMissing: true,
          repairManaged: true,
        });
        if (!dirExists) {
          return { status: 'absent', code: 'ENOENT' };
        }
      }
      if (
        !verifySocketFileOwnership(this.paths.socketPath, {
          requirePrivateMode: true,
        })
      ) {
        return { status: 'absent', code: 'ENOENT' };
      }
    }
    const outcome = await this.tryConnectOnceDetailed(this.paths.socketPath);
    if (outcome.status === 'security') {
      throw new AdapterError(
        'browser_unavailable',
        `Refusing to connect to untrusted daemon socket ${this.paths.socketPath}: ${outcome.message}`,
        { details: { reason: 'socket_security', code: outcome.code } },
      );
    }
    return outcome;
  }

  private async tryConnectPrimarySocket(): Promise<net.Socket | null> {
    const outcome = await this.tryConnectPrimarySocketDetailed();
    return outcome.status === 'connected' ? outcome.socket : null;
  }

  private async connectExistingSocket(): Promise<
    | { status: 'connected'; sock: net.Socket; socketPath: string; viaLegacy: boolean }
    | { status: 'absent' }
    | { status: 'failed'; reason: 'timeout' | 'socket_security' | 'connect_error'; message: string }
  > {
    const primary = await this.tryConnectPrimarySocketDetailed();
    if (primary.status === 'connected') {
      return {
        status: 'connected',
        sock: primary.socket,
        socketPath: this.paths.socketPath,
        viaLegacy: false,
      };
    }

    let failure: {
      reason: 'timeout' | 'socket_security' | 'connect_error';
      message: string;
    } | null = null;
    if (primary.status === 'timeout') {
      failure = { reason: 'timeout', message: primary.message };
    } else if (primary.status === 'error') {
      failure = { reason: 'connect_error', message: primary.message };
    }

    if (process.platform !== 'win32') {
      // Fallback for upgrades: detect an older daemon still listening on the pre-v2.0.5
      // flat socket path, only if lstat verifies it is a real socket owned by our UID.
      const legacy = this.paths.legacySocketPath;
      if (legacy && legacy !== this.paths.socketPath) {
        let legacyValid = false;
        try {
          legacyValid = verifySocketFileOwnership(legacy);
        } catch {
          legacyValid = false;
        }
        if (legacyValid) {
          const legacyOutcome = await this.tryConnectOnceDetailed(legacy);
          if (legacyOutcome.status === 'connected') {
            return {
              status: 'connected',
              sock: legacyOutcome.socket,
              socketPath: legacy,
              viaLegacy: true,
            };
          }
          if (!failure) {
            if (legacyOutcome.status === 'timeout') {
              failure = { reason: 'timeout', message: legacyOutcome.message };
            } else if (legacyOutcome.status === 'security') {
              failure = { reason: 'socket_security', message: legacyOutcome.message };
            } else if (legacyOutcome.status === 'error') {
              failure = { reason: 'connect_error', message: legacyOutcome.message };
            }
          }
        }
      }
    }

    if (failure) {
      return { status: 'failed', reason: failure.reason, message: failure.message };
    }
    return { status: 'absent' };
  }

  private async connectInternal(autostart: boolean, timeoutMs: number): Promise<void> {
    this.versionMismatch = null;

    const existing = await this.connectExistingSocket();
    if (existing.status === 'connected') {
      this.attachSocket(existing.sock, existing.socketPath);

      if (autostart && this.checkVersion) {
        let ping: DaemonPingInfo | null = null;
        try {
          ping = await this.sendRawRpc<DaemonPingInfo>('ping', {}, { timeoutMs: 2500 });
        } catch {
          ping = null;
        }

        if (!ping) {
          // Treat a failed/null ping as unknown/busy — never kill a running daemon blindly.
          this.versionMismatch = {
            daemonVersion: 'unknown',
            clientVersion: this.expectedVersion,
            activePrompts: null,
            connectedClients: null,
            reason: 'ping_failed',
          };
          this.onVersionWarning(
            `[perplexity-acp] Warning: could not verify running daemon version or activity (ping failed); keeping existing daemon — run \`perplexity-acp stop\` to restart it.`,
          );
          return;
        }

        const daemonVersion =
          typeof ping.version === 'string' && ping.version.trim() ? ping.version.trim() : null;
        const semverCmp = daemonVersion ? compareSemver(this.expectedVersion, daemonVersion) : null;

        // Same version on the current socket — nothing to migrate or restart.
        if ((semverCmp === 0 || daemonVersion === this.expectedVersion) && !existing.viaLegacy) {
          return;
        }

        const busyCount = getPingBusyCount(ping);
        const connectedClients = getPingConnectedClients(ping);

        // Daemon is strictly newer than this client: reuse it and warn (never ping-pong kill).
        if (semverCmp !== null && semverCmp < 0) {
          this.versionMismatch = {
            daemonVersion: daemonVersion!,
            clientVersion: this.expectedVersion,
            activePrompts: busyCount,
            connectedClients,
            reason: 'daemon_newer',
          };
          this.onVersionWarning(
            `[perplexity-acp] Warning: running daemon v${daemonVersion} is newer than CLI v${this.expectedVersion}; reusing running daemon — run \`perplexity-acp stop\` to switch versions.`,
          );
          return;
        }

        // Unparseable or missing daemon version: cannot prove client is newer — reuse and warn.
        if (semverCmp === null) {
          this.versionMismatch = {
            daemonVersion: daemonVersion || 'unknown',
            clientVersion: this.expectedVersion,
            activePrompts: busyCount,
            connectedClients,
            reason: 'unknown_version',
          };
          this.onVersionWarning(
            `[perplexity-acp] Warning: running daemon v${daemonVersion || 'unknown'} differs from CLI v${this.expectedVersion}; keeping existing daemon — run \`perplexity-acp stop\` to finish upgrading.`,
          );
          return;
        }

        // Client is strictly newer (semverCmp > 0) or migrating a same-version legacy socket.
        // Auto-restart ONLY if the daemon explicitly reports 0 busy tasks AND this client is
        // the sole connected client (connectedClients === 1). Missing/non-numeric counts (e.g.
        // pre-v2.0.5 daemons) are treated as unknown/busy so we never kill an active answer.
        if (busyCount === 0 && connectedClients === 1) {
          let shutdownPid = ping.pid;
          try {
            const res = await this.sendRawRpc<{ ok?: boolean; pid?: number }>(
              'shutdown',
              { stopBrowser: true },
              { timeoutMs: 6000 },
            );
            if (typeof res?.pid === 'number') {
              shutdownPid = res.pid;
            }
          } catch {
            // ignore shutdown error and proceed to close + respawn
          }
          await this.waitForShutdownCompletion(existing.socketPath, shutdownPid, 6000);
        } else {
          let detail: string;
          let reason: string;
          if (busyCount === null) {
            detail = 'activity unknown / legacy daemon';
            reason = 'unknown_activity';
          } else if (busyCount > 0) {
            detail = `${busyCount} active task${busyCount === 1 ? '' : 's'}`;
            reason = 'daemon_busy';
          } else if (connectedClients === null) {
            detail = 'connected client count unknown';
            reason = 'unknown_clients';
          } else {
            detail = `${connectedClients} connected clients`;
            reason = 'other_clients_connected';
          }

          this.versionMismatch = {
            daemonVersion: daemonVersion || 'unknown',
            clientVersion: this.expectedVersion,
            activePrompts: busyCount,
            connectedClients,
            reason,
          };
          this.onVersionWarning(
            `[perplexity-acp] Warning: running daemon v${daemonVersion || 'unknown'} differs from CLI v${this.expectedVersion} (${detail}); keeping existing daemon — run \`perplexity-acp stop\` to finish upgrading.`,
          );
          return;
        }
      } else {
        return;
      }
    }

    if (!autostart) {
      if (existing.status === 'failed') {
        throw new AdapterError('browser_unavailable', existing.message, {
          details: { reason: existing.reason },
        });
      }
      throw new AdapterError('browser_unavailable', 'Perplexity daemon is not running.', {
        details: { reason: 'not_running' },
      });
    }

    // Auto-spawn detached background daemon on demand
    const child = spawn(process.execPath, [this.cliEntryPath, 'daemon', '--autostart'], {
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    let spawnError: Error | null = null;
    child.once('error', (err) => {
      spawnError = err;
    });
    child.unref();

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new AdapterError(
          'browser_unavailable',
          `Failed to start Perplexity local daemon: ${(spawnError as Error).message}`,
          { cause: spawnError },
        );
      }

      const sock = await this.tryConnectPrimarySocket();
      if (sock) {
        this.attachSocket(sock, this.paths.socketPath);
        return;
      }

      if (child.exitCode !== null || child.signalCode !== null) {
        // One last attempt in case another daemon raced and won the socket (gated by same security checks)
        const lastChanceSock = await this.tryConnectPrimarySocket();
        if (lastChanceSock) {
          this.attachSocket(lastChanceSock, this.paths.socketPath);
          return;
        }
        const detail = child.signalCode
          ? `signal ${child.signalCode}`
          : `exit code ${child.exitCode}`;
        throw new AdapterError(
          'browser_unavailable',
          `Perplexity local daemon exited during startup (${detail}).`,
        );
      }

      await sleep(100);
    }

    if (spawnError) {
      throw new AdapterError(
        'browser_unavailable',
        `Failed to start Perplexity local daemon: ${(spawnError as Error).message}`,
        { cause: spawnError },
      );
    }

    throw new AdapterError(
      'browser_unavailable',
      'Timed out waiting for Perplexity local daemon to start.',
    );
  }

  private tryConnectOnceDetailed(socketPath: string): Promise<
    | { status: 'connected'; socket: net.Socket }
    | { status: 'absent'; code?: string }
    | { status: 'timeout'; message: string }
    | { status: 'security'; code?: string; message: string }
    | { status: 'error'; code?: string; message: string }
  > {
    return new Promise((resolve) => {
      const sock = net.createConnection(socketPath);
      const timer = setTimeout(() => {
        sock.destroy();
        resolve({
          status: 'timeout',
          message: `Timed out connecting to daemon socket ${socketPath}.`,
        });
      }, 1000);
      sock.once('connect', () => {
        clearTimeout(timer);
        resolve({ status: 'connected', socket: sock });
      });
      sock.once('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        sock.destroy();
        const code = err?.code;
        if (code === 'ENOENT' || code === 'ECONNREFUSED') {
          resolve({ status: 'absent', code });
        } else if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTSOCK') {
          resolve({
            status: 'security',
            code,
            message: err?.message || `Socket access rejected (${code})`,
          });
        } else if (code === 'ETIMEDOUT') {
          resolve({
            status: 'timeout',
            message: err?.message || `Timed out connecting to daemon socket ${socketPath}.`,
          });
        } else {
          resolve({
            status: 'error',
            code,
            message: err?.message || `Failed to connect to daemon socket ${socketPath}.`,
          });
        }
      });
    });
  }

  private attachSocket(sock: net.Socket, socketPath: string): void {
    this.socket = sock;
    this.connectedSocketPath = socketPath;
    this.buffer = '';
    sock.setEncoding('utf8');

    sock.on('data', (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        this.handleFrame(line);
      }
    });

    const onEnd = () => {
      if (this.socket === sock) {
        this.socket = null;
        this.connectedSocketPath = null;
        this.failAll(
          new AdapterError('browser_unavailable', 'Perplexity daemon connection closed.', {
            details: { reason: 'connection_closed' },
          }),
        );
      }
    };
    sock.on('close', onEnd);
    sock.on('error', onEnd);
  }

  private handleFrame(line: string): void {
    let frame: DaemonRpcFrame;
    try {
      frame = JSON.parse(line) as DaemonRpcFrame;
    } catch {
      return;
    }
    const req = this.inflight.get(frame.id);
    if (!req) return;

    if (frame.type === 'event') {
      try {
        req.onEvent?.(frame.event);
      } catch {
        // ignore observer errors
      }
      return;
    }

    this.inflight.delete(frame.id);
    if (req.timer) {
      clearTimeout(req.timer);
    }
    if (frame.type === 'result') {
      req.resolve(frame.result);
    } else if (frame.type === 'error') {
      req.reject(AdapterError.fromSerialized(frame.error));
    }
  }

  private failAll(err: Error): void {
    for (const [, req] of this.inflight) {
      if (req.timer) {
        clearTimeout(req.timer);
      }
      req.reject(err);
    }
    this.inflight.clear();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
