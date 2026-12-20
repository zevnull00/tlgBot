const REPOSITORY = /(?:https?:\/\/github\.com\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i;
const GITHUB_LINK = /https?:\/\/github\.com\//i;

export function isRepositoryListRequest(text) {
  const value = String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  const russian = /(?:^|[^а-яa-z0-9_])(?:покажи|показать|выведи|вывести|перечисли|перечислить|список)(?:$|[^а-яa-z0-9_]).{0,30}(?:^|[^а-яa-z0-9_])(?:мои?\s+)?(?:github\s+)?(?:репозитори\w*|репо)(?:$|[^а-яa-z0-9_])/i.test(value);
  const english = /\b(?:show|list|display)\s+(?:me\s+)?(?:my\s+)?(?:github\s+)?repos?\b/i.test(value);
  return russian || english;
}

export function routeIntent(text, { repository = '', ref = 'main' } = {}) {
  const value = String(text || '').trim();
  const normalized = value.toLowerCase().replace(/ё/g, 'е');
  if (isRepositoryListRequest(value)) return { mode: 'repo_list' };
  const match = value.match(REPOSITORY);
  const repo = match?.[1] || repository || null;
  const edit = /^\/fix\b/i.test(value)
    || /(?:^|[^а-яa-z0-9_])(?:исправь|измени|добавь|создай\s+(?:pull\s+request|pr|коммит)|сделай\s+коммит)(?:$|[^а-яa-z0-9_])/i.test(normalized)
    || /\b(?:fix|change|modify|add|create\s+(?:pull\s+request|pr|commit))\b/i.test(normalized);
  if (edit) return { mode: 'repo_edit', repository: repo, ref: ref || 'main', needsRepository: !repo };
  const read = /(?:^|[^а-яa-z0-9_])(?:прочитай|проанализируй|объясни|найди\s+баг|проверь|аудит|исследуй)(?:$|[^а-яa-z0-9_])/i.test(normalized)
    || /\b(?:read|analyse|analyze|explain|find\s+bugs|review)\b/i.test(normalized);
  if (read && (repo || GITHUB_LINK.test(value))) return { mode: 'repo_read', repository: repo, ref: ref || 'main', needsRepository: !repo };
  return { mode: 'chat' };
}
