import test from 'node:test';
import assert from 'node:assert/strict';
import { versionedReplyMarkup, parseVersionedCallback, isCurrentUiCallback } from '../src/ui.js';
test('versions callback buttons and preserves URL buttons', () => {
  const result = versionedReplyMarkup({ inline_keyboard: [[{ text: 'Go', callback_data: 'menu' }, { text: 'Docs', url: 'https://example.com' }]] }, 8);
  assert.equal(result.inline_keyboard[0][0].callback_data, 'u:8:menu');
  assert.equal(result.inline_keyboard[0][1].url, 'https://example.com');
});
test('enforces Telegram callback_data byte limit', () => {
  assert.throws(() => versionedReplyMarkup({ inline_keyboard: [[{ callback_data: 'x'.repeat(60) }]] }, 123), /64 bytes/);
});
test('rejects stale callback revisions and wrong interface messages', () => {
  const user = { ui_revision: 4, ui_message_id: 50, ui_chat_id: '123' };
  const args = { callbackData: 'u:4:menu', messageId: 50, chatId: 123, user };
  assert.deepEqual(parseVersionedCallback(args.callbackData), { revision: 4, data: 'menu' });
  assert.equal(isCurrentUiCallback(args), true);
  assert.equal(isCurrentUiCallback({ ...args, callbackData: 'u:3:menu' }), false);
  assert.equal(isCurrentUiCallback({ ...args, messageId: 49 }), false);
});
