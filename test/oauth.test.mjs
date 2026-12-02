import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import test from 'node:test';
import {loginAccount, refreshCredentials} from '../oauth.mjs';

const env = {DOUBAO_APP_ID: 'test-app', DOUBAO_APP_SECRET: 'test-secret'};
const scope = 'doubao:model:read doubao:session:create doubao:session.event:read offline_access';
const tokenData = {
  code: 0, access_token: 'test-access', expires_in: 3600, refresh_token: 'test-next-refresh',
  refresh_token_expires_in: 86400, token_type: 'Bearer', scope,
};

async function localCallback() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return 'http://127.0.0.1:' + port + '/oauth/callback';
}

test('browser callback checks state, exchanges S256 PKCE and stores only normalized identity', async () => {
  const redirect = await localCallback();
  let showUrl;
  const shown = new Promise(resolve => { showUrl = resolve; });
  let saved;
  let authorize;
  let browserLaunches = 0;
  const login = loginAccount({
    platform: 'linux', env: {...env, DOUBAO_REDIRECT_URI: redirect}, onAuthorize: showUrl,
    launchBrowser: async () => { ++browserLaunches; },
    timeoutMs: 4000, onCredentials: value => { saved = value; },
    fetchImpl: async (url, options) => {
      assert.equal(options.redirect, 'error');
      if (url.endsWith('/token')) {
        assert.equal(url, 'https://accounts.doubao.com/oauth/v3/token');
        const body = options.body;
        assert.equal(body.get('grant_type'), 'authorization_code');
        assert.equal(body.get('client_secret'), env.DOUBAO_APP_SECRET);
        assert.equal(body.get('redirect_uri'), redirect);
        assert.equal(body.get('code'), 'test-code');
        assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'),
          authorize.searchParams.get('code_challenge'));
        return Response.json(tokenData);
      }
      assert.equal(url, 'https://accounts.doubao.com/open-apis/authen/v1/user_info');
      assert.equal(options.headers.Authorization, 'Bearer test-access');
      return Response.json({code: 0, data: {open_id: 'test-open-id', email: 'ignored@example.com'}});
    },
  });
  authorize = new URL(await shown);
  assert.equal(authorize.origin + authorize.pathname, 'https://accounts.doubao.com/open-apis/authen/v1/authorize');
  assert.ok(!authorize.href.includes(env.DOUBAO_APP_SECRET));
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorize.searchParams.get('redirect_uri'), redirect);
  assert.equal(authorize.searchParams.get('scope'), scope);
  assert.equal((await fetch(redirect + '?code=bad&state=bad')).status, 400);
  const callback = new URL(redirect);
  callback.search = new URLSearchParams({code: 'test-code', state: authorize.searchParams.get('state')});
  assert.equal((await fetch(callback)).status, 200);
  const credentials = await login;
  assert.equal(browserLaunches, 0);
  assert.deepEqual(credentials, saved);
  assert.equal(saved.openId, 'test-open-id');
  assert.equal(saved.appId, env.DOUBAO_APP_ID);
  assert.equal(saved.refreshToken, tokenData.refresh_token);
  assert.ok(saved.expiresAt > Date.now());
  assert.ok(!('email' in saved));
});

test('manual mode skips launching even with a display; Windows, X11 and Wayland retain automatic launch', async () => {
  for (const [platform, environment, expected] of [
    ['linux', {DISPLAY: ':0', DOUBAO_NO_BROWSER: '1'}, 0],
    ['linux', {DISPLAY: ':1'}, 1],
    ['linux', {WAYLAND_DISPLAY: 'wayland-0'}, 1],
    ['win32', {}, 1],
    ['win32', {DOUBAO_NO_BROWSER: '1'}, 0],
  ]) {
    const redirect = await localCallback();
    let show;
    const shown = new Promise(resolve => { show = resolve; });
    const launches = [];
    const result = loginAccount({platform, env: {...env, ...environment, DOUBAO_REDIRECT_URI: redirect},
      launchBrowser: async url => { launches.push(url); }, onAuthorize: show, timeoutMs: 4000});
    const denied = assert.rejects(result, /授权被拒绝/);
    const authorize = new URL(await shown);
    const callback = new URL(authorize.searchParams.get('redirect_uri'));
    assert.equal(callback.href, redirect);
    callback.search = new URLSearchParams({error: 'access_denied', state: authorize.searchParams.get('state')});
    assert.equal((await fetch(callback)).status, 400);
    await denied;
    assert.deepEqual(launches, expected ? [authorize.href] : []);
  }
});

test('cancellation cannot exchange or save credentials', async () => {
  const redirect = await localCallback();
  let urlShown;
  const shown = new Promise(resolve => { urlShown = resolve; });
  const login = loginAccount({env: {...env, DOUBAO_REDIRECT_URI: redirect}, onAuthorize: urlShown,
    launchBrowser: async () => {}, fetchImpl: () => assert.fail('unexpected token exchange'),
    onCredentials: () => assert.fail('unexpected persist'), timeoutMs: 4000});
  const refusal = assert.rejects(login, /授权被拒绝/);
  const callback = new URL(redirect);
  callback.search = new URLSearchParams({state: new URL(await shown).searchParams.get('state'), error: 'access_denied'});
  assert.equal((await fetch(callback)).status, 400);
  await refusal;
});

test('callback must be local, ready before authorization is shown, and finite', async () => {
  for (const value of ['http://example.com:8080/path', 'http://127.0.0.1:0/path', 'http://user@127.0.0.1:8080/path']) {
    await assert.rejects(loginAccount({env: {...env, DOUBAO_REDIRECT_URI: value},
      onAuthorize: () => assert.fail('unexpected authorization')}), /回调地址/);
  }
  const redirect = await localCallback();
  await assert.rejects(loginAccount({env: {...env, DOUBAO_REDIRECT_URI: redirect}, onAuthorize: () => {},
    launchBrowser: async () => {}, timeoutMs: 30}), /等待豆包授权超时/);
});

test('refresh rotates one-use credentials and preserves identity', async () => {
  let requests = 0;
  const saved = {accessToken: 'old', refreshToken: 'once', openId: 'id', appId: env.DOUBAO_APP_ID};
  const next = await refreshCredentials(saved, {env, fetchImpl: async (url, options) => {
    ++requests;
    assert.equal(url, 'https://accounts.doubao.com/oauth/v3/token');
    assert.equal(options.body.get('grant_type'), 'refresh_token');
    assert.equal(options.body.get('refresh_token'), 'once');
    return Response.json(tokenData);
  }});
  assert.equal(requests, 1);
  assert.equal(next.refreshToken, 'test-next-refresh');
  assert.equal(next.openId, 'id');
  const noRefresh = await refreshCredentials(saved, {env, fetchImpl: async () =>
    Response.json({...tokenData, refresh_token: undefined, refresh_token_expires_in: undefined})});
  assert.equal(noRefresh.refreshToken, null);
  assert.equal(noRefresh.refreshExpiresAt, null);
  await assert.rejects(refreshCredentials(noRefresh, {env}), /重新登录/);
});

test('provider failures do not expose echoed tokens or secrets', async () => {
  await assert.rejects(refreshCredentials({refreshToken: 'sensitive-value'}, {env, fetchImpl: async () =>
    Response.json({code: 20064, error_description: 'echo sensitive-value test-secret'}, {status: 400})}),
    err => err.status === 401 && err.code === 'oauth_login_required' &&
      err.message.includes('20064') && !/sensitive-value|test-secret/.test(err.message));
});

test('refresh classifies account, configuration, transport, and malformed provider failures', async () => {
  const saved = {appId: env.DOUBAO_APP_ID, refreshToken: 'test-refresh'};
  for (const [providerCode, expectedStatus] of [[20037, 401], [20073, 401], [20002, 503], [20074, 503], [20010, 403]]) {
    await assert.rejects(refreshCredentials(saved, {env, fetchImpl: async () =>
      Response.json({code: providerCode}, {status: 400})}), err => err.status === expectedStatus && Boolean(err.code));
  }
  await assert.rejects(refreshCredentials(saved, {env: {}}), {status: 503, code: 'oauth_app_configuration'});
  await assert.rejects(refreshCredentials(saved, {env, fetchImpl: async () => { throw new Error('offline'); }}),
    {status: 503, code: 'oauth_provider_unavailable'});
  await assert.rejects(refreshCredentials(saved, {env, fetchImpl: async () => new Response('busy', {status: 503})}),
    {status: 503, code: 'oauth_provider_unavailable'});
  for (const missing of ['scope', 'token_type', 'access_token', 'expires_in']) {
    const token = {...tokenData};
    delete token[missing];
    await assert.rejects(refreshCredentials(saved, {env, fetchImpl: async () => Response.json(token)}),
      {status: 502, code: 'oauth_invalid_response'});
  }
});
