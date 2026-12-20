import test from 'node:test';
import assert from 'node:assert/strict';
import { routeIntent, isRepositoryListRequest } from '../src/router.js';

test('repository list requires an explicit verb', () => {
  assert.equal(isRepositoryListRequest('Покажи мои репозитории GitHub'), true);
  assert.equal(isRepositoryListRequest('list my GitHub repos'), true);
  assert.equal(isRepositoryListRequest('my repo is returning an error'), false);
  assert.equal(isRepositoryListRequest('расскажи про my repo'), false);
  assert.equal(isRepositoryListRequest('список файлов репозитория'), false);
});

test('routes ordinary questions to chat without GitHub intent', () => {
  assert.deepEqual(routeIntent('Как работает Promise.all в JavaScript?'), { mode: 'chat' });
  assert.deepEqual(routeIntent('объясни разницу между TCP и UDP'), { mode: 'chat' });
});

test('routes explicit repository reading with URL or owner/name', () => {
  assert.equal(routeIntent('Проанализируй https://github.com/acme/widget').mode, 'repo_read');
  assert.equal(routeIntent('найди баг в acme/widget').repository, 'acme/widget');
  assert.equal(routeIntent('прочитай файлы').mode, 'chat');
});

test('routes edit commands to a confirmation-required mode', () => {
  assert.equal(routeIntent('/fix исправь функцию').mode, 'repo_edit');
  assert.equal(routeIntent('добавь обработку ошибок в acme/widget').repository, 'acme/widget');
});
