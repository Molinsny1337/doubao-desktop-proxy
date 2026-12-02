import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

const accounts = 'https://accounts.doubao.com';
const authorizeEndpoint = accounts + '/open-apis/authen/v1/authorize';
const tokenEndpoint = accounts + '/oauth/v3/token';
const identityEndpoint = accounts + '/open-apis/authen/v1/user_info';
const businessScopes = ['doubao:model:read', 'doubao:session:create', 'doubao:session.event:read'];
export const defaultRedirectUri = 'http://127.0.0.1:47834/oauth/callback';

class OAuthError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function application(env) {
  if (!env.DOUBAO_APP_ID?.trim() || !env.DOUBAO_APP_SECRET?.trim()) {
    throw new OAuthError(503, 'oauth_app_configuration', '请先配置豆包开放平台应用的 DOUBAO_APP_ID 和 DOUBAO_APP_SECRET。');
  }
  return {client_id: env.DOUBAO_APP_ID.trim(), client_secret: env.DOUBAO_APP_SECRET.trim()};
}

function callbackAddress(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('DOUBAO_REDIRECT_URI 不是有效的网址。'); }
  if (url.href !== value || url.protocol !== 'http:' ||
      !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      !url.port || url.port === '0' || url.pathname === '/' ||
      url.username || url.password || url.hash || url.search) {
    throw new Error('回调地址须使用本机 HTTP 地址、明确的端口和路径，例如 ' + defaultRedirectUri);
  }
  return url;
}

async function openBrowser(url) {
  const [program, args] = process.platform === 'win32'
    ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const child = spawn(program, args, {windowsHide: true, detached: true, stdio: 'ignore', shell: false});
  await once(child, 'spawn');
  child.unref();
}

function oauthUrl(clientId, callback, state, verifier, offline) {
  const url = new URL(authorizeEndpoint);
  url.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: callback.href,
    scope: [...businessScopes, ...(offline ? ['offline_access'] : [])].join(' '),
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
  return url.href;
}

function waitForCode(callback, state, timeoutMs, launch) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const server = createServer({requestTimeout: 10_000, headersTimeout: 10_000}, (req, res) => {
      const reply = (status, body) => {
        res.writeHead(status, {'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', Connection: 'close'});
        res.end(body);
      };
      let url;
      try { url = new URL(req.url, callback); } catch { reply(400, '无效回调。'); return; }
      if (req.method !== 'GET' || req.headers.host !== callback.host ||
          url.origin !== callback.origin || url.pathname !== callback.pathname) {
        reply(404, '没有这个回调地址。'); return;
      }
      if (url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== state) {
        reply(400, '授权状态不匹配，请回到原授权页面。'); return;
      }
      if (settled) { reply(409, '本次回调已结束。'); return; }
      if (url.searchParams.has('error') || url.searchParams.getAll('code').length !== 1 || !url.searchParams.get('code')) {
        reply(400, '授权未完成，可以关闭此页面。');
        finish(new Error('豆包授权被拒绝或未返回授权码。')); return;
      }
      reply(200, '已收到豆包授权回调。请回到终端查看账号是否保存成功。');
      finish(null, url.searchParams.get('code'));
    });
    function finish(error, code) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      server.closeIdleConnections();
      if (error) reject(error); else resolve(code);
    }
    const timer = setTimeout(() => finish(new Error('等待豆包授权超时，请重新登录。')), timeoutMs);
    server.once('error', error => finish(new Error(error.code === 'EADDRINUSE'
      ? 'OAuth 回调端口已占用，请关闭重复登录或更换已登记的回调地址。'
      : '无法启动本机 OAuth 回调服务。')));
    const bindHost = callback.hostname === '[::1]' ? '::1' :
      callback.hostname === 'localhost' ? '127.0.0.1' : callback.hostname;
    server.listen(Number(callback.port), bindHost, () => {
      Promise.resolve().then(launch).catch(() => finish(new Error('无法展示豆包授权链接。')));
    });
  });
}

function providerFailure(status, code) {
  const prefix = '豆包 OAuth 请求失败（HTTP ' + status + (code === null ? '' : '，平台码 ' + code) + '）。';
  if ([20003, 20004, 20026, 20037, 20064, 20065, 20073].includes(code) || (code === null && status === 401)) {
    return new OAuthError(401, 'oauth_login_required', prefix + '授权凭证已失效，请重新登录。');
  }
  if ([20008, 20010, 20066].includes(code) || (code === null && status === 403)) {
    return new OAuthError(403, 'oauth_account_access_denied', prefix + '当前豆包用户没有此应用的使用权限。');
  }
  if (status === 429) return new OAuthError(429, 'oauth_rate_limited', prefix + '请稍后重试。');
  if (status >= 500) return new OAuthError(503, 'oauth_provider_unavailable', prefix + '豆包授权服务暂时不可用。');
  if ([20001, 20002, 20009, 20024, 20027, 20036, 20048, 20049, 20063, 20067, 20068, 20069, 20070, 20071, 20074].includes(code)) {
    const detail = code === 20074 ? '请开启应用的刷新权限并发布配置。' : '请检查开放平台的应用凭证、权限和回调配置。';
    return new OAuthError(503, 'oauth_app_configuration', prefix + detail);
  }
  return new OAuthError(502, 'oauth_provider_error', prefix + '请检查应用的授权状态。');
}

async function officialJson(fetchImpl, endpoint, options) {
  let response;
  try {
    response = await fetchImpl(endpoint, {...options, redirect: 'error', signal: AbortSignal.timeout(20_000)});
  } catch { throw new OAuthError(503, 'oauth_provider_unavailable', '豆包 OAuth 网络请求失败，请检查网络。'); }
  let data;
  try { data = await response.json(); } catch {
    if (!response.ok) throw providerFailure(response.status, null);
    throw new OAuthError(502, 'oauth_invalid_response', '豆包 OAuth 返回了无效响应。');
  }
  if (!data || !response.ok || data.code !== 0) {
    const code = Number.isSafeInteger(data?.code) ? data.code : null;
    throw providerFailure(response.status, code);
  }
  return data;
}

function expiry(now, seconds) {
  return Number.isSafeInteger(seconds) && seconds > 0 ? now + seconds * 1000 : null;
}

async function exchange(fetchImpl, fields) {
  const token = await officialJson(fetchImpl, tokenEndpoint, {
    method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams(fields),
  });
  const now = Date.now();
  const expiresAt = expiry(now, token.expires_in);
  if (typeof token.access_token !== 'string' || !token.access_token || !expiresAt ||
      String(token.token_type).toLowerCase() !== 'bearer' || typeof token.scope !== 'string') {
    throw new OAuthError(502, 'oauth_invalid_response', '豆包 OAuth 返回的凭证字段不完整。');
  }
  return {
    accessToken: token.access_token,
    refreshToken: typeof token.refresh_token === 'string' && token.refresh_token ? token.refresh_token : null,
    expiresAt,
    refreshExpiresAt: expiry(now, token.refresh_token_expires_in),
    scope: token.scope,
  };
}

/** Browser login returns credentials and optionally commits them through the caller's storage layer. */
export async function loginAccount({
  env = process.env, platform = process.platform, fetchImpl = fetch, launchBrowser = openBrowser,
  onAuthorize = url => console.error('请在浏览器确认要绑定的豆包账号。\n' + url),
  onCredentials, timeoutMs = 600_000,
} = {}) {
  const client = application(env);
  const callback = callbackAddress(env.DOUBAO_REDIRECT_URI || defaultRedirectUri);
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const url = oauthUrl(client.client_id, callback, state, verifier, env.DOUBAO_OFFLINE_ACCESS !== '0');
  const code = await waitForCode(callback, state, timeoutMs, async () => {
    await onAuthorize(url);
    const headlessLinux = platform === 'linux' && !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim();
    if (env.DOUBAO_NO_BROWSER === '1' || headlessLinux) return;
    try { await launchBrowser(url); } catch { console.error('请手动打开上面的豆包授权链接。'); }
  });
  const token = await exchange(fetchImpl, {...client, grant_type: 'authorization_code', code,
    redirect_uri: callback.href, code_verifier: verifier});
  if (businessScopes.some(scope => !token.scope.split(/\s+/).includes(scope))) {
    throw new Error('本次授权缺少模型或会话权限，请检查开放平台的权限管理并重新登录。');
  }
  const identity = await officialJson(fetchImpl, identityEndpoint, {headers: {Authorization: 'Bearer ' + token.accessToken}});
  if (typeof identity.data?.open_id !== 'string' || !identity.data.open_id) throw new Error('豆包未返回应用内用户标识。');
  const credentials = {...token, appId: client.client_id, openId: identity.data.open_id};
  await onCredentials?.(credentials);
  return credentials;
}

/** Refresh tokens are single use. The caller must serialize refresh and persist the returned replacement. */
export async function refreshCredentials(stored, {env = process.env, fetchImpl = fetch} = {}) {
  const client = application(env);
  if (stored.appId && stored.appId !== client.client_id)
    throw new OAuthError(503, 'oauth_app_configuration', '当前应用与账号授权时的 App ID 不一致。');
  if (!stored.refreshToken || (stored.refreshExpiresAt && stored.refreshExpiresAt <= Date.now())) {
    throw new OAuthError(401, 'oauth_login_required', '此账号的刷新凭证不可用或已到期，请重新登录。');
  }
  const token = await exchange(fetchImpl, {...client, grant_type: 'refresh_token', refresh_token: stored.refreshToken});
  return {...stored, ...token, appId: client.client_id};
}
