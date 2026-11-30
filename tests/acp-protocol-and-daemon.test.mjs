import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { preparePromptInput } from '../dist/acp/attachments.js';
import { parseSlashCommand } from '../dist/acp/commands.js';
import { buildConfigOptions, buildModelState, resolveCatalogModel } from '../dist/acp/config-options.js';
import { getRuntimePaths } from '../dist/config/paths.js';
import { DaemonClient } from '../dist/daemon/client.js';
import { PerplexityDaemon } from '../dist/daemon/server.js';
import { StateStore } from '../dist/store/database.js';

test('parseSlashCommand handles raw and T3-wrapped commands including /sync, /abandon, /doctor', () => {
  assert.deepEqual(parseSlashCommand('/status'), { name: 'status', args: '' });
  assert.deepEqual(parseSlashCommand('/abandon'), { name: 'abandon', args: '' });
  assert.deepEqual(parseSlashCommand('/sync'), { name: 'sync', args: '' });
  assert.deepEqual(parseSlashCommand('/doctor'), { name: 'doctor', args: '' });

  const t3Wrapped = '<t3_code_instructions>rules</t3_code_instructions>\n<user_request>\n/recover\n</user_request>';
  assert.deepEqual(parseSlashCommand(t3Wrapped), { name: 'recover', args: '' });

  assert.equal(parseSlashCommand('/unknown'), null);
  assert.equal(parseSlashCommand('regular prompt'), null);
});

test('preparePromptInput supports images, embedded resources, oversized >32KB auto-attachment, and cleanup', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-attach-test-'));
  try {
    const imgB64 = Buffer.from('fake-png-bytes').toString('base64');
    const prep = preparePromptInput(
      [
        { type: 'text', text: 'Analyze this screenshot' },
        { type: 'image', data: imgB64, mimeType: 'image/png' },
        {
          type: 'resource',
          resource: { uri: 'file:///repo/small.ts', text: 'export const x = 1;', mimeType: 'text/typescript' },
        },
      ],
      tmpDir,
    );
    assert.match(prep.promptText, /Analyze this screenshot/);
    assert.match(prep.promptText, /export const x = 1;/);
    assert.equal(prep.attachments.length, 1);
    assert.equal(prep.attachments[0].kind, 'image');
    assert.equal(fs.existsSync(prep.attachments[0].tempPath), true);
    prep.cleanup();
    assert.equal(fs.existsSync(prep.attachments[0].tempPath), false);

    // Oversized >32KB prompt automatically attaches as prompt-context.md
    const bigText = 'A'.repeat(40_000);
    const bigPrep = preparePromptInput([{ type: 'text', text: bigText }], tmpDir);
    assert.ok(bigPrep.promptText.length < 2000);
    assert.equal(bigPrep.attachments.length, 1);
    assert.equal(bigPrep.attachments[0].filename, 'prompt-context.md');
    bigPrep.cleanup();

    // Audio rejected with typed unsupported error
    assert.throws(
      () => preparePromptInput([{ type: 'audio', data: 'AA==', mimeType: 'audio/wav' }], tmpDir),
      (err) => err.kind === 'unsupported',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildConfigOptions exposes model, thinking (toggleable vs auto), search_mode, and citations', () => {
  const catalog = {
    models: [
      {
        id: 'claude_sonnet',
        label: 'Claude Sonnet',
        thinking: { toggleable: true, defaultOn: true, basePreference: 'claude', reasoningPreference: 'claude_think' },
      },
      {
        id: 'sonar_auto',
        label: 'Best',
        thinking: { toggleable: false, defaultOn: false, basePreference: null, reasoningPreference: null },
      },
    ],
    accountHash: 'h',
    fetchedAt: Date.now(),
    source: 'live',
  };

  const toggleableOpts = buildConfigOptions(
    { modelId: 'claude_sonnet', thinking: 'on', searchMode: 'deep_research', citations: 'footer' },
    catalog,
  );
  assert.deepEqual(
    toggleableOpts.map((o) => o.id),
    ['model', 'thinking', 'search_mode', 'citations'],
  );
  assert.equal(toggleableOpts[1].options.length, 2);
  assert.equal(toggleableOpts[2].currentValue, 'deep_research');
  assert.equal(toggleableOpts[3].currentValue, 'footer');
  assert.equal(toggleableOpts[3].category, 'other');

  const modelState = buildModelState({ modelId: 'sonar_auto', thinking: 'off' }, catalog);
  assert.equal(modelState.currentModelId, 'sonar_auto');
  assert.equal(modelState.availableModels.length, 2);
  assert.deepEqual(modelState.availableModels[0]._meta, {
    supportsReasoningEffort: true,
    reasoningEffort: 'on',
    reasoningEfforts: [
      { value: 'on', label: 'On' },
      { value: 'off', label: 'Off' },
    ],
  });
  assert.deepEqual(modelState.availableModels[1]._meta, {
    supportsReasoningEffort: false,
  });

  // Mixed catalog with at least one toggleable model keeps Thinking on/off visible even on Best
  const mixedDefaultOpts = buildConfigOptions(
    { modelId: 'sonar_auto', thinking: 'off', searchMode: 'search', citations: 'inline' },
    catalog,
  );
  assert.equal(mixedDefaultOpts[1].options.length, 2);
  assert.equal(mixedDefaultOpts[1].currentValue, 'off');

  // Auto-only catalog (no toggleable models on account) exposes single 'auto' option
  const autoOnlyCatalog = {
    ...catalog,
    models: [catalog.models[1]],
  };
  const autoOpts = buildConfigOptions(
    { modelId: 'sonar_auto', thinking: 'auto', searchMode: 'search', citations: 'inline' },
    autoOnlyCatalog,
  );
  assert.equal(autoOpts[1].options.length, 1);
  assert.equal(autoOpts[1].currentValue, 'auto');

  const v2Catalog = [
    {
      id: 'pplx_pro',
      label: 'Best',
      thinking: { toggleable: false, defaultOn: false, basePreference: 'pplx_pro', reasoningPreference: null },
    },
    {
      id: 'claude55sonnet',
      label: 'Claude Sonnet 5.5',
      thinking: { toggleable: true, defaultOn: false, basePreference: 'claude55sonnet', reasoningPreference: 'claude55sonnetthinking' },
    },
    {
      id: 'gpt6_2_sol',
      label: 'GPT-6.2 Sol',
      thinking: { toggleable: true, defaultOn: false, basePreference: 'gpt6_2_sol', reasoningPreference: 'gpt6_2_sol_thinking' },
    },
    {
      id: 'nv_nemotron_3_5_super',
      label: 'Nemotron 3.5 Super VL Thinking',
      thinking: { toggleable: false, defaultOn: true, basePreference: 'nv_nemotron_3_5_super', reasoningPreference: null },
    },
  ];
  assert.equal(resolveCatalogModel(v2Catalog, 'best')?.id, 'pplx_pro');
  assert.equal(resolveCatalogModel(v2Catalog, 'default')?.id, 'pplx_pro');
  assert.equal(resolveCatalogModel(v2Catalog, 'claude_sonnet_5_5')?.id, 'claude55sonnet');
  assert.equal(resolveCatalogModel(v2Catalog, 'claude55sonnetthinking')?.id, 'claude55sonnet');
  assert.equal(resolveCatalogModel(v2Catalog, 'gpt_6_2_sol')?.id, 'gpt6_2_sol');
  assert.equal(resolveCatalogModel(v2Catalog, 'nemotron_3_5_super_vl_thinking')?.id, 'nv_nemotron_3_5_super');
});

test('PerplexityDaemon + DaemonClient round-trip over Unix socket preserves typed errors and session lifecycle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-daemon-test-'));
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: tmpDir });

  // Seed a session + catalog cache directly in SQLite
  const seedStore = new StateStore(paths.dbPath);
  seedStore.setCatalogCache({
    models: [
      {
        id: 'claude_sonnet',
        label: 'Claude Sonnet',
        thinking: { toggleable: true, defaultOn: false, basePreference: 'cs', reasoningPreference: 'cs_t' },
      },
    ],
    accountHash: 'acct-1',
    fetchedAt: Date.now(),
    source: 'live',
  });
  seedStore.saveSession({
    sessionId: 'sess-1',
    cwd: '/old/path',
    webUrl: 'https://www.perplexity.ai/session/test-uuid-1234',
    title: 'Test Thread',
    accountHash: 'acct-1',
    modelId: 'claude_sonnet',
    thinking: 'off',
    searchMode: 'search',
    citations: 'inline',
    pending: {
      turnId: 't1',
      prompt: 'Pending prompt',
      promptHash: 'abc',
      modelId: 'claude_sonnet',
      thinking: 'off',
      searchMode: 'search',
      beforeCount: 0,
      backendUuid: null,
      contextUuid: null,
      startedAt: Date.now(),
    },
    history: [],
    usage: { turns: 0, lastModelId: null, lastDisplayModel: null, lastCompletedAt: null },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastTabAccessedAt: null,
  });
  seedStore.close();

  const daemon = new PerplexityDaemon({ paths, autostart: false, version: '2.0.0' });
  await daemon.start();
  const client = new DaemonClient({ paths });

  try {
    const ping = await client.call('ping', {}, { autostart: false });
    assert.equal(ping.ok, true);

    const list = await client.call('session_list', {}, { autostart: false });
    assert.equal(list.sessions.length, 1);
    assert.equal(list.sessions[0].hasPending, true);

    // Loading with moved cwd succeeds cleanly instead of bricking history
    const loaded = await client.call(
      'session_load',
      { sessionId: 'sess-1', cwd: '/new/moved/path' },
      { autostart: false },
    );
    assert.equal(loaded.cwdMoved, true);
    assert.equal(loaded.session.cwd, '/new/moved/path');

    // Abandon clears stuck pending lock
    const abandoned = await client.call('session_abandon', { sessionId: 'sess-1' }, { autostart: false });
    assert.equal(abandoned.abandoned, true);
    assert.equal(abandoned.session.pending, null);

    // Set config options
    const cfg = await client.call(
      'session_set_config',
      { sessionId: 'sess-1', configId: 'citations', value: 'footer' },
      { autostart: false },
    );
    assert.equal(cfg.session.citations, 'footer');

    // Doctor works offline
    const doc = await client.call('doctor', { liveProbe: false }, { autostart: false });
    assert.equal(doc.daemon.connected, true);
    assert.equal(doc.catalog.count, 1);

    // Missing session preserves typed `not_found` error
    await assert.rejects(
      () => client.call('session_load', { sessionId: 'does-not-exist' }, { autostart: false }),
      (err) => err.kind === 'not_found',
    );
  } finally {
    client.close();
    await daemon.stop({ stopBrowser: false });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('registry/agent.json is valid ACP Registry distribution.npx manifest with clean transparent SVG icon', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.resolve('registry/agent.json'), 'utf8'));
  assert.equal(manifest.id, 'perplexity');
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.distribution?.npx?.package, `perplexity-acp@${pkg.version}`);
  const iconPath = path.resolve(manifest.icon);
  assert.ok(fs.existsSync(iconPath));
  const svg = fs.readFileSync(iconPath, 'utf8');
  assert.match(svg, /currentColor/);
  assert.doesNotMatch(svg, /potrace/i);
  assert.doesNotMatch(svg, /#000000/);
});

test('preparePromptInput auto-uploads T3 Code [Attached file ...] markers strictly inside allowed dir and rejects traversal/symlinks', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-t3-attach-test-'));
  const allowedDir = path.join(root, 'attachments');
  const outsideDir = path.join(root, 'outside');
  const tempDir = path.join(root, 'tmp');
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const validFile = path.join(allowedDir, 'bc915b0e-doc-md.md');
  const secretFile = path.join(outsideDir, 'secret.txt');
  const symlinkEscape = path.join(allowedDir, 'escape-link.md');
  fs.writeFileSync(validFile, '# YC Idea\n\nDetailed architecture notes for testing.\n');
  fs.writeFileSync(secretFile, 'TOP SECRET SHOULD NEVER BE UPLOADED');
  fs.symlinkSync(secretFile, symlinkEscape);

  try {
    const promptBlock = [
      '[File: YC Idea - Anthropic Internal Tools and RSI.md; ref=file_123] review this file and summarize',
      '',
      '<t3_context version="1">',
      '<context kind="file" id="file_123">',
      'name: YC Idea - Anthropic Internal Tools and RSI.md',
      'mimeType: text/markdown',
      'sizeBytes: 52',
      '</context>',
      '</t3_context>',
      '',
      `[Attached file "YC Idea - Anthropic Internal Tools and RSI.md" is saved at: ${validFile}]`,
      `[Attached file "escape-link.md" is saved at: ${symlinkEscape}]`,
      `[Attached file "secret.txt" is saved at: ${secretFile}]`,
      `[Attached file "traversal.txt" is saved at: ${path.join(allowedDir, '..', 'outside', 'secret.txt')}]`,
    ].join('\n');

    const prepared = preparePromptInput([{ type: 'text', text: promptBlock }], tempDir, {
      allowedT3AttachmentDirs: [allowedDir],
    });

    assert.equal(prepared.attachments.length, 1);
    const att = prepared.attachments[0];
    assert.equal(att.kind, 'file');
    assert.equal(att.filename, 'YC Idea - Anthropic Internal Tools and RSI.md');
    assert.equal(att.mimeType, 'text/markdown');
    assert.equal(path.basename(att.tempPath), 'YC Idea - Anthropic Internal Tools and RSI.md');
    assert.equal(fs.readFileSync(att.tempPath, 'utf8'), '# YC Idea\n\nDetailed architecture notes for testing.\n');
    assert.match(
      prepared.promptText,
      /\[Attached file "YC Idea - Anthropic Internal Tools and RSI\.md" uploaded directly to Perplexity\.\]/,
    );
    // Disallowed paths must NOT be uploaded or rewritten
    assert.ok(prepared.promptText.includes(symlinkEscape));
    assert.ok(prepared.promptText.includes(secretFile));

    const tempSubdir = path.dirname(att.tempPath);
    prepared.cleanup();
    assert.equal(fs.existsSync(tempSubdir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
