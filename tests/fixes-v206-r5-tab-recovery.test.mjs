import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { PerplexityClient } from '../dist/perplexity/client.js';

const THREAD = 'https://www.perplexity.ai/search/mock-thread';
const MARKDOWN = 'Recovered full answer after reconnect.';

function harness() {
  let session = {
    sessionId: 's0', cwd: '/mock', webUrl: THREAD, title: null, accountHash: 'acct',
    modelId: 'best', thinking: 'off', searchMode: 'search', citations: 'inline', pending: null,
    history: [], usage: { turns: 0 }, createdAt: 1, updatedAt: 1, lastTabAccessedAt: null,
  };
  const saved = { commits: [], detached: [], closed: [], reads: 0 };
  const store = {
    getSession: () => session,
    saveSession: (value) => { session = value; },
    setPending: (_id, pending) => { return session = { ...session, pending }; },
    updatePendingMeta: (_id, patch) => {
      if (!session.pending) return session;
      const { webUrl, ...meta } = patch;
      return session = { ...session, ...(webUrl !== undefined ? { webUrl } : {}), pending: { ...session.pending, ...meta } };
    },
    clearPending: () => { return session = { ...session, pending: null }; },
    commitTurn: (_id, turn, patch) => {
      saved.commits.push(turn);
      return session = { ...session, ...patch, pending: null, history: [...session.history, turn] };
    },
  };
  const listeners = new Map();
  const cdp = {
    isConnected: true,
    on: (name, handler) => listeners.set(name, handler),
    onDisconnect() {},
    send: async () => {},
    detachFromTarget: async (id) => { saved.detached.push(id); },
    closeTarget: async (id) => { saved.closed.push(id); },
    callFunction: async () => { throw new Error('Unexpected callFunction'); },
  };
  const client = new PerplexityClient({ paths: {}, cdp, store, chromium: {}, logger: { info() {}, warn() {} } });
  client.bindCdpListenersOnce();
  client.ensureConnected = async () => {};
  client.checkAccount = async () => ({ signedIn: true, accountHash: 'acct' });
  client.waitForHydration = async () => {};
  client.getCurrentUrl = async () => THREAD;
  client.readDomSnapshot = async () => {
    saved.reads++;
    return { busy: false, answerCount: 1, lastAnswer: MARKDOWN, answers: [MARKDOWN], lastAnswerLegacy: MARKDOWN, answersLegacy: [MARKDOWN] };
  };
  return {
    client, cdp, store, saved, listeners,
    binding: (event, cdpSessionId = 'cdp0') => listeners.get('Runtime.bindingCalled')({ name: '__pplxAcpEvent', payload: JSON.stringify(event) }, cdpSessionId),
    get session() { return session; },
    pending: (patch = {}) => store.setPending('s0', {
      turnId: 't1', prompt: 'Mock prompt', modelId: 'best', thinking: 'off', searchMode: 'search',
      beforeCount: 0, backendUuid: 'backend1', contextUuid: null, startedAt: 1, ...patch,
    }),
  };
}

test('F6: enforceTabPoolLimit skips tabs with an active recoverStreams entry and evicts the next oldest idle tab', async () => {
  const h = harness();
  for (let i = 0; i < 6; i++) {
    h.client.tabs.set(`s${i}`, {
      acpSessionId: `s${i}`,
      cdpSessionId: `cdp${i}`,
      targetId: `target${i}`,
      lastUsedAt: i,
      createdByAdapter: true,
    });
  }
  h.client.recoverStreams.set('rec-0', {
    cdpSessionId: 'cdp0',
    handle: () => {},
    cancel: () => {},
  });

  await h.client.enforceTabPoolLimit('s5');

  assert.equal(h.client.tabs.has('s0'), true, 'recovering oldest tab must not be evicted');
  assert.equal(h.client.tabs.has('s1'), false, 'next oldest idle tab should be evicted instead');
  assert.deepEqual(h.saved.detached, ['cdp1']);
  assert.deepEqual(h.saved.closed, ['target1']);
  assert.equal(h.client.tabs.size, 5);
});

test('F6: enforceTabPoolLimit does not evict any tab when all non-kept tabs have activeStreams or recoverStreams', async () => {
  const h = harness();
  for (let i = 0; i < 6; i++) {
    h.client.tabs.set(`s${i}`, {
      acpSessionId: `s${i}`,
      cdpSessionId: `cdp${i}`,
      targetId: `target${i}`,
      lastUsedAt: i,
      createdByAdapter: true,
    });
  }
  h.client.activeStreams.set('cdp0', () => {});
  for (let i = 1; i < 5; i++) {
    h.client.recoverStreams.set(`rec-${i}`, {
      cdpSessionId: `cdp${i}`,
      handle: () => {},
      cancel: () => {},
    });
  }

  await h.client.enforceTabPoolLimit('s5');

  assert.equal(h.client.tabs.size, 6);
  assert.deepEqual(h.saved.detached, []);
  assert.deepEqual(h.saved.closed, []);
});

test('F6: enforceTabPoolLimit protects an in-flight recoverPending tab until reconnect completes', async () => {
  const h = harness();
  h.pending();
  for (let i = 0; i < 5; i++) {
    h.client.tabs.set(`s${i}`, {
      acpSessionId: `s${i}`,
      cdpSessionId: `cdp${i}`,
      targetId: `target${i}`,
      lastUsedAt: i,
      createdByAdapter: true,
    });
  }
  h.client.ensureTabForSession = async () => h.client.tabs.get('s0');
  let activeRecoverId = null;
  h.cdp.callFunction = async (_cdpSessionId, _fn, args = []) => {
    const [, recoverId] = args;
    // Only the reconnect forwarder stays in flight; any other page call
    // (e.g. generated-file detection after commit) fails fast like an unavailable page.
    if (typeof recoverId !== 'string') throw new Error('Unexpected callFunction');
    activeRecoverId = recoverId;
    return new Promise(() => {});
  };

  const recoverPromise = h.client.recoverPending(h.session);
  await tick();
  assert.ok(activeRecoverId, 'recoverPending should have registered its recoverStreams entry');
  assert.equal(h.client.recoverStreams.size, 1);

  h.client.tabs.set('s5', {
    acpSessionId: 's5',
    cdpSessionId: 'cdp5',
    targetId: 'target5',
    lastUsedAt: 5,
    createdByAdapter: true,
  });
  await h.client.enforceTabPoolLimit('s5');

  assert.equal(h.client.tabs.has('s0'), true);
  assert.deepEqual(h.saved.detached, ['cdp1']);
  assert.deepEqual(h.saved.closed, ['target1']);

  h.binding({ kind: 'recover_frame', recoverId: activeRecoverId, data: { answer: MARKDOWN, final_sse_message: true } }, 'cdp0');
  h.binding({ kind: 'recover_end', recoverId: activeRecoverId, ok: true }, 'cdp0');

  const result = await recoverPromise;
  assert.equal(result.recovered, true);
  assert.equal(h.saved.commits[0].rawAnswer, MARKDOWN);
  assert.equal(h.client.recoverStreams.size, 0);
});

test('F6: releaseSessionTab immediately cancels/resolves in-flight recoverPending without stalling or affecting other tabs', async (t) => {
  const h = harness();
  h.pending();
  const tab0 = {
    acpSessionId: 's0',
    cdpSessionId: 'cdp0',
    targetId: 'target0',
    lastUsedAt: 1,
    createdByAdapter: true,
  };
  const tab1 = {
    acpSessionId: 's1',
    cdpSessionId: 'cdp1',
    targetId: 'target1',
    lastUsedAt: 2,
    createdByAdapter: false,
  };
  h.client.tabs.set('s0', tab0);
  h.client.tabs.set('s1', tab1);
  h.client.ensureTabForSession = async () => tab0;

  // Another tab has its own active recoverStreams entry that must remain untouched.
  let otherCancelled = false;
  h.client.recoverStreams.set('other-recovery', {
    cdpSessionId: 'cdp1',
    handle: () => {},
    cancel: () => { otherCancelled = true; },
  });

  let activeRecoverId = null;
  h.cdp.callFunction = async (_cdpSessionId, _fn, [_url, recoverId]) => {
    activeRecoverId = recoverId;
    // Simulate a stalled CDP reconnect that would otherwise wait 30-35 s.
    return new Promise(() => {});
  };

  // Use mocked timers without ever ticking: releaseSessionTab must resolve recoverPending
  // immediately rather than relying on the 35 s fallback timeout.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const recoverPromise = h.client.recoverPending(h.session);
    await tick();
    assert.ok(activeRecoverId);
    assert.equal(h.client.recoverStreams.has(activeRecoverId), true);

    await h.client.releaseSessionTab('s0');
    const result = await recoverPromise;

    assert.equal(result.recovered, false);
    assert.ok(h.session.pending, 'cancelled recovery must keep pending turn intact');
    assert.equal(h.saved.commits.length, 0);
    assert.equal(h.saved.reads, 0, 'cancelled replay must not downgrade to DOM fallback');
    assert.equal(h.client.tabs.has('s0'), false);
    assert.equal(h.client.recoverStreams.has(activeRecoverId), false);
    assert.equal(otherCancelled, false, 'recoverStreams for other cdpSessionIds must not be cancelled');
    assert.equal(h.client.recoverStreams.has('other-recovery'), true);
    assert.deepEqual(h.saved.detached, ['cdp0']);
    assert.deepEqual(h.saved.closed, ['target0']);
  } finally {
    t.mock.timers.reset();
  }
});

test('F6: releaseSessionTab cancels multiple recoverStreams entries for the same cdpSessionId', async () => {
  const h = harness();
  h.client.tabs.set('s0', {
    acpSessionId: 's0',
    cdpSessionId: 'cdp0',
    targetId: 'target0',
    lastUsedAt: 1,
    createdByAdapter: false,
  });
  const cancelled = [];
  for (const id of ['r1', 'r2']) {
    h.client.recoverStreams.set(id, {
      cdpSessionId: 'cdp0',
      handle: () => {},
      cancel: () => {
        cancelled.push(id);
        h.client.recoverStreams.delete(id);
      },
    });
  }
  h.client.recoverStreams.set('r-other', {
    cdpSessionId: 'cdp9',
    handle: () => {},
    cancel: () => { cancelled.push('r-other'); },
  });

  await h.client.releaseSessionTab('s0');

  assert.deepEqual(cancelled, ['r1', 'r2']);
  assert.equal(h.client.recoverStreams.size, 1);
  assert.equal(h.client.recoverStreams.has('r-other'), true);
  assert.deepEqual(h.saved.detached, ['cdp0']);
  assert.deepEqual(h.saved.closed, []);
});
