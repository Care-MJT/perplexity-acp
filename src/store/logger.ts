import fs from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir } from '../config/paths.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  ts: string;
  level: LogLevel;
  event: string;
  data?: Record<string, unknown>;
}

const REDACTED_KEYS = new Set([
  'prompt',
  'answer',
  'rawanswer',
  'text',
  'draft',
  'cookie',
  'cookies',
  'authorization',
  'token',
  'secret',
  'password',
  'email',
  'userid',
  'user_id',
  'postdata',
  'post_data',
  'body',
  'query_str',
  'querystr',
  'history',
  'content',
  'dataurl',
  'base64',
]);

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

const MAX_STRING_LEN = 240;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB ring cap
const RETAIN_LINES_ON_ROTATE = 2000;

export function sanitizeForLog(value: unknown, depth = 0): unknown {
  if (depth > 4) {
    return '[depth-limit]';
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    let cleaned = value.replace(EMAIL_RE, '[redacted-email]').replace(BEARER_RE, '$1 [redacted]');
    if (cleaned.length > MAX_STRING_LEN) {
      cleaned = `${cleaned.slice(0, MAX_STRING_LEN)}…(+${cleaned.length - MAX_STRING_LEN}c)`;
    }
    return cleaned;
  }
  if (Array.isArray(value)) {
    const sliced = value.slice(0, 20).map((item) => sanitizeForLog(item, depth + 1));
    if (value.length > 20) {
      sliced.push(`…(+${value.length - 20} items)`);
    }
    return sliced;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const lowered = key.toLowerCase();
      if (REDACTED_KEYS.has(lowered)) {
        out[key] = '[redacted]';
      } else {
        out[key] = sanitizeForLog(val, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export class RingLogger {
  private readonly logPath: string;
  private readonly maxBytes: number;
  private permissionsChecked = false;

  constructor(logPath: string, maxBytes = DEFAULT_MAX_BYTES) {
    this.logPath = logPath;
    this.maxBytes = maxBytes;
  }

  log(level: LogLevel, event: string, data?: Record<string, unknown>): void {
    try {
      ensurePrivateDir(path.dirname(this.logPath));
      const entry: LogEntry = {
        ts: new Date().toISOString(),
        level,
        event,
      };
      if (data && Object.keys(data).length > 0) {
        entry.data = sanitizeForLog(data) as Record<string, unknown>;
      }
      const line = `${JSON.stringify(entry)}\n`;
      fs.appendFileSync(this.logPath, line, { encoding: 'utf8', mode: 0o600 });
      if (!this.permissionsChecked && process.platform !== 'win32') {
        this.permissionsChecked = true;
        try {
          fs.chmodSync(this.logPath, 0o600);
        } catch {
          // best effort
        }
      }
      this.compactIfNeeded();
    } catch {
      // Never allow logging I/O errors to crash adapter execution.
    }
  }

  debug(event: string, data?: Record<string, unknown>): void {
    this.log('debug', event, data);
  }

  info(event: string, data?: Record<string, unknown>): void {
    this.log('info', event, data);
  }

  warn(event: string, data?: Record<string, unknown>): void {
    this.log('warn', event, data);
  }

  error(event: string, data?: Record<string, unknown>): void {
    this.log('error', event, data);
  }

  readRecent(limit = 30): Array<Record<string, unknown>> {
    try {
      if (!fs.existsSync(this.logPath)) {
        return [];
      }
      const raw = fs.readFileSync(this.logPath, 'utf8');
      const lines = raw.trim().split('\n').filter(Boolean);
      const slice = lines.slice(Math.max(0, lines.length - limit));
      const parsed: Array<Record<string, unknown>> = [];
      for (const line of slice) {
        try {
          const obj = JSON.parse(line);
          if (obj && typeof obj === 'object') {
            parsed.push(obj as Record<string, unknown>);
          }
        } catch {
          // skip corrupt log line
        }
      }
      return parsed;
    } catch {
      return [];
    }
  }

  private compactIfNeeded(): void {
    try {
      const stat = fs.statSync(this.logPath);
      if (stat.size <= this.maxBytes) {
        return;
      }
      const raw = fs.readFileSync(this.logPath, 'utf8');
      const lines = raw.trim().split('\n').filter(Boolean);
      const kept = lines.slice(Math.max(0, lines.length - RETAIN_LINES_ON_ROTATE));
      const tmp = `${this.logPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${kept.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(tmp, 0o600);
        } catch {
          // best effort
        }
      }
      fs.renameSync(tmp, this.logPath);
    } catch {
      // best effort
    }
  }
}
