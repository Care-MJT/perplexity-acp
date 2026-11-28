import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import vm from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';
import { getEventListeners } from 'node:events';
import { AdapterError } from '../dist/types/errors.js';
import { PerplexityClient, stripSignedAnswerUrls, stripSignedSourceUrls } from '../dist/perplexity/client.js';

const HOME = 'https://www.perplexity.ai/';
const THREAD = `${HOME}search/mock-thread`;
const model = { id: 'best', label: 'Best', thinking: { toggleable: false, defaultOn: false, basePreference: null, reasoningPreference: null } };
const snapshot = (answer = '', busy = false) => ({ busy, answerCount: answer ? 1 : 0, lastAnswer: answer, answers: answer ? [answer] : [] });
const domHash = (text) => createHash('sha256').update(text.replace(/\s+/g, ' ').trim()).digest('hex');
const attachment = { kind: 'file', filename: 'fixture.txt', tempPath: '/mock/fixture.txt', mimeType: 'text/plain', byteSize: 1 };

function harness() {
  let session = {
    sessionId: 's1', cwd: '/mock', webUrl: null, title: null, accountHash: 'acct',
    modelId: 'best', thinking: 'off', searchMode: 'search', citations: 'inline', pending: null,
    history: [], usage: { turns: 0 }, createdAt: 1, updatedAt: 1, lastTabAccessedAt: null,
  };
  const saved = { commits: [], pendingWrites: 0, navigations: [], events: [], cdpCalls: [] };
  const store = {
    getSession: () => session,
    saveSession: (value) => { session = value; },
    setPending: (_id, pending) => { saved.pendingWrites++; return session = { ...session, pending }; },
    updatePendingMeta: (_id, patch) => {
      if (!session.pending) return session;
      const { webUrl, ...meta } = patch;
      return session = { ...session, ...(webUrl !== undefined ? { webUrl } : {}), pending: { ...session.pending, ...meta } };
    },
    updatePendingCheckpoint: (_id, checkpoint) => session = { ...session, pending: { ...session.pending, checkpoint } },
    clearPending: () => session = { ...session, pending: null },
    commitTurn: (_id, turn, patch) => {
      saved.commits.push(turn);
      return session = { ...session, ...patch, pending: null, history: [...session.history, turn] };
    },
  };
  const listeners = new Map();
  const cdp = {
    isConnected: true,
    on: (name, handler) => listeners.set(name, handler), onDisconnect() {},
    send: async (method) => { saved.cdpCalls.push(method); },
    setFileInputFiles: async () => true,
    callFunction: async (_id, expression, args) => {
      if (expression.includes('async function(selectors, text)')) return args[1];
      if (expression.includes('async function(selectors)')) {
        emit({ kind: 'sse_frame', data: { answer: 'Final answer', final_sse_message: true } });
        return true;
      }
      throw new Error(`Unexpected page evaluation: ${expression.slice(0, 80)}`);
    },
  };
  const client = new PerplexityClient({ paths: {}, cdp, store, chromium: {}, logger: { info() {}, warn() {} } });
  const tab = { acpSessionId: 's1', cdpSessionId: 'cdp1', targetId: 'target1', lastUsedAt: 1 };
  client.bindCdpListenersOnce();
  const realEnsureTab = client.ensureTabForSession.bind(client);
  client.ensureTabForSession = async () => tab;
  client.ensureConnected = async () => {};
  client.checkAccount = async () => ({ signedIn: true, accountHash: 'acct' });
  client.waitForHydration = async () => {};
  client.readDomSnapshot = async () => snapshot();
  client.getModels = async () => ({ models: [model] });
  client.applyModeAndModel = async () => {};
  client.computeRewriteTarget = () => null;
  client.detectGeneratedFilesInLatestAnswer = async () => [];
  client.getCurrentUrl = async () => THREAD;
  client.tryClickStop = async () => false;
  client.navigateAndWait = async (_id, url) => saved.navigations.push(url);
  function emit(raw) {
    const listener = client.activeStreams.get('cdp1');
    listener?.({ kind: 'sse_open', streamId: 'stream1', pathname: '/rest/sse/perplexity_ask' });
    listener?.({ streamId: 'stream1', pathname: '/rest/sse/perplexity_ask', ...raw });
  }
  return {
    client, cdp, store, saved, listeners, tab, emit, realEnsureTab,
    binding: (event) => listeners.get('Runtime.bindingCalled')({ name: '__pplxAcpEvent', payload: JSON.stringify(event) }, 'cdp1'),
    replay: ({ frames = [], ...end }) => {
      cdp.callFunction = async (_id, _fn, [_url, recoverId]) => {
        for (const data of frames) listeners.get('Runtime.bindingCalled')({ name: '__pplxAcpEvent', payload: JSON.stringify({ kind: 'recover_frame', recoverId, data }) }, 'cdp1');
        listeners.get('Runtime.bindingCalled')({ name: '__pplxAcpEvent', payload: JSON.stringify({ kind: 'recover_end', recoverId, ...end }) }, 'cdp1');
      };
    },
    get session() { return session; },
    submit: (controller = new AbortController(), attachments = []) => client.submitAndStream(session, 'Mock prompt', attachments, (ev) => saved.events.push(ev), controller.signal),
  };
}

// Advance only mocked Node timers so recoverPending's 9 s DOM settle loop runs deterministically without wall-clock sleeps.
async function drive(t, operation) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let settled = false;
    const promise = operation().then((value) => { settled = true; return value; }, (error) => { settled = true; throw error; });
    promise.catch(() => {});
    for (let i = 0; !settled && i < 135; i++) { await tick(); t.mock.timers.tick(300); }
    assert.ok(settled, 'operation must finish inside its bounded timeout');
    return await promise;
  } finally {
    t.mock.timers.reset();
  }
}

test('bug 1: an already-aborted prompt returns cancelled before touching the browser or journal', async () => {
  const h = harness();
  h.client.ensureTabForSession = async () => assert.fail('must not access the browser');
  const controller = new AbortController(); controller.abort();
  const result = await h.submit(controller);
  assert.equal(result.done.cancelled, true);
  assert.equal(result.session.pending, null);
  assert.equal(h.saved.pendingWrites, 0);
});

test('bug 1: cancellation during draft insertion never clicks Submit and releases pending/listeners', async () => {
  const h = harness();
  const controller = new AbortController();
  let drafts = 0;
  h.cdp.callFunction = async (_id, expression, args) => {
    assert.match(expression, /async function\(selectors, text\)/);
    drafts++; controller.abort(); return args[1];
  };
  const result = await h.submit(controller);
  assert.equal(drafts, 1);
  assert.equal(result.done.completion, 'cancelled_stopped');
  assert.equal(h.session.pending, null);
  assert.equal(h.saved.commits.length, 0);
  assert.equal(h.client.activeStreams.size, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('bug 1: a failed Stop attempt is retried after submission instead of caching false', async () => {
  const h = harness();
  const controller = new AbortController();
  let stops = 0;
  h.client.tryClickStop = async () => ++stops >= 2;
  h.cdp.callFunction = async (_id, expression, args) => {
    if (expression.includes('async function(selectors, text)')) return args[1];
    controller.abort();
    h.emit({ kind: 'sse_frame', data: { answer: 'Partial answer' } });
    return true;
  };
  const result = await h.submit(controller);
  assert.ok(stops >= 2);
  assert.equal(result.done.completion, 'cancelled_stopped');
  assert.equal(result.session.pending, null);
});

for (const kind of ['sse_read_error', 'sse_close']) {
  test(`bug 2: ${kind} after partial text remains recoverable without DOM completion`, async () => {
    const h = harness();
    h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
      beforeSubmit();
      h.emit({ kind: 'sse_frame', data: { answer: 'Partial answer', backend_uuid: 'backend1' } });
      h.emit({ kind, message: 'mock read failure' });
      return true;
    };
    // The initial snapshot must be idle before submission.
    let reads = 0;
    h.client.readDomSnapshot = async () => reads++ ? snapshot('Partial answer', true) : snapshot();
    await assert.rejects(h.submit(), (err) => err.kind === 'turn_failed' && err.pending?.backendUuid === 'backend1');
    assert.equal(h.saved.commits.length, 0);
    assert.ok(h.session.pending);
    assert.equal(h.session.webUrl, THREAD);
    assert.equal(h.client.activeStreams.size, 0);
  });
}

test('bug 2: a clean close requires explicit recovery of stable page text', async (t) => {
  const h = harness();
  let reads = 0;
  h.client.readDomSnapshot = async () => reads++ ? snapshot('Completed DOM answer') : snapshot();
  h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    beforeSubmit();
    h.emit({ kind: 'sse_frame', data: { answer: 'Completed DOM' } });
    h.emit({ kind: 'sse_close' });
    return true;
  };
  await assert.rejects(h.submit(), (err) => err.kind === 'turn_failed');
  assert.equal(h.saved.commits.length, 0);
  assert.equal(h.session.pending.checkpoint.finalMessage, false);
  assert.equal(h.session.pending.checkpoint.rawMarkdown, 'Completed DOM');
  const result = await drive(t, () => h.client.recoverPending(h.session));
  assert.equal(result.recovered, true);
  assert.equal(h.saved.commits[0].rawAnswer, 'Completed DOM answer');
  assert.equal(h.saved.commits[0].completion, 'recovered');
  assert.deepEqual(h.saved.commits[0].notices, ['Recovered from the page text; formatting and citations unavailable.']);
  assert.equal(h.session.pending, null);
});

test('bug 3: first-turn recovery retains the answer tab and uses its thread URL for the next prompt', async (t) => {
  const h = harness();
  h.store.setPending('s1', { turnId: 't1', prompt: 'Mock prompt', modelId: 'best', thinking: 'off', searchMode: 'search', beforeCount: 0, backendUuid: null, contextUuid: null, startedAt: 1 });
  h.client.tabs.set('s1', h.tab);
  h.client.ensureTabForSession = h.realEnsureTab;
  h.client.readDomSnapshot = async () => snapshot('Recovered answer');
  const recovered = await drive(t, () => h.client.recoverPending(h.session));
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.session.webUrl, THREAD);
  assert.deepEqual(h.saved.navigations, []);
  h.client.ensureTabForSession = async (_id, url) => { assert.equal(url, THREAD); return h.tab; };
  await h.submit();
  assert.equal(h.saved.commits.length, 2);
});

test('bug 3: thread navigation persists its URL while the first turn is pending', () => {
  const h = harness();
  h.store.setPending('s1', { turnId: 't1' });
  h.client.tabs.set('s1', h.tab);
  h.client.bindCdpListenersOnce();
  const navigated = h.listeners.get('Page.frameNavigated');
  navigated({ frame: { url: `${HOME}search/iframe`, parentId: 'main' } }, 'cdp1');
  assert.equal(h.session.webUrl, null);
  navigated({ frame: { url: THREAD } }, 'cdp1');
  assert.equal(h.session.webUrl, THREAD);
});

const signedAnswer = 'Download [report](https://files.example/report?X-Amz-Signature=mock-secret&Expires=123) and https://files.s3.amazonaws.com/x?access_token=mock-token';
const assertSanitized = (turn) => {
  assert.doesNotMatch(JSON.stringify(turn), /mock-secret|mock-token|X-Amz-Signature|access_token|Expires=/);
  assert.match(turn.answer, /https:\/\/files\.example\/report/);
};

test('bug 4: signed URL credentials are removed from persisted successful answer and rawAnswer', async () => {
  const h = harness();
  h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    beforeSubmit();
    h.emit({ kind: 'sse_frame', data: { answer: signedAnswer, final_sse_message: true, citations: [{ url: 'https://files.s3.amazonaws.com/report?token=mock-token' }] } });
    return true;
  };
  const res = await h.submit();
  assertSanitized(h.saved.commits[0]);
  assert.equal(res.done.rawAnswer, signedAnswer);
  assert.equal(h.saved.events.filter((ev) => ev.type === 'answer_delta').map((ev) => ev.text).join(''), res.done.rawAnswer);
  assert.equal(res.done.revised, false);
  assert.equal(stripSignedAnswerUrls('https://example.org/?ref=public'), 'https://example.org/?ref=public');
});

test('bug 4: cancellation and recovery sanitize every persisted answer field and source URL', async (t) => {
  const h = harness();
  const controller = new AbortController();
  h.client.tryClickStop = async () => true;
  h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    beforeSubmit();
    h.emit({ kind: 'sse_frame', data: { answer: signedAnswer } });
    controller.abort(); return true;
  };
  await h.submit(controller);
  assertSanitized(h.saved.commits[0]);
  h.store.setPending('s1', { turnId: 't2', prompt: 'Mock', beforeCount: 0, backendUuid: 'b1', startedAt: 1 });
  h.replay({ ok: true, frames: [{ answer: signedAnswer, final_sse_message: true, citations: [{ url: 'https://files.example/s?Signature=mock-secret', title: 'Mock' }] }] });
  h.client.readDomSnapshot = async () => snapshot(signedAnswer);
  const recovered = await drive(t, () => h.client.recoverPending(h.session));
  assert.equal(recovered.recovered, true);
  assertSanitized(h.saved.commits[1]);
});

for (const outcome of ['timeout', 'evaluation error', 'missing result']) {
  test(`bug 5: upload ${outcome} throws before journalling or submitting`, async () => {
    const h = harness();
    h.cdp.callFunction = async () => {
      if (outcome === 'evaluation error') throw new Error('mock evaluation failure');
      return outcome === 'timeout' ? { ready: false } : undefined;
    };
    h.client.typeAndSubmit = async () => assert.fail('must not submit unfinished uploads');
    await assert.rejects(h.submit(new AbortController(), [attachment]), (err) => err.kind === 'page_not_ready');
    assert.equal(h.saved.pendingWrites, 0);
    assert.equal(h.session.pending, null);
  });
}

test('hardening: failed Fetch setup always removes listener, active stream, and armed rewrite', async () => {
  const h = harness();
  const controller = new AbortController();
  h.client.computeRewriteTarget = () => ({ allowedFrom: [], targetPreference: 'mock' });
  h.cdp.send = async (method) => {
    h.saved.cdpCalls.push(method);
    if (method === 'Fetch.enable') throw new Error('mock Fetch enable failure');
  };
  await assert.rejects(h.submit(controller), /mock Fetch enable failure/);
  assert.equal(h.client.activeStreams.size, 0);
  assert.equal(h.client.armedRewrite, null);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.deepEqual(h.saved.cdpCalls, ['Fetch.enable', 'Fetch.disable']);
  assert.equal(h.session.pending, null);
  assert.equal(h.saved.pendingWrites, 0);
});

test('hardening: recovery rejects unconfirmed reconnect text and an account mismatch', async (t) => {
  const h = harness();
  h.store.setPending('s1', { turnId: 't1', backendUuid: 'b1', beforeCount: 0 });
  h.replay({ ok: true, frames: [{ answer: 'Incomplete reconnect answer' }] });
  h.store.updatePendingMeta('s1', { webUrl: THREAD });
  const result = await drive(t, () => h.client.recoverPending(h.session));
  assert.equal(result.recovered, false);
  assert.ok(h.session.pending);
  h.client.checkAccount = async () => ({ signedIn: true, accountHash: 'different' });
  await assert.rejects(h.client.recoverPending(h.session), (err) => err.kind === 'account_mismatch');
  assert.equal(h.saved.commits.length, 0);
});

test('hardening: sync sanitizes newly imported and previously stored signed answer fields', async () => {
  const h = harness();
  h.store.saveSession({ ...h.session, webUrl: THREAD });
  h.client.readDomSnapshot = async () => snapshot(signedAnswer);
  await h.client.syncSession(h.session);
  assertSanitized(h.session.history[0]);
});


test('bug 3: SPA thread navigation captures the main-document URL rather than a child frame URL', async () => {
  const h = harness();
  h.store.setPending('s1', { turnId: 't1' });
  h.client.tabs.set('s1', h.tab);
  h.client.bindCdpListenersOnce();
  h.listeners.get('Page.navigatedWithinDocument')({ url: `${HOME}search/child-frame` }, 'cdp1');
  await tick();
  assert.equal(h.session.webUrl, THREAD);
});

test('hardening: a read error during cancellation preserves pending when Stop is unverified', async () => {
  const h = harness();
  const controller = new AbortController();
  h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    beforeSubmit();
    h.emit({ kind: 'sse_frame', data: { answer: 'Partial answer' } });
    h.emit({ kind: 'sse_read_error', message: 'Mock error' });
    controller.abort(); return true;
  };
  const { done } = await h.submit(controller);
  assert.equal(done.completion, 'cancelled_pending');
  assert.ok(h.session.pending);
  assert.equal(h.saved.commits.length, 0);
});

test('hardening: generated-file reads stop at the byte limit even without Content-Length', async () => {
  const h = harness();
  let reads = 0;
  let cancelled = false;
  let released = false;
  const reader = {
    read: async () => { reads++; return { value: new Uint8Array(3), done: false }; },
    cancel: async () => { cancelled = true; }, releaseLock: () => { released = true; },
  };
  h.cdp.callFunction = async (_id, expression, args) => {
    assert.equal(args[1], 25 * 1024 * 1024);
    const fn = vm.runInNewContext(`(${expression})`, {
      fetch: async () => ({ ok: true, headers: new Headers(), body: { getReader: () => reader } }),
      AbortSignal, Uint8Array,
    });
    const result = await fn(args[0], 4, args[2]);
    assert.equal(result.reason, 'too_large');
    return result;
  };
  const files = [{ filename: 'mock.txt', url: `${HOME}files/mock.txt` }];
  const result = await h.client.downloadGeneratedFiles('cdp1', files);
  assert.equal(result[0].localPath, undefined);
  assert.equal(reads, 2);
  assert.equal(cancelled, true);
  assert.equal(released, true);
});

test('hardening: reconnect reads are bounded and always cancel/release their reader', async () => {
  const h = harness();
  h.store.setPending('s1', { turnId: 't1', backendUuid: 'b1', beforeCount: 0 });
  h.store.updatePendingMeta('s1', { webUrl: THREAD });
  let reads = 0;
  let cancelled = false;
  let released = false;
  const reader = {
    read: async () => { reads++; return { value: new Uint8Array(17 * 1024 * 1024), done: false }; },
    cancel: async () => { cancelled = true; }, releaseLock: () => { released = true; },
  };
  h.cdp.callFunction = async (_id, expression, args) => {
    const fn = vm.runInNewContext(`(${expression})`, {
      window: { __pplxAcpEvent: (payload) => h.binding(JSON.parse(payload)) },
      fetch: async () => ({ ok: true, body: { getReader: () => reader } }),
      AbortController, DOMException, TextDecoder, TextEncoder, setTimeout, clearTimeout,
    });
    return fn(...args);
  };
  const result = await h.client.recoverPending(h.session);
  assert.equal(result.recovered, false);
  assert.ok(h.session.pending);
  assert.equal(reads, 1);
  assert.equal(cancelled, true);
  assert.equal(released, true);
});


test('hardening: recovery respects the recorded thread when its managed tab was navigated elsewhere', async (t) => {
  const h = harness();
  h.store.setPending('s1', { turnId: 't1', prompt: 'Mock', beforeCount: 0, startedAt: 1 });
  h.store.updatePendingMeta('s1', { webUrl: THREAD });
  h.client.tabs.set('s1', h.tab);
  h.client.ensureTabForSession = h.realEnsureTab;
  let current = `${HOME}search/different-thread`;
  h.client.getCurrentUrl = async () => current;
  h.client.navigateAndWait = async (_id, url) => { h.saved.navigations.push(url); current = url; };
  h.client.readDomSnapshot = async () => snapshot('Recovered recorded-thread answer');
  const recovered = await drive(t, () => h.client.recoverPending(h.session));
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.session.webUrl, THREAD);
  assert.deepEqual(h.saved.navigations, [THREAD]);
});

test('round 3: URL sanitation preserves ordinary parameters, fragments, placeholders, and code syntax', () => {
  for (const url of [
    'https://youtube.com/watch?v=abc&pageToken=xyz#t=30',
    'https://example.org/items?limit=10&api_token=YOUR_TOKEN',
    'https://example.org/items?tokenId=42',
    'https://huggingface.co/?tokenizers=1#encode',
    'https://example.org/?Expires=123&token=42&sig=public&sp=public',
    'https://example.org/?X-Amz-Custom=public',
  ]) assert.equal(stripSignedAnswerUrls(url), url);
  const url = 'https://files.example/report?part=1&X-AmZ-Signature=secret&Expires=123&ref=a%20b#page=3';
  assert.equal(stripSignedAnswerUrls(url), 'https://files.example/report?part=1&ref=a%20b#page=3');
  for (const code of [`\`curl "${url}"\``, `\`\`code \` ${url}\`\``, `\`\`\`sh\n${url}\n\`\`\``, `~~~sh\r\n${url}\r\n~~~`]) {
    const sanitized = code.replace(url, 'https://files.example/report?part=1&ref=a%20b#page=3');
    assert.equal(stripSignedAnswerUrls(code), sanitized);
    assert.equal(stripSignedAnswerUrls(`${code}\n${url}`), `${sanitized}\nhttps://files.example/report?part=1&ref=a%20b#page=3`);
  }
  assert.equal(stripSignedSourceUrls([{ index: 1, title: 'Report', url }])[0].url,
    'https://files.example/report?part=1&ref=a%20b#page=3');
});

test('round 2: exact credential names are removed in storage context, preserving other query bytes', () => {
  const params = [
    'X-Amz-Signature', 'X-Amz-Credential', 'X-Amz-Security-Token', 'X-Amz-Date',
    'X-Amz-Expires', 'X-Amz-SignedHeaders', 'Signature', 'Policy', 'Key-Pair-Id',
    'token', 'access_token', 'id_token', 'auth', 'sig', 'se', 'sp', 'sv',
  ];
  const url = `https://files.s3.amazonaws.com/report?ref=a+b&${params.map((name) => `${name}=secret`).join('&')}&Expires=123&tokenId=42#page=2`;
  assert.equal(stripSignedAnswerUrls(url), 'https://files.s3.amazonaws.com/report?ref=a+b&tokenId=42#page=2');
  assert.equal(stripSignedAnswerUrls('https://custom.example/file?sig=secret&sv=2024&sp=r&se=tomorrow&format=pdf#page=2'),
    'https://custom.example/file?format=pdf#page=2');
});

test('round 2: URLs split across live deltas agree with done while persisted prose is sanitized', async () => {
  const h = harness();
  const first = 'Download https://files.s3.amazonaws.com/report?X-Amz-Sig';
  const final = `${first}nature=secret&part=2#page=3`;
  h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    beforeSubmit();
    h.emit({ kind: 'sse_frame', data: { answer: first } });
    h.emit({ kind: 'sse_frame', data: { answer: final, final_sse_message: true } });
    return true;
  };
  const { done } = await h.submit();
  const streamed = h.saved.events.filter((ev) => ev.type === 'answer_delta').map((ev) => ev.text).join('');
  assert.equal(streamed, final);
  assert.equal(done.rawAnswer, streamed);
  assert.equal(done.revised, false);
  assert.equal(h.saved.commits[0].rawAnswer, 'Download https://files.s3.amazonaws.com/report?part=2#page=3');
});

for (const [initial, final, revised] of [
  ['Paris is the capital of France.\n', 'Paris is the capital of France.', false],
  [' \nParis is the capital of France.', 'Paris is the capital of France.', false],
  ['The answer is 42.', 'The answer is 43.', true],
]) {
  test(`round 2: client carries the explicit accumulator revision flag (${JSON.stringify(initial)})`, async () => {
    const h = harness();
    h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
      beforeSubmit();
      h.emit({ kind: 'sse_frame', data: { answer: initial } });
      h.emit({ kind: 'sse_frame', data: { answer: final, final_sse_message: true } });
      return true;
    };
    const { done } = await h.submit();
    assert.equal(done.revised, revised);
    assert.equal(done.rawAnswer, final);
  });
}

test('round 2: cancelled revisions never carry the revised flag', async () => {
  const h = harness();
  const controller = new AbortController();
  h.client.tryClickStop = async () => true;
  h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    beforeSubmit();
    h.emit({ kind: 'sse_frame', data: { answer: 'Original answer' } });
    h.emit({ kind: 'sse_frame', data: { answer: 'A replacement answer', final_sse_message: true } });
    controller.abort();
    return true;
  };
  assert.equal((await h.submit(controller)).done.revised, false);
});

// Execute the actual serialized page functions against a small DOM, with a fake clock
// inside the VM so genuine timeout/progress polling is exercised without a 20s delay.
function attachmentPage({ text = '', images = 0, chips = 0, busy = false } = {}) {
  let now = 0;
  const state = { text, images, chips, busy };
  const node = (shown = true) => ({
    getBoundingClientRect: () => ({ width: shown ? 10 : 0, height: 10 }),
    contains: () => false,
  });
  const form = {
    tagName: 'FORM', parentElement: null,
    get innerText() { return state.text; },
    querySelectorAll: (selector) => {
      if (selector.includes('progressbar')) return state.busy ? [node()] : [node(false)];
      if (selector.includes('data-testid')) return Array.from({ length: state.chips }, () => node());
      if (selector === 'img') return Array.from({ length: state.images }, () => node());
      return [];
    },
  };
  const composer = { ...node(), closest: () => form, parentElement: form };
  const context = vm.createContext({
    document: { querySelector: () => composer },
    Date: { now: () => now },
    setTimeout: (callback, ms) => { now += ms; callback(); },
  });
  return { state, run: async (expression, args) => vm.runInContext(`(${expression})`, context)(...args) };
}

for (const scenario of [
  { label: 'nameless ACP image thumbnail', page: { images: 1 }, files: [{ ...attachment, kind: 'image', filename: 'image.png', mimeType: 'image/png' }] },
  { label: 'truncated filename chip', page: { text: 'very-long…pdf', chips: 1 }, files: [{ ...attachment, filename: 'very-long-filename.pdf' }] },
  { label: 'non-image filename without chip selectors', page: { text: 'fixture.txt' }, files: [attachment] },
  { label: 'mixed image and file chips', page: { text: 'fixture.txt', images: 1, chips: 2 }, files: [attachment, { ...attachment, kind: 'image', filename: 'image.png', mimeType: 'image/png' }] },
]) {
  test(`round 2: actual page upload readiness accepts ${scenario.label}`, async () => {
    const h = harness();
    const page = attachmentPage(scenario.page);
    h.cdp.callFunction = async (_id, expression, args) => page.run(expression, args);
    await h.client.waitForAttachmentsReady('cdp1', scenario.files, 1000, 0);
  });
}

for (const scenario of [
  { label: 'upload progress remains visible', page: { text: 'fixture.txt', chips: 1, busy: true }, files: [attachment], before: 0 },
  { label: 'old thumbnail count did not grow', page: { images: 1 }, files: [{ ...attachment, kind: 'image' }], before: 1 },
  { label: 'only one of two attachments appeared', page: { chips: 1 }, files: [attachment, { ...attachment, kind: 'image' }], before: 0 },
]) {
  test(`round 2: actual page upload readiness times out when ${scenario.label}`, async () => {
    const h = harness();
    const page = attachmentPage(scenario.page);
    h.cdp.callFunction = async (_id, expression, args) => page.run(expression, args);
    await assert.rejects(h.client.waitForAttachmentsReady('cdp1', scenario.files, 1000, scenario.before),
      (err) => err.kind === 'page_not_ready' && /did not finish/.test(err.message));
  });
}

test('round 2: upload readiness compares the thumbnail count to the actual pre-upload baseline', async () => {
  const h = harness();
  const page = attachmentPage({ images: 2 });
  const originalCall = h.cdp.callFunction;
  h.cdp.setFileInputFiles = async () => { page.state.images++; return true; };
  h.client.waitForAttachmentsReady = async (_id, files, timeout, before) => {
    assert.equal(before, 2);
    return PerplexityClient.prototype.waitForAttachmentsReady.call(h.client, _id, files, 1000, before);
  };
  h.cdp.callFunction = async (_id, expression, args) => expression.includes('const snapshot =') || expression.startsWith('function(selectors)')
    ? page.run(expression, args) : originalCall(_id, expression, args);
  await h.submit(new AbortController(), [{ ...attachment, kind: 'image', mimeType: 'image/png' }]);
  assert.equal(h.saved.commits.length, 1);
});

for (const outcome of ['cancel', 'readiness failure', 'draft failure', 'Fetch failure']) {
  test(`round 2: uploaded chips and draft are cleared after pre-submit ${outcome}`, async () => {
    const h = harness();
    const controller = new AbortController();
    let chips = 0;
    let draft = '';
    const originalCall = h.cdp.callFunction;
    h.cdp.callFunction = async (_id, expression, args) => {
      if (expression.startsWith('function(selectors)')) return { count: chips };
      if (outcome === 'draft failure' && expression.includes('async function(selectors, text)')) {
        draft = 'wrong draft'; return draft;
      }
      assert.equal(chips, 0, 'the next prompt must see no old chips');
      assert.equal(draft, '', 'the next prompt must see no old draft');
      return originalCall(_id, expression, args);
    };
    h.cdp.setFileInputFiles = async () => { chips++; return true; };
    h.client.waitForAttachmentsReady = async () => {
      if (outcome === 'cancel') controller.abort();
      if (outcome === 'readiness failure') throw new AdapterError('page_not_ready', 'mock unfinished upload');
    };
    if (outcome === 'Fetch failure') {
      h.client.computeRewriteTarget = () => ({ allowedFrom: [], targetPreference: 'mock' });
      h.cdp.send = async (method) => { if (method === 'Fetch.enable') throw new Error('mock Fetch setup failure'); };
    }
    h.client.navigateAndWait = async (_id, url) => { h.saved.navigations.push(url); chips = 0; draft = ''; };
    if (outcome === 'cancel') assert.equal((await h.submit(controller, [attachment])).done.cancelled, true);
    else await assert.rejects(h.submit(controller, [attachment]));
    assert.equal(h.session.pending, null);
    assert.equal(h.saved.pendingWrites, 0);
    assert.deepEqual(h.saved.navigations, [THREAD]);
    h.cdp.callFunction = originalCall;
    h.client.computeRewriteTarget = () => null;
    await h.submit();
    assert.equal(chips, 0);
    assert.equal(draft, '');
    assert.equal(h.saved.commits.length, 1);
  });
}

test('round 2: cancellation after model selection is checked before uploading', async () => {
  const h = harness();
  const controller = new AbortController();
  h.client.applyModeAndModel = async () => controller.abort();
  h.cdp.setFileInputFiles = async () => assert.fail('cancelled prompt must not upload');
  assert.equal((await h.submit(controller, [attachment])).done.cancelled, true);
  assert.equal(h.session.pending, null);
});

test('round 3: a failed composer cleanup preserves the upload error and is retried before reuse', async () => {
  const h = harness();
  h.client.tabs.set('s1', h.tab);
  h.client.waitForAttachmentsReady = async () => { throw new AdapterError('page_not_ready', 'Upload still busy'); };
  h.cdp.callFunction = async () => ({ count: 0 });
  let navigations = 0;
  h.client.navigateAndWait = async () => {
    if (++navigations === 1) throw new AdapterError('page_not_ready', 'Mock navigation failed');
  };
  await assert.rejects(h.submit(new AbortController(), [attachment]), /Upload still busy/);
  assert.equal(h.tab.needsComposerReset, true);
  assert.equal(h.session.pending, null);
  await h.realEnsureTab('s1', THREAD);
  assert.equal(navigations, 2);
  assert.equal(h.tab.needsComposerReset, false);
});

for (const failure of ['composer lookup', 'draft mismatch', 'Submit lookup']) {
  test(`round 2: ${failure} failure leaves no pending lock and the next prompt succeeds`, async () => {
    const h = harness();
    const originalCall = h.cdp.callFunction;
    h.cdp.callFunction = async (_id, expression, args) => {
      if (expression.includes('async function(selectors, text)')) {
        assert.equal(h.session.pending, null, 'draft insertion must precede the journal write');
        if (failure === 'composer lookup') throw new AdapterError('page_not_ready', 'mock missing composer');
        return failure === 'draft mismatch' ? 'Wrong draft' : args[1];
      }
      assert.ok(h.session.pending, 'the journal must exist immediately before the click');
      return false;
    };
    await assert.rejects(h.submit(), (err) => err.kind === 'page_not_ready' && !err.pending);
    assert.equal(h.session.pending, null);
    assert.equal(h.saved.pendingWrites, failure === 'Submit lookup' ? 1 : 0);
    assert.deepEqual(h.saved.navigations, [THREAD]);
    h.cdp.callFunction = originalCall;
    await h.submit();
    assert.equal(h.saved.commits.length, 1);
  });
}

test('round 2: uncertain CDP failure during a Submit attempt retains the recovery journal', async () => {
  const h = harness();
  h.cdp.callFunction = async (_id, expression, args) => {
    if (expression.includes('async function(selectors, text)')) return args[1];
    throw new AdapterError('page_not_ready', 'CDP call timed out during Submit');
  };
  await assert.rejects(h.submit(), /timed out/);
  assert.ok(h.session.pending);
  assert.deepEqual(h.saved.navigations, []);
});

for (const status of [400, 401, 403, 429]) {
  test(`round 2: pre-accept HTTP ${status} clears pending and allows a new prompt`, async () => {
    const h = harness();
    let attempt = 0;
    h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
      beforeSubmit();
      if (!attempt++) h.emit({ kind: 'sse_http_error', status, statusText: 'Mock rejection' });
      else h.emit({ kind: 'sse_frame', data: { answer: 'Retry succeeded', final_sse_message: true } });
      return true;
    };
    await assert.rejects(h.submit(), (err) => !err.pending && err.kind === (status === 429 ? 'usage_limited' : status === 400 ? 'turn_failed' : 'session_not_signed_in'));
    assert.equal(h.session.pending, null);
    await h.submit();
    assert.equal(h.saved.commits.length, 1);
  });
}

test('round 2: an HTTP rejection after acceptance evidence keeps the pending turn', async () => {
  const h = harness();
  h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    beforeSubmit();
    h.emit({ kind: 'sse_frame', data: { backend_uuid: 'accepted1', answer: 'Partial answer' } });
    h.emit({ kind: 'sse_http_error', status: 429 });
    return true;
  };
  await assert.rejects(h.submit(), (err) => err.kind === 'usage_limited' && err.pending?.backendUuid === 'accepted1');
  assert.ok(h.session.pending);
});

for (const failure of ['final error frame', 'read error with completed DOM']) {
  test(`round 2: ${failure} preserves upstream failure and never commits a DOM fallback`, async () => {
    const h = harness();
    let reads = 0;
    h.client.readDomSnapshot = async () => reads++ ? snapshot('Apparently finished DOM answer') : snapshot();
    h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
      beforeSubmit();
      h.emit({ kind: 'sse_frame', data: { backend_uuid: 'backend1', answer: 'Broken answer', ...(failure === 'final error frame' ? {
        final_sse_message: true, error_code: 'upstream_quota', error_message: 'Mock upstream quota message',
      } : {}) } });
      if (failure !== 'final error frame') h.emit({ kind: 'sse_read_error', message: 'Mock stream read failure' });
      return true;
    };
    await assert.rejects(h.submit(), (err) => err.kind === 'turn_failed' && err.pending?.backendUuid === 'backend1' &&
      err.details?.upstreamCode === (failure === 'final error frame' ? 'upstream_quota' : 'sse_read_error') &&
      !JSON.stringify(err.toJSON()).includes(failure === 'final error frame' ? 'Mock upstream quota message' : 'Mock stream read failure'));
    assert.equal(h.saved.commits.length, 0);
    assert.ok(h.session.pending);
    assert.equal(reads, 1, 'errored streams must not be rescued by the DOM');
  });
}

for (const created of [false, true]) {
  test(`round 2: releaseSessionTab only closes targets created by the adapter (created: ${created})`, async () => {
    const h = harness();
    const closed = [];
    const detached = [];
    h.cdp.getPageTargets = async () => created ? [] : [{ targetId: 'target1', url: THREAD }];
    h.cdp.createTarget = async (url) => { assert.equal(url, THREAD); return 'target1'; };
    h.cdp.attachToTarget = async () => 'cdp1';
    h.cdp.detachFromTarget = async (id) => detached.push(id);
    h.cdp.closeTarget = async (id) => closed.push(id);
    const tab = await h.realEnsureTab('s1', THREAD);
    assert.equal(tab.createdByAdapter, created);
    await h.client.releaseSessionTab('s1');
    assert.deepEqual(detached, ['cdp1']);
    assert.deepEqual(closed, created ? ['target1'] : []);
    assert.equal(h.client.tabs.size, 0);
  });
}

test('round 2: tab-pool eviction detaches borrowed targets without closing them', async () => {
  const h = harness();
  const closed = [];
  const detached = [];
  h.cdp.detachFromTarget = async (id) => detached.push(id);
  h.cdp.closeTarget = async (id) => closed.push(id);
  for (let i = 0; i < 6; i++) h.client.tabs.set(`s${i}`, {
    acpSessionId: `s${i}`, cdpSessionId: `cdp${i}`, targetId: `target${i}`, lastUsedAt: i, createdByAdapter: i > 0,
  });
  await h.client.enforceTabPoolLimit('s5');
  assert.deepEqual(detached, ['cdp0']);
  assert.deepEqual(closed, []);
  assert.equal(h.client.tabs.size, 5);
});

for (const path of ['submit', 'recover']) {
  for (const newAnswer of [false, true]) {
    test(`round 2: ${path} recognizes a changed answer at the DOM window cap (new answer: ${newAnswer})`, async (t) => {
      const h = harness();
      const previous = 'Previous pineapple inventory';
      const latest = newAnswer ? 'Saturn rings consist primarily of ice particles' : previous;
      h.store.saveSession({ ...h.session, webUrl: THREAD, history: [
        { answer: 'Ancient history' }, { answer: previous, rawAnswer: previous },
      ] });
      let reads = 0;
      h.client.readDomSnapshot = async () => snapshot(path === 'submit' && !reads++ ? previous : latest);
      if (path === 'submit') {
        h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
          beforeSubmit(); h.emit({ kind: 'sse_close' }); return true;
        };
        await assert.rejects(h.submit(), (err) => err.kind === 'turn_failed');
      } else {
        h.store.setPending('s1', { turnId: 'pending1', beforeCount: 1, beforeLastAnswerHash: domHash(previous), startedAt: 1 });
        const recovered = await drive(t, () => h.client.recoverPending(h.session));
        assert.equal(recovered.recovered, newAnswer);
      }
      const committed = path === 'recover' && newAnswer;
      assert.equal(h.saved.commits.length, committed ? 1 : 0);
      assert.equal(Boolean(h.session.pending), !committed);
    });
  }
}

for (const path of ['submit', 'recover']) {
  for (const { name, previous, latest, stream = '', expected, count = 1, legacy = false } of [
    { name: 'unchanged Japanese DOM', previous: '以前の回答は東京です。', latest: '以前の回答は東京です。', expected: false },
    { name: 'unchanged Cyrillic DOM', previous: 'Предыдущий ответ: Москва.', latest: 'Предыдущий ответ: Москва.', expected: false },
    { name: 'whitespace-only DOM change', previous: '以前の回答\n東京です。', latest: ' 以前の回答  東京です。 ', expected: false },
    { name: 'rendered text differs from stored Markdown', previous: 'Example rendered chart', latest: 'Example rendered chart', expected: false },
    { name: 'changed Japanese DOM without a stream', previous: '以前の回答は東京です。', latest: '新しい回答は大阪です。', expected: true },
    { name: 'changed Japanese DOM matches partial stream', previous: '以前の回答は東京です。', latest: '新しい回答は大阪です。詳細です。', stream: '新しい回答は大阪です。', expected: true },
    { name: 'changed Cyrillic DOM matches partial stream', previous: 'Предыдущий ответ: Москва.', latest: 'Новый ответ: Казань. Подробности.', stream: 'Новый ответ: Казань.', expected: true },
    { name: 'changed DOM conflicts with stream', previous: 'Previous answer', latest: 'Unrelated stale document', stream: 'Saturn rings contain ice particles', expected: false },
    { name: 'lower count is insufficient', previous: 'Previous answer', latest: 'Different answer', count: 0, expected: false },
    { name: 'increased count proves a new answer', previous: 'Previous answer', latest: 'Completed DOM answer', stream: 'Completed DOM', count: 2, expected: true },
    ...(path === 'recover' ? [{ name: 'legacy equal-count pending lacks DOM evidence', previous: 'Previous answer', latest: 'Different answer', legacy: true, expected: false }] : []),
  ]) {
    test(`round 3: ${path} requires positive DOM evidence: ${name}`, async (t) => {
      const h = harness();
      h.store.saveSession({ ...h.session, webUrl: THREAD, history: [{
        answer: 'Stored Markdown with a rendered presentation', rawAnswer: '**Stored Markdown** with a rendered presentation',
      }] });
      let reads = 0;
      h.client.readDomSnapshot = async () => path === 'submit' && !reads++ ? snapshot(previous) : { ...snapshot(latest), answerCount: count };
      if (path === 'submit') {
        h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
          beforeSubmit();
          assert.equal(h.session.pending.beforeLastAnswerHash, domHash(previous));
          if (stream) h.emit({ kind: 'sse_frame', data: { answer: stream } });
          h.emit({ kind: 'sse_close' });
          return true;
        };
        await assert.rejects(h.submit(), (err) => err.kind === 'turn_failed');
      } else {
        h.store.setPending('s1', { turnId: 'pending1', beforeCount: 1, startedAt: 1,
          ...(!legacy ? { beforeLastAnswerHash: domHash(previous) } : {}), backendUuid: stream ? 'b1' : null,
        });
        h.replay({ ok: true, frames: [{ answer: stream }] });
        assert.equal((await drive(t, () => h.client.recoverPending(h.session))).recovered, expected);
      }
      const committed = path === 'recover' && expected;
      assert.equal(h.saved.commits.length, committed ? 1 : 0);
      assert.equal(Boolean(h.session.pending), !committed);
    });
  }
}

for (const [streamed, final] of [
  ['Hello', 'Hello world with details'],
  ['Hello  world', 'Hello world with details'],
  ['The partial SSE answer', 'A fuller canonical DOM answer'],
]) {
  test(`round 5: live DOM text cannot complete a non-final stream: ${JSON.stringify(streamed)}`, async () => {
    const h = harness();
    let reads = 0;
    h.client.readDomSnapshot = async () => reads++ ? snapshot(final) : snapshot();
    h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
      beforeSubmit();
      h.emit({ kind: 'sse_frame', data: { answer: streamed } });
      h.emit({ kind: 'sse_close' });
      return true;
    };
    await assert.rejects(h.submit(), (err) => err.kind === 'turn_failed');
    assert.equal(h.saved.commits.length, 0);
    assert.equal(h.session.pending.checkpoint.rawMarkdown, streamed);
    assert.equal(h.session.pending.checkpoint.finalMessage, false);
  });
}

for (const cancelled of [false, true]) {
  test(`round 3: failed composer cleanup preserves ${cancelled ? 'cancellation' : 'the original error'} and retries before reuse`, async () => {
    const h = harness();
    const controller = new AbortController();
    const original = new Error('Mock draft insertion failed');
    const warnings = [];
    h.client.logger.warn = (name, details) => warnings.push({ name, details });
    h.client.navigateAndWait = async () => { throw new Error('Mock composer reset failed'); };
    h.client.typeAndSubmit = async () => {
      if (cancelled) { controller.abort(); return false; }
      throw original;
    };
    if (cancelled) assert.equal((await h.submit(controller)).done.cancelled, true);
    else await assert.rejects(h.submit(controller), (err) => err === original);
    assert.equal(h.tab.needsComposerReset, true);
    assert.equal(h.session.pending, null);
    assert.equal(h.client.activeStreams.size, 0);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.deepEqual(warnings.map((warning) => warning.name), ['composer_reset_failed']);

    h.client.tabs.set('s1', h.tab);
    h.client.ensureTabForSession = h.realEnsureTab;
    h.client.navigateAndWait = async (_id, url) => h.saved.navigations.push(url);
    h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
      assert.equal(h.tab.needsComposerReset, false);
      assert.equal(h.saved.navigations[0], HOME);
      beforeSubmit();
      h.emit({ kind: 'sse_frame', data: { answer: 'Clean next answer', final_sse_message: true } });
      return true;
    };
    assert.equal((await h.submit()).done.rawAnswer, 'Clean next answer');
  });
}

test('round 3: signed URLs inside code never enter persisted answers or source metadata', async () => {
  const h = harness();
  const url = 'https://files.s3.amazonaws.com/report?ref=a%20b&X-Amz-Signature=secret&token=secret#page=2';
  const code = `\`curl '${url}'\`\n\`\`\`sh\n${url}\n\`\`\`\n~~~sh\n${url}\n~~~`;
  const safe = code.replaceAll(url, 'https://files.s3.amazonaws.com/report?ref=a%20b#page=2');
  h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
    beforeSubmit();
    h.emit({ kind: 'sse_frame', data: { answer: code, final_sse_message: true, citations: [{ url, title: code, snippet: code }] } });
    return true;
  };
  assert.equal((await h.submit()).done.rawAnswer, code);
  assert.equal(h.saved.commits[0].rawAnswer, safe);
  assert.doesNotMatch(JSON.stringify(h.saved.commits), /secret/);
});

for (const [before, after] of [
  ['', '.'], ['', ','], ['', '!'], ['', '?'], ['', ':'], ['', ';'], ['', ')'], ['', '))'], ['', ']'],
  ['**', '**'], ['_', '_'], ['__', '__'], ['~~', '~~'], ['[report](', ')'], ['(', ').'], ['', '&amp;'],
]) {
  test(`round 3: URL sanitation preserves surrounding GFM bytes: ${JSON.stringify([before, after])}`, () => {
    const url = 'https://files.example/report?Signature=secret';
    assert.equal(stripSignedAnswerUrls(`${before}${url}${after}`), `${before}https://files.example/report${after}`);
    const mixed = 'https://files.example/report?ref=a%20b&Signature=secret';
    assert.equal(stripSignedAnswerUrls(`${before}${mixed}${after}`), `${before}https://files.example/report?ref=a%20b${after}`);
  });
}

test('round 3: URL sanitation retains balanced URL parentheses and external punctuation', () => {
  assert.equal(stripSignedAnswerUrls('[report](https://files.example/report(2024)?Signature=secret).'),
    '[report](https://files.example/report(2024)).');
  assert.equal(stripSignedAnswerUrls('[report](https://files.example/report?Signature=secret)**bold**'),
    '[report](https://files.example/report)**bold**');
});
