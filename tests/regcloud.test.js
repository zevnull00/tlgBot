import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompletion, getModels, cleanModelText } from '../src/regcloud.js';

test('REG.RU completion requests have a bounded timeout signal', async () => {
  const originalFetch = globalThis.fetch;
  let requestOptions;
  globalThis.fetch = async (_url, options) => {
    requestOptions = options;
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200 });
  };
  try {
    const result = await createCompletion('api-key', { model: 'test-model', messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(result.answer, 'ok');
    assert.ok(requestOptions.signal instanceof AbortSignal);
    assert.equal(requestOptions.signal.aborted, false);
  } finally { globalThis.fetch = originalFetch; }
});

test('retries once on empty stop completion with the same messages and lower temperature', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  const responses = [
    { choices: [{ message: { content: ' ' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 0 } },
    { choices: [{ message: { content: 'Повторный ответ' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4 } }
  ];
  globalThis.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(JSON.stringify(responses.shift()), { status: 200 });
  };
  try {
    const messages = [{ role: 'user', content: 'Исходный запрос' }];
    const result = await createCompletion('api-key', { model: 'test-model', messages });
    assert.equal(result.answer, 'Повторный ответ');
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0].messages, requests[1].messages);
    assert.equal(requests[1].temperature, 0.2);
  } finally { globalThis.fetch = originalFetch; }
});

test('reports finish reason and token usage when both attempts are empty', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({
      model: 'slow-model',
      choices: [{ message: { content: null }, finish_reason: 'length' }],
      usage: { completion_tokens: 0 }
    }), { status: 200 });
  };
  try {
    await assert.rejects(() => createCompletion('api-key', {
      model: 'slow-model', messages: [{ role: 'user', content: 'hello' }]
    }), error => {
      assert.match(error.message, /finish_reason: length/);
      assert.match(error.message, /completion_tokens: 0/);
      assert.match(error.message, /рассуждени/);
      assert.equal(calls, 2);
      return true;
    });
  } finally { globalThis.fetch = originalFetch; }
});

test('extracts text parts when REG.RU returns multimodal content blocks', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: [{ type: 'text', text: 'Часть один' }, { type: 'text', text: 'Часть два' }] }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 2, completion_tokens: 3 }
  }), { status: 200 });
  try {
    const result = await createCompletion('api-key', { model: 'test-model', messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(result.answer, 'Часть один\nЧасть два');
  } finally { globalThis.fetch = originalFetch; }
});

test('caches the REG.RU model catalogue between requests', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ data: [{ id: 'model-a', name: 'Model A' }] }), { status: 200 });
  };
  try {
    assert.deepEqual(await getModels('api-key'), [{ id: 'model-a', name: 'Model A' }]);
    assert.deepEqual(await getModels('api-key'), [{ id: 'model-a', name: 'Model A' }]);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test('provider requests never contain native tools or XML protocol', async () => {
  const originalFetch = globalThis.fetch;
  let payload;
  globalThis.fetch = async (_url, options) => {
    payload = JSON.parse(options.body);
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'Обычный ответ' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 }
    }), { status: 200 });
  };
  try {
    const result = await createCompletion('api-key', {
      model: 'test-model', messages: [{ role: 'user', content: 'hello' }], maxTokens: 5500
    });
    assert.equal(result.answer, 'Обычный ответ');
    assert.equal(payload.tools, undefined);
    assert.equal(payload.tool_choice, undefined);
    assert.equal(payload.max_tokens, 5500);
  } finally { globalThis.fetch = originalFetch; }
});

test('rejects role tool, tool_calls and function_call before network request', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('fetch must not be called'); };
  try {
    for (const messages of [
      [{ role: 'tool', content: '{}' }],
      [{ role: 'assistant', content: null, tool_calls: [{ id: 'x' }] }],
      [{ role: 'assistant', content: null, function_call: { name: 'x' } }]
    ]) {
      await assert.rejects(() => createCompletion('api-key', { model: 'test-model', messages }), /запрещённый tool-протокол/);
    }
    assert.equal(calls, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test('strips hidden reasoning from the user-visible answer', () => {
  assert.equal(cleanModelText('Ответ<think>private reasoning</think> готов'), 'Ответ готов');
});

test('estimates usage when provider omits it', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: 'Готово' }, finish_reason: 'stop' }]
  }), { status: 200 });
  try {
    const result = await createCompletion('api-key', {
      model: 'test-model', messages: [{ role: 'user', content: 'Проверь этот запрос' }]
    });
    assert.equal(result.usage.estimated, true);
    assert.ok(result.usage.promptTokens > 0);
    assert.ok(result.usage.completionTokens > 0);
  } finally { globalThis.fetch = originalFetch; }
});

test('retries an unsupported optional JSON response format without it', async () => {
  const originalFetch = globalThis.fetch;
  const payloads = [];
  globalThis.fetch = async (_url, options) => {
    const payload = JSON.parse(options.body);
    payloads.push(payload);
    if (payloads.length === 1) return new Response(JSON.stringify({
      error: { message: 'Unknown parameter: response_format' }
    }), { status: 400 });
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"files":["README.md"]}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 }
    }), { status: 200 });
  };
  try {
    const result = await createCompletion('api-key', {
      model: 'test-model', messages: [{ role: 'user', content: 'select files' }], json: true
    });
    assert.deepEqual(JSON.parse(result.answer), { files: ['README.md'] });
    assert.ok(payloads[0].response_format);
    assert.equal(payloads[1].response_format, undefined);
  } finally { globalThis.fetch = originalFetch; }
});
