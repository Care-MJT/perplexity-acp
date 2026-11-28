import assert from 'node:assert/strict';
import test from 'node:test';
import { compareAnswerTokens } from '../dist/perplexity/citations.js';

// DOM innerText is rendered plain text; streamed text is Markdown with citations.
const STREAMED_MD = [
  '## Overview',
  '',
  'The **Eiffel Tower** is in *Paris* [1]. See [the docs](https://example.com/a) for more.',
  '',
  '- First point',
  '- Second point [2]',
].join('\n');
const DOM_SAME = [
  'Overview',
  'The Eiffel Tower is in Paris. See the docs for more.',
  'First point',
  'Second point',
].join('\n');

test('compareAnswerTokens ignores markdown, citations and link targets', () => {
  assert.equal(compareAnswerTokens(STREAMED_MD, DOM_SAME), 'equal');
  assert.equal(compareAnswerTokens('Hello **world**', 'Hello world and more'), 'first_is_prefix');
  assert.equal(compareAnswerTokens('Hello world and more', 'Hello world'), 'second_is_prefix');
  assert.equal(compareAnswerTokens('The answer is 42.', 'The answer is 43.'), 'diverged');
  assert.equal(compareAnswerTokens('東京は日本の首都です [1]', '東京は日本の首都です'), 'equal');
});
