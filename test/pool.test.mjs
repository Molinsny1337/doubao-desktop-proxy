import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createPoolBackend } from '../pool.mjs';
import { createProxy } from '../proxy.mjs';

test('account mode routes the model list and chat through the requested account', async t => {
  const selected = [];
  const sends = [];
  const refreshes = [];
  const accounts = {
    async credentialsFor(alias = 'work', refreshIfNeeded) {
      selected.push(alias);
      if (!['work', '个人'].includes(alias)) throw Object.assign(new Error('未知别名'), {status:404,code:'account_not_found'});
      const old = {alias, accessToken:alias, refreshToken:'fixture', expiresAt:alias === 'work' ? Date.now()+120_000 : 1};
      return await refreshIfNeeded(old) ?? old;
    },
  };
  const accountBackend = createPoolBackend(accounts, {
    async refresh(current) {
      refreshes.push(current.alias);
      return {...current, accessToken:'updated', expiresAt: Date.now()+120_000};
    },
    async listModels(token) { return [{id:'id-'+token, name:'GLM 5.4'}]; },
    async send({token,modelId,prompt}) { sends.push({token,modelId,prompt}); return '收到'; },
  });
  const server = createProxy({proxyKey:'local-test-key', accountBackend});
  server.listen(0, '127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const headers = {Authorization:'Bearer local-test-key', 'Content-Type':'application/json'};
  const unauthorized = await fetch(base+'/models');
  assert.equal(unauthorized.status,401);
  assert.equal(selected.length,0);
  const listed = await (await fetch(base+'/models',{headers})).json();
  assert.deepEqual(listed.data.map(m => m.id),['id-work']);
  const chatHeaders = {...headers,'X-Doubao-Account':encodeURIComponent('个人')};
  const body = JSON.stringify({model:'glm-5.4',messages:[{role:'user',content:'你好'}]});
  const chat = await fetch(base+'/chat/completions',{method:'POST',headers:chatHeaders,body});
  assert.equal(chat.status,200);
  const result = await chat.json();
  assert.equal(result.model,'id-updated');
  assert.equal(result.choices[0].message.content,'收到');
  assert.deepEqual(sends,[{token:'updated',modelId:'id-updated',prompt:'你好'}]);
  assert.deepEqual(refreshes,['个人']);
  assert.deepEqual(selected,['work','个人']);
  const missing=await fetch(base+'/models',{headers:{...headers,'X-Doubao-Account':'missing'}});
  assert.equal(missing.status,404);
  assert.equal((await missing.json()).error.code,'account_not_found');
  assert.equal(sends.length,1);
});
