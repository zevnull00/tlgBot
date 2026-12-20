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

  const selected = [];
  const omitted = [];
  let remaining = budget - fixedTokens;
  for (const file of Array.isArray(files) ? files : []) {
    const path = String(file?.path || '');
    const source = String(file?.content || '');
    if (!path) continue;
    const fullTokens = estimateTextTokens('### ' + path + '\n' + source);
    if (fullTokens <= remaining) {
      selected.push({ path, content: source, truncated: false, sourceLines: source.split(/\r?\n/).length });
      remaining -= fullTokens;
      continue;
    }

    const lines = source.split(/\r?\n/);
    let low = 0, high = lines.length, best = 0;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const excerpt = lines.slice(0, mid).join('\n') + (mid < lines.length ? '\n[…файл усечён по бюджету]' : '');
      const rendered = '### ' + path + ' [первые ' + mid + ' строк из ' + lines.length + ']\n' + excerpt;
      const cost = estimateTextTokens(rendered);
      if (cost <= remaining) { best = mid; low = mid + 1; }
      else high = mid - 1;
    }
    if (best > 0) {
      selected.push({
        path, content: lines.slice(0, best).join('\n') + '\n[…файл усечён по бюджету]',
        truncated: true, sourceLines: lines.length, includedLines: best
      });
      const rendered = '### ' + path + ' [первые ' + best + ' строк из ' + lines.length + ']\n' +
        selected.at(-1).content;
      remaining -= estimateTextTokens(rendered);
    } else omitted.push(path);
  }

  const render = items => [
    header,
    ...items.map(file => '### ' + file.path +
      (file.truncated ? ' [первые ' + file.includedLines + ' строк из ' + file.sourceLines + ']' : '') +
      '\n' + file.content)
  ].join('\n\n');

  let context = render(selected);
  // Formatting metadata itself consumes tokens. Remove/truncate from the end until
  // the exact serialized text that will be sent fits the requested budget.
  while (estimateTextTokens(context) > budget && selected.length) {
    const last = selected.at(-1);
    if (last.truncated) {
      const lines = last.content.split('\n').slice(0, -1);
      const reduced = lines.slice(0, -1).join('\n');
      if (reduced) {
        const original = last.sourceLines;
        last.content = reduced + '\n[…файл усечён по бюджету]';
        last.includedLines = Math.max(1, last.includedLines - 1);
        last.sourceLines = original;
      } else {
        omitted.push(last.path);
        selected.pop();
      }
    } else {
      omitted.push(last.path);
      selected.pop();
    }
    context = render(selected);
  }

  return {
    context,
    files: selected,
    omitted,
    estimatedTokens: estimateTextTokens(context),
    budgetTokens: budget,
    remainingTokens: Math.max(0, budget - estimateTextTokens(context))
  };
}
