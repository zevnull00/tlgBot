const DEFAULT_MAX_CHARS = 100000;

function messageSize(message) {
  return JSON.stringify(message).length;
}

function isCompleteTurnPair(userMessage, assistantMessage) {
  return userMessage?.role === 'user' && assistantMessage?.role === 'assistant';
}

/**
 * Builds a bounded transcript without mutating caller data.
 * The current user request is always retained in full.
 */
export function buildChatContext({ systemPrompt = '', history = [], current, maxChars = DEFAULT_MAX_CHARS }) {
  const currentMessage = typeof current === 'string' ? { role: 'user', content: current } : current;
  if (!currentMessage || currentMessage.role !== 'user' || typeof currentMessage.content !== 'string') {
    throw new TypeError('Текущий вопрос должен быть user-сообщением с текстовым content.');
  }
  const system = [];
  if (String(systemPrompt || '').trim()) system.push({ role: 'system', content: String(systemPrompt) });
  const requiredSize = system.reduce((sum, item) => sum + messageSize(item), 0) + messageSize(currentMessage);
  if (requiredSize > maxChars) {
    throw new RangeError('Текущий вопрос слишком велик для установленного лимита контекста. Сузь запрос или раздели его на части.');
  }

  const source = Array.isArray(history) ? history : [];
  const turns = [];
  let pendingUser = null;
  for (const item of source) {
    if (!item || !['user', 'assistant'].includes(item.role)) continue;
    if (item.role === 'user') {
      if (pendingUser) turns.push([pendingUser]);
      pendingUser = { role: 'user', content: String(item.content || '') };
    } else if (pendingUser) {
      turns.push([pendingUser, { role: 'assistant', content: String(item.content || '') }]);
      pendingUser = null;
    }
  }
  if (pendingUser) turns.push([pendingUser]);

  const boundedTurns = turns.map(turn => turn.map((item, index) => {
    if (item.role !== 'assistant' || item.content.length <= 1500) return item;
    return { ...item, content: item.content.slice(0, 1500) + '\n[…обрезано]' };
  }));

  const selected = [];
  let used = requiredSize;
  for (let i = boundedTurns.length - 1; i >= 0; i -= 1) {
    const turn = boundedTurns[i];
    const size = turn.reduce((sum, item) => sum + messageSize(item), 0);
    if (used + size > maxChars) continue;
    selected.unshift(...turn);
    used += size;
  }
  return [...system, ...selected, currentMessage];
}
