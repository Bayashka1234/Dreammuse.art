// Проверка веб-чата с подменой сети: ключ не нужен, кредиты не тратятся.
// Живой запрос: node scripts/check-chat.js --live (нужен PERPLEXITY_API_KEY).
import assert from 'node:assert/strict';
import handler, { extractSources } from '../api/chat.js';

const live = process.argv.includes('--live');
const calls = [];

function fakeResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const apiBody = {
  id: 'resp_test',
  created_at: 1,
  model: 'test/model',
  object: 'response',
  status: 'completed',
  output: [
    {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      status: 'completed',
      content: [
        {
          type: 'output_text',
          text: 'Привет из теста.',
          annotations: [
            { type: 'url_citation', url: 'https://example.com/a', title: 'A', start_index: 0, end_index: 5 },
            { type: 'url_citation', url: 'https://example.com/a', title: 'A', start_index: 0, end_index: 5 },
            { type: 'url_citation', url: 'javascript:alert(1)', title: 'bad', start_index: 0, end_index: 1 },
          ],
        },
      ],
    },
  ],
};

function makeRes() {
  return {
    headers: {},
    statusCode: 200,
    body: undefined,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(code) { this.statusCode = code; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; },
  };
}

async function call(body) {
  const req = {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-chat-access': 'x'.repeat(24),
    },
    body,
  };
  const res = makeRes();
  await handler(req, res);
  return res;
}

process.env.CHAT_ACCESS_TOKEN = 'x'.repeat(24);
process.env.ALLOWED_ORIGINS = 'https://example.com';
process.env.PERPLEXITY_MODEL ||= 'test/model';

assert.deepEqual(
  extractSources(apiBody).map((s) => s.url),
  ['https://example.com/a'],
  'sources: дубли и не-http ссылки отбрасываются',
);

if (!live) {
  process.env.PERPLEXITY_API_KEY = 'test-key-not-real';
  const realFetch = globalThis.fetch;

  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const next = globalThis.__next;
    return next ? next() : fakeResponse(200, apiBody);
  };

  const msgs = [{ role: 'user', content: 'Привет' }];

  let res = await call({ messages: msgs });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.reply, 'Привет из теста.');
  assert.deepEqual(res.body.sources, []);
  assert.match(calls[0].url, /^https:\/\/api\.perplexity\.ai\/v1\/(agent|responses)$/);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.model, 'test/model');
  assert.equal(sent.tools, undefined);
  assert.ok(sent.instructions.includes('Архитектор 1052'));
  assert.deepEqual(sent.input, msgs);

  res = await call({ messages: msgs, web: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.sources.length, 1);
  const sentWeb = JSON.parse(calls.at(-1).init.body);
  assert.deepEqual(sentWeb.tools, [{ type: 'web_search' }]);

  globalThis.__next = () => fakeResponse(429, { error: { message: 'slow' } }, { 'retry-after': '7' });
  res = await call({ messages: msgs });
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers['retry-after'], '7');

  globalThis.__next = () => fakeResponse(401, { error: { message: 'bad' } });
  res = await call({ messages: msgs });
  assert.equal(res.statusCode, 502);
  assert.ok(!JSON.stringify(res.body).includes('test-key'));

  globalThis.__next = () => fakeResponse(402, { error: { message: 'pay' } });
  res = await call({ messages: msgs });
  assert.equal(res.statusCode, 503);

  globalThis.fetch = realFetch;
  console.log('check-chat: OK (mock)');
} else {
  assert.ok(process.env.PERPLEXITY_API_KEY, 'PERPLEXITY_API_KEY не задан');
  assert.ok(process.env.PERPLEXITY_MODEL !== 'test/model', 'Задайте PERPLEXITY_MODEL');
  const res = await call({ messages: [{ role: 'user', content: 'Скажи одно слово: привет' }], web: process.argv.includes('--web') });
  console.log('HTTP status:', res.statusCode, 'keys:', Object.keys(res.body ?? {}).join(','));
  assert.equal(res.statusCode, 200);
}
