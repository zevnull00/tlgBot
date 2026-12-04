import test from 'node:test';
import assert from 'node:assert/strict';
import { editText } from '../src/telegram.js';

test('editText updates the persistent Telegram progress message', async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl = '';
  let requestPayload = null;
  globalThis.fetch = async (url, options) => {
    requestUrl = String(url);
    requestPayload = JSON.parse(options.body);
    return new Response(JSON.stringify({
      ok: true,
      result: { message_id: 55, chat: { id: 123 }, text: '✅ Готово' },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    const result = await editText('bot-token', 123, 55, '✅ Готово', {
      reply_markup: { inline_keyboard: [] },
    });
    assert.match(requestUrl, /\/botbot-token\/editMessageText$/);
    assert.deepEqual(requestPayload, {
      chat_id: 123,
      message_id: 55,
      text: '✅ Готово',
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [] },
    });
    assert.equal(result.message_id, 55);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
