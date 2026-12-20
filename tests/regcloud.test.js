import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompletion, getModels } from '../src/regcloud.js';
import { extractGithubToolCalls } from '../src/github.js';
import { cleanModelText } from '../src/regcloud.js';

test('empty length completion retries with more tokens and unchanged messages', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    const data = requests.length === 1
      ? { choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: { prompt_tokens: 4, completion_tokens: 100 } }
      : { choices: [{ message: { content: 'complete answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 3 } };
    return new Response(JSON.stringify(data), { status: 200 });
  };
  const messages = [{ role: 'system', content: 'rules' }, { role: 'user', content: 'original question' }];
  try {
    const result = await createCompletion('api-key', { model: 'test-model', messages, maxTokens: 2000 });
    assert.equal(result.answer, 'complete answer');
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0].messages, requests[1].messages);
    assert.equal(requests[0].max_tokens, 2000);
    assert.equal(requests[1].max_tokens, 4000);
  } finally { globalThis.fetch = originalFetch; }
});

test('provider requests never contain legacy tool protocol', async () => {
  let payload;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    payload = JSON.parse(options.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
  };
  try {
    const result = await createCompletion('api-key', { model: 'test-model', messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(result.answer, 'ok');
    assert.equal(payload.tools, undefined);
    assert.equal(payload.tool_choice, undefined);
  } finally { globalThis.fetch = originalFetch; }
});

test('rejects messages containing tool protocol before sending a request', async () => {
  await assert.rejects(() => createCompletion('api-key', { model: 'test-model', messages: [{ role: 'tool', content: '{}' }] }), /запрещённый tool-протокол/);
});

test('cleans hidden reasoning blocks from the returned answer', () => {
  assert.equal(cleanModelText('Ответ<think>private reasoning</think> готов'), 'Ответ готов');
});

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


test('preserves native structured tool_calls separately from assistant text', async () => {
  const originalFetch = globalThis.fetch;
  let payload = null;
  globalThis.fetch = async (_url, options) => {
    payload = JSON.parse(options.body);
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [{
        id: 'call_123',
        type: 'function',
        function: { name: 'github_api', arguments: '{"method":"GET","path":"/user/repos"}' }
      }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 3, completion_tokens: 4 }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const tools = [{ type: 'function', function: { name: 'github_api', parameters: { type: 'object' } } }];
    const result = await createCompletion('api-key', {
      model: 'test-model',
      messages: [{ role: 'user', content: 'list repos' }],
      tools
    });
    assert.deepEqual(payload.tools, tools);
    assert.equal(payload.tool_choice, 'auto');
    assert.equal(result.toolCalls[0].id, 'call_123');
    assert.equal(result.message.role, 'assistant');
    assert.equal(result.answer, '');
    assert.equal(result.toolMode, 'native');
  } finally { globalThis.fetch = originalFetch; }
});

test('falls back to the XML protocol when REG.RU rejects request-side tools', async () => {
  const originalFetch = globalThis.fetch;
  const payloads = [];
  globalThis.fetch = async (_url, options) => {
    payloads.push(JSON.parse(options.body));
    if (payloads.length === 1) {
      return new Response(JSON.stringify({ error: { message: 'Unknown parameter: tools' } }), {
        status: 400, headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'Обычный ответ из fallback.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 5 }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const result = await createCompletion('api-key', {
      model: 'test-model',
      messages: [{ role: 'user', content: 'list repos' }],
      tools: [{ type: 'function', function: { name: 'github_api', parameters: { type: 'object' } } }]
    });
    assert.equal(payloads.length, 2);
    assert.ok(payloads[0].tools);
    assert.equal(payloads[1].tools, undefined);
    assert.equal(payloads[1].tool_choice, undefined);
    assert.equal(result.toolMode, 'legacy');
    assert.equal(result.answer, 'Обычный ответ из fallback.');
  } finally { globalThis.fetch = originalFetch; }
});

test('converts unsupported native tool history to the XML fallback transcript', async () => {
  const originalFetch = globalThis.fetch;
  const payloads = [];
  globalThis.fetch = async (_url, options) => {
    payloads.push(JSON.parse(options.body));
    if (payloads.length === 1) {
      return new Response(JSON.stringify({ error: { message: 'messages[1].role tool is unsupported' } }), {
        status: 422, headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'fallback response' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const transcript = [
    { role: 'user', content: 'исправь код' },
    { role: 'assistant', content: null, tool_calls: [{
      id: 'call_1', type: 'function',
      function: { name: 'github_api', arguments: '{"method":"GET","path":"/user/repos"}' }
    }] },
    { role: 'tool', tool_call_id: 'call_1', name: 'github_api', content: '{"status":200}' }
  ];
  try {
    const result = await createCompletion('api-key', {
      model: 'test-model', messages: transcript,
      tools: [{ type: 'function', function: { name: 'github_api', parameters: { type: 'object' } } }]
    });
    assert.equal(payloads.length, 2);
    assert.ok(payloads[1].messages[1].content.includes('<github_tool_call>'));
    assert.equal(payloads[1].messages[1].role, 'assistant');
    assert.equal(payloads[1].messages[2].role, 'user');
    assert.match(payloads[1].messages[2].content, /Результат GitHub-инструмента/);
    assert.equal(result.toolMode, 'legacy');
  } finally { globalThis.fetch = originalFetch; }
});


test('legacy provider tool_calls are serialized into parseable XML with real line breaks', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: null, tool_calls: [{
      id: 'legacy_call',
      type: 'function',
      function: { name: 'github_api', arguments: '{"method":"GET","path":"/user/repos"}' }
    }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 2, completion_tokens: 2 }
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    const result = await createCompletion('api-key', {
      model: 'test-model',
      messages: [{ role: 'user', content: 'list repos' }]
    });
    const parsed = extractGithubToolCalls(result.answer);
    assert.equal(parsed.calls.length, 1);
    assert.equal(parsed.calls[0].path, '/user/repos');
    assert.equal(parsed.malformedCount, 0);
  } finally { globalThis.fetch = originalFetch; }
});


test('serializes named batch tools into the legacy XML fallback envelope', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: null, tool_calls: [{
      id: 'batch_call',
      type: 'function',
      function: {
        name: 'github_read_files',
        arguments: JSON.stringify({ repository: 'owner/repo', paths: ['README.md', 'src/index.js'] })
      }
    }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 2, completion_tokens: 2 }
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    const result = await createCompletion('api-key', { model: 'test-model', messages: [{ role: 'user', content: 'read files' }] });
    const parsed = extractGithubToolCalls(result.answer);
    assert.equal(parsed.calls.length, 1);
    assert.equal(parsed.calls[0].tool, 'github_read_files');
    assert.deepEqual(parsed.calls[0].arguments.paths, ['README.md', 'src/index.js']);
    assert.equal(parsed.malformedCount, 0);
  } finally { globalThis.fetch = originalFetch; }
});


test('compacts agent history while preserving system instructions and newest task', async () => {
  const { compactAgentMessages } = await import('../src/regcloud.js');
  const messages = [
    { role: 'system', content: 'system rules' },
    ...Array.from({ length: 14 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'old-' + i + '-' + 'x'.repeat(500) })),
    { role: 'user', content: 'CURRENT TASK' }
  ];
  const compacted = compactAgentMessages(messages, { maxMessages: 6, maxChars: 5000 });
  assert.equal(compacted[0].role, 'system');
  assert.equal(compacted.at(-1).content, 'CURRENT TASK');
  assert.ok(compacted.length <= 7);
  assert.ok(JSON.stringify(compacted).length <= 5000);
});

test('does not silently retain an unbounded old transcript in agent context', async () => {
  const { compactAgentMessages } = await import('../src/regcloud.js');
  const messages = [
    { role: 'system', content: 'rules' },
    { role: 'user', content: 'old question ' + 'a'.repeat(10000) },
    { role: 'assistant', content: 'old answer ' + 'b'.repeat(10000) },
    { role: 'user', content: 'new task' },
    { role: 'tool', content: 'latest tool result' }
  ];
  const compacted = compactAgentMessages(messages, { maxMessages: 4, maxChars: 3000 });
  assert.equal(compacted.at(-2).content, 'new task');
  assert.equal(compacted.at(-1).content, 'latest tool result');
  assert.ok(JSON.stringify(compacted).length <= 3000);
});


test('agent can disable automatic empty-completion retry to prevent surprise duplicate billing', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({
      model: 'test-model',
      choices: [{ message: { content: ' ' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 0 }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    await assert.rejects(() => createCompletion('api-key', {
      model: 'test-model',
      messages: [{ role: 'user', content: 'Do not retry' }],
      retryEmpty: false
    }), /после повторной попытки/);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});
