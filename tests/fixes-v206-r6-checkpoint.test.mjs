import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { PerplexityClient, stripSignedAnswerUrls } from '../dist/perplexity/client.js';
import { MAX_CHECKPOINT_BYTES, StateStore, serializeSafeCheckpoint } from '../dist/store/database.js';
import { AdapterError } from '../dist/types/errors.js';

const THREAD = 'https://www.perplexity.ai/search/mock-r6-thread';
const model = {
  id: 'best',
  label: 'Best',
  thinking: { toggleable: false, defaultOn: false, basePreference: null, reasoningPreference: null },
};
const snapshot = (answer = '', busy = false, answerCount = answer ? 1 : 0) => ({
  busy,
  answerCount,
  lastAnswer: answer,
  answers: answer ? [answer] : [],
  lastAnswerLegacy: answer,
  answersLegacy: answer ? [answer] : [],
});
const frame = (data) => ({ kind: 'sse_frame', data });

async function drive(t, operation) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let settled = false;
    const promise = operation().then(
      (value) => { settled = true; return value; },
      (error) => { settled = true; throw error; },
    );
    promise.catch(() => {});
    for (let i = 0; !settled && i < 150; i++) {
      await tick();
      t.mock.timers.tick(300);
    }
    assert.ok(settled, 'operation must finish inside its bounded timeout');
    return await promise;
  } finally {
    t.mock.timers.reset();
  }
}

function createRealStoreHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-v206-r6-checkpoint-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), { info() {}, warn() {} });
  const initialSession = {
    sessionId: 's1',
    cwd: '/mock',
    webUrl: THREAD,
    title: null,
    accountHash: 'acct',
    modelId: 'best',
    thinking: 'off',
    searchMode: 'search',
    citations: 'inline',
    pending: null,
    history: [],
    usage: { turns: 0, lastModelId: null, lastDisplayModel: null, lastCompletedAt: null },
    createdAt: 1,
    updatedAt: 1,
    lastTabAccessedAt: null,
  };
  store.saveSession(initialSession);

  const checkpointCalls = [];
  const realUpdateCheckpoint = store.updatePendingCheckpoint.bind(store);
  store.updatePendingCheckpoint = (sessionId, checkpoint, turnId) => {
    const updated = realUpdateCheckpoint(sessionId, checkpoint, turnId);
    checkpointCalls.push({
      finalMessage: checkpoint.finalMessage,
      rawLen: checkpoint.rawMarkdown.length,
      persisted: Boolean(updated?.pending?.checkpoint),
    });
    return updated;
  };

  const listeners = new Map();
  const cdp = {
    on: (name, handler) => listeners.set(name, handler),
    onDisconnect: () => {},
    send: async () => {},
  };
  const binding = (event, cdpSessionId = 'cdp1') =>
    listeners.get('Runtime.bindingCalled')?.(
      { name: '__pplxAcpEvent', payload: JSON.stringify(event) },
      cdpSessionId,
    );
  const replay = ({ frames = [], ...end }) => {
    cdp.callFunction = async (_sid, _fn, [_url, recoverId]) => {
      for (const data of frames) binding({ kind: 'recover_frame', recoverId, data });
      binding({ kind: 'recover_end', recoverId, ...end });
    };
  };
  replay({ ok: false, status: 404 });

  const client = new PerplexityClient({
    paths: {},
    cdp,
    store,
    chromium: {},
    logger: { info() {}, warn() {} },
  });
  client.bindCdpListenersOnce();
  client.ensureConnected = async () => {};
  client.ensureTabForSession = async () => ({ cdpSessionId: 'cdp1', targetId: 'target1' });
  client.checkAccount = async () => ({ signedIn: true, accountHash: 'acct' });
  client.waitForHydration = async () => {};
  client.readDomSnapshot = async () => snapshot();
  client.getModels = async () => ({ models: [model] });
  client.applyModeAndModel = async () => {};
  client.computeRewriteTarget = () => null;
  client.detectGeneratedFilesInLatestAnswer = async () => [];
  client.getCurrentUrl = async () => THREAD;
  client.tryClickStop = async () => false;
  client.navigateAndWait = async () => {};

  let opened = false;
  const emit = (raw) => {
    const listener = client.activeStreams.get('cdp1');
    if (!opened) {
      opened = true;
      listener?.({ kind: 'sse_open', streamId: 'stream1', pathname: '/rest/sse/perplexity_ask' });
    }
    listener?.({ streamId: 'stream1', pathname: '/rest/sse/perplexity_ask', ...raw });
  };

  return {
    client,
    store,
    checkpointCalls,
    replay,
    emit,
    getSession: () => store.getSession('s1'),
    submit: (signal = new AbortController().signal) =>
      client.submitAndStream(store.getSession('s1'), 'Mock prompt', [], () => {}, signal),
    cleanup: () => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeSignedOverRawUnderStrippedMarkdown(repeats = 300) {
  const secretChunk = 's'.repeat(4000);
  const parts = [];
  for (let i = 0; i < repeats; i++) {
    parts.push(`[doc-${i}](https://bucket.s3.amazonaws.com/f${i}.txt?X-Amz-Signature=${secretChunk})`);
  }
  return `Verified summary:\n${parts.join(' ')}`;
}

test('N5-3 (a): >1 MiB raw / <=1 MiB stripped final checkpoint followed by error_code clears finality and /recover refuses on 404', async (t) => {
  const h = createRealStoreHarness();
  try {
    const rawFinal = makeSignedOverRawUnderStrippedMarkdown(300);
    const stripped = stripSignedAnswerUrls(rawFinal);
    assert.ok(rawFinal.length > MAX_CHECKPOINT_BYTES, 'raw answer must exceed 1 MiB');
    assert.ok(Buffer.byteLength(stripped, 'utf8') < MAX_CHECKPOINT_BYTES / 4, 'stripped answer must be well under 1 MiB');

    const rawIntermediate = makeSignedOverRawUnderStrippedMarkdown(270);
    assert.ok(rawIntermediate.length > MAX_CHECKPOINT_BYTES, 'intermediate raw answer also exceeds 1 MiB');

    let sawPersistedFinal = false;
    h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
      beforeSubmit();
      h.emit(frame({ answer: 'Small prefix' }));
      h.emit(frame({ answer: rawIntermediate }));
      // Checkpoint must keep updating even though raw length exceeds 1 MiB.
      assert.equal(h.getSession().pending.checkpoint.rawMarkdown.includes('doc-269'), true);
      h.emit(frame({ answer: rawFinal, final_sse_message: true, backend_uuid: 'b-n5-3' }));
      sawPersistedFinal = h.getSession().pending?.checkpoint?.finalMessage === true;
      // Late upstream error_code arrives before the turn commits.
      h.emit(frame({ error_code: 'upstream_error' }));
      return true;
    };

    await assert.rejects(drive(t, () => h.submit()), (err) => err.kind === 'turn_failed');
    assert.equal(sawPersistedFinal, true, 'stripped final checkpoint was persisted before error_code');

    const persisted = h.getSession();
    assert.ok(persisted.pending, 'pending turn remains recorded');
    assert.notEqual(
      persisted.pending.checkpoint?.finalMessage,
      true,
      'stored checkpoint must not remain finalMessage:true after error_code',
    );
    assert.equal(persisted.pending.checkpoint?.finalMessage, false);
    assert.doesNotMatch(JSON.stringify(persisted.pending), /X-Amz-Signature/);

    // /recover with 404 replay and empty/unchanged DOM must refuse to commit the errored turn.
    const recovered = await drive(t, () => h.client.recoverPending(h.getSession()));
    assert.equal(recovered.recovered, false);
    assert.equal(h.getSession().history.length, 0);
    assert.ok(h.getSession().pending);
  } finally {
    h.cleanup();
  }
});

test('N5-3 / R5-10 (a2): >1 MiB raw / <=1 MiB stripped clean final keeps updating and recovers cleanly', async (t) => {
  const h = createRealStoreHarness();
  try {
    const rawFinal = makeSignedOverRawUnderStrippedMarkdown(300);
    assert.ok(rawFinal.length > MAX_CHECKPOINT_BYTES);
    assert.ok(Buffer.byteLength(stripSignedAnswerUrls(rawFinal), 'utf8') < MAX_CHECKPOINT_BYTES / 4);

    h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
      beforeSubmit();
      h.emit(frame({ answer: makeSignedOverRawUnderStrippedMarkdown(270) }));
      h.emit(frame({ answer: rawFinal, final_sse_message: true, backend_uuid: 'b-clean-raw' }));
      return true;
    };
    // Simulate disconnect right after clean final before commitTurn runs.
    h.client.collectGeneratedFiles = async () => {
      throw new AdapterError('browser_unavailable', 'Mock disconnect after clean final');
    };

    await assert.rejects(drive(t, () => h.submit()), (err) => err.kind === 'browser_unavailable');
    const persisted = h.getSession();
    assert.equal(persisted.pending.checkpoint?.finalMessage, true);
    assert.doesNotMatch(JSON.stringify(persisted.pending.checkpoint), /X-Amz-Signature/);

    h.client.collectGeneratedFiles = async () => [];
    const recovered = await drive(t, () => h.client.recoverPending(h.getSession()));
    assert.equal(recovered.recovered, true);
    assert.equal(h.getSession().history.length, 1);
    assert.equal(h.getSession().pending, null);
    assert.match(h.getSession().history[0].rawAnswer, /doc-299/);
  } finally {
    h.cleanup();
  }
});

test('R5-10 (b): multi-byte CJK answer over 1 MiB UTF-8 but under 1 MiB UTF-16 drops once without repeated writes', async (t) => {
  const h = createRealStoreHarness();
  try {
    const cjk1 = '漢'.repeat(360_000); // 360k UTF-16 code units < 1 MiB, 1,080,000 UTF-8 bytes > 1 MiB
    const cjk2 = '漢'.repeat(365_000);
    const cjk3 = '漢'.repeat(370_000);
    const cjk4 = '漢'.repeat(375_000);
    assert.ok(cjk1.length < MAX_CHECKPOINT_BYTES, 'UTF-16 length must be under 1 MiB');
    assert.ok(Buffer.byteLength(cjk1, 'utf8') > MAX_CHECKPOINT_BYTES, 'UTF-8 byte length must exceed 1 MiB');

    h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
      beforeSubmit();
      h.emit(frame({ answer: 'Small prefix' }));
      assert.equal(h.checkpointCalls.length, 1);
      assert.equal(h.getSession().pending.checkpoint?.rawMarkdown, 'Small prefix');

      h.emit(frame({ answer: cjk1 }));
      assert.equal(h.checkpointCalls.length, 2, 'first oversized UTF-8 payload issues one removal write');
      assert.equal(h.checkpointCalls[1].persisted, false);
      assert.equal(h.getSession().pending.checkpoint, undefined, 'real StateStore removed stale prefix');

      // Growth windows (+5k, +10k) and elapsed time window (>2s) must not trigger repeated writes.
      h.emit(frame({ answer: cjk2 }));
      h.emit(frame({ answer: cjk3 }));
      setTimeout(() => {
        h.emit(frame({ answer: cjk4 }));
        h.emit({ kind: 'sse_close' });
      }, 2500);
      return true;
    };

    await assert.rejects(drive(t, () => h.submit()), (err) => err.kind === 'turn_failed');
    assert.equal(h.checkpointCalls.length, 2, 'no repeated removal writes across throttle windows or failure flush');
    assert.equal(h.getSession().pending.checkpoint, undefined);
  } finally {
    h.cleanup();
  }
});

test('R5-10 (b2): short ASCII answer with large sources over 1 MiB UTF-8 drops once without repeated writes', async (t) => {
  const h = createRealStoreHarness();
  try {
    const bigTitle = 'T'.repeat(3800);
    const bigUrlPad = 'u'.repeat(3800);
    const bigCitations = Array.from({ length: 160 }, (_, i) => ({
      title: `${bigTitle}-${i}`,
      url: `https://example.org/${bigUrlPad}/${i}`,
    }));
    const probe = serializeSafeCheckpoint({
      rawMarkdown: 'Short answer',
      sources: bigCitations.map((c, i) => ({ index: i + 1, title: c.title, url: c.url })),
      displayModel: null,
      finalMessage: false,
      updatedAt: 1,
    });
    assert.ok(probe.byteLength > MAX_CHECKPOINT_BYTES, 'sources-heavy payload must exceed 1 MiB');

    h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
      beforeSubmit();
      h.emit(frame({ answer: 'Short answer', citations: [{ title: 'Small', url: 'https://example.org/small' }] }));
      assert.equal(h.checkpointCalls.length, 1);
      assert.equal(h.getSession().pending.checkpoint?.rawMarkdown, 'Short answer');

      setTimeout(() => {
        h.emit(frame({ answer: 'Short answer + more', citations: bigCitations }));
        assert.equal(h.checkpointCalls.length, 2, 'single removal write when sources push JSON over 1 MiB');
        assert.equal(h.getSession().pending.checkpoint, undefined);

        // Further growth and another 2.5s window must not rewrite.
        h.emit(frame({ answer: 'Short answer + ' + 'a'.repeat(5000) }));
        setTimeout(() => {
          h.emit(frame({ answer: 'Short answer + ' + 'a'.repeat(10000) }));
          h.emit({ kind: 'sse_close' });
        }, 2500);
      }, 2500);
      return true;
    };

    await assert.rejects(drive(t, () => h.submit()), (err) => err.kind === 'turn_failed');
    assert.equal(h.checkpointCalls.length, 2, 'only initial write + single removal write');
    assert.equal(h.getSession().pending.checkpoint, undefined);
  } finally {
    h.cleanup();
  }
});

test('R5-10 (c): normal small answers persist checkpoints and commit unchanged with real StateStore', async (t) => {
  const h = createRealStoreHarness();
  try {
    h.client.typeAndSubmit = async (_id, _prompt, _signal, beforeSubmit) => {
      beforeSubmit();
      h.emit(frame({ answer: 'Normal ' }));
      assert.equal(h.getSession().pending.checkpoint?.rawMarkdown, 'Normal ');
      assert.equal(h.getSession().pending.checkpoint?.finalMessage, false);
      h.emit(frame({
        answer: 'Normal small answer [1]',
        citations: [{ title: 'Example', url: 'https://example.org/a' }],
        final_sse_message: true,
        backend_uuid: 'b-normal',
      }));
      return true;
    };

    const result = await drive(t, () => h.submit());
    assert.equal(result.done.completion, 'sse_complete');
    assert.equal(h.checkpointCalls.length, 2);
    assert.equal(h.checkpointCalls[0].persisted, true);
    assert.equal(h.checkpointCalls[1].persisted, true);
    assert.equal(h.checkpointCalls[1].finalMessage, true);
    assert.equal(h.getSession().pending, null);
    assert.equal(h.getSession().history.length, 1);
    assert.equal(h.getSession().history[0].rawAnswer, 'Normal small answer [1]');
    assert.equal(h.getSession().history[0].sources.length, 1);
  } finally {
    h.cleanup();
  }
});
