import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompletion, getModels } from '../src/regcloud.js';

test('REG.RU completion requests have a bounded timeout signal', async () => {
  const originalFetch = globalThis.fetch;
  let requestOptions;
  globalThis.fetch = async (_url, options) => {
    requestOptions = options;
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    const result = await createCompletion('api-key', {
      model: 'test-model',
      messages: [{ role: 'user', content: 'hello' }],
    });
    assert.equal(result.answer, 'ok');
    assert.ok(requestOptions.signal instanceof AbortSignal);
    assert.equal(requestOptions.signal.aborted, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('retries once when REG.RU returns an empty completion', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  const responses = [
    { model: 'test-model', choices: [{ message: { content: '   ' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 } },
    { model: 'test-model', choices: [{ message: { content: 'Повторный ответ' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } },
  ];
  globalThis.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(JSON.stringify(responses.shift()), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    const result = await createCompletion('api-key', { model: 'test-model', messages: [{ role: 'user', content: 'Исходный запрос' }] });
    assert.equal(result.answer, 'Повторный ответ');
    assert.equal(requests.length, 2);
    assert.equal(requests[1].messages.at(-1).role, 'user');
    assert.match(requests[1].messages.at(-1).content, /Предыдущая генерация завершилась без текста/);
    assert.equal(requests[1].temperature, 0.2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reports useful diagnostics when both model attempts are empty', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ model: 'slow-model', choices: [{ message: { content: null }, finish_reason: 'length' }], usage: { completion_tokens: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    await assert.rejects(() => createCompletion('api-key', { model: 'slow-model', messages: [{ role: 'user', content: 'hello' }] }), error => {
      assert.match(error.message, /после повторной попытки/);
      assert.match(error.message, /finish_reason: length/);
      assert.match(error.message, /completion_tokens: 0/);
      assert.equal(calls, 2);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('extracts text parts when REG.RU returns multimodal content blocks', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: [{ type: 'text', text: 'Часть один' }, { type: 'text', text: 'Часть два' }] }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 2, completion_tokens: 3 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  try {
    const result = await createCompletion('api-key', { model: 'test-model', messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(result.answer, 'Часть один\nЧасть два');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('caches the REG.RU model catalogue between requests', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ data: [{ id: 'model-a', name: 'Model A' }] }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  };
  try {
    const first = await getModels('api-key');
    const second = await getModels('api-key');
    assert.deepEqual(first, [{ id: 'model-a', name: 'Model A' }]);
    assert.deepEqual(second, first);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('preserves structured REG.RU tool_calls as a GitHub tool envelope', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: null, tool_calls: [{
      type: 'function', function: { name: 'github_api', arguments: '{"method":"GET","path":"/user/repos"}' }
    }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 3, completion_tokens: 4 }
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    const result = await createCompletion('api-key', { model: 'test-model', messages: [{ role: 'user', content: 'list repos' }] });
    assert.match(result.answer, /<github_tool_call>/);
    assert.match(result.answer, /"path":"\\\\/user\\\\/repos"/);
  } finally { globalThis.fetch = originalFetch; }
});
