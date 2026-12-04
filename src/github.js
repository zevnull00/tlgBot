const API_BASE = 'https://api.github.com';
const MAX_RESPONSE_CHARS = 14000;
const MAX_FILE_CHUNK_CHARS = 9000;
const MAX_FILE_CHUNK_LINES = 180;

export const GITHUB_AGENT_INSTRUCTIONS = [
  'Ты — агент с прямым доступом к GitHub аккаунту пользователя через GitHub REST API.',
  'Если задача требует GitHub, самостоятельно исследуй репозитории и выполняй необходимые действия через API.',
  'Доступен весь GitHub API, разрешённый токеном пользователя: репозитории, код, ветки, коммиты, PR, issues, Actions, настройки и другие ресурсы.',
  'Для вызова API верни только блок следующего формата, без пояснений:',
  '<github_tool_call>',
  '{"method":"GET","path":"/user/repos?per_page=100"}',
  '</github_tool_call>',
  'Допустимые method: GET, POST, PUT, PATCH, DELETE. path — путь API относительно https://api.github.com, обязательно начинается с /. body — JSON-объект для POST/PUT/PATCH, если нужен.',
  'После получения результата продолжай работу: можешь вызвать API ещё раз, проверить результат, внести изменения. Не утверждай, что действие выполнено, пока API не подтвердил успех.',
  'Для чтения исходников используй GET /repos/{owner}/{repo}/contents/{path}?ref=main&start_line=1&end_line=120. Worker вернёт обычный текст файла, декодированный из GitHub API, а не обрезанный base64/JSON. Читай большие файлы диапазонами по 100–180 строк; если ответ помечен truncated, запроси меньший диапазон. Для дерева репозитория используй GET /repos/{owner}/{repo}/git/trees/main?recursive=1.',
  'Для изменения файлов сначала прочитай весь нужный файл диапазонами и получи sha через обычный Contents API (маленькие файлы можно читать целиком), затем используй PUT /repos/{owner}/{repo}/contents/{path}; для создания веток и коммитов можешь использовать Git Data API. Для поиска репозиториев используй GET /user/repos или GET /search/repositories?q=...',
  'Для Actions используй /repos/{owner}/{repo}/actions/runs и связанные endpoints.',
  'Не выводи токены, секреты и заголовки авторизации. Не проси пользователя присылать токен.',
  'Если GitHub не нужен для ответа, отвечай обычным текстом. Не выдавай блок вызова инструмента пользователю как обычный ответ.'
].join('\n');

const TOOL_BLOCK = /<github_tool_call>\s*([\s\S]*?)\s*<\/github_tool_call[}>]/gi;

export function extractGithubToolCalls(content) {
  const source = String(content || '');
  const normalized = source.replace(/\\+(?=<\\/?github_tool_call)/gi, '');
  const regex = new RegExp(TOOL_BLOCK.source, 'gi');
  const calls = [];
  let matches = 0, match;
  while ((match = regex.exec(normalized)) !== null) {
    matches += 1;
    const payload = String(match[1] || '').trim().replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/i, '');
    try {
      const value = JSON.parse(payload);
      if (value && typeof value === 'object' && !Array.isArray(value)
        && typeof value.path === 'string' && value.path.startsWith('/')
        && (value.method === undefined || typeof value.method === 'string')) calls.push(value);
    } catch {}
  }
  const openers = (normalized.match(/<github_tool_call>/gi) || []).length;
  return {
    calls,
    hasToolMarkup: openers > 0 || /<\/github_tool_call/i.test(normalized),
    malformedCount: Math.max(0, openers - matches) + (matches - calls.length),
    remainder: normalized.replace(new RegExp(TOOL_BLOCK.source, 'gi'), '').trim()
  };
}
export function parseGithubToolCall(content) {
  return extractGithubToolCalls(content).calls[0] || null;
}
export function sanitizeAssistantText(content) {
  const clean = String(content || '')
    .replace(/<\|start\|>\s*assistant\s*(?:<\|channel\|>[^<\r\n]+)?\s*<\|message\|>/gi, '')
    .replace(/<\|(?:channel\|>(?:analysis|commentary|final|justify|confidence|summary|complete|notification)|im_end\||fim_suffix\||end\||call\|)>/gi, '')
    .replace(/<\|(?:start|message)\|>/gi, '').trim();
  if (!clean || /<\/?github_tool_call\b|<\|(?:start|message|channel|call|analysis|commentary|final|im_end|fim_suffix)\|>|\bto=github(?:_api|_tool_call)\b/i.test(clean)) return null;
  if (/\{\s*["']method["']\s*:\s*["'](?:GET|POST|PUT|PATCH|DELETE)["'][\s\S]{0,300}["']path["']\s*:/i.test(clean)) return null;
  return clean;
}

export function extractGithubToolCalls(content) {
  const source = String(content || ''), regex = new RegExp(TOOL_BLOCK.source, 'gi');
  const calls = [];
  let matches = 0, match;
  while ((match = regex.exec(source)) !== null) {
    matches += 1;
    const payload = String(match[1] || '').trim().replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/i, '');
    try {
      const value = JSON.parse(payload);
      if (value && typeof value === 'object' && !Array.isArray(value)
        && typeof value.path === 'string' && value.path.startsWith('/')
        && (value.method === undefined || typeof value.method === 'string')) calls.push(value);
    } catch {}
  }
  const openers = (source.match(/\\{0,2}<github_tool_call\b[^>]*>/gi) || []).length;
  return {
    calls,
    hasToolMarkup: openers > 0 || /\\{0,2}<\/github_tool_call\b/i.test(source),
    malformedCount: Math.max(0, openers - matches) + (matches - calls.length),
    remainder: source.replace(new RegExp(TOOL_BLOCK.source, 'gi'), '').trim()
  };
}
export function parseGithubToolCall(content) {
  return extractGithubToolCalls(content).calls[0] || null;
}
export function sanitizeAssistantText(content) {
  const clean = String(content || '')
    .replace(/<\|start\|>\s*assistant\s*(?:<\|channel\|>[^<\r\n]+)?\s*<\|message\|>/gi, '')
    .replace(/<\|(?:channel\|>(?:analysis|commentary|final|justify|confidence|summary|complete|notification)|im_end\||fim_suffix\||end\||call\|)>/gi, '')
    .replace(/<\|(?:start|message)\|>/gi, '').trim();
  if (!clean || /<\/?github_tool_call\b|<\|(?:start|message|channel|call|analysis|commentary|final|im_end|fim_suffix)\|>|\bto=github(?:_api|_tool_call)\b/i.test(clean)) return null;
  if (/\{\s*["']method["']\s*:\s*["'](?:GET|POST|PUT|PATCH|DELETE)["'][\s\S]{0,300}["']path["']\s*:/i.test(clean)) return null;
  return clean;
}

const GITHUB_USER_AGENT = 'REG.AI-Telegram-Bot/1.0';

export async function executeGithubRequest(token, input) {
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

  // Read GitHub source files as decoded text and return a bounded line window.
  // start_line/end_line are bot-only query parameters, stripped before the API call.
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
  const response = await fetch(url.toString(), options);
  const raw = await response.text();
  if (!response.ok) {
    let errorPayload = raw;
    try { errorPayload = raw ? JSON.parse(raw) : null; } catch {}
    const detail = errorPayload && typeof errorPayload === 'object'
      ? errorPayload.message || JSON.stringify(errorPayload)
      : String(errorPayload || response.statusText);
    throw new Error('GitHub API HTTP ' + response.status + ': ' + String(detail).slice(0, 1200));
  }

  const contentType = response.headers.get('content-type') || '';
  if (isContentsFile && !contentType.includes('json')) {
    const allLines = raw.split(/\r?\n/);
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
    return JSON.stringify({
      status: response.status,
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
    });
  }

  let payload = raw;
  try { payload = raw ? JSON.parse(raw) : null; } catch {}
  const nextLink = response.headers.get('link') || '';
  const nextMatch = nextLink.match(/<([^>]+)>;\s*rel="next"/);
  let result = {
    status: response.status,
    data: payload,
    ...(response.headers.get('x-oauth-scopes') ? { token_scopes: response.headers.get('x-oauth-scopes') } : {}),
    ...(nextMatch ? { next_page: new URL(nextMatch[1]).pathname + new URL(nextMatch[1]).search } : {})
  };
  let output = JSON.stringify(result);
  if (output.length > MAX_RESPONSE_CHARS) {
    const serializedData = JSON.stringify(payload);
    output = JSON.stringify({
      status: response.status,
      truncated: true,
      data_excerpt: serializedData.slice(0, MAX_RESPONSE_CHARS - 600),
      ...(result.next_page ? { next_page: result.next_page } : {}),
      hint: 'Ответ безопасно сокращён. Запроси конкретный ресурс, файл или диапазон строк.'
    });
  }
  return output;
}


export function isRepositoryListRequest(text) {
  const value = String(text || '').toLowerCase().replace(/ё/g, 'е');
  const hasRepository = /репозитор|repositories|\brepos?\b/i.test(value);
  const hasListIntent = /покаж|вывед|спис|перечис|show|list|display|get/i.test(value);
  const refersToOwn = /\bмои?\b|\bmy\b|моего аккаунта|моем аккаунте/i.test(value);
  return hasRepository && (hasListIntent || refersToOwn);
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
