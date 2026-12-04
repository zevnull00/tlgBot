const API_BASE = 'https://api.github.com';
const MAX_RESPONSE_CHARS = 14000;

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
  'Для изменения файлов сначала получи текущее содержимое и sha, затем используй PUT /repos/{owner}/{repo}/contents/{path}; для создания веток и коммитов можешь использовать Git Data API. Для поиска репозиториев используй GET /user/repos или GET /search/repositories?q=...',
  'Для Actions используй /repos/{owner}/{repo}/actions/runs и связанные endpoints.',
  'Не выводи токены, секреты и заголовки авторизации. Не проси пользователя присылать токен.',
  'Если GitHub не нужен для ответа, отвечай обычным текстом. Не выдавай блок вызова инструмента пользователю как обычный ответ.'
].join('\n');

export function parseGithubToolCall(content) {
  const match = String(content || '').match(/<github_tool_call>\s*([\s\S]*?)\s*<\/github_tool_call>/i);
  if (!match) return null;
  try {
    const value = JSON.parse(match[1]);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export async function executeGithubRequest(token, input) {
  if (!token) throw new Error('В Cloudflare Worker не найден Secret GITHUB_TOKEN.');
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
  const options = {
    method,
    headers: {
      authorization: 'Bearer ' + token,
      accept: 'application/vnd.github+json',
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
  let payload = raw;
  try { payload = raw ? JSON.parse(raw) : null; } catch {}
  if (!response.ok) {
    const detail = payload && typeof payload === 'object'
      ? payload.message || JSON.stringify(payload)
      : String(payload || response.statusText);
    throw new Error('GitHub API HTTP ' + response.status + ': ' + String(detail).slice(0, 1200));
  }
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
    output = output.slice(0, MAX_RESPONSE_CHARS) + '\n[Ответ сокращён. Запроси конкретный файл, диапазон или страницу API.]';
  }
  return output;
}


export async function getGithubConnectionStatus(token) {
  if (!token) throw new Error('В Cloudflare Worker не найден Secret GITHUB_TOKEN.');
  const response = await fetch(API_BASE + '/user', {
    method: 'GET',
    headers: {
      authorization: 'Bearer ' + token,
      accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    signal: AbortSignal.timeout(15000)
  });
  let data;
  try { data = await response.json(); } catch { data = {}; }
  if (!response.ok) {
    throw new Error('GitHub API HTTP ' + response.status + ': ' + String(data?.message || response.statusText).slice(0, 500));
  }
  if (!data?.login) throw new Error('GitHub не вернул имя аккаунта. Проверь GITHUB_TOKEN.');
  return {
    login: String(data.login),
    scopes: response.headers.get('x-oauth-scopes') || ''
  };
}
