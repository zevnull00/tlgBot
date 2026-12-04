const BASE_URL = 'https://ai.reg.cloud/v1';

async function apiRequest(apiKey, path, options = {}, timeoutMs = 60000) {
  let response;
  try {
    response = await fetch(BASE_URL + path, {
      ...options,
      signal: options.signal || AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: 'Bearer ' + apiKey,
        'content-type': 'application/json',
        ...(options.headers || {}),
      },
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || /timed out|timeout/i.test(String(error?.message || ''))) {
      throw new Error('REG.RU не ответил за ' + Math.ceil(timeoutMs / 1000) + ' секунд. Запрос остановлен, чтобы бот не зависал бесконечно.');
    }
    throw error;
  }

  const raw = await response.text();
  let data;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error('REG.RU вернул некорректный ответ (' + response.status + ').');
  }

  if (!response.ok) {
    const detail = data?.error?.message || data?.message || ('HTTP ' + response.status);
    throw new Error(String(detail).slice(0, 400));
  }
  return data;
}

let modelsCache = null;
let modelsCacheExpiresAt = 0;
let modelsRequest = null;
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;

export async function getModels(apiKey) {
  if (modelsCache && Date.now() < modelsCacheExpiresAt) return modelsCache.map(model => ({ ...model }));
  if (modelsRequest) return (await modelsRequest).map(model => ({ ...model }));
  modelsRequest = (async () => {
  const data = await apiRequest(apiKey, '/models', { method: 'GET' }, 20000);
  if (!Array.isArray(data?.data)) throw new Error('REG.RU вернул неожиданный список моделей.');
    const models = data.data
      .filter((item) => item && typeof item.id === 'string' && item.id.length > 0)
      .map((item) => ({ id: item.id, name: item.name || item.id }));
    modelsCache = models;
    modelsCacheExpiresAt = Date.now() + MODELS_CACHE_TTL_MS;
    return models;
  })();
  try {
    return (await modelsRequest).map(model => ({ ...model }));
  } finally {
    modelsRequest = null;
  }
}

function extractAssistantText(data) {
  const choice = data?.choices?.[0];
  const message = choice?.message;
  const content = message?.content ?? choice?.text ?? data?.output_text ?? '';
  let answer = '';

  if (typeof content === 'string') {
    answer = content.trim();
  } else if (Array.isArray(content)) {
    answer = content.map((part) => {
      if (typeof part === 'string') return part;
      if (typeof part?.text === 'string') return part.text;
      if (typeof part?.content === 'string') return part.content;
      return '';
    }).filter(Boolean).join('\n').trim();
  } else if (typeof content?.text === 'string') {
    answer = content.text.trim();
  }

  if (answer) return answer;
  if (typeof message?.refusal === 'string' && message.refusal.trim()) return message.refusal.trim();
  return '';
}

function describeEmptyCompletion(data, model) {
  const choice = data?.choices?.[0];
  const message = choice?.message;
  const fields = message && typeof message === 'object' ? Object.keys(message).join(', ') : 'нет';
  const finishReason = choice?.finish_reason || 'не указан';
  const usageTokens = Number(data?.usage?.completion_tokens || 0);
  return [
    'REG.RU вернул ответ без текста даже после повторной попытки.',
    'Модель: ' + String(data?.model || model || 'неизвестна'),
    'finish_reason: ' + finishReason,
    'completion_tokens: ' + usageTokens,
    'поля message: ' + fields
  ].join('\n');
}

export async function createCompletion(apiKey, {
  model,
  messages,
  maxTokens = 2500,
  temperature = 0.6,
  timeoutMs = 60000
}) {
  let lastData = null;
  const startedAt = Date.now();

  // Provider occasionally returns an empty assistant content field; retry once
  // with an explicit instruction instead of failing the whole Telegram update.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const attemptMessages = attempt === 0
      ? messages
      : [
          ...messages,
          {
            role: 'user',
            content: 'Предыдущая генерация завершилась без текста. Повтори исходную задачу и верни содержательный ответ. Если требуется вызов GitHub-инструмента, верни корректный блок <github_tool_call> с JSON внутри.'
          }
        ];

    lastData = await apiRequest(apiKey, '/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model,
        messages: attemptMessages,
        max_tokens: Math.min(4000, attempt === 0 ? maxTokens : Math.max(maxTokens, 2200)),
        temperature: attempt === 0 ? temperature : Math.min(temperature, 0.2),
        stream: false,
      }),
    }, Math.max(1000, timeoutMs - (Date.now() - startedAt)));

    const answer = extractAssistantText(lastData);
    if (answer) {
      return {
        answer,
        usage: {
          promptTokens: Number(lastData?.usage?.prompt_tokens || 0),
          completionTokens: Number(lastData?.usage?.completion_tokens || 0),
          totalTokens: Number(lastData?.usage?.total_tokens || 0),
        },
      };
    }
  }

  throw new Error(describeEmptyCompletion(lastData, model));
}
