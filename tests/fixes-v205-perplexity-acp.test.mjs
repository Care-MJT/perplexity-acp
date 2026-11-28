import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import * as acp from '@agentclientprotocol/sdk';
import { preparePromptInput } from '../dist/acp/attachments.js';
import { createPerplexityAcpBuilder } from '../dist/acp/server.js';
import { SseAccumulator } from '../dist/perplexity/sse-bridge.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-v205-mock-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

const resourceLink = (file) => ({ type: 'resource_link', uri: pathToFileURL(file).href, name: path.basename(file), mimeType: 'text/plain' });

test('bug 7: oversized resource_link is rejected by stat before readFileSync and cleans earlier attachments', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'large.txt');
  fs.closeSync(fs.openSync(file, 'w'));
  fs.truncateSync(file, 25 * 1024 * 1024 + 1);
  const temp = path.join(dir, 'temp');
  const originalRead = fs.readFileSync;
  let readOversized = false;
  t.mock.method(fs, 'readFileSync', function(target, ...args) {
    if (target === file) { readOversized = true; assert.fail('must stat before reading oversized resource'); }
    return originalRead.call(this, target, ...args);
  });
  assert.throws(() => preparePromptInput([
    { type: 'image', data: Buffer.from('fixture').toString('base64'), mimeType: 'image/png' },
    resourceLink(file),
  ], temp), (err) => err.kind === 'invalid_request' && /25 MB/.test(err.message));
  assert.equal(readOversized, false);
  assert.deepEqual(fs.readdirSync(temp), []);
});

test('bug 7: unreadable and non-file resource links retain the text fallback; readable files upload normally', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'small.txt');
  fs.writeFileSync(file, 'mock attachment');
  const prepared = preparePromptInput([
    resourceLink(file), resourceLink(path.join(dir, 'missing.txt')), resourceLink(dir),
    { type: 'resource_link', uri: 'https://example.org/resource', name: 'Remote' },
  ], path.join(dir, 'temp'));
  assert.equal(prepared.attachments.length, 1);
  assert.equal(fs.readFileSync(prepared.attachments[0].tempPath, 'utf8'), 'mock attachment');
  assert.match(prepared.promptText, /missing\.txt/);
  assert.match(prepared.promptText, /Referenced resource: Remote/);
  prepared.cleanup();
});

test('bug 7: attachment validation errors are rethrown rather than silently dropping the resource', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'small.txt');
  fs.writeFileSync(file, 'mock attachment');
  const originalRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function(target, ...args) {
    // Simulate a file that grew after stat; the post-read check must still propagate.
    if (target === file) return Buffer.alloc(25 * 1024 * 1024 + 1);
    return originalRead.call(this, target, ...args);
  });
  assert.throws(() => preparePromptInput([resourceLink(file)], path.join(dir, 'temp')), (err) => err.kind === 'invalid_request');
});

test('hardening: temp-file write failures propagate instead of falling back to a resource reference', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'small.txt');
  fs.writeFileSync(file, 'mock attachment');
  t.mock.method(fs, 'writeFileSync', () => { throw new Error('mock disk failure'); });
  assert.throws(() => preparePromptInput([resourceLink(file)], path.join(dir, 'temp')), /mock disk failure/);
});

test('hardening: oversized embedded base64 is rejected before decoding or writing an attachment', (t) => {
  const dir = tempDir(t);
  const data = 'A'.repeat(Math.ceil(25 * 1024 * 1024 / 3) * 4 + 4);
  for (const block of [
    { type: 'image', data, mimeType: 'image/png' },
    { type: 'resource', resource: { uri: 'file:///mock.bin', blob: data } },
  ]) {
    assert.throws(() => preparePromptInput([block], path.join(dir, 'temp')), (err) => err.kind === 'invalid_request');
  }
  assert.equal(fs.existsSync(path.join(dir, 'temp')), false);
});

function response(answer, extra = {}) {
  return { session: { citations: 'off' }, done: {
    type: 'done', answer, rawAnswer: answer, revised: false, sources: [], webUrl: null,
    displayModel: null, substituted: false, completion: 'sse_complete', notices: [],
    backendUuid: null, contextUuid: null, ...extra,
  } };
}

async function runPrompt(t, daemon, onUpdate = () => {}) {
  const dir = tempDir(t);
  const agent = createPerplexityAcpBuilder({ paths: { tempAttachmentsDir: dir }, daemon, version: 'test' });
  const client = acp.client().onNotification('session/update', ({ params }) => onUpdate(params.update));
  return client.connectWith(agent, async (context) => {
    await context.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
    return context.request('session/prompt', { sessionId: 's1', prompt: [{ type: 'text', text: 'Mock prompt' }] });
  });
}

for (const final of ['The answer is 43.', 'The answer is 43 with more details.']) {
  test(`bug 8: ACP appends a labelled canonical correction after a revised final answer: ${final}`, async (t) => {
    const updates = [];
    const daemon = { call: async (_method, _params, { onEvent }) => {
      onEvent({ type: 'answer_delta', text: 'The answer is 42.' });
      return response(final, { revised: true });
    } };
    const res = await runPrompt(t, daemon, (update) => updates.push(update));
    const text = updates.filter((update) => update.sessionUpdate === 'agent_message_chunk').map((update) => update.content.text).join('');
    assert.equal(res.stopReason, 'end_turn');
    assert.equal(text, `The answer is 42.\n\n---\n**Corrected final answer**\n\n${final}`);
  });
}

for (const emittedSuffix of [false, true]) {
  test(`bug 8: ACP preserves append-only final answers without correction (suffix streamed: ${emittedSuffix})`, async (t) => {
    const updates = [];
    const daemon = { call: async (_method, _params, { onEvent }) => {
      onEvent({ type: 'answer_delta', text: 'Hello' });
      if (emittedSuffix) onEvent({ type: 'answer_delta', text: ' world' });
      return response('Hello world');
    } };
    await runPrompt(t, daemon, (update) => updates.push(update));
    assert.equal(updates.map((update) => update.content.text).join(''), 'Hello world');
  });
}

for (const [streamed, final, expected] of [
  ['Paris is the capital of France.\n', 'Paris is the capital of France.', 'Paris is the capital of France.\n'],
  [' \nParis is the capital of France.', 'Paris is the capital of France.', ' \nParis is the capital of France.'],
  [' \nHello   world\n', 'Hello world with details.', ' \nHello   world\nwith details.'],
]) {
  test(`round 2: ACP avoids duplicate finals and finds whitespace-normalized tails: ${JSON.stringify(streamed)}`, async (t) => {
    const updates = [];
    const daemon = { call: async (_method, _params, { onEvent }) => {
      onEvent({ type: 'answer_delta', text: streamed });
      return response(final);
    } };
    await runPrompt(t, daemon, (update) => updates.push(update));
    assert.equal(updates.map((update) => update.content.text).join(''), expected);
  });
}

test('round 2: ACP never appends a corrected answer on a cancelled turn', async (t) => {
  const updates = [];
  const daemon = { call: async (_method, _params, { onEvent }) => {
    onEvent({ type: 'answer_delta', text: 'Partial answer\n' });
    return response('Different final text', { cancelled: true, revised: true });
  } };
  const result = await runPrompt(t, daemon, (update) => updates.push(update));
  assert.equal(result.stopReason, 'cancelled');
  assert.equal(updates.map((update) => update.content.text).join(''), 'Partial answer\n');
});

for (const [streamed, final] of [
  ['Truncated SSE text', 'A fuller canonical DOM answer'],
  ['Hello world, and more!', 'Hello world!'],
  ['Download https://files.example/report?Signature=secret', 'Download https://files.example/report'],
]) {
  test(`round 3: ACP corrects unreconciled finals even without a revision flag: ${JSON.stringify(streamed)}`, async (t) => {
    const updates = [];
    const daemon = { call: async (_method, _params, { onEvent }) => {
      onEvent({ type: 'answer_delta', text: streamed });
      return response(final);
    } };
    await runPrompt(t, daemon, (update) => updates.push(update));
    assert.equal(updates.map((update) => update.content.text).join(''),
      `${streamed}\n\n---\n**Corrected final answer**\n\n${final}`);
  });
}

for (const [streamed, final, expected] of [
  ['Hello\n', 'Hello\nworld', 'Hello\nworld'],
  ['Hello  world\n', 'Hello world\nwith details', 'Hello  world\nwith details'],
  ['Hello ', 'Hello world', 'Hello world'],
  ['```js\nconst answer = 42;\n', '```js\nconst answer = 42;\nconsole.log(answer);\n```', '```js\nconst answer = 42;\nconsole.log(answer);\n```'],
  ['```js\nconst  answer = 42;\n', '```js\nconst answer = 42;\nconsole.log(answer);\n```', '```js\nconst  answer = 42;\nconsole.log(answer);\n```'],
  ['```py\nif ready:\n ', '```py\nif ready:\n    run()\n```', '```py\nif ready:\n    run()\n```'],
  ['```py\nif  ready:\n', '```py\nif ready:\n    run()\n```', '```py\nif  ready:\n    run()\n```'],
  ['```py\nif  ready:\n ', '```py\nif ready:\n    run()\n```', '```py\nif  ready:\n    run()\n```'],
]) {
  test(`round 3: ACP tail does not repeat streamed whitespace: ${JSON.stringify(streamed)}`, async (t) => {
    const updates = [];
    const daemon = { call: async (_method, _params, { onEvent }) => {
      onEvent({ type: 'answer_delta', text: streamed });
      return response(final);
    } };
    await runPrompt(t, daemon, (update) => updates.push(update));
    assert.equal(updates.map((update) => update.content.text).join(''), expected);
  });
}

for (const suffix of ['', '!']) {
  test(`round 3: ACP recovers a whitespace-normalized snapshot gap (later suffix: ${JSON.stringify(suffix)})`, async (t) => {
    const updates = [];
    const daemon = { call: async (_method, _params, { onEvent }) => {
      const accumulator = new SseAccumulator({ bindOnFirstEvent: true });
      for (const data of [
        { answer: 'Hello  world' },
        { answer: 'Hello world, and more' },
        { answer: `Hello world, and more${suffix}`, final_sse_message: true },
      ]) {
        for (const event of accumulator.ingest({ kind: 'sse_frame', streamId: 's', pathname: '/', data })) onEvent(event);
      }
      return response(accumulator.state.answerText, { revised: accumulator.state.revised });
    } };
    await runPrompt(t, daemon, (update) => updates.push(update));
    assert.equal(updates.map((update) => update.content.text).join(''), suffix ?
      'Hello  world!\n\n---\n**Corrected final answer**\n\nHello world, and more!' : 'Hello  world, and more');
  });
}

test('bug 9: rejected thought/status/answer notifications are caught and stop later forwarding', async (t) => {
  for (const firstType of ['thought_delta', 'status', 'answer_delta']) {
    let attempts = 0;
    const notifyMock = t.mock.method(acp.AgentContext.prototype, 'notify', async () => {
      attempts++; throw new Error('mock ACP connection closed');
    });
    const daemon = { call: async (_method, _params, { onEvent }) => {
      onEvent(firstType === 'status' ? { type: firstType, message: 'Mock status' } : { type: firstType, text: 'Mock text' });
      await tick();
      onEvent({ type: 'thought_delta', text: 'Later thought' });
      onEvent({ type: 'status', message: 'Later status' });
      onEvent({ type: 'answer_delta', text: 'Later answer' });
      return response('Later answer');
    } };
    await runPrompt(t, daemon);
    await tick();
    assert.equal(attempts, 1, firstType);
    notifyMock.mock.restore();
  }
});

test('bug 9: closing the ACP connection stops forwarding while the daemon finishes', async (t) => {
  const dir = tempDir(t);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const completed = Promise.withResolvers();
  let updates = 0;
  const daemon = { call: async (_method, _params, { onEvent }) => {
    entered.resolve();
    await finish.promise;
    onEvent({ type: 'thought_delta', text: 'Thought after close' });
    onEvent({ type: 'status', message: 'Status after close' });
    onEvent({ type: 'answer_delta', text: 'Answer after close' });
    completed.resolve();
    return response('Answer after close');
  } };
  const agent = createPerplexityAcpBuilder({ paths: { tempAttachmentsDir: dir }, daemon, version: 'test' });
  const connection = acp.client().onNotification('session/update', () => { updates++; }).connect(agent);
  t.after(() => connection.close());
  await connection.agent.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
  const request = connection.agent.request('session/prompt', { sessionId: 's1', prompt: [{ type: 'text', text: 'Mock' }] });
  const rejected = assert.rejects(request);
  await entered.promise;
  connection.close();
  finish.resolve();
  await Promise.all([rejected, completed.promise]);
  await tick();
  assert.equal(updates, 0);
});
