import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { StreamingCitationResolver, formatAnswerWithCitations } from '../dist/perplexity/citations.js';
import { SseAccumulator, buildFetchBridgeScript } from '../dist/perplexity/sse-bridge.js';

const sources = [{ index: 1, title: 'Mock source', url: 'https://example.org/source' }];
function resolve(chunks) {
  const resolver = new StreamingCitationResolver(true);
  resolver.setSources(sources);
  return chunks.map((chunk) => resolver.push(chunk)).join('') + resolver.flush();
}
const linked = '[[1]](https://example.org/source)';

for (const delimiter of ['~~~', '```', '~~~~', '````']) {
  test(`bug 6: ${delimiter} fences retain citations at every possible chunk boundary`, () => {
    const raw = `  ${delimiter}txt\n[1]\n${delimiter}\nOutside [1].`;
    const expected = raw.replace('Outside [1]', `Outside ${linked}`);
    for (let boundary = 1; boundary < raw.length; boundary++) {
      assert.equal(resolve([raw.slice(0, boundary), raw.slice(boundary)]), expected, `boundary ${boundary}`);
    }
    assert.equal(resolve([...raw]), expected);
  });
}

test('bug 6: double-backtick spans close only on a matching run, even across chunks', () => {
  const raw = 'Before [1]. ``code ` [1] more [1]`` after [1].';
  const expected = `Before ${linked}. \`\`code \` [1] more [1]\`\` after ${linked}.`;
  for (let boundary = 1; boundary < raw.length; boundary++) {
    assert.equal(resolve([raw.slice(0, boundary), raw.slice(boundary)]), expected);
  }
  assert.equal(resolve([...raw]), expected);
});

test('bug 6: shorter fence runs do not close longer fences; inline delimiters retain matching length', () => {
  const raw = '````txt\n[1]\n```\n[1]\n````\n``code ` [1]`` then [1].';
  const expected = raw.replace('then [1]', `then ${linked}`);
  assert.equal(resolve([...raw]), expected);
  const formatted = formatAnswerWithCitations(raw, sources, 'inline');
  assert.equal(formatted.slice(0, formatted.indexOf('\n\n---')), expected);
});

test('bug 6: a fence with citation-like info text and a closing run split at EOF stays literal', () => {
  assert.equal(resolve(['~~', '~ [1]\n[1]\n~~', '~']), '~~~ [1]\n[1]\n~~~');
  assert.equal(resolve(['`', '`[1]`', '` [', '1]']), '``[1]`` ' + linked);
});

test('bug 2: a read error marks the stream closed without claiming a final message', () => {
  const acc = new SseAccumulator({ bindOnFirstEvent: true });
  acc.ingest({ kind: 'sse_frame', streamId: 's', pathname: '/', data: { answer: 'Partial' } });
  acc.ingest({ kind: 'sse_read_error', streamId: 's', pathname: '/', message: 'mock reader failed' });
  assert.equal(acc.state.closed, true);
  assert.equal(acc.state.finalMessage, false);
  assert.equal(acc.state.answerText, 'Partial');
  assert.equal(acc.state.errorCode, 'sse_read_error');
});

for (const corrected of ['The answer is 43.', 'The answer is 43, with corrected supporting details.']) {
  test(`bug 8: final revision is canonical without emitting a misleading append: ${corrected}`, () => {
    const acc = new SseAccumulator({ bindOnFirstEvent: true });
    const initial = acc.ingest({ kind: 'sse_frame', streamId: 's', pathname: '/', data: { answer: 'The answer is 42.' } });
    const final = acc.ingest({ kind: 'sse_frame', streamId: 's', pathname: '/', data: { answer: corrected, final_sse_message: true } });
    assert.equal(initial.find((event) => event.type === 'answer_delta').text, 'The answer is 42.');
    assert.equal(final.filter((event) => event.type === 'answer_delta').length, 0);
    assert.equal(acc.state.answerText, corrected);
    assert.equal(acc.state.revised, true);
  });
}

test('bug 8: a final snapshot that extends the streamed answer still emits only its suffix', () => {
  const acc = new SseAccumulator({ bindOnFirstEvent: true });
  acc.ingest({ kind: 'sse_frame', streamId: 's', pathname: '/', data: { answer: 'Hello' } });
  const final = acc.ingest({ kind: 'sse_frame', streamId: 's', pathname: '/', data: { answer: 'Hello world', final_sse_message: true } });
  assert.deepEqual(final.filter((event) => event.type === 'answer_delta'), [{ type: 'answer_delta', text: ' world' }]);
  assert.equal(acc.state.revised, false);
});

for (const [initial, final] of [
  ['Answer\n', 'Answer'], [' \nAnswer', 'Answer'], ['Answer   with\nspace', 'Answer with space'],
]) {
  test(`round 2: whitespace-only final changes are not revisions: ${JSON.stringify(initial)}`, () => {
    const acc = new SseAccumulator({ bindOnFirstEvent: true });
    acc.ingest({ kind: 'sse_frame', streamId: 's', pathname: '/', data: { answer: initial } });
    acc.ingest({ kind: 'sse_frame', streamId: 's', pathname: '/', data: { answer: final, final_sse_message: true } });
    assert.equal(acc.state.answerText, final);
    assert.equal(acc.state.revised, false);
  });
}

test('round 2: stray inline delimiters reset at newline and do not disable following fences', () => {
  const raw = 'A stray ` opener\nOutside [1].\n```txt\nInside [1]\n```\nAfter [1].';
  const expected = raw.replace('Outside [1]', `Outside ${linked}`).replace('After [1]', `After ${linked}`);
  for (let boundary = 1; boundary < raw.length; boundary++) {
    assert.equal(resolve([raw.slice(0, boundary), raw.slice(boundary)]), expected);
  }
  assert.equal(resolve([...raw]), expected);
  assert.match(formatAnswerWithCitations('A stray ` opener [1]', sources, 'inline'), /opener \[\[1\]\]/);
});

for (const completion of ['final snapshot', 'done marker', 'close']) {
  test(`round 3: SSE revision compares the final against emitted deltas after a whitespace snapshot gap (${completion})`, () => {
    const accumulator = new SseAccumulator({ bindOnFirstEvent: true });
    const events = [];
    for (const data of [
      { answer: 'Hello  world' },
      { answer: 'Hello world, and more' },
      { answer: 'Hello world, and more!', ...(completion === 'final snapshot' ? { final_sse_message: true } : {}) },
    ]) events.push(...accumulator.ingest({ kind: 'sse_frame', streamId: 's', pathname: '/', data }));
    if (completion !== 'final snapshot') accumulator.ingest({ kind: completion === 'done marker' ? 'sse_done_marker' : 'sse_close', streamId: 's', pathname: '/' });
    const emitted = events.filter((event) => event.type === 'answer_delta').map((event) => event.text).join('');
    assert.equal(emitted, 'Hello  world!');
    assert.equal(accumulator.state.streamedText, emitted);
    assert.equal(accumulator.state.answerText, 'Hello world, and more!');
    assert.equal(accumulator.state.revised, true, 'the missing middle requires a canonical final correction');
  });
}

test('round 3: SSE whitespace snapshot gap remains appendable if no later delta skips ahead', () => {
  const accumulator = new SseAccumulator({ bindOnFirstEvent: true });
  accumulator.ingest({ kind: 'sse_frame', streamId: 's', pathname: '/', data: { answer: 'Hello  world' } });
  const final = accumulator.ingest({ kind: 'sse_frame', streamId: 's', pathname: '/', data: { answer: 'Hello world, and more', final_sse_message: true } });
  assert.equal(accumulator.state.streamedText, 'Hello  world');
  assert.equal(accumulator.state.answerText, 'Hello world, and more');
  assert.equal(accumulator.state.revised, false);
  assert.equal(final.filter((event) => event.type === 'answer_delta').length, 0);
});

for (const marker of ['```', '~~~']) {
  test(`round 2: ${marker} closing fences allow CRLF, including split CR/LF chunks`, () => {
    const raw = `${marker}txt\r\nInside [1]\r\n${marker}\r\nOutside [1].`;
    const expected = raw.replace('Outside [1]', `Outside ${linked}`);
    for (let boundary = 1; boundary < raw.length; boundary++) {
      assert.equal(resolve([raw.slice(0, boundary), raw.slice(boundary)]), expected);
    }
    assert.equal(resolve([...raw]), expected);
    assert.equal(formatAnswerWithCitations(raw, sources, 'inline').split('\n\n---')[0], expected);
  });
}

test('hardening: the SSE observer bounds an unterminated frame and cancels/releases its reader', async () => {
  const events = [];
  const finished = Promise.withResolvers();
  let cancelled = false;
  let released = false;
  const reader = {
    read: async () => ({ value: new TextEncoder().encode('x'.repeat(8 * 1024 * 1024 + 1)), done: false }),
    cancel: async () => { cancelled = true; }, releaseLock: () => { released = true; },
  };
  const uiBranch = new ReadableStream({ start(controller) { controller.close(); } });
  const window = {
    location: { origin: 'https://www.perplexity.ai' },
    __pplxAcpEvent: (payload) => {
      const event = JSON.parse(payload); events.push(event);
      if (event.kind === 'sse_close') finished.resolve();
    },
    fetch: async () => ({ ok: true, status: 200, statusText: 'OK', headers: new Headers(), body: { tee: () => [uiBranch, { getReader: () => reader }] } }),
  };
  vm.runInNewContext(buildFetchBridgeScript(), { window, URL, Response, TextDecoder });
  await window.fetch('/rest/sse/perplexity_ask');
  await finished.promise;
  assert.equal(events.find((event) => event.kind === 'sse_read_error').message, 'SSE frame exceeds the 8 MB limit');
  assert.equal(cancelled, true);
  assert.equal(released, true);
});

test('hardening: the canonical answer buffer has an explicit limit and does not claim success on overflow', () => {
  const acc = new SseAccumulator({ bindOnFirstEvent: true });
  acc.ingest({ kind: 'sse_frame', streamId: 's', pathname: '/', data: { answer: 'x'.repeat(32 * 1024 * 1024 + 1), final_sse_message: true } });
  assert.equal(acc.state.errorCode, 'answer_too_large');
  assert.equal(acc.state.finalMessage, false);
  assert.equal(acc.state.closed, true);
  assert.equal(acc.state.answerText, '');
});
