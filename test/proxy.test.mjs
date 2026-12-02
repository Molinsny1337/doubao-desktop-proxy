import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { models, resolveModel } from '../models.mjs';
import { createProxy } from '../proxy.mjs';

const proxyKey = 'local-test-credential';
const messages = [
  { role: 'user', content: '请记住一只蓝色的鸟。' },
  { role: 'assistant', content: '记住了。' },
  { role: 'user', content: '那只鸟是什么颜色？' },
];
const answer = '蓝色。\nBlue 🐦';
const expectedIds = [
  'doubao', 'auto', 'doubao-2.1-lite', 'doubao-2.1-pro', 'deepseek-v4.1-flash',
  'glm-5.4', 'qwen-4-max', 'kimi-k3.1-pro', 'kimi-k3.1-pro-high-speed', 'kimi-k3',
  'glm-5.3', 'glm-5.3-flash', 'deepseek-v4-pro', 'qwen-3.8-max', 'qwen-3.8-flash',
  'step-5', 'mimo-v2.6-pro', 'mimo-v2.6-flash',
];

async function startProxy(t, ask) {
  const server = createProxy({ proxyKey, ask });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

function chat(base, options = {}, key = proxyKey, signal) {
  return fetch(base + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + key,
    },
    body: JSON.stringify({ model: 'doubao', messages, ...options }),
    signal,
  });
}

test('model IDs and desktop menu labels map to the same entry', () => {
  assert.deepEqual(models.map((m) => m.id).sort(), [...expectedIds].sort());
  assert.equal(resolveModel('doubao').label, null);
  for (const model of models) {
    assert.equal(resolveModel(model.id), model);
    if (model.label !== null) assert.equal(resolveModel(model.label), model);
  }
  assert.equal(resolveModel('Kimi K3.1 Pro 高速')?.id, 'kimi-k3.1-pro-high-speed');
  assert.equal(resolveModel('豆包 2.1 Pro')?.id, 'doubao-2.1-pro');
  assert.equal(resolveModel('自动')?.id, 'auto');
  assert.equal(resolveModel('MiMo V2.6 Flash')?.id, 'mimo-v2.6-flash');
  assert.equal(resolveModel(null), undefined);
});

test('model list is authenticated and includes every desktop model', async (t) => {
  const base = await startProxy(t, async () => answer);
  const unauthorized = await fetch(base + '/models');
  assert.equal(unauthorized.status, 401);
  assert.ok((await unauthorized.json()).error.message);

  const response = await fetch(base + '/models', {
    headers: { Authorization: 'Bearer ' + proxyKey },
  });
  assert.equal(response.status, 200);
  const list = await response.json();
  assert.equal(list.object, 'list');
  assert.deepEqual(list.data.map((model) => model.id).sort(), [...expectedIds].sort());
  assert.ok(list.data.every((model) => model.object === 'model'));
});

test('chat passes the canonical ID and exact menu label to the adapter', async (t) => {
  const observed = [];
  const base = await startProxy(t, async ({ model, label }) => {
    observed.push({ model, label });
    return answer;
  });
  for (const [input, model, label] of [
    ['doubao', 'doubao', null],
    ['auto', 'auto', '自动'],
    ['豆包 2.1 Pro', 'doubao-2.1-pro', '豆包 2.1 Pro'],
    ['kimi-k3.1-pro-high-speed', 'kimi-k3.1-pro-high-speed', 'Kimi K3.1 Pro 高速'],
  ]) {
    const response = await chat(base, { model: input });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).model, model);
    assert.deepEqual(observed.at(-1), { model, label });
  }
  assert.equal(observed.length, 4);
});

test('unknown models return model_not_found without calling the adapter', async (t) => {
  let calls = 0;
  const base = await startProxy(t, async () => {
    calls++;
    return answer;
  });
  const response = await chat(base, { model: 'kimi-k3.1-pro-speedish' });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, 'model_not_found');
  assert.equal(calls, 0);
});

test('invalid chat credential cannot trigger the desktop adapter', async (t) => {
  let calls = 0;
  const base = await startProxy(t, async () => {
    calls++;
    return answer;
  });
  const response = await chat(base, {}, 'wrong-key');
  assert.equal(response.status, 401);
  assert.equal(calls, 0);
});

test('multi-turn chat produces an OpenAI completion', async (t) => {
  let received;
  const base = await startProxy(t, async (input) => {
    received = input.messages;
    return answer;
  });
  const response = await chat(base);
  assert.equal(response.status, 200);
  assert.deepEqual(received, messages);
  const result = await response.json();
  assert.equal(result.object, 'chat.completion');
  assert.equal(result.model, 'doubao');
  assert.equal(result.choices[0].message.role, 'assistant');
  assert.equal(result.choices[0].message.content, answer);
  assert.equal(result.choices[0].finish_reason, 'stop');
});

test('streamed completion reconstructs the reply and ends with [DONE]', async (t) => {
  const base = await startProxy(t, async () => answer);
  const response = await chat(base, { stream: true, model: 'MiMo V2.6 Flash' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/i);
  const frames = (await response.text()).split(/\r?\n\r?\n/)
    .flatMap((frame) => frame.split(/\r?\n/).filter((line) => line.startsWith('data:')))
    .map((line) => line.slice(5).trimStart());
  assert.equal(frames.pop(), '[DONE]');
  const chunks = frames.map((frame) => JSON.parse(frame));
  assert.ok(chunks.every((chunk) => chunk.object === 'chat.completion.chunk'));
  assert.ok(chunks.every((chunk) => chunk.model === 'mimo-v2.6-flash'));
  const choices = chunks.flatMap((chunk) => chunk.choices);
  assert.equal(choices.map((choice) => choice.delta.content ?? '').join(''), answer);
  assert.equal(choices.at(-1).finish_reason, 'stop');
});

test('desktop adapter failure returns a structured API error', async (t) => {
  const base = await startProxy(t, async () => {
    throw new Error('desktop unavailable');
  });
  const response = await chat(base);
  assert.ok(response.status >= 500 && response.status < 600);
  const body = await response.json();
  assert.equal(typeof body.error.message, 'string');
  assert.ok(body.error.message.length > 0);
});

test('the desktop handles one request at a time and accepts another after completion', { timeout: 5000 }, async (t) => {
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const base = await startProxy(t, async () => {
    calls++;
    markStarted();
    await held;
    return answer;
  });
  const first = chat(base);
  await started;
  try {
    const second = await chat(base);
    assert.equal(second.status, 409);
    assert.equal((await second.json()).error.code, 'desktop_busy');
    assert.equal(calls, 1);
  } finally {
    release();
  }
  assert.equal((await first).status, 200);
  assert.equal((await chat(base)).status, 200);
  assert.equal(calls, 2);
});

test('client cancellation reaches an in-flight desktop request', { timeout: 5000 }, async (t) => {
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let markCancelled;
  const cancelled = new Promise((resolve) => { markCancelled = resolve; });
  const base = await startProxy(t, async ({ signal }) => {
    const stopped = once(signal, 'abort');
    markStarted();
    await stopped;
    markCancelled();
    throw new Error('cancelled');
  });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = chat(base, {}, proxyKey, controller.signal);
  await started;
  controller.abort();
  await assert.rejects(response, { name: 'AbortError' });
  await cancelled;
});
