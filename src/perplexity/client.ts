import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PersistentCdpClient } from '../browser/cdp.js';
import type { ChromiumManager } from '../browser/chromium.js';
import { getOrCreateAccountSalt, hashAccountId, type RuntimePaths } from '../config/paths.js';
import { MAX_CHECKPOINT_BYTES, serializeSafeCheckpoint, type StateStore } from '../store/database.js';
import type { RingLogger } from '../store/logger.js';
import { AdapterError } from '../types/errors.js';
import type {
  CatalogSnapshot,
  CitationSource,
  ContractProbeResult,
  GeneratedFileRef,
  HistoryTurn,
  ModelOption,
  PendingTurn,
  PromptAttachment,
  SearchMode,
  SessionRecord,
  StreamEvent,
  ThinkingMode,
  UsageQuotaSnapshot,
} from '../types/protocol.js';
import {
  answersRoughlyMatch,
  normalizeAnswerTokens,
  formatAnswerWithCitations,
  hashPrompt,
  normalizeWhitespace,
  compareAnswerTokens,
  promptsMatch,
} from './citations.js';
import {
  BLOCKER_PATTERNS,
  DOM_SELECTORS,
  ENDPOINTS,
  isAllowedPerplexityUrl,
  isNewChatUrl,
  PERPLEXITY_ORIGIN,
} from './selectors.js';
import {
  ACP_BINDING_NAME,
  buildFetchBridgeScript,
  extractGeneratedFilesFromMarkdown,
  mergeGeneratedFiles,
  SseAccumulator,
  USER_UPLOAD_URL_RE,
  type BridgeRawEvent,
} from './sse-bridge.js';
import { stripSignedAnswerUrls, stripSignedSourceUrls, stripSignedUrl } from './signed-urls.js';
export { stripSignedAnswerUrls, stripSignedSourceUrls } from './signed-urls.js';

export type AccountCheckStatus =
  | 'signed_in'
  | 'signed_out'
  | 'challenge'
  | 'rate_limited'
  | 'network_error';

export interface AccountCheckResult {
  signedIn: boolean;
  status: AccountCheckStatus;
  httpStatus: number | null;
  isJson: boolean;
  cfMitigated: boolean;
  accountHash: string | null;
}

export interface RawAuthFetchResponse {
  networkError: boolean;
  httpStatus: number | null;
  contentType: string;
  cfMitigated: boolean;
  isJson: boolean;
  userId: string | null;
  bodyHasChallenge?: boolean;
}

export function classifyAuthResponse(
  raw: RawAuthFetchResponse,
): Omit<AccountCheckResult, 'accountHash'> & { userId: string | null } {
  if (raw.networkError || raw.httpStatus === null) {
    return {
      signedIn: false,
      status: 'network_error',
      httpStatus: null,
      isJson: false,
      cfMitigated: false,
      userId: null,
    };
  }

  if (raw.httpStatus === 429) {
    return {
      signedIn: false,
      status: 'rate_limited',
      httpStatus: 429,
      isJson: raw.isJson,
      cfMitigated: raw.cfMitigated,
      userId: null,
    };
  }

  const isChallengeStatus = raw.httpStatus === 403 || raw.httpStatus === 503;
  if (raw.cfMitigated || (isChallengeStatus && (!raw.isJson || Boolean(raw.bodyHasChallenge)))) {
    return {
      signedIn: false,
      status: 'challenge',
      httpStatus: raw.httpStatus,
      isJson: raw.isJson,
      cfMitigated: raw.cfMitigated,
      userId: null,
    };
  }

  if (raw.httpStatus >= 200 && raw.httpStatus < 300 && raw.isJson && raw.userId) {
    return {
      signedIn: true,
      status: 'signed_in',
      httpStatus: raw.httpStatus,
      isJson: true,
      cfMitigated: false,
      userId: raw.userId,
    };
  }

  return {
    signedIn: false,
    status: 'signed_out',
    httpStatus: raw.httpStatus,
    isJson: raw.isJson,
    cfMitigated: raw.cfMitigated,
    userId: null,
  };
}

export function accountCheckToAdapterError(
  account: AccountCheckResult,
  headless: boolean,
): AdapterError {
  switch (account.status) {
    case 'challenge':
      return new AdapterError(
        'challenge_present',
        headless
          ? 'Cloudflare security check blocked Perplexity in headless mode. Run `perplexity-acp login` to clear it in a visible window, or switch back with `perplexity-acp config headless off`.'
          : 'Cloudflare security check is blocking Perplexity. Run `perplexity-acp login` to complete the verification in the visible browser window.',
        {
          details: {
            httpStatus: account.httpStatus,
            cfMitigated: account.cfMitigated,
          },
        },
      );
    case 'rate_limited':
      return new AdapterError(
        'usage_limited',
        'Perplexity temporarily rate-limited authentication checks (HTTP 429). Wait a minute and retry.',
        {
          retryable: true,
          details: { httpStatus: account.httpStatus },
        },
      );
    case 'network_error':
      return new AdapterError(
        'turn_failed',
        'Could not reach Perplexity while checking authentication (network, DNS, or proxy error). Check your connection and retry.',
        {
          retryable: true,
        },
      );
    case 'signed_out':
    default:
      return new AdapterError(
        'session_not_signed_in',
        'Managed Chromium is not signed in to Perplexity. Click "Sign in" in T3 Settings or run `perplexity-acp login`.',
        {
          details: { httpStatus: account.httpStatus },
        },
      );
  }
}

// Shared by the pre-upload baseline and readiness polling in the page.
const COMPOSER_ATTACHMENT_STATE = `function(selectors) {
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const composer = selectors.composer.map((s) => document.querySelector(s)).find(visible);
  let scope = composer?.closest('form') || composer?.parentElement;
  // Include chips above the textbox, without expanding a form into the answer thread.
  for (let i = 0; i < 4 && scope?.parentElement && !['FORM', 'MAIN'].includes(scope.tagName); i++) {
    scope = scope.parentElement;
  }
  const elements = (selector) => Array.from(scope?.querySelectorAll(selector) || []).filter(visible);
  const chips = elements('[data-testid*="attachment"], [data-testid*="file-chip"], [data-testid*="file-preview"]');
  const roots = chips.filter((chip) => !chips.some((other) => other !== chip && other.contains(chip)));
  return {
    text: (scope?.innerText || '').toLowerCase(),
    count: Math.max(roots.length, elements('img').length,
      elements('button[aria-label*="remove" i], button[aria-label*="delete" i]').length),
    busy: elements('[role="progressbar"], [aria-busy="true"], .animate-spin, [class*="animate-spin"]').length > 0,
  };
}`;

interface ManagedTab {
  acpSessionId: string;
  targetId: string;
  cdpSessionId: string;
  lastUsedAt: number;
  createdByAdapter: boolean;
  needsComposerReset?: boolean;
}

interface ArmedRewrite {
  cdpSessionId: string;
  prompt: string;
  allowedFrom: string[];
  targetPreference: string;
  rewritten: boolean;
}

const MAX_ACTIVE_TABS = 5;
const FALLBACK_MODELS: ModelOption[] = [
  {
    id: 'best',
    label: 'Best',
    description: 'Uses Perplexity default model selection.',
    thinking: {
      toggleable: false,
      defaultOn: false,
      basePreference: null,
      reasoningPreference: null,
    },
  },
];

interface RecoveryEnd {
  kind: 'recover_end';
  recoverId: string;
  ok?: boolean;
  status?: number | null;
  timedOut?: boolean;
  done?: boolean;
  overflow?: boolean;
  missingEnd?: boolean;
}
type RecoveryEvent = RecoveryEnd | { kind: 'recover_frame'; recoverId: string; data: Record<string, unknown> };

export class PerplexityClient {
  private readonly paths: RuntimePaths;
  private readonly chromium: ChromiumManager;
  private readonly cdp: PersistentCdpClient;
  private readonly store: StateStore;
  private readonly logger: RingLogger;
  private readonly tabs = new Map<string, ManagedTab>(); // acpSessionId -> ManagedTab
  private readonly activeStreams = new Map<string, (raw: BridgeRawEvent) => void>(); // cdpSessionId -> handler
  private readonly recoverStreams = new Map<string, {
    cdpSessionId: string;
    handle: (event: RecoveryEvent) => void;
    cancel: () => void;
  }>();
  private readonly armedRewrites = new Map<string, ArmedRewrite>(); // cdpSessionId -> ArmedRewrite
  private cdpListenersBound = false;

  constructor(deps: {
    paths: RuntimePaths;
    chromium: ChromiumManager;
    cdp: PersistentCdpClient;
    store: StateStore;
    logger: RingLogger;
  }) {
    this.paths = deps.paths;
    this.chromium = deps.chromium;
    this.cdp = deps.cdp;
    this.store = deps.store;
    this.logger = deps.logger;
  }

  get openTabCount(): number {
    return this.tabs.size;
  }

  get armedRewrite(): ArmedRewrite | null {
    return this.armedRewrites.values().next().value ?? null;
  }

  get isCdpConnected(): boolean {
    return this.cdp.isConnected;
  }

  async ensureConnected(): Promise<void> {
    if (this.cdp.isConnected) {
      return;
    }
    const endpoint = await this.chromium.ensureCdpRunning();
    await this.cdp.connect(endpoint.wsUrl);
    this.tabs.clear();
    this.bindCdpListenersOnce();
  }

  private bindCdpListenersOnce(): void {
    if (this.cdpListenersBound) return;
    this.cdpListenersBound = true;

    this.cdp.onDisconnect(() => {
      this.tabs.clear();
      this.activeStreams.clear();
      for (const recovery of this.recoverStreams.values()) recovery.cancel();
      this.armedRewrites.clear();
    });

    this.cdp.on('Target.targetDestroyed', (params) => {
      const targetId = typeof params.targetId === 'string' ? params.targetId : null;
      if (!targetId) return;
      for (const [sid, tab] of this.tabs) {
        if (tab.targetId === targetId) {
          for (const recovery of this.recoverStreams.values()) {
            if (recovery.cdpSessionId === tab.cdpSessionId) recovery.cancel();
          }
          this.tabs.delete(sid);
          this.activeStreams.delete(tab.cdpSessionId);
          this.armedRewrites.delete(tab.cdpSessionId);
          break;
        }
      }
    });

    this.cdp.on('Page.frameNavigated', (params, cdpSessionId) => {
      const frame = params.frame as { parentId?: string; url?: string } | undefined;
      if (!cdpSessionId || !frame || frame.parentId || !frame.url) return;
      if (!isAllowedPerplexityUrl(frame.url) || isNewChatUrl(frame.url)) return;
      const tab = [...this.tabs.values()].find((t) => t.cdpSessionId === cdpSessionId);
      if (tab) {
        try {
          this.store.updatePendingMeta(tab.acpSessionId, { webUrl: stripSignedAnswerUrls(frame.url) });
        } catch {
          this.logger.warn('pending_meta_update_failed', { navigation: true });
        }
      }
    });

    this.cdp.on('Page.navigatedWithinDocument', (_params, cdpSessionId) => {
      if (!cdpSessionId) return;
      const tab = [...this.tabs.values()].find((t) => t.cdpSessionId === cdpSessionId);
      if (!tab) return;
      // SPA history updates do not emit frameNavigated. Read the main document URL
      // rather than trusting an event that may belong to a child frame.
      void this.getCurrentUrl(cdpSessionId).then((url) => {
        if (url && isAllowedPerplexityUrl(url) && !isNewChatUrl(url)) {
          this.store.updatePendingMeta(tab.acpSessionId, { webUrl: stripSignedAnswerUrls(url) });
        }
      }).catch((err) => {
        this.logger.warn('thread_url_capture_failed', {
          error: stripSignedAnswerUrls(err instanceof Error ? err.message : String(err)),
        });
      });
    });

    this.cdp.on('Runtime.bindingCalled', (params, cdpSessionId) => {
      if (!cdpSessionId || params.name !== ACP_BINDING_NAME) return;
      if (typeof params.payload !== 'string') return;
      try {
        const parsed = JSON.parse(params.payload) as BridgeRawEvent | RecoveryEvent;
        if (parsed.kind === 'recover_frame' || parsed.kind === 'recover_end') {
          const recovery = this.recoverStreams.get(parsed.recoverId);
          if (recovery?.cdpSessionId === cdpSessionId) recovery.handle(parsed);
          return;
        }
        // Older bridges also tee reconnect requests. Their orphan SSE events
        // must never bind a live turn, even before its own sse_open arrives.
        if (parsed.pathname !== ENDPOINTS.askSse) return;
        this.activeStreams.get(cdpSessionId)?.(parsed);
      } catch {
        // ignore malformed binding frame
      }
    });

    this.cdp.on('Fetch.requestPaused', (params, cdpSessionId) => {
      void this.handleFetchPaused(params, cdpSessionId);
    });
  }

  private async handleFetchPaused(
    params: Record<string, unknown>,
    cdpSessionId?: string,
  ): Promise<void> {
    const requestId = typeof params.requestId === 'string' ? params.requestId : null;
    if (!requestId || !cdpSessionId) return;

    try {
      const req = (params.request as Record<string, unknown>) || {};
      let postData = typeof req.postData === 'string' ? req.postData : null;
      const hasPostData = req.hasPostData === true;
      const armed = this.armedRewrites.get(cdpSessionId) ?? null;

      if (armed && armed.cdpSessionId === cdpSessionId && !armed.rewritten) {
        if (!postData && hasPostData && Array.isArray(req.postDataEntries)) {
          const chunks: Buffer[] = [];
          for (const entry of req.postDataEntries as Array<{ bytes?: unknown }>) {
            if (typeof entry?.bytes === 'string') {
              chunks.push(Buffer.from(entry.bytes, 'base64'));
            }
          }
          if (chunks.length > 0) {
            postData = Buffer.concat(chunks).toString('utf8');
          }
        }

        if (!postData && hasPostData) {
          this.logger.warn('fetch_rewrite_skipped_no_body', {});
        }

        if (postData) {
          let updatedPostData: string | null = null;
          let currentPref = '';
          try {
            const body = JSON.parse(postData) as Record<string, unknown>;
            const queryStr = typeof body.query_str === 'string' ? body.query_str : '';
            const innerParams =
              body.params && typeof body.params === 'object'
                ? (body.params as Record<string, unknown>)
                : null;

            if (innerParams && promptsMatch(armed.prompt, queryStr)) {
              currentPref =
                typeof innerParams.model_preference === 'string' ? innerParams.model_preference : '';
              if (
                armed.allowedFrom.length === 0 ||
                armed.allowedFrom.includes(currentPref) ||
                currentPref === armed.targetPreference
              ) {
                innerParams.model_preference = armed.targetPreference;
                updatedPostData = Buffer.from(JSON.stringify(body), 'utf8').toString('base64');
              }
            }
          } catch {
            // fall through to unmodified continue
          }

          if (updatedPostData) {
            armed.rewritten = true;
            try {
              await this.cdp.send(
                'Fetch.continueRequest',
                { requestId, postData: updatedPostData },
                { sessionId: cdpSessionId, timeoutMs: 5000 },
              );
              this.logger.info('fetch_model_preference_rewritten', {
                from: currentPref,
                to: armed.targetPreference,
              });
              return;
            } catch (rewriteErr) {
              armed.rewritten = false;
              this.logger.warn('fetch_rewrite_continue_failed', {
                error: stripSignedAnswerUrls(
                  rewriteErr instanceof Error ? rewriteErr.message : String(rewriteErr),
                ),
              });
              // Retry once below with an unmodified Fetch.continueRequest so the request is never left paused.
            }
          }
        }
      }

      await this.cdp.send(
        'Fetch.continueRequest',
        { requestId },
        { sessionId: cdpSessionId, timeoutMs: 5000 },
      );
    } catch (err) {
      this.logger.warn('fetch_continue_failed', {
        error: stripSignedAnswerUrls(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  private async setupTab(targetId: string, acpSessionId: string, createdByAdapter = false): Promise<ManagedTab> {
    const cdpSessionId = await this.cdp.attachToTarget(targetId);
    await this.cdp.send('Page.enable', {}, { sessionId: cdpSessionId });
    await this.cdp.send('Runtime.enable', {}, { sessionId: cdpSessionId });
    await this.cdp.send('Runtime.addBinding', { name: ACP_BINDING_NAME }, { sessionId: cdpSessionId });

    const bridgeScript = buildFetchBridgeScript();
    await this.cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: bridgeScript },
      { sessionId: cdpSessionId },
    );
    // Also install immediately on the currently loaded document.
    await this.cdp.send(
      'Runtime.evaluate',
      { expression: bridgeScript, returnByValue: true },
      { sessionId: cdpSessionId },
    );

    const tab: ManagedTab = {
      acpSessionId,
      targetId,
      cdpSessionId,
      lastUsedAt: Date.now(),
      createdByAdapter,
    };
    this.tabs.set(acpSessionId, tab);
    await this.enforceTabPoolLimit(acpSessionId);
    return tab;
  }

  private hasRecoverStream(cdpSessionId: string): boolean {
    for (const recovery of this.recoverStreams.values()) {
      if (recovery.cdpSessionId === cdpSessionId) return true;
    }
    return false;
  }

  private async enforceTabPoolLimit(keepSessionId: string): Promise<void> {
    if (this.tabs.size <= MAX_ACTIVE_TABS) return;
    const candidates = [...this.tabs.values()]
      .filter(
        (t) =>
          t.acpSessionId !== keepSessionId &&
          !this.activeStreams.has(t.cdpSessionId) &&
          !this.hasRecoverStream(t.cdpSessionId),
      )
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);

    while (this.tabs.size > MAX_ACTIVE_TABS && candidates.length > 0) {
      const oldest = candidates.shift()!;
      if (
        !this.tabs.has(oldest.acpSessionId) ||
        this.activeStreams.has(oldest.cdpSessionId) ||
        this.hasRecoverStream(oldest.cdpSessionId)
      ) {
        continue;
      }
      this.tabs.delete(oldest.acpSessionId);
      await this.cdp.detachFromTarget(oldest.cdpSessionId);
      if (oldest.createdByAdapter) await this.cdp.closeTarget(oldest.targetId);
      this.logger.info('tab_pool_evicted', { sessionId: oldest.acpSessionId });
    }
  }

  async ensureTabForSession(
    acpSessionId: string,
    targetUrl: string,
  ): Promise<ManagedTab> {
    await this.ensureConnected();
    const existing = this.tabs.get(acpSessionId);
    if (existing) {
      // A failed cleanup must be retried before this tab can send another prompt.
      if (existing.needsComposerReset) {
        await this.navigateAndWait(existing.cdpSessionId, targetUrl);
        existing.needsComposerReset = false;
      }
      try {
        const currentUrl = await this.getCurrentUrl(existing.cdpSessionId);
        existing.lastUsedAt = Date.now();
        if (
          targetUrl === `${PERPLEXITY_ORIGIN}/`
            ? isNewChatUrl(currentUrl)
            : currentUrl === targetUrl || currentUrl.startsWith(targetUrl)
        ) {
          return existing;
        }
        await this.navigateAndWait(existing.cdpSessionId, targetUrl);
        return existing;
      } catch {
        this.tabs.delete(acpSessionId);
      }
    }

    // Reuse an existing idle Perplexity tab if opening home and no session owns it.
    const targets = await this.cdp.getPageTargets();
    const ownedTargets = new Set([...this.tabs.values()].map((t) => t.targetId));
    let targetId: string | null = null;

    if (targetUrl === `${PERPLEXITY_ORIGIN}/`) {
      const reusable = targets.find(
        (t) =>
          !ownedTargets.has(t.targetId) &&
          (t.url === 'about:blank' || isNewChatUrl(t.url)),
      );
      if (reusable) {
        targetId = reusable.targetId;
      }
    } else {
      const exact = targets.find(
        (t) => !ownedTargets.has(t.targetId) && t.url.startsWith(targetUrl),
      );
      if (exact) {
        targetId = exact.targetId;
      }
    }

    const createdByAdapter = !targetId;
    if (!targetId) {
      targetId = await this.cdp.createTarget(targetUrl);
    }

    const tab = await this.setupTab(targetId, acpSessionId, createdByAdapter);
    const currentUrl = await this.getCurrentUrl(tab.cdpSessionId);
    if (!currentUrl.startsWith(PERPLEXITY_ORIGIN) || (targetUrl !== `${PERPLEXITY_ORIGIN}/` && !currentUrl.startsWith(targetUrl))) {
      await this.navigateAndWait(tab.cdpSessionId, targetUrl);
    } else {
      await this.waitForHydration(tab.cdpSessionId);
    }
    return tab;
  }

  async getCurrentUrl(cdpSessionId: string): Promise<string> {
    return await this.cdp.callFunction<string>(
      cdpSessionId,
      'function() { return window.location.href; }',
      [],
      { awaitPromise: false, timeoutMs: 5000 },
    );
  }

  async navigateAndWait(cdpSessionId: string, url: string): Promise<void> {
    await this.cdp.send('Page.navigate', { url }, { sessionId: cdpSessionId, timeoutMs: 15_000 });
    await this.waitForHydration(cdpSessionId);
  }

  async waitForHydration(cdpSessionId: string, timeoutMs = 15_000): Promise<void> {
    try {
      await this.cdp.callFunction(
        cdpSessionId,
        `async function(selectors, blockerRegexes, maxMs) {
        const deadline = Date.now() + maxMs;
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const challengeRe = new RegExp(blockerRegexes.challenge, 'i');
        const signinRe = new RegExp(blockerRegexes.signin, 'i');
        const usageRe = new RegExp(blockerRegexes.usage, 'i');

        const isVisible = (el) => {
          if (!el) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const checkBlockers = () => {
          for (const sel of selectors.cloudflareMarkers) {
            const el = document.querySelector(sel);
            if (el && isVisible(el)) {
              throw new Error('challenge_present::Cloudflare verification is required in Managed Chromium. Complete the check and retry.');
            }
          }
          const modals = selectors.modalContainers.flatMap((s) => Array.from(document.querySelectorAll(s))).filter(isVisible);
          for (const modal of modals) {
            const text = (modal.innerText || '').trim();
            if (challengeRe.test(text)) {
              throw new Error('challenge_present::Security verification is required in Managed Chromium.');
            }
            if (signinRe.test(text)) {
              throw new Error('session_not_signed_in::Perplexity sign-in is required. Click "Sign in" in T3 Settings or run perplexity-acp login.');
            }
            if (usageRe.test(text)) {
              throw new Error('usage_limited::Perplexity usage or quota limit reached.');
            }
          }
          const hasApp = Boolean(document.querySelector('main, nav, aside, #__next'));
          if (!hasApp) {
            const bodyText = ((document.title || '') + ' ' + (document.body?.innerText || '')).slice(0, 2000);
            if (challengeRe.test(bodyText)) {
              throw new Error('challenge_present::Cloudflare verification page detected in Managed Chromium.');
            }
          }
        };

        while (Date.now() < deadline) {
          if (document.readyState !== 'loading') {
            checkBlockers();
            for (const sel of selectors.composer) {
              const el = document.querySelector(sel);
              if (el && isVisible(el)) {
                return { ready: true };
              }
            }
          }
          await sleep(200);
        }
        checkBlockers();
        throw new Error('page_not_ready::Perplexity page did not finish hydrating its chat composer within timeout.');
      }`,
        [
          {
            composer: DOM_SELECTORS.composer,
            cloudflareMarkers: DOM_SELECTORS.cloudflareMarkers,
            modalContainers: DOM_SELECTORS.modalContainers,
          },
          {
            challenge: BLOCKER_PATTERNS.challenge.source,
            signin: BLOCKER_PATTERNS.signin.source,
            usage: BLOCKER_PATTERNS.usage.source,
          },
          timeoutMs,
        ],
        { awaitPromise: true, timeoutMs: timeoutMs + 5000 },
      );
    } catch (err) {
      if (err instanceof AdapterError && err.kind === 'challenge_present' && this.chromium.isHeadlessEnabled()) {
        throw new AdapterError(
          'challenge_present',
          `${err.message} Running in headless mode — run \`perplexity-acp login\` to clear the check in a visible window, or switch back with \`perplexity-acp config headless off\`.`,
        );
      }
      throw err;
    }
  }

  async checkAccount(cdpSessionId: string): Promise<AccountCheckResult> {
    const raw = await this.cdp.callFunction<RawAuthFetchResponse>(
      cdpSessionId,
      `async function(endpoint) {
        try {
          const res = await fetch(endpoint, { credentials: 'include' });
          const contentType = String(res.headers.get('content-type') || '');
          const cfMitigated = Boolean(res.headers.get('cf-mitigated'));
          const text = await res.text();
          let isJson = false;
          let userId = null;
          let bodyHasChallenge = false;
          try {
            const data = JSON.parse(text);
            if (data && typeof data === 'object') {
              isJson = true;
              const uid = data?.user?.id || data?.user?.uuid || data?.user?.email || null;
              userId = uid ? String(uid) : null;
            }
          } catch {
            isJson = false;
            bodyHasChallenge = /just a moment|cf-browser-verification|challenge-platform|attention required|verify you are human/i.test(text);
          }
          return {
            networkError: false,
            httpStatus: res.status,
            contentType,
            cfMitigated,
            isJson,
            userId,
            bodyHasChallenge,
          };
        } catch {
          return {
            networkError: true,
            httpStatus: null,
            contentType: '',
            cfMitigated: false,
            isJson: false,
            userId: null,
            bodyHasChallenge: false,
          };
        }
      }`,
      [ENDPOINTS.authSession],
      { awaitPromise: true, timeoutMs: 10_000 },
    );

    const classified = classifyAuthResponse(
      raw ?? {
        networkError: true,
        httpStatus: null,
        contentType: '',
        cfMitigated: false,
        isJson: false,
        userId: null,
      },
    );

    if (!classified.signedIn || !classified.userId) {
      return {
        signedIn: false,
        status: classified.status,
        httpStatus: classified.httpStatus,
        isJson: classified.isJson,
        cfMitigated: classified.cfMitigated,
        accountHash: null,
      };
    }

    const salt = getOrCreateAccountSalt(this.paths.accountSaltPath);
    return {
      signedIn: true,
      status: 'signed_in',
      httpStatus: classified.httpStatus,
      isJson: true,
      cfMitigated: false,
      accountHash: hashAccountId(salt, classified.userId),
    };
  }

  async fetchUsage(cdpSessionId?: string): Promise<UsageQuotaSnapshot> {
    let targetSessionId = cdpSessionId;
    if (!targetSessionId) {
      const tab = await this.ensureTabForSession('__system__', `${PERPLEXITY_ORIGIN}/`);
      targetSessionId = tab.cdpSessionId;
    }

    const res = await this.cdp.callFunction<{ ok: boolean; status: number; data: Record<string, unknown> | null }>(
      targetSessionId,
      `async function(endpoint) {
        try {
          const r = await fetch(endpoint, { credentials: 'include' });
          if (!r.ok) return { ok: false, status: r.status, data: null };
          const data = await r.json();
          return { ok: true, status: r.status, data: data && typeof data === 'object' ? data : null };
        } catch {
          return { ok: false, status: 0, data: null };
        }
      }`,
      [ENDPOINTS.rateLimitAll],
      { awaitPromise: true, timeoutMs: 10_000 },
    );

    if (res?.status === 401 || res?.status === 403) {
      throw new AdapterError(
        'session_not_signed_in',
        'Perplexity session is not signed in. Click "Sign in" in T3 Settings or run `perplexity-acp login`.',
      );
    }

    const data = res?.data || {};
    const numOrNull = (val: unknown): number | null =>
      typeof val === 'number' && Number.isFinite(val) ? val : null;

    const snapshot: UsageQuotaSnapshot = {
      remainingPro: numOrNull(data.remaining_pro),
      remainingResearch: numOrNull(data.remaining_research),
      remainingLabs: numOrNull(data.remaining_labs),
      remainingAgenticResearch: numOrNull(data.remaining_agentic_research),
      fetchedAt: Date.now(),
      rawKeys: Object.keys(data).slice(0, 30),
    };
    this.store.setUsageCache(snapshot);
    return snapshot;
  }

  /**
   * Discover available models with a 30-minute passive SQLite cache
   * (eliminating v0.8.0's 60-second idle UI-clicking timer).
   */
  async getModels(options?: {
    forceRefresh?: boolean;
    cdpSessionId?: string;
    allowCacheOnly?: boolean;
  }): Promise<CatalogSnapshot> {
    const cached = this.store.getCatalogCache();
    if (!options?.forceRefresh && cached.snapshot && cached.fresh) {
      return cached.snapshot;
    }

    if (options?.allowCacheOnly) {
      if (cached.snapshot) {
        return cached.snapshot;
      }
      return {
        models: FALLBACK_MODELS,
        accountHash: null,
        fetchedAt: Date.now(),
        source: 'fallback',
      };
    }

    let cdpSessionId = options?.cdpSessionId;
    if (!cdpSessionId) {
      const tab = await this.ensureTabForSession('__system__', `${PERPLEXITY_ORIGIN}/`);
      cdpSessionId = tab.cdpSessionId;
    }

    const account = await this.checkAccount(cdpSessionId);
    if (!account.signedIn) {
      throw new AdapterError(
        'session_not_signed_in',
        'Perplexity session is not signed in. Click "Sign in" in T3 Settings or run `perplexity-acp login`.',
      );
    }

    const discovered = await this.scrapeModelsFromPicker(cdpSessionId);
    const models = discovered.length > 0 ? discovered : cached.snapshot?.models || FALLBACK_MODELS;
    const snapshot: CatalogSnapshot = {
      models,
      accountHash: account.accountHash,
      fetchedAt: Date.now(),
      source: discovered.length > 0 ? 'live' : cached.snapshot ? 'cache' : 'fallback',
    };
    this.store.setCatalogCache(snapshot);
    return snapshot;
  }

  private async scrapeModelsFromPicker(cdpSessionId: string): Promise<ModelOption[]> {
    try {
      const rawItems = await this.cdp.callFunction<
        Array<{
          label: string;
          id: string;
          hasThinkingBadge: boolean;
          basePreference: string | null;
          reasoningPreference: string | null;
        }>
      >(
        cdpSessionId,
        `async function(selectors) {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const isVisible = (el) => {
            if (!el) return false;
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          };

          const composer = selectors.composer.map((s) => document.querySelector(s)).find(isVisible);
          let trigger = null;
          if (composer) {
            let cur = composer.parentElement;
            for (let i = 0; i < 8 && cur; i++, cur = cur.parentElement) {
              const menus = Array.from(cur.querySelectorAll('button[aria-haspopup="menu"]')).filter(isVisible);
              if (menus.length === 1) {
                trigger = menus[0];
                break;
              }
            }
          }
          if (!trigger) {
            trigger = selectors.modelMenuTrigger.map((s) => document.querySelector(s)).find(isVisible) || null;
          }
          if (!trigger) return [];

          trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
          await sleep(250);

          const menuId = trigger.getAttribute('aria-controls');
          const menuRoot = (menuId && document.getElementById(menuId)) || document;
          const items = selectors.modelMenuItems
            .flatMap((s) => Array.from(menuRoot.querySelectorAll(s)))
            .filter(isVisible);

          const results = [];
          const seen = new Set();

          for (const item of items) {
            const nameEl = item.querySelector('[translate="no"]');
            const rawLabel = (nameEl?.textContent || item.innerText || '').split('\\n')[0].trim();
            if (!rawLabel || seen.has(rawLabel)) continue;
            seen.add(rawLabel);

            const fullText = item.innerText || '';
            const hasThinkingBadge = /\\bThinking\\b/i.test(fullText);

            // Opportunistic React Fiber inspection for hidden reasoning/non-reasoning model preference ids
            let basePreference = null;
            let reasoningPreference = null;
            try {
              const fiberKey = Object.keys(item).find((k) => k.startsWith('__reactFiber$'));
              let fiber = fiberKey ? item[fiberKey] : null;
              for (let hop = 0; hop < 40 && fiber; hop++, fiber = fiber.return) {
                const mc = fiber.memoizedProps?.modelConfig;
                if (mc && typeof mc === 'object') {
                  if (typeof mc.non_reasoning_model === 'string') basePreference = mc.non_reasoning_model;
                  if (typeof mc.reasoning_model === 'string') reasoningPreference = mc.reasoning_model;
                  break;
                }
              }
            } catch {}

            const slug = (basePreference || reasoningPreference || rawLabel)
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '_')
              .replace(/^_+|_+$/g, '');

            results.push({
              id: slug || rawLabel.toLowerCase(),
              label: rawLabel,
              hasThinkingBadge,
              basePreference,
              reasoningPreference,
            });
          }

          // Close the menu cleanly
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await sleep(100);
          return results;
        }`,
        [
          {
            composer: DOM_SELECTORS.composer,
            modelMenuTrigger: DOM_SELECTORS.modelMenuTrigger,
            modelMenuItems: DOM_SELECTORS.modelMenuItems,
          },
        ],
        { awaitPromise: true, timeoutMs: 12_000 },
      );

      if (!Array.isArray(rawItems)) return [];
      return rawItems.map((item) => ({
        id: item.id,
        label: item.label,
        thinking: {
          toggleable: Boolean(
            item.basePreference &&
              item.reasoningPreference &&
              item.basePreference !== item.reasoningPreference,
          ),
          defaultOn: item.hasThinkingBadge,
          basePreference: item.basePreference,
          reasoningPreference: item.reasoningPreference,
        },
      }));
    } catch (err) {
      this.logger.warn('model_picker_scrape_failed', {
        error: stripSignedAnswerUrls(err instanceof Error ? err.message : String(err)),
      });
      return [];
    }
  }

  /**
   * Non-destructive probe for T3 `t3-code-provider-test` and `/doctor`.
   * Reuses SQLite cache when Managed Chromium is closed so T3 doesn't falsely fail
   * or pop up a stray browser window during passive health checks.
   */
  async passiveProbe(): Promise<{
    ready: boolean;
    accountHash: string | null;
    catalog: CatalogSnapshot;
    fromCache: boolean;
  }> {
    const status = this.chromium.getStatus();
    if (!status.installed) {
      throw new AdapterError(
        'session_not_signed_in',
        'Managed Chromium is not installed yet. Click "Sign in" in T3 Settings (or run `perplexity-acp login`) to install and sign in.',
        { details: { reason: 'chromium_not_installed' } },
      );
    }
    if (status.manualLoginActive) {
      throw new AdapterError(
        'browser_unavailable',
        'Managed Chromium is open for sign-in. Finish signing in and quit Chromium or type "done" + Enter.',
      );
    }

    // If CDP Chromium is already running, check live cleanly without opening new tabs.
    const endpoint = this.chromium.readDevToolsEndpoint();
    if (status.runningCdpPid && endpoint) {
      try {
        await this.ensureConnected();
        const targets = await this.cdp.getPageTargets();
        const pplxTarget = targets.find((t) => isAllowedPerplexityUrl(t.url));
        if (pplxTarget) {
          const tab = await this.setupTab(pplxTarget.targetId, '__probe__');
          const account = await this.checkAccount(tab.cdpSessionId);
          if (!account.signedIn) {
            throw accountCheckToAdapterError(account, this.chromium.isHeadlessEnabled());
          }
          const catalog = await this.getModels({ cdpSessionId: tab.cdpSessionId });
          return {
            ready: true,
            accountHash: account.accountHash,
            catalog,
            fromCache: catalog.source === 'cache',
          };
        }
      } catch (err) {
        if (
          err instanceof AdapterError &&
          (err.kind === 'session_not_signed_in' ||
            err.kind === 'challenge_present' ||
            err.kind === 'usage_limited')
        ) {
          throw err;
        }
        // Fall through to cached check if no open tab
      }
    }

    const cached = this.store.getCatalogCache(24 * 60 * 60 * 1000);
    if (cached.snapshot && cached.snapshot.accountHash) {
      return {
        ready: true,
        accountHash: cached.snapshot.accountHash,
        catalog: cached.snapshot,
        fromCache: true,
      };
    }

    throw new AdapterError(
      'session_not_signed_in',
      'No verified Perplexity session cached yet. Click "Sign in" in T3 Settings (or run `perplexity-acp login`).',
    );
  }

  /**
   * Core streaming prompt execution preserving all write-ahead recovery invariants,
   * real-time thought/answer streaming, file/image attachment uploads, and active
   * remote Stop on cancellation.
   */
  async submitAndStream(
    session: SessionRecord,
    prompt: string,
    attachments: PromptAttachment[],
    onEvent: (event: StreamEvent) => void,
    signal: AbortSignal,
  ): Promise<{ session: SessionRecord; done: Extract<StreamEvent, { type: 'done' }> }> {
    if (session.pending) {
      throw new AdapterError(
        'pending_turn',
        'This chat has an unresolved pending turn. Run `/recover` to fetch the finished answer, or `/abandon` to clear it without resending.',
        { pending: session.pending as unknown as Record<string, unknown> },
      );
    }

    const cancelledBeforeSubmit = (currentSession: SessionRecord) => {
      const done: Extract<StreamEvent, { type: 'done' }> = {
        type: 'done',
        answer: '',
        rawAnswer: '',
        revised: false,
        sources: [],
        webUrl: currentSession.webUrl,
        displayModel: null,
        substituted: false,
        completion: 'cancelled_stopped',
        notices: ['Cancelled before submitting to Perplexity.'],
        backendUuid: null,
        contextUuid: null,
        cancelled: true,
      };
      return { session: currentSession, done };
    };
    if (signal.aborted) return cancelledBeforeSubmit(session);

    const targetUrl = session.webUrl || `${PERPLEXITY_ORIGIN}/`;
    const tab = await this.ensureTabForSession(session.sessionId, targetUrl);
    const cdpSessionId = tab.cdpSessionId;

    // 1. Account check & account-mismatch protection
    const account = await this.checkAccount(cdpSessionId);
    if (!account.signedIn || !account.accountHash) {
      throw accountCheckToAdapterError(account, this.chromium.isHeadlessEnabled());
    }
    if (session.accountHash && session.accountHash !== account.accountHash) {
      throw new AdapterError(
        'account_mismatch',
        'The signed-in Perplexity account differs from the account that owns this chat thread.',
      );
    }

    // 2. Hydration, blocker, and conversation head integrity checks
    await this.waitForHydration(cdpSessionId);
    let beforeSnapshot = await this.readDomSnapshot(cdpSessionId);
    // Allow freshly navigated long threads up to 2s to hydrate visible answer nodes.
    if (session.webUrl && session.history.length > 0 && beforeSnapshot.answerCount === 0 && !beforeSnapshot.busy) {
      const settleDeadline = Date.now() + 2000;
      while (Date.now() < settleDeadline && beforeSnapshot.answerCount === 0 && !beforeSnapshot.busy) {
        await sleep(250);
        beforeSnapshot = await this.readDomSnapshot(cdpSessionId);
      }
    }
    if (beforeSnapshot.busy) {
      throw new AdapterError(
        'busy',
        'This Perplexity web chat is currently generating another response. Wait for it to finish or run `/sync`.',
      );
    }
    const syncEval = evaluateThreadSync(session.webUrl, beforeSnapshot, session.history);
    if (!syncEval.ok) {
      throw new AdapterError('chat_diverged', syncEval.message);
    }
    if (syncEval.reason === 'virtualized_tail_match') {
      this.logger?.info('dom_virtualized_match', {
        sessionId: session.sessionId,
        domTurns: beforeSnapshot.answerCount,
        localTurns: session.history.length,
      });
    }

    // 3. Resolve requested model + optional CDP Fetch model_preference rewrite
    const catalog = await this.getModels({ cdpSessionId });
    const selectedModel =
      catalog.models.find((m) => m.id === session.modelId) || catalog.models[0] || FALLBACK_MODELS[0]!;
    const rewriteConfig = this.computeRewriteTarget(selectedModel, session.thinking);

    // 4. Select search mode & model on the page BEFORE persisting pending
    await this.applyModeAndModel(cdpSessionId, session.searchMode, selectedModel);

    if (signal.aborted) return cancelledBeforeSubmit(session);
    let composerDirty = false;
    let submissionAttempted = false;
    const resetComposer = async () => {
      tab.needsComposerReset = true;
      const currentUrl = await this.getCurrentUrl(cdpSessionId).catch(() => targetUrl);
      await this.navigateAndWait(cdpSessionId, isAllowedPerplexityUrl(currentUrl) ? currentUrl : targetUrl);
      tab.needsComposerReset = false;
    };

    // 5. Prepare the journal; persist it immediately before attempting submission.
    const turnId = crypto.randomUUID();
    const pendingTurn: PendingTurn = {
      turnId,
      prompt,
      promptHash: hashPrompt(prompt),
      modelId: selectedModel.id,
      thinking: session.thinking,
      searchMode: session.searchMode,
      beforeCount: beforeSnapshot.answerCount,
      beforeLastAnswerHash: hashDomAnswer(beforeSnapshot.lastAnswerLegacy ?? beforeSnapshot.lastAnswer),
      attachmentNames: collectAttachmentNames(attachments),
      backendUuid: null,
      contextUuid: null,
      startedAt: Date.now(),
    };
    let workingSession = session;

    // 6. Arm SSE stream listener
    const accumulator = new SseAccumulator();
    const streamStartedAt = Date.now();
    let lastProgressAt = streamStartedAt;
    let lastVisibleEventAt = streamStartedAt;
    let lastHeartbeatAt = streamStartedAt;
    let streamFinishedResolve: (() => void) | null = null;
    const streamFinished = new Promise<void>((resolve) => {
      streamFinishedResolve = resolve;
    });

    let checkpointAt = Number.NEGATIVE_INFINITY;
    let checkpointLength = 0;
    let checkpointFinal = false;
    let droppedAtLength = -1;
    let droppedAtSources = -1;
    const checkpointStream = (force = false) => {
      const state = accumulator.state;
      if (!submissionAttempted || !state.answerText) return;
      const cleanFinal = state.finalMessage && !state.errorCode;
      // After dropping an oversized checkpoint, avoid re-redacting/rewriting while
      // neither the answer nor sources have shrunk, unless cleanFinal changed
      // (a persisted finalMessage:true checkpoint must always clear on later error).
      if (
        droppedAtLength >= 0 &&
        state.answerText.length >= droppedAtLength &&
        state.sources.length >= droppedAtSources &&
        cleanFinal === checkpointFinal
      ) return;
      const now = Date.now();
      if (!force && now - checkpointAt < 2000 &&
          Math.abs(state.answerText.length - checkpointLength) < 4096 &&
          cleanFinal === checkpointFinal) return;
      const { safe, byteLength } = serializeSafeCheckpoint({
        rawMarkdown: state.answerText,
        sources: state.sources,
        displayModel: state.displayModel,
        finalMessage: cleanFinal,
        updatedAt: now,
      });
      const oversized = byteLength > MAX_CHECKPOINT_BYTES;
      if (oversized && droppedAtLength >= 0 && !checkpointFinal) {
        droppedAtLength = state.answerText.length;
        droppedAtSources = state.sources.length;
        checkpointAt = now;
        checkpointLength = state.answerText.length;
        return;
      }
      // Older injected stores may omit this method; the production store always supplies it.
      try {
        const updated = this.store.updatePendingCheckpoint?.(session.sessionId, safe, turnId);
        if (updated) workingSession = updated;
        const storeDropped = Boolean(updated && updated.pending?.turnId === turnId && !updated.pending.checkpoint);
        const dropped = oversized || storeDropped;
        checkpointAt = now;
        checkpointLength = state.answerText.length;
        checkpointFinal = dropped ? false : cleanFinal;
        droppedAtLength = dropped ? state.answerText.length : -1;
        droppedAtSources = dropped ? state.sources.length : -1;
      } catch {
        // A checkpoint is best effort; neither stream termination nor the original
        // error may be lost to a store failure. Never log the exception payload.
        this.logger.warn('pending_checkpoint_failed', { submitted: true });
      }
    };

    this.activeStreams.set(cdpSessionId, (raw: BridgeRawEvent) => {
      if (!submissionAttempted || raw.pathname !== ENDPOINTS.askSse) return;
      const previousLateError = accumulator.state.lateTransportError;
      const events = accumulator.ingest(raw);
      if (raw.streamId !== accumulator.state.streamId) return;
      lastProgressAt = Date.now();
      if (accumulator.state.lateTransportError !== previousLateError) {
        this.logger.info('sse_error_after_final', {
          pageAborted: accumulator.state.lateTransportError?.pageAborted === true,
          readError: raw.kind === 'sse_read_error',
          networkError: raw.kind === 'sse_network_error',
        });
      }
      for (const ev of events) {
        if (ev.type === 'meta') {
          try {
            const updated = this.store.updatePendingMeta(session.sessionId, {
              backendUuid: ev.backendUuid,
              contextUuid: ev.contextUuid,
            });
            if (updated) workingSession = updated;
          } catch {
            // A transient store failure must not swallow the final event or
            // prevent checkpointing and waking the stream completion waiter.
            this.logger.warn('pending_meta_update_failed', { submitted: true });
          }
        }
        if (ev.type === 'answer_delta' || ev.type === 'thought_delta') {
          lastVisibleEventAt = Date.now();
          lastHeartbeatAt = lastVisibleEventAt;
        }
        onEvent(ev);
      }
      checkpointStream(accumulator.state.closed || Boolean(accumulator.state.errorCode));
      if (accumulator.state.finalMessage || accumulator.state.closed || accumulator.state.errorCode) {
        streamFinishedResolve?.();
      }
    });

    let cancelledRemotely = false;
    let abortStopPromise: Promise<boolean> | null = null;

    const triggerRemoteStop = (): Promise<boolean> => {
      if (cancelledRemotely) return Promise.resolve(true);
      if (!abortStopPromise) {
        abortStopPromise = this.tryClickStop(cdpSessionId)
          .then((clicked) => {
            cancelledRemotely = clicked;
            return clicked;
          })
          .catch(() => false)
          .finally(() => { abortStopPromise = null; });
      }
      return abortStopPromise;
    };

    const onAbort = () => {
      if (!submissionAttempted) return;
      void triggerRemoteStop().finally(() => {
        streamFinishedResolve?.();
      });
    };
    signal.addEventListener('abort', onAbort, { once: true });

    let pollTimer: ReturnType<typeof setInterval> | undefined;
    try {
      // 7. Upload attachments before arming the optional Fetch rewrite.
      if (attachments.length > 0) {
        onEvent({
          type: 'status',
          message: `Uploading ${attachments.length} attachment${attachments.length === 1 ? '' : 's'}…`,
        });
        const beforeAttachments = await this.cdp.callFunction<{ count: number }>(
          cdpSessionId, COMPOSER_ATTACHMENT_STATE, [{ composer: DOM_SELECTORS.composer }],
        ).catch((cause) => {
          throw new AdapterError('page_not_ready', 'Could not inspect the attachment composer before uploading.', { cause, retryable: true });
        });
        if (signal.aborted) return cancelledBeforeSubmit(workingSession);
        composerDirty = true;
        const uploaded = await this.cdp.setFileInputFiles(
          cdpSessionId,
          DOM_SELECTORS.fileInput,
          attachments.map((a) => a.tempPath),
        );
        if (!uploaded) {
          throw new AdapterError(
            'page_not_ready',
            'Could not locate Perplexity file upload input for attached files.',
          );
        }
        await this.waitForAttachmentsReady(cdpSessionId, attachments, 20_000, beforeAttachments?.count ?? 0);
      }
      if (signal.aborted) return cancelledBeforeSubmit(workingSession);

      if (rewriteConfig) {
        this.armedRewrites.set(cdpSessionId, {
          cdpSessionId,
          prompt,
          allowedFrom: rewriteConfig.allowedFrom,
          targetPreference: rewriteConfig.targetPreference,
          rewritten: false,
        });
        await this.cdp.send(
          'Fetch.enable',
          {
            patterns: [
              {
                urlPattern: `${PERPLEXITY_ORIGIN}${ENDPOINTS.askSse}*`,
                requestStage: 'Request',
              },
            ],
          },
          { sessionId: cdpSessionId },
        );
      }

      // 8. Insert prompt & submit, checking cancellation again after draft entry.
      composerDirty = true;
      if (!(await this.typeAndSubmit(cdpSessionId, prompt, signal, () => {
        workingSession = this.store.setPending(session.sessionId, pendingTurn);
        submissionAttempted = true;
      }))) {
        return cancelledBeforeSubmit(workingSession);
      }
      if (signal.aborted) onAbort();

      // 9. Wait for streaming completion with progress-resetting inactivity timeout
      const inactivityLimitMs = session.searchMode === 'deep_research' ? 180_000 : 90_000;
      const pollStop = new Promise<void>((resolve, reject) => {
        const timer = pollTimer = setInterval(() => {
          if (signal.aborted) {
            clearInterval(timer);
            void triggerRemoteStop().finally(() => resolve());
            return;
          }
          if (accumulator.state.finalMessage || accumulator.state.closed || accumulator.state.errorCode) {
            clearInterval(timer);
            resolve();
            return;
          }
          const now = Date.now();
          if (
            !accumulator.state.answerText &&
            now - lastVisibleEventAt >= 12_000 &&
            now - lastHeartbeatAt >= 15_000
          ) {
            lastHeartbeatAt = now;
            const elapsedSec = Math.max(1, Math.round((now - streamStartedAt) / 1000));
            onEvent({
              type: 'status',
              message: `Still working in Perplexity… (${elapsedSec}s)`,
            });
          }
          if (now - lastProgressAt > inactivityLimitMs) {
            clearInterval(timer);
            reject(
              new AdapterError(
                'turn_failed',
                `Perplexity produced no stream progress for ${Math.round(inactivityLimitMs / 1000)}s. Run \`/recover\` to check if it finished.`,
                { pending: workingSession.pending as unknown as Record<string, unknown> },
              ),
            );
          }
        }, 500);
        streamFinished.finally(() => {
          clearInterval(timer);
          resolve();
        });
      });

      await Promise.race([streamFinished, pollStop]);

      // Give final URL/DOM a brief moment to settle
      if (!signal.aborted) {
        await sleep(300);
      } else {
        await triggerRemoteStop();
        await sleep(500);
        await triggerRemoteStop();
      }

      // Handle HTTP / upstream error frames cleanly
      if (accumulator.state.httpStatus && accumulator.state.httpStatus >= 400 &&
          accumulator.state.httpStatus < 500 && !accumulator.state.backendUuid && !accumulator.state.answerText) {
        workingSession = this.store.clearPending(session.sessionId) || workingSession;
        submissionAttempted = false;
      }
      if (accumulator.state.httpStatus === 401 || accumulator.state.httpStatus === 403) {
        throw new AdapterError(
          'session_not_signed_in',
          'Perplexity rejected the request (not signed in or session expired).',
          { pending: workingSession.pending as unknown as Record<string, unknown> },
        );
      }
      if (accumulator.state.httpStatus === 429) {
        throw new AdapterError(
          'usage_limited',
          'Perplexity rate limit or quota reached (HTTP 429).',
          { pending: workingSession.pending as unknown as Record<string, unknown> },
        );
      }
      if (accumulator.state.errorCode && !signal.aborted) {
        throw new AdapterError(
          'turn_failed',
          'Perplexity stream failed before a confirmed answer. Run `/recover` to inspect the pending turn.',
          {
            pending: workingSession.pending as unknown as Record<string, unknown>,
            // Upstream messages may echo prompts, answers or credentials.
            details: { upstreamCode: /^(?:http_\d{3}|sse_read_error|sse_network_error|answer_too_large|upstream_quota)$/.test(accumulator.state.errorCode)
              ? accumulator.state.errorCode : 'upstream_error' },
          },
        );
      }
      const finalUrl = await this.getCurrentUrl(cdpSessionId).catch(() => workingSession.webUrl);
      const validWebUrl = finalUrl && isAllowedPerplexityUrl(finalUrl) && !isNewChatUrl(finalUrl)
        ? stripSignedAnswerUrls(finalUrl)
        : workingSession.webUrl;
      if (validWebUrl) {
        workingSession = this.store.updatePendingMeta(session.sessionId, { webUrl: validWebUrl }) || workingSession;
      }

      const rawMarkdown = accumulator.state.answerText.trim();
      const revised = accumulator.state.revised;
      if (!signal.aborted && !accumulator.state.finalMessage) {
        throw new AdapterError(
          'turn_failed',
          'Perplexity stream ended without a confirmed completed answer. Run `/recover` to inspect the pending turn.',
          { pending: workingSession.pending as unknown as Record<string, unknown> },
        );
      }

      if (signal.aborted) {
        // If we successfully clicked Stop in Perplexity, release pending cleanly!
        if (
          cancelledRemotely || accumulator.state.finalMessage ||
          (accumulator.state.closed && !accumulator.state.errorCode)
        ) {
          const safeSources = stripSignedSourceUrls(accumulator.state.sources);
          const partialFormatted = rawMarkdown
            ? formatAnswerWithCitations(rawMarkdown, accumulator.state.sources, session.citations)
            : '';
          if (partialFormatted) {
            const turn: HistoryTurn = {
              turnId,
              prompt,
              answer: `${stripSignedAnswerUrls(partialFormatted)}\n\n_(Cancelled by user)_`,
              rawAnswer: stripSignedAnswerUrls(rawMarkdown),
              sources: safeSources,
              modelId: selectedModel.id,
              displayModel: accumulator.state.displayModel,
              thinking: session.thinking,
              searchMode: session.searchMode,
              backendUuid: accumulator.state.backendUuid,
              contextUuid: accumulator.state.contextUuid,
              completion: 'cancelled_stopped',
              notices: ['Generation stopped in Perplexity.'],
              createdAt: pendingTurn.startedAt,
              completedAt: Date.now(),
            };
            workingSession = this.store.commitTurn(session.sessionId, turn, {
              webUrl: validWebUrl,
              accountHash: account.accountHash,
            });
          } else {
            workingSession = this.store.clearPending(session.sessionId) || workingSession;
          }
          return {
            session: workingSession,
            done: {
              type: 'done',
              answer: partialFormatted,
              rawAnswer: rawMarkdown,
              revised: false,
              sources: accumulator.state.sources,
              webUrl: validWebUrl,
              displayModel: accumulator.state.displayModel,
              substituted: false,
              completion: 'cancelled_stopped',
              notices: ['Generation stopped in Perplexity.'],
              backendUuid: accumulator.state.backendUuid,
              contextUuid: accumulator.state.contextUuid,
              cancelled: true,
            },
          };
        }

        // Stop click could not be verified -> preserve pending turn for `/recover`!
        checkpointStream(true);
        return {
          session: workingSession,
          done: {
            type: 'done',
            answer: '',
            rawAnswer: '',
            revised: false,
            sources: [],
            webUrl: validWebUrl,
            displayModel: accumulator.state.displayModel,
            substituted: false,
            completion: 'cancelled_pending',
            notices: [
              'Perplexity may still be generating in the background. Run `/recover` to retrieve it or `/abandon` to clear.',
            ],
            backendUuid: accumulator.state.backendUuid,
            contextUuid: accumulator.state.contextUuid,
            cancelled: true,
          },
        };
      }

      if (!rawMarkdown) {
        throw new AdapterError(
          'turn_failed',
          'Perplexity stream finished without answer text. Run `/recover` to inspect the web thread.',
          { pending: workingSession.pending as unknown as Record<string, unknown> },
        );
      }

      const generatedFiles = await this.collectGeneratedFiles(
        cdpSessionId, rawMarkdown, accumulator.state.generatedFiles, pendingTurn.attachmentNames,
      );
      if (accumulator.state.errorCode || !accumulator.state.finalMessage) {
        checkpointStream(true);
        throw new AdapterError(
          'turn_failed',
          'Perplexity stream failed before a confirmed answer. Run `/recover` to inspect the pending turn.',
          {
            pending: workingSession.pending as unknown as Record<string, unknown>,
            details: { upstreamCode: /^(?:http_\d{3}|sse_read_error|sse_network_error|answer_too_large|upstream_quota)$/.test(accumulator.state.errorCode ?? '')
              ? accumulator.state.errorCode : 'upstream_error' },
          },
        );
      }

      const formattedAnswer = formatAnswerWithCitations(
        rawMarkdown,
        accumulator.state.sources,
        session.citations,
      );
      const notices: string[] = [...accumulator.state.notices];
      const expectedPref = rewriteConfig?.targetPreference ?? selectedModel.thinking.basePreference;
      const substituted = Boolean(
        expectedPref &&
          accumulator.state.displayModel &&
          !accumulator.state.displayModel.toLowerCase().includes(expectedPref.toLowerCase()),
      );
      if (substituted) {
        notices.push(
          `Perplexity served model "${accumulator.state.displayModel}" instead of requested "${selectedModel.label}".`,
        );
      }

      const persistedSources = stripSignedSourceUrls(accumulator.state.sources);

      const completedTurn: HistoryTurn = {
        turnId,
        prompt,
        answer: stripSignedAnswerUrls(formattedAnswer),
        rawAnswer: stripSignedAnswerUrls(rawMarkdown),
        sources: persistedSources,
        generatedFiles: generatedFiles.length > 0 ? generatedFiles : undefined,
        modelId: selectedModel.id,
        displayModel: accumulator.state.displayModel,
        thinking: session.thinking,
        searchMode: session.searchMode,
        substituted,
        backendUuid: accumulator.state.backendUuid,
        contextUuid: accumulator.state.contextUuid,
        completion: 'sse_complete',
        notices,
        createdAt: pendingTurn.startedAt,
        completedAt: Date.now(),
      };

      workingSession = this.store.commitTurn(session.sessionId, completedTurn, {
        webUrl: validWebUrl,
        accountHash: account.accountHash,
      });

      const doneEvent: Extract<StreamEvent, { type: 'done' }> = {
        type: 'done',
        // Live deltas and completion share the upstream text. Only journal/replay fields
        // are sanitized; transforming partial URLs in append-only deltas would corrupt them.
        answer: formattedAnswer,
        rawAnswer: rawMarkdown,
        revised,
        sources: accumulator.state.sources,
        generatedFiles: generatedFiles.length > 0 ? generatedFiles : undefined,
        webUrl: validWebUrl,
        displayModel: accumulator.state.displayModel,
        substituted,
        completion: completedTurn.completion || 'sse_complete',
        notices,
        backendUuid: accumulator.state.backendUuid,
        contextUuid: accumulator.state.contextUuid,
      };
      onEvent(doneEvent);
      return { session: workingSession, done: doneEvent };
    } catch (err) {
      if (submissionAttempted) checkpointStream(true);
      if (err instanceof AdapterError && err.details?.submitted === false) {
        workingSession = this.store.clearPending(session.sessionId) || workingSession;
        submissionAttempted = false;
      }
      throw err;
    } finally {
      if (pollTimer) clearInterval(pollTimer);
      signal.removeEventListener('abort', onAbort);
      this.activeStreams.delete(cdpSessionId);
      if (rewriteConfig) {
        this.armedRewrites.delete(cdpSessionId);
        await this.cdp
          .send('Fetch.disable', {}, { sessionId: cdpSessionId, timeoutMs: 3000 })
          .catch(() => {});
      }
      // Capture a thread URL even when submission/streaming failed before completion.
      const currentUrl = await this.getCurrentUrl(cdpSessionId).catch(() => null);
      if (currentUrl && isAllowedPerplexityUrl(currentUrl) && !isNewChatUrl(currentUrl)) {
        this.store.updatePendingMeta(session.sessionId, { webUrl: stripSignedAnswerUrls(currentUrl) });
      }
      if (composerDirty && !submissionAttempted) {
        await resetComposer().catch((err) => {
          this.logger.warn('composer_reset_failed', {
            sessionId: session.sessionId,
            error: stripSignedAnswerUrls(err instanceof Error ? err.message : String(err)),
          });
        });
      }
    }
  }

  /**
   * Recover an interrupted/pending turn using standard in-page `fetch()` against
   * `/rest/sse/perplexity_ask/reconnect/<uuid>` (zero `client.kn` webpack patching!)
   * with a final checkpoint or labelled DOM text as fallbacks. Never auto-resends.
   */
  async recoverPending(session: SessionRecord): Promise<{
    recovered: boolean;
    session: SessionRecord;
    message: string;
    answer?: string;
  }> {
    if (!session.pending) {
      return {
        recovered: false,
        session,
        message: 'No pending turn to recover on this session.',
      };
    }

    const pending = session.pending;
    await this.ensureConnected();
    const existing = this.tabs.get(session.sessionId);
    const existingUrl = existing ? await this.getCurrentUrl(existing.cdpSessionId).catch(() => null) : null;
    const targetUrl = session.webUrl || (
      existingUrl && isAllowedPerplexityUrl(existingUrl) && !isNewChatUrl(existingUrl) ? existingUrl : null
    );
    if (!targetUrl) {
      throw new AdapterError(
        'pending_turn',
        'The pending turn has no known thread URL. Keep its original tab open and retry `/recover`, or run `/abandon`.',
        { pending: pending as unknown as Record<string, unknown> },
      );
    }
    const tab = await this.ensureTabForSession(session.sessionId, targetUrl);
    const cdpSessionId = tab.cdpSessionId;
    session = this.store.updatePendingMeta(session.sessionId, { webUrl: stripSignedAnswerUrls(targetUrl) }) || session;

    const account = await this.checkAccount(cdpSessionId);
    if (!account.signedIn || !account.accountHash) {
      throw new AdapterError(
        'session_not_signed_in',
        'Perplexity sign-in is required before recovering this turn.',
      );
    }

    if (session.accountHash && session.accountHash !== account.accountHash) {
      throw new AdapterError('account_mismatch', 'The signed-in Perplexity account differs from the account that owns this chat thread.');
    }

    let reconnectComplete = false;
    let reconnectFailed = false;
    let reconnectUpstreamError = false;
    let reconnectFiles: GeneratedFileRef[] = [];
    let reconnectMarkdown = '';
    let reconnectSources: CitationSource[] = [];
    let reconnectModel: string | null = null;

    if (pending.backendUuid) {
      const recoverId = crypto.randomUUID();
      const acc = new SseAccumulator();
      const pathname = ENDPOINTS.reconnectSsePrefix;
      acc.ingest({ kind: 'sse_open', streamId: recoverId, pathname });
      let frameCount = 0;
      // Await the terminal binding event, independently of the CDP return value.
      // Without it, dropped frames or an overflow could hide an incomplete replay.
      const recon = await new Promise<RecoveryEnd>((resolve) => {
        const finish = (end: RecoveryEnd) => {
          clearTimeout(timer);
          this.recoverStreams.delete(recoverId);
          resolve(end);
        };
        const timer = setTimeout(() => finish({ kind: 'recover_end', recoverId, timedOut: true, missingEnd: true }), 35_000);
        this.recoverStreams.set(recoverId, {
          cdpSessionId,
          cancel: () => finish({ kind: 'recover_end', recoverId, missingEnd: true }),
          handle: (event) => {
            if (event.kind === 'recover_end') finish(event);
            else if (event.data && typeof event.data === 'object' && !Array.isArray(event.data)) {
              frameCount++;
              acc.ingest({ kind: 'sse_frame', streamId: recoverId, pathname, data: event.data });
            }
          },
        });
        void this.cdp.callFunction(
          cdpSessionId, buildRecoveryReconnectScript(),
          [`${pathname}${encodeURIComponent(pending.backendUuid!)}`, recoverId],
          { awaitPromise: true, timeoutMs: 30_000 },
        ).catch(() => {
          if (this.recoverStreams.has(recoverId)) finish({ kind: 'recover_end', recoverId, missingEnd: true });
        });
      });
      reconnectUpstreamError = Boolean(acc.state.errorCode);
      reconnectFiles = acc.state.generatedFiles;
      reconnectFailed = Boolean(reconnectUpstreamError || recon.overflow || recon.missingEnd);
      reconnectComplete = acc.state.finalMessage && !reconnectFailed;
      // Keep partial text for the DOM length guard, even when replay is invalid.
      reconnectMarkdown = acc.state.answerText.trim();
      reconnectSources = acc.state.sources;
      reconnectModel = acc.state.displayModel;
      this.logger.info('recover_reconnect', {
        hasBackendUuid: true, ok: recon.ok === true, status: recon.status ?? null,
        timedOut: recon.timedOut === true, done: recon.done === true, overflow: recon.overflow === true,
        missingEnd: recon.missingEnd === true, frameCount, finalMessage: acc.state.finalMessage,
        hasError: Boolean(acc.state.errorCode), answerLength: reconnectMarkdown.length,
        sourcesCount: reconnectSources.length,
      });
    } else {
      this.logger.info('recover_reconnect', { hasBackendUuid: false, frameCount: 0 });
    }

    // Counts that grow prove a new turn even when its short answer repeats.
    const checkpoint = pending.checkpoint;
    const unchanged = (snapshot: { answerCount: number; lastAnswer: string; lastAnswerLegacy?: string }) =>
      snapshot.answerCount <= pending.beforeCount && Boolean(pending.beforeLastAnswerHash) &&
      hashDomAnswer(snapshot.lastAnswerLegacy ?? snapshot.lastAnswer) === pending.beforeLastAnswerHash;
    const fromHistory = (answer: string, count: number) => {
      if (count > pending.beforeCount) return false;
      return session.history.some((turn) => {
        const history = turn.rawAnswer || turn.answer;
        const relation = compareAnswerTokens(history, answer);
        if (relation === 'equal' || relation === 'second_is_prefix') return true;
        if (relation === 'first_is_prefix') return !pending.beforeLastAnswerHash || count !== pending.beforeCount;
        // Candidate text is not completion evidence and cannot bypass history.
        const a = normalizeAnswerTokens(history).length, b = normalizeAnswerTokens(answer).length;
        return Math.min(a, b) >= 0.8 * Math.max(a, b) && answersRoughlyMatch(history, answer);
      });
    };
    let rawMarkdown = '';
    let sources: CitationSource[] = [];
    let displayModel: string | null = null;
    let usedReconnect = false;
    let usedCheckpoint = false;
    let usedDom = false;
    let dom = { busy: false, answerCount: 0 };
    let stable = false;
    if (reconnectComplete && reconnectMarkdown) {
      rawMarkdown = reconnectMarkdown;
      sources = reconnectSources;
      displayModel = reconnectModel;
      usedReconnect = true;
    } else if (checkpoint?.finalMessage === true && !reconnectUpstreamError && checkpoint.rawMarkdown.trim()) {
      rawMarkdown = checkpoint.rawMarkdown;
      sources = checkpoint.sources;
      displayModel = checkpoint.displayModel;
      usedCheckpoint = true;
    } else if (!reconnectFailed) {
      const isDomShorter = (text: string) => {
        const tokens = normalizeAnswerTokens(text);
        // Complete held words must appear in order; the last may be a streamed prefix.
        return [checkpoint?.rawMarkdown, reconnectMarkdown].some((held) => {
          const heldTokens = normalizeAnswerTokens(held || '');
          let j = 0;
          return !heldTokens.every((token, i) => {
            const last = i === heldTokens.length - 1;
            while (j < tokens.length && !(last ? tokens[j]!.startsWith(token) : tokens[j] === token)) j++;
            return j++ < tokens.length;
          });
        });
      };
      const canRecoverDom = (snapshot: { busy: boolean; answerCount: number; lastAnswer: string; lastAnswerLegacy?: string }) =>
        !snapshot.busy && !isDomShorter(snapshot.lastAnswer) && !unchanged(snapshot) &&
        hasNewDomAnswer(snapshot, pending, reconnectMarkdown || checkpoint?.rawMarkdown || '') &&
        !fromHistory(snapshot.lastAnswer, snapshot.answerCount);
      const deadline = Date.now() + 9000;
      let snapshot = await this.readDomSnapshot(cdpSessionId);
      while (Date.now() < deadline) {
        await sleep(300);
        const next = await this.readDomSnapshot(cdpSessionId);
        stable = !snapshot.busy && !next.busy && next.answerCount === snapshot.answerCount &&
          normalizeWhitespace(next.lastAnswer) === normalizeWhitespace(snapshot.lastAnswer) &&
          (next.lastAnswerLegacy ?? next.lastAnswer) === (snapshot.lastAnswerLegacy ?? snapshot.lastAnswer);
        snapshot = next;
        if (stable && canRecoverDom(snapshot)) break;
      }
      dom = snapshot;
      if (stable && canRecoverDom(snapshot)) {
        rawMarkdown = snapshot.lastAnswer.trim();
        usedDom = true;
      }
    }
    this.logger.info('recover_dom', {
      answerCount: dom.answerCount, beforeCount: pending.beforeCount,
      busy: dom.busy, stable, hasCheckpoint: Boolean(checkpoint?.rawMarkdown),
      reconnectComplete, usedReconnect, usedCheckpoint, corroborated: Boolean(rawMarkdown),
    });
    if (!rawMarkdown) {
      return {
        recovered: false,
        session,
        message: dom.busy
          ? 'Perplexity is still generating this turn. Wait a moment and run `/recover` again.'
          : 'Could not corroborate a completed answer on the Perplexity web page. Check the web thread or run `/abandon` to clear the pending lock.',
      };
    }

    const fileSnapshot = usedDom ? null : await this.readDomSnapshot(cdpSessionId).catch(() => null);
    const domOwned = Boolean(fileSnapshot && !fileSnapshot.busy && !unchanged(fileSnapshot) &&
      hasNewDomAnswer(fileSnapshot, pending, rawMarkdown) &&
      !fromHistory(fileSnapshot.lastAnswer, fileSnapshot.answerCount) &&
      answersRoughlyMatch(fileSnapshot.lastAnswer, rawMarkdown));
    if (!usedDom) this.logger.info('recover_generated_files', { scanDom: domOwned });
    const generatedFiles = usedDom ? [] : await this.collectGeneratedFiles(
      cdpSessionId, rawMarkdown, usedReconnect ? reconnectFiles : [], pending.attachmentNames ?? [], domOwned,
    );
    sources = stripSignedSourceUrls(sources);
    rawMarkdown = stripSignedAnswerUrls(rawMarkdown);
    const formatted = stripSignedAnswerUrls(formatAnswerWithCitations(rawMarkdown, sources, session.citations));
    const currentUrl = await this.getCurrentUrl(cdpSessionId).catch(() => session.webUrl);
    const validWebUrl =
      currentUrl && isAllowedPerplexityUrl(currentUrl) && !isNewChatUrl(currentUrl)
        ? stripSignedAnswerUrls(currentUrl)
        : session.webUrl;

    const turn: HistoryTurn = {
      turnId: pending.turnId,
      prompt: pending.prompt,
      answer: formatted,
      rawAnswer: rawMarkdown,
      sources,
      generatedFiles: generatedFiles.length > 0 ? generatedFiles : undefined,
      modelId: pending.modelId,
      displayModel,
      thinking: pending.thinking,
      searchMode: pending.searchMode,
      backendUuid: pending.backendUuid,
      contextUuid: pending.contextUuid,
      completion: 'recovered',
      notices: [usedDom ? 'Recovered from the page text; formatting and citations unavailable.' : 'Recovered from Perplexity without resending.'],
      createdAt: pending.startedAt,
      completedAt: Date.now(),
    };

    const updated = this.store.commitTurn(session.sessionId, turn, {
      webUrl: validWebUrl,
      accountHash: account.accountHash,
    });

    return {
      recovered: true,
      session: updated,
      message: usedDom ? turn.notices![0]! : 'Recovered finished Perplexity turn without resending.',
      answer: formatted,
    };
  }

  /**
   * Reconcile local session history with the live Perplexity web thread (`/sync`).
   */
  async syncSession(session: SessionRecord): Promise<{ session: SessionRecord; syncedTurns: number }> {
    if (session.pending) {
      throw new AdapterError(
        'pending_turn',
        'Cannot `/sync` while a pending turn is unresolved. Run `/recover` or `/abandon` first.',
        { pending: session.pending as unknown as Record<string, unknown> },
      );
    }
    if (!session.webUrl) {
      return { session, syncedTurns: session.history.length };
    }

    const tab = await this.ensureTabForSession(session.sessionId, session.webUrl);
    const dom = await this.readDomSnapshot(tab.cdpSessionId);
    if (dom.busy) {
      throw new AdapterError('busy', 'Perplexity web thread is currently generating; wait and retry `/sync`.');
    }

    const now = Date.now();
    const reconciled = reconcileHistoryWithDom(dom.answers, session.history, {
      modelId: session.modelId,
      thinking: session.thinking,
      searchMode: session.searchMode,
      now,
    });

    const updated: SessionRecord = {
      ...session,
      history: reconciled.map((turn) => ({
        ...turn,
        answer: stripSignedAnswerUrls(turn.answer),
        rawAnswer: turn.rawAnswer === undefined ? undefined : stripSignedAnswerUrls(turn.rawAnswer),
        sources: turn.sources ? stripSignedSourceUrls(turn.sources) : undefined,
        generatedFiles: turn.generatedFiles ? stripSignedFileUrls(turn.generatedFiles) : undefined,
      })),
      updatedAt: now,
    };
    this.store.saveSession(updated);
    return { session: updated, syncedTurns: reconciled.length };
  }

  /**
   * Non-destructive frontend contract probe for `/doctor` and `perplexity-acp doctor --bundle`.
   */
  async probeDomContract(): Promise<ContractProbeResult> {
    const tab = await this.ensureTabForSession('__doctor__', `${PERPLEXITY_ORIGIN}/`);
    await this.waitForHydration(tab.cdpSessionId);
    const checks = await this.cdp.callFunction<Record<string, { ok: boolean; detail?: string }>>(
      tab.cdpSessionId,
      `async function(selectors, authEndpoint) {
        const out = {};
        const isVisible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const checkAny = (key, list) => {
          for (const sel of list) {
            const el = document.querySelector(sel);
            if (el) {
              out[key] = { ok: true, detail: sel };
              return el;
            }
          }
          out[key] = { ok: false, detail: 'no selector matched' };
          return null;
        };
        const composer = checkAny('composer', selectors.composer);
        let menuOk = false;
        let menuDetail = 'no selector matched';
        if (composer) {
          let cur = composer.parentElement;
          for (let i = 0; i < 8 && cur; i++, cur = cur.parentElement) {
            const menus = Array.from(cur.querySelectorAll('button[aria-haspopup="menu"]')).filter(isVisible);
            if (menus.length === 1) {
              menuOk = true;
              menuDetail = 'composer ancestor button[aria-haspopup="menu"]';
              break;
            }
          }
        }
        if (!menuOk) {
          for (const sel of selectors.modelMenuTrigger) {
            if (isVisible(document.querySelector(sel))) {
              menuOk = true;
              menuDetail = sel;
              break;
            }
          }
        }
        out.modelMenuTrigger = { ok: menuOk, detail: menuDetail };
        checkAny('searchModeButton', selectors.searchModeButton);
        checkAny('fileInput', selectors.fileInput);
        try {
          const res = await fetch(authEndpoint, { credentials: 'include' });
          out.authEndpoint = { ok: res.ok, detail: 'HTTP ' + res.status };
        } catch (err) {
          out.authEndpoint = { ok: false, detail: String(err) };
        }
        out.fetchBridge = { ok: Boolean(window.__pplxAcpFetchBridgeInstalled) };
        return out;
      }`,
      [
        {
          composer: DOM_SELECTORS.composer,
          modelMenuTrigger: DOM_SELECTORS.modelMenuTrigger,
          searchModeButton: DOM_SELECTORS.searchModeButton,
          fileInput: DOM_SELECTORS.fileInput,
        },
        ENDPOINTS.authSession,
      ],
      { awaitPromise: true, timeoutMs: 10_000 },
    );

    const ok = Boolean(checks?.composer?.ok && checks?.authEndpoint?.ok && checks?.fetchBridge?.ok);
    return { ok, checks: checks || {} };
  }

  private computeRewriteTarget(
    model: ModelOption,
    thinking: ThinkingMode,
  ): { allowedFrom: string[]; targetPreference: string } | null {
    if (!model.thinking.toggleable || thinking === 'auto') {
      return null;
    }
    const base = model.thinking.basePreference;
    const reasoning = model.thinking.reasoningPreference;
    if (!base || !reasoning || base === reasoning) {
      return null;
    }
    const targetPreference = thinking === 'on' ? reasoning : base;
    return {
      allowedFrom: [base, reasoning],
      targetPreference,
    };
  }

  private async applyModeAndModel(
    cdpSessionId: string,
    searchMode: SearchMode,
    model: ModelOption,
  ): Promise<void> {
    await this.cdp.callFunction(
      cdpSessionId,
      `async function(selectors, mode, modelLabel) {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const isVisible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };

        // 1. Search vs Deep Research mode
        const modeSelectors = mode === 'deep_research'
          ? selectors.deepResearchModeButton
          : selectors.searchModeButton;
        const modeBtn = modeSelectors.map((s) => document.querySelector(s)).find(isVisible);
        if (modeBtn && modeBtn.getAttribute('aria-pressed') !== 'true' && modeBtn.getAttribute('data-state') !== 'on') {
          modeBtn.click();
          await sleep(180);
        }

        // 2. Select model if not auto/default
        if (!modelLabel || modelLabel.startsWith('Best (')) return;

        const composer = selectors.composer.map((s) => document.querySelector(s)).find(isVisible);
        let trigger = null;
        if (composer) {
          let cur = composer.parentElement;
          for (let i = 0; i < 8 && cur; i++, cur = cur.parentElement) {
            const menus = Array.from(cur.querySelectorAll('button[aria-haspopup="menu"]')).filter(isVisible);
            if (menus.length === 1) {
              trigger = menus[0];
              break;
            }
          }
        }
        if (!trigger) {
          trigger = selectors.modelMenuTrigger.map((s) => document.querySelector(s)).find(isVisible) || null;
        }
        if (!trigger) return;

        trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
        await sleep(220);

        const menuId = trigger.getAttribute('aria-controls');
        const menuRoot = (menuId && document.getElementById(menuId)) || document;
        const items = selectors.modelMenuItems
          .flatMap((s) => Array.from(menuRoot.querySelectorAll(s)))
          .filter(isVisible);

        const target = items.find((item) => {
          const nameEl = item.querySelector('[translate="no"]');
          const label = (nameEl?.textContent || item.innerText || '').split('\\n')[0].trim();
          return label.toLowerCase() === modelLabel.toLowerCase();
        });

        if (target) {
          target.click();
          await sleep(150);
        } else {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        }
      }`,
      [
        {
          composer: DOM_SELECTORS.composer,
          searchModeButton: DOM_SELECTORS.searchModeButton,
          deepResearchModeButton: DOM_SELECTORS.deepResearchModeButton,
          modelMenuTrigger: DOM_SELECTORS.modelMenuTrigger,
          modelMenuItems: DOM_SELECTORS.modelMenuItems,
        },
        searchMode,
        model.label,
      ],
      { awaitPromise: true, timeoutMs: 10_000 },
    );
  }

  private async typeAndSubmit(
    cdpSessionId: string,
    prompt: string,
    signal: AbortSignal,
    beforeSubmit: () => void,
  ): Promise<boolean> {
    if (signal.aborted) return false;
    const draft = await this.cdp.callFunction<string>(
      cdpSessionId,
      `async function(selectors, text) {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const isVisible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const composer = selectors.composer.map((s) => document.querySelector(s)).find(isVisible);
        if (!composer) {
          throw new Error('page_not_ready::Perplexity composer is not visible.');
        }

        composer.focus();
        if (composer.tagName === 'TEXTAREA') {
          const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
          proto?.set?.call(composer, text);
          composer.dispatchEvent(new Event('input', { bubbles: true }));
        } else {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(composer);
          sel?.removeAllRanges();
          sel?.addRange(range);
          document.execCommand('delete');
          if (text.includes('\\n')) {
            const dt = new DataTransfer();
            dt.setData('text/plain', text);
            composer.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
          } else {
            document.execCommand('insertText', false, text);
          }
        }
        await sleep(150);
        return (composer.tagName === 'TEXTAREA' ? composer.value : composer.innerText || '').trim();
      }`,
      [{ composer: DOM_SELECTORS.composer }, prompt],
      { awaitPromise: true, timeoutMs: 10_000 },
    );

    if (signal.aborted) return false;
    if (!promptsMatch(prompt, draft || '')) {
      throw new AdapterError(
        'page_not_ready',
        'Composer draft did not match the requested prompt after input; aborted before submit.',
      );
    }

    if (signal.aborted) return false;
    beforeSubmit();
    const submitted = await this.cdp.callFunction<boolean>(
      cdpSessionId,
      `async function(selectors) {
        const isVisible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const btn = selectors.submitButton
          .map((s) => document.querySelector(s))
          .find((el) => isVisible(el) && !el.disabled);
        if (btn) {
          btn.click();
          return true;
        }
        const composer = selectors.composer.map((s) => document.querySelector(s)).find(isVisible);
        if (composer) {
          composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
          return true;
        }
        return false;
      }`,
      [
        {
          submitButton: DOM_SELECTORS.submitButton,
          composer: DOM_SELECTORS.composer,
        },
      ],
      { awaitPromise: true, timeoutMs: 8000 },
    );
    if (!submitted) {
      throw new AdapterError('page_not_ready', 'Could not find Submit button or active composer.', {
        details: { submitted: false },
      });
    }
    return true;
  }

  private async tryClickStop(cdpSessionId: string): Promise<boolean> {
    try {
      return await this.cdp.callFunction<boolean>(
        cdpSessionId,
        `function(stopSelectors) {
          const isVisible = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          let btn = stopSelectors.map((s) => document.querySelector(s)).find(isVisible);
          if (!btn) {
            const buttons = Array.from(document.querySelectorAll('main button[aria-label]'));
            btn = buttons.find((b) => isVisible(b) && /stop|cancel/i.test(b.getAttribute('aria-label') || ''));
          }
          if (btn) {
            btn.click();
            return true;
          }
          return false;
        }`,
        [DOM_SELECTORS.stopButton],
        { awaitPromise: false, timeoutMs: 3000 },
      );
    } catch {
      return false;
    }
  }

  private async readDomSnapshot(cdpSessionId: string): Promise<{
    busy: boolean;
    answerCount: number;
    lastAnswer: string;
    answers: string[];
    lastAnswerLegacy?: string;
    answersLegacy?: string[];
  }> {
    return await this.cdp.callFunction(
      cdpSessionId,
      READ_DOM_SNAPSHOT_SCRIPT,
      [
        {
          stopButton: DOM_SELECTORS.stopButton,
          answerContainers: DOM_SELECTORS.answerContainers,
        },
      ],
      { awaitPromise: false, timeoutMs: 8000 },
    );
  }

  /**
   * Wait for Perplexity's composer file-upload chips to finish uploading to S3 before submitting.
   */
  private async waitForAttachmentsReady(
    cdpSessionId: string,
    attachments: PromptAttachment[],
    timeoutMs = 20_000,
    beforeCount = 0,
  ): Promise<void> {
    const expected = attachments.map((a) => ({ name: a.filename.toLowerCase(), image: a.kind === 'image' || a.mimeType.startsWith('image/') }));
    await sleep(600);
    const result = await this.cdp
      .callFunction<{ ready: boolean }>(
        cdpSessionId,
        `async function(selectors, expected, maxMs, beforeCount) {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const snapshot = ${COMPOSER_ATTACHMENT_STATE};
          const start = Date.now();
          const deadline = start + maxMs;
          while (Date.now() < deadline) {
            const state = snapshot(selectors);
            const sawNames = expected.every(({ name: n, image }) => {
              if (image) return false;
              const stem = n.replace(/\\.[^.]+$/, '');
              return state.text.includes(n) || (stem.length >= 4 && state.text.includes(stem));
            });
            const sawChip = sawNames || state.count >= beforeCount + expected.length;
            const elapsed = Date.now() - start;
            if (!state.busy && sawChip && elapsed >= 400) {
              return { ready: true, sawChip, elapsed };
            }
            await sleep(250);
          }
          return { ready: false };
        }`,
        [{ composer: DOM_SELECTORS.composer }, expected, timeoutMs, beforeCount],
        { awaitPromise: true, timeoutMs: timeoutMs + 3000 },
      )
      .catch((cause) => {
        throw new AdapterError('page_not_ready', 'Could not verify attachment upload completion; prompt was not submitted.', { cause, retryable: true });
      });
    if (result?.ready !== true) {
      throw new AdapterError('page_not_ready', 'Attachment uploads did not finish in time; prompt was not submitted.', { retryable: true });
    }
  }

  /** Share generated-file discovery, downloads and sanitization across live/recovered turns. */
  private async collectGeneratedFiles(
    cdpSessionId: string, rawMarkdown: string, streamFiles: GeneratedFileRef[],
    excludeNames: Iterable<string> = [], scanDom = true,
  ): Promise<GeneratedFileRef[]> {
    const domGeneratedFiles = scanDom ? await this.detectGeneratedFilesInLatestAnswer(cdpSessionId).catch(
      (err) => {
        this.logger.warn('generated_file_scan_failed', {
          error: stripSignedAnswerUrls(err instanceof Error ? err.message : String(err)),
        });
        return [] as GeneratedFileRef[];
      },
    ) : [];
    const uploadedNames = new Set([...excludeNames].map((name) => name.trim().toLowerCase()));
    const mergedGeneratedFiles = mergeGeneratedFiles(
      mergeGeneratedFiles(
        streamFiles,
        extractGeneratedFilesFromMarkdown(rawMarkdown),
      ),
      domGeneratedFiles,
    ).filter((f) => !uploadedNames.has(f.filename.trim().toLowerCase()));

    const generatedFiles = stripSignedFileUrls(
      mergedGeneratedFiles.length > 0
        ? await this.downloadGeneratedFiles(cdpSessionId, mergedGeneratedFiles).catch((err) => {
            this.logger.warn('generated_file_download_batch_failed', {
              error: stripSignedAnswerUrls(err instanceof Error ? err.message : String(err)),
            });
            return mergedGeneratedFiles;
          })
        : [],
    );

    return generatedFiles;
  }

  private async detectGeneratedFilesInLatestAnswer(cdpSessionId: string): Promise<GeneratedFileRef[]> {
    const scanOnce = async (): Promise<GeneratedFileRef[]> => {
      const raw = await this.cdp.callFunction<
        Array<{ filename: string; url?: string; byteSize?: number }>
      >(
        cdpSessionId,
        `function(selectors) {
        let containers = [];
        for (const s of selectors.answerContainers) {
          const found = Array.from(document.querySelectorAll(s));
          if (found.length > 0) {
            containers = found;
            break;
          }
        }
        if (containers.length === 0) return [];
        const latest = containers[containers.length - 1];

        const fileExtRe = /\\b([A-Za-z0-9][A-Za-z0-9._ -]{0,110}\\.(?:md|markdown|pdf|docx?|xlsx?|csv|tsv|pptx?|zip|json|txt|html?|py|ts|js))\\b/i;
        const userUploadRe = /ppl-ai-file-upload|\\/web\\/direct-files\\/attachments\\//i;
        const urlHintRe = /ppl-ai-code-interpreter-files|\\/web\\/direct-files\\/|\\/rest\\/files\\/|\\/api\\/files\\/|response-content-disposition=attachment/i;
        const genericExportRe = /^(export|download as|save as|copy|share|rewrite|pdf|markdown|docx|artifact options)$/i;

        const out = [];
        const byKey = new Map();
        const pushFile = (filename, url, byteSize) => {
          const clean = (filename || '').trim();
          if (!clean || genericExportRe.test(clean)) return;
          const safeUrl = url && /^https?:\\/\\//i.test(url) && !userUploadRe.test(url) ? url : undefined;
          const safeSize = typeof byteSize === 'number' && Number.isFinite(byteSize) && byteSize > 0 ? byteSize : undefined;
          const key = clean.toLowerCase();
          const existing = byKey.get(key);
          if (existing) {
            if (!existing.url && safeUrl) existing.url = safeUrl;
            if (!existing.byteSize && safeSize) existing.byteSize = safeSize;
            return;
          }
          const entry = { filename: clean };
          if (safeUrl) entry.url = safeUrl;
          if (safeSize) entry.byteSize = safeSize;
          byKey.set(key, entry);
          out.push(entry);
        };

        const extractAssetFromFiber = (el) => {
          try {
            const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
            let fiber = fk ? el[fk] : null;
            for (let hop = 0; hop < 35 && fiber; hop++, fiber = fiber.return) {
              const props = fiber.memoizedProps;
              if (!props || typeof props !== 'object') continue;
              const asset = props.asset && typeof props.asset === 'object' ? props.asset : null;
              if (asset && (asset.doc_file || Array.isArray(asset.download_info))) {
                const dlList = Array.isArray(asset.download_info) ? asset.download_info : [];
                const dl = dlList.find((d) => d && typeof d.url === 'string' && d.url && !userUploadRe.test(d.url)) || null;
                const df = asset.doc_file && typeof asset.doc_file === 'object' ? asset.doc_file : null;
                const url = (dl && typeof dl.url === 'string' ? dl.url : null) || (df && typeof df.url === 'string' ? df.url : null);
                const filename =
                  (dl && typeof dl.filename === 'string' && dl.filename) ||
                  (df && typeof df.filename === 'string' && df.filename) ||
                  (df && typeof df.name === 'string' && df.name) ||
                  (typeof asset.name === 'string' ? asset.name : '');
                const byteSize =
                  (dl && typeof dl.size === 'number' ? dl.size : undefined) ??
                  (df && typeof df.file_size === 'number' ? df.file_size : undefined);
                if (filename || url) {
                  return { filename, url, byteSize };
                }
              }
            }
          } catch {}
          return null;
        };

        // 1. Perplexity Artifact cards inside the latest answer (button[aria-label="Artifact options"])
        const artifactOptionBtns = Array.from(
          latest.querySelectorAll('button[aria-label="Artifact options"], button[aria-label*="Artifact" i]'),
        );
        for (const optBtn of artifactOptionBtns) {
          const fiberAsset = extractAssetFromFiber(optBtn);
          if (fiberAsset && fiberAsset.filename) {
            pushFile(fiberAsset.filename, fiberAsset.url, fiberAsset.byteSize);
            continue;
          }

          let card = optBtn.parentElement;
          let title = '';
          for (let depth = 0; depth < 6 && card && card !== latest; depth++, card = card.parentElement) {
            const sibBtns = Array.from(card.querySelectorAll('button[aria-label]'))
              .map((b) => (b.getAttribute('aria-label') || '').trim())
              .filter((lbl) => lbl && !/^artifact options$/i.test(lbl));
            if (sibBtns.length > 0) {
              title = sibBtns[0];
              break;
            }
            const cardTxt = (card.innerText || '').trim();
            if (cardTxt && cardTxt.length <= 200) {
              const firstLine = cardTxt.split(/\\r?\\n/)[0]?.trim() || '';
              if (firstLine) {
                title = firstLine;
                break;
              }
            }
          }
          if (title) {
            const escaped = title.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&');
            const extMatch = (latest.innerText || '').match(
              new RegExp('(' + escaped + '\\\\.(?:md|markdown|pdf|docx?|xlsx?|csv|tsv|pptx?|zip|json|txt|html?|py|ts|js))', 'i'),
            );
            pushFile(extMatch ? extMatch[1] : title, fiberAsset?.url, fiberAsset?.byteSize);
          } else if (fiberAsset?.url) {
            pushFile('generated-artifact', fiberAsset.url, fiberAsset.byteSize);
          } else {
            pushFile('generated-artifact', undefined, undefined);
          }
        }

        // 2. Direct download anchors or Perplexity sandbox file links inside the latest answer
        for (const a of Array.from(latest.querySelectorAll('a[href]'))) {
          const href = a.getAttribute('href') || '';
          if (userUploadRe.test(href)) continue;
          const hasDownload = a.hasAttribute('download');
          const matchesUrl = urlHintRe.test(href);
          if (!hasDownload && !matchesUrl) continue;
          const dlAttr = (a.getAttribute('download') || '').trim();
          const text = (a.innerText || a.getAttribute('aria-label') || '').trim();
          const m = (dlAttr && fileExtRe.exec(dlAttr)) || fileExtRe.exec(text) || fileExtRe.exec(href);
          pushFile(m ? m[1] : dlAttr || text || 'generated-file', href, undefined);
        }

        return out;
      }`,
        [{ answerContainers: DOM_SELECTORS.answerContainers }],
        { awaitPromise: false, timeoutMs: 5000 },
      );
      return Array.isArray(raw) ? raw : [];
    };

    // Wait briefly so React commits the final answer container + any Artifact card after SSE finishes
    await sleep(450);
    const first = await scanOnce();
    if (first.length > 0 && first.some((f) => Boolean(f.url))) return first;
    await sleep(450);
    const second = await scanOnce();
    return second.length > 0 ? mergeGeneratedFiles(first, second) : first;
  }

  /**
   * Auto-download Perplexity-generated files (via their signed CloudFront/Perplexity download URL)
   * inside Managed Chromium and save them to `this.paths.downloadsDir` so T3 Code can open them
   * with a single click. Never throws; files without a valid download URL simply remain remote-only.
   */
  private async downloadGeneratedFiles(
    cdpSessionId: string,
    files: GeneratedFileRef[],
  ): Promise<GeneratedFileRef[]> {
    const results: GeneratedFileRef[] = [];

    for (const file of files) {
      const next: GeneratedFileRef = { ...file };
      if (!next.url || !isAllowedGeneratedFileDownloadUrl(next.url)) {
        results.push(next);
        continue;
      }

      try {
        const sameOrigin = new URL(next.url).origin === PERPLEXITY_ORIGIN;
        const fetched = await this.cdp.callFunction<{
          ok: boolean;
          base64?: string;
          byteSize?: number;
          status?: number;
          reason?: string;
        }>(
          cdpSessionId,
          `async function(url, maxBytes, includeCreds) {
            try {
              const res = await fetch(url, { ...(includeCreds ? { credentials: 'include' } : {}), signal: AbortSignal.timeout(25_000) });
              if (!res.ok) return { ok: false, status: res.status };
              const cl = Number(res.headers.get('content-length') || '0');
              if (!res.body) return { ok: false, reason: 'empty', byteSize: 0 };
              if (Number.isFinite(cl) && cl > maxBytes) {
                void res.body.cancel().catch(() => {});
                return { ok: false, reason: 'too_large', byteSize: cl };
              }
              const reader = res.body.getReader();
              const parts = [];
              let byteSize = 0;
              try {
                while (true) {
                  const { value, done } = await reader.read();
                  if (done) break;
                  byteSize += value.byteLength;
                  if (byteSize > maxBytes) return { ok: false, reason: 'too_large', byteSize };
                  parts.push(value);
                }
              } finally {
                void reader.cancel().catch(() => {});
                reader.releaseLock();
              }
              if (!byteSize) return { ok: false, reason: 'empty', byteSize: 0 };
              const bytes = new Uint8Array(byteSize);
              let offset = 0;
              for (const part of parts) {
                bytes.set(part, offset);
                offset += part.byteLength;
              }
              const chunks = [];
              const CHUNK = 0x8000;
              for (let i = 0; i < bytes.length; i += CHUNK) {
                chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
              }
              return { ok: true, base64: btoa(chunks.join('')), byteSize };
            } catch (err) {
              return { ok: false, reason: String(err) };
            }
          }`,
          [next.url, MAX_GENERATED_FILE_BYTES, sameOrigin],
          { awaitPromise: true, timeoutMs: 30_000 },
        );

        if (fetched?.ok && typeof fetched.base64 === 'string') {
          const buf = Buffer.from(fetched.base64, 'base64');
          if (buf.byteLength > 0 && buf.byteLength <= MAX_GENERATED_FILE_BYTES) {
            fs.mkdirSync(this.paths.downloadsDir, { recursive: true });
            const destPath = resolveUniqueDownloadPath(this.paths.downloadsDir, next.filename);
            const tmpPath = `${destPath}.tmp-${crypto.randomBytes(4).toString('hex')}`;
            fs.writeFileSync(tmpPath, buf, { mode: 0o644 });
            fs.renameSync(tmpPath, destPath);
            next.localPath = destPath;
            next.byteSize = buf.byteLength;
            next.filename = path.basename(destPath);
            this.logger.info('generated_file_downloaded', {
              filename: next.filename,
              byteSize: buf.byteLength,
            });
          }
        } else {
          this.logger.warn('generated_file_download_skipped', {
            filename: sanitizeDownloadFilename(next.filename),
            status: fetched?.status ?? null,
            reason: stripSignedAnswerUrls(fetched?.reason ?? 'fetch_failed'),
          });
        }
      } catch (err) {
        this.logger.warn('generated_file_download_failed', {
          filename: sanitizeDownloadFilename(next.filename),
          error: stripSignedAnswerUrls(err instanceof Error ? err.message : String(err)),
        });
      }

      results.push(next);
    }

    return results;
  }

  /**
   * Detach the session; close the tab only if this adapter created it.
   */
  async releaseSessionTab(acpSessionId: string): Promise<void> {
    const tab = this.tabs.get(acpSessionId);
    if (!tab) return;
    for (const recovery of [...this.recoverStreams.values()]) {
      if (recovery.cdpSessionId === tab.cdpSessionId) recovery.cancel();
    }
    this.tabs.delete(acpSessionId);
    this.activeStreams.delete(tab.cdpSessionId);
    this.armedRewrites.delete(tab.cdpSessionId);
    await this.cdp.detachFromTarget(tab.cdpSessionId);
    if (tab.createdByAdapter) await this.cdp.closeTarget(tab.targetId);
  }
}

/** Self-contained page function, exposed for offline VM validation. */
export function buildRecoveryReconnectScript(): string {
  return `async function(url, recoverId) {
    const MAX_RAW_BYTES = 48 * 1024 * 1024;
    const MAX_BUFFER_CHARS = 8 * 1024 * 1024;
    const MAX_RAW_FRAMES = 65536;
    let status = null, timedOut = false, done = false, overflow = false, ok = false;
    let reader = null, buffer = '', byteCount = 0, frameCount = 0;
    const emit = (event) => window.${ACP_BINDING_NAME}(JSON.stringify({ ...event, recoverId }));
    const decoder = new TextDecoder();
    const controller = new AbortController();
    const timeout = () => {
      timedOut = true;
      controller.abort(new DOMException('Reconnect deadline exceeded', 'TimeoutError'));
    };
    const overallTimer = setTimeout(timeout, 20000);
    let idleTimer;
    const resetIdle = () => { clearTimeout(idleTimer); idleTimer = setTimeout(timeout, 5000); };
    resetIdle();
    const bounded = (operation) => new Promise((resolve, reject) => {
      const abort = () => reject(controller.signal.reason);
      if (controller.signal.aborted) { abort(); return; }
      controller.signal.addEventListener('abort', abort, { once: true });
      Promise.resolve(operation).then(
        (value) => { controller.signal.removeEventListener('abort', abort); resolve(value); },
        (err) => { controller.signal.removeEventListener('abort', abort); reject(err); },
      );
    });
    const failOverflow = () => {
      overflow = true;
      buffer = '';
      throw new Error('Reconnect frame limit exceeded');
    };
    const parseBlock = (block) => {
      const data = block.split(/\\r?\\n/).filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart()).join('\\n');
      if (data === '[DONE]') { done = true; return; }
      let frame;
      try { frame = JSON.parse(data); } catch { return; }
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return;
      if (++frameCount > MAX_RAW_FRAMES) failOverflow();
      emit({ kind: 'recover_frame', data: frame });
    };
    const parse = (tail) => {
      const blocks = buffer.split(/\\r?\\n\\r?\\n/);
      buffer = blocks.pop() || '';
      for (const block of blocks) parseBlock(block);
      if (tail && buffer.trim()) { parseBlock(buffer); buffer = ''; }
    };
    try {
      const res = await bounded(fetch(url, { credentials: 'include', signal: controller.signal }));
      status = res.status ?? null;
      if (!res.ok || !res.body) return;
      reader = res.body.getReader();
      while (true) {
        const chunk = await bounded(reader.read());
        if (chunk.done) { buffer += decoder.decode(); parse(true); break; }
        byteCount += chunk.value.byteLength;
        if (byteCount > MAX_RAW_BYTES) failOverflow();
        if (chunk.value.byteLength) resetIdle();
        buffer += decoder.decode(chunk.value, { stream: true });
        if (buffer.length > MAX_BUFFER_CHARS) failOverflow();
        parse(false);
      }
      ok = true;
    } catch (err) {
      timedOut ||= err?.name === 'TimeoutError';
      if (!overflow) {
        buffer += decoder.decode();
        try { parse(true); } catch {}
      }
    } finally {
      clearTimeout(overallTimer);
      clearTimeout(idleTimer);
      controller.abort();
      if (reader) {
        void reader.cancel().catch(() => {});
        try { reader.releaseLock(); } catch {}
      }
      emit({ kind: 'recover_end', ok, status, timedOut, done, overflow });
    }
  }`;
}

export const READ_DOM_SNAPSHOT_SCRIPT = `function(selectors) {
  const isVisible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const busy = selectors.stopButton.some((s) => isVisible(document.querySelector(s)));
  let containers = [];
  for (const s of selectors.answerContainers) {
    const found = Array.from(document.querySelectorAll(s));
    if (found.length > 0) {
      containers = found;
      break;
    }
  }
  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIV', 'DL', 'DT',
    'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER',
    'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE',
    'TBODY', 'TFOOT', 'THEAD', 'TR', 'UL',
  ]);
  const CELL_TAGS = new Set(['TD', 'TH']);
  const CODE_HEADER_TAGS = new Set(['BUTTON', 'DIV', 'HEADER', 'SPAN']);
  const COPY_BUTTON_TEXT_RE = /^(?:copy|copied)$/i;
  const prevElementSibling = (el) => {
    const parent = el?.parentNode;
    if (!parent || !parent.childNodes) return null;
    const nodes = Array.from(parent.childNodes);
    const idx = nodes.indexOf(el);
    for (let i = idx - 1; i >= 0; i--) {
      const n = nodes[i];
      if (n && n.nodeType === 1) return n;
      if (n && n.nodeType === 3 && String(n.nodeValue || '').trim()) return null;
    }
    return null;
  };
  const removeCopyButtons = (scope) => {
    if (!scope || scope.nodeType !== 1) return;
    const buttons = [];
    if (String(scope.tagName || '').toUpperCase() === 'BUTTON') buttons.push(scope);
    if (typeof scope.querySelectorAll === 'function') {
      buttons.push(...Array.from(scope.querySelectorAll('button')));
    }
    for (const btn of buttons) {
      if (btn.parentNode && COPY_BUTTON_TEXT_RE.test(String(btn.textContent ?? '').trim())) {
        btn.remove();
      }
    }
  };
  const stripCodeCopyButtons = (rootEl) => {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
    for (const pre of Array.from(rootEl.querySelectorAll('pre'))) {
      if (!pre.parentNode) continue;
      removeCopyButtons(pre);
      const prev = prevElementSibling(pre);
      if (prev && CODE_HEADER_TAGS.has(String(prev.tagName || '').toUpperCase())) {
        removeCopyButtons(prev);
      }
    }
  };
  const walkBlockText = (node) => {
    const parts = [];
    const appendNewline = () => {
      if (parts.length > 0 && !parts[parts.length - 1].endsWith('\\n')) {
        parts.push('\\n');
      }
    };
    const visit = (n, inPre) => {
      if (!n) return;
      if (n.nodeType === 3) {
        const raw = n.nodeValue || '';
        if (inPre) {
          parts.push(raw);
        } else {
          let collapsed = raw.replace(/[\\t\\r\\n ]+/g, ' ');
          const prev = parts.length ? parts[parts.length - 1] : '';
          if (!prev || prev.endsWith('\\n') || prev.endsWith(' ')) {
            collapsed = collapsed.replace(/^ +/, '');
          }
          if (collapsed) parts.push(collapsed);
        }
        return;
      }
      if (n.nodeType !== 1) return;
      const tag = String(n.tagName || '').toUpperCase();
      if (tag === 'BR') {
        parts.push('\\n');
        return;
      }
      if (tag === 'TR') {
        appendNewline();
        const cells = [];
        let hasCells = false;
        for (const child of Array.from(n.childNodes || [])) {
          if (child && child.nodeType === 1 && CELL_TAGS.has(String(child.tagName || '').toUpperCase())) {
            hasCells = true;
            cells.push(walkBlockText(child).replace(/\\n+/g, ' '));
          }
        }
        if (hasCells) {
          parts.push(cells.join(' | '));
        } else {
          for (const child of Array.from(n.childNodes || [])) visit(child, inPre);
        }
        appendNewline();
        return;
      }
      const isBlock = BLOCK_TAGS.has(tag);
      const nextPre = inPre || tag === 'PRE';
      if (isBlock) appendNewline();
      for (const child of Array.from(n.childNodes || [])) {
        visit(child, nextPre);
      }
      if (isBlock) appendNewline();
    };
    visit(node, false);
    return parts
      .join('')
      .replace(/[ \\t]+\\n/g, '\\n')
      .replace(/\\n{3,}/g, '\\n\\n')
      .trim();
  };
  const extractLegacyText = (clone) => {
    // Must match v2.0.5: innerText on a detached clone (in Chromium, textContent with <br> -> '\\n').
    try {
      if (typeof clone.innerText === 'string') {
        return clone.innerText.trim();
      }
    } catch {
      // Fall through to detached <br>-aware textContent fallback
    }
    const brClone = clone.cloneNode(true);
    brClone.querySelectorAll('br').forEach((b) => {
      if (typeof b.replaceWith === 'function') {
        b.replaceWith('\\n');
      } else if (b.parentNode && typeof document.createTextNode === 'function') {
        b.parentNode.replaceChild(document.createTextNode('\\n'), b);
      }
    });
    return String(brClone.textContent ?? '').trim();
  };
  const prepared = [];
  for (const c of containers) {
    const root = c.querySelector('[data-renderer]') || c;
    const clone = root.cloneNode(true);
    clone.querySelectorAll('.citation,[hidden],[aria-hidden="true"],script,style').forEach((n) => n.remove());
    const legacy = extractLegacyText(clone);
    if (!legacy) continue;
    const rectWidth =
      typeof root.getBoundingClientRect === 'function'
        ? Math.round(root.getBoundingClientRect().width || 0)
        : 0;
    const width = rectWidth || (typeof root.clientWidth === 'number' ? root.clientWidth : 0) || 800;
    clone.querySelectorAll('img,picture,video,svg,iframe,script,style').forEach((n) => n.remove());
    stripCodeCopyButtons(clone);
    prepared.push({ clone, legacy, width, display: '' });
  }
  if (prepared.length > 0 && document.body && typeof document.createElement === 'function') {
    const host = document.createElement('div');
    host.setAttribute(
      'style',
      'position:fixed;left:-100000px;top:0;visibility:visible;pointer-events:none;contain:layout style paint;',
    );
    for (const item of prepared) {
      const wrapper = document.createElement('div');
      wrapper.setAttribute('style', 'width:' + item.width + 'px;');
      wrapper.appendChild(item.clone);
      host.appendChild(wrapper);
    }
    document.body.appendChild(host);
    try {
      for (const item of prepared) {
        try {
          if (typeof item.clone.innerText === 'string') {
            item.display = item.clone.innerText.trim();
          }
        } catch {
          // Fall through to block-aware walker for this item
        }
      }
    } finally {
      if (typeof host.remove === 'function') {
        host.remove();
      } else if (host.parentNode && typeof host.parentNode.removeChild === 'function') {
        host.parentNode.removeChild(host);
      }
    }
  }
  for (const item of prepared) {
    const hasBlockNodes =
      typeof item.clone.querySelector === 'function' &&
      Boolean(item.clone.querySelector('p,h1,h2,h3,h4,h5,h6,li,pre,blockquote,div,tr,br,table'));
    const flatCloneText = String(item.clone.textContent ?? '').trim();
    if (!item.display || (hasBlockNodes && !item.display.includes('\\n') && item.display === flatCloneText)) {
      const walked = walkBlockText(item.clone);
      if (walked) {
        item.display = walked;
      }
    }
  }
  const answers = prepared.map((item) => item.display || item.legacy);
  const answersLegacy = prepared.map((item) => item.legacy);
  return {
    busy,
    answerCount: answersLegacy.length,
    lastAnswer: answers.length ? answers[answers.length - 1] : '',
    answers,
    lastAnswerLegacy: answersLegacy.length ? answersLegacy[answersLegacy.length - 1] : '',
    answersLegacy,
  };
}`;

export function hashDomAnswer(text: string): string {
  return crypto.createHash('sha256').update(normalizeWhitespace(text)).digest('hex');
}

function collectAttachmentNames(attachments: PromptAttachment[]): string[] {
  return [...new Set(attachments.flatMap((att) => [
    typeof att.filename === 'string' ? path.basename(att.filename) : '',
    typeof att.tempPath === 'string' ? path.basename(att.tempPath) : '',
  ])
    .map((name) => name.trim().toLowerCase().slice(0, 255)).filter(Boolean))].slice(0, 32);
}

export function hasNewDomAnswer(
  dom: { answerCount: number; lastAnswer: string; lastAnswerLegacy?: string },
  pending: Pick<PendingTurn, 'beforeCount' | 'beforeLastAnswerHash'>,
  streamText: string,
): boolean {
  if (!dom.lastAnswer?.trim()) return false;
  if (dom.answerCount > pending.beforeCount) return true;
  const legacyForHash = dom.lastAnswerLegacy ?? dom.lastAnswer;
  return dom.answerCount === pending.beforeCount && Boolean(pending.beforeLastAnswerHash) &&
    hashDomAnswer(legacyForHash) !== pending.beforeLastAnswerHash &&
    (!streamText.trim() || answersRoughlyMatch(dom.lastAnswer, streamText));
}

export interface ThreadSyncEvaluation {
  ok: boolean;
  reason: 'new_or_empty' | 'exact_count' | 'virtualized_tail_match' | 'diverged';
  message: string;
}

/**
 * Evaluate whether the live Perplexity DOM snapshot matches our local session journal.
 * Handles Perplexity's DOM virtualization on multi-turn threads (where older turns are
 * unmounted so `answerCount < localHistory.length`) by verifying that the last visible
 * DOM answer matches the latest local turn instead of false-triggering `chat_diverged`.
 */
export function evaluateThreadSync(
  webUrl: string | null,
  beforeSnapshot: { answerCount: number; lastAnswer: string; answers?: string[] },
  localHistory: HistoryTurn[],
): ThreadSyncEvaluation {
  if (!webUrl || localHistory.length === 0) {
    return { ok: true, reason: 'new_or_empty', message: '' };
  }
  if (beforeSnapshot.answerCount === localHistory.length) {
    return { ok: true, reason: 'exact_count', message: '' };
  }
  if (beforeSnapshot.answerCount > 0 && beforeSnapshot.answerCount < localHistory.length) {
    const lastLocal = localHistory[localHistory.length - 1]!;
    const expectedText = lastLocal.rawAnswer || lastLocal.answer || '';
    if (answersRoughlyMatch(beforeSnapshot.lastAnswer, expectedText)) {
      return { ok: true, reason: 'virtualized_tail_match', message: '' };
    }
  }
  const extraHint =
    beforeSnapshot.answerCount > localHistory.length
      ? `Perplexity web chat has ${beforeSnapshot.answerCount} turns (${beforeSnapshot.answerCount - localHistory.length} newer than this local thread). Run \`/sync\` to pull them in before sending.`
      : `Perplexity web chat shows ${beforeSnapshot.answerCount} turn(s), which does not match local thread (${localHistory.length} turns). Run \`/sync\` to reconcile before sending.`;
  return {
    ok: false,
    reason: 'diverged',
    message: extraHint,
  };
}

/**
 * Reconcile local session history with a live DOM snapshot without destroying older
 * locally recorded turns when Perplexity's DOM is virtualized.
 */
export function reconcileHistoryWithDom(
  domAnswers: string[],
  localHistory: HistoryTurn[],
  defaults: {
    modelId: string;
    thinking: ThinkingMode;
    searchMode: SearchMode;
    now: number;
  },
): HistoryTurn[] {
  // If DOM shows fewer answers than local history AND the visible last answer matches our
  // latest local turn, the older turns are merely virtualized off-screen — preserve full history!
  if (domAnswers.length > 0 && domAnswers.length < localHistory.length) {
    const lastDom = domAnswers[domAnswers.length - 1]!;
    const lastLocal = localHistory[localHistory.length - 1]!;
    if (answersRoughlyMatch(lastDom, lastLocal.rawAnswer || lastLocal.answer || '')) {
      return localHistory;
    }
  }

  return domAnswers.map((ans, idx) => {
    const prev = localHistory[idx];
    const keepExisting =
      prev && answersRoughlyMatch(ans, prev.rawAnswer || prev.answer || '');
    return {
      turnId: prev?.turnId || `sync-${idx + 1}`,
      prompt: prev?.prompt || `(Synced web turn #${idx + 1})`,
      answer: keepExisting ? prev.answer : ans,
      rawAnswer: keepExisting ? prev.rawAnswer || ans : ans,
      sources: keepExisting ? prev.sources : undefined,
      generatedFiles: keepExisting ? prev.generatedFiles : undefined,
      modelId: prev?.modelId || defaults.modelId,
      displayModel: prev?.displayModel ?? null,
      thinking: prev?.thinking || defaults.thinking,
      searchMode: prev?.searchMode || defaults.searchMode,
      completion: keepExisting ? prev.completion || 'synced' : 'synced',
      createdAt: prev?.createdAt || defaults.now,
      completedAt: prev?.completedAt || defaults.now,
    };
  });
}

export const MAX_GENERATED_FILE_BYTES = 25 * 1024 * 1024;


/**
 * Only permit HTTPS downloads from Perplexity's own origin or Perplexity's CloudFront/S3
 * artifact storage hosts, explicitly blocking user-upload attachment URLs and private/local hosts.
 */
export function isAllowedGeneratedFileDownloadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (USER_UPLOAD_URL_RE.test(rawUrl)) return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local')) return false;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) return false;
    return (
      host === 'perplexity.ai' ||
      host.endsWith('.perplexity.ai') ||
      host.endsWith('.cloudfront.net') ||
      host.endsWith('.amazonaws.com') ||
      /^ppl-ai-[a-z0-9-]+\./i.test(host)
    );
  } catch {
    return false;
  }
}

/**
 * Convert an untrusted artifact filename into a safe single-segment basename suitable for saving
 * inside `~/Downloads/perplexity-acp/` without path traversal, hidden dotfiles, or control chars.
 */
export function sanitizeDownloadFilename(rawName: string): string {
  const base = rawName.replace(/[\\/]+/g, '/').split('/').pop() || '';
  const cleaned = base
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'perplexity-file.txt';
  }
  if (cleaned.length <= 120) {
    return cleaned;
  }
  const ext = path.extname(cleaned).slice(0, 16);
  const stem = cleaned.slice(0, Math.max(1, 120 - ext.length)).trim();
  return `${stem}${ext}`;
}

/**
 * Resolve a collision-free destination path inside `downloadsDir` (`foo.md`, `foo-2.md`, ...).
 */
export function resolveUniqueDownloadPath(downloadsDir: string, rawFilename: string): string {
  const safeName = sanitizeDownloadFilename(rawFilename);
  const initial = path.join(downloadsDir, safeName);
  if (!fs.existsSync(initial)) {
    return initial;
  }
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let n = 2; n <= 999; n++) {
    const candidate = path.join(downloadsDir, `${stem}-${n}${ext}`);
    if (!fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(downloadsDir, `${stem}-${Date.now()}${ext}`);
}

/**
 * Strip expiring presigned CloudFront/S3 download URLs before persisting `GeneratedFileRef`s to
 * SQLite or emitting them over ACP, so signed credentials are never stored on disk.
 */
export function stripSignedFileUrls(files: GeneratedFileRef[]): GeneratedFileRef[] {
  return files.map((file) => {
    if (!file.url) return file;
    if (file.localPath || stripSignedUrl(file.url) !== file.url) {
      const { url: _omitted, ...rest } = file;
      return rest;
    }
    return file;
  });
}


function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
