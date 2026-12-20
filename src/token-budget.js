const CYRILLIC = /[\u0400-\u04ff]/g;

export function estimateTextTokens(value) {
  const text = String(value || '');
  const cyrillic = (text.match(CYRILLIC) || []).length;
  return Math.ceil(cyrillic / 2.5 + (text.length - cyrillic) / 4);
}

export function estimateMessagesTokens(messages) {
  return estimateTextTokens(JSON.stringify(Array.isArray(messages) ? messages : []));
}

export function packRepositoryFiles(files, {
  maxTokens = 24000,
  question = '',
  repository = '',
  commitSha = ''
} = {}) {
  const budget = Math.max(256, Math.floor(Number(maxTokens) || 24000));
  const header = [
    'Repository: ' + repository,
    'Commit: ' + commitSha,
    'User question: ' + String(question || '')
  ].join('\n');
  const fixedTokens = estimateTextTokens(header);
  if (fixedTokens >= budget) throw new RangeError('Вопрос и метаданные репозитория превышают бюджет контекста.');
  let remaining = budget - fixedTokens;
  const includedTokenRecords = [];
  const included = [];
  const omitted = [];
  for (const file of Array.isArray(files) ? files : []) {
    const path = String(file?.path || '');
    const content = String(file?.content || '');
    if (!path) continue;
    const full = '### ' + path + '\n' + content;
    const tokens = estimateTextTokens(full);
    if (tokens <= remaining) {
      included.push({ path, content, tokens, truncated: false });
      includedTokenRecords.push({ path, content, tokens, truncated: false });
      remaining -= tokens;
      continue;
    }
    const lines = content.split(/\r?\n/);
    let kept = '';
    let used = 0;
    for (let index = 0; index < lines.length; index += 1) {
      const candidate = (kept ? '\n' : '') + lines[index];
      const candidateTokens = estimateTextTokens('### ' + path + '\n' + kept + candidate);
      if (candidateTokens > remaining) break;
      kept += candidate;
      used = candidateTokens;
    }
    if (kept && used > 0) {
      included.push({
        path, content: kept + '\n[…файл усечён по бюджету]',
        tokens: used, truncated: true,
        sourceLines: lines.length,
        includedLines: kept.split('\n').length
      });
      remaining -= used;
    } else {
      omitted.push(path);
    }
  }
  const context = [
    header,
    ...included.map(file => '### ' + file.path +
      (file.truncated ? ' [первые ' + file.includedLines + ' строк из ' + file.sourceLines + ']' : '') +
      '\n' + file.content)
  ].join('\n\n');
  return {
    context,
    files: included,
    omitted,
    estimatedTokens: fixedTokens + included.reduce((sum, file) => sum + file.tokens, 0),
    budgetTokens: budget,
    remainingTokens: remaining
  };
}
