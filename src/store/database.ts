import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDir } from '../config/paths.js';
import { stripSignedAnswerUrls, stripSignedSourceUrls } from '../perplexity/signed-urls.js';
import type {
  CatalogSnapshot,
  CitationStyle,
  HistoryTurn,
  PendingTurn,
  SearchMode,
  SessionRecord,
  SessionUsageStats,
  ThinkingMode,
  UsageQuotaSnapshot,
} from '../types/protocol.js';
import type { RingLogger } from './logger.js';

export const MAX_CHECKPOINT_BYTES = 1024 * 1024;

export function serializeSafeCheckpoint(
  checkpoint: NonNullable<PendingTurn['checkpoint']>,
): { safe: NonNullable<PendingTurn['checkpoint']>; json: string; byteLength: number } {
  const safe: NonNullable<PendingTurn['checkpoint']> = {
    rawMarkdown: stripSignedAnswerUrls(checkpoint.rawMarkdown),
    sources: stripSignedSourceUrls(checkpoint.sources).map((source) => ({
      index: source.index,
      title: source.title.slice(0, 4096),
      url: source.url.slice(0, 8192),
      ...(source.snippet !== undefined ? { snippet: source.snippet.slice(0, 4096) } : {}),
    })),
    displayModel: checkpoint.displayModel ? stripSignedAnswerUrls(checkpoint.displayModel).slice(0, 256) : null,
    finalMessage: checkpoint.finalMessage,
    updatedAt: checkpoint.updatedAt,
  };
  const json = JSON.stringify(safe);
  return { safe, json, byteLength: Buffer.byteLength(json, 'utf8') };
}

export const DEFAULT_CATALOG_TTL_MS = 30 * 60 * 1000; // 30 minutes passive TTL

const DEFAULT_USAGE: SessionUsageStats = {
  turns: 0,
  lastModelId: null,
  lastDisplayModel: null,
  lastCompletedAt: null,
};

interface SessionRow {
  session_id: string;
  cwd: string;
  web_url: string | null;
  title: string | null;
  account_hash: string | null;
  model_id: string;
  thinking: string;
  search_mode: string;
  citations: string;
  pending_json: string | null;
  history_json: string;
  usage_json: string;
  created_at: number;
  updated_at: number;
  last_tab_accessed_at: number | null;
}

export class StateStore {
  private readonly db: DatabaseSync;
  private readonly logger?: RingLogger;

  constructor(
    dbPath: string,
    options?: { legacySessionsDir?: string; logger?: RingLogger; readOnly?: boolean },
  ) {
    this.logger = options?.logger;
    if (options?.readOnly) {
      this.db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        this.db.exec('PRAGMA busy_timeout = 2000;');
      } catch {
        // ignore if database is unreadable or locked; callers handle subsequent read errors
      }
      return;
    }

    ensurePrivateDir(path.dirname(dbPath));
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        web_url TEXT,
        title TEXT,
        account_hash TEXT,
        model_id TEXT NOT NULL,
        thinking TEXT NOT NULL DEFAULT 'auto',
        search_mode TEXT NOT NULL DEFAULT 'search',
        citations TEXT NOT NULL DEFAULT 'inline',
        pending_json TEXT,
        history_json TEXT NOT NULL DEFAULT '[]',
        usage_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_tab_accessed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions (updated_at DESC);

      CREATE TABLE IF NOT EXISTS kv_meta (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    if (process.platform !== 'win32') {
      for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        try {
          if (fs.existsSync(file)) {
            fs.chmodSync(file, 0o600);
          }
        } catch {
          // best-effort permission tightening
        }
      }
    }

    if (options?.legacySessionsDir) {
      this.importLegacyJsonSessions(options.legacySessionsDir);
    }
  }

  close(): void {
    this.db.close();
  }

  getSession(sessionId: string): SessionRecord | null {
    const stmt = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?');
    const row = stmt.get(sessionId) as SessionRow | undefined;
    return row ? this.rowToSession(row) : null;
  }

  listSessions(limit = 200): SessionRecord[] {
    const stmt = this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?');
    const rows = stmt.all(limit) as unknown as SessionRow[];
    const results: SessionRecord[] = [];
    for (const row of rows) {
      try {
        results.push(this.rowToSession(row));
      } catch (err) {
        this.logger?.warn('session_row_corrupt', {
          sessionId: row.session_id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }

  countPending(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM sessions WHERE pending_json IS NOT NULL AND TRIM(pending_json) != '' AND TRIM(pending_json) != 'null'",
      )
      .get() as { cnt?: number } | undefined;
    return typeof row?.cnt === 'number' ? row.cnt : 0;
  }

  listPendingSessions(limit = 5): Array<{
    sessionId: string;
    startedAt: number;
    hasWebUrl: boolean;
    hasBackendUuid: boolean;
  }> {
    const rows = this.db
      .prepare(
        "SELECT session_id, updated_at, web_url, pending_json FROM sessions WHERE pending_json IS NOT NULL AND TRIM(pending_json) != '' AND TRIM(pending_json) != 'null'",
      )
      .all() as unknown as Array<{
      session_id: string;
      updated_at: number;
      web_url: string | null;
      pending_json: string | null;
    }>;

    const entries: Array<{
      sessionId: string;
      startedAt: number;
      hasWebUrl: boolean;
      hasBackendUuid: boolean;
    }> = [];

    for (const row of rows) {
      let startedAt = row.updated_at;
      let hasBackendUuid = false;
      if (row.pending_json) {
        try {
          const parsed = JSON.parse(row.pending_json) as Partial<PendingTurn> | null;
          if (parsed && typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt)) {
            startedAt = parsed.startedAt;
          }
          hasBackendUuid = Boolean(parsed?.backendUuid);
        } catch {
          // Keep updated_at fallback if pending_json is malformed
        }
      }
      entries.push({
        sessionId: row.session_id,
        startedAt,
        hasWebUrl: Boolean(row.web_url),
        hasBackendUuid,
      });
    }

    entries.sort((a, b) => a.startedAt - b.startedAt);
    return limit >= 0 ? entries.slice(0, limit) : entries;
  }

  saveSession(session: SessionRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO sessions (
        session_id, cwd, web_url, title, account_hash, model_id,
        thinking, search_mode, citations, pending_json, history_json,
        usage_json, created_at, updated_at, last_tab_accessed_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?
      )
      ON CONFLICT(session_id) DO UPDATE SET
        cwd = excluded.cwd,
        web_url = excluded.web_url,
        title = excluded.title,
        account_hash = excluded.account_hash,
        model_id = excluded.model_id,
        thinking = excluded.thinking,
        search_mode = excluded.search_mode,
        citations = excluded.citations,
        pending_json = excluded.pending_json,
        history_json = excluded.history_json,
        usage_json = excluded.usage_json,
        updated_at = excluded.updated_at,
        last_tab_accessed_at = excluded.last_tab_accessed_at
    `);
    stmt.run(
      session.sessionId,
      session.cwd,
      session.webUrl,
      session.title,
      session.accountHash,
      session.modelId,
      session.thinking,
      session.searchMode,
      session.citations,
      session.pending ? JSON.stringify(session.pending) : null,
      JSON.stringify(session.history),
      JSON.stringify(session.usage),
      session.createdAt,
      session.updatedAt,
      session.lastTabAccessedAt,
    );
  }

  deleteSession(sessionId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
  }

  private safeRollback(): void {
    try {
      this.db.exec('ROLLBACK');
    } catch {
      // Never mask the original error if SQLite already rolled back the transaction.
    }
  }

  /**
   * Write-ahead durability: persist pending state BEFORE touching the Perplexity submit button.
   */
  setPending(sessionId: string, pending: PendingTurn): SessionRecord {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getSession(sessionId);
      if (!existing) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      const updated: SessionRecord = {
        ...existing,
        pending,
        updatedAt: Date.now(),
      };
      this.saveSession(updated);
      this.db.exec('COMMIT');
      return updated;
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  /**
   * Update pending turn identifiers (backendUuid/contextUuid/webUrl) once SSE stream starts.
   */
  updatePendingMeta(
    sessionId: string,
    patch: { backendUuid?: string | null; contextUuid?: string | null; webUrl?: string | null },
  ): SessionRecord | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getSession(sessionId);
      if (!existing || !existing.pending) {
        this.db.exec('COMMIT');
        return existing;
      }
      const updated: SessionRecord = {
        ...existing,
        webUrl: patch.webUrl !== undefined ? patch.webUrl : existing.webUrl,
        pending: {
          ...existing.pending,
          backendUuid:
            patch.backendUuid !== undefined ? patch.backendUuid : existing.pending.backendUuid,
          contextUuid:
            patch.contextUuid !== undefined ? patch.contextUuid : existing.pending.contextUuid,
        },
        updatedAt: Date.now(),
      };
      this.saveSession(updated);
      this.db.exec('COMMIT');
      return updated;
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  /** One guarded row update: a stale stream must never checkpoint a different turn.
   * Remove superseded oversized snapshots rather than leaving a recoverable stale prefix. */
  updatePendingCheckpoint(
    sessionId: string,
    checkpoint: NonNullable<PendingTurn['checkpoint']>,
    turnId: string,
  ): SessionRecord | null {
    const { json, byteLength } = serializeSafeCheckpoint(checkpoint);
    if (byteLength <= MAX_CHECKPOINT_BYTES) {
      this.db.prepare(`
        UPDATE sessions SET pending_json = json_set(pending_json, '$.checkpoint', json(?)), updated_at = ?
        WHERE session_id = ? AND pending_json IS NOT NULL AND json_extract(pending_json, '$.turnId') = ?
      `).run(json, Date.now(), sessionId, turnId);
    } else {
      this.db.prepare(`
        UPDATE sessions SET pending_json = json_remove(pending_json, '$.checkpoint'), updated_at = ?
        WHERE session_id = ? AND pending_json IS NOT NULL AND json_extract(pending_json, '$.turnId') = ?
      `).run(Date.now(), sessionId, turnId);
    }
    return this.getSession(sessionId);
  }

  /**
   * Atomically clear pending turn, append completed HistoryTurn, update webUrl/title/usage.
   */
  commitTurn(
    sessionId: string,
    turn: HistoryTurn,
    patch?: { webUrl?: string | null; title?: string | null; accountHash?: string | null },
  ): SessionRecord {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getSession(sessionId);
      if (!existing) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      const now = Date.now();
      const title =
        patch?.title ??
        existing.title ??
        (turn.prompt.trim().slice(0, 80) || 'Perplexity research chat');
      const updated: SessionRecord = {
        ...existing,
        webUrl: patch?.webUrl !== undefined ? patch.webUrl : existing.webUrl,
        title,
        accountHash: patch?.accountHash !== undefined ? patch.accountHash : existing.accountHash,
        pending: null,
        history: [...existing.history, turn],
        usage: {
          turns: (existing.usage.turns || 0) + 1,
          lastModelId: turn.modelId,
          lastDisplayModel: turn.displayModel ?? null,
          lastCompletedAt: turn.completedAt,
        },
        updatedAt: now,
        lastTabAccessedAt: now,
      };
      this.saveSession(updated);
      this.db.exec('COMMIT');
      return updated;
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  /**
   * Explicit escape hatch for `/abandon`: clear a deadlocked pending turn without resending.
   */
  clearPending(sessionId: string): SessionRecord | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getSession(sessionId);
      if (!existing) {
        this.db.exec('COMMIT');
        return null;
      }
      const updated: SessionRecord = {
        ...existing,
        pending: null,
        updatedAt: Date.now(),
      };
      this.saveSession(updated);
      this.db.exec('COMMIT');
      return updated;
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  setCatalogCache(snapshot: CatalogSnapshot): void {
    this.setMeta('catalog_cache', snapshot);
  }

  getCatalogCache(ttlMs = DEFAULT_CATALOG_TTL_MS): {
    snapshot: CatalogSnapshot | null;
    fresh: boolean;
    ageMs: number | null;
  } {
    const raw = this.getMeta<CatalogSnapshot>('catalog_cache');
    if (!raw || !Array.isArray(raw.models) || raw.models.length === 0) {
      return { snapshot: null, fresh: false, ageMs: null };
    }
    const ageMs = Math.max(0, Date.now() - (raw.fetchedAt || 0));
    return {
      snapshot: { ...raw, source: 'cache' },
      fresh: ageMs <= ttlMs,
      ageMs,
    };
  }

  setUsageCache(snapshot: UsageQuotaSnapshot): void {
    this.setMeta('usage_cache', snapshot);
  }

  getUsageCache(): UsageQuotaSnapshot | null {
    return this.getMeta<UsageQuotaSnapshot>('usage_cache');
  }

  setMeta(key: string, value: unknown): void {
    const stmt = this.db.prepare(`
      INSERT INTO kv_meta (key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `);
    stmt.run(key, JSON.stringify(value), Date.now());
  }

  getMeta<T>(key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json FROM kv_meta WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row) {
      return null;
    }
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  private rowToSession(row: SessionRow): SessionRecord {
    const pending = row.pending_json ? (JSON.parse(row.pending_json) as PendingTurn) : null;
    const history = JSON.parse(row.history_json || '[]') as HistoryTurn[];
    const usageParsed = JSON.parse(row.usage_json || '{}') as Partial<SessionUsageStats>;
    return {
      sessionId: row.session_id,
      cwd: row.cwd,
      webUrl: row.web_url,
      title: row.title,
      accountHash: row.account_hash,
      modelId: row.model_id,
      thinking: normalizeThinking(row.thinking),
      searchMode: normalizeSearchMode(row.search_mode),
      citations: normalizeCitations(row.citations),
      pending,
      history: Array.isArray(history) ? history : [],
      usage: { ...DEFAULT_USAGE, ...usageParsed },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastTabAccessedAt: row.last_tab_accessed_at,
    };
  }

  /**
   * One-time non-destructive import of v0.8.0 flat JSON session journals.
   * Corrupt JSON files are logged and skipped instead of crashing global listing.
   */
  private importLegacyJsonSessions(legacyDir: string): void {
    if (this.getMeta<boolean>('legacy_v08_imported')) {
      return;
    }
    if (!fs.existsSync(legacyDir)) {
      this.setMeta('legacy_v08_imported', true);
      return;
    }
    let imported = 0;
    let skipped = 0;
    try {
      const files = fs.readdirSync(legacyDir).filter((f) => f.endsWith('.json'));
      for (const file of files) {
        const fullPath = path.join(legacyDir, file);
        try {
          const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
          const sessionId =
            typeof parsed.id === 'string'
              ? parsed.id
              : typeof parsed.sessionId === 'string'
                ? parsed.sessionId
                : file.replace(/\.json$/, '');
          if (!sessionId || this.getSession(sessionId)) {
            continue;
          }
          const now = Date.now();
          const rawHistory = Array.isArray(parsed.history) ? parsed.history : [];
          const history: HistoryTurn[] = [];
          for (let i = 0; i < rawHistory.length; i++) {
            const item = rawHistory[i] as Record<string, unknown>;
            if (typeof item?.prompt === 'string' && typeof item?.answer === 'string') {
              history.push({
                turnId: `legacy-${i + 1}`,
                prompt: item.prompt,
                answer: item.answer,
                modelId: typeof parsed.model === 'string' ? parsed.model : 'auto',
                thinking: normalizeThinking(parsed.thinking),
                searchMode: 'search',
                createdAt: now,
                completedAt: now,
              });
            }
          }
          const rawPending =
            parsed.pending && typeof parsed.pending === 'object'
              ? (parsed.pending as Record<string, unknown>)
              : null;
          const pending: PendingTurn | null =
            rawPending && typeof rawPending.prompt === 'string'
              ? {
                  turnId: `legacy-pending-${now}`,
                  prompt: rawPending.prompt,
                  promptHash: '',
                  modelId:
                    typeof rawPending.model === 'string'
                      ? rawPending.model
                      : typeof parsed.model === 'string'
                        ? parsed.model
                        : 'auto',
                  thinking: normalizeThinking(rawPending.thinking ?? parsed.thinking),
                  searchMode: 'search',
                  beforeCount:
                    typeof rawPending.before_count === 'number' ? rawPending.before_count : history.length,
                  backendUuid:
                    typeof rawPending.backend_uuid === 'string' ? rawPending.backend_uuid : null,
                  contextUuid:
                    typeof rawPending.context_uuid === 'string' ? rawPending.context_uuid : null,
                  startedAt: now,
                }
              : null;

          this.saveSession({
            sessionId,
            cwd: typeof parsed.cwd === 'string' ? parsed.cwd : process.cwd(),
            webUrl: typeof parsed.url === 'string' ? parsed.url : null,
            title: typeof parsed.title === 'string' ? parsed.title : null,
            accountHash: typeof parsed.account === 'string' ? parsed.account : null,
            modelId: typeof parsed.model === 'string' ? parsed.model : 'auto',
            thinking: normalizeThinking(parsed.thinking),
            searchMode: 'search',
            citations: 'inline',
            pending,
            history,
            usage: {
              turns: history.length,
              lastModelId: typeof parsed.model === 'string' ? parsed.model : null,
              lastDisplayModel: null,
              lastCompletedAt: null,
            },
            createdAt: now,
            updatedAt: now,
            lastTabAccessedAt: null,
          });
          imported++;
        } catch (err) {
          skipped++;
          this.logger?.warn('legacy_session_import_skipped', {
            file,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      this.setMeta('legacy_v08_imported', true);
      if (imported > 0 || skipped > 0) {
        this.logger?.info('legacy_sessions_imported', { imported, skipped });
      }
    } catch (err) {
      this.logger?.warn('legacy_sessions_scan_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function normalizeThinking(value: unknown): ThinkingMode {
  return value === 'on' || value === 'off' || value === 'auto' ? value : 'auto';
}

function normalizeSearchMode(value: unknown): SearchMode {
  return value === 'deep_research' ? 'deep_research' : 'search';
}

function normalizeCitations(value: unknown): CitationStyle {
  return value === 'footer' || value === 'off' ? value : 'inline';
}
