export const ERROR_KINDS = [
  'browser_unavailable',
  'session_not_signed_in',
  'challenge_present',
  'usage_limited',
  'account_mismatch',
  'page_not_ready',
  'pending_turn',
  'chat_diverged',
  'model_unavailable',
  'turn_failed',
  'identity_unproven',
  'busy',
  'unsupported',
  'invalid_request',
  'not_found',
  'adapter_error',
] as const;

export type ErrorKind = (typeof ERROR_KINDS)[number];

export interface SerializedAdapterError {
  kind: ErrorKind;
  message: string;
  code: number;
  pending: Record<string, unknown> | null;
  retryable: boolean;
  details?: Record<string, unknown>;
}

const DEFAULT_CODES: Record<ErrorKind, number> = {
  session_not_signed_in: -32000,
  challenge_present: -32000,
  account_mismatch: -32000,
  browser_unavailable: -32001,
  usage_limited: -32001,
  page_not_ready: -32001,
  pending_turn: -32001,
  chat_diverged: -32001,
  model_unavailable: -32001,
  turn_failed: -32001,
  identity_unproven: -32001,
  busy: -32001,
  unsupported: -32601,
  invalid_request: -32602,
  not_found: -32602,
  adapter_error: -32603,
};

export function isErrorKind(value: unknown): value is ErrorKind {
  return typeof value === 'string' && (ERROR_KINDS as readonly string[]).includes(value);
}

/** Pending answer checkpoints and prompts are private journal data, not error metadata. */
export function toPublicPending<T extends object>(pending: T | null | undefined): Omit<T, 'checkpoint' | 'prompt' | 'attachmentNames'> | null {
  if (!pending) return null;
  const { checkpoint: _checkpoint, prompt: _prompt, attachmentNames: _attachmentNames, ...metadata } = pending as T & {
    checkpoint?: unknown; prompt?: unknown; attachmentNames?: unknown;
  };
  return metadata;
}

/** Apply at the RPC boundary, leaving the store's complete recovery journal intact. */
export function toPublicRpcResult(result: unknown): unknown {
  if (!result || typeof result !== 'object' || !('session' in result)) return result;
  const session = (result as { session?: unknown }).session;
  if (!session || typeof session !== 'object' || !('pending' in session)) return result;
  return { ...result, session: { ...session, pending: toPublicPending(session.pending as object | null) } };
}

export class AdapterError extends Error {
  readonly kind: ErrorKind;
  readonly code: number;
  readonly pending: Record<string, unknown> | null;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    kind: ErrorKind,
    message: string,
    options?: {
      code?: number;
      pending?: Record<string, unknown> | null;
      retryable?: boolean;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AdapterError';
    this.kind = kind;
    this.code = options?.code ?? DEFAULT_CODES[kind];
    this.pending = toPublicPending(options?.pending);
    this.retryable = options?.retryable ?? false;
    this.details = options?.details;
  }

  toJSON(): SerializedAdapterError {
    const out: SerializedAdapterError = {
      kind: this.kind,
      message: this.message,
      code: this.code,
      pending: this.pending,
      retryable: this.retryable,
    };
    if (this.details && Object.keys(this.details).length > 0) {
      out.details = this.details;
    }
    return out;
  }

  static fromSerialized(raw: unknown): AdapterError {
    if (raw instanceof AdapterError) {
      return raw;
    }
    if (raw && typeof raw === 'object') {
      const obj = raw as Record<string, unknown>;
      const kind: ErrorKind = isErrorKind(obj.kind) ? obj.kind : 'adapter_error';
      const message =
        typeof obj.message === 'string' && obj.message.trim().length > 0
          ? obj.message
          : 'Perplexity adapter failed.';
      const code = typeof obj.code === 'number' ? obj.code : DEFAULT_CODES[kind];
      const pending =
        obj.pending && typeof obj.pending === 'object' && !Array.isArray(obj.pending)
          ? (obj.pending as Record<string, unknown>)
          : null;
      const retryable = Boolean(obj.retryable);
      const details =
        obj.details && typeof obj.details === 'object' && !Array.isArray(obj.details)
          ? (obj.details as Record<string, unknown>)
          : undefined;
      return new AdapterError(kind, message, { code, pending, retryable, details });
    }
    if (raw instanceof Error) {
      return new AdapterError('adapter_error', raw.message || 'Perplexity adapter failed.', {
        cause: raw,
      });
    }
    return new AdapterError('adapter_error', String(raw || 'Perplexity adapter failed.'));
  }
}
