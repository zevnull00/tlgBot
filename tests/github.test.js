import test from 'node:test';
import assert from 'node:assert/strict';
import {
  executeGithubRequest, executeGithubIndexRepository, executeGithubReadFiles,
  executeGithubCommitFiles, formatRepositoryList, getGithubConnectionStatus,
  listAuthenticatedUserRepositories
} from '../src/github.js';

test('rejects missing token, unsupported method and external paths', async () => {
  await assert.rejects(() => executeGithubRequest('', { method: 'GET', path: '/user' }), /GITHUB_TOKEN/);
  await assert.rejects(() => executeGithubRequest('token', { method: 'OPTIONS', path: '/user' }), /HTTP-метод/);
  await assert.rejects(() => executeGithubRequest('token', { method: 'GET', path: 'https://example.com' }), /начинаться с/);
});

test('sends authenticated GitHub requests and reports pagination', async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl = '', requestOptions;
  globalThis.fetch = async (url, options) => {
    requestUrl = String(url); requestOptions = options;
    return new Response(JSON.stringify([{ id: 1 }]), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-oauth-scopes': 'repo, workflow', link: '<https://api.github.com/user/repos?page=2>; rel="next"' }
    });
  };
  try {
    const output = JSON.parse(await executeGithubRequest(' test-token\n', { method: 'GET', path: '/user/repos?per_page=1' }));
    assert.equal(requestUrl, 'https://api.github.com/user/repos?per_page=1');
    assert.equal(requestOptions.headers.authorization, 'Bearer test-token');
    assert.equal(output.status, 200);
    assert.deepEqual(output.data, [{ id: 1 }]);
    assert.equal(output.token_scopes, 'repo, workflow');
    assert.equal(output.next_page, '/user/repos?page=2');
  } finally { globalThis.fetch = originalFetch; }
});

test('checks GitHub token and returns account login and scopes without secrets', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ login: 'example-user', email: 'private@example.com' }), {
    status: 200, headers: { 'content-type': 'application/json', 'x-oauth-scopes': 'repo, workflow', 'x-ratelimit-remaining': '4999', 'x-github-request-id': 'ABC123' }
  });
  try {
    assert.deepEqual(await getGithubConnectionStatus('ghp_status_token'), {
      login: 'example-user', tokenType: 'Personal Access Token (classic)',
      scopes: 'repo, workflow', rateLimitRemaining: '4999', requestId: 'ABC123'
    });
    await assert.rejects(() => getGithubConnectionStatus(''), /GITHUB_TOKEN/);
  } finally { globalThis.fetch = originalFetch; }
});

test('lists all repository pages and normalizes result fields', async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async url => {
    requested.push(String(url));
    if (requested.length === 1) return new Response(JSON.stringify([{
      full_name: 'example/older', description: 'Older repo', html_url: 'https://github.com/example/older', updated_at: '2026-01-01T00:00:00Z'
    }]), { status: 200, headers: { link: '<https://api.github.com/user/repos?per_page=100&page=2>; rel="next"' } });
    return new Response(JSON.stringify([{
      full_name: 'example/newer', description: null, html_url: 'https://github.com/example/newer', updated_at: '2026-02-01T00:00:00Z'
    }]), { status: 200 });
  };
  try {
    const pages = [];
    const result = await listAuthenticatedUserRepositories('ghp_test_token', { onPage: async page => pages.push(page) });
    assert.equal(requested.length, 2);
    assert.deepEqual(pages, [1, 2]);
    assert.deepEqual(result.repositories.map(item => item.name), ['example/newer', 'example/older']);
  } finally { globalThis.fetch = originalFetch; }
});

test('formats repository list without losing descriptions or URLs', () => {
  const text = formatRepositoryList({ repositories: [{
    name: 'owner/repo', description: 'A project', url: 'https://github.com/owner/repo', updatedAt: '2026-02-01T00:00:00Z'
  }] });
  assert.match(text, /owner\/repo/);
  assert.match(text, /A project/);
  assert.match(text, /https:\/\/github.com\/owner\/repo/);
});

test('compacts GitHub REST objects and bounds arrays by element count', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    node_id: 'NODE', _links: { self: { href: 'x' } }, clone_url: 'https://github.com/o/r.git',
    owner: { login: 'owner', id: 9 }, user: { login: 'contributor' }, empty: null,
    items: Array.from({ length: 2000 }, (_, i) => ({ name: 'repository-' + i, description: null, html_url: 'https://github.com/o/' + i }))
  }), { status: 200 });
  try {
    const output = JSON.parse(await executeGithubRequest('token', { method: 'GET', path: '/search/repositories?q=test' }));
    assert.equal(output.data.node_id, undefined);
    assert.equal(output.data._links, undefined);
    assert.equal(output.data.clone_url, undefined);
    assert.equal(output.data.owner, 'owner');
    assert.equal(output.data.user, 'contributor');
    assert.equal(output.data.empty, undefined);
    assert.equal(output.data.items.length, 100);
    assert.deepEqual(output.data.items_pagination, { total: 2000, shown: 100, next_page: 2 });
  } finally { globalThis.fetch = originalFetch; }
});

test('reads multiple repository files in one GraphQL request', async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url, options) => {
    requested.push({ url: String(url), body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ data: { repository: {
      file0: { text: 'README contents\nsecond line', byteSize: 28 },
      file1: { text: 'index contents\nsecond line', byteSize: 27 },
      file2: { text: 'github contents\nsecond line', byteSize: 28 }
    } } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const result = await executeGithubReadFiles('token', {
      repository: 'owner/repo', ref: '0123456789abcdef0123456789abcdef01234567',
      paths: ['README.md', 'src/index.js', 'src/github.js']
    });
    assert.equal(requested.length, 1);
    assert.ok(requested[0].url.endsWith('/graphql'));
    assert.ok(requested[0].body.query.includes('README.md'));
    assert.deepEqual(result.files.map(file => file.path), ['README.md', 'src/index.js', 'src/github.js']);
    assert.ok(result.files.every(file => file.content.includes('contents')));
  } finally { globalThis.fetch = originalFetch; }
});

test('writes multiple files as one Git Data commit and opens a pull request', async () => {
  const originalFetch = globalThis.fetch, requests = [];
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname, method = options.method, body = options.body ? JSON.parse(options.body) : null;
    requests.push({ path, method, body });
    let payload;
    if (path.endsWith('/git/ref/heads/main')) payload = { object: { sha: 'parent-sha' } };
    else if (path.endsWith('/git/commits/parent-sha')) payload = { tree: { sha: 'base-tree-sha' } };
    else if (path.endsWith('/git/trees')) {
      assert.equal(body.base_tree, 'base-tree-sha'); assert.equal(body.tree.length, 2);
      assert.equal(body.tree[0].content, 'one'); assert.equal(body.tree[1].content, 'two');
      payload = { sha: 'new-tree-sha' };
    } else if (path.endsWith('/git/commits')) {
      assert.equal(body.tree, 'new-tree-sha'); assert.deepEqual(body.parents, ['parent-sha']); payload = { sha: 'new-commit-sha' };
    } else if (path.endsWith('/git/refs')) {
      assert.equal(body.ref, 'refs/heads/agent/fast-change'); assert.equal(body.sha, 'new-commit-sha'); payload = { ref: body.ref };
    } else if (path.endsWith('/pulls')) {
      assert.equal(body.head, 'agent/fast-change'); assert.equal(body.base, 'main');
      payload = { number: 42, html_url: 'https://github.com/owner/repo/pull/42', title: body.title, state: 'open' };
    } else throw new Error('Unexpected GitHub request: ' + method + ' ' + path);
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const result = await executeGithubCommitFiles('token', {
      repository: 'owner/repo', base_branch: 'main', branch_name: 'agent/fast-change',
      commit_message: 'Optimize GitHub operations',
      files: [{ path: 'src/one.js', content: 'one' }, { path: 'src/two.js', content: 'two' }],
      pull_request: { title: 'Optimize GitHub operations', body: 'Batch write test', draft: true }
    });
    assert.equal(result.commit_sha, 'new-commit-sha');
    assert.equal(result.pull_request.number, 42);
    assert.deepEqual(requests.map(item => item.path.split('/').at(-1)), ['main', 'parent-sha', 'trees', 'commits', 'refs', 'pulls']);
  } finally { globalThis.fetch = originalFetch; }
});

test('rejects unsafe paths and branch names in batch GitHub writes', async () => {
  await assert.rejects(() => executeGithubCommitFiles('token', {
    repository: 'owner/repo', base_branch: 'main', branch_name: '../main',
    commit_message: 'bad', files: [{ path: '../secret.txt', content: 'x' }]
  }), /Недопустимое имя новой ветки/);
});

test('persists immutable source contents in D1 and reuses them on the next task', async () => {
  const originalFetch = globalThis.fetch, stored = new Map();
  let fetchCalls = 0;
  const db = {
    prepare(sql) {
      return { bind(...args) {
        return {
          async all() {
            const paths = args.slice(2);
            return { results: paths.filter(path => stored.has(path)).map(path => ({ path, content: stored.get(path) })) };
          },
          async run() {
            if (sql.includes('INSERT OR REPLACE INTO github_file_cache')) stored.set(args[2], args[3]);
            return { success: true };
          }
        };
      }};
    },
    async batch(statements) { for (const statement of statements) await statement.run(); return []; }
  };
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ data: { repository: { file0: { text: 'cached body\nsecond line', byteSize: 25 } } } }), { status: 200 });
  };
  try {
    const args = { repository: 'owner/repo', ref: '0123456789abcdef0123456789abcdef01234567', paths: ['src/index.js'] };
    const first = await executeGithubReadFiles('token', args, new Map(), db);
    const second = await executeGithubReadFiles('token', args, new Map(), db);
    assert.equal(fetchCalls, 1);
    assert.equal(first.files[0].cache_hit, false);
    assert.equal(second.files[0].cache_hit, true);
    assert.ok(second.files[0].content.includes('cached body'));
  } finally { globalThis.fetch = originalFetch; }
});

test('caches repository tree metadata by immutable commit SHA in D1', async () => {
  const originalFetch = globalThis.fetch;
  const commitSha = '0123456789abcdef0123456789abcdef01234567';
  const treeSha = 'abcdef0123456789abcdef0123456789abcdef01';
  let fetchCalls = 0, storedIndex = null;
  const db = {
    prepare(sql) {
      return { bind(...args) {
        return {
          async first() {
            if (sql.includes('SELECT tree_sha, tree_json')) return storedIndex;
            return null;
          },
          async run() {
            if (sql.includes('INSERT OR REPLACE INTO github_repo_index')) {
              storedIndex = { tree_sha: args[3], tree_json: args[4], file_count: args[5], tree_truncated: args[6] };
            }
            return { success: true };
          }
        };
      }};
    }
  };
  globalThis.fetch = async url => {
    fetchCalls += 1;
    const path = new URL(url).pathname;
    let payload;
    if (path.endsWith('/git/ref/heads/main')) payload = { object: { sha: commitSha } };
    else if (path.endsWith('/git/commits/' + commitSha)) payload = { tree: { sha: treeSha } };
    else if (path.endsWith('/git/trees/' + treeSha)) payload = {
      truncated: false, tree: [
        { path: 'README.md', type: 'blob', sha: 'blob-1', size: 12 },
        { path: 'src/index.js', type: 'blob', sha: 'blob-2', size: 34 },
        { path: 'src', type: 'tree', sha: 'tree-1' }
      ]
    };
    else throw new Error('Unexpected request: ' + path);
    return new Response(JSON.stringify(payload), { status: 200 });
  };
  try {
    const args = { repository: 'owner/repo', ref: 'main' };
    const first = await executeGithubIndexRepository('token', args, new Map(), db);
    const second = await executeGithubIndexRepository('token', args, new Map(), db);
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(first.commit_sha, commitSha);
    assert.equal(second.file_count, 2);
    assert.equal(fetchCalls, 4);
  } finally { globalThis.fetch = originalFetch; }
});

test('falls back to Contents API reads when GraphQL is unavailable', async () => {
  const originalFetch = globalThis.fetch, requested = [];
  globalThis.fetch = async url => {
    const parsed = new URL(url); requested.push(parsed.pathname);
    if (parsed.pathname === '/graphql') return new Response(JSON.stringify({
      data: { repository: null }, errors: [{ message: 'GraphQL endpoint unavailable' }]
    }), { status: 200 });
    return new Response('fallback content for ' + parsed.pathname, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  };
  try {
    const result = await executeGithubReadFiles('token', {
      repository: 'owner/repo', ref: '0123456789abcdef0123456789abcdef01234567',
      paths: ['README.md', 'src/index.js']
    });
    assert.equal(requested.length, 3);
    assert.equal(requested[0], '/graphql');
    assert.ok(result.files.every(file => file.content.includes('fallback content')));
  } finally { globalThis.fetch = originalFetch; }
});
