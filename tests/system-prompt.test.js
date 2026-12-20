import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_SYSTEM_PROMPT_LENGTH, normalizeSystemPrompt } from '../src/system-prompt.js';

test('normalizes and preserves multiline system prompts', () => {
  assert.equal(normalizeSystemPrompt('  Be concise.\\nUse examples.  '), 'Be concise.\\nUse examples.');
});

test('rejects empty system prompts', () => {
  assert.throws(() => normalizeSystemPrompt('  \\n  '), /не может быть пустым/);
});

test('rejects non-text system prompt values', () => {
  assert.throws(() => normalizeSystemPrompt(null), /обычным текстом/);
});

test('enforces the 3000-character limit', () => {
  assert.equal(normalizeSystemPrompt('x'.repeat(MAX_SYSTEM_PROMPT_LENGTH)).length, MAX_SYSTEM_PROMPT_LENGTH);
  assert.throws(() => normalizeSystemPrompt('x'.repeat(MAX_SYSTEM_PROMPT_LENGTH + 1)), /3000 символов/);
});
