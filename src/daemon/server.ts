import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { resolveCatalogModel } from '../acp/config-options.js';
import { PersistentCdpClient } from '../browser/cdp.js';
import { checkDisplaySession, ChromiumManager } from '../browser/chromium.js';
import {
  inspectCookieStorePresence,
  inspectProfileCookiePolicy,
} from '../browser/profile-policy.js';
import {
  ensurePrivateDir,
  ensureSecureSocketDir,
  getRuntimePaths,
  verifySocketFileOwnership,
  type RuntimePaths,
} from '../config/paths.js';
import { accountCheckToAdapterError, PerplexityClient } from '../perplexity/client.js';
import { StateStore } from '../store/database.js';
import { RingLogger } from '../store/logger.js';
import { AdapterError, toPublicRpcResult } from '../types/errors.js';
import type {
  CatalogSnapshot,
  CitationStyle,
  DaemonRpcFrame,
  DaemonRpcRequest,
  DoctorDiagnostics,
  DoctorReport,
  PromptAttachment,
  SearchMode,
  SessionRecord,
  StreamEvent,
  ThinkingMode,
} from '../types/protocol.js';
import { PriorityQueue } from './queue.js';

export function buildDoctorDiagnostics(paths: RuntimePaths): DoctorDiagnostics {
  const cookiePolicy = inspectProfileCookiePolicy(paths.profileDir);
  const cookieStorePresence = inspectCookieStorePresence(paths.profileDir);
  return {
    displaySessionAvailable: checkDisplaySession(),
    cookiePolicy: {
      defaultSetting: cookiePolicy.defaultSetting,
      accountDefaultSetting: cookiePolicy.accountDefaultSetting,
      perplexityException: cookiePolicy.perplexityException,
      browserSigninAllowed: cookiePolicy.browserSigninAllowed,
      managedPolicyConflict: cookiePolicy.managedPolicyConflict,
    },
    cookieStorePresence: {
      fileExists: cookieStorePresence.fileExists,
      perplexityCookieCount: cookieStorePresence.perplexityCookieCount,
      persistentCount: cookieStorePresence.persistentCount,
    },
  };
}

export interface DaemonOptions {
  paths?: RuntimePaths;
  autostart?: boolean;
  idleTimeoutMs?: number;
  version?: string;
}

export interface LiveAuthSnapshot {
  signedIn: boolean;
  accountHash: string | null;
  errorKind: string | null;
  checkedAt: number;
}

export class PerplexityDaemon {
  private readonly paths: RuntimePaths;
  private readonly autostart: boolean;
  private readonly idleTimeoutMs: number;
  private readonly version: string;
  private readonly logger: RingLogger;
  private readonly store: StateStore;
  private readonly chromium: ChromiumManager;
  private readonly cdp: PersistentCdpClient;
  private readonly perplexity: PerplexityClient;
  private readonly queue = new PriorityQueue();
  private readonly activePrompts = new Map<string, AbortController>();
  private readonly sockets = new Set<net.Socket>();
  private lastLiveAuth: LiveAuthSnapshot | null = null;
  private server: net.Server | null = null;
  private createdLegacySymlink: string | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;
  private preparedShutdownPromise: Promise<void> | null = null;
  private finalizedShutdownPromise: Promise<void> | null = null;

  constructor(options: DaemonOptions = {}) {
    this.paths = options.paths ?? getRuntimePaths();
    this.autostart = Boolean(options.autostart);
    const envIdle = Number.parseInt(process.env.PERPLEXITY_ACP_IDLE_TIMEOUT_MS || '', 10);
    this.idleTimeoutMs =
      options.idleTimeoutMs ?? (Number.isFinite(envIdle) && envIdle >= 5000 ? envIdle : 10 * 60 * 1000);
    this.version = options.version ?? '2.0.7';

    ensurePrivateDir(this.paths.homeDir);
    this.logger = new RingLogger(this.paths.logPath);
    this.store = new StateStore(this.paths.dbPath, {
      legacySessionsDir: this.paths.legacySessionsDir,
      logger: this.logger,
    });
    this.chromium = new ChromiumManager(this.paths, this.logger);
    this.cdp = new PersistentCdpClient(this.logger);
    this.perplexity = new PerplexityClient({
      paths: this.paths,
      chromium: this.chromium,
      cdp: this.cdp,
      store: this.store,
      logger: this.logger,
    });
  }

  async start(): Promise<void> {
    if (process.platform !== 'win32') {
      ensureSecureSocketDir(this.paths.socketPath, {
        isOverride: this.paths.socketPathIsOverride,
      });
      await this.cleanStaleSocket();
      await this.checkLegacyDaemonRunning();
    }

    const server = net.createServer((socket) => this.handleConnection(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const prevUmask = process.platform !== 'win32' ? process.umask(0o077) : null;
      let umaskRestored = false;
      const restoreUmask = () => {
        if (!umaskRestored && prevUmask !== null) {
          umaskRestored = true;
          process.umask(prevUmask);
        }
      };

      const onError = (err: Error) => {
        restoreUmask();
        reject(err);
      };
      server.once('error', onError);
      try {
        server.listen(this.paths.socketPath, () => {
          server.removeListener('error', onError);
          restoreUmask();
          if (process.platform !== 'win32') {
            try {
              fs.chmodSync(this.paths.socketPath, 0o600);
            } catch {
              // ignore
            }
          }
          resolve();
        });
      } catch (err) {
        server.removeListener('error', onError);
        restoreUmask();
        reject(err);
      }
    });

    if (process.platform !== 'win32') {
      this.createLegacyCompatSymlink();
    }

    fs.writeFileSync(this.paths.daemonPidPath, String(process.pid), {
      encoding: 'utf8',
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(this.paths.daemonPidPath, 0o600);
      } catch {
        // ignore
      }
    }
    this.logger.info('daemon_started', {
      pid: process.pid,
      autostart: this.autostart,
      socketPath: this.paths.socketPath,
    });
    this.armIdleTimerIfNeeded();
  }

  /**
   * Phase 1 of shutdown: abort prompts, disconnect CDP, and synchronously stop Managed Chromium
   * so any caller awaiting the `shutdown` RPC knows Chromium + SingletonLock are already gone.
   */
  private async prepareShutdown(options?: { stopBrowser?: boolean }): Promise<void> {
    if (this.preparedShutdownPromise) {
      return await this.preparedShutdownPromise;
    }
    this.shuttingDown = true;
    this.clearIdleTimer();

    this.preparedShutdownPromise = (async () => {
      for (const [, controller] of this.activePrompts) {
        controller.abort();
      }
      this.activePrompts.clear();

      this.cdp.close();
      if (options?.stopBrowser !== false) {
        await this.chromium.stopCdp().catch(() => {});
      }
    })();

    return await this.preparedShutdownPromise;
  }

  /**
   * Phase 2 of shutdown: close sockets, stop listening, remove socket/pid files, close SQLite.
   */
  private async finalizeShutdown(): Promise<void> {
    if (this.finalizedShutdownPromise) {
      return await this.finalizedShutdownPromise;
    }
    this.finalizedShutdownPromise = (async () => {
      for (const sock of this.sockets) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      this.sockets.clear();

      if (this.server) {
        await new Promise<void>((resolve) => {
          this.server!.close(() => resolve());
        });
        this.server = null;
      }

      if (process.platform !== 'win32') {
        this.removeLegacyCompatSymlink();
        try {
          fs.rmSync(this.paths.socketPath, { force: true });
        } catch {
          // ignore
        }
      }
      try {
        fs.rmSync(this.paths.daemonPidPath, { force: true });
      } catch {
        // ignore
      }

      this.logger.info('daemon_stopped');
      this.store.close();
    })();

    return await this.finalizedShutdownPromise;
  }

  async stop(options?: { stopBrowser?: boolean }): Promise<void> {
    await this.prepareShutdown(options);
    await this.finalizeShutdown();
  }

  private async probeSocketAlive(socketPath: string): Promise<boolean> {
    return await new Promise<boolean>((resolve) => {
      const probe = net.createConnection(socketPath);
      const timer = setTimeout(() => {
        probe.destroy();
        resolve(false);
      }, 800);
      probe.once('connect', () => {
        clearTimeout(timer);
        probe.destroy();
        resolve(true);
      });
      probe.once('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
  }

  private async cleanStaleSocket(): Promise<void> {
    if (!verifySocketFileOwnership(this.paths.socketPath)) {
      return;
    }
    const alive = await this.probeSocketAlive(this.paths.socketPath);
    if (alive) {
      throw new AdapterError('busy', 'Perplexity ACP daemon is already running on this socket.');
    }
    fs.rmSync(this.paths.socketPath, { force: true });
  }

  /**
   * Prevents starting a second daemon while a pre-v2.0.5 daemon is already listening on the
   * legacy flat socket path, and cleans up stale user-owned legacy sockets.
   */
  private async checkLegacyDaemonRunning(): Promise<void> {
    const legacy = this.paths.legacySocketPath;
    if (!legacy || legacy === this.paths.socketPath || this.paths.socketPathIsOverride) {
      return;
    }
    let isRealOwnedSocket = false;
    try {
      isRealOwnedSocket = verifySocketFileOwnership(legacy);
    } catch {
      // Symlink, non-socket, or owned by another user — never connect to it.
      return;
    }
    if (!isRealOwnedSocket) {
      return;
    }
    const alive = await this.probeSocketAlive(legacy);
    if (alive) {
      throw new AdapterError(
        'busy',
        'A legacy Perplexity ACP daemon is already running on the legacy socket.',
      );
    }
    try {
      fs.rmSync(legacy, { force: true });
    } catch {
      // ignore
    }
  }

  /**
   * Best-effort compatibility symlink from the pre-v2.0.5 flat socket path to the 0600 socket
   * inside the 0700 per-user directory. Pre-v2.0.5 clients/daemons still in memory connect
   * through this symlink to our single 0600 socket (or see it alive and refuse to start a
   * duplicate daemon) without reintroducing a world-writable socket in /tmp.
   */
  private createLegacyCompatSymlink(): void {
    const legacy = this.paths.legacySocketPath;
    if (!legacy || legacy === this.paths.socketPath || this.paths.socketPathIsOverride) {
      return;
    }
    try {
      let canCreate = false;
      try {
        const st = fs.lstatSync(legacy);
        const ownedByUs = typeof process.getuid !== 'function' || st.uid === process.getuid();
        if (ownedByUs && (st.isSymbolicLink() || st.isSocket())) {
          fs.rmSync(legacy, { force: true });
          canCreate = true;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          canCreate = true;
        }
      }
      if (canCreate) {
        fs.symlinkSync(this.paths.socketPath, legacy);
        this.createdLegacySymlink = legacy;
      }
    } catch {
      // Best-effort only: never fail daemon startup if symlink creation is unavailable.
    }
  }

  private removeLegacyCompatSymlink(): void {
    const legacy = this.createdLegacySymlink;
    this.createdLegacySymlink = null;
    if (!legacy) {
      return;
    }
    try {
      const st = fs.lstatSync(legacy);
      const ownedByUs = typeof process.getuid !== 'function' || st.uid === process.getuid();
      if (ownedByUs && st.isSymbolicLink() && fs.readlinkSync(legacy) === this.paths.socketPath) {
        fs.rmSync(legacy, { force: true });
      }
    } catch {
      // ignore
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    this.clearIdleTimer();
    socket.setEncoding('utf8');

    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        void this.handleLine(socket, line);
      }
    });

    const cleanup = () => {
      this.sockets.delete(socket);
      this.armIdleTimerIfNeeded();
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private writeFrame(socket: net.Socket, frame: DaemonRpcFrame, onFlushed?: () => void): void {
    if (socket.destroyed || !socket.writable) {
      onFlushed?.();
      return;
    }
    try {
      socket.write(`${JSON.stringify(frame)}\n`, () => {
        onFlushed?.();
      });
    } catch {
      onFlushed?.();
    }
  }

  private async handleLine(socket: net.Socket, line: string): Promise<void> {
    let req: DaemonRpcRequest;
    try {
      req = JSON.parse(line) as DaemonRpcRequest;
      if (!req || typeof req.id !== 'string' || typeof req.method !== 'string') {
        return;
      }
    } catch {
      return;
    }

    try {
      const result = await this.dispatch(req, (event) => {
        this.writeFrame(socket, { id: req.id, type: 'event', event });
      });
      if (req.method === 'shutdown') {
        this.writeFrame(socket, { id: req.id, type: 'result', result: toPublicRpcResult(result) }, () => {
          void this.finalizeShutdown().then(() => {
            if (this.autostart) process.exit(0);
          });
        });
      } else {
        this.writeFrame(socket, { id: req.id, type: 'result', result: toPublicRpcResult(result) });
      }
    } catch (err) {
      const adapterErr = AdapterError.fromSerialized(err);
      const isExpectedManualLoginProbe =
        req.method === 'probe' &&
        adapterErr.kind === 'browser_unavailable' &&
        this.chromium.checkManualLoginActive();
      if (isExpectedManualLoginProbe) {
        this.logger.info('daemon_rpc_deferred', {
          method: req.method,
          kind: adapterErr.kind,
          reason: 'manual_login_active',
        });
      } else {
        this.logger.warn('daemon_rpc_error', {
          method: req.method,
          kind: adapterErr.kind,
          message: adapterErr.message,
        });
      }
      this.writeFrame(socket, {
        id: req.id,
        type: 'error',
        error: adapterErr.toJSON(),
      });
    }
  }

  private async dispatch(
    req: DaemonRpcRequest,
    emitEvent: (event: StreamEvent) => void,
  ): Promise<unknown> {
    const params = req.params || {};

    switch (req.method) {
      case 'ping': {
        const busyTasks = Math.max(this.activePrompts.size, this.queue.activeCount);
        return {
          ok: true,
          pid: process.pid,
          version: this.version,
          cdpConnected: this.perplexity.isCdpConnected,
          openTabs: this.perplexity.openTabCount,
          activePrompts: busyTasks,
          busy: busyTasks,
          queueSize: this.queue.size,
          queueRunning: this.queue.isBusy,
          connectedClients: this.getConnectedClientCount(),
          lastAuth: this.lastLiveAuth,
        };
      }

      case 'shutdown': {
        const stopBrowser = params.stopBrowser !== false;
        await this.prepareShutdown({ stopBrowser });
        return { ok: true, pid: process.pid };
      }

      case 'session_cancel': {
        const sessionId = String(params.sessionId || '');
        const controller = this.activePrompts.get(sessionId);
        if (controller) {
          controller.abort();
          this.logger.info('session_cancel_signaled', { sessionId });
          return { cancelled: true };
        }
        return { cancelled: false };
      }

      case 'session_list':
        return {
          sessions: this.store.listSessions().map((s) => ({
            sessionId: s.sessionId,
            cwd: s.cwd,
            title: s.title,
            webUrl: s.webUrl,
            updatedAt: new Date(s.updatedAt).toISOString(),
            turns: s.history.length,
            hasPending: Boolean(s.pending),
          })),
        };

      case 'probe':
        return await this.queue.enqueue(2, async () => {
          try {
            const res = await this.perplexity.passiveProbe();
            if (res.catalog.source === 'live' && res.accountHash) {
              this.lastLiveAuth = {
                signedIn: true,
                accountHash: res.accountHash,
                errorKind: null,
                checkedAt: Date.now(),
              };
            }
            return res;
          } catch (err) {
            const ae = AdapterError.fromSerialized(err);
            if (ae.kind === 'session_not_signed_in' || ae.kind === 'challenge_present') {
              this.lastLiveAuth = {
                signedIn: false,
                accountHash: null,
                errorKind: ae.kind,
                checkedAt: Date.now(),
              };
            }
            throw err;
          }
        });

      case 'auth':
        return await this.queue.enqueue(1, async () => {
          const tab = await this.perplexity.ensureTabForSession('__auth__', 'https://www.perplexity.ai/');
          const account = await this.perplexity.checkAccount(tab.cdpSessionId);
          if (!account.signedIn) {
            const authErr = accountCheckToAdapterError(account, this.chromium.isHeadlessEnabled());
            this.lastLiveAuth = {
              signedIn: false,
              accountHash: null,
              errorKind: authErr.kind,
              checkedAt: Date.now(),
            };
            throw authErr;
          }
          this.lastLiveAuth = {
            signedIn: true,
            accountHash: account.accountHash,
            errorKind: null,
            checkedAt: Date.now(),
          };
          const catalog = await this.perplexity.getModels({ cdpSessionId: tab.cdpSessionId });
          return {
            authenticated: true,
            accountHash: account.accountHash,
            catalog,
          };
        });

      case 'models':
        return await this.queue.enqueue(1, async () => {
          const forceRefresh = Boolean(params.forceRefresh);
          const catalog = await this.perplexity.getModels({ forceRefresh });
          return { catalog };
        });

      case 'usage':
        return await this.queue.enqueue(1, async () => {
          const quota = await this.perplexity.fetchUsage();
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : null;
          const session = sessionId ? this.store.getSession(sessionId) : null;
          return {
            quota,
            sessionUsage: session?.usage ?? null,
          };
        });

      case 'doctor':
        return await this.queue.enqueue(1, async () => {
          return await this.buildDoctorReport(Boolean(params.liveProbe));
        });

      case 'session_new':
        return await this.queue.enqueue(1, async () => {
          const cwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : process.cwd();
          const passive = Boolean(params.passive);

          let catalog: CatalogSnapshot;
          let accountHash: string | null = null;

          if (passive) {
            const probed = await this.perplexity.passiveProbe();
            catalog = probed.catalog;
            accountHash = probed.accountHash;
            const disposableId = `probe-${crypto.randomUUID()}`;
            return {
              sessionId: disposableId,
              session: null,
              catalog,
              disposable: true,
            };
          }

          const sessionId = crypto.randomUUID();
          const tab = await this.perplexity.ensureTabForSession(sessionId, 'https://www.perplexity.ai/');
          try {
            const account = await this.perplexity.checkAccount(tab.cdpSessionId);
            if (!account.signedIn) {
              const authErr = accountCheckToAdapterError(account, this.chromium.isHeadlessEnabled());
              this.lastLiveAuth = {
                signedIn: false,
                accountHash: null,
                errorKind: authErr.kind,
                checkedAt: Date.now(),
              };
              throw authErr;
            }
            this.lastLiveAuth = {
              signedIn: true,
              accountHash: account.accountHash,
              errorKind: null,
              checkedAt: Date.now(),
            };
            accountHash = account.accountHash;
            catalog = await this.perplexity.getModels({ cdpSessionId: tab.cdpSessionId });
          } catch (err) {
            await this.perplexity.releaseSessionTab(sessionId).catch(() => {});
            throw err;
          }
          const defaultModel = catalog.models[0];
          const anyToggleable = catalog.models.some((m) => m.thinking.toggleable);
          const now = Date.now();
          const session: SessionRecord = {
            sessionId,
            cwd,
            webUrl: null,
            title: null,
            accountHash,
            modelId: defaultModel?.id || 'best',
            thinking: anyToggleable
              ? defaultModel?.thinking.defaultOn
                ? 'on'
                : 'off'
              : 'auto',
            searchMode: 'search',
            citations: 'inline',
            pending: null,
            history: [],
            usage: { turns: 0, lastModelId: null, lastDisplayModel: null, lastCompletedAt: null },
            createdAt: now,
            updatedAt: now,
            lastTabAccessedAt: now,
          };
          this.store.saveSession(session);
          this.logger.info('session_created', { sessionId, modelId: session.modelId });
          return { sessionId, session, catalog, disposable: false };
        });

      case 'session_load':
        return await this.queue.enqueue(1, async () => {
          const sessionId = String(params.sessionId || '');
          const requestedCwd = typeof params.cwd === 'string' ? params.cwd : null;
          const existing = this.store.getSession(sessionId);
          if (!existing) {
            throw new AdapterError('not_found', `Session not found: ${sessionId}`);
          }

          // Never brick history if the project directory was moved/renamed; update cwd smoothly.
          let session = existing;
          let cwdMoved = false;
          if (requestedCwd && requestedCwd !== existing.cwd) {
            cwdMoved = true;
            session = { ...existing, cwd: requestedCwd, updatedAt: Date.now() };
            this.store.saveSession(session);
            this.logger.info('session_cwd_updated', { sessionId });
          }

          const cached = this.store.getCatalogCache();
          let catalog: CatalogSnapshot;
          if (session.pending) {
            // Skip live page gating when pending so `/recover` or `/abandon` stays reachable!
            catalog = await this.perplexity.getModels({ allowCacheOnly: true });
          } else {
            catalog =
              cached.snapshot && cached.fresh
                ? cached.snapshot
                : await this.perplexity.getModels({ allowCacheOnly: true });
          }

          return { session, catalog, cwdMoved };
        });

      case 'session_set_config': {
        const sessionId = String(params.sessionId || '');
        const configId = String(params.configId || '');
        const value = String(params.value || '');

        // Fail fast before enqueueing so callers don't wait for an entire turn only to get `busy`.
        if (this.activePrompts.has(sessionId)) {
          throw new AdapterError('busy', 'Cannot change session configuration while a turn is running.');
        }

        return await this.queue.enqueue(1, async () => {
          if (this.activePrompts.has(sessionId)) {
            throw new AdapterError('busy', 'Cannot change session configuration while a turn is running.');
          }

          const session = this.store.getSession(sessionId);
          if (!session) {
            throw new AdapterError('not_found', `Session not found: ${sessionId}`);
          }

          const catalog = await this.perplexity.getModels({ allowCacheOnly: true });
          const anyToggleable = catalog.models.some((m) => m.thinking.toggleable);
          const next = { ...session, updatedAt: Date.now() };

          if (configId === 'model') {
            // Support legacy `model::thinking=on|off` values and v0.8.0 slugged model IDs cleanly
            const [rawModelId, legacyThinking] = value.split('::thinking=');
            const found = resolveCatalogModel(catalog.models, rawModelId || '');
            if (!found) {
              throw new AdapterError('model_unavailable', `Model "${rawModelId}" is not in the current catalog.`);
            }
            next.modelId = found.id;
            if (legacyThinking === 'on' || legacyThinking === 'off') {
              next.thinking = anyToggleable ? legacyThinking : 'auto';
            } else if (!anyToggleable) {
              next.thinking = 'auto';
            } else if (next.thinking === 'auto') {
              next.thinking = found.thinking.defaultOn ? 'on' : 'off';
            }
          } else if (configId === 'thinking') {
            if (value !== 'on' && value !== 'off' && value !== 'auto') {
              throw new AdapterError('invalid_request', `Invalid thinking value: ${value}`);
            }
            next.thinking = anyToggleable
              ? value === 'auto'
                ? 'off'
                : (value as ThinkingMode)
              : 'auto';
          } else if (configId === 'search_mode') {
            if (value !== 'search' && value !== 'deep_research') {
              throw new AdapterError('invalid_request', `Invalid search_mode value: ${value}`);
            }
            next.searchMode = value as SearchMode;
          } else if (configId === 'citations') {
            if (value !== 'inline' && value !== 'footer' && value !== 'off') {
              throw new AdapterError('invalid_request', `Invalid citations value: ${value}`);
            }
            next.citations = value as CitationStyle;
          } else {
            throw new AdapterError('unsupported', `Unknown config option: ${configId}`);
          }

          this.store.saveSession(next);
          return { session: next, catalog };
        });
      }

      case 'session_prompt': {
        const sessionId = String(params.sessionId || '');
        const prompt = String(params.prompt || '');
        const attachments = Array.isArray(params.attachments)
          ? (params.attachments as PromptAttachment[])
          : [];

        if (this.activePrompts.has(sessionId)) {
          throw new AdapterError('busy', 'A prompt is already running on this session.');
        }

        const controller = new AbortController();
        this.activePrompts.set(sessionId, controller);

        try {
          return await this.queue.enqueue(1, async () => {
            try {
              const session = this.store.getSession(sessionId);
              if (!session) {
                throw new AdapterError('not_found', `Session not found: ${sessionId}`);
              }
              const res = await this.perplexity.submitAndStream(
                session,
                prompt,
                attachments,
                emitEvent,
                controller.signal,
              );
              return res;
            } finally {
              // Delete inside the queued callback before PriorityQueue.drain() starts the next task.
              this.activePrompts.delete(sessionId);
            }
          });
        } finally {
          this.activePrompts.delete(sessionId);
          this.armIdleTimerIfNeeded();
        }
      }

      case 'session_status': {
        const sessionId = String(params.sessionId || '');
        const session = this.store.getSession(sessionId);
        if (!session) {
          throw new AdapterError('not_found', `Session not found: ${sessionId}`);
        }
        const chromium = this.chromium.getStatus();
        const catalogCache = this.store.getCatalogCache();
        const totalPending = this.store.countPending();
        const activePrompt = this.activePrompts.has(sessionId);
        const activeOther = [...this.activePrompts.keys()].filter(
          (id) => id !== sessionId && Boolean(this.store.getSession(id)?.pending),
        ).length;
        const otherPendingCount = Math.max(0, totalPending - (session.pending ? 1 : 0) - activeOther);
        return {
          session,
          chromium,
          cdpConnected: this.perplexity.isCdpConnected,
          openTabs: this.perplexity.openTabCount,
          catalogAgeSeconds:
            catalogCache.ageMs !== null ? Math.round(catalogCache.ageMs / 1000) : null,
          activePrompt,
          otherPendingCount,
          otherActiveCount: activeOther,
        };
      }

      case 'session_recover':
        return await this.queue.enqueue(1, async () => {
          const sessionId = String(params.sessionId || '');
          const session = this.store.getSession(sessionId);
          if (!session) {
            throw new AdapterError('not_found', `Session not found: ${sessionId}`);
          }
          return await this.perplexity.recoverPending(session);
        });

      case 'session_sync':
        return await this.queue.enqueue(1, async () => {
          const sessionId = String(params.sessionId || '');
          const session = this.store.getSession(sessionId);
          if (!session) {
            throw new AdapterError('not_found', `Session not found: ${sessionId}`);
          }
          return await this.perplexity.syncSession(session);
        });

      case 'session_abandon':
        return await this.queue.enqueue(1, async () => {
          const sessionId = String(params.sessionId || '');
          const existing = this.store.getSession(sessionId);
          if (!existing) {
            throw new AdapterError('not_found', `Session not found: ${sessionId}`);
          }
          if (!existing.pending) {
            return { abandoned: false, session: existing, message: 'No pending turn to abandon.' };
          }
          const updated = this.store.clearPending(sessionId) || existing;
          this.logger.info('session_pending_abandoned', { sessionId });
          return {
            abandoned: true,
            session: updated,
            message: 'Cleared pending turn lock without resending. You can now continue or run `/sync`.',
          };
        });

      default:
        throw new AdapterError('unsupported', `Unsupported daemon method: ${String(req.method)}`);
    }
  }

  private async buildDoctorReport(
    liveProbe: boolean,
  ): Promise<
    DoctorReport & {
      auth: DoctorReport['auth'] & { liveChecked?: boolean };
      authCached?: boolean;
    }
  > {
    const chromium = this.chromium.getStatus();
    const cached = this.store.getCatalogCache();
    let signedIn = false;
    let accountPresent = Boolean(cached.snapshot?.accountHash);
    let errorKind: string | null = null;
    let contract = null;
    let authLiveChecked = false;

    if (liveProbe && chromium.installed && !chromium.manualLoginActive) {
      try {
        contract = await this.perplexity.probeDomContract();
        const tab = await this.perplexity.ensureTabForSession('__doctor__', 'https://www.perplexity.ai/');
        const account = await this.perplexity.checkAccount(tab.cdpSessionId);
        authLiveChecked = true;
        signedIn = account.signedIn;
        accountPresent = Boolean(account.accountHash);
        if (!account.signedIn) {
          errorKind = accountCheckToAdapterError(account, this.chromium.isHeadlessEnabled()).kind;
        }
        this.lastLiveAuth = {
          signedIn: account.signedIn,
          accountHash: account.accountHash,
          errorKind,
          checkedAt: Date.now(),
        };
      } catch (err) {
        const ae = AdapterError.fromSerialized(err);
        errorKind = ae.kind;
      }
    } else if (cached.snapshot?.accountHash) {
      signedIn = true;
    }

    const finalChromium = this.chromium.getStatus();
    const finalCached = this.store.getCatalogCache();
    const authCached = signedIn && !authLiveChecked;
    const now = Date.now();
    const pendingCount = this.store.countPending();
    const pendingOldest = this.store.listPendingSessions(5).map((entry) => ({
      sessionId: entry.sessionId,
      ageMinutes: Math.max(0, Math.round((now - entry.startedAt) / 60_000)),
      hasWebUrl: entry.hasWebUrl,
      hasBackendUuid: entry.hasBackendUuid,
    }));

    return {
      version: this.version,
      platform: `${process.platform}-${process.arch}`,
      nodeVersion: process.version,
      homeDir: this.paths.homeDir,
      chromium: {
        installed: finalChromium.installed,
        executableExists: finalChromium.executableExists,
        playwrightVersion: finalChromium.playwrightVersion,
        manifestStale: finalChromium.manifestStale,
        manualLoginActive: finalChromium.manualLoginActive,
        runningCdpPid: finalChromium.runningCdpPid,
        headless: finalChromium.headless,
      },
      daemon: {
        connected: true,
        pid: process.pid,
        cdpConnected: this.perplexity.isCdpConnected,
        openTabs: this.perplexity.openTabCount,
      },
      auth: {
        signedIn,
        accountPresent,
        errorKind,
        liveChecked: authLiveChecked,
      },
      ...(authCached ? { authCached: true } : {}),
      catalog: {
        count: finalCached.snapshot?.models.length ?? 0,
        source: finalCached.snapshot?.source ?? null,
        ageSeconds: finalCached.ageMs !== null ? Math.round(finalCached.ageMs / 1000) : null,
      },
      diagnostics: buildDoctorDiagnostics(this.paths),
      pending: {
        count: pendingCount,
        oldest: pendingOldest,
      },
      contract,
      recentEvents: this.logger.readRecent(20),
    };
  }

  private getConnectedClientCount(): number {
    let count = 0;
    for (const sock of this.sockets) {
      if (!sock.destroyed && !sock.closed) {
        count += 1;
      }
    }
    return count;
  }

  private armIdleTimerIfNeeded(): void {
    if (!this.autostart || this.shuttingDown) return;
    if (this.sockets.size > 0 || this.activePrompts.size > 0) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.sockets.size === 0 && this.activePrompts.size === 0) {
        this.logger.info('daemon_idle_shutdown', { idleTimeoutMs: this.idleTimeoutMs });
        void this.stop({ stopBrowser: true }).then(() => process.exit(0));
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}
