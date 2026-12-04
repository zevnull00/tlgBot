const BASE_URL = 'https://ai.reg.cloud/v1';

/**
 * Keep the agent context bounded. System instructions and the newest task stay;
 * old conversation turns are dropped before they can be resent on every tool round.
 */
export function compactAgentMessages(messages, { maxMessages = 8, maxChars = 24000 } = {}) {
  const source = Array.isArray(messages) ? messages : [];
  const system = source.filter(message => message?.role === 'system');
  let recent = source.filter(message => message?.role !== 'system').slice(-Math.max(2, maxMessages));
  let output = [...system, ...recent];
  const size = value => JSON.stringify(value).length;

  while (recent.length > 2 && size(output) > maxChars) {
    recent = recent.slice(1);
    output = [...system, ...recent];
  }

  if (size(output) > maxChars) {
    // Preserve the newest user request and latest tool exchange, but trim oversized
    // older context rather than repeatedly billing the same transcript.
    for (let i = 0; i < recent.length - 2 && size(output) > maxChars; i += 1) {
      const message = recent[i];
      if (typeof message?.content === 'string' && message.content.length > 1200) {
        recent[i] = { ...message, content: message.content.slice(0, 1200) + '\\n[старый контекст сокращён]' };
        output = [...system, ...recent];
      }
    }
  }

  return output;
}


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
    const error = new Error(String(detail).slice(0, 400));
    error.status = response.status;
    error.payload = data;
    throw error;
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

function extractAssistantText(data, { includeToolCalls = true } = {}) {
  const choice = data?.choices?.[0], message = choice?.message;
  const content = message?.content ?? choice?.text ?? data?.output_text ?? '';
  const parts = [];
  if (typeof content === 'string' && content.trim()) parts.push(content.trim());
  else if (Array.isArray(content)) {
    const value = content.map(part => typeof part === 'string' ? part : (part?.text ?? part?.content ?? ''))
      .filter(Boolean).join('\n').trim();
    if (value) parts.push(value);
  } else if (typeof content?.text === 'string' && content.text.trim()) parts.push(content.text.trim());
  if (includeToolCalls) {
    for (const call of (Array.isArray(message?.tool_calls) ? message.tool_calls : [])) {
      const args = call?.function?.arguments ?? call?.arguments ?? '';
      const tool = call?.function?.name || call?.name || 'github_api';
      let parsedArgs = args;
      if (typeof args === 'string') { try { parsedArgs = JSON.parse(args); } catch {} }
      const payload = tool === 'github_api'
        ? (typeof args === 'string' ? args.trim() : JSON.stringify(args))
        : JSON.stringify({ tool, arguments: parsedArgs });
      if (payload) parts.push('<github_tool_call>\n' + payload + '\n</github_tool_call>');
    }
    if (message?.function_call?.arguments) {
      const args = message.function_call.arguments;
      const payload = typeof args === 'string' ? args.trim() : JSON.stringify(args);
      if (payload) parts.push('<github_tool_call>\n' + payload + '\n</github_tool_call>');
    }
  }
  if (parts.length) return parts.join('\n').trim();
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

function isToolProtocolUnsupported(error) {
  if (![400, 422].includes(Number(error?.status))) return false;
  return /\btools?\b|tool_choice|function.call|role.{0,30}tool|unsupported.{0,30}(parameter|field)|unknown.{0,30}(parameter|field)|extra_forbidden/i
    .test(String(error?.message || ''));
}

function legacyToolMessages(messages) {
  const output = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      const blocks = message.tool_calls.map(call => {
        const rawArgs = call?.function?.arguments ?? call?.arguments ?? '{}';
        let args = rawArgs;
        if (typeof rawArgs === 'string') { try { args = JSON.parse(rawArgs); } catch {} }
        const tool = call?.function?.name || call?.name || 'github_api';
        const payload = tool === 'github_api'
          ? (typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs))
          : JSON.stringify({ tool, arguments: args });
        return '<github_tool_call>\n' + String(payload || '{}') + '\n</github_tool_call>';
      });
      const content = [message.content, ...blocks].filter(value => typeof value === 'string' && value.trim()).join('\n');
      output.push({ role: 'assistant', content });
    } else if (message?.role === 'tool') {
      output.push({
        role: 'user',
        content: '[Результат GitHub-инструмента' + (message.name ? ' ' + message.name : '') + ']\\n' + String(message.content || '')
      });
    } else {
      output.push(message);
    }
  }
  return output;
}

export function toLegacyToolMessages(messages) {
  return legacyToolMessages(messages);
}

export async function createCompletion(apiKey, {
  model,
  messages,
  maxTokens = 2500,
  temperature = 0.6,
  timeoutMs = 60000,
  tools = undefined,
  toolChoice = 'auto',
  retryEmpty = true
}) {
  let lastData = null;
  const startedAt = Date.now();
  let nativeToolsActive = Array.isArray(tools) && tools.length > 0;
  let requestMessages = messages;
  let toolMode = nativeToolsActive ? 'native' : 'legacy';

  // An empty content field is valid when the model returned structured tool calls.
  const maxAttempts = retryEmpty ? 2 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const attemptMessages = attempt === 0
      ? requestMessages
      : [
          ...requestMessages,
          {
            role: 'user',
            content: 'Предыдущая генерация завершилась без текста. Повтори исходную задачу и верни содержательный ответ. При необходимости используй доступный формат GitHub-инструмента.'
          }
        ];

    const payload = {
      model,
      messages: attemptMessages,
      max_tokens: Math.min(4000, attempt === 0 ? maxTokens : Math.max(maxTokens, 2200)),
      temperature: attempt === 0 ? temperature : Math.min(temperature, 0.2),
      stream: false
    };
    if (nativeToolsActive) {
      payload.tools = tools;
      payload.tool_choice = toolChoice;
    }

    try {
      lastData = await apiRequest(apiKey, '/chat/completions', {
        method: 'POST',
        body: JSON.stringify(payload)
      }, Math.max(1000, timeoutMs - (Date.now() - startedAt)));
    } catch (error) {
      // REG.RU's public docs establish Chat Completions compatibility, but do not
      // specify tools/role=tool. Retry only schema incompatibilities as legacy.
      if (nativeToolsActive && isToolProtocolUnsupported(error)) {
        nativeToolsActive = false;
        toolMode = 'legacy';
        requestMessages = legacyToolMessages(messages);
        attempt = -1;
        continue;
      }
      throw error;
    }

    const choice = lastData?.choices?.[0];
    const message = choice?.message || {};
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const answer = extractAssistantText(lastData, { includeToolCalls: !nativeToolsActive });
    if (answer || (nativeToolsActive && toolCalls.length)) {
      return {
        answer,
        message,
        toolCalls,
        toolMode,
        usage: {
          promptTokens: Number(lastData?.usage?.prompt_tokens || 0),
          completionTokens: Number(lastData?.usage?.completion_tokens || 0),
          totalTokens: Number(lastData?.usage?.total_tokens || 0)
        }
      };
    }
  }

  throw new Error(describeEmptyCompletion(lastData, model));
}
