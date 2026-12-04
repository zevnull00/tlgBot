// Approximate REG.RU tariffs from the user's screenshots (RUB per 1,000,000 tokens).
// Prices are estimates and should be refreshed if the provider changes its catalogue.
const CATALOG = [
  [['deepseek v4.1 flash','deepseek v4 1 flash'],60,105],
  [['deepseek v4 flash vision exp'],60,180],
  [['deepseek v4 flash'],48,156],
  [['deepseek v4 pro'],240,732],
  [['deepseek r1'],1459.20,2188.80],
  [['claude haiku 4.5'],162,810],
  [['claude sonnet 5.5'],384,1920],
  [['claude sonnet 5'],369,1845],
  [['claude opus 5.5'],1080,5400],
  [['claude opus 5'],1080,5760],
  [['claude opus 4.8'],1098,5490],
  [['claude fable 5.1'],1800,9000],
  [['gpt 5.1 codex mini'],188.64,790.32],
  [['gpt 5.1 instant'],255.72,2046],
  [['gpt 5.3 codex'],322.92,2583],
  [['gpt 5.4 pro'],7200,43200],
  [['gpt 5.5'],780,4680],
  [['gpt 5.6 sol'],912,5532],
  [['gpt 6 astra'],1848,9240],
  [['gpt 6 luna'],36,180],
  [['gpt 6.1 sol'],720,3600],
  [['gpt oss 120b'],13.68,68.40],
  [['gemini 3.1 pro'],432,2268],
  [['gemini 3.5 flash'],276.72,1660.56],
  [['gemini 3.8 flash'],216,1080],
  [['gemma 4 26b'],11.40,62.40],
  [['qwen 3 235b'],57.60,576],
  [['qwen 3.5 397b a17b'],84,576],
  [['qwen 3.6 27b'],84.96,614.28],
  [['qwen 3.6 plus'],73.32,439.20],
  [['qwen 3.7 max'],444,1344],
  [['qwen 3.8 27b'],20,210],
  [['qwen 3.8 flash next'],30,90],
  [['qwen 3.8 max'],360,1080],
  [['glm 5.3 flash'],21.60,72],
  [['glm 5.3'],230,441],
  [['glm 5.2'],252,792],
  [['glm 5 turbo'],226,756],
  [['cohere command r+','command r+'],900,3600],
  [['grok 4.3'],236.28,472.56],
  [['grok 4.6'],360,1080],
  [['kimi k3'],552,2760],
  [['minimax m2.7'],55.32,221.40],
  [['minimax m3'],90,360],
  [['mistral large 2'],456,1094.40],
  [['mistral small 3.1'],35.40,74.16],
  [['sonar'],220.68,220.68],
];

function normalize(value) {
  return String(value || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9+]+/g, ' ').trim().replace(/\\s+/g, ' ');
}

export function getModelPrice(model) {
  const name = normalize(typeof model === 'string' ? model : [model?.name, model?.id].filter(Boolean).join(' '));
  // Match the most specific alias first; this avoids e.g. Flash/Pro variants colliding.
  const entry = CATALOG.find(([aliases]) => aliases.some(alias => name.includes(normalize(alias))));
  return entry ? { input: entry[1], output: entry[2], currency: 'RUB', unit: 1_000_000 } : null;
}

export function estimateCostRub(model, promptTokens, completionTokens) {
  const price = getModelPrice(model);
  if (!price) return null;
  const input = Math.max(0, Number(promptTokens) || 0);
  const output = Math.max(0, Number(completionTokens) || 0);
  return (input * price.input + output * price.output) / price.unit;
}

export function formatRub(value) {
  if (!Number.isFinite(Number(value))) return 'неизвестно';
  return new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(Number(value)) + ' ₽';
}

export function formatModelPrice(model) {
  const price = getModelPrice(model);
  return price ? 'Вход ' + formatRub(price.input) + ' / выход ' + formatRub(price.output) + ' за 1 млн токенов' : 'Тариф не сопоставлен';
}
