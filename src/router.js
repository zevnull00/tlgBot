const REPOSITORY = /(?:https?:\/\/github\.com\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i;
const GITHUB_LINK = /https?:\/\/github\.com\//i;

export function isRepositoryListRequest(text) {
  const value = String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  const ruVerb = /(покажи|показать|выведи|вывести|перечисли|перечислить|список)/i.test(value);
  const ruRepo = /(мои?\\s+репозитори\\w*|репозитори\\w*\\s+(?:github\\s+)?(?:в\\s+моем\\s+)?аккаунт|репозитори\\w*\\s+на\\s+github)/i.test(value);
  const enList = /\b(show|list|display)\b/i.test(value);
  const enRepo = /\brepos?\b/i.test(value);
  return (ruVerb && ruRepo) || (enList && enRepo);
}

export function routeIntent(text, { repository = '', ref = 'main' } = {}) {
  const value = String(text || '').trim();
  const normalized = value.toLowerCase().replace(/ё/g, 'е');
  if (isRepositoryListRequest(value)) return { mode: 'repo_list' };
  const match = value.match(REPOSITORY);
  const repo = match?.[1] || repository || null;
  const edit = /^\/fix\b/i.test(value)
    || /(исправь|измени|добавь|создай\s+(pull\s+request|pr|коммит)|сделай\s+коммит)/i.test(normalized)
    || /\b(fix|change|modify|add|create\s+(pull\s+request|pr|commit))\b/i.test(normalized);
  if (edit) return { mode: 'repo_edit', repository: repo, ref: ref || 'main', needsRepository: !repo };
  const read = /(прочитай|проанализируй|объясни|найди\s+баг|проверь|аудит|исследуй)/i.test(normalized)
    || /\b(read|analyse|analyze|explain|find\s+bugs|review)\b/i.test(normalized);
  if (read && (repo || GITHUB_LINK.test(value))) return { mode: 'repo_read', repository: repo, ref: ref || 'main', needsRepository: !repo };
  return { mode: 'chat' };
}
