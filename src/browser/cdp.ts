import type { RingLogger } from '../store/logger.js';
import { AdapterError } from '../types/errors.js';

export interface CdpTargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached?: boolean;
}

export interface CdpEventMessage {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

type EventListener = (params: Record<string, unknown>, sessionId?: string) => void;

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

/**
 * Persistent single-WebSocket CDP client using Node 22+ native WebSocket.
 *
 * - Replaces per-call subprocess spawning (`chrome-cdp.mjs`) with ONE persistent
 *   browser-level WebSocket multiplexed via flattened `sessionId`.
 * - Includes 15-second heartbeat ping (`Browser.getVersion`) for macOS sleep/wake
 *   resilience.
 * - Uses structured `Runtime.callFunctionOn` (zero string-template `.replace()`).
 */
export class PersistentCdpClient {
  private ws: WebSocket | null = null;
  private connectingWs: WebSocket | null = null;
  private cancelConnecting: (() => void) | null = null;
  private connectGeneration = 0;
  private wsUrl: string | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly listeners = new Map<string, Set<EventListener>>();
  private readonly onDisconnectListeners = new Set<() => void>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly logger?: RingLogger;

  constructor(logger?: RingLogger) {
    this.logger = logger;
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  async connect(wsUrl: string, timeoutMs = 10_000): Promise<void> {
    if (this.isConnected && this.wsUrl === wsUrl) {
      return;
    }
    this.close();
    this.wsUrl = wsUrl;
    const gen = ++this.connectGeneration;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl);
      this.connectingWs = ws;

      const cleanupConnecting = () => {
        if (this.connectingWs === ws) {
          this.connectingWs = null;
          this.cancelConnecting = null;
        }
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupConnecting();
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(err);
      };

      const timer = setTimeout(() => {
        fail(new AdapterError('browser_unavailable', 'Timed out connecting to Chromium CDP WebSocket.'));
      }, timeoutMs);

      this.cancelConnecting = () => {
        fail(new AdapterError('browser_unavailable', 'CDP connection closed.'));
      };

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        if (settled || gen !== this.connectGeneration || this.connectingWs !== ws) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        settled = true;
        cleanupConnecting();
        this.ws = ws;
        this.startHeartbeat();
        this.logger?.info('cdp_connected');
        resolve();
      });

      ws.addEventListener('error', () => {
        if (!settled) {
          fail(new AdapterError('browser_unavailable', 'Failed to connect to Chromium CDP WebSocket.'));
        }
      });

      ws.addEventListener('message', (event) => {
        if (this.ws === ws) {
          this.handleRawMessage(String(event.data));
        }
      });

      ws.addEventListener('close', () => {
        clearTimeout(timer);
        if (!settled) {
          fail(new AdapterError('browser_unavailable', 'CDP WebSocket closed before handshake completed.'));
          return;
        }
        if (this.ws === ws) {
          this.handleDisconnect('websocket_closed');
        }
      });
    });
  }

  close(): void {
    this.connectGeneration += 1;
    const cancel = this.cancelConnecting;
    this.cancelConnecting = null;
    if (cancel) {
      cancel();
    }
    const connecting = this.connectingWs;
    this.connectingWs = null;
    if (connecting) {
      try {
        connecting.close();
      } catch {
        // ignore
      }
    }

    this.stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.rejectAllPending(new AdapterError('browser_unavailable', 'CDP connection closed.'));
  }

  on(method: string, listener: EventListener): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  onDisconnect(listener: () => void): () => void {
    this.onDisconnectListeners.add(listener);
    return () => {
      this.onDisconnectListeners.delete(listener);
    };
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
    options?: { sessionId?: string; timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    if (!this.isConnected || !this.ws) {
      throw new AdapterError('browser_unavailable', `CDP is not connected (method: ${method}).`);
    }

    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (options?.sessionId) {
      payload.sessionId = options.sessionId;
    }

    const timeoutMs = options?.timeoutMs ?? 20_000;
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new AdapterError('page_not_ready', `CDP call timed out after ${timeoutMs}ms (${method}).`),
        );
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws!.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new AdapterError('browser_unavailable', `Failed to send CDP command (${method}).`, {
            cause: err,
          }),
        );
      }
    });
  }

  async getPageTargets(): Promise<CdpTargetInfo[]> {
    const res = await this.send('Target.getTargets');
    const infos = Array.isArray(res.targetInfos) ? (res.targetInfos as CdpTargetInfo[]) : [];
    return infos.filter((t) => t.type === 'page');
  }

  async createTarget(url: string): Promise<string> {
    const res = await this.send('Target.createTarget', { url });
    const targetId = res.targetId;
    if (typeof targetId !== 'string' || !targetId) {
      throw new AdapterError('browser_unavailable', 'Chromium failed to create a new page tab.');
    }
    return targetId;
  }

  async closeTarget(targetId: string): Promise<void> {
    try {
      await this.send('Target.closeTarget', { targetId }, { timeoutMs: 5000 });
    } catch {
      // Target may already be closed.
    }
  }

  async attachToTarget(targetId: string): Promise<string> {
    const res = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = res.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new AdapterError('browser_unavailable', 'Chromium failed to attach to target tab.');
    }
    return sessionId;
  }

  async detachFromTarget(sessionId: string): Promise<void> {
    try {
      await this.send('Target.detachFromTarget', { sessionId }, { timeoutMs: 3000 });
    } catch {
      // ignore
    }
  }

  /**
   * Safely invoke a JavaScript function inside the target page by passing all
   * arguments as structured CDP JSON values via `Runtime.callFunctionOn` —
   * completely immune to string-interpolation or template-replacement injection.
   */
  async callFunction<T = unknown>(
    sessionId: string,
    functionDeclaration: string,
    args: unknown[] = [],
    options?: { awaitPromise?: boolean; timeoutMs?: number },
  ): Promise<T> {
    const globalRef = await this.send(
      'Runtime.evaluate',
      {
        expression: 'globalThis',
        returnByValue: false,
      },
      { sessionId, timeoutMs: 5000 },
    );
    const objectId = (globalRef.result as { objectId?: string } | undefined)?.objectId;
    if (!objectId) {
      throw new AdapterError('page_not_ready', 'Could not obtain page global execution context.');
    }

    const res = await this.send(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration,
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
        awaitPromise: options?.awaitPromise ?? true,
      },
      { sessionId, timeoutMs: options?.timeoutMs ?? 25_000 },
    );

    const exceptionDetails = res.exceptionDetails as
      | {
          text?: string;
          exception?: {
            description?: string;
            value?: unknown;
          };
        }
      | undefined;

    if (exceptionDetails) {
      const desc =
        exceptionDetails.exception?.description ||
        exceptionDetails.text ||
        'In-page script threw an exception.';
      // Preserve structured error codes encoded as `KIND::message` by page helpers!
      const structuredMatch = desc.match(/Error:\s*([a-z_]+)::(.+?)(?:\n|$)/);
      if (structuredMatch) {
        const [, rawKind, rawMsg] = structuredMatch;
        throw AdapterError.fromSerialized({
          kind: rawKind,
          message: rawMsg?.trim() || desc,
        });
      }
      throw new AdapterError('page_not_ready', desc.split('\n')[0] || desc);
    }

    const resultObj = res.result as { value?: T } | undefined;
    return resultObj?.value as T;
  }

  /**
   * Upload local files/images to an `<input type="file">` element using native CDP.
   */
  async setFileInputFiles(
    sessionId: string,
    selectorList: readonly string[],
    filePaths: string[],
  ): Promise<boolean> {
    await this.send('DOM.enable', {}, { sessionId });
    const doc = await this.send('DOM.getDocument', { depth: 0 }, { sessionId });
    const rootNodeId = (doc.root as { nodeId?: number } | undefined)?.nodeId;
    if (!rootNodeId) {
      return false;
    }

    for (const selector of selectorList) {
      try {
        const q = await this.send(
          'DOM.querySelector',
          { nodeId: rootNodeId, selector },
          { sessionId, timeoutMs: 4000 },
        );
        const nodeId = q.nodeId as number | undefined;
        if (nodeId && nodeId > 0) {
          await this.send(
            'DOM.setFileInputFiles',
            { nodeId, files: filePaths },
            { sessionId, timeoutMs: 10_000 },
          );
          return true;
        }
      } catch {
        // try next fallback selector
      }
    }
    return false;
  }

  private handleRawMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);

      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { message?: string; code?: number };
        pending.reject(
          new AdapterError(
            'page_not_ready',
            `CDP ${pending.method} failed: ${errObj.message || 'unknown error'}`,
          ),
        );
      } else {
        pending.resolve((msg.result as Record<string, unknown>) || {});
      }
      return;
    }

    if (typeof msg.method === 'string') {
      const listeners = this.listeners.get(msg.method);
      if (listeners && listeners.size > 0) {
        const params = (msg.params as Record<string, unknown>) || {};
        const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
        for (const fn of listeners) {
          try {
            fn(params, sessionId);
          } catch (err) {
            this.logger?.warn('cdp_event_handler_error', {
              method: msg.method,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.isConnected) return;
      const ws = this.ws;
      if (!ws) return;
      this.send('Browser.getVersion', {}, { timeoutMs: 5000 }).catch(() => {
        if (this.ws !== ws) return;
        this.logger?.warn('cdp_heartbeat_failed');
        this.handleDisconnect('heartbeat_failed');
      });
    }, 15_000);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private handleDisconnect(reason: string): void {
    this.stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.logger?.warn('cdp_disconnected', { reason });
    this.rejectAllPending(new AdapterError('browser_unavailable', `CDP disconnected (${reason}).`));
    for (const fn of this.onDisconnectListeners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }
}
