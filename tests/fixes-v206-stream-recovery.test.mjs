import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';
import { PerplexityClient, buildRecoveryReconnectScript } from '../dist/perplexity/client.js';
import { SseAccumulator, buildFetchBridgeScript, isFinalAnswerFrame, mergeGeneratedFiles } from '../dist/perplexity/sse-bridge.js';
import { normalizeAnswerTokens } from '../dist/perplexity/citations.js';
import { AdapterError, toPublicRpcResult } from '../dist/types/errors.js';
import { PerplexityDaemon } from '../dist/daemon/server.js';
import { StateStore } from '../dist/store/database.js';
import { buildLegacyFetchBridgeScript } from './fixtures/v205-fetch-bridge.mjs';
import { renderingFixtures } from './fixtures/v206-rendering.mjs';

// Completion policy follows V20: every transport error after a clean genuine final
// is diagnostic. Pre-final errors preserve pending and require explicit recovery.
const THREAD = 'https://www.perplexity.ai/search/mock-thread';
const MARKDOWN = '## Completed answer\n\n**Saturn** has icy rings. [1]';
const TEXT = 'Completed answer Saturn has icy rings.';
const SOURCE = { index: 1, title: 'Mock source', url: 'https://example.org/source' };
const model = { id: 'best', label: 'Best', thinking: { toggleable: false, defaultOn: false, basePreference: null, reasoningPreference: null } };
const snapshot = (answer = '', busy = false, answerCount = answer ? 1 : 0) => ({
  busy, answerCount, lastAnswer: answer, answers: answer ? [answer] : [],
  lastAnswerLegacy: answer, answersLegacy: answer ? [answer] : [],
});
const frame = (data) => ({ kind: 'sse_frame', data });
const finalFrame = { answer: MARKDOWN, final_sse_message: true, display_model: 'mock-model', citations: [SOURCE] };
const readError = { kind: 'sse_read_error', name: 'AbortError', pageAborted: true, message: 'signal is aborted without reason' };
const hash = (text) => createHash('sha256').update(text.replace(/\s+/g, ' ').trim()).digest('hex');

function accumulator() {
  const acc = new SseAccumulator();
  const emit = (raw) => acc.ingest({ streamId: 's1', pathname: '/rest/sse/perplexity_ask', ...raw });
  emit({ kind: 'sse_open' });
  return { acc, emit };
}

function harness() {
  let session = {
    sessionId: 's1', cwd: '/mock', webUrl: THREAD, title: null, accountHash: 'acct',
    modelId: 'best', thinking: 'off', searchMode: 'search', citations: 'inline', pending: null,
    history: [], usage: { turns: 0 }, createdAt: 1, updatedAt: 1, lastTabAccessedAt: null,
  };
  const saved = { commits: [], checkpoints: [], logs: [], submits: 0, reads: 0 };
  const store = {
    getSession: () => session,
    saveSession: (value) => session = value,
    setPending: (_id, pending) => session = { ...session, pending },
    updatePendingMeta: (_id, { webUrl, ...patch }) => session = {
      ...session, ...(webUrl !== undefined ? { webUrl } : {}),
      pending: session.pending ? { ...session.pending, ...patch } : null,
    },
    updatePendingCheckpoint: (_id, checkpoint, turnId) => {
      if (session.pending?.turnId === turnId) {
        saved.checkpoints.push(checkpoint);
        session = { ...session, pending: { ...session.pending, checkpoint } };
      }
      return session;
    },
    clearPending: () => session = { ...session, pending: null },
    commitTurn: (_id, turn, patch) => {
      saved.commits.push(turn);
      return session = { ...session, ...patch, pending: null, history: [...session.history, turn] };
    },
  };
  const listeners = new Map();
  const cdp = { on: (name, handler) => listeners.set(name, handler), onDisconnect: (fn) => { cdp.disconnect = fn; }, send: async () => {} };
  const binding = (event, cdpSessionId = 'cdp1') => listeners.get('Runtime.bindingCalled')?.({ name: '__pplxAcpEvent', payload: JSON.stringify(event) }, cdpSessionId);
  const replay = ({ frames = [], ...end }) => {
    cdp.callFunction = async (_sid, _fn, [_url, recoverId]) => {
      for (const data of frames) binding({ kind: 'recover_frame', recoverId, data });
      binding({ kind: 'recover_end', recoverId, ...end });
    };
  };
  replay({ ok: false, status: 404 });
  const logger = { info: (event, data) => saved.logs.push({ event, data }), warn: (event, data) => saved.logs.push({ event, data }) };
  const client = new PerplexityClient({ paths: {}, cdp, store, chromium: {}, logger });
  client.bindCdpListenersOnce();
  client.ensureConnected = async () => {};
  client.ensureTabForSession = async () => ({ cdpSessionId: 'cdp1', targetId: 'target1' });
  client.checkAccount = async () => ({ signedIn: true, accountHash: 'acct' });
  client.waitForHydration = async () => {};
  client.readDomSnapshot = async () => { saved.reads++; return snapshot(); };
  client.getModels = async () => ({ models: [model] });
  client.applyModeAndModel = async () => {};
  client.computeRewriteTarget = () => null;
  client.detectGeneratedFilesInLatestAnswer = async () => [];
  client.getCurrentUrl = async () => THREAD;
  client.tryClickStop = async () => false;
  client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    saved.submits++; beforeSubmit();
    for (const event of h.events) h.emit(event);
    return true;
  };
  const h = {
    client, store, cdp, saved, binding, listeners, replay, events: [], get session() { return session; },
    emit: (raw) => {
      const listener = client.activeStreams.get('cdp1');
      listener?.({ kind: 'sse_open', streamId: 's1', pathname: '/rest/sse/perplexity_ask' });
      listener?.({ streamId: 's1', pathname: '/rest/sse/perplexity_ask', ...raw });
    },
    submit: (signal = new AbortController().signal) => client.submitAndStream(session, 'Mock prompt', [], () => {}, signal),
    pending: (patch = {}) => store.setPending('s1', {
      turnId: 't1', prompt: 'Mock prompt', modelId: 'best', thinking: 'off', searchMode: 'search',
      beforeCount: 0, backendUuid: 'backend1', contextUuid: null, startedAt: 1, ...patch,
    }),
  };
  return h;
}

// Advance only mocked Node timers; no browser, network, or wall-clock timeout tests.
async function drive(t, operation) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let settled = false;
  const promise = operation().then((value) => { settled = true; return value; }, (error) => { settled = true; throw error; });
  // Attach immediately so an expected rejection is never temporarily unhandled.
  promise.catch(() => {});
  for (let i = 0; !settled && i < 135; i++) { await tick(); t.mock.timers.tick(300); }
  assert.ok(settled, 'operation must finish inside its bounded timeout');
  return promise;
}

for (const final of [
  { final_sse_message: true },
  { status: 'COMPLETED', answer: MARKDOWN },
  { status: 'WORKFLOW_COMPLETED', answer: MARKDOWN },
]) {
  for (const error of [readError, { kind: 'sse_read_error', message: 'network reset' }, { kind: 'sse_network_error', message: 'fetch failed' }]) {
    test(`clean final ${JSON.stringify(final)} makes subsequent ${error.name || error.kind + error.message} diagnostic`, () => {
      const { acc, emit } = accumulator();
      emit(frame({ answer: MARKDOWN }));
      emit(frame(final));
      emit(error);
      assert.equal(acc.state.finalMessage, true);
      assert.equal(acc.state.errorCode, null);
      assert.equal(acc.state.closed, true);
      assert.equal(acc.state.lateTransportError.kind, error.kind);
      assert.equal(acc.state.answerText, MARKDOWN);
    });
  }
}

for (const status of ['COMPLETED', 'WORKFLOW_COMPLETED']) {
  test(`bare ${status} on an intermediate step cannot establish final`, () => {
    const { acc, emit } = accumulator();
    emit(frame({ answer: 'Partial answer' }));
    emit(frame({ status, step_type: 'SEARCH', text: 'Finished searching' }));
    emit(readError);
    assert.equal(acc.state.finalMessage, false);
    assert.equal(acc.state.errorCode, 'sse_read_error');
  });
}

test('an upstream error remains authoritative when a final frame and late abort follow', () => {
  const { acc, emit } = accumulator();
  emit(frame({ ...finalFrame, error_code: 'upstream_quota', error_message: 'Mock quota' }));
  emit(readError);
  assert.equal(acc.state.errorCode, 'upstream_quota');
  assert.equal(acc.state.errorMessage, 'Mock quota');
  assert.equal(acc.state.lateTransportError, undefined);
});

test('a transport error on another stream does not close the current final stream', () => {
  const { acc, emit } = accumulator();
  emit(frame(finalFrame));
  emit({ ...readError, streamId: 'other' });
  assert.equal(acc.state.closed, false);
  assert.equal(acc.state.lateTransportError, undefined);
});

for (const error of [readError, { kind: 'sse_read_error', message: 'network reset' }]) {
  test(`send commits clean final with late ${error.name || 'non-abort reset'} during the settle window`, async (t) => {
    const h = harness();
    h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
      h.saved.submits++; beforeSubmit(); h.emit(frame(finalFrame));
      setTimeout(() => h.emit(error), 100);
      return true;
    };
    const result = await drive(t, () => h.submit());
    assert.equal(result.done.completion, 'sse_complete');
    assert.equal(result.done.rawAnswer, MARKDOWN);
    assert.equal(h.session.pending, null);
    assert.equal(h.saved.commits.length, 1);
    assert.equal(h.saved.submits, 1);
    assert.equal(h.saved.commits[0].displayModel, 'mock-model');
    assert.equal(h.saved.commits[0].sources[0].url, SOURCE.url);
    assert.ok(h.saved.logs.some(({ event }) => event === 'sse_error_after_final'));
  });
}

for (const dom of [TEXT, `${TEXT} More confirmed detail.`]) {
  for (const abort of [readError, { kind: 'sse_read_error', pageAborted: true, message: 'Page signal aborted' }]) {
    test(`pre-final page Stop/abort keeps pending despite idle equal/extended DOM: ${dom}, ${abort.name || 'signal'}`, async (t) => {
      const h = harness();
      let reads = 0;
      h.client.readDomSnapshot = async () => reads++ ? snapshot(dom) : snapshot();
      h.events = [frame({ ...finalFrame, final_sse_message: false }), abort];
      await assert.rejects(drive(t, () => h.submit()), (err) => err.kind === 'turn_failed');
      assert.equal(h.saved.commits.length, 0);
      assert.equal(h.session.pending.checkpoint.rawMarkdown, MARKDOWN);
      assert.equal(reads, 1, 'no inline DOM rescue after pre-final abort');
    });
  }
}

for (const [name, dom] of [
  ['busy', snapshot(TEXT, true)], ['mismatch', snapshot('Unrelated answer')],
  ['truncated', snapshot('Completed answer Saturn')], ['unchanged', snapshot(TEXT, false, 0)],
]) {
  test(`page abort before final with ${name} DOM fails and preserves checkpoint and pending`, async (t) => {
    const h = harness(); let reads = 0;
    h.client.readDomSnapshot = async () => reads++ ? dom : name === 'unchanged' ? dom : snapshot();
    h.events = [frame({ answer: MARKDOWN }), readError];
    await assert.rejects(drive(t, () => h.submit()), (error) => error.kind === 'turn_failed');
    assert.ok(h.session.pending);
    assert.equal(h.session.pending.checkpoint.rawMarkdown, MARKDOWN);
    assert.equal(h.saved.commits.length, 0);
  });
}

for (const error of [
  { kind: 'sse_read_error', message: 'SSE frame exceeds the 8 MB limit' },
  { kind: 'sse_read_error', name: 'Error', pageAborted: true, message: 'SSE frame exceeds the 8 MB limit' },
  { kind: 'sse_read_error', name: 'TypeError', pageAborted: true, message: 'network reset' },
  { kind: 'sse_read_error', message: 'network reset' },
  { kind: 'sse_network_error', message: 'fetch failed' },
]) {
  test(`${error.message} before final hard-fails without another DOM read`, async (t) => {
    const h = harness();
    h.events = [frame({ answer: MARKDOWN }), error];
    await assert.rejects(drive(t, () => h.submit()), (err) => err.kind === 'turn_failed' && err.details.upstreamCode === error.kind);
    assert.equal(h.saved.reads, 1);
    assert.ok(h.session.pending);
    assert.equal(h.saved.commits.length, 0);
  });
}

test('upstream final error plus page abort cannot be rescued or committed', async (t) => {
  const h = harness();
  h.events = [frame({ ...finalFrame, error_code: 'upstream_quota', error_message: 'Mock quota' }), readError];
  await assert.rejects(drive(t, () => h.submit()), (err) => err.details.upstreamCode === 'upstream_quota');
  assert.ok(h.session.pending);
  assert.equal(h.saved.commits.length, 0);
});

test('page abort during unverified user cancellation retains the pending lock', async (t) => {
  const h = harness(); const controller = new AbortController();
  h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    beforeSubmit(); h.emit(frame({ answer: MARKDOWN })); h.emit(readError); controller.abort(); return true;
  };
  const { done } = await drive(t, () => h.submit(controller.signal));
  assert.equal(done.completion, 'cancelled_pending');
  assert.ok(h.session.pending);
  assert.equal(h.saved.commits.length, 0);
});

test('checkpoint throttle writes on growth, elapsed time, final, and just before turn_failed', async (t) => {
  const h = harness();
  h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    beforeSubmit();
    h.emit(frame({ answer: 'a' }));
    for (let i = 2; i <= 10; i++) h.emit(frame({ answer: 'a'.repeat(i) }));
    assert.equal(h.saved.checkpoints.length, 1);
    h.emit(frame({ answer: 'a'.repeat(4200) }));
    assert.equal(h.saved.checkpoints.length, 2);
    setTimeout(() => {
      h.emit(frame({ answer: 'a'.repeat(4201) }));
      assert.equal(h.saved.checkpoints.length, 3);
      h.emit(frame({ final_sse_message: true, error_code: 'mock_failure' }));
    }, 2100);
    return true;
  };
  await assert.rejects(drive(t, () => h.submit()), (err) => err.kind === 'turn_failed');
  assert.equal(h.saved.checkpoints.at(-1).finalMessage, false);
  assert.ok(h.saved.checkpoints.length >= 5, 'final/error event and error exit both checkpoint');
});

async function runBridge(error, inputKind = 'init', tail = true, payload = `event: answer\ndata: ${JSON.stringify(finalFrame)}`) {
  const emitted = [];
  let source;
  const body = new ReadableStream({ start(controller) { source = controller; } });
  const controller = new AbortController();
  const window = {
    location: { origin: 'https://www.perplexity.ai' },
    fetch: async () => new Response(body),
    __pplxAcpEvent: (event) => emitted.push(JSON.parse(event)),
  };
  vm.runInNewContext(buildFetchBridgeScript(), { window, URL, Request, Response, TextDecoder, Error });
  const request = inputKind === 'request'
    ? new Request('https://www.perplexity.ai/rest/sse/perplexity_ask', { signal: controller.signal })
    : 'https://www.perplexity.ai/rest/sse/perplexity_ask';
  const ui = await window.fetch(request, inputKind === 'init' ? { signal: controller.signal } : {});
  const uiRead = ui.text(); uiRead.catch(() => {});
  source.enqueue(new TextEncoder().encode(`${payload}${tail ? '' : '\n\n'}`));
  await tick();
  controller.abort(); source.error(error);
  await tick();
  await assert.rejects(uiRead, (err) => err === error, 'the original body error still reaches the UI tee');
  return emitted;
}

for (const inputKind of ['init', 'request']) {
  test(`bridge flushes a complete buffered final block before AbortError and reports ${inputKind} signal`, async () => {
    const events = await runBridge(new DOMException('signal is aborted without reason', 'AbortError'), inputKind);
    assert.deepEqual(events.map(({ kind }) => kind), ['sse_open', 'sse_frame', 'sse_read_error', 'sse_close']);
    assert.equal(events[1].data.answer, MARKDOWN);
    assert.equal(events[1].eventName, 'answer');
    assert.equal(events[2].name, 'AbortError');
    assert.equal(events[2].pageAborted, true);
  });
}

test('bridge keeps the UI stream byte-for-byte on clean completion', async () => {
  const events = [];
  const data = `data: ${JSON.stringify(finalFrame)}\n\ndata: [DONE]`;
  const window = { location: { origin: 'https://www.perplexity.ai' }, fetch: async () => new Response(data), __pplxAcpEvent: (e) => events.push(JSON.parse(e)) };
  vm.runInNewContext(buildFetchBridgeScript(), { window, URL, Request, Response, TextDecoder, Error });
  assert.equal(await (await window.fetch('/rest/sse/perplexity_ask')).text(), data);
  await tick();
  assert.ok(events.some(({ kind }) => kind === 'sse_done_marker'));
});

function reconnectVm(read, overrides = {}) {
  const saved = { events: [], reads: 0, cancelled: false, released: false, deadlines: [], signal: null, timers: new Map() };
  const reader = {
    read: () => { saved.reads++; return read(saved.reads); },
    cancel: async () => { saved.cancelled = true; }, releaseLock: () => { saved.released = true; },
  };
  let timerId = 0;
  const fn = vm.runInNewContext(`(${buildRecoveryReconnectScript()})`, {
    window: { __pplxAcpEvent: (payload) => saved.events.push(JSON.parse(payload)) },
    fetch: async (_url, init) => { saved.signal = init.signal; return { ok: true, status: 200, body: { getReader: () => reader } }; },
    AbortController, DOMException, TextDecoder, TextEncoder,
    setTimeout: (fn, ms) => { saved.deadlines.push(ms); saved.timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout: (id) => saved.timers.delete(id), ...overrides,
  });
  return { run: async () => { await fn('/mock/reconnect', 'recovery1'); return saved.events.at(-1); }, saved,
    frames: () => saved.events.filter(({ kind }) => kind === 'recover_frame').map(({ data }) => data),
    expire: (ms) => [...saved.timers.values()].find((timer) => timer.ms === ms).fn(),
  };
}
const bytes = (data) => ({ value: new TextEncoder().encode(data), done: false });
const block = (data) => `data: ${JSON.stringify(data)}\n\n`;
const replayState = (frames) => {
  const acc = new SseAccumulator();
  acc.ingest({ kind: 'sse_open', streamId: 'r', pathname: '/rest/sse/perplexity_ask/reconnect/' });
  for (const data of frames) acc.ingest({ kind: 'sse_frame', streamId: 'r', pathname: '/rest/sse/perplexity_ask/reconnect/', data });
  return acc.state;
};

for (const name of ['AbortError', 'TimeoutError']) {
  test(`reconnect forwards parsed frames and buffered JSON on ${name}`, async () => {
    const h = reconnectVm((n) => n === 1 ? bytes(block({ answer: MARKDOWN }) + `data: ${JSON.stringify({ display_model: 'mock-model' })}`) : Promise.reject(new DOMException('Mock interruption', name)));
    const result = await h.run();
    assert.equal(result.ok, false);
    assert.equal(result.status, 200);
    assert.equal(result.timedOut, name === 'TimeoutError');
    assert.deepEqual(h.frames(), [{ answer: MARKDOWN }, { display_model: 'mock-model' }]);
    assert.equal(h.saved.cancelled, true);
    assert.equal(h.saved.released, true);
    assert.equal(h.saved.signal.aborted, true);
    assert.equal(h.saved.timers.size, 0);
  });
}

for (const deadline of [5000, 20000]) {
  test(`reconnect forwards immediately, then bounds stalled reads at ${deadline}ms`, async () => {
    const h = reconnectVm((n) => n === 1 ? bytes(block(finalFrame)) : new Promise(() => {}));
    const promise = h.run(); await tick();
    assert.deepEqual(h.frames(), [finalFrame], 'frame reaches Node before terminal event');
    assert.equal(h.saved.events.length, 1);
    h.expire(deadline);
    const result = await promise;
    assert.equal(result.timedOut, true);
    assert.equal(result.kind, 'recover_end');
    assert.equal(result.recoverId, 'recovery1');
    assert.equal(result.frames, undefined, 'no buffered frames in CDP return');
    assert.equal(h.saved.cancelled, true);
    assert.equal(h.saved.released, true);
    assert.equal(h.saved.signal.aborted, true);
    assert.equal(h.saved.timers.size, 0);
  });
}

test('reconnect forwards split UTF-8, CRLF, multiline data and post-final frames unchanged', async () => {
  const wire = 'data: {"answer":\r\ndata: "Café rings"}\r\n\r\n' + block({ status: 'COMPLETED' }) + block(finalFrame) + block({ error_code: 'upstream_error' });
  const encoded = new TextEncoder().encode(wire), split = encoded.indexOf(0xc3) + 1;
  const h = reconnectVm((n) => n === 1 ? { value: encoded.slice(0, split), done: false } : n === 2 ? { value: encoded.slice(split), done: false } : { done: true });
  assert.equal((await h.run()).ok, true);
  assert.deepEqual(h.frames(), [{ answer: 'Café rings' }, { status: 'COMPLETED' }, finalFrame, { error_code: 'upstream_error' }]);
});

test('[DONE] is diagnostic and never fabricates a final recovery frame', async () => {
  const h = reconnectVm((n) => n === 1 ? bytes(block({ answer: MARKDOWN }) + 'data: [DONE]\n\n') : { done: true });
  assert.equal((await h.run()).done, true);
  assert.equal(replayState(h.frames()).finalMessage, false);
});

for (const limit of ['buffer', 'bytes', 'frames']) {
  test(`reconnect reports ${limit} overflow after forwarding earlier frames, and cleans up`, async () => {
    const h = reconnectVm((n) => n === 1 ? bytes(block(finalFrame)) : limit === 'buffer'
      ? { value: new Uint8Array(9 * 1024 * 1024), done: false }
      : limit === 'bytes' ? bytes(block({ answer: 'x'.repeat(800_000) })) : bytes(block({ status: 'SEARCH' })));
    const result = await h.run();
    assert.equal(result.overflow, true);
    assert.equal(h.frames()[0].answer, MARKDOWN);
    assert.equal(h.saved.signal.aborted, true);
    assert.equal(h.saved.timers.size, 0);
    assert.equal(h.saved.cancelled, true);
    assert.equal(h.saved.released, true);
  });
}

function checkpoint(patch = {}) {
  return { rawMarkdown: MARKDOWN, sources: [SOURCE], displayModel: 'checkpoint-model', finalMessage: false, updatedAt: 1, ...patch };
}
async function recover(t, h) { return drive(t, () => h.client.recoverPending(h.session)); }

for (const ok of [true, false]) {
  test(`recovery preserves genuine final replay Markdown with ok=${ok} independently of DOM`, async (t) => {
    const h = harness(); h.pending();
    h.replay({ ok, status: 200, timedOut: !ok, frames: [finalFrame] });
    h.client.readDomSnapshot = async () => snapshot(TEXT, false, 0);
    assert.equal((await recover(t, h)).recovered, true);
    assert.equal(h.saved.commits[0].rawAnswer, MARKDOWN);
    assert.equal(h.saved.commits[0].displayModel, 'mock-model');
    assert.equal(h.saved.commits[0].sources[0].url, SOURCE.url);
    assert.equal(h.saved.submits, 0);
  });
}

test('a genuine reconnect final corroborates Markdown independently of DOM token match', async (t) => {
  const h = harness(); h.pending();
  h.replay({ ok: false, timedOut: true, frames: [finalFrame] });
  h.client.readDomSnapshot = async () => snapshot('Another visible answer');
  assert.equal((await recover(t, h)).recovered, true);
  assert.equal(h.saved.commits[0].rawAnswer, MARKDOWN);
});

test('equal latest DOM returns labelled page text for a non-final checkpoint', async (t) => {
  const h = harness(); h.pending({ checkpoint: checkpoint() });
  h.client.readDomSnapshot = async () => snapshot(TEXT);
  assert.equal((await recover(t, h)).recovered, true);
  assert.equal(h.saved.commits[0].rawAnswer, TEXT);
  assert.equal(h.saved.commits[0].displayModel, null);
  assert.deepEqual(h.saved.commits[0].sources, []);
  assert.deepEqual(h.saved.commits[0].notices, ['Recovered from the page text; formatting and citations unavailable.']);
  assert.equal(h.saved.submits, 0);
});

for (const finalMessage of [false, true]) {
  test(`final evidence controls the ladder, checkpoint final=${finalMessage}`, async (t) => {
    const h = harness(); h.pending({ checkpoint: checkpoint({ finalMessage }) });
    const full = `${TEXT} Extra page detail.`;
    h.client.readDomSnapshot = async () => snapshot(full);
    assert.equal((await recover(t, h)).recovered, true);
    assert.equal(h.saved.commits[0].rawAnswer, finalMessage ? MARKDOWN : full);
    assert.equal(h.saved.commits[0].displayModel, finalMessage ? 'checkpoint-model' : null);
    assert.deepEqual(h.saved.commits[0].sources, finalMessage ? [SOURCE] : []);
  });
}

test('an earlier visible answer cannot corroborate checkpoint for an unrendered new turn', async (t) => {
  const h = harness(); h.pending({ beforeCount: 2, beforeLastAnswerHash: hash('Different last answer'), checkpoint: checkpoint() });
  h.client.readDomSnapshot = async () => ({ ...snapshot('Different last answer', false, 2), answers: [TEXT, 'Different last answer'], answersLegacy: [TEXT, 'Different last answer'] });
  assert.equal((await recover(t, h)).recovered, false);
  assert.equal(h.saved.commits.length, 0);
  assert.ok(h.session.pending);
});
for (const [name, dom] of [
  ['busy', snapshot(TEXT, true)], ['mismatch', snapshot('Unrelated answer')],
  ['shorter', snapshot('Completed answer Saturn')], ['empty', snapshot()],
]) {
  test(`checkpoint with final flag recovers independently of ${name} DOM`, async (t) => {
    const h = harness(); h.pending({ beforeCount: 20, checkpoint: checkpoint({ finalMessage: true }) });
    h.client.readDomSnapshot = async () => dom;
    assert.equal((await recover(t, h)).recovered, true);
    assert.equal(h.session.pending, null);
    assert.equal(h.saved.commits[0].rawAnswer, MARKDOWN);
    assert.equal(h.saved.commits.length, 1);
    assert.equal(h.saved.submits, 0);
  });
}

test('checkpoint cannot recover a matching previous committed answer', async (t) => {
  const h = harness();
  h.store.saveSession({ ...h.session, history: [{ rawAnswer: MARKDOWN, answer: TEXT }] });
  h.pending({ beforeCount: 10, checkpoint: checkpoint() });
  h.client.readDomSnapshot = async () => snapshot(TEXT);
  assert.equal((await recover(t, h)).recovered, false);
});

test('checkpoint cannot recover an unchanged pre-submit answer without history', async (t) => {
  const h = harness(); h.pending({ beforeCount: 1, beforeLastAnswerHash: hash(TEXT), checkpoint: checkpoint() });
  h.client.readDomSnapshot = async () => snapshot(TEXT);
  assert.equal((await recover(t, h)).recovered, false);
});

test('partial reconnect falls through to a final checkpoint', async (t) => {
  const h = harness(); h.pending({ beforeCount: 10, checkpoint: checkpoint({ finalMessage: true }) });
  h.replay({ ok: true, frames: [{ answer: 'An unrelated partial replay', display_model: 'wrong-model' }] });
  h.client.readDomSnapshot = async () => snapshot(TEXT);
  assert.equal((await recover(t, h)).recovered, true);
  assert.equal(h.saved.commits[0].displayModel, 'checkpoint-model');
});

test('reconnect Markdown takes priority over checkpoint when both are corroborated', async (t) => {
  const h = harness(); h.pending({ checkpoint: checkpoint() });
  h.replay({ ok: true, frames: [finalFrame] });
  h.client.readDomSnapshot = async () => snapshot(TEXT);
  await recover(t, h);
  assert.equal(h.saved.commits[0].displayModel, 'mock-model');
});

test('recovery waits through cold hydration and a changing answer until two idle stable reads', async (t) => {
  const h = harness(); h.pending({ beforeCount: 0, checkpoint: checkpoint() });
  const states = [snapshot(), snapshot(TEXT, true), snapshot('Completed answer'), snapshot(TEXT), snapshot(TEXT)];
  let reads = 0;
  h.client.readDomSnapshot = async () => states[Math.min(reads++, states.length - 1)];
  assert.equal((await recover(t, h)).recovered, true);
  assert.equal(reads, 5);
});

test('continuously changing DOM never corroborates recovery', async (t) => {
  const h = harness(); h.pending({ checkpoint: checkpoint() }); let reads = 0;
  h.client.readDomSnapshot = async () => snapshot(`${TEXT} ${reads++}`);
  assert.equal((await recover(t, h)).recovered, false);
  assert.ok(h.session.pending);
});

test('DOM text is the last resort and does not inherit partial replay metadata', async (t) => {
  const h = harness(); h.pending();
  h.replay({ ok: true, frames: [{ answer: 'A new completed', display_model: 'wrong-model', citations: [SOURCE] }] });
  h.client.readDomSnapshot = async () => snapshot('A new completed DOM answer');
  assert.equal((await recover(t, h)).recovered, true);
  assert.equal(h.saved.commits[0].rawAnswer, 'A new completed DOM answer');
  assert.equal(h.saved.commits[0].displayModel, null);
  assert.deepEqual(h.saved.commits[0].sources, []);
});

test('[DONE] without DOM corroboration never completes recovery', async (t) => {
  const h = harness(); h.pending({ beforeCount: 10 });
  h.replay({ ok: true, done: true, frames: [{ answer: MARKDOWN }] });
  h.client.readDomSnapshot = async () => snapshot('Unrelated stale DOM');
  assert.equal((await recover(t, h)).recovered, false);
  assert.ok(h.session.pending);
});

test('reconnect 404/skipped diagnostics and DOM diagnostics contain only counts/booleans', async (t) => {
  const h = harness(); h.pending();
  h.client.readDomSnapshot = async () => snapshot(TEXT);
  await recover(t, h);
  const recon = h.saved.logs.find(({ event }) => event === 'recover_reconnect');
  assert.equal(recon.data.status, 404);
  assert.ok(h.saved.logs.some(({ event }) => event === 'recover_dom'));
  for (const { data } of h.saved.logs) for (const value of Object.values(data)) {
    assert.ok(value === null || typeof value === 'number' || typeof value === 'boolean');
  }
  assert.doesNotMatch(JSON.stringify(h.saved.logs), /Mock prompt|Saturn|https:|backend1/);
});

test('checkpoint persistence is guarded, bounded, sanitized, and backward compatible', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-v206-checkpoint-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const store = new StateStore(dbPath);
  try {
    const h = harness(); store.saveSession(h.session);
    const pending = h.pending(); store.setPending('s1', pending.pending);
    assert.equal(store.getSession('s1').pending.checkpoint, undefined);
    const signed = 'https://bucket.s3.amazonaws.com/file?X-Amz-Signature=mock-secret&X-Amz-Credential=mock-token&x=1';
    const cp = checkpoint({ rawMarkdown: `[File](${signed})`, sources: [{ ...SOURCE, url: signed, title: signed, snippet: signed }], displayModel: signed });
    store.updatePendingCheckpoint('s1', cp, 't1');
    const saved = store.getSession('s1').pending;
    assert.equal(saved.backendUuid, 'backend1');
    assert.equal(saved.checkpoint.sources[0].url, 'https://bucket.s3.amazonaws.com/file?x=1');
    assert.doesNotMatch(JSON.stringify(saved.checkpoint), /mock-secret|mock-token|X-Amz/);
    store.updatePendingCheckpoint('s1', checkpoint({ rawMarkdown: 'stale' }), 'another-turn');
    assert.deepEqual(store.getSession('s1').pending, saved);
    store.updatePendingCheckpoint('s1', checkpoint({ rawMarkdown: 'x'.repeat(1024 * 1024 + 1) }), 't1');
    assert.equal(store.getSession('s1').pending.checkpoint, undefined, 'oversized updates remove a superseded checkpoint');
    store.clearPending('s1');
    store.updatePendingCheckpoint('s1', cp, 't1');
    assert.equal(store.getSession('s1').pending, null);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});


test('reconnect final recovers with a stable idle but empty DOM', async (t) => {
  const h = harness(); h.pending();
  h.replay({ ok: true, frames: [finalFrame] });
  h.client.readDomSnapshot = async () => snapshot();
  assert.equal((await recover(t, h)).recovered, true);
  assert.equal(h.saved.commits[0].rawAnswer, MARKDOWN);
});

test('an upstream error in reconnect cannot be downgraded to checkpoint or DOM recovery', async (t) => {
  const h = harness(); h.pending({ checkpoint: checkpoint() });
  h.replay({ ok: true, frames: [{ ...finalFrame, error_code: 'upstream_quota' }] });
  h.client.readDomSnapshot = async () => snapshot(TEXT);
  assert.equal((await recover(t, h)).recovered, false);
  assert.ok(h.session.pending);
  assert.equal(h.saved.commits.length, 0);
});

test('checkpoint without word tokens cannot be corroborated by arbitrary DOM text', async (t) => {
  const h = harness(); h.pending({ beforeCount: 10, checkpoint: checkpoint({ rawMarkdown: '***' }) });
  h.client.readDomSnapshot = async () => snapshot(TEXT);
  assert.equal((await recover(t, h)).recovered, false);
});

test('bridge never flushes an incomplete JSON frame as a final', async () => {
  const events = await runBridge(new DOMException('Mock abort', 'AbortError'), 'init', true, 'data: {"final_sse_message":true');
  assert.deepEqual(events.map(({ kind }) => kind), ['sse_open', 'sse_read_error', 'sse_close']);
});

test('bridge flushes a buffered DONE marker before reporting an abort', async () => {
  const events = await runBridge(new DOMException('Mock abort', 'AbortError'), 'init', true, 'data: [DONE]');
  assert.deepEqual(events.map(({ kind }) => kind), ['sse_open', 'sse_done_marker', 'sse_read_error', 'sse_close']);
});

test('checkpoint hook strips signed credentials before passing Markdown and sources to the store', async (t) => {
  const h = harness();
  const signed = 'https://example.org/file?Signature=mock-secret&token=mock-token';
  h.events = [frame({ answer: `[File](${signed})`, citations: [{ url: signed, title: 'Mock' }] }), readError];
  await assert.rejects(drive(t, () => h.submit()));
  assert.ok(h.saved.checkpoints.length);
  assert.doesNotMatch(JSON.stringify(h.saved.checkpoints), /mock-secret|mock-token/);
});


test('a completed step with unclassified chunks is not a final answer', () => {
  const { acc, emit } = accumulator();
  emit(frame({ answer: 'Partial answer' }));
  emit(frame({ status: 'COMPLETED', chunks: ['Search finished'], step_type: 'SEARCH' }));
  emit(readError);
  assert.equal(acc.state.finalMessage, false);
  assert.equal(acc.state.errorCode, 'sse_read_error');
});

test('page abort before any answer hard-fails without DOM rescue', async (t) => {
  const h = harness(); h.events = [readError];
  await assert.rejects(drive(t, () => h.submit()), (err) => err.kind === 'turn_failed');
  assert.equal(h.saved.reads, 1);
  assert.ok(h.session.pending);
  assert.equal(h.saved.commits.length, 0);
});

// Round 2 adversarial regressions (R1-1..5, R1-10..13 / Neon 1..10).
for (const data of [
  { status: 'COMPLETED', final_sse_message: false, answer: 'Partial' },
  { status: 'WORKFLOW_COMPLETED', final_sse_message: false, answer: 'Partial' },
  { status: 'COMPLETED', step_type: 'SEARCH', text: JSON.stringify({ chunks: ['Search done'] }) },
  { status: 'COMPLETED', step_type: 'SEARCH', answer: 'Search done' },
  { status: 'COMPLETED', text: JSON.stringify({ chunks: ['Unclassified step'] }) },
]) {
  test(`non-final payload cannot complete live accumulation and is forwarded unchanged: ${JSON.stringify(data)}`, async () => {
    const { acc, emit } = accumulator();
    emit(frame(data)); emit(readError);
    assert.equal(acc.state.finalMessage, false);
    assert.equal(acc.state.errorCode, 'sse_read_error');
    const h = reconnectVm((n) => n === 1 ? bytes(block(data)) : n === 2 ? bytes(block(finalFrame)) : { done: true });
    const result = await h.run();
    assert.equal(h.saved.reads, 3);
    assert.deepEqual(h.frames(), [data, finalFrame]);
  });
}

for (const withAnswer of [false, true]) {
  test(`[DONE] after ${withAnswer ? 'partial' : 'zero'} output is never a clean final`, async (t) => {
    const { acc, emit } = accumulator();
    if (withAnswer) emit(frame({ answer: MARKDOWN }));
    emit({ kind: 'sse_done_marker' }); emit(readError);
    assert.equal(acc.state.finalMessage, false);
    assert.equal(acc.state.errorCode, 'sse_read_error');
    const h = harness();
    h.events = [...(withAnswer ? [frame({ answer: MARKDOWN })] : []), { kind: 'sse_done_marker' }];
    await assert.rejects(drive(t, () => h.submit()), (err) => err.kind === 'turn_failed');
    assert.ok(h.session.pending);
    assert.equal(h.saved.commits.length, 0);
  });
}

for (const kind of ['sse_frame', 'sse_close', 'sse_read_error', 'sse_network_error', 'sse_done_marker']) {
  test(`orphan ${kind} cannot bind or contaminate a live accumulator`, () => {
    const acc = new SseAccumulator();
    acc.ingest({ kind, streamId: 'old', pathname: '/', data: finalFrame, message: 'Old transport failed' });
    assert.equal(acc.state.streamId, null);
    assert.equal(acc.state.closed, false);
    assert.equal(acc.state.answerText, '');
    acc.ingest({ kind: 'sse_open', streamId: 'new', pathname: '/', requestModelPreference: 'expected' });
    acc.ingest({ kind: 'sse_open', streamId: 'old', pathname: '/', requestModelPreference: 'wrong' });
    acc.ingest({ kind: 'sse_frame', streamId: 'new', pathname: '/', data: finalFrame });
    assert.equal(acc.state.requestModelPreference, 'expected');
    assert.equal(acc.state.answerText, MARKDOWN);
  });
}

test('pre-submit stale open/final/abort and post-submit orphan terminals do not hijack the turn', async (t) => {
  const h = harness();
  h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    const emit = h.client.activeStreams.get('cdp1');
    for (const kind of ['sse_open', 'sse_frame', 'sse_read_error', 'sse_close']) {
      emit({ kind, streamId: 'old', pathname: '/', data: { answer: 'Old answer', final_sse_message: true } });
    }
    beforeSubmit();
    for (const kind of ['sse_close', 'sse_read_error', 'sse_frame']) {
      emit({ kind, streamId: 'old', pathname: '/', data: finalFrame });
    }
    h.emit(frame(finalFrame));
    return true;
  };
  assert.equal((await drive(t, () => h.submit())).done.rawAnswer, MARKDOWN);
  assert.equal(h.saved.commits.length, 1);
});

test('ignored stream events cannot keep the live inactivity deadline alive', async (t) => {
  const h = harness(); let pulse;
  h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    beforeSubmit(); h.emit(frame({ answer: 'Partial' }));
    const emit = h.client.activeStreams.get('cdp1');
    pulse = setInterval(() => emit({ kind: 'sse_frame', streamId: 'old', pathname: '/', data: { answer: 'Old' } }), 1000);
    return true;
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let finished = false;
  const promise = h.submit().finally(() => { finished = true; }); promise.catch(() => {});
  for (let i = 0; i < 110 && !finished; i++) { await tick(); t.mock.timers.tick(1000); }
  clearInterval(pulse);
  assert.ok(finished, 'orphan traffic must not postpone the 90 s inactivity deadline');
  await assert.rejects(promise, (err) => err.kind === 'turn_failed');
  assert.equal(h.saved.commits.length, 0);
  assert.ok(h.session.pending);
});

test('timed-out non-final reconnect never commits its prefix of a longer DOM answer', async (t) => {
  const h = harness(); h.pending();
  h.replay({ ok: false, timedOut: true, frames: [{ answer: MARKDOWN, citations: [SOURCE], display_model: 'partial-model' }] });
  const full = `${TEXT} Extra page detail.`;
  h.client.readDomSnapshot = async () => snapshot(full);
  assert.equal((await recover(t, h)).recovered, true);
  assert.equal(h.saved.commits[0].rawAnswer, full);
  assert.equal(h.saved.commits[0].displayModel, null);
  assert.deepEqual(h.saved.commits[0].sources, []);
});

for (const candidate of ['Yes.', 'Yes. Saturn has rings.']) {
  test(`history prefix does not strand new content or release an old repeat: ${candidate}`, async (t) => {
    const h = harness();
    h.store.saveSession({ ...h.session, history: [{ rawAnswer: 'Yes.', answer: 'Yes.' }] });
    h.pending({ beforeCount: 1, beforeLastAnswerHash: hash('Yes.'), checkpoint: checkpoint({ rawMarkdown: candidate }) });
    h.client.readDomSnapshot = async () => ({ ...snapshot(candidate, false, candidate === 'Yes.' ? 1 : 2), answers: ['Yes.', candidate], answersLegacy: ['Yes.', candidate] });
    const result = await recover(t, h);
    assert.equal(result.recovered, candidate !== 'Yes.');
    if (result.recovered) assert.equal(h.saved.commits[0].rawAnswer, candidate);
    else assert.ok(h.session.pending);
  });
}

test('DOM-only fallback accepts a new answer beginning with an earlier short answer', async (t) => {
  const h = harness(); h.store.saveSession({ ...h.session, history: [{ rawAnswer: 'Yes.', answer: 'Yes.' }] });
  h.pending({ beforeCount: 1, beforeLastAnswerHash: hash('Yes.') });
  h.client.readDomSnapshot = async () => snapshot('Yes. Saturn has rings.', false, 2);
  assert.equal((await recover(t, h)).recovered, true);
  assert.equal(h.saved.commits[0].rawAnswer, 'Yes. Saturn has rings.');
});

for (const old of ['Yes. Saturn has rings.', 'Yes. Saturn has rings. More old detail.']) {
  test(`a truncated copy of committed history cannot corroborate recovery: ${old}`, async (t) => {
    const h = harness(); h.store.saveSession({ ...h.session, history: [{ rawAnswer: old, answer: old }] });
    h.pending({ beforeCount: 1, checkpoint: checkpoint({ rawMarkdown: 'Yes. Saturn' }) });
    h.client.readDomSnapshot = async () => snapshot('Yes. Saturn');
    assert.equal((await recover(t, h)).recovered, false);
    assert.ok(h.session.pending);
  });
}

for (const changed of [false, true]) {
  test(`recovery pairs display candidate with legacy before hash (changed=${changed})`, async (t) => {
    const h = harness();
    h.pending({ beforeCount: 1, beforeLastAnswerHash: hash(changed ? 'OldHeadingOld body' : 'HeadingBody text'),
      checkpoint: checkpoint({ rawMarkdown: '## Heading\n\nBody text' }) });
    h.client.readDomSnapshot = async () => ({ ...snapshot('Heading\nBody text'),
      lastAnswerLegacy: 'HeadingBody text', answersLegacy: ['HeadingBody text'] });
    assert.equal((await recover(t, h)).recovered, changed);
    assert.equal(h.saved.commits.length, changed ? 1 : 0);
    if (changed) assert.equal(h.saved.commits[0].rawAnswer, 'Heading\nBody text');
    else assert.ok(h.session.pending);
  });
}

for (const guard of ['legacy hash', 'history']) {
  test(`cold multi-turn hydration waits past a stable previous answer guarded by ${guard}`, async (t) => {
    const h = harness();
    h.store.saveSession({ ...h.session, history: guard === 'history' ? [{ rawAnswer: 'Old answer', answer: 'Old answer' }] : [] });
    h.pending({ beforeCount: 1, ...(guard === 'legacy hash' ? { beforeLastAnswerHash: hash('Oldanswer') } : {}), checkpoint: checkpoint() });
    let reads = 0;
    h.client.readDomSnapshot = async () => {
      reads++;
      return reads < 4 ? { ...snapshot('Old\nanswer'), lastAnswerLegacy: 'Oldanswer' } : snapshot(TEXT, false, 2);
    };
    assert.equal((await recover(t, h)).recovered, true);
    assert.equal(reads, 5);
    assert.equal(h.saved.commits[0].rawAnswer, TEXT);
  });
}

for (const exit of ['turn_failed', 'browser_unavailable', 'cancelled_pending']) {
  test(`checkpoint failure cannot mask ${exit}; a final flush is retried after submission`, async (t) => {
    const h = harness(); const controller = new AbortController(); let writes = 0;
    const update = h.store.updatePendingCheckpoint;
    h.store.updatePendingCheckpoint = (...args) => {
      writes++;
      if (writes === 1) throw new Error(`SQLITE_BUSY: ${MARKDOWN}`);
      return update(...args);
    };
    h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
      beforeSubmit(); h.emit(frame({ answer: MARKDOWN }));
      if (exit === 'browser_unavailable') throw new AdapterError('browser_unavailable', 'Mock disconnect');
      if (exit === 'cancelled_pending') controller.abort();
      else h.emit(readError);
      return true;
    };
    if (exit === 'cancelled_pending') assert.equal((await drive(t, () => h.submit(controller.signal))).done.completion, exit);
    else await assert.rejects(drive(t, () => h.submit()), (err) => err.kind === exit);
    assert.ok(writes >= 2);
    assert.equal(h.session.pending.checkpoint.rawMarkdown, MARKDOWN);
    assert.equal(h.saved.commits.length, 0);
    assert.doesNotMatch(JSON.stringify(h.saved.logs), /Saturn|SQLITE_BUSY/);
  });
}

test('persistent checkpoint failure does not block genuine final completion', async (t) => {
  const h = harness();
  h.store.updatePendingCheckpoint = () => { throw new Error('SQLITE_BUSY private detail'); };
  h.events = [frame(finalFrame)];
  assert.equal((await drive(t, () => h.submit())).done.completion, 'sse_complete');
  assert.equal(h.session.pending, null);
  assert.equal(h.saved.commits.length, 1);
});

test('error and pending RPC payloads omit private checkpoint and prompt data without changing the journal', async (t) => {
  const h = harness();
  const privateMessage = `Mock prompt ${MARKDOWN} https://mock.invalid/?token=mock-token`;
  h.events = [frame({ answer: MARKDOWN }), { ...readError, message: privateMessage }];
  const err = await drive(t, () => h.submit()).catch((err) => err);
  assert.equal(err.kind, 'turn_failed');
  assert.equal(h.session.pending.checkpoint.rawMarkdown, MARKDOWN);
  assert.equal(err.pending.checkpoint, undefined);
  assert.equal(err.pending.prompt, undefined);
  const next = await h.submit().catch((err) => err);
  assert.equal(next.kind, 'pending_turn');
  assert.equal(next.pending.checkpoint, undefined);
  assert.equal(next.pending.prompt, undefined);
  const wire = toPublicRpcResult({ session: h.session, recovered: false });
  assert.equal(wire.session.pending.checkpoint, undefined);
  assert.equal(wire.session.pending.turnId, h.session.pending.turnId);
  const old = AdapterError.fromSerialized({ kind: 'turn_failed', message: 'Failure', pending: h.session.pending });
  assert.equal(old.pending.checkpoint, undefined);
  assert.equal(old.pending.prompt, undefined);
  assert.doesNotMatch(JSON.stringify([err.toJSON(), next.toJSON(), old.toJSON(), wire, h.saved.logs]), /Mock prompt|Saturn|mock-token|mock.invalid/);
  assert.ok(h.session.pending.checkpoint, 'wire projection must not mutate SQLite journal data');
});

test('reconnect aborts and clears both timers even on HTTP failure before a reader exists', async () => {
  let signal;
  const h = reconnectVm(() => assert.fail('no reader'), { fetch: async (_url, init) => { signal = init.signal; return { ok: false, status: 404 }; } });
  assert.equal((await h.run()).status, 404);
  assert.equal(signal.aborted, true);
  assert.equal(h.saved.timers.size, 0);
});

for (const finish of ['final', 'idle timeout']) {
  test(`real patched bridge composes with reconnect (${finish}) without teeing or emitting orphan events`, async () => {
    const emitted = []; let nativeCalls = 0, cancelled = false, signal;
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(block(finish === 'final' ? finalFrame : { answer: MARKDOWN }))); if (finish === 'final') controller.close(); },
      cancel() { cancelled = true; },
    });
    body.tee = () => assert.fail('reconnect must never be teed by the bridge');
    const timers = new Map(); let timerId = 0;
    const window = { location: { origin: 'https://www.perplexity.ai' },
      fetch: async (_url, init) => { nativeCalls++; signal = init.signal; return new Response(body); },
      __pplxAcpEvent: (event) => emitted.push(JSON.parse(event)),
    };
    const context = vm.createContext({ window, URL, Request, Response, TextDecoder, TextEncoder, AbortController, DOMException,
      setTimeout: (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId; }, clearTimeout: (id) => timers.delete(id),
    });
    vm.runInContext(buildFetchBridgeScript(), context);
    context.fetch = window.fetch;
    const run = vm.runInContext(`(${buildRecoveryReconnectScript()})`, context);
    const pending = run('/rest/sse/perplexity_ask/reconnect/mock-uuid', 'r1');
    await tick();
    if (finish === 'idle timeout') [...timers.values()].find(({ ms }) => ms === 5000).fn();
    await pending;
    await tick();
    assert.equal(emitted[0].data.answer, MARKDOWN);
    assert.equal(emitted.at(-1).timedOut, finish === 'idle timeout');
    assert.equal(nativeCalls, 1);
    assert.equal(signal.aborted, true);
    assert.equal(timers.size, 0);
    assert.equal(cancelled, finish !== 'final');
    assert.deepEqual(emitted.map(({ kind }) => kind), ['recover_frame', 'recover_end']);
  });
}

test('legacy v2.0.5 bridge tab is left untouched without replacing fetch/binding or throwing', async () => {
  let legacyCalls = 0;
  const binding = () => {};
  const legacyFetch = async (url) => { legacyCalls++; return new Response(url); };
  const window = { location: { origin: 'https://www.perplexity.ai' }, fetch: legacyFetch, __pplxAcpEvent: binding };
  const document = new Proxy({}, { get() { assert.fail('bridge script must never access an iframe or document'); } });
  const context = vm.createContext({ window, document, URL, Request, Response, TextDecoder });
  vm.runInContext(buildLegacyFetchBridgeScript(), context);
  const releasedFetch = window.fetch;
  assert.notEqual(releasedFetch, legacyFetch);
  for (let i = 0; i < 2; i++) {
    vm.runInContext(buildFetchBridgeScript(), context);
    assert.equal(window.fetch, releasedFetch);
    assert.equal(window.__pplxAcpEvent, binding);
    assert.equal(window.__pplxAcpOrigFetch, undefined);
    assert.equal(window.__pplxAcpFetchBridgeVersion, undefined);
  }
  assert.equal(await (await window.fetch('/api/auth/session')).text(), '/api/auth/session');
  assert.equal(legacyCalls, 1);
});

test('setupTab and ensureTabForSession on a legacy-bridge tab never issue Page.reload', async () => {
  const h = harness();
  const calls = [];
  const legacyFetch = async (url) => new Response(url);
  const binding = () => {};
  const legacyWindow = {
    location: { origin: 'https://www.perplexity.ai' },
    __pplxAcpFetchBridgeInstalled: true,
    fetch: legacyFetch,
    __pplxAcpEvent: binding,
  };
  const legacyContext = vm.createContext({ window: legacyWindow, URL, Request, Response, TextDecoder });
  h.cdp.attachToTarget = async () => 'cdp1';
  h.cdp.send = async (method, params) => {
    calls.push({ method, params });
    if (method === 'Runtime.evaluate') {
      vm.runInContext(params.expression, legacyContext);
      return { result: { type: 'undefined' } };
    }
  };
  const tab = await h.client.setupTab('target1', 's1');
  await PerplexityClient.prototype.ensureTabForSession.call(h.client, 's1', THREAD);
  await PerplexityClient.prototype.ensureTabForSession.call(h.client, 's1', THREAD);
  assert.equal(calls.filter(({ method }) => method === 'Page.reload').length, 0);
  assert.ok(calls.findIndex(({ method }) => method === 'Page.addScriptToEvaluateOnNewDocument') <
    calls.findIndex(({ method }) => method === 'Runtime.evaluate'));
  assert.equal(h.saved.reads, 0);
  assert.equal(tab.cdpSessionId, 'cdp1');
  assert.equal(legacyWindow.fetch, legacyFetch);
  assert.equal(legacyWindow.__pplxAcpOrigFetch, undefined);
});

test('future bridge upgrades rewrap the saved fetch without replacing the Runtime binding', async () => {
  const emitted = []; let nativeCalls = 0;
  const binding = (payload) => emitted.push(JSON.parse(payload));
  const native = async () => { nativeCalls++; return new Response(block(finalFrame)); };
  const window = { location: { origin: 'https://www.perplexity.ai' }, fetch: native, __pplxAcpEvent: binding };
  const context = vm.createContext({ window, URL, Request, Response, TextDecoder });
  vm.runInContext(buildFetchBridgeScript(), context);
  const savedFetch = window.__pplxAcpOrigFetch;
  const script = buildFetchBridgeScript().replace('const version = 20603;', 'const version = 20604;');
  vm.runInContext(script, context);
  const patched = window.fetch;
  vm.runInContext(script, context);
  assert.equal(window.fetch, patched);
  assert.equal(window.__pplxAcpOrigFetch, savedFetch);
  assert.equal(window.__pplxAcpEvent, binding);
  await (await window.fetch('/rest/sse/perplexity_ask')).text(); await tick();
  assert.equal(nativeCalls, 1);
  assert.equal(emitted.filter(({ kind }) => kind === 'sse_frame').length, 1);
  assert.ok(emitted.every(({ bridgeVersion }) => bridgeVersion === 20604));
});

test('a reconnect final takes priority over DOM text', async (t) => {
  const h = harness(); h.pending();
  h.replay({ ok: true, frames: [finalFrame] });
  const full = `${TEXT} Additional final page detail.`;
  h.client.readDomSnapshot = async () => snapshot(full);
  assert.equal((await recover(t, h)).recovered, true);
  assert.equal(h.saved.commits[0].rawAnswer, MARKDOWN);
  assert.deepEqual(h.saved.commits[0].sources, [{ ...SOURCE, snippet: undefined }]);
});

test('oversized SQLite checkpoint removal followed by recovery cannot reuse the stale prefix', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-v206-overflow-recover-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'));
  try {
    const h = harness(); h.pending(); store.saveSession(h.session);
    store.updatePendingCheckpoint('s1', checkpoint(), 't1');
    // A stale stream cannot even delete the current turn's checkpoint on overflow.
    const oversized = checkpoint({ rawMarkdown: `${MARKDOWN} ${'detail '.repeat(180_000)}` });
    store.updatePendingCheckpoint('s1', oversized, 'wrong-turn');
    assert.equal(store.getSession('s1').pending.checkpoint.rawMarkdown, MARKDOWN);
    store.updatePendingCheckpoint('s1', oversized, 't1');
    const persisted = store.getSession('s1');
    assert.equal(persisted.pending.checkpoint, undefined);
    h.store.saveSession(persisted);
    h.client.store = store;
    const full = `${TEXT} Additional complete DOM detail.`;
    h.client.readDomSnapshot = async () => snapshot(full);
    const result = await recover(t, h);
    assert.equal(result.recovered, true);
    assert.equal(store.getSession('s1').history[0].rawAnswer, full);
    assert.equal(store.getSession('s1').pending, null);
    assert.equal(h.saved.submits, 0);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('session_load/status/recover use the public pending projection on the actual RPC write path', async () => {
  const h = harness(); h.pending({ checkpoint: checkpoint() });
  const daemon = Object.create(PerplexityDaemon.prototype);
  daemon.dispatch = async () => ({ session: h.session });
  const frames = [];
  const socket = { writable: true, destroyed: false, write: (line, callback) => { frames.push(JSON.parse(line)); callback?.(); } };
  for (const method of ['session_load', 'session_status', 'session_recover']) {
    await daemon.handleLine(socket, JSON.stringify({ id: method, method, params: { sessionId: 's1' } }));
  }
  assert.equal(frames.length, 3);
  for (const frame of frames) {
    assert.equal(frame.type, 'result');
    assert.equal(frame.result.session.pending.checkpoint, undefined);
    assert.equal(frame.result.session.pending.prompt, undefined);
    assert.equal(frame.result.session.pending.turnId, 't1');
  }
  assert.ok(h.session.pending.checkpoint);
  assert.doesNotMatch(JSON.stringify(frames), /Mock prompt|Saturn/);
});

test('unknown upstream codes cannot smuggle answer or credential text into an ACP error', async (t) => {
  const h = harness();
  h.events = [frame({ answer: MARKDOWN, error_code: 'Mock prompt secret-code https://mock.invalid/?token=secret', error_message: MARKDOWN })];
  await assert.rejects(drive(t, () => h.submit()), (err) => {
    assert.equal(err.kind, 'turn_failed');
    assert.equal(err.details.upstreamCode, 'upstream_error');
    assert.doesNotMatch(JSON.stringify(err.toJSON()), /Mock prompt|Saturn|secret|https:/);
    return true;
  });
});

test('N3-5: non-final checkpoint cannot bypass history exclusion at the DOM window cap', async (t) => {
  const h = harness();
  const old = 'Saturn has rings made of rock and ice.';
  const latest = 'Saturn has rings made of ice and rock.';
  h.store.saveSession({ ...h.session, history: [{ rawAnswer: old, answer: old }] });
  h.pending({ beforeCount: 1, beforeLastAnswerHash: hash(old), checkpoint: checkpoint({ rawMarkdown: latest }) });
  h.client.readDomSnapshot = async () => snapshot(latest);
  assert.equal((await recover(t, h)).recovered, false);
  assert.equal(h.saved.commits.length, 0);
  assert.ok(h.session.pending);
});

test('same-count DOM conflicting with partial replay cannot release pending on a changed hash alone', async (t) => {
  const h = harness(); h.pending({ beforeCount: 1, beforeLastAnswerHash: hash('Previous answer') });
  h.replay({ ok: false, timedOut: true, frames: [{ answer: MARKDOWN }] });
  h.client.readDomSnapshot = async () => snapshot('Unrelated stale document');
  assert.equal((await recover(t, h)).recovered, false);
  assert.ok(h.session.pending);
  assert.equal(h.saved.commits.length, 0);
});

for (const [name, markdown, text] of renderingFixtures) {
  for (const kind of ['checkpoint', 'partial reconnect', 'final reconnect']) {
    test(`rendered recovery ladder: ${kind}, ${name}`, async (t) => {
      const h = harness();
      h.pending(kind === 'checkpoint' ? { checkpoint: checkpoint({ rawMarkdown: markdown, finalMessage: true }) } : {});
      if (kind !== 'checkpoint') h.replay({ ok: false, timedOut: true,
        frames: [{ answer: markdown, citations: [SOURCE], display_model: 'replay-model', final_sse_message: kind === 'final reconnect' }] });
      h.client.readDomSnapshot = async () => snapshot(text);
      assert.equal((await recover(t, h)).recovered, true);
      assert.equal(h.saved.commits[0].rawAnswer, kind === 'partial reconnect' ? text : markdown);
      assert.equal(h.saved.commits[0].displayModel, kind === 'partial reconnect' ? null : kind === 'checkpoint' ? 'checkpoint-model' : 'replay-model');
      assert.deepEqual(h.saved.commits[0].sources, kind === 'partial reconnect' ? [] : [{ ...SOURCE, ...(kind === 'final reconnect' ? { snippet: undefined } : {}) }]);
      assert.equal(h.saved.submits, 0);
    });
  }
}

for (const kind of ['checkpoint', 'partial reconnect']) {
  test(`idle new DOM strict prefix of held ${kind} is never committed`, async (t) => {
    const h = harness();
    h.pending(kind === 'checkpoint' ? { beforeCount: 0,
      checkpoint: checkpoint({ finalMessage: false }) } : { beforeCount: 0 });
    if (kind === 'partial reconnect') h.replay({ ok: false, timedOut: true, frames: [{ answer: MARKDOWN }] });
    h.client.readDomSnapshot = async () => snapshot('Completed answer Saturn', false, 1);
    assert.equal((await recover(t, h)).recovered, false);
    assert.equal(h.saved.commits.length, 0);
    assert.ok(h.session.pending);
  });
}

for (const answer of ['OK', 'Yes.']) {
  for (const kind of ['DOM only', 'checkpoint']) {
    test(`new answer count permits legitimate repeated short answer ${answer}, ${kind}`, async (t) => {
      const h = harness();
      h.store.saveSession({ ...h.session, history: [{ rawAnswer: answer, answer }] });
      h.pending({ beforeCount: 1, beforeLastAnswerHash: hash(answer),
        ...(kind === 'checkpoint' ? { checkpoint: checkpoint({ rawMarkdown: answer }) } : {}) });
      h.client.readDomSnapshot = async () => snapshot(answer, false, 2);
      assert.equal((await recover(t, h)).recovered, true);
      assert.equal(h.saved.commits[0].rawAnswer, answer);
    });
  }
}

for (const [old, answer] of [
  ['Yes.', 'Yes. Saturn has rings.'],
  ['Paris.', 'The Eiffel Tower is in Paris and overlooks the river.'],
  ['SQLite is a lightweight embedded database. It stores the whole database in a single file and is used in many applications.',
    'To migrate SQLite to PostgreSQL, first export the lightweight embedded database. SQLite stores the whole database in a single file. Check schemas, convert types, import the data into PostgreSQL, validate row counts, and update application connection settings before deploying the migrated application.'],
]) {
  test(`virtualized follow-up sharing old wording is new content: ${old}`, async (t) => {
    const h = harness(); h.store.saveSession({ ...h.session, history: [{ rawAnswer: old, answer: old }] });
    h.pending({ beforeCount: 3, beforeLastAnswerHash: hash(old) });
    let reads = 0;
    h.client.readDomSnapshot = async () => { reads++; return snapshot(answer, false, 3); };
    assert.equal((await recover(t, h)).recovered, true);
    assert.equal(h.saved.commits[0].rawAnswer, answer);
    assert.equal(reads, 2, 'settle loop should stop on the first stable new answer');
  });
}

test('N3-5: checkpoint candidate cannot disable fuzzy history exclusion', async (t) => {
  const h = harness();
  const old = 'Saturn has icy rings. This is a clear summary.';
  const answer = 'Saturn has icy rings. This is a new summary.';
  h.store.saveSession({ ...h.session, history: [{ rawAnswer: old, answer: old }] });
  h.pending({ beforeCount: 3, beforeLastAnswerHash: hash(old), checkpoint: checkpoint({ rawMarkdown: answer }) });
  let reads = 0; h.client.readDomSnapshot = async () => { reads++; return snapshot(answer, false, 3); };
  assert.equal((await recover(t, h)).recovered, false);
  assert.ok(reads > 2);
  assert.equal(h.saved.commits.length, 0);
});

const workflowAnswer = { intended_usage: 'workflow_root', workflow_block: {
  status: 'WORKFLOW_COMPLETED', steps: [{ items: [{ type: 'WORKFLOW_ITEM_TEXT', variant: 'answer',
    payload: { text_payload: { variant: 'answer', text: MARKDOWN } } }] }] } };
const answerPatch = { op: 'replace', path: '/steps/0/items/0/payload/text_payload/text', value: MARKDOWN };
const statusPatch = { op: 'replace', path: '/status', value: 'WORKFLOW_COMPLETED' };
const diffFrame = (patches, extra = {}) => ({ ...extra, blocks: [{ intended_usage: 'workflow_root', diff_block: { patches } }] });
const completionShapes = [
  ...['', 'SYNTHESIS', 'FINAL_RESPONSE', 'INITIAL_QUERY', 'SEARCH'].map((step_type) => ({ ...finalFrame, step_type })),
  { blocks: [workflowAnswer] },
  diffFrame([answerPatch], { status: 'COMPLETED' }),
  diffFrame([answerPatch], { status: 'WORKFLOW_COMPLETED' }),
  diffFrame([answerPatch, statusPatch]),
  diffFrame([statusPatch]),
];
for (const [index, final] of completionShapes.entries()) {
  test(`genuine final shape ${index} followed by page abort completes normally`, async (t) => {
    const h = harness();
    h.events = [frame({ answer: MARKDOWN }), frame(final), readError];
    const result = await drive(t, () => h.submit());
    assert.equal(result.done.completion, 'sse_complete');
    assert.equal(result.done.rawAnswer, MARKDOWN);
    assert.equal(h.session.pending, null);
  });
  test(`explicit false rejects completion shape ${index}`, () => {
    const { acc, emit } = accumulator();
    emit(frame({ answer: MARKDOWN }));
    emit(frame({ ...final, final_sse_message: false })); emit(readError);
    assert.equal(acc.state.finalMessage, false);
    assert.equal(acc.state.errorCode, 'sse_read_error');
  });
}

test('a root completion patch without accumulated answer stays incomplete', () => {
  const { acc, emit } = accumulator(); emit(frame(diffFrame([statusPatch]))); emit(readError);
  assert.equal(acc.state.finalMessage, false);
  assert.equal(acc.state.errorCode, 'sse_read_error');
});

test('thinking-only diff completion cannot finish an accumulated answer', () => {
  const { acc, emit } = accumulator();
  emit(frame({ answer: MARKDOWN }));
  emit(frame({ blocks: [{ intended_usage: 'workflow_root', workflow_block: { steps: [{ items: [{
    type: 'WORKFLOW_ITEM_TEXT', variant: 'thinking', payload: { text_payload: { variant: 'thinking', text: 'Thinking' } },
  }] }] } }] }));
  emit(frame(diffFrame([{ ...answerPatch, value: 'Still thinking' }], { status: 'COMPLETED' })));
  emit(readError);
  assert.equal(acc.state.finalMessage, false);
  assert.equal(acc.state.errorCode, 'sse_read_error');
});

test('pending metadata store failure cannot swallow final events/checkpoint/completion', async (t) => {
  const h = harness(); const update = h.store.updatePendingMeta;
  h.store.updatePendingMeta = (id, patch) => {
    if ('backendUuid' in patch) throw new Error('SQLITE_BUSY mock private payload');
    return update(id, patch);
  };
  h.events = [frame({ ...finalFrame, backend_uuid: 'mock-backend' }), readError];
  const result = await drive(t, () => h.submit());
  assert.equal(result.done.rawAnswer, MARKDOWN);
  assert.equal(h.saved.commits.length, 1);
  assert.ok(h.saved.checkpoints.some(({ finalMessage }) => finalMessage));
  assert.ok(h.saved.logs.some(({ event }) => event === 'pending_meta_update_failed'));
  assert.doesNotMatch(JSON.stringify(h.saved.logs), /SQLITE_BUSY|private payload/);
});

for (const [index, final] of completionShapes.entries()) {
  test(`reconnect recovery recognizes genuine completion shape ${index}`, async (t) => {
    const h = harness(); h.pending();
    h.replay({ ok: false, timedOut: true, frames: [{ answer: MARKDOWN }, final] });
    h.client.readDomSnapshot = async () => snapshot(TEXT);
    assert.equal((await recover(t, h)).recovered, true);
    assert.equal(h.saved.commits[0].rawAnswer, MARKDOWN);
    assert.ok(h.saved.logs.some(({ event, data }) => event === 'recover_reconnect' && data.finalMessage === true));
  });
}

// Round 4: one accumulator, final-only Markdown, independent recovery routing.
for (const kind of ['checkpoint', 'partial reconnect', 'final checkpoint', 'final reconnect']) {
  for (const [label, markdown, cut] of [
    ['short mid-word', MARKDOWN, 'Completed answer Saturn has icy ring'],
    ['short token', MARKDOWN, 'Completed answer Saturn has ic'],
    ['long mid-word', `${'Saturn has icy rings. '.repeat(40)}Final conclusion.`, `${'Saturn has icy rings. '.repeat(25)}Saturn has ic`],
  ]) {
    test(`recovery ladder ${kind} with ${label} DOM cutoff`, async (t) => {
      const h = harness();
      const final = kind.startsWith('final');
      h.pending(kind.includes('checkpoint') ? { checkpoint: checkpoint({ rawMarkdown: markdown, finalMessage: final }) } : {});
      if (kind.includes('reconnect')) h.replay({ timedOut: true, frames: [{ ...finalFrame, answer: markdown, final_sse_message: final }] });
      h.client.readDomSnapshot = async () => snapshot(cut);
      assert.equal((await recover(t, h)).recovered, final);
      if (final) assert.equal(h.saved.commits[0].rawAnswer, markdown);
      else { assert.ok(h.session.pending); assert.equal(h.saved.commits.length, 0); }
      assert.equal(h.saved.submits, 0);
    });
  }
}

for (const held of ['checkpoint', 'replay', 'both']) {
  test(`DOM must have at least as many tokens as every held non-final candidate: ${held}`, async (t) => {
    const h = harness();
    h.pending(held !== 'replay' ? { checkpoint: checkpoint({ rawMarkdown: 'one two three four five six seven eight' }) } : {});
    if (held !== 'checkpoint') h.replay({ frames: [{ answer: 'one two three four five six seven eight nine' }] });
    h.client.readDomSnapshot = async () => snapshot('Entirely unrelated short text');
    assert.equal((await recover(t, h)).recovered, false);
    assert.ok(h.session.pending);
  });
}

for (const mode of ['overflow', 'missing end after CDP returns', 'missing end with stalled CDP', 'CDP rejection', 'disconnect']) {
  test(`invalid replay refuses recovery even after a final: ${mode}`, async (t) => {
    const h = harness(); h.pending();
    h.client.readDomSnapshot = async () => snapshot(TEXT);
    let id;
    h.cdp.callFunction = async (_sid, _fn, [_url, recoverId]) => {
      id = recoverId;
      h.binding({ kind: 'recover_frame', recoverId, data: finalFrame });
      if (mode === 'overflow') h.binding({ kind: 'recover_end', recoverId, overflow: true });
      if (mode === 'CDP rejection') throw new Error('Mock CDP lost');
      if (mode === 'disconnect') h.cdp.disconnect();
      if (mode === 'missing end with stalled CDP') return new Promise(() => {});
    };
    const result = await recover(t, h);
    assert.equal(result.recovered, false);
    assert.ok(h.session.pending);
    assert.equal(h.saved.commits.length, 0);
    assert.equal(h.client.recoverStreams.size, 0);
    h.binding({ kind: 'recover_end', recoverId: id });
    h.binding({ kind: 'recover_frame', recoverId: id, data: finalFrame });
    assert.equal(h.saved.commits.length, 0, 'late recovery events are discarded');
    assert.equal(h.saved.reads, 0, 'invalid replay cannot be downgraded to page text');
  });
}

test('final checkpoint remains independent when reconnect overflows', async (t) => {
  const h = harness(); h.pending({ checkpoint: checkpoint({ finalMessage: true }) });
  h.replay({ overflow: true, frames: [{ answer: 'Partial' }] });
  h.client.readDomSnapshot = async () => assert.fail('final checkpoint needs no DOM comparison');
  assert.equal((await recover(t, h)).recovered, true);
  assert.equal(h.saved.commits[0].rawAnswer, MARKDOWN);
});

test('recover_end must arrive before deciding even when CDP evaluation already returned', async (t) => {
  const h = harness(); h.pending();
  h.cdp.callFunction = async (_sid, _fn, [_url, recoverId]) => {
    h.binding({ kind: 'recover_frame', recoverId, data: finalFrame });
    setTimeout(() => h.binding({ kind: 'recover_end', recoverId, ok: true }), 600);
  };
  assert.equal((await recover(t, h)).recovered, true);
  assert.equal(h.saved.commits[0].rawAnswer, MARKDOWN);
  assert.equal(h.client.recoverStreams.size, 0);
});

test('recovery rejects live/orphan frames, wrong recovery IDs, and events from another CDP session', async (t) => {
  const h = harness(); h.pending();
  const live = [];
  h.client.activeStreams.set('cdp1', (event) => live.push(event));
  h.cdp.callFunction = async (_sid, _fn, [_url, recoverId]) => {
    const pathname = '/rest/sse/perplexity_ask';
    h.binding({ kind: 'sse_open', streamId: 'live', pathname });
    h.binding({ kind: 'sse_frame', streamId: 'live', pathname, data: { answer: 'Wrong live answer', final_sse_message: true } });
    h.binding({ kind: 'sse_frame', streamId: 'orphan', pathname: pathname + '/reconnect/old', data: finalFrame });
    h.binding({ kind: 'recover_frame', recoverId: 'another-recovery', data: { answer: 'Wrong recovery answer' } });
    h.binding({ kind: 'recover_end', recoverId: 'another-recovery' });
    h.binding({ kind: 'recover_frame', recoverId, data: finalFrame }, 'other-cdp');
    h.binding({ kind: 'recover_end', recoverId }, 'other-cdp');
    h.binding({ kind: 'recover_frame', recoverId, data: { ...finalFrame, final_sse_message: false } });
    h.binding({ kind: 'recover_end', recoverId, ok: true });
  };
  assert.equal((await recover(t, h)).recovered, false, 'foreign finals must not finish partial replay');
  assert.deepEqual(live.map(({ kind }) => kind), ['sse_open', 'sse_frame']);
  assert.ok(h.session.pending);
});

test('live turn ignores recovery bindings and legacy reconnect opens before its own open', async (t) => {
  const h = harness();
  h.client.typeAndSubmit = async (_sid, _prompt, _signal, beforeSubmit) => {
    h.saved.submits++; beforeSubmit();
    h.binding({ kind: 'recover_frame', recoverId: 'orphan-recovery', data: { answer: 'Wrong recovery', final_sse_message: true } });
    h.binding({ kind: 'recover_end', recoverId: 'orphan-recovery' });
    const pathname = '/rest/sse/perplexity_ask/reconnect/old';
    h.binding({ kind: 'sse_open', streamId: 'old-bridge-reconnect', pathname });
    h.binding({ kind: 'sse_frame', streamId: 'old-bridge-reconnect', pathname, data: { answer: 'Wrong orphan', final_sse_message: true } });
    h.emit(frame(finalFrame));
    return true;
  };
  const result = await drive(t, () => h.submit());
  assert.equal(result.done.rawAnswer, MARKDOWN);
  assert.equal(h.saved.commits.length, 1);
});

test('old bridge tee coexists with recovery forwarder without feeding live or replay twice', async (t) => {
  const h = harness(); h.pending();
  let nativeCalls = 0, teeCalls = 0;
  const live = [];
  h.client.activeStreams.set('cdp1', (event) => live.push(event));
  h.cdp.callFunction = async (_sid, expression, args) => {
    const window = {
      location: { origin: 'https://www.perplexity.ai' },
      __pplxAcpEvent: (payload) => h.binding(JSON.parse(payload)),
      fetch: async (_url, init) => {
        nativeCalls++;
        assert.equal(init.credentials, 'include');
        const response = new Response(block(finalFrame));
        const tee = response.body.tee.bind(response.body);
        response.body.tee = () => { teeCalls++; return tee(); };
        return response;
      },
    };
    const context = vm.createContext({ window, URL, Request, Response, TextDecoder, AbortController,
      DOMException, setTimeout, clearTimeout });
    vm.runInContext(buildLegacyFetchBridgeScript(), context);
    vm.runInContext(buildFetchBridgeScript(), context);
    context.fetch = window.fetch;
    const fn = vm.runInContext(`(${expression})`, context);
    return fn(...args);
  };
  assert.equal((await recover(t, h)).recovered, true);
  assert.equal(h.saved.commits[0].rawAnswer, MARKDOWN);
  assert.equal(h.saved.logs.find(({ event }) => event === 'recover_reconnect').data.frameCount, 1);
  assert.equal(nativeCalls, 1);
  assert.equal(teeCalls, 1);
  assert.deepEqual(live, []);
});

for (const variant of ['plan', 'search', 'tool', 'status', 'thinking', 'reasoning', 'thought']) {
  test(`N3-6: known ${variant} item text cannot mark a partial answer final`, () => {
    const { acc, emit } = accumulator();
    emit(frame({ answer: 'Partial answer', blocks: [{ intended_usage: 'workflow_root', workflow_block: {
      steps: [{ items: [{ payload: { text_payload: { variant, text: 'Not answer text' } } }] }],
    } }] }));
    emit(frame({ status: 'COMPLETED', blocks: [{ intended_usage: 'workflow_root', diff_block: { patches: [
      { op: 'replace', path: '/steps/0/items/0/payload/text_payload/text', value: 'Step complete' },
    ] } }] }));
    assert.equal(acc.state.finalMessage, false);
    emit(readError);
    assert.equal(acc.state.errorCode, 'sse_read_error');
  });
}

for (const variant of ['thinking', 'reasoning', 'thought']) {
  test(`N3-6: nested ${variant} declaration excludes same-frame text patches`, () => {
    const { acc, emit } = accumulator();
    emit(frame({ status: 'COMPLETED', blocks: [{ intended_usage: 'workflow_root', diff_block: { patches: [
      { op: 'add', path: '/steps/0/items/0', value: { payload: { text_payload: { variant, text: '' } } } },
      { op: 'replace', path: '/steps/0/items/0/payload/text_payload/text', value: 'Internal thought' },
    ] } }] }));
    assert.equal(acc.state.finalMessage, false);
    assert.equal(acc.state.answerText, '');
  });
}

test('N3-7: frameNavigated store failure is contained and logs no URL or private text', () => {
  const h = harness(); h.pending();
  h.client.tabs.set('s1', { acpSessionId: 's1', cdpSessionId: 'cdp1', targetId: 'target1' });
  h.store.updatePendingMeta = () => { throw new Error('Mock prompt secret'); };
  assert.doesNotThrow(() => h.listeners.get('Page.frameNavigated')({ frame: { url: THREAD + '?token=secret' } }, 'cdp1'));
  assert.deepEqual(h.saved.logs.at(-1), { event: 'pending_meta_update_failed', data: { navigation: true } });
  assert.ok(h.session.pending);
});

for (const shape of ['incremental patches', 'cumulative snapshots', 'thinking patch then real final', 'explicit false completion', 'workflow status snapshot']) {
  test(`forwarder preserves exact accumulator parity: ${shape}`, async () => {
    const diff = (patches, extra = {}) => ({ ...extra, blocks: [{ intended_usage: 'workflow_root', diff_block: { patches } }] });
    const workflow = (variant, text) => ({ intended_usage: 'workflow_root', workflow_block: {
      steps: [{ items: [{ payload: { text_payload: { variant, text } } }] }],
    } });
    const initial = { backend_uuid: 'mock-backend', context_uuid: 'mock-context', display_model: 'mock-model', citations: [SOURCE] };
    let frames;
    if (shape === 'incremental patches') {
      frames = [initial, { blocks: [workflow('answer', '')] },
        ...Array.from({ length: 3000 }, (_, i) => diff([{ op: 'append', path: '/steps/0/items/0/payload/text_payload/chunks/-', value: `word${i} ` }])),
        { final_sse_message: true }];
    } else if (shape === 'cumulative snapshots') {
      frames = [initial, ...Array.from({ length: 400 }, (_, i) => ({ answer: 'word '.repeat(i * 20), final_sse_message: false })),
        { answer: 'A shorter revised final.', final_sse_message: true }];
    } else if (shape === 'thinking patch then real final') {
      frames = [initial, { answer: 'Partial answer', blocks: [workflow('thinking', 'Thought')] },
        diff([{ op: 'replace', path: '/steps/0/items/0/payload/text_payload/text', value: 'Step done' }], { status: 'COMPLETED' }), finalFrame];
    } else if (shape === 'explicit false completion') {
      frames = [initial, { answer: 'Partial answer', final_sse_message: false },
        diff([{ op: 'replace', path: '/status', value: 'WORKFLOW_COMPLETED' }], { final_sse_message: false })];
    } else {
      frames = [initial, { answer: MARKDOWN }, { blocks: [{ intended_usage: 'workflow_root', workflow_block: { status: 'WORKFLOW_COMPLETED' } }] }];
    }
    const h = reconnectVm((n) => n <= frames.length ? bytes(block(frames[n - 1])) : { done: true });
    assert.equal((await h.run()).overflow, false);
    assert.deepEqual(h.frames(), frames, 'no rewriting, compaction, or early final guess in the page');
    const raw = replayState(frames), forwarded = replayState(h.frames());
    if (shape === 'incremental patches') {
      assert.equal(raw.answerText, Array.from({ length: 3000 }, (_, i) => `word${i} `).join(''));
      assert.match(forwarded.answerText, /word2999 /);
    }
    for (const key of ['answerText', 'sources', 'displayModel', 'backendUuid', 'contextUuid', 'finalMessage', 'errorCode', 'generatedFiles']) {
      assert.deepEqual(forwarded[key], raw[key], `${key} parity`);
    }
    assert.equal(forwarded.finalMessage, shape !== 'explicit false completion');
  });
}

test('recoverPending ingests a 1200-frame page replay with citations and model through the binding', async (t) => {
  const h = harness(); h.pending();
  const markdown = '## Long replay\n\n' + Array.from({ length: 1200 }, (_, i) => `word${i} `).join('');
  const frames = [{ answer: '## Long replay\n\n', display_model: 'long-model', citations: [SOURCE] },
    ...Array.from({ length: 1200 }, (_, i) => ({ answer: `## Long replay\n\n${Array.from({ length: i + 1 }, (_, j) => `word${j} `).join('')}` })),
    { final_sse_message: true }];
  h.cdp.callFunction = async (_sid, expression, args) => {
    let index = 0;
    const fn = vm.runInNewContext(`(${expression})`, {
      window: { __pplxAcpEvent: (payload) => h.binding(JSON.parse(payload)) },
      fetch: async () => ({ ok: true, status: 200, body: { getReader: () => ({
        read: async () => index < frames.length ? bytes(block(frames[index++])) : { done: true },
        cancel: async () => {}, releaseLock: () => {},
      }) } }),
      TextDecoder, AbortController, DOMException, setTimeout, clearTimeout,
    });
    return fn(...args);
  };
  h.client.readDomSnapshot = async () => assert.fail('final replay is independent of DOM');
  assert.equal((await recover(t, h)).recovered, true);
  assert.equal(h.saved.commits[0].rawAnswer, markdown.trim());
  assert.equal(h.saved.commits[0].displayModel, 'long-model');
  assert.equal(h.saved.commits[0].sources[0].url, SOURCE.url);
  assert.equal(h.saved.logs.find(({ event }) => event === 'recover_reconnect').data.frameCount, frames.length);
});

for (const held of ['none', 'non-final checkpoint', 'non-final replay']) {
  test(`busy DOM cannot release pending with ${held}`, async (t) => {
    const h = harness();
    h.pending(held === 'non-final checkpoint' ? { checkpoint: checkpoint() } : {});
    if (held === 'non-final replay') h.replay({ frames: [{ ...finalFrame, final_sse_message: false }] });
    h.client.readDomSnapshot = async () => snapshot(TEXT, true);
    const result = await recover(t, h);
    assert.equal(result.recovered, false);
    assert.match(result.message, /still generating/);
    assert.ok(h.session.pending);
    assert.equal(h.saved.commits.length, 0);
  });
}

// Round 5: error finality, one recovery ladder, and rendering-safe containment.
for (const order of ['same frame', 'final then error', 'error then final']) {
  test(`F1: error_code prevents genuine finality (${order})`, () => {
    const { acc, emit } = accumulator();
    const error = { error_code: 'upstream_quota' };
    const frames = order === 'same frame' ? [{ ...finalFrame, ...error }] :
      order === 'final then error' ? [finalFrame, error] : [error, finalFrame];
    for (const data of frames) emit(frame(data));
    assert.equal(acc.state.finalMessage, false);
    assert.equal(acc.state.errorCode, 'upstream_quota');
    emit(frame(finalFrame));
    assert.equal(acc.state.finalMessage, false);
  });
}

for (const order of ['same frame', 'final then error', 'error then final']) {
  for (const replay of ['404', 'upstream error']) {
    test(`F1: live upstream error (${order}) stays pending after /recover with ${replay}`, async (t) => {
      const h = harness();
      const final = { ...finalFrame, backend_uuid: 'backend1' };
      const error = { error_code: 'upstream_quota' };
      h.events = (order === 'same frame' ? [{ ...final, ...error }] :
        order === 'final then error' ? [final, error] : [error, final]).map(frame).concat(readError);
      await drive(t, async () => {
        await assert.rejects(h.submit(), (err) => err.kind === 'turn_failed');
        assert.equal(h.session.pending.checkpoint.finalMessage, false);
        assert.equal(h.session.pending.checkpoint.rawMarkdown, MARKDOWN);
        h.replay(replay === '404' ? { status: 404 } : { frames: [{ ...finalFrame, error_code: 'upstream_quota' }] });
        assert.equal((await h.client.recoverPending(h.session)).recovered, false);
      });
      assert.ok(h.session.pending);
      assert.equal(h.saved.commits.length, 0);
      assert.equal(h.saved.submits, 1, 'recovery never resubmits');
    });
  }
}

test('F1: explicit replay error vetoes even a stale final checkpoint', async (t) => {
  const h = harness(); h.pending({ checkpoint: checkpoint({ finalMessage: true }) });
  h.replay({ frames: [{ ...finalFrame, error_code: 'upstream_quota' }] });
  h.client.readDomSnapshot = async () => assert.fail('errored replay must not reach DOM');
  assert.equal((await recover(t, h)).recovered, false);
  assert.ok(h.session.pending);
  assert.equal(h.saved.commits.length, 0);
  assert.equal(h.saved.submits, 0);
});

for (const done of [false, true]) {
  for (const [stream, dom] of [
    ['The quick brown fox jumps over the la', 'The quick brown fox jumps'],
    ['The quick brown fox jumps over the last word', 'The quick brown fox jumps over the la'],
  ]) {
    test(`R4-1: ${done ? 'DONE + close' : 'close'} with lagging/cut DOM keeps pending`, async (t) => {
      const h = harness(); let reads = 0;
      h.client.readDomSnapshot = async () => reads++ ? snapshot(dom) : snapshot();
      h.events = [frame({ answer: stream }), ...(done ? [{ kind: 'sse_done_marker' }] : []), { kind: 'sse_close' }];
      await drive(t, async () => {
        await assert.rejects(h.submit(), (err) => err.kind === 'turn_failed');
        assert.equal(h.session.pending.checkpoint.finalMessage, false);
        assert.equal((await h.client.recoverPending(h.session)).recovered, false);
      });
      assert.ok(h.session.pending);
      assert.equal(h.saved.commits.length, 0);
      assert.equal(h.saved.submits, 1);
    });
  }
}

for (const final of [false, true]) {
  test(`R4-1/R4-2: ${final ? 'genuine final' : 'clean close'} without parsed text cannot commit live DOM`, async (t) => {
    const h = harness(); let reads = 0;
    h.client.readDomSnapshot = async () => reads++ ? snapshot('Plain DOM text still rend') : snapshot();
    h.events = [frame({ final_sse_message: final, status: 'COMPLETED' }), { kind: 'sse_close' }];
    await drive(t, () => assert.rejects(h.submit(), (err) => err.kind === 'turn_failed'));
    assert.ok(h.session.pending);
    assert.equal(h.saved.commits.length, 0);
    assert.equal(reads, 1);
  });
}

test('F2: same-count fallback checks checkpoint similarity after reconnect 404', async (t) => {
  const h = harness();
  const held = 'Saturn rings icy';
  h.pending({ beforeCount: 10, beforeLastAnswerHash: hash('Previously visible answer'), checkpoint: checkpoint({ rawMarkdown: held }) });
  h.client.readDomSnapshot = async () => snapshot('An unrelated stale answer with enough words to pass the former length guard', false, 10);
  assert.equal((await recover(t, h)).recovered, false);
  assert.ok(h.session.pending);
  assert.equal(h.saved.commits.length, 0);
  assert.equal(h.saved.submits, 0);
});

for (const [label, held, cut, full] of [
  ['code label', 'Run this:\n\n```python\nprint(1)\nprint(2)\n```\n\nThat prints two lines.',
    'Run this:\npython\nprint(1)\nprint(2)\nThat prints two', 'Run this:\npython\nprint(1)\nprint(2)\nThat prints two lines.'],
  ['citation chip', 'Saturn has rings. Mars is red and dusty.',
    'Saturn has rings nasa. Mars is red and', 'Saturn has rings nasa. Mars is red and dusty.'],
  ['mid-word after chip', 'Saturn has rings. Mars is red and dusty.',
    'Saturn has rings nasa. Mars is red and dust', 'Saturn has rings nasa. Mars is red and dusty.'],
]) {
  for (const complete of [false, true]) {
    test(`F4: DOM ${label} cannot hide a missing tail; complete=${complete}`, async (t) => {
      const h = harness(); h.pending({ checkpoint: checkpoint({ rawMarkdown: held }) });
      h.client.readDomSnapshot = async () => snapshot(complete ? full : cut);
      assert.equal((await recover(t, h)).recovered, complete);
      assert.equal(h.saved.commits.length, complete ? 1 : 0);
      assert.equal(Boolean(h.session.pending), !complete);
      assert.equal(h.saved.submits, 0);
    });
  }
  test(`F4: settle loop waits past two stable truncated ${label} reads`, async (t) => {
    const h = harness(); h.pending({ checkpoint: checkpoint({ rawMarkdown: held }) });
    let reads = 0;
    h.client.readDomSnapshot = async () => snapshot(++reads <= 2 ? cut : full);
    assert.equal((await recover(t, h)).recovered, true);
    assert.equal(h.saved.commits[0].rawAnswer, full);
    assert.equal(reads, 4);
  });
}

test('F5: fuzzy history exclusion covers an older virtualized answer', async (t) => {
  const h = harness();
  const old = 'Run this:\n\n```python\nprint(1)\nprint(2)\n```\n\nThat prints two lines.';
  const rendered = 'Run this:\npython\nprint(1)\nprint(2)\nThat prints two lines.';
  h.store.saveSession({ ...h.session, history: [{ rawAnswer: old }, { rawAnswer: 'Most recent different answer' }] });
  h.pending({ beforeCount: 10, beforeLastAnswerHash: hash('Most recent different answer') });
  h.client.readDomSnapshot = async () => snapshot(rendered, false, 10);
  assert.equal((await recover(t, h)).recovered, false);
  assert.ok(h.session.pending);
  assert.equal(h.saved.commits.length, 0);
  assert.equal(h.saved.submits, 0);
});

for (const variant of ['plan', 'search', 'tool', 'status', 'thinking', 'reasoning', 'thought']) {
  for (const variantPath of ['/variant', '/payload/text_payload/variant']) {
    test(`F3: scalar ${variantPath}=${variant} excludes text and workflow finality`, () => {
      const { acc, emit } = accumulator();
      const diff = (patches) => frame({ blocks: [{ intended_usage: 'workflow_root', diff_block: { patches } }] });
      const item = '/steps/0/items/0';
      emit(diff([{ op: 'add', path: item + variantPath, value: variant }]));
      const events = emit(diff([{ op: 'append', path: item + '/payload/text_payload/chunks/-', value: 'Not answer text' }]));
      emit(diff([{ op: 'replace', path: '/status', value: 'WORKFLOW_COMPLETED' }]));
      assert.equal(acc.state.answerText, '');
      assert.equal(acc.state.finalMessage, false);
      assert.equal(events.some(({ type }) => type === 'answer_delta'), false);
      emit(diff([{ op: 'add', path: '/steps/0/items/1', value: { payload: { text_payload: { variant: 'answer' } } } },
        { op: 'add', path: '/steps/0/items/1/payload/text_payload/chunks/-', value: 'Real answer.' }]));
      emit(diff([{ op: 'replace', path: '/status', value: 'WORKFLOW_COMPLETED' }]));
      assert.equal(acc.state.answerText, 'Real answer.');
      assert.equal(acc.state.finalMessage, true);
    });
  }
}

for (const patchPath of ['/steps/0/items/0/payload/text_payload/chunks/-', '/chunks/5', '/text']) {
  test(`R4-4: COMPLETED finality shares extractor semantics for ${patchPath}`, () => {
    const data = { status: 'COMPLETED', blocks: [{ intended_usage: 'ask_text', diff_block: {
      patches: [{ op: 'add', path: patchPath, value: 'Answer text' }],
    } }] };
    assert.equal(isFinalAnswerFrame(data), true);
    const { acc, emit } = accumulator(); emit(frame(data));
    assert.equal(acc.state.answerText, 'Answer text');
    assert.equal(acc.state.finalMessage, true);
    if (patchPath.startsWith('/steps')) {
      for (const variant of ['thinking', 'plan']) {
        assert.equal(isFinalAnswerFrame(data, '', new Map([['/steps/0/items/0', variant]])), false);
      }
    }
  });
}

test('R4-5: oversized checkpoint is dropped once, then retries when answer shrinks', async (t) => {
  const h = harness(); let writtenAfterOverflow;
  h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    h.saved.submits++; beforeSubmit();
    h.emit(frame({ answer: 'Small prefix' }));
    h.emit(frame({ answer: 'x'.repeat(1024 * 1024 + 1) }));
    writtenAfterOverflow = h.saved.checkpoints.length;
    h.emit(frame({ answer: 'x'.repeat(1024 * 1024 + 5000) }));
    h.emit(frame({ answer: 'x'.repeat(1024 * 1024 + 10000) }));
    assert.equal(h.saved.checkpoints.length, writtenAfterOverflow);
    h.emit(frame({ answer: 'Short again', final_sse_message: true }));
    return true;
  };
  await drive(t, () => h.submit());
  assert.equal(writtenAfterOverflow, 2);
  assert.equal(h.saved.checkpoints.at(-1).rawMarkdown, 'Short again');
  assert.equal(h.saved.checkpoints.at(-1).finalMessage, true);
});

test('C-1: final checkpoint retains over 100 sources and resolves high citation indices', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-r5-sources-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), { info() {}, warn() {} });
  try {
    const h = harness(); h.pending(); store.saveSession(h.session);
    const sources = Array.from({ length: 140 }, (_, i) => ({ index: i + 1, title: `Source ${i + 1}`, url: `https://example.org/${i + 1}` }));
    const saved = store.updatePendingCheckpoint('s1', checkpoint({ rawMarkdown: 'High citation [140]', sources, finalMessage: true }), 't1');
    assert.equal(saved.pending.checkpoint.sources.length, 140);
    h.store.saveSession(saved);
    assert.equal((await recover(t, h)).recovered, true);
    assert.equal(h.saved.commits[0].sources.length, 140);
    assert.match(h.saved.commits[0].answer, /https:\/\/example.org\/140/);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const rung of ['replay', 'checkpoint']) {
  test(`C-2: ${rung} recovery shares file discovery, download and credential stripping`, async (t) => {
    const h = harness();
    const signed = 'https://bucket.s3.amazonaws.com/web/direct-files/report.csv?X-Amz-Signature=mock-secret';
    const markdown = `Report complete. [report.csv](${signed})`;
    h.pending(rung === 'checkpoint' ? { checkpoint: checkpoint({ rawMarkdown: markdown.replace('?X-Amz-Signature=mock-secret', ''), finalMessage: true }) } : {});
    if (rung === 'replay') h.replay({ frames: [{ answer: markdown, final_sse_message: true,
      generated_files: [{ filename: 'stream.csv', download_url: signed.replace('report.csv', 'stream.csv') }] }] });
    h.client.readDomSnapshot = async () => snapshot('Report complete. report.csv');
    h.client.detectGeneratedFilesInLatestAnswer = async () => [{ filename: 'page.pdf', url: 'https://example.org/page.pdf' }];
    let calls = 0, downloaded;
    h.client.downloadGeneratedFiles = async (id, files) => {
      calls++; downloaded = { id, files };
      return files.map((file) => ({ ...file, localPath: `/mock/downloads/${file.filename}` }));
    };
    assert.equal((await recover(t, h)).recovered, true);
    assert.equal(calls, 1);
    assert.equal(downloaded.id, 'cdp1');
    assert.ok(downloaded.files.some(({ filename }) => filename === 'report.csv'));
    assert.ok(downloaded.files.some(({ filename }) => filename === 'page.pdf'));
    if (rung === 'replay') assert.ok(downloaded.files.some(({ filename }) => filename === 'stream.csv'));
    assert.equal(h.saved.commits[0].generatedFiles.length, rung === 'replay' ? 3 : 2);
    assert.doesNotMatch(JSON.stringify(h.saved.commits), /mock-secret|X-Amz|"url":"https:\/\/bucket/);
    assert.equal(h.saved.submits, 0);
  });
}

test('F3: plan step-add chunks never become answer deltas or workflow completion evidence', () => {
  const { acc, emit } = accumulator();
  const diff = (patches) => frame({ blocks: [{ intended_usage: 'workflow_root', diff_block: { patches } }] });
  emit(diff([{ op: 'add', path: '/steps/0', value: { items: [{ payload: { text_payload: { variant: 'plan' } } }] } }]));
  const events = emit(diff([{ op: 'append', path: '/steps/0/items/0/payload/text_payload/chunks/-', value: 'Searching for X. ' }]));
  emit(diff([{ op: 'replace', path: '/status', value: 'WORKFLOW_COMPLETED' }]));
  assert.equal(acc.state.answerText, '');
  assert.equal(acc.state.finalMessage, false);
  assert.equal(events.some(({ type }) => type === 'answer_delta'), false);
  emit(diff([{ op: 'add', path: '/steps/0/items/1', value: { payload: { text_payload: { variant: 'answer' } } } },
    { op: 'append', path: '/steps/0/items/1/payload/text_payload/chunks/-', value: 'Real answer.' }]));
  emit(diff([{ op: 'replace', path: '/status', value: 'WORKFLOW_COMPLETED' }]));
  assert.equal(acc.state.answerText, 'Real answer.');
  assert.equal(acc.state.finalMessage, true);
});

test('R4-5: forced failure flush does not repeat an oversized checkpoint write', async (t) => {
  const h = harness();
  h.events = [frame({ answer: 'Small prefix' }), frame({ answer: 'x'.repeat(1024 * 1024 + 1) }),
    frame({ answer: 'x'.repeat(1024 * 1024 + 5000) }), { kind: 'sse_close' }];
  await drive(t, () => assert.rejects(h.submit(), (err) => err.kind === 'turn_failed'));
  assert.equal(h.saved.checkpoints.length, 2);
  assert.ok(h.session.pending);
  assert.equal(h.saved.commits.length, 0);
});

// Round 6: narrow guards for rendering, file ownership, and late upstream errors.
for (const rung of ['checkpoint', 'replay']) {
  for (const [name, held, dom, expected] of [
    ['held partial last word', 'Saturn has rings. Mars is red and dus', 'Saturn has rings. Mars is red and dusty.', true],
    ['DOM partial last word', 'Saturn has rings. Mars is red and dus', 'Saturn has rings. Mars is red and du', false],
    ['missing real interior word', 'Saturn has rings. Mars is red and dus', 'Saturn has rings. Mars is and dusty.', false],
    ['HTML table breaks', '| Planet | Notes |\n|---|---|\n| Mars | red<br>dusty with a real tail |', 'Planet Notes Mars red dusty with a real tail', true],
    ['HTML break truncated tail', 'Mars red&lt;br&gt;dusty with a real tail', 'Mars red dusty with a real', false],
    ['TeX symbols', 'Angle \\(\\alpha\\) approaches \\infty with a real tail', 'Angle α approaches ∞ with a real tail', true],
    ['TeX truncated tail', 'Angle \\(\\alpha\\) approaches \\infty with a real tail', 'Angle α approaches ∞ with a real', false],
    ['unknown TeX command', 'Mars \\quad has dusty ground and a real tail', 'Mars has dusty ground and a real tail', true],
  ]) {
    test(`R5-5/R5-6: ${rung} ${name}`, async (t) => {
      const h = harness();
      h.pending(rung === 'checkpoint' ? { checkpoint: checkpoint({ rawMarkdown: held }) } : {});
      if (rung === 'replay') h.replay({ ok: true, frames: [{ answer: held, final_sse_message: false }] });
      h.client.readDomSnapshot = async () => snapshot(dom);
      const result = await recover(t, h);
      assert.equal(result.recovered, expected);
      assert.equal(h.saved.commits.length, expected ? 1 : 0);
      if (expected) {
        assert.equal(result.answer, dom);
        assert.match(result.message, /Recovered from the page text; formatting and citations unavailable/);
        assert.equal(h.saved.commits[0].completion, 'recovered');
        assert.deepEqual(h.saved.commits[0].sources, []);
      } else assert.ok(h.session.pending);
    });
  }
}

test('R5-6: TeX and rendered symbols share tokens without inventing command words', () => {
  assert.deepEqual(normalizeAnswerTokens('\\alpha \\Pi \\varphi \\sum \\infty \\displaystyle real tail'),
    normalizeAnswerTokens('α Π ϕ ∑ ∞ real tail'));
  // R6-3: unknown backslash words are kept (never silently dropped from the held side).
  assert.ok(normalizeAnswerTokens('\\unknowncommand real tail').includes('unknowncommand'));
  assert.deepEqual(normalizeAnswerTokens('a<br>b &lt;sup&gt;c&lt;/sup&gt; d'), ['a', 'b', 'c', 'd']);
  assert.notDeepEqual(normalizeAnswerTokens('real tail'), normalizeAnswerTokens('real'));
});

const patchFrame = (patches, extra = {}) => frame({ ...extra, blocks: [{ intended_usage: 'workflow_root', diff_block: { patches } }] });
const itemPath = '/steps/0/items/0';
for (const declaration of ['annotation', 'thinking payload', 'thinking text payload', 'empty variant', 'empty thinking variant']) {
  test(`R5-3/scalar nit: ${declaration} preserves the correct item variant`, () => {
    const { acc, emit } = accumulator();
    const thinking = declaration === 'empty thinking variant';
    emit(patchFrame([{ op: 'add', path: itemPath, value: { payload: { text_payload: { variant: thinking ? 'thinking' : 'answer' } } } }]));
    emit(patchFrame([{ op: 'append', path: itemPath + '/payload/text_payload/chunks/-', value: 'Alpha Beta ' }]));
    const patch = declaration === 'annotation'
      ? { path: itemPath + '/payload/text_payload/annotations/0', value: { variant: 'citation' } }
      : declaration === 'thinking payload'
        ? { path: itemPath + '/payload', value: { text_payload: { variant: 'thinking' } } }
        : declaration === 'thinking text payload'
          ? { path: itemPath + '/payload/text_payload', value: { variant: 'thinking' } }
          : { path: itemPath + '/payload/text_payload/variant', value: '' };
    emit(patchFrame([{ op: 'add', ...patch }]));
    emit(patchFrame([{ op: 'append', path: itemPath + '/payload/text_payload/chunks/-', value: 'Gamma' }], { status: 'WORKFLOW_COMPLETED' }));
    const suppressed = thinking || declaration.startsWith('thinking');
    assert.equal(acc.state.answerText, thinking ? '' : suppressed ? 'Alpha Beta ' : 'Alpha Beta Gamma');
    assert.equal(acc.state.finalMessage, !suppressed);
  });
}

for (const phase of ['scan', 'download']) {
  for (const code of ['upstream_quota', 'private upstream message']) {
    test(`R5-4: upstream error during file ${phase} refuses live commit (${code})`, async (t) => {
      const h = harness(); h.events = [frame(finalFrame)];
      h.client.detectGeneratedFilesInLatestAnswer = async () => {
        if (phase === 'scan') h.emit(frame({ error_code: code }));
        return [{ filename: 'report.csv', url: 'https://example.org/report.csv' }];
      };
      h.client.downloadGeneratedFiles = async (_sid, files) => {
        if (phase === 'download') h.emit(frame({ error_code: code }));
        return files;
      };
      const err = await drive(t, () => h.submit()).catch((err) => err);
      assert.equal(err.kind, 'turn_failed');
      assert.equal(err.details.upstreamCode, code === 'upstream_quota' ? code : 'upstream_error');
      assert.doesNotMatch(JSON.stringify(err), /private upstream message/);
      assert.equal(h.saved.commits.length, 0);
      assert.ok(h.session.pending);
      assert.equal(h.session.pending.checkpoint.finalMessage, false);
      assert.equal(h.saved.submits, 1);
    });
  }
}

for (const rung of ['checkpoint', 'replay']) {
  for (const ownership of ['previous', 'current', 'busy', 'unrelated', 'unreadable', 'history']) {
    test(`R5-1/R5-8/N5-1: ${rung} scans only its own DOM files (${ownership})`, async (t) => {
      const h = harness();
      h.pending({ beforeCount: 1, beforeLastAnswerHash: hash('Previous answer'),
        ...(rung === 'checkpoint' ? { checkpoint: checkpoint({ finalMessage: true }) } : {}) });
      if (rung === 'replay') h.replay({ frames: [finalFrame] });
      if (ownership === 'history') h.store.saveSession({ ...h.session, history: [{ rawAnswer: MARKDOWN }] });
      h.client.readDomSnapshot = async () => {
        if (ownership === 'unreadable') throw new Error('unavailable');
        return snapshot(ownership === 'previous' ? 'Previous answer' : ownership === 'unrelated' ? 'Unrelated old file answer' : TEXT,
          ownership === 'busy', ['previous', 'history'].includes(ownership) ? 1 : 2);
      };
      let scans = 0, downloads = 0;
      h.client.detectGeneratedFilesInLatestAnswer = async () => { scans++; return [{ filename: 'page.csv', url: 'https://example.org/page.csv' }]; };
      h.client.downloadGeneratedFiles = async (_sid, files) => { downloads++; return files; };
      assert.equal((await recover(t, h)).recovered, true);
      const owned = ownership === 'current';
      assert.equal(scans, owned ? 1 : 0);
      assert.equal(downloads, owned ? 1 : 0);
      assert.equal(h.saved.commits[0].generatedFiles?.length ?? 0, owned ? 1 : 0);
    });
  }
}

test('R5-7: clean-final checkpoint uses a corroborated signed DOM file URL only for download', async (t) => {
  const h = harness();
  const unsigned = 'https://bucket.s3.amazonaws.com/web/direct-files/report.csv';
  const signed = unsigned + '?X-Amz-Signature=mock-secret';
  h.pending({ checkpoint: checkpoint({ rawMarkdown: `Report complete. [report.csv](${unsigned})`, finalMessage: true }) });
  h.client.readDomSnapshot = async () => snapshot('Report complete. report.csv');
  h.client.detectGeneratedFilesInLatestAnswer = async () => [{ filename: 'report.csv', url: signed }];
  h.client.downloadGeneratedFiles = async (_sid, files) => { assert.equal(files[0].url, signed); return files; };
  assert.equal((await recover(t, h)).recovered, true);
  assert.doesNotMatch(JSON.stringify(h.saved.commits), /mock-secret|X-Amz/);
});

test('R5-7: file merging upgrades only matching unsigned URLs and preserves existing signed URLs', () => {
  const unsigned = 'https://bucket.s3.amazonaws.com/report.csv';
  const signed = unsigned + '?X-Amz-Signature=mock-secret';
  const file = (url) => [{ filename: 'report.csv', url }];
  assert.equal(mergeGeneratedFiles(file(unsigned), file(signed))[0].url, signed);
  assert.equal(mergeGeneratedFiles(file(signed), file(unsigned))[0].url, signed);
  assert.equal(mergeGeneratedFiles(file('https://example.org/other.csv'), file(signed))[0].url, 'https://example.org/other.csv');
});

for (const rung of ['checkpoint', 'replay']) {
  test(`R5-9: ${rung} filters uploaded names from Markdown, stream and DOM files`, async (t) => {
    const h = harness();
    const markdown = 'Report complete. [data.csv](https://example.org/web/direct-files/data.csv)';
    h.pending({ attachmentNames: ['data.csv', 'upload-tmp.csv'],
      ...(rung === 'checkpoint' ? { checkpoint: checkpoint({ rawMarkdown: markdown, finalMessage: true }) } : {}) });
    if (rung === 'replay') h.replay({ frames: [{ answer: markdown, final_sse_message: true,
      generated_files: [{ filename: 'UPLOAD-TMP.csv', download_url: 'https://example.org/upload-tmp.csv' }] }] });
    h.client.readDomSnapshot = async () => snapshot('Report complete. data.csv');
    h.client.detectGeneratedFilesInLatestAnswer = async () => [
      { filename: 'Data.CSV', url: 'https://example.org/data.csv' }, { filename: 'result.csv', url: 'https://example.org/result.csv' }];
    h.client.downloadGeneratedFiles = async (_sid, files) => { assert.deepEqual(files.map((f) => f.filename), ['result.csv']); return files; };
    assert.equal((await recover(t, h)).recovered, true);
    assert.deepEqual(h.saved.commits[0].generatedFiles.map((f) => f.filename), ['result.csv']);
    assert.doesNotMatch(JSON.stringify(h.saved.logs), /data.csv|upload-tmp/);
  });
}

test('R5-9: upload names are bounded, deduplicated basenames and stay out of public pending results', async (t) => {
  const h = harness();
  h.cdp.callFunction = async () => ({ count: 0 });
  h.cdp.setFileInputFiles = async () => true;
  h.client.waitForAttachmentsReady = async () => {};
  h.events = [frame({ answer: 'Partial' }), readError];
  const attachments = Array.from({ length: 40 }, (_, i) => ({ kind: 'file', filename: i ? 'X'.repeat(300) + i : ' DATA.CSV ',
    tempPath: `/private/uploads/${i ? `tmp${i}.csv` : 'data.csv'}`, mimeType: 'text/csv', byteSize: 1 }));
  const err = await drive(t, () => h.client.submitAndStream(h.session, 'Mock prompt', attachments, () => {}, new AbortController().signal)).catch((err) => err);
  assert.equal(err.kind, 'turn_failed');
  const names = h.session.pending.attachmentNames;
  assert.equal(names.length, 32);
  assert.equal(names[0], 'data.csv');
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.every((name) => name.length <= 255 && name === name.toLowerCase() && !name.includes('/')));
  assert.equal(err.pending.attachmentNames, undefined);
  const publicResult = toPublicRpcResult({ session: h.session });
  assert.equal(publicResult.session.pending.attachmentNames, undefined);
  assert.doesNotMatch(JSON.stringify([err.toJSON(), publicResult, h.saved.logs]), /data.csv|tmp1.csv|private\/uploads/);
  assert.ok(h.session.pending.attachmentNames);
});

for (const rung of ['checkpoint', 'replay']) {
  test(`N5-1: ${rung} keeps Markdown and replay files when DOM scan is unsafe`, async (t) => {
    const h = harness();
    const markdown = 'Report complete. [report.csv](https://example.org/web/direct-files/report.csv)';
    h.pending({ beforeCount: 1, beforeLastAnswerHash: hash('Previous answer'),
      ...(rung === 'checkpoint' ? { checkpoint: checkpoint({ rawMarkdown: markdown, finalMessage: true }) } : {}) });
    if (rung === 'replay') h.replay({ frames: [{ answer: markdown, final_sse_message: true,
      generated_files: [{ filename: 'stream.csv', download_url: 'https://example.org/stream.csv' }] }] });
    h.client.readDomSnapshot = async () => snapshot('Previous answer');
    h.client.detectGeneratedFilesInLatestAnswer = async () => { assert.fail('must not scan the old answer'); };
    h.client.downloadGeneratedFiles = async (_sid, files) => files;
    assert.equal((await recover(t, h)).recovered, true);
    assert.deepEqual(h.saved.commits[0].generatedFiles.map((f) => f.filename).sort(),
      rung === 'checkpoint' ? ['report.csv'] : ['report.csv', 'stream.csv']);
  });
}
