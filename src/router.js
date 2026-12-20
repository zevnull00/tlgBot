const REPOSITORY = /(?:https?:\/\/github\.com\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i;
const GITHUB_LINK = /https?:\/\/github\.com\//i;
const BARE_REPOSITORY = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)[.!?]*$/i;

export function isRepositoryListRequest(text) {
  const value = String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  const ruRequests = [
    /^(?:покажи|показать|выведи|вывести|перечисли|перечислить)\s+(?:(?:мне|все|мои|мой)\s+)*(?:репозитори[а-яё]*|репо[а-яё]*)(?:\s+(?:(?:в|на)\s+)?github)?[.!?]*$/i,
    /^(?:(?:покажи|выведи)\s+)?(?:список|перечень)\s+(?:(?:всех|моих)\s+)?репозитори[а-яё]*(?:\s+(?:(?:в|на)\s+)?github)?[.!?]*$/i,
    /^(?:какие|сколько)\s+(?:у\s+меня\s+)?(?:есть\s+)?репозитори[а-яё]*(?:\s+(?:(?:в|на)\s+)?github)?[?!.]*$/i,
    /(?:прочитай|покажи|выведи|перечисли|открой)\s+(?:(?:мне|тебе)\s+)?доступные\s+(?:(?:мне|тебе)\s+)?репозитори[а-яё]*/i,
    /(?:show|list|display|read)\s+(?:(?:me|you|my|all)\s+)*available\s+repos?(?:itories)?/i
  ];
  const enRequests = [
    /^(?:show|list|display)\s+(?:(?:all|my)\s+)*(?:github\s+)?repos?(?:itories)?[.!?]*$/i,
    /^(?:show|list|display)\s+(?:(?:all|my)\s+)*github\s+repositories[.!?]*$/i
  ];
  return ruRequests.some(pattern => pattern.test(value)) || enRequests.some(pattern => pattern.test(value));
}

export function routeIntent(text, { repository = '', ref = 'main' } = {}) {
  const value = String(text || '').trim();
  const normalized = value.toLowerCase().replace(/ё/g, 'е');
  if (isRepositoryListRequest(value)) return { mode: 'repo_list' };

  // A message containing only owner/repo is an explicit repository selection.
  // Route it to GitHub instead of sending it to the general chat model.
  const bareRepository = value.match(BARE_REPOSITORY);
  if (bareRepository) {
    return { mode: 'repo_read', repository: bareRepository[1], ref: ref || 'main', needsRepository: false };
  }

  const match = value.match(REPOSITORY);
  const repo = match?.[1] || repository || null;
  if (GITHUB_LINK.test(value) && match) {
    return { mode: 'repo_read', repository: match[1], ref: ref || 'main', needsRepository: false };
  }
  const edit = /^\/fix\b/i.test(value)
    || /(исправь|измени|добавь|создай\s+(pull\s+request|pr|коммит)|сделай\s+коммит)/i.test(normalized)
    || /\b(fix|change|modify|add|create\s+(pull\s+request|pr|commit))\b/i.test(normalized);
  if (edit) return { mode: 'repo_edit', repository: repo, ref: ref || 'main', needsRepository: !repo };

  const read = /(прочитай|проанализируй|объясни|найди\s+баг|проверь|аудит|исследуй|изучи|открой|посмотри|разбери)/i.test(normalized)
    || /\b(read|analyse|analyze|explain|find\s+bugs|review|inspect|study|open)\b/i.test(normalized);
  const repositoryMention = /(?:репозитори[а-яё]*|репо)\s+[«"'\x60]?([a-z0-9_.-]+)/i.test(normalized);
  if (read && (repo || GITHUB_LINK.test(value) || repository || repositoryMention)) {
    return { mode: 'repo_read', repository: repo, ref: ref || 'main', needsRepository: !repo };
  }
  return { mode: 'chat' };
}
