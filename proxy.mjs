import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { models, resolveModel } from './models.mjs';

const maxBody = 256 * 1024;
const digest = (value) => createHash('sha256').update(value).digest();

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const parts = [];
  let size = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length;
    if (size > maxBody) {
      req.resume();
      throw new ApiError(413, 'request_too_large', '请求体最大为 256 KiB。');
    }
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new ApiError(400, 'invalid_json', '请求体必须是 JSON。');
  }
}

function validate(payload) {
  const invalid = (message) => { throw new ApiError(400, 'invalid_request', message); };
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) invalid('请提交 JSON 对象。');
  if (typeof payload.model !== 'string' || !payload.model.trim()) invalid('请指定模型 ID。');
  if (!Array.isArray(payload.messages) || !payload.messages.length) invalid('messages 不能为空。');
  const messages = payload.messages.map((item) => {
    if (!item || !['system', 'developer', 'user', 'assistant'].includes(item.role)) invalid('仅支持文本对话角色。');
    let content = item.content;
    if (Array.isArray(content) && content.every((part) => part?.type === 'text' && typeof part.text === 'string')) {
      content = content.map((part) => part.text).join('');
    }
    if (typeof content !== 'string' || !content.trim()) invalid('每条消息都需要有文本内容。');
    return { role: item.role, content };
  });
  if (messages.at(-1).role !== 'user') invalid('最后一条消息需要是 user 消息。');
  if ('stream' in payload && typeof payload.stream !== 'boolean') invalid('stream 需要是布尔值。');
  if ((payload.n ?? 1) !== 1 || payload.tools?.length || payload.functions?.length ||
      (payload.tool_choice && payload.tool_choice !== 'none') || payload.response_format?.type && payload.response_format.type !== 'text') {
    invalid('当前桌面会话仅支持单条文本回复。');
  }
  return messages;
}

function sendCompletion(res, answer, stream, model) {
  const common = { id: 'chatcmpl-' + randomUUID(), created: Math.floor(Date.now() / 1000), model };
  if (!stream) {
    json(res, 200, { ...common, object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
  function frame(delta, finish_reason = null) {
    const chunk = { ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
  }
  frame({ role: 'assistant', content: '' });
  frame({ content: answer });
  frame({}, 'stop');
  res.end('data: [DONE]\n\n');
}

export function createProxy({ proxyKey, ask, accountBackend }) {
  if (!proxyKey || (typeof ask !== 'function' && typeof accountBackend !== 'function')) throw new Error('需要代理密钥和对话适配器。');
  const expected = digest('Bearer ' + proxyKey);
  const desktop = { models, resolveModel, ask, owner: 'local-desktop' };
  let busy = false;
  return http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('x-should-retry', 'false');
    try {
      if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        throw new ApiError(401, 'invalid_api_key', '请使用本地代理密钥。');
      }
      const route = req.url.split('?')[0];
      const listing = req.method === 'GET' && route === '/v1/models';
      if (!listing && (route !== '/v1/chat/completions' || req.method !== 'POST')) {
        throw new ApiError(404, 'route_not_found', '支持 GET /v1/models 和 POST /v1/chat/completions。');
      }
      const alias = req.headers['x-doubao-account'];
      if (alias !== undefined && !accountBackend) throw new ApiError(400, 'account_mode_required', '请连接账号池服务。');
      const payload = listing ? null : await readBody(req);
      const messages = listing ? null : validate(payload);
      if (res.destroyed) return;
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const backend = accountBackend ? await accountBackend(alias, controller.signal) : desktop;
      if (res.destroyed) return;
      if (listing) {
        json(res, 200, { object: 'list', data: backend.models.map(({ id, label }) => ({
          id, object: 'model', created: 0, owned_by: backend.owner, name: label ?? '跟随当前对话'
        })) });
        return;
      }
      const selection = backend.resolveModel(payload.model);
      if (!selection) throw new ApiError(404, 'model_not_found', '当前账号或模式没有此模型，请通过 GET /v1/models 查看可用 ID。');
      if (!accountBackend && busy) throw new ApiError(409, 'desktop_busy', '当前豆包对话正在处理另一个请求。');
      if (!accountBackend) busy = true;
      try {
        const answer = await backend.ask({ messages, model: selection.id, label: selection.label, signal: controller.signal });
        if (typeof answer !== 'string' || !answer.trim()) throw new Error('桌面端返回了空回复。');
        if (!res.destroyed) sendCompletion(res, answer, payload.stream, selection.id);
      } finally {
        if (!accountBackend) busy = false;
      }
    } catch (err) {
      if (res.destroyed || res.writableEnded) return;
      const known = err instanceof ApiError || (accountBackend && Number.isInteger(err.status) && err.status >= 400 && err.status < 600 && typeof err.code === 'string');
      const status = known ? err.status : 502;
      json(res, status, { error: { type: status >= 500 ? 'server_error' : 'invalid_request_error',
        code: known ? err.code : accountBackend ? 'account_error' : 'desktop_error', message: known ? err.message : '无法完成对话请求。' } });
    }
  });
}
