import test from 'node:test';
import assert from 'node:assert/strict';
import { executeGithubRequest, getGithubConnectionStatus, parseGithubToolCall } from '../src/github.js';

test('parses a GitHub tool call block', () => {
  const call = parseGithubToolCall('<github_tool_call>\n{"method":"GET","path":"/user/repos"}\n</github_tool_call>');
  assert.deepEqual(call, { method: 'GET', path: '/user/repos' });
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
