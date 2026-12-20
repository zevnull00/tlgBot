const API_BASE = 'https://api.github.com';

const MAX_RESPONSE_CHARS = 14000;
const MAX_FILE_CHUNK_CHARS = 9000;
const MAX_FILE_CHUNK_LINES = 180;

export async function listAuthenticatedUserRepositories(token, options = {}) {
  const normalizedToken = String(token || '').trim();
  if (!normalizedToken) throw new Error('В Cloudflare Worker не найден Secret GITHUB_TOKEN.');
  const maxPages = Math.max(1, Math.min(20, Number(options.maxPages) || 10));
  const headers = {
    authorization: 'Bearer ' + normalizedToken,
    'user-agent': 'REG.AI-Telegram-Bot/1.0',
    accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  let url = new URL('/user/repos?per_page=100&sort=updated&direction=desc', API_BASE);
  const repositories = [];
  let pagesFetched = 0;
  while (url && pagesFetched < maxPages) {
    if (url.origin !== API_BASE) throw new Error('GitHub вернул ссылку пагинации за пределы api.github.com.');
    pagesFetched += 1;
    if (typeof options.onPage === 'function') await options.onPage(pagesFetched);
    const response = await fetch(url.toString(), { method: 'GET', headers, signal: AbortSignal.timeout(15000) });
    let payload;
    try { payload = await response.json(); } catch {
      throw new Error('GitHub вернул некорректный ответ при получении списка репозиториев.');
    }
    if (!response.ok) throw new Error(formatGithubAuthError(response, payload, getTokenType(normalizedToken)));
    if (!Array.isArray(payload)) throw new Error('GitHub вернул неожиданный формат списка репозиториев.');
    repositories.push(...payload.map(repository => ({
      name: String(repository.full_name || repository.name || 'Без названия'),
      description: repository.description == null ? '' : String(repository.description),
      url: String(repository.html_url || ''),
      updatedAt: String(repository.updated_at || '')
    })));
    const link = response.headers.get('link') || '';
    const next = link.match(/<([^>]+)>;\s*rel="next"/);
    url = next ? new URL(next[1]) : null;
  }
  repositories.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
  return { repositories, pagesFetched, truncated: Boolean(url) };
}

export function formatRepositoryList(result) {
  const repositories = Array.isArray(result?.repositories) ? result.repositories : [];
  if (!repositories.length) return '🐙 В доступных репозиториях GitHub ничего не найдено.';
  const lines = [
    '🐙 Репозитории GitHub: ' + repositories.length,
    'Сортировка: по последнему обновлению, сначала новые.',
    ''
  ];
  repositories.forEach((repository, index) => {
    const date = repository.updatedAt && !Number.isNaN(Date.parse(repository.updatedAt))
      ? new Date(repository.updatedAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
      : 'дата неизвестна';
    lines.push(
      (index + 1) + '. ' + repository.name,
      'Описание: ' + (repository.description.trim() || 'не указано'),
      'Обновлён: ' + date,
      repository.url,
      ''
    );
  });
  if (result.truncated) lines.push('⚠️ Показаны первые ' + repositories.length + ' репозиториев. Сработал защитный предел пагинации.');
  return lines.join('\n').trim();
}

async function executeGithubRequestObject(token, input, fileCache = new Map()) {
  const normalizedToken = String(token || '').trim();
  if (!normalizedToken) throw new Error('В Cloudflare Worker не найден Secret GITHUB_TOKEN.');
  const method = String(input?.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    throw new Error('Неподдерживаемый HTTP-метод GitHub API.');
  }
  const path = String(input?.path || '');
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error('GitHub API path должен начинаться с / и быть относительным.');
  }
  const url = new URL(path, API_BASE);
  if (url.origin !== API_BASE) throw new Error('Разрешены только адреса api.github.com.');

  // Line range parameters are local-only. Cache the raw file by the actual
  // Contents URL, so later ranges and in-flight duplicate requests reuse one fetch.
  const isContentsFile = method === 'GET' && /^\/repos\/[^/]+\/[^/]+\/contents\//.test(url.pathname);
  const requestedStart = Number(url.searchParams.get('start_line') || 1);
  const requestedEnd = Number(url.searchParams.get('end_line') || (requestedStart + MAX_FILE_CHUNK_LINES - 1));
  if (isContentsFile) {
    url.searchParams.delete('start_line');
    url.searchParams.delete('end_line');
  }

  const options = {
    method,
    headers: {
      authorization: 'Bearer ' + normalizedToken,
      'user-agent': GITHUB_USER_AGENT,
      accept: isContentsFile ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'content-type': 'application/json'
    },
    signal: AbortSignal.timeout(20000)
  };
  if (['POST', 'PUT', 'PATCH'].includes(method) && input.body !== undefined && input.body !== null) {
    options.body = JSON.stringify(input.body);
  }

  const cacheKey = isContentsFile ? url.toString() : null;
  let responseData;
  if (isContentsFile && fileCache.has(cacheKey)) {
    responseData = await fileCache.get(cacheKey);
  } else {
    const pending = (async () => {
      const response = await fetch(url.toString(), options);
      const raw = await response.text();
      if (!response.ok) {
        let errorPayload = raw;
        try { errorPayload = raw ? JSON.parse(raw) : null; } catch {}
        const detail = errorPayload && typeof errorPayload === 'object'
          ? errorPayload.message || JSON.stringify(errorPayload)
          : String(errorPayload || response.statusText);
        const error = new Error('GitHub API HTTP ' + response.status + ': ' + String(detail).slice(0, 1200));
        error.status = response.status;
        throw error;
      }
      return {
        status: response.status,
        headers: Array.from(response.headers.entries()),
        raw
      };
    })();

    if (isContentsFile) fileCache.set(cacheKey, pending);
    try {
      responseData = await pending;
      const responseHeaders = new Headers(responseData.headers);
      if (isContentsFile && !(responseHeaders.get('content-type') || '').includes('json')) {
        fileCache.set(cacheKey, responseData);
      } else if (isContentsFile) {
        fileCache.delete(cacheKey);
      }
    } catch (error) {
      if (isContentsFile && fileCache.get(cacheKey) === pending) fileCache.delete(cacheKey);
      throw error;
    }
  }

  // Never synthesize a replacement Response: preserve pagination and auth headers.
  const responseHeaders = new Headers(responseData.headers);
  const contentType = responseHeaders.get('content-type') || '';
  if (isContentsFile && !contentType.includes('json')) {
    const allLines = responseData.raw.split(/\r?\n/);
    const startLine = Math.max(1, Number.isFinite(requestedStart) ? Math.floor(requestedStart) : 1);
    const endLine = Math.max(startLine, Math.min(
      Number.isFinite(requestedEnd) ? Math.floor(requestedEnd) : startLine + MAX_FILE_CHUNK_LINES - 1,
      startLine + MAX_FILE_CHUNK_LINES - 1,
      allLines.length
    ));
    const selected = allLines.slice(startLine - 1, endLine);
    let content = '';
    let included = 0;
    for (const line of selected) {
      const addition = (included ? '\n' : '') + line;
      if (content.length + addition.length > MAX_FILE_CHUNK_CHARS) break;
      content += addition;
      included += 1;
    }
    const actualEnd = included ? startLine + included - 1 : startLine - 1;
    return {
      status: responseData.status,
      data: {
        path: url.pathname,
        start_line: startLine,
        end_line: actualEnd,
        total_lines: allLines.length,
        content,
        truncated: actualEnd < endLine,
        has_more: actualEnd < allLines.length,
        next_start_line: actualEnd < allLines.length ? actualEnd + 1 : null
      }
    };
  }

  let payload = responseData.raw;
  try { payload = responseData.raw ? JSON.parse(responseData.raw) : null; } catch {}
  const nextLink = responseHeaders.get('link') || '';
  const nextMatch = nextLink.match(/<([^>]+)>;\s*rel="next"/);
  const compactObject = value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      if (item == null || item === '' || key === 'node_id' || key === '_links') continue;
      if (key.endsWith('_url') && key !== 'html_url') continue;
      if (key === 'owner' || key === 'user') {
        if (item && typeof item === 'object' && item.login) output[key] = item.login;
        continue;
      }
      if (Array.isArray(item)) {
        const limit = /^(items|repositories|tree|files|commits|issues|pulls)$/.test(key) ? 100 : 50;
        const kept = item.slice(0, limit).map(entry => compactObject(entry));
        output[key] = kept;
        if (item.length > limit) output[key + '_pagination'] = {
          total: item.length, shown: kept.length, next_page: 2
        };
      } else {
        output[key] = compactObject(item);
      }
    }
    return output;
  };
  if (Array.isArray(payload)) {
    const limit = 100;
    const kept = payload.slice(0, limit).map(entry => compactObject(entry));
    payload = payload.length > limit
      ? { total: payload.length, shown: kept.length, next_page: 2, items: kept }
      : kept;
  } else {
    payload = compactObject(payload);
  }
  const result = {
    status: responseData.status,
    data: payload,
    ...(responseHeaders.get('x-oauth-scopes') ? { token_scopes: responseHeaders.get('x-oauth-scopes') } : {}),
    ...(nextMatch ? { next_page: new URL(nextMatch[1]).pathname + new URL(nextMatch[1]).search } : {})
  };
  return result;
}

export async function executeGithubRequest(token, input, fileCache = new Map()) {
  return JSON.stringify(await executeGithubRequestObject(token, input, fileCache));
}

export function isRepositoryListRequest(text) {
  const value = String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

  // This fast path bypasses the LLM and every coding tool. Keep it narrow:
  // generic verbs elsewhere in a task must not trigger repository listing.
  const explicitRussianList = /(?:покажи|показать|список|перечисли|перечислить)\s+(?:мои?\s+)?(?:репозитори\w*|репо\b)/i.test(value)
    || /(?:мои?\s+)?(?:репозитори\w*|репо\b)\s+(?:github\s+)?(?:аккаунта|аккаунте)/i.test(value);
  const explicitEnglishList = /\b(?:show|list|display)\s+(?:my\s+)?(?:github\s+)?repos?\b/i.test(value)
    || /\bmy\s+(?:github\s+)?repos?\b/i.test(value);
  return explicitRussianList || explicitEnglishList;
}

export async function listAuthenticatedUserRepositories(token, options = {}) {
  const normalizedToken = String(token || '').trim();
  if (!normalizedToken) throw new Error('В Cloudflare Worker не найден Secret GITHUB_TOKEN.');
  const maxPages = Math.max(1, Math.min(20, Number(options.maxPages) || 10));
  const headers = {
    authorization: 'Bearer ' + normalizedToken,
    'user-agent': GITHUB_USER_AGENT,
    accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  let url = new URL('/user/repos?per_page=100&sort=updated&direction=desc', API_BASE);
  const repositories = [];
  let pagesFetched = 0;

  while (url && pagesFetched < maxPages) {
    if (url.origin !== API_BASE) throw new Error('GitHub вернул ссылку пагинации за пределы api.github.com.');
    pagesFetched += 1;
    if (typeof options.onPage === 'function') await options.onPage(pagesFetched);

    const response = await fetch(url.toString(), {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(15000)
    });
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error('GitHub вернул некорректный ответ при получении списка репозиториев.');
    }
    if (!response.ok) {
      throw new Error(formatGithubAuthError(response, payload, getTokenType(normalizedToken)));
    }
    if (!Array.isArray(payload)) {
      throw new Error('GitHub вернул неожиданный формат списка репозиториев.');
    }

    repositories.push(...payload.map(repository => ({
      name: String(repository.full_name || repository.name || 'Без названия'),
      description: repository.description == null ? '' : String(repository.description),
      url: String(repository.html_url || ''),
      updatedAt: String(repository.updated_at || '')
    })));

    const link = response.headers.get('link') || '';
    const next = link.match(/<([^>]+)>;\s*rel="next"/);
    url = next ? new URL(next[1]) : null;
  }

  repositories.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
  return {
    repositories,
    pagesFetched,
    truncated: Boolean(url)
  };
}

export function formatRepositoryList(result) {
  const repositories = Array.isArray(result?.repositories) ? result.repositories : [];
  if (!repositories.length) return '🐙 В доступных репозиториях GitHub ничего не найдено.';

  const lines = [
    '🐙 Репозитории GitHub: ' + repositories.length,
    'Сортировка: по последнему обновлению, сначала новые.',
    ''
  ];

  repositories.forEach((repository, index) => {
    const date = repository.updatedAt && !Number.isNaN(Date.parse(repository.updatedAt))
      ? new Date(repository.updatedAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
      : 'дата неизвестна';
    lines.push(
      (index + 1) + '. ' + repository.name,
      'Описание: ' + (repository.description.trim() || 'не указано'),
      'Обновлён: ' + date,
      repository.url,
      ''
    );
  });

  if (result.truncated) {
    lines.push('⚠️ Показаны первые ' + repositories.length + ' репозиториев. Сработал защитный предел пагинации.');
  }
  return lines.join('\n').trim();
}


function getTokenType(token) {
  if (token.startsWith('github_pat_')) return 'Fine-grained Personal Access Token';
  if (token.startsWith('ghp_')) return 'Personal Access Token (classic)';
  if (token.startsWith('gho_')) return 'OAuth access token';
  if (token.startsWith('ghu_')) return 'GitHub App user token';
  if (token.startsWith('ghs_')) return 'GitHub App installation token';
  return 'Неизвестный формат токена';
}

function formatGithubAuthError(response, data, tokenType) {
  const headers = response.headers;
  const message = String(data?.message || response.statusText || 'Unknown error').slice(0, 600);
  const scopes = headers.get('x-oauth-scopes') || '';
  const accepted = headers.get('x-accepted-github-permissions') || '';
  const remaining = headers.get('x-ratelimit-remaining');
  const reset = headers.get('x-ratelimit-reset');
  const retryAfter = headers.get('retry-after');
  const sso = headers.get('x-github-sso') || '';
  const requestId = headers.get('x-github-request-id') || '';
  const hints = [];

  if (response.status === 401) {
    hints.push('GitHub не принял учётные данные: проверь, что токен целиком скопирован, не истёк и не отозван. В Cloudflare обнови Secret GITHUB_TOKEN.');
  } else if (response.status === 403) {
    if (remaining === '0') {
      hints.push('Исчерпан основной лимит GitHub API. Дождись времени сброса лимита.');
    }
    if (retryAfter) hints.push('GitHub просит повторить запрос не раньше чем через ' + retryAfter + ' секунд.');
    if (sso) hints.push('GitHub сообщает о требовании SAML SSO. Заголовок X-GitHub-SSO: ' + sso.slice(0, 500));
    if (/secondary rate limit|abuse detection/i.test(message)) {
      hints.push('Сработал дополнительный лимит GitHub. Нужно прекратить запросы и повторить позже.');
    }
    if (/resource not accessible by personal access token/i.test(message)) {
      hints.push('Токену не хватает разрешения для запрошенного ресурса, либо выбран не тот владелец/набор репозиториев.');
    }
    if (!hints.length) {
      hints.push('GitHub вернул общий Forbidden. Возможны временная блокировка аутентификации после серии неудачных попыток, ограничения политик аккаунта или недействительный/отозванный токен. Не нужно многократно повторять проверку.');
    }
  }

  return [
    'GitHub API HTTP ' + response.status + ': ' + message,
    'Тип токена: ' + tokenType,
    scopes ? 'OAuth scopes: ' + scopes : 'OAuth scopes: заголовок отсутствует (обычно так выглядят fine-grained токены).',
    accepted ? 'Разрешения, принимаемые endpoint: ' + accepted : '',
    remaining !== null ? 'Остаток API rate limit: ' + remaining : '',
    reset ? 'Сброс rate limit (UTC): ' + new Date(Number(reset) * 1000).toISOString() : '',
    retryAfter ? 'Retry-After: ' + retryAfter + ' сек.' : '',
    requestId ? 'GitHub request ID: ' + requestId : '',
    ...hints
  ].filter(Boolean).join('\n');
}

export async function getGithubConnectionStatus(token) {
  const normalizedToken = String(token || '').trim();
  if (!normalizedToken) throw new Error('В Cloudflare Worker не найден Secret GITHUB_TOKEN.');
  const tokenType = getTokenType(normalizedToken);
  const response = await fetch(API_BASE + '/user', {
    method: 'GET',
    headers: {
      authorization: 'Bearer ' + normalizedToken,
      'user-agent': GITHUB_USER_AGENT,
      accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    signal: AbortSignal.timeout(15000)
  });
  let data;
  try { data = await response.json(); } catch { data = {}; }
  if (!response.ok) {
    throw new Error(formatGithubAuthError(response, data, tokenType));
  }
  if (!data?.login) throw new Error('GitHub ответил успешно, но не вернул login. Проверь GITHUB_TOKEN.');
  return {
    login: String(data.login),
    tokenType,
    scopes: response.headers.get('x-oauth-scopes') || '',
    rateLimitRemaining: response.headers.get('x-ratelimit-remaining') || '',
    requestId: response.headers.get('x-github-request-id') || ''
  };
}


/** Execute independent structured GitHub calls concurrently, preserving original order. */

function parseGithubToolOutput(output) {
  const value = typeof output === 'string' ? JSON.parse(output || '{}') : output || {};
  if (value?.status >= 400) throw new Error('GitHub API HTTP ' + value.status);
  return value?.data ?? value;
}
function encodeGithubPath(path) {
  return String(path).split('/').map(segment => encodeURIComponent(segment)).join('/');
}
function validateRepositoryName(repository) {
  const value = String(repository || '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) throw new Error('repository должен иметь формат owner/name.');
  return value;
}
async function resolveGithubCommitSha(token, repository, ref, fileCache = new Map(), db = null, forceResolve = false) {
  const value = String(ref || 'main').trim();
  if (/^[0-9a-f]{40}$/i.test(value)) return value;
  if (!db && !forceResolve) return value;
  const cacheKey = 'github-ref:' + repository + ':' + value;
  const cached = fileCache.get(cacheKey);
  if (cached) return cached;
  const refData = parseGithubToolOutput(await executeGithubRequestObject(token, {
    method: 'GET',
    path: '/repos/' + repository + '/git/ref/heads/' + encodeGithubPath(value)
  }, fileCache));
  const sha = refData?.object?.sha;
  if (!sha) throw new Error('GitHub не вернул commit SHA для ветки ' + value + '.');
  fileCache.set(cacheKey, sha);
  return sha;
}

export async function executeGithubIndexRepository(token, args, fileCache = new Map(), db = null) {
  const repository = validateRepositoryName(args?.repository);
  const refName = String(args?.ref || 'main').trim();
  if (!refName || refName.length > 255) throw new Error('Укажи корректную ветку или commit SHA.');
  const commitSha = await resolveGithubCommitSha(token, repository, refName, fileCache, db, true);

  if (db && typeof db.prepare === 'function') {
    try {
      const cached = await db.prepare(
        "SELECT tree_sha, tree_json, file_count, tree_truncated FROM github_repo_index WHERE repository = ? AND ref_name = ? AND commit_sha = ? AND indexed_at >= datetime('now', '-14 days')"
      ).bind(repository, refName, commitSha).first();
      if (cached?.tree_json) {
        const entries = JSON.parse(cached.tree_json);
        return {
          repository, ref: refName, commit_sha: commitSha,
          tree_sha: cached.tree_sha, file_count: Number(cached.file_count || entries.length),
          tree_truncated: Boolean(cached.tree_truncated), paths_truncated: entries.length > 120, cached: true,
          files: entries.slice(0, 120)
        };
      }
    } catch (error) {
      console.warn('GitHub repository index read failed:', error?.message || error);
    }
  }

  const commit = parseGithubToolOutput(await executeGithubRequestObject(token, {
    method: 'GET', path: '/repos/' + repository + '/git/commits/' + encodeURIComponent(commitSha)
  }, fileCache));
  const treeSha = commit?.tree?.sha;
  if (!treeSha) throw new Error('GitHub не вернул tree SHA для commit ' + commitSha + '.');
  const tree = parseGithubToolOutput(await executeGithubRequestObject(token, {
    method: 'GET',
    path: '/repos/' + repository + '/git/trees/' + encodeURIComponent(treeSha) + '?recursive=1',
  }, fileCache));
  if (tree?.data_excerpt) throw new Error('Git Tree репозитория превышает безопасный размер ответа. Используй поиск по путям и раздели исследование на части.');
  const entries = Array.isArray(tree?.tree) ? tree.tree
    .filter(entry => entry && entry.type === 'blob')
    .map(entry => ({
      path: String(entry.path || ''),
      sha: String(entry.sha || ''),
      size: Number(entry.size || 0)
    }))
    .filter(entry => entry.path && entry.sha) : [];
  const treeJson = JSON.stringify(entries);
  if (db && typeof db.prepare === 'function' && !tree?.truncated && new TextEncoder().encode(treeJson).byteLength <= 80000) {
    try {
      await db.prepare(
        'INSERT OR REPLACE INTO github_repo_index (repository, ref_name, commit_sha, tree_sha, tree_json, file_count, tree_truncated, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)'
      ).bind(repository, refName, commitSha, treeSha, treeJson, entries.length, tree?.truncated ? 1 : 0).run();
      await db.prepare("DELETE FROM github_repo_index WHERE indexed_at < datetime('now', '-14 days')").run();
    } catch (error) {
      console.warn('GitHub repository index write failed:', error?.message || error);
    }
  }
  return {
    repository, ref: refName, commit_sha: commitSha, tree_sha: treeSha,
    file_count: entries.length, tree_truncated: Boolean(tree?.truncated), paths_truncated: entries.length > 120,
    cached: false, files: entries.slice(0, 120)
  };
}

function sliceGithubSource(content, startLine, endLine) {
  const allLines = String(content || '').split(/\r?\n/);
  const selected = allLines.slice(startLine - 1, endLine);
  let text = '';
  let included = 0;
  for (const line of selected) {
    const addition = (included ? '\n' : '') + line;
    if (text.length + addition.length > MAX_FILE_CHUNK_CHARS) break;
    text += addition;
    included += 1;
  }
  const actualEnd = included ? startLine + included - 1 : startLine - 1;
  return {
    start_line: startLine, end_line: actualEnd, total_lines: allLines.length,
    content: text, truncated: actualEnd < endLine,
    has_more: actualEnd < allLines.length,
    next_start_line: actualEnd < allLines.length ? actualEnd + 1 : null
  };
}

export async function executeGithubReadFiles(token, args, fileCache = new Map(), db = null) {
  const repository = validateRepositoryName(args?.repository);
  const requestedRef = String(args?.ref || 'main').trim();
  const paths = Array.isArray(args?.paths) ? args.paths : [];
  const startLine = Math.max(1, Math.floor(Number(args?.start_line) || 1));
  const endLine = Math.max(startLine, Math.min(
    Math.floor(Number(args?.end_line) || (startLine + MAX_FILE_CHUNK_LINES - 1)),
    startLine + MAX_FILE_CHUNK_LINES - 1
  ));
  if (!requestedRef || requestedRef.length > 255) throw new Error('Укажи корректную ветку или commit ref.');
  if (!paths.length || paths.length > 20) throw new Error('github_read_files принимает от 1 до 20 путей за один пакет.');
  const normalized = paths.map(value => String(value || '').trim());
  if (normalized.some(path => !path || path.startsWith('/') || path.split('/').includes('..'))) {
    throw new Error('Пути файлов должны быть относительными путями внутри репозитория.');
  }
  const commitSha = await resolveGithubCommitSha(token, repository, requestedRef, fileCache, db);
  const sourceByPath = new Map();
  const sourceType = new Map();
  const errorsByPath = new Map();

  if (db && typeof db.prepare === 'function') {
    try {
      const placeholders = normalized.map(() => '?').join(', ');
      const query = await db.prepare(
        'SELECT path, content FROM github_file_cache WHERE repository = ? AND commit_sha = ? AND cached_at >= datetime(\'now\', \'-14 days\') AND path IN (' + placeholders + ')'
      ).bind(repository, commitSha, ...normalized).all();
      for (const row of query.results || []) {
        if (typeof row.content === 'string') {
          sourceByPath.set(row.path, row.content);
          sourceType.set(row.path, 'd1');
        }
      }
    } catch (error) {
      console.warn('GitHub persistent cache read failed:', error?.message || error);
    }
  }

  const missing = normalized.filter(path => !sourceByPath.has(path));
  const graphqlPending = [];
  for (const path of missing) {
    const localKey = 'github-file:' + repository + ':' + commitSha + ':' + path;
    const localContent = fileCache.get(localKey);
    if (typeof localContent === 'string') {
      sourceByPath.set(path, localContent);
      sourceType.set(path, 'task');
    } else {
      graphqlPending.push(path);
    }
  }

  // Fetch every uncached file through one GraphQL request instead of N REST round-trips.
  const [owner, repoName] = repository.split('/');
  const aliases = graphqlPending.map((path, index) => ({
    path, alias: 'file' + index,
    expression: commitSha + ':' + path
  }));
  let restFallback = [];
  if (aliases.length) {
    const fields = aliases.map(item =>
      item.alias + ': object(expression: ' + JSON.stringify(item.expression) + ') { ... on Blob { text byteSize } }'
    ).join('\n');
    const query = 'query { repository(owner: ' + JSON.stringify(owner) +
      ', name: ' + JSON.stringify(repoName) + ') { ' + fields + ' } }';
    try {
      const output = await executeGithubRequestObject(token, {
        method: 'POST', path: '/graphql', body: { query }
      }, fileCache);
      const graph = parseGithubToolOutput(output);
      const repoData = graph?.data?.repository;
      for (const item of aliases) {
        const blob = repoData?.[item.alias];
        if (typeof blob?.text === 'string') {
          sourceByPath.set(item.path, blob.text);
          sourceType.set(item.path, 'github_graphql');
          fileCache.set('github-file:' + repository + ':' + commitSha + ':' + item.path, blob.text);
        } else {
          restFallback.push(item.path);
        }
      }
      if (!repoData) restFallback = [...graphqlPending];
    } catch {
      restFallback = [...graphqlPending];
    }
  }

  // Some files (for example binary or oversized blobs) may not be available as GraphQL text.
  if (restFallback.length) {
    let next = 0;
    const workers = Array.from({ length: Math.min(4, restFallback.length) }, async () => {
      while (true) {
        const index = next++;
        if (index >= restFallback.length) return;
        const path = restFallback[index];
        try {
          const query = new URLSearchParams({
            ref: commitSha, start_line: String(startLine), end_line: String(endLine)
          });
          const filePath = '/repos/' + repository + '/contents/' + encodeGithubPath(path);
          const output = await executeGithubRequestObject(token, {
            method: 'GET', path: filePath + '?' + query.toString()
          }, fileCache);
          const data = parseGithubToolOutput(output);
          const cacheUrl = new URL(filePath, API_BASE);
          cacheUrl.searchParams.set('ref', commitSha);
          const responseData = fileCache.get(cacheUrl.toString());
          if (responseData && typeof responseData.raw === 'string') {
            sourceByPath.set(path, responseData.raw);
            sourceType.set(path, 'github_rest');
            fileCache.set('github-file:' + repository + ':' + commitSha + ':' + path, responseData.raw);
          } else {
            errorsByPath.set(path, 'GitHub не вернул текстовое содержимое файла.');
          }
          if (data?.error) errorsByPath.set(path, data.error);
        } catch (error) {
          errorsByPath.set(path, String(error?.message || error).slice(0, 800));
        }
      }
    });
    await Promise.all(workers);
  }

  const pendingWrites = [];
  const results = normalized.map(path => {
    if (!sourceByPath.has(path)) return { path, error: errorsByPath.get(path) || 'Файл не найден или не является текстовым.' };
    const raw = sourceByPath.get(path);
    const data = sliceGithubSource(raw, startLine, endLine);
    const source = sourceType.get(path) || 'github';
    if (source !== 'd1' && source !== 'task'
      && new TextEncoder().encode(raw).byteLength <= 80000) {
      pendingWrites.push({ path, content: raw });
    }
    return {
      path, start_line: data.start_line, end_line: data.end_line,
      total_lines: data.total_lines, content: data.content,
      truncated: data.truncated, next_start_line: data.next_start_line,
      cache_hit: source === 'd1' || source === 'task',
      cache_source: source
    };
  });

  if (db && pendingWrites.length) {
    try {
      const statements = pendingWrites.map(file => db.prepare(
        'INSERT OR REPLACE INTO github_file_cache (repository, commit_sha, path, content, content_chars, cached_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)'
      ).bind(repository, commitSha, file.path, file.content, file.content.length));
      if (typeof db.batch === 'function') await db.batch(statements);
      else await Promise.all(statements.map(statement => statement.run()));
      await db.prepare("DELETE FROM github_file_cache WHERE cached_at < datetime('now', '-14 days')").run();
    } catch (error) {
      console.warn('GitHub persistent cache write failed:', error?.message || error);
    }
  }

  let remaining = 32000;
  const boundedFiles = results.map(file => {
    if (file.error) return file;
    const content = String(file.content || '');
    if (content.length <= remaining) { remaining -= content.length; return file; }
    const clipped = content.slice(0, Math.max(0, remaining));
    remaining = 0;
    return { ...file, content: clipped, truncated: true, batch_truncated: true };
  });
  return {
    repository, ref: requestedRef,
    commit_sha: /^[0-9a-f]{40}$/i.test(commitSha) ? commitSha : null,
    files: boundedFiles
  };
}

export async function executeGithubCommitFiles(token, args) {
  const repository = validateRepositoryName(args?.repository);
  const baseBranch = String(args?.base_branch || '').trim();
  const branchName = String(args?.branch_name || '').trim();
  const message = String(args?.commit_message || '').trim();
  const files = Array.isArray(args?.files) ? args.files : [];
  if (!baseBranch || !branchName || !message) throw new Error('Нужны base_branch, branch_name и commit_message.');
  if (branchName === baseBranch || branchName.startsWith('/') || branchName.endsWith('/')
    || branchName.includes('..') || branchName.includes('@{') || /[\s~^:?*\\[\]]/.test(branchName)
    || branchName.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) {
    throw new Error('Недопустимое имя новой ветки Git.');
  }
  if (!files.length || files.length > 40) throw new Error('github_commit_files принимает от 1 до 40 файлов.');
  let totalChars = 0;
  const treeEntries = files.map(file => {
    const path = String(file?.path || '').trim();
    if (!path || path.startsWith('/') || path.split('/').includes('..')) throw new Error('Путь каждого файла должен быть относительным путём внутри репозитория.');
    if (file?.delete === true) return { path, mode: '100644', type: 'blob', sha: null };
    if (typeof file?.content !== 'string') throw new Error('Для файла ' + path + ' требуется строковое поле content.');
    totalChars += file.content.length;
    if (totalChars > 500000) throw new Error('Суммарный размер изменений превышает 500 000 символов.');
    return { path, mode: file.mode === '100755' ? '100755' : '100644', type: 'blob', content: file.content };
  });
  let parentSha = String(args?.base_sha || '').trim();
  if (parentSha && !/^[0-9a-f]{40}$/i.test(parentSha)) throw new Error('base_sha должен быть полным 40-символьным commit SHA.');
  if (!parentSha) {
    const ref = parseGithubToolOutput(await executeGithubRequestObject(token, {
      method: 'GET', path: '/repos/' + repository + '/git/ref/heads/' + encodeGithubPath(baseBranch)
    }));
    parentSha = ref?.object?.sha;
  }
  if (!parentSha) throw new Error('GitHub не вернул SHA базовой ветки.');
  const parent = parseGithubToolOutput(await executeGithubRequestObject(token, {
    method: 'GET', path: '/repos/' + repository + '/git/commits/' + encodeURIComponent(parentSha)
  }));
  const baseTreeSha = parent?.tree?.sha;
  if (!baseTreeSha) throw new Error('GitHub не вернул SHA дерева базового коммита.');
  const tree = parseGithubToolOutput(await executeGithubRequestObject(token, {
    method: 'POST', path: '/repos/' + repository + '/git/trees',
    body: { base_tree: baseTreeSha, tree: treeEntries }
  }));
  if (!tree?.sha) throw new Error('GitHub не создал Git tree.');
  const commit = parseGithubToolOutput(await executeGithubRequestObject(token, {
    method: 'POST', path: '/repos/' + repository + '/git/commits',
    body: { message, tree: tree.sha, parents: [parentSha] }
  }));
  if (!commit?.sha) throw new Error('GitHub не создал commit.');
  await executeGithubRequestObject(token, {
    method: 'POST', path: '/repos/' + repository + '/git/refs',
    body: { ref: 'refs/heads/' + branchName, sha: commit.sha }
  });
  let pullRequest = null;
  if (args?.pull_request && typeof args.pull_request === 'object') {
    pullRequest = parseGithubToolOutput(await executeGithubRequestObject(token, {
      method: 'POST', path: '/repos/' + repository + '/pulls',
      body: {
        title: String(args.pull_request.title || message).slice(0, 240),
        head: branchName, base: baseBranch,
        body: String(args.pull_request.body || ''),
        draft: Boolean(args.pull_request.draft)
      }
    }));
  }
  return {
    repository, branch: branchName, base_branch: baseBranch,
    parent_sha: parentSha, commit_sha: commit.sha,
    changed_files: treeEntries.map(entry => entry.path),
    pull_request: pullRequest ? { number: pullRequest.number, url: pullRequest.html_url, title: pullRequest.title, state: pullRequest.state } : null
  };
}

