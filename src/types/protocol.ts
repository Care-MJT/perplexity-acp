import type { SerializedAdapterError } from './errors.js';

export type ThinkingMode = 'on' | 'off' | 'auto';
export type SearchMode = 'search' | 'deep_research';
export type CitationStyle = 'inline' | 'footer' | 'off';

export interface ModelThinkingInfo {
  toggleable: boolean;
  defaultOn: boolean;
  basePreference: string | null;
  reasoningPreference: string | null;
}

export interface ModelOption {
  id: string;
  label: string;
  description?: string;
  thinking: ModelThinkingInfo;
}

export interface CatalogSnapshot {
  models: ModelOption[];
  accountHash: string | null;
  fetchedAt: number;
  source: 'live' | 'cache' | 'fallback';
}

export interface CitationSource {
  index: number;
  url: string;
  title: string;
  snippet?: string;
}

export interface GeneratedFileRef {
  filename: string;
  url?: string;
  mimeType?: string;
  localPath?: string;
  byteSize?: number;
}

export interface HistoryTurn {
  turnId: string;
  prompt: string;
  answer: string;
  rawAnswer?: string;
  sources?: CitationSource[];
  generatedFiles?: GeneratedFileRef[];
  modelId: string;
  displayModel?: string | null;
  thinking: ThinkingMode;
  searchMode: SearchMode;
  substituted?: boolean;
  backendUuid?: string | null;
  contextUuid?: string | null;
  completion?: string;
  notices?: string[];
  createdAt: number;
  completedAt: number;
}

export interface PendingTurn {
  turnId: string;
  prompt: string;
  promptHash: string;
  modelId: string;
  thinking: ThinkingMode;
  searchMode: SearchMode;
  beforeCount: number;
  /** Hash of normalized pre-submit DOM text; absent in older pending journals. */
  beforeLastAnswerHash?: string;
  /** Private, bounded upload basenames used to exclude attachments during recovery. */
  attachmentNames?: string[];
  backendUuid: string | null;
  contextUuid: string | null;
  startedAt: number;
  /** Bounded, credential-free Markdown retained for corroborated recovery. */
  checkpoint?: {
    rawMarkdown: string;
    sources: CitationSource[];
    displayModel: string | null;
    finalMessage: boolean;
    updatedAt: number;
  };
}

export interface SessionUsageStats {
  turns: number;
  lastModelId: string | null;
  lastDisplayModel: string | null;
  lastCompletedAt: number | null;
}

export interface SessionRecord {
  sessionId: string;
  cwd: string;
  webUrl: string | null;
  title: string | null;
  accountHash: string | null;
  modelId: string;
  thinking: ThinkingMode;
  searchMode: SearchMode;
  citations: CitationStyle;
  pending: PendingTurn | null;
  history: HistoryTurn[];
  usage: SessionUsageStats;
  createdAt: number;
  updatedAt: number;
  lastTabAccessedAt: number | null;
}

export interface UsageQuotaSnapshot {
  remainingPro: number | null;
  remainingResearch: number | null;
  remainingLabs: number | null;
  remainingAgenticResearch: number | null;
  fetchedAt: number;
  rawKeys: string[];
}

export interface PromptAttachment {
  kind: 'image' | 'file';
  filename: string;
  mimeType: string;
  tempPath: string;
  byteSize: number;
}

export type StreamEvent =
  | { type: 'status'; message: string }
  | { type: 'thought_delta'; text: string }
  | { type: 'answer_delta'; text: string }
  | { type: 'sources'; sources: CitationSource[] }
  | {
      type: 'meta';
      backendUuid?: string | null;
      contextUuid?: string | null;
      displayModel?: string | null;
      webUrl?: string | null;
    }
  | {
      type: 'done';
      answer: string;
      rawAnswer: string;
      revised: boolean;
      sources: CitationSource[];
      generatedFiles?: GeneratedFileRef[];
      webUrl: string | null;
      displayModel: string | null;
      substituted: boolean;
      completion: string;
      notices: string[];
      backendUuid: string | null;
      contextUuid: string | null;
      cancelled?: boolean;
    };

export interface ContractProbeResult {
  ok: boolean;
  checks: Record<string, { ok: boolean; detail?: string }>;
}

export interface DoctorDiagnostics {
  displaySessionAvailable: boolean;
  cookiePolicy: {
    defaultSetting: 'allow' | 'session_only' | 'block' | 'unknown';
    accountDefaultSetting: 'allow' | 'session_only' | 'block' | 'unknown';
    perplexityException: 'allow' | 'block' | 'session_only' | 'none' | 'other';
    browserSigninAllowed: boolean | null;
    managedPolicyConflict: boolean;
  };
  cookieStorePresence: {
    fileExists: boolean;
    perplexityCookieCount: number;
    persistentCount: number;
  };
}

export interface DoctorPendingEntry {
  sessionId: string;
  ageMinutes: number;
  hasWebUrl: boolean;
  hasBackendUuid: boolean;
}

export interface DoctorPendingSummary {
  count: number;
  oldest: DoctorPendingEntry[];
  /** Present on offline doctor snapshots that cannot inspect live daemon activePrompts. */
  note?: string;
}

export interface DoctorReport {
  version: string;
  platform: string;
  nodeVersion: string;
  homeDir: string;
  chromium: {
    installed: boolean;
    executableExists: boolean;
    playwrightVersion: string | null;
    manifestStale: boolean;
    manualLoginActive: boolean;
    runningCdpPid: number | null;
    headless?: boolean;
  };
  daemon: {
    connected: boolean;
    pid: number | null;
    cdpConnected: boolean;
    openTabs: number;
  };
  auth: {
    signedIn: boolean;
    accountPresent: boolean;
    errorKind: string | null;
  };
  catalog: {
    count: number;
    source: string | null;
    ageSeconds: number | null;
  };
  diagnostics?: DoctorDiagnostics;
  pending?: DoctorPendingSummary;
  contract: ContractProbeResult | null;
  recentEvents: Array<Record<string, unknown>>;
}

export type DaemonMethod =
  | 'ping'
  | 'shutdown'
  | 'auth'
  | 'probe'
  | 'models'
  | 'usage'
  | 'doctor'
  | 'session_new'
  | 'session_load'
  | 'session_list'
  | 'session_set_config'
  | 'session_prompt'
  | 'session_cancel'
  | 'session_status'
  | 'session_recover'
  | 'session_sync'
  | 'session_abandon';

export interface DaemonRpcRequest {
  id: string;
  method: DaemonMethod;
  params?: Record<string, unknown>;
}

export type DaemonRpcFrame =
  | { id: string; type: 'event'; event: StreamEvent }
  | { id: string; type: 'result'; result: unknown }
  | { id: string; type: 'error'; error: SerializedAdapterError };
