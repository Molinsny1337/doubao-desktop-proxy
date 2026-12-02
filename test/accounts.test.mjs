import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { AccountError, createAccounts, validateAccountAlias } from '../accounts.mjs';
import { decryptLinuxRecord, encryptLinuxRecord, loadLinuxKey, prepareLinuxDirectory } from '../linux-store.mjs';

const exec = promisify(execFile);
const supported = { skip: !['linux', 'win32'].includes(process.platform) && 'Linux or Windows required' };
const linux = { skip: process.platform !== 'linux' && 'Linux filesystem required' };

function typedError(status, code) {
  return (error) => error instanceof AccountError && error.status === status && error.code === code;
}

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'doubao-account-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: createAccounts(root) };
}

test('account metadata, selection, upsert and encrypted storage', supported, async (t) => {
  const { root, store } = await fixture(t);
  const a = { accessToken: 'synthetic-access-alpha', refreshToken: 'synthetic-refresh-alpha', openId: '测试档案' };
  assert.deepEqual(await store.list(), []);
  await assert.rejects(store.get(), typedError(409, 'no_accounts'));
  assert.equal(validateAccountAlias('工作-1'), '工作-1');
  assert.throws(() => validateAccountAlias('../escape'), typedError(400, 'invalid_account_alias'));
  await assert.rejects(store.put('../escape', a), typedError(400, 'invalid_account_alias'));
  await store.put('工作', a);
  await store.put('personal', { accessToken: 'synthetic-access-beta' });
  await store.put('personal', { accessToken: 'synthetic-access-beta-updated' });
  assert.deepEqual(await store.list(), [{ alias: '工作', active: true }, { alias: 'personal', active: false }]);
  assert.deepEqual(await createAccounts(root).get(), { ...a, alias: '工作' });

  const directory = path.join(root, '.local');
  const filenames = (await readdir(directory)).sort();
  assert.deepEqual(filenames, process.platform === 'linux' ? ['accounts.json', 'accounts.key'] : ['accounts.json']);
  const disk = await readFile(path.join(directory, 'accounts.json'), 'utf8');
  assert.doesNotMatch(disk, /synthetic-|测试档案|refreshToken|accessToken/);
  await assert.rejects(store.use('missing'), typedError(404, 'account_not_found'));
  await store.use('personal');
  assert.equal((await store.get()).accessToken, 'synthetic-access-beta-updated');
  await store.remove('personal');
  assert.deepEqual(await store.list(), [{ alias: '工作', active: true }]);
  await store.remove('工作');
  assert.deepEqual(await store.list(), []);
});

test('verified app and user identities cannot be duplicated or replaced under an alias', supported, async (t) => {
  const { store } = await fixture(t);
  const identity = { accessToken: 'synthetic-login', appId: 'fixture-app', openId: 'fixture-account' };
  const attempts = await Promise.allSettled([store.put('work', identity), store.put('home', identity)]);
  assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = attempts.find((r) => r.status === 'rejected');
  assert.ok(typedError(409, 'identity_already_added')(rejected.reason));
  assert.doesNotMatch(rejected.reason.message, /synthetic-|fixture-/);
  const [{ alias }] = await store.list();
  const otherIdentity = { ...identity, openId: 'fixture-other-account' };
  await assert.rejects(store.put(alias, otherIdentity), typedError(409, 'account_identity_mismatch'));
  await assert.rejects(store.credentialsFor(alias, () => otherIdentity), typedError(409, 'account_identity_mismatch'));
  const renewal = { ...identity, accessToken: 'synthetic-reauthorized' };
  await store.put(alias, renewal);
  assert.deepEqual(await store.get(), { ...renewal, alias });
  await store.put('another-app', { ...identity, appId: 'fixture-another-app' });
  assert.equal((await store.list()).length, 2);
});

test('refresh reads the latest rotation across processes and preserves state on failure', supported, async (t) => {
  const { root, store } = await fixture(t);
  await store.put('account', { accessToken: 'fixture-before', refreshToken: 'fixture-refresh-before' });
  const moduleUrl = new URL('../accounts.mjs', import.meta.url).href;
  const remoteRefresh = `
    import { createAccounts } from ${JSON.stringify(moduleUrl)};
    const store = createAccounts(process.argv[1]);
    await store.credentialsFor('account', async (current) => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { ...current, accessToken: current.accessToken + '-step', refreshToken: current.refreshToken + '-step' };
    });
  `;
  await Promise.all([1, 2].map(() => exec(process.execPath, ['--input-type=module', '-e', remoteRefresh, root])));
  const expected = { alias: 'account', accessToken: 'fixture-before-step-step', refreshToken: 'fixture-refresh-before-step-step' };
  assert.deepEqual(await store.credentialsFor(undefined, () => null), expected);
  await assert.rejects(store.credentialsFor('account', () => { throw new Error('mock refresh failure'); }), /mock refresh failure/);
  assert.deepEqual(await store.get(), expected);
});

test('a logout racing refresh removes the account after the refresh commits', supported, async (t) => {
  const { root, store } = await fixture(t);
  await store.put('account', { accessToken: 'synthetic-before' });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const refresh = store.credentialsFor(undefined, async (current) => {
    started.resolve();
    await release.promise;
    return { ...current, accessToken: 'synthetic-updated' };
  });
  await started.promise;
  const removal = createAccounts(root).remove('account');
  release.resolve();
  await Promise.all([refresh, removal]);
  assert.deepEqual(await store.list(), []);
});

test('Linux envelopes authenticate ciphertext, alias and key', () => {
  const key = randomBytes(32);
  const text = JSON.stringify({ accessToken: 'synthetic-secret', openId: '测试' });
  const sealed = encryptLinuxRecord(key, 'one', text);
  assert.notEqual(encryptLinuxRecord(key, 'one', text), sealed);
  assert.equal(decryptLinuxRecord(key, 'one', sealed), text);
  assert.throws(() => decryptLinuxRecord(key, 'two', sealed), /校验失败/);
  assert.throws(() => decryptLinuxRecord(randomBytes(32), 'one', sealed), /校验失败/);
  const bytes = Buffer.from(sealed.slice(5), 'base64url');
  bytes[bytes.length - 1] ^= 1;
  assert.throws(() => decryptLinuxRecord(key, 'one', 'gcm1.' + bytes.toString('base64url')), /校验失败/);
});

test('Linux custom state directory, master key creation, permissions and lost-key recovery', linux, async (t) => {
  const { root } = await fixture(t);
  const dir = path.join(root, 'custom-state');
  await prepareLinuxDirectory(dir);
  const keys = await Promise.all(Array.from({ length: 6 }, () => loadLinuxKey(dir, true)));
  assert.ok(keys.every((key) => key.equals(keys[0])));
  const store = createAccounts(root, dir);
  await store.put('first', { accessToken: 'linux-fixture' });
  assert.equal((await createAccounts(root, dir).get()).accessToken, 'linux-fixture');
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(dir, 'accounts.key'))).mode & 0o777, 0o600);
  assert.equal((await stat(path.join(dir, 'accounts.json'))).mode & 0o777, 0o600);
  await rm(path.join(dir, 'accounts.key'));
  await assert.rejects(store.get(), /accounts.key/);
  await assert.rejects(store.put('second', { accessToken: 'another-fixture' }), /accounts.key/);
  assert.deepEqual(await readdir(dir), ['accounts.json']);

  const shared = path.join(root, 'shared');
  await mkdir(shared);
  await chmod(shared, 0o755);
  await assert.rejects(prepareLinuxDirectory(shared), /chmod 700/);
  assert.equal((await stat(shared)).mode & 0o777, 0o755);
});

test('Linux releases the account lock after the refresh process is killed', linux, async (t) => {
  const { root, store } = await fixture(t);
  await store.put('one', { accessToken: 'fixture-original' });
  const url = new URL('../accounts.mjs', import.meta.url).href;
  const code = `
    import { createAccounts } from ${JSON.stringify(url)};
    await createAccounts(process.argv[1]).credentialsFor('one', () => process.kill(process.pid, 'SIGKILL'));
  `;
  await assert.rejects(exec(process.execPath, ['--input-type=module', '-e', code, root]), { signal: 'SIGKILL' });
  await store.use('one');
  assert.equal((await store.get()).accessToken, 'fixture-original');
});
