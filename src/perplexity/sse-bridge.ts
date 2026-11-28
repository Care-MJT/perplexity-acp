import type { CitationSource, GeneratedFileRef, StreamEvent } from '../types/protocol.js';
import { normalizedStartsWith } from './citations.js';
import { stripSignedUrl } from './signed-urls.js';

export const ACP_BINDING_NAME = '__pplxAcpEvent';

/**
 * Pure W3C standard preload script installed once per page via
 * `Page.addScriptToEvaluateOnNewDocument`.
 *
 * - Zero webpack chunk regexes (`pplx-stream__*.js`, `platform-core__*.js`)
 * - Zero minified symbol patching (`module.E.SSE`, `client.kn`)
 * - Wraps standard `window.fetch` ONLY for `/rest/sse/perplexity_ask`
 * - Tees `response.body` so Perplexity's own UI consumes the untouched stream
 *   while our reader emits SSE frames immediately to Node via `Runtime.addBinding`.
 */
export function buildFetchBridgeScript(): string {
  return `(() => {
    const version = 20603;
    if (window.__pplxAcpFetchBridgeVersion === version) return;
    // v2.0.5 hid the native fetch in a closure. Leave that working wrapper alone;
    // the new bridge installs on the next navigation via Page.addScriptToEvaluateOnNewDocument.
    let origFetch = window.__pplxAcpOrigFetch;
    if (window.__pplxAcpFetchBridgeInstalled && !origFetch) {
      return;
    }
    origFetch ||= window.fetch.bind(window);
    window.__pplxAcpOrigFetch = origFetch;
    window.__pplxAcpFetchBridgeInstalled = true;
    window.__pplxAcpFetchBridgeVersion = version;

    const emit = (payload) => {
      try {
        if (window.__pplxAcpFetchBridgeVersion === version && typeof window.${ACP_BINDING_NAME} === 'function') {
          window.${ACP_BINDING_NAME}(JSON.stringify({ ...payload, bridgeVersion: version }));
        }
      } catch {}
    };

    window.fetch = async function patchedFetch(input, init) {
      let urlStr = '';
      try {
        urlStr = typeof input === 'string'
          ? input
          : (input && typeof input === 'object' && 'url' in input ? String(input.url) : String(input));
      } catch {}

      let pathname = '';
      try {
        pathname = new URL(urlStr, window.location.origin).pathname;
      } catch {}

      const isAskSse = pathname === '/rest/sse/perplexity_ask';
      if (!isAskSse) {
        return origFetch(input, init);
      }

      const streamId = 's_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      let requestModelPreference = null;
      try {
        const bodyText = typeof init?.body === 'string' ? init.body : null;
        if (bodyText) {
          const parsedBody = JSON.parse(bodyText);
          requestModelPreference = parsedBody?.params?.model_preference ?? null;
        }
      } catch {}

      emit({
        kind: 'sse_open',
        streamId,
        pathname,
        requestModelPreference,
      });

      let response;
      try {
        response = await origFetch(input, init);
      } catch (err) {
        emit({
          kind: 'sse_network_error',
          streamId,
          pathname,
          message: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }

      if (!response.ok) {
        emit({
          kind: 'sse_http_error',
          streamId,
          pathname,
          status: response.status,
          statusText: response.statusText || '',
        });
        return response;
      }

      if (!response.body || typeof response.body.tee !== 'function') {
        emit({ kind: 'sse_close', streamId, pathname, status: response.status });
        return response;
      }

      const [uiBranch, observerBranch] = response.body.tee();
      const reader = observerBranch.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const flushBlock = (block) => {
        const dataLines = [];
        let eventName = 'message';
        for (const line of block.split(/\\r?\\n/)) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        const data = dataLines.join('\\n');
        if (data === '[DONE]') emit({ kind: 'sse_done_marker', streamId, pathname });
        else if (dataLines.length) {
          try { emit({ kind: 'sse_frame', streamId, pathname, eventName, data: JSON.parse(data) }); }
          catch {} // Ignore incomplete JSON and keepalives.
        }
      };
      const flushBuffer = (tail) => {
        const blocks = buffer.split(/\\r?\\n\\r?\\n/);
        buffer = blocks.pop() || '';
        for (const block of blocks) flushBlock(block);
        // A complete JSON data block can survive an abort without its final blank line.
        if (tail && buffer.trim()) { flushBlock(buffer); buffer = ''; }
      };
      (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            if (buffer.length > 8 * 1024 * 1024) throw new Error('SSE frame exceeds the 8 MB limit');
            flushBuffer(false);
          }
          buffer += decoder.decode();
          flushBuffer(true);
        } catch (err) {
          // Do not parse an oversized buffer as a valid final answer.
          if (buffer.length <= 8 * 1024 * 1024) {
            buffer += decoder.decode();
            flushBuffer(true);
          }
          emit({
            kind: 'sse_read_error',
            streamId,
            pathname,
            name: err?.name,
            pageAborted: Boolean(init?.signal?.aborted ||
              (typeof Request !== 'undefined' && input instanceof Request && input.signal?.aborted)),
            message: err instanceof Error ? err.message : String(err),
          });
        } finally {
          void reader.cancel().catch(() => {});
          reader.releaseLock();
          emit({ kind: 'sse_close', streamId, pathname, status: response.status });
        }
      })();

      return new Response(uiBranch, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    };
  })();`;
}

function isAnswerTextPatchPath(op: string, path: string): boolean {
  return (path.endsWith('/text') && (op === 'replace' || op === 'add')) ||
    (path.includes('/chunks') && (op === 'add' || op === 'append'));
}

/** Status-only step completion is not proof that the answer finished. */
export function isFinalAnswerFrame(
  frame: Record<string, unknown>, answerText = '', itemVariants: ReadonlyMap<string, string> = new Map(),
): boolean {
  if (frame.final_sse_message === false) return false;
  // The explicit final flag is authoritative regardless of the server's step name.
  if (frame.final_sse_message === true) return true;
  if (typeof frame.step_type === 'string' && !['FINAL', 'ANSWER', 'FINAL_ANSWER'].includes(frame.step_type)) return false;
  const hasAnswer = (value: unknown, answerVariant = false, depth = 0): boolean => {
    if (!value || typeof value !== 'object' || depth > 20) return false;
    if (Array.isArray(value)) return value.some((v) => hasAnswer(v, answerVariant, depth + 1));
    const obj = value as Record<string, unknown>;
    if (typeof obj.variant === 'string' && obj.variant !== 'answer') return false;
    const isAnswer = answerVariant || obj.variant === 'answer';
    if (typeof obj.answer === 'string' && obj.answer.trim()) return true;
    if (isAnswer && typeof obj.text === 'string' && obj.text.trim()) return true;
    if (isAnswer && Array.isArray(obj.chunks) && obj.chunks.some((v) => typeof v === 'string' && v.trim())) return true;
    return ['steps', 'items', 'payload', 'text_payload', 'markdown_block'].some((key) =>
      hasAnswer(obj[key], isAnswer || key === 'markdown_block', depth + 1));
  };
  let hasText = typeof frame.answer === 'string' && Boolean(frame.answer.trim());
  hasText ||= hasAnswer(frame.markdown_block, true);
  if (typeof frame.text === 'string') {
    try { hasText ||= hasAnswer(JSON.parse(frame.text)); } catch {}
  }
  let workflowCompleted = false;
  if (Array.isArray(frame.blocks)) {
    for (const block of frame.blocks) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.intended_usage !== 'workflow_root' && b.intended_usage !== 'ask_text') continue;
      const workflow = b.workflow_block as Record<string, unknown> | undefined;
      hasText ||= hasAnswer(workflow) || hasAnswer(b.markdown_block, true);
      if (b.intended_usage === 'workflow_root' && workflow?.status === 'WORKFLOW_COMPLETED') workflowCompleted = true;
      const patches = (b.diff_block as Record<string, unknown> | undefined)?.patches;
      if (!Array.isArray(patches)) continue;
      // Explicit thinking variants must not masquerade as answer text patches.
      const thinkingPaths = patches.filter((p) => p && typeof p.path === 'string' &&
        (['thinking', 'reasoning', 'thought'].includes(p.value) ||
          ['thinking', 'reasoning', 'thought'].includes(p.value?.variant) ||
          ['thinking', 'reasoning', 'thought'].includes(p.value?.payload?.text_payload?.variant)))
        .map((p) => p.path.match(/^\/steps\/\d+\/items\/\d+/)?.[0]).filter(Boolean);
      for (const p of patches) {
        if (!p || !['add', 'replace', 'append'].includes(p.op)) continue;
        if (b.intended_usage === 'workflow_root' && p.path === '/status' && p.value === 'WORKFLOW_COMPLETED') workflowCompleted = true;
        if (typeof p.path !== 'string' || thinkingPaths.some((prefix) => p.path === prefix || p.path.startsWith(prefix + '/'))) continue;
        const itemPrefix = p.path.match(/^\/steps\/\d+\/items\/\d+/)?.[0];
        if (itemPrefix && itemVariants.has(itemPrefix) && itemVariants.get(itemPrefix) !== 'answer') continue;
        if (hasAnswer(p.value, Boolean(itemPrefix && itemVariants.get(itemPrefix) === 'answer')) || (typeof p.value === 'string' && p.value.trim() &&
            isAnswerTextPatchPath(p.op, p.path))) hasText = true;
      }
    }
  }
  // A root completion patch may arrive separately from the answer it terminates.
  return (workflowCompleted && (hasText || Boolean(answerText.trim()))) ||
    ((frame.status === 'COMPLETED' || frame.status === 'WORKFLOW_COMPLETED') && hasText);
}

export interface BridgeRawEvent {
  kind:
    | 'sse_open'
    | 'sse_frame'
    | 'sse_done_marker'
    | 'sse_http_error'
    | 'sse_network_error'
    | 'sse_read_error'
    | 'sse_close';
  streamId: string;
  pathname: string;
  eventName?: string;
  requestModelPreference?: string | null;
  status?: number;
  statusText?: string;
  message?: string;
  name?: string;
  pageAborted?: boolean;
  data?: Record<string, unknown>;
}

export interface SseTurnState {
  streamId: string | null;
  backendUuid: string | null;
  contextUuid: string | null;
  displayModel: string | null;
  requestModelPreference: string | null;
  status: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  httpStatus: number | null;
  finalMessage: boolean;
  pageAborted: boolean;
  lateTransportError?: { kind: string; name?: string; pageAborted: boolean };
  reconnectable: boolean;
  closed: boolean;
  answerText: string;
  /** Exact concatenation of answer_delta text already forwarded to the client. */
  streamedText: string;
  revised: boolean;
  thoughtStepsSeen: Set<string>;
  lastReasoningText: string;
  sources: CitationSource[];
  generatedFiles: GeneratedFileRef[];
  notices: string[];
}

/**
 * Stateful SSE accumulator converting Perplexity's evolving SSE payloads
 * (`workflow_root` `workflow_block`, incremental `diff_block.patches`, and legacy
 * `markdown_block`/`answer` formats) into clean incremental ACP `StreamEvent` deltas.
 */
export class SseAccumulator {
  private readonly itemVariants = new Map<string, string>();

  readonly state: SseTurnState = {
    streamId: null,
    backendUuid: null,
    contextUuid: null,
    displayModel: null,
    requestModelPreference: null,
    status: null,
    errorCode: null,
    errorMessage: null,
    httpStatus: null,
    finalMessage: false,
    pageAborted: false,
    reconnectable: false,
    closed: false,
    answerText: '',
    streamedText: '',
    revised: false,
    thoughtStepsSeen: new Set<string>(),
    lastReasoningText: '',
    sources: [],
    generatedFiles: [],
    notices: [],
  };

  constructor(private readonly options: { streamId?: string; bindOnFirstEvent?: boolean } = {}) {
    this.state.streamId = options.streamId ?? null;
  }

  ingest(raw: BridgeRawEvent): StreamEvent[] {
    const events: StreamEvent[] = [];

    if (raw.kind === 'sse_open') {
      if (!this.state.streamId) {
        this.state.streamId = raw.streamId;
      }
      if (raw.streamId === this.state.streamId && raw.requestModelPreference) {
        this.state.requestModelPreference = raw.requestModelPreference;
      }
      return events;
    }

    if (!this.state.streamId) {
      if (!this.options.bindOnFirstEvent) return events;
      this.state.streamId = raw.streamId;
    }
    if (raw.streamId !== this.state.streamId) {
      return events;
    }

    if (raw.kind === 'sse_http_error') {
      this.state.httpStatus = raw.status ?? null;
      this.state.errorCode = `http_${raw.status ?? 'error'}`;
      this.state.errorMessage = raw.statusText || `HTTP ${raw.status}`;
      this.state.closed = true;
      return events;
    }

    if (raw.kind === 'sse_network_error' || raw.kind === 'sse_read_error') {
      // An explicitly named non-abort (e.g. our size-limit Error) stays fatal
      // even if the page signal happened to abort at the same time.
      const pageAborted = raw.kind === 'sse_read_error' &&
        (raw.name === 'AbortError' || (!raw.name && raw.pageAborted === true));
      if (this.state.finalMessage && !this.state.errorCode) {
        // A clean final is authoritative, even if the transport subsequently resets.
        this.state.lateTransportError = { kind: raw.kind, name: raw.name, pageAborted };
      } else if (!this.state.errorCode) {
        this.state.errorCode = raw.kind;
        this.state.errorMessage = raw.message || 'Stream interrupted';
        this.state.pageAborted = pageAborted;
      }
      this.state.closed = true;
      return events;
    }

    if (raw.kind === 'sse_done_marker') {
      // A transport sentinel can follow a stopped/partial answer.
      this.state.closed = true;
      return events;
    }

    if (raw.kind === 'sse_close') {
      this.state.closed = true;
      return events;
    }

    if (raw.kind !== 'sse_frame' || !raw.data || typeof raw.data !== 'object') {
      return events;
    }

    const frame = raw.data;

    // 1. Metadata fields
    let metaChanged = false;
    if (typeof frame.backend_uuid === 'string' && frame.backend_uuid !== this.state.backendUuid) {
      this.state.backendUuid = frame.backend_uuid;
      metaChanged = true;
    }
    if (typeof frame.context_uuid === 'string' && frame.context_uuid !== this.state.contextUuid) {
      this.state.contextUuid = frame.context_uuid;
      metaChanged = true;
    }
    if (typeof frame.display_model === 'string' && frame.display_model !== this.state.displayModel) {
      this.state.displayModel = frame.display_model;
      metaChanged = true;
    }
    if (metaChanged) {
      events.push({
        type: 'meta',
        backendUuid: this.state.backendUuid,
        contextUuid: this.state.contextUuid,
        displayModel: this.state.displayModel,
      });
    }

    if (typeof frame.status === 'string') {
      this.state.status = frame.status;
    }
    recordWorkflowItemVariants(frame, this.itemVariants);
    if (!this.state.errorCode && isFinalAnswerFrame(frame, this.state.answerText, this.itemVariants)) {
      this.state.finalMessage = true;
    }
    if (typeof frame.reconnectable === 'boolean') {
      this.state.reconnectable = frame.reconnectable;
    }
    if (typeof frame.error_code === 'string' && frame.error_code) {
      this.state.errorCode = frame.error_code;
      this.state.finalMessage = false;
      this.state.errorMessage =
        typeof frame.error_message === 'string'
          ? frame.error_message
          : typeof frame.text === 'string'
            ? frame.text
            : frame.error_code;
    }

    // 2. Extract web sources / citations recursively (including workflow_block & diff_block)
    const discoveredSources = extractSourcesFromFrame(frame);
    if (discoveredSources.length > 0) {
      const merged = mergeSources(this.state.sources, discoveredSources);
      if (merged.length !== this.state.sources.length) {
        this.state.sources = merged;
        events.push({ type: 'sources', sources: merged });
      }
    }

    // 2a. Extract assistant-generated downloadable files / artifacts
    const discoveredFiles = extractGeneratedFilesFromFrame(frame);
    if (discoveredFiles.length > 0) {
      this.state.generatedFiles = mergeGeneratedFiles(this.state.generatedFiles, discoveredFiles);
    }

    // 3. Extract search queries & reasoning/thinking thoughts -> agent_thought_chunk
    const thoughtUpdates = extractThoughtsFromFrame(
      frame,
      this.state.thoughtStepsSeen,
      this.state.lastReasoningText,
      this.itemVariants,
    );
    if (thoughtUpdates.nextReasoningText !== this.state.lastReasoningText) {
      this.state.lastReasoningText = thoughtUpdates.nextReasoningText;
    }
    for (const chunk of thoughtUpdates.chunks) {
      events.push({ type: 'thought_delta', text: chunk });
    }

    // 4. Extract canonical Markdown answer text (handling both full snapshots AND incremental diff_block patches)
    const answerUpdate = extractAnswerUpdateFromFrame(frame, this.itemVariants);
    if (answerUpdate) {
      const answerLength = answerUpdate.text.length + (answerUpdate.mode === 'append' ? this.state.answerText.length : 0);
      if (answerLength > 32 * 1024 * 1024) {
        this.state.errorCode = 'answer_too_large';
        this.state.errorMessage = 'Answer exceeds the 32 MB limit';
        this.state.closed = true;
        this.state.finalMessage = false;
        return events;
      }
      if (answerUpdate.mode === 'append') {
        if (answerUpdate.text.length > 0) {
          this.state.answerText += answerUpdate.text;
          this.state.streamedText += answerUpdate.text;
          events.push({ type: 'answer_delta', text: answerUpdate.text });
        }
      } else {
        // Cumulative snapshot (e.g. workflow_block or full markdown_block)
        const nextAnswer = answerUpdate.text;
        if (nextAnswer.length > this.state.answerText.length) {
          if (nextAnswer.startsWith(this.state.answerText)) {
            const delta = nextAnswer.slice(this.state.answerText.length);
            this.state.answerText = nextAnswer;
            if (delta.length > 0) {
              this.state.streamedText += delta;
              events.push({ type: 'answer_delta', text: delta });
            }
          } else {
            // A revised snapshot cannot be represented as an append-only delta.
            // Keep the canonical text; ACP sends a labelled correction at completion.
            this.state.answerText = nextAnswer;
          }
        } else if (this.state.finalMessage && nextAnswer.length > 0 && nextAnswer !== this.state.answerText) {
          // Authoritative final workflow_block snapshot
          this.state.answerText = nextAnswer;
        }
      }
    }

    if (!this.state.errorCode && isFinalAnswerFrame(frame, this.state.answerText, this.itemVariants)) this.state.finalMessage = true;

    this.state.revised = Boolean(this.state.streamedText) &&
      !normalizedStartsWith(this.state.answerText, this.state.streamedText);
    return events;
  }
}

const THINKING_VARIANTS = new Set(['thinking', 'reasoning', 'thought']);

function isThinkingVariant(variant: string | undefined): boolean {
  return Boolean(variant && THINKING_VARIANTS.has(variant));
}

function getPatchItemPrefix(patchPath: string): string | null {
  const m = patchPath.match(/^(\/steps\/\d+\/items\/\d+)(?:\/|$)/);
  return m ? m[1]! : null;
}

function extractItemVariant(item: unknown): string | null {
  if (!item || typeof item !== 'object') return null;
  const obj = item as Record<string, unknown>;
  const tp = (obj.payload as Record<string, unknown> | undefined)?.text_payload as
    | Record<string, unknown>
    | undefined;
  const variant = tp?.variant ?? obj.variant;
  return typeof variant === 'string' && variant ? variant : null;
}

function recordWorkflowItemVariants(frame: Record<string, unknown>, variants: Map<string, string>): void {
  if (!Array.isArray(frame.blocks)) return;
  for (const block of frame.blocks) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.intended_usage !== 'workflow_root') continue;

    if (b.workflow_block && typeof b.workflow_block === 'object') {
      const steps = Array.isArray((b.workflow_block as Record<string, unknown>).steps)
        ? ((b.workflow_block as Record<string, unknown>).steps as unknown[])
        : [];
      steps.forEach((step, sIdx) => {
        const items = Array.isArray((step as Record<string, unknown>)?.items)
          ? ((step as Record<string, unknown>).items as unknown[])
          : [];
        items.forEach((item, iIdx) => {
          const v = extractItemVariant(item);
          if (v) variants.set(`/steps/${sIdx}/items/${iIdx}`, v);
        });
      });
    }

    if (b.diff_block && typeof b.diff_block === 'object') {
      const patches = (b.diff_block as Record<string, unknown>).patches;
      if (!Array.isArray(patches)) continue;
      for (const patch of patches) {
        if (!patch || typeof patch !== 'object') continue;
        const p = patch as Record<string, unknown>;
        const patchPath = typeof p.path === 'string' ? p.path : '';
        const val = p.value;
        const variantMatch = patchPath.match(/^(\/steps\/\d+\/items\/\d+)(?:\/payload\/text_payload)?\/variant$/);
        if (variantMatch && typeof val === 'string' && val) {
          variants.set(variantMatch[1]!, val);
          continue;
        }
        if (!val || typeof val !== 'object') continue;

        const stepMatch = patchPath.match(/^\/steps\/(\d+)$/);
        if (stepMatch) {
          const sIdx = stepMatch[1]!;
          const items = Array.isArray((val as Record<string, unknown>).items)
            ? ((val as Record<string, unknown>).items as unknown[])
            : [];
          items.forEach((item, iIdx) => {
            const v = extractItemVariant(item);
            if (v) variants.set(`/steps/${sIdx}/items/${iIdx}`, v);
          });
          continue;
        }

        const itemMatch = patchPath.match(/^(\/steps\/\d+\/items\/\d+)$/);
        if (itemMatch) {
          const v = extractItemVariant(val);
          if (v) variants.set(itemMatch[1]!, v);
          continue;
        }

        const payloadMatch = patchPath.match(/^(\/steps\/\d+\/items\/\d+)\/payload(\/text_payload)?$/);
        if (payloadMatch) {
          const obj = val as Record<string, unknown>;
          const v =
            typeof obj.variant === 'string' && obj.variant
              ? obj.variant
              : !payloadMatch[2] && typeof (obj.text_payload as Record<string, unknown> | undefined)?.variant === 'string'
                ? String((obj.text_payload as Record<string, unknown>).variant)
                : null;
          if (v) variants.set(payloadMatch[1]!, v);
        }
      }
    }
  }
}

export function extractAnswerUpdateFromFrame(
  frame: Record<string, unknown>,
  itemVariants: ReadonlyMap<string, string> = new Map(),
): { mode: 'snapshot' | 'append'; text: string } | null {
  if (Array.isArray(frame.blocks)) {
    // Pass 1: Authoritative full `workflow_block` inside `workflow_root`
    const workflows = frame.blocks
      .filter(
        (b): b is Record<string, unknown> =>
          Boolean(b && typeof b === 'object' && (b as Record<string, unknown>).intended_usage === 'workflow_root'),
      )
      .map((b) => b.workflow_block)
      .filter((wb): wb is Record<string, unknown> => Boolean(wb && typeof wb === 'object'));

    if (workflows.length === 1) {
      const steps = Array.isArray(workflows[0]!.steps) ? workflows[0]!.steps : [];
      const parts: string[] = [];
      for (const step of steps) {
        const items = Array.isArray((step as Record<string, unknown>)?.items)
          ? ((step as Record<string, unknown>).items as Record<string, unknown>[])
          : [];
        for (const item of items) {
          if (item?.type === 'WORKFLOW_ITEM_TEXT') {
            const tp = (item.payload as Record<string, unknown> | undefined)?.text_payload as
              | Record<string, unknown>
              | undefined;
            const variant = tp?.variant ?? item.variant;
            if (variant === 'answer' && tp) {
              const txt = extractTextPayloadString(tp);
              if (txt.length > 0) {
                parts.push(txt);
              }
            }
          }
        }
      }
      if (parts.length > 0) {
        return { mode: 'snapshot', text: parts.join('\n\n') };
      }
    }

    // Pass 2: Incremental RFC-6902 `diff_block.patches` on `workflow_root` or `ask_text`
    for (const block of frame.blocks) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.intended_usage !== 'workflow_root' && b.intended_usage !== 'ask_text') continue;

      if (b.diff_block && typeof b.diff_block === 'object') {
        const patches = (b.diff_block as Record<string, unknown>).patches;
        if (Array.isArray(patches)) {
          const appended: string[] = [];
          let fullSnapshot: string | null = null;
          let hasAuthoritativeText = false;
          for (const patch of patches) {
            if (!patch || typeof patch !== 'object') continue;
            const p = patch as Record<string, unknown>;
            const op = typeof p.op === 'string' ? p.op : '';
            const patchPath = typeof p.path === 'string' ? p.path : '';
            const val = p.value;

            const itemPrefix = getPatchItemPrefix(patchPath);
            if (itemPrefix) {
              const variant = itemVariants.get(itemPrefix);
              if (variant !== undefined && variant !== 'answer') {
                continue;
              }
            }

            if (typeof val === 'string' && val.length > 0 && isAnswerTextPatchPath(op, patchPath)) {
              if (patchPath.endsWith('/text') && op === 'replace') {
                // Authoritative complete text replacement for this frame: ignore
                // any trailing `/chunks/K` patches in the same `patches` array so
                // the final chunk is never appended a second time.
                fullSnapshot = val;
                hasAuthoritativeText = true;
                appended.length = 0;
              } else if (!hasAuthoritativeText) {
                if (fullSnapshot !== null) fullSnapshot += val;
                else appended.push(val);
              }
            } else if (val && typeof val === 'object') {
              const extracted = extractWorkflowAnswerFromNode(val);
              if (extracted) {
                fullSnapshot = extracted;
                hasAuthoritativeText = false;
                appended.length = 0;
              } else {
                const obj = val as Record<string, unknown>;
                if (Array.isArray(obj.chunks)) {
                  const joined = obj.chunks.filter((c): c is string => typeof c === 'string').join('');
                  if (joined) {
                    fullSnapshot = joined;
                    hasAuthoritativeText = false;
                    appended.length = 0;
                  }
                } else if (typeof obj.answer === 'string' && obj.answer.length > 0) {
                  fullSnapshot = obj.answer;
                  hasAuthoritativeText = true;
                  appended.length = 0;
                }
              }
            }
          }
          if (fullSnapshot !== null) {
            return { mode: 'snapshot', text: fullSnapshot };
          }
          if (appended.length > 0) {
            return { mode: 'append', text: appended.join('') };
          }
        }
      }

      // Pass 3: `markdown_block` inside `ask_text` / `workflow_root`
      if (b.markdown_block && typeof b.markdown_block === 'object') {
        const mb = b.markdown_block as Record<string, unknown>;
        if (typeof mb.answer === 'string' && mb.answer.length > 0) {
          return { mode: 'snapshot', text: mb.answer };
        }
        if (Array.isArray(mb.chunks)) {
          const joined = mb.chunks.filter((c): c is string => typeof c === 'string').join('');
          if (joined.length > 0) {
            return { mode: 'snapshot', text: joined };
          }
        }
      }
    }
  }

  // Direct `answer` string
  if (typeof frame.answer === 'string' && frame.answer.length > 0) {
    return { mode: 'snapshot', text: frame.answer };
  }

  // JSON-encoded `text` envelope
  if (typeof frame.text === 'string' && frame.text.startsWith('{')) {
    try {
      const inner = JSON.parse(frame.text) as Record<string, unknown>;
      if (typeof inner.answer === 'string' && inner.answer.length > 0) {
        return { mode: 'snapshot', text: inner.answer };
      }
      if (Array.isArray(inner.chunks)) {
        const joined = inner.chunks.filter((c): c is string => typeof c === 'string').join('');
        if (joined.length > 0) {
          return { mode: 'snapshot', text: joined };
        }
      }
    } catch {
      // not JSON
    }
  }

  // Top-level `markdown_block`
  if (frame.markdown_block && typeof frame.markdown_block === 'object') {
    const mb = frame.markdown_block as Record<string, unknown>;
    if (typeof mb.answer === 'string' && mb.answer.length > 0) {
      return { mode: 'snapshot', text: mb.answer };
    }
    if (Array.isArray(mb.chunks)) {
      const joined = mb.chunks.filter((c): c is string => typeof c === 'string').join('');
      if (joined.length > 0) {
        return { mode: 'snapshot', text: joined };
      }
    }
  }

  return null;
}

function extractTextPayloadString(tp: Record<string, unknown>): string {
  if (typeof tp.text === 'string' && tp.text.length > 0) {
    return tp.text;
  }
  if (Array.isArray(tp.chunks)) {
    return tp.chunks.filter((c): c is string => typeof c === 'string').join('');
  }
  return '';
}

function extractWorkflowAnswerFromNode(node: unknown, depth = 0): string | null {
  if (!node || typeof node !== 'object' || depth > 8) return null;
  if (Array.isArray(node)) {
    const parts: string[] = [];
    for (const item of node) {
      const found = extractWorkflowAnswerFromNode(item, depth + 1);
      if (found) parts.push(found);
    }
    return parts.length > 0 ? parts.join('\n\n') : null;
  }
  const obj = node as Record<string, unknown>;
  if (obj.type === 'WORKFLOW_ITEM_TEXT') {
    const tp = (obj.payload as Record<string, unknown> | undefined)?.text_payload as
      | Record<string, unknown>
      | undefined;
    if ((tp?.variant ?? obj.variant) === 'answer' && tp) {
      const txt = extractTextPayloadString(tp);
      if (txt.length > 0) return txt;
    }
    return null;
  }
  if (obj.text_payload && typeof obj.text_payload === 'object') {
    const tp = obj.text_payload as Record<string, unknown>;
    if (tp.variant === 'answer') {
      const txt = extractTextPayloadString(tp);
      if (txt.length > 0) return txt;
    }
  }
  const parts: string[] = [];
  for (const key of ['workflow_block', 'steps', 'items', 'payload']) {
    if (obj[key] !== undefined) {
      const found = extractWorkflowAnswerFromNode(obj[key], depth + 1);
      if (found) parts.push(found);
    }
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

function extractThoughtsFromFrame(
  frame: Record<string, unknown>,
  seenSteps: Set<string>,
  lastReasoningText: string,
  itemVariants: ReadonlyMap<string, string> = new Map(),
): { chunks: string[]; nextReasoningText: string } {
  const chunks: string[] = [];
  let nextReasoningText = lastReasoningText;

  const visit = (node: unknown, depth = 0): void => {
    if (!node || typeof node !== 'object' || depth > 9) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const obj = node as Record<string, unknown>;

    // Search queries (`web_search_queries` / `search_queries` / `queries`)
    const queryList = obj.web_search_queries ?? obj.search_queries ?? obj.queries;
    if (Array.isArray(queryList)) {
      for (const q of queryList) {
        const text =
          typeof q === 'string'
            ? q
            : typeof (q as Record<string, unknown>)?.query === 'string'
              ? String((q as Record<string, unknown>).query)
              : '';
        const cleaned = text.trim();
        if (cleaned && !seenSteps.has(`q:${cleaned}`)) {
          seenSteps.add(`q:${cleaned}`);
          chunks.push(`Searching: ${cleaned}\n`);
        }
      }
    }

    // Workflow tool / sandbox execution steps (e.g., code interpreter, file generation, connectors)
    const rawStepLabel =
      (typeof obj.step_title === 'string' && obj.step_title.trim()) ||
      (typeof obj.tool_name === 'string' && obj.tool_name.trim()) ||
      (typeof obj.action_name === 'string' && obj.action_name.trim()) ||
      '';
    if (rawStepLabel && rawStepLabel.length <= 120) {
      const stepKey = `step:${rawStepLabel.toLowerCase()}`;
      if (!seenSteps.has(stepKey)) {
        seenSteps.add(stepKey);
        chunks.push(`Step: ${rawStepLabel}\n`);
      }
    }

    // Reasoning / thinking text payload (Perplexity uses `variant: 'thinking' | 'reasoning' | 'thought'`)
    if (obj.text_payload && typeof obj.text_payload === 'object') {
      const tp = obj.text_payload as Record<string, unknown>;
      if (typeof tp.variant === 'string' && isThinkingVariant(tp.variant)) {
        const full = extractTextPayloadString(tp);
        if (full.length > nextReasoningText.length && full.startsWith(nextReasoningText)) {
          chunks.push(full.slice(nextReasoningText.length));
          nextReasoningText = full;
        }
      }
    }

    if (typeof obj.reasoning === 'string' && obj.reasoning.length > nextReasoningText.length) {
      if (obj.reasoning.startsWith(nextReasoningText)) {
        chunks.push(obj.reasoning.slice(nextReasoningText.length));
        nextReasoningText = obj.reasoning;
      }
    }

    // Incremental thinking patches inside diff_block.patches
    if (Array.isArray(obj.patches)) {
      let thoughtSnapshot: string | null = null;
      let hasAuthoritativeThought = false;
      const appendedThoughts: string[] = [];
      for (const patch of obj.patches) {
        if (!patch || typeof patch !== 'object') continue;
        const p = patch as Record<string, unknown>;
        const patchPath = typeof p.path === 'string' ? p.path : '';
        const itemPrefix = getPatchItemPrefix(patchPath);
        if (!itemPrefix || !isThinkingVariant(itemVariants.get(itemPrefix))) {
          continue;
        }
        const op = typeof p.op === 'string' ? p.op : '';
        const val = p.value;
        if (typeof val === 'string' && val.length > 0) {
          if (patchPath.endsWith('/text') && op === 'replace') {
            thoughtSnapshot = val;
            hasAuthoritativeThought = true;
            appendedThoughts.length = 0;
          } else if (patchPath.includes('/chunks') && (op === 'add' || op === 'append')) {
            if (hasAuthoritativeThought) continue;
            if (thoughtSnapshot !== null) thoughtSnapshot += val;
            else appendedThoughts.push(val);
          } else if (patchPath.endsWith('/text') && op === 'add') {
            if (hasAuthoritativeThought) continue;
            if (thoughtSnapshot !== null) thoughtSnapshot += val;
            else appendedThoughts.push(val);
          }
        }
      }
      if (thoughtSnapshot !== null) {
        if (thoughtSnapshot.length > nextReasoningText.length && thoughtSnapshot.startsWith(nextReasoningText)) {
          chunks.push(thoughtSnapshot.slice(nextReasoningText.length));
          nextReasoningText = thoughtSnapshot;
        }
      } else if (appendedThoughts.length > 0) {
        const joined = appendedThoughts.join('');
        chunks.push(joined);
        nextReasoningText += joined;
      }
    }

    for (const key of [
      'blocks',
      'workflow_block',
      'diff_block',
      'patches',
      'steps',
      'items',
      'payload',
      'plan_block',
      'value',
    ]) {
      if (obj[key] !== undefined) {
        visit(obj[key], depth + 1);
      }
    }
  };

  visit(frame);
  return { chunks, nextReasoningText };
}

export function extractSourcesFromFrame(frame: Record<string, unknown>): CitationSource[] {
  const found: CitationSource[] = [];
  const seenUrls = new Set<string>();

  const pushCandidate = (item: unknown): void => {
    if (!item || typeof item !== 'object') return;
    const obj = item as Record<string, unknown>;
    const url = typeof obj.url === 'string' ? obj.url.trim() : '';
    if (!url || !/^https?:\/\//i.test(url) || seenUrls.has(url)) {
      return;
    }
    seenUrls.add(url);
    const title =
      typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim()
        : typeof obj.title === 'string' && obj.title.trim()
          ? obj.title.trim()
          : url;
    const snippet = typeof obj.snippet === 'string' ? obj.snippet.trim().slice(0, 240) : undefined;
    found.push({
      index: found.length + 1,
      url,
      title,
      snippet,
    });
  };

  const walk = (node: unknown, depth = 0): void => {
    if (!node || typeof node !== 'object' || depth > 9) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const obj = node as Record<string, unknown>;
    for (const key of ['web_results', 'sources_list', 'sources', 'citations']) {
      if (Array.isArray(obj[key])) {
        for (const item of obj[key] as unknown[]) {
          pushCandidate(item);
        }
      }
    }
    for (const key of [
      'blocks',
      'workflow_block',
      'diff_block',
      'patches',
      'web_result_block',
      'sources_mode_block',
      'payload',
      'steps',
      'items',
      'value',
    ]) {
      if (obj[key] !== undefined) {
        walk(obj[key], depth + 1);
      }
    }
  };

  walk(frame);
  return found;
}

function mergeSources(existing: CitationSource[], incoming: CitationSource[]): CitationSource[] {
  const byUrl = new Map<string, CitationSource>();
  const out: CitationSource[] = [];
  for (const s of existing) {
    byUrl.set(s.url, s);
    out.push(s);
  }
  for (const s of incoming) {
    if (!byUrl.has(s.url)) {
      const next: CitationSource = { ...s, index: out.length + 1 };
      byUrl.set(s.url, next);
      out.push(next);
    }
  }
  return out;
}

const GENERATED_FILE_EXT_RE =
  /\.(md|markdown|pdf|docx?|xlsx?|csv|tsv|pptx?|zip|tar\.gz|json|txt|html?|py|ts|js|png|jpe?g|webp|svg)$/i;
export const USER_UPLOAD_URL_RE = /ppl-ai-file-upload|\/web\/direct-files\/attachments\//i;
const GENERATED_FILE_URL_HINT_RE =
  /ppl-ai-code-interpreter-files|\/web\/direct-files\/|\/rest\/files\/|\/api\/files\/|download=|response-content-disposition=attachment/i;
const GENERATED_FILE_CONTAINER_KEYS = new Set([
  'download_info',
  'doc_file',
  'generated_files',
  'output_files',
  'sandbox_files',
  'export_files',
  'artifact_files',
  'created_files',
  'downloadable_files',
  'file_block',
  'artifact_block',
  'artifact',
  'artifact_payload',
  'document_payload',
  'file_payload',
  'asset_payload',
  'code_interpreter_files',
]);

export function extractGeneratedFilesFromFrame(frame: Record<string, unknown>): GeneratedFileRef[] {
  const found: GeneratedFileRef[] = [];
  const seen = new Set<string>();

  const recordCandidate = (
    rawName: unknown,
    rawUrl: unknown,
    rawMime: unknown,
    rawSize: unknown,
    inExplicitContainer: boolean,
  ): void => {
    const url = typeof rawUrl === 'string' && /^https?:\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : undefined;
    if (url && USER_UPLOAD_URL_RE.test(url)) {
      return;
    }
    let filename = typeof rawName === 'string' ? rawName.trim() : '';
    if (!filename && url) {
      try {
        const base = decodeURIComponent(new URL(url).pathname.split('/').pop() || '').trim();
        if (GENERATED_FILE_EXT_RE.test(base)) {
          filename = base;
        }
      } catch {
        // ignore
      }
    }
    if (!filename) return;
    // Require either an explicit generated-file container, a file download URL hint, or a downloadable extension + explicit download url field.
    const looksDownloadable =
      inExplicitContainer ||
      Boolean(url && GENERATED_FILE_URL_HINT_RE.test(url)) ||
      (GENERATED_FILE_EXT_RE.test(filename) && Boolean(url));
    if (!looksDownloadable) return;

    const key = `${filename.toLowerCase()}::${url || ''}`;
    if (seen.has(key)) return;
    seen.add(key);

    const byteSize =
      typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize > 0
        ? Math.round(rawSize)
        : undefined;

    found.push({
      filename,
      url,
      mimeType: typeof rawMime === 'string' && rawMime.trim() ? rawMime.trim() : undefined,
      byteSize,
    });
  };

  const walk = (node: unknown, depth = 0, inExplicitContainer = false): void => {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (typeof item === 'string' && inExplicitContainer) {
          if (/^https?:\/\//i.test(item)) {
            recordCandidate(undefined, item, undefined, undefined, true);
          } else if (GENERATED_FILE_EXT_RE.test(item)) {
            recordCandidate(item, undefined, undefined, undefined, true);
          }
        } else {
          walk(item, depth + 1, inExplicitContainer);
        }
      }
      return;
    }

    const obj = node as Record<string, unknown>;
    const explicitUrl =
      obj.download_url ?? obj.file_url ?? obj.s3_object_url ?? obj.presigned_url ?? obj.asset_url;
    const candidateName = obj.filename ?? obj.file_name ?? obj.display_name ?? obj.name ?? obj.title;
    const candidateMime = obj.mime_type ?? obj.mimeType ?? obj.content_type;
    const candidateSize = obj.file_size ?? obj.size ?? obj.byte_size;

    if (explicitUrl) {
      recordCandidate(candidateName, explicitUrl, candidateMime, candidateSize, true);
    } else if (inExplicitContainer && (candidateName || obj.url)) {
      recordCandidate(candidateName, obj.url, candidateMime, candidateSize, true);
    } else if (
      typeof obj.url === 'string' &&
      !USER_UPLOAD_URL_RE.test(obj.url) &&
      GENERATED_FILE_URL_HINT_RE.test(obj.url) &&
      (candidateName || GENERATED_FILE_EXT_RE.test(obj.url))
    ) {
      recordCandidate(candidateName, obj.url, candidateMime, candidateSize, false);
    }

    // Check explicit generated-file containers (download_info first so primary export URL wins)
    for (const key of GENERATED_FILE_CONTAINER_KEYS) {
      if (obj[key] !== undefined) {
        walk(obj[key], depth + 1, true);
      }
    }

    // Traverse standard workflow/block containers without flagging web_results as files
    for (const key of [
      'blocks',
      'workflow_block',
      'diff_block',
      'patches',
      'steps',
      'items',
      'payload',
      'value',
      'assets',
      'artifacts',
      'code_interpreter',
    ]) {
      if (obj[key] !== undefined) {
        const nextExplicit = inExplicitContainer || key === 'artifacts' || key === 'assets';
        walk(obj[key], depth + 1, nextExplicit);
      }
    }
  };

  walk(frame);
  return mergeGeneratedFiles([], found);
}

export function extractGeneratedFilesFromMarkdown(markdown: string): GeneratedFileRef[] {
  if (!markdown) return [];
  const found: GeneratedFileRef[] = [];

  // 1. Direct downloadable links in Markdown prose
  const linkRe = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(markdown)) !== null) {
    const label = (m[1] || '').trim();
    const url = (m[2] || '').trim();
    if (USER_UPLOAD_URL_RE.test(url) || !GENERATED_FILE_URL_HINT_RE.test(url)) {
      continue;
    }
    let filename = label;
    if (!GENERATED_FILE_EXT_RE.test(filename)) {
      try {
        const base = decodeURIComponent(new URL(url).pathname.split('/').pop() || '').trim();
        if (GENERATED_FILE_EXT_RE.test(base)) {
          filename = base;
        }
      } catch {
        // keep label
      }
    }
    if (filename) {
      found.push({ filename, url });
    }
  }

  // 2. Perplexity sandbox output footer:
  //    Files are in the output folder:
  //    - output/YC_Idea_Summary_and_Concerns.md
  const outputBlockRe =
    /(?:^|\n)Files are in the output folder:[ \t]*\n((?:[ \t]*[-*][ \t]+[^\n]+\n?)+)/gi;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = outputBlockRe.exec(markdown)) !== null) {
    const lines = (blockMatch[1] || '').split(/\r?\n/);
    for (const line of lines) {
      const itemMatch = line.match(/^[ \t]*[-*][ \t]+`?([^\s`]+)`?/);
      if (!itemMatch) continue;
      const rawPath = (itemMatch[1] || '').trim();
      const base = rawPath.split('/').pop()?.trim() || '';
      if (base && GENERATED_FILE_EXT_RE.test(base)) {
        found.push({ filename: base });
      }
    }
  }

  return mergeGeneratedFiles([], found);
}

function fileStemKey(filename: string): string {
  const lower = filename.trim().toLowerCase();
  const stripped = lower.replace(GENERATED_FILE_EXT_RE, '');
  return stripped || lower;
}

export function mergeGeneratedFiles(
  existing: GeneratedFileRef[],
  incoming: GeneratedFileRef[],
): GeneratedFileRef[] {
  const byExact = new Map<string, GeneratedFileRef>();
  const byStem = new Map<string, GeneratedFileRef>();
  const out: GeneratedFileRef[] = [];

  const add = (ref: GeneratedFileRef) => {
    const normName = ref.filename.trim();
    if (!normName) return;
    if (ref.url && USER_UPLOAD_URL_RE.test(ref.url)) return;

    const exactKey = normName.toLowerCase();
    const stemKey = fileStemKey(normName);
    const hasExt = GENERATED_FILE_EXT_RE.test(normName);

    let prev = byExact.get(exactKey);
    if (!prev) {
      const stemMatch = byStem.get(stemKey);
      // Merge extensionless card title (e.g. "YC_Idea_Summary_and_Concerns") with full filename ("YC_Idea_Summary_and_Concerns.md")
      if (stemMatch && (!GENERATED_FILE_EXT_RE.test(stemMatch.filename) || !hasExt)) {
        prev = stemMatch;
      }
    }

    if (!prev) {
      const next: GeneratedFileRef = {
        filename: normName,
        url: ref.url,
        mimeType: ref.mimeType,
        localPath: ref.localPath,
        byteSize: ref.byteSize,
      };
      byExact.set(exactKey, next);
      if (!byStem.has(stemKey)) byStem.set(stemKey, next);
      out.push(next);
    } else {
      // Upgrade extensionless filename to include extension when available
      if (!GENERATED_FILE_EXT_RE.test(prev.filename) && hasExt) {
        prev.filename = normName;
        byExact.set(exactKey, prev);
      }
      // A checkpoint may retain only the unsigned form of a working DOM URL.
      if (ref.url && (!prev.url || (prev.url === stripSignedUrl(ref.url) && prev.url !== ref.url))) {
        prev.url = ref.url;
      }
      if (!prev.mimeType && ref.mimeType) prev.mimeType = ref.mimeType;
      if (!prev.localPath && ref.localPath) prev.localPath = ref.localPath;
      if (!prev.byteSize && ref.byteSize) prev.byteSize = ref.byteSize;
    }
  };
  for (const f of existing) add(f);
  for (const f of incoming) add(f);
  return out;
}
