const BASE_URL = 'https://ai.reg.cloud/v1';

async function apiRequest(apiKey, path, options = {}, timeoutMs = 60000) {
  let response;
  try {
    response = await fetch(BASE_URL + path, {
      ...options,
      signal: options.signal || AbortSignal.timeout(timeoutMs),
      headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json', ...(options.headers || {}) }
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || /timed out|timeout/i.test(String(error?.message || ''))) {
      throw new Error('REG.RU не ответил за ' + Math.ceil(timeoutMs / 1000) + ' секунд. Запрос остановлен, чтобы бот не зависал бесконечно.');
    }
    throw error;
  }
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; } catch {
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
    const models = data.data.filter(item => item && typeof item.id === 'string' && item.id)
      .map(item => ({ id: item.id, name: item.name || item.id }));
    modelsCache = models;
    modelsCacheExpiresAt = Date.now() + MODELS_CACHE_TTL_MS;
    return models;
  })();
  try { return (await modelsRequest).map(model => ({ ...model })); }
  finally { modelsRequest = null; }
}

function contentText(message, choice, data) {
  const content = message?.content ?? choice?.text ?? data?.output_text ?? '';
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : (part?.text ?? part?.content ?? '')).filter(Boolean).join('\n').trim();
  return typeof content?.text === 'string' ? content.text.trim() : '';
}

export function cleanModelText(value) {
  return String(value || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\|(?:im_start|im_sep|im_end|fim_suffix|ghissue|ghreview|gh大|meta_sep|meta_start|end|start|message|channel|call)\|>/gi, '')
    .replace(/<\|(?:analysis|commentary|final|justify|confidence|summary|complete|notification)\b[^>]*>/gi, '')
    .trim();
}

function describeEmptyCompletion(data, model) {
  const choice = data?.choices?.[0], message = choice?.message;
  const finishReason = choice?.finish_reason || 'не указан';
  const completionTokens = Number(data?.usage?.completion_tokens || 0);
  const reasoningTokens = Number(data?.usage?.completion_tokens_details?.reasoning_tokens || 0);
  return [
    'REG.RU вернул пустой текстовый ответ.',
    'Возможно, модель израсходовала лимит на рассуждения.',
    'Модель: ' + String(data?.model || model || 'неизвестна'),
    'finish_reason: ' + finishReason,
    'completion_tokens: ' + completionTokens,
    'reasoning_tokens: ' + reasoningTokens,
    'поля message: ' + (message && typeof message === 'object' ? Object.keys(message).join(', ') : 'нет')
  ].join('\n');
}

function estimatedTokens(messages) {
  const text = JSON.stringify(messages);
  const cyrillic = (text.match(/[\u0400-\u04ff]/g) || []).length;
  return Math.ceil(cyrillic / 2.5 + (text.length - cyrillic) / 4);
}

function normalizeUsage(data, messages, answer) {
  const usage = data?.usage;
  const hasPrompt = usage?.prompt_tokens != null && Number.isFinite(Number(usage.prompt_tokens));
  const hasCompletion = usage?.completion_tokens != null && Number.isFinite(Number(usage.completion_tokens));
  if (hasPrompt && hasCompletion) {
    return {
      promptTokens: Number(usage.prompt_tokens),
      completionTokens: Number(usage.completion_tokens),
      totalTokens: Number(usage.total_tokens ?? Number(usage.prompt_tokens) + Number(usage.completion_tokens)),
      reasoningTokens: Number(usage.completion_tokens_details?.reasoning_tokens || 0),
      estimated: false
    };
  }
  const promptTokens = estimatedTokens(messages);
  const completionTokens = estimatedTokens([{ role: 'assistant', content: answer }]);
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, reasoningTokens: 0, estimated: true };
}

let reasoningEffortRejected = false;
let jsonFormatRejected = false;

export async function createCompletion(apiKey, {
  model, messages, maxTokens = 4000, temperature = 0.6, timeoutMs = 60000,
  retryEmpty = true, json = false, reasoningEffort = ''
}) {
  if (!Array.isArray(messages)) throw new TypeError('messages должен быть массивом.');
  if (messages.some(message => message?.role === 'tool' || message?.tool_calls || message?.function_call)) {
    throw new Error('LLM-запрос содержит запрещённый tool-протокол.');
  }
  const startedAt = Date.now();
  const payload = {
    model, messages, max_tokens: Math.max(1, Number(maxTokens) || 4000),
    temperature, stream: false
  };
  if (json && !jsonFormatRejected) payload.response_format = { type: 'json_object' };
  const effort = String(reasoningEffort || '').trim();
  if (effort && !reasoningEffortRejected) payload.reasoning_effort = effort;
  let data;
  try {
    data = await apiRequest(apiKey, '/chat/completions', { method: 'POST', body: JSON.stringify(payload) }, timeoutMs);
  } catch (error) {
    const detail = String(error?.message || '');
    const retryWithoutOptional = error?.status === 400 &&
      ((payload.reasoning_effort && /reasoning_effort|reasoning effort|unknown parameter|unrecognized/i.test(detail)) ||
       (payload.response_format && /response_format|json_object|unknown parameter|unrecognized/i.test(detail)));
    if (!retryWithoutOptional) throw error;
    if (/reasoning_effort|reasoning effort/i.test(detail)) {
      reasoningEffortRejected = true;
      delete payload.reasoning_effort;
    }
    if (/response_format|json_object/i.test(detail)) {
      jsonFormatRejected = true;
      delete payload.response_format;
    }
    data = await apiRequest(apiKey, '/chat/completions', { method: 'POST', body: JSON.stringify(payload) }, Math.max(1000, timeoutMs - (Date.now() - startedAt)));
  }

  let choice = data?.choices?.[0] || {};
  let answer = cleanModelText(contentText(choice.message || {}, choice, data));
  let attempts = 0;
  if (!answer && retryEmpty) {
    attempts += 1;
    const ceiling = Math.max(1, Number(globalThis.__REGCLOUD_MAX_TOKENS__ || 8000));
    const retryTokens = choice.finish_reason === 'length'
      ? Math.min(ceiling, Math.max(payload.max_tokens + 1, payload.max_tokens * 2))
      : payload.max_tokens;
    const retryPayload = { ...payload, max_tokens: retryTokens, temperature: choice.finish_reason === 'length' ? temperature : 0.2 };
    try {
      data = await apiRequest(apiKey, '/chat/completions', { method: 'POST', body: JSON.stringify(retryPayload) }, Math.max(1000, timeoutMs - (Date.now() - startedAt)));
    } catch (error) {
      if (error?.status === 400 && retryPayload.reasoning_effort && /reasoning_effort|reasoning effort|unknown parameter|unrecognized/i.test(String(error.message || ''))) {
        reasoningEffortRejected = true;
        delete retryPayload.reasoning_effort;
        data = await apiRequest(apiKey, '/chat/completions', { method: 'POST', body: JSON.stringify(retryPayload) }, Math.max(1000, timeoutMs - (Date.now() - startedAt)));
      } else throw error;
    }
    choice = data?.choices?.[0] || {};
    answer = cleanModelText(contentText(choice.message || {}, choice, data));
  }
  if (!answer) throw new Error(describeEmptyCompletion(data, model));
  const usage = normalizeUsage(data, messages, answer);
  const ms = Date.now() - startedAt;
  console.log(JSON.stringify({
    mode: 'chat', stage: 'completion', model: String(data?.model || model || ''),
    prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens,
    reasoning_tokens: usage.reasoningTokens, ms, finish_reason: choice.finish_reason || null,
    estimated: usage.estimated, empty_retry: attempts
  }));
  return { answer, message: choice.message || {}, toolCalls: [], toolMode: 'none', usage, finishReason: choice.finish_reason || null };
}
