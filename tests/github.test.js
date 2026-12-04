import test from 'node:test';
import assert from 'node:assert/strict';
import { executeGithubRequest, executeGithubToolCalls, extractGithubToolCalls, sanitizeAssistantText, formatRepositoryList, getGithubConnectionStatus, isRepositoryListRequest, listAuthenticatedUserRepositories, parseGithubToolCall } from '../src/github.js';

test('parses a GitHub tool call block', () => {
  const call = parseGithubToolCall('<github_tool_call>\n{"method":"GET","path":"/user/repos"}\n</github_tool_call>');
  assert.deepEqual(call, { method: 'GET', path: '/user/repos' });
});

test('parses escaped GitHub tool-call tags wrapped in provider protocol markers', () => {
  const content = '<|start|>assistant<|channel|>commentary<|message|>\\<github_tool_call>\n{"method":"GET","path":"/user/repos?per_page=100"}\n\\</github_tool_call}<|call|>';
  assert.deepEqual(parseGithubToolCall(content), {
    method: 'GET', path: '/user/repos?per_page=100'
  });
});

test('ignores malformed or ordinary assistant text', () => {
  assert.equal(parseGithubToolCall('Обычный ответ без инструмента.'), null);
  assert.equal(parseGithubToolCall('<github_tool_call>{broken}</github_tool_call>'), null);
});

test('rejects missing token, unsupported method and external paths', async () => {
  await assert.rejects(() => executeGithubRequest('', { method: 'GET', path: '/user' }), /GITHUB_TOKEN/);
  await assert.rejects(() => executeGithubRequest('token', { method: 'OPTIONS', path: '/user' }), /HTTP-метод/);
  await assert.rejects(() => executeGithubRequest('token', { method: 'GET', path: 'https://example.com' }), /начинаться с/);
});

test('sends authenticated GitHub requests and reports pagination', async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl = '';
  let requestOptions;
  globalThis.fetch = async (url, options) => {
    requestUrl = String(url);
    requestOptions = options;
    return new Response(JSON.stringify([{ id: 1 }]), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-oauth-scopes': 'repo, workflow, delete_repo',
        link: '<https://api.github.com/user/repos?page=2>; rel="next"'
      }
    });
  };
  try {
    const output = JSON.parse(await executeGithubRequest(' test-token\n', { method: 'GET', path: '/user/repos?per_page=1' }));
    assert.equal(requestUrl, 'https://api.github.com/user/repos?per_page=1');
    assert.equal(requestOptions.headers.authorization, 'Bearer test-token');
    assert.equal(requestOptions.headers['user-agent'], 'REG.AI-Telegram-Bot/1.0');
    assert.equal(output.status, 200);
    assert.deepEqual(output.data, [{ id: 1 }]);
    assert.equal(output.token_scopes, 'repo, workflow, delete_repo');
    assert.equal(output.next_page, '/user/repos?page=2');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('checks the GitHub token and returns only account login and scopes', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), 'https://api.github.com/user');
    assert.equal(options.headers.authorization, 'Bearer ghp_status_token');
    assert.equal(options.headers['user-agent'], 'REG.AI-Telegram-Bot/1.0');
    return new Response(JSON.stringify({ login: 'example-user', email: 'private@example.com' }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-oauth-scopes': 'repo, workflow', 'x-ratelimit-remaining': '4999', 'x-github-request-id': 'ABC123' }
    });
  };
  try {
    assert.deepEqual(await getGithubConnectionStatus('ghp_status_token'), {
      login: 'example-user',
      tokenType: 'Personal Access Token (classic)',
      scopes: 'repo, workflow',
      rateLimitRemaining: '4999',
      requestId: 'ABC123'
    });
    await assert.rejects(() => getGithubConnectionStatus(''), /GITHUB_TOKEN/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('includes GitHub 403 diagnostics without exposing the token', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Forbidden' }), {
    status: 403,
    headers: {
      'content-type': 'application/json',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': '1790000000',
      'x-github-request-id': 'REQ-403'
    }
  });
  try {
    await assert.rejects(
      () => getGithubConnectionStatus('ghp_secret_test_value'),
      error => {
        assert.match(error.message, /HTTP 403: Forbidden/);
        assert.match(error.message, /Personal Access Token \(classic\)/);
        assert.match(error.message, /Исчерпан основной лимит/);
        assert.match(error.message, /REQ-403/);
        assert.doesNotMatch(error.message, /ghp_secret_test_value/);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('detects repository listing requests without invoking an LLM', () => {
  assert.equal(isRepositoryListRequest('Покажи мои репозитории GitHub и отсортируй по обновлению'), true);
  assert.equal(isRepositoryListRequest('list my GitHub repos'), true);
  assert.equal(isRepositoryListRequest('Почему GitHub возвращает 403?'), false);
});

test('lists all repository pages and normalizes result fields', async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url, options) => {
    requested.push({ url: String(url), options });
    if (requested.length === 1) {
      return new Response(JSON.stringify([{
        full_name: 'example/older', description: 'Older repo', html_url: 'https://github.com/example/older', updated_at: '2026-01-01T00:00:00Z'
      }]), {
        status: 200,
        headers: { link: '<https://api.github.com/user/repos?per_page=100&sort=updated&direction=desc&page=2>; rel="next"' }
      });
    }
    return new Response(JSON.stringify([{
      full_name: 'example/newer', description: null, html_url: 'https://github.com/example/newer', updated_at: '2026-02-01T00:00:00Z'
    }]), { status: 200 });
  };

  try {
    const pages = [];
    const result = await listAuthenticatedUserRepositories(' ghp_test_token ', { onPage: async page => pages.push(page) });
    assert.equal(requested.length, 2);
    assert.deepEqual(pages, [1, 2]);
    assert.equal(requested[0].url, 'https://api.github.com/user/repos?per_page=100&sort=updated&direction=desc');
    assert.equal(requested[0].options.headers.authorization, 'Bearer ghp_test_token');
    assert.equal(requested[0].options.headers['user-agent'], 'REG.AI-Telegram-Bot/1.0');
    assert.deepEqual(result.repositories.map(item => item.name), ['example/newer', 'example/older']);
    assert.equal(result.truncated, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('formats repository names, descriptions and last update timestamps', () => {
  const output = formatRepositoryList({
    repositories: [{
      name: 'example/repo',
      description: 'Test description',
      url: 'https://github.com/example/repo',
      updatedAt: '2026-02-01T12:30:00Z'
    }],
    truncated: false
  });
  assert.ok(output.includes('example/repo'));
  assert.match(output, /Test description/);
  assert.match(output, /2026-02-01 12:30 UTC/);
  assert.ok(output.includes('https://github.com/example/repo'));
});


test('reads GitHub source files as decoded text with line ranges', async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl = '';
  let requestOptions;
  const source = Array.from({ length: 220 }, (_, index) => 'line ' + (index + 1)).join('\n');
  globalThis.fetch = async (url, options) => {
    requestUrl = String(url);
    requestOptions = options;
    return new Response(source, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  };
  try {
    const result = JSON.parse(await executeGithubRequest('token', {
      method: 'GET',
      path: '/repos/owner/repo/contents/src/index.js?ref=main&start_line=101&end_line=120'
    }));
    assert.equal(requestUrl, 'https://api.github.com/repos/owner/repo/contents/src/index.js?ref=main');
    assert.equal(requestOptions.headers.accept, 'application/vnd.github.raw+json');
    assert.equal(result.data.start_line, 101);
    assert.equal(result.data.end_line, 120);
    assert.equal(result.data.total_lines, 220);
    assert.equal(result.data.content.split('\n')[0], 'line 101');
    assert.equal(result.data.content.split('\n').at(-1), 'line 120');
    assert.equal(result.data.next_start_line, 121);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('large GitHub API responses remain valid JSON when shortened', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    items: Array.from({ length: 2000 }, (_, i) => ({ name: 'repository-' + i, description: 'x'.repeat(30) }))
  }), { status: 200 });
  try {
    const output = JSON.parse(await executeGithubRequest('token', { method: 'GET', path: '/search/repositories?q=test' }));
    assert.equal(output.truncated, true);
    assert.ok(output.data_excerpt.length > 1000);
    assert.match(output.hint, /безопасно сокращён/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('extracts multiple GitHub tool calls and marks malformed blocks unsafe', () => {
  const result = extractGithubToolCalls([
    '<|start|>assistant<|channel|>commentary<|message|>Working',
    '<github_tool_call>{"method":"GET","path":"/user"}</github_tool_call>',
    '\\\\<github_tool_call>',
    '{"method":"GET","path":"/user/repos"}',
    '\\\\</github_tool_call}',
    '<|call|>'
  ].join('\n'));
  assert.equal(result.calls.length, 2);
  assert.deepEqual(result.calls.map(x => x.path), ['/user', '/user/repos']);
  assert.equal(extractGithubToolCalls('<github_tool_call>{bad}</github_tool_call>').malformedCount, 1);
  assert.equal(sanitizeAssistantText('<github_tool_call>{}</github_tool_call>'), null);
  assert.equal(sanitizeAssistantText('<|start|>assistant<|channel|>final<|message|>Done<|end|>'), 'Done');
});


test('reuses one downloaded raw file across different line ranges in the same agent task', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  const source = Array.from({ length: 220 }, (_, index) => 'line ' + (index + 1)).join('\n');
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(source, {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' }
    });
  };

  try {
    const cache = new Map();
    const first = JSON.parse(await executeGithubRequest('token', {
      method: 'GET',
      path: '/repos/owner/repo/contents/src/index.js?ref=main&start_line=1&end_line=100'
    }, cache));
    const second = JSON.parse(await executeGithubRequest('token', {
      method: 'GET',
      path: '/repos/owner/repo/contents/src/index.js?ref=main&start_line=101&end_line=180'
    }, cache));

    assert.equal(fetchCalls, 1);
    assert.equal(first.data.content.split('\n')[0], 'line 1');
    assert.equal(first.data.content.split('\n').at(-1), 'line 100');
    assert.equal(second.data.content.split('\n')[0], 'line 101');
    assert.equal(second.data.content.split('\n').at(-1), 'line 180');
    assert.equal(second.data.total_lines, 220);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('deduplicates concurrent reads of the same raw source file', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    await new Promise(resolve => setTimeout(resolve, 15));
    return new Response('one\ntwo\nthree', {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' }
    });
  };

  try {
    const cache = new Map();
    const [first, second] = await Promise.all([
      executeGithubRequest('token', {
        method: 'GET',
        path: '/repos/owner/repo/contents/src/shared.js?ref=main&start_line=1&end_line=2'
      }, cache),
      executeGithubRequest('token', {
        method: 'GET',
        path: '/repos/owner/repo/contents/src/shared.js?ref=main&start_line=2&end_line=3'
      }, cache)
    ]);
    assert.equal(fetchCalls, 1);
    assert.equal(JSON.parse(first).data.content, 'one\ntwo');
    assert.equal(JSON.parse(second).data.content, 'two\nthree');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('executes independent structured GitHub calls concurrently and preserves response order', async () => {
  const originalFetch = globalThis.fetch;
  let active = 0;
  let maxActive = 0;
  globalThis.fetch = async url => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    const path = new URL(url).pathname;
    const wait = path.endsWith('/one') ? 30 : 10;
    await new Promise(resolve => setTimeout(resolve, wait));
    active -= 1;
    return new Response(JSON.stringify({ path }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  try {
    const results = await executeGithubToolCalls('token', [
      { id: 'call-one', function: { name: 'github_api', arguments: JSON.stringify({ method: 'GET', path: '/one' }) } },
      { id: 'call-two', function: { name: 'github_api', arguments: JSON.stringify({ method: 'GET', path: '/two' }) } },
      { id: 'call-three', function: { name: 'github_api', arguments: JSON.stringify({ method: 'GET', path: '/three' }) } }
    ], { concurrency: 3 });

    assert.equal(maxActive, 3);
    assert.deepEqual(results.map(item => item.tool_call_id), ['call-one', 'call-two', 'call-three']);
    assert.ok(JSON.parse(results[0].content).data.path.endsWith('/one'));
    assert.ok(JSON.parse(results[1].content).data.path.endsWith('/two'));
    assert.ok(JSON.parse(results[2].content).data.path.endsWith('/three'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
