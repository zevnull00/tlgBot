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


test('detects only explicit repository-list requests in the fast path', () => {
  assert.equal(isRepositoryListRequest('Покажи мои репозитории GitHub и отсортируй по обновлению'), true);
  assert.equal(isRepositoryListRequest('Список репозиториев моего аккаунта'), true);
  assert.equal(isRepositoryListRequest('list my GitHub repos'), true);
  assert.equal(isRepositoryListRequest('Почему GitHub возвращает 403?'), false);
  assert.equal(isRepositoryListRequest('Проведи тест производительности GitHub Engine. Получи структуру репозитория, повтори чтение файлов, сравни результаты и выведи время, количество запросов к GitHub и попадания в кэш.'), false);
  assert.equal(isRepositoryListRequest('Выведи результаты диагностики репозитория zevnull00/tlgBot'), false);
  assert.equal(isRepositoryListRequest('Получи список файлов репозитория и проверь кэш'), false);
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

test('compacts GitHub REST objects and returns valid JSON without model-controlled limits', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    id: 1, node_id: 'NODE', _links: { self: { href: 'secret' } },
    html_url: 'https://github.com/o/r', clone_url: 'https://github.com/o/r.git',
    owner: { login: 'owner', id: 9, avatar_url: 'https://avatar' },
    user: { login: 'contributor' }, empty: null,
    items: Array.from({ length: 2000 }, (_, i) => ({ name: 'repository-' + i, description: null, html_url: 'https://github.com/o/' + i }))
  }), { status: 200 });
  try {
    const output = JSON.parse(await executeGithubRequest('token', {
      method: 'GET', path: '/search/repositories?q=test', response_limit: 1000000
    }));
    assert.equal(output.data.node_id, undefined);
    assert.equal(output.data._links, undefined);
    assert.equal(output.data.clone_url, undefined);
    assert.equal(output.data.owner, 'owner');
    assert.equal(output.data.user, 'contributor');
    assert.equal(output.data.empty, undefined);
    assert.equal(output.data.items.total, 2000);
    assert.equal(output.data.items.shown, 100);
    assert.equal(output.data.items.items.length, 100);
    assert.equal(output.data.items.items[0].html_url, 'https://github.com/o/0');
  } finally { globalThis.fetch = originalFetch; }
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


test('reads multiple repository files in one GraphQL request', async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url, options) => {
    requested.push({ url: String(url), body: JSON.parse(options.body) });
    return new Response(JSON.stringify({
      data: { repository: {
        file0: { text: 'README contents\nsecond line', byteSize: 28 },
        file1: { text: 'index contents\nsecond line', byteSize: 27 },
        file2: { text: 'github contents\nsecond line', byteSize: 28 }
      } }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const results = await executeGithubToolCalls('token', [{
      id: 'read-batch',
      function: { name: 'github_read_files', arguments: JSON.stringify({
        repository: 'owner/repo', ref: 'main', paths: ['README.md', 'src/index.js', 'src/github.js']
      }) }
    }]);
    assert.equal(requested.length, 1);
    assert.ok(requested[0].url.endsWith('/graphql'));
    assert.ok(requested[0].body.query.includes('README.md'));
    const payload = JSON.parse(results[0].content);
    assert.deepEqual(payload.files.map(file => file.path), ['README.md', 'src/index.js', 'src/github.js']);
    assert.ok(payload.files.every(file => file.content.includes('contents')));
  } finally { globalThis.fetch = originalFetch; }
});

test('writes multiple files as one Git Data commit and opens a pull request', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname, method = options.method;
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ path, method, body });
    let payload;
    if (path.endsWith('/git/ref/heads/main')) payload = { object: { sha: 'parent-sha' } };
    else if (path.endsWith('/git/commits/parent-sha')) payload = { tree: { sha: 'base-tree-sha' } };
    else if (path.endsWith('/git/trees')) {
      assert.equal(body.base_tree, 'base-tree-sha');
      assert.equal(body.tree.length, 2);
      assert.equal(body.tree[0].content, 'one');
      assert.equal(body.tree[1].content, 'two');
      payload = { sha: 'new-tree-sha' };
    } else if (path.endsWith('/git/commits')) {
      assert.equal(body.tree, 'new-tree-sha');
      assert.deepEqual(body.parents, ['parent-sha']);
      payload = { sha: 'new-commit-sha' };
    } else if (path.endsWith('/git/refs')) {
      assert.equal(body.ref, 'refs/heads/agent/fast-change');
      assert.equal(body.sha, 'new-commit-sha');
      payload = { ref: body.ref };
    } else if (path.endsWith('/pulls')) {
      assert.equal(body.head, 'agent/fast-change');
      assert.equal(body.base, 'main');
      payload = { number: 42, html_url: 'https://github.com/owner/repo/pull/42', title: body.title, state: 'open' };
    } else throw new Error('Unexpected GitHub request: ' + method + ' ' + path);
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const results = await executeGithubToolCalls('token', [{
      id: 'write-batch',
      function: { name: 'github_commit_files', arguments: JSON.stringify({
        repository: 'owner/repo', base_branch: 'main', branch_name: 'agent/fast-change',
        commit_message: 'Optimize GitHub operations',
        files: [{ path: 'src/one.js', content: 'one' }, { path: 'src/two.js', content: 'two' }],
        pull_request: { title: 'Optimize GitHub operations', body: 'Batch write test', draft: true }
      }) }
    }]);
    const payload = JSON.parse(results[0].content);
    assert.equal(payload.commit_sha, 'new-commit-sha');
    assert.equal(payload.pull_request.number, 42);
    assert.deepEqual(requests.map(item => item.path.split('/').at(-1)), ['main', 'parent-sha', 'trees', 'commits', 'refs', 'pulls']);
  } finally { globalThis.fetch = originalFetch; }
});

test('rejects unsafe paths and branch names in batch GitHub writes', async () => {
  const results = await executeGithubToolCalls('token', [{
    id: 'bad-write',
    function: { name: 'github_commit_files', arguments: JSON.stringify({
      repository: 'owner/repo', base_branch: 'main', branch_name: '../main',
      commit_message: 'bad', files: [{ path: '../secret.txt', content: 'x' }]
    }) }
  }]);
  assert.match(results[0].content, /Недопустимое имя новой ветки/);
});


test('persists immutable source contents in D1 and reuses them on the next task', async () => {
  const originalFetch = globalThis.fetch;
  const stored = new Map();
  let fetchCalls = 0;
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async all() {
              const paths = args.slice(2);
              return { results: paths.filter(path => stored.has(path)).map(path => ({ path, content: stored.get(path) })) };
            },
            async run() {
              if (sql.includes('INSERT OR REPLACE INTO github_file_cache')) {
                stored.set(args[2], args[3]);
              }
              return { success: true };
            }
          };
        }
      };
    },
    async batch(statements) {
      for (const statement of statements) await statement.run();
      return [];
    }
  };
  globalThis.fetch = async url => {
    fetchCalls += 1;
    assert.ok(new URL(url).pathname.endsWith('/graphql'));
    return new Response(JSON.stringify({
      data: { repository: { file0: { text: 'cached body\nsecond line', byteSize: 25 } } }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const args = {
      repository: 'owner/repo',
      ref: '0123456789abcdef0123456789abcdef01234567',
      paths: ['src/index.js']
    };
    const first = await executeGithubToolCalls('token', [{
      id: 'first', function: { name: 'github_read_files', arguments: JSON.stringify(args) }
    }], { db });
    const second = await executeGithubToolCalls('token', [{
      id: 'second', function: { name: 'github_read_files', arguments: JSON.stringify(args) }
    }], { db });
    assert.equal(fetchCalls, 1);
    assert.equal(JSON.parse(first[0].content).files[0].cache_hit, false);
    assert.equal(JSON.parse(second[0].content).files[0].cache_hit, true);
    assert.ok(JSON.parse(second[0].content).files[0].content.includes('cached body'));
  } finally { globalThis.fetch = originalFetch; }
});


test('caches repository tree metadata by immutable commit SHA in D1', async () => {
  const originalFetch = globalThis.fetch;
  const commitSha = '0123456789abcdef0123456789abcdef01234567';
  const treeSha = 'abcdef0123456789abcdef0123456789abcdef01';
  let fetchCalls = 0;
  let storedIndex = null;
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              if (sql.includes('SELECT tree_sha, tree_json')) return storedIndex;
              return null;
            },
            async run() {
              if (sql.includes('INSERT OR REPLACE INTO github_repo_index')) {
                storedIndex = {
                  tree_sha: args[3], tree_json: args[4], file_count: args[5],
                  tree_truncated: args[6]
                };
              }
              return { success: true };
            }
          };
        }
      };
    }
  };
  globalThis.fetch = async url => {
    fetchCalls += 1;
    const path = new URL(url).pathname;
    let payload;
    if (path.endsWith('/git/ref/heads/main')) payload = { object: { sha: commitSha } };
    else if (path.endsWith('/git/commits/' + commitSha)) payload = { tree: { sha: treeSha } };
    else if (path.endsWith('/git/trees/' + treeSha)) payload = {
      truncated: false,
      tree: [
        { path: 'README.md', type: 'blob', sha: 'blob-1', size: 12 },
        { path: 'src/index.js', type: 'blob', sha: 'blob-2', size: 34 },
        { path: 'src', type: 'tree', sha: 'tree-1' }
      ]
    };
    else throw new Error('Unexpected request: ' + path);
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const call = () => executeGithubToolCalls('token', [{
      id: 'index',
      function: { name: 'github_index_repository', arguments: JSON.stringify({ repository: 'owner/repo', ref: 'main' }) }
    }], { db });
    const first = JSON.parse((await call())[0].content);
    const second = JSON.parse((await call())[0].content);
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(first.commit_sha, commitSha);
    assert.equal(second.file_count, 2);
    assert.equal(fetchCalls, 4);
  } finally { globalThis.fetch = originalFetch; }
});


test('falls back to parallel Contents API reads when GraphQL is unavailable', async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url, options) => {
    const parsed = new URL(url);
    requested.push(parsed.pathname);
    if (parsed.pathname === '/graphql') {
      return new Response(JSON.stringify({
        data: { repository: null },
        errors: [{ message: 'GraphQL endpoint unavailable' }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('fallback content for ' + parsed.pathname, {
      status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }
    });
  };
  try {
    const results = await executeGithubToolCalls('token', [{
      id: 'read-fallback',
      function: { name: 'github_read_files', arguments: JSON.stringify({
        repository: 'owner/repo', ref: 'main', paths: ['README.md', 'src/index.js']
      }) }
    }]);
    assert.equal(requested.length, 3);
    assert.equal(requested[0], '/graphql');
    const payload = JSON.parse(results[0].content);
    assert.ok(payload.files.every(file => file.content.includes('fallback content')));
  } finally { globalThis.fetch = originalFetch; }
});
