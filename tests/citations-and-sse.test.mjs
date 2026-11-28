import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  answersRoughlyMatch,
  formatAnswerWithCitations,
  formatGeneratedFilesCallout,
  promptsMatch,
  StreamingCitationResolver,
} from '../dist/perplexity/citations.js';
import {
  evaluateThreadSync,
  isAllowedGeneratedFileDownloadUrl,
  reconcileHistoryWithDom,
  resolveUniqueDownloadPath,
  sanitizeDownloadFilename,
  stripSignedFileUrls,
  stripSignedSourceUrls,
} from '../dist/perplexity/client.js';
import { isAllowedPerplexityUrl, isNewChatUrl } from '../dist/perplexity/selectors.js';
import {
  buildFetchBridgeScript,
  extractGeneratedFilesFromFrame,
  extractGeneratedFilesFromMarkdown,
  mergeGeneratedFiles,
  SseAccumulator,
} from '../dist/perplexity/sse-bridge.js';

test('formatAnswerWithCitations resolves inline markers while skipping code blocks and inline code', () => {
  const raw = [
    'Node 22 ships built-in SQLite [1] and native WebSocket [2].',
    '',
    '```ts',
    'const arr = [1, 2];',
    'console.log(arr[1]); // [2] inside fence must stay untouched',
    '```',
    '',
    'Inline code `items[1]` stays intact, and existing [link](https://example.org) stays intact [1].',
  ].join('\n');

  const sources = [
    { index: 1, url: 'https://nodejs.org/api/sqlite.html', title: 'Node.js SQLite' },
    { index: 2, url: 'https://nodejs.org/api/globals.html#websocket', title: 'Node.js WebSocket' },
    { index: 3, url: 'javascript:alert(1)', title: 'Bad URL' },
  ];

  const inline = formatAnswerWithCitations(raw, sources, 'inline');
  assert.match(inline, /\[\[1\]\]\(https:\/\/nodejs\.org\/api\/sqlite\.html\)/);
  assert.match(inline, /\[\[2\]\]\(https:\/\/nodejs\.org\/api\/globals\.html#websocket\)/);
  assert.match(inline, /console\.log\(arr\[1\]\); \/\/ \[2\] inside fence must stay untouched/);
  assert.match(inline, /`items\[1\]`/);
  assert.match(inline, /\*\*Sources\*\*\n1\. \[Node\.js SQLite\]\(https:\/\/nodejs\.org\/api\/sqlite\.html\)\n2\. \[Node\.js WebSocket\]\(https:\/\/nodejs\.org\/api\/globals\.html#websocket\)/);
  assert.doesNotMatch(inline, /javascript:/);

  const footerOnly = formatAnswerWithCitations(raw, sources, 'footer');
  assert.doesNotMatch(footerOnly, /\[\[1\]\]\(/);
  assert.match(footerOnly, /\*\*Sources\*\*/);

  const off = formatAnswerWithCitations(raw, sources, 'off');
  assert.equal(off, raw.trim());
});

test('promptsMatch handles Lexical URL linkification, GitHub #N expansion, and CRLF', () => {
  assert.equal(promptsMatch('Check https://example.com/a', 'Check [https://example.com/a](https://example.com/a)'), true);
  assert.equal(promptsMatch('Fix #42 soon', 'Fix acme/repo#42 soon'), true);
  assert.equal(promptsMatch('Line 1\nLine 2', 'Line 1\r\nLine 2'), true);
  assert.equal(promptsMatch('Hello world', 'Completely different'), false);
});

test('SseAccumulator emits incremental thought, source, meta, and answer deltas without duplicates', () => {
  const acc = new SseAccumulator({ bindOnFirstEvent: true });

  const openEvents = acc.ingest({
    kind: 'sse_open',
    streamId: 's1',
    pathname: '/rest/sse/perplexity_ask',
    requestModelPreference: 'claude_sonnet_thinking',
  });
  assert.equal(openEvents.length, 0);
  assert.equal(acc.state.requestModelPreference, 'claude_sonnet_thinking');

  const f1 = acc.ingest({
    kind: 'sse_frame',
    streamId: 's1',
    pathname: '/rest/sse/perplexity_ask',
    data: {
      backend_uuid: 'uuid-123',
      context_uuid: 'ctx-456',
      display_model: 'claude_sonnet_thinking',
      blocks: [
        {
          intended_usage: 'pro_search_steps',
          steps: [{ web_search_queries: ['perplexity acp protocol'] }],
        },
        {
          intended_usage: 'web_results',
          web_results: [{ url: 'https://agentclientprotocol.com', name: 'ACP Docs' }],
        },
        {
          intended_usage: 'workflow_root',
          diff_block: {
            patches: [
              { op: 'add', path: '/steps/0/items/0/payload/text_payload/text', value: 'Hello ' },
            ],
          },
        },
      ],
    },
  });

  assert.ok(f1.some((e) => e.type === 'meta' && e.backendUuid === 'uuid-123'));
  assert.ok(f1.some((e) => e.type === 'sources' && e.sources.length === 1));
  assert.ok(f1.some((e) => e.type === 'thought_delta' && e.text.includes('perplexity acp protocol')));
  assert.ok(f1.some((e) => e.type === 'answer_delta' && e.text === 'Hello '));

  const f2 = acc.ingest({
    kind: 'sse_frame',
    streamId: 's1',
    pathname: '/rest/sse/perplexity_ask',
    data: {
      final_sse_message: true,
      blocks: [
        {
          intended_usage: 'workflow_root',
          workflow_block: {
            status: 'WORKFLOW_COMPLETED',
            steps: [
              {
                items: [
                  {
                    type: 'WORKFLOW_ITEM_TEXT',
                    variant: 'thinking',
                    payload: { text_payload: { variant: 'thinking', text: 'Checking ACP spec.' } },
                  },
                  {
                    type: 'WORKFLOW_ITEM_TEXT',
                    variant: 'answer',
                    payload: { text_payload: { variant: 'answer', text: 'Hello world [1]!' } },
                  },
                ],
              },
            ],
          },
        },
      ],
    },
  });

  const deltas = f2.filter((e) => e.type === 'answer_delta');
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0].text, 'world [1]!');
  assert.ok(f2.some((e) => e.type === 'thought_delta' && e.text.includes('Checking ACP spec.')));
  assert.equal(acc.state.finalMessage, true);
  assert.equal(acc.state.answerText, 'Hello world [1]!');
});

test('SseAccumulator preserves Chunk 1 from step-wrapped diff_block.patches before string-append chunks', () => {
  const acc = new SseAccumulator({ bindOnFirstEvent: true });
  const c1 = acc.ingest({
    kind: 'sse_frame',
    streamId: 's2',
    pathname: '/rest/sse/perplexity_ask',
    data: {
      blocks: [
        {
          intended_usage: 'workflow_root',
          diff_block: {
            patches: [
              {
                op: 'add',
                path: '/steps/0',
                value: {
                  items: [
                    {
                      type: 'WORKFLOW_ITEM_TEXT',
                      variant: 'answer',
                      payload: { text_payload: { variant: 'answer', text: 'Node.js provides ac' } },
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    },
  });
  const c2 = acc.ingest({
    kind: 'sse_frame',
    streamId: 's2',
    pathname: '/rest/sse/perplexity_ask',
    data: {
      blocks: [
        {
          intended_usage: 'workflow_root',
          diff_block: {
            patches: [
              { op: 'add', path: '/steps/0/items/0/payload/text_payload/text', value: 'cess to SQLite.' },
            ],
          },
        },
      ],
    },
  });
  const streamed = [...c1, ...c2].filter((e) => e.type === 'answer_delta').map((e) => e.text).join('');
  assert.equal(streamed, 'Node.js provides access to SQLite.');
  assert.equal(acc.state.answerText, 'Node.js provides access to SQLite.');
});

test('SseAccumulator replays real Perplexity chunks[] streaming with replace .../text + trailing chunks/K and separate thinking item without drops or duplicates', () => {
  const acc = new SseAccumulator({ bindOnFirstEvent: true });

  // Frame 1: Thinking step at /steps/0/items/0 starts with empty text and chunks: ['Let me ']
  const t1 = acc.ingest({
    kind: 'sse_frame',
    streamId: 's-live',
    pathname: '/rest/sse/perplexity_ask',
    data: {
      blocks: [
        {
          intended_usage: 'workflow_root',
          diff_block: {
            patches: [
              {
                op: 'add',
                path: '/steps/0',
                value: {
                  items: [
                    {
                      type: 'WORKFLOW_ITEM_TEXT',
                      payload: { text_payload: { variant: 'thinking', text: '', chunks: ['Let me '] } },
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    },
  });

  // Frame 2: Thinking chunk 1 arrives via diff_block.patches (must NOT leak into answer!)
  const t2 = acc.ingest({
    kind: 'sse_frame',
    streamId: 's-live',
    pathname: '/rest/sse/perplexity_ask',
    data: {
      blocks: [
        {
          intended_usage: 'workflow_root',
          diff_block: {
            patches: [
              { op: 'replace', path: '/steps/0/items/0/payload/text_payload/text', value: 'Let me check.' },
              { op: 'add', path: '/steps/0/items/0/payload/text_payload/chunks/1', value: 'check.' },
            ],
          },
        },
      ],
    },
  });

  // Frame 3: Answer step at /steps/1/items/0 starts with empty text and chunks: ['Alp']
  const a1 = acc.ingest({
    kind: 'sse_frame',
    streamId: 's-live',
    pathname: '/rest/sse/perplexity_ask',
    data: {
      blocks: [
        {
          intended_usage: 'workflow_root',
          diff_block: {
            patches: [
              {
                op: 'add',
                path: '/steps/1',
                value: {
                  items: [
                    {
                      type: 'WORKFLOW_ITEM_TEXT',
                      payload: { text_payload: { variant: 'answer', text: '', chunks: ['Alp'] } },
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    },
  });

  // Frame 4: Answer chunk 1 appends 'ha Beta G'
  const a2 = acc.ingest({
    kind: 'sse_frame',
    streamId: 's-live',
    pathname: '/rest/sse/perplexity_ask',
    data: {
      blocks: [
        {
          intended_usage: 'workflow_root',
          diff_block: {
            patches: [
              { op: 'add', path: '/steps/1/items/0/payload/text_payload/chunks/1', value: 'ha Beta G' },
            ],
          },
        },
      ],
    },
  });

  // Frame 5: Final patch sends replace .../text BEFORE add .../chunks/2 in the same frame
  const a3 = acc.ingest({
    kind: 'sse_frame',
    streamId: 's-live',
    pathname: '/rest/sse/perplexity_ask',
    data: {
      final_sse_message: true,
      blocks: [
        {
          intended_usage: 'workflow_root',
          diff_block: {
            patches: [
              { op: 'replace', path: '/steps/1/items/0/payload/text_payload/text', value: 'Alpha Beta Gamma' },
              { op: 'add', path: '/steps/1/items/0/payload/text_payload/chunks/2', value: 'amma' },
            ],
          },
        },
      ],
    },
  });

  const all = [...t1, ...t2, ...a1, ...a2, ...a3];
  const streamedThoughts = all.filter((e) => e.type === 'thought_delta').map((e) => e.text).join('');
  const streamedAnswer = all.filter((e) => e.type === 'answer_delta').map((e) => e.text).join('');

  assert.equal(streamedThoughts, 'Let me check.');
  assert.equal(streamedAnswer, 'Alpha Beta Gamma');
  assert.equal(acc.state.answerText, 'Alpha Beta Gamma');
  assert.equal(acc.state.finalMessage, true);
});

test('SseAccumulator records HTTP 429 / 401 and ignores foreign streamIds', () => {
  const acc = new SseAccumulator({ bindOnFirstEvent: true });
  acc.ingest({ kind: 'sse_open', streamId: 'mine', pathname: '/rest/sse/perplexity_ask' });
  acc.ingest({
    kind: 'sse_frame',
    streamId: 'other',
    pathname: '/rest/sse/perplexity_ask',
    data: { answer: 'should be ignored' },
  });
  assert.equal(acc.state.answerText, '');

  acc.ingest({ kind: 'sse_http_error', streamId: 'mine', pathname: '/rest/sse/perplexity_ask', status: 429 });
  assert.equal(acc.state.httpStatus, 429);
  assert.equal(acc.state.closed, true);
});

test('buildFetchBridgeScript uses pure W3C fetch without webpack/minified bundle coupling', () => {
  const script = buildFetchBridgeScript();
  assert.match(script, /window\.fetch/);
  assert.match(script, /response\.body\.tee/);
  assert.doesNotMatch(script, /pplx-stream__/);
  assert.doesNotMatch(script, /platform-core__/);
  assert.doesNotMatch(script, /client\.kn/);
  assert.doesNotMatch(script, /module\.E\.SSE/);
});

test('route guards accept modern /session and classic /search URLs while rejecting foreign origins', () => {
  assert.equal(isNewChatUrl('https://www.perplexity.ai/'), true);
  assert.equal(isAllowedPerplexityUrl('https://www.perplexity.ai/'), true);
  assert.equal(isAllowedPerplexityUrl('https://www.perplexity.ai/session/abc12345-def6-7890'), true);
  assert.equal(isAllowedPerplexityUrl('https://www.perplexity.ai/search/what-is-acp-12345'), true);
  assert.equal(isAllowedPerplexityUrl('https://www.perplexity.ai/search/new/abc12345'), true);
  assert.equal(isAllowedPerplexityUrl('https://www.perplexity.ai/settings/account'), false);
  assert.equal(isAllowedPerplexityUrl('https://evil.example.com/session/abc12345'), false);
});

test('evaluateThreadSync and reconcileHistoryWithDom tolerate DOM virtualization while catching real divergence', () => {
  const mkTurn = (i, rawAnswer) => ({
    turnId: `t-${i}`,
    prompt: `Question ${i}`,
    answer: `${rawAnswer}\n\n---\n**Sources**\n1. [Example](https://example.com)`,
    rawAnswer,
    modelId: 'pplx_pro',
    thinking: 'on',
    searchMode: 'search',
    createdAt: i * 1000,
    completedAt: i * 1000 + 500,
  });

  const history = [
    mkTurn(1, 'First answer about **Node 22** built-in SQLite.'),
    mkTurn(2, 'Second answer about persistent CDP sockets.'),
    mkTurn(
      3,
      '## Final Summary\n\nThe **Anthropic RSI** architecture combines `eval` loops with automated tool verification [1].',
    ),
  ];

  // Virtualized DOM: only the last 1 answer is mounted, and DOM innerText strips Markdown/citations
  const virtualizedDom = {
    answerCount: 1,
    lastAnswer:
      'Final Summary\nThe Anthropic RSI architecture combines eval loops with automated tool verification.',
    answers: [
      'Final Summary\nThe Anthropic RSI architecture combines eval loops with automated tool verification.',
    ],
  };

  assert.equal(answersRoughlyMatch(virtualizedDom.lastAnswer, history[2].rawAnswer), true);

  const okVirtualized = evaluateThreadSync(
    'https://www.perplexity.ai/search/demo-thread-123',
    virtualizedDom,
    history,
  );
  assert.equal(okVirtualized.ok, true);
  assert.equal(okVirtualized.reason, 'virtualized_tail_match');

  // Reconciling a virtualized DOM must preserve all 3 local turns instead of truncating to 1
  const preserved = reconcileHistoryWithDom(virtualizedDom.answers, history, {
    modelId: 'pplx_pro',
    thinking: 'on',
    searchMode: 'search',
    now: 9999,
  });
  assert.equal(preserved.length, 3);
  assert.equal(preserved[0].turnId, 't-1');
  assert.equal(preserved[2].turnId, 't-3');

  // Genuine external browser turn (4 > 3) MUST still trigger chat_diverged
  const divergedNewTurn = evaluateThreadSync(
    'https://www.perplexity.ai/search/demo-thread-123',
    { answerCount: 4, lastAnswer: 'Completely new answer added in browser.' },
    history,
  );
  assert.equal(divergedNewTurn.ok, false);
  assert.equal(divergedNewTurn.reason, 'diverged');
  assert.match(divergedNewTurn.message, /\/sync/);

  // Fewer turns with mismatching tail MUST trigger chat_diverged
  const divergedMismatch = evaluateThreadSync(
    'https://www.perplexity.ai/search/demo-thread-123',
    { answerCount: 1, lastAnswer: 'Unrelated different thread content about sourdough bread.' },
    history,
  );
  assert.equal(divergedMismatch.ok, false);
  assert.equal(divergedMismatch.reason, 'diverged');
});

test('extractGeneratedFilesFromFrame / Markdown & formatGeneratedFilesCallout detect downloadable artifacts without false positives', () => {
  // Normal web search citations must NOT trigger downloadable-file detection
  const normalFrame = {
    blocks: [
      {
        web_result_block: {
          web_results: [
            { name: 'Node.js Docs', url: 'https://nodejs.org/en/docs' },
            { name: 'Report PDF Article', url: 'https://example.com/blog/report' },
          ],
        },
      },
    ],
  };
  assert.deepEqual(extractGeneratedFilesFromFrame(normalFrame), []);

  // Assistant-generated artifact/file block MUST be captured by SseAccumulator
  const acc = new SseAccumulator({ bindOnFirstEvent: true });
  acc.ingest({ kind: 'sse_open', streamId: 's-file', pathname: '/rest/sse/perplexity_ask' });
  acc.ingest({
    kind: 'sse_frame',
    streamId: 's-file',
    pathname: '/rest/sse/perplexity_ask',
    data: {
      blocks: [
        {
          intended_usage: 'artifact_block',
          generated_files: [
            {
              filename: 'YC_Summary.md',
              download_url: 'https://ppl-ai-code-interpreter-files.s3.amazonaws.com/abc/YC_Summary.md',
              mime_type: 'text/markdown',
            },
          ],
        },
      ],
    },
  });
  assert.equal(acc.state.generatedFiles.length, 1);
  assert.equal(acc.state.generatedFiles[0].filename, 'YC_Summary.md');

  // Direct Perplexity sandbox download links in Markdown are also detected
  const fromMd = extractGeneratedFilesFromMarkdown(
    'Download here: [Brief.pdf](https://ppl-ai-code-interpreter-files.s3.amazonaws.com/xyz/Brief.pdf) and normal [link](https://example.com/page).',
  );
  assert.equal(fromMd.length, 1);
  assert.equal(fromMd[0].filename, 'Brief.pdf');

  // User-uploaded attachment URLs (ppl-ai-file-upload / web/direct-files/attachments) MUST be ignored
  const userUploadFrame = {
    blocks: [
      {
        intended_usage: 'file_block',
        attachments: [
          {
            filename: 'QC-v201-Upload-Test.md',
            s3_object_url:
              'https://ppl-ai-file-upload.s3.amazonaws.com/web/direct-files/attachments/12345/abc/QC-v201-Upload-Test.md',
          },
        ],
      },
    ],
  };
  assert.deepEqual(extractGeneratedFilesFromFrame(userUploadFrame), []);
  assert.deepEqual(
    extractGeneratedFilesFromMarkdown(
      'Uploaded: [QC-v201-Upload-Test.md](https://ppl-ai-file-upload.s3.amazonaws.com/web/direct-files/attachments/12345/abc/QC-v201-Upload-Test.md?download=1)',
    ),
    [],
  );

  // Callout includes filename, clickable Perplexity web link, and Google Drive Connector tip
  const callout = formatGeneratedFilesCallout(
    acc.state.generatedFiles,
    'https://www.perplexity.ai/search/my-thread-123',
  );
  assert.match(callout, /YC_Summary\.md/);
  assert.match(callout, /https:\/\/www\.perplexity\.ai\/search\/my-thread-123/);
  assert.match(callout, /Google Drive/);
  assert.match(callout, /Settings → Connectors/);
  assert.doesNotMatch(callout, /open \[Open in Perplexity Web\]/i);
});

test('v2.0.2 extracts Perplexity DOC_FILE assets, sandbox output/ footers, merges stems, and formats 1-click saved links', () => {
  // 1. Real Perplexity workflow DOC_FILE + download_info payload
  const docAssetFrame = {
    blocks: [
      {
        intended_usage: 'workflow_root',
        workflow_block: {
          steps: [
            {
              step_title: 'Generating Markdown summary',
              assets: [
                {
                  asset_type: 'DOC_FILE',
                  doc_file: {
                    name: 'YC_Idea_Summary_and_Concerns',
                    filename: 'YC_Idea_Summary_and_Concerns.md',
                    file_size: 12011,
                    url: 'https://d2z0o16i8xm8ak.cloudfront.net/web/direct-files/docs/abc/YC_Idea_Summary_and_Concerns.md?Policy=xyz&Signature=sig',
                  },
                  download_info: [
                    {
                      filename: 'YC_Idea_Summary_and_Concerns.md',
                      size: 12011,
                      url: 'https://d2z0o16i8xm8ak.cloudfront.net/web/direct-files/docs/abc/YC_Idea_Summary_and_Concerns.md?Policy=xyz&Signature=sig',
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  };

  const acc = new SseAccumulator({ bindOnFirstEvent: true });
  acc.ingest({ kind: 'sse_open', streamId: 's-doc', pathname: '/rest/sse/perplexity_ask' });
  const events = acc.ingest({
    kind: 'sse_frame',
    streamId: 's-doc',
    pathname: '/rest/sse/perplexity_ask',
    data: docAssetFrame,
  });
  assert.ok(events.some((e) => e.type === 'thought_delta' && e.text.includes('Generating Markdown summary')));
  assert.equal(acc.state.generatedFiles.length, 1);
  assert.equal(acc.state.generatedFiles[0].filename, 'YC_Idea_Summary_and_Concerns.md');
  assert.equal(acc.state.generatedFiles[0].byteSize, 12011);
  assert.match(acc.state.generatedFiles[0].url || '', /^https:\/\/d2z0o16i8xm8ak\.cloudfront\.net\//);

  // 2. Perplexity sandbox Markdown footer ("Files are in the output folder:")
  const sandboxMd = [
    'Done! I wrote the brief.',
    '',
    'Files are in the output folder:',
    '- output/YC_Idea_Summary_and_Concerns.md',
    '- `output/metrics.csv`',
  ].join('\n');
  const fromSandbox = extractGeneratedFilesFromMarkdown(sandboxMd);
  assert.deepEqual(
    fromSandbox.map((f) => f.filename),
    ['YC_Idea_Summary_and_Concerns.md', 'metrics.csv'],
  );

  // 3. Extensionless DOM card stem merges cleanly with full filename + download metadata
  const merged = mergeGeneratedFiles(
    [{ filename: 'YC_Idea_Summary_and_Concerns' }],
    acc.state.generatedFiles,
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].filename, 'YC_Idea_Summary_and_Concerns.md');
  assert.equal(merged[0].byteSize, 12011);
  assert.ok(merged[0].url);

  // 4. Local saved file callout renders clickable absolute file link + size + clean web link
  const savedCallout = formatGeneratedFilesCallout(
    [
      {
        filename: 'YC_Idea_Summary_and_Concerns.md',
        localPath: '/Users/demo/Downloads/perplexity-acp/YC_Idea_Summary_and_Concerns.md',
        byteSize: 12011,
      },
    ],
    'https://www.perplexity.ai/search/test-123',
  );
  assert.match(
    savedCallout,
    /\[YC_Idea_Summary_and_Concerns\.md\]\(\/Users\/demo\/Downloads\/perplexity-acp\/YC_Idea_Summary_and_Concerns\.md\) \(11\.7 KB\)/,
  );
  assert.match(savedCallout, /\[Perplexity Web\]\(https:\/\/www\.perplexity\.ai\/search\/test-123\)/);
  assert.doesNotMatch(savedCallout, /open \[Open in Perplexity Web\]/i);
  assert.doesNotMatch(savedCallout, /Google Drive/);
});

test('v2.0.2 formats uploaded-attachment citations cleanly and resolves inline citations live during streaming', () => {
  const sources = [
    {
      index: 1,
      url: 'https://ppl-ai-file-upload.s3.amazonaws.com/web/direct-files/attachments/123/abc/YC_Idea.md',
      title: 'YC_Idea.md',
    },
    {
      index: 2,
      url: 'https://docs.anthropic.com/en/docs/overview',
      title: 'Anthropic Docs',
    },
  ];

  // Static formatter: [1] is uploaded attachment (not dead S3 hyperlink); [2] is clickable web link
  const formatted = formatAnswerWithCitations('From the doc [1] and public docs [2].', sources, 'inline');
  assert.match(formatted, /From the doc \[1\] and public docs \[\[2\]\]\(https:\/\/docs\.anthropic\.com\/en\/docs\/overview\)\./);
  assert.match(formatted, /1\. YC_Idea\.md \*\(uploaded attachment\)\*/);
  assert.doesNotMatch(formatted, /ppl-ai-file-upload\.s3\.amazonaws\.com/);
  assert.match(formatted, /2\. \[Anthropic Docs\]\(https:\/\/docs\.anthropic\.com\/en\/docs\/overview\)/);

  // Streaming resolver: handles split chunks, code fences, inline code, existing [[2]](...), and upload URLs
  const resolver = new StreamingCitationResolver(true);
  resolver.setSources(sources);
  const chunks = [
    'See upload [1',
    '] and web [2',
    ']. Already linked [',
    '[2]](https://docs.anthropic.com/en/docs/overview). Code `arr[2]` and:\n```js\nconst x = a[2];\n```\nFinal [2]',
  ];
  let out = '';
  for (const ch of chunks) {
    out += resolver.push(ch);
  }
  out += resolver.flush();

  assert.equal(
    out,
    'See upload [1] and web [[2]](https://docs.anthropic.com/en/docs/overview). Already linked [[2]](https://docs.anthropic.com/en/docs/overview). Code `arr[2]` and:\n```js\nconst x = a[2];\n```\nFinal [[2]](https://docs.anthropic.com/en/docs/overview)',
  );
});

test('v2.0.2 download URL allowlist, filename sanitization, collision handling, and signed-URL stripping', () => {
  // URL allowlist
  assert.equal(
    isAllowedGeneratedFileDownloadUrl(
      'https://d2z0o16i8xm8ak.cloudfront.net/web/direct-files/docs/abc/file.md?Policy=1&Signature=2',
    ),
    true,
  );
  assert.equal(
    isAllowedGeneratedFileDownloadUrl(
      'https://ppl-ai-code-interpreter-files.s3.amazonaws.com/abc/out.csv',
    ),
    true,
  );
  assert.equal(
    isAllowedGeneratedFileDownloadUrl(
      'https://ppl-ai-file-upload.s3.amazonaws.com/web/direct-files/attachments/1/file.md',
    ),
    false,
  );
  assert.equal(isAllowedGeneratedFileDownloadUrl('http://d2z0o16i8xm8ak.cloudfront.net/a.md'), false);
  assert.equal(isAllowedGeneratedFileDownloadUrl('https://localhost/secret.txt'), false);
  assert.equal(isAllowedGeneratedFileDownloadUrl('https://127.0.0.1/secret.txt'), false);
  assert.equal(isAllowedGeneratedFileDownloadUrl('https://evil.example.com/payload.sh'), false);

  // Filename sanitization
  assert.equal(sanitizeDownloadFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeDownloadFilename('.hidden-file.md'), 'hidden-file.md');
  assert.equal(sanitizeDownloadFilename('a:b*c?d<e>f|g.md'), 'a_b_c_d_e_f_g.md');
  assert.equal(sanitizeDownloadFilename('...'), 'perplexity-file.txt');
  const longName = `${'a'.repeat(160)}.markdown`;
  const sanitizedLong = sanitizeDownloadFilename(longName);
  assert.ok(sanitizedLong.length <= 120);
  assert.ok(sanitizedLong.endsWith('.markdown'));

  // Collision-safe destination resolution
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-dl-test-'));
  try {
    const p1 = resolveUniqueDownloadPath(tmpDir, 'report.md');
    assert.equal(path.basename(p1), 'report.md');
    fs.writeFileSync(p1, 'v1');
    const p2 = resolveUniqueDownloadPath(tmpDir, 'report.md');
    assert.equal(path.basename(p2), 'report-2.md');
    fs.writeFileSync(p2, 'v2');
    const p3 = resolveUniqueDownloadPath(tmpDir, 'report.md');
    assert.equal(path.basename(p3), 'report-3.md');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Strip presigned tokens and local-saved URLs before SQLite persistence
  const stripped = stripSignedFileUrls([
    {
      filename: 'saved.md',
      url: 'https://d2z0o16i8xm8ak.cloudfront.net/x/saved.md?Policy=abc&Signature=def',
      localPath: '/tmp/saved.md',
      byteSize: 100,
    },
    {
      filename: 'remote-signed.md',
      url: 'https://d2z0o16i8xm8ak.cloudfront.net/x/remote.md?X-Amz-Signature=secret',
    },
    {
      filename: 'clean-public.md',
      url: 'https://www.perplexity.ai/files/clean-public.md',
    },
  ]);
  assert.equal(stripped[0].url, undefined);
  assert.equal(stripped[0].localPath, '/tmp/saved.md');
  assert.equal(stripped[1].url, undefined);
  assert.equal(stripped[2].url, 'https://www.perplexity.ai/files/clean-public.md');

  // Strip presigned S3/CloudFront tokens from persisted CitationSource URLs
  const cleanSources = stripSignedSourceUrls([
    {
      index: 1,
      url: 'https://ppl-ai-file-upload.s3.amazonaws.com/web/direct-files/attachments/1/file.md?X-Amz-Signature=secret&Expires=999',
      title: 'file.md',
    },
    {
      index: 2,
      url: 'https://nodejs.org/en/docs?ref=nav',
      title: 'Node.js Docs',
    },
  ]);
  assert.equal(
    cleanSources[0].url,
    'https://ppl-ai-file-upload.s3.amazonaws.com/web/direct-files/attachments/1/file.md',
  );
  assert.equal(cleanSources[1].url, 'https://nodejs.org/en/docs?ref=nav');
});
