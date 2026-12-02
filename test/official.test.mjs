import assert from 'node:assert/strict';
import test from 'node:test';
import { askOfficial, listOfficialModels } from '../official.mjs';

const base = 'https://open.doubao.com/open-apis/agent/v1';
const token = 'mock-access-token';
const prompt = '请校对这段文字。';
const created = { id: 'session1', messages: [{ role: 'user', id: 'query1' }] };
const success = (data) => Response.json({ code: 0, data });
const event = (type, data) => 'event: ' + type + '\r\ndata: ' + JSON.stringify(data) + '\r\n\r\n';

function fragments(sse) {
  const bytes = new TextEncoder().encode(sse);
  let offset = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(offset, offset + 11));
      offset += 11;
    },
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

test('official model list preserves account-specific IDs and efforts, including an empty catalog', async () => {
  const items = [{ id: 'mock-id', name: '模拟模型', description: '文本', reasoning_efforts: ['low'], default_reasoning_effort: 'low' }];
  for (const catalog of [items, []]) {
    const models = await listOfficialModels(token, undefined, async (url, options) => {
      assert.equal(url, base + '/models');
      assert.equal(options.headers.Authorization, 'Bearer ' + token);
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      return success({ items: catalog });
    });
    assert.deepEqual(models, catalog);
  }
});

test('a single selected-model session yields unique finalized text blocks in sequence order', async () => {
  const calls = [];
  const stream = ': keepalive\r\n\r\n' + event('text.delta', { id: 'a', delta: '预览' }) +
    event('text', { id: 'b', seq: 9, text: '第二段' }) +
    event('reasoning', { id: 'c', seq: 10, text: '忽略' }) +
    event('text', { id: 'a', seq: 6, text: '第一段' }) +
    event('text', { id: 'b', seq: 9, text: '第二段' }) + event('message.completed', {});
  const result = await askOfficial({ token, modelId: 'mock-id', prompt, fetchImpl: async (url, options) => {
    calls.push(url);
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      assert.match(body.uuid, /^[0-9a-f-]{36}$/i);
      assert.deepEqual(body.initial_events, [{ type: 'user.message', contents: [{ type: 'text', text: prompt }] }]);
      assert.deepEqual(body.agent_config, { model_config: { model: 'mock-id' } });
      return success(created);
    }
    assert.equal(options.headers.Accept, 'text/event-stream');
    return fragments(stream);
  } });
  assert.equal(result, '第一段\n第二段');
  assert.deepEqual(calls, [base + '/sessions', base + '/sessions/session1/events/query1']);
});

test('incomplete and failed upstream replies never become successful completion text', async () => {
  for (const [terminal, code] of [['', 'official_incomplete_reply'], ['message.failed', 'official_turn_failed'], ['message.cancelled', 'official_turn_failed']]) {
    let submissions = 0;
    const operation = askOfficial({ token, prompt, fetchImpl: async (_url, options) => {
      if (options.method === 'POST') {
        submissions++;
        assert.equal(JSON.parse(options.body).agent_config, undefined);
        return success(created);
      }
      return fragments(event('text', { id: 't', seq: 1, text: '未完成' }) + (terminal && event(terminal, {})));
    } });
    await assert.rejects(operation, { status: 502, code });
    assert.equal(submissions, 1);
  }
});

test('HTTP and business errors do not disclose raw upstream messages or retry session creation', async () => {
  const privateMessage = 'do-not-echo-' + token;
  let submissions = 0;
  await assert.rejects(askOfficial({ token, prompt, fetchImpl: async () => {
    submissions++;
    return new Response(privateMessage, { status: 403 });
  } }), (e) => e.status === 403 && !e.message.includes(privateMessage));
  assert.equal(submissions, 1);
  await assert.rejects(listOfficialModels(token, undefined, async () => Response.json({ code: 123, msg: privateMessage })),
    (e) => e.code === 'official_api_error' && e.message.includes('123') && !e.message.includes(privateMessage));
});

test('aborting during subscription cancels the wait without re-submitting the session', async () => {
  const controller = new AbortController();
  let submissions = 0;
  const result = askOfficial({ token, prompt, signal: controller.signal, fetchImpl: async (_url, options) => {
    if (options.method === 'POST') {
      submissions++;
      return success(created);
    }
    const stream = new ReadableStream({
      start(sink) {
        options.signal.addEventListener('abort', () => sink.error(options.signal.reason), { once: true });
        queueMicrotask(() => controller.abort());
      },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  await assert.rejects(result, { status: 499, code: 'request_aborted' });
  assert.equal(submissions, 1);
});
