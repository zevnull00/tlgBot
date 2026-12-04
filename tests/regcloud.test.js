import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompletion } from '../src/regcloud.js';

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
