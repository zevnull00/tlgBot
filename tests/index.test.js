import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

function fakeMessage(body, attempts = 1) {
  const state = { acked: false, retried: false, retryOptions: null };
  return {
    body,
    attempts,
    ack() { state.acked = true; },
    retry(options) { state.retried = true; state.retryOptions = options; },
    state,
  };
}

test('Telegram webhook places the update in Queue and returns immediately', async () => {
  let queued = null;
  const update = { update_id: 12345, message: { text: 'hello' } };
  const env = {
    TELEGRAM_WEBHOOK_SECRET: 'webhook-secret',
    TELEGRAM_BOT_TOKEN: 'telegram-token',
    REGCLOUD_API_KEY: 'regcloud-key',
    DB: {},
    BOT_UPDATES: { send: async (value) => { queued = value; } },
  };
  const request = new Request('https://worker.example/telegram', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Telegram-Bot-Api-Secret-Token': 'webhook-secret',
    },
    body: JSON.stringify(update),
  });

  const response = await worker.fetch(request, env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, queued: true });
  assert.deepEqual(queued, update);
});

test('queue consumer marks an update completed only after processing', async () => {
  const statements = [];
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind() {
            return {
              first: async () => null,
              run: async () => { statements.push(sql); return { meta: { changes: 1 } }; },
            };
          },
        };
      },
    },
  };
  const msg = fakeMessage({ update_id: 456 });
  await worker.queue({ messages: [msg] }, env);

  assert.equal(msg.state.acked, true);
  assert.equal(msg.state.retried, false);
  assert.match(statements[0], /INSERT INTO processed_updates/);
  assert.match(statements[1], /UPDATE processed_updates SET status = 'completed'/);
});

test('queue consumer skips updates already completed', async () => {
  let writes = 0;
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind() {
            return {
              first: async () => ({ status: 'completed' }),
              run: async () => {
                writes += 1;
                return { meta: { changes: 0 } };
              }
            };
          }
        };
      }
    }
  };
  const msg = fakeMessage({ update_id: 789 });
  await worker.queue({ messages: [msg] }, env);
  assert.equal(msg.state.acked, true);
  assert.equal(msg.state.retried, false);
  assert.equal(writes, 1);
});

test('queue consumer retries an update when processing fails', async () => {
  const env = {
    DB: {
      prepare() {
        return { bind() { return { first: async () => { throw new Error('D1 unavailable'); } }; } };
      },
    },
  };
  const msg = fakeMessage({ update_id: 987 }, 2);
  await worker.queue({ messages: [msg] }, env);

  assert.equal(msg.state.acked, false);
  assert.equal(msg.state.retried, true);
  assert.deepEqual(msg.state.retryOptions, { delaySeconds: 20 });
});

test('webhook accepts commands when REG.RU API key is temporarily absent', async () => {
  let queued = null;
  const update = { update_id: 12346, message: { text: '/start' } };
  const env = {
    TELEGRAM_WEBHOOK_SECRET: 'webhook-secret',
    TELEGRAM_BOT_TOKEN: 'telegram-token',
    DB: {},
    BOT_UPDATES: { send: async value => { queued = value; } },
  };
  const request = new Request('https://worker.example/telegram', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Telegram-Bot-Api-Secret-Token': 'webhook-secret',
    },
    body: JSON.stringify(update),
  });
  const response = await worker.fetch(request, env);
  assert.equal(response.status, 200);
  assert.deepEqual(queued, update);
});
