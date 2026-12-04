import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDocumentText } from '../src/files.js';

test('extracts the complete supported text file without clipping', async () => {
  const source = 'Первая строка\n' + 'данные🙂\n'.repeat(1000) + 'ПОСЛЕДНЯЯ СТРОКА';
  const result = await extractDocumentText('report.txt', 'text/plain', new TextEncoder().encode(source));
  assert.equal(result.text, source.trim());
  assert.equal(result.truncated, false);
  assert.ok(result.text.endsWith('ПОСЛЕДНЯЯ СТРОКА'));
});

test('rejects oversized extracted text instead of silently sending a partial file', async () => {
  const source = 'x'.repeat(30_001);
  await assert.rejects(
    () => extractDocumentText('large.txt', 'text/plain', new TextEncoder().encode(source)),
    /Файл не был отправлен модели частично/
  );
});
