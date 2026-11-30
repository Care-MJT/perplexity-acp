import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import { computeDoctorNextStep } from '../cli/ui.js';
import { getRuntimePaths, type RuntimePaths } from '../config/paths.js';
import { DaemonClient } from '../daemon/client.js';
import {
  formatGeneratedFilesCallout,
  normalizeWhitespace,
  normalizedStartsWith,
  StreamingCitationResolver,
} from '../perplexity/citations.js';
import { AdapterError } from '../types/errors.js';
import type {
  CatalogSnapshot,
  CitationSource,
  CitationStyle,
  DoctorReport,
  SessionRecord,
  StreamEvent,
  UsageQuotaSnapshot,
} from '../types/protocol.js';
import { preparePromptInput } from './attachments.js';
import {
  AVAILABLE_COMMANDS,
  parseSlashCommand,
  suggestSlashCommand,
  unwrapT3UserRequest,
} from './commands.js';
import { buildConfigOptions, buildModelState } from './config-options.js';

export interface AcpServerOptions {
  paths?: RuntimePaths;
  daemon?: DaemonClient;
  version?: string;
}

export function toAcpError(err: unknown): acp.RequestError {
  if (err instanceof acp.RequestError) {
    const data = err.data && typeof err.data === 'object' ? (err.data as Record<string, unknown>) : {};
    if (!('kind' in data)) {
      err.data = { kind: 'adapter_error', pending: null, ...data };
    }
    return err;
  }
  const ae = AdapterError.fromSerialized(err);
  return new acp.RequestError(ae.code, ae.message, {
    kind: ae.kind,
    pending: ae.pending,
    retryable: ae.retryable,
    ...(ae.details ? { details: ae.details } : {}),
  });
}

export function createPerplexityAcpBuilder(deps: {
  paths: RuntimePaths;
  daemon: DaemonClient;
  version: string;
}) {
  let isProviderProbeClient = false;
  let cachedProbeResult: {
    ready: boolean;
    accountHash: string | null;
    catalog: CatalogSnapshot;
    fromCache: boolean;
  } | null = null;
  const activeSlashCommands = new Set<string>();
  const sessionCitations = new Map<string, CitationStyle>();

  const runCachedProbe = async () => {
    if (cachedProbeResult) {
      return cachedProbeResult;
    }
    const res = await deps.daemon.call<{
      ready: boolean;
      accountHash: string | null;
      catalog: CatalogSnapshot;
      fromCache: boolean;
    }>('probe');
    cachedProbeResult = res;
    return res;
  };

  type AcpClientProxy = {
    notify(method: 'session/update', params: acp.SessionNotification): Promise<void>;
  };

  const sendAgentText = async (client: AcpClientProxy, sessionId: string, text: string) => {
    if (!text) return;
    await client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    });
  };

  const sendThoughtText = async (client: AcpClientProxy, sessionId: string, text: string) => {
    if (!text) return;
    await client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text },
      },
    });
  };

  const emitAvailableCommands = async (client: AcpClientProxy, sessionId: string) => {
    await client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: AVAILABLE_COMMANDS.map((c) => ({
          name: c.name,
          description: c.description,
        })),
      },
    });
  };

  const emitConfigOptions = async (
    client: AcpClientProxy,
    sessionId: string,
    session: Pick<SessionRecord, 'modelId' | 'thinking' | 'searchMode' | 'citations'>,
    catalog: CatalogSnapshot,
  ) => {
    sessionCitations.set(sessionId, session.citations);
    const configOptions = buildConfigOptions(session, catalog);
    await client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions,
      },
    });
    return configOptions;
  };

  const wrap = <TContext, TResult>(
    handler: (ctx: TContext) => Promise<TResult> | TResult,
  ) => {
    return async (ctx: TContext): Promise<TResult> => {
      try {
        return await handler(ctx);
      } catch (err) {
        throw toAcpError(err);
      }
    };
  };

  const builder = acp.agent({ name: 'perplexity-acp' });

  builder
    .onRequest('*', () => {
      throw new acp.RequestError(-32601, 'Method not supported by this agent.', {
        kind: 'unsupported',
        pending: null,
      });
    })
    .onRequest(
      'initialize',
      wrap((ctx) => {
        isProviderProbeClient = ctx.params.clientInfo?.name === 't3-code-provider-test';
        const supportsTerminalAuth = Boolean(
          ctx.params.clientCapabilities?.auth?.terminal ||
            (ctx.params.clientCapabilities?._meta as Record<string, unknown> | undefined)?.[
              'terminal-auth'
            ],
        );

        const authMethods: acp.AuthMethod[] = [];
        if (supportsTerminalAuth) {
          authMethods.push({
            id: 'perplexity-login',
            type: 'terminal',
            name: 'Sign in to Perplexity',
            description:
              'Downloads Managed Chromium if needed, opens Perplexity sign-in, and switches back to background mode automatically.',
            args: ['login'],
          });
        }
        authMethods.push({
          id: 'chromium',
          name: 'Use existing Perplexity session',
          description: 'Verify an already signed-in Perplexity profile.',
        });

        return {
          protocolVersion: acp.PROTOCOL_VERSION,
          agentInfo: {
            name: 'perplexity-acp',
            title: 'Perplexity',
            version: deps.version,
          },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: {
              image: true,
              audio: false,
              embeddedContext: true,
            },
            mcpCapabilities: {
              http: false,
              sse: false,
            },
            sessionCapabilities: {
              list: {},
            },
          },
          authMethods,
        };
      }),
    )
    .onRequest(
      'authenticate',
      wrap(async (ctx) => {
        if (ctx.params.methodId !== 'chromium') {
          throw new AdapterError(
            'invalid_request',
            `Unsupported authenticate methodId "${ctx.params.methodId}". Use terminal auth or "chromium".`,
          );
        }
        if (isProviderProbeClient) {
          await runCachedProbe();
          return {};
        }
        await deps.daemon.call('auth');
        return {};
      }),
    )
    .onRequest(
      'session/new',
      wrap(async (ctx) => {
        const client = ctx.client as unknown as AcpClientProxy;
        if (isProviderProbeClient) {
          const probed = await runCachedProbe();
          const defaultModel = probed.catalog.models[0];
          const anyToggleable = probed.catalog.models.some((m) => m.thinking.toggleable);
          const probeSession = {
            modelId: defaultModel?.id || 'best',
            thinking: anyToggleable
              ? defaultModel?.thinking.defaultOn
                ? ('on' as const)
                : ('off' as const)
              : ('auto' as const),
            searchMode: 'search' as const,
            citations: 'inline' as const,
          };
          const configOptions = buildConfigOptions(probeSession, probed.catalog);
          const models = buildModelState(probeSession, probed.catalog);
          const disposableId = `probe-${Date.now()}`;
          await emitAvailableCommands(client, disposableId);
          return { sessionId: disposableId, configOptions, models } as acp.NewSessionResponse;
        }

        const res = await deps.daemon.call<{
          sessionId: string;
          session: SessionRecord;
          catalog: CatalogSnapshot;
        }>('session_new', { cwd: ctx.params.cwd, passive: false });

        const configOptions = await emitConfigOptions(client, res.sessionId, res.session, res.catalog);
        const models = buildModelState(res.session, res.catalog);
        await emitAvailableCommands(client, res.sessionId);

        return {
          sessionId: res.sessionId,
          configOptions,
          models,
        } as acp.NewSessionResponse;
      }),
    )
    .onRequest(
      'session/load',
      wrap(async (ctx) => {
        const client = ctx.client as unknown as AcpClientProxy;
        const res = await deps.daemon.call<{
          session: SessionRecord;
          catalog: CatalogSnapshot;
          cwdMoved: boolean;
        }>('session_load', { sessionId: ctx.params.sessionId, cwd: ctx.params.cwd });

        for (const turn of res.session.history) {
          await client.notify('session/update', {
            sessionId: ctx.params.sessionId,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: turn.prompt },
            },
          });
          let reply = turn.answer;
          if (turn.generatedFiles && turn.generatedFiles.length > 0) {
            const callout = formatGeneratedFilesCallout(turn.generatedFiles, res.session.webUrl);
            if (callout) {
              reply = `${reply}\n\n${callout}`;
            }
          }
          if (turn.completion === 'recovered' && turn.notices && turn.notices.length > 0) {
            reply = `${reply}\n\n> **Note**: ${turn.notices.join(' ')}`;
          }
          await sendAgentText(client, ctx.params.sessionId, reply);
        }

        if (res.session.pending) {
          await sendAgentText(
            client,
            ctx.params.sessionId,
            '> **Pending turn detected**: This chat has an interrupted turn in flight. Run `/recover` to fetch the finished answer without resending, or `/abandon` to clear the lock.',
          );
        }

        const configOptions = await emitConfigOptions(
          client,
          ctx.params.sessionId,
          res.session,
          res.catalog,
        );
        const models = buildModelState(res.session, res.catalog);
        await emitAvailableCommands(client, ctx.params.sessionId);

        return {
          configOptions,
          models,
          ...(res.session.webUrl ? { _meta: { webUrl: res.session.webUrl } } : {}),
        } as acp.LoadSessionResponse;
      }),
    )
    .onRequest(
      'session/list',
      wrap(async () => {
        const res = await deps.daemon.call<{
          sessions: Array<{
            sessionId: string;
            cwd: string;
            title: string | null;
            updatedAt: string;
          }>;
        }>('session_list');
        return {
          sessions: res.sessions.map((s) => ({
            sessionId: s.sessionId,
            cwd: s.cwd,
            title: s.title,
            updatedAt: s.updatedAt,
          })),
        };
      }),
    )
    .onRequest(
      'session/set_config_option',
      wrap(async (ctx) => {
        const requestedValue = String(ctx.params.value);
        const res = await deps.daemon.call<{
          session: SessionRecord;
          catalog: CatalogSnapshot;
        }>('session_set_config', {
          sessionId: ctx.params.sessionId,
          configId: ctx.params.configId,
          value: requestedValue,
        });
        sessionCitations.set(ctx.params.sessionId, res.session.citations);
        const configOptions = buildConfigOptions(res.session, res.catalog);
        // If the client passed a recognized legacy/cached model alias (e.g. from an
        // upgrade or Perplexity model rename), echo the accepted value so strict ACP
        // hosts confirm selection while still publishing canonical catalog options.
        if (ctx.params.configId === 'model' && requestedValue && requestedValue !== res.session.modelId) {
          const modelOpt = configOptions.find((o) => o.id === 'model');
          if (modelOpt && modelOpt.type === 'select') {
            modelOpt.currentValue = requestedValue;
          }
        }
        return { configOptions };
      }),
    )
    .onRequest(
      'session/prompt',
      wrap(async (ctx) => {
        const client = ctx.client as unknown as AcpClientProxy;
        const { sessionId, prompt } = ctx.params;

        const textOnly = prompt
          .filter((b): b is Extract<acp.ContentBlock, { type: 'text' }> => b.type === 'text')
          .map((b) => b.text)
          .join('\n');
        const slash = prompt.every((b) => b.type === 'text') ? parseSlashCommand(textOnly) : null;

        if (slash) {
          activeSlashCommands.add(sessionId);
          try {
            const reply = await handleSlashCommand(
              deps.daemon,
              sessionId,
              slash.name,
              async (session, catalog) => {
                await emitConfigOptions(client, sessionId, session, catalog);
              },
            );
            await sendAgentText(client, sessionId, reply);
            return { stopReason: 'end_turn' as const };
          } finally {
            activeSlashCommands.delete(sessionId);
          }
        }

        const suggestedCommand = prompt.every((b) => b.type === 'text')
          ? suggestSlashCommand(textOnly)
          : null;
        if (suggestedCommand) {
          const rawCmd = unwrapT3UserRequest(textOnly);
          await sendAgentText(
            client,
            sessionId,
            `Unknown command \`${rawCmd}\`. Did you mean \`/${suggestedCommand}\`?`,
          );
          return { stopReason: 'end_turn' as const };
        }

        const prepared = preparePromptInput(prompt, deps.paths.tempAttachmentsDir);
        let streamedAnyAnswer = false;
        let streamedAnswer = '';
        let forwarding = true;
        let pendingForwards = Promise.resolve();
        // Stream callbacks cannot await notifications. Serialize them and consume failures
        // so a closed connection neither causes unhandled rejections nor further writes.
        const forward = (text: string, thought = false) => {
          pendingForwards = pendingForwards.then(async () => {
            if (!forwarding || ctx.signal.aborted) return;
            if (thought) await sendThoughtText(client, sessionId, text);
            else await sendAgentText(client, sessionId, text);
          }).catch(() => { forwarding = false; });
        };
        const sendFinalText = async (text: string) => {
          forward(text);
          await pendingForwards;
        };
        let lastCitations: CitationSource[] = [];
        const citationResolver = new StreamingCitationResolver(
          (sessionCitations.get(sessionId) ?? 'inline') === 'inline',
        );

        try {
          const res = await deps.daemon.call<{
            session: SessionRecord;
            done: Extract<StreamEvent, { type: 'done' }>;
          }>(
            'session_prompt',
            {
              sessionId,
              prompt: prepared.promptText,
              attachments: prepared.attachments,
            },
            {
              onEvent: (event) => {
                if (event.type === 'thought_delta') {
                  forward(event.text, true);
                } else if (event.type === 'status') {
                  forward(`${event.message}\n`, true);
                } else if (event.type === 'answer_delta') {
                  streamedAnyAnswer = true;
                  streamedAnswer += event.text;
                  const resolved = citationResolver.push(event.text);
                  if (resolved) {
                    forward(resolved);
                  }
                } else if (event.type === 'sources') {
                  lastCitations = event.sources;
                  citationResolver.setSources(event.sources);
                }
              },
            },
          );

          sessionCitations.set(sessionId, res.session.citations);
          const done = res.done;
          if (done.sources.length > 0) {
            citationResolver.setSources(done.sources);
          }

          await pendingForwards;
          const revised = !done.cancelled && (done.revised ||
            (streamedAnyAnswer && !normalizedStartsWith(done.rawAnswer, streamedAnswer)));
          if (!streamedAnyAnswer) {
            await sendFinalText(done.answer);
          } else {
            if (!revised) {
              await sendFinalText(citationResolver.push(unstreamedAnswerTail(streamedAnswer, done.rawAnswer)));
            }
            await sendFinalText(citationResolver.flush());
            if (revised && done.answer) {
              await sendFinalText(`\n\n---\n**Corrected final answer**\n\n${done.answer}`);
            } else {
              const sources = done.sources.length > 0 ? done.sources : lastCitations;
              if (res.session.citations !== 'off' && sources.length > 0) {
                const footerIdx = done.answer.lastIndexOf('\n\n---\n**Sources**\n');
                if (footerIdx !== -1) await sendFinalText(done.answer.slice(footerIdx));
              }
            }
          }

          if (done.cancelled) {
            if (done.notices.length > 0) {
              await sendFinalText(`\n\n> ${done.notices.join(' ')}`);
            }
            return {
              stopReason: 'cancelled' as const,
              _meta: { webUrl: done.webUrl, completion: done.completion, notices: done.notices },
            };
          }

          if (done.generatedFiles && done.generatedFiles.length > 0) {
            const callout = formatGeneratedFilesCallout(done.generatedFiles, done.webUrl);
            if (callout) {
              await sendFinalText(`\n\n${callout}`);
            }
          }

          if (done.notices.length > 0) {
            await sendFinalText(`\n\n> **Note**: ${done.notices.join(' ')}`);
          }

          return {
            stopReason: 'end_turn' as const,
            _meta: {
              webUrl: done.webUrl,
              completion: done.completion,
              displayModel: done.displayModel,
              substituted: done.substituted,
              citationsCount: done.sources.length,
              generatedFilesCount: done.generatedFiles?.length ?? 0,
              notices: done.notices,
            },
          };
        } finally {
          await pendingForwards;
          prepared.cleanup();
        }
      }),
    )
    .onNotification('session/cancel', (ctx) => {
      if (activeSlashCommands.has(ctx.params.sessionId)) {
        return;
      }
      void deps.daemon.call('session_cancel', { sessionId: ctx.params.sessionId }).catch(() => {});
    });

  return builder;
}

export function startAcpStdioServer(options: AcpServerOptions = {}) {
  const paths = options.paths ?? getRuntimePaths();
  const daemon = options.daemon ?? new DaemonClient({ paths });
  const version = options.version ?? '2.0.7';

  const outputStream = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
  const inputStream = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const stream = acp.ndJsonStream(outputStream, inputStream);

  const builder = createPerplexityAcpBuilder({ paths, daemon, version });
  const connection = builder.connect(stream);

  process.stdin.on('end', () => {
    daemon.close();
  });

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.once(sig, () => {
      daemon.close();
      process.exit(0);
    });
  }

  return connection;
}

async function handleSlashCommand(
  daemon: DaemonClient,
  sessionId: string,
  command: string,
  onCatalogRefreshed: (session: SessionRecord, catalog: CatalogSnapshot) => Promise<void>,
): Promise<string> {
  switch (command) {
    case 'status': {
      const res = await daemon.call<{
        session: SessionRecord;
        chromium: {
          installed: boolean;
          runningCdpPid: number | null;
          manualLoginActive: boolean;
          headless?: boolean;
        };
        cdpConnected: boolean;
        openTabs: number;
        catalogAgeSeconds: number | null;
        activePrompt?: boolean;
        otherPendingCount?: number;
        otherActiveCount?: number;
      }>('session_status', { sessionId });
      const s = res.session;
      const windowMode = res.chromium.headless ? 'headless (`--headless=new`)' : 'minimized window';
      const turnSuffix = s.pending
        ? res.activePrompt
          ? ' (**1 turn in progress**)'
          : ' (**1 pending turn** — run `/recover` or `/abandon`)'
        : '';
      const otherPendingLines: string[] = [];
      if (res.otherPendingCount && res.otherPendingCount > 0) {
        otherPendingLines.push(
          `- **Other pending sessions**: ${res.otherPendingCount} other session${res.otherPendingCount === 1 ? '' : 's'} ${res.otherPendingCount === 1 ? 'has' : 'have'} unresolved pending turns — see \`perplexity-acp list\``,
        );
      }
      if (res.otherActiveCount && res.otherActiveCount > 0) {
        otherPendingLines.push(
          `- **Other active sessions**: ${res.otherActiveCount} other session${res.otherActiveCount === 1 ? '' : 's'} ${res.otherActiveCount === 1 ? 'has a turn' : 'have turns'} in progress`,
        );
      }
      return [
        '### Perplexity ACP Status',
        `- **Mode**: Research & Web-Grounded Synthesis (Managed Chromium CDP, ${windowMode})`,
        `- **Model**: \`${s.modelId}\` (Thinking: \`${s.thinking}\`, Search: \`${s.searchMode}\`, Citations: \`${s.citations}\`)`,
        `- **Web thread**: ${s.webUrl ? `[Open in Perplexity](${s.webUrl})` : '_Not started yet_'}`,
        `- **Turns**: ${s.history.length}${turnSuffix}`,
        ...otherPendingLines,
        `- **Browser**: ${res.cdpConnected ? `Connected (${res.openTabs} active tab${res.openTabs === 1 ? '' : 's'})` : 'Idle (connects on next turn)'}`,
        `- **Catalog cache age**: ${res.catalogAgeSeconds !== null ? `${res.catalogAgeSeconds}s` : 'not cached'}`,
      ].join('\n');
    }

    case 'models': {
      const [{ catalog }, statusRes] = await Promise.all([
        daemon.call<{ catalog: CatalogSnapshot }>('models', { forceRefresh: true }),
        daemon.call<{ session: SessionRecord }>('session_status', { sessionId }),
      ]);
      await onCatalogRefreshed(statusRes.session, catalog);
      const lines = catalog.models.map(
        (m) =>
          `- **${m.label}** (\`${m.id}\`)${m.thinking.toggleable ? ' — Thinking toggleable' : ''}`,
      );
      return `### Perplexity Models (${catalog.models.length}, source: \`${catalog.source}\`)\n${lines.join('\n')}`;
    }

    case 'usage': {
      const res = await daemon.call<{
        quota: UsageQuotaSnapshot;
        sessionUsage: SessionRecord['usage'] | null;
      }>('usage', { sessionId });
      const q = res.quota;
      const fmt = (v: number | null) => (v === null ? 'unavailable' : String(v));
      return [
        '### Perplexity Usage & Quotas',
        `- **Remaining Pro searches**: ${fmt(q.remainingPro)}`,
        `- **Remaining Deep Research**: ${fmt(q.remainingResearch)}`,
        `- **Remaining Labs**: ${fmt(q.remainingLabs)}`,
        `- **Remaining Agentic Research**: ${fmt(q.remainingAgenticResearch)}`,
        `- **Session turns**: ${res.sessionUsage?.turns ?? 0}`,
        '',
        '_Note: Perplexity web sessions do not expose token/context-window counts, so ACP `usage_update` context bars are not reported._',
      ].join('\n');
    }

    case 'recover': {
      const res = await daemon.call<{
        recovered: boolean;
        message: string;
        answer?: string;
        session?: SessionRecord;
      }>('session_recover', { sessionId });
      if (res.recovered && res.answer) {
        const turn = res.session?.history.at(-1);
        const callout = formatGeneratedFilesCallout(turn?.generatedFiles ?? [], res.session?.webUrl ?? null);
        return `> ${res.message}\n\n${res.answer}${callout ? `\n\n${callout}` : ''}`;
      }
      return res.message;
    }

    case 'sync': {
      const res = await daemon.call<{ syncedTurns: number }>('session_sync', { sessionId });
      return `Synced local thread journal with Perplexity web thread (**${res.syncedTurns}** turn${res.syncedTurns === 1 ? '' : 's'}).`;
    }

    case 'abandon': {
      const res = await daemon.call<{ message: string }>('session_abandon', { sessionId });
      return res.message;
    }

    case 'doctor': {
      const report = await daemon.call<DoctorReport>('doctor', { liveProbe: true });
      return formatDoctorMarkdown(report);
    }

    default:
      return `Unknown command: /${command}`;
  }
}

// Compare normalized whitespace, but retain the final Markdown's original spacing in its tail.
function unstreamedAnswerTail(streamed: string, rawFinal: string): string {
  if (rawFinal.startsWith(streamed)) return rawFinal.slice(streamed.length);
  const prefix = normalizeWhitespace(streamed);
  const final = rawFinal.trimStart();
  const normalized = final.replace(/\s+/g, ' ').trimEnd();
  if (!prefix || normalized === prefix || !normalized.startsWith(prefix)) return '';
  let length = 0;
  for (const part of final.matchAll(/\s+|\S/g)) {
    if (++length === prefix.length) {
      const tail = final.slice(part.index + part[0].length);
      const trailingWhitespace = streamed.match(/\s+$/)?.[0];
      if (!trailingWhitespace) return tail;
      // Remove the separator already emitted, preserving any remaining code indentation.
      return tail.startsWith(trailingWhitespace) ? tail.slice(trailingWhitespace.length) : tail.trimStart();
    }
  }
  return '';
}

function formatPendingAge(ageMinutes: number): string {
  if (ageMinutes < 60) return `${ageMinutes}m`;
  if (ageMinutes < 24 * 60) {
    const h = Math.floor(ageMinutes / 60);
    const m = ageMinutes % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(ageMinutes / (24 * 60));
  const h = Math.floor((ageMinutes % (24 * 60)) / 60);
  return h > 0 ? `${d}d ${h}h` : `${d}d`;
}

export function formatDoctorMarkdown(report: DoctorReport): string {
  const contractLines = report.contract
    ? Object.entries(report.contract.checks).map(
        ([k, v]) => `  - \`${k}\`: ${v.ok ? 'OK' : 'FAIL'}${v.detail ? ` (${v.detail})` : ''}`,
      )
    : ['  - _Skipped (browser offline or not signed in)_'];

  const diagLines: string[] = [];
  if (report.diagnostics) {
    const d = report.diagnostics;
    const cp = d.cookiePolicy;
    const cs = d.cookieStorePresence;
    diagLines.push(
      `- **Persistence Diagnostics**: display=${d.displaySessionAvailable ? 'ok' : 'unavailable'}, ` +
        `cookies(default=\`${cp.defaultSetting}\`, account=\`${cp.accountDefaultSetting}\`, perplexity=\`${cp.perplexityException}\`, ` +
        `browserSignin=\`${cp.browserSigninAllowed === null ? 'unset' : String(cp.browserSigninAllowed)}\`, mdmConflict=\`${cp.managedPolicyConflict}\`), ` +
        `cookieStore(${cs.fileExists ? `${cs.perplexityCookieCount} perplexity / ${cs.persistentCount} persistent` : 'absent'})`,
    );
  }

  const pendingLines: string[] = [];
  if (report.pending) {
    if (report.pending.count === 0) {
      pendingLines.push('- **Pending Turns**: 0');
    } else {
      const hasStale = report.pending.oldest.some((entry) => entry.ageMinutes >= 24 * 60);
      const isOfflineSnapshot = Boolean(report.pending.note) || !report.daemon.connected;
      const label = isOfflineSnapshot ? 'pending' : 'unresolved';
      pendingLines.push(
        `- **Pending Turns**: ${report.pending.count} ${label}${hasStale ? ' (warning: at least one older than 24h)' : ''} — run \`perplexity-acp recover <sessionId>\` or \`perplexity-acp abandon <sessionId>\``,
      );
      if (report.pending.note) {
        pendingLines.push(`  - _Note_: ${report.pending.note}`);
      }
      for (const entry of report.pending.oldest) {
        pendingLines.push(
          `  - \`${entry.sessionId}\`: age ${formatPendingAge(entry.ageMinutes)}, webUrl=${entry.hasWebUrl ? 'yes' : 'no'}, backendUuid=${entry.hasBackendUuid ? 'yes' : 'no'}`,
        );
      }
    }
  }

  const nextStep = computeDoctorNextStep(report);

  return [
    `### Perplexity ACP Doctor (\`v${report.version}\`)`,
    `- **Runtime**: Node \`${report.nodeVersion}\` on \`${report.platform}\``,
    `- **Managed Chromium**: ${report.chromium.installed ? 'Installed' : 'Not installed'} (${report.chromium.headless ? 'headless `--headless=new`' : 'minimized window'})${report.chromium.manifestStale ? ' (update available)' : ''}${report.chromium.manualLoginActive ? ' (manual login open)' : ''}`,
    `- **Daemon / CDP**: PID \`${report.daemon.pid ?? 'none'}\`, CDP ${report.daemon.cdpConnected ? 'connected' : 'idle'}, ${report.daemon.openTabs} tab(s)`,
    `- **Auth**: ${report.auth.signedIn ? 'Signed in' : `Not signed in${report.auth.errorKind ? ` (${report.auth.errorKind})` : ''}`}`,
    `- **Catalog Cache**: ${report.catalog.count} model(s), source \`${report.catalog.source ?? 'none'}\`, age ${report.catalog.ageSeconds ?? '-'}s`,
    ...diagLines,
    ...pendingLines,
    '- **Frontend Contract**:',
    ...contractLines,
    `- **Recent redacted events**: ${report.recentEvents.length} recorded in \`events.jsonl\``,
    `- **Next step**: ${nextStep.text}`,
  ].join('\n');
}
