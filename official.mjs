import { randomUUID } from 'node:crypto';

const root = 'https://open.doubao.com/open-apis/agent/v1';
const maxReply = 4 * 1024 * 1024;

function failure(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function invalidResponse() {
  return failure(502, 'official_invalid_response', '豆包工作官方接口返回了无法识别的响应。');
}

function checkStatus(status) {
  if (status === 401) return failure(401, 'official_unauthorized', '豆包工作用户访问令牌无效或已过期。');
  if (status === 403) return failure(403, 'official_forbidden', '豆包工作未授权此应用或当前用户执行该操作。');
  if (status === 429) return failure(429, 'official_rate_limit', '豆包工作对当前请求限流。');
  return failure(status >= 400 && status < 500 ? status : 502,
    'official_request_failed', '豆包工作官方接口未完成请求（HTTP ' + status + '）。');
}

async function request(path, token, signal, fetchImpl, options = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw failure(401, 'official_token_required', '需要豆包工作用户访问令牌。');
  }
  const response = await fetchImpl(root + path, {
    method: options.body ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: options.sse ? 'text/event-stream' : 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw checkStatus(response.status);
  }
  return response;
}

async function readData(response) {
  let envelope;
  try { envelope = await response.json(); } catch { throw invalidResponse(); }
  if (!Number.isInteger(envelope?.code)) throw invalidResponse();
  if (envelope.code !== 0) {
    throw failure(502, 'official_api_error', '豆包工作官方接口返回业务错误码 ' + envelope.code + '。');
  }
  if (!envelope.data || typeof envelope.data !== 'object') throw invalidResponse();
  return envelope.data;
}

async function run(signal, timeoutMs, operation) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    combined.throwIfAborted();
    return await operation(combined);
  } catch (error) {
    if (timeout.aborted) throw failure(504, 'official_timeout', '等待豆包工作超时。请在工作端查看会话状态。');
    if (signal?.aborted) throw failure(499, 'request_aborted', '客户端已取消请求。');
    if (Number.isInteger(error?.status)) throw error;
    throw failure(502, 'official_connection_error', '与豆包工作官方接口的连接失败。');
  }
}

export function listOfficialModels(token, signal, fetchImpl = fetch) {
  return run(signal, 30_000, async (active) => {
    const data = await readData(await request('/models', token, active, fetchImpl));
    if (!Array.isArray(data.items)) throw invalidResponse();
    return data.items.map(({ id, name, description, reasoning_efforts, default_reasoning_effort }) => {
      if (typeof id !== 'string' || !id || typeof name !== 'string' || !name) throw invalidResponse();
      return { id, name, description, reasoning_efforts, default_reasoning_effort };
    });
  });
}

// The authoritative text blocks can follow provisional deltas or be replayed
// on subscription. Use the completed blocks and their server-assigned order.
async function finalText(response) {
  if (!/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    // Some service errors arrive as a 200 JSON envelope.
    await readData(response);
    throw invalidResponse();
  }
  if (!response.body) throw invalidResponse();
  const blocks = new Map();
  let size = 0;
  let pending = '';
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(pending))) {
        const frame = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        if (frame.length > maxReply) throw invalidResponse();
        const lines = frame.split(/\r?\n/);
        const type = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
        if (type === 'message.completed') {
          const result = [...blocks.values()].sort((a, b) => a.seq - b.seq).map((block) => block.text).join('\n');
          if (!result.trim()) throw failure(502, 'official_empty_reply', '豆包工作已完成，但此次回复没有文本内容。');
          return result;
        }
        if (type === 'error' || type === 'message.failed' || type === 'message.cancelled') {
          throw failure(502, 'official_turn_failed', '豆包工作本次回复失败或已被中断。');
        }
        if (type !== 'text') continue;
        const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        let block;
        try { block = JSON.parse(data); } catch { throw invalidResponse(); }
        if (typeof block?.id !== 'string' || !Number.isSafeInteger(block.seq) || typeof block.text !== 'string') {
          throw invalidResponse();
        }
        size += block.text.length - (blocks.get(block.id)?.text.length ?? 0);
        if (size > maxReply || blocks.size >= 65_536 && !blocks.has(block.id)) throw invalidResponse();
        blocks.set(block.id, { seq: block.seq, text: block.text });
      }
      if (pending.length > maxReply) throw invalidResponse();
    }
    throw failure(502, 'official_incomplete_reply', '豆包工作回复流提前结束。请在工作端查看原会话。');
  } finally {
    try { await reader.cancel(); } finally { reader.releaseLock(); }
  }
}

export function askOfficial({ token, modelId, prompt, signal, fetchImpl = fetch }) {
  return run(signal, 300_000, async (active) => {
    if (typeof prompt !== 'string' || !prompt.trim() || [...prompt].length > 65_535) {
      throw failure(400, 'invalid_prompt', '豆包工作单条输入需要 1 到 65535 个字符。');
    }
    if (modelId !== undefined && (typeof modelId !== 'string' || !modelId.trim())) {
      throw failure(400, 'invalid_model', '需要传入官方模型目录中的模型 ID。');
    }
    const body = {
      uuid: randomUUID(),
      initial_events: [{ type: 'user.message', contents: [{ type: 'text', text: prompt }] }],
    };
    if (modelId) body.agent_config = { model_config: { model: modelId } };
    const session = await readData(await request('/sessions', token, active, fetchImpl, { body }));
    const userId = session.messages?.find((message) => message.role === 'user')?.id;
    if (typeof session.id !== 'string' || !session.id || typeof userId !== 'string' || !userId) throw invalidResponse();
    const path = '/sessions/' + encodeURIComponent(session.id) + '/events/' + encodeURIComponent(userId);
    return finalText(await request(path, token, active, fetchImpl, { sse: true }));
  });
}
