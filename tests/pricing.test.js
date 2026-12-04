import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateCostRub, formatModelPrice, getModelPrice } from '../src/pricing.js';

test('matches model tariffs by display name and calculates input/output cost separately', () => {
  const model = { id: 'vendor/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' };
  assert.deepEqual(getModelPrice(model), { input: 60, output: 105, currency: 'RUB', unit: 1_000_000 });
  assert.equal(estimateCostRub(model, 1_000_000, 1_000_000), 165);
});

test('matches specific variants before their common model family', () => {
  assert.equal(estimateCostRub('DeepSeek V4 Flash Vision Exp', 1_000_000, 1_000_000), 240);
  assert.equal(estimateCostRub('GLM 5.3 Flash', 1_000_000, 1_000_000), 93.6);
  assert.equal(estimateCostRub('Claude Opus 5.5', 1_000_000, 1_000_000), 6480);
});

test('returns null for models without a screenshot tariff', () => {
  assert.equal(getModelPrice('unknown-model'), null);
  assert.equal(estimateCostRub('unknown-model', 100, 100), null);
  assert.match(formatModelPrice('unknown-model'), /Тариф не сопоставлен/);
});
