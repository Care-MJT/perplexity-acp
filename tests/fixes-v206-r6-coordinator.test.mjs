import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as acp from '@agentclientprotocol/sdk';
import { createPerplexityAcpBuilder } from '../dist/acp/server.js';
import { compareAnswerTokens, normalizeAnswerTokens } from '../dist/perplexity/citations.js';

test('R6-2: HTML tag stripping never swallows prose between a comparison and a later arrow', () => {
  const tokens = normalizeAnswerTokens('Use a<b to compare values, then the cache must be flushed before shutdown -> the');
  for (const word of ['cache', 'flushed', 'shutdown']) assert.ok(tokens.includes(word), word);
  const math = normalizeAnswerTokens('If 0<p<1 then the series converges quickly and x>0');
  for (const word of ['then', 'series', 'converges', 'quickly']) assert.ok(math.includes(word), word);
  // A truncated DOM is a strict token prefix of the held answer, never equal.
  assert.equal(
    compareAnswerTokens('Use a<b to compare values, then the cache must be flushed before shutdown -> the',
      'Use a<b to compare values, then the'),
    'second_is_prefix',
  );
});

test('R6-2: real inline markup tags are still stripped', () => {
  assert.deepEqual(normalizeAnswerTokens('Line one<br>line two<br/>x<sup>2</sup> <span class="k">kept</span>'),
    ['line', 'one', 'line', 'two', 'x', '2', 'kept']);
});

test('R6-3: unknown backslash words keep their word; known math macros still project', () => {
  const tokens = normalizeAnswerTokens('Open C:\\Users\\alice\\report and escape \\n then \\alpha');
  for (const word of ['users', 'alice', 'report', 'n']) assert.ok(tokens.includes(word), word);
  assert.ok(tokens.includes('α'));
  assert.ok(!tokens.includes('alpha'));
});

test('R6-1: session/load replays the page-text label for a DOM-recovered turn', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-v206-r6-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const notice = 'Recovered from the page text; formatting and citations unavailable.';
  const history = [
    { turnId: 't1', prompt: 'Q1', answer: 'Normal answer', rawAnswer: 'Normal answer', sources: [], completion: 'sse_complete', notices: ['Some live note'] },
    { turnId: 't2', prompt: 'Q2', answer: 'Plain page text', rawAnswer: 'Plain page text', sources: [], completion: 'recovered', notices: [notice] },
  ];
  const daemon = {
    call: async (method) => {
      assert.equal(method, 'session_load');
      return {
        session: { sessionId: 's1', webUrl: null, history, modelId: 'best', thinking: 'auto', searchMode: 'search', citations: 'inline' },
        catalog: { models: [], fetchedAt: 0 },
        cwdMoved: false,
      };
    },
  };
  const chunks = [];
  const agent = createPerplexityAcpBuilder({ paths: { tempAttachmentsDir: dir }, daemon, version: '2.0.6' });
  const client = acp.client().onNotification('session/update', ({ params }) => {
    if (params.update.sessionUpdate === 'agent_message_chunk') chunks.push(params.update.content.text);
  });
  await client.connectWith(agent, async (ctx) => {
    await ctx.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
    return ctx.request('session/load', { sessionId: 's1', cwd: dir, mcpServers: [] });
  }).catch(() => {});
  const text = chunks.join('');
  assert.match(text, /Plain page text\n\n> \*\*Note\*\*: Recovered from the page text/);
  // Non-recovered turns replay unchanged (live notices are not re-shown on reload).
  assert.doesNotMatch(text, /Some live note/);
});

test('Neon R6 nit: subscripted TeX commands project like their rendered glyphs', () => {
  assert.deepEqual(normalizeAnswerTokens('\\alpha_1 and \\theta_{0}'), normalizeAnswerTokens('α1 and θ0'));
  assert.deepEqual(normalizeAnswerTokens('\\frac_x'), normalizeAnswerTokens('x'));
});
