import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const exec = promisify(execFile);
const app = fileURLToPath(new URL('../app.mjs', import.meta.url));

test('headless Linux startup and CLI share a persistent, private client key', {
  skip: process.platform !== 'linux', timeout: 15_000,
}, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'doubao-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, XDG_STATE_HOME: dir, DOUBAO_PROXY_HOST: '127.0.0.1' };
  delete env.DOUBAO_STATE_DIR;
  const keys = await Promise.all(Array.from({ length: 4 }, () => exec(process.execPath, [app, 'key'], { env })));
  const key = keys[0].stdout.trim();
  assert.match(key, /^db-[\w-]+$/);
  assert.ok(keys.every(result => result.stdout.trim() === key));
  const keyPath = path.join(dir, 'doubao-desktop-proxy', 'client-key.txt');
  assert.equal((await stat(keyPath)).mode & 0o777, 0o600);

  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const {port} = probe.address();
  await new Promise(resolve => probe.close(resolve));
  env.DOUBAO_PROXY_PORT = String(port);
  const child = spawn(process.execPath, [app], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null) child.kill(); await exited; });
  const [first] = await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('Server exited before listening'); })]);
  assert.match(first.toString(), /Base URL/);
  const response = await fetch('http://127.0.0.1:' + port + '/v1/models', { headers: { Authorization: 'Bearer ' + key } });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'no_accounts');
});
