import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChatContext } from '../src/chat-context.js';

test('always retains the complete current question and does not mutate history', () => {
  const history = [];
  for (let i = 0; i < 30; i += 1) history.push(
    { role: 'user', content: 'вопрос ' + i },
    { role: 'assistant', content: 'ответ ' + i + ' '.repeat(2000) }
  );
  const before = structuredClone(history);
  const current = 'Исходный вопрос, который обязан остаться полностью.';
  const messages = buildChatContext({ systemPrompt: 'system', history, current, maxChars: 4000 });
  assert.equal(messages[0].content, 'system');
  assert.equal(messages.at(-1).content, current);
  assert.deepEqual(history, before);
  assert.ok(messages.some(message => message.role === 'user' && message.content === 'вопрос 29'));
});

test('history is kept as whole user/assistant turns', () => {
  const history = [
    { role: 'user', content: 'old question' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'new question' },
    { role: 'assistant', content: 'new answer' }
  ];
  const messages = buildChatContext({ history, current: 'current question', maxChars: 1000 });
  assert.deepEqual(messages.map(message => message.content), ['old question', 'old answer', 'new question', 'new answer', 'current question']);
});

test('throws instead of truncating an oversized current question', () => {
  assert.throws(() => buildChatContext({ current: 'x'.repeat(1000), maxChars: 100 }), /слишком велик/);
});
