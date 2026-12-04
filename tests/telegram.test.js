import test from 'node:test';
import assert from 'node:assert/strict';
import { deleteMessage, editText, markdownToTelegramHtml, sendText } from '../src/telegram.js';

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
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [] },
    });
    assert.equal(result.message_id, 55);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('converts common Markdown into safe Telegram HTML', () => {
  const html = markdownToTelegramHtml([
    '# Заголовок',
    '**Жирный текст** и *курсив* и _курсив с подчёркиванием_ и ~~зачёркнутый~~',
    '- первый пункт',
    '- второй пункт',
    'Фрагмент \x60const x = 1 < 2;\x60',
    '\x60\x60\x60js',
    'if (a < b && b > 0) return true;',
    '\x60\x60\x60',
    '[Ссылка](https://example.com/?a=1&b=2)',
    'Не HTML: <script>alert("x")</script>'
  ].join('\n'));

  assert.ok(html.includes('<b>Заголовок</b>'));
  assert.ok(html.includes('<b>Жирный текст</b>'));
  assert.ok(html.includes('<i>курсив</i>'));
  assert.ok(html.includes('<i>курсив с подчёркиванием</i>'));
  assert.ok(html.includes('<s>зачёркнутый</s>'));
  assert.ok(html.includes('• первый пункт'));
  assert.ok(html.includes('<code>const x = 1 &lt; 2;</code>'));
  assert.ok(html.includes('<pre>if (a &lt; b &amp;&amp; b &gt; 0) return true;</pre>'));
  assert.ok(html.includes('<a href="https://example.com/?a=1&amp;b=2">Ссылка</a>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('<script>'));
});

test('sendText enables HTML parse mode and renders Markdown before sending', async () => {
  const originalFetch = globalThis.fetch;
  let payload = null;
  globalThis.fetch = async (_url, options) => {
    payload = JSON.parse(options.body);
    return new Response(JSON.stringify({
      ok: true,
      result: { message_id: 77, chat: { id: 123 }, text: 'Жирный' },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    await sendText('bot-token', 123, '**Жирный**');
    assert.equal(payload.parse_mode, 'HTML');
    assert.equal(payload.text, '<b>Жирный</b>');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('Telegram API requests have a bounded timeout', async () => {
  const originalFetch = globalThis.fetch;
  let requestOptions;
  globalThis.fetch = async (_url, options) => {
    requestOptions = options;
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  };
  try {
    await sendText('bot-token', 123, 'hello');
    assert.ok(requestOptions.signal instanceof AbortSignal);
    assert.equal(requestOptions.signal.aborted, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('deleteMessage removes the previous inline menu page', async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl = '';
  let requestPayload = null;
  globalThis.fetch = async (url, options) => {
    requestUrl = String(url);
    requestPayload = JSON.parse(options.body);
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  };
  try {
    assert.equal(await deleteMessage('bot-token', 123, 456), true);
    assert.match(requestUrl, /\/botbot-token\/deleteMessage$/);
    assert.deepEqual(requestPayload, { chat_id: 123, message_id: 456 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sendText splits long formatted answers into valid balanced HTML messages', async () => {
  const originalFetch = globalThis.fetch;
  const payloads = [];
  globalThis.fetch = async (_url, options) => {
    payloads.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ ok: true, result: { message_id: payloads.length } }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  };
  const source = '**Начало** ' + 'текст🙂 '.repeat(700) + ' **конец**';
  try {
    await sendText('bot-token', 123, source);
    assert.ok(payloads.length > 1);
    assert.ok(payloads.every(item => item.parse_mode === 'HTML' && item.text.length <= 4096));
    assert.ok(payloads[0].text.startsWith('<b>Начало</b>'));
    assert.ok(payloads.at(-1).text.endsWith('<b>конец</b>'));
    for (const item of payloads) {
      assert.equal(item.text.split('<b>').length, item.text.split('</b>').length);
    }
    assert.ok(payloads.map(item => item.text.split('<b>').join('').split('</b>').join('')).join('').includes('текст🙂'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('renders Markdown tables as readable mobile-friendly Telegram rows', () => {
  const html = markdownToTelegramHtml([
    '| Параметр | Технология A | Технология B | Технология C |',
    '|---|---:|---:|---:|',
    '| Скорость | 120 ms | 95 ms | 130 ms |',
    '| Память | 256 MB | 180 MB | 300 MB |',
    '| Поддержка | ✅ | ✅ | ❌ |',
  ].join('\\n'));

  assert.ok(html.includes('<b>Скорость</b>'));
  assert.ok(html.includes('• <b>Технология A:</b> 120 ms'));
  assert.ok(html.includes('• <b>Технология B:</b> 95 ms'));
  assert.ok(html.includes('<b>Память</b>'));
  assert.ok(html.includes('• <b>Технология C:</b> 300 MB'));
  assert.ok(!html.includes('|---'));
  assert.ok(!html.includes('| Технология'));
});
