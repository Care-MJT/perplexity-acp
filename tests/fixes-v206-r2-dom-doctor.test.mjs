import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as acp from '@agentclientprotocol/sdk';
import { createPerplexityAcpBuilder, formatDoctorMarkdown } from '../dist/acp/server.js';
import { formatHumanDoctor, formatHumanStatus } from '../dist/cli/ui.js';
import { getRuntimePaths } from '../dist/config/paths.js';
import { DaemonClient } from '../dist/daemon/client.js';
import { PerplexityDaemon } from '../dist/daemon/server.js';
import {
  hashDomAnswer,
  hasNewDomAnswer,
  PerplexityClient,
  READ_DOM_SNAPSHOT_SCRIPT,
} from '../dist/perplexity/client.js';
import { StateStore } from '../dist/store/database.js';
import { RingLogger } from '../dist/store/logger.js';

const CLI_PATH = path.resolve('dist/cli.js');

function tempDir(t, prefix = 'pplx-v206-r2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSessionRecord(id, { now, pending = null, webUrl = null }) {
  return {
    sessionId: id,
    cwd: '/tmp/test-project',
    webUrl,
    title: `Title ${id}`,
    accountHash: null,
    modelId: 'auto',
    thinking: 'auto',
    searchMode: 'search',
    citations: 'inline',
    pending,
    history: [],
    usage: { turns: 0, lastModelId: null, lastDisplayModel: null, lastCompletedAt: null },
    createdAt: now,
    updatedAt: now,
    lastTabAccessedAt: null,
  };
}

// ---------------------------------------------------------------------------
// Minimal Blink-faithful fake DOM with event tracing for R1-6 and R1-7
// ---------------------------------------------------------------------------
class FakeTextNode {
  constructor(value) {
    this.nodeType = 3;
    this.nodeValue = value;
    this.parentNode = null;
  }
  cloneNode() {
    return new FakeTextNode(this.nodeValue);
  }
  get textContent() {
    return this.nodeValue;
  }
}

class FakeElement {
  constructor(tagName, attrs = {}, children = [], options = {}) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.attrs = { ...attrs };
    this.childNodes = [];
    this.parentNode = null;
    this._rectWidth = options.rectWidth ?? 0;
    this._rectHeight = options.rectHeight ?? 0;
    this.clientWidth = options.clientWidth ?? 0;
    this._innerTextMode = options.innerTextMode ?? 'rendered';
    this._trace = options.trace ?? null;
    this._label = options.label ?? null;
    this._docBody = null;
    for (const c of children) {
      this.appendChild(typeof c === 'string' ? new FakeTextNode(c) : c);
    }
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  replaceWith(...nodes) {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx === -1) return;
    const normalized = nodes.map((n) => (typeof n === 'string' ? new FakeTextNode(n) : n));
    for (const n of normalized) {
      if (n.parentNode) n.parentNode.removeChild(n);
      n.parentNode = this.parentNode;
    }
    this.parentNode.childNodes.splice(idx, 1, ...normalized);
    this.parentNode = null;
  }

  setAttribute(name, value) {
    this.attrs[name] = String(value);
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }

  getBoundingClientRect() {
    if (this._trace) this._trace.push(`rect:${this._label ?? this.tagName}`);
    return { width: this._rectWidth, height: this._rectHeight };
  }

  isConnectedTo(body) {
    let cur = this;
    while (cur) {
      if (cur === body) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  cloneNode(deep = false) {
    const copy = new FakeElement(this.tagName, this.attrs, [], {
      rectWidth: this._rectWidth,
      rectHeight: this._rectHeight,
      clientWidth: this.clientWidth,
      innerTextMode: this._innerTextMode,
      trace: this._trace,
      label: this._label,
    });
    copy._docBody = this._docBody;
    if (deep) {
      for (const c of this.childNodes) {
        const clonedChild = c.cloneNode(true);
        if (clonedChild instanceof FakeElement) clonedChild._docBody = this._docBody;
        copy.appendChild(clonedChild);
      }
    }
    return copy;
  }

  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  _detachedInnerText() {
    // Matches Chromium/Blink Element::GetInnerTextInternal when !GetLayoutObject(): textContent(true)
    const collect = (node) => {
      if (node.nodeType === 3) return node.nodeValue;
      if (node.tagName === 'BR') return '\n';
      return node.childNodes.map(collect).join('');
    };
    return collect(this);
  }

  get innerText() {
    if (this._innerTextMode === 'undefined') return undefined;
    const connected = Boolean(this._docBody && this.isConnectedTo(this._docBody));
    if (connected && this._trace) {
      this._trace.push(`innerText:${this._label ?? this.tagName}`);
    }
    if (connected && this._innerTextMode === 'throw') {
      throw new Error(`simulated innerText failure on ${this._label ?? this.tagName}`);
    }
    if (!connected) {
      return this._detachedInnerText();
    }
    if (this._innerTextMode === 'flat') {
      return this.textContent;
    }
    const render = (node) => {
      if (node.nodeType === 3) return node.nodeValue;
      const tag = node.tagName;
      if (tag === 'BR') return '\n';
      if (tag === 'TR') {
        const cells = node.childNodes
          .filter((c) => c.nodeType === 1 && (c.tagName === 'TD' || c.tagName === 'TH'))
          .map((c) => render(c).trim());
        return `${cells.join('\t')}\n`;
      }
      const inner = node.childNodes.map(render).join('');
      if (/^(H[1-6]|P|DIV|LI|PRE|BLOCKQUOTE|SECTION|ARTICLE|TABLE|THEAD|TBODY|UL|OL)$/.test(tag)) {
        return `\n${inner}\n`;
      }
      return inner;
    };
    return render(this).replace(/\n{2,}/g, '\n').trim();
  }

  matchesSingle(sel) {
    const s = sel.trim();
    if (s.startsWith('.')) {
      const cls = s.slice(1);
      const classes = String(this.attrs.class || '').split(/\s+/);
      return classes.includes(cls);
    }
    if (s.startsWith('[') && s.endsWith(']')) {
      const inner = s.slice(1, -1);
      const eq = inner.indexOf('=');
      if (eq === -1) return Object.prototype.hasOwnProperty.call(this.attrs, inner);
      const key = inner.slice(0, eq).trim();
      const val = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      return this.attrs[key] === val;
    }
    return this.tagName === s.toUpperCase();
  }

  matches(selectorList) {
    return selectorList.split(',').some((part) => this.matchesSingle(part));
  }

  querySelectorAll(selectorList) {
    const out = [];
    const walk = (el) => {
      for (const child of el.childNodes) {
        if (child.nodeType === 1) {
          if (child.matches(selectorList)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }

  querySelector(selectorList) {
    return this.querySelectorAll(selectorList)[0] ?? null;
  }
}

// Exact v2.0.5 extractText from git commit ddfefe0:src/perplexity/client.ts
function v205ExtractText(root) {
  const clone = root.cloneNode(true);
  clone.querySelectorAll('.citation,[hidden],[aria-hidden="true"],script,style').forEach((n) => n.remove());
  return (clone.innerText || '').trim();
}

function runSnapshotScriptMulti(rootEls, options = {}) {
  const body = new FakeElement('body');
  const trace = options.trace ?? [];
  const markDocBody = (el, mode) => {
    if (el instanceof FakeElement) {
      el._docBody = body;
      if (mode !== undefined) el._innerTextMode = mode;
      for (const c of el.childNodes) markDocBody(c, mode);
    }
  };
  for (const el of rootEls) {
    markDocBody(el, options.innerTextMode);
  }

  const attachedHosts = [];
  const origAppend = body.appendChild.bind(body);
  body.appendChild = (child) => {
    trace.push('body.appendChild');
    const res = origAppend(child);
    attachedHosts.push({
      style: child.getAttribute('style'),
      wrapperStyles: child.childNodes.map((w) => w.getAttribute?.('style') ?? null),
    });
    return res;
  };
  const origRemove = body.removeChild.bind(body);
  body.removeChild = (child) => {
    trace.push('body.removeChild');
    return origRemove(child);
  };

  const doc = {
    body,
    createElement: (tag) => {
      const el = new FakeElement(tag);
      el._docBody = body;
      return el;
    },
    createTextNode: (text) => new FakeTextNode(text),
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '.answer' ? rootEls : []),
  };

  const fn = new Function('document', `return (${READ_DOM_SNAPSHOT_SCRIPT});`)(doc);
  const result = fn({ stopButton: ['button.stop'], answerContainers: ['.answer'] });
  return { result, body, attachedHosts, trace };
}

// ===========================================================================
// R1-6: Legacy hash text must match v2.0.5 byte-for-byte including <br>
// ===========================================================================
test('R1-6: legacy text matches v2.0.5 byte-for-byte with <br>, nested blocks, and tables (and hashes <br> as newline)', () => {
  // 1. Direct <br> fixture with no surrounding whitespace
  const brFixture = new FakeElement('div', { class: 'answer' }, [
    new FakeElement('p', {}, ['Row A', new FakeElement('br'), 'Row B']),
  ], { rectWidth: 640 });

  const v205Br = v205ExtractText(brFixture);
  assert.equal(v205Br, 'Row A\nRow B');

  for (const mode of ['rendered', 'undefined']) {
    const { result } = runSnapshotScriptMulti([brFixture.cloneNode(true)], { innerTextMode: mode });
    assert.equal(result.lastAnswerLegacy, v205Br, `legacy matches v2.0.5 for mode=${mode}`);
    assert.equal(
      hashDomAnswer(result.lastAnswerLegacy),
      hashDomAnswer('Row A\nRow B'),
      `hash matches v2.0.5 Row A\\nRow B for mode=${mode}`,
    );
    assert.notEqual(
      hashDomAnswer(result.lastAnswerLegacy),
      hashDomAnswer('Row ARow B'),
      `hash must NOT collapse <br> into Row ARow B for mode=${mode}`,
    );

    // Upgrade compatibility: pending turn recorded under v2.0.5 must NOT false-trigger hasNewDomAnswer
    const v205Pending = { beforeCount: 1, beforeLastAnswerHash: hashDomAnswer(v205Br) };
    assert.equal(hasNewDomAnswer(result, v205Pending, ''), false);
  }

  // 2. Complex fixture with <br>, nested blocks, citations/hidden, media, and tables
  const complexFixture = new FakeElement(
    'div',
    { class: 'answer' },
    [
      new FakeElement('section', {}, [
        new FakeElement('h2', {}, ['Summary']),
        new FakeElement('div', {}, [
          new FakeElement('p', {}, [
            'Line one',
            new FakeElement('br'),
            'Line two',
            new FakeElement('span', { class: 'citation' }, ['1']),
            new FakeElement('span', { hidden: '' }, ['hidden-secret']),
          ]),
        ]),
      ]),
      new FakeElement('svg', {}, [new FakeElement('text', {}, ['chart-text'])]),
      new FakeElement('table', {}, [
        new FakeElement('thead', {}, [
          new FakeElement('tr', {}, [
            new FakeElement('th', {}, ['Metric']),
            new FakeElement('th', {}, ['Notes']),
          ]),
        ]),
        new FakeElement('tbody', {}, [
          new FakeElement('tr', {}, [
            new FakeElement('td', {}, ['Latency']),
            new FakeElement('td', {}, ['Fast', new FakeElement('br'), 'P99<10ms']),
          ]),
        ]),
      ]),
    ],
    { rectWidth: 700 },
  );

  const v205Complex = v205ExtractText(complexFixture);
  const { result: renderedComplex } = runSnapshotScriptMulti([complexFixture.cloneNode(true)], {
    innerTextMode: 'rendered',
  });
  const { result: fallbackComplex } = runSnapshotScriptMulti([complexFixture.cloneNode(true)], {
    innerTextMode: 'undefined',
  });

  // Byte-identical legacy text to v2.0.5 across both detached innerText and fallback paths
  assert.equal(renderedComplex.lastAnswerLegacy, v205Complex);
  assert.equal(fallbackComplex.lastAnswerLegacy, v205Complex);
  assert.equal(hashDomAnswer(renderedComplex.lastAnswerLegacy), hashDomAnswer(v205Complex));
  assert.equal(hashDomAnswer(fallbackComplex.lastAnswerLegacy), hashDomAnswer(v205Complex));

  // Display text still strips svg media and preserves block/table structure
  assert.equal(renderedComplex.lastAnswer.includes('chart-text'), false);
  assert.ok(renderedComplex.lastAnswer.includes('Summary\nLine one\nLine two'));
  assert.ok(renderedComplex.lastAnswer.includes('Fast\nP99<10ms'));
});

// ===========================================================================
// R1-7: Single offscreen host batching eliminates per-answer layout thrash
// ===========================================================================
test('R1-7: multi-answer snapshot reads all live widths first, attaches ONE offscreen host, and cleans up once', () => {
  const trace = [];
  const makeAnswer = (label, heading, body, rectWidth) =>
    new FakeElement(
      'div',
      { class: 'answer' },
      [
        new FakeElement('h2', {}, [heading]),
        new FakeElement('p', {}, [body]),
      ],
      { rectWidth, rectHeight: 120, trace, label },
    );

  const emptyAnswer = new FakeElement('div', { class: 'answer' }, [], {
    rectWidth: 400,
    trace,
    label: 'empty',
  });

  const containers = [
    makeAnswer('a1', 'Turn 1', 'Answer one text.', 640),
    makeAnswer('a2', 'Turn 2', 'Answer two text.', 520),
    emptyAnswer,
    makeAnswer('a3', 'Turn 3', 'Answer three text.', 0), // falls back to 800px
    makeAnswer('a4', 'Turn 4', 'Answer four text.', 710),
  ];

  const { result, body, attachedHosts } = runSnapshotScriptMulti(containers, {
    innerTextMode: 'rendered',
    trace,
  });

  // Only ONE host attached and removed, never per-answer
  assert.equal(attachedHosts.length, 1);
  assert.equal(body.childNodes.length, 0);
  assert.match(attachedHosts[0].style, /contain:layout style paint/);
  assert.deepEqual(attachedHosts[0].wrapperStyles, [
    'width:640px;',
    'width:520px;',
    'width:800px;',
    'width:710px;',
  ]);

  // All live getBoundingClientRect() calls must happen strictly BEFORE body.appendChild
  const appendIdx = trace.indexOf('body.appendChild');
  const removeIdx = trace.indexOf('body.removeChild');
  assert.ok(appendIdx > 0, 'rects were measured before attaching host');
  assert.ok(removeIdx > appendIdx, 'host was removed after reading innerText');
  assert.equal(trace.filter((e) => e === 'body.appendChild').length, 1);
  assert.equal(trace.filter((e) => e === 'body.removeChild').length, 1);

  const rectIndices = trace
    .map((e, i) => (e.startsWith('rect:') ? i : -1))
    .filter((i) => i !== -1);
  assert.deepEqual(
    rectIndices.map((i) => trace[i]),
    ['rect:a1', 'rect:a2', 'rect:a3', 'rect:a4'],
  );
  assert.ok(rectIndices.every((i) => i < appendIdx), 'no live rect reads after host attach');

  const innerTextIndices = trace
    .map((e, i) => (e.startsWith('innerText:') ? i : -1))
    .filter((i) => i !== -1);
  assert.ok(
    innerTextIndices.every((i) => i > appendIdx && i < removeIdx),
    'all clone innerText reads occur inside the single attached batch',
  );

  // Every answer has both display and legacy text intact
  assert.equal(result.answerCount, 4);
  assert.deepEqual(result.answers, [
    'Turn 1\nAnswer one text.',
    'Turn 2\nAnswer two text.',
    'Turn 3\nAnswer three text.',
    'Turn 4\nAnswer four text.',
  ]);
  assert.deepEqual(result.answersLegacy, [
    'Turn 1Answer one text.',
    'Turn 2Answer two text.',
    'Turn 3Answer three text.',
    'Turn 4Answer four text.',
  ]);
  assert.equal(result.lastAnswer, 'Turn 4\nAnswer four text.');
  assert.equal(result.lastAnswerLegacy, 'Turn 4Answer four text.');
});

test('R1-7: if one clone throws on innerText inside the batch, others still render and the host is removed', () => {
  const a1 = new FakeElement(
    'div',
    { class: 'answer' },
    [new FakeElement('h2', {}, ['First']), new FakeElement('p', {}, ['Rendered fine.'])],
    { rectWidth: 600, innerTextMode: 'rendered', label: 'a1' },
  );
  const a2 = new FakeElement(
    'div',
    { class: 'answer' },
    [new FakeElement('h2', {}, ['Second']), new FakeElement('p', {}, ['Fallback walked.'])],
    { rectWidth: 600, innerTextMode: 'throw', label: 'a2' },
  );
  const a3 = new FakeElement(
    'div',
    { class: 'answer' },
    [new FakeElement('h2', {}, ['Third']), new FakeElement('p', {}, ['Also rendered fine.'])],
    { rectWidth: 600, innerTextMode: 'rendered', label: 'a3' },
  );

  // Preserve per-element _innerTextMode by omitting options.innerTextMode
  const { result, body, attachedHosts } = runSnapshotScriptMulti([a1, a2, a3]);
  assert.equal(attachedHosts.length, 1);
  assert.equal(body.childNodes.length, 0, 'host removed even after clone innerText throw');
  assert.equal(result.answerCount, 3);
  assert.equal(result.answers[0], 'First\nRendered fine.');
  assert.equal(result.answers[1], 'Second\nFallback walked.');
  assert.equal(result.answers[2], 'Third\nAlso rendered fine.');
});

// ===========================================================================
// R1-8: Active streaming turns are not mislabeled as 'unresolved'
// ===========================================================================
test('R1-8: daemon session_status excludes activePrompts from otherPendingCount and reports otherActiveCount/activePrompt', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-v206-r2-daemon-'));
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: dir });
  const daemon = new PerplexityDaemon({ paths, version: '2.0.5' });
  const client = new DaemonClient({ paths, checkVersion: false });
  t.after(async () => {
    try {
      client.close();
      await daemon.stop({ stopBrowser: false });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await daemon.start();

  const now = Date.now();
  const makePending = (turnId, startedAt) => ({
    turnId,
    prompt: 'PRIVATE_PROMPT',
    promptHash: 'ph',
    modelId: 'auto',
    thinking: 'auto',
    searchMode: 'search',
    beforeCount: 0,
    backendUuid: null,
    contextUuid: null,
    startedAt,
  });

  // One actively streaming session (pending + in activePrompts)
  daemon.store.saveSession(
    makeSessionRecord('sess-streaming', { now, pending: makePending('t-stream', now) }),
  );
  daemon.activePrompts.set('sess-streaming', new AbortController());

  // One genuinely unresolved stale session (pending, NOT in activePrompts)
  daemon.store.saveSession(
    makeSessionRecord('sess-stale', {
      now: now - 30 * 60_000,
      pending: makePending('t-stale', now - 30 * 60_000),
    }),
  );

  // One clean session
  daemon.store.saveSession(makeSessionRecord('sess-clean', { now }));

  const cleanStatus = await client.call('session_status', { sessionId: 'sess-clean' }, { autostart: false });
  assert.equal(cleanStatus.activePrompt, false);
  assert.equal(cleanStatus.otherPendingCount, 1, 'must exclude actively streaming session from unresolved count');
  assert.equal(cleanStatus.otherActiveCount, 1, 'must report actively streaming session separately');

  const streamingStatus = await client.call('session_status', { sessionId: 'sess-streaming' }, { autostart: false });
  assert.equal(streamingStatus.activePrompt, true);
  assert.equal(streamingStatus.otherPendingCount, 1);
  assert.equal(streamingStatus.otherActiveCount, 0);

  const staleStatus = await client.call('session_status', { sessionId: 'sess-stale' }, { autostart: false });
  assert.equal(staleStatus.activePrompt, false);
  assert.equal(staleStatus.otherPendingCount, 0);
  assert.equal(staleStatus.otherActiveCount, 1);

  // Clean up simulated active prompt before daemon stops
  daemon.activePrompts.delete('sess-streaming');
});

test('R1-8: ACP /status renders in-progress turns separately from unresolved pending turns', async (t) => {
  const dir = tempDir(t, 'pplx-v206-r2-acp-');

  async function runStatus(statusPayload) {
    const daemon = {
      call: async (method) => {
        assert.equal(method, 'session_status');
        return statusPayload;
      },
    };
    const chunks = [];
    const agent = createPerplexityAcpBuilder({ paths: { tempAttachmentsDir: dir }, daemon, version: '2.0.5' });
    const client = acp.client().onNotification('session/update', ({ params }) => {
      if (params.update.sessionUpdate === 'agent_message_chunk') {
        chunks.push(params.update.content.text);
      }
    });
    await client.connectWith(agent, async (ctx) => {
      await ctx.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
      return ctx.request('session/prompt', { sessionId: 's1', prompt: [{ type: 'text', text: '/status' }] });
    });
    return chunks.join('');
  }

  const baseSession = {
    sessionId: 's1',
    modelId: 'auto',
    thinking: 'auto',
    searchMode: 'search',
    citations: 'inline',
    webUrl: null,
    pending: null,
    history: [],
  };
  const baseChromium = { installed: true, runningCdpPid: null, manualLoginActive: false, headless: true };

  // Case 1: Only another session actively streaming -> must say "in progress", NOT "unresolved"
  const activeOnlyText = await runStatus({
    session: baseSession,
    chromium: baseChromium,
    cdpConnected: true,
    openTabs: 1,
    catalogAgeSeconds: 10,
    activePrompt: false,
    otherPendingCount: 0,
    otherActiveCount: 1,
  });
  assert.match(activeOnlyText, /1 other session has a turn in progress/);
  assert.equal(activeOnlyText.includes('unresolved'), false);

  // Case 2: Current session itself is actively streaming -> says "1 turn in progress", not "/abandon"
  const selfActiveText = await runStatus({
    session: { ...baseSession, pending: { turnId: 't1' } },
    chromium: baseChromium,
    cdpConnected: true,
    openTabs: 1,
    catalogAgeSeconds: 10,
    activePrompt: true,
    otherPendingCount: 0,
    otherActiveCount: 0,
  });
  assert.match(selfActiveText, /1 turn in progress/);
  assert.equal(selfActiveText.includes('/abandon'), false);

  // Case 3: Both an unresolved other session and an active other session
  const bothText = await runStatus({
    session: baseSession,
    chromium: baseChromium,
    cdpConnected: true,
    openTabs: 2,
    catalogAgeSeconds: 10,
    activePrompt: false,
    otherPendingCount: 1,
    otherActiveCount: 2,
  });
  assert.match(bothText, /1 other session has unresolved pending turns/);
  assert.match(bothText, /2 other sessions have turns in progress/);
});

test('R1-8: CLI status and offline doctor soften pending wording when turns may be in progress', (t) => {
  const baseStatus = {
    version: '2.0.5',
    daemonRunning: true,
    daemonPid: 123,
    cdpConnected: true,
    openTabs: 1,
    chromiumInstalled: true,
    headless: true,
    signedIn: true,
    modelCount: 5,
    pendingCount: 1,
  };

  // Active daemon prompt -> "1 pending (a turn may still be in progress)", NOT "unresolved"
  const activeOut = formatHumanStatus({ ...baseStatus, activePromptCount: 1 });
  assert.match(activeOut, /1 pending \(a turn may still be in progress\)/);
  assert.equal(activeOut.includes('unresolved'), false);

  // Idle daemon -> genuinely unresolved
  const idleOut = formatHumanStatus({ ...baseStatus, activePromptCount: 0 });
  assert.match(idleOut, /1 unresolved session/);

  // Offline CLI doctor --bundle --offline and human doctor --offline include streaming caveat note
  const dir = tempDir(t, 'pplx-v206-r2-offline-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: dir });
  const store = new StateStore(paths.dbPath);
  const startedAt = Date.now() - 60_000;
  store.saveSession(
    makeSessionRecord('sess-off-active', {
      now: startedAt,
      pending: {
        turnId: 't-off',
        prompt: 'OFFLINE_PRIVATE_PROMPT',
        promptHash: 'h',
        modelId: 'auto',
        thinking: 'auto',
        searchMode: 'search',
        beforeCount: 0,
        backendUuid: null,
        contextUuid: null,
        startedAt,
      },
    }),
  );
  store.close();

  const bundleOut = execFileSync(process.execPath, [CLI_PATH, 'doctor', '--bundle', '--offline'], {
    encoding: 'utf8',
    env: { ...process.env, PERPLEXITY_ACP_HOME: dir },
    timeout: 8000,
  });
  const parsed = JSON.parse(bundleOut);
  assert.equal(parsed.pending.count, 1);
  assert.match(parsed.pending.note, /may still be streaming/i);
  assert.equal(bundleOut.includes('OFFLINE_PRIVATE_PROMPT'), false);

  const humanOffline = formatHumanDoctor(parsed);
  assert.match(humanOffline, /Pending turns\s+1 pending/);
  assert.equal(humanOffline.includes('1 unresolved'), false);
  assert.match(humanOffline, /may still be streaming/i);

  const mdOffline = formatDoctorMarkdown(parsed);
  assert.match(mdOffline, /Pending Turns\*\*: 1 pending/);
  assert.equal(mdOffline.includes('1 unresolved'), false);
  assert.match(mdOffline, /may still be streaming/i);
});

// ===========================================================================
// R1-9: Fetch.getRequestPostData removed; postDataEntries & missing-body warning
// ===========================================================================
function createFetchTestClient(t, sendHandler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-v206-r2-fetch-'));
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: dir });
  const logger = new RingLogger(paths.logPath);
  const store = new StateStore(paths.dbPath, { logger });
  t.after(() => {
    try {
      store.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const sent = [];
  const cdp = {
    isConnected: true,
    on: () => {},
    onDisconnect: () => {},
    send: async (method, params, opts) => {
      sent.push({ method, params, sessionId: opts?.sessionId });
      if (method === 'Fetch.getRequestPostData') {
        throw new Error("CDP error -32601: 'Fetch.getRequestPostData' wasn't found");
      }
      return sendHandler ? await sendHandler(method, params, opts) : {};
    },
    detachFromTarget: async () => {},
    closeTarget: async () => {},
  };

  const client = new PerplexityClient({
    paths,
    chromium: {},
    cdp,
    store,
    logger,
  });
  return { client, sent, logger };
}

test('R1-9: missing postData and postDataEntries with hasPostData=true logs fetch_rewrite_skipped_no_body and continues unmodified', async (t) => {
  const { client, sent, logger } = createFetchTestClient(t);

  client.armedRewrites.set('cdp-1', {
    cdpSessionId: 'cdp-1',
    prompt: 'SECRET_PROMPT_NEVER_LOGGED',
    allowedFrom: ['sonar'],
    targetPreference: 'claude_think',
    rewritten: false,
  });

  await client.handleFetchPaused(
    { requestId: 'req-nobod', request: { hasPostData: true } },
    'cdp-1',
  );

  // Never calls nonexistent Fetch.getRequestPostData; continues unmodified once
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'Fetch.continueRequest');
  assert.deepEqual(sent[0].params, { requestId: 'req-nobod' });
  assert.equal(client.armedRewrites.get('cdp-1').rewritten, false);

  // Logs fetch_rewrite_skipped_no_body warning with zero prompt/body leakage
  const events = logger.readRecent(20);
  const skippedEvent = events.find((e) => e.event === 'fetch_rewrite_skipped_no_body');
  assert.ok(skippedEvent, 'expected fetch_rewrite_skipped_no_body warning');
  assert.equal(skippedEvent.level, 'warn');
  assert.equal(JSON.stringify(events).includes('SECRET_PROMPT_NEVER_LOGGED'), false);
});

test('R1-9: hasPostData=false with no postData continues unmodified without fetch_rewrite_skipped_no_body warning', async (t) => {
  const { client, sent, logger } = createFetchTestClient(t);

  client.armedRewrites.set('cdp-1', {
    cdpSessionId: 'cdp-1',
    prompt: 'Any prompt',
    allowedFrom: ['sonar'],
    targetPreference: 'claude_think',
    rewritten: false,
  });

  await client.handleFetchPaused(
    { requestId: 'req-get', request: { hasPostData: false } },
    'cdp-1',
  );

  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'Fetch.continueRequest');
  assert.deepEqual(sent[0].params, { requestId: 'req-get' });
  const events = logger.readRecent(20);
  assert.equal(
    events.some((e) => e.event === 'fetch_rewrite_skipped_no_body'),
    false,
  );
});
