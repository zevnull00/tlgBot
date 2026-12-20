import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SYSTEM_PROMPT, MAX_SYSTEM_PROMPT_LENGTH, buildStageSystemPrompt,
  getActiveSystemPrompt, isAgentSystemPromptDocument, normalizeSystemPrompt
} from '../src/system-prompt.js';

test('normalizes and preserves multiline system prompts', () => {
  assert.equal(normalizeSystemPrompt('  Be concise.\nUse examples.  '), 'Be concise.\nUse examples.');
});

test('rejects empty and non-text system prompts', () => {
  assert.throws(() => normalizeSystemPrompt('  \n  '), /не может быть пустым/);
  assert.throws(() => normalizeSystemPrompt(null), /обычным текстом/);
});

test('enforces the prompt length limit', () => {
  assert.equal(normalizeSystemPrompt('x'.repeat(MAX_SYSTEM_PROMPT_LENGTH)).length, MAX_SYSTEM_PROMPT_LENGTH);
  assert.throws(() => normalizeSystemPrompt('x'.repeat(MAX_SYSTEM_PROMPT_LENGTH + 1)), /6000 символов/);
});

test('uses the default prompt until a user override is set', () => {
  assert.equal(getActiveSystemPrompt(''), DEFAULT_SYSTEM_PROMPT);
  assert.equal(getActiveSystemPrompt('custom'), 'custom');
});

test('adds strict stage instructions to selector, analysis and edit calls', () => {
  assert.match(buildStageSystemPrompt('', 'select_files'), /только JSON/);
  assert.match(buildStageSystemPrompt('', 'repo_edit'), /commit_message/);
  assert.match(buildStageSystemPrompt('', 'repo_read'), /анализ уже прочитанных файлов/);
});

test('recognizes the pasted multi-stage prompt document', () => {
  const value = '=== ОСНОВНОЕ (все этапы) ===\n=== ДОБАВКА: выбор файлов ===\n=== ДОБАВКА: ответ ===\n=== ДОБАВКА: подготовка правок ===';
  assert.equal(isAgentSystemPromptDocument(value), true);
  assert.equal(isAgentSystemPromptDocument('Покажи список файлов репозитория'), false);
});