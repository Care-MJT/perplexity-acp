import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as acp from '@agentclientprotocol/sdk';
import { parseSlashCommand, suggestSlashCommand } from '../dist/acp/commands.js';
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

function tempDir(t, prefix = 'pplx-v206-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------
// Minimal fake DOM to exercise READ_DOM_SNAPSHOT_SCRIPT offline without JSDOM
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
    this._innerTextMode = options.innerTextMode ?? 'rendered'; // 'rendered' | 'undefined' | 'flat' | 'throw'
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
    const collect = (node) => {
      if (node.nodeType === 3) return node.nodeValue;
      if (node.tagName === 'BR') return '\n';
      return node.childNodes.map(collect).join('');
    };
    return collect(this);
  }

  get innerText() {
    if (this._innerTextMode === 'undefined') return undefined;
    if (this._innerTextMode === 'throw' && this._docBody && this.isConnectedTo(this._docBody)) {
      throw new Error('simulated innerText failure');
    }
    // In Chromium/Blink, detached elements return textContent(true), which maps <br> to '\n'.
    if (!this._docBody || !this.isConnectedTo(this._docBody)) {
      return this._detachedInnerText();
    }
    if (this._innerTextMode === 'flat') {
      return this.textContent;
    }
    // Simulate Chromium layout-aware innerText when attached under document.body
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

function runSnapshotScript(rootEl, options = {}) {
  const body = new FakeElement('body');
  const markDocBody = (el) => {
    if (el instanceof FakeElement) {
      el._docBody = body;
      el._innerTextMode = options.innerTextMode ?? 'rendered';
      for (const c of el.childNodes) markDocBody(c);
    }
  };
  markDocBody(rootEl);

  const attachedSnapshots = [];
  const origAppend = body.appendChild.bind(body);
  body.appendChild = (child) => {
    const res = origAppend(child);
    attachedSnapshots.push({
      style: child.getAttribute('style'),
      wrapperStyles: child.childNodes.map((w) => (typeof w.getAttribute === 'function' ? w.getAttribute('style') : null)),
      hasImg: Boolean(child.querySelector('img')),
      hasPicture: Boolean(child.querySelector('picture')),
      hasVideo: Boolean(child.querySelector('video')),
      hasSvg: Boolean(child.querySelector('svg')),
      hasIframe: Boolean(child.querySelector('iframe')),
      hasScript: Boolean(child.querySelector('script')),
      hasStyle: Boolean(child.querySelector('style')),
    });
    return res;
  };

  const doc = {
    body,
    createElement: (tag) => {
      const el = new FakeElement(tag);
      el._docBody = body;
      return el;
    },
    querySelector: (sel) => (options.busy && sel === 'button.stop' ? { getBoundingClientRect: () => ({ width: 20, height: 20 }) } : null),
    querySelectorAll: (sel) => (sel === '.answer' ? [rootEl] : []),
  };

  const fn = new Function('document', `return (${READ_DOM_SNAPSHOT_SCRIPT});`)(doc);
  const result = fn({ stopButton: ['button.stop'], answerContainers: ['.answer'] });
  return { result, body, attachedSnapshots };
}

function buildRichAnswerElement(rectWidth = 640) {
  return new FakeElement(
    'div',
    { class: 'answer' },
    [
      new FakeElement('p', {}, [
        'Add a rationale before each score.',
        new FakeElement('span', { class: 'citation' }, ['1']),
        new FakeElement('span', { hidden: '' }, ['hidden-text']),
        new FakeElement('span', { 'aria-hidden': 'true' }, ['aria-hidden-text']),
      ]),
      new FakeElement('h2', {}, ['Red-Team Panel Rubric']),
      new FakeElement('p', {}, ['To avoid bias, evaluate independently.']),
      new FakeElement('img', { src: 'https://lazy.example/photo.png' }),
      new FakeElement('picture', {}, [new FakeElement('img', { src: 'https://lazy.example/p2.png' })]),
      new FakeElement('video', {}, ['video-fallback']),
      new FakeElement('svg', {}, [new FakeElement('text', {}, ['svg-label'])]),
      new FakeElement('iframe', { src: 'https://embed.example' }, ['iframe-fallback']),
      new FakeElement('script', {}, ['window.__evil = 1;']),
      new FakeElement('style', {}, ['.x { color: red; }']),
      new FakeElement('ul', {}, [
        new FakeElement('li', {}, ['First item']),
        new FakeElement('li', {}, ['Second item']),
      ]),
      new FakeElement('table', {}, [
        new FakeElement('thead', {}, [
          new FakeElement('tr', {}, [
            new FakeElement('th', {}, ['Criterion']),
            new FakeElement('th', {}, ['Score']),
          ]),
        ]),
        new FakeElement('tbody', {}, [
          new FakeElement('tr', {}, [
            new FakeElement('td', {}, ['Clarity']),
            new FakeElement('td', {}, ['5']),
          ]),
        ]),
      ]),
    ],
    { rectWidth, rectHeight: 300 },
  );
}

// ===========================================================================
// Scope E: DOM text extraction & hash compatibility
// ===========================================================================
test('E1: READ_DOM_SNAPSHOT_SCRIPT uses offscreen rendered container, strips media, cleans up, and keeps live DOM untouched', () => {
  const answerEl = buildRichAnswerElement(640);
  const originalChildCount = answerEl.childNodes.length;
  const { result, body, attachedSnapshots } = runSnapshotScript(answerEl, { innerTextMode: 'rendered' });

  // Live DOM must not be mutated
  assert.equal(answerEl.childNodes.length, originalChildCount);
  assert.ok(answerEl.querySelector('.citation'), 'live citation must remain untouched');
  assert.ok(answerEl.querySelector('img'), 'live img must remain untouched');
  assert.ok(answerEl.querySelector('svg'), 'live svg must remain untouched');

  // Offscreen host was attached with expected styles and stripped media, then removed
  assert.equal(body.childNodes.length, 0, 'offscreen host must be removed in finally');
  assert.equal(attachedSnapshots.length, 1);
  const snap = attachedSnapshots[0];
  assert.match(snap.style, /position:fixed/);
  assert.match(snap.style, /left:-100000px/);
  assert.match(snap.style, /top:0/);
  assert.match(snap.style, /visibility:visible/);
  assert.match(snap.style, /pointer-events:none/);
  assert.match(snap.style, /contain:layout style paint/);
  assert.equal(snap.wrapperStyles.length, 1);
  assert.match(snap.wrapperStyles[0], /width:640px/);
  assert.equal(snap.hasImg, false);
  assert.equal(snap.hasPicture, false);
  assert.equal(snap.hasVideo, false);
  assert.equal(snap.hasSvg, false);
  assert.equal(snap.hasIframe, false);
  assert.equal(snap.hasScript, false);
  assert.equal(snap.hasStyle, false);

  // Display text preserves block newlines and excludes citations/hidden/media
  assert.equal(result.answerCount, 1);
  assert.ok(result.lastAnswer.includes('before each score.\nRed-Team Panel Rubric\nTo avoid bias'));
  assert.ok(!result.lastAnswer.includes('score.Red-Team'));
  assert.ok(!result.lastAnswer.includes('RubricTo avoid'));
  assert.ok(!result.lastAnswer.includes('hidden-text'));
  assert.ok(!result.lastAnswer.includes('aria-hidden-text'));
  assert.ok(!result.lastAnswer.includes('svg-label'));
  assert.ok(!result.lastAnswer.includes('window.__evil'));

  // Legacy text equals exact detached-clone innerText (no block newlines)
  assert.ok(result.lastAnswerLegacy.includes('score.Red-Team Panel RubricTo avoid bias'));
  assert.equal(result.answersLegacy.length, 1);
});

test('E2: READ_DOM_SNAPSHOT_SCRIPT falls back to 800px width and block-aware walker when innerText is unavailable or throws', () => {
  for (const mode of ['undefined', 'flat', 'throw']) {
    const answerEl = buildRichAnswerElement(0);
    const { result, body, attachedSnapshots } = runSnapshotScript(answerEl, { innerTextMode: mode });

    assert.equal(body.childNodes.length, 0, `host must be cleaned up for mode=${mode}`);
    assert.match(attachedSnapshots[0].wrapperStyles[0], /width:800px/, `fallback width 800px for mode=${mode}`);
    assert.ok(result.lastAnswer.includes('before each score.\nRed-Team Panel Rubric\nTo avoid bias'));
    assert.ok(result.lastAnswer.includes('First item\nSecond item'));
    assert.ok(result.lastAnswer.includes('Criterion | Score\nClarity | 5'));
    assert.ok(!result.lastAnswer.includes('RubricTo avoid'));
    assert.ok(!result.lastAnswer.includes('Clarity5'));
    // Legacy text remains identical regardless of display extraction mode
    assert.ok(result.lastAnswerLegacy.includes('score.Red-Team Panel RubricTo avoid bias'));
  }
});

test('E3: hash input is unchanged for identical DOM across versions and hasNewDomAnswer prevents false recovery of old pending turns', () => {
  const elA = buildRichAnswerElement(640);
  const elB = buildRichAnswerElement(640);
  const { result: rendered } = runSnapshotScript(elA, { innerTextMode: 'rendered' });
  const { result: walked } = runSnapshotScript(elB, { innerTextMode: 'undefined' });

  // Identical DOM produces identical legacy hash regardless of rendered vs walker display text
  const legacyHash = hashDomAnswer(rendered.lastAnswerLegacy);
  assert.equal(hashDomAnswer(walked.lastAnswerLegacy), legacyHash);
  assert.notEqual(hashDomAnswer(rendered.lastAnswer), legacyHash, 'display text differs from legacy flat text');

  // Pending turn saved under v2.0.5 stores beforeLastAnswerHash computed from flat legacy text.
  // When readDomSnapshot returns the same unchanged answer now with newlines, hasNewDomAnswer MUST return false.
  const stalePending = { beforeCount: 1, beforeLastAnswerHash: legacyHash };
  assert.equal(hasNewDomAnswer(rendered, stalePending, ''), false);
  assert.equal(hasNewDomAnswer(walked, stalePending, ''), false);

  // When the DOM answer genuinely changes (different legacy text), hasNewDomAnswer returns true.
  const changedDom = {
    answerCount: 1,
    lastAnswer: 'New Heading\nBrand new answer content.',
    lastAnswerLegacy: 'New HeadingBrand new answer content.',
  };
  assert.equal(hasNewDomAnswer(changedDom, stalePending, ''), true);


});

// ===========================================================================
// Scope F: Slash-command did-you-mean
// ===========================================================================
test('F1: suggestSlashCommand matches prefixes and DL<=1 (len>=4) and ignores exact commands, paths, and prose', () => {
  // Prefix matches & case-insensitivity
  assert.equal(suggestSlashCommand('/recovery'), 'recover');
  assert.equal(suggestSlashCommand('/Recovery'), 'recover');
  assert.equal(suggestSlashCommand('/RECOVERY'), 'recover');
  assert.equal(suggestSlashCommand('/abandoned'), 'abandon');
  assert.equal(suggestSlashCommand('/syncing'), 'sync');
  assert.equal(suggestSlashCommand('/statuses'), 'status');

  // Damerau-Levenshtein distance <= 1 (length >= 4)
  assert.equal(suggestSlashCommand('/stauts'), 'status');
  assert.equal(suggestSlashCommand('/statsu'), 'status');
  assert.equal(suggestSlashCommand('/docter'), 'doctor');
  assert.equal(suggestSlashCommand('/model'), 'models');
  assert.equal(suggestSlashCommand('/recvoer'), 'recover');
  assert.equal(suggestSlashCommand('/sycn'), 'sync');
  assert.equal(suggestSlashCommand('/usag'), 'usage');

  // T3-wrapped request unwrapping
  const wrapped = '<t3_code_instructions>rules</t3_code_instructions>\n<user_request>\n/recovery\n</user_request>';
  assert.equal(suggestSlashCommand(wrapped), 'recover');

  // Negatives: exact valid commands must return null here and still parse normally
  for (const cmd of ['status', 'models', 'usage', 'recover', 'sync', 'abandon', 'doctor']) {
    assert.equal(suggestSlashCommand(`/${cmd}`), null, `exact /${cmd} must not trigger suggestion`);
    assert.deepEqual(parseSlashCommand(`/${cmd}`), { name: cmd, args: '' });
  }

  // Negatives: filesystem paths, multi-word text, normal prose, distant tokens, too short
  for (const input of [
    '/etc/hosts',
    '/usr/local/bin',
    '/recover now',
    '/recovery now',
    'what is /usr',
    'Please explain /recovery in Linux',
    'normal prose prompt',
    '/xyzzy',
    '/sink',
    '/foo',
    '/a',
    '/',
    '/1234',
  ]) {
    assert.equal(suggestSlashCommand(input), null, `input ${JSON.stringify(input)} must not be intercepted`);
  }
});

test('F2: ACP session/prompt replies locally for /recovery without calling daemon; passes /etc/hosts, prose, and exact commands through', async (t) => {
  const dir = tempDir(t, 'pplx-v206-acp-');
  const daemonCalls = [];
  const daemon = {
    call: async (method, params) => {
      daemonCalls.push({ method, params });
      if (method === 'session_recover') {
        return { recovered: false, message: 'No pending turn to recover.' };
      }
      if (method === 'session_status') {
        return {
          session: {
            sessionId: 's1',
            modelId: 'auto',
            thinking: 'auto',
            searchMode: 'search',
            citations: 'inline',
            webUrl: null,
            pending: null,
            history: [],
          },
          chromium: { installed: true, runningCdpPid: null, manualLoginActive: false, headless: true },
          cdpConnected: false,
          openTabs: 0,
          catalogAgeSeconds: 10,
          otherPendingCount: 2,
        };
      }
      return {
        session: { citations: 'off' },
        done: {
          type: 'done',
          answer: 'Mock answer',
          rawAnswer: 'Mock answer',
          revised: false,
          sources: [],
          webUrl: null,
          displayModel: null,
          substituted: false,
          completion: 'sse_complete',
          notices: [],
          backendUuid: null,
          contextUuid: null,
        },
      };
    },
  };

  async function sendPrompt(promptBlocks) {
    const chunks = [];
    const agent = createPerplexityAcpBuilder({ paths: { tempAttachmentsDir: dir }, daemon, version: '2.0.5' });
    const client = acp.client().onNotification('session/update', ({ params }) => {
      if (params.update.sessionUpdate === 'agent_message_chunk') {
        chunks.push(params.update.content.text);
      }
    });
    const res = await client.connectWith(agent, async (ctx) => {
      await ctx.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
      return ctx.request('session/prompt', { sessionId: 's1', prompt: promptBlocks });
    });
    return { res, text: chunks.join('') };
  }

  // 1. Typo /recovery -> intercepted locally, zero daemon calls
  const typoRes = await sendPrompt([{ type: 'text', text: '/recovery' }]);
  assert.equal(typoRes.res.stopReason, 'end_turn');
  assert.equal(typoRes.text, 'Unknown command `/recovery`. Did you mean `/recover`?');
  assert.equal(daemonCalls.length, 0);

  // 2. T3-wrapped /stauts -> intercepted locally, zero daemon calls
  const wrappedTypo = await sendPrompt([
    { type: 'text', text: '<t3_code_instructions>x</t3_code_instructions>\n<user_request>\n/stauts\n</user_request>' },
  ]);
  assert.equal(wrappedTypo.res.stopReason, 'end_turn');
  assert.equal(wrappedTypo.text, 'Unknown command `/stauts`. Did you mean `/status`?');
  assert.equal(daemonCalls.length, 0);

  // 3. Path /etc/hosts -> NOT intercepted, forwarded to session_prompt
  await sendPrompt([{ type: 'text', text: '/etc/hosts' }]);
  assert.equal(daemonCalls.length, 1);
  assert.equal(daemonCalls[0].method, 'session_prompt');

  // 4. Normal prose -> NOT intercepted, forwarded to session_prompt
  await sendPrompt([{ type: 'text', text: 'Explain what /recovery means' }]);
  assert.equal(daemonCalls.length, 2);
  assert.equal(daemonCalls[1].method, 'session_prompt');

  // 5. Exact valid command /recover -> still runs real session_recover
  const exactRecover = await sendPrompt([{ type: 'text', text: '/recover' }]);
  assert.equal(exactRecover.res.stopReason, 'end_turn');
  assert.equal(daemonCalls[2].method, 'session_recover');

  // 6. Exact valid command /status -> renders otherPendingCount warning
  const statusOut = await sendPrompt([{ type: 'text', text: '/status' }]);
  assert.match(statusOut.text, /2 other sessions have unresolved pending turns/);
  assert.match(statusOut.text, /perplexity-acp list/);
});

// ===========================================================================
// Scope G: Stale pending visibility (Store, Daemon doctor/status, CLI, UI)
// ===========================================================================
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

test('G1: StateStore countPending() and listPendingSessions(limit=5) find stale rows beyond listSessions 200 cap without leaking prompt text', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-v206-store-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'));
  t.after(() => {
    try {
      store.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const now = Date.now();
  const twoDaysAgo = now - 2 * 24 * 60 * 60 * 1000;
  const tenMinAgo = now - 10 * 60 * 1000;

  store.saveSession(
    makeSessionRecord('pending-oldest', {
      now: twoDaysAgo,
      webUrl: 'https://www.perplexity.ai/search/secret-thread-url',
      pending: {
        turnId: 't-old',
        prompt: 'TOP_SECRET_USER_PROMPT_OLD',
        promptHash: 'hash1',
        modelId: 'auto',
        thinking: 'auto',
        searchMode: 'search',
        beforeCount: 0,
        backendUuid: 'uuid-old',
        contextUuid: null,
        startedAt: twoDaysAgo,
      },
    }),
  );
  store.saveSession(
    makeSessionRecord('pending-newer', {
      now: tenMinAgo,
      webUrl: null,
      pending: {
        turnId: 't-new',
        prompt: 'TOP_SECRET_USER_PROMPT_NEW',
        promptHash: 'hash2',
        modelId: 'auto',
        thinking: 'auto',
        searchMode: 'search',
        beforeCount: 1,
        backendUuid: null,
        contextUuid: null,
        startedAt: tenMinAgo,
      },
    }),
  );

  // Add 210 newer clean sessions so pending rows fall outside listSessions(200)
  for (let i = 0; i < 210; i++) {
    store.saveSession(makeSessionRecord(`clean-${i}`, { now: now + i }));
  }

  const recent200 = store.listSessions();
  assert.equal(recent200.length, 200);
  assert.equal(recent200.some((s) => s.sessionId === 'pending-oldest'), false);

  // Dedicated queries must still find both pending rows
  assert.equal(store.countPending(), 2);
  const pendingList = store.listPendingSessions(5);
  assert.equal(pendingList.length, 2);
  assert.deepEqual(pendingList, [
    { sessionId: 'pending-oldest', startedAt: twoDaysAgo, hasWebUrl: true, hasBackendUuid: true },
    { sessionId: 'pending-newer', startedAt: tenMinAgo, hasWebUrl: false, hasBackendUuid: false },
  ]);
  assert.equal(store.listPendingSessions(1).length, 1);
  assert.equal(store.listPendingSessions(1)[0].sessionId, 'pending-oldest');

  // Must never auto-abandon
  assert.ok(store.getSession('pending-oldest')?.pending);
  assert.equal(store.countPending(), 2);
});

test('G2: Daemon doctor & session_status report pending turns safely with zero prompt/URL leak; formatters render CLI hints', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-v206-daemon-'));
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
  const oneDayAgo = now - 25 * 60 * 60 * 1000;
  const fiveMinAgo = now - 5 * 60 * 1000;

  daemon.store.saveSession(
    makeSessionRecord('sess-stale-1', {
      now: oneDayAgo,
      webUrl: 'https://www.perplexity.ai/search/private-slug-999',
      pending: {
        turnId: 't1',
        prompt: 'PRIVATE_PROMPT_CONTENT_DO_NOT_LEAK',
        promptHash: 'ph1',
        modelId: 'auto',
        thinking: 'auto',
        searchMode: 'search',
        beforeCount: 0,
        backendUuid: 'backend-1',
        contextUuid: null,
        startedAt: oneDayAgo,
      },
    }),
  );
  daemon.store.saveSession(
    makeSessionRecord('sess-recent-2', {
      now: fiveMinAgo,
      webUrl: null,
      pending: {
        turnId: 't2',
        prompt: 'SECOND_PRIVATE_PROMPT',
        promptHash: 'ph2',
        modelId: 'auto',
        thinking: 'auto',
        searchMode: 'search',
        beforeCount: 2,
        backendUuid: null,
        contextUuid: null,
        startedAt: fiveMinAgo,
      },
    }),
  );
  daemon.store.saveSession(makeSessionRecord('sess-clean', { now }));

  const report = await client.call('doctor', { liveProbe: false }, { autostart: false });
  assert.equal(report.pending.count, 2);
  assert.equal(report.pending.oldest.length, 2);
  assert.equal(report.pending.oldest[0].sessionId, 'sess-stale-1');
  assert.equal(report.pending.oldest[0].hasWebUrl, true);
  assert.equal(report.pending.oldest[0].hasBackendUuid, true);
  assert.ok(report.pending.oldest[0].ageMinutes >= 24 * 60);
  assert.equal(report.pending.oldest[1].sessionId, 'sess-recent-2');
  assert.equal(report.pending.oldest[1].hasWebUrl, false);
  assert.equal(report.pending.oldest[1].hasBackendUuid, false);

  const rawJson = JSON.stringify(report);
  assert.equal(rawJson.includes('PRIVATE_PROMPT_CONTENT_DO_NOT_LEAK'), false);
  assert.equal(rawJson.includes('SECOND_PRIVATE_PROMPT'), false);
  assert.equal(rawJson.includes('private-slug-999'), false);

  // session_status reports otherPendingCount accurately
  const cleanStatus = await client.call('session_status', { sessionId: 'sess-clean' }, { autostart: false });
  assert.equal(cleanStatus.otherPendingCount, 2);
  const pendingStatus = await client.call('session_status', { sessionId: 'sess-stale-1' }, { autostart: false });
  assert.equal(pendingStatus.otherPendingCount, 1);

  // Markdown & Human formatters include real CLI hints and stale warning
  const md = formatDoctorMarkdown(report);
  assert.match(md, /Pending Turns.*2 unresolved/);
  assert.match(md, /older than 24h/);
  assert.match(md, /perplexity-acp recover <sessionId>/);
  assert.match(md, /perplexity-acp abandon <sessionId>/);
  assert.match(md, /sess-stale-1/);
  assert.equal(md.includes('PRIVATE_PROMPT_CONTENT_DO_NOT_LEAK'), false);

  const human = formatHumanDoctor(report);
  assert.match(human, /Pending turns\s+2 unresolved/);
  assert.match(human, /perplexity-acp recover <sessionId>/);
  assert.match(human, /perplexity-acp abandon <sessionId>/);
  assert.match(human, /sess-stale-1/);

  // Formatters still work cleanly when report.pending is omitted (legacy/offline)
  const reportWithoutPending = { ...report };
  delete reportWithoutPending.pending;
  assert.doesNotThrow(() => formatDoctorMarkdown(reportWithoutPending));
  assert.doesNotThrow(() => formatHumanDoctor(reportWithoutPending));

  // formatHumanStatus shows warning only when pendingCount > 0
  const statusWithPending = formatHumanStatus({
    version: '2.0.5',
    daemonRunning: true,
    daemonPid: 123,
    cdpConnected: false,
    openTabs: 0,
    chromiumInstalled: true,
    headless: true,
    signedIn: true,
    modelCount: 5,
    pendingCount: 2,
  });
  assert.match(statusWithPending, /Pending turns\s+2 unresolved sessions — run `perplexity-acp list`/);
  const statusClean = formatHumanStatus({
    version: '2.0.5',
    daemonRunning: true,
    daemonPid: 123,
    cdpConnected: false,
    openTabs: 0,
    chromiumInstalled: true,
    headless: true,
    signedIn: true,
    modelCount: 5,
    pendingCount: 0,
  });
  assert.equal(statusClean.includes('Pending turns'), false);
});

test('G3: CLI doctor --bundle --offline emits valid JSON with pending summary and zero prompt/URL leak', (t) => {
  const dir = tempDir(t, 'pplx-v206-cli-');
  const paths = getRuntimePaths({ PERPLEXITY_ACP_HOME: dir });
  const store = new StateStore(paths.dbPath);
  const oldTs = Date.now() - 3 * 60 * 60 * 1000;
  store.saveSession(
    makeSessionRecord('offline-pending-1', {
      now: oldTs,
      webUrl: 'https://www.perplexity.ai/search/offline-secret-slug',
      pending: {
        turnId: 't-off',
        prompt: 'OFFLINE_SECRET_PROMPT',
        promptHash: 'h',
        modelId: 'auto',
        thinking: 'auto',
        searchMode: 'search',
        beforeCount: 0,
        backendUuid: 'off-uuid',
        contextUuid: null,
        startedAt: oldTs,
      },
    }),
  );
  store.close();

  const out = execFileSync(process.execPath, [CLI_PATH, 'doctor', '--bundle', '--offline'], {
    encoding: 'utf8',
    env: { ...process.env, PERPLEXITY_ACP_HOME: dir },
    timeout: 8000,
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.pending.count, 1);
  assert.equal(parsed.pending.oldest[0].sessionId, 'offline-pending-1');
  assert.equal(parsed.pending.oldest[0].hasWebUrl, true);
  assert.equal(parsed.pending.oldest[0].hasBackendUuid, true);
  assert.equal(out.includes('OFFLINE_SECRET_PROMPT'), false);
  assert.equal(out.includes('offline-secret-slug'), false);
});

// ===========================================================================
// Scope H: CDP Fetch rewrite hardening
// ===========================================================================
function createFetchTestClient(t, sendHandler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-v206-fetch-'));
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

  const listeners = new Map();
  let disconnectCb = null;
  const sent = [];
  const cdp = {
    isConnected: true,
    on: (ev, cb) => listeners.set(ev, cb),
    onDisconnect: (cb) => {
      disconnectCb = cb;
    },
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
  client.bindCdpListenersOnce();
  return { client, sent, listeners, logger, triggerDisconnect: () => disconnectCb?.() };
}

test('H1: handleFetchPaused decodes request.postDataEntries directly without calling nonexistent Fetch.getRequestPostData', async (t) => {
  const rawBody = JSON.stringify({
    query_str: 'Explain quantum tunneling',
    params: { model_preference: 'sonar' },
  });
  const mid = Math.floor(rawBody.length / 2);
  const { client, sent } = createFetchTestClient(t);

  client.armedRewrites.set('cdp-1', {
    cdpSessionId: 'cdp-1',
    prompt: 'Explain quantum tunneling',
    allowedFrom: ['sonar'],
    targetPreference: 'claude_think',
    rewritten: false,
  });

  await client.handleFetchPaused(
    {
      requestId: 'req-1',
      request: {
        hasPostData: true,
        postDataEntries: [
          { bytes: Buffer.from(rawBody.slice(0, mid), 'utf8').toString('base64') },
          { bytes: Buffer.from(rawBody.slice(mid), 'utf8').toString('base64') },
        ],
      },
    },
    'cdp-1',
  );

  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'Fetch.continueRequest');
  assert.equal(sent[0].params.requestId, 'req-1');
  const decoded = JSON.parse(Buffer.from(sent[0].params.postData, 'base64').toString('utf8'));
  assert.equal(decoded.params.model_preference, 'claude_think');
  assert.equal(client.armedRewrites.get('cdp-1').rewritten, true);
});

test('H2: rewritten Fetch.continueRequest error retries once with plain Fetch.continueRequest so request is never left paused', async (t) => {
  const rawBody = JSON.stringify({
    query_str: 'Retry test prompt',
    params: { model_preference: 'sonar' },
  });
  const { client, sent } = createFetchTestClient(t, async (method, params) => {
    if (method === 'Fetch.continueRequest' && params.postData) {
      throw new Error('CDP rejected rewritten postData');
    }
    return {};
  });

  client.armedRewrites.set('cdp-1', {
    cdpSessionId: 'cdp-1',
    prompt: 'Retry test prompt',
    allowedFrom: ['sonar'],
    targetPreference: 'claude_think',
    rewritten: false,
  });

  await client.handleFetchPaused(
    { requestId: 'req-2', request: { postData: rawBody, hasPostData: true } },
    'cdp-1',
  );

  assert.equal(sent.length, 2);
  assert.equal(sent[0].method, 'Fetch.continueRequest');
  assert.ok(sent[0].params.postData, 'first attempt sends rewritten postData');
  assert.equal(sent[1].method, 'Fetch.continueRequest');
  assert.deepEqual(sent[1].params, { requestId: 'req-2' });
  assert.equal(client.armedRewrites.get('cdp-1').rewritten, false);
});

test('H3: armedRewrites Map isolates two concurrent tabs without clobbering each other', async (t) => {
  const { client, sent, listeners, triggerDisconnect } = createFetchTestClient(t);

  client.armedRewrites.set('cdp-tab-A', {
    cdpSessionId: 'cdp-tab-A',
    prompt: 'Prompt for tab A',
    allowedFrom: ['sonar'],
    targetPreference: 'claude_think',
    rewritten: false,
  });
  client.armedRewrites.set('cdp-tab-B', {
    cdpSessionId: 'cdp-tab-B',
    prompt: 'Prompt for tab B',
    allowedFrom: ['sonar'],
    targetPreference: 'gpt_think',
    rewritten: false,
  });

  // Tab B pauses first, then Tab A pauses
  await client.handleFetchPaused(
    {
      requestId: 'req-B',
      request: {
        postData: JSON.stringify({ query_str: 'Prompt for tab B', params: { model_preference: 'sonar' } }),
      },
    },
    'cdp-tab-B',
  );
  await client.handleFetchPaused(
    {
      requestId: 'req-A',
      request: {
        postData: JSON.stringify({ query_str: 'Prompt for tab A', params: { model_preference: 'sonar' } }),
      },
    },
    'cdp-tab-A',
  );

  assert.equal(sent.length, 2);
  const decodedB = JSON.parse(Buffer.from(sent[0].params.postData, 'base64').toString('utf8'));
  const decodedA = JSON.parse(Buffer.from(sent[1].params.postData, 'base64').toString('utf8'));
  assert.equal(sent[0].sessionId, 'cdp-tab-B');
  assert.equal(decodedB.params.model_preference, 'gpt_think');
  assert.equal(sent[1].sessionId, 'cdp-tab-A');
  assert.equal(decodedA.params.model_preference, 'claude_think');

  // Target.targetDestroyed removes only that tab's armed rewrite
  client.tabs.set('sA', { acpSessionId: 'sA', targetId: 'tgt-A', cdpSessionId: 'cdp-tab-A', createdByAdapter: false });
  client.tabs.set('sB', { acpSessionId: 'sB', targetId: 'tgt-B', cdpSessionId: 'cdp-tab-B', createdByAdapter: false });
  listeners.get('Target.targetDestroyed')({ targetId: 'tgt-A' });
  assert.equal(client.armedRewrites.has('cdp-tab-A'), false);
  assert.equal(client.armedRewrites.has('cdp-tab-B'), true);

  // Disconnect clears remaining armed rewrites
  triggerDisconnect();
  assert.equal(client.armedRewrites.size, 0);
});

for (const kind of ['page text', 'saved file', 'remote file', 'no files', 'refused']) {
  test(`N5-2/C5-1/C5-2: ACP /recover renders ${kind}`, async (t) => {
    const chunks = [];
    const recovered = kind !== 'refused';
    const message = kind === 'page text'
      ? 'Recovered from the page text; formatting and citations unavailable.'
      : recovered ? 'Recovered finished Perplexity turn without resending.' : 'Could not corroborate a completed answer.';
    const files = kind === 'saved file' ? [{ filename: 'report.csv', localPath: '/mock/downloads/report.csv' }]
      : kind === 'remote file' ? [{ filename: 'report.csv' }] : [];
    const agent = createPerplexityAcpBuilder({
      paths: { tempAttachmentsDir: tempDir(t) }, version: 'test', daemon: {
        call: async (method) => {
          assert.equal(method, 'session_recover');
          return { recovered, message, answer: recovered ? 'Recovered answer.' : undefined,
            session: { webUrl: 'https://www.perplexity.ai/search/mock-thread', history: [{ generatedFiles: files }] } };
        },
      },
    });
    const client = acp.client().onNotification('session/update', ({ params }) => {
      if (params.update.sessionUpdate === 'agent_message_chunk') chunks.push(params.update.content.text);
    });
    await client.connectWith(agent, async (ctx) => {
      await ctx.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
      return ctx.request('session/prompt', { sessionId: 's1', prompt: [{ type: 'text', text: '/recover' }] });
    });
    const text = chunks.join('');
    assert.ok(text.includes(message));
    if (recovered) assert.match(text, /Recovered answer\./);
    if (kind === 'saved file') {
      assert.match(text, /Saved Perplexity file/);
      assert.match(text, /\/mock\/downloads\/report.csv/);
    } else if (kind === 'remote file') {
      assert.match(text, /Downloadable file generated in Perplexity/);
      assert.match(text, /Perplexity Web/);
    } else {
      assert.doesNotMatch(text, /Saved Perplexity file|Downloadable file/);
      if (kind !== 'page text') assert.doesNotMatch(text, /formatting and citations unavailable/);
    }
  });
}
