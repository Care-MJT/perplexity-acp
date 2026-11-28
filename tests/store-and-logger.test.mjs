import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StateStore } from '../dist/store/database.js';
import { RingLogger, sanitizeForLog } from '../dist/store/logger.js';

test('RingLogger redacts prompts, answers, tokens, cookies, and emails and enforces size cap', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-log-test-'));
  try {
    const sanitized = sanitizeForLog({
      prompt: 'secret user prompt',
      answer: 'secret model answer',
      cookie: 'session=abc',
      nested: { token: 'xyz', note: 'Contact alice@example.com with Bearer secrettoken123456' },
    });
    assert.equal(sanitized.prompt, '[redacted]');
    assert.equal(sanitized.answer, '[redacted]');
    assert.equal(sanitized.cookie, '[redacted]');
    assert.equal(sanitized.nested.token, '[redacted]');
    assert.doesNotMatch(sanitized.nested.note, /alice@example\.com/);
    assert.doesNotMatch(sanitized.nested.note, /secrettoken123456/);

    const logPath = path.join(tmpDir, 'events.jsonl');
    const logger = new RingLogger(logPath, 2048);
    for (let i = 0; i < 40; i++) {
      logger.info('test_event', { i, prompt: 'never logged' });
    }
    const recent = logger.readRecent(10);
    assert.equal(recent.length, 10);
    assert.equal(recent[9].data.prompt, '[redacted]');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('StateStore handles write-ahead pending turns, atomic commit, abandon, TTL cache, and corrupt legacy JSON', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-db-test-'));
  try {
    const legacyDir = path.join(tmpDir, 'sessions');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, 'valid-legacy.json'),
      JSON.stringify({
        id: 'valid-legacy',
        cwd: '/tmp/repo',
        url: 'https://www.perplexity.ai/session/legacy-1234',
        model: 'claude_sonnet',
        thinking: 'on',
        history: [{ prompt: 'Hi', answer: 'Hello from v0.8' }],
      }),
    );
    fs.writeFileSync(path.join(legacyDir, 'corrupt-legacy.json'), '{truncated json...');

    const logger = new RingLogger(path.join(tmpDir, 'events.jsonl'));
    const store = new StateStore(path.join(tmpDir, 'state.sqlite'), {
      legacySessionsDir: legacyDir,
      logger,
    });

    // Legacy valid session imported; corrupt file skipped without crashing!
    const sessions = store.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].sessionId, 'valid-legacy');
    assert.equal(sessions[0].history.length, 1);
    assert.equal(sessions[0].history[0].answer, 'Hello from v0.8');

    // Write-ahead pending -> updatePendingMeta -> commitTurn
    store.setPending('valid-legacy', {
      turnId: 't2',
      prompt: 'Second question',
      promptHash: 'abc',
      modelId: 'claude_sonnet',
      thinking: 'on',
      searchMode: 'search',
      beforeCount: 1,
      backendUuid: null,
      contextUuid: null,
      startedAt: Date.now(),
    });
    assert.ok(store.getSession('valid-legacy')?.pending);

    store.updatePendingMeta('valid-legacy', { backendUuid: 'buuid-99', contextUuid: 'cuuid-77' });
    assert.equal(store.getSession('valid-legacy')?.pending?.backendUuid, 'buuid-99');

    store.commitTurn('valid-legacy', {
      turnId: 't2',
      prompt: 'Second question',
      answer: 'Second answer',
      modelId: 'claude_sonnet',
      thinking: 'on',
      searchMode: 'search',
      createdAt: Date.now(),
      completedAt: Date.now(),
    });
    const afterCommit = store.getSession('valid-legacy');
    assert.equal(afterCommit?.pending, null);
    assert.equal(afterCommit?.history.length, 2);
    assert.equal(afterCommit?.usage.turns, 2);

    // Explicit abandon clears pending without adding history
    store.setPending('valid-legacy', {
      turnId: 't3',
      prompt: 'Stuck turn',
      promptHash: 'def',
      modelId: 'claude_sonnet',
      thinking: 'on',
      searchMode: 'search',
      beforeCount: 2,
      backendUuid: null,
      contextUuid: null,
      startedAt: Date.now(),
    });
    store.clearPending('valid-legacy');
    assert.equal(store.getSession('valid-legacy')?.pending, null);
    assert.equal(store.getSession('valid-legacy')?.history.length, 2);

    // Passive 30-min catalog cache
    store.setCatalogCache({
      models: [
        {
          id: 'gpt_5',
          label: 'GPT-5',
          thinking: { toggleable: true, defaultOn: false, basePreference: 'gpt5', reasoningPreference: 'gpt5_think' },
        },
      ],
      accountHash: 'hash-1',
      fetchedAt: Date.now(),
      source: 'live',
    });
    const freshCache = store.getCatalogCache(60_000);
    assert.equal(freshCache.fresh, true);
    assert.equal(freshCache.snapshot?.models.length, 1);

    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
