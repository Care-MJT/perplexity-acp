import assert from 'node:assert/strict';
import test from 'node:test';
import { compareAnswerTokens } from '../dist/perplexity/citations.js';

test('ordered-list token relations preserve missing-tail direction', () => {
  assert.equal(compareAnswerTokens('1. Install Node.\n2. Run npm test.', 'Install Node.\nRun npm test.'), 'equal');
  assert.equal(compareAnswerTokens('1. Install Node.', 'Install Node.\nRun npm test.'), 'first_is_prefix');
  assert.equal(compareAnswerTokens('1. Install Node.\n2. Run npm test.', 'Install Node.'), 'second_is_prefix');
});
