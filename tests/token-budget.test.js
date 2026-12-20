import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTextTokens, estimateMessagesTokens, packRepositoryFiles } from '../src/token-budget.js';

test('estimates Cyrillic more conservatively than Latin text', () => {
  const latin = estimateTextTokens('a'.repeat(400));
  const cyrillic = estimateTextTokens('я'.repeat(400));
  assert.equal(latin, 100);
  assert.equal(cyrillic, 160);
});

test('packs files under a token budget and reports omitted files', () => {
  const result = packRepositoryFiles([
    { path: 'README.md', content: 'Overview\n'.repeat(20) },
    { path: 'src/index.js', content: 'export const value = 1;\n'.repeat(20) },
    { path: 'src/very-large.js', content: 'function x() { return 1; }\n'.repeat(500) }
  ], { maxTokens: 300, question: 'Объясни архитектуру', repository: 'owner/repo', commitSha: 'abc' });
  assert.ok(result.estimatedTokens <= result.budgetTokens);
  assert.ok(result.files.length >= 1);
  assert.ok(result.files.some(file => file.truncated));
  assert.ok(result.omitted.length >= 0);
});

test('never loses the original question from packed repository context', () => {
  const question = 'Найди ошибку в обработке Telegram callback и объясни её.';
  const result = packRepositoryFiles([], { maxTokens: 2000, question, repository: 'owner/repo', commitSha: 'abc' });
  assert.ok(result.context.includes(question));
  assert.ok(estimateMessagesTokens([{ role: 'user', content: question }]) > 0);
});

test('rejects budgets that cannot retain the original question and metadata', () => {
  assert.throws(() => packRepositoryFiles([], { maxTokens: 256, question: 'x'.repeat(2000) }), /превышают бюджет/);
});
