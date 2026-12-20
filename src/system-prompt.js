export const MAX_SYSTEM_PROMPT_LENGTH = 3000;

export function normalizeSystemPrompt(value) {
  if (typeof value !== 'string') {
    throw new TypeError('Системный промпт должен быть обычным текстом.');
  }
  const prompt = value.trim();
  if (!prompt) {
    throw new RangeError('Системный промпт не может быть пустым.');
  }
  if (prompt.length > MAX_SYSTEM_PROMPT_LENGTH) {
    throw new RangeError('Максимальная длина системного промпта — ' + MAX_SYSTEM_PROMPT_LENGTH + ' символов.');
  }
  return prompt;
}
