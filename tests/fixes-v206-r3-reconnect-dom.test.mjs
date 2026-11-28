import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { hashDomAnswer, hasNewDomAnswer, READ_DOM_SNAPSHOT_SCRIPT } from '../dist/perplexity/client.js';

// ===========================================================================
// Item 2: READ_DOM_SNAPSHOT_SCRIPT display-text UI chrome & KaTeX
// ===========================================================================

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

  removeAttribute(name) {
    delete this.attrs[name];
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
    if (connected && this._trace) this._trace.push(`innerText:${this._label ?? this.tagName}`);
    if (!connected) return this._detachedInnerText();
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
      if (/^(H[1-6]|P|DIV|LI|PRE|BLOCKQUOTE|SECTION|ARTICLE|TABLE|THEAD|TBODY|UL|OL|HEADER)$/.test(tag)) {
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
      return String(this.attrs.class || '').split(/\s+/).includes(cls);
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

// Exact v2.0.5 extractText for byte-identity verification
function v205ExtractText(root) {
  const clone = root.cloneNode(true);
  clone.querySelectorAll('.citation,[hidden],[aria-hidden="true"],script,style').forEach((n) => n.remove());
  return (clone.innerText || '').trim();
}

function runSnapshot(rootEls, options = {}) {
  const body = new FakeElement('body');
  const trace = options.trace ?? [];
  const markDocBody = (el, mode) => {
    if (el instanceof FakeElement) {
      el._docBody = body;
      if (mode !== undefined) el._innerTextMode = mode;
      for (const c of el.childNodes) markDocBody(c, mode);
    }
  };
  for (const el of rootEls) markDocBody(el, options.innerTextMode ?? 'rendered');

  const origAppend = body.appendChild.bind(body);
  body.appendChild = (child) => {
    trace.push('body.appendChild');
    return origAppend(child);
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
  return { result, body, trace };
}

test('R4-1a: READ_DOM_SNAPSHOT_SCRIPT strips only Copy/Copied buttons inside or immediately before <pre>, keeping legacy byte-identical to v2.0.5', () => {
  const answerEl = new FakeElement(
    'div',
    { class: 'answer' },
    [
      new FakeElement('p', {}, [
        'Click ',
        new FakeElement('button', {}, ['Copy']),
        ' in settings to duplicate a key.',
      ]),
      // Button inside <pre> with exact text "Copy" (stripped)
      new FakeElement('pre', {}, [
        new FakeElement('div', { class: 'flex justify-between' }, [
          new FakeElement('span', {}, ['python']),
          new FakeElement('button', { 'aria-label': 'Copy code' }, ['Copy']),
        ]),
        new FakeElement('code', { class: 'language-python' }, ['print("Copy")']),
      ]),
      // Button inside element immediately preceding <pre> with padded/mixed-case "  Copied  " (stripped)
      new FakeElement('div', { class: 'code-wrapper' }, [
        new FakeElement('div', { class: 'flex items-center' }, [
          new FakeElement('span', {}, ['typescript']),
          new FakeElement('button', {}, ['  Copied  ']),
        ]),
        new FakeElement('pre', {}, [
          new FakeElement('code', { class: 'language-typescript' }, ['const n = 42;']),
        ]),
      ]),
      // Button directly preceding <pre> with uppercase "COPIED" (stripped)
      new FakeElement('div', { class: 'direct-btn' }, [
        new FakeElement('button', {}, ['COPIED']),
        new FakeElement('pre', {}, [new FakeElement('code', {}, ['echo direct'])]),
      ]),
      // Button inside <pre> with inner <svg> + "copy" (svg stripped first, then button stripped)
      new FakeElement('pre', {}, [
        new FakeElement('button', {}, [new FakeElement('svg', {}, ['icon']), 'copy']),
        new FakeElement('code', {}, ['echo svg-copy']),
      ]),
      // Non-matching button text ("Copy code") and non-button role="button" inside <pre> MUST be preserved
      new FakeElement('pre', {}, [
        new FakeElement('button', {}, ['Copy code']),
        new FakeElement('span', { role: 'button' }, ['Copy']),
        new FakeElement('code', {}, ['echo keep']),
      ]),
      // Prose list containing <button>Copy</button> immediately before <pre> MUST be preserved
      new FakeElement('ul', {}, [
        new FakeElement('li', {}, ['Press ', new FakeElement('button', {}, ['Copy']), ' in the menu.']),
      ]),
      new FakeElement('pre', {}, [new FakeElement('code', {}, ['echo after-list'])]),
      // Trailing prose <button>Copy</button> not near any <pre> MUST be preserved
      new FakeElement('p', {}, ['Or tap ', new FakeElement('button', {}, ['Copied']), ' later.']),
    ],
    { rectWidth: 640 },
  );

  const expectedLegacy = v205ExtractText(answerEl);
  const originalChildCount = answerEl.childNodes.length;

  for (const mode of ['rendered', 'undefined']) {
    const cloneInput = answerEl.cloneNode(true);
    const { result, body } = runSnapshot([cloneInput], { innerTextMode: mode });

    assert.equal(body.childNodes.length, 0);
    assert.equal(cloneInput.childNodes.length, originalChildCount, `live DOM untouched (${mode})`);
    assert.equal(result.lastAnswerLegacy, expectedLegacy, `legacy byte-identical to v2.0.5 (${mode})`);
    assert.equal(
      hasNewDomAnswer(result, { beforeCount: 1, beforeLastAnswerHash: hashDomAnswer(expectedLegacy) }, ''),
      false,
      `legacy hash preserves v2.0.5 upgrade compatibility (${mode})`,
    );

    const display = result.lastAnswer;
    // Inline <button>Copy</button>/<button>Copied</button> in prose (<p>, <ul>) are preserved
    assert.ok(display.includes('Click Copy in settings to duplicate a key.'), `inline Copy button in <p> before <pre> preserved (${mode}): ${display}`);
    assert.ok(display.includes('Press Copy in the menu.'), `inline Copy button in <ul> before <pre> preserved (${mode}): ${display}`);
    assert.ok(display.includes('Or tap Copied later.'), `trailing inline Copied button in <p> preserved (${mode}): ${display}`);
    // Exact Copy/Copied buttons inside or in code headers immediately before <pre> are stripped
    assert.ok(!display.includes('pythonCopy'), `python Copy button stripped (${mode}): ${display}`);
    assert.ok(!display.includes('typescriptCopied') && !display.includes('typescript\nCopied'), `typescript Copied button stripped (${mode}): ${display}`);
    assert.ok(!display.includes('COPIED'), `direct COPIED button stripped (${mode}): ${display}`);
    assert.ok(!display.includes('icon') && !display.includes('copyecho'), `svg+copy button stripped (${mode}): ${display}`);
    // Language labels, code, non-exact button text, and role="button" inside <pre> are preserved
    assert.ok(display.includes('python'), `language span preserved (${mode}): ${display}`);
    assert.ok(display.includes('typescript'), `typescript span preserved (${mode}): ${display}`);
    assert.ok(display.includes('print("Copy")'), `code content preserved (${mode}): ${display}`);
    assert.ok(display.includes('const n = 42;'), `ts code preserved (${mode}): ${display}`);
    assert.ok(display.includes('echo direct'), `direct code preserved (${mode}): ${display}`);
    assert.ok(display.includes('echo svg-copy'), `svg-copy code preserved (${mode}): ${display}`);
    assert.ok(display.includes('echo after-list'), `after-list code preserved (${mode}): ${display}`);
    assert.ok(display.includes('Copy code'), `non-exact Copy code button preserved (${mode}): ${display}`);
    assert.ok(display.includes('Copyecho keep') || display.includes('Copy\necho keep') || display.includes('Copy codeCopyecho keep'), `role=button inside <pre> preserved (${mode}): ${display}`);
  }
});

test('R4-1b: READ_DOM_SNAPSHOT_SCRIPT preserves inline buttons, role=button prose, tight-list labels, and headings before code blocks', () => {
  const answerEl = new FakeElement(
    'div',
    { class: 'answer' },
    [
      // Inline buttons, role=button, role=toolbar, aria-label/data-testid controls in prose
      new FakeElement('div', { class: 'actions' }, [
        new FakeElement('p', {}, [
          'Use ',
          new FakeElement('button', {}, ['Share']),
          ' or ',
          new FakeElement('span', { role: 'button' }, ['Export']),
          ' to save.',
        ]),
        new FakeElement('div', { role: 'toolbar' }, ['ToolbarProse']),
        new FakeElement('span', { 'aria-label': 'Copy text' }, ['CopyAriaText']),
        new FakeElement('span', { 'data-testid': 'copy-code-button' }, ['CopyTestIdText']),
      ]),
      // R3-17 Case 1: tight-list bold language labels immediately preceding <pre>
      new FakeElement('p', {}, ['Examples by language:']),
      new FakeElement('ul', {}, [
        new FakeElement('li', {}, [
          new FakeElement('strong', {}, ['Python']),
          '\n',
          new FakeElement('pre', {}, [new FakeElement('code', { class: 'language-python' }, ['print(1)'])]),
        ]),
        new FakeElement('li', {}, [
          new FakeElement('strong', {}, ['JavaScript']),
          '\n',
          new FakeElement('pre', {}, [new FakeElement('code', { class: 'language-javascript' }, ['console.log(1)'])]),
        ]),
      ]),
      // R3-17 Case 2: heading wrapped with copy-link button before a code block
      new FakeElement('div', {}, [
        new FakeElement('h3', {}, ['Installation']),
        new FakeElement('button', { 'aria-label': 'Copy link' }, []),
      ]),
      new FakeElement('div', {}, [
        new FakeElement('pre', {}, [new FakeElement('code', {}, ['npm i x'])]),
      ]),
      // Heading wrapped with a Copy button directly before <pre>: heading preserved, only Copy stripped
      new FakeElement('div', {}, [
        new FakeElement('h3', {}, ['Setup']),
        new FakeElement('button', {}, ['Copy']),
      ]),
      new FakeElement('pre', {}, [new FakeElement('code', {}, ['npm run build'])]),
      // Direct heading before <pre>
      new FakeElement('h3', {}, ['Usage']),
      new FakeElement('pre', {}, [new FakeElement('code', { class: 'language-python' }, ['x = 1'])]),
      // Non-toolbar card with prose and a button
      new FakeElement('div', { class: 'note-card' }, [
        new FakeElement('p', {}, ['This prose paragraph stays intact even with a button beside it.']),
        new FakeElement('button', {}, ['Expand']),
      ]),
      // KaTeX follows round-2 behavior (aria-hidden removed, visible text kept, no TeX rewriting)
      new FakeElement('p', {}, [
        'Energy: ',
        new FakeElement('span', { class: 'katex' }, [
          new FakeElement('span', { class: 'katex-mathml' }, ['E=mc2']),
          new FakeElement('span', { class: 'katex-html', 'aria-hidden': 'true' }, ['E = mc2']),
        ]),
      ]),
    ],
    { rectWidth: 680 },
  );

  const expectedLegacy = v205ExtractText(answerEl);

  for (const mode of ['rendered', 'undefined']) {
    const { result } = runSnapshot([answerEl.cloneNode(true)], { innerTextMode: mode });
    assert.equal(result.lastAnswerLegacy, expectedLegacy, `legacy byte-identical to v2.0.5 (${mode})`);

    const display = result.lastAnswer;
    // Inline interactive / role=button / copy-testid prose preserved
    assert.ok(display.includes('Use Share or Export to save.'), `inline button & role=button prose preserved (${mode}): ${display}`);
    assert.ok(display.includes('ToolbarProse'), `role=toolbar prose preserved (${mode}): ${display}`);
    assert.ok(display.includes('CopyAriaText'), `aria-label copy prose preserved (${mode}): ${display}`);
    assert.ok(display.includes('CopyTestIdText'), `data-testid copy prose preserved (${mode}): ${display}`);
    assert.ok(display.includes('Expand'), `Expand button preserved (${mode}): ${display}`);
    // Tight-list labels before code blocks preserved (R3-17 case 1)
    assert.ok(display.includes('Python'), `tight-list bold Python preserved (${mode}): ${display}`);
    assert.ok(display.includes('JavaScript'), `tight-list bold JavaScript preserved (${mode}): ${display}`);
    assert.ok(display.includes('print(1)'), `python code preserved (${mode}): ${display}`);
    assert.ok(display.includes('console.log(1)'), `js code preserved (${mode}): ${display}`);
    // Headings and heading wrappers before code blocks preserved (R3-17 case 2)
    assert.ok(display.includes('Installation'), `wrapped heading before code block preserved (${mode}): ${display}`);
    assert.ok(display.includes('npm i x'), `installation code preserved (${mode}): ${display}`);
    assert.ok(display.includes('Setup\nnpm run build'), `heading preserved when Copy button stripped (${mode}): ${display}`);
    assert.ok(display.includes('Usage\nx = 1'), `direct heading before <pre> preserved (${mode}): ${display}`);
    assert.ok(
      display.includes('This prose paragraph stays intact even with a button beside it.'),
      `prose beside button preserved (${mode}): ${display}`,
    );
    // KaTeX round-2 behavior: aria-hidden subtree stripped, visible text kept
    assert.ok(display.includes('Energy: E=mc2'), `KaTeX round-2 visible text preserved (${mode}): ${display}`);
    assert.ok(!display.includes('E = mc2'), `aria-hidden katex-html stripped (${mode}): ${display}`);
  }
});

test('R4-1c: single-host batching order is preserved with Copy-button stripping across multiple answers', () => {
  const trace = [];
  const makeTurn = (label, code) =>
    new FakeElement(
      'div',
      { class: 'answer' },
      [
        new FakeElement('div', { class: 'code-wrap' }, [
          new FakeElement('div', {}, [new FakeElement('span', {}, ['js']), new FakeElement('button', {}, ['Copy'])]),
          new FakeElement('pre', {}, [new FakeElement('code', { class: 'language-js' }, [code])]),
        ]),
      ],
      { rectWidth: 600, rectHeight: 100, trace, label },
    );

  const { result, body } = runSnapshot([makeTurn('t1', 'a();'), makeTurn('t2', 'b();'), makeTurn('t3', 'c();')], {
    innerTextMode: 'rendered',
    trace,
  });

  assert.equal(body.childNodes.length, 0);
  assert.deepEqual(result.answers, ['js\na();', 'js\nb();', 'js\nc();']);
  assert.equal(trace.filter((e) => e === 'body.appendChild').length, 1);
  assert.equal(trace.filter((e) => e === 'body.removeChild').length, 1);
  const appendIdx = trace.indexOf('body.appendChild');
  const rectIndices = trace.map((e, i) => (e.startsWith('rect:') ? i : -1)).filter((i) => i !== -1);
  assert.equal(rectIndices.length, 3);
  assert.ok(rectIndices.every((i) => i < appendIdx), 'all live rect reads precede single host append');
});
